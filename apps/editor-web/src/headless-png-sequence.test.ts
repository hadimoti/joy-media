import { describe, expect, it } from 'vitest';
import { headlessOutputRate, planHeadlessFrames } from './headless-mp4-render.js';

describe('headless PNG sequence frame lattice', () => {
  it('normalizes legacy rational rates and keeps a half-open saved range on that lattice', () => {
    const rate = headlessOutputRate('png-sequence', 60, { num: 60, den: 2 });
    const plan = planHeadlessFrames(1_000_000, rate, { startSeconds: 0.9, endSeconds: 1 });

    expect(rate).toEqual({ num: 30, den: 1 });
    expect(plan).toMatchObject({
      firstFrame: 27,
      frameCount: 3,
      durationUs: 100_000,
      rate: { num: 30, den: 1 },
      sourceRange: { startUs: 900_000, endUs: 1_000_000 },
    });
  });
});
