// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { TimelineElementMedia } from './TimelineElementVisual.js';
import { clearTimelineMediaCaches, TimelineMediaCacheScope } from './timeline-media-cache.js';
import type { TimelineElementMediaSource } from './timeline-media.js';

const waveformEvidence = vi.hoisted(() => ({ duration: 12 as number | undefined, decoded: 0 }));
vi.mock('./timeline-media-cache.js', async (original) => ({
  ...(await original<Record<string, unknown>>()),
  decodeTimelineWaveform: async () => {
    waveformEvidence.decoded++;
    return [0.1, 0.2, 0.3, 1, 1, 1, 1, 0.4, 0.5, 0.6, 1, 1].map((amplitude) => ({
      min: -amplitude,
      max: amplitude,
    }));
  },
  getWaveformSourceDurationUs: () => waveformEvidence.duration,
}));

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

it('paints from the curve after a same-asset edit and does not read media for a freeze', async () => {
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
  const scope = new TimelineMediaCacheScope();
  const host = document.createElement('div');
  const root = createRoot(host);
  const load = vi.fn(async () => new Blob(['synthetic source']));
  const render = (media: TimelineElementMediaSource) =>
    root.render(
      <TimelineElementMedia
        cacheScope={scope}
        kind="audio"
        widthPx={30}
        pixelsPerSecond={20}
        media={media}
        loadAssetBlob={load}
      />,
    );
  const painted = () =>
    Array.from(
      host.querySelectorAll<HTMLElement>('.timeline-clip-wave-bar'),
      (bar) => bar.style.height,
    );
  const media = { assetId: 'original', sourceInUs: 0, durationUs: 8 };
  try {
    await act(async () => render({ ...media, playbackRate: 0 }));
    await act(async () => {
      observer([{ isIntersecting: true } as IntersectionObserverEntry], {} as IntersectionObserver);
    });
    expect(painted()).toEqual(Array(8).fill('0%'));
    expect(load).not.toHaveBeenCalled();

    await act(async () =>
      render({
        ...media,
        timeRemap: {
          version: 2,
          direction: 'forward',
          keyframes: [
            { timeUs: 0, sourceTimeUs: 0, interpolation: 'linear' },
            { timeUs: 2, sourceTimeUs: 2, interpolation: 'hold' },
            { timeUs: 4, sourceTimeUs: 6, interpolation: 'linear' },
            { timeUs: 8, sourceTimeUs: 10, interpolation: 'linear' },
          ],
        },
      }),
    );
    await vi.waitFor(() => {
      expect(painted()).toEqual(['10%', '20%', '30%', '0px', '0px', '40%', '50%', '60%']);
      expect(load).toHaveBeenCalledOnce();
    });
  } finally {
    await act(async () => root.unmount());
    clearTimelineMediaCaches();
    vi.unstubAllGlobals();
  }
});

it('shows a placeholder when decoded media has no measured source duration', async () => {
  waveformEvidence.duration = undefined;
  waveformEvidence.decoded = 0;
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
  const scope = new TimelineMediaCacheScope();
  const host = document.createElement('div');
  const root = createRoot(host);
  try {
    await act(async () => {
      root.render(
        <TimelineElementMedia
          cacheScope={scope}
          kind="audio"
          widthPx={30}
          pixelsPerSecond={20}
          media={{ assetId: 'duration-unknown', sourceInUs: 1_000_000, durationUs: 500_000 }}
          loadAssetBlob={async () => new Blob(['synthetic'])}
        />,
      );
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    await act(async () => {
      observer([{ isIntersecting: true } as IntersectionObserverEntry], {} as IntersectionObserver);
    });
    await vi.waitFor(() => expect(waveformEvidence.decoded).toBe(1));
    expect(host.querySelector('.timeline-clip-waveform.is-placeholder')).not.toBeNull();
    expect(host.querySelectorAll('.timeline-clip-wave-bar')).toHaveLength(0);
  } finally {
    await act(async () => root.unmount());
    clearTimelineMediaCaches();
    waveformEvidence.duration = 12;
    vi.unstubAllGlobals();
  }
});
