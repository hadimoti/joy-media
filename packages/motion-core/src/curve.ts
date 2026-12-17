/**
 * Pure editing and sampling of scalar animation curves. Curves are immutable;
 * every editor returns a new curve. Keyframes are always kept sorted and unique
 * in time, so sampling can assume a strictly increasing timeline.
 */

import type { AnimationCurveV1, KeyframeV1, TimeUs } from '@joy-media/project-schema';
import { interpolateSegment } from './interpolation.js';

/** Keyframes copied to a clipboard, with times made relative to the copy anchor. */
export interface KeyframeClipboard {
  /** Keyframes with `timeUs` measured from the earliest copied keyframe. */
  readonly relative: readonly KeyframeV1[];
}

/** Explicit collision behavior when pasting keys onto occupied timestamps (5E.1-04). */
export type KeyframePasteCollisionPolicy = 'overwrite' | 'keep-existing' | 'shift-one-frame';

export interface PasteKeyframesWithPolicyOptions {
  readonly collisionPolicy?: KeyframePasteCollisionPolicy | undefined;
  readonly durationUs?: TimeUs | undefined;
  /** Optional canonical time snapper applied only to pasted timestamps (never existing off-grid keys). */
  readonly snapTimeUs?: ((timeUs: TimeUs) => TimeUs) | undefined;
  /** Optional stepper used by `'shift-one-frame'` when a timestamp is already occupied. */
  readonly nextFrameTimeUs?: ((timeUs: TimeUs) => TimeUs) | undefined;
}

function sortKeyframes(keyframes: readonly KeyframeV1[]): KeyframeV1[] {
  return [...keyframes].sort((left, right) => left.timeUs - right.timeUs);
}

/** Samples the curve at a document-local time. Flat before the first / after the last key. */
export function sampleCurve(curve: AnimationCurveV1, timeUs: TimeUs): number {
  const keyframes = curve.keyframes;
  const first = keyframes[0];
  if (first === undefined) throw new RangeError('animation curve has no keyframes');
  if (timeUs <= first.timeUs) return first.value;
  const last = keyframes[keyframes.length - 1]!;
  if (timeUs >= last.timeUs) return last.value;

  // Find the segment whose left keyframe is the greatest keyframe at or before
  // the sample time. Curves can grow large in a long composition, so keep the
  // evaluator logarithmic instead of walking every preceding segment.
  let low = 0;
  let high = keyframes.length - 1;
  while (low + 1 < high) {
    const middle = Math.floor((low + high) / 2);
    if (keyframes[middle]!.timeUs <= timeUs) low = middle;
    else high = middle;
  }
  return interpolateSegment(keyframes[low]!, keyframes[high]!, timeUs);
}

/** True when a keyframe exists exactly at `timeUs`. */
export function hasKeyframeAt(curve: AnimationCurveV1, timeUs: TimeUs): boolean {
  return curve.keyframes.some((keyframe) => keyframe.timeUs === timeUs);
}

/** Inserts or replaces the keyframe at `keyframe.timeUs`, returning a new curve. */
export function setKeyframe(
  curve: AnimationCurveV1 | undefined,
  keyframe: KeyframeV1,
): AnimationCurveV1 {
  const others = (curve?.keyframes ?? []).filter((item) => item.timeUs !== keyframe.timeUs);
  return { keyframes: sortKeyframes([...others, keyframe]) };
}

/**
 * Removes the keyframe at `timeUs`. Returns the reduced curve, or `undefined`
 * when the last keyframe is removed (an animation with no keyframes is not a
 * thing — the caller should drop the channel and fall back to the static value).
 */
export function removeKeyframe(
  curve: AnimationCurveV1,
  timeUs: TimeUs,
): AnimationCurveV1 | undefined {
  const kept = curve.keyframes.filter((keyframe) => keyframe.timeUs !== timeUs);
  return kept.length === 0 ? undefined : { keyframes: kept };
}

/**
 * Scales keyframe values around `pivot` by `factor` (value scaling, §20.3). The
 * curve's timing is untouched; only magnitudes change. `pivot` defaults to 0.
 */
export function scaleCurveValues(
  curve: AnimationCurveV1,
  factor: number,
  pivot = 0,
): AnimationCurveV1 {
  if (!Number.isFinite(factor)) throw new RangeError('scale factor must be finite');
  return {
    keyframes: curve.keyframes.map((keyframe) => ({
      ...keyframe,
      value: pivot + (keyframe.value - pivot) * factor,
    })),
  };
}

