// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { it, expect, vi } from 'vitest';
const api = vi.hoisted(() => ({ request: vi.fn(), derive: vi.fn(), decode: vi.fn() }));
vi.mock('./timeline-media-cache.js', () => ({ decodeSourcePeaks: api.decode }));
vi.mock('./desktop-client.js', () => ({
  requestDesktopWaveformPeaks: api.request,
}));
vi.mock('@joy-media/audio-core', () => ({
  openPackedWaveformPeaks: () => ({
    cardPreview: api.derive,
    identity: { sampleCount: 16000, sampleRate: 8000 },
  }),
}));
import { LibraryWaveform, ProjectWaveform } from './LibraryWaveform.js';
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
  let oldSignal!: AbortSignal;
  api.request
    .mockImplementationOnce((_source, signal) => {
      oldSignal = signal;
      return new Promise((r) => (finish = r));
    })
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
    expect(oldSignal.aborted).toBe(true);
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
it.each(['missing', 'unsupported', 'stale', 'unavailable', 'invalid'] as const)(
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
    save: vi.fn(),
    restore: vi.fn(),
    beginPath: vi.fn(),
    rect: vi.fn(),
    clip: vi.fn(),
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
    expect(node.querySelector('canvas')?.classList.contains('waveform-preview-canvas')).toBe(true);
    expect(node.querySelector('canvas')?.getAttribute('aria-label')).toBe('Silent audio waveform');
  } finally {
    await act(async () => root.unmount());
    node.remove();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  }
});

it('decodes verified originals for browser and unsupported assets, never for a stale source', async () => {
  vi.stubGlobal('IntersectionObserver', undefined);
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
  const node = document.createElement('div');
  document.body.append(node);
  const root = createRoot(node);
  const blob = new Blob(['audio']);
  const readOriginal = vi.fn().mockResolvedValue(blob);
  const original = { key: 'verified', owner: Symbol(), resolve: vi.fn(), readOriginal };
  api.decode.mockResolvedValue([[{ min: -0.5, max: 0.75 }]]);
  api.request
    .mockReset()
    .mockResolvedValueOnce({ kind: 'unsupported' })
    .mockResolvedValueOnce({ kind: 'stale' });
  try {
    for (const libraryWitness of [undefined, 'compressed', 'changed']) {
      await act(async () =>
        root.render(
          <LibraryWaveform
            libraryWitness={libraryWitness}
            assetId="a"
            playing={false}
            original={original}
          />,
        ),
      );
      expect(node.querySelector('canvas')?.dataset.waveformState).toBe(
        libraryWitness === 'changed' ? 'stale' : 'ready',
      );
    }
    expect(api.request).toHaveBeenCalledTimes(2);
    expect(readOriginal).toHaveBeenCalledTimes(2);
    expect(api.decode).toHaveBeenCalledTimes(2);
    expect(api.decode).toHaveBeenCalledWith(blob, true, expect.any(AbortSignal));
  } finally {
    await act(async () => root.unmount());
    node.remove();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  }
});

