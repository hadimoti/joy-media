import { describe, expect, it, vi } from 'vitest';
import {
  createSerializedVideoPosterExtractor,
  type VideoPosterResult,
} from './video-poster-extractor.js';

describe('video-poster-extractor (0A-04 decoder cap)', () => {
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
          width: 180,
          height: 320,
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
      width: 180,
      height: 320,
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
            resolve({ status: 'ready', posterUrl: `data:image/jpeg;base64,${url}`, width: 320, height: 180 });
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

    // Let first slot start decoding.
    await Promise.resolve();
    expect(decodeSpy).toHaveBeenCalledTimes(1);
    expect(extractor.stats().activeCount).toBe(1);

    // Cancel queued card 2 before it starts -> never spawns a decoder.
    c2.abort();
    expect(await p2).toEqual({ status: 'aborted' });

    // Cancel active card 1 -> aborts active decode cleanly.
    c1.abort();
    expect(await p1).toEqual({ status: 'aborted' });
    releaseFirst?.({ status: 'aborted' });
    await Promise.resolve();
    await Promise.resolve();

    expect(decodeSpy).toHaveBeenCalledTimes(1);
    expect(extractor.stats().activeCount).toBe(0);
    expect(extractor.stats().queuedCount).toBe(0);
  });
});
