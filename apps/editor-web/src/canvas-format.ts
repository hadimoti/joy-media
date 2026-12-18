import type { ExportPresetId } from '@joy-media/project-schema';
import { EXPORT_PRESETS, reconcileExportPresetOnLoad, type CanvasSize } from './export-presets.js';

export type CanvasShapeGroup = 'Landscape' | 'Square' | 'Portrait';

/**
 * One canvas shape the project can be set to. The canvas size is the authored
 * size; the label is the ratio shown to people. Fit is not a shape: it was a
 * monitor-only view and has no place in the Format control.
 */
export interface CanvasShape {
  readonly label: string;
  readonly group: CanvasShapeGroup;
  readonly width: number;
  readonly height: number;
}

export const CANVAS_SHAPES: readonly CanvasShape[] = [
  { label: '16:9', group: 'Landscape', width: 1920, height: 1080 },
  { label: '4:3', group: 'Landscape', width: 1440, height: 1080 },
  { label: '3:2', group: 'Landscape', width: 1620, height: 1080 },
  { label: '21:9', group: 'Landscape', width: 2520, height: 1080 },
  { label: '1:1', group: 'Square', width: 1080, height: 1080 },
  { label: '9:16', group: 'Portrait', width: 1080, height: 1920 },
  { label: '4:5', group: 'Portrait', width: 1080, height: 1350 },
  { label: '3:4', group: 'Portrait', width: 1080, height: 1440 },
  { label: '2:3', group: 'Portrait', width: 1080, height: 1620 },
];

/** The shape whose authored size is exactly this canvas, or undefined for a custom size. */
export function canvasShapeForSize(width: number, height: number): CanvasShape | undefined {
  return CANVAS_SHAPES.find((shape) => shape.width === width && shape.height === height);
}

/** The short read-out of the shape: its ratio, or "Custom" when the canvas matches no shape. */
export function canvasShapeLabel(width: number, height: number): string {
  return canvasShapeForSize(width, height)?.label ?? 'Custom';
}

/**
 * The export preset to show for a canvas. Uses the same rule as the editor's
 * load-time reconcile, so the read-out and the export agree.
 */
export function canvasFormatPresetId(
  storedPresetId: ExportPresetId | undefined,
  canvas: CanvasSize,
): ExportPresetId {
  return reconcileExportPresetOnLoad(storedPresetId, canvas).presetId;
}

/** Example: "16:9 · 1920×1080 · YouTube · 1080p". */
export function canvasFormatReadout(canvas: CanvasSize, presetId: ExportPresetId): string {
  return `${canvasShapeLabel(canvas.width, canvas.height)} · ${canvas.width}×${canvas.height} · ${EXPORT_PRESETS[presetId].label}`;
}

export interface CanvasResolutionTier {
  readonly id: '720p' | '1080p' | '1440p' | '4k';
  readonly label: string;
  readonly shortSidePx: number;
}

/** Resolution scale tiers for the compact 3C-02 Canvas Format drawer (preserves aspect & even H.264 dims). */
export const CANVAS_RESOLUTION_TIERS: readonly CanvasResolutionTier[] = Object.freeze([
  { id: '720p', label: '720p', shortSidePx: 720 },
  { id: '1080p', label: '1080p', shortSidePx: 1080 },
  { id: '1440p', label: '1440p', shortSidePx: 1440 },
  { id: '4k', label: '4K', shortSidePx: 2160 },
]);

function roundEven(value: number): number {
  return Math.max(2, Math.round(value / 2) * 2);
}

/** Scales the current canvas aspect ratio to the target short-side resolution tier with even pixel dimensions. */
export function scaleCanvasDimensionsForTier(
  width: number,
  height: number,
  tier: CanvasResolutionTier,
): CanvasSize {
  const safeW = Math.max(2, width);
  const safeH = Math.max(2, height);
  if (safeW >= safeH) {
    const nextH = roundEven(tier.shortSidePx);
    const nextW = roundEven((safeW / safeH) * nextH);
    return { width: nextW, height: nextH };
  }
  const nextW = roundEven(tier.shortSidePx);
  const nextH = roundEven((safeH / safeW) * nextW);
  return { width: nextW, height: nextH };
}

/** Canvas-only readout separating authored stage dimensions & sequence FPS from delivery/export presets (3C-01/3C-02). */
export function canvasOnlyReadout(canvas: CanvasSize, sequenceFpsLabel?: string): string {
  const base = `${canvasShapeLabel(canvas.width, canvas.height)} · ${canvas.width}×${canvas.height}`;
  return sequenceFpsLabel !== undefined && sequenceFpsLabel.trim().length > 0
    ? `${base} · ${sequenceFpsLabel.trim()}`
    : base;
}
