import type { VideoClip } from '@joy-media/project-schema';
import { remappedAudioOutputFrames, renderRemappedAudio } from './export-audio.js';
import { abortable } from './export-seek-target.js';
import { openVerifiedRemappedAudio } from './export-saved-remapped-audio.js';
import type { ExportMediaSource } from './project-media-resolver.js';
import { remappedAudioBlocks, type RemappedAudioBlock } from './remapped-audio-blocks.js';

const MAX_QUEUED_NODES = 3;

interface RemappedPreviewPlayback {
  readonly finished: Promise<void>;
}

/** Start the Monitor clock once, then fill its bounded queue with absolute-frame PCM windows. */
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
}): Promise<RemappedPreviewPlayback | undefined> {
  signal.throwIfAborted();
  const speed = clip.speedCurve;
  const endUs = clip.startUs + clip.durationUs;
  if (speed?.kind !== 'video' || speed.audioSampleRate === undefined) return;
  if (!Number.isSafeInteger(playheadUs)) throw new RangeError('Invalid audio preview seek time');
  if (playheadUs < clip.startUs || playheadUs >= endUs) return;

  const sampleRate = context.sampleRate;
  const selection = { rootRange: { startUs: playheadUs, endUs } };
  const { firstFrame, endFrame } = remappedAudioOutputFrames(clip, sampleRate, selection);
  if (firstFrame === endFrame) return;

  const controller = new AbortController();
  const current = controller.signal;
  const nodes = new Map<AudioBufferSourceNode, boolean>();
  let disposeDecoder: (() => void) | undefined;
  let wake: (() => void) | undefined;

  function notifyProgress() {
    const resume = wake;
    wake = undefined;
    resume?.();
  }
  function waitForProgress(): Promise<void> {
    return new Promise((resume) => {
      wake = resume;
    });
  }
  function release(node: AudioBufferSourceNode, stop: boolean) {
    const started = nodes.get(node);
    if (started === undefined) return;
    nodes.delete(node);
    node.onended = null;
    try {
      if (stop && started) node.stop();
    } finally {
      node.disconnect();
      notifyProgress();
    }
  }
  function close() {
    signal.removeEventListener('abort', close);
    controller.abort(signal.reason);
    for (const node of nodes.keys()) release(node, true);
    disposeDecoder?.();
    disposeDecoder = undefined;
    notifyProgress();
  }

  signal.addEventListener('abort', close, { once: true });
  try {
    const opening = openVerifiedRemappedAudio({
      clip,
      source,
      revision,
      replacementAssetId: undefined,
      signal: current,
      assertCurrent: (request) => abortable(assertCurrent(request), request),
    }).then((input) => {
      if (input.status === 'ready') {
        if (current.aborted) input.dispose();
        else disposeDecoder = input.dispose;
      }
      return input;
    });
    const input = await abortable(opening, current);
    if (input.status !== 'ready') {
      close();
      return;
    }
    const decoder = input;
    const blocks = remappedAudioBlocks(clip, decoder.sampleRate, sampleRate, selection);
    const phaseUs = BigInt(firstFrame) * 1_000_000n - BigInt(playheadUs) * BigInt(sampleRate);
    const phaseSeconds = Number(phaseUs) / (sampleRate * 1_000_000);
    let next = blocks.next();
    let anchor: number | undefined;

    async function readBuffer(block: RemappedAudioBlock): Promise<AudioBuffer> {
      current.throwIfAborted();
      const decoded = await abortable(
        decoder.read({ startSample: block.startSample, endSample: block.endSample }),
        current,
      );
      current.throwIfAborted();
      if (decoded.status !== 'complete')
        throw new Error('Remapped preview has missing audio coverage');
      const channels = await renderRemappedAudio(
        decoded.channels,
        decoder.sampleRate,
        sampleRate,
        clip,
        decoded.firstSample,
        current,
        { ...selection, frames: block },
      );
      current.throwIfAborted();
      const frames = block.endFrame - block.firstFrame;
      if (
        channels.length < 1 ||
        channels.length > 2 ||
        channels.some((data) => data.length !== frames)
      )
        throw new Error('Invalid remapped preview audio buffer');
      const buffer = context.createBuffer(channels.length, frames, sampleRate);
      channels.forEach((pcm, index) => buffer.getChannelData(index).set(pcm));
      return buffer;
    }

    function schedule(block: RemappedAudioBlock, buffer: AudioBuffer) {
      current.throwIfAborted();
      const node = context.createBufferSource();
      nodes.set(node, false);
      node.buffer = buffer;
      node.playbackRate.value = 1;
      node.onended = () => release(node, false);
      node.connect(destination);
      current.throwIfAborted();

      const now = context.currentTime;
      anchor ??= now + phaseSeconds;
      const when = anchor + (block.firstFrame - firstFrame) / sampleRate;
      if (when < now) throw new Error('The remapped preview audio window arrived too late');
      node.start(when);
      nodes.set(node, true);
    }

    // Decode one window ahead before starting so the first refill has playback time to finish.
    const queued: { block: RemappedAudioBlock; buffer: AudioBuffer }[] = [];
    while (!next.done && queued.length < MAX_QUEUED_NODES - 1) {
      const block = next.value;
      queued.push({ block, buffer: await readBuffer(block) });
      next = blocks.next();
    }
    await abortable(assertCurrent(current), current);
    current.throwIfAborted();
    for (const { block, buffer } of queued) schedule(block, buffer);

    const finished = (async () => {
      try {
        while (!next.done) {
          while (nodes.size >= MAX_QUEUED_NODES && !current.aborted) await waitForProgress();
          current.throwIfAborted();
          const block = next.value;
          const buffer = await readBuffer(block);
          await abortable(assertCurrent(current), current);
          schedule(block, buffer);
          next = blocks.next();
        }
        while (nodes.size > 0 && !current.aborted) await waitForProgress();
      } catch (error) {
        if (!current.aborted) throw error;
      } finally {
        close();
      }
    })();
    return { finished };
  } catch (error) {
    close();
    throw error;
  }
}
