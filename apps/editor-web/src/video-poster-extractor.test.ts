import { describe, expect, it, vi } from 'vitest';
import {
  choosePosterSeekTimeSec,
  createSerializedVideoPosterExtractor,
  isPosterFrameNearlyBlack,
  scheduleIdlePosterStep,
  type VideoPosterResult,
} from './video-poster-extractor.js';

describe('video-poster-extractor (0A-04 decoder cap, non-black seek, zero-leak LRU)', () => {
  it('serializes concurrent video poster decodes to strictly 1 active slot and caches results', async () => {
    let inFlight = 0;
    let peakInFlight = 0;
    const decodeCalls: string[] = [];

    const extractor = createSerializedVideoPosterExtractor({
      maxConcurrent: 1,
      maxCacheEntries: 8,
      decodePoster: async (url) => {
        decodeCalls.push(url);
        inFlight += 1;
        peakInFlight = Math.max(peakInFlight, inFlight);
        await new Promise((resolve) => setTimeout(resolve, 10));
        inFlight -= 1;
        return {
          status: 'ready',
          posterUrl: `data:image/jpeg;base64,${url}`,
          width: 135,
          height: 240,
        };
      },
    });

    // Simulate 4 simultaneous video cards mounting in AssetLibraryPanel on cold-open.
    const results = await Promise.all([
      extractor.requestPoster('blob:clip-1'),
      extractor.requestPoster('blob:clip-2'),
      extractor.requestPoster('blob:clip-3'),
      extractor.requestPoster('blob:clip-1'), // duplicate in-flight coalesced
    ]);

    expect(peakInFlight).toBe(1);
    expect(extractor.stats().peakActiveCount).toBe(1);
    expect(extractor.stats().activeCount).toBe(0);
    expect(decodeCalls).toEqual(['blob:clip-1', 'blob:clip-2', 'blob:clip-3']);
    expect(results.every((r) => r.status === 'ready')).toBe(true);

    // Subsequent re-open reads strictly from cache with zero new video decoders.
    const cached = await extractor.requestPoster('blob:clip-2');
    expect(cached).toEqual({
      status: 'ready',
      posterUrl: 'data:image/jpeg;base64,blob:clip-2',
      width: 135,
      height: 240,
      ownedObjectUrl: false,
    });
    expect(decodeCalls).toHaveLength(3);
  });

  it('cancels unstarted queued cards and aborts active decoder when all waiters unmount', async () => {
    let releaseFirst: ((result: VideoPosterResult) => void) | undefined;
    const decodeSpy = vi.fn(
      (url: string, signal: AbortSignal) =>
        new Promise<VideoPosterResult>((resolve) => {
          if (url === 'blob:first') {
            signal.addEventListener('abort', () => resolve({ status: 'aborted' }), { once: true });
            releaseFirst = resolve;
          } else {
            resolve({
              status: 'ready',
              posterUrl: `data:image/jpeg;base64,${url}`,
              width: 240,
              height: 135,
            });
          }
        }),
    );

    const extractor = createSerializedVideoPosterExtractor({
      maxConcurrent: 1,
      decodePoster: decodeSpy,
    });

    const c1 = new AbortController();
    const c2 = new AbortController();
    const p1 = extractor.requestPoster('blob:first', c1.signal);
    const p2 = extractor.requestPoster('blob:second', c2.signal);

    await Promise.resolve();
    expect(decodeSpy).toHaveBeenCalledTimes(1);
    expect(extractor.stats().activeCount).toBe(1);

    c2.abort();
    expect(await p2).toEqual({ status: 'aborted' });

    c1.abort();
    expect(await p1).toEqual({ status: 'aborted' });
    releaseFirst?.({ status: 'aborted' });
    await Promise.resolve();
    await Promise.resolve();

    expect(decodeSpy).toHaveBeenCalledTimes(1);
    expect(extractor.stats().activeCount).toBe(0);
    expect(extractor.stats().queuedCount).toBe(0);
  });

  it('chooses non-zero poster seek timestamps to avoid black t=0 frames and retries deeper on fade-in clips', () => {
    expect(choosePosterSeekTimeSec(Number.NaN, 0)).toBe(0);
    expect(choosePosterSeekTimeSec(0.03, 0)).toBe(0);
    expect(choosePosterSeekTimeSec(1.2, 0)).toBe(0.12);
    expect(choosePosterSeekTimeSec(10, 0)).toBe(0.25);
    expect(choosePosterSeekTimeSec(10, 1)).toBe(1);
    expect(choosePosterSeekTimeSec(2.0, 1)).toBe(0.5);
    expect(choosePosterSeekTimeSec(0.4, 1)).toBe(0);
  });

  it('detects pure-black frames without falsely flagging dark moody frames', () => {
    const pureBlack = new Uint8ClampedArray(64 * 4);
    for (let i = 3; i < pureBlack.length; i += 4) pureBlack[i] = 255;
    expect(isPosterFrameNearlyBlack(pureBlack)).toBe(true);

    const darkMoody = new Uint8ClampedArray(64 * 4);
    for (let i = 0; i < darkMoody.length; i += 4) {
      darkMoody[i] = 26;
      darkMoody[i + 1] = 24;
      darkMoody[i + 2] = 20;
      darkMoody[i + 3] = 255;
    }
    expect(isPosterFrameNearlyBlack(darkMoody)).toBe(false);
  });

  it('revokes owned blob object URLs on LRU eviction, evict(), and clear() with zero leak', async () => {
    const revoked: string[] = [];
    let seq = 0;
    const extractor = createSerializedVideoPosterExtractor({
      maxConcurrent: 1,
      maxCacheEntries: 2,
      revokeObjectUrl: (url) => revoked.push(url),
      decodePoster: async () => ({
        status: 'ready',
        posterUrl: `blob:poster-${++seq}`,
        width: 240,
        height: 135,
        ownedObjectUrl: true,
      }),
    });

    await extractor.requestPoster('media:1');
    await extractor.requestPoster('media:2');
    expect(extractor.stats().ownedObjectUrlCount).toBe(2);

    // 3rd entry evicts media:1 via LRU -> revokes blob:poster-1 immediately.
    await extractor.requestPoster('media:3');
    expect(revoked).toEqual(['blob:poster-1']);
    expect(extractor.stats().ownedObjectUrlCount).toBe(2);

    // Explicit evict revokes media:2.
    extractor.evict('media:2');
    expect(revoked).toEqual(['blob:poster-1', 'blob:poster-2']);
    expect(extractor.stats().ownedObjectUrlCount).toBe(1);

    // Clear revokes remaining media:3.
    extractor.clear();
    expect(revoked).toEqual(['blob:poster-1', 'blob:poster-2', 'blob:poster-3']);
    expect(extractor.stats().ownedObjectUrlCount).toBe(0);
  });

  it('cancels idle poster scheduling cleanly when aborted before firing', async () => {
    const fn = vi.fn();
    const cancel = scheduleIdlePosterStep(fn, 120);
    cancel();
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(fn).not.toHaveBeenCalled();
  });
});
