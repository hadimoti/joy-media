import type { VideoClip } from '@joy-media/project-schema';
import { decodeStrictExportAudioWindow } from './export-audio-window.js';
import type { ExportMediaSource } from './project-media-resolver.js';
import { projectedRemapAudioGrid } from './timeline-remap-audio-grid.js';

const MAX_FRAMES = 1_000_000;
const MICROSECONDS = 1_000_000;

/**
 * Private prerequisite: prepare a clipped projection on the root audio grid.
 * Export remains guarded pending ownership and end-to-end verification.
 */
export async function prepareProjectedSavedRemapAudio(options: {
  readonly clip: VideoClip;
  readonly source: ExportMediaSource;
  readonly revision: string | undefined;
  readonly replacementAssetId: string | undefined;
  readonly outputSampleRate: number;
  readonly signal: AbortSignal;
  readonly assertCurrent: (signal: AbortSignal) => Promise<void>;
}): Promise<{
  readonly firstFrame: number;
  readonly endFrame: number;
  readonly sampleRate: number;
  readonly channels: readonly Float32Array[];
}> {
  const { clip, source, revision, replacementAssetId, outputSampleRate, signal, assertCurrent } =
    options;
  signal.throwIfAborted();
  if (
    clip.timeRemap === undefined ||
    replacementAssetId !== undefined ||
    revision === undefined ||
    source.provenance !== 'project-folder-original' ||
    source.savedRevision !== revision ||
    source.source !== 'desktop'
  )
    throw new Error(
      'Time-remapped audio requires a saved folder original without replacement audio',
    );

  const grid = projectedRemapAudioGrid(clip, outputSampleRate);
  const frameCount = grid.endFrame - grid.firstFrame;
  if (frameCount <= 0 || frameCount > MAX_FRAMES)
    throw new Error('Projected remap audio output has an unsupported frame count');

  const positionAt = (frame: number, sourceRate: number): number => {
    const product = grid.sourceTimeAtFrame(frame) * sourceRate;
    if (!Number.isSafeInteger(product) || product < 0)
      throw new Error('Invalid projected remap audio source time');
    return product;
  };

  await assertCurrent(signal);
  signal.throwIfAborted();
  const response = await fetch(source.url, { signal, cache: 'no-store' });
  signal.throwIfAborted();
  if (!response.ok) throw new Error('Saved original audio is unavailable');
  const blob = await response.blob();
  signal.throwIfAborted();
  const decoded = await decodeStrictExportAudioWindow({
    blob,
    signal,
    label: clip.assetId,
    sourceWindow: (sourceRate) => {
      let minimum = Number.MAX_SAFE_INTEGER;
      let maximum = 0;
      for (let frame = grid.firstFrame; frame < grid.endFrame; frame++) {
        if ((frame - grid.firstFrame) % 1024 === 0) signal.throwIfAborted();
        const position = positionAt(frame, sourceRate);
        minimum = Math.min(minimum, position);
        maximum = Math.max(maximum, position);
      }
      const startSample = Math.floor(minimum / MICROSECONDS);
      const endSample = Math.floor(maximum / MICROSECONDS) + (maximum % MICROSECONDS === 0 ? 1 : 2);
      if (!Number.isSafeInteger(endSample) || endSample - startSample > MAX_FRAMES)
        throw new Error('Projected remap audio source window too long');
      return { startSample, endSample };
    },
  });
  signal.throwIfAborted();
  if (decoded.status !== 'complete')
    throw new Error('Time-remapped audio has missing decoded coverage');
  const channels = decoded.channels.map(() => new Float32Array(frameCount));
  for (let start = 0; start < frameCount; start += 1024) {
    signal.throwIfAborted();
    for (let index = start; index < Math.min(start + 1024, frameCount); index++) {
      const position = positionAt(grid.firstFrame + index, decoded.sampleRate);
      const before = Math.floor(position / MICROSECONDS) - decoded.firstSample;
      const fraction = (position % MICROSECONDS) / MICROSECONDS;
      if (
        before < 0 ||
        before >= decoded.channels[0]!.length ||
        (fraction !== 0 && before + 1 >= decoded.channels[0]!.length)
      )
        throw new Error('Time-remapped audio has missing decoded coverage');
      decoded.channels.forEach((channel, channelIndex) => {
        channels[channelIndex]![index] =
          channel[before]! * (1 - fraction) +
          (fraction === 0 ? 0 : channel[before + 1]! * fraction);
      });
    }
    if (start + 1024 < frameCount) await new Promise<void>((resolve) => setTimeout(resolve, 0));
  }
  signal.throwIfAborted();
  await assertCurrent(signal);
  signal.throwIfAborted();
  return {
    firstFrame: grid.firstFrame,
    endFrame: grid.endFrame,
    sampleRate: outputSampleRate,
    channels,
  };
}
