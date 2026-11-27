import { describe, expect, it } from 'vitest';
import { canRepresentSubtitleTimes } from './caption-export-timing.js';

describe('subtitle export timing', () => {
  it('accepts representable times, including long clip-relative cues', () => {
    expect(
      canRepresentSubtitleTimes([
        { startUs: 1_000, endUs: 2_000 },
        { startUs: 359_999_998_000, endUs: 359_999_999_000 },
      ]),
    ).toBe(true);
  });
  it.each([
    [-1, 1000],
    [1000, 1000],
    [1000, 1200],
    [0, Number.NaN],
    [0, Number.POSITIVE_INFINITY],
    [0.5, 1000],
    [0, 359_999_999_500],
  ])('refuses unrepresentable timing %s to %s', (startUs, endUs) => {
    expect(canRepresentSubtitleTimes([{ startUs, endUs }])).toBe(false);
  });
});
