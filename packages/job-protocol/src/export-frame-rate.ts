import { normalizeRational, rational, type Rational } from '@joy-media/project-schema';

/** Canonical bounded cadence carried by opt-in project-rate export requests. */
export function exportFrameRate(value: unknown, numericRate?: number): Rational {
  if (value === null || typeof value !== 'object' || Array.isArray(value))
    throw new RangeError('Invalid export frame rate.');
  const rate = value as Partial<Rational>;
  const normalized = normalizeRational(rational(rate.num!, rate.den!));
  if (
    normalized.num / normalized.den > 120 ||
    (numericRate !== undefined && numericRate !== normalized.num / normalized.den)
  )
    throw new RangeError('Invalid export frame rate.');
  return Object.freeze(normalized);
}

/** Nearest integer frame count, with exact half-up rounding. */
export function exportFrameCount(durationUs: number, rate: Rational): number {
  if (!Number.isSafeInteger(durationUs) || durationUs <= 0)
    throw new RangeError('Invalid export duration.');
  const r = exportFrameRate(rate);
  const denominator = 1_000_000n * BigInt(r.den);
  const result = (BigInt(durationUs) * BigInt(r.num) * 2n + denominator) / (2n * denominator);
  if (result > BigInt(Number.MAX_SAFE_INTEGER)) throw new RangeError('Invalid export frame count.');
  return Math.max(1, Number(result));
}

/** Presentation timestamps as read from the MP4 time base, truncated to microseconds. */
export function exportFramePtsUs(index: number, rate: Rational): number {
  if (!Number.isSafeInteger(index) || index < 0)
    throw new RangeError('Invalid export frame index.');
  const r = exportFrameRate(rate);
  const value = (BigInt(index) * 1_000_000n * BigInt(r.den)) / BigInt(r.num);
  if (value > BigInt(Number.MAX_SAFE_INTEGER)) throw new RangeError('Invalid export timestamp.');
  return Number(value);
}
