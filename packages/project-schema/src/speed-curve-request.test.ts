import { describe, expect, it } from 'vitest';
import { SPEED_CURVE_PRESETS } from './speed-curve-presets.js';
import { validateSpeedCurveRequest } from './speed-curve-request.js';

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
