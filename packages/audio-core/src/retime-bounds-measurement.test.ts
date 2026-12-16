import { describe, expect, it } from 'vitest';
import { measureLongSourceRetimeBounds } from './retime-bounds-measurement.js';

describe('long-source retime bounds & cancellation cleanup measurement (4C.3-13)', () => {
  it('stays within bounded window memory & pending budgets across 180s multi-track mixes and cleans up cleanly on cancel/close', async () => {
    const measurement = await measureLongSourceRetimeBounds({
      sourceSpanUs: 180_000_000, // 3 minutes (exceeding former 60s/120s caps)
      trackCount: 4,
      sampleRate: 48_000,
      channels: 2,
      windowDurationUs: 2_000_000, // 2s bounded decode window
      cancelAtWindowIndex: 12,
      budget: {
        // 4 tracks * 96,000 frames * 2 ch * 4 bytes = 3,072,000 B <= 4 MiB ceiling
        maxActiveWindowBytes: 4 * 1024 * 1024,
        maxConcurrentPendingConsumers: 4,
        maxWindowFrames: 96_000,
      },
    });

    expect(measurement.ok).toBe(true);
    expect(measurement.windowsProcessed).toBe(12);
    expect(measurement.peakActiveWindowBytes).toBeLessThanOrEqual(4 * 1024 * 1024);
    expect(measurement.peakConcurrentPendingConsumers).toBeLessThanOrEqual(4);
    expect(measurement.abandonedBuffersAfterCleanup).toBe(0);
    expect(measurement.pendingConsumersAfterCleanup).toBe(0);
    expect(measurement.stalePublishesAfterCancelOrClose).toBe(0);
    expect(measurement.usesIdlePool).toBe(false);
    expect(measurement.usesForcedGc).toBe(false);
    expect(measurement.relaxedBaselineThreshold).toBe(false);
  });
});
