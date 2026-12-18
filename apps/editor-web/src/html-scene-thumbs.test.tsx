// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  FIRST_PARTY_SCENES,
  findFirstPartyScene,
  type FirstPartyScenePackage,
} from '@joy-media/html-scene-runtime/first-party';
import type * as HtmlSceneRuntimeBrowser from '@joy-media/html-scene-runtime/browser';

const createScenePreviewHostMock = vi.fn();

vi.mock('@joy-media/html-scene-runtime/browser', async (importOriginal) => {
  const actual = await importOriginal<typeof HtmlSceneRuntimeBrowser>();
  return {
    ...actual,
    createScenePreviewHost: (...args: unknown[]) => createScenePreviewHostMock(...args),
  };
});

import {
  TEMPLATE_THUMB_ASPECT,
  TEMPLATE_THUMB_CACHE_VERSION,
  TEMPLATE_THUMB_HEIGHT,
  TEMPLATE_THUMB_WIDTH,
  bitmapToCardDataUrl,
  clearFirstPartySceneThumbCache,
  focusCardTransform,
  getFirstPartySceneThumbEntry,
  getFirstPartySceneThumbUrl,
  isCurrentTemplateThumbCacheKey,
  peekFirstPartySceneThumbEntry,
  sceneCaptureDimensions,
  templateThumbCacheKey,
  templateThumbDimensions,
} from './html-scene-thumbs.js';
import { TemplatePreviewThumb } from './TemplatesPanel.js';
import { CONTENT_TEMPLATES } from './content-template-catalog.js';

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

interface MockCanvasCall {
  readonly width: number;
  readonly height: number;
  readonly drawCalls: Array<readonly [number, number, number, number]>;
}

function installCanvasMocks(): MockCanvasCall[] {
  const created: MockCanvasCall[] = [];
  if (typeof globalThis.ImageData === 'undefined') {
    (globalThis as unknown as { ImageData: unknown }).ImageData = class MockImageData {
      readonly width: number;
      readonly height: number;
      readonly data: Uint8ClampedArray;
      constructor(data: Uint8ClampedArray, width: number, height: number) {
        this.data = data;
        this.width = width;
        this.height = height;
      }
    };
  }
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(function (
    this: HTMLCanvasElement,
    contextId: string,
  ) {
    if (contextId !== '2d') return null;
    const drawCalls: Array<readonly [number, number, number, number]> = [];
    const readWidth = () => this.width;
    const readHeight = () => this.height;
    const record: MockCanvasCall = {
      get width() {
        return readWidth();
      },
      get height() {
        return readHeight();
      },
      drawCalls,
    };
    created.push(record);
    return {
      fillStyle: '',
      putImageData: vi.fn(),
      fillRect: vi.fn(),
      drawImage: vi.fn((_src: unknown, dx: number, dy: number, dw: number, dh: number) => {
        drawCalls.push([dx, dy, dw, dh]);
      }),
    } as unknown as CanvasRenderingContext2D;
  } as unknown as HTMLCanvasElement['getContext']);
  vi.spyOn(HTMLCanvasElement.prototype, 'toDataURL').mockImplementation(function (
    this: HTMLCanvasElement,
  ) {
    return `data:image/png;base64,${this.width}x${this.height}`;
  });
  return created;
}

function createFakeHost(options: {
  readonly scene: FirstPartyScenePackage;
  readonly parent?: HTMLElement;
  readonly onCapture?: (
    width: number,
    height: number,
  ) => Promise<{ width: number; height: number; data: Uint8ClampedArray }>;
}) {
  const iframe = document.createElement('iframe');
  iframe.style.width = `${options.scene.manifest.viewport.width}px`;
  iframe.style.height = `${options.scene.manifest.viewport.height}px`;
  iframe.style.transformOrigin = '0 0';
  if (options.parent) options.parent.appendChild(iframe);
  return {
    instanceId: `fake-${options.scene.id}`,
    iframe,
    session: {},
    ready: Promise.resolve(),
    update: vi.fn(() => true),
    capture: vi.fn(async (width: number, height: number) => {
      if (options.onCapture) return options.onCapture(width, height);
      return { width, height, data: new Uint8ClampedArray(width * height * 4) };
    }),
    destroy: vi.fn(() => {
      iframe.remove();
    }),
  };
}

