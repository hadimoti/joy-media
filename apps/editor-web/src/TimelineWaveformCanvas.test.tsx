// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  computeBoundedWaveformCanvasPlan,
  EMBEDDED_LINKED_AUDIO_RIBBON_HEIGHT_PX,
  MAX_WAVEFORM_CANVAS_TILE_CSS_PX,
  paintContinuousWaveformCanvas,
  resolveCanvasTrackWaveformColors,
  TimelineWaveformCanvas,
} from './TimelineWaveformCanvas.js';

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement | undefined;
let root: Root | undefined;

afterEach(() => {
  if (root !== undefined) {
    act(() => root?.unmount());
    root = undefined;
  }
  host?.remove();
  host = undefined;
});

describe('5B-05 / 5B-06: Continuous bounded-DPR waveform canvas & embedded linked-audio ribbon', () => {
  it('allocates only the bounded viewport intersection at actual DPR with zero giant full-clip backing store', () => {
    // 24-hour clip zoomed to 500,000 px wide, viewing a 900px viewport slice at 1.75x Windows DPR:
    const plan = computeBoundedWaveformCanvasPlan({
      clipWidthPx: 500_000,
      visibleStartPx: 120_000,
      visibleEndPx: 120_900,
      cssHeightPx: 36,
      dpr: 1.75,
    });
    expect(plan.leftPx).toBe(120_000);
    expect(plan.cssWidthPx).toBe(900);
    expect(plan.cssWidthPx).toBeLessThanOrEqual(MAX_WAVEFORM_CANVAS_TILE_CSS_PX);
    expect(plan.physicalWidthPx).toBe(Math.round(900 * 1.75));
    expect(plan.physicalHeightPx).toBe(Math.round(36 * 1.75));
    expect(plan.backingStoreBytes).toBe(plan.physicalWidthPx * plan.physicalHeightPx * 4);

    // Even if caller passes a 10,000px visible span, tile width stays strictly capped at 2048px.
    const capped = computeBoundedWaveformCanvasPlan({
      clipWidthPx: 500_000,
      visibleStartPx: 0,
      visibleEndPx: 10_000,
      cssHeightPx: 36,
      dpr: 2,
    });
    expect(capped.cssWidthPx).toBe(MAX_WAVEFORM_CANVAS_TILE_CSS_PX);
  });

  it('paints silence flat on baseline, paints warm crests for peaks >= 0.85, and renders 1 canvas with zero per-bar DOM nodes', () => {
    const calls: string[] = [];
    const fakeCtx = {
      save: () => calls.push('save'),
      restore: () => calls.push('restore'),
      setTransform: vi.fn(),
      clearRect: vi.fn(),
      beginPath: vi.fn(),
      moveTo: vi.fn(),
      lineTo: vi.fn(),
      closePath: vi.fn(),
      fill: vi.fn(),
      stroke: vi.fn(),
      fillRect: vi.fn(),
      strokeStyle: '',
      fillStyle: '',
      lineWidth: 1,
    } as unknown as CanvasRenderingContext2D;

    const silentStats = paintContinuousWaveformCanvas(
      fakeCtx,
      [
        { min: 0, max: 0 },
        { min: 0, max: 0 },
      ],
      200,
      32,
      1.5,
    );
    expect(silentStats).toEqual({ nonSilentColumns: 0, crestColumns: 0 });
    expect(fakeCtx.fillRect).not.toHaveBeenCalled();

    const activeStats = paintContinuousWaveformCanvas(
      fakeCtx,
      [
        { min: -0.2, max: 0.2 },
        { min: -0.92, max: 0.91 },
        { min: -0.5, max: 0.4 },
      ],
      200,
      32,
      1.5,
    );
    expect(activeStats).toEqual({ nonSilentColumns: 3, crestColumns: 1 });
    expect(fakeCtx.fillRect).toHaveBeenCalledTimes(1);

    // Mounted embedded linked-audio ribbon uses compact height & binds explicit source identity with 0 bar spans
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
    act(() => {
      root?.render(
        <TimelineWaveformCanvas
          buckets={Array.from({ length: 400 }, () => ({ min: -0.4, max: 0.4 }))}
          clipWidthPx={4000}
          visibleStartPx={100}
          visibleEndPx={700}
          dpr={1.75}
          sourceIdentity="clip-v1:asset-a:gen-2"
          compactRibbon
          muted={false}
        />,
      );
    });
    const canvases = host.querySelectorAll('canvas[data-waveform-canvas="true"]');
    expect(canvases).toHaveLength(1);
    expect(host.querySelectorAll('.timeline-clip-wave-bar')).toHaveLength(0);
    const canvas = canvases[0] as HTMLCanvasElement;
    expect(canvas.dataset.waveformCompactRibbon).toBe('true');
    expect(canvas.dataset.waveformSourceIdentity).toBe('clip-v1:asset-a:gen-2');
    expect(canvas.dataset.waveformDpr).toBe('1.75');
    expect(canvas.dataset.waveformSilenceFlat).toBe('false');
    expect(canvas.dataset.waveformTileWidthPx).toBe('600');
    expect(canvas.dataset.waveformPhysicalWidthPx).toBe(String(Math.round(600 * 1.75)));
    expect(canvas.style.height).toBe(`${EMBEDDED_LINKED_AUDIO_RIBBON_HEIGHT_PX}px`);

    // Strictly silent buckets expose data-waveform-silence-flat="true"
    act(() => {
      root?.render(
        <TimelineWaveformCanvas
          buckets={[
            { min: 0, max: 0 },
            { min: 0, max: 0 },
          ]}
          clipWidthPx={400}
          visibleStartPx={0}
          visibleEndPx={400}
          dpr={2}
          sourceIdentity="clip-silent:asset-s:gen-1"
          muted={false}
        />,
      );
    });
    const silentCanvas = host.querySelector(
      'canvas[data-waveform-canvas="true"]',
    ) as HTMLCanvasElement;
    expect(silentCanvas.dataset.waveformSilenceFlat).toBe('true');
    expect(silentCanvas.dataset.waveformDpr).toBe('2');
  });

  it('resolves CSS track swatch colors into Canvas2D-safe rgba() colors without color-mix()', () => {
    const violet = resolveCanvasTrackWaveformColors('#a78bfa');
    expect(violet).toBeDefined();
    expect(violet?.fillColor).toMatch(/^rgba\(\d+,\s*\d+,\s*\d+,\s*0\.38\)$/);
    expect(violet?.contourColor).toMatch(/^rgba\(\d+,\s*\d+,\s*\d+,\s*0\.92\)$/);
    expect(violet?.fillColor).not.toContain('color-mix');
    expect(violet?.contourColor).not.toContain('color-mix');

    const rgb = resolveCanvasTrackWaveformColors('rgb(34, 211, 238)');
    expect(rgb?.fillColor).toBe('rgba(34, 211, 238, 0.38)');
    expect(resolveCanvasTrackWaveformColors('')).toBeUndefined();
    expect(resolveCanvasTrackWaveformColors('var(--unresolved)')).toBeUndefined();
  });

  it('clears the full backing store in identity transform before applying fractional DPR scaleX', () => {
    const ops: Array<readonly [string, readonly number[]]> = [];
    const fakeCtx = {
      canvas: { width: 1024, height: 48 },
      save: () => ops.push(['save', []]),
      restore: () => ops.push(['restore', []]),
      setTransform: (...args: number[]) => ops.push(['setTransform', args]),
      clearRect: (...args: number[]) => ops.push(['clearRect', args]),
      beginPath: vi.fn(),
      moveTo: vi.fn(),
      lineTo: vi.fn(),
      closePath: vi.fn(),
      fill: vi.fn(),
      stroke: vi.fn(),
      fillRect: vi.fn(),
      strokeStyle: '',
      fillStyle: '',
      lineWidth: 1,
    } as unknown as CanvasRenderingContext2D;

    const dpr = 1.75;
    const cssWidthPx = 500;
    const scaleX = 1024 / (cssWidthPx * dpr);
    paintContinuousWaveformCanvas(fakeCtx, [{ min: -0.5, max: 0.5 }], cssWidthPx, 27, dpr, {
      scaleX,
    });

    expect(ops[0]).toEqual(['save', []]);
    expect(ops[1]).toEqual(['setTransform', [1, 0, 0, 1, 0, 0]]);
    expect(ops[2]).toEqual(['clearRect', [0, 0, 1024, 48]]);
    expect(ops[3]?.[0]).toBe('setTransform');
    expect(ops[3]?.[1]?.[0]).toBeCloseTo(dpr * scaleX, 6);
    expect(ops[3]?.[1]?.[3]).toBeCloseTo(dpr, 6);
  });
});
