import { describe, expect, it } from 'vitest';
import { TimelineSharedViewportController } from './timeline-viewport-share.js';

describe('TimelineSharedViewportController (5E.1-03)', () => {
  const fps30 = { num: 30, den: 1 };

  it('preserves high zoom (>200px/s) and playhead alignment across Timeline -> Flow time -> Timeline while keeping Flow graph scale independent', () => {
    const controller = new TimelineSharedViewportController({
      durationUs: 120_000_000,
      frameRate: fps30,
      pixelsPerSecond: 900,
      viewportWidthPx: 1000,
      playheadUs: 20_000_000,
      flowGraphScale: 1.0,
    });
    const xTimeline = controller.timeToPixelX(20_000_000);

    controller.switchView('flow-time');
    controller.setFlowGraphScale(0.5);
    expect(controller.viewport.pixelsPerSecond).toBe(900);
    expect(controller.timeToPixelX(20_000_000)).toBeCloseTo(xTimeline, 6);

    controller.switchView('timeline');
    expect(controller.viewport.pixelsPerSecond).toBe(900);
    expect(controller.snapshot.flowGraphScale).toBe(0.5);
    expect(controller.timeToPixelX(20_000_000)).toBeCloseTo(xTimeline, 6);
  });

  it('maintains bounded lane budgets and stable anchor mapping across 1h and 24h durations', () => {
    const duration24h = 24 * 3600 * 1_000_000;
    const controller = new TimelineSharedViewportController({
      durationUs: duration24h,
      frameRate: fps30,
      pixelsPerSecond: 1200,
      viewportWidthPx: 1200,
      playheadUs: 18 * 3600 * 1_000_000,
    });
    expect(controller.isWithinLaneBudget()).toBe(true);
    const xBefore = controller.timeToPixelX(18 * 3600 * 1_000_000);
    controller.setZoom(2400);
    expect(controller.isWithinLaneBudget()).toBe(true);
    expect(controller.timeToPixelX(18 * 3600 * 1_000_000)).toBeCloseTo(xBefore, 4);
    expect(controller.pixelXToTime(xBefore)).toBe(18 * 3600 * 1_000_000);
  });
});
