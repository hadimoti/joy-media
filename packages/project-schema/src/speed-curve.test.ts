import { describe, expect, it } from 'vitest';
import { frameStartUs } from './time.js';
import { sampleTimeRemap, validateTimeRemap } from './model.js';
import {
  createSpeedCurvePlacement,
  createSpeedCurveSampler,
  integrateSpeedCurveV1,
  resolveSpeedCurveGrid,
  speedCurveDurationBounds,
  splitSpeedCurve,
  stretchSpeedCurve,
  trimSpeedCurve,
  validateSpeedCurveV1,
  type SpeedCurveSource,
  type SpeedCurveV1,
} from './speed-curve.js';
import { compileSpeedCurveRemap } from './speed-curve-remap.js';

function curve(easing: SpeedCurveV1['points'][number]['easing'], from = 1, to = 3): SpeedCurveV1 {
  return {
    version: 1,
    preservePitch: true,
    points: [
      { at: 0, speed: from, easing },
      { at: 1, speed: to, easing },
    ],
  };
}

function source(
  span: number,
  direction: SpeedCurveSource['direction'] = 'forward',
  startUs = 0,
): SpeedCurveSource {
  return { startUs, endUs: startUs + span, mediaDurationUs: startUs + span, direction };
}

const ntsc = { num: 30_000, den: 1_001 };

