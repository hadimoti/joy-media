import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { WaveformBucket } from '@joy-media/audio-core';

/** Maximum single-tile CSS width (px) so 1h/24h clips never allocate a giant full-clip canvas. */
export const MAX_WAVEFORM_CANVAS_TILE_CSS_PX = 2048;

/** Compact embedded linked-audio ribbon height (px) inside video clips (5B-06). */
export const EMBEDDED_LINKED_AUDIO_RIBBON_HEIGHT_PX = 16;

export const WAVEFORM_CANVAS_PALETTE = Object.freeze({
  baseline: 'rgba(255, 255, 255, 0.14)',
  fill: 'rgba(104, 196, 172, 0.34)',
  contour: 'rgba(136, 224, 198, 0.82)',
  crestWarm: 'rgba(255, 213, 104, 0.92)',
  mutedFill: 'rgba(161, 161, 170, 0.18)',
  mutedContour: 'rgba(161, 161, 170, 0.42)',
});

function parseCssTrackRgb(rawColor: string): { r: number; g: number; b: number } | undefined {
  const trimmed = rawColor.trim();
  if (trimmed.length === 0) return undefined;
  const hex6 = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})(?:[0-9a-f]{2})?$/i.exec(trimmed);
  if (hex6 !== null) {
    return {
      r: Number.parseInt(hex6[1]!, 16),
      g: Number.parseInt(hex6[2]!, 16),
      b: Number.parseInt(hex6[3]!, 16),
    };
  }
  const hex3 = /^#([0-9a-f])([0-9a-f])([0-9a-f])$/i.exec(trimmed);
  if (hex3 !== null) {
    return {
      r: Number.parseInt(hex3[1]! + hex3[1]!, 16),
      g: Number.parseInt(hex3[2]! + hex3[2]!, 16),
      b: Number.parseInt(hex3[3]! + hex3[3]!, 16),
    };
  }
  const rgbMatch = /^rgba?\(\s*(\d{1,3})\s*[,\s]\s*(\d{1,3})\s*[,\s]\s*(\d{1,3})/i.exec(trimmed);
  if (rgbMatch !== null) {
    return {
      r: Math.min(255, Number.parseInt(rgbMatch[1]!, 10)),
      g: Math.min(255, Number.parseInt(rgbMatch[2]!, 10)),
      b: Math.min(255, Number.parseInt(rgbMatch[3]!, 10)),
    };
  }
  return undefined;
}

/**
 * Convert a CSS `--timeline-track-color` value into Canvas2D-safe `rgba(...)` fill and contour colors
 * without passing CSS Color 5 `color-mix()` strings directly to `CanvasRenderingContext2D`.
 */
export function resolveCanvasTrackWaveformColors(
  rawTrackColor: string,
): { readonly fillColor: string; readonly contourColor: string } | undefined {
  const rgb = parseCssTrackRgb(rawTrackColor);
  if (rgb === undefined) return undefined;
  const contourR = Math.min(255, Math.round(rgb.r * 0.82 + 255 * 0.18));
  const contourG = Math.min(255, Math.round(rgb.g * 0.82 + 255 * 0.18));
  const contourB = Math.min(255, Math.round(rgb.b * 0.82 + 255 * 0.18));
  return {
    fillColor: `rgba(${rgb.r}, ${rgb.g}, ${rgb.b}, 0.38)`,
    contourColor: `rgba(${contourR}, ${contourG}, ${contourB}, 0.92)`,
  };
}

export interface WaveformCanvasTilePlan {
  readonly leftPx: number;
  readonly cssWidthPx: number;
  readonly cssHeightPx: number;
  readonly physicalWidthPx: number;
  readonly physicalHeightPx: number;
  readonly backingStoreBytes: number;
}

/**
 * Compute bounded viewport-intersection canvas dimensions at actual DPR (5B-05 / 5B-11).
 * Never allocates by whole-clip width; caps each tile at `MAX_WAVEFORM_CANVAS_TILE_CSS_PX`.
 */
