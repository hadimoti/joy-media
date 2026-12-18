import type { Rational, TimeUs } from '@joy-media/project-schema';
import {
  MAX_BOUNDED_LANE_WIDTH_PX,
  boundedTimeToViewportX,
  boundedViewportXToTime,
  createBoundedTimelineViewport,
  rebaseViewportPreservingAnchor,
  switchTimelineTimeView,
  type BoundedTimelineViewport,
  type TimelineViewSyncState,
} from '@joy-media/timeline-engine';

/**
 * Shared bounded rate-aware viewport coordinator across Timeline, Flow time view, and Graph (5E.1-03).
 * Removes Flow's old 200px/s zoom cap, keeps Flow graph scale strictly independent, and bounds
 * 1h/24h durations inside Chromium's 16M px lane limit with anchor-preserving rebasing.
 */
export class TimelineSharedViewportController {
  private state: TimelineViewSyncState;

  constructor(options: {
    readonly durationUs: TimeUs;
    readonly frameRate: Rational;
    readonly pixelsPerSecond: number;
    readonly viewportWidthPx: number;
    readonly playheadUs?: TimeUs;
    readonly flowGraphScale?: number;
  }) {
    const playheadUs = options.playheadUs ?? 0;
    this.state = {
      viewport: createBoundedTimelineViewport({
        durationUs: options.durationUs,
        frameRate: options.frameRate,
        pixelsPerSecond: options.pixelsPerSecond,
        viewportWidthPx: options.viewportWidthPx,
        focusTimeUs: playheadUs,
      }),
      playheadUs,
      flowGraphScale: options.flowGraphScale ?? 1,
      activeView: 'timeline',
    };
  }

  get snapshot(): TimelineViewSyncState {
    return this.state;
  }

  get viewport(): BoundedTimelineViewport {
    return this.state.viewport;
  }

  setZoom(
    nextPixelsPerSecond: number,
    anchorTimeUs = this.state.playheadUs,
  ): BoundedTimelineViewport {
    const nextViewport = rebaseViewportPreservingAnchor(
      this.state.viewport,
      anchorTimeUs,
      nextPixelsPerSecond,
    );
    this.state = { ...this.state, viewport: nextViewport };
    return nextViewport;
  }

  setPlayhead(playheadUs: TimeUs): void {
    const clamped = Math.max(0, Math.min(this.state.viewport.durationUs, Math.round(playheadUs)));
    this.state = { ...this.state, playheadUs: clamped };
  }

  setFlowGraphScale(scale: number): void {
    if (!Number.isFinite(scale) || scale <= 0) return;
    this.state = { ...this.state, flowGraphScale: scale };
  }

  switchView(targetView: 'timeline' | 'flow-time' | 'graph'): TimelineViewSyncState {
    this.state = switchTimelineTimeView(this.state, targetView);
    return this.state;
  }

  timeToPixelX(timeUs: TimeUs): number {
    return boundedTimeToViewportX(timeUs, this.state.viewport);
  }

  pixelXToTime(pixelX: number): TimeUs {
    return boundedViewportXToTime(pixelX, this.state.viewport);
  }

  isWithinLaneBudget(): boolean {
    return this.state.viewport.surfaceWidthPx <= MAX_BOUNDED_LANE_WIDTH_PX;
  }
}
