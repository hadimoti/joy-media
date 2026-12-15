// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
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
