import { it, expect, vi } from 'vitest';
import {
  getCachedWaveformPeaks,
  clearTimelineMediaCaches,
  TimelineMediaCacheScope,
} from './timeline-media-cache.js';
it('limits concurrent extraction, shares work and retires a stale generation', async () => {
  clearTimelineMediaCaches();
  const scope = new TimelineMediaCacheScope();
  const releases: Array<() => void> = [];
  const load = vi.fn(
    () =>
      new Promise<readonly { min: number; max: number }[]>((resolve) =>
        releases.push(() => resolve([{ min: -1, max: 1 }])),
      ),
  );
  const a = getCachedWaveformPeaks(scope, 'a', load),
    same = getCachedWaveformPeaks(scope, 'a', load),
    b = getCachedWaveformPeaks(scope, 'b', load),
    c = getCachedWaveformPeaks(scope, 'c', load);
  await vi.waitFor(() => expect(load).toHaveBeenCalledTimes(2));
  releases[0]!();
  expect(await a).toEqual(await same);
  await vi.waitFor(() => expect(load).toHaveBeenCalledTimes(3));
  scope.invalidateAsset('c');
  releases[1]!();
  releases[2]!();
  expect(await c).toBeUndefined();
  expect(await b).toBeDefined();
  clearTimelineMediaCaches();
});