describe('SpeedCurveV1 timing', () => {
  it('integrates held, linear and smooth velocity analytically', () => {
    expect(integrateSpeedCurveV1(curve('hold'), 0.5)).toBe(0.5);
    expect(integrateSpeedCurveV1(curve('hold'), 1)).toBe(1);
    expect(integrateSpeedCurveV1(curve('linear'), 0.5)).toBe(0.75);
    expect(integrateSpeedCurveV1(curve('linear'), 1)).toBe(2);
    expect(integrateSpeedCurveV1(curve('smooth'), 0.5)).toBe(0.6875);
    expect(integrateSpeedCurveV1(curve('smooth'), 1)).toBe(2);
    const piecewise = {
      ...curve('hold'),
      points: [
        { at: 0, speed: 2, easing: 'hold' as const },
        { at: 0.25, speed: 1, easing: 'linear' as const },
        { at: 1, speed: 3, easing: 'smooth' as const },
      ],
    };
    expect(integrateSpeedCurveV1(piecewise, 0.25)).toBe(0.5);
    expect(integrateSpeedCurveV1(piecewise, 0.625)).toBe(1.0625);
    expect(integrateSpeedCurveV1(piecewise, 1)).toBe(2);
  });

  it('validates version, pitch rule, limits, easing and spacing', () => {
    expect(validateSpeedCurveV1(curve('linear'))).toEqual([]);
    expect(validateSpeedCurveV1(null)).toHaveLength(1);
    expect(
      validateSpeedCurveV1({ ...curve('linear'), version: 2, preservePitch: undefined }),
    ).toHaveLength(2);
    expect(
      validateSpeedCurveV1({
        ...curve('linear'),
        points: [
          { at: 0, speed: 0, easing: 'invalid' },
          { at: 0.0000001, speed: Infinity, easing: 'linear' },
        ],
      }),
    ).toHaveLength(5);
    expect(() => createSpeedCurvePlacement(curve('linear'), source(0, 'forward', 10), 1)).toThrow(
      /source window/u,
    );
  });

  it('fits the fixed source span without clamping individual speed nodes', () => {
    const placement = createSpeedCurvePlacement(curve('linear'), source(12_000_000), 6_000_000);
    expect(speedCurveDurationBounds(placement)).toEqual({
      naturalUs: 6_000_000,
      minUs: 2_250_000,
      maxUs: 60_000_000,
    });
    expect(createSpeedCurveSampler(placement).sourceBoundaryAtUs(3_000_000)).toBe(4_500_000);
    const stretched = stretchSpeedCurve(placement, 3_000_000);
    expect(stretched.curve).toEqual(placement.curve);
    expect(stretched.source).toEqual(placement.source);
    expect(createSpeedCurveSampler(stretched).sourceBoundaryAtUs(1_500_000)).toBe(4_500_000);
    expect(() => stretchSpeedCurve(placement, 2_000_000)).toThrow(/illegal instantaneous speed/u);
    expect(speedCurveDurationBounds(placement, { min: 0.25, max: 4 }).minUs).toBe(4_500_000);
  });

  it('crops and splits on the original smooth polynomial as specified in decision 11', () => {
    const placement = createSpeedCurvePlacement(curve('smooth'), source(8_192_000), 4_096_000);
    const original = createSpeedCurveSampler(placement);
    const trimmed = trimSpeedCurve(placement, 1_024_000, 3_072_000);
    const cropped = createSpeedCurveSampler(trimmed);
    expect(cropped.sourceBoundaryAtUs(0)).toBe(1_136_000);
    expect(cropped.sourceBoundaryAtUs(trimmed.durationUs)).toBe(5_232_000);
    expect(cropped.sourceBoundaryAtUs(512_000) - cropped.sourceBoundaryAtUs(0)).toBe(751_000);
    for (const local of [0, 1, 362_940, 512_000, 1_500_000, 2_047_999]) {
      expect(cropped.sampleAtUs(local)).toBe(original.sampleAtUs(1_024_000 + local));
    }
    const [left, right] = splitSpeedCurve(trimmed, 512_000);
    expect(createSpeedCurveSampler(left).sourceBoundaryAtUs(left.durationUs)).toBe(1_887_000);
    expect(createSpeedCurveSampler(right).sampleAtUs(400_000)).toBe(cropped.sampleAtUs(912_000));
    expect(trimSpeedCurve(trimmed, -1_024_000, 3_072_000)).toEqual(placement);
    expect(() => trimSpeedCurve(placement, -1, 3_072_000)).toThrow(/retained domain/u);
  });

  it.each([0.1, 8])(
    'preserves the exact %s× legal boundary through an inexact tripartition',
    (speed) => {
      const total = 300_030;
      const third = total / 3;
      const initial = createSpeedCurvePlacement(
        curve('hold', speed, speed),
        source(total * speed),
        total,
      );
      const [, remaining] = splitSpeedCurve(initial, third);
      const [middle] = splitSpeedCurve(remaining, third);
      const last = trimSpeedCurve(initial, 2 * third, total);
      for (const piece of [middle, last]) {
        expect(stretchSpeedCurve(piece, third)).toEqual(piece);
        expect(
          compileSpeedCurveRemap(piece, { sourceFrameRate: ntsc }).effectiveSpeedScale,
        ).toBeCloseTo(1, 12);
        const grid = resolveSpeedCurveGrid({
          members: [{ placement: piece }],
          frameRate: { num: 1_000_000, den: 1 },
          fixedEdge: 'start',
          fixedUs: 1_234_567,
          available: { minUs: third, maxUs: third },
        });
        expect(grid.durationUs).toBe(third);
        expect(() => stretchSpeedCurve(piece, speed === 8 ? third - 1 : third + 1)).toThrow(
          /illegal instantaneous speed/u,
        );
      }
      expect(trimSpeedCurve(last, -2 * third, third)).toEqual(initial);
    },
  );

  it('intersects linked rate ceilings and neighbour room on the absolute rational grid', () => {
    const placement = createSpeedCurvePlacement(curve('linear'), source(12_000_000), 6_000_000);
    const fixedUs = frameStartUs(37, ntsc);
    const members = [
      { placement },
      { placement, limits: { min: 0.25, max: 4 }, available: { minUs: 10, maxUs: 4_510_000 } },
    ];
    const base = {
      members,
      frameRate: ntsc,
      fixedEdge: 'start' as const,
      fixedUs,
      available: { minUs: 1, maxUs: 5_000_000 },
      targetDurationUs: 2_100_000,
    };
    const plan = resolveSpeedCurveGrid(base);
    expect(plan).toMatchObject({
      startUs: fixedUs,
      endUs: frameStartUs(172, ntsc),
      minUs: 4_500_000,
    });
    expect(plan.durationUs).toBe(frameStartUs(172, ntsc) - fixedUs);
    expect(plan.durationUs % frameStartUs(1, ntsc)).not.toBe(0);
    expect(() =>
      resolveSpeedCurveGrid({ ...base, available: { minUs: 1, maxUs: 4_499_999 } }),
    ).toThrow(/no common/u);
    expect(() =>
      resolveSpeedCurveGrid({ ...base, available: { minUs: 4_500_000, maxUs: 4_503_000 } }),
    ).toThrow(/no composition frame/u);
    const end = frameStartUs(301, ntsc);
    const reverse = resolveSpeedCurveGrid({ ...base, fixedEdge: 'end', fixedUs: end });
    expect(reverse.endUs).toBe(end);
    expect(reverse.startUs).toBe(frameStartUs(166, ntsc));
  });
});

