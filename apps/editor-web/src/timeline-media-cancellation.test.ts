import { describe, expect, it, vi } from 'vitest';
import {
  clearTimelineMediaCaches,
  getCachedFilmstripFrames,
  getCachedWaveformPeaks,
  TimelineMediaCacheScope,
} from './timeline-media-cache.js';

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

describe('timeline decode cancellation', () => {
  const scope = new TimelineMediaCacheScope();
  it('keeps shared filmstrip work alive until the last consumer leaves and rejects stale results', async () => {
    clearTimelineMediaCaches();
    const task = deferred<ReadonlyMap<number, string>>();
    let decoding!: AbortSignal;
    const load = vi.fn((_times: readonly number[], signal: AbortSignal) => {
      decoding = signal;
      return task.promise;
    });
    const a = new AbortController();
    const b = new AbortController();
    const first = getCachedFilmstripFrames(scope, 'video', [1, 2], load, a.signal);
    const second = getCachedFilmstripFrames(scope, 'video', [2], load, b.signal);
    await Promise.resolve();
    a.abort();
    expect(decoding.aborted).toBe(false);
    expect((await first).size).toBe(0);
    b.abort();
    expect(decoding.aborted).toBe(true);
    expect((await second).size).toBe(0);
    task.resolve(
      new Map([
        [1, 'stale'],
        [2, 'stale'],
      ]),
    );
    await task.promise;
    await Promise.resolve();
    await Promise.resolve();
    const fresh = vi.fn(async () => new Map([[2, 'fresh']]));
    expect((await getCachedFilmstripFrames(scope, 'video', [2], fresh)).get(2)).toBe('fresh');
    expect(fresh).toHaveBeenCalledOnce();
  });

  it('keeps shared waveform work alive for a remaining consumer', async () => {
    clearTimelineMediaCaches();
    const task = deferred<readonly { min: number; max: number }[]>();
    let decoding!: AbortSignal;
    const load = vi.fn((signal: AbortSignal) => {
      decoding = signal;
      return task.promise;
    });
    const a = new AbortController();
    const b = new AbortController();
    const first = getCachedWaveformPeaks(scope, 'audio', load, a.signal);
    const second = getCachedWaveformPeaks(scope, 'audio', load, b.signal);
    await Promise.resolve();
    a.abort();
    expect(decoding.aborted).toBe(false);
    expect(await first).toBeUndefined();
    const peaks = [{ min: -1, max: 1 }];
    task.resolve(peaks);
    expect(await second).toBe(peaks);
    expect(await getCachedWaveformPeaks(scope, 'audio', load)).toBe(peaks);
  });

  it('aborts the last waveform subscriber and does not cache a late result', async () => {
    clearTimelineMediaCaches();
    const task = deferred<readonly { min: number; max: number }[]>();
    let decoding!: AbortSignal;
    const a = new AbortController();
    const result = getCachedWaveformPeaks(
      scope,
      'audio',
      (signal: AbortSignal) => {
        decoding = signal;
        return task.promise;
      },
      a.signal,
    );
    await Promise.resolve();
    a.abort();
    expect(decoding.aborted).toBe(true);
    expect(await result).toBeUndefined();
    task.resolve([{ min: -1, max: 1 }]);
    await task.promise;
    await Promise.resolve();
    await Promise.resolve();
    const fresh = vi.fn(async () => [{ min: 0, max: 0 }]);
    expect(await getCachedWaveformPeaks(scope, 'audio', fresh)).toEqual([{ min: 0, max: 0 }]);
    expect(fresh).toHaveBeenCalledOnce();
  });
  it('does not let a cleared epoch overwrite a replacement decode', async () => {
    clearTimelineMediaCaches();
    const old = deferred<readonly { min: number; max: number }[]>();
    let oldSignal!: AbortSignal;
    const previous = getCachedWaveformPeaks(scope, 'epoch', (signal) => {
      oldSignal = signal;
      return old.promise;
    });
    await Promise.resolve();
    clearTimelineMediaCaches();
    expect(oldSignal.aborted).toBe(true);
    const fresh = [{ min: 0, max: 0.5 }];
    expect(await getCachedWaveformPeaks(scope, 'epoch', async () => fresh)).toBe(fresh);
    old.resolve([{ min: -1, max: 1 }]);
    expect(await previous).toBeUndefined();
    expect(await getCachedWaveformPeaks(scope, 'epoch', async () => [])).toBe(fresh);
  });
});