describe('html-scene-thumbs (1B-07: versioned 16:9 template previews)', () => {
  let root: Root | undefined;
  let container: HTMLDivElement | undefined;

  beforeEach(() => {
    clearFirstPartySceneThumbCache();
    createScenePreviewHostMock.mockReset();
    vi.spyOn(globalThis, 'requestAnimationFrame').mockImplementation((cb) => {
      return window.setTimeout(() => cb(performance.now()), 0);
    });
    vi.spyOn(globalThis, 'cancelAnimationFrame').mockImplementation((id) => {
      window.clearTimeout(id);
    });
  });

  afterEach(() => {
    act(() => root?.unmount());
    container?.remove();
    root = undefined;
    container = undefined;
    vi.restoreAllMocks();
  });

  it('produces true 16:9 320×180 dimensions rather than 9:16 portrait crops', () => {
    const dims = templateThumbDimensions();
    expect(dims).toEqual({ width: 320, height: 180 });
    expect(dims.width / dims.height).toBeCloseTo(TEMPLATE_THUMB_ASPECT, 6);
    expect(dims.width).toBeGreaterThan(dims.height);
    expect(templateThumbDimensions(180)).toEqual({
      width: TEMPLATE_THUMB_WIDTH,
      height: TEMPLATE_THUMB_HEIGHT,
    });
  });

  it('keeps the entire authored title/focus rectangle inside 320×180 for every first-party scene and agrees between still and hover', () => {
    for (const scene of FIRST_PARTY_SCENES) {
      const vp = scene.manifest.viewport;
      const hoverTransform = focusCardTransform(
        vp.width,
        vp.height,
        TEMPLATE_THUMB_WIDTH,
        TEMPLATE_THUMB_HEIGHT,
        scene.previewFocus,
      );

      // Verify full authored focus rect stays strictly inside [0, 320] x [0, 180]
      const left = scene.previewFocus.x * vp.width * hoverTransform.scale + hoverTransform.tx;
      const right =
        (scene.previewFocus.x + scene.previewFocus.w) * vp.width * hoverTransform.scale +
        hoverTransform.tx;
      const top = scene.previewFocus.y * vp.height * hoverTransform.scale + hoverTransform.ty;
      const bottom =
        (scene.previewFocus.y + scene.previewFocus.h) * vp.height * hoverTransform.scale +
        hoverTransform.ty;

      expect(left, `${scene.id} left`).toBeGreaterThanOrEqual(-0.01);
      expect(right, `${scene.id} right`).toBeLessThanOrEqual(TEMPLATE_THUMB_WIDTH + 0.01);
      expect(top, `${scene.id} top`).toBeGreaterThanOrEqual(-0.01);
      expect(bottom, `${scene.id} bottom`).toBeLessThanOrEqual(TEMPLATE_THUMB_HEIGHT + 0.01);

      // Verify downsampled capture bitmap transform maps the focus rect identically (still === hover)
      const cap = sceneCaptureDimensions(vp, TEMPLATE_THUMB_HEIGHT, scene.previewFocus);
      const stillTransform = focusCardTransform(
        cap.width,
        cap.height,
        TEMPLATE_THUMB_WIDTH,
        TEMPLATE_THUMB_HEIGHT,
        scene.previewFocus,
      );
      const stillLeft = scene.previewFocus.x * cap.width * stillTransform.scale + stillTransform.tx;
      const stillRight =
        (scene.previewFocus.x + scene.previewFocus.w) * cap.width * stillTransform.scale +
        stillTransform.tx;
      const stillTop = scene.previewFocus.y * cap.height * stillTransform.scale + stillTransform.ty;
      const stillBottom =
        (scene.previewFocus.y + scene.previewFocus.h) * cap.height * stillTransform.scale +
        stillTransform.ty;

      expect(stillLeft, `${scene.id} still vs hover left`).toBeCloseTo(left, 2);
      expect(stillRight, `${scene.id} still vs hover right`).toBeCloseTo(right, 2);
      expect(stillTop, `${scene.id} still vs hover top`).toBeCloseTo(top, 2);
      expect(stillBottom, `${scene.id} still vs hover bottom`).toBeCloseTo(bottom, 2);
    }
  });

  it('draws a 320×180 landscape bitmap via bitmapToCardDataUrl without clipping focus width', () => {
    const canvases = installCanvasMocks();
    const scene = findFirstPartyScene('joy.firstparty.title-cinematic')!;
    const result = bitmapToCardDataUrl(
      { width: 360, height: 640, data: new Uint8ClampedArray(360 * 640 * 4) },
      TEMPLATE_THUMB_HEIGHT,
      scene.previewFocus,
    );

    expect(result.width).toBe(320);
    expect(result.height).toBe(180);
    expect(result.url).toBe('data:image/png;base64,320x180');
    const cardCanvas = canvases[1]!;
    expect(cardCanvas.width).toBe(320);
    expect(cardCanvas.height).toBe(180);
    expect(cardCanvas.drawCalls).toHaveLength(1);
    const [dx, dy, dw, dh] = cardCanvas.drawCalls[0]!;
    // Projected focus rect inside the drawn bitmap must lie inside [0, 320] x [0, 180]
    expect(dx + scene.previewFocus.x * dw).toBeGreaterThanOrEqual(0);
    expect(dx + (scene.previewFocus.x + scene.previewFocus.w) * dw).toBeLessThanOrEqual(320.01);
    expect(dy + scene.previewFocus.y * dh).toBeGreaterThanOrEqual(0);
    expect(dy + (scene.previewFocus.y + scene.previewFocus.h) * dh).toBeLessThanOrEqual(180.01);
  });

  it('versions cache keys to invalidate legacy portrait captures and drops late captures after cache invalidation', async () => {
    installCanvasMocks();
    const scene = findFirstPartyScene('joy.firstparty.title')!;
    const legacyPortraitKey = `${scene.id}@240`;
    const versionedKey = templateThumbCacheKey(scene.id, TEMPLATE_THUMB_HEIGHT, scene.previewFocus);
    expect(isCurrentTemplateThumbCacheKey(legacyPortraitKey)).toBe(false);
    expect(isCurrentTemplateThumbCacheKey(versionedKey)).toBe(true);
    expect(versionedKey).toContain(TEMPLATE_THUMB_CACHE_VERSION);
    expect(versionedKey).toContain('320x180');

    let resolveSlowCapture!: (bitmap: {
      width: number;
      height: number;
      data: Uint8ClampedArray;
    }) => void;
    createScenePreviewHostMock.mockImplementationOnce((opts: { scene: FirstPartyScenePackage }) =>
      createFakeHost({
        scene: opts.scene,
        onCapture: () =>
          new Promise((resolve) => {
            resolveSlowCapture = resolve;
          }),
      }),
    );

    const stalePromise = getFirstPartySceneThumbEntry(scene.id, TEMPLATE_THUMB_HEIGHT);
    // Allow waitTwoFrames() to complete so host.capture() is in flight
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(typeof resolveSlowCapture).toBe('function');
    // Invalidate cache while capture is still in flight
    clearFirstPartySceneThumbCache();
    resolveSlowCapture({ width: 540, height: 960, data: new Uint8ClampedArray(540 * 960 * 4) });
    const staleResult = await stalePromise;
    expect(staleResult).toBeUndefined();
    expect(peekFirstPartySceneThumbEntry(scene.id, TEMPLATE_THUMB_HEIGHT)).toBeUndefined();

    // Fresh capture commits versioned 320x180 entry
    createScenePreviewHostMock.mockImplementationOnce((opts: { scene: FirstPartyScenePackage }) =>
      createFakeHost({ scene: opts.scene }),
    );
    const fresh = await getFirstPartySceneThumbEntry(scene.id, TEMPLATE_THUMB_HEIGHT);
    expect(fresh).toBeDefined();
    expect(fresh?.version).toBe(TEMPLATE_THUMB_CACHE_VERSION);
    expect(fresh?.width).toBe(320);
    expect(fresh?.height).toBe(180);
    expect(fresh?.aspectRatio).toBeCloseTo(16 / 9, 6);
    expect(peekFirstPartySceneThumbEntry(scene.id, TEMPLATE_THUMB_HEIGHT)?.url).toBe(fresh?.url);
  });

  it('prevents a late capture from populating a switched template and aligns hover iframe transform with still framing', async () => {
    installCanvasMocks();
    const firstTemplate = CONTENT_TEMPLATES.find((t) =>
      t.actions.some((a) => a.kind === 'html-scene' && a.sceneId === 'joy.firstparty.title'),
    )!;
    const secondTemplate = CONTENT_TEMPLATES.find((t) =>
      t.actions.some(
        (a) => a.kind === 'html-scene' && a.sceneId === 'joy.firstparty.lower-third-bar',
      ),
    )!;
    expect(firstTemplate).toBeDefined();
    expect(secondTemplate).toBeDefined();

    let resolveFirst!: (bitmap: { width: number; height: number; data: Uint8ClampedArray }) => void;
    let resolveSecond!: (bitmap: {
      width: number;
      height: number;
      data: Uint8ClampedArray;
    }) => void;

    createScenePreviewHostMock.mockImplementation(
      (opts: { scene: FirstPartyScenePackage; parent?: HTMLElement; placement?: string }) => {
        if (opts.placement === 'inline') {
          return createFakeHost({
            scene: opts.scene,
            ...(opts.parent === undefined ? {} : { parent: opts.parent }),
          });
        }
        return createFakeHost({
          scene: opts.scene,
          onCapture: (w, h) =>
            new Promise((resolve) => {
              if (opts.scene.id === 'joy.firstparty.title') {
                resolveFirst = () =>
                  resolve({ width: w, height: h, data: new Uint8ClampedArray(w * h * 4) });
              } else {
                resolveSecond = () =>
                  resolve({ width: w, height: h, data: new Uint8ClampedArray(w * h * 4) });
              }
            }),
        });
      },
    );

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    await act(async () => {
      root?.render(<TemplatePreviewThumb template={firstTemplate} />);
      await new Promise((resolve) => setTimeout(resolve, 25));
    });
    expect(container.querySelector('img')).toBeNull();

    // Switch card to second template before first capture resolves
    await act(async () => {
      root?.render(<TemplatePreviewThumb template={secondTemplate} />);
      await new Promise((resolve) => setTimeout(resolve, 25));
    });

    // Late resolution of first template MUST NOT populate second template's card
    await act(async () => {
      resolveFirst({ width: 540, height: 960, data: new Uint8ClampedArray(540 * 960 * 4) });
      for (let attempt = 0; attempt < 40 && typeof resolveSecond !== 'function'; attempt += 1) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
    });
    expect(container.querySelector('img')).toBeNull();
    expect(
      container.querySelector('.template-card-preview')?.getAttribute('data-thumb-scene-id'),
    ).toBe('joy.firstparty.lower-third-bar');

    // Resolve second template -> renders 320x180 still
    expect(typeof resolveSecond).toBe('function');
    await act(async () => {
      resolveSecond({ width: 540, height: 960, data: new Uint8ClampedArray(540 * 960 * 4) });
      for (
        let attempt = 0;
        attempt < 40 && container?.querySelector('img.template-card-preview-img') === null;
        attempt += 1
      ) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
    });
    const img = container.querySelector<HTMLImageElement>('img.template-card-preview-img');
    expect(img).not.toBeNull();
    expect(img?.width).toBe(320);
    expect(img?.height).toBe(180);

    // Hovering mounts live iframe at full viewport with the exact same focusCardTransform
    const previewEl = container.querySelector<HTMLDivElement>('.template-card-preview')!;
    await act(async () => {
      previewEl.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
      await Promise.resolve();
    });
    const iframe = container.querySelector<HTMLIFrameElement>('iframe');
    expect(iframe).not.toBeNull();
    const secondScene = findFirstPartyScene('joy.firstparty.lower-third-bar')!;
    const expected = focusCardTransform(
      secondScene.manifest.viewport.width,
      secondScene.manifest.viewport.height,
      TEMPLATE_THUMB_WIDTH,
      TEMPLATE_THUMB_HEIGHT,
      secondScene.previewFocus,
    );
    expect(iframe?.style.width).toBe(`${secondScene.manifest.viewport.width}px`);
    expect(iframe?.style.height).toBe(`${secondScene.manifest.viewport.height}px`);
    expect(iframe?.style.transform).toBe(
      `translate(${expected.tx}px, ${expected.ty}px) scale(${expected.scale})`,
    );

    // Confirm getFirstPartySceneThumbUrl returns cached URL immediately on repeat call
    const cachedUrl = await getFirstPartySceneThumbUrl('joy.firstparty.lower-third-bar');
    expect(cachedUrl).toBe('data:image/png;base64,320x180');
  });
});
