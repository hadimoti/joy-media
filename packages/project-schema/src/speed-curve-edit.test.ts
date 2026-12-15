import { describe, expect, it } from 'vitest';
import { sampleTimeRemap, type TimeRemapV2 } from './model.js';
import { previewLegacySpeedCurve, resolveSpeedCurveEdit } from './speed-curve-edit.js';

const request = {
  durationUs: 3000,
  mediaDurationUs: 6000,
  previousPreservePitch: false,
  preservePitch: true,
};
const rates = { audioSampleRate: 48000, sourceFrameRate: { num: 30000, den: 1001 } };
function map(reverse = false): TimeRemapV2 {
  return {
    version: 2,
    direction: reverse ? 'reverse' : 'forward',
    keyframes: [0, 1000, 3000].map((timeUs, i) => ({
      timeUs,
      sourceTimeUs: (reverse ? [5499, 4499, 499] : [500, 1500, 5500])[i]!,
      interpolation: 'linear' as const,
    })),
  };
}
describe('opt-in legacy position preview', () => {
  it.each([false, true])(
    'preserves every playable sample for piecewise rates, reverse %s',
    (reverse) => {
      const legacy = map(reverse),
        before = JSON.stringify(legacy);
      const result = previewLegacySpeedCurve(legacy, request, rates);
      if (!result.ok) throw Error(result.reason);
      expect(JSON.stringify(legacy)).toBe(before);
      expect(result.diff.source).toMatchObject({ startUs: 500, endUs: 5500 });
      expect(result.diff.preservePitch).toEqual({ before: false, after: true });
      expect(result.diff.direction).toEqual({ before: legacy.direction, after: legacy.direction });
      expect(result.effectiveSpeed.min).toBeCloseTo(1);
      expect(result.effectiveSpeed.max).toBeCloseTo(2);
      for (let i = 0; i < request.durationUs; i++)
        expect(sampleTimeRemap(result.remap, i)).toBe(sampleTimeRemap(legacy, i));
      expect(result.diff.samples.at(-1)).toEqual({
        timeUs: 3000,
        before: reverse ? 499 : 5500,
        after: reverse ? 500 : 5499,
      });
      expect(resolveSpeedCurveEdit(result.placement, rates)).toMatchObject({
        ok: true,
        remap: result.remap,
      });
      expect(
        resolveSpeedCurveEdit(result.placement, { ...rates, timeBudgetExpired: () => true }),
      ).toMatchObject({
        ok: false,
        stage: 'compile',
        reason: expect.stringMatching(/time budget/u),
      });
    },
  );
  it.each([false, true])(
    'refuses the six-microsecond chord that moves an interior sample, reverse %s',
    (reverse) => {
      const legacy: TimeRemapV2 = {
        version: 2,
        direction: reverse ? 'reverse' : 'forward',
        keyframes: [
          { timeUs: 0, sourceTimeUs: reverse ? 5 : 0, interpolation: 'linear' },
          { timeUs: 6, sourceTimeUs: reverse ? 1 : 4, interpolation: 'linear' },
        ],
      };
      expect(previewLegacySpeedCurve(legacy, { ...request, durationUs: 6 }, rates)).toMatchObject({
        ok: false,
        stage: 'legacy',
        reason: expect.stringMatching(/between position keys/u),
      });
    },
  );
  it('owns a hydrated crop and preserves its domain through serialization', () => {
    const result = previewLegacySpeedCurve(map(), request, rates);
    if (!result.ok) throw Error(result.reason);
    const input = JSON.parse(JSON.stringify(result.placement));
    input.domain = { start: 0.25, end: 0.75 };
    input.durationUs = 1500;
    const resolved = resolveSpeedCurveEdit(input, rates);
    if (!resolved.ok) throw Error(resolved.reason);
    const copy = JSON.parse(JSON.stringify(resolved));
    input.curve.points[0].speed = 8;
    input.source.startUs = 0;
    input.domain.start = 0;
    expect(resolved).toEqual(copy);
    expect(resolved.placement.domain).toEqual({ start: 0.25, end: 0.75 });
    expect(resolveSpeedCurveEdit(copy.placement, rates)).toEqual(copy);
  });
  it('refuses holds, flat tails, invalid interpolation, coverage and illegal velocity without editing input', () => {
    const legacy = map(),
      a = legacy.keyframes[0]!,
      b = legacy.keyframes[1]!,
      c = legacy.keyframes[2]!;
    for (const keyframes of [
      [a, b],
      [{ ...a, interpolation: 'hold' }, b, c],
      [a, { ...b, sourceTimeUs: a.sourceTimeUs }, c],
      [a, b, { ...c, sourceTimeUs: 6500 }],
      [a, { ...b, timeUs: 10 }, c],
      [a, b, { ...c, interpolation: 'spline' }],
    ]) {
      const input = { ...legacy, keyframes } as TimeRemapV2;
      const before = JSON.stringify(input);
      expect(previewLegacySpeedCurve(input, request, rates)).toMatchObject({
        ok: false,
        stage: 'legacy',
      });
      expect(JSON.stringify(input)).toBe(before);
    }
  });
});
