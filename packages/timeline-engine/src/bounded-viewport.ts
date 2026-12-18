import type { Rational, TimeUs } from '@joy-media/project-schema';
import { frameZoomLimit, MIN_PIXELS_PER_SECOND } from './index.js';

/** Maximum Chromium-safe CSS lane width (pixels) before rebasing originUs. */
export const MAX_BOUNDED_LANE_WIDTH_PX = 16_000_000;

/**
 * Bounded rate-aware timeline viewport shared across Timeline, Dopesheet, Flow time view, and Graph (5E.1-03).
 *
 * - Removes the old 200 px/s ceiling using `frameZoomLimit(frameRate, windowDurationUs)`.
 * - Keeps 1-hour and 24-hour durations strictly within `MAX_BOUNDED_LANE_WIDTH_PX` via explicit
 *   `rebaseOriginUs` rebasing with stable pointer & playhead time mapping.
 */
export interface BoundedTimelineViewport {
  /** Base composition time (us) mapped to pixel 0 of the active CSS lane surface. */
  readonly rebaseOriginUs: TimeUs;
  /** Scroll offset (px) within the rebased CSS lane surface. */
  readonly scrollLeftPx: number;
  /** Shared horizontal zoom (px/s) — allowed above 200 px/s up to frame-level precision. */
  readonly pixelsPerSecond: number;
  /** Visible viewport width (px). */
  readonly viewportWidthPx: number;
  /** Bounded CSS width (px) of the active lane surface (always <= MAX_BOUNDED_LANE_WIDTH_PX). */
  readonly surfaceWidthPx: number;
  /** Full composition duration (us). */
  readonly durationUs: TimeUs;
  readonly frameRate: Rational;
}

export interface TimelineViewSyncState {
  readonly viewport: BoundedTimelineViewport;
  readonly playheadUs: TimeUs;
  /** Flow node-graph canvas zoom stays strictly independent from timeline time-view zoom. */
  readonly flowGraphScale: number;
  readonly activeView: 'timeline' | 'flow-time' | 'graph';
}

export function rateAwareMaxPixelsPerSecond(
  frameRate: Rational,
  visibleWindowDurationUs = 60_000_000,
): number {
  const frameCeiling = Math.ceil((112 * frameRate.num) / frameRate.den);
  const perWindow = frameZoomLimit(frameRate, Math.max(1, visibleWindowDurationUs));
  return Math.max(frameCeiling, perWindow);
}

/**
 * Create a bounded rate-aware viewport centered/anchored around `focusTimeUs`, rebasing `rebaseOriginUs`
 * whenever `durationUs * pixelsPerSecond / 1e6` exceeds `MAX_BOUNDED_LANE_WIDTH_PX` (e.g. 1h / 24h).
 */
