import type { VideoClip } from '@joy-media/project-schema';
import {
  renderRemappedAudio,
  remappedAudioOutputFrames,
  type RemappedAudioSelection,
} from './export-audio.js';
import { remappedAudioBlocks } from './remapped-audio-blocks.js';
import { openStrictExportAudioWindowSession } from './export-audio-window.js';
import type { ExportMediaSource } from './project-media-resolver.js';

const MAX_OUTPUT_FRAMES = 1_000_000;

/** Prepare only revision-bound folder originals; every await is followed by a fresh guard. */
export async function prepareSavedRemappedAudio(options: {
  readonly clip: VideoClip;
  readonly selection?: RemappedAudioSelection;
  readonly muted?: boolean;
  readonly source: ExportMediaSource;
  readonly revision: string | undefined;
  readonly replacementAssetId: string | undefined;
  readonly outputSampleRate: number;
  readonly signal: AbortSignal;
  readonly assertCurrent: (signal: AbortSignal) => Promise<void>;
}): Promise<readonly Float32Array[]> {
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
  await assertCurrent(signal);
  signal.throwIfAborted();
  const { firstFrame, endFrame } = remappedAudioOutputFrames(
    clip,
    outputSampleRate,
    options.selection,
  );
  if (options.muted || firstFrame === endFrame) return [new Float32Array(0)];
  const length = endFrame - firstFrame;
  const response = await fetch(source.url, { signal, cache: 'no-store' });
  if (!response.ok) throw new Error('Saved original audio is unavailable');
  const blob = await response.blob();
  signal.throwIfAborted();
  const session = await openStrictExportAudioWindowSession({ blob, signal, label: clip.assetId });
  if (session.status === 'no-audio') {
    signal.throwIfAborted();
    if (clip.speedCurve?.kind !== 'video')
      throw new Error('Time-remapped audio has missing decoded coverage');
    await assertCurrent(signal);
    signal.throwIfAborted();
    // The mixer already skips empty channels. A long video-only curve has no PCM to allocate.
    return [new Float32Array(length <= MAX_OUTPUT_FRAMES ? length : 0)];
  }
  try {
    // The mixer still consumes a complete output buffer, even though source reads are bounded.
    if (length > MAX_OUTPUT_FRAMES) throw new RangeError('Remapped audio output is too long');
    let output: Float32Array[] | undefined;
    let lastYield = performance.now();
    for (const block of remappedAudioBlocks(
      clip,
      session.sampleRate,
      outputSampleRate,
      options.selection,
    )) {
      signal.throwIfAborted();
      const decoded = await session.read({
        startSample: block.startSample,
        endSample: block.endSample,
      });
      signal.throwIfAborted();
      if (decoded.status !== 'complete')
        throw new Error('Time-remapped audio has missing decoded coverage');
      const channels = await renderRemappedAudio(
        decoded.channels,
        session.sampleRate,
        outputSampleRate,
        clip,
        decoded.firstSample,
        signal,
        { ...options.selection, frames: block },
      );
      signal.throwIfAborted();
      output ??= channels.map(() => new Float32Array(length));
      if (channels.length !== output.length)
        throw new Error('Audio channel count changed while decoding');
      channels.forEach((channel, index) =>
        output![index]!.set(channel, block.firstFrame - firstFrame),
      );
      if (block.endFrame < endFrame && performance.now() - lastYield >= 6) {
        await new Promise<void>((resolve) => setTimeout(resolve, 0));
        lastYield = performance.now();
      }
    }
    if (!output) throw new Error('Time-remapped audio has missing decoded coverage');
    await assertCurrent(signal);
    signal.throwIfAborted();
    return output;
  } finally {
    session.dispose();
  }
}
