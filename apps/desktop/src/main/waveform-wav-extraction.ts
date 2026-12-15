import { Worker } from 'node:worker_threads';
import {
  WaveformWavError,
  type ExtractedWaveformPeaks,
  type WaveformWavWitness,
  type WaveformWavWorkerReply,
} from '@joy-media/audio-core';

/** Main-process only. Resolve the file and witness via the source owner first. */
export async function extractDesktopWavWaveformPeaks(
  sourcePath: string,
  witness: WaveformWavWitness,
  signal?: AbortSignal,
): Promise<ExtractedWaveformPeaks> {
  signal?.throwIfAborted();
  const worker = new Worker(new URL('./waveform-wav-worker.js', import.meta.url), {
    workerData: { sourcePath, witness },
  });
  let removeAbort: (() => void) | undefined;
  let peaks: ExtractedWaveformPeaks;
  try {
    peaks = await new Promise<ExtractedWaveformPeaks>((resolve, reject) => {
      const onAbort = (): void => reject(signal?.reason);
      removeAbort = () => signal?.removeEventListener('abort', onAbort);
      signal?.addEventListener('abort', onAbort, { once: true });
      worker.on('error', () => reject(new WaveformWavError('WAV_INVALID')));
      worker.once('exit', () => reject(new WaveformWavError('WAV_INVALID')));
      worker.once('message', (message: WaveformWavWorkerReply) => {
        if (message.ok) resolve(message.peaks);
        else reject(new WaveformWavError(message.code));
      });
    });
  } finally {
    removeAbort?.();
    await worker.terminate();
  }
  signal?.throwIfAborted();
  return peaks;
}
