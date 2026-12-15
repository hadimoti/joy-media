import type { ExtractedWaveformPeaks, WaveformPeakIdentity } from '@joy-media/audio-core';
import type { WaveformPeakCache } from './waveform-peak-cache.js';
import { extractDesktopWavWaveformPeaks } from './waveform-wav-extraction.js';

/** Internal source-owner binding. Never a renderer request shape. */
export interface VerifiedWaveformSource {
  readonly path: string;
  readonly identity: WaveformPeakIdentity;
  readonly isCurrent: () => boolean;
  readonly revalidate?: () => Promise<boolean>;
}

export async function readDesktopWaveformPeaks(
  cache: WaveformPeakCache,
  source: VerifiedWaveformSource,
  signal: AbortSignal,
): Promise<ExtractedWaveformPeaks> {
  const identity = { ...source.identity };
  const path = source.path;
  const current = () => !signal.aborted && source.isCurrent();
  const bytes = await cache.get(
    identity,
    current,
    async () => {
      const { sha256, sourceBytes, durationUs } = identity;
      const result = await extractDesktopWavWaveformPeaks(
        path,
        { sha256, sourceBytes, durationUs },
        signal,
      );
      // Cache validation checks every packed identity field, including channel
      // count, stream, decoder generation and exact PCM frame count.
      return result.bytes;
    },
    source.revalidate,
  );
  signal.throwIfAborted();
  if (!source.isCurrent()) throw new DOMException('Waveform owner changed', 'AbortError');
  return { identity, bytes };
}
