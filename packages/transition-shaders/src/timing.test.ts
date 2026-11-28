import { describe, expect, it } from 'vitest';
import { transitionLocalTimeRange } from './timing.js';

describe('shared transition animation range', () => {
  it('uses the incoming cut and preserves the existing early-window clamp', () => {
    expect(transitionLocalTimeRange(4_000_000, 500_000)).toEqual({
      startUs: 3_500_000,
      durationUs: 500_000,
    });
    expect(transitionLocalTimeRange(200_000, 500_000)).toEqual({
      startUs: 0,
      durationUs: 500_000,
    });
    expect(transitionLocalTimeRange(4_000_000, 410_000)).toEqual({
      startUs: 3_590_000,
      durationUs: 410_000,
    });
  });
  it.each([
    [-1, 500_000],
    [4_000_000, -1],
    [NaN, 500_000],
    [Infinity, 500_000],
    [0.5, 500_000],
    [Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER + 1],
  ])('refuses invalid timing %s/%s', (cut, duration) => {
    expect(() => transitionLocalTimeRange(cut, duration)).toThrow(RangeError);
  });
});
