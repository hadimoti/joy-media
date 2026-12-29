/**
 * WP-11.1 real browser Pixi.js preview entry.
 *
 * Consumes {@link RenderFrameIR} and paints it onto a `<canvas>` via a
 * `pixi.js` Application. The Node software rasterizer in `./index.ts`
 * remains the parity reference; this module is browser-only and must never
 * be evaluated in a Node test build.
 *
 * Mapping:
 * - `sprite` nodes → a `Graphics` rectangle of the node's intrinsic size
 *   filled with the evaluated color and alpha.
 * - `video-frame` nodes → a Pixi `Sprite` backed by the separately supplied
 *   decoded RGBA buffer, or the same color rectangle when no buffer is
 *   available. Pixels deliberately stay outside RenderFrameIR: the IR remains
 *   serializable and renderer-neutral while this browser adapter owns the
 *   transient GPU texture.
 * - `text` nodes → a `Text` object with fill color, the IR's `fontSizePx` /
 *   `maxWidth` constraints, and the resolved alignment.
 * - Rotation (T-M15): a node with `transform.rotationDeg` turns about its
 *   `transform.origin` (default the centre of its drawn box). Without rotation
 *   the layer is placed exactly as before, so old frames draw the same.
 * - `group` nodes are flattened by `flattenRenderNodes` before paint; the
 *   group transform is composed into each child's transform upstream.
 *
 * Re-rendering is incremental: layers are keyed by `node.id` and reused
 * across frames. Nodes that disappear from the frame are destroyed; nodes
 * that persist have their transform / opacity / zIndex updated in place.
 */

import {
  AccessibilitySystem,
  Application,
  Container,
  DOMAdapter,
  DOMPipe,
  EventSystem,
  extensions,
  FillGradient,
  Graphics,
  RendererType,
  Sprite,
  Text,
  Texture,
  WebWorkerAdapter,
  type TextStyleOptions,
} from 'pixi.js';
import type {
  ColorGradeIR,
  NodeBounds,
  NodeRect,
  Rgba,
  RenderFrameIR,
  TextFillIR,
  TextNode,
  TransitionNode,
  VideoFrameNode,
  VisualRenderNode,
} from '@joy-media/render-ir';
import type { ParsedCubeLut } from './lut.js';
import {
  cropNodeBox,
  flattenRenderNodes,
  isRotated,
  nodeBoundsFromBox,
  nodePivot,
  nodeRotationDeg,
  textPlateBounds,
  validateRenderFrameIR,
} from '@joy-media/render-ir';
import {
  buildPixiColorGradeFilter,
  buildPixiEffectFilters,
  colorGradeSignature,
  disposePixiColorGradeFilter,
  effectsSignature,
} from './effects-pixi.js';
import { createGlTransitionFilter, type GlTransitionFilterHandle } from './gl-transition-filter.js';
import { dualTextureBitmapsReady } from './transition-bitmaps.js';
import { registerPixiTextDirection } from './pixi-text-direction.js';
export { pixiTextDirectionOf } from './pixi-text-direction.js';
import { layoutTextSpanOffsets, layoutWrappedTextSpans } from './text-span-layout.js';
import {
  canvasFontDescriptor,
  canvasFontFamilyStack,
  canvasFontLoadFamilies,
  canvasTextFonts,
  countTextGraphemes,
  resolveCanvasTextAlign,
  resolveCanvasTextTracking,
  resolveParagraphDirections,
  waitForCanvasTextFonts,
  waitForCanvasTextFontsForText,
  wrapTextByWords,
} from './text-direction.js';
import { createImageDataWriter } from './image-data-writer.js';

export { dualTextureBitmapsReady } from './transition-bitmaps.js';

export const BROWSER_PACKAGE_ENTRY = '@joy-media/renderer-pixi/browser' as const;
const FRAME_TEXT_FONT_TIMEOUT_MS = 3_000;

type TextSpanFontStyle = NonNullable<TextNode['spans']>[number];

const textFontRequest = (node: TextNode, span?: TextSpanFontStyle) => {
  const text = span?.text ?? node.text;
  const direction = node.direction ?? 'auto';
  const nodeParagraphDirections = resolveParagraphDirections(node.text, direction);
  const paragraphDirections =
    span === undefined ? nodeParagraphDirections : resolveParagraphDirections(text, direction);
  const usesRtlRendering =
    node.direction === 'rtl' ||
    nodeParagraphDirections.some((lineDirection) => lineDirection === 'rtl') ||
    paragraphDirections.some((lineDirection) => lineDirection === 'rtl');
  const fontFamily = span?.fontFamily ?? node.fontFamily;
  const rawFamilies = usesRtlRendering
    ? canvasFontFamilyStack(text, fontFamily)
    : [fontFamily ?? 'Arial'];
  return {
    text,
    families: canvasFontLoadFamilies(rawFamilies),
    fontSizePx: span?.fontSizePx ?? node.fontSizePx ?? 16,
    fontWeight: span?.fontWeight ?? node.fontWeight ?? 400,
    italic: span?.italic ?? node.italic ?? false,
  };
};

const textFontRequests = (node: TextNode) =>
  node.spans?.length
    ? node.spans.map((span) => textFontRequest(node, span))
    : [textFontRequest(node)];

const settledFrameTextFontKeys = new WeakMap<FontFaceSet, Map<string, number>>();

const fontFaceSetSize = (fonts: FontFaceSet): number => {
  const size = (fonts as FontFaceSet & { readonly size?: unknown }).size;
  return typeof size === 'number' ? size : 0;
};

const hasSettledTextFontKey = (fonts: FontFaceSet | undefined, key: string): boolean => {
  if (fonts === undefined) return false;
  return settledFrameTextFontKeys.get(fonts)?.get(key) === fontFaceSetSize(fonts);
};

const markSettledTextFontKey = (fonts: FontFaceSet | undefined, key: string): void => {
  if (fonts === undefined) return;
  let settled = settledFrameTextFontKeys.get(fonts);
  if (settled === undefined) {
    settled = new Map<string, number>();
    settledFrameTextFontKeys.set(fonts, settled);
  }
  settled.set(key, fontFaceSetSize(fonts));
};

const areTextFontRequestsAvailable = (
  fonts: FontFaceSet | undefined,
  requests: readonly ReturnType<typeof textFontRequest>[],
): boolean =>
  fonts?.check !== undefined &&
  requests.every(
    (request) =>
      request.text.length === 0 ||
      request.families.every((family) =>
        fonts.check(canvasFontDescriptor(request, family), request.text),
      ),
  );

/** Waits for the frame's actual Pixi text requests before a one-shot capture reads its canvas. */
export async function waitForFrameTextFonts(
  frame: RenderFrameIR,
  signal: AbortSignal,
  timeoutMs = FRAME_TEXT_FONT_TIMEOUT_MS,
): Promise<void> {
  signal.throwIfAborted();
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0)
    throw new RangeError('Frame text font timeout must be a positive finite number.');
  const fonts = canvasTextFonts();
  const pendingNodes = flattenRenderNodes(frame.nodes)
    .filter((node): node is TextNode => node.kind === 'text')
    .map((node) => {
      const requests = textFontRequests(node);
      return { key: JSON.stringify(requests), requests };
    })
    .filter(({ key, requests }) => {
      if (requests.every((request) => request.text.length === 0 || request.families.length === 0))
        return false;
      if (areTextFontRequestsAvailable(fonts, requests)) {
        markSettledTextFontKey(fonts, key);
        return false;
      }
      return !hasSettledTextFontKey(fonts, key);
    });
  if (pendingNodes.length === 0) return;

  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  const aborted = new Promise<never>((_resolve, reject) => {
    onAbort = () =>
      reject(
        signal.reason instanceof Error
          ? signal.reason
          : new DOMException('Frame text font wait was aborted.', 'AbortError'),
      );
    signal.addEventListener('abort', onAbort, { once: true });
  });
  const timedOut = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(
      () => reject(new Error('The frame text fonts did not load within the allowed time.')),
      timeoutMs,
    );
  });
  try {
    await Promise.race([
      Promise.all(
        pendingNodes.map(async ({ key, requests }) => {
          await Promise.all(requests.map(waitForCanvasTextFontsForText));
          if (!signal.aborted) markSettledTextFontKey(fonts, key);
        }),
      ),
      aborted,
      timedOut,
    ]);
    signal.throwIfAborted();
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    if (onAbort !== undefined) signal.removeEventListener('abort', onAbort);
  }
}

type PixiCanvas = HTMLCanvasElement | OffscreenCanvas;
type PixiCanvas2D = CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D;

const textMeasurementContexts = new WeakMap<object, PixiCanvas2D | null>();

function createAuxiliaryCanvas(): PixiCanvas {
  return typeof document === 'undefined'
    ? new OffscreenCanvas(0, 0)
    : document.createElement('canvas');
}

export function configurePixiWorkerEnvironment(): void {
  DOMAdapter.set(WebWorkerAdapter);
  // This registry belongs to the dedicated worker. DOM overlays, input and
  // accessibility stay in the Window's Monitor viewport.
  extensions.remove(DOMPipe, EventSystem, AccessibilitySystem);
}

function isSpanTextContainer(value: unknown): value is SpanTextContainer {
  return value instanceof Container && Array.isArray((value as SpanTextContainer).spanTexts);
}

function isBrowserTextVisual(value: unknown): value is BrowserTextVisual {
  return value instanceof Text || isSpanTextContainer(value);
}

/**
 * The canvas font weight of a text node. Left-to-right text keeps the mapping it always had (700 and above is
 * bold, everything else normal); right-to-left text carries the numeric weight (CSS accepts 1 to 1000, so a
 * variable font gets 850 as 850) because the Persian and Arabic fonts are variable fonts that ship real weights.
 */
