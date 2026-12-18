import type { WaveformPeakResult, WaveformPeakSourceRequest } from '@joy-media/audio-core';
import { requestDesktopWaveformPeaks } from './desktop-client.js';

/** Retry transient host saturation within the caller's shared, cancellable task. */
export async function requestWaveformWithRetry(
  source: WaveformPeakSourceRequest,
  signal: AbortSignal,
): Promise<WaveformPeakResult> {
  const delays = [150, 300, 600];
  for (let attempt = 0; ; attempt++) {
    if (signal.aborted) return { kind: 'cancelled' };
    const result = await requestDesktopWaveformPeaks(source, signal);
    if (signal.aborted) return { kind: 'cancelled' };
    if (result.kind !== 'busy' || attempt >= delays.length) return result;
    const continued = await new Promise<boolean>((resolve) => {
      const finish = (value: boolean) => {
        clearTimeout(timer);
        signal.removeEventListener('abort', abort);
        resolve(value);
      };
      const abort = () => finish(false);
      const timer = setTimeout(() => finish(true), delays[attempt]);
      signal.addEventListener('abort', abort, { once: true });
      if (signal.aborted) abort();
    });
    if (!continued) return { kind: 'cancelled' };
  }
}
