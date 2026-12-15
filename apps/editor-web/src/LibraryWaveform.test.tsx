// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { it, expect, vi } from 'vitest';
const api = vi.hoisted(() => ({ request: vi.fn(), derive: vi.fn() }));
vi.mock('./desktop-client.js', () => ({
  requestDesktopWaveformPeaks: api.request,
}));
vi.mock('@joy-media/audio-core', () => ({
  derivePackedWaveformCardPreview: api.derive,
}));
import { LibraryWaveform } from './LibraryWaveform.js';
(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;
it('starts only when visible, releases old generation and never paints a late result', async () => {
  let notify!: (entries: { isIntersecting: boolean }[]) => void;
  const disconnect = vi.fn();
  class Observer {
    constructor(callback: typeof notify) {
      notify = callback;
    }
    observe() {}
    disconnect = disconnect;
  }
  vi.stubGlobal('IntersectionObserver', Observer);
  const canvas: { getContext(type: '2d'): CanvasRenderingContext2D | null } =
    HTMLCanvasElement.prototype;
  vi.spyOn(canvas, 'getContext').mockReturnValue({
    setTransform: vi.fn(),
    clearRect: vi.fn(),
    fillRect: vi.fn(),
    fillText: vi.fn(),
    createLinearGradient: () => ({ addColorStop: vi.fn() }),
  } as unknown as CanvasRenderingContext2D);
  let finish!: (value: unknown) => void;
  api.request
    .mockImplementationOnce(() => new Promise((r) => (finish = r)))
    .mockResolvedValueOnce({ kind: 'unsupported' });
  api.derive.mockReturnValue([[{ min: -1, max: 1 }]]);
  const node = document.createElement('div');
  document.body.append(node);
  const root = createRoot(node);
  try {
    await act(async () =>
      root.render(<LibraryWaveform libraryWitness="w1" assetId="a" playing={false} />),
    );
    expect(api.request).not.toHaveBeenCalled();
    await act(async () => {
      notify([{ isIntersecting: true }]);
      await Promise.resolve();
    });
    expect(api.request).toHaveBeenCalledOnce();
    await act(async () =>
      root.render(<LibraryWaveform libraryWitness="w2" assetId="a" playing={false} />),
    );
    await act(async () => {
      finish({ kind: 'ready', bytes: new Uint8Array(), identity: {} });
      notify([{ isIntersecting: true }]);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(api.derive).not.toHaveBeenCalled();
    expect(api.request).toHaveBeenCalledTimes(2);
  } finally {
    await act(async () => root.unmount());
    node.remove();
    expect(disconnect).toHaveBeenCalled();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  }
});
it.each(['missing', 'unsupported', 'stale', 'busy', 'unavailable', 'invalid'] as const)(
  'reports %s distinctly without drawing invented bars',
  async (kind) => {
    api.request.mockReset().mockResolvedValue({ kind });
    api.derive.mockReset();
    vi.stubGlobal('IntersectionObserver', undefined);
    const fillRect = vi.fn();
    const canvas: { getContext(type: '2d'): CanvasRenderingContext2D | null } =
      HTMLCanvasElement.prototype;
    vi.spyOn(canvas, 'getContext').mockReturnValue({
      setTransform: vi.fn(),
      clearRect: vi.fn(),
      fillRect,
      fillText: vi.fn(),
      createLinearGradient: () => ({ addColorStop: vi.fn() }),
    } as unknown as CanvasRenderingContext2D);
    const node = document.createElement('div');
    document.body.append(node);
    const root = createRoot(node);
    try {
      await act(async () => {
        root.render(
          <LibraryWaveform libraryWitness={'states-' + kind} assetId="a" playing={false} />,
        );
        await new Promise((r) => setTimeout(r, 0));
      });
      expect(node.querySelector('canvas')?.dataset.waveformState).toBe(kind);
      expect(node.querySelector('canvas')?.getAttribute('aria-label')).not.toBe('Audio waveform');
      expect(api.derive).not.toHaveBeenCalled();
    } finally {
      await act(async () => root.unmount());
      node.remove();
      vi.restoreAllMocks();
      vi.unstubAllGlobals();
    }
  },
);
it('distinguishes measured silence from nonzero waveform', async () => {
  vi.stubGlobal('IntersectionObserver', undefined);
  const canvas: { getContext(type: '2d'): CanvasRenderingContext2D | null } =
    HTMLCanvasElement.prototype;
  vi.spyOn(canvas, 'getContext').mockReturnValue({
    setTransform: vi.fn(),
    clearRect: vi.fn(),
    fillRect: vi.fn(),
    fillText: vi.fn(),
    createLinearGradient: () => ({ addColorStop: vi.fn() }),
  } as unknown as CanvasRenderingContext2D);
  const hash = 'ab'.repeat(32);
  api.request.mockReset().mockResolvedValue({
    kind: 'ready',
    identity: { sha256: hash },
    bytes: new Uint8Array(),
  });
  api.derive.mockReturnValue([[{ min: 0, max: 0 }]]);
  const node = document.createElement('div');
  document.body.append(node);
  const root = createRoot(node);
  try {
    await act(async () => {
      root.render(
        <LibraryWaveform libraryWitness="silence" assetId={'joylib-' + hash} playing={false} />,
      );
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(node.querySelector('canvas')?.dataset.waveformState).toBe('silent');
    expect(node.querySelector('canvas')?.getAttribute('aria-label')).toBe('Silent audio waveform');
  } finally {
    await act(async () => root.unmount());
    node.remove();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  }
});
