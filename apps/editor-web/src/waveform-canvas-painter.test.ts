import { it, expect, vi } from 'vitest';
import { paintWaveform } from './waveform-canvas-painter.js';
function context() {
  const rects: { x: number; y: number; w: number; h: number; color: string }[] = [];
  const ctx = {
    fillStyle: '',
    save: vi.fn(),
    restore: vi.fn(),
    beginPath: vi.fn(),
    rect: vi.fn(),
    clip: vi.fn(),
    fillRect(x: number, y: number, w: number, h: number) {
      rects.push({ x, y, w, h, color: ctx.fillStyle });
    },
  };
  return { ctx: ctx as unknown as CanvasRenderingContext2D, rects, raw: ctx };
}
it('aggregates channels and transient peaks into separated bottom-aligned bars', () => {
  const { ctx, rects } = context();
  const left = Array.from({ length: 80 }, () => ({ min: -0.1, max: 0.1 }));
  const right = Array.from({ length: 80 }, (_, i) => ({ min: i >= 40 ? -0.6 : -0.05, max: 0 }));
  left[20] = { min: -1, max: 0 };
  paintWaveform(ctx, [left, right], 80, 100, 2);
  expect(rects).toHaveLength(26);
  expect(rects.filter((r) => r.h === 100)).toHaveLength(1);
  expect(rects.some((r) => r.h === 60)).toBe(true);
  expect(rects.every((r) => r.y + r.h === 100)).toBe(true);
  for (let i = 1; i < rects.length; i++)
    expect(rects[i]!.x - (rects[i - 1]!.x + rects[i - 1]!.w)).toBeCloseTo(0.5);
});
it('preserves the lighter playback sweep within a partially played bar', () => {
  const { ctx, rects } = context();
  paintWaveform(ctx, [Array(80).fill({ min: -0.5, max: 0.5 })], 80, 20, 2, 0.51);
  expect(rects.some((r) => r.color === '#eeeeef')).toBe(true);
  expect(rects.some((r) => r.color === '#c4c4c7')).toBe(true);
  expect(
    rects.some(
      (r, i) =>
        i > 0 &&
        rects[i - 1]!.color === '#eeeeef' &&
        r.color === '#c4c4c7' &&
        Math.abs(r.x - (rects[i - 1]!.x + rects[i - 1]!.w)) < 1e-8,
    ),
  ).toBe(true);
});
it('does not draw silent or missing intervals', () => {
  const { ctx, rects } = context();
  const peaks = Array(80).fill({ min: 0, max: 0 });
  peaks[2] = undefined;
  paintWaveform(ctx, [peaks], 80, 20, 2);
  expect(rects).toHaveLength(0);
});
it('keeps silent buckets empty between upper-only spaced bars', () => {
  const { ctx, rects } = context();
  const peaks = Array.from({ length: 160 }, () => ({ min: 0, max: 0 }));
  peaks[0] = { min: 0, max: 0.5 };
  peaks[5] = { min: 0, max: 0.25 };
  paintWaveform(ctx, [peaks], 280, 20, 2);
  expect(rects).toEqual([
    { x: 0, y: 10, w: 3, h: 10, color: '#c4c4c7' },
    { x: 7, y: 15, w: 3, h: 5, color: '#c4c4c7' },
  ]);
});
it('keeps exact playback boundaries from painting the next spaced bar', () => {
  const { ctx, rects } = context();
  paintWaveform(ctx, [Array(80).fill({ min: 0, max: 0.5 })], 280, 20, 2, 0.125);
  const played = rects.filter((r) => r.color === '#eeeeef');
  const remaining = rects.filter((r) => r.color === '#c4c4c7');
  expect(played).toHaveLength(10);
  expect(played.at(-1)).toMatchObject({ x: 31.5, w: 3 });
  expect(remaining[0]).toMatchObject({ x: 35, w: 3 });
});
it('uses one physical pixel gaps at fractional scale', () => {
  const { ctx, rects } = context();
  paintWaveform(ctx, [Array(80).fill({ min: -0.5, max: 0.5 })], 91, 20, 1.75);
  for (let i = 1; i < rects.length; i++) {
    expect((rects[i]!.x - rects[i - 1]!.x - rects[i - 1]!.w) * 1.75).toBeCloseTo(1);
    expect(rects[i]!.x * 1.75).toBeCloseTo(Math.round(rects[i]!.x * 1.75));
  }
});
it('rejects invalid dimensions and out-of-policy bar counts', () => {
  const { ctx } = context();
  expect(() => paintWaveform(ctx, [], 1, 1, 1)).toThrow();
  expect(() => paintWaveform(ctx, [[{ min: 0, max: 0 }]], 1, 1, 1, 0, 63)).toThrow();
});
