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
it('preserves signed extrema and channels with overlap and bounded clip', () => {
  const { ctx, rects, raw } = context();
  const positive = Array.from({ length: 128 }, () => ({ min: 0, max: 0 }));
  positive[1] = { min: 0, max: 1 };
  const negative = positive.map((p) => ({ min: -p.max, max: -p.min }));
  paintWaveform(ctx, [positive, negative], 80, 100, 2, 0.5);
  expect(raw.rect).toHaveBeenCalledWith(0, 0, 80, 100);
  expect(raw.clip).toHaveBeenCalledOnce();
  expect(raw.restore).toHaveBeenCalledOnce();
  expect(rects.some((r) => r.y < 25 && r.h > 10)).toBe(true);
  expect(rects.some((r) => r.y >= 75 && r.h > 10)).toBe(true);
  expect(rects.some((r) => r.color === '#34d399')).toBe(true);
  expect(rects.some((r) => r.color === '#60a5fa')).toBe(true);
});
it('keeps silence flat at device-pixel thickness and does not invent missing bins', () => {
  const { ctx, rects } = context();
  paintWaveform(ctx, [[{ min: 0, max: 0 }]], 80, 20, 2);
  expect(rects.every((r) => r.h === 0.5)).toBe(true);
  const none = context();
  paintWaveform(none.ctx, [[undefined]], 80, 20, 1);
  expect(none.rects).toHaveLength(0);
});
it('rejects invalid dimensions and out-of-policy bar counts', () => {
  const { ctx } = context();
  expect(() => paintWaveform(ctx, [], 1, 1, 1)).toThrow();
  expect(() => paintWaveform(ctx, [[{ min: 0, max: 0 }]], 1, 1, 1, 0, 63)).toThrow();
});
