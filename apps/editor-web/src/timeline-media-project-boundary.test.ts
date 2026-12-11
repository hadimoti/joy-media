import { afterEach, describe, expect, it, vi } from 'vitest';
import { createEmptyEditorProject } from '@joy-media/project-schema';
import { EditorSession } from './editor-session.js';
import {
  clearTimelineMediaCaches,
  getCachedFilmstripFrames,
  getCachedWaveformPeaks,
  loadTimelineAssetBlob,
} from './timeline-media-cache.js';

function session(projectId: string): EditorSession {
  const data = new Map<string, string>();
  const docs = createEmptyEditorProject({
    projectId,
    title: 'Synthetic project',
    now: '2026-01-01T00:00:00.000Z',
    width: 1080,
    height: 1920,
    fps: 30,
  });
  return new EditorSession(
    {
      getItem: (key) => data.get(key) ?? null,
      setItem: (key, value) => void data.set(key, value),
    },
    docs.timeline,
    docs.visual,
  );
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

afterEach(() => clearTimelineMediaCaches());

describe('timeline media project session boundary', () => {
  it('isolates blobs, filmstrips and waveforms for the same asset even with the same loaders', async () => {
    const a = session('synthetic-project-a').timelineMediaCacheScope;
    const b = session('synthetic-project-b').timelineMediaCacheScope;
    const reopenedA = session('synthetic-project-a').timelineMediaCacheScope;
    let source = 'A';
    const loadBlob = vi.fn(async () => new Blob([source]));
    const loadFrames = vi.fn(async () => new Map([[0, `frame-${source}`]]));
    const loadPeaks = vi.fn(async () => [{ min: source === 'A' ? -1 : -0.25, max: 1 }]);

    expect(await (await loadTimelineAssetBlob(a, 'same-asset', loadBlob))?.text()).toBe('A');
    expect((await getCachedFilmstripFrames(a, 'same-asset', [0], loadFrames)).get(0)).toBe(
      'frame-A',
    );
    expect(await getCachedWaveformPeaks(a, 'same-asset', loadPeaks)).toEqual([{ min: -1, max: 1 }]);

    source = 'B';
    expect(await (await loadTimelineAssetBlob(b, 'same-asset', loadBlob))?.text()).toBe('B');
    expect((await getCachedFilmstripFrames(b, 'same-asset', [0], loadFrames)).get(0)).toBe(
      'frame-B',
    );
    expect(await getCachedWaveformPeaks(b, 'same-asset', loadPeaks)).toEqual([
      { min: -0.25, max: 1 },
    ]);

    source = 'reopened';
    expect(await (await loadTimelineAssetBlob(reopenedA, 'same-asset', loadBlob))?.text()).toBe(
      'reopened',
    );
    expect(await (await loadTimelineAssetBlob(a, 'same-asset', loadBlob))?.text()).toBe('A');
    expect((await getCachedFilmstripFrames(a, 'same-asset', [0], loadFrames)).get(0)).toBe(
      'frame-A',
    );
    expect(await getCachedWaveformPeaks(a, 'same-asset', loadPeaks)).toEqual([{ min: -1, max: 1 }]);
  });

  it('shares same-session frame subscribers but isolates and cancels concurrent project work', async () => {
    const a = session('synthetic-project-a').timelineMediaCacheScope;
    const b = session('synthetic-project-b').timelineMediaCacheScope;
    const pendingA = deferred<ReadonlyMap<number, string>>();
    let signalA!: AbortSignal;
    const loadA = vi.fn((_times: readonly number[], signal: AbortSignal) => {
      signalA = signal;
      return pendingA.promise;
    });
    const first = new AbortController();
    const second = new AbortController();
    const resultA1 = getCachedFilmstripFrames(a, 'same-asset', [0], loadA, first.signal);
    const resultA2 = getCachedFilmstripFrames(
      a,
      'same-asset',
      [0],
      async () => new Map([[0, 'wrong']]),
      second.signal,
    );
    const resultB = getCachedFilmstripFrames(
      b,
      'same-asset',
      [0],
      async () => new Map([[0, 'frame-B']]),
    );
    await Promise.resolve();
    first.abort();
    expect(signalA.aborted).toBe(false);
    expect((await resultA1).size).toBe(0);
    expect((await resultB).get(0)).toBe('frame-B');
    second.abort();
    expect(signalA.aborted).toBe(true);
    expect((await resultA2).size).toBe(0);
    pendingA.resolve(new Map([[0, 'late-A']]));
    await pendingA.promise;
    expect(
      (await getCachedFilmstripFrames(b, 'same-asset', [0], async () => new Map())).get(0),
    ).toBe('frame-B');
    expect(
      (
        await getCachedFilmstripFrames(a, 'same-asset', [0], async () => new Map([[0, 'fresh-A']]))
      ).get(0),
    ).toBe('fresh-A');
    expect(loadA).toHaveBeenCalledOnce();
  });

  it('does not join or replace another session’s pending blob and waveform', async () => {
    const a = session('synthetic-project-a').timelineMediaCacheScope;
    const b = session('synthetic-project-b').timelineMediaCacheScope;
    const oldBlob = deferred<Blob>();
    const oldPeaks = deferred<readonly { min: number; max: number }[]>();
    const oldBlobResult = loadTimelineAssetBlob(a, 'same-asset', () => oldBlob.promise);
    const oldPeaksResult = getCachedWaveformPeaks(a, 'same-asset', () => oldPeaks.promise);
    await Promise.resolve();
    const newBlob = new Blob(['B']);
    const newPeaks = [{ min: -0.25, max: 0.25 }];
    expect(await loadTimelineAssetBlob(b, 'same-asset', async () => newBlob)).toBe(newBlob);
    expect(await getCachedWaveformPeaks(b, 'same-asset', async () => newPeaks)).toBe(newPeaks);
    oldBlob.resolve(new Blob(['late A']));
    oldPeaks.resolve([{ min: -1, max: 1 }]);
    await oldBlobResult;
    await oldPeaksResult;
    expect(await loadTimelineAssetBlob(b, 'same-asset', async () => undefined)).toBe(newBlob);
    expect(await getCachedWaveformPeaks(b, 'same-asset', async () => undefined)).toBe(newPeaks);
  });

  it('shares blob and waveform work across different loaders while a subscriber remains', async () => {
    const scope = session('synthetic-project').timelineMediaCacheScope;
    const blob = deferred<Blob>();
    const peaks = deferred<readonly { min: number; max: number }[]>();
    let decodeSignal!: AbortSignal;
    const unusedBlobLoader = vi.fn(async () => new Blob(['wrong']));
    const unusedPeaksLoader = vi.fn(async () => [{ min: 0, max: 0 }]);
    const first = new AbortController();
    const second = new AbortController();
    const firstBlob = loadTimelineAssetBlob(scope, 'same-asset', () => blob.promise, first.signal);
    const secondBlob = loadTimelineAssetBlob(scope, 'same-asset', unusedBlobLoader, second.signal);
    const firstPeaks = getCachedWaveformPeaks(
      scope,
      'same-asset',
      (signal) => {
        decodeSignal = signal;
        return peaks.promise;
      },
      first.signal,
    );
    const secondPeaks = getCachedWaveformPeaks(
      scope,
      'same-asset',
      unusedPeaksLoader,
      second.signal,
    );
    await Promise.resolve();
    first.abort();
    expect(await firstBlob).toBeUndefined();
    expect(await firstPeaks).toBeUndefined();
    expect(decodeSignal.aborted).toBe(false);
    const sharedBlob = new Blob(['shared']);
    const sharedPeaks = [{ min: -0.5, max: 0.5 }];
    blob.resolve(sharedBlob);
    peaks.resolve(sharedPeaks);
    expect(await secondBlob).toBe(sharedBlob);
    expect(await secondPeaks).toBe(sharedPeaks);
    expect(unusedBlobLoader).not.toHaveBeenCalled();
    expect(unusedPeaksLoader).not.toHaveBeenCalled();
  });
});