it('scopes project requests by revision and ignores a late prior result', async () => {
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
  let oldResolve!: (value: unknown) => void;
  api.request
    .mockReset()
    .mockImplementationOnce(() => new Promise((r) => (oldResolve = r)))
    .mockResolvedValueOnce({ kind: 'missing' });
  api.derive.mockReset();
  const node = document.createElement('div');
  document.body.append(node);
  const root = createRoot(node);
  try {
    await act(async () => {
      root.render(
        <ProjectWaveform
          expectedHash={'ab'.repeat(32)}
          projectId="project"
          projectAssetId="asset"
          revision="rev1"
          playing={false}
        />,
      );
      await Promise.resolve();
    });
    expect(api.request.mock.calls[0]![0]).toEqual({
      kind: 'project',
      projectId: 'project',
      projectAssetId: 'asset',
      revision: 'rev1',
    });
    await act(async () => {
      root.render(
        <ProjectWaveform
          expectedHash={'ab'.repeat(32)}
          projectId="project"
          projectAssetId="asset"
          revision="rev2"
          playing={false}
        />,
      );
      await Promise.resolve();
      await Promise.resolve();
    });
    await act(async () => {
      oldResolve({
        kind: 'ready',
        identity: { sha256: 'ab'.repeat(32) },
        bytes: new Uint8Array(),
      });
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(api.request.mock.calls[1]![0]).toEqual({
      kind: 'project',
      projectId: 'project',
      projectAssetId: 'asset',
      revision: 'rev2',
    });
    expect(api.derive).not.toHaveBeenCalled();
    expect(node.querySelector('canvas')?.dataset.waveformState).toBe('missing');
  } finally {
    await act(async () => root.unmount());
    node.remove();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  }
});
it('retires offscreen requests, ignores late work and starts fresh on re-entry', async () => {
  let notify!: (entries: { isIntersecting: boolean }[]) => void;
  class Observer {
    constructor(callback: typeof notify) {
      notify = callback;
    }
    observe() {}
    disconnect() {}
  }
  vi.stubGlobal('IntersectionObserver', Observer);
  const canvas: { getContext(type: '2d'): CanvasRenderingContext2D | null } =
    HTMLCanvasElement.prototype;
  vi.spyOn(canvas, 'getContext').mockReturnValue({
    setTransform: vi.fn(),
    clearRect: vi.fn(),
    fillRect: vi.fn(),
    fillText: vi.fn(),
    save: vi.fn(),
    restore: vi.fn(),
    beginPath: vi.fn(),
    rect: vi.fn(),
    clip: vi.fn(),
  } as unknown as CanvasRenderingContext2D);
  let oldResolve!: (value: unknown) => void;
  let oldSignal: AbortSignal | undefined;
  api.request
    .mockReset()
    .mockImplementationOnce((_source, signal) => {
      oldSignal = signal;
      return new Promise((r) => (oldResolve = r));
    })
    .mockResolvedValueOnce({ kind: 'missing' });
  api.derive.mockReset();
  const node = document.createElement('div');
  document.body.append(node);
  const root = createRoot(node);
  try {
    await act(async () =>
      root.render(<LibraryWaveform libraryWitness="visibility-one" assetId="a" playing={false} />),
    );
    await act(async () => {
      notify([{ isIntersecting: true }]);
      await Promise.resolve();
    });
    await act(async () => {
      notify([{ isIntersecting: true }, { isIntersecting: false }]);
    });
    expect(oldSignal?.aborted).toBe(true);
    await act(async () => {
      notify([{ isIntersecting: true }]);
      await Promise.resolve();
      await Promise.resolve();
    });
    await act(async () => {
      oldResolve({
        kind: 'ready',
        identity: { sha256: 'aa'.repeat(32) },
        bytes: new Uint8Array(),
      });
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(api.request).toHaveBeenCalledTimes(2);
    expect(api.derive).not.toHaveBeenCalled();
    expect(node.querySelector('canvas')?.dataset.waveformState).toBe('missing');
  } finally {
    await act(async () => root.unmount());
    node.remove();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  }
});
it('shares pending work and cached peaks for visible same-source consumers', async () => {
  const callbacks: ((entries: { isIntersecting: boolean }[]) => void)[] = [];
  class Observer {
    constructor(callback: (entries: { isIntersecting: boolean }[]) => void) {
      callbacks.push(callback);
    }
    observe() {}
    disconnect() {}
  }
  vi.stubGlobal('IntersectionObserver', Observer);
  const canvas: { getContext(type: '2d'): CanvasRenderingContext2D | null } =
    HTMLCanvasElement.prototype;
  vi.spyOn(canvas, 'getContext').mockReturnValue({
    setTransform: vi.fn(),
    clearRect: vi.fn(),
    fillRect: vi.fn(),
    fillText: vi.fn(),
    save: vi.fn(),
    restore: vi.fn(),
    beginPath: vi.fn(),
    rect: vi.fn(),
    clip: vi.fn(),
  } as unknown as CanvasRenderingContext2D);
  const hash = 'ab'.repeat(32);
  let finish!: (value: unknown) => void;
  api.request.mockReset().mockImplementation(() => new Promise((r) => (finish = r)));
  api.derive.mockReset().mockReturnValue([[{ min: -1, max: 1 }]]);
  const node = document.createElement('div');
  document.body.append(node);
  const root = createRoot(node);
  try {
    await act(async () =>
      root.render(
        <>
          <LibraryWaveform
            libraryWitness="shared-root"
            assetId={'joylib-' + hash}
            playing={false}
          />
          <LibraryWaveform
            libraryWitness="shared-root"
            assetId={'joylib-' + hash}
            playing={false}
          />
        </>,
      ),
    );
    await act(async () => {
      callbacks[0]!([{ isIntersecting: true }]);
      callbacks[1]!([{ isIntersecting: true }]);
      await Promise.resolve();
    });
    expect(api.request).toHaveBeenCalledTimes(1);
    await act(async () => {
      finish({
        kind: 'ready',
        identity: { sha256: hash },
        bytes: new Uint8Array(),
      });
      await new Promise((r) => setTimeout(r, 0));
    });
    expect([...node.querySelectorAll('canvas')].map((c) => c.dataset.waveformState)).toEqual([
      'ready',
      'ready',
    ]);
    await act(async () => {
      callbacks[0]!([{ isIntersecting: false }]);
      callbacks[0]!([{ isIntersecting: true }]);
    });
    expect(api.request).toHaveBeenCalledTimes(1);
    expect(node.querySelector('canvas')?.dataset.waveformState).toBe('ready');
  } finally {
    await act(async () => root.unmount());
    node.remove();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  }
});

it('reallocates the canvas on resolution changes without a resize and removes listeners', async () => {
  const ratio = Object.getOwnPropertyDescriptor(window, 'devicePixelRatio');
  const media: (EventTarget & {
    add: ReturnType<typeof vi.spyOn>;
    remove: ReturnType<typeof vi.spyOn>;
  })[] = [];
  const matchMedia = vi.fn(() => {
    const target = new EventTarget();
    const add = vi.spyOn(target, 'addEventListener');
    const remove = vi.spyOn(target, 'removeEventListener');
    media.push(Object.assign(target, { add, remove }));
    return target as unknown as MediaQueryList;
  });
  vi.stubGlobal('matchMedia', matchMedia);
  vi.stubGlobal('ResizeObserver', undefined);
  vi.stubGlobal('IntersectionObserver', undefined);
  Object.defineProperty(window, 'devicePixelRatio', { configurable: true, value: 1 });
  const ctx = { setTransform: vi.fn(), clearRect: vi.fn(), fillText: vi.fn() };
  const prototype: { getContext(type: '2d'): CanvasRenderingContext2D | null } =
    HTMLCanvasElement.prototype;
  vi.spyOn(prototype, 'getContext').mockReturnValue(ctx as unknown as CanvasRenderingContext2D);
  vi.spyOn(HTMLCanvasElement.prototype, 'getBoundingClientRect').mockReturnValue({
    width: 120,
    height: 40,
    x: 0,
    y: 0,
    top: 0,
    left: 0,
    right: 120,
    bottom: 40,
    toJSON: () => ({}),
  });
  api.request.mockReset().mockResolvedValue({ kind: 'missing' });
  const node = document.createElement('div');
  document.body.append(node);
  const root = createRoot(node);
  let unmounted = false;
  try {
    await act(async () => {
      root.render(<LibraryWaveform libraryWitness="resolution" assetId="a" playing={false} />);
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    const canvas = node.querySelector('canvas')!;
    expect([canvas.width, canvas.height]).toEqual([120, 40]);
    const current = media.at(-1)!;
    expect(current).toBeDefined();
    Object.defineProperty(window, 'devicePixelRatio', { configurable: true, value: 2 });
    await act(async () => {
      current.dispatchEvent(new Event('change'));
    });
    expect([canvas.width, canvas.height]).toEqual([240, 80]);
    expect(ctx.setTransform).toHaveBeenLastCalledWith(2, 0, 0, 2, 0, 0);
    expect(media.length).toBeGreaterThan(1);
    await act(async () => root.unmount());
    unmounted = true;
    for (const target of media) {
      const registrations = target.add.mock.calls.filter(([type]) => type === 'change');
      for (const [, listener] of registrations)
        expect(target.remove).toHaveBeenCalledWith('change', listener);
    }
  } finally {
    if (!unmounted) await act(async () => root.unmount());
    node.remove();
    if (ratio) Object.defineProperty(window, 'devicePixelRatio', ratio);
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  }
});

it.each([
  ['local symbols', Symbol('old'), Symbol('new')],
  ['registered symbols', Symbol.for('waveform-test-old'), Symbol.for('waveform-test-new')],
])(
  'retires an old fallback owner with %s when the source key is unchanged',
  async (_label, oldOwner, nextOwner) => {
    vi.stubGlobal('IntersectionObserver', undefined);
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
    api.decode.mockReset().mockResolvedValue([[{ min: -0.5, max: 0.5 }]]);
    let finishOld!: (blob: Blob) => void;
    let oldSignal!: AbortSignal;
    const old = {
      owner: oldOwner,
      key: 'same',
      resolve: vi.fn(),
      readOriginal: vi.fn((signal: AbortSignal) => {
        oldSignal = signal;
        return new Promise<Blob>((resolve) => {
          finishOld = resolve;
        });
      }),
    };
    const next = {
      owner: nextOwner,
      key: 'same',
      resolve: vi.fn(),
      readOriginal: vi.fn(async () => new Blob(['new'])),
    };
    const node = document.createElement('div');
    document.body.append(node);
    const root = createRoot(node);
    try {
      await act(async () => {
        root.render(
          <LibraryWaveform libraryWitness={undefined} assetId="a" original={old} playing={false} />,
        );
        await Promise.resolve();
      });
      expect(old.readOriginal).toHaveBeenCalledOnce();
      await act(async () => {
        root.render(
          <LibraryWaveform
            libraryWitness={undefined}
            assetId="a"
            original={next}
            playing={false}
          />,
        );
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
      expect(oldSignal.aborted).toBe(true);
      expect(next.readOriginal).toHaveBeenCalledOnce();
      expect(node.querySelector('canvas')?.dataset.waveformState).toBe('ready');
      await act(async () => {
        finishOld(new Blob(['old']));
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
      expect(api.decode).toHaveBeenCalledOnce();
      expect(node.querySelector('canvas')?.dataset.waveformState).toBe('ready');
    } finally {
      await act(async () => root.unmount());
      node.remove();
      vi.restoreAllMocks();
      vi.unstubAllGlobals();
    }
  },
);

it.each([
  ['local', Symbol('owner')],
  ['registered', Symbol.for('qa-waveform-owner')],
])('coalesces original reads for consumers with the same %s owner', async (_label, owner) => {
  vi.stubGlobal('IntersectionObserver', undefined);
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
  api.decode.mockReset().mockResolvedValue([[{ min: -1, max: 1 }]]);
  let finish!: (blob: Blob) => void;
  const original = {
    owner,
    key: 'shared-fallback',
    resolve: vi.fn(),
    readOriginal: vi.fn(
      () =>
        new Promise<Blob>((resolve) => {
          finish = resolve;
        }),
    ),
  };
  const node = document.createElement('div');
  document.body.append(node);
  const root = createRoot(node);
  try {
    await act(async () => {
      root.render(
        <>
          <LibraryWaveform
            libraryWitness={undefined}
            assetId="a"
            original={original}
            playing={false}
          />
          <LibraryWaveform
            libraryWitness={undefined}
            assetId="a"
            original={original}
            playing={false}
          />
        </>,
      );
      await Promise.resolve();
    });
    expect(original.readOriginal).toHaveBeenCalledOnce();
    await act(async () => {
      finish(new Blob(['audio']));
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(
      [...node.querySelectorAll('canvas')].map((canvas) => canvas.dataset.waveformState),
    ).toEqual(['ready', 'ready']);
  } finally {
    await act(async () => root.unmount());
    node.remove();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  }
});

it('cancels a project request on close and ignores a late result on reopen', async () => {
  vi.stubGlobal('IntersectionObserver', undefined);
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
  let finish!: (value: unknown) => void;
  let oldSignal!: AbortSignal;
  api.request
    .mockReset()
    .mockImplementationOnce((_source, signal) => {
      oldSignal = signal;
      return new Promise((resolve) => {
        finish = resolve;
      });
    })
    .mockResolvedValueOnce({ kind: 'missing' });
  api.derive.mockReset();
  const node = document.createElement('div');
  document.body.append(node);
  const root = createRoot(node);
  const project = (
    <ProjectWaveform
      expectedHash={'ab'.repeat(32)}
      projectId="close-test"
      projectAssetId="a"
      revision="r1"
      playing={false}
    />
  );
  try {
    await act(async () => {
      root.render(project);
      await Promise.resolve();
    });
    await act(async () => root.render(null));
    expect(oldSignal.aborted).toBe(true);
    await act(async () => {
      root.render(project);
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(api.request).toHaveBeenCalledTimes(2);
    await act(async () => {
      finish({ kind: 'ready', identity: { sha256: 'ab'.repeat(32) }, bytes: new Uint8Array() });
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(api.derive).not.toHaveBeenCalled();
    expect(node.querySelector('canvas')?.dataset.waveformState).toBe('missing');
  } finally {
    await act(async () => root.unmount());
    node.remove();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  }
});

it('labels a mounted waveform busy after all four attempts', async () => {
  vi.useFakeTimers();
  vi.stubGlobal('IntersectionObserver', undefined);
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
  api.request.mockReset().mockResolvedValue({ kind: 'busy' });
  const node = document.createElement('div');
  document.body.append(node);
  const root = createRoot(node);
  try {
    await act(async () => {
      root.render(<LibraryWaveform libraryWitness="terminal-busy" assetId="a" playing={false} />);
      await vi.advanceTimersByTimeAsync(0);
    });
    const canvas = node.querySelector('canvas')!;
    expect(api.request).toHaveBeenCalledTimes(1);
    expect(canvas.dataset.waveformState).toBe('pending');
    for (const [delay, attempts] of [
      [150, 2],
      [300, 3],
      [600, 4],
    ] as const) {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(delay);
      });
      expect(api.request).toHaveBeenCalledTimes(attempts);
    }
    expect(canvas.dataset.waveformState).toBe('busy');
    expect(canvas.getAttribute('aria-label')).toBe('Audio waveform busy');
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2000);
    });
    expect(api.request).toHaveBeenCalledTimes(4);
  } finally {
    await act(async () => root.unmount());
    node.remove();
    vi.clearAllTimers();
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  }
});