/** Copies keyframes within [startUs, endUs] to a time-relative clipboard. */
export function copyKeyframes(
  curve: AnimationCurveV1,
  startUs: TimeUs,
  endUs: TimeUs,
): KeyframeClipboard {
  const selected = curve.keyframes.filter(
    (keyframe) => keyframe.timeUs >= startUs && keyframe.timeUs <= endUs,
  );
  const anchor = selected[0]?.timeUs ?? 0;
  return {
    relative: selected.map((keyframe) => ({ ...keyframe, timeUs: keyframe.timeUs - anchor })),
  };
}

/**
 * Copies ONLY the explicitly selected keyframe indices to a time-relative clipboard,
 * preserving relative times, values, interpolation, and bezier handles without grabbing
 * unselected intermediate keyframes (5E.1-04).
 */
export function copySelectedKeyframes(
  curve: AnimationCurveV1,
  selectedIndices: readonly number[],
): KeyframeClipboard | undefined {
  const uniqueSorted = [...new Set(selectedIndices)]
    .map((index) => curve.keyframes[index])
    .filter((keyframe): keyframe is KeyframeV1 => keyframe !== undefined)
    .sort((left, right) => left.timeUs - right.timeUs);
  const first = uniqueSorted[0];
  if (first === undefined) return undefined;
  return {
    relative: uniqueSorted.map((keyframe) => ({
      timeUs: keyframe.timeUs - first.timeUs,
      value: keyframe.value,
      interpolation: keyframe.interpolation,
      ...(keyframe.bezier === undefined ? {} : { bezier: { ...keyframe.bezier } }),
    })),
  };
}

/**
 * Pastes a clipboard with an explicit collision policy (`overwrite`, `keep-existing`,
 * or `shift-one-frame`) while leaving non-colliding off-grid keyframes untouched.
 */
export function pasteKeyframesWithPolicy(
  curve: AnimationCurveV1 | undefined,
  clipboard: KeyframeClipboard,
  atTimeUs: TimeUs,
  options: PasteKeyframesWithPolicyOptions = {},
): AnimationCurveV1 {
  if (clipboard.relative.length === 0) throw new RangeError('cannot paste an empty clipboard');
  const collisionPolicy = options.collisionPolicy ?? 'overwrite';
  const snap = options.snapTimeUs ?? ((t: TimeUs) => Math.round(t));
  const maxUs =
    options.durationUs !== undefined && Number.isFinite(options.durationUs)
      ? Math.max(0, Math.round(options.durationUs))
      : undefined;
  const baseTimeUs = snap(atTimeUs);
  if (baseTimeUs < 0) throw new RangeError('pasted keyframe time cannot be negative');

  let next: AnimationCurveV1 = curve ? { keyframes: [...curve.keyframes] } : { keyframes: [] };
  const occupied = new Set(next.keyframes.map((keyframe) => keyframe.timeUs));

  for (const entry of clipboard.relative) {
    const rawTarget = baseTimeUs + entry.timeUs;
    if (rawTarget < 0) throw new RangeError('pasted keyframe time cannot be negative');
    let targetTimeUs = snap(rawTarget);
    if (maxUs !== undefined) targetTimeUs = Math.min(maxUs, targetTimeUs);
    if (targetTimeUs < 0) throw new RangeError('pasted keyframe time cannot be negative');

    if (occupied.has(targetTimeUs)) {
      if (collisionPolicy === 'keep-existing') {
        continue;
      }
      if (collisionPolicy === 'shift-one-frame') {
        const step = options.nextFrameTimeUs ?? ((t: TimeUs) => t + 1);
        while (occupied.has(targetTimeUs)) {
          const shifted = step(targetTimeUs);
          if (shifted <= targetTimeUs || (maxUs !== undefined && shifted > maxUs)) break;
          targetTimeUs = shifted;
        }
        if (occupied.has(targetTimeUs)) continue;
      }
    }

    occupied.add(targetTimeUs);
    next = setKeyframe(next, {
      timeUs: targetTimeUs,
      value: entry.value,
      interpolation: entry.interpolation,
      ...(entry.bezier === undefined ? {} : { bezier: { ...entry.bezier } }),
    });
  }
  return next;
}

/**
 * Pastes a clipboard so its first keyframe lands at `atTimeUs`. Clipboard keys
 * replace any existing keys at colliding times. Times must stay non-negative.
 */
export function pasteKeyframes(
  curve: AnimationCurveV1 | undefined,
  clipboard: KeyframeClipboard,
  atTimeUs: TimeUs,
): AnimationCurveV1 {
  let next: AnimationCurveV1 = curve ?? { keyframes: [] };
  for (const keyframe of clipboard.relative) {
    const timeUs = atTimeUs + keyframe.timeUs;
    if (timeUs < 0) throw new RangeError('pasted keyframe time cannot be negative');
    next = setKeyframe(next, { ...keyframe, timeUs });
  }
  if (next.keyframes.length === 0) throw new RangeError('cannot paste an empty clipboard');
  return next;
}
