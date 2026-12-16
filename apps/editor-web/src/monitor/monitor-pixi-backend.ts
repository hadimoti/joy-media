import { flattenRenderNodes, type ColorGradeIR, type RenderFrameIR } from '@joy-media/render-ir';
import type { ParsedCubeLut } from '@joy-media/renderer-pixi';
import type {
  BrowserPixiRenderer,
  BrowserPixiRenderStats,
  BrowserVideoFrameBitmap,
} from '@joy-media/renderer-pixi/browser';
import { projectFontSource } from '../project-font-registration.js';
import {
  previewLutKey,
  usedPreviewMedia,
  type MonitorFont,
  type PreviewBounds,
  type PreviewFrame,
  type PreviewMedia,
  type PreviewOperation,
  type PreviewPixels,
  type PreviewRead,
  type PreviewResponse,
  type PreviewView,
} from './monitor-pixi-protocol.js';

type FrameRender = BrowserPixiRenderStats | Promise<boolean>;
export type MonitorBackend = Pick<
  BrowserPixiRenderer,
  'destroy' | 'nodeBounds' | 'resolution' | 'setView'
> & {
  render(...args: Parameters<BrowserPixiRenderer['render']>): FrameRender;
  readPixels(...args: PreviewRead): PreviewPixels | Promise<PreviewPixels>;
  readAlternate?(frame: PreviewFrame, read: PreviewRead): Promise<PreviewPixels>;
};

interface MonitorOptions {
  readonly parent: HTMLElement;
  readonly resolution: number;
  readonly resolveColorLut: (grade: ColorGradeIR) => ParsedCubeLut | undefined;
  readonly onError: (reason: unknown) => void;
}

type MonitorTask =
  | { readonly kind: 'view'; readonly view: PreviewView }
  | {
      readonly kind: 'frame';
      readonly image: PreviewFrame;
      readonly view: PreviewView | undefined;
      resolve(ok: boolean): void;
    }
  | {
      readonly kind: 'read';
      readonly read: PreviewRead;
      readonly alternate?: PreviewFrame;
      resolve(pixels: PreviewPixels): void;
    };

const WORKER_REPLY_TIMEOUT_MS = 10_000;

