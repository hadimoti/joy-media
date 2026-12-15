import { describe, expect, it } from 'vitest';
import { frameStartUs } from './time.js';
import { createTimeRemapCursor, sampleTimeRemap, validateTimeRemap } from './model.js';
import {
  MAX_SPEED_CURVE_POINTS,
  MIN_SPEED_CURVE_POINT_SPACING,
  editSpeedCurvePoints,
  validateSpeedCurvePlacement,
  createSpeedCurvePlacement,
  createSpeedCurveSampler,
  integrateSpeedCurveV1,
  prepareSpeedCurvePlacement,
  resolveSpeedCurveGrid,
  speedCurveDurationBounds,
  splitSpeedCurve,
  stretchSpeedCurve,
  trimSpeedCurve,
  validateSpeedCurveV1,
  type SpeedCurvePlacement,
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

  it('keeps the Part 08 ramp within exact instantaneous limits at both duration boundaries', () => {
    const placement = createSpeedCurvePlacement(curve('linear'), source(12_000_000), 6_000_000);
    const doubled = prepareSpeedCurvePlacement(stretchSpeedCurve(placement, 3_000_000));
    expect(doubled.velocityScale * doubled.velocity.min).toBe(2);
    expect(doubled.velocityScale * doubled.velocity.max).toBe(6);
    const video = speedCurveDurationBounds(placement);
    const fast = prepareSpeedCurvePlacement(stretchSpeedCurve(placement, video.minUs));
    const slow = prepareSpeedCurvePlacement(stretchSpeedCurve(placement, video.maxUs));
    expect(fast.velocityScale * fast.velocity.max).toBe(8);
    expect(slow.velocityScale * slow.velocity.min).toBe(0.1);
    expect(() => stretchSpeedCurve(placement, video.minUs - 1)).toThrow(
      /illegal instantaneous speed/u,
    );
    expect(() => stretchSpeedCurve(placement, video.maxUs + 1)).toThrow(
      /illegal instantaneous speed/u,
    );
    const audio = { min: 0.25, max: 4 };
    const audioBounds = speedCurveDurationBounds(placement, audio);
    expect(audioBounds).toEqual({ naturalUs: 6_000_000, minUs: 4_500_000, maxUs: 24_000_000 });
    expect(
      prepareSpeedCurvePlacement(stretchSpeedCurve(placement, audioBounds.minUs, audio))
        .velocityScale * 3,
    ).toBe(4);
    expect(() => stretchSpeedCurve(placement, audioBounds.minUs - 1, audio)).toThrow(
      /illegal instantaneous speed/u,
    );
    expect(() => stretchSpeedCurve(placement, audioBounds.maxUs + 1, audio)).toThrow(
      /illegal instantaneous speed/u,
    );
  });

  it('integrates quarter-segment speed in multiplier space for all three easing modes', () => {
    expect(integrateSpeedCurveV1(curve('hold'), 0.25)).toBe(0.25);
    expect(integrateSpeedCurveV1(curve('linear'), 0.25)).toBe(0.3125);
    expect(integrateSpeedCurveV1(curve('smooth'), 0.25)).toBe(0.27734375);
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

  it('rejoins both crop halves and stretches the retained polynomial without changing source span', () => {
    const original = createSpeedCurvePlacement(curve('smooth'), source(8_192_000), 4_096_000);
    const cropped = trimSpeedCurve(original, 1_024_000, 3_072_000);
    const sampler = createSpeedCurveSampler(cropped);
    const [left, right] = splitSpeedCurve(cropped, 512_000);
    const leftSampler = createSpeedCurveSampler(left);
    const rightSampler = createSpeedCurveSampler(right);
    expect(leftSampler.sourceBoundaryAtUs(left.durationUs)).toBe(1_887_000);
    expect(rightSampler.sourceBoundaryAtUs(0)).toBe(1_887_000);
    for (const local of [0, 1, 400_000, right.durationUs - 1]) {
      expect(rightSampler.sampleAtUs(local)).toBe(sampler.sampleAtUs(512_000 + local));
    }
    const stretched = stretchSpeedCurve(cropped, cropped.durationUs / 2);
    const stretchedSampler = createSpeedCurveSampler(stretched);
    expect(stretched.curve).toEqual(cropped.curve);
    expect(stretched.domain).toEqual(cropped.domain);
    expect(stretched.source).toEqual(cropped.source);
    for (const local of [0, 256_000, 512_000, 1_023_999]) {
      expect(stretchedSampler.sampleAtUs(local)).toBe(sampler.sampleAtUs(local * 2));
    }
  });

  it('distinguishes advancing speed holds from frozen legacy position holds and jumps', () => {
    const heldSpeed = createSpeedCurvePlacement(curve('hold', 1, 1), source(4_000_000), 4_000_000);
    const compiled = compileSpeedCurveRemap(heldSpeed, { sourceFrameRate: ntsc });
    expect(sampleTimeRemap(compiled.remap, 1_000_000)).toBe(1_000_000);
    expect(sampleTimeRemap(compiled.remap, 2_000_000)).toBe(2_000_000);
    const legacy = {
      version: 2 as const,
      direction: 'forward' as const,
      keyframes: [
        { timeUs: 0, sourceTimeUs: 10, interpolation: 'hold' as const },
        { timeUs: 10, sourceTimeUs: 80, interpolation: 'linear' as const },
        { timeUs: 20, sourceTimeUs: 100, interpolation: 'linear' as const },
      ],
    };
    expect([0, 9, 10, 11, 20, 21, 100].map((time) => sampleTimeRemap(legacy, time))).toEqual([
      10, 10, 10, 82, 100, 100, 100,
    ]);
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

  it.each([
    { num: 24_000, den: 1_001 },
    { num: 30_000, den: 1_001 },
  ] as const)(
    'resolves repeated fixed-edge stretches from the locked source at $num/$den',
    (frameRate) => {
      const original = createSpeedCurvePlacement(curve('linear'), source(12_000_000), 6_000_000);
      const fixedUs = frameStartUs(37, frameRate);
      const request = {
        members: [{ placement: original }],
        frameRate,
        fixedEdge: 'start' as const,
        fixedUs,
        available: { minUs: 1, maxUs: 8_000_000 },
      };
      const first = resolveSpeedCurveGrid({ ...request, targetDurationUs: 3_000_000 });
      const priorStretch = stretchSpeedCurve(original, first.durationUs);
      const direct = resolveSpeedCurveGrid({ ...request, targetDurationUs: 4_000_000 });
      const repeated = resolveSpeedCurveGrid({
        ...request,
        members: [{ placement: priorStretch }],
        targetDurationUs: 4_000_000,
      });
      expect(repeated).toEqual(direct);
      const final = stretchSpeedCurve(priorStretch, repeated.durationUs);
      const fromOriginal = stretchSpeedCurve(original, direct.durationUs);
      expect(final).toEqual(fromOriginal);
      expect(createSpeedCurveSampler(final).sourceBoundaryAtUs(final.durationUs)).toBe(12_000_000);
      expect(direct.startUs).toBe(fixedUs);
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

describe('speed-curve input contracts (4C.1-01)', () => {
  const shape = (): SpeedCurveV1 => ({ ...curve('smooth'), presetId: 'hero' });
  const placement = () =>
    trimSpeedCurve(
      createSpeedCurvePlacement(shape(), source(8_192_000, 'reverse', 100), 4_096_000),
      1_024_000,
      3_072_000,
    );

  it.each(
    [undefined, null, false, 'curve', [], Object.assign([], curve('linear'))].map(
      (value) => [value] as const,
    ),
  )('reports a malformed curve record without coercing it: %s', (value) => {
    expect(validateSpeedCurveV1(value)).not.toEqual([]);
  });

  it.each([
    ['unknown version', { ...curve('linear'), version: 2 }],
    ['missing pitch policy', { ...curve('linear'), preservePitch: undefined }],
    ['coerced pitch policy', { ...curve('linear'), preservePitch: 'true' }],
    ['unknown preset', { ...curve('linear'), presetId: 'unknown' }],
    ['missing points', { ...curve('linear'), points: undefined }],
    ['sparse points', { ...curve('linear'), points: Array(2) }],
    ['array point records', { ...curve('linear'), points: [[], []] }],
  ])('rejects %s', (_label, value) => {
    expect(validateSpeedCurveV1(value)).not.toEqual([]);
  });

  it.each([0, -1, 0.099, 8.001, NaN, Infinity, -Infinity, '1', null, 1n])(
    'rejects an invalid positive speed magnitude: %s',
    (speed) => {
      const points = curve('linear').points.map((point) => ({ ...point, speed }));
      expect(validateSpeedCurveV1({ ...curve('linear'), points })).not.toEqual([]);
    },
  );

  it.each(['0', null, undefined, NaN, Infinity, -0.1, 1.1, 0n, Symbol('offset')])(
    'rejects unknown/nonfinite normalized coordinates without throwing: %s',
    (at) => {
      const points = [
        { at, speed: 1, easing: 'linear' },
        { at: 1, speed: 2, easing: 'hold' },
      ];
      expect(validateSpeedCurveV1({ ...curve('linear'), points })).not.toEqual([]);
    },
  );

  it('enforces exact endpoint, ordering, easing and minimum-spacing obligations', () => {
    const points = (offsets: readonly number[]) =>
      offsets.map((at) => ({ at, speed: 1, easing: 'linear' as const }));
    for (const offsets of [
      [0.1, 1],
      [0, 0.9],
      [0, 0.5, 0.5, 1],
      [0, 0.7, 0.4, 1],
    ]) {
      expect(validateSpeedCurveV1({ ...shape(), points: points(offsets) })).not.toEqual([]);
    }
    expect(
      validateSpeedCurveV1({
        ...shape(),
        points: points([0, MIN_SPEED_CURVE_POINT_SPACING, 1]),
      }),
    ).toEqual([]);
    expect(
      validateSpeedCurveV1({
        ...shape(),
        points: points([0, MIN_SPEED_CURVE_POINT_SPACING / 2, 1]),
      }),
    ).not.toEqual([]);
    expect(
      validateSpeedCurveV1({
        ...shape(),
        points: [
          { at: 0, speed: 1, easing: 'bezier' },
          { at: 1, speed: 1, easing: 'hold' },
        ],
      }),
    ).not.toEqual([]);
  });

  it('accepts the shared point budget exactly and rejects one additional point', () => {
    const points = (count: number) =>
      Array.from({ length: count }, (_, index) => ({
        at: index / (count - 1),
        speed: 1,
        easing: 'smooth' as const,
      }));
    expect(validateSpeedCurveV1({ ...shape(), points: points(MAX_SPEED_CURVE_POINTS) })).toEqual(
      [],
    );
    expect(
      validateSpeedCurveV1({ ...shape(), points: points(MAX_SPEED_CURVE_POINTS + 1) }),
    ).not.toEqual([]);
  });

  it('round-trips explicit pitch, direction, locked source and retained domain unchanged', () => {
    for (const direction of ['forward', 'reverse'] as const) {
      for (const preservePitch of [true, false]) {
        const original = trimSpeedCurve(
          createSpeedCurvePlacement(
            { ...shape(), preservePitch },
            source(8_192_000, direction, 100),
            4_096_000,
          ),
          1_024_000,
          3_072_000,
        );
        const serialized = JSON.stringify(original);
        const restored: unknown = JSON.parse(serialized);
        expect(validateSpeedCurvePlacement(restored)).toEqual([]);
        expect(JSON.stringify(restored)).toBe(serialized);
        expect(restored).toEqual(original);
        expect(original.domain).toEqual({ start: 0.25, end: 0.75 });
        expect(original.source).toEqual(source(8_192_000, direction, 100));
        const reloaded = createSpeedCurveSampler(restored as SpeedCurvePlacement);
        const before = createSpeedCurveSampler(original);
        for (const timeUs of [0, 1, 512_000, 2_047_999]) {
          expect(reloaded.sampleAtUs(timeUs)).toBe(before.sampleAtUs(timeUs));
        }
      }
    }
  });

  it.each(
    [undefined, null, [], {}, { source: null }, { domain: null }].map((value) => [value] as const),
  )('reports malformed placement records instead of dereferencing them: %s', (value) => {
    expect(validateSpeedCurvePlacement(value)).not.toEqual([]);
  });

  it('rejects incomplete or invalid placement metadata through the common validator', () => {
    const good = placement();
    const bad = [
      { ...good, curve: { ...good.curve, version: 2 } },
      { ...good, source: null },
      { ...good, source: [] },
      { ...good, source: { ...good.source, direction: undefined } },
      { ...good, source: { ...good.source, direction: -1 } },
      { ...good, source: { ...good.source, startUs: -1 } },
      { ...good, source: { ...good.source, startUs: 0.5 } },
      { ...good, source: { ...good.source, endUs: good.source.startUs } },
      { ...good, source: { ...good.source, endUs: good.source.mediaDurationUs + 1 } },
      { ...good, source: { ...good.source, mediaDurationUs: Infinity } },
      { ...good, domain: null },
      { ...good, domain: { start: 0.75, end: 0.25 } },
      { ...good, domain: { start: 0.5, end: 0.5 } },
      { ...good, domain: { start: -0.1, end: 1 } },
      { ...good, domain: { start: 0, end: 1.1 } },
      { ...good, domain: { start: NaN, end: 1 } },
      { ...good, domain: { start: 0, end: '1' } },
      ...[0, -1, 0.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1].map((durationUs) => ({
        ...good,
        durationUs,
      })),
    ];
    for (const value of bad) expect(validateSpeedCurvePlacement(value)).not.toEqual([]);
    expect(validateSpeedCurvePlacement(good)).toEqual([]);
  });

  it('does not let trim carry an invalid authoring curve into a new placement', () => {
    const good = placement();
    const broken = {
      ...good,
      curve: {
        ...good.curve,
        points: [{ at: 0, speed: 0, easing: 'linear' }, good.curve.points[1]],
      },
    } as SpeedCurvePlacement;
    expect(() => trimSpeedCurve(broken, 0, 1_000_000)).toThrow(/speed must be/u);
    expect(() =>
      trimSpeedCurve({ ...good, source: null } as unknown as SpeedCurvePlacement, 0, 1_000_000),
    ).toThrow(RangeError);
  });

  it('owns literal point edits, marks a preset custom and preserves the existing placement', () => {
    const original = placement();
    const before = JSON.stringify(original);
    const proposed = [
      { at: 0, speed: 1.25, easing: 'hold' as const },
      { at: 0.4, speed: 2.5, easing: 'smooth' as const },
      { at: 1, speed: 1.75, easing: 'linear' as const },
    ];
    const edited = editSpeedCurvePoints(original.curve, proposed);
    expect(edited).toEqual({ ...original.curve, presetId: 'custom', points: proposed });
    expect(edited.preservePitch).toBe(original.curve.preservePitch);
    expect(edited.points).not.toBe(proposed);
    expect(edited.points[0]).not.toBe(proposed[0]);
    expect(Object.isFrozen(edited)).toBe(true);
    expect(Object.isFrozen(edited.points)).toBe(true);
    expect(edited.points.every(Object.isFrozen)).toBe(true);
    proposed[0]!.speed = 4;
    expect(edited.points[0]!.speed).toBe(1.25);
    expect(JSON.stringify(original)).toBe(before);
    const next = { ...original, curve: edited };
    expect(validateSpeedCurvePlacement(next)).toEqual([]);
    expect(next.source).toBe(original.source);
    expect(next.domain).toBe(original.domain);
    expect(next.durationUs).toBe(original.durationUs);
  });

  it('rejects invalid edits atomically instead of clamping or applying a preset shape', () => {
    const original = placement();
    const before = JSON.stringify(original);
    expect(() =>
      editSpeedCurvePoints(original.curve, [
        { at: 0, speed: 1, easing: 'smooth' },
        { at: 1, speed: 9, easing: 'linear' },
      ]),
    ).toThrow(/speed must be/u);
    expect(() =>
      editSpeedCurvePoints(original.curve, [
        { at: 0, speed: 1, easing: 'smooth' },
        { at: MIN_SPEED_CURVE_POINT_SPACING / 2, speed: 1, easing: 'linear' },
        { at: 1, speed: 1, easing: 'hold' },
      ]),
    ).toThrow(/span at least/u);
    expect(JSON.stringify(original)).toBe(before);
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

  it.each(['forward', 'reverse'] as const)(
    'retains exact fractional-knot brackets and playable/exclusive anchors for %s',
    (direction) => {
      const shape: SpeedCurveV1 = {
        ...curve('linear'),
        points: [
          { at: 0, speed: 1, easing: 'hold' },
          { at: 0.25, speed: 3, easing: 'smooth' },
          { at: 1, speed: 2, easing: 'linear' },
        ],
      };
      const placement = createSpeedCurvePlacement(
        shape,
        source(10_000_004, direction, 27),
        5_000_002,
      );
      const compiled = compileSpeedCurveRemap(placement, {
        sourceFrameRate: ntsc,
        audioSampleRate: 48_000,
      });
      const sampler = createSpeedCurveSampler(placement);
      const keys = new Map(compiled.remap.keyframes.map((key) => [key.timeUs, key.sourceTimeUs]));
      for (const time of [
        0,
        1_250_000,
        1_250_001,
        placement.durationUs - 1,
        placement.durationUs,
      ]) {
        expect(keys.has(time)).toBe(true);
        expect(keys.get(time)).toBe(sampler.sampleAtUs(time));
      }
      expect(compiled.errorBudgetUs).toBe(1_000_000 / 48_000);
      expect(compiled.worstCaseErrorUs).toBeLessThanOrEqual(compiled.errorBudgetUs);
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

  it.each(['forward', 'reverse'] as const)(
    'matches binary seeks and sequential cursor on a compiled %s curve with backward jumps',
    (direction) => {
      const placement = createSpeedCurvePlacement(
        curve('smooth'),
        source(8_192_000, direction),
        4_096_000,
      );
      const { remap } = compileSpeedCurveRemap(placement, {
        sourceFrameRate: ntsc,
        audioSampleRate: 48_000,
      });
      const cursor = createTimeRemapCursor(remap);
      const knots = remap.keyframes.flatMap(({ timeUs }) => [
        Math.max(0, timeUs - 1),
        timeUs,
        Math.min(placement.durationUs, timeUs + 1),
      ]);
      let state = 0x12345678;
      const seeks = Array.from({ length: 256 }, () => {
        state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0;
        return state % (placement.durationUs + 1);
      });
      const forward = [...knots].sort((a, b) => a - b);
      for (const timeUs of [...forward, ...seeks, ...forward.reverse(), 0, placement.durationUs]) {
        expect(cursor(timeUs)).toBe(sampleTimeRemap(remap, timeUs));
      }
    },
  );

  it.each([
    { num: 24_000, den: 1_001 },
    { num: 30_000, den: 1_001 },
    { num: 60_000, den: 1_001 },
  ] as const)(
    'keeps one-frame compiled endpoints in bounds at $num/$den and both PCM rates',
    (rate) => {
      const duration = frameStartUs(1, rate);
      for (const direction of ['forward', 'reverse'] as const) {
        const placement = createSpeedCurvePlacement(
          curve('hold', 1, 1),
          source(duration, direction, 27),
          duration,
        );
        for (const audioSampleRate of [44_100, 48_000]) {
          const result = compileSpeedCurveRemap(placement, {
            sourceFrameRate: rate,
            audioSampleRate,
          });
          const first = direction === 'forward' ? 27 : 27 + duration - 1;
          const last = direction === 'forward' ? 27 + duration - 1 : 27;
          expect(sampleTimeRemap(result.remap, 0)).toBe(first);
          expect(sampleTimeRemap(result.remap, duration - 1)).toBe(last);
          expect(sampleTimeRemap(result.remap, duration)).toBe(last);
          expect(
            result.remap.keyframes.every(
              (key) => key.sourceTimeUs >= 27 && key.sourceTimeUs < 27 + duration,
            ),
          ).toBe(true);
          expect(result.worstCaseErrorUs).toBeLessThanOrEqual(1_000_000 / audioSampleRate);
        }
      }
    },
  );

  it('stops subdivision when the caller’s time budget expires without returning partial keys', () => {
    const placement = createSpeedCurvePlacement(curve('smooth'), source(12_000_000), 6_000_000);
    const options = { audioSampleRate: 48_000 };
    const reference = compileSpeedCurveRemap(placement, options);
    let remaining = 3;
    expect(() =>
      compileSpeedCurveRemap(placement, { ...options, timeBudgetExpired: () => --remaining < 0 }),
    ).toThrow(/time budget/u);
    expect(remaining).toBe(-1);
    expect(
      compileSpeedCurveRemap(placement, { ...options, timeBudgetExpired: () => false }),
    ).toEqual(reference);
  });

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