export function computeBoundedWaveformCanvasPlan(options: {
  readonly clipWidthPx: number;
  readonly visibleStartPx: number;
  readonly visibleEndPx: number;
  readonly cssHeightPx: number;
  readonly dpr: number;
}): WaveformCanvasTilePlan {
  const safeDpr = Number.isFinite(options.dpr) && options.dpr > 0 ? Math.min(4, options.dpr) : 1;
  const safeHeight = Math.max(8, Math.round(options.cssHeightPx));
  const clampedStart = Math.max(
    0,
    Math.min(options.clipWidthPx, Math.floor(options.visibleStartPx)),
  );
  const clampedEnd = Math.max(
    clampedStart,
    Math.min(options.clipWidthPx, Math.ceil(options.visibleEndPx)),
  );
  const cssWidthPx = Math.max(
    1,
    Math.min(MAX_WAVEFORM_CANVAS_TILE_CSS_PX, Math.max(1, clampedEnd - clampedStart)),
  );
  const physicalWidthPx = Math.max(1, Math.round(cssWidthPx * safeDpr));
  const physicalHeightPx = Math.max(1, Math.round(safeHeight * safeDpr));
  return {
    leftPx: clampedStart,
    cssWidthPx,
    cssHeightPx: safeHeight,
    physicalWidthPx,
    physicalHeightPx,
    backingStoreBytes: physicalWidthPx * physicalHeightPx * 4,
  };
}

/**
 * Paint a bottom-anchored continuous peak-preserving waveform onto a 2D canvas context (5B-05).
 * Silence (`min === 0 && max === 0`) remains strictly flat on the baseline.
 */
export function paintContinuousWaveformCanvas(
  ctx: CanvasRenderingContext2D,
  buckets: readonly (WaveformBucket | undefined)[],
  cssWidthPx: number,
  cssHeightPx: number,
  dpr: number,
  options: {
    readonly muted?: boolean;
    readonly crestThreshold?: number;
    readonly fillColor?: string;
    readonly contourColor?: string;
    readonly scaleX?: number;
  } = {},
): { readonly nonSilentColumns: number; readonly crestColumns: number } {
  const safeDpr = Number.isFinite(dpr) && dpr > 0 ? Math.min(4, dpr) : 1;
  const safeScaleX =
    options.scaleX !== undefined && Number.isFinite(options.scaleX) && options.scaleX > 0
      ? options.scaleX
      : 1;
  const crestThreshold = options.crestThreshold ?? 0.85;
  const backingWidth =
    ctx.canvas !== undefined && ctx.canvas.width > 0
      ? ctx.canvas.width
      : Math.ceil(cssWidthPx * safeDpr * safeScaleX);
  const backingHeight =
    ctx.canvas !== undefined && ctx.canvas.height > 0
      ? ctx.canvas.height
      : Math.ceil(cssHeightPx * safeDpr);
  ctx.save();
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.clearRect(0, 0, backingWidth, backingHeight);
  ctx.setTransform(safeDpr * safeScaleX, 0, 0, safeDpr, 0, 0);

  const baselineY = cssHeightPx - 0.5;
  ctx.strokeStyle = WAVEFORM_CANVAS_PALETTE.baseline;
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(0, baselineY);
  ctx.lineTo(cssWidthPx, baselineY);
  ctx.stroke();

  if (buckets.length === 0 || cssWidthPx <= 0 || cssHeightPx <= 0) {
    ctx.restore();
    return { nonSilentColumns: 0, crestColumns: 0 };
  }

  const usableHeight = Math.max(1, cssHeightPx - 2);
  const stepX = buckets.length > 1 ? cssWidthPx / (buckets.length - 1) : cssWidthPx;
  let nonSilentColumns = 0;
  let crestColumns = 0;

  // Build bottom-anchored continuous filled silhouette
  ctx.beginPath();
  ctx.moveTo(0, baselineY);
  const tops: Array<{ readonly x: number; readonly y: number; readonly peak: number }> = [];
  for (let i = 0; i < buckets.length; i += 1) {
    const bucket = buckets[i];
    const peak =
      bucket === undefined ? 0 : Math.min(1, Math.max(Math.abs(bucket.min), Math.abs(bucket.max)));
    if (peak > 0) nonSilentColumns += 1;
    const x = buckets.length === 1 ? cssWidthPx / 2 : i * stepX;
    const y = peak === 0 ? baselineY : Math.max(1, baselineY - peak * usableHeight);
    tops.push({ x, y, peak });
    ctx.lineTo(x, y);
  }
  ctx.lineTo(cssWidthPx, baselineY);
  ctx.closePath();
  ctx.fillStyle = options.muted
    ? WAVEFORM_CANVAS_PALETTE.mutedFill
    : (options.fillColor ?? WAVEFORM_CANVAS_PALETTE.fill);
  ctx.fill();

  // Draw crisp continuous contour
  ctx.beginPath();
  for (let i = 0; i < tops.length; i += 1) {
    const pt = tops[i]!;
    if (i === 0) ctx.moveTo(pt.x, pt.y);
    else ctx.lineTo(pt.x, pt.y);
  }
  ctx.strokeStyle = options.muted
    ? WAVEFORM_CANVAS_PALETTE.mutedContour
    : (options.contourColor ?? WAVEFORM_CANVAS_PALETTE.contour);
  ctx.lineWidth = 1;
  ctx.stroke();

  // Warm crest accents on high-amplitude peaks (when not muted)
  if (!options.muted) {
    ctx.fillStyle = WAVEFORM_CANVAS_PALETTE.crestWarm;
    for (const pt of tops) {
      if (pt.peak >= crestThreshold) {
        crestColumns += 1;
        ctx.fillRect(Math.max(0, pt.x - 1), Math.max(0, pt.y - 1), 2, 2);
      }
    }
  }

  ctx.restore();
  return { nonSilentColumns, crestColumns };
}

