// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { TimelineElementMedia } from './TimelineElementVisual.js';
import { useAssetsWithAudio } from './TimelineLinkedAudio.js';
import { clearTimelineMediaCaches, TimelineMediaCacheScope } from './timeline-media-cache.js';

const synthetic = vi.hoisted(() => ({ sources: new WeakMap<Blob, string>() }));
vi.mock('./timeline-media-cache.js', async (original) => ({
  ...(await original<Record<string, unknown>>()),
  decodeTimelineFilmstripFrames: async (blob: Blob, times: readonly number[]) =>
    new Map(times.map((time) => [time, `data:image/png;base64,${synthetic.sources.get(blob)}`])),
  decodeTimelineWaveform: async (blob: Blob) =>
    synthetic.sources.get(blob) === 'YQ==' ? [{ min: -1, max: 1 }] : [],
}));

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT =
  true;

it('refreshes mounted clips and linked-audio detection after same-ID invalidation', async () => {
  clearTimelineMediaCaches();
  const scope = new TimelineMediaCacheScope();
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
  let source = 'YQ==';
  const load = vi.fn(async () => {
    const blob = new Blob(['synthetic']);
    synthetic.sources.set(blob, source);
    return blob;
  });
  const media = { assetId: 'same-asset', sourceInUs: 0, durationUs: 1_000_000 };
  function Probe() {
    const audio = useAssetsWithAudio(['same-asset'], load, scope);
    return <span data-audio={String(audio.get('same-asset'))} />;
  }
  try {
    await act(async () => {
      root.render(
        <>
          <TimelineElementMedia
            cacheScope={scope}
            kind="video"
            widthPx={100}
            pixelsPerSecond={20}
            media={media}
            loadAssetBlob={load}
          />
          <TimelineElementMedia
            cacheScope={scope}
            kind="audio"
            widthPx={100}
            pixelsPerSecond={20}
            media={media}
            loadAssetBlob={load}
          />
          <Probe />
        </>,
      );
    });
    await act(async () => {
      for (const observer of observers)
        observer(
          [{ isIntersecting: true } as IntersectionObserverEntry],
          {} as IntersectionObserver,
        );
    });
    await vi.waitFor(() => {
      expect(host.querySelector('.timeline-clip-cell.has-frame')?.getAttribute('style')).toContain(
        'YQ==',
      );
      expect(host.querySelector('[data-audio]')?.getAttribute('data-audio')).toBe('true');
      expect(host.querySelector('.timeline-clip-wave-bar')).not.toBeNull();
    });
    expect(load).toHaveBeenCalledTimes(1);

    await act(async () => {
      source = 'Yg==';
      scope.invalidateAsset('same-asset');
    });
    await vi.waitFor(() => {
      expect(host.querySelector('.timeline-clip-cell.has-frame')?.getAttribute('style')).toContain(
        'Yg==',
      );
      expect(host.querySelector('[data-audio]')?.getAttribute('data-audio')).toBe('false');
      expect(host.querySelector('.timeline-clip-waveform.is-placeholder')).not.toBeNull();
    });
    expect(load).toHaveBeenCalledTimes(2);
  } finally {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
    clearTimelineMediaCaches();
  }
});

it('does not render or cache a late old blob after a mounted clip changes generation', async () => {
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
  let resolveOld!: (value: Blob) => void;
  const old = new Promise<Blob>((resolve) => {
    resolveOld = resolve;
  });
  const freshBlob = new Blob(['fresh']);
  synthetic.sources.set(freshBlob, 'Yg==');
  const staleBlob = new Blob(['stale']);
  synthetic.sources.set(staleBlob, 'YQ==');
  const load = vi
    .fn()
    .mockImplementationOnce(() => old)
    .mockImplementation(async () => freshBlob);
  const host = document.createElement('div');
  const root = createRoot(host);
  try {
    await act(async () => {
      root.render(
        <TimelineElementMedia
          cacheScope={scope}
          kind="video"
          widthPx={100}
          pixelsPerSecond={20}
          media={{ assetId: 'same-asset', sourceInUs: 0, durationUs: 1_000_000 }}
          loadAssetBlob={load}
        />,
      );
    });
    await act(async () => {
      observer([{ isIntersecting: true } as IntersectionObserverEntry], {} as IntersectionObserver);
    });
    expect(load).toHaveBeenCalledTimes(1);
    await act(async () => {
      scope.invalidateAsset('same-asset');
    });
    await vi.waitFor(() =>
      expect(host.querySelector('.timeline-clip-cell.has-frame')?.getAttribute('style')).toContain(
        'Yg==',
      ),
    );
    await act(async () => {
      resolveOld(staleBlob);
      await old;
    });
    expect(host.querySelector('.timeline-clip-cell.has-frame')?.getAttribute('style')).toContain(
      'Yg==',
    );
    expect(load).toHaveBeenCalledTimes(2);
  } finally {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
    clearTimelineMediaCaches();
  }
});
