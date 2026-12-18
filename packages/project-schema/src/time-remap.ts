import type { TimeUs } from './time.js';

/**
 * Legal video playback rates: `0` = freeze/hold (source frame locked at
 * `sourceInUs`); otherwise `0.1…8`. Missing/`undefined` means `1`.
 *
 * Timeline duration stays `durationUs`. Source advance over the clip is
 * `durationUs * playbackRate` (freeze advances 0). Direction is deliberately
 * represented separately by {@link VideoClip.reversed}: a positive rate keeps
 * the audio/video scheduler APIs simple while the source-time mapper applies
 * the sign in one typed place.
 */
export const MIN_PLAYBACK_RATE = 0.1;
export const MAX_PLAYBACK_RATE = 8;

export function normalizePlaybackRate(rate: number | undefined): number {
  return rate === undefined ? 1 : rate;
}

export function isValidPlaybackRate(rate: number): boolean {
  if (!Number.isFinite(rate)) return false;
  if (rate === 0) return true;
  return rate >= MIN_PLAYBACK_RATE && rate <= MAX_PLAYBACK_RATE;
}

export type TimeRemapKeyframe = {
  readonly timeUs: TimeUs;
  readonly sourceTimeUs: TimeUs;
  readonly interpolation: 'hold' | 'linear';
};

/** Explicit monotonic output-local to absolute source-time mapping. */
export type TimeRemapV2 = {
  readonly version: 2;
  readonly direction: 'forward' | 'reverse';
  readonly keyframes: readonly TimeRemapKeyframe[];
};

export function validateTimeRemap(remap: TimeRemapV2, clipDurationUs: TimeUs): readonly string[] {
  const errors: string[] = [];
  if (remap.version !== 2) errors.push('version must be 2');
  if (remap.keyframes.length === 0) errors.push('keyframes must not be empty');
  let previousTime = -1;
  let previousSource: number | undefined;
  remap.keyframes.forEach((keyframe, index) => {
    if (!Number.isSafeInteger(keyframe.timeUs) || keyframe.timeUs < 0)
      errors.push(`keyframe ${index} timeUs must be a non-negative safe integer`);
    if (keyframe.timeUs > clipDurationUs)
      errors.push(`keyframe ${index} timeUs exceeds clip duration`);
    if (keyframe.timeUs <= previousTime) errors.push('keyframe times must be strictly increasing');
    previousTime = keyframe.timeUs;
    if (!Number.isSafeInteger(keyframe.sourceTimeUs) || keyframe.sourceTimeUs < 0)
      errors.push(`keyframe ${index} sourceTimeUs must be a non-negative safe integer`);
    if (previousSource !== undefined) {
      const monotonic =
        remap.direction === 'forward'
          ? keyframe.sourceTimeUs >= previousSource
          : keyframe.sourceTimeUs <= previousSource;
      if (!monotonic) errors.push(`source times must be monotonic for ${remap.direction} remap`);
    }
    previousSource = keyframe.sourceTimeUs;
  });
  if (remap.keyframes[0]?.timeUs !== 0)
    errors.push('first keyframe must start at clip-local time 0');
  return errors;
}

function rightTimeRemapKey(remap: TimeRemapV2, clipLocalUs: TimeUs): number {
  let left = 1;
  let right = remap.keyframes.length;
  while (left < right) {
    const mid = left + Math.floor((right - left) / 2);
    // The first key at or after this time ends the current interval. In
    // particular, a legacy hold still wins at the right knot itself.
    if (clipLocalUs > remap.keyframes[mid]!.timeUs) left = mid + 1;
    else right = mid;
  }
  return left;
}

function sampleTimeRemapInterval(
  remap: TimeRemapV2,
  clipLocalUs: TimeUs,
  rightIndex: number,
): TimeUs {
  const first = remap.keyframes[0];
  if (first === undefined) return 0;
  if (clipLocalUs <= first.timeUs) return first.sourceTimeUs;
  const right = remap.keyframes[rightIndex];
  if (right === undefined) return remap.keyframes[remap.keyframes.length - 1]!.sourceTimeUs;
  const left = remap.keyframes[rightIndex - 1]!;
  if (left.interpolation === 'hold') return left.sourceTimeUs;
  const progress = (clipLocalUs - left.timeUs) / (right.timeUs - left.timeUs);
  return Math.round(left.sourceTimeUs + (right.sourceTimeUs - left.sourceTimeUs) * progress);
}

export function sampleTimeRemap(remap: TimeRemapV2, clipLocalUs: TimeUs): TimeUs {
  return sampleTimeRemapInterval(remap, clipLocalUs, rightTimeRemapKey(remap, clipLocalUs));
}

/** Sequential sampling for PCM. Backward seeks rebase with the same lower-bound rule. */
export function createTimeRemapCursor(remap: TimeRemapV2): (clipLocalUs: TimeUs) => TimeUs {
  let right = 1;
  let previous: TimeUs | undefined;
  return (clipLocalUs) => {
    if (
      previous === undefined ||
      !Number.isFinite(previous) ||
      !Number.isFinite(clipLocalUs) ||
      clipLocalUs < previous
    ) {
      right = rightTimeRemapKey(remap, clipLocalUs);
    } else {
      while (right < remap.keyframes.length && clipLocalUs > remap.keyframes[right]!.timeUs)
        right += 1;
    }
    previous = clipLocalUs;
    return sampleTimeRemapInterval(remap, clipLocalUs, right);
  };
}
