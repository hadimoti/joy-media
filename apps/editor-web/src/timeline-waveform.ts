import type { PackedWaveformPeaks, WaveformBucket } from '@joy-media/audio-core';
import {
  MAX_SPEED_CURVE_REMAP_KEYS,
  sampleTimeRemap,
  sourceTimeAtVideoClipTime,
  type TimeRemapV2,
  validateTimeRemap,
} from '@joy-media/project-schema';
import { sampleTimelineMediaSource, type TimelineElementMediaSource } from './timeline-media.js';
import { projectedTimeRemapOffsetUs } from './timeline-nested-playback.js';

export const MAX_TIMELINE_WAVEFORM_BARS = 512;

/** Exact integer source boundary to bin index; BigInt is needed only for large products. */
function sourceBucketBoundary(
  timeUs: number,
  durationUs: number,
  bins: number,
  roundUp: boolean,
): number {
  const product = timeUs * bins;
  if (Number.isSafeInteger(product)) {
    const remainder = product % durationUs;
    return (product - remainder) / durationUs + (roundUp && remainder !== 0 ? 1 : 0);
  }
  const numerator = BigInt(timeUs) * BigInt(bins);
  const denominator = BigInt(durationUs);
  const quotient = numerator / denominator;
  return Number(quotient + (roundUp && numerator % denominator !== 0n ? 1n : 0n));
}

/** Aggregate every source bucket intersecting each displayed output interval. */
export function aggregateTimelineWaveform(
  peaks: readonly WaveformBucket[],
  sourceDurationUs: number | undefined,
  media: Omit<TimelineElementMediaSource, 'assetId'> | undefined,
  count: number,
  window?: { readonly startUs: number; readonly endUs: number },
): readonly (WaveformBucket | undefined)[] | undefined {
  if (
    !peaks.length ||
    !Number.isSafeInteger(count) ||
    count < 1 ||
    count > MAX_TIMELINE_WAVEFORM_BARS
  )
    return undefined;
  const known =
    sourceDurationUs !== undefined &&
    Number.isSafeInteger(sourceDurationUs) &&
    sourceDurationUs > 0;
  if (media !== undefined && !known) return undefined;
  const duration = known ? sourceDurationUs : peaks.length;
  if (
    media !== undefined &&
    (!Number.isSafeInteger(media.durationUs) ||
      media.durationUs < 1 ||
      !Number.isSafeInteger(media.sourceInUs) ||
      media.sourceInUs < 0 ||
      (media.mappingClip !== undefined && media.mappingClip.durationUs !== media.durationUs))
  )
    return undefined;
  if (
    window !== undefined &&
    (media === undefined ||
      !Number.isSafeInteger(window.startUs) ||
      !Number.isSafeInteger(window.endUs) ||
      window.startUs < 0 ||
      window.endUs > media.durationUs ||
      window.endUs <= window.startUs)
  )
    return undefined;
  const remap = media?.mappingClip === undefined ? media?.timeRemap : media.mappingClip.timeRemap;
  if (media !== undefined && remap !== undefined)
    return mapRemappedWaveformPeaks(peaks, duration, remap, media.durationUs, count, media, window);
  return Array.from({ length: count }, (_, bar) => {
    let lo: number, hi: number;
    if (media === undefined) {
      lo = (duration * bar) / count;
      hi = (duration * (bar + 1)) / count;
    } else {
      // Match the remapped path: each integer output instant belongs to exactly
      // one half-open bar. Quotient/remainder avoids unsafe duration * bar.
      const offset = window?.startUs ?? 0;
      const span = (window?.endUs ?? media.durationUs) - offset;
      const whole = Math.floor(span / count);
      const remainder = span % count;
      const boundary = (index: number) =>
        offset + whole * index + Math.ceil((remainder * index) / count);
      const first = boundary(bar);
      const after = boundary(bar + 1);
      if (first === after) return undefined;
      const last = after - 1;
      const a = sampleTimelineMediaSource(media, first);
      const b = sampleTimelineMediaSource(media, last);
      if (!Number.isSafeInteger(a) || !Number.isSafeInteger(b)) return undefined;
      lo = Math.min(a, b);
      hi = Math.max(a, b) + 1;
    }
    lo = Math.max(0, lo);
    hi = Math.min(duration, hi);
    if (hi <= lo) return undefined;
    const first =
      media === undefined
        ? Math.floor((bar * peaks.length) / count)
        : sourceBucketBoundary(lo, duration, peaks.length, false);
    const after =
      media === undefined
        ? Math.ceil(((bar + 1) * peaks.length) / count)
        : sourceBucketBoundary(hi, duration, peaks.length, true);
    let min = Infinity,
      max = -Infinity;
    for (let i = first; i < after; i++) {
      min = Math.min(min, peaks[i]!.min);
      max = Math.max(max, peaks[i]!.max);
    }
    return min === Infinity ? undefined : { min, max };
  });
}

