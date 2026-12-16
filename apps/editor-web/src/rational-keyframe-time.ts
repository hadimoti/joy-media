/**
 * 5E.1-02: Canonical rational frame grid and nested occurrence time transforms
 * shared by Monitor, Dopesheet, and Graph keyframe actions.
 *
 * Frame boundaries use exact rational `frameIndexAtUs` / `frameStartUs` from
 * `@joy-media/project-schema` (e.g. Frame 1 at 30fps is 33,334µs and NEVER
 * snaps back to Frame 0). Existing off-grid keyframes stay untouched until an
 * explicit snap action is requested.
 */

import {
  frameIndexAtUs,
  frameStartUs,
  type AnimationCurveV1,
  type JoyProjectV1,
  type Rational,
} from '@joy-media/project-schema';
import { pasteKeyframes, type KeyframeClipboard } from '@joy-media/motion-core';

export const DEFAULT_RATIONAL_FRAME_RATE: Rational = Object.freeze({ num: 30, den: 1 });

/** Normalize a rational or numeric FPS into an exact positive integer Rational. */
export function normalizeRationalFrameRate(rate: Rational | number | undefined): Rational {
  if (typeof rate === 'number') {
    if (!Number.isFinite(rate) || rate <= 0) return DEFAULT_RATIONAL_FRAME_RATE;
    if (Math.abs(rate - 29.97) < 0.005) return { num: 30_000, den: 1001 };
    if (Math.abs(rate - 23.976) < 0.005) return { num: 24_000, den: 1001 };
    if (Math.abs(rate - 59.94) < 0.005) return { num: 60_000, den: 1001 };
    if (Number.isInteger(rate)) return { num: rate, den: 1 };
    return { num: Math.max(1, Math.round(rate * 1000)), den: 1000 };
  }
  if (
    rate === undefined ||
    !Number.isSafeInteger(rate.num) ||
    !Number.isSafeInteger(rate.den) ||
    rate.num <= 0 ||
    rate.den <= 0
  ) {
    return DEFAULT_RATIONAL_FRAME_RATE;
  }
  return rate;
}

/** Resolve the authoritative rational frame rate from a project's root composition. */
export function projectCompositionFrameRate(
  project: JoyProjectV1 | undefined,
  fallback?: Rational | number,
): Rational {
  const root = project?.compositions[project.rootCompositionId];
  if (root?.frameRate !== undefined) return normalizeRationalFrameRate(root.frameRate);
  return normalizeRationalFrameRate(fallback);
}

/** Exact integer microsecond start of `frameIndex` (Frame 1 at 30fps === 33,334µs). */
export function canonicalFrameStartUs(frameIndex: number, rate: Rational): number {
  return frameStartUs(Math.max(0, Math.floor(frameIndex)), normalizeRationalFrameRate(rate));
}

/** Exact rational frame index containing `timeUs`. */
export function canonicalFrameIndexAtUs(timeUs: number, rate: Rational): number {
  const clamped = Math.max(0, Math.floor(Number.isFinite(timeUs) ? timeUs : 0));
  return frameIndexAtUs(clamped, normalizeRationalFrameRate(rate));
}

/**
 * Snap a raw microsecond position to the nearest canonical rational frame boundary
 * without ever snapping Frame 1 (33,334µs at 30fps) back to Frame 0.
 *
 * Exact end position (`durationUs`) is preserved when `timeUs >= durationUs`
 * or when `durationUs` is closer than the adjacent frame start.
 */
export function snapUsToCanonicalFrame(
  timeUs: number,
  rate: Rational,
  durationUs?: number,
): number {
  const normalizedRate = normalizeRationalFrameRate(rate);
  const safeDuration =
    durationUs !== undefined && Number.isFinite(durationUs) && durationUs >= 0
      ? Math.round(durationUs)
      : undefined;
  if (!Number.isFinite(timeUs) || timeUs <= 0) return 0;
  if (safeDuration !== undefined && timeUs >= safeDuration) return safeDuration;

  const floorUs = Math.floor(timeUs);
  const frameIndex = frameIndexAtUs(floorUs, normalizedRate);
  const lowerUs = frameStartUs(frameIndex, normalizedRate);
  const upperUs = frameStartUs(frameIndex + 1, normalizedRate);

  // If already at an exact frame boundary (e.g. 33,334µs = Frame 1 at 30fps), keep it verbatim.
  if (floorUs === lowerUs) return lowerUs;

  const upperClamped =
    safeDuration !== undefined && upperUs > safeDuration ? safeDuration : upperUs;
  const distLower = Math.abs(timeUs - lowerUs);
  const distUpper = Math.abs(upperClamped - timeUs);
  const chosen = distUpper < distLower ? upperClamped : lowerUs;
  return safeDuration !== undefined ? Math.min(safeDuration, Math.max(0, chosen)) : chosen;
}

/** True iff `timeUs` sits exactly on a rational frame boundary or exact clip endpoint. */
export function isOnCanonicalFrameGrid(
  timeUs: number,
  rate: Rational,
  durationUs?: number,
): boolean {
  if (!Number.isFinite(timeUs) || timeUs < 0 || !Number.isInteger(timeUs)) return false;
  if (durationUs !== undefined && timeUs === Math.round(durationUs)) return true;
  const normalizedRate = normalizeRationalFrameRate(rate);
  return frameStartUs(frameIndexAtUs(timeUs, normalizedRate), normalizedRate) === timeUs;
}

