// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { TimelineElementMedia } from './TimelineElementVisual.js';
import { useAssetsWithAudio } from './TimelineLinkedAudio.js';
import {
  clearTimelineMediaCaches,
  loadTimelineAssetBlob,
  TimelineMediaCacheScope,
} from './timeline-media-cache.js';

const state = vi.hoisted(() => ({ signals: [] as AbortSignal[] }));
vi.mock('./timeline-media-cache.js', async (original) => ({
  ...(await original<Record<string, unknown>>()),
  decodeTimelineWaveform: (_blob: Blob, signal: AbortSignal) => {
    state.signals.push(signal);
    return new Promise(() => {});
  },
  decodeTimelineFilmstripFrames: (_blob: Blob, _times: readonly number[], signal: AbortSignal) => {
    state.signals.push(signal);
    return new Promise(() => {});
  },
}));
(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT =
  true;

it('unmounting one visible clip preserves the shared decode until the other unmounts', async () => {
  clearTimelineMediaCaches();
  const scope = new TimelineMediaCacheScope();
  state.signals.length = 0;
  const observers: IntersectionObserverCallback[] = [];
  vi.stubGlobal(
    'IntersectionObserver',
    class {
      constructor(callback: IntersectionObserverCallback) {
        observers.push(callback);
      }
      observe() {}
      disconnect() {}
    },
  );
  const host = document.createElement('div');
  const root = createRoot(host);
  const load = async () => new Blob(['audio']);
  const clip = (key: string) => (
    <TimelineElementMedia
      key={key}
      cacheScope={scope}
      kind="audio"
      widthPx={100}
      pixelsPerSecond={20}
      media={{ assetId: 'shared', sourceInUs: 0, durationUs: 1000000 }}
      loadAssetBlob={load}
    />
  );
  await act(async () => {
    root.render(
      <>
        {clip('a')}
        {clip('b')}
      </>,
    );
  });
  await act(async () => {
    for (const callback of observers)
      callback([{ isIntersecting: true } as IntersectionObserverEntry], {} as IntersectionObserver);
  });
  await vi.waitFor(() => expect(state.signals).toHaveLength(1));
  await act(async () => {
    root.render(<>{clip('b')}</>);
  });
  expect(state.signals[0]!.aborted).toBe(false);
  await act(async () => root.unmount());
  expect(state.signals[0]!.aborted).toBe(true);
  vi.unstubAllGlobals();
});

function deferredBlob() {
  let resolve!: (blob: Blob) => void;
  const promise = new Promise<Blob>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

it('keeps a shared blob load for the remaining subscriber', async () => {
  clearTimelineMediaCaches();
  const scope = new TimelineMediaCacheScope();
  const pending = deferredBlob();
  const load = vi.fn(() => pending.promise);
  const firstController = new AbortController();
  const secondController = new AbortController();
  const first = loadTimelineAssetBlob(scope, 'shared-blob', load, firstController.signal);
  const second = loadTimelineAssetBlob(scope, 'shared-blob', load, secondController.signal);
  await Promise.resolve();
  firstController.abort();
  const original = new Blob(['synthetic original']);
  pending.resolve(original);
  expect(await first).toBeUndefined();
  expect(await second).toBe(original);
  expect(await loadTimelineAssetBlob(scope, 'shared-blob', async () => undefined)).toBe(original);
  expect(load).toHaveBeenCalledOnce();
});

it('keeps a replacement blob load registered when a cancelled load settles', async () => {
  clearTimelineMediaCaches();
  const scope = new TimelineMediaCacheScope();
  const stale = deferredBlob();
  const replacement = deferredBlob();
  const controller = new AbortController();
  const previous = loadTimelineAssetBlob(
    scope,
    'pending-replacement',
    () => stale.promise,
    controller.signal,
  );
  await Promise.resolve();
  controller.abort();
  expect(await previous).toBeUndefined();

  const next = loadTimelineAssetBlob(scope, 'pending-replacement', () => replacement.promise);
  stale.resolve(new Blob(['synthetic stale']));
  await stale.promise;
  for (let index = 0; index < 6; index += 1) await Promise.resolve();
  const extraLoad = vi.fn(async () => new Blob(['unexpected']));
  const joined = loadTimelineAssetBlob(scope, 'pending-replacement', extraLoad);
  await Promise.resolve();
  expect(extraLoad).not.toHaveBeenCalled();
  const freshBlob = new Blob(['synthetic replacement']);
  replacement.resolve(freshBlob);
  expect(await next).toBe(freshBlob);
  expect(await joined).toBe(freshBlob);
});

it.each(['audio', 'video'] as const)(
  'does not let a cancelled %s clip blob load replace its successor',
  async (kind) => {
    clearTimelineMediaCaches();
    const scope = new TimelineMediaCacheScope();
    let observer!: IntersectionObserverCallback;
    vi.stubGlobal(
      'IntersectionObserver',
      class {
        constructor(callback: IntersectionObserverCallback) {
          observer = callback;
        }
        observe() {}
        disconnect() {}
      },
    );
    const host = document.createElement('div');
    const root = createRoot(host);
    const pending = deferredBlob();
    const staleLoad = vi.fn(() => pending.promise);
    const freshBlob = new Blob(['synthetic replacement']);
    const freshLoad = vi.fn(async () => freshBlob);
    const clip = (loadAssetBlob: (assetId: string) => Promise<Blob | undefined>) => (
      <TimelineElementMedia
        cacheScope={scope}
        kind={kind}
        widthPx={100}
        pixelsPerSecond={20}
        media={{ assetId: 'replacement', sourceInUs: 0, durationUs: 1000000 }}
        loadAssetBlob={loadAssetBlob}
      />
    );
    await act(async () => {
      root.render(clip(staleLoad));
    });
    await act(async () => {
      observer([{ isIntersecting: true } as IntersectionObserverEntry], {} as IntersectionObserver);
    });
    expect(staleLoad).toHaveBeenCalledOnce();
    await act(async () => {
      root.render(clip(freshLoad));
    });
    expect(freshLoad).toHaveBeenCalledOnce();
    await act(async () => {
      pending.resolve(new Blob(['synthetic stale']));
      await pending.promise;
      for (let index = 0; index < 4; index += 1) await Promise.resolve();
    });
    expect(await loadTimelineAssetBlob(scope, 'replacement', async () => undefined)).toBe(
      freshBlob,
    );
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
  },
);

it('cancels a linked-audio probe while its blob load is pending', async () => {
  clearTimelineMediaCaches();
  const scope = new TimelineMediaCacheScope();
  const host = document.createElement('div');
  const root = createRoot(host);
  const pending = deferredBlob();
  const staleLoad = vi.fn(() => pending.promise);
  const freshBlob = new Blob(['synthetic linked audio']);
  const freshLoad = vi.fn(async () => freshBlob);
  function Probe({ load }: { readonly load: (assetId: string) => Promise<Blob | undefined> }) {
    useAssetsWithAudio(['linked-audio'], load, scope);
    return null;
  }
  await act(async () => {
    root.render(<Probe load={staleLoad} />);
  });
  expect(staleLoad).toHaveBeenCalledOnce();
  await act(async () => {
    root.render(<Probe load={freshLoad} />);
  });
  expect(freshLoad).toHaveBeenCalledOnce();
  await act(async () => {
    pending.resolve(new Blob(['synthetic stale']));
    await pending.promise;
    for (let index = 0; index < 4; index += 1) await Promise.resolve();
  });
  expect(await loadTimelineAssetBlob(scope, 'linked-audio', async () => undefined)).toBe(freshBlob);
  await act(async () => root.unmount());
});
