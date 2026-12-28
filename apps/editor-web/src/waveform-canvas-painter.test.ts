import { it, expect, vi } from 'vitest';
import {
  LIBRARY_WAVEFORM_MAX_HEIGHT_RATIO,
  LIBRARY_WAVEFORM_PALETTE,
  paintWaveform,
} from './waveform-canvas-painter.js';

function context() {
  const fills: string[] = [];
  const strokes: string[] = [];
  const points: Array<{ readonly x: number; readonly y: number }> = [];
  const clipRects: Array<{
    readonly x: number;
    readonly y: number;
    readonly w: number;
    readonly h: number;
  }> = [];
  const ctx = {
    fillStyle: '',
    strokeStyle: '',
    lineWidth: 1,
    lineJoin: 'miter',
    save: vi.fn(),
    restore: vi.fn(),
    beginPath: vi.fn(),
    closePath: vi.fn(),
    clip: vi.fn(),
    rect(x: number, y: number, w: number, h: number) {
      clipRects.push({ x, y, w, h });
    },
    moveTo(x: number, y: number) {
      points.push({ x, y });
    },
    lineTo(x: number, y: number) {
      points.push({ x, y });
    },
    fill() {
      fills.push(ctx.fillStyle);
    },
    stroke() {
      strokes.push(ctx.strokeStyle);
    },
  };
  return { ctx: ctx as unknown as CanvasRenderingContext2D, fills, strokes, points, clipRects };
}

it('aggregates channels into a lower-height bottom-anchored timeline-style filled area curve', () => {
  const { ctx, fills, strokes, points } = context();
  const left = Array.from({ length: 80 }, () => ({ min: -0.1, max: 0.1 }));
  const right = Array.from({ length: 80 }, (_, i) => ({ min: i >= 40 ? -0.6 : -0.05, max: 0 }));
  left[20] = { min: -1, max: 0 };

  paintWaveform(ctx, [left, right], 160, 100, 2);

  expect(fills).toEqual([LIBRARY_WAVEFORM_PALETTE.fill]);
  expect(strokes).toContain(LIBRARY_WAVEFORM_PALETTE.baseline);
  expect(strokes).toContain(LIBRARY_WAVEFORM_PALETTE.contour);

  // Peak amplitude stays bounded by LIBRARY_WAVEFORM_MAX_HEIGHT_RATIO (lower profile than full card height)
  const minY = Math.min(...points.map((p) => p.y));
  const expectedMinY = 99.5 - 98 * LIBRARY_WAVEFORM_MAX_HEIGHT_RATIO;
  expect(minY).toBeCloseTo(expectedMinY, 2);
  expect(minY).toBeGreaterThan(40);
});

it('paints a brighter played region and playhead cursor when progress > 0', () => {
  const { ctx, fills, strokes, clipRects } = context();
  paintWaveform(ctx, [Array(80).fill({ min: -0.5, max: 0.5 })], 160, 48, 2, 0.5);

  expect(fills).toEqual([LIBRARY_WAVEFORM_PALETTE.fill, LIBRARY_WAVEFORM_PALETTE.playedFill]);
  expect(strokes).toContain(LIBRARY_WAVEFORM_PALETTE.contour);
  expect(strokes).toContain(LIBRARY_WAVEFORM_PALETTE.playedContour);
  expect(strokes).toContain(LIBRARY_WAVEFORM_PALETTE.playhead);
  expect(clipRects).toContainEqual({ x: 0, y: 0, w: 80, h: 48 });
});

it('draws only the subtle baseline on silent or missing intervals', () => {
  const { ctx, fills, strokes } = context();
  const peaks = Array(80).fill({ min: 0, max: 0 });
  peaks[2] = undefined;
  paintWaveform(ctx, [peaks], 120, 40, 2);

  expect(fills).toHaveLength(0);
  expect(strokes).toEqual([LIBRARY_WAVEFORM_PALETTE.baseline]);
});

it('rejects invalid dimensions and out-of-policy bar counts', () => {
  const { ctx } = context();
  expect(() => paintWaveform(ctx, [], 1, 1, 1)).toThrow();
  expect(() => paintWaveform(ctx, [[{ min: 0, max: 0 }]], 1, 1, 1, 0, 63)).toThrow();
});
