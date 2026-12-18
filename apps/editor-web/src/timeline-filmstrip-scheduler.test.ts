import { describe, expect, it, vi } from 'vitest';
import { createTimelineFilmstripBatchClient } from './timeline-filmstrip-client.js';
import {
  VisibleFilmstripBatchScheduler,
  filmstripCacheKey,
  type FilmstripBitmapResource,
  type FilmstripCacheIdentity,
} from './timeline-filmstrip-scheduler.js';

function makeBitmap(byteLength: number): FilmstripBitmapResource & { closed: boolean } {
  return {
    byteLength,
    closed: false,
    close() {
      this.closed = true;
    },
  };
}

function id(
  ptsUs: number,
  overrides: Partial<FilmstripCacheIdentity> = {},
): FilmstripCacheIdentity {
  return {
    sourceId: 'asset-1',
    sha256: 'a'.repeat(64),
    bytes: 5000,
    streamVersion: 1,
    ptsUs,
    widthPx: 96,
    heightPx: 54,
    dpr: 2,
    projectGeneration: 1,
    ...overrides,
  };
}

describe('VisibleFilmstripBatchScheduler (5B-03)', () => {
  it('completes visible tiles before overscan and retires one consumer without aborting shared work', async () => {
    const startedPts: number[] = [];
    const resolvers = new Map<number, (b: FilmstripBitmapResource) => void>();
    const signals = new Map<number, AbortSignal>();

    const scheduler = new VisibleFilmstripBatchScheduler({
      maxCacheBytes: 1000,
      maxConcurrent: 1,
      decode: (identity, signal) => {
        startedPts.push(identity.ptsUs);
        signals.set(identity.ptsUs, signal);
        return new Promise((resolve) => {
          resolvers.set(identity.ptsUs, resolve);
        });
      },
    });

    // Queue 1 active tile (pts 100), then an overscan tile (pts 200), then a visible tile (pts 300).
    const p1 = scheduler.request({ consumerId: 'c1', identity: id(100), priority: 'visible' });
    const p1Shared = scheduler.request({
      consumerId: 'c2',
      identity: id(100),
      priority: 'visible',
    });
    const pOverscan = scheduler.request({
      consumerId: 'c1',
      identity: id(200),
      priority: 'overscan',
    });
    const pVisible = scheduler.request({
      consumerId: 'c2',
      identity: id(300),
      priority: 'visible',
    });

    // Retire consumer c1 (fast scroll): shared pts 100 MUST NOT abort because c2 still needs it!
    scheduler.retireConsumer('c1');
    expect(signals.get(100)!.aborted).toBe(false);
    expect(await p1).toBeUndefined();
    expect(await pOverscan).toBeUndefined();

    // Finish pts 100 -> delivers to c2, then pumps visible pts 300 next!
    const bmp100 = makeBitmap(200);
    resolvers.get(100)!(bmp100);
    expect(await p1Shared).toBe(bmp100);
    await Promise.resolve();
    expect(startedPts).toEqual([100, 300]);

    const bmp300 = makeBitmap(200);
    resolvers.get(300)!(bmp300);
    expect(await pVisible).toBe(bmp300);
  });

  it('differentiates cache identity across version/crop/size/DPR, closes LRU-evicted bitmaps, and discards late replies on Undo/close', async () => {
    expect(filmstripCacheKey(id(100, { dpr: 1 }))).not.toBe(filmstripCacheKey(id(100, { dpr: 2 })));
    expect(filmstripCacheKey(id(100, { streamVersion: 1 }))).not.toBe(
      filmstripCacheKey(id(100, { streamVersion: 2 })),
    );
    expect(
      filmstripCacheKey(id(100, { crop: { left: 0.1, top: 0, right: 0, bottom: 0 } })),
    ).not.toBe(filmstripCacheKey(id(100)));

    const created: (FilmstripBitmapResource & { closed: boolean })[] = [];
    let pendingLateResolve: ((b: FilmstripBitmapResource) => void) | undefined;

    const scheduler = new VisibleFilmstripBatchScheduler({
      maxCacheBytes: 300, // holds at most 1 x 200B bitmap
      maxConcurrent: 2,
      decode: (identity) => {
        if (identity.ptsUs === 999) {
          return new Promise((resolve) => {
            pendingLateResolve = resolve;
          });
        }
        const bmp = makeBitmap(200);
        created.push(bmp);
        return Promise.resolve(bmp);
      },
    });

    const first = await scheduler.request({
      consumerId: 'c1',
      identity: id(10),
      priority: 'visible',
    });
    expect(first).toBe(created[0]);
    expect(scheduler.cachedBytes).toBe(200);

    // Inserting second 200B bitmap exceeds 300B budget -> evicts & closes first bitmap!
    const second = await scheduler.request({
      consumerId: 'c1',
      identity: id(20),
      priority: 'visible',
    });
    expect(second).toBe(created[1]);
    expect(created[0]!.closed).toBe(true);
    expect(created[1]!.closed).toBe(false);
    expect(scheduler.cachedBytes).toBe(200);

    // Start in-flight request, then trigger Undo/same-ID restore -> closes cached bitmaps & discards late reply!
    const latePromise = scheduler.request({
      consumerId: 'c1',
      identity: id(999),
      priority: 'visible',
    });
    const nextGen = scheduler.onUndoOrSameIdRestore();
    expect(nextGen).toBe(2);
    expect(created[1]!.closed).toBe(true);
    expect(scheduler.cachedBytes).toBe(0);

    const lateBmp = makeBitmap(200);
    pendingLateResolve!(lateBmp);
    expect(await latePromise).toBeUndefined();
    expect(lateBmp.closed).toBe(true);

    // Project close rejects new requests and cleans up.
    scheduler.close();
    expect(
      await scheduler.request({
        consumerId: 'c1',
        identity: id(10, { projectGeneration: scheduler.currentGeneration }),
        priority: 'visible',
      }),
    ).toBeUndefined();
  });

  it('integrates worker-backed visible-first batches, shared deduplication, source invalidation, and project-close disposal', async () => {
    const sent: Array<{ kind: string; id: number; times?: readonly number[] }> = [];
    const instances: FakeFilmstripWorker[] = [];
    class FakeFilmstripWorker {
      onmessage?: (event: { data: { id: number; frames?: Map<number, string> } }) => void;
      readonly terminate = vi.fn();
      constructor() {
        instances.push(this);
      }
      postMessage(message: { kind: string; id: number; times?: readonly number[] }) {
        sent.push(message);
      }
      deliver(requestId: number, ptsUs: number, url: string) {
        this.onmessage?.({ data: { id: requestId, frames: new Map([[ptsUs, url]]) } });
      }
    }

    vi.stubGlobal('document', {});
    vi.stubGlobal('window', { joyDesktop: {} });
    vi.stubGlobal('Worker', FakeFilmstripWorker);
    vi.stubGlobal('OffscreenCanvas', class {});
    try {
      const owner = new AbortController();
      const closedKeys: string[] = [];
      const client = createTimelineFilmstripBatchClient({
        owner: owner.signal,
        maxCacheBytes: 1024 * 1024,
        maxConcurrent: 1,
        onResourceClosed: (key) => closedKeys.push(key),
      });
      const blob = new Blob(['video'], { type: 'video/mp4' });
      const consumerA = new AbortController();
      const consumerB = new AbortController();

      // Consumer A requests 1 visible (1000) + 1 overscan (2000).
      const batchA = client.requestVisibleBatch({
        consumerId: 'scroll-a',
        blob,
        visibleIdentities: [id(1000, { widthPx: 40, heightPx: 20, dpr: 1 })],
        overscanIdentities: [id(2000, { widthPx: 40, heightPx: 20, dpr: 1 })],
        signal: consumerA.signal,
      });
      // Consumer B shares visible (1000) and requests another visible (3000) ahead of A's overscan (2000).
      const batchB = client.requestVisibleBatch({
        consumerId: 'scroll-b',
        blob,
        visibleIdentities: [
          id(1000, { widthPx: 40, heightPx: 20, dpr: 1 }),
          id(3000, { widthPx: 40, heightPx: 20, dpr: 1 }),
        ],
        signal: consumerB.signal,
      });

      // Only 1 worker decode message dispatched for shared pts=1000.
      const decodesBefore = sent.filter((m) => m.kind === 'decode');
      expect(decodesBefore).toHaveLength(1);
      expect(decodesBefore[0]?.times).toEqual([1000]);

      // Abort Consumer A (fast scroll): shared pts=1000 must NOT cancel because Consumer B still awaits it!
      consumerA.abort();
      expect(sent.some((m) => m.kind === 'cancel')).toBe(false);
      expect(await batchA).toEqual(new Map());

      // Finish shared pts=1000 -> pumps visible pts=3000 next (overscan pts=2000 was retired with A).
      instances[0]!.deliver(decodesBefore[0]!.id, 1000, 'data:image/webp;base64,1000');
      await vi.waitFor(() => expect(sent.filter((m) => m.kind === 'decode')).toHaveLength(2));
      const secondDecode = sent.filter((m) => m.kind === 'decode')[1]!;
      expect(secondDecode.times).toEqual([3000]);
      instances[0]!.deliver(secondDecode.id, 3000, 'data:image/webp;base64,3000');

      const resultB = await batchB;
      expect(resultB.get(1000)).toBe('data:image/webp;base64,1000');
      expect(resultB.get(3000)).toBe('data:image/webp;base64,3000');
      expect(client.scheduler.cachedCount).toBe(2);

      // Source replacement evicts & closes replaced source without touching unrelated source.
      const otherBatch = client.requestVisibleBatch({
        consumerId: 'other-src',
        blob,
        visibleIdentities: [id(500, { sourceId: 'asset-2', widthPx: 40, heightPx: 20, dpr: 1 })],
      });
      await vi.waitFor(() => expect(sent.filter((m) => m.kind === 'decode')).toHaveLength(3));
      const thirdDecode = sent.filter((m) => m.kind === 'decode')[2]!;
      instances[0]!.deliver(thirdDecode.id, 500, 'data:image/webp;base64,500');
      expect((await otherBatch).get(500)).toBe('data:image/webp;base64,500');
      expect(client.invalidateSource('asset-1')).toBe(2);
      expect(closedKeys).toHaveLength(2);
      expect(client.scheduler.cachedCount).toBe(1);

      // Project close terminates worker and closes remaining cached bitmap.
      owner.abort();
      expect(instances[0]!.terminate).toHaveBeenCalledOnce();
      expect(closedKeys).toHaveLength(3);
      expect(client.scheduler.cachedCount).toBe(0);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
