// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { TimelineElementMedia } from './TimelineElementVisual.js';
import { clearTimelineMediaCaches, TimelineMediaCacheScope } from './timeline-media-cache.js';
import type { TimelineElementMediaSource } from './timeline-media.js';

const fineEvidence = vi.hoisted(() => ({ decode: vi.fn() }));
vi.mock('./timeline-fine-waveform.js', () => ({ decodeTimelineFineWaveform: fineEvidence.decode }));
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

it('renders a dense visible region and moves the source window as a long clip scrolls', async () => {
  waveformEvidence.duration = 600_000_000;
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
  let left = -3000;
  const rect = (x: number, width: number) => ({
    x,
    y: 0,
    left: x,
    right: x + width,
    top: 0,
    bottom: 40,
    width,
    height: 40,
    toJSON: () => ({}),
  });
  const original = Element.prototype.getBoundingClientRect;
  vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
    if (this.classList.contains('timeline-clip-waveform')) return rect(left, 36_000);
    if (this.classList.contains('test-timeline-viewport')) return rect(0, 800);
    return original.call(this);
  });
  const viewport = document.createElement('div');
  viewport.className = 'test-timeline-viewport';
  viewport.style.overflowX = 'auto';
  document.body.appendChild(viewport);
  const root = createRoot(viewport);
  try {
    await act(async () =>
      root.render(
        <TimelineElementMedia
          kind="audio"
          widthPx={36_000}
          pixelsPerSecond={60}
          media={{ assetId: 'long', sourceInUs: 0, durationUs: 600_000_000 }}
          loadAssetBlob={async () => new Blob(['synthetic'])}
        />,
      ),
    );
    await act(async () =>
      observer([{ isIntersecting: true } as IntersectionObserverEntry], {} as IntersectionObserver),
    );
    await vi.waitFor(() =>
      expect(viewport.querySelectorAll('.timeline-clip-wave-bar').length).toBeGreaterThan(250),
    );
    const strip = () => viewport.querySelector<HTMLElement>('.timeline-clip-waveform-window')!;
    const heights = () =>
      [...viewport.querySelectorAll<HTMLElement>('.timeline-clip-wave-bar')].map(
        (e) => e.style.height,
      );
    expect(parseFloat(strip().style.left)).toBeCloseTo((2900 / 36000) * 100);
    expect(parseFloat(strip().style.width)).toBeCloseTo((1000 / 36000) * 100);
    const first = heights();
    left = -27_000;
    await act(async () => window.dispatchEvent(new Event('scroll')));
    expect(parseFloat(strip().style.left)).toBeCloseTo((26900 / 36000) * 100);
    expect(heights()).not.toEqual(first);
  } finally {
    await act(async () => root.unmount());
    viewport.remove();
    clearTimelineMediaCaches();
    waveformEvidence.duration = 12;
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  }
});

it('renders separated bars for a 144px six-second clip', async () => {
  waveformEvidence.duration = 6_000_000;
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
  try {
    await act(async () =>
      root.render(
        <TimelineElementMedia
          kind="audio"
          widthPx={144}
          pixelsPerSecond={24}
          media={{ assetId: 'short-density', sourceInUs: 0, durationUs: 6_000_000 }}
          loadAssetBlob={async () => new Blob(['synthetic'])}
        />,
      ),
    );
    await act(async () =>
      observer([{ isIntersecting: true } as IntersectionObserverEntry], {} as IntersectionObserver),
    );
    await vi.waitFor(() =>
      expect(host.querySelectorAll('.timeline-clip-wave-bar').length).toBe(41),
    );
    expect(host.querySelector<HTMLElement>('.timeline-clip-waveform-window')?.style.gap).toBe(
      '1px',
    );
  } finally {
    await act(async () => root.unmount());
    clearTimelineMediaCaches();
    waveformEvidence.duration = 12;
    vi.unstubAllGlobals();
  }
});