describe('bounded TimeRemapV2 compilation', () => {
  it.each(['forward', 'reverse'] as const)(
    'keeps %s playable samples below the exclusive media end',
    (direction) => {
      const placement = createSpeedCurvePlacement(
        curve('hold', 1, 1),
        source(12_000_000, direction, 27),
        12_000_000,
      );
      const result = compileSpeedCurveRemap(placement, {
        sourceFrameRate: ntsc,
        audioSampleRate: 48_000,
      });
      const first = direction === 'forward' ? 27 : 12_000_026;
      const final = direction === 'forward' ? 12_000_026 : 27;
      expect(validateTimeRemap(result.remap, placement.durationUs)).toEqual([]);
      expect(sampleTimeRemap(result.remap, 0)).toBe(first);
      expect(sampleTimeRemap(result.remap, placement.durationUs - 1)).toBe(final);
      expect(sampleTimeRemap(result.remap, placement.durationUs)).toBe(final);
      expect(
        result.remap.keyframes.every(
          ({ interpolation, sourceTimeUs }) =>
            interpolation === 'linear' && sourceTimeUs >= 27 && sourceTimeUs < 12_000_027,
        ),
      ).toBe(true);
      expect(result.worstCaseErrorUs).toBeLessThanOrEqual(1_000_000 / 48_000);
    },
  );

  it('keeps exact output knots and surrounds fractional knots with integer keys', () => {
    const shape: SpeedCurveV1 = {
      ...curve('linear'),
      points: [
        { at: 0, speed: 1, easing: 'hold' },
        { at: 0.25, speed: 3, easing: 'smooth' },
        { at: 0.5, speed: 2, easing: 'linear' },
        { at: 1, speed: 1, easing: 'hold' },
      ],
    };
    const placement = createSpeedCurvePlacement(shape, source(10_000_004), 5_000_002);
    const result = compileSpeedCurveRemap(placement, {
      sourceFrameRate: ntsc,
      audioSampleRate: 48_000,
    });
    const integerKeys = result.remap.keyframes.map(({ timeUs }) => timeUs);
    expect(integerKeys).toEqual(expect.arrayContaining([1_250_000, 1_250_001, 2_500_001]));
    expect(result).toEqual(
      compileSpeedCurveRemap(placement, { sourceFrameRate: ntsc, audioSampleRate: 48_000 }),
    );
  });

  it.each(['forward', 'reverse'] as const)(
    'bounds %s error on the actual 48 kHz reference grid',
    (direction) => {
      const shape: SpeedCurveV1 = {
        ...curve('smooth'),
        points: [
          { at: 0, speed: 1.7, easing: 'smooth' },
          { at: 0.37, speed: 2.5, easing: 'hold' },
          { at: 0.61, speed: 0.8, easing: 'linear' },
          { at: 1, speed: 2.9, easing: 'hold' },
        ],
      };
      const placement = createSpeedCurvePlacement(
        shape,
        source(3_000_000, direction, 100),
        1_234_567,
      );
      const sampler = createSpeedCurveSampler(placement);
      const compiled = compileSpeedCurveRemap(placement, {
        sourceFrameRate: ntsc,
        audioSampleRate: 48_000,
      });
      let worst = 0;
      for (
        let frame = 0;
        frame < Math.floor((placement.durationUs * 48_000) / 1_000_000);
        frame += 1
      ) {
        const t = (frame * 1_000_000) / 48_000;
        const actual = sampleTimeRemap(compiled.remap, Math.round(t));
        worst = Math.max(worst, Math.abs(actual - sampler.positionAtUs(t)));
      }
      expect(worst).toBeLessThanOrEqual(compiled.worstCaseErrorUs);
      expect(worst).toBeLessThanOrEqual(1_000_000 / 48_000);
      expect(compiled.worstCaseErrorUs).toBeLessThanOrEqual(
        (1_000_000 * ntsc.den) / (4 * ntsc.num),
      );
    },
  );

  it('refuses impossible budgets and placements that would exceed speed capabilities', () => {
    const placement = createSpeedCurvePlacement(curve('smooth'), source(8_192_000), 4_096_000);
    expect(() => compileSpeedCurveRemap(placement, {})).toThrow(/frame rate or PCM rate/u);
    expect(() =>
      compileSpeedCurveRemap(placement, { audioSampleRate: 48_000, maxKeyframes: 2 }),
    ).toThrow(/key budget/u);
    expect(() => compileSpeedCurveRemap(placement, { audioSampleRate: 1_000_000 })).toThrow(
      /microsecond resolution/u,
    );
    expect(() =>
      compileSpeedCurveRemap({ ...placement, durationUs: 700_000 }, { audioSampleRate: 48_000 }),
    ).toThrow(/illegal instantaneous speed/u);
  });
});