export function canvasFontWeight(weight: number | undefined, rtl: boolean): string {
  if (!rtl) return (weight ?? 400) >= 700 ? 'bold' : 'normal';
  return String(Math.min(1000, Math.max(1, Math.round(weight ?? 400))));
}

function createTextMeasurement(
  node: TextNode,
  fontFamilies: readonly string[],
  rtlWeight = false,
): (candidate: string, direction: 'ltr' | 'rtl') => number {
  const ownerDocument = typeof document === 'undefined' ? undefined : document;
  let context: PixiCanvas2D | null = null;
  if (ownerDocument !== undefined || typeof OffscreenCanvas !== 'undefined') {
    const owner = ownerDocument ?? globalThis;
    if (!textMeasurementContexts.has(owner))
      textMeasurementContexts.set(owner, createAuxiliaryCanvas().getContext('2d'));
    context = textMeasurementContexts.get(owner) ?? null;
  }
  const fontSize = node.fontSizePx ?? 16;
  const tracking = node.tracking ?? 0;
  const fontStyle = node.italic ? 'italic' : 'normal';
  const fontWeight = canvasFontWeight(node.fontWeight, rtlWeight);
  const fontFamily = fontFamilies.map((family) => JSON.stringify(family)).join(', ');
  const font = `${fontStyle} ${fontWeight} ${fontSize}px ${fontFamily}`;

  return (candidate, direction) => {
    if (context === null) return [...candidate].length * fontSize * 0.6;
    context.font = font;
    (context as CanvasRenderingContext2D & { direction: 'ltr' | 'rtl' }).direction = direction;
    const measuredWidth = context.measureText(candidate).width;
    const graphemeCount = countTextGraphemes(candidate);
    const appliedTracking = resolveCanvasTextTracking(candidate, tracking);
    return measuredWidth + Math.max(0, graphemeCount - 1) * appliedTracking;
  };
}

export interface BrowserPixiRendererOptions {
  /** Element to append the Pixi canvas to. If omitted, the canvas is detached. */
  readonly parent?: HTMLElement;
  /** Transferred canvas owned by a worker. The original HTML canvas stays in the viewport. */
  readonly canvas?: OffscreenCanvas;
  /** Require the GPU features used by the desktop Monitor (including GL transitions). */
  readonly requireWebGl?: boolean;
  /** Use Pixi's interpreter for a renderer with a strict script policy. */
  readonly cspSafe?: boolean;
  /** Initial canvas width in CSS pixels. The frame's viewport may resize it. */
  readonly width?: number;
  /** Initial canvas height in CSS pixels. The frame's viewport may resize it. */
  readonly height?: number;
  /** Device pixel ratio passed to Pixi. Defaults to the frame's `viewport.dpr`. */
  readonly resolution?: number;
  /** Resolves an integrity-checked project LUT into transient renderer data. */
  readonly resolveColorLut?: (grade: ColorGradeIR) => ParsedCubeLut | undefined;
  /** When true, Pixi auto-runs its render loop. Off by default for caller-driven frames. */
  readonly autoStart?: boolean;
  /** Renderer preference. WebGL is broadly supported; WebGPU is faster when available. */
  readonly preference?: 'webgl' | 'webgpu';
  /** Alpha passed to the Pixi clear color. `0` keeps the background transparent. */
  readonly backgroundAlpha?: number;
}

export interface BrowserPixiRenderStats {
  readonly width: number;
  readonly height: number;
  readonly drawCalls: number;
  /** Visual nodes that were reused rather than re-created this frame. */
  readonly reused: number;
  /** Visual nodes that were newly allocated this frame. */
  readonly created: number;
}

/**
 * Monitor-only view (ADR-0046, review B1): zoom and pan of the canvas over the
 * authored frame. It is never part of {@link RenderFrameIR} and never reaches
 * an export: only the renderer instance it is set on draws through it.
 */
export interface BrowserPixiMonitorView {
  /** 1 = one authored pixel per CSS pixel. */
  readonly zoom: number;
  /** CSS px, where the frame's top-left corner sits inside the canvas. */
  readonly panX: number;
  readonly panY: number;
}

/** CSS size of the panel the Monitor canvas fills while a view is set. */
export interface BrowserPixiSurfaceSize {
  readonly width: number;
  readonly height: number;
}

/** Lowest pixel scale the renderer accepts (also the old resolution floor). */
export const BROWSER_PIXI_MIN_PIXEL_SCALE = 0.1;

/** Structural browser-safe mirror of a decoded RGBA frame. */
export interface BrowserVideoFrameBitmap {
  readonly width: number;
  readonly height: number;
  readonly data: Uint8ClampedArray;
}

interface SpanTextContainer extends Container {
  /** Retained Pixi Text objects, one for each styled Render IR span. */
  spanTexts: Text[];
}

type BrowserTextVisual = Text | SpanTextContainer;

interface LayerContainer extends Container {
  /** Backing child: a `Graphics`, a decoded-video `Sprite`, or a text visual. */
  visual: Graphics | Sprite | BrowserTextVisual;
  /** Last kind observed for this layer — used to avoid reallocating on kind change. */
  kind: VisualRenderNode['kind'];
  /** Last applied effect stack signature (skip filter rebuild when unchanged). */
  effectsKey?: string | undefined;
  /** Grade filter is tracked separately so its curve texture can be released. */
  colorGradeFilter?: ReturnType<typeof buildPixiColorGradeFilter>;
  /** Persistent CPU canvas and GPU texture for a decoded video node. */
  videoCanvas?: PixiCanvas | undefined;
  videoTexture?: Texture | undefined;
  /** Optional plate rendered behind a text visual. */
  textBackground?: Graphics | undefined;
  /** Local-pixel mask for a node's saved crop, absent for zero crop. */
  cropMask?: Graphics | undefined;
  /** Persistent GPU texture for a transition node. */
  transitionTexture?: Texture | undefined;
  /** The flattened node this layer last drew (for `nodeBounds`). */
  node?: VisualRenderNode | undefined;
  /** Exact family/weight/size/text request currently used to gate its first paint. */
  textFontKey?: string | undefined;
  /** Set while that node's exact script/font subset is loading. */
  pendingTextFontKey?: string | undefined;
}

/**
 * Browser-side Pixi preview renderer. Construct via
 * {@link createBrowserPixiRenderer} because `Application.init` is async.
 */
export interface BrowserPixiRenderer<Canvas extends PixiCanvas = HTMLCanvasElement> {
  /** The canvas backing the Pixi Application. */
  readonly canvas: Canvas;
  /** Authored width of the last rendered frame. */
  readonly width: number;
  /** Authored height of the last rendered frame. */
  readonly height: number;
  /** Device pixels per CSS pixel of the canvas backing store right now. */
  readonly resolution: number;
  /**
   * Monitor-only: device pixels per CSS pixel of the canvas. Not clamped to
   * the old [0.1, 2] range (floor 0.1). Wins over `options.resolution`, and
   * applies only to this renderer instance. `undefined` returns to
   * `options.resolution`. If the browser shrinks the drawing buffer, the
   * scale falls back to what the buffer really holds.
   */
  setPixelScale(pixelScale: number | undefined): void;
  /**
   * Monitor-only: draw the frame through a zoom and pan inside a canvas the
   * size of `surface` (the panel, CSS px). `undefined` returns to drawing the
   * frame at its authored size, which is what the export path always uses.
   * A provided pixel scale is applied in the same canvas resize.
   */
  setView(
    view: BrowserPixiMonitorView | undefined,
    surface?: BrowserPixiSurfaceSize,
    pixelScale?: number,
  ): void;
  /**
   * The drawn rectangle of a node of the last rendered frame, in authored
   * frame pixels (the Monitor view is not included): the rotated box when the
   * node is rotated. Text is measured as drawn (its plate when it has one).
   * `undefined` for an id that was not drawn (or a transition).
   */
  nodeBounds(id: string): NodeBounds | undefined;
  /**
   * Returns a bounded RGBA readback of the whole frame for diagnostics; overlays
   * are not painted into it. While a Monitor view is set, the read-back is a
   * separate Fit render, so zoom and pan never change what the scopes see.
   */
  readonly readPixels: (
    maxWidth?: number,
    maxHeight?: number,
    /**
     * Only this window of the frame (frame pixels), on the same pixel grid
     * as the whole read-back: `left`/`top` say where it sits in that grid of
     * `gridWidth` × `gridHeight` (the T-K04 eyedropper reads a small window).
     */
    region?: {
      readonly x: number;
      readonly y: number;
      readonly width: number;
      readonly height: number;
    },
  ) =>
    | {
        readonly width: number;
        readonly height: number;
        readonly data: Uint8ClampedArray;
        readonly left?: number;
        readonly top?: number;
        readonly gridWidth?: number;
        readonly gridHeight?: number;
      }
    | undefined;
  /** Paints a {@link RenderFrameIR} into the canvas and returns per-frame stats. */
  render(
    frame: RenderFrameIR,
    videoBitmaps?: ReadonlyMap<string, BrowserVideoFrameBitmap>,
  ): BrowserPixiRenderStats;
  /** Tears down the Pixi Application and releases all GPU resources. */
  destroy(): void;
}

