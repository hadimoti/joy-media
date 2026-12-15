import {
  WaveformWavError,
  type WaveformPeakIdentity,
  type WaveformWavErrorCode,
  type WaveformWavWitness,
} from '@joy-media/audio-core';
import type { FineWaveformWindow } from './fine-waveform-window.js';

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
  let rejectPending: ((reason: unknown) => void) | undefined;
  const close = () => {
    if (closed) return;
    closed = true;
    signal.removeEventListener('abort', close);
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
    return {
      identity,
      close,
      async read(
        view: FineWaveformWindow,
        generation: number,
        interval: { startUs: number; endUs: number },
      ) {
        signal.throwIfAborted();
        if (closed || rejectPending) throw new Error('Waveform source is closed or busy');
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
        }
      },
    };
  } catch (error) {
    close();
    throw error;
  }
}
