import { describe, expect, it } from 'vitest';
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

function id(ptsUs: number, overrides: Partial<FilmstripCacheIdentity> = {}): FilmstripCacheIdentity {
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
    const p1Shared = scheduler.request({ consumerId: 'c2', identity: id(100), priority: 'visible' });
    const pOverscan = scheduler.request({ consumerId: 'c1', identity: id(200), priority: 'overscan' });
    const pVisible = scheduler.request({ consumerId: 'c2', identity: id(300), priority: 'visible' });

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

    const first = await scheduler.request({ consumerId: 'c1', identity: id(10), priority: 'visible' });
    expect(first).toBe(created[0]);
    expect(scheduler.cachedBytes).toBe(200);

    // Inserting second 200B bitmap exceeds 300B budget -> evicts & closes first bitmap!
    const second = await scheduler.request({ consumerId: 'c1', identity: id(20), priority: 'visible' });
    expect(second).toBe(created[1]);
    expect(created[0]!.closed).toBe(true);
    expect(created[1]!.closed).toBe(false);
    expect(scheduler.cachedBytes).toBe(200);

    // Start in-flight request, then trigger Undo/same-ID restore -> closes cached bitmaps & discards late reply!
    const latePromise = scheduler.request({ consumerId: 'c1', identity: id(999), priority: 'visible' });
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
});
