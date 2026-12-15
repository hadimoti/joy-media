import type { VideoClip } from '@joy-media/project-schema';
import { remappedAudioOutputFrames } from './export-audio.js';
import { prepareSavedRemappedAudio } from './export-saved-remapped-audio.js';
import type { ExportMediaSource } from './project-media-resolver.js';

/** Decode the remaining saved remap and schedule PCM in the Monitor audio graph. */
export async function startRemappedPreviewAudio({
  clip,
  playheadUs,
  context,
  destination,
  source,
  revision,
  signal,
  assertCurrent,
}: {
  readonly clip: VideoClip;
  readonly playheadUs: number;
  readonly context: AudioContext;
  readonly destination: AudioNode;
  readonly source: ExportMediaSource;
  readonly revision: string;
  readonly signal: AbortSignal;
  readonly assertCurrent: (signal: AbortSignal) => Promise<void>;
}): Promise<void> {
  signal.throwIfAborted();
  const speed = clip.speedCurve;
  const endUs = clip.startUs + clip.durationUs;
  if (speed?.kind !== 'video' || speed.audioSampleRate === undefined) return;
  if (!Number.isSafeInteger(playheadUs)) throw new RangeError('Invalid audio preview seek time');
  if (playheadUs < clip.startUs || playheadUs >= endUs) return;

  const sampleRate = context.sampleRate;
  const selection = { rootRange: { startUs: playheadUs, endUs } };
  const { firstFrame, endFrame } = remappedAudioOutputFrames(clip, sampleRate, selection);
  const frames = endFrame - firstFrame;
  if (frames === 0) return;

  const channels = await prepareSavedRemappedAudio({
    clip,
    selection,
    source,
    revision,
    replacementAssetId: undefined,
    outputSampleRate: sampleRate,
    signal,
    assertCurrent,
  });
  signal.throwIfAborted();
  if (channels.length < 1 || channels.length > 2 || channels.some((data) => data.length !== frames))
    throw new Error('Invalid remapped preview audio buffer');
  const buffer = context.createBuffer(channels.length, frames, sampleRate);
  channels.forEach((pcm, index) => buffer.getChannelData(index).set(pcm));

  await assertCurrent(signal);
  signal.throwIfAborted();
  const node = context.createBufferSource();
  let started = false;
  let closed = false;
  function close(stop: boolean) {
    if (closed) return;
    closed = true;
    signal.removeEventListener('abort', onAbort);
    node.onended = null;
    try {
      if (stop && started) node.stop();
    } finally {
      node.disconnect();
    }
  }
  function onAbort() {
    close(true);
  }

  try {
    node.buffer = buffer;
    node.playbackRate.value = 1;
    node.onended = () => close(false);
    signal.addEventListener('abort', onAbort, { once: true });
    node.connect(destination);
    signal.throwIfAborted();
    const phaseUs = BigInt(firstFrame) * 1_000_000n - BigInt(playheadUs) * BigInt(sampleRate);
    node.start(context.currentTime + Number(phaseUs) / (sampleRate * 1_000_000));
    started = true;
  } catch (error) {
    close(true);
    throw error;
  }
}
