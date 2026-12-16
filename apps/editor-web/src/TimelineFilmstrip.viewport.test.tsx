// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import type { TimeRemapV2 } from '@joy-media/project-schema';
import { TimelineElementMedia } from './TimelineElementVisual.js';
import { clearTimelineMediaCaches, TimelineMediaCacheScope } from './timeline-media-cache.js';
const decoder = vi.hoisted(() => ({ calls: [] as number[][] }));
vi.mock('./timeline-media-cache.js', async (original) => ({
  ...(await original<Record<string, unknown>>()),
  decodeTimelineFilmstripFrames: async (_blob: Blob, times: readonly number[]) => {
    decoder.calls.push([...times]);
    return new Map(times.map((t) => [t, 'data:image/png;base64,AA==']));
  },
}));
(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;
it('requests and places visible later filmstrip tiles and reuses source frames when scrolling back', async () => {
  clearTimelineMediaCaches();
  decoder.calls.length = 0;
  let notify!: IntersectionObserverCallback;
  let left = 0;
  vi.stubGlobal(
    'IntersectionObserver',
    class {
      constructor(callback: IntersectionObserverCallback) {
        notify = callback;
      }
      observe() {}
      disconnect() {}
    },
  );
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
  vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
    if (this.classList.contains('timeline-clip-filmstrip')) return rect(left, 35_964);
    if (this.classList.contains('viewport')) return rect(0, 800);
    return rect(0, 800);
  });
  const host = document.createElement('div');
  host.className = 'viewport';
  host.style.overflowX = 'auto';
  document.body.appendChild(host);
  const root = createRoot(host);
  const scope = new TimelineMediaCacheScope();
  try {
    await act(async () =>
      root.render(
        <TimelineElementMedia
          kind="video"
          widthPx={36_000}
          pixelsPerSecond={60}
          media={{ assetId: 'v', sourceInUs: 1_000_000, durationUs: 600_000_000 }}
          cacheScope={scope}
          loadAssetBlob={async () => new Blob(['video'])}
        />,
      ),
    );
    await act(async () => {
      notify([{ isIntersecting: true } as IntersectionObserverEntry], {} as IntersectionObserver);
      await new Promise((r) => setTimeout(r, 20));
    });
    await vi.waitFor(() =>
      expect(host.querySelectorAll('.timeline-clip-cell.has-frame').length).toBeGreaterThan(20),
    );
    expect(decoder.calls.every((call) => call.length <= 192)).toBe(true);
    const before = decoder.calls.length;
    left = -20_000;
    await act(async () => {
      window.dispatchEvent(new Event('scroll'));
      await new Promise((r) => setTimeout(r, 20));
    });
    await vi.waitFor(() => expect(decoder.calls.length).toBeGreaterThan(before));
    const first = host.querySelector<HTMLElement>('.timeline-clip-cell')!;
    expect(parseFloat(first.style.left)).toBeGreaterThan(19_000);
    expect(Number(first.dataset.sourceTimeUs)).toBeGreaterThan(300_000_000);
    expect(host.querySelectorAll('.timeline-clip-cell.has-frame').length).toBeGreaterThan(20);
    const after = decoder.calls.length;
    left = 0;
    await act(async () => {
      window.dispatchEvent(new Event('scroll'));
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(decoder.calls.length).toBe(after);
    expect(parseFloat(host.querySelector<HTMLElement>('.timeline-clip-cell')!.style.left)).toBe(0);
  } finally {
    await act(async () => root.unmount());
    host.remove();
    clearTimelineMediaCaches();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  }
});

it('invalidates filmstrip placement on curve-only edits while reusing cached source frames and retiring on replacement', async () => {
  clearTimelineMediaCaches();
  decoder.calls.length = 0;
  let notify!: IntersectionObserverCallback;
  vi.stubGlobal(
    'IntersectionObserver',
    class {
      constructor(callback: IntersectionObserverCallback) {
        notify = callback;
      }
      observe() {}
      disconnect() {}
    },
  );
  const rect = (width: number) => ({
    x: 0,
    y: 0,
    left: 0,
    right: width,
    top: 0,
    bottom: 40,
    width,
    height: 40,
    toJSON: () => ({}),
  });
  vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(() => rect(240));
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  const scope = new TimelineMediaCacheScope();
  const load = vi.fn(async () => new Blob(['video']));
  try {
    const baseRemap: TimeRemapV2 = {
      version: 2,
      direction: 'forward',
      keyframes: [
        { timeUs: 0, sourceTimeUs: 0, interpolation: 'linear' },
        { timeUs: 4_000_000, sourceTimeUs: 4_000_000, interpolation: 'linear' },
      ],
    };
    const render = (timeRemap: TimeRemapV2) =>
      root.render(
        <TimelineElementMedia
          kind="video"
          widthPx={240}
          pixelsPerSecond={60}
          media={{
            assetId: 'curve-vid',
            sourceInUs: 0,
            durationUs: 4_000_000,
            sourceDurationUs: 8_000_000,
            timeRemap,
          }}
          cacheScope={scope}
          loadAssetBlob={load}
        />,
      );
    await act(async () => render(baseRemap));
    await act(async () => {
      notify([{ isIntersecting: true } as IntersectionObserverEntry], {} as IntersectionObserver);
      await new Promise((r) => setTimeout(r, 20));
    });
    const firstTimes = [...host.querySelectorAll<HTMLElement>('.timeline-clip-cell')].map((el) =>
      Number(el.dataset.sourceTimeUs),
    );
    expect(firstTimes.length).toBeGreaterThan(2);
    expect(load).toHaveBeenCalledOnce();
    const callsAfterFirst = decoder.calls.length;

    // Curve-only edit: change to reverse hold/jump on the same asset/generation.
    const editedRemap = {
      version: 2 as const,
      direction: 'forward' as const,
      keyframes: [
        { timeUs: 0, sourceTimeUs: 1_000_000, interpolation: 'hold' as const },
        { timeUs: 2_000_000, sourceTimeUs: 5_000_000, interpolation: 'linear' as const },
        { timeUs: 4_000_000, sourceTimeUs: 7_000_000, interpolation: 'linear' as const },
      ],
    };
    await act(async () => {
      render(editedRemap);
      await new Promise((r) => setTimeout(r, 20));
    });
    const secondTimes = [...host.querySelectorAll<HTMLElement>('.timeline-clip-cell')].map((el) =>
      Number(el.dataset.sourceTimeUs),
    );
    expect(secondTimes).not.toEqual(firstTimes);
    expect(secondTimes[0]).toBe(1_000_000);
    // Raw blob is NOT reloaded on a curve-only change.
    expect(load).toHaveBeenCalledOnce();
    const callsAfterEdit = decoder.calls.length;
    expect(callsAfterEdit).toBeGreaterThan(callsAfterFirst);

    // Reverting to the original curve reuses the cached source frames with ZERO new decode calls!
    await act(async () => {
      render(baseRemap);
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(decoder.calls.length).toBe(callsAfterEdit);
    expect(load).toHaveBeenCalledOnce();

    // Asset replacement invalidates generation and reloads/re-decodes cleanly.
    await act(async () => {
      scope.invalidateAsset('curve-vid');
      await new Promise((r) => setTimeout(r, 20));
    });
    await vi.waitFor(() => expect(load).toHaveBeenCalledTimes(2));
    expect(decoder.calls.length).toBeGreaterThan(callsAfterEdit);
  } finally {
    await act(async () => root.unmount());
    host.remove();
    clearTimelineMediaCaches();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  }
});

it('5B-02: renders aspect-aware clip-space tiles with VFR PTS and rotation/crop/stream cache identity', async () => {
  clearTimelineMediaCaches();
  decoder.calls.length = 0;
  let notify!: IntersectionObserverCallback;
  vi.stubGlobal(
    'IntersectionObserver',
    class {
      constructor(callback: IntersectionObserverCallback) {
        notify = callback;
      }
      observe() {}
      disconnect() {}
    },
  );
  const rect = (width: number) => ({
    x: 0,
    y: 0,
    left: 0,
    right: width,
    top: 0,
    bottom: 36,
    width,
    height: 36,
    toJSON: () => ({}),
  });
  vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(() => rect(150));
  const host = document.createElement('div');
  host.className = 'viewport';
  host.style.overflowX = 'auto';
  document.body.appendChild(host);
  const root = createRoot(host);
  const scope = new TimelineMediaCacheScope();

  try {
    await act(async () =>
      root.render(
        <TimelineElementMedia
          kind="video"
          widthPx={150}
          pixelsPerSecond={30}
          media={{
            assetId: 'vfr-asset',
            sourceInUs: 0,
            durationUs: 5_000_000,
            filmstripSource: {
              identity: {
                sha256: 'cc'.repeat(32),
                bytes: 512_000,
                streamIndex: 2,
                width: 1920,
                height: 1080,
                rotation: 0,
                crop: { x: 0, y: 0, width: 1920, height: 1080 },
                durationUs: 10_000_000,
              },
              verifiedPts: [0, 33_334, 800_000, 1_900_000, 3_100_000, 4_200_000, 4_950_000],
              tileHeightPx: 36,
              overscan: 0,
            },
          }}
          cacheScope={scope}
          loadAssetBlob={async () => new Blob(['vfr-video'])}
        />,
      ),
    );
    await act(async () => {
      notify([{ isIntersecting: true } as IntersectionObserverEntry], {} as IntersectionObserver);
      await new Promise((r) => setTimeout(r, 20));
    });
    const cells = [...host.querySelectorAll<HTMLElement>('.timeline-clip-cell')];
    // 36 * 16/9 = 64px per tile -> 150px fits 3 tiles (64, 64, 22 clipped last tile).
    expect(cells).toHaveLength(3);
    expect(parseFloat(cells[0]!.style.left)).toBeCloseTo(0);
    expect(parseFloat(cells[0]!.style.width)).toBeCloseTo(64);
    expect(parseFloat(cells[2]!.style.left)).toBeCloseTo(128);
    expect(parseFloat(cells[2]!.style.width)).toBeCloseTo(22);
    expect(cells.every((cell) => cell.dataset.ptsUs !== undefined)).toBe(true);
    expect(cells.every((cell) => cell.dataset.cacheKey?.includes('2'))).toBe(true);
  } finally {
    await act(async () => root.unmount());
    host.remove();
    clearTimelineMediaCaches();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  }
});
