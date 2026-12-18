import {
  WaveformWavError,
  type ExtractedWaveformPeaks,
  type WaveformWavWorkerReply,
  type WaveformWavWitness,
} from '@joy-media/audio-core';

export async function extractBrowserWavWaveformPeaks(
  blob: Blob,
  witness: WaveformWavWitness,
  signal?: AbortSignal,
): Promise<ExtractedWaveformPeaks> {
  signal?.throwIfAborted();
  if (blob.size !== witness.sourceBytes) throw new WaveformWavError('WAV_SOURCE_CHANGED');
  const worker = new Worker(new URL('./waveform-wav.worker.ts', import.meta.url), {
    type: 'module',
  });
  let removeAbort: (() => void) | undefined;
  try {
    const peaks = await new Promise<ExtractedWaveformPeaks>((resolve, reject) => {
      const onAbort = (): void => reject(signal?.reason);
      removeAbort = () => signal?.removeEventListener('abort', onAbort);
      signal?.addEventListener('abort', onAbort, { once: true });
      worker.onerror = () => reject(new WaveformWavError('WAV_INVALID'));
      worker.onmessageerror = () => reject(new WaveformWavError('WAV_INVALID'));
      worker.onmessage = ({ data }: MessageEvent<WaveformWavWorkerReply>) => {
        if (data.ok) resolve(data.peaks);
        else reject(new WaveformWavError(data.code));
      };
      worker.postMessage({ blob, witness });
    });
    signal?.throwIfAborted();
    return peaks;
  } finally {
    removeAbort?.();
    worker.onmessage = null;
    worker.onerror = null;
    worker.onmessageerror = null;
    worker.terminate();
  }
}
