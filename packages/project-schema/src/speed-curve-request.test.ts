import { describe, expect, it } from 'vitest';
import { SPEED_CURVE_PRESETS } from './speed-curve-presets.js';
import { speedCurveOutputLimitUs, validateSpeedCurveRequest } from './speed-curve-request.js';
import { createSpeedCurvePlacement } from './speed-curve.js';

const base = {
  compositionId: 'root',
  trackId: 'track',
  clipId: 'clip',
  baseRevision: 'rev',
  preservePitch: true,
  shape: { preset: 'hero' },
  target: { durationUs: 1_000_000 },
};
const points = [
  { at: 0, speed: 1, easing: 'linear' },
  { at: 1, speed: 2, easing: 'hold' },
];

describe('speed curve output limits', () => {
  function placement(mediaDurationUs: number) {
    return createSpeedCurvePlacement(
      {
        version: 1,
        preservePitch: true,
        points: [
          { at: 0, speed: 1, easing: 'linear' },
          { at: 1, speed: 1, easing: 'hold' },
        ],
      },
      { startUs: 0, endUs: mediaDurationUs, mediaDurationUs, direction: 'forward' },
      mediaDurationUs,
    );
  }

  it('limits audio output independently of original duration', () => {
    const original = placement(90_000_000);
    const limit = speedCurveOutputLimitUs(original, 48_000);
    expect(limit).toBe(10_416_666);
    expect(limit).toBeGreaterThanOrEqual(10_000_000);
    expect(speedCurveOutputLimitUs(original)).toBe(60_000_000);
  });

  it('accepts the 120-second original limit and rejects longer originals and invalid audio rates', () => {
    expect(speedCurveOutputLimitUs(placement(120_000_000), 48_000)).toBe(10_416_666);
    expect(speedCurveOutputLimitUs(placement(120_000_001), 48_000)).toBe(0);
    for (const rate of [0, -1, 1.5, NaN, Infinity])
      expect(speedCurveOutputLimitUs(placement(60_000_000), rate)).toBe(0);
  });
});
describe('shared speed curve request syntax', () => {
  it('accepts every shipped preset and a validated custom point list with either target form', () => {
    for (const preset of SPEED_CURVE_PRESETS)
      expect(validateSpeedCurveRequest({ ...base, shape: { preset: preset.id } }).ok).toBe(true);
    expect(
      validateSpeedCurveRequest({
        ...base,
        shape: { points },
        target: { edge: 'start', timeUs: 0 },
      }),
    ).toMatchObject({ ok: true });
  });
  it.each([undefined, null, '', ' x', 'x'.repeat(257), 4])('rejects invalid ID %s', (clipId) => {
    expect(validateSpeedCurveRequest({ ...base, clipId }).ok).toBe(false);
  });
  it('requires revision and explicit pitch and rejects mixed or malformed shape and target forms', () => {
    for (const change of [
      { baseRevision: '' },
      { preservePitch: undefined },
      { unexpected: true },
      { shape: {} },
      { shape: { preset: 'unknown' } },
      { shape: { preset: 'hero', points } },
      { shape: { points: [{ ...points[0], unexpected: true }, points[1]] } },
      { shape: { points: [{ at: 0, speed: 0, easing: 'linear' }, points[1]] } },
      { target: {} },
      { target: { durationUs: 0 } },
      { target: { durationUs: 1, edge: 'end', timeUs: 1 } },
      { target: { edge: 'end', timeUs: -1 } },
      { target: { edge: 'start', timeUs: 1.5 } },
    ])
      expect(validateSpeedCurveRequest({ ...base, ...change }).ok).toBe(false);
  });
});
