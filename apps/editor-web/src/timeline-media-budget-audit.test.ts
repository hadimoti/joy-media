import { describe, expect, it, vi } from 'vitest';
import {
  VisibleFilmstripBatchScheduler,
  type FilmstripBitmapResource,
  type FilmstripCacheIdentity,
} from './timeline-filmstrip-scheduler.js';
import {
  computeBoundedWaveformCanvasPlan,
  MAX_WAVEFORM_CANVAS_TILE_CSS_PX,
} from './TimelineWaveformCanvas.js';
import { computeAlignedTrackGutterLayout } from './timeline-gutter-contract.js';

function makeIdentity(ptsUs: number, generation = 1, sourceId = 'src-1'): FilmstripCacheIdentity {
  return {
    sourceId,
    sha256: 'a'.repeat(64),
    bytes: 1024,
    streamVersion: 1,
    ptsUs,
    widthPx: 160,
    heightPx: 90,
    dpr: 1.75,
    projectGeneration: generation,
  };
}

describe('5B-03 / 5B-11: Virtualized picture & waveform resource bounds and leak-free cleanup', () => {
  it('enforces bounded visible requests, LRU bitmap byte cap, shared consumer deduplication, and zero leaked resources on Undo / close', async () => {
    let closedCount = 0;
    let decodeCount = 0;
    let maxConcurrentObserved = 0;
    let activeDecodes = 0;
    const resolvers: Array<() => void> = [];

    const scheduler = new VisibleFilmstripBatchScheduler({
      maxCacheBytes: 3 * 1024, // holds at most 3 bitmaps
      maxConcurrent: 2,
      decode: async (_id, signal) => {
        decodeCount += 1;
        activeDecodes += 1;
        maxConcurrentObserved = Math.max(maxConcurrentObserved, activeDecodes);
        await new Promise<void>((resolve) => {
          const done = () => {
            activeDecodes -= 1;
            resolve();
          };
          if (signal.aborted) {
            done();
            return;
          }
          signal.addEventListener('abort', done, { once: true });
          resolvers.push(done);
        });
        if (signal.aborted) return undefined;
        const resource: FilmstripBitmapResource = {
          byteLength: 1024,
          dataUrl: `blob:frame-${decodeCount}`,
          close: () => {
            closedCount += 1;
          },
        };
        return resource;
      },
    });

    // Duplicate consumers requesting the same visible tile share 1 in-flight decode.
    const sharedId = makeIdentity(1_000_000, scheduler.currentGeneration);
    const p1 = scheduler.request({ consumerId: 'clip-a', identity: sharedId, priority: 'visible' });
    const p2 = scheduler.request({ consumerId: 'clip-b', identity: sharedId, priority: 'visible' });
    // Retiring clip-a must NOT abort the shared decode needed by clip-b.
    scheduler.retireConsumer('clip-a');
    expect(decodeCount).toBe(1);
    expect(maxConcurrentObserved).toBeLessThanOrEqual(2);

    while (resolvers.length > 0) resolvers.shift()!();
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1).toBeUndefined(); // retired consumer receives undefined
    expect(r2?.dataUrl).toBe('blob:frame-1');
    expect(scheduler.cachedBytes).toBe(1024);

    // Request 4 more frames to verify strict LRU byte budget eviction closes old bitmaps.
    for (let i = 2; i <= 5; i += 1) {
      const p = scheduler.request({
        consumerId: 'clip-b',
        identity: makeIdentity(i * 1_000_000, scheduler.currentGeneration),
        priority: 'visible',
      });
      while (resolvers.length > 0) resolvers.shift()!();
      await p;
    }
    expect(scheduler.cachedBytes).toBeLessThanOrEqual(3 * 1024);
    expect(closedCount).toBeGreaterThanOrEqual(2);

    // Undo / project close bumps generation and closes every remaining held bitmap (0 leaked).
    const beforeCloseBytes = scheduler.cachedBytes;
    expect(beforeCloseBytes).toBeGreaterThan(0);
    scheduler.close();
    expect(scheduler.cachedBytes).toBe(0);
    expect(closedCount).toBe(5);
  });

  it('bounds long 24h clip canvas backing stores and multi-track vertical virtualization independently of total project size', () => {
    const twentyFourHoursWidthPx = 24 * 3600 * 100; // 8,640,000 CSS px
    const canvasPlan = computeBoundedWaveformCanvasPlan({
      clipWidthPx: twentyFourHoursWidthPx,
      visibleStartPx: 4_000_000,
      visibleEndPx: 4_001_200,
      cssHeightPx: 40,
      dpr: 2,
    });
    expect(canvasPlan.cssWidthPx).toBe(1200);
    expect(canvasPlan.cssWidthPx).toBeLessThanOrEqual(MAX_WAVEFORM_CANVAS_TILE_CSS_PX);
    // Backing store stays under 1 MiB even for an 8.6M px 24h clip!
    expect(canvasPlan.backingStoreBytes).toBeLessThan(1024 * 1024);

    // 100-track vertical virtualization mounts only visible rows + overscan.
    const layout = computeAlignedTrackGutterLayout({
      tracks: Array.from({ length: 100 }, (_, i) => ({ id: `t-${i}`, heightPx: 48 })),
      requestedGutterWidthPx: 200,
      totalViewportWidthPx: 1280,
      scrollTopPx: 2400,
      viewportHeightPx: 360,
    });
    expect(layout.visibleRows.length).toBeLessThan(20);
    expect(layout.hasAnyOverlap).toBe(false);
    expect(vi.fn).toBeDefined();
  });
});
