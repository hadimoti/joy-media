import type { VideoClip } from '@joy-media/project-schema';
import {
  remappedAudioSourceWindow,
  renderRemappedAudio,
  silentExportAudioChannels,
} from './export-audio.js';
import { decodeStrictExportAudioWindow } from './export-audio-window.js';
import type { ExportMediaSource } from './project-media-resolver.js';

/** Prepare only revision-bound folder originals; every await is followed by a fresh guard. */
export async function prepareSavedRemappedAudio(options: {
  readonly clip: VideoClip;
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
  const response = await fetch(source.url, { signal, cache: 'no-store' });
  if (!response.ok) throw new Error('Saved original audio is unavailable');
  const blob = await response.blob();
  signal.throwIfAborted();
  const decoded = await decodeStrictExportAudioWindow({
    blob,
    signal,
    label: clip.assetId,
    sourceWindow: (rate) => remappedAudioSourceWindow(clip, rate, outputSampleRate),
  });
  signal.throwIfAborted();
  if (decoded.status === 'no-audio' && clip.speedCurve?.kind === 'video') {
    await assertCurrent(signal);
    signal.throwIfAborted();
    return silentExportAudioChannels(clip, outputSampleRate);
  }
  if (decoded.status !== 'complete')
    throw new Error('Time-remapped audio has missing decoded coverage');
  const channels = await renderRemappedAudio(
    decoded.channels,
    decoded.sampleRate,
    outputSampleRate,
    clip,
    decoded.firstSample,
    signal,
  );
  await assertCurrent(signal);
  signal.throwIfAborted();
  return channels;
}
