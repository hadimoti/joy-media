import type { WaveformBucket, WaveformPeakIdentity } from '@joy-media/audio-core';
import type { VideoClip } from '@joy-media/project-schema';
import { openStrictExportAudioWindowSession } from './export-audio-window.js';
import { predictClipWaveformPixels } from './timeline-waveform-pixels.js';

const MAX_FINE_WINDOW_US = 30_000_000;
const MAX_FINE_CHUNK_US = 250_000;

/** A bounded, source-backed ordinary audio window; unsupported windows keep the coarse preview. */
export async function decodeTimelineFineWaveform(
  blob: Blob,
  clip: VideoClip,
  interval: { readonly startUs: number; readonly endUs: number },
  count: number,
  signal: AbortSignal,
  verifiedClock?: Pick<WaveformPeakIdentity, 'sampleRate' | 'sampleCount'>,
): Promise<readonly (WaveformBucket | undefined)[] | undefined> {
  signal.throwIfAborted();
  const span = interval.endUs - interval.startUs;
  const rate = clip.playbackRate ?? 1;
  if (
    clip.timeRemap !== undefined ||
    clip.speedCurve !== undefined ||
    !Number.isSafeInteger(interval.startUs) ||
    !Number.isSafeInteger(interval.endUs) ||
    interval.startUs < 0 ||
    interval.endUs > clip.durationUs ||
    span <= 0 ||
    span > MAX_FINE_WINDOW_US ||
    !Number.isFinite(rate) ||
    rate <= 0 ||
    span * rate > MAX_FINE_WINDOW_US ||
    !Number.isSafeInteger(count) ||
    count < 1 ||
    count > 512 ||
    !Number.isSafeInteger(clip.startUs + interval.endUs)
  )
    return undefined;
  // Split on visible bar boundaries so each read and its PCM stay bounded.
  const maxChunkUs = Math.floor(MAX_FINE_CHUNK_US / Math.max(1, rate));
  const whole = Math.floor(span / count);
  const remainder = span % count;
  const edge = (index: number) =>
    interval.startUs + whole * index + Math.ceil((remainder * index) / count);
  const chunks: { start: number; end: number }[] = [];
  for (let first = 0; first < count;) {
    let end = first + 1;
    if (edge(end) <= edge(first) || edge(end) - edge(first) > maxChunkUs) return undefined;
    while (end < count && edge(end + 1) - edge(first) <= maxChunkUs) end++;
    chunks.push({ start: first, end });
    first = end;
  }
  const source = await openStrictExportAudioWindowSession({
    blob,
    signal,
    label: 'timeline waveform',
  });
  if (source.status !== 'ready') return undefined;
  try {
    if (verifiedClock && source.sampleRate !== verifiedClock.sampleRate) return undefined;
    const verifiedSource = verifiedClock
      ? { ...source, sampleCount: verifiedClock.sampleCount }
      : source;
    const bars: (WaveformBucket | undefined)[] = [];
    for (const { start, end } of chunks) {
      signal.throwIfAborted();
      const result = await predictClipWaveformPixels({
        clip,
        source: verifiedSource,
        signal,
        window: {
          startUs: clip.startUs + interval.startUs,
          endUs: clip.startUs + interval.endUs,
          sampleRate: source.sampleRate,
          pixels: count,
        },
        pixelSlice: { first: start, end },
      });
      signal.throwIfAborted();
      if (result.kind !== 'ready') return undefined;
      bars.push(...result.pixels);
    }
    return bars;
  } finally {
    source.dispose();
  }
}
