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
it('combines channel magnitudes into a bottom-anchored continuous silhouette with a transient', () => {
  const { ctx, rects, raw } = context();
  const left = Array.from({ length: 80 }, () => ({ min: -0.1, max: 0.1 }));
  const right = Array.from({ length: 80 }, (_, i) => ({ min: i >= 40 ? -0.6 : -0.05, max: 0 }));
  left[20] = { min: -1, max: 0 };
  paintWaveform(ctx, [left, right], 80, 100, 2);
  expect(raw.rect).toHaveBeenCalledWith(0, 0, 80, 100);
  expect(raw.restore).toHaveBeenCalledOnce();
  expect(rects).toHaveLength(80);
  expect(rects[0]).toEqual({ x: 0, y: 90, w: 1, h: 10, color: '#c4c4c7' });
  expect(rects[20]).toEqual({ x: 20, y: 0, w: 1, h: 100, color: '#c4c4c7' });
  expect(rects[40]).toEqual({ x: 40, y: 40, w: 1, h: 60, color: '#c4c4c7' });
  expect(rects.every((r) => r.y + r.h === 100)).toBe(true);
  expect(rects.every((r, i) => r.x === i && r.w === 1)).toBe(true);
});
it('shows a lighter progress sweep with no gap through a partially played bin', () => {
  const { ctx, rects } = context();
  paintWaveform(ctx, [Array(80).fill({ min: -0.5, max: 0.5 })], 80, 20, 2, 0.50625);
  expect(rects[0]!.color).toBe('#eeeeef');
  expect(rects[40]).toEqual({ x: 40, y: 10, w: 0.5, h: 10, color: '#eeeeef' });
  expect(rects[41]).toEqual({ x: 40.5, y: 10, w: 0.5, h: 10, color: '#c4c4c7' });
});
it('renders a one-device-pixel baseline for silence and leaves missing intervals unpainted', () => {
  const { ctx, rects } = context();
  const peaks = Array(80).fill({ min: 0, max: 0 });
  peaks[2] = undefined;
  paintWaveform(ctx, [peaks], 80, 20, 2);
  expect(rects).toHaveLength(79);
  expect(rects.every((r) => r.h === 0.5 && r.y === 19.5)).toBe(true);
  expect(rects.some((r) => r.x === 2)).toBe(false);
});
it('snaps shared bin boundaries to physical pixels at fractional scale', () => {
  const { ctx, rects } = context();
  paintWaveform(ctx, [Array(80).fill({ min: -0.5, max: 0.5 })], 91, 20, 1.75);
  expect(rects[0]!.x).toBe(0);
  for (let i = 1; i < rects.length; i++) {
    expect(rects[i]!.x).toBeCloseTo(rects[i - 1]!.x + rects[i - 1]!.w, 10);
    expect(rects[i]!.x * 1.75).toBeCloseTo(Math.round(rects[i]!.x * 1.75), 10);
  }
  expect(rects.at(-1)!.x + rects.at(-1)!.w).toBeCloseTo(91, 10);
});
it('rejects invalid dimensions and out-of-policy bar counts', () => {
  const { ctx } = context();
  expect(() => paintWaveform(ctx, [], 1, 1, 1)).toThrow();
  expect(() => paintWaveform(ctx, [[{ min: 0, max: 0 }]], 1, 1, 1, 0, 63)).toThrow();
});
