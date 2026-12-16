import { describe, expect, it } from 'vitest';
import {
  MAX_BOUNDED_LANE_WIDTH_PX,
  boundedTimeToViewportX,
  boundedViewportXToTime,
  createBoundedTimelineViewport,
  rateAwareMaxPixelsPerSecond,
  rebaseViewportPreservingAnchor,
  switchTimelineTimeView,
} from './bounded-viewport.js';

describe('bounded rate-aware shared timeline viewport (5E.1-03)', () => {
  const fps30 = { num: 30, den: 1 };

  it('retains zoom above the old 200px/s ceiling and playhead alignment across Timeline -> Flow time -> Timeline while keeping Flow graph scale independent', () => {
    expect(rateAwareMaxPixelsPerSecond(fps30)).toBeGreaterThan(200);
    const highZoomPps = 1200; // 6x above old 200px/s ceiling!
    const viewport = createBoundedTimelineViewport({
      durationUs: 60_000_000,
      frameRate: fps30,
      pixelsPerSecond: highZoomPps,
      viewportWidthPx: 1000,
      focusTimeUs: 12_500_000,
    });
    expect(viewport.pixelsPerSecond).toBe(highZoomPps);

    const initial = {
      viewport,
      playheadUs: 12_500_000,
      flowGraphScale: 1.0,
      activeView: 'timeline' as const,
    };
    const inFlow = switchTimelineTimeView(initial, 'flow-time', { nextFlowGraphScale: 0.65 });
    expect(inFlow.viewport.pixelsPerSecond).toBe(highZoomPps);
    expect(inFlow.playheadUs).toBe(12_500_000);
    expect(inFlow.flowGraphScale).toBe(0.65);

    const backInTimeline = switchTimelineTimeView(inFlow, 'timeline');
    expect(backInTimeline.viewport.pixelsPerSecond).toBe(highZoomPps);
    expect(boundedTimeToViewportX(backInTimeline.playheadUs, backInTimeline.viewport)).toBeCloseTo(
      boundedTimeToViewportX(initial.playheadUs, initial.viewport),
      6,
    );
    expect(backInTimeline.flowGraphScale).toBe(0.65);
  });

  it('keeps 1-hour and 24-hour durations strictly within MAX_BOUNDED_LANE_WIDTH_PX with stable pointer/playhead mapping during rebasing', () => {
    const cases = [
      { hours: 1, rate: { num: 60, den: 1 }, pps: 6000, zoomTo: 6500 },
      { hours: 24, rate: fps30, pps: 1000, zoomTo: 2000 },
    ] as const;
    for (const { hours, rate, pps, zoomTo } of cases) {
      const durationUs = hours * 3600 * 1_000_000;
      const anchorUs = Math.floor(durationUs * 0.72);
      const viewport = createBoundedTimelineViewport({
        durationUs,
        frameRate: rate,
        pixelsPerSecond: pps,
        viewportWidthPx: 1200,
        focusTimeUs: anchorUs,
      });
      expect(viewport.surfaceWidthPx).toBeLessThanOrEqual(MAX_BOUNDED_LANE_WIDTH_PX);
      expect(viewport.rebaseOriginUs).toBeGreaterThan(0);

      const xBefore = boundedTimeToViewportX(anchorUs, viewport);
      expect(boundedViewportXToTime(xBefore, viewport)).toBe(anchorUs);

      // Rebase while zooming -> anchor stays pinned at the exact same pixel X!
      const rebased = rebaseViewportPreservingAnchor(viewport, anchorUs, zoomTo);
      expect(rebased.surfaceWidthPx).toBeLessThanOrEqual(MAX_BOUNDED_LANE_WIDTH_PX);
      expect(boundedTimeToViewportX(anchorUs, rebased)).toBeCloseTo(xBefore, 4);
      expect(boundedViewportXToTime(xBefore, rebased)).toBe(anchorUs);
    }
  });
});