/** Project checked source bins onto the visible clip range without allocating an unpacked pyramid. */
export function projectPackedTimelineWaveform(
  peaks: PackedWaveformPeaks,
  media: TimelineElementMediaSource,
  count: number,
  window: { readonly startUs: number; readonly endUs: number },
): readonly (WaveformBucket | undefined)[] | undefined {
  const { startUs, endUs } = window;
  if (
    ![startUs, endUs, count, media.durationUs, media.sourceInUs].every(Number.isSafeInteger) ||
    startUs < 0 ||
    endUs <= startUs ||
    endUs > media.durationUs ||
    count < 1 ||
    count > MAX_TIMELINE_WAVEFORM_BARS ||
    (media.mappingClip !== undefined && media.mappingClip.durationUs !== media.durationUs)
  )
    return undefined;
  const remap = media.mappingClip === undefined ? media.timeRemap : media.mappingClip.timeRemap;
  if (remap)
    return mapRemappedWaveformPeaks(
      [],
      peaks.identity.durationUs,
      remap,
      media.durationUs,
      count,
      media,
      window,
      peaks,
    );

  // Ordinary clips can sample their exclusive endpoint without clamping to the last output instant.
  const { sourceInUs, playbackRate, reversed } = media;
  const timing = media.mappingClip ?? {
    startUs: 0,
    sourceInUs,
    ...(playbackRate === undefined ? {} : { playbackRate }),
    ...(reversed === undefined ? {} : { reversed }),
  };
  const span = endUs - startUs;
  const whole = Math.floor(span / count);
  const remainder = span % count;
  const edge = (index: number) => startUs + whole * index + Math.ceil((remainder * index) / count);
  const duration = peaks.identity.durationUs;
  return Array.from({ length: count }, (_, bar) => {
    const first = edge(bar);
    const after = edge(bar + 1);
    if (first === after) return undefined;
    const a = sourceTimeAtVideoClipTime(timing, timing.startUs + first);
    const b = sourceTimeAtVideoClipTime(timing, timing.startUs + after);
    if (!Number.isSafeInteger(a) || !Number.isSafeInteger(b)) return undefined;
    // Reverse owns the high endpoint. Shift the two integer bounds together and clamp to verified source bounds.
    const rawStart = timing.reversed ? b + 1 : a;
    const rawEnd = timing.reversed ? a + 1 : b;
    const startUs = Math.max(0, Math.min(rawStart, rawEnd));
    const endUs = Math.min(duration, Math.max(rawStart, rawEnd));
    if (endUs <= startUs) return undefined;
    return peaks.extrema({ startUs, endUs });
  });
}

export interface FineWaveformInterval {
  readonly startUs: number;
  readonly endUs: number;
  readonly outputStartUs: number;
  readonly outputEndUs: number;
  readonly reverse: boolean;
}

/** Continuous source sweeps in playback order, excluding output holds and gaps. */
export function fineWaveformIntervals(
  remap: TimeRemapV2,
  startUs: number,
  endUs: number,
  offsetUs = 0,
): FineWaveformInterval[] {
  if (
    !Number.isSafeInteger(startUs) ||
    !Number.isSafeInteger(endUs) ||
    !Number.isSafeInteger(offsetUs) ||
    startUs < 0 ||
    offsetUs < 0 ||
    endUs <= startUs ||
    !Number.isSafeInteger(endUs + offsetUs) ||
    remap.keyframes.length > MAX_SPEED_CURVE_REMAP_KEYS ||
    (remap.direction !== 'forward' && remap.direction !== 'reverse') ||
    remap.keyframes.some((key) => key.interpolation !== 'linear' && key.interpolation !== 'hold') ||
    validateTimeRemap(remap, Number.MAX_SAFE_INTEGER).length > 0
  )
    throw new RangeError('Invalid waveform remap interval');

  const reverse = remap.direction === 'reverse';
  const windows: FineWaveformInterval[] = [];
  let motionStart: number | undefined;
  let motionEnd = 0;
  const flush = () => {
    if (motionStart === undefined) return;
    const a = sampleTimeRemap(remap, motionStart + offsetUs);
    const b = sampleTimeRemap(remap, motionEnd - 1 + offsetUs);
    windows.push({
      startUs: Math.min(a, b),
      endUs: Math.max(a, b) + 1,
      outputStartUs: motionStart,
      outputEndUs: motionEnd,
      reverse,
    });
    motionStart = undefined;
  };
  for (let i = 1; i < remap.keyframes.length; i++) {
    const left = remap.keyframes[i - 1]!;
    const right = remap.keyframes[i]!;
    if (left.interpolation !== 'linear' || left.sourceTimeUs === right.sourceTimeUs) {
      flush();
      continue;
    }
    // The incoming segment owns its right knot, including after a legacy hold.
    const first = Math.max(startUs, (i === 1 ? 0 : left.timeUs + 1) - offsetUs);
    const last = Math.min(endUs - 1, right.timeUs - offsetUs);
    if (first > last) continue;
    motionStart ??= first;
    motionEnd = last + 1;
  }
  flush();
  return windows;
}

