/**
 * The shared renderer's scalar-animation clock. Progress still uses the
 * unclamped incoming cut window; saved parameter keys use this local range.
 */
export function transitionLocalTimeRange(rightStartUs: number, durationUs: number) {
  if (
    !Number.isSafeInteger(rightStartUs) ||
    rightStartUs < 0 ||
    !Number.isSafeInteger(durationUs) ||
    durationUs < 0
  )
    throw new RangeError('Transition timing requires non-negative integer microseconds.');
  const startUs = Math.max(0, rightStartUs - durationUs);
  if (!Number.isSafeInteger(startUs + durationUs))
    throw new RangeError('Transition animation range exceeds the safe integer range.');
  return { startUs, durationUs };
}