/**
 * Explicitly snap selected (or all) keyframes to the canonical rational frame
 * grid. When `explicitSnap` is false, existing off-grid keys are returned
 * unchanged so reading or editing another key never silently mutates them.
 */
export function snapCurveKeyframesExplicitly(
  curve: AnimationCurveV1,
  rate: Rational,
  options: {
    readonly explicitSnap: boolean;
    readonly durationUs?: number;
    readonly selectedIndices?: ReadonlySet<number>;
  },
): AnimationCurveV1 {
  if (!options.explicitSnap) return curve;
  const byTime = new Map<number, (typeof curve.keyframes)[number]>();
  curve.keyframes.forEach((key, index) => {
    const shouldSnap =
      options.selectedIndices === undefined || options.selectedIndices.has(index);
    const timeUs = shouldSnap
      ? snapUsToCanonicalFrame(key.timeUs, rate, options.durationUs)
      : key.timeUs;
    byTime.set(timeUs, { ...key, timeUs });
  });
  return {
    keyframes: [...byTime.values()].sort((a, b) => a.timeUs - b.timeUs),
  };
}

/**
 * Canonical previous-key navigation shared across Monitor, Dopesheet, and Graph.
 * Preserves off-grid keys and exact endpoint keys without snapping them away.
 */
export function findPreviousKeyframeUs(
  timesUs: readonly number[],
  playheadUs: number,
): number | undefined {
  const sorted = [...timesUs].sort((a, b) => a - b);
  for (let i = sorted.length - 1; i >= 0; i -= 1) {
    const candidate = sorted[i]!;
    if (candidate < playheadUs) return candidate;
  }
  return undefined;
}

/**
 * Canonical next-key navigation shared across Monitor, Dopesheet, and Graph.
 * Preserves off-grid keys and exact endpoint keys without snapping them away.
 */
export function findNextKeyframeUs(
  timesUs: readonly number[],
  playheadUs: number,
): number | undefined {
  const sorted = [...timesUs].sort((a, b) => a - b);
  for (let i = 0; i < sorted.length; i += 1) {
    const candidate = sorted[i]!;
    if (candidate > playheadUs) return candidate;
  }
  return undefined;
}

/**
 * Paste copied keyframes at a canonical rational anchor without modifying any
 * pre-existing off-grid keyframes outside the pasted range.
 */
export function pasteKeyframesAtCanonicalPlayhead(
  curve: AnimationCurveV1,
  clipboard: KeyframeClipboard,
  playheadUs: number,
  rate: Rational,
  durationUs?: number,
): AnimationCurveV1 {
  const anchorUs = snapUsToCanonicalFrame(playheadUs, rate, durationUs);
  const pasted = pasteKeyframes(curve, clipboard, anchorUs);
  if (durationUs === undefined || !Number.isFinite(durationUs)) return pasted;
  const maxUs = Math.max(0, Math.round(durationUs));
  const clamped = new Map<number, (typeof pasted.keyframes)[number]>();
  for (const key of pasted.keyframes) {
    const timeUs = Math.max(0, Math.min(maxUs, Math.round(key.timeUs)));
    clamped.set(timeUs, { ...key, timeUs });
  }
  return {
    keyframes: [...clamped.values()].sort((a, b) => a.timeUs - b.timeUs),
  };
}

/**
 * Exact rational root <-> local occurrence transform for nested compositions
 * and retimed clip instances:
 *   localUs = localOffsetUs + (rootUs - rootStartUs) * (rate.num / rate.den)
 */
export interface NestedOccurrenceTimeTransform {
  readonly rootStartUs: number;
  readonly localOffsetUs: number;
  /** Rational speed/rate multiplier (`{ num: 1, den: 1 }` for 1x; `{ num: 2, den: 1 }` for 2x). */
  readonly rate: Rational;
  /** Optional local clip/composition end bound in microseconds. */
  readonly localDurationUs?: number;
}

function divRoundHalfUp(numerator: bigint, denominator: bigint): bigint {
  if (denominator <= 0n) throw new RangeError('Rational denominator must be positive');
  if (numerator >= 0n) return (numerator + denominator / 2n) / denominator;
  return -((-numerator + denominator / 2n) / denominator);
}

/** Map a root composition time into a nested occurrence's local microsecond space. */
export function rootTimeUsToLocalTimeUs(
  rootTimeUs: number,
  transform: NestedOccurrenceTimeTransform,
): number {
  const rate = normalizeRationalFrameRate(transform.rate);
  const deltaRoot = BigInt(Math.round(rootTimeUs) - Math.round(transform.rootStartUs));
  const scaled = divRoundHalfUp(deltaRoot * BigInt(rate.num), BigInt(rate.den));
  const raw = Math.round(transform.localOffsetUs) + Number(scaled);
  if (transform.localDurationUs !== undefined) {
    return Math.max(0, Math.min(Math.round(transform.localDurationUs), raw));
  }
  return Math.max(0, raw);
}

/** Map a nested occurrence's local microsecond time back into root composition time. */
export function localTimeUsToRootTimeUs(
  localTimeUs: number,
  transform: NestedOccurrenceTimeTransform,
): number {
  const rate = normalizeRationalFrameRate(transform.rate);
  const deltaLocal = BigInt(Math.round(localTimeUs) - Math.round(transform.localOffsetUs));
  const scaled = divRoundHalfUp(deltaLocal * BigInt(rate.den), BigInt(rate.num));
  return Math.max(0, Math.round(transform.rootStartUs) + Number(scaled));
}