/** CSS font faces are scoped to the Window. Mirror packaged faces into the worker with identical subsets. */
function monitorContentFonts(): MonitorFont[] {
  const faces: MonitorFont[] = [];
  for (const sheet of document.styleSheets) {
    let rules;
    try {
      rules = sheet.cssRules;
    } catch {
      // The desktop stylesheet is same-origin. A third-party sheet is outside
      // the worker's local font contract.
      continue;
    }
    for (const rule of rules) {
      if (!(rule instanceof CSSFontFaceRule)) continue;
      const family = rule.style
        .getPropertyValue('font-family')
        .trim()
        .replace(/^['"]|['"]$/g, '');
      const fontSource = rule.style.getPropertyValue('src');
      if (!family || !fontSource) continue;
      const location = new URL(document.baseURI);
      const source = fontSource.replace(
        /url\(\s*(?:"([^"]+)"|'([^']+)'|([^\s)]+))\s*\)/g,
        (
          _match,
          doubleQuoted: string | undefined,
          singleQuoted: string | undefined,
          unquoted: string | undefined,
        ) => {
          const url = new URL(
            doubleQuoted ?? singleQuoted ?? unquoted!,
            sheet.href ?? location.href,
          );
          if (
            url.protocol !== 'data:' &&
            (url.protocol !== location.protocol || url.host !== location.host)
          ) {
            throw new Error('The Monitor worker cannot use an external font face');
          }
          return `url(${JSON.stringify(url.href)})`;
        },
      );
      const descriptors: Record<string, string> = {};
      for (const [css, descriptor] of [
        ['font-style', 'style'],
        ['font-weight', 'weight'],
        ['font-stretch', 'stretch'],
        ['unicode-range', 'unicodeRange'],
        ['font-feature-settings', 'featureSettings'],
        ['font-variation-settings', 'variationSettings'],
        ['ascent-override', 'ascentOverride'],
        ['descent-override', 'descentOverride'],
        ['line-gap-override', 'lineGapOverride'],
        ['font-display', 'display'],
      ] as const) {
        const value = rule.style.getPropertyValue(css);
        if (value) descriptors[descriptor] = value;
      }
      faces.push({ family, source, descriptors });
    }
  }
  return faces;
}

export async function createMonitorBackend(options: MonitorOptions): Promise<MonitorBackend> {
  const canvas = document.createElement('canvas');
  if (
    window.joyDesktop !== undefined &&
    typeof Worker === 'function' &&
    typeof canvas.transferControlToOffscreen === 'function'
  ) {
    try {
      const fonts = monitorContentFonts();
      const offscreen = canvas.transferControlToOffscreen();
      const worker = new Worker(new URL('./monitor-pixi.worker.ts', import.meta.url), {
        type: 'module',
      });
      return new WorkerMonitor(options, canvas, offscreen, worker, fonts);
    } catch (reason) {
      console.warn('Monitor worker unavailable, using window rendering', reason);
    }
  }
  const renderer = await createWindowRenderer(options);
  options.parent.dataset.monitorRenderer = 'window';
  return renderer;
}

async function createWindowRenderer(options: MonitorOptions): Promise<BrowserPixiRenderer> {
  // The desktop worker imports Pixi in its own realm. Load it in the Window
  // only when the Window renderer is actually selected.
  const { createBrowserPixiRenderer } = await import('@joy-media/renderer-pixi/browser');
  return createBrowserPixiRenderer(options);
}

function sameView(a: PreviewView | undefined, b: PreviewView): boolean {
  return (
    a !== undefined &&
    a[0]?.zoom === b[0]?.zoom &&
    a[0]?.panX === b[0]?.panX &&
    a[0]?.panY === b[0]?.panY &&
    a[1]?.width === b[1]?.width &&
    a[1]?.height === b[1]?.height &&
    a[2] === b[2]
  );
}

class WorkerMonitor implements MonitorBackend {
  private readonly queue: MonitorTask[] = [];
  private busy = false;
  private disposed = false;
  private serial = 0;
  private rasterResolution: number;
  private viewport: PreviewView | undefined;
  private appliedView: PreviewView | undefined;
  private displayed: PreviewFrame | undefined;
  private bounds = new Map(EMPTY_BOUNDS);
  private previousBitmaps: PreviewFrame['bitmaps'] = new Map();
  private previousFontFamilies = new Set<string>();
  private inFlight:
    | {
        id: number;
        resolve(reply: Exclude<PreviewResponse, { error: string }>): void;
        reject(reason: unknown): void;
        timer: ReturnType<typeof setTimeout>;
      }
    | undefined;
  private ready: Promise<void>;
  private fallback: Promise<BrowserPixiRenderer | undefined> | undefined;

  constructor(
    private readonly options: MonitorOptions,
    private readonly canvas: HTMLCanvasElement,
    offscreen: OffscreenCanvas,
    private readonly worker: Worker,
    fonts: readonly MonitorFont[],
  ) {
    this.rasterResolution = options.resolution;
    options.parent.dataset.monitorRenderer = 'worker-starting';
    options.parent.appendChild(canvas);
    worker.onmessage = ({ data }: MessageEvent<PreviewResponse>) => {
      if ('error' in data) {
        this.fail(new Error(data.error));
        return;
      }
      if (this.inFlight?.id !== data.id) return;
      const pending = this.inFlight;
      this.inFlight = undefined;
      clearTimeout(pending.timer);
      this.rasterResolution = data.resolution;
      pending.resolve(data);
    };
    worker.onerror = (event) => {
      event.preventDefault();
      this.fail(new Error(event.message || 'Monitor worker failed to load'));
    };
    worker.onmessageerror = () => this.fail(new Error('Invalid Monitor worker message'));
    this.ready = this.request(
      { kind: 'init', canvas: offscreen, fonts, resolution: options.resolution },
      [offscreen],
    )
      .then(() => {
        options.parent.dataset.monitorRenderer = 'worker';
      })
      .catch(() => undefined);
  }

  get resolution(): number {
    return this.rasterResolution;
  }

  nodeBounds(id: string) {
    return this.bounds.get(id);
  }

  setView(...view: PreviewView): void {
    if (this.disposed || sameView(this.viewport, view)) return;
    this.viewport = view;
    if (this.queue.at(-1)?.kind === 'view') this.queue.pop();
    this.queue.push({ kind: 'view', view });
    this.kick();
  }

  render(frame: RenderFrameIR, bitmaps: PreviewFrame['bitmaps'] = new Map()): Promise<boolean> {
    if (this.disposed) return Promise.resolve(false);
    // Keep at most the latest paint between reads. A pending read retains the
    // completed visual state it was queued after even while playback advances.
    while (this.queue.at(-1)?.kind !== 'read' && this.queue.length > 0) {
      const dropped = this.queue.pop();
      if (dropped?.kind === 'frame') dropped.resolve(false);
    }
    return new Promise((resolve) => {
      this.queue.push({
        kind: 'frame',
        image: this.selectMedia({ frame, bitmaps }),
        view: this.viewport,
        resolve,
      });
      this.kick();
    });
  }

  readPixels(...read: PreviewRead): Promise<PreviewPixels> {
    return this.queueRead(read);
  }

  readAlternate(alternate: PreviewFrame, read: PreviewRead): Promise<PreviewPixels> {
    return this.queueRead(read, this.selectMedia(alternate));
  }

  destroy(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.abortRequest(new Error('Monitor closed'));
    this.detachWorkerHandlers();
    this.worker.terminate();
    this.canvas.remove();
    for (const task of this.queue.splice(0)) this.resolveCancelled(task);
    void this.fallback?.then((renderer) => renderer?.destroy()).catch(() => undefined);
    this.displayed = undefined;
    this.previousBitmaps = new Map();
    this.previousFontFamilies.clear();
    this.bounds.clear();
  }

  private queueRead(read: PreviewRead, alternate?: PreviewFrame): Promise<PreviewPixels> {
    if (this.disposed) return Promise.resolve(undefined);
    return new Promise((resolve) => {
      this.queue.push({
        kind: 'read',
        read,
        ...(alternate === undefined ? {} : { alternate }),
        resolve,
      });
      this.kick();
    });
  }

  private kick(): void {
    if (this.busy) return;
    this.busy = true;
    void this.ready.then(async () => {
      try {
        while (!this.disposed) {
          const task = this.queue.shift();
          if (task === undefined) break;
          const fallback = this.fallback;
          try {
            if (fallback === undefined) await this.executeWorker(task);
            else {
              const renderer = await fallback;
              if (renderer === undefined) this.resolveCancelled(task);
              else this.executeWindow(task, renderer);
            }
          } catch (reason) {
            if (this.disposed) this.resolveCancelled(task);
            else if (fallback === undefined) {
              this.fail(reason);
              this.queue.unshift(task);
            } else {
              this.resolveCancelled(task);
              this.options.onError(reason);
            }
          }
        }
      } finally {
        this.busy = false;
      }
    });
  }

  private detachWorkerHandlers(): void {
    this.worker.onmessage = null;
    this.worker.onerror = null;
    this.worker.onmessageerror = null;
  }

  private resolveCancelled(task: MonitorTask): void {
    if (task.kind === 'frame') task.resolve(false);
    if (task.kind === 'read') task.resolve(undefined);
  }

  private abortRequest(reason: unknown): void {
    if (this.inFlight === undefined) return;
    const pending = this.inFlight;
    this.inFlight = undefined;
    clearTimeout(pending.timer);
    pending.reject(reason);
  }

  private request(request: PreviewOperation, transfers: Transferable[] = []) {
    return new Promise<Exclude<PreviewResponse, { error: string }>>((resolve, reject) => {
      const id = ++this.serial;
      const timer = setTimeout(
        () => this.fail(new Error('Monitor worker timed out')),
        WORKER_REPLY_TIMEOUT_MS,
      );
      this.inFlight = { id, timer, resolve, reject };
      try {
        this.worker.postMessage({ ...request, id }, transfers);
      } catch (reason) {
        this.fail(reason);
      }
    });
  }

  private fail(reason: unknown): void {
    if (this.disposed || this.fallback !== undefined) return;
    console.warn('Monitor worker failed, restoring window rendering', reason);
    this.abortRequest(reason);
    this.detachWorkerHandlers();
    this.worker.terminate();
    this.previousBitmaps = new Map();
    this.previousFontFamilies.clear();
    this.fallback = createWindowRenderer(this.options).then((renderer) => {
      if (this.disposed) {
        renderer.destroy();
        return undefined;
      }
      try {
        if (this.appliedView !== undefined) renderer.setView(...this.appliedView);
        if (this.displayed !== undefined) {
          renderer.render(this.displayed.frame, this.displayed.bitmaps);
          this.updateWindowBounds(renderer, this.displayed.frame);
        }
        this.rasterResolution = renderer.resolution;
        this.canvas.remove();
        this.options.parent.dataset.monitorRenderer = 'window-fallback';
        return renderer;
      } catch (error) {
        renderer.destroy();
        throw error;
      }
    });
    void this.fallback.catch((error: unknown) => {
      if (!this.disposed) this.options.onError(error);
    });
  }

  private prepareMedia(
    image: PreviewFrame,
    retained: boolean,
    transfers: Transferable[],
  ): PreviewMedia {
    const { fontFamilies, grades } = usedPreviewMedia(image.frame);
    const changed = new Map<string, BrowserVideoFrameBitmap>();
    for (const [id, bitmap] of image.bitmaps) {
      if (retained && this.previousBitmaps.get(id) === bitmap) continue;
      const data = bitmap.data.slice();
      transfers.push(data.buffer);
      changed.set(id, { width: bitmap.width, height: bitmap.height, data });
    }
    if (retained) this.previousBitmaps = image.bitmaps;
    const luts = new Map<string, ParsedCubeLut>();
    for (const grade of grades) {
      const key = previewLutKey(grade);
      if (grade.lut === undefined || luts.has(key)) continue;
      const resolved = this.options.resolveColorLut(grade);
      if (resolved !== undefined) luts.set(key, resolved);
    }
    const projectFonts = new Set<string>();
    const fonts = new Map<string, ArrayBuffer>();
    for (const family of fontFamilies) {
      const data = projectFontSource(family);
      if (data === undefined) continue;
      projectFonts.add(family);
      if (this.previousFontFamilies.has(family)) continue;
      const copy = data.slice(0);
      transfers.push(copy);
      fonts.set(family, copy);
    }
    if (retained) this.previousFontFamilies = projectFonts;
    return {
      frame: image.frame,
      bitmapIds: [...image.bitmaps.keys()],
      changed,
      luts,
      fontFamilies: [...projectFonts],
      fonts,
    };
  }

  private selectMedia({ frame, bitmaps }: PreviewFrame): PreviewFrame {
    const relevant = new Map<string, BrowserVideoFrameBitmap>();
    for (const id of usedPreviewMedia(frame).bitmapIds) {
      const bitmap = bitmaps.get(id);
      if (bitmap !== undefined) relevant.set(id, bitmap);
    }
    return { frame, bitmaps: relevant };
  }

  private async executeWorker(task: MonitorTask): Promise<void> {
    if (task.kind === 'view') {
      await this.request({ kind: 'view', view: task.view });
      this.applyCanvasView(task.view);
      return;
    }
    const transfers: Transferable[] = [];
    if (task.kind === 'frame') {
      const media = this.prepareMedia(task.image, true, transfers);
      const { bounds } = await this.request({ kind: 'frame', media, view: task.view }, transfers);
      this.bounds = new Map(bounds);
      this.displayed = task.image;
      this.applyCanvasView(task.view);
      task.resolve(true);
      return;
    }
    const alternate =
      task.alternate === undefined
        ? undefined
        : this.prepareMedia(task.alternate, false, transfers);
    const { pixels } = await this.request(
      { kind: 'read', read: task.read, ...(alternate === undefined ? {} : { alternate }) },
      transfers,
    );
    task.resolve(pixels);
  }

  private applyCanvasView(view: PreviewView | undefined): void {
    this.appliedView = view;
    const size = view?.[0] === undefined ? undefined : view[1];
    this.canvas.style.width = size === undefined ? '' : `${Math.max(1, Math.round(size.width))}px`;
    this.canvas.style.height =
      size === undefined ? '' : `${Math.max(1, Math.round(size.height))}px`;
  }

  private executeWindow(task: MonitorTask, renderer: BrowserPixiRenderer): void {
    if (this.disposed) {
      this.resolveCancelled(task);
      return;
    }
    if (task.kind === 'view') {
      renderer.setView(...task.view);
    } else if (task.kind === 'frame') {
      if (task.view !== undefined) renderer.setView(...task.view);
      renderer.render(task.image.frame, task.image.bitmaps);
      this.displayed = task.image;
      this.updateWindowBounds(renderer, task.image.frame);
      task.resolve(true);
    } else if (this.displayed === undefined) {
      task.resolve(undefined);
    } else {
      if (task.alternate !== undefined)
        renderer.render(task.alternate.frame, task.alternate.bitmaps);
      try {
        task.resolve(renderer.readPixels(...task.read));
      } finally {
        if (task.alternate !== undefined)
          renderer.render(this.displayed.frame, this.displayed.bitmaps);
      }
    }
    this.rasterResolution = renderer.resolution;
  }

  private updateWindowBounds(renderer: BrowserPixiRenderer, frame: RenderFrameIR): void {
    this.bounds.clear();
    for (const node of flattenRenderNodes(frame.nodes)) {
      const bounds = renderer.nodeBounds(node.id);
      if (bounds !== undefined) this.bounds.set(node.id, bounds);
    }
  }
}

const EMPTY_BOUNDS: PreviewBounds = [];