/**
 * Source-peak preview in output order. Cached bins summarize entire source intervals.
 * Use bins wholly inside one continuous source sweep, so a bin straddling a skipped
 * span never imports a peak from that span. A held sample has no measured bin here.
 */
export function mapRemappedWaveformPeaks(
  peaks: readonly WaveformBucket[],
  sourceDurationUs: number | undefined,
  remap: TimeRemapV2,
  durationUs: number,
  count: number,
  media?: Omit<TimelineElementMediaSource, 'assetId'>,
  window?: { readonly startUs: number; readonly endUs: number },
  packed?: PackedWaveformPeaks,
): readonly (WaveformBucket | undefined)[] | undefined {
  if (
    sourceDurationUs === undefined ||
    !Number.isSafeInteger(sourceDurationUs) ||
    sourceDurationUs <= 0 ||
    !Number.isSafeInteger(durationUs) ||
    durationUs <= 0 ||
    !Number.isSafeInteger(count) ||
    count < 1 ||
    count > MAX_TIMELINE_WAVEFORM_BARS ||
    (peaks.length === 0 && packed === undefined) ||
    !Number.isSafeInteger(durationUs * count) ||
    !Number.isSafeInteger(sourceDurationUs * peaks.length) ||
    (window !== undefined &&
      (!Number.isSafeInteger(window.startUs) ||
        !Number.isSafeInteger(window.endUs) ||
        window.startUs < 0 ||
        window.endUs > durationUs ||
        window.endUs <= window.startUs))
  )
    return undefined;

  const offsetUs =
    media?.mappingClip === undefined ? 0 : projectedTimeRemapOffsetUs(media.mappingClip);
  const sample = (localUs: number) =>
    media === undefined
      ? sampleTimelineMediaSource({ sourceInUs: 0, durationUs, timeRemap: remap }, localUs)
      : sampleTimelineMediaSource(media, localUs);
  const bars: (WaveformBucket | undefined)[] = Array(count).fill(undefined);
  const bucketWidthUs = packed?.finestBucketUs ?? sourceDurationUs / peaks.length;
  const bucketAt = (timeUs: number) =>
    (Math.max(0, Math.min(timeUs, sourceDurationUs)) * peaks.length) / sourceDurationUs;
  const windowStart = window?.startUs ?? 0;
  const windowEnd = window?.endUs ?? durationUs;
  const windowDuration = windowEnd - windowStart;
  const barAt = (timeUs: number) => Math.floor(((timeUs - windowStart) * count) / windowDuration);
  const barStart = (index: number) => windowStart + Math.ceil((index * windowDuration) / count);

  const addMotion = (startUs: number, endUs: number) => {
    startUs = Math.max(startUs, windowStart);
    endUs = Math.min(endUs, windowEnd);
    if (endUs <= startUs) return;
    const startSample = sample(startUs);
    const endSample = sample(endUs - 1);
    const firstSafeBucket = Math.max(0, Math.ceil(bucketAt(Math.min(startSample, endSample))));
    const afterSafeBucket = Math.min(
      peaks.length,
      Math.floor(bucketAt(Math.max(startSample, endSample) + 1)),
    );
    if (!packed && firstSafeBucket >= afterSafeBucket) return;
    const sweep = {
      startUs: Math.max(0, Math.min(startSample, endSample)),
      endUs: Math.min(sourceDurationUs, Math.max(startSample, endSample) + 1),
    };
    if (sweep.endUs <= sweep.startUs) return;

    const lastBar = barAt(endUs - 1);
    for (let bar = barAt(startUs); bar <= lastBar; bar++) {
      const firstUs = Math.max(startUs, barStart(bar));
      const lastUs = Math.min(endUs, barStart(bar + 1)) - 1;
      if (firstUs > lastUs) continue;
      const firstSample = sample(firstUs);
      const lastSample = sample(lastUs);
      if (packed) {
        const barStartSample = Math.max(0, Math.min(firstSample, lastSample));
        const barEndSample = Math.min(sourceDurationUs, Math.max(firstSample, lastSample) + 1);
        if (barEndSample <= barStartSample) continue;
        const peak = packed.extrema({ startUs: barStartSample, endUs: barEndSample }, sweep);
        if (peak) {
          const previous = bars[bar];
          bars[bar] = previous
            ? { min: Math.min(previous.min, peak.min), max: Math.max(previous.max, peak.max) }
            : peak;
        }
        continue;
      }
      const firstBucket = Math.max(
        firstSafeBucket,
        Math.floor(bucketAt(Math.min(firstSample, lastSample))),
      );
      const afterBucket = Math.min(
        afterSafeBucket,
        Math.ceil(bucketAt(Math.max(firstSample, lastSample) + 1)),
      );
      if (firstBucket >= afterBucket) continue;
      let min = bars[bar]?.min ?? Infinity;
      let max = bars[bar]?.max ?? -Infinity;
      for (let bucket = firstBucket; bucket < afterBucket; bucket++) {
        min = Math.min(min, peaks[bucket]!.min);
        max = Math.max(max, peaks[bucket]!.max);
      }
      bars[bar] = { min, max };
    }
  };

  const keys = remap.keyframes;
  let motionStart: number | undefined;
  for (let i = 1; i < keys.length; i++) {
    const left = keys[i - 1]!;
    const right = keys[i]!;
    // A legacy hold wins at its right knot. Any new source begins one microsecond later.
    const startUs = Math.max(0, (i === 1 ? 0 : left.timeUs + 1) - offsetUs);
    const endUs = Math.min(durationUs, right.timeUs + 1 - offsetUs);
    if (endUs <= startUs) continue;
    const distance = Math.abs(right.sourceTimeUs - left.sourceTimeUs);
    // Extremely steep legacy segments can skip entire bins even without a hold.
    const maxStepUs = Math.ceil(distance / (right.timeUs - left.timeUs));
    if (left.interpolation === 'linear' && distance > 0 && maxStepUs <= bucketWidthUs) {
      motionStart ??= startUs;
    } else if (motionStart !== undefined) {
      addMotion(motionStart, Math.min(startUs, durationUs));
      motionStart = undefined;
    }
  }
  if (motionStart !== undefined)
    addMotion(motionStart, Math.min(keys[keys.length - 1]!.timeUs + 1 - offsetUs, durationUs));
  return bars;
}