it('retires the old fine window on a same-asset placement change', async () => {
  waveformEvidence.duration = 120_000_000;
  const pending: {
    signal: AbortSignal;
    finish: (value: readonly { min: number; max: number }[]) => void;
  }[] = [];
  fineEvidence.decode.mockImplementation(
    (_blob, _clip, _interval, _count, signal: AbortSignal) =>
      new Promise((resolve) => pending.push({ signal, finish: resolve })),
  );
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
  const scope = new TimelineMediaCacheScope();
  const load = async () => new Blob(['source']);
  const render = (sourceInUs: number) =>
    root.render(
      <TimelineElementMedia
        kind="audio"
        widthPx={144}
        pixelsPerSecond={144}
        media={{ assetId: 'stale-fine', sourceInUs, durationUs: 10_000_000 }}
        cacheScope={scope}
        loadAssetBlob={load}
      />,
    );
  try {
    await act(async () => render(1_000_000));
    await act(async () =>
      observer([{ isIntersecting: true } as IntersectionObserverEntry], {} as IntersectionObserver),
    );
    await vi.waitFor(() => expect(pending).toHaveLength(1));
    await act(async () => render(2_000_000));
    expect(pending[0]!.signal.aborted).toBe(true);
    await vi.waitFor(() => expect(pending).toHaveLength(2));
    await act(async () => pending[0]!.finish(Array(96).fill({ min: -0.95, max: 0.95 })));
    expect(
      [...host.querySelectorAll<HTMLElement>('.timeline-clip-wave-bar')].some(
        (x) => x.style.height === '95%',
      ),
    ).toBe(false);
    await act(async () => pending[1]!.finish(Array(96).fill({ min: -0.25, max: 0.25 })));
    await vi.waitFor(() =>
      expect(host.querySelector<HTMLElement>('.timeline-clip-wave-bar')?.style.height).toBe('25%'),
    );
  } finally {
    await act(async () => root.unmount());
    clearTimelineMediaCaches();
    waveformEvidence.duration = 12;
    fineEvidence.decode.mockReset();
    vi.unstubAllGlobals();
  }
});

it('re-projects waveform bars synchronously on curve-only edits without re-decoding reusable raw source peaks', async () => {
  waveformEvidence.duration = 12;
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
  const load = vi.fn(async () => new Blob(['synthetic raw audio']));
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
  try {
    await act(async () =>
      render({
        assetId: 'curve-reuse',
        sourceInUs: 0,
        durationUs: 8,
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
    await act(async () => {
      observer([{ isIntersecting: true } as IntersectionObserverEntry], {} as IntersectionObserver);
    });
    await vi.waitFor(() => {
      expect(painted()).toEqual(['10%', '20%', '30%', '0px', '0px', '40%', '50%', '60%']);
    });
    expect(load).toHaveBeenCalledOnce();
    expect(waveformEvidence.decoded).toBe(1);

    // Curve-only edit to reverse remap on the same asset/generation: placement updates immediately with ZERO re-decode.
    await act(async () =>
      render({
        assetId: 'curve-reuse',
        sourceInUs: 0,
        durationUs: 8,
        timeRemap: {
          version: 2,
          direction: 'reverse',
          keyframes: [
            { timeUs: 0, sourceTimeUs: 9, interpolation: 'linear' },
            { timeUs: 2, sourceTimeUs: 7, interpolation: 'hold' },
            { timeUs: 4, sourceTimeUs: 2, interpolation: 'linear' },
            { timeUs: 8, sourceTimeUs: 0, interpolation: 'linear' },
          ],
        },
      }),
    );
    expect(painted()).not.toEqual(['10%', '20%', '30%', '0px', '0px', '40%', '50%', '60%']);
    expect(load).toHaveBeenCalledOnce();
    expect(waveformEvidence.decoded).toBe(1);
  } finally {
    await act(async () => root.unmount());
    clearTimelineMediaCaches();
    waveformEvidence.duration = 12;
    vi.unstubAllGlobals();
  }
});
