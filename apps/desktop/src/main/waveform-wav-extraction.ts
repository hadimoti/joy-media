import { Worker } from 'node:worker_threads';
import {
  WaveformWavError,
  type ExtractedWaveformPeaks,
  type VerifiedWaveformWavScan,
  type WaveformWavErrorCode,
  type WaveformWavWitness,
} from '@joy-media/audio-core';

export type DesktopWaveformWavReply =
  | { readonly kind: 'peaks'; readonly peaks: ExtractedWaveformPeaks }
  | { readonly kind: 'scan'; readonly scan: VerifiedWaveformWavScan }
  | { readonly kind: 'failure'; readonly code: WaveformWavErrorCode };

/** Main-process only. Resolve the file and witness via the source owner first. */
export async function extractDesktopWavWaveformPeaks(
  sourcePath: string,
  witness: WaveformWavWitness,
  signal?: AbortSignal,
): Promise<ExtractedWaveformPeaks> {
  const result = await runDesktopWavWorker('peaks', sourcePath, witness, signal);
  if (result.kind !== 'peaks') throw new WaveformWavError('WAV_INVALID');
  return result.peaks;
}

/** Main-process only. Derives the exact cache identity from the entire witnessed WAV. */
export async function inspectDesktopWavWaveformSource(
  sourcePath: string,
  witness: WaveformWavWitness,
  signal?: AbortSignal,
): Promise<VerifiedWaveformWavScan> {
  const result = await runDesktopWavWorker('scan', sourcePath, witness, signal);
  if (result.kind !== 'scan') throw new WaveformWavError('WAV_INVALID');
  return result.scan;
}

async function runDesktopWavWorker(
  operation: 'peaks' | 'scan',
  sourcePath: string,
  witness: WaveformWavWitness,
  signal?: AbortSignal,
): Promise<Exclude<DesktopWaveformWavReply, { kind: 'failure' }>> {
  signal?.throwIfAborted();
  const worker = new Worker(new URL('./waveform-wav-worker.js', import.meta.url), {
    workerData: { operation, sourcePath, witness },
  });
  let removeAbort: (() => void) | undefined;
  let result: Exclude<DesktopWaveformWavReply, { kind: 'failure' }>;
  try {
    result = await new Promise<Exclude<DesktopWaveformWavReply, { kind: 'failure' }>>(
      (resolve, reject) => {
        const onAbort = (): void => reject(signal?.reason);
        removeAbort = () => signal?.removeEventListener('abort', onAbort);
        signal?.addEventListener('abort', onAbort, { once: true });
        worker.on('error', () => reject(new WaveformWavError('WAV_INVALID')));
        worker.once('exit', () => reject(new WaveformWavError('WAV_INVALID')));
        worker.once('message', (message: DesktopWaveformWavReply) => {
          if (message.kind === 'failure') reject(new WaveformWavError(message.code));
          else resolve(message);
        });
      },
    );
  } finally {
    removeAbort?.();
    await worker.terminate();
  }
  signal?.throwIfAborted();
  return result;
}