export interface TimelineWaveformCanvasProps {
  readonly buckets: readonly (WaveformBucket | undefined)[];
  readonly clipWidthPx: number;
  readonly visibleStartPx: number;
  readonly visibleEndPx: number;
  readonly cssHeightPx?: number | undefined;
  readonly dpr: number;
  readonly sourceIdentity: string;
  readonly muted?: boolean | undefined;
  readonly compactRibbon?: boolean | undefined;
}

/**
 * Bounded DPR continuous waveform `<canvas>` (5B-05 / 5B-06):
 * Zero per-bar DOM/UIA nodes; allocates only the viewport intersection at actual DPR.
 */
export function TimelineWaveformCanvas({
  buckets,
  clipWidthPx,
  visibleStartPx,
  visibleEndPx,
  cssHeightPx,
  dpr,
  sourceIdentity,
  muted = false,
  compactRibbon = false,
}: TimelineWaveformCanvasProps) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const [trackColorEpoch, setTrackColorEpoch] = useState(0);
  const resolvedTrackColorRef = useRef<{
    epoch: number;
    colors: { readonly fillColor: string; readonly contourColor: string } | undefined;
  }>({ epoch: -1, colors: undefined });

  useEffect(() => {
    const canvas = canvasRef.current;
    if (canvas === null || typeof MutationObserver === 'undefined') return;
    const trackEl = canvas.closest('.timeline-track');
    if (trackEl === null) return;
    const observer = new MutationObserver(() => {
      setTrackColorEpoch((value) => value + 1);
    });
    observer.observe(trackEl, { attributes: true, attributeFilter: ['data-track-label-color'] });
    return () => observer.disconnect();
  }, []);
  const resolvedHeightPx = compactRibbon
    ? EMBEDDED_LINKED_AUDIO_RIBBON_HEIGHT_PX
    : (cssHeightPx ?? 32);

  const plan = useMemo(
    () =>
      computeBoundedWaveformCanvasPlan({
        clipWidthPx,
        visibleStartPx,
        visibleEndPx,
        cssHeightPx: resolvedHeightPx,
        dpr,
      }),
    [clipWidthPx, visibleStartPx, visibleEndPx, resolvedHeightPx, dpr],
  );

  useLayoutEffect(() => {
    const canvas = canvasRef.current;
    if (canvas === null) return;
    // Quantize GPU backing-store allocation width to 128px buckets so smooth zoom
    // does not reallocate the canvas buffer on every pixel while CSS style.width scales continuously.
    const allocatedWidthPx = Math.max(128, Math.ceil(plan.physicalWidthPx / 128) * 128);
    if (canvas.width !== allocatedWidthPx) canvas.width = allocatedWidthPx;
    if (canvas.height !== plan.physicalHeightPx) canvas.height = plan.physicalHeightPx;
    // Skip jsdom's unimplemented getContext stub cleanly without noisy stderr.
    if (typeof navigator !== 'undefined' && /jsdom/i.test(navigator.userAgent)) return;
    let ctx: CanvasRenderingContext2D | null = null;
    try {
      ctx = canvas.getContext('2d');
    } catch {
      return;
    }
    if (ctx === null) return;
    let fillColor: string | undefined;
    let contourColor: string | undefined;
    if (!muted) {
      let cached = resolvedTrackColorRef.current;
      if (cached.epoch !== trackColorEpoch && typeof getComputedStyle === 'function') {
        const trackColor = getComputedStyle(canvas)
          .getPropertyValue('--timeline-track-color')
          .trim();
        cached = {
          epoch: trackColorEpoch,
          colors: resolveCanvasTrackWaveformColors(trackColor),
        };
        resolvedTrackColorRef.current = cached;
      }
      if (cached.colors !== undefined) {
        fillColor = cached.colors.fillColor;
        contourColor = cached.colors.contourColor;
      }
    }
    const safeDpr = Number.isFinite(dpr) && dpr > 0 ? Math.min(4, dpr) : 1;
    const scaleX = plan.cssWidthPx > 0 ? allocatedWidthPx / (plan.cssWidthPx * safeDpr) : 1;
    paintContinuousWaveformCanvas(ctx, buckets, plan.cssWidthPx, plan.cssHeightPx, dpr, {
      muted,
      scaleX,
      ...(fillColor === undefined ? {} : { fillColor }),
      ...(contourColor === undefined ? {} : { contourColor }),
    });
  }, [buckets, dpr, muted, plan, trackColorEpoch]);

  const safeDpr = Number.isFinite(dpr) && dpr > 0 ? Math.min(4, dpr) : 1;
  const silenceFlat = useMemo(
    () => buckets.every((b) => b === undefined || (b.min === 0 && b.max === 0)),
    [buckets],
  );
  const leftPct = clipWidthPx > 0 ? (plan.leftPx / clipWidthPx) * 100 : 0;
  const widthPct = clipWidthPx > 0 ? (plan.cssWidthPx / clipWidthPx) * 100 : 100;

  return (
    <canvas
      ref={canvasRef}
      className={
        compactRibbon
          ? 'timeline-waveform-canvas timeline-waveform-canvas-ribbon'
          : 'timeline-waveform-canvas'
      }
      data-waveform-canvas="true"
      data-waveform-source-identity={sourceIdentity}
      data-waveform-muted={muted ? 'true' : 'false'}
      data-waveform-compact-ribbon={compactRibbon ? 'true' : 'false'}
      data-waveform-dpr={safeDpr}
      data-waveform-silence-flat={silenceFlat ? 'true' : 'false'}
      data-waveform-tile-width-px={plan.cssWidthPx}
      data-waveform-physical-width-px={plan.physicalWidthPx}
      data-waveform-backing-bytes={plan.backingStoreBytes}
      aria-hidden="true"
      style={{
        position: 'absolute',
        bottom: 0,
        left: `${leftPct}%`,
        width: `${widthPct}%`,
        height: `${plan.cssHeightPx}px`,
        borderRadius: 'inherit',
        pointerEvents: 'none',
      }}
    />
  );
}
