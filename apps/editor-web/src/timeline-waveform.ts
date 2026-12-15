import type { WaveformBucket } from '@joy-media/audio-core';
import {
  MAX_SPEED_CURVE_REMAP_KEYS,
  sampleTimeRemap,
  type TimeRemapV2,
  validateTimeRemap,
} from '@joy-media/project-schema';
import { sampleTimelineMediaSource, type TimelineElementMediaSource } from './timeline-media.js';
import { projectedTimeRemapOffsetUs } from './timeline-nested-playback.js';

export const MAX_TIMELINE_WAVEFORM_BARS = 512;

/** Aggregate every source bucket intersecting each displayed output interval. */
export function aggregateTimelineWaveform(
  peaks: readonly WaveformBucket[],
  sourceDurationUs: number | undefined,
  media:
    | {
        readonly sourceInUs: number;
        readonly durationUs: number;
        readonly playbackRate?: number;
        readonly reversed?: boolean;
      }
    | undefined,
  count: number,
): readonly (WaveformBucket | undefined)[] | undefined {
  if (
    !peaks.length ||
    !Number.isSafeInteger(count) ||
    count < 1 ||
    count > MAX_TIMELINE_WAVEFORM_BARS
  )
    return undefined;
  const known =
    sourceDurationUs !== undefined && Number.isFinite(sourceDurationUs) && sourceDurationUs > 0;
  // A media placement cannot be mapped to source bins without a measured source duration.
  if (media !== undefined && !known) return undefined;
  const duration = known ? sourceDurationUs : peaks.length;
  const start = known && media ? media.sourceInUs : 0;
  const span = known && media ? media.durationUs * (media.playbackRate ?? 1) : duration;
  if (!Number.isFinite(start) || !Number.isFinite(span) || span <= 0) return undefined;
  const direction = known && media?.reversed ? -1 : 1;
  return Array.from({ length: count }, (_, bar) => {
    const a = start + (direction * span * bar) / count;
    const b = start + (direction * span * (bar + 1)) / count;
    const lo = Math.max(0, Math.min(a, b));
    const hi = Math.min(duration, Math.max(a, b));
    if (hi <= lo) return undefined;
    const first = Math.max(0, Math.floor((lo * peaks.length) / duration));
    const after = Math.min(peaks.length, Math.ceil((hi * peaks.length) / duration));
    let min = Infinity,
      max = -Infinity;
    for (let i = first; i < after; i++) {
      min = Math.min(min, peaks[i]!.min);
      max = Math.max(max, peaks[i]!.max);
    }
    return min === Infinity ? undefined : { min, max };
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
): FineWaveformInterval[] {
  if (
    !Number.isSafeInteger(startUs) ||
    !Number.isSafeInteger(endUs) ||
    startUs < 0 ||
    endUs <= startUs ||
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
    const a = sampleTimeRemap(remap, motionStart);
    const b = sampleTimeRemap(remap, motionEnd - 1);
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
    const first = Math.max(startUs, i === 1 ? 0 : left.timeUs + 1);
    const last = Math.min(endUs - 1, right.timeUs);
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
  media?: TimelineElementMediaSource,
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
    peaks.length === 0 ||
    !Number.isSafeInteger(durationUs * count) ||
    !Number.isSafeInteger(sourceDurationUs * peaks.length)
  )
    return undefined;

  const offsetUs =
    media?.mappingClip === undefined ? 0 : projectedTimeRemapOffsetUs(media.mappingClip);
  const sample = (localUs: number) =>
    media === undefined
      ? sampleTimelineMediaSource({ sourceInUs: 0, durationUs, timeRemap: remap }, localUs)
      : sampleTimelineMediaSource(media, localUs);
  const bars: (WaveformBucket | undefined)[] = Array(count).fill(undefined);
  const bucketWidthUs = sourceDurationUs / peaks.length;
  const bucketAt = (timeUs: number) =>
    (Math.max(0, Math.min(timeUs, sourceDurationUs)) * peaks.length) / sourceDurationUs;
  const barAt = (timeUs: number) => Math.floor((timeUs * count) / durationUs);
  const barStart = (index: number) => Math.ceil((index * durationUs) / count);

  const addMotion = (startUs: number, endUs: number) => {
    if (endUs <= startUs) return;
    const startSample = sample(startUs);
    const endSample = sample(endUs - 1);
    const firstSafeBucket = Math.max(0, Math.ceil(bucketAt(Math.min(startSample, endSample))));
    const afterSafeBucket = Math.min(
      peaks.length,
      Math.floor(bucketAt(Math.max(startSample, endSample) + 1)),
    );
    if (firstSafeBucket >= afterSafeBucket) return;

    const lastBar = barAt(endUs - 1);
    for (let bar = barAt(startUs); bar <= lastBar; bar++) {
      const firstUs = Math.max(startUs, barStart(bar));
      const lastUs = Math.min(endUs, barStart(bar + 1)) - 1;
      if (firstUs > lastUs) continue;
      const firstSample = sample(firstUs);
      const lastSample = sample(lastUs);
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