export interface WaveformSourceInterval {
  readonly outputStartUs: number;
  readonly outputEndUs: number;
  readonly sourceStartUs: number;
  readonly sourceEndUs: number;
  readonly kind: 'active' | 'freeze-silence';
}

/**
 * Splits a clip output window `[startUs, endUs)` at every hold/jump/knot boundary of `remap`
 * into disjoint source intervals so skipped source audio between holds or jumps is never spanned.
 */
export function splitWaveformSourceIntervals(
  remap: TimeRemapV2,
  durationUs: number,
  startUs: number,
  endUs: number,
): readonly WaveformSourceInterval[] {
  if (
    !Number.isSafeInteger(durationUs) ||
    durationUs < 1 ||
    !Number.isSafeInteger(startUs) ||
    !Number.isSafeInteger(endUs) ||
    startUs < 0 ||
    endUs > durationUs ||
    endUs <= startUs ||
    validateTimeRemap(remap, durationUs).length > 0
  ) {
    return [];
  }
  const keys = remap.keyframes;
  const intervals: WaveformSourceInterval[] = [];
  for (let i = 1; i < keys.length; i += 1) {
    const left = keys[i - 1]!;
    const right = keys[i]!;
    const segStart = i === 1 ? 0 : left.timeUs + 1;
    const segEnd = Math.min(durationUs, right.timeUs + 1);
    const clipStart = Math.max(startUs, segStart);
    const clipEnd = Math.min(endUs, segEnd);
    if (clipEnd <= clipStart) continue;
    const isHoldOrFreeze =
      left.interpolation === 'hold' || right.sourceTimeUs === left.sourceTimeUs;
    if (isHoldOrFreeze) {
      intervals.push({
        outputStartUs: clipStart,
        outputEndUs: clipEnd,
        sourceStartUs: left.sourceTimeUs,
        sourceEndUs: left.sourceTimeUs,
        kind: 'freeze-silence',
      });
      continue;
    }
    const a = sampleTimeRemap(remap, clipStart);
    const b = sampleTimeRemap(remap, clipEnd - 1);
    if (!Number.isSafeInteger(a) || !Number.isSafeInteger(b)) continue;
    intervals.push({
      outputStartUs: clipStart,
      outputEndUs: clipEnd,
      sourceStartUs: Math.min(a, b),
      sourceEndUs: Math.max(a, b) + 1,
      kind: 'active',
    });
  }
  return intervals;
}
