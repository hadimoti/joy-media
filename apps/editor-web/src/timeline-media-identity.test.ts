import { afterEach, describe, expect, it, vi } from 'vitest';
import { createEmptyEditorProject, type AssetRecordV1 } from '@joy-media/project-schema';
import { EditorSession } from './editor-session.js';
import { createMissingMediaHost } from './missing-media-host.js';
import {
  clearTimelineMediaCaches,
  getCachedFilmstripFrames,
  getCachedWaveformPeaks,
  loadTimelineAssetBlob,
} from './timeline-media-cache.js';

const original: AssetRecordV1 = {
  id: 'same-asset',
  kind: 'video',
  displayName: 'synthetic.mp4',
  sha256: 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
  bytes: 3,
  descriptor: { mimeType: 'video/mp4' },
};

function makeSession(projectId: string): EditorSession {
  const data = new Map<string, string>();
  const docs = createEmptyEditorProject({
    projectId,
    title: 'Synthetic project',
    now: '2026-01-01T00:00:00.000Z',
    width: 1080,
    height: 1920,
    fps: 30,
  });
  const session = new EditorSession(
    {
      getItem: (key) => data.get(key) ?? null,
      setItem: (key, value) => void data.set(key, value),
    },
    docs.timeline,
    docs.visual,
  );
  session.replaceVisualProject({ ...session.visualProject, assets: { [original.id]: original } });
  return session;
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

afterEach(() => clearTimelineMediaCaches());

describe('timeline media identity changes', () => {
  it('refreshes an existing asset on document replacement, compound edits, undo and redo', async () => {
    const session = makeSession('identity-a');
    const other = makeSession('identity-b');
    const scope = session.timelineMediaCacheScope;
    const otherScope = other.timelineMediaCacheScope;
    let source = 'first';
    const load = vi.fn(async () => new Blob([source]));
    const read = async () => (await loadTimelineAssetBlob(scope, original.id, load))?.text();
    expect(await read()).toBe('first');
    expect(await (await loadTimelineAssetBlob(otherScope, original.id, load))?.text()).toBe(
      'first',
    );

    session.replaceVisualProject({
      ...session.visualProject,
      assets: { [original.id]: { ...original, displayName: 'renamed.mp4' } },
    });
    source = 'second';
    expect(await read()).toBe('first'); // A rename alone does not change the bytes' identity.

    const changed = { ...original, sha256: 'b'.repeat(64), bytes: 9 };
    session.dispatchCompound('Synthetic replacement', {
      document: { ...session.visualProject, assets: { [original.id]: changed } },
    });
    expect(await read()).toBe('second');
    expect(await (await loadTimelineAssetBlob(otherScope, original.id, load))?.text()).toBe(
      'first',
    );
    source = 'undo';
    session.undo();
    expect(await read()).toBe('undo');
    source = 'redo';
    session.redo();
    expect(await read()).toBe('redo');
  });

  it('aborts old shared work and never publishes late blobs, frames or peaks under a new identity', async () => {
    const session = makeSession('pending-identity');
    const scope = session.timelineMediaCacheScope;
    const blob = deferred<Blob>();
    const frames = deferred<ReadonlyMap<number, string>>();
    const peaks = deferred<readonly { min: number; max: number }[]>();
    let frameSignal!: AbortSignal;
    let peakSignal!: AbortSignal;
    const oldBlob = loadTimelineAssetBlob(scope, original.id, () => blob.promise);
    const oldFrames = getCachedFilmstripFrames(scope, original.id, [0], (_times, signal) => {
      frameSignal = signal;
      return frames.promise;
    });
    const joinedFrames = getCachedFilmstripFrames(scope, original.id, [0], async () => new Map());
    const oldPeaks = getCachedWaveformPeaks(scope, original.id, (signal) => {
      peakSignal = signal;
      return peaks.promise;
    });
    await Promise.resolve();
    session.replaceVisualProject({
      ...session.visualProject,
      assets: { [original.id]: { ...original, sha256: 'c'.repeat(64) } },
    });
    expect(frameSignal.aborted).toBe(true);
    expect(peakSignal.aborted).toBe(true);
    const freshBlob = new Blob(['fresh']);
    const freshPeaks = [{ min: -0.25, max: 0.25 }];
    expect(await loadTimelineAssetBlob(scope, original.id, async () => freshBlob)).toBe(freshBlob);
    expect(
      (
        await getCachedFilmstripFrames(scope, original.id, [0], async () => new Map([[0, 'fresh']]))
      ).get(0),
    ).toBe('fresh');
    expect(await getCachedWaveformPeaks(scope, original.id, async () => freshPeaks)).toBe(
      freshPeaks,
    );
    blob.resolve(new Blob(['late']));
    frames.resolve(new Map([[0, 'late']]));
    peaks.resolve([{ min: -1, max: 1 }]);
    expect(await oldBlob).toBeUndefined();
    expect((await oldFrames).size).toBe(0);
    expect((await joinedFrames).size).toBe(0);
    expect(await oldPeaks).toBeUndefined();
    expect(await loadTimelineAssetBlob(scope, original.id, async () => undefined)).toBe(freshBlob);
    expect(
      (await getCachedFilmstripFrames(scope, original.id, [0], async () => new Map())).get(0),
    ).toBe('fresh');
    expect(await getCachedWaveformPeaks(scope, original.id, async () => undefined)).toBe(
      freshPeaks,
    );
  });

  it('refreshes replaced or removed records when identity metadata is incomplete', async () => {
    const session = makeSession('incomplete-identity');
    const scope = session.timelineMediaCacheScope;
    const incomplete: AssetRecordV1 = {
      id: original.id,
      kind: 'video',
      displayName: 'incomplete.mp4',
      descriptor: { mimeType: 'video/mp4' },
    };
    session.replaceVisualProject({
      ...session.visualProject,
      assets: { [original.id]: incomplete },
    });
    const first = new Blob(['first']);
    expect(await loadTimelineAssetBlob(scope, original.id, async () => first)).toBe(first);
    session.replaceVisualProject({
      ...session.visualProject,
      assets: { [original.id]: { ...incomplete, displayName: 'updated.mp4' } },
    });
    const second = new Blob(['second']);
    expect(await loadTimelineAssetBlob(scope, original.id, async () => second)).toBe(second);
    session.replaceVisualProject({ ...session.visualProject, assets: {} });
    const removed = new Blob(['removed']);
    expect(await loadTimelineAssetBlob(scope, original.id, async () => removed)).toBe(removed);
  });

  it('keeps new-generation work shared and leaves unrelated asset entries alone', async () => {
    const session = makeSession('shared-after-replacement');
    const scope = session.timelineMediaCacheScope;
    const unrelated = new Blob(['unrelated']);
    await loadTimelineAssetBlob(scope, 'other-asset', async () => unrelated);
    await loadTimelineAssetBlob(scope, original.id, async () => new Blob(['old']));
    session.replaceVisualProject({
      ...session.visualProject,
      assets: { [original.id]: { ...original, sha256: 'd'.repeat(64) } },
    });
    expect(await loadTimelineAssetBlob(scope, 'other-asset', async () => undefined)).toBe(
      unrelated,
    );
    const pending = deferred<ReadonlyMap<number, string>>();
    let decoding!: AbortSignal;
    const load = vi.fn((_times: readonly number[], signal: AbortSignal) => {
      decoding = signal;
      return pending.promise;
    });
    const first = new AbortController();
    const second = new AbortController();
    const a = getCachedFilmstripFrames(scope, original.id, [0], load, first.signal);
    const b = getCachedFilmstripFrames(scope, original.id, [0], load, second.signal);
    await Promise.resolve();
    first.abort();
    expect((await a).size).toBe(0);
    expect(decoding.aborted).toBe(false);
    pending.resolve(new Map([[0, 'shared fresh frame']]));
    expect((await b).get(0)).toBe('shared fresh frame');
    expect(load).toHaveBeenCalledOnce();
  });

  it('invalidates the same ID after the real exact-relink path, but not after a refused relink', async () => {
    const session = makeSession('relink-identity');
    const scope = session.timelineMediaCacheScope;
    let stored: Blob | undefined;
    const cache = {
      get: async () => stored,
      put: async (_descriptor: unknown, file: Blob) => {
        stored = file;
      },
      supportsGuardedWrite: () => true,
      hasSharedLock: () => true,
      putIfAbsent: async (
        _descriptor: unknown,
        file: Blob,
        options?: { stillWanted?: () => boolean },
      ) => {
        if (stored !== undefined || options?.stillWanted?.() === false) return false;
        stored = file;
        return true;
      },
    };
    const host = createMissingMediaHost(session, async () => cache);
    const entry = { assetId: original.id, record: original };
    const stale = new Blob(['stale preview']);
    await loadTimelineAssetBlob(scope, original.id, async () => stale);
    await getCachedFilmstripFrames(scope, original.id, [0], async () => new Map([[0, 'stale']]));
    const oldPeaks = [{ min: -1, max: 1 }];
    await getCachedWaveformPeaks(scope, original.id, async () => oldPeaks);
    expect((await host.relink(entry, new Blob(['wrong']))).ok).toBe(false);
    expect(await loadTimelineAssetBlob(scope, original.id, async () => undefined)).toBe(stale);
    expect(await host.relink(entry, new Blob(['abc'], { type: 'video/mp4' }))).toEqual({
      ok: true,
    });
    expect(await (await loadTimelineAssetBlob(scope, original.id, cache.get))?.text()).toBe('abc');
    expect(
      (
        await getCachedFilmstripFrames(
          scope,
          original.id,
          [0],
          async () => new Map([[0, 'restored']]),
        )
      ).get(0),
    ).toBe('restored');
    const restoredPeaks = [{ min: -0.5, max: 0.5 }];
    expect(await getCachedWaveformPeaks(scope, original.id, async () => restoredPeaks)).toBe(
      restoredPeaks,
    );
  });

  it('refreshes a confirmed native restore even if the following browser-cache write fails', async () => {
    const session = makeSession('native-restore');
    const scope = session.timelineMediaCacheScope;
    const stale = new Blob(['stale']);
    await loadTimelineAssetBlob(scope, original.id, async () => stale);
    const host = createMissingMediaHost(
      session,
      async () => ({
        get: async () => undefined,
        put: async () => {},
        supportsGuardedWrite: () => false,
      }),
      undefined,
      { restoreNative: async () => ({ ok: true }) },
    );
    const verdict = await host.relink(
      { assetId: original.id, record: original },
      new Blob(['abc']),
    );
    expect(verdict).toEqual({ ok: false, reason: 'no-atomic-write' });
    const fresh = new Blob(['native']);
    expect(await loadTimelineAssetBlob(scope, original.id, async () => fresh)).toBe(fresh);
  });
});
