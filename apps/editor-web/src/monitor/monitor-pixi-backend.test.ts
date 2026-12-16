// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RenderFrameIR } from '@joy-media/render-ir';
import type { BrowserPixiRenderer } from '@joy-media/renderer-pixi/browser';
import { createMonitorBackend, type MonitorBackend } from './monitor-pixi-backend.js';
import type { PreviewRequest, PreviewResponse } from './monitor-pixi-protocol.js';

const { createWindowRenderer } = vi.hoisted(() => ({ createWindowRenderer: vi.fn() }));
vi.mock('@joy-media/renderer-pixi/browser', () => ({
  createBrowserPixiRenderer: createWindowRenderer,
}));

class MockWorker {
  static latest: MockWorker;
  readonly terminate = vi.fn();
  readonly messages: { request: PreviewRequest; transfer: Transferable[] }[] = [];
  onmessage: ((event: { data: PreviewResponse }) => void) | null | undefined;
  onerror: ((event: { message?: string; preventDefault(): void }) => void) | null | undefined;
  onmessageerror: (() => void) | null | undefined;

  constructor() {
    MockWorker.latest = this;
  }

  postMessage(request: PreviewRequest, transfer: Transferable[]): void {
    this.messages.push({ request, transfer });
  }

  last() {
    return this.messages.at(-1)!;
  }

  respond(fields: Omit<Extract<PreviewResponse, { id: number }>, 'id'> = { resolution: 1.75 }) {
    this.onmessage?.({ data: { id: this.last().request.id, ...fields } });
  }

  fail() {
    this.onmessage?.({ data: { error: 'Lost context' } });
  }
}

const frame = (timeUs: number): RenderFrameIR => ({
  version: 1,
  compositionId: 'native-preview-test',
  timeUs,
  viewport: { width: 120, height: 80, dpr: 1 },
  background: { r: 0, g: 0, b: 0, a: 255 },
  nodes: [
    {
      kind: 'video-frame',
      id: 'foreground',
      zIndex: 0,
      opacity: 1,
      width: 120,
      height: 80,
      sourceTimeUs: timeUs,
      color: { r: 0, g: 0, b: 0, a: 255 },
      transform: { translateX: 0, translateY: 0, scaleX: 1, scaleY: 1 },
    },
  ],
});

function mockWindowRenderer() {
  const renderer = {
    canvas: document.createElement('canvas'),
    width: 120,
    height: 80,
    resolution: 1.75,
    destroy: vi.fn(() => renderer.canvas.remove()),
    setView: vi.fn(),
    setPixelScale: vi.fn(),
    nodeBounds: vi.fn(),
    render: vi.fn<BrowserPixiRenderer['render']>(() => ({
      width: 120,
      height: 80,
      drawCalls: 1,
      reused: 0,
      created: 1,
    })),
    readPixels: vi.fn(),
  } satisfies BrowserPixiRenderer;
  return renderer;
}

