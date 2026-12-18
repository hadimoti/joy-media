import {
  WaveformWavError,
  type WaveformPeakIdentity,
  type WaveformWavErrorCode,
  type WaveformWavWitness,
} from '@joy-media/audio-core';
import type { TimeRemapV2 } from '@joy-media/project-schema';
import {
  fineWaveformFrameRange,
  MAX_FINE_WAVEFORM_FRAMES,
  type FineWaveformWindow,
} from './fine-waveform-window.js';
import { fineWaveformIntervals } from './timeline-waveform.js';

type OutputInterval = { readonly startUs: number; readonly endUs: number };
type RemapWindow = Omit<ReturnType<typeof fineWaveformIntervals>[number], 'startUs' | 'endUs'> &
  ReturnType<typeof fineWaveformFrameRange>;
export type FineWaveformRemapResult =
  | {
      readonly kind: 'ready' | 'silent';
      readonly segments: readonly (RemapWindow & { readonly channels: readonly Float32Array[] })[];
    }
  | { readonly kind: 'empty' | 'stale' | 'unsupported' | 'offline' };

interface RemapRead {
  readonly generation: number;
  readonly windows: readonly RemapWindow[];
  readonly resolve: (result: FineWaveformRemapResult) => void;
}

function remapWindows(
  identity: WaveformPeakIdentity,
  remap: TimeRemapV2,
  interval: OutputInterval,
) {
  const windows: RemapWindow[] = [];
  let frames = 0;
  for (const { startUs, endUs, ...output } of fineWaveformIntervals(
    remap,
    interval.startUs,
    interval.endUs,
  )) {
    const range = fineWaveformFrameRange(identity, { startUs, endUs }, true);
    if (range.startFrame === range.endFrame) continue;
    frames += range.endFrame - range.startFrame;
    if (frames > MAX_FINE_WAVEFORM_FRAMES) throw new RangeError('Waveform window budget exceeded');
    windows.push({ ...output, ...range });
  }
  return windows;
}

type Reply =
  | { kind: 'verified'; identity: WaveformPeakIdentity }
  | { kind: 'pcm'; channels: Float32Array[] }
  | { kind: 'error'; code: WaveformWavErrorCode };

