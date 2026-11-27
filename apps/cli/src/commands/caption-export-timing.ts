/** Subtitle timestamps are rounded to milliseconds and use at most two hour digits. */
export function canRepresentSubtitleTimes(
  segments: readonly { readonly startUs: number; readonly endUs: number }[],
): boolean {
  return segments.every(({ startUs, endUs }) => {
    if (
      !Number.isSafeInteger(startUs) ||
      !Number.isSafeInteger(endUs) ||
      startUs < 0 ||
      endUs <= startUs
    )
      return false;
    const startMs = Math.round(startUs / 1_000);
    const endMs = Math.round(endUs / 1_000);
    return endMs < 360_000_000 && endMs > startMs;
  });
}