export function createBrowserPixiRenderer(
  options: BrowserPixiRendererOptions & {
    readonly canvas: OffscreenCanvas;
    readonly parent?: never;
  },
): Promise<BrowserPixiRenderer<OffscreenCanvas>>;
export function createBrowserPixiRenderer(
  options?: BrowserPixiRendererOptions & { readonly canvas?: never },
): Promise<BrowserPixiRenderer>;
export async function createBrowserPixiRenderer(
  options: BrowserPixiRendererOptions = {},
): Promise<BrowserPixiRenderer<PixiCanvas>> {
  if (options.cspSafe === true) await import('pixi.js/unsafe-eval');
  await waitForCanvasTextFonts();
  const app = new Application();
  await app.init({
    width: options.width ?? 320,
    height: options.height ?? 180,
    ...(options.canvas === undefined ? {} : { canvas: options.canvas }),
    resolution: options.resolution ?? 1,
    autoStart: options.autoStart ?? false,
    backgroundAlpha: options.backgroundAlpha ?? 0,
    preference: options.preference ?? 'webgl',
    // Without this, the WebGL drawing buffer clears itself after compositing
    // (visible on screen fine, but any programmatic read-back — toDataURL,
    // getImageData, a future thumbnail/screenshot feature — sees blank).
    preserveDrawingBuffer: true,
  });
  if (options.requireWebGl === true && app.renderer.type !== RendererType.WEBGL) {
    app.destroy({ removeView: true }, { children: true, texture: true });
    throw new Error('The Monitor worker requires WebGL');
  }
  if (options.parent !== undefined) options.parent.appendChild(app.canvas);
  const canvasStyle = app.canvas.style;

  const background = new Graphics();
  background.label = 'renderer-pixi:background';
  background.zIndex = -1;
  app.stage.addChild(background);

  const content = new Container();
  content.label = 'renderer-pixi:content';
  content.zIndex = 0;
  app.stage.addChild(content);

  const layers = new Container();
  layers.label = 'renderer-pixi:layers';
  content.addChild(layers);

  const transitionLayer = new Container();
  transitionLayer.label = 'renderer-pixi:transitions';
  content.addChild(transitionLayer);
  app.stage.sortableChildren = true;
  layers.sortableChildren = true;

  const spriteMap = new Map<string, LayerContainer>();
  const canvasFonts = canvasTextFonts();
  const textFontLoads = new Map<string, Promise<void>>();
  const loadedTextFontKeys = new Set<string>();
  let fontTextureGeneration = 0;
  const writeBitmapToCanvas = createImageDataWriter();
  let frameWidth = options.width ?? 320;
  let frameHeight = options.height ?? 180;
  let frameResolution = options.resolution ?? 1;
  let disposed = false;
  let lastGradeKey = '';
  let masterGradeFilter: ReturnType<typeof buildPixiColorGradeFilter>;
  const unresolvedLutWarnings = new Set<string>();
  // Monitor-only state. The export path never sets these, so its canvas stays
  // the authored size at `options.resolution`.
  let pixelScale: number | undefined;
  let monitorView: BrowserPixiMonitorView | undefined;
  let surface: BrowserPixiSurfaceSize | undefined;
  let requestedSize: { width: number; height: number; pixelScale: number | undefined } | undefined;
  const onContextRestored = (): void => {
    requestedSize = undefined;
    if (!disposed) redraw();
  };
  app.canvas.addEventListener?.('webglcontextrestored', onContextRestored);

  const assertAlive = (): void => {
    if (disposed) throw new Error(`${BROWSER_PACKAGE_ENTRY}: renderer has been destroyed`);
  };

  const viewActive = (): boolean => monitorView !== undefined && surface !== undefined;

  const applyStageTransform = (): void => {
    if (monitorView !== undefined && surface !== undefined) {
      app.stage.position.set(monitorView.panX, monitorView.panY);
      app.stage.scale.set(monitorView.zoom);
    } else {
      app.stage.position.set(0, 0);
      app.stage.scale.set(1);
    }
  };

  /** The drawing buffer the browser really gave us, when it can be read. */
  const drawingBufferShrink = (): number => {
    const gl = (app.renderer as unknown as { gl?: WebGLRenderingContext | WebGL2RenderingContext })
      .gl;
    const canvas = app.canvas;
    if (gl === undefined || gl === null || canvas.width <= 0 || canvas.height <= 0) return 1;
    const bufferWidth = gl.drawingBufferWidth;
    const bufferHeight = gl.drawingBufferHeight;
    if (!(bufferWidth > 0 && bufferHeight > 0)) return 1;
    return Math.min(1, bufferWidth / canvas.width, bufferHeight / canvas.height);
  };

  /**
   * Sizes the canvas. Without a pixel scale this is exactly the previous
   * behaviour (authored size, resolution clamped to [0.1, 2]). With a pixel
   * scale the scale wins, and with a Monitor view the canvas is the panel.
   */
  const layout = (): void => {
    const logicalWidth = viewActive() ? surface!.width : frameWidth;
    const logicalHeight = viewActive() ? surface!.height : frameHeight;
    if (
      requestedSize?.width !== logicalWidth ||
      requestedSize.height !== logicalHeight ||
      requestedSize.pixelScale !== pixelScale
    ) {
      frameResolution = pixelScale ?? Math.max(0.1, Math.min(2, options.resolution ?? 1));
      app.renderer.resize(logicalWidth, logicalHeight, frameResolution);
      if (pixelScale !== undefined) {
        const shrink = drawingBufferShrink();
        if (shrink < 1) {
          frameResolution = Math.max(BROWSER_PIXI_MIN_PIXEL_SCALE, frameResolution * shrink);
          app.renderer.resize(logicalWidth, logicalHeight, frameResolution);
        }
      }
      // Remember the requested size. The effective size can be smaller on a
      // constrained device, and reallocating both buffers on each paint stalls it.
      requestedSize = { width: logicalWidth, height: logicalHeight, pixelScale };
    }
    if (viewActive() && canvasStyle !== undefined) {
      canvasStyle.width = `${logicalWidth}px`;
      canvasStyle.height = `${logicalHeight}px`;
    }
    applyStageTransform();
  };

  const redraw = (): void => {
    layout();
    if (options.autoStart !== true) app.renderer.render(app.stage);
  };

  const normalizePixelScale = (scale: number | undefined): number | undefined =>
    scale === undefined || !Number.isFinite(scale)
      ? undefined
      : Math.max(BROWSER_PIXI_MIN_PIXEL_SCALE, scale);

  const refreshTextForLoadedFonts = (): void => {
    fontTextureGeneration += 1;
    let refreshed = false;
    for (const layer of spriteMap.values()) {
      if (isBrowserTextVisual(layer.visual) && layer.node?.kind === 'text') {
        updateTextLayerVisual(layer.visual, layer.node, fontTextureGeneration);
        syncTextBackground(layer, layer.node);
        setTextFontVisibility(layer, layer.pendingTextFontKey === undefined);
        refreshed = true;
      }
    }
    if (refreshed) redraw();
  };
  canvasFonts?.addEventListener('loadingdone', refreshTextForLoadedFonts);

  const updateRectVisual = (
    graphic: Graphics,
    node: Exclude<VisualRenderNode, { kind: 'text' }>,
  ): void => {
    graphic
      .clear()
      .rect(0, 0, node.width, node.height)
      .fill({ color: rgbaToHex(node.color), alpha: node.color.a / 255 });
    graphic.label = `${node.kind}:${node.id}`;
  };

  const paintRectVisual = (node: Exclude<VisualRenderNode, { kind: 'text' }>): Graphics => {
    const graphic = new Graphics();
    updateRectVisual(graphic, node);
    return graphic;
  };

  const paintVideoVisual = (
    node: VideoFrameNode,
    bitmap: BrowserVideoFrameBitmap,
  ): Pick<LayerContainer, 'visual' | 'videoCanvas' | 'videoTexture'> => {
    const canvas = createAuxiliaryCanvas();
    const texture = Texture.from(canvas, true);
    // Canvas dimensions can change between frames; tell Pixi to invalidate
    // retained sprite geometry when the texture's frame is resized.
    texture.dynamic = true;
    const sprite = new Sprite(texture);
    sprite.label = `video-frame:${node.id}`;
    const layer = { visual: sprite, videoCanvas: canvas, videoTexture: texture };
    updateVideoTexture(layer, node, bitmap, writeBitmapToCanvas);
    return layer;
  };

  const updateVideoTexture = (
    layer: Pick<LayerContainer, 'visual' | 'videoCanvas' | 'videoTexture'>,
    node: VideoFrameNode,
    bitmap: BrowserVideoFrameBitmap,
    writePixels: ReturnType<typeof createImageDataWriter>,
  ): void => {
    const canvas = layer.videoCanvas;
    const texture = layer.videoTexture;
    if (canvas === undefined || texture === undefined || !(layer.visual instanceof Sprite)) return;
    if (canvas.width !== bitmap.width || canvas.height !== bitmap.height) {
      canvas.width = bitmap.width;
      canvas.height = bitmap.height;
    }
    const context = canvas.getContext('2d');
    if (context === null)
      throw new Error(`${BROWSER_PACKAGE_ENTRY}: unable to create video texture canvas`);
    writePixels(context, bitmap.width, bitmap.height, bitmap.data);
    texture.source.update();
    layer.visual.width = node.width;
    layer.visual.height = node.height;
  };

  const applyTextAlignment = (text: Text, node: TextNode, direction: 'ltr' | 'rtl'): void => {
    const align = resolveCanvasTextAlign(node.align ?? 'left', direction);
    if (align === 'center') text.anchor.set(0.5, 0);
    else if (align === 'right') text.anchor.set(1, 0);
    else text.anchor.set(0, 0);
  };

  const textGradientCache = new WeakMap<
    Text,
    { readonly key: string; readonly gradient: FillGradient }
  >();

  const disposeTextGradient = (visual: Graphics | Sprite | BrowserTextVisual): void => {
    if (visual instanceof Text) {
      const cached = textGradientCache.get(visual);
      if (cached !== undefined) {
        cached.gradient.destroy();
        textGradientCache.delete(visual);
      }
      return;
    }
    if ('spanTexts' in visual && Array.isArray(visual.spanTexts)) {
      for (const spanText of visual.spanTexts) {
        const cached = textGradientCache.get(spanText);
        if (cached !== undefined) {
          cached.gradient.destroy();
          textGradientCache.delete(spanText);
        }
      }
    }
  };

  const sampleLinearGradientRgba = (
    stops: readonly { readonly offset: number; readonly color: Rgba }[],
    t: number,
  ): Rgba => {
    const clamped = Math.max(0, Math.min(1, t));
    if (stops.length === 0) return { r: 255, g: 255, b: 255, a: 255 };
    if (clamped <= stops[0]!.offset) return stops[0]!.color;
    const last = stops[stops.length - 1]!;
    if (clamped >= last.offset) return last.color;
    for (let i = 0; i < stops.length - 1; i += 1) {
      const a = stops[i]!;
      const b = stops[i + 1]!;
      if (clamped >= a.offset && clamped <= b.offset) {
        const span = b.offset - a.offset;
        const frac = span <= 1e-6 ? 0 : (clamped - a.offset) / span;
        return {
          r: Math.round(a.color.r + (b.color.r - a.color.r) * frac),
          g: Math.round(a.color.g + (b.color.g - a.color.g) * frac),
          b: Math.round(a.color.b + (b.color.b - a.color.b) * frac),
          a: Math.round(a.color.a + (b.color.a - a.color.a) * frac),
        };
      }
    }
    return last.color;
  };

  const buildPhasedGradientStops = (
    stops: readonly { readonly offset: number; readonly color: Rgba }[],
    phase: number | undefined,
  ): Array<{ readonly offset: number; readonly color: string }> => {
    if (phase === undefined || !Number.isFinite(phase) || Math.abs(phase) < 1e-6) {
      return stops.map((stop) => ({
        offset: stop.offset,
        color: rgbaToHexString(stop.color),
      }));
    }
    const sorted = [...stops].sort((a, b) => a.offset - b.offset);
    const wrappedPhase = ((phase % 1) + 1) % 1;
    // Seamless ping-pong cyclic wave across [0, 1] so animated gradient shimmer loops smoothly.
    const samples = 9;
    const out: Array<{ readonly offset: number; readonly color: string }> = [];
    for (let i = 0; i < samples; i += 1) {
      const pos = i / (samples - 1);
      const shifted = (((pos - wrappedPhase) % 1) + 1) % 1;
      const pingPong = shifted <= 0.5 ? shifted * 2 : (1 - shifted) * 2;
      out.push({
        offset: pos,
        color: rgbaToHexString(sampleLinearGradientRgba(sorted, pingPong)),
      });
    }
    return out;
  };

  const updateTextVisual = (
    text: Text,
    node: TextNode,
    textureGeneration = fontTextureGeneration,
    fillOverride?: Rgba,
  ): void => {
    const direction = node.direction ?? 'auto';
    const paragraphDirections = resolveParagraphDirections(node.text, direction);
    const usesRtlRendering =
      node.direction === 'rtl' || paragraphDirections.some((direction) => direction === 'rtl');
    const wrapped = usesRtlRendering
      ? wrapTextByWords(
          node.text,
          node.maxWidth === undefined
            ? Number.POSITIVE_INFINITY
            : node.maxWidth / (Math.abs(node.transform.scaleX) || 1),
          createTextMeasurement(node, canvasFontFamilyStack(node.text, node.fontFamily), true),
          direction,
        )
      : undefined;
    const renderedText = wrapped?.text ?? node.text;
    const lineDirections =
      wrapped?.lineDirections ?? resolveParagraphDirections(renderedText, node.direction ?? 'auto');
    const baseDirection = lineDirections[0] ?? paragraphDirections[0] ?? 'ltr';
    text.text = renderedText;
    const fill =
      fillOverride !== undefined
        ? rgbaToHexString(fillOverride)
        : node.fill?.kind === 'linear-gradient' && node.fill.stops.length > 1
          ? (() => {
              const radians = (node.fill.angleDeg * Math.PI) / 180;
              const dx = Math.cos(radians) * 0.5;
              const dy = Math.sin(radians) * 0.5;
              // Saved anchors win; without them the angle draws through the centre (older projects).
              const anchored = node.fill.start !== undefined && node.fill.end !== undefined;
              const start = anchored ? { ...node.fill.start! } : { x: 0.5 - dx, y: 0.5 - dy };
              const end = anchored ? { ...node.fill.end! } : { x: 0.5 + dx, y: 0.5 + dy };
              const quantizedPhase =
                node.fill.gradientPhase !== undefined && Number.isFinite(node.fill.gradientPhase)
                  ? Math.round(node.fill.gradientPhase * 1000) / 1000
                  : undefined;
              const colorStops = buildPhasedGradientStops(node.fill.stops, quantizedPhase);
              const gradKey = JSON.stringify([start, end, colorStops]);
              const cached = textGradientCache.get(text);
              if (cached !== undefined && cached.key === gradKey) {
                return cached.gradient;
              }
              cached?.gradient.destroy();
              const gradient = new FillGradient({
                type: 'linear',
                start,
                end,
                textureSpace: 'local',
                colorStops,
              });
              textGradientCache.set(text, { key: gradKey, gradient });
              return gradient;
            })()
          : node.fill?.kind === 'solid'
            ? rgbaToHexString(node.fill.color)
            : node.fill?.stops[0] === undefined
              ? rgbaToHexString(node.color)
              : rgbaToHexString(node.fill.stops[0].color);
    const dropShadow =
      node.shadow === undefined && node.glow !== undefined
        ? {
            color: rgbaToHexString(node.glow.color),
            alpha: node.glow.color.a / 255,
            blur: node.glow.radiusPx,
            distance: 0,
            angle: 0,
          }
        : node.shadow === undefined
          ? undefined
          : {
              color: rgbaToHexString(node.shadow.color),
              alpha: node.shadow.color.a / 255,
              blur: node.shadow.blurPx,
              distance: Math.hypot(node.shadow.offsetX, node.shadow.offsetY),
              angle: Math.atan2(node.shadow.offsetY, node.shadow.offsetX),
            };
    const horizontalScale = Math.abs(node.transform.scaleX);
    const fontFamilies = usesRtlRendering
      ? [...canvasFontFamilyStack(node.text, node.fontFamily)]
      : node.fontFamily === undefined
        ? undefined
        : [node.fontFamily];
    const cacheBustedFontFamilies =
      textureGeneration === 0
        ? fontFamilies
        : (() => {
            // Pixi 8.19 keys CanvasText textures by styleKey. Repeating the final
            // fallback keeps CSS resolution unchanged while giving each font
            // loading generation a new key, so stale fallback glyphs are missed.
            const families = fontFamilies ?? ['Arial'];
            const fallback = families.at(-1) ?? 'Arial';
            return [...families, ...Array.from({ length: textureGeneration }, () => fallback)];
          })();
    text.style = {
      fill,
      fontSize: node.fontSizePx ?? 16,
      // Left-to-right text keeps the plain family string it always had; only a font reload generation or the
      // right-to-left font stack needs the array form.
      ...(!usesRtlRendering && textureGeneration === 0
        ? node.fontFamily === undefined
          ? {}
          : { fontFamily: node.fontFamily }
        : cacheBustedFontFamilies === undefined
          ? {}
          : { fontFamily: cacheBustedFontFamilies }),
      ...(node.fontWeight === undefined
        ? {}
        : {
            fontWeight: canvasFontWeight(node.fontWeight, usesRtlRendering) as NonNullable<
              TextStyleOptions['fontWeight']
            >,
          }),
      ...(node.italic === undefined ? {} : { fontStyle: node.italic ? 'italic' : 'normal' }),
      ...(node.lineHeight === undefined || node.fontSizePx === undefined
        ? {}
        : { lineHeight: node.fontSizePx * node.lineHeight }),
      ...(node.tracking === undefined ? {} : { letterSpacing: node.tracking }),
      align: resolveCanvasTextAlign(node.align ?? 'left', baseDirection),
      ...(node.maxWidth !== undefined && !usesRtlRendering
        ? {
            wordWrap: true,
            wordWrapWidth: node.maxWidth / (horizontalScale || 1),
            breakWords: true,
          }
        : usesRtlRendering
          ? { wordWrap: false }
          : {}),
      ...(node.stroke === undefined
        ? {}
        : {
            stroke: {
              color: rgbaToHexString(node.stroke.color),
              width: node.stroke.widthPx,
            },
          }),
      ...(dropShadow === undefined ? {} : { dropShadow }),
    };
    if (usesRtlRendering) {
      registerPixiTextDirection(text.style, {
        direction,
        align: node.align ?? 'left',
        lineDirections,
      });
    }
    text.blendMode = (node.blendMode ?? 'normal') as typeof text.blendMode;
    text.label = `text:${node.id}`;
    applyTextAlignment(text, node, baseDirection);
  };

  const updateTextSpanVisual = (
    container: SpanTextContainer,
    node: TextNode,
    textureGeneration = fontTextureGeneration,
  ): void => {
    const spans = node.spans ?? [];
    const direction = resolveParagraphDirections(node.text, node.direction ?? 'auto')[0] ?? 'ltr';
    const usesRtlRendering =
      node.direction === 'rtl' ||
      resolveParagraphDirections(node.text, node.direction ?? 'auto').some(
        (lineDirection) => lineDirection === 'rtl',
      );
    const fontFamilies = usesRtlRendering
      ? canvasFontFamilyStack(node.text, node.fontFamily)
      : [node.fontFamily ?? 'Arial'];
    const measure = createTextMeasurement(node, fontFamilies, usesRtlRendering);
    const lineHeight = (node.fontSizePx ?? 16) * (node.lineHeight ?? 1.25);
    const measureSpanText = (
      span: {
        readonly fontFamily?: string;
        readonly fontSizePx?: number;
        readonly fontWeight?: number;
        readonly italic?: boolean;
      },
      candidate: string,
      dir: 'ltr' | 'rtl',
    ): number => {
      const spanNode: TextNode = {
        ...node,
        ...(span.fontFamily === undefined ? {} : { fontFamily: span.fontFamily }),
        ...(span.fontSizePx === undefined ? {} : { fontSizePx: span.fontSizePx }),
        ...(span.fontWeight === undefined ? {} : { fontWeight: span.fontWeight }),
        ...(span.italic === undefined ? {} : { italic: span.italic }),
      };
      const families = usesRtlRendering
        ? canvasFontFamilyStack(candidate, spanNode.fontFamily)
        : [spanNode.fontFamily ?? 'Arial'];
      return createTextMeasurement(spanNode, families, usesRtlRendering)(candidate, dir);
    };
    const hasFontOverrides = spans.some(
      (span) =>
        (span.fontFamily !== undefined && span.fontFamily !== node.fontFamily) ||
        (span.fontSizePx !== undefined && span.fontSizePx !== node.fontSizePx) ||
        (span.fontWeight !== undefined && span.fontWeight !== node.fontWeight) ||
        (span.italic !== undefined && span.italic !== node.italic),
    );
    const runs = (() => {
      const maxWidth = (node.maxWidth ?? Infinity) / (Math.abs(node.transform.scaleX) || 1);
      const hasExplicitLineBreak = /[\r\n]/u.test(node.text);
      const exceedsMaxWidth = Number.isFinite(maxWidth) && measure(node.text, direction) > maxWidth;
      const needsWrappedSpanLayout =
        hasExplicitLineBreak ||
        exceedsMaxWidth ||
        (usesRtlRendering && /https?:\/\//iu.test(node.text));
      const baseLineAlign = resolveCanvasTextAlign(node.align ?? 'left', direction);
      if (!needsWrappedSpanLayout) {
        // Separate Pixi Text children are measured independently when typography differs.
        // Keep the existing shaping-aware prefix path for uniformly styled spans.
        const measureSpans =
          hasFontOverrides && node.maxWidth === undefined && !/[\r\n]/u.test(node.text)
            ? (() => {
                const widths = spans.map((span) => measureSpanText(span, span.text, direction));
                let index = 0;
                let width = 0;
                return () => (width += widths[index++] ?? 0);
              })()
            : measure;
        const offsets = layoutTextSpanOffsets(spans, node.align ?? 'left', direction, measureSpans);
        return spans.map((span, index) => ({
          ...span,
          direction: node.direction,
          x: offsets[index] ?? 0,
          y: 0,
          lineSize: spans.length,
          lineAlign: baseLineAlign,
          measuredWidth: measureSpanText(span, span.text, direction),
        }));
      }
      const wrapped = wrapTextByWords(node.text, maxWidth, measure, node.direction);
      const lineAligns = wrapped.lineDirections.map((lineDirection) =>
        resolveCanvasTextAlign(node.align ?? 'left', lineDirection),
      );
      return layoutWrappedTextSpans(
        node.text,
        spans,
        wrapped.text.split(/\r\n|\n|\r/u),
        wrapped.lineDirections,
        lineAligns,
        measure,
      ).flatMap((line, lineIndex) => {
        const lineDir = wrapped.lineDirections[lineIndex] ?? direction;
        const lineAlign = lineAligns[lineIndex] ?? baseLineAlign;
        if (hasFontOverrides && line.length > 1 && line.every((s) => s.direction === lineDir)) {
          const widths = line.map((s) => measureSpanText(s, s.text, lineDir));
          let idx = 0;
          let acc = 0;
          const exactOffsets = layoutTextSpanOffsets(
            line,
            lineAlign,
            lineDir,
            () => (acc += widths[idx++] ?? 0),
          );
          return line.map((span, spanIdx) => ({
            ...span,
            x: exactOffsets[spanIdx] ?? span.x,
            y: lineIndex * lineHeight,
            lineSize: line.length,
            lineAlign,
            measuredWidth: widths[spanIdx] ?? 0,
          }));
        }
        return line.map((span) => ({
          ...span,
          y: lineIndex * lineHeight,
          lineSize: line.length,
          lineAlign,
          measuredWidth: measureSpanText(span, span.text, lineDir),
        }));
      });
    })();
    const { maxWidth: _maxWidth, spans: _spans, fill: _fill, ...baseNode } = node;
    const hasTexturePaddingEffect =
      node.shadow !== undefined || node.glow !== undefined || node.stroke !== undefined;

    while (container.spanTexts.length < runs.length) {
      const text = new Text();
      container.spanTexts.push(text);
      container.addChild(text);
    }

    for (const [index, text] of container.spanTexts.entries()) {
      const span = runs[index];
      if (span === undefined) {
        text.text = '';
        text.position.set(0, 0);
        text.visible = false;
        continue;
      }
      const spanFill: TextFillIR =
        'fill' in span && span.fill !== undefined
          ? span.fill
          : { kind: 'solid', color: span.color };
      const spanNode: TextNode = {
        ...baseNode,
        text: span.text,
        ...(span.direction === undefined ? {} : { direction: span.direction }),
        color: span.color,
        fill: spanFill,
        ...('fontFamily' in span && span.fontFamily !== undefined
          ? { fontFamily: span.fontFamily }
          : {}),
        ...('fontSizePx' in span && span.fontSizePx !== undefined
          ? { fontSizePx: span.fontSizePx }
          : {}),
        ...('fontWeight' in span && span.fontWeight !== undefined
          ? { fontWeight: span.fontWeight }
          : {}),
        ...('italic' in span && span.italic !== undefined ? { italic: span.italic } : {}),
        align: 'left',
      };
      updateTextVisual(
        text,
        spanNode,
        textureGeneration,
        spanFill.kind === 'linear-gradient' ? undefined : span.color,
      );
      text.label = `text:${node.id}:span:${index}`;
      const resolvedX =
        span.lineSize === 1 && text.width > 0
          ? span.lineAlign === 'center'
            ? -text.width / 2
            : span.lineAlign === 'right'
              ? -text.width
              : 0
          : hasTexturePaddingEffect && text.width > span.measuredWidth
            ? span.x - (text.width - span.measuredWidth) / 2
            : span.x;
      text.position.set(resolvedX, span.y);
      text.visible = true;
    }
    container.label = `text:${node.id}`;
  };

  const updateTextLayerVisual = (
    visual: BrowserTextVisual,
    node: TextNode,
    textureGeneration = fontTextureGeneration,
  ): void => {
    if (node.spans !== undefined && node.spans.length > 1) {
      if (!isSpanTextContainer(visual))
        throw new Error(`${BROWSER_PACKAGE_ENTRY}: karaoke text container is missing`);
      updateTextSpanVisual(visual, node, textureGeneration);
      return;
    }
    if (isSpanTextContainer(visual))
      throw new Error(`${BROWSER_PACKAGE_ENTRY}: single-run text visual is not a Pixi Text`);
    const span = node.spans?.length === 1 ? node.spans[0] : undefined;
    if (span === undefined) {
      updateTextVisual(visual, node, textureGeneration);
      return;
    }
    const spanNode: TextNode = {
      ...node,
      text: span.text,
      ...(span.fontFamily === undefined ? {} : { fontFamily: span.fontFamily }),
      ...(span.fontSizePx === undefined ? {} : { fontSizePx: span.fontSizePx }),
      ...(span.fontWeight === undefined ? {} : { fontWeight: span.fontWeight }),
      ...(span.italic === undefined ? {} : { italic: span.italic }),
      ...(span.fill === undefined ? {} : { fill: span.fill }),
    };
    updateTextVisual(visual, spanNode, textureGeneration);
  };

  const paintTextVisual = (node: TextNode): BrowserTextVisual => {
    if (node.spans !== undefined && node.spans.length > 1) {
      const container = new Container() as SpanTextContainer;
      container.spanTexts = [];
      updateTextSpanVisual(container, node);
      return container;
    }
    const text = new Text();
    updateTextLayerVisual(text, node);
    return text;
  };

  const setTextFontVisibility = (layer: LayerContainer, visible: boolean): void => {
    layer.visual.visible = visible;
    if (layer.textBackground !== undefined) layer.textBackground.visible = visible;
  };

  const textFontRequestKey = (node: TextNode): string => JSON.stringify(textFontRequests(node));

  const ensureTextFontsReady = (layer: LayerContainer, node: TextNode): void => {
    const text = layer.visual;
    if (!isBrowserTextVisual(text)) return;
    const requests = textFontRequests(node);
    const key = JSON.stringify(requests);
    if (layer.textFontKey === key && layer.pendingTextFontKey === key) return;
    layer.textFontKey = key;

    // One-shot captures read the canvas immediately after render, so don't hide text
    // for an async load/redraw when the browser already has every requested font or
    // waitForFrameTextFonts already settled this exact request set.
    const alreadyAvailable =
      areTextFontRequestsAvailable(canvasFonts, requests) ||
      hasSettledTextFontKey(canvasFonts, key);
    if (alreadyAvailable) loadedTextFontKeys.add(key);

    if (canvasFonts?.load === undefined || loadedTextFontKeys.has(key)) {
      layer.pendingTextFontKey = undefined;
      setTextFontVisibility(layer, true);
      return;
    }

    layer.pendingTextFontKey = key;
    setTextFontVisibility(layer, false);
    let load = textFontLoads.get(key);
    if (load === undefined) {
      load = Promise.all(requests.map(waitForCanvasTextFontsForText))
        .catch(() => undefined)
        .then(() => {
          loadedTextFontKeys.add(key);
        })
        .finally(() => textFontLoads.delete(key));
      textFontLoads.set(key, load);
    }
    const finishLoading = (): void => {
      if (
        disposed ||
        spriteMap.get(node.id) !== layer ||
        layer.textFontKey !== key ||
        layer.node?.kind !== 'text' ||
        textFontRequestKey(layer.node) !== key
      )
        return;
      const currentNode = layer.node;
      layer.pendingTextFontKey = undefined;
      updateTextLayerVisual(text, currentNode, fontTextureGeneration);
      syncTextBackground(layer, currentNode);
      updateLayerTransform(layer, currentNode);
      syncCropMask(layer, currentNode);
      syncLayerEffects(layer, currentNode);
      setTextFontVisibility(layer, true);
      redraw();
    };
    void load.then(finishLoading, finishLoading);
  };

  const clearTextBackground = (layer: LayerContainer): void => {
    const plate = layer.textBackground;
    if (plate === undefined) return;
    layer.removeChild(plate);
    plate.destroy();
    layer.textBackground = undefined;
  };

  const textPlatePadding = (node: TextNode): number =>
    Math.max(2, Math.round((node.fontSizePx ?? 16) * 0.12));

  const hasTextContent = (node: TextNode): boolean => node.text.trim().length > 0;

  const syncTextBackground = (layer: LayerContainer, node: TextNode): void => {
    if (node.background === undefined || !isBrowserTextVisual(layer.visual)) {
      clearTextBackground(layer);
      return;
    }
    const text = layer.visual;
    if (!hasTextContent(node) || (text.width === 0 && text.height === 0)) {
      clearTextBackground(layer);
      return;
    }
    const padding = textPlatePadding(node);
    const direction = resolveParagraphDirections(node.text, node.direction ?? 'auto')[0] ?? 'ltr';
    const bounds = textPlateBounds(text.width, text.height, node.align, padding, direction);
    const plate = layer.textBackground ?? new Graphics();
    plate
      .clear()
      .rect(bounds.x, bounds.y, bounds.width, bounds.height)
      .fill({ color: rgbaToHex(node.background), alpha: node.background.a / 255 });
    plate.label = `text-background:${node.id}`;
    if (layer.textBackground === undefined) {
      layer.addChildAt(plate, 0);
      layer.textBackground = plate;
    }
  };

  const resolveColorLut = (grade: ColorGradeIR | undefined): ParsedCubeLut | undefined => {
    const reference = grade?.lut;
    if (
      grade === undefined ||
      ((typeof reference?.assetId !== 'string' || reference.assetId.length === 0) &&
        (typeof reference?.sha256 !== 'string' || reference.sha256.length === 0))
    )
      return undefined;

    const key = `${reference.assetId ?? ''}:${reference.sha256 ?? ''}`;
    const resolved = options.resolveColorLut?.(grade);
    if (resolved !== undefined) {
      unresolvedLutWarnings.delete(key);
      return resolved;
    }

    if (!unresolvedLutWarnings.has(key)) {
      unresolvedLutWarnings.add(key);
      const label =
        typeof reference.assetId === 'string' && reference.assetId.length > 0
          ? ` '${reference.assetId}'`
          : '';
      console.warn(
        `Custom color LUT${label} could not be resolved; the LUT effect will be skipped.`,
      );
    }
    return undefined;
  };

  /** The layer's drawn box in its own (unscaled) pixels: what bounds and the origin use. */
  const layerLocalBox = (layer: LayerContainer, node: VisualRenderNode): NodeRect => {
    if (node.kind === 'text') {
      if (!isBrowserTextVisual(layer.visual)) return { x: 0, y: 0, width: 0, height: 0 };
      const text = layer.visual;
      const direction = resolveParagraphDirections(node.text, node.direction ?? 'auto')[0] ?? 'ltr';
      const hasBackgroundPlate =
        node.background !== undefined &&
        hasTextContent(node) &&
        !(text.width === 0 && text.height === 0);
      const padding = hasBackgroundPlate ? textPlatePadding(node) : 0;
      return textPlateBounds(text.width, text.height, node.align, padding, direction);
    }
    return { x: 0, y: 0, width: node.width, height: node.height };
  };

  const syncCropMask = (layer: LayerContainer, node: VisualRenderNode): void => {
    const fullBox = layerLocalBox(layer, node);
    const croppedBox = cropNodeBox(fullBox, node.transform.crop);
    const hasCrop =
      croppedBox.x !== fullBox.x ||
      croppedBox.y !== fullBox.y ||
      croppedBox.width !== fullBox.width ||
      croppedBox.height !== fullBox.height;

    if (!hasCrop) {
      if (layer.cropMask !== undefined) {
        const previous = layer.cropMask;
        layer.mask = null;
        layer.removeChild(previous);
        previous.destroy();
        layer.cropMask = undefined;
      }
      return;
    }

    const mask = layer.cropMask ?? new Graphics();
    mask
      .clear()
      .rect(croppedBox.x, croppedBox.y, croppedBox.width, croppedBox.height)
      .fill({ color: 0xffffff });
    if (layer.cropMask === undefined) {
      mask.label = `crop-mask:${node.id}`;
      layer.cropMask = mask;
      layer.addChild(mask);
    }
    layer.mask = mask;
  };

  const updateLayerTransform = (layer: LayerContainer, node: VisualRenderNode): void => {
    const { translateX, translateY, scaleX, scaleY } = node.transform;
    layer.node = node;
    if (isRotated(node.transform)) {
      // Turn about the origin: Pixi draws position + R * S * (p - pivot), so
      // putting the pivot at the origin and moving the position by the scaled
      // pivot keeps the unrotated placement translate + S * p (T-M15).
      const pivot = nodePivot(
        node.transform,
        cropNodeBox(layerLocalBox(layer, node), node.transform.crop),
      );
      layer.pivot.set(pivot.x, pivot.y);
      layer.position.set(translateX + pivot.x * scaleX, translateY + pivot.y * scaleY);
      layer.rotation = (nodeRotationDeg(node.transform) * Math.PI) / 180;
    } else {
      layer.pivot.set(0, 0);
      layer.position.set(translateX, translateY);
      layer.rotation = 0;
    }
    layer.scale.set(scaleX, scaleY);
    layer.alpha = node.opacity;
    layer.zIndex = node.zIndex;
  };

  const syncLayerEffects = (layer: LayerContainer, node: VisualRenderNode): void => {
    const effects =
      node.kind === 'sprite' || node.kind === 'video-frame' || node.kind === 'text'
        ? node.effects
        : undefined;
    const grade = node.kind === 'video-frame' ? node.colorGrade : undefined;
    const resolvedLut = resolveColorLut(grade);
    const maskSpace = effects?.some(
      (effect) =>
        effect.enabled && (effect.kind === 'rectangle-mask' || effect.kind === 'bezier-mask'),
    )
      ? { box: layerLocalBox(layer, node), layer }
      : undefined;
    const key = `${colorGradeSignature(grade)}\n${colorLutStateKey(grade, resolvedLut)}\n${effectsSignature(effects)}\n${maskSpace ? JSON.stringify(maskSpace.box) : ''}`;
    if (layer.effectsKey === key) return;
    layer.effectsKey = key;
    const previousGradeFilter = layer.colorGradeFilter;
    const previousFilters = Array.isArray(layer.filters) ? [...layer.filters] : [];
    const gradeFilter = buildPixiColorGradeFilter(grade, resolvedLut);
    layer.colorGradeFilter = gradeFilter;
    const input = effects?.find((effect) => effect.enabled && effect.kind === 'log100-input');
    const filters = [
      ...buildPixiEffectFilters(input === undefined ? undefined : [input]),
      ...(gradeFilter === undefined ? [] : [gradeFilter]),
      ...buildPixiEffectFilters(
        effects?.filter((effect) => effect.kind !== 'log100-input'),
        maskSpace,
      ),
    ];
    layer.filters = filters.length > 0 ? filters : null;
    for (const prev of previousFilters) {
      if (
        prev !== previousGradeFilter &&
        prev !== gradeFilter &&
        !filters.includes(prev) &&
        typeof (prev as { destroy?: () => void }).destroy === 'function'
      ) {
        (prev as { destroy: () => void }).destroy();
      }
    }
    if (previousGradeFilter !== gradeFilter) disposePixiColorGradeFilter(previousGradeFilter);
  };

  const createLayer = (
    node: VisualRenderNode,
    videoBitmap: BrowserVideoFrameBitmap | undefined,
  ): LayerContainer => {
    const container = new Container() as LayerContainer;
    container.label = `layer:${node.id}`;
    container.zIndex = node.zIndex;
    if (node.kind === 'video-frame' && videoBitmap !== undefined) {
      const video = paintVideoVisual(node, videoBitmap);
      container.addChild(video.visual);
      container.visual = video.visual;
      container.videoCanvas = video.videoCanvas;
      container.videoTexture = video.videoTexture;
    } else {
      const visual = node.kind === 'text' ? paintTextVisual(node) : paintRectVisual(node);
      container.addChild(visual);
      container.visual = visual;
    }
    container.kind = node.kind;
    if (node.kind === 'text') syncTextBackground(container, node);
    updateLayerTransform(container, node);
    syncCropMask(container, node);
    syncLayerEffects(container, node);
    return container;
  };

  const destroyLayerFilters = (layer: LayerContainer): void => {
    const gradeFilter = layer.colorGradeFilter;
    const filters = Array.isArray(layer.filters) ? layer.filters : [];
    for (const filter of filters) {
      if (
        filter !== gradeFilter &&
        typeof (filter as { destroy?: () => void }).destroy === 'function'
      ) {
        (filter as { destroy: () => void }).destroy();
      }
    }
    layer.filters = null;
  };

  const destroyLayerResources = (layer: LayerContainer): void => {
    clearTextBackground(layer);
    disposeTextGradient(layer.visual);
    destroyLayerFilters(layer);
    disposePixiColorGradeFilter(layer.colorGradeFilter);
    layer.colorGradeFilter = undefined;
    if (layer.videoTexture !== undefined) {
      layer.videoTexture.destroy(true);
      layer.videoTexture = undefined;
    }
    if (layer.videoCanvas !== undefined) {
      layer.videoCanvas.width = 0;
      layer.videoCanvas.height = 0;
      layer.videoCanvas = undefined;
    }
    if (layer.transitionTexture !== undefined) {
      layer.transitionTexture.destroy(true);
      layer.transitionTexture = undefined;
    }
  };

  const replaceVisual = (
    layer: LayerContainer,
    visual: Graphics | Sprite | BrowserTextVisual,
  ): void => {
    destroyLayerResources(layer);
    layer.effectsKey = undefined;
    layer.visual.destroy();
    layer.mask = null;
    if (layer.cropMask !== undefined) {
      layer.removeChild(layer.cropMask);
      layer.cropMask.destroy();
    }
    layer.cropMask = undefined;
    layer.removeChildren();
    layer.addChild(visual);
    layer.visual = visual;
  };

  const paint = (
    frame: RenderFrameIR,
    videoBitmaps: ReadonlyMap<string, BrowserVideoFrameBitmap>,
  ): Omit<BrowserPixiRenderStats, 'width' | 'height'> => {
    const drawNodes = flattenRenderNodes(frame.nodes)
      .map((node, index) => ({ node, index }))
      .sort((a, b) => a.node.zIndex - b.node.zIndex || a.index - b.index);
    const seen = new Set<string>();
    let drawCalls = 0;
    let created = 0;
    let reused = 0;
    const transitionNodes: Array<{ node: TransitionNode; index: number }> = [];
    for (const { node, index } of drawNodes) {
      if (node.kind === 'transition') {
        transitionNodes.push({ node, index });
        continue;
      }
      seen.add(node.id);
      const existing = spriteMap.get(node.id);
      const videoBitmap = node.kind === 'video-frame' ? videoBitmaps.get(node.id) : undefined;
      if (existing === undefined) {
        const layer = createLayer(node, videoBitmap);
        layers.addChild(layer);
        spriteMap.set(node.id, layer);
        if (node.kind === 'text') ensureTextFontsReady(layer, node);
        created += 1;
      } else {
        if (existing.kind !== node.kind) {
          if (node.kind === 'video-frame' && videoBitmap !== undefined) {
            const video = paintVideoVisual(node, videoBitmap);
            replaceVisual(existing, video.visual);
            existing.videoCanvas = video.videoCanvas;
            existing.videoTexture = video.videoTexture;
          } else
            replaceVisual(
              existing,
              node.kind === 'text' ? paintTextVisual(node) : paintRectVisual(node),
            );
          existing.kind = node.kind;
        } else if (node.kind === 'video-frame' && videoBitmap !== undefined) {
          if (existing.visual instanceof Sprite)
            updateVideoTexture(existing, node, videoBitmap, writeBitmapToCanvas);
          else {
            const video = paintVideoVisual(node, videoBitmap);
            replaceVisual(existing, video.visual);
            existing.videoCanvas = video.videoCanvas;
            existing.videoTexture = video.videoTexture;
          }
        } else if (node.kind === 'text') {
          const wantsSpanContainer = node.spans !== undefined && node.spans.length > 1;
          if (wantsSpanContainer && isSpanTextContainer(existing.visual)) {
            updateTextSpanVisual(existing.visual, node, fontTextureGeneration);
          } else if (!wantsSpanContainer && existing.visual instanceof Text) {
            updateTextLayerVisual(existing.visual, node, fontTextureGeneration);
          } else {
            replaceVisual(existing, paintTextVisual(node));
          }
        } else if (existing.visual instanceof Graphics) {
          updateRectVisual(existing.visual, node);
        }
        if (node.kind === 'text') syncTextBackground(existing, node);
        else clearTextBackground(existing);
        updateLayerTransform(existing, node);
        syncCropMask(existing, node);
        syncLayerEffects(existing, node);
        if (node.kind === 'text') ensureTextFontsReady(existing, node);
        reused += 1;
      }
      drawCalls += 1;
    }
    // Layers with the same zIndex draw in child order. The frame lists them in draw order (the video under the
    // overlays), but a layer created on a later frame is appended at the end: the Monitor paints the title first
    // and the decoded video a moment later, so the opaque video ended up above the title. Put each layer at the
    // position its node has in this frame, so equal layers keep the frame's order.
    let nextChildIndex = 0;
    for (const { node } of drawNodes) {
      if (node.kind === 'transition') continue;
      const layer = spriteMap.get(node.id);
      if (layer === undefined || layer.parent !== layers) continue;
      if (layers.getChildIndex(layer) !== nextChildIndex)
        layers.setChildIndex(layer, nextChildIndex);
      nextChildIndex += 1;
    }
    for (const [id, layer] of spriteMap) {
      if (!seen.has(id)) {
        destroyLayerResources(layer);
        layer.destroy({ children: true });
        spriteMap.delete(id);
      }
    }
    // Hide clip video layers that are being blended by an active transition.
    const hiddenClipIds = new Set<string>();
    for (const { node } of transitionNodes) {
      hiddenClipIds.add(node.leftClipId);
      hiddenClipIds.add(node.rightClipId);
    }
    for (const [id, layer] of spriteMap) {
      if (hiddenClipIds.has(id)) layer.visible = false;
      else if (layer.visible === false) layer.visible = true;
    }

    // Paint transitions in their own layer (dual-texture gl-transitions when bitmaps exist).
    const seenTransitionIds = new Set<string>();
    for (const { node } of transitionNodes) {
      seenTransitionIds.add(node.id);
      // Pixi returns null (not undefined) when no child matches the label (F-01 follow-up).
      const existing = transitionLayer.getChildByName(`transition:${node.id}`) as
        TransitionLayerContainer | null | undefined;
      if (existing === null || existing === undefined) {
        const container = createTransitionLayer(node, videoBitmaps, writeBitmapToCanvas);
        transitionLayer.addChild(container);
      } else {
        updateTransitionLayer(existing, node, videoBitmaps, writeBitmapToCanvas);
      }
      drawCalls += 1;
    }
    for (const child of [...transitionLayer.children]) {
      const name = child.name;
      if (
        typeof name === 'string' &&
        name.startsWith('transition:') &&
        !seenTransitionIds.has(name.slice('transition:'.length))
      ) {
        destroyTransitionLayer(child as TransitionLayerContainer);
      }
    }
    return { drawCalls, created, reused };
  };

  return {
    get canvas() {
      return app.canvas;
    },
    get width() {
      return frameWidth;
    },
    get height() {
      return frameHeight;
    },
    get resolution() {
      return frameResolution;
    },
    setPixelScale(nextPixelScale: number | undefined): void {
      assertAlive();
      const next = normalizePixelScale(nextPixelScale);
      if (next === pixelScale) return;
      pixelScale = next;
      redraw();
    },
    setView(
      nextView: BrowserPixiMonitorView | undefined,
      nextSurface?: BrowserPixiSurfaceSize,
      nextPixelScale?: number,
    ): void {
      assertAlive();
      const scale = nextPixelScale === undefined ? pixelScale : normalizePixelScale(nextPixelScale);
      const view =
        nextView === undefined || nextSurface === undefined
          ? undefined
          : { zoom: nextView.zoom, panX: nextView.panX, panY: nextView.panY };
      const size =
        view === undefined
          ? undefined
          : {
              width: Math.max(1, Math.round(nextSurface!.width)),
              height: Math.max(1, Math.round(nextSurface!.height)),
            };
      if (
        view?.zoom === monitorView?.zoom &&
        view?.panX === monitorView?.panX &&
        view?.panY === monitorView?.panY &&
        size?.width === surface?.width &&
        size?.height === surface?.height &&
        scale === pixelScale
      )
        return;
      const wasActive = viewActive();
      monitorView = view;
      surface = size;
      pixelScale = scale;
      if (wasActive && !viewActive() && canvasStyle !== undefined) {
        canvasStyle.width = '';
        canvasStyle.height = '';
      }
      redraw();
    },
    nodeBounds(id: string): NodeBounds | undefined {
      if (disposed) return undefined;
      const layer = spriteMap.get(id);
      const node = layer?.node;
      if (layer === undefined || node === undefined) return undefined;
      return nodeBoundsFromBox(id, node.transform, layerLocalBox(layer, node));
    },
    readPixels(maxWidth = 640, maxHeight = 360, region) {
      if (disposed || frameWidth <= 0 || frameHeight <= 0) return undefined;
      const scale = Math.min(1, maxWidth / frameWidth, maxHeight / frameHeight);
      const width = Math.max(1, Math.round(frameWidth * scale));
      const height = Math.max(1, Math.round(frameHeight * scale));
      // A window is cut out of the same grid: the whole read-back is drawn
      // shifted by the window's corner and only the window is kept.
      let left = 0;
      let top = 0;
      let copyWidth = width;
      let copyHeight = height;
      if (region !== undefined) {
        const cellsX = width / frameWidth;
        const cellsY = height / frameHeight;
        left = Math.max(0, Math.min(width - 1, Math.floor(region.x * cellsX)));
        top = Math.max(0, Math.min(height - 1, Math.floor(region.y * cellsY)));
        copyWidth = Math.max(
          1,
          Math.min(width, Math.ceil((region.x + region.width) * cellsX)) - left,
        );
        copyHeight = Math.max(
          1,
          Math.min(height, Math.ceil((region.y + region.height) * cellsY)) - top,
        );
      }
      // Use the same software readback surface in the Window and in a Worker.
      // The DOM and offscreen 2D implementations round fractional resampling
      // differently even when the underlying WebGL pixels are identical.
      const copy =
        typeof OffscreenCanvas === 'function'
          ? new OffscreenCanvas(copyWidth, copyHeight)
          : createAuxiliaryCanvas();
      copy.width = copyWidth;
      copy.height = copyHeight;
      const context = copy.getContext('2d', { willReadFrequently: true });
      if (context === null) return undefined;
      if (monitorView !== undefined && surface !== undefined) {
        // Separate Fit read-back: draw the whole frame at the top-left of the
        // canvas, copy it, then put the user's view back.
        const fit = Math.min(surface.width / frameWidth, surface.height / frameHeight);
        app.stage.position.set(0, 0);
        app.stage.scale.set(fit);
        app.renderer.render(app.stage);
        const sourceWidth = Math.max(1, frameWidth * fit * frameResolution);
        const sourceHeight = Math.max(1, frameHeight * fit * frameResolution);
        context.drawImage(app.canvas, 0, 0, sourceWidth, sourceHeight, -left, -top, width, height);
        applyStageTransform();
        app.renderer.render(app.stage);
      } else {
        context.drawImage(app.canvas, -left, -top, width, height);
      }
      const image = context.getImageData(0, 0, copyWidth, copyHeight);
      if (region === undefined) return { width, height, data: image.data };
      return {
        width: copyWidth,
        height: copyHeight,
        data: image.data,
        left,
        top,
        gridWidth: width,
        gridHeight: height,
      };
    },
    render(
      frame: RenderFrameIR,
      videoBitmaps: ReadonlyMap<string, BrowserVideoFrameBitmap> = new Map(),
    ): BrowserPixiRenderStats {
      assertAlive();
      validateRenderFrameIR(frame);
      const { width, height } = frame.viewport;
      frameWidth = width;
      frameHeight = height;
      layout();
      background
        .clear()
        .rect(0, 0, width, height)
        .fill({ color: rgbaToHex(frame.background), alpha: frame.background.a / 255 });
      const resolvedLut = resolveColorLut(frame.colorGrade);
      const gradeKey = `${colorGradeSignature(frame.colorGrade)}\n${colorLutStateKey(frame.colorGrade, resolvedLut)}`;
      if (gradeKey !== lastGradeKey) {
        lastGradeKey = gradeKey;
        const gradeFilter = buildPixiColorGradeFilter(frame.colorGrade, resolvedLut);
        const previousGradeFilter = masterGradeFilter;
        masterGradeFilter = gradeFilter;
        content.filters = gradeFilter === undefined ? null : [gradeFilter];
        if (previousGradeFilter !== gradeFilter) disposePixiColorGradeFilter(previousGradeFilter);
      }
      const { drawCalls, created, reused } = paint(frame, videoBitmaps);
      if (options.autoStart !== true) app.renderer.render(app.stage);
      return { width: frameWidth, height: frameHeight, drawCalls, created, reused };
    },
    destroy(): void {
      if (disposed) return;
      disposed = true;
      app.canvas.removeEventListener?.('webglcontextrestored', onContextRestored);
      canvasFonts?.removeEventListener('loadingdone', refreshTextForLoadedFonts);
      disposePixiColorGradeFilter(masterGradeFilter);
      content.filters = null;
      for (const layer of spriteMap.values()) destroyLayerResources(layer);
      spriteMap.clear();
      for (const child of [...transitionLayer.children]) {
        destroyTransitionLayer(child as TransitionLayerContainer);
      }
      // Pixi's boolean `true` destroy shorthand also releases its process-wide
      // resource pools. Multiple preview renderers can briefly coexist while
      // React replaces a panel, so clearing those shared pools here invalidates
      // CanvasText textures that still belong to the surviving renderer.
      app.destroy({ removeView: true }, { children: true, texture: true, textureSource: true });
    },
  };
}

export function colorLutStateKey(
  grade: ColorGradeIR | undefined,
  lut: ParsedCubeLut | undefined,
): string {
  const lutRef = grade?.lut;
  if (lutRef?.assetId === undefined && lutRef?.sha256 === undefined) return '';
  return `${lutRef.assetId ?? ''}:${lutRef.sha256 ?? ''}:${lut === undefined ? 'pending' : 'ready'}`;
}

interface TransitionLayerContainer extends Container {
  fromCanvas?: PixiCanvas | undefined;
  fromTexture?: Texture | undefined;
  toCanvas?: PixiCanvas | undefined;
  toTexture?: Texture | undefined;
  sprite?: Sprite | undefined;
  overlay?: Graphics | undefined;
  glHandle?: GlTransitionFilterHandle | undefined;
  shaderId?: string | undefined;
}

function createTransitionLayer(
  node: TransitionNode,
  videoBitmaps: ReadonlyMap<string, BrowserVideoFrameBitmap>,
  writePixels: ReturnType<typeof createImageDataWriter>,
): TransitionLayerContainer {
  const container = new Container() as TransitionLayerContainer;
  container.name = `transition:${node.id}`;
  container.zIndex = node.zIndex;
  updateTransitionLayer(container, node, videoBitmaps, writePixels);
  return container;
}

function destroyTransitionLayer(container: TransitionLayerContainer): void {
  container.glHandle?.destroy();
  container.fromTexture?.destroy(true);
  container.toTexture?.destroy(true);
  if (container.fromCanvas !== undefined) {
    container.fromCanvas.width = 0;
    container.fromCanvas.height = 0;
    container.fromCanvas = undefined;
  }
  if (container.toCanvas !== undefined) {
    container.toCanvas.width = 0;
    container.toCanvas.height = 0;
    container.toCanvas = undefined;
  }
  container.destroy({ children: true });
}

function ensureBitmapTexture(
  canvas: PixiCanvas | undefined,
  texture: Texture | undefined,
  bitmap: BrowserVideoFrameBitmap,
  writePixels: ReturnType<typeof createImageDataWriter>,
): { canvas: PixiCanvas; texture: Texture } {
  const nextCanvas = canvas ?? createAuxiliaryCanvas();
  if (nextCanvas.width !== bitmap.width || nextCanvas.height !== bitmap.height) {
    nextCanvas.width = bitmap.width;
    nextCanvas.height = bitmap.height;
  }
  const context = nextCanvas.getContext('2d');
  if (context === null)
    throw new Error(`${BROWSER_PACKAGE_ENTRY}: transition canvas 2d unavailable`);
  writePixels(context, bitmap.width, bitmap.height, bitmap.data);
  const nextTexture = texture ?? Texture.from(nextCanvas, true);
  nextTexture.source.update();
  return { canvas: nextCanvas, texture: nextTexture };
}

function updateTransitionLayer(
  container: TransitionLayerContainer,
  node: TransitionNode,
  videoBitmaps: ReadonlyMap<string, BrowserVideoFrameBitmap>,
  writePixels: ReturnType<typeof createImageDataWriter>,
): void {
  const fromBitmap = videoBitmaps.get(node.leftClipId);
  const toBitmap = videoBitmaps.get(node.rightClipId);
  const canBlend =
    fromBitmap !== undefined &&
    toBitmap !== undefined &&
    dualTextureBitmapsReady(node.leftClipId, node.rightClipId, videoBitmaps);

  if (!canBlend || fromBitmap === undefined || toBitmap === undefined) {
    container.glHandle?.destroy();
    container.glHandle = undefined;
    container.sprite?.destroy();
    container.sprite = undefined;
    if (container.overlay === undefined) {
      const overlay = new Graphics();
      overlay.label = `transition:${node.id}:overlay`;
      container.addChild(overlay);
      container.overlay = overlay;
    }
    paintTransitionOverlay(container.overlay, node);
    return;
  }

  if (container.overlay !== undefined) {
    container.overlay.destroy();
    container.overlay = undefined;
  }

  const from = ensureBitmapTexture(
    container.fromCanvas,
    container.fromTexture,
    fromBitmap,
    writePixels,
  );
  container.fromCanvas = from.canvas;
  container.fromTexture = from.texture;
  const to = ensureBitmapTexture(container.toCanvas, container.toTexture, toBitmap, writePixels);
  container.toCanvas = to.canvas;
  container.toTexture = to.texture;

  if (container.sprite === undefined) {
    const sprite = new Sprite(from.texture);
    sprite.label = `transition:${node.id}:sprite`;
    container.addChild(sprite);
    container.sprite = sprite;
  } else {
    container.sprite.texture = from.texture;
  }
  container.sprite.width = node.width;
  container.sprite.height = node.height;

  if (container.glHandle === undefined || container.shaderId !== node.shaderId) {
    container.glHandle?.destroy();
    container.glHandle = createGlTransitionFilter(node.shaderId, node.params);
    container.shaderId = node.shaderId;
    container.sprite.filters =
      container.glHandle === undefined ? null : [container.glHandle.filter];
  }

  if (container.glHandle !== undefined) {
    container.glHandle.setToTexture(to.texture);
    container.glHandle.setProgress(node.progress);
    container.glHandle.setRatio(node.width / Math.max(1, node.height));
    // Always set params, even when none are stored, so cleared vector overrides return to defaults.
    container.glHandle.setParams(node.params ?? {});
  } else {
    // Unknown shader — soft crossfade fallback in CPU-ish style via sprite alpha.
    container.sprite.alpha = 1 - node.progress;
  }
}

function paintTransitionOverlay(graphic: Graphics, node: TransitionNode): void {
  graphic.clear();
  const progress = Math.min(1, Math.max(0, node.progress));
  // Fallback when A/B bitmaps are not yet available: soft dissolve plate.
  graphic.rect(0, 0, node.width, node.height).fill({ color: 0x000000, alpha: progress * 0.35 });
}

function rgbaToHex(color: Rgba): number {
  return ((color.r & 0xff) << 16) | ((color.g & 0xff) << 8) | (color.b & 0xff);
}

function rgbaToHexString(color: Rgba): string {
  const toHex = (n: number): string => n.toString(16).padStart(2, '0');
  return `#${toHex(color.r)}${toHex(color.g)}${toHex(color.b)}`;
}