export async function openFineWaveformSource(
  blob: Blob,
  witness: WaveformWavWitness,
  signal: AbortSignal,
) {
  signal.throwIfAborted();
  if (blob.size !== witness.sourceBytes) throw new WaveformWavError('WAV_SOURCE_CHANGED');
  const worker = new Worker(new URL('./fine-waveform.worker.ts', import.meta.url), {
    type: 'module',
  });
  let closed = false;
  let pendingRemap: RemapRead | undefined;
  let rejectPending: ((reason: unknown) => void) | undefined;
  const close = () => {
    if (closed) return;
    closed = true;
    signal.removeEventListener('abort', close);
    pendingRemap?.resolve({ kind: 'stale' });
    pendingRemap = undefined;
    worker.terminate();
    rejectPending?.(signal.reason ?? new DOMException('Source closed', 'AbortError'));
  };
  signal.addEventListener('abort', close, { once: true });
  const send = async (message: unknown) => {
    signal.throwIfAborted();
    if (closed || rejectPending) throw new Error('Waveform source is closed or busy');
    try {
      return await new Promise<Reply>((resolve, reject) => {
        rejectPending = reject;
        worker.onerror = worker.onmessageerror = () => reject(new WaveformWavError('WAV_INVALID'));
        worker.onmessage = ({ data }: MessageEvent<Reply>) =>
          data.kind === 'error' ? reject(new WaveformWavError(data.code)) : resolve(data);
        worker.postMessage(message);
      });
    } finally {
      rejectPending = undefined;
      worker.onmessage = worker.onerror = worker.onmessageerror = null;
    }
  };
  try {
    const reply = await send({ blob, witness });
    signal.throwIfAborted();
    if (reply.kind !== 'verified') throw new WaveformWavError('WAV_INVALID');
    const identity = Object.freeze(reply.identity);
    let lastRemapGeneration = -1;
    let readingRemap = false;
    const isCurrent = (generation: number) => !closed && generation === lastRemapGeneration;
    const performRemap = async ({
      generation,
      windows,
    }: RemapRead): Promise<FineWaveformRemapResult> => {
      const segments: (RemapWindow & { channels: readonly Float32Array[] })[] = [];
      let silent = true;
      try {
        for (const { startFrame, endFrame, ...output } of windows) {
          if (!isCurrent(generation)) return { kind: 'stale' };
          const result = await send({ startFrame, endFrame });
          if (!isCurrent(generation)) return { kind: 'stale' };
          if (
            result.kind !== 'pcm' ||
            result.channels.length !== identity.channels ||
            result.channels.some(
              (lane) =>
                !(lane instanceof Float32Array) ||
                lane.length !== endFrame - startFrame ||
                lane.some((sample) => !Number.isFinite(sample)),
            )
          )
            throw new WaveformWavError('WAV_INVALID');
          for (const lane of result.channels) {
            if (silent && lane.some((sample) => sample !== 0)) silent = false;
            if (output.reverse) lane.reverse();
          }
          segments.push({ ...output, startFrame, endFrame, channels: result.channels });
        }
        return { kind: silent ? 'silent' : 'ready', segments };
      } catch (error) {
        if (!isCurrent(generation)) return { kind: 'stale' };
        close();
        return {
          kind:
            error instanceof WaveformWavError && error.code !== 'WAV_SOURCE_CHANGED'
              ? 'unsupported'
              : 'offline',
        };
      }
    };
    // Keep at most one active read and one latest desired window. Stale reads
    // finish their current worker request before handing the worker to the next.
    const drainRemap = () => {
      if (closed || rejectPending || readingRemap || !pendingRemap) return;
      const read = pendingRemap;
      pendingRemap = undefined;
      readingRemap = true;
      void performRemap(read).then((result) => {
        readingRemap = false;
        read.resolve(
          isCurrent(read.generation) || result.kind === 'offline' || result.kind === 'unsupported'
            ? result
            : { kind: 'stale' },
        );
        drainRemap();
      });
    };
    return {
      identity,
      close,
      /** Read measured source PCM for a clip-local output window in playback order. */
      async readRemapped(
        generation: number,
        remap: TimeRemapV2,
        interval: OutputInterval,
      ): Promise<FineWaveformRemapResult> {
        if (closed || !Number.isSafeInteger(generation) || generation <= lastRemapGeneration)
          return { kind: 'stale' };
        lastRemapGeneration = generation;
        pendingRemap?.resolve({ kind: 'stale' });
        pendingRemap = undefined;
        let windows: readonly RemapWindow[];
        try {
          windows = remapWindows(identity, remap, interval);
        } catch (error) {
          if (error instanceof RangeError) return { kind: 'unsupported' };
          throw error;
        }
        if (windows.length === 0) return { kind: 'empty' };
        return new Promise((resolve) => {
          pendingRemap = { generation, windows, resolve };
          drainRemap();
        });
      },
      async read(
        view: FineWaveformWindow,
        generation: number,
        interval: { startUs: number; endUs: number },
      ) {
        signal.throwIfAborted();
        if (closed || rejectPending || readingRemap || pendingRemap)
          throw new Error('Waveform source is closed or busy');
        const request = view.begin(identity, generation, interval);
        try {
          const result = await send({ startFrame: request.startFrame, endFrame: request.endFrame });
          signal.throwIfAborted();
          if (closed || result.kind !== 'pcm') throw new WaveformWavError('WAV_INVALID');
          return view.finish(request, result);
        } catch (error) {
          view.finish(request, {
            kind: error instanceof WaveformWavError ? 'unsupported' : 'offline',
          });
          close();
          throw error;
        } finally {
          drainRemap();
        }
      },
    };
  } catch (error) {
    close();
    throw error;
  }
}