export function createBoundedTimelineViewport(options: {
  readonly durationUs: TimeUs;
  readonly frameRate: Rational;
  readonly pixelsPerSecond: number;
  readonly viewportWidthPx: number;
  readonly focusTimeUs?: TimeUs;
  readonly scrollLeftPx?: number;
  readonly rebaseOriginUs?: TimeUs;
}): BoundedTimelineViewport {
  const durationUs = Math.max(1, Math.round(options.durationUs));
  const viewportWidthPx = Math.max(1, options.viewportWidthPx);
  const maxPps = rateAwareMaxPixelsPerSecond(options.frameRate, Math.min(durationUs, 60_000_000));
  const minPps = Math.min(MIN_PIXELS_PER_SECOND, viewportWidthPx / (durationUs / 1_000_000));
  const pixelsPerSecond = Math.max(minPps, Math.min(maxPps, options.pixelsPerSecond));

  const fullWidthPx = (durationUs / 1_000_000) * pixelsPerSecond;
  if (fullWidthPx <= MAX_BOUNDED_LANE_WIDTH_PX) {
    const surfaceWidthPx = Math.max(viewportWidthPx, Math.ceil(fullWidthPx));
    const desiredScroll =
      options.scrollLeftPx !== undefined
        ? options.scrollLeftPx
        : options.focusTimeUs !== undefined
          ? (options.focusTimeUs / 1_000_000) * pixelsPerSecond - viewportWidthPx / 2
          : 0;
    const maxScroll = Math.max(0, surfaceWidthPx - viewportWidthPx);
    return {
      rebaseOriginUs: 0,
      scrollLeftPx: Math.max(0, Math.min(maxScroll, desiredScroll)),
      pixelsPerSecond,
      viewportWidthPx,
      surfaceWidthPx,
      durationUs,
      frameRate: options.frameRate,
    };
  }

  // Rebase long-duration timeline (1h / 24h) into a bounded window centered around focusTimeUs.
  const windowDurationUs = Math.floor((MAX_BOUNDED_LANE_WIDTH_PX / pixelsPerSecond) * 1_000_000);
  const focus = Math.max(
    0,
    Math.min(durationUs, Math.round(options.focusTimeUs ?? options.rebaseOriginUs ?? 0)),
  );
  const maxOrigin = Math.max(0, durationUs - windowDurationUs);
  const rebaseOriginUs =
    options.rebaseOriginUs !== undefined &&
    focus >= options.rebaseOriginUs &&
    focus <= options.rebaseOriginUs + windowDurationUs
      ? Math.max(0, Math.min(maxOrigin, Math.round(options.rebaseOriginUs)))
      : Math.max(0, Math.min(maxOrigin, Math.round(focus - windowDurationUs / 2)));

  const surfaceWidthPx = Math.min(
    MAX_BOUNDED_LANE_WIDTH_PX,
    Math.max(
      viewportWidthPx,
      Math.ceil(((durationUs - rebaseOriginUs) / 1_000_000) * pixelsPerSecond),
    ),
  );
  const focusPixelInSurface = ((focus - rebaseOriginUs) / 1_000_000) * pixelsPerSecond;
  const maxScroll = Math.max(0, surfaceWidthPx - viewportWidthPx);
  const scrollLeftPx = Math.max(
    0,
    Math.min(maxScroll, options.scrollLeftPx ?? focusPixelInSurface - viewportWidthPx / 2),
  );

  return {
    rebaseOriginUs,
    scrollLeftPx,
    pixelsPerSecond,
    viewportWidthPx,
    surfaceWidthPx,
    durationUs,
    frameRate: options.frameRate,
  };
}

/** Exact composition time -> pixel in the visible viewport coordinate space (identical across Timeline, Dopesheet, Graph). */
export function boundedTimeToViewportX(timeUs: TimeUs, viewport: BoundedTimelineViewport): number {
  const surfacePx = ((timeUs - viewport.rebaseOriginUs) / 1_000_000) * viewport.pixelsPerSecond;
  return surfacePx - viewport.scrollLeftPx;
}

/** Exact visible viewport pixel -> composition time (us) (exact inverse of `boundedTimeToViewportX`). */
export function boundedViewportXToTime(
  viewportX: number,
  viewport: BoundedTimelineViewport,
): TimeUs {
  const surfacePx = viewportX + viewport.scrollLeftPx;
  const rawUs = viewport.rebaseOriginUs + (surfacePx / viewport.pixelsPerSecond) * 1_000_000;
  return Math.max(0, Math.min(viewport.durationUs, Math.round(rawUs)));
}

/** Rebase viewport cleanly while keeping `anchorTimeUs` pinned at the exact same visible viewport pixel X. */
export function rebaseViewportPreservingAnchor(
  viewport: BoundedTimelineViewport,
  anchorTimeUs: TimeUs,
  nextPixelsPerSecond = viewport.pixelsPerSecond,
): BoundedTimelineViewport {
  const anchorViewportX = boundedTimeToViewportX(anchorTimeUs, viewport);
  const next = createBoundedTimelineViewport({
    durationUs: viewport.durationUs,
    frameRate: viewport.frameRate,
    pixelsPerSecond: nextPixelsPerSecond,
    viewportWidthPx: viewport.viewportWidthPx,
    focusTimeUs: anchorTimeUs,
  });
  const anchorSurfacePx = ((anchorTimeUs - next.rebaseOriginUs) / 1_000_000) * next.pixelsPerSecond;
  const maxScroll = Math.max(0, next.surfaceWidthPx - next.viewportWidthPx);
  return {
    ...next,
    scrollLeftPx: Math.max(0, Math.min(maxScroll, anchorSurfacePx - anchorViewportX)),
  };
}

/** Transition between Timeline, Flow time view, and Graph preserving zoom (>200px/s) & playhead alignment while keeping flowGraphScale independent. */
export function switchTimelineTimeView(
  state: TimelineViewSyncState,
  targetView: 'timeline' | 'flow-time' | 'graph',
  options?: { readonly nextFlowGraphScale?: number },
): TimelineViewSyncState {
  return {
    viewport: state.viewport,
    playheadUs: state.playheadUs,
    flowGraphScale: options?.nextFlowGraphScale ?? state.flowGraphScale,
    activeView: targetView,
  };
}