describe('desktop Monitor worker lifecycle', () => {
  const offscreen = {};
  const source = { width: 1, height: 1, data: Uint8ClampedArray.of(12, 34, 56, 255) };
  const view = [{ zoom: 2, panX: -20, panY: 12 }, { width: 140, height: 86 }, 1.75] as const;
  let parent: HTMLDivElement;
  let backend: MonitorBackend | undefined;
  let transfer: PropertyDescriptor | undefined;

  beforeEach(() => {
    createWindowRenderer.mockReset();
    vi.stubGlobal('Worker', MockWorker);
    vi.stubGlobal('joyDesktop', {});
    parent = document.createElement('div');
    transfer = Object.getOwnPropertyDescriptor(
      HTMLCanvasElement.prototype,
      'transferControlToOffscreen',
    );
    Object.defineProperty(HTMLCanvasElement.prototype, 'transferControlToOffscreen', {
      configurable: true,
      value: () => offscreen,
    });
  });

  afterEach(() => {
    backend?.destroy();
    backend = undefined;
    vi.unstubAllGlobals();
    if (transfer === undefined)
      Reflect.deleteProperty(HTMLCanvasElement.prototype, 'transferControlToOffscreen');
    else Object.defineProperty(HTMLCanvasElement.prototype, 'transferControlToOffscreen', transfer);
  });

  async function setup() {
    backend = await createMonitorBackend({
      parent,
      resolution: 1.75,
      resolveColorLut: () => undefined,
      onError: (reason) => {
        throw reason;
      },
    });
    const worker = MockWorker.latest;
    expect(worker.last()).toMatchObject({
      request: { kind: 'init', canvas: offscreen },
      transfer: [offscreen],
    });
    worker.respond();
    return { monitor: backend, worker };
  }

  async function expectMessage(worker: MockWorker, kind: PreviewRequest['kind'], number: number) {
    await vi.waitFor(() => expect(worker.messages).toHaveLength(number));
    const { request } = worker.last();
    expect(request.kind).toBe(kind);
    return request;
  }

  it('coalesces queued paints, preserves read order and transfers only owned copies of active pixels', async () => {
    const { monitor, worker } = await setup();
    monitor.setView(...view);
    const bitmaps = new Map([
      ['foreground', source],
      ['unrelated', { ...source }],
    ]);
    const first = monitor.render(frame(0), bitmaps);
    const sent = await expectMessage(worker, 'frame', 2);
    if (sent.kind !== 'frame') throw new Error('Expected rendered frame');
    expect(sent.media.bitmapIds).toEqual(['foreground']);
    const copy = sent.media.changed.get('foreground')!.data;
    expect(copy).toEqual(source.data);
    expect(copy.buffer).not.toBe(source.data.buffer);
    expect(worker.last().transfer).toEqual([copy.buffer]);
    expect(sent.view).toEqual(view);
    const skipped = monitor.render(frame(1), bitmaps);
    const recent = monitor.render(frame(2), bitmaps);
    const reading = monitor.readPixels(20, 10);
    const later = monitor.render(frame(3), bitmaps);
    await expect(skipped).resolves.toBe(false);
    worker.respond();
    await expect(first).resolves.toBe(true);
    const displayed = await expectMessage(worker, 'frame', 3);
    if (displayed.kind !== 'frame') throw new Error('Expected displayed frame');
    expect(displayed.media.frame.timeUs).toBe(2);
    expect(displayed.media.changed.size).toBe(0);
    worker.respond();
    await expect(recent).resolves.toBe(true);
    const read = await expectMessage(worker, 'read', 4);
    expect(read).toMatchObject({ read: [20, 10] });
    worker.respond({ resolution: 1.75, pixels: source });
    await expect(reading).resolves.toEqual(source);
    await expectMessage(worker, 'frame', 5);
    worker.respond();
    await expect(later).resolves.toBe(true);
    expect(parent.querySelector('canvas')?.style.width).toBe('140px');
    expect(parent.dataset.monitorRenderer).toBe('worker');
  });

  it('replays the display, viewport, and interrupted read on a new Window renderer after worker failure', async () => {
    const { monitor, worker } = await setup();
    const windowRenderer = mockWindowRenderer();
    windowRenderer.readPixels.mockReturnValue(source);
    createWindowRenderer.mockImplementation(({ parent: element }) => {
      element.appendChild(windowRenderer.canvas);
      return Promise.resolve(windowRenderer);
    });
    const bitmaps = new Map([['foreground', source]]);
    monitor.setView(...view);
    const paint = monitor.render(frame(0), bitmaps);
    await expectMessage(worker, 'frame', 2);
    worker.respond();
    await paint;
    const read = monitor.readAlternate!({ frame: frame(25), bitmaps }, [1, 1]);
    await expectMessage(worker, 'read', 3);
    worker.fail();
    await expect(read).resolves.toEqual(source);
    expect(windowRenderer.setView).toHaveBeenCalledWith(...view);
    expect(windowRenderer.render.mock.calls.map(([image]) => image)).toEqual([
      frame(0),
      frame(25),
      frame(0),
    ]);
    expect(parent.querySelectorAll('canvas')).toHaveLength(1);
    expect(parent.dataset.monitorRenderer).toBe('window-fallback');
    monitor.destroy();
    await vi.waitFor(() => expect(windowRenderer.destroy).toHaveBeenCalledTimes(1));
  });

  it('destroys a late fallback exactly once after the project has closed', async () => {
    const { monitor, worker } = await setup();
    const windowRenderer = mockWindowRenderer();
    let provideRenderer!: (renderer: BrowserPixiRenderer) => void;
    const made = new Promise<BrowserPixiRenderer>((resolve) => {
      provideRenderer = resolve;
    });
    createWindowRenderer.mockReturnValue(made);
    worker.fail();
    monitor.destroy();
    provideRenderer(windowRenderer);
    await made;
    await vi.waitFor(() => expect(windowRenderer.destroy).toHaveBeenCalledTimes(1));
    expect(windowRenderer.render).not.toHaveBeenCalled();
    expect(parent.querySelector('canvas')).toBeNull();
  });

  it('clears worker message and error handlers on destroy and worker fallback', async () => {
    const { monitor, worker } = await setup();
    expect(worker.onmessage).toBeTypeOf('function');
    expect(worker.onerror).toBeTypeOf('function');
    expect(worker.onmessageerror).toBeTypeOf('function');

    monitor.destroy();
    expect(worker.terminate).toHaveBeenCalledTimes(1);
    expect(worker.onmessage).toBeNull();
    expect(worker.onerror).toBeNull();
    expect(worker.onmessageerror).toBeNull();

    const fallbackSetup = await setup();
    const windowRenderer = mockWindowRenderer();
    createWindowRenderer.mockResolvedValueOnce(windowRenderer);
    fallbackSetup.worker.fail();
    expect(fallbackSetup.worker.terminate).toHaveBeenCalledTimes(1);
    expect(fallbackSetup.worker.onmessage).toBeNull();
    expect(fallbackSetup.worker.onerror).toBeNull();
    expect(fallbackSetup.worker.onmessageerror).toBeNull();
  });
});
