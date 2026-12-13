// @vitest-environment jsdom
import { act, StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { StockThumbnail } from './StockThumbnail.js';

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

it('shows loading, loaded, and error states for stock thumbnails', async () => {
  const fetchMock = vi.fn(async () => ({ ok: true, blob: async () => new Blob(['image']) }));
  vi.stubGlobal('fetch', fetchMock);
  vi.stubGlobal(
    'URL',
    Object.assign(URL, { createObjectURL: vi.fn(() => 'blob:preview'), revokeObjectURL: vi.fn() }),
  );
  const container = document.createElement('div');
  const root = createRoot(container);
  try {
    await act(async () => root.render(<StockThumbnail src="first" title="Coffee" />));
    expect(container.textContent).toContain('Loading thumbnail');
    await act(async () => container.querySelector('img')!.dispatchEvent(new Event('load')));
    expect(container.textContent).not.toContain('Loading thumbnail');
    await act(async () =>
      root.render(<StockThumbnail key="next" src="next" fallbackSrc="poster" title="Coffee" />),
    );
    await act(async () => container.querySelector('img')!.dispatchEvent(new Event('error')));
    expect(fetchMock).toHaveBeenLastCalledWith(
      'poster',
      expect.objectContaining({ credentials: 'omit' }),
    );
    expect(container.textContent).toContain('Loading thumbnail');
    await act(async () => container.querySelector('img')!.dispatchEvent(new Event('error')));
    expect(container.textContent).toContain('Thumbnail unavailable');
    expect(container.querySelector('img')).toBeNull();
  } finally {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
  }
});

it('shares one deadline across stalled thumbnail and poster requests', async () => {
  vi.useFakeTimers();
  let posterSignal: AbortSignal | undefined;
  vi.stubGlobal(
    'fetch',
    vi.fn((input: string, init: RequestInit) => {
      if (input === 'thumb')
        return Promise.resolve({ ok: true, blob: async () => new Blob(['image']) });
      posterSignal = init.signal ?? undefined;
      return new Promise(() => {});
    }),
  );
  vi.stubGlobal(
    'URL',
    Object.assign(URL, { createObjectURL: vi.fn(() => 'blob:preview'), revokeObjectURL: vi.fn() }),
  );
  const container = document.createElement('div');
  const root = createRoot(container);
  try {
    await act(async () =>
      root.render(
        <StockThumbnail src="thumb" fallbackSrc="poster" title="Coffee" timeoutMs={1000} />,
      ),
    );
    await act(async () => vi.advanceTimersByTimeAsync(500));
    expect(posterSignal?.aborted).toBe(false);
    await act(async () => vi.advanceTimersByTimeAsync(499));
    expect(container.textContent).toContain('Loading thumbnail');
    await act(async () => vi.advanceTimersByTimeAsync(1));
    expect(container.textContent).toContain('Thumbnail unavailable');
    expect(container.querySelector('img')).toBeNull();
    expect(posterSignal?.aborted).toBe(true);
  } finally {
    await act(async () => root.unmount());
    vi.useRealTimers();
    vi.unstubAllGlobals();
  }
});

it('aborts a stalled poster halfway through the budget and displays a responsive thumbnail', async () => {
  vi.useFakeTimers();
  let posterSignal: AbortSignal | undefined;
  vi.stubGlobal(
    'fetch',
    vi.fn((input: string, init: RequestInit) => {
      if (input === 'poster') {
        posterSignal = init.signal ?? undefined;
        return new Promise(() => {});
      }
      return Promise.resolve({ ok: true, blob: async () => new Blob(['image']) });
    }),
  );
  vi.stubGlobal(
    'URL',
    Object.assign(URL, {
      createObjectURL: vi.fn(() => 'blob:thumbnail'),
      revokeObjectURL: vi.fn(),
    }),
  );
  const container = document.createElement('div');
  const root = createRoot(container);
  try {
    await act(async () =>
      root.render(
        <StockThumbnail src="poster" fallbackSrc="thumbnail" title="Coffee" timeoutMs={1000} />,
      ),
    );
    await act(async () => vi.advanceTimersByTimeAsync(500));
    expect(posterSignal?.aborted).toBe(true);
    expect(container.querySelector('img')?.getAttribute('src')).toBe('blob:thumbnail');
    await act(async () => container.querySelector('img')!.dispatchEvent(new Event('load')));
    await act(async () => vi.advanceTimersByTimeAsync(600));
    expect(container.textContent).not.toContain('Thumbnail unavailable');
  } finally {
    await act(async () => root.unmount());
    vi.useRealTimers();
    vi.unstubAllGlobals();
  }
});

it('waits for viewport admission and limits concurrent fetches', async () => {
  const callbacks: IntersectionObserverCallback[] = [];
  class Observer {
    constructor(callback: IntersectionObserverCallback) {
      callbacks.push(callback);
    }
    observe() {}
    disconnect() {}
  }
  vi.stubGlobal('IntersectionObserver', Observer);
  const fetchMock = vi.fn(() => new Promise(() => {}));
  vi.stubGlobal('fetch', fetchMock);
  const container = document.createElement('div');
  const root = createRoot(container);
  try {
    await act(async () =>
      root.render(
        <>
          {Array.from({ length: 6 }, (_, index) => (
            <StockThumbnail key={index} src={`item-${index}`} title="Coffee" />
          ))}
        </>,
      ),
    );
    expect(fetchMock).not.toHaveBeenCalled();
    await act(async () =>
      callbacks.forEach((callback) =>
        callback(
          [{ isIntersecting: true } as IntersectionObserverEntry],
          {} as IntersectionObserver,
        ),
      ),
    );
    expect(fetchMock).toHaveBeenCalledTimes(4);
    await act(async () =>
      callbacks[0]!(
        [{ isIntersecting: false } as IntersectionObserverEntry],
        {} as IntersectionObserver,
      ),
    );
    expect(fetchMock).toHaveBeenCalledTimes(5);
  } finally {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
  }
});

it('holds a live slot through StrictMode effect replay for every active fetch', async () => {
  vi.stubGlobal('IntersectionObserver', undefined);
  let active = 0;
  let peak = 0;
  const fetchMock = vi.fn(
    (_input: string, init: RequestInit) =>
      new Promise((_resolve, reject) => {
        active++;
        peak = Math.max(peak, active);
        init.signal!.addEventListener(
          'abort',
          () => {
            active--;
            reject(new Error('aborted'));
          },
          { once: true },
        );
      }),
  );
  vi.stubGlobal('fetch', fetchMock);
  const container = document.createElement('div');
  const root = createRoot(container);
  try {
    await act(async () =>
      root.render(
        <StrictMode>
          {Array.from({ length: 8 }, (_, index) => (
            <StockThumbnail key={index} src={`strict-${index}`} title="Coffee" />
          ))}
        </StrictMode>,
      ),
    );
    expect(active).toBe(4);
    expect(peak).toBeLessThanOrEqual(4);
  } finally {
    await act(async () => root.unmount());
    expect(active).toBe(0);
    vi.unstubAllGlobals();
  }
});
