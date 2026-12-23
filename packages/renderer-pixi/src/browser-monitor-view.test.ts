import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as Pixi from 'pixi.js';
import { CanvasTextMetrics } from 'pixi.js';
import type { ColorGradeIR, RenderFrameIR } from '@joy-media/render-ir';
import { createBrowserPixiRenderer, waitForFrameTextFonts } from './browser.js';
import { pixiTextDirectionOf } from './pixi-text-direction.js';

/**
 * The real Pixi Application needs a GPU context, which a Node test does not
 * have. Every other Pixi class stays real; only the Application is replaced by
 * a stand-in whose canvas backing store follows `renderer.resize(w, h, r)`
 * exactly like Pixi's (w * r by h * r device pixels).
 */
const harness = vi.hoisted(() => ({
  /** Largest drawing buffer the fake browser hands out (per side). */
  maxDrawingBuffer: Number.POSITIVE_INFINITY,
  resizeCalls: 0,
  renders: 0,
  persianFontReady: false,
  renderedText: [] as Array<{
    label: string;
    text: string;
    styleKey: string;
    visible: boolean;
    style: object;
  }>,
  stage: undefined as Pixi.Container | undefined,
}));

vi.mock('pixi.js', async (importOriginal) => {
  const actual = await importOriginal<typeof Pixi>();
  class FakeApplication {
    readonly canvas = Object.assign(new EventTarget(), {
      width: 0,
      height: 0,
      style: { width: '', height: '' },
    });
    readonly stage = new actual.Container();
    readonly renderer = {
      resolution: 1,
      gl: {
        get drawingBufferWidth(): number {
          return 0;
        },
        get drawingBufferHeight(): number {
          return 0;
        },
      },
      resize: (width: number, height: number, resolution = 1): void => {
        harness.resizeCalls += 1;
        this.canvas.width = Math.round(width * resolution);
        this.canvas.height = Math.round(height * resolution);
        this.renderer.resolution = resolution;
      },
      render: (): void => {
        harness.renders += 1;
        const renderedText: typeof harness.renderedText = [];
        const visit = (node: unknown): void => {
          if (typeof node !== 'object' || node === null) return;
          const displayObject = node as {
            children?: readonly unknown[];
            label?: unknown;
            text?: unknown;
            styleKey?: unknown;
            visible?: unknown;
            style?: unknown;
          };
          if (
            typeof displayObject.label === 'string' &&
            typeof displayObject.text === 'string' &&
            typeof displayObject.styleKey === 'string' &&
            typeof displayObject.style === 'object' &&
            displayObject.style !== null
          ) {
            renderedText.push({
              label: displayObject.label,
              text: displayObject.text,
              styleKey: displayObject.styleKey,
              visible: displayObject.visible !== false,
              style: displayObject.style,
            });
          }
          displayObject.children?.forEach(visit);
        };
        visit(this.stage);
        harness.renderedText = renderedText;
      },
    };
    constructor() {
      const canvas = this.canvas;
      Object.defineProperty(this.renderer, 'gl', {
        value: {
          get drawingBufferWidth(): number {
            return Math.min(canvas.width, harness.maxDrawingBuffer);
          },
          get drawingBufferHeight(): number {
            return Math.min(canvas.height, harness.maxDrawingBuffer);
          },
        },
      });
    }
    async init(options: { width: number; height: number; resolution: number }): Promise<void> {
      harness.stage = this.stage;
      this.renderer.resize(options.width, options.height, options.resolution);
    }
    destroy(): void {}
  }
  return { ...actual, Application: FakeApplication };
});

const frame = (width: number, height: number): RenderFrameIR => ({
  version: 1,
  compositionId: 'root',
  timeUs: 0,
  viewport: { width, height, dpr: 1 },
  background: { r: 0, g: 0, b: 0, a: 255 },
  nodes: [],
});

function stubTextMetrics(): void {
  vi.spyOn(CanvasTextMetrics, 'measureText').mockImplementation((text, style) => {
    const content = String(text ?? '');
    const fontSize = Number(style?.fontSize ?? 16);
    const width = [...content].length * fontSize * 0.5;
    return {
      text: content,
      style,
      width,
      height: fontSize * 1.2,
      lines: [content],
      lineWidths: [width],
      lineHeight: fontSize * 1.2,
      maxLineWidth: width,
      fontProperties: { ascent: fontSize * 0.8, descent: fontSize * 0.2, fontSize },
    } as unknown as ReturnType<typeof CanvasTextMetrics.measureText>;
  });
}

beforeEach(() => {
  vi.stubGlobal('document', {
    createElement: () => ({ getContext: () => null }),
  });
  harness.maxDrawingBuffer = Number.POSITIVE_INFINITY;
  harness.resizeCalls = 0;
  harness.renders = 0;
  harness.persianFontReady = false;
  harness.renderedText = [];
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('export safety (ADR-0046 B7)', () => {
  it('updates Monitor view and scale with one backing store resize', async () => {
    const renderer = await createBrowserPixiRenderer({ width: 1080, height: 1920 });
    const view = { zoom: 2, panX: -300, panY: -100 };
    const panel = { width: 800, height: 450 };
    const before = harness.resizeCalls;
    renderer.setView(view, panel, 1.75);
    expect(harness.resizeCalls - before).toBe(1);
    expect(renderer.canvas.width).toBe(1400);
    expect(renderer.canvas.height).toBe(788);
    renderer.setView(view, panel, 1.75);
    expect(harness.resizeCalls - before).toBe(1);
    renderer.destroy();
  });

  it('updates retained scene sprite bounds when its bitmap changes resolution', async () => {
    class Canvas {
      width = 300;
      height = 150;
      getContext() {
        return { putImageData() {} };
      }
    }
    class TestImageData {
      constructor(
        readonly data: Uint8ClampedArray,
        readonly width: number,
        readonly height: number,
      ) {}
    }
    vi.stubGlobal('HTMLCanvasElement', Canvas);
    vi.stubGlobal('ImageData', TestImageData);
    vi.stubGlobal('document', { createElement: () => new Canvas() });
    const renderer = await createBrowserPixiRenderer({ width: 1080, height: 1920 });
    const node = {
      id: 'scene',
      kind: 'video-frame' as const,
      zIndex: 0,
      opacity: 1,
      transform: { translateX: 0, translateY: 0, scaleX: 1, scaleY: 1 },
      width: 1080,
      height: 1920,
      sourceTimeUs: 0,
      color: { r: 0, g: 0, b: 0, a: 0 },
    };
    const renderBitmap = (width: number, height: number) =>
      renderer.render(
        { ...frame(1080, 1920), nodes: [node] },
        new Map([['scene', { width, height, data: new Uint8ClampedArray(width * height * 4) }]]),
      );
    renderBitmap(27, 48);
    const sprite = harness.stage?.getChildByLabel('video-frame:scene', true) as Pixi.Sprite;
    const texture = sprite.texture;
    expect(sprite.bounds.maxX).toBe(27);
    renderBitmap(151, 268);
    expect(harness.stage?.getChildByLabel('video-frame:scene', true)).toBe(sprite);
    expect(sprite.texture).toBe(texture);
    expect(sprite.bounds.maxX).toBe(151);
    expect(sprite.bounds.maxY).toBe(268);
    expect(sprite.width).toBeCloseTo(1080);
    expect(sprite.height).toBeCloseTo(1920);
    renderer.destroy();
  });
  it('keeps the export canvas at the composition width after another renderer calls setPixelScale(4)', async () => {
    const monitor = await createBrowserPixiRenderer({ resolution: 0.25 });
    monitor.setPixelScale(4);
    monitor.setView({ zoom: 2, panX: -300, panY: -100 }, { width: 800, height: 450 });
    monitor.render(frame(1920, 1080));
    expect(monitor.canvas.width).toBe(800 * 4);

    // Same construction as the export path in App.tsx.
    const exporter = await createBrowserPixiRenderer({ width: 1920, height: 1080, resolution: 1 });
    exporter.render(frame(1920, 1080));
    expect(exporter.canvas.width).toBe(1920);
    expect(exporter.canvas.height).toBe(1080);
    expect(exporter.resolution).toBe(1);

    // Further monitor changes still do not leak into the export instance.
    monitor.setPixelScale(8);
    monitor.render(frame(1920, 1080));
    exporter.render(frame(1920, 1080));
    expect(exporter.canvas.width).toBe(1920);
    monitor.destroy();
    exporter.destroy();
  });

  it('without a pixel scale or view, renders exactly as before: authored size, resolution clamped to [0.1, 2]', async () => {
    const renderer = await createBrowserPixiRenderer({ resolution: 3 });
    const stats = renderer.render(frame(1080, 1920));
    expect(stats.width).toBe(1080);
    expect(stats.height).toBe(1920);
    expect(renderer.resolution).toBe(2);
    expect(renderer.canvas.width).toBe(2160);
    renderer.destroy();
  });
});

describe('project LUT resolution', () => {
  it('resolves the LUT for a clip grade in the preview layer path', async () => {
    const grade: ColorGradeIR = {
      version: 2,
      enabled: true,
      lift: 0,
      gamma: 1,
      gain: 1,
      saturation: 1,
      lut: { assetId: 'lut-1', sha256: 'a'.repeat(64), intensity: 1 },
    };
    const resolvedLut = {
      size: 2,
      domainMin: [0, 0, 0] as const,
      domainMax: [1, 1, 1] as const,
      data: new Float32Array(24),
    };
    const resolveColorLut = vi.fn(() => resolvedLut);
    const renderer = await createBrowserPixiRenderer({ resolveColorLut });
    const videoFrame = {
      id: 'clip-1',
      kind: 'video-frame' as const,
      zIndex: 0,
      opacity: 1,
      transform: { translateX: 0, translateY: 0, scaleX: 1, scaleY: 1 },
      width: 16,
      height: 16,
      sourceTimeUs: 0,
      color: { r: 0, g: 0, b: 0, a: 255 },
      colorGrade: grade,
    };

    renderer.render({ ...frame(16, 16), nodes: [videoFrame] });

    expect(resolveColorLut).toHaveBeenCalledWith(grade);
    renderer.destroy();
  });

  it('warns when a hash-only master LUT reference cannot be resolved', async () => {
    const grade: ColorGradeIR = {
      version: 2,
      enabled: true,
      lift: 0,
      gamma: 1,
      gain: 1,
      saturation: 1,
      lut: { sha256: 'a'.repeat(64), intensity: 1 },
    };
    const resolveColorLut = vi.fn(() => undefined);
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const renderer = await createBrowserPixiRenderer({ resolveColorLut });

    renderer.render({ ...frame(16, 16), colorGrade: grade });

    expect(resolveColorLut).toHaveBeenCalledWith(grade);
    expect(warning).toHaveBeenCalledWith(
      'Custom color LUT could not be resolved; the LUT effect will be skipped.',
    );
    renderer.destroy();
  });

  it('warns when an asset-only clip LUT reference cannot be resolved', async () => {
    const grade: ColorGradeIR = {
      version: 2,
      enabled: true,
      lift: 0,
      gamma: 1,
      gain: 1,
      saturation: 1,
      lut: { assetId: 'lut-1', intensity: 1 },
    };
    const resolveColorLut = vi.fn(() => undefined);
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const renderer = await createBrowserPixiRenderer({ resolveColorLut });
    const videoFrame = {
      id: 'clip-1',
      kind: 'video-frame' as const,
      zIndex: 0,
      opacity: 1,
      transform: { translateX: 0, translateY: 0, scaleX: 1, scaleY: 1 },
      width: 16,
      height: 16,
      sourceTimeUs: 0,
      color: { r: 0, g: 0, b: 0, a: 255 },
      colorGrade: grade,
    };

    renderer.render({ ...frame(16, 16), nodes: [videoFrame] });

    expect(resolveColorLut).toHaveBeenCalledWith(grade);
    expect(warning).toHaveBeenCalledWith(
      "Custom color LUT 'lut-1' could not be resolved; the LUT effect will be skipped.",
    );
    renderer.destroy();
  });
});

describe('setPixelScale', () => {
  it('wins over options.resolution and is not clamped to 2', async () => {
    const renderer = await createBrowserPixiRenderer({ resolution: 0.25 });
    renderer.render(frame(1000, 500));
    expect(renderer.canvas.width).toBe(250);
    renderer.setPixelScale(3);
    expect(renderer.resolution).toBe(3);
    expect(renderer.canvas.width).toBe(3000);
    renderer.render(frame(1000, 500));
    expect(renderer.canvas.width).toBe(3000);
    renderer.setPixelScale(0.5);
    renderer.render(frame(1000, 500));
    expect(renderer.canvas.width).toBe(500);
    renderer.destroy();
  });

  it('keeps the 0.1 floor and returns to options.resolution when cleared', async () => {
    const renderer = await createBrowserPixiRenderer({ resolution: 0.5 });
    renderer.render(frame(1000, 500));
    renderer.setPixelScale(0.01);
    expect(renderer.resolution).toBeCloseTo(0.1, 12);
    renderer.setPixelScale(undefined);
    expect(renderer.resolution).toBe(0.5);
    expect(renderer.canvas.width).toBe(500);
    renderer.destroy();
  });

  it('falls back when the browser shrinks the drawing buffer', async () => {
    harness.maxDrawingBuffer = 4096;
    const renderer = await createBrowserPixiRenderer({ resolution: 1 });
    renderer.render(frame(1920, 1080));
    renderer.setPixelScale(4);
    expect(renderer.canvas.width).toBeLessThanOrEqual(4096);
    expect(renderer.resolution).toBeCloseTo(4096 / 1920, 6);
    renderer.destroy();
  });

  it('reuses a clamped drawing buffer across paints and retries after context recovery', async () => {
    harness.maxDrawingBuffer = 4096;
    const renderer = await createBrowserPixiRenderer();
    const visualFrame = frame(1920, 1080);
    renderer.render(visualFrame);
    renderer.setPixelScale(4);
    const effectiveResolution = renderer.resolution;
    const settledResizeCount = harness.resizeCalls;
    const previouslyPainted = harness.renders;

    for (let index = 0; index < 3; index += 1) renderer.render(visualFrame);

    expect(harness.resizeCalls).toBe(settledResizeCount);
    expect(harness.renders).toBe(previouslyPainted + 3);
    expect(renderer.resolution).toBe(effectiveResolution);
    expect(renderer.canvas.width).toBeLessThanOrEqual(4096);

    harness.maxDrawingBuffer = 8192;
    (renderer.canvas as unknown as EventTarget).dispatchEvent(new Event('webglcontextrestored'));
    renderer.render(visualFrame);
    expect(renderer.resolution).toBe(4);
    expect(renderer.canvas.width).toBe(7680);
    renderer.destroy();
  });

  it('checks the drawing buffer when explicit pixel scale equals the authored resolution', async () => {
    harness.maxDrawingBuffer = 1024;
    const renderer = await createBrowserPixiRenderer({ resolution: 1 });
    renderer.render(frame(1920, 1080));
    expect(renderer.canvas.width).toBe(1920);
    renderer.setPixelScale(1);
    expect(renderer.resolution).toBeCloseTo(1024 / 1920, 6);
    expect(renderer.canvas.width).toBe(1024);
    renderer.destroy();
  });

  it('does not redraw when the scale does not change', async () => {
    const renderer = await createBrowserPixiRenderer();
    renderer.render(frame(100, 100));
    renderer.setPixelScale(2);
    const before = harness.renders;
    renderer.setPixelScale(2);
    expect(harness.renders).toBe(before);
    renderer.destroy();
  });
});

describe('setView (Monitor only)', () => {
  it('keeps the canvas the size of the panel and draws the frame through the view', async () => {
    const renderer = await createBrowserPixiRenderer({ resolution: 1 });
    renderer.setPixelScale(1.25 * 0.5);
    renderer.setView({ zoom: 3, panX: -1200, panY: -40 }, { width: 640, height: 360 });
    const stats = renderer.render(frame(1080, 1920));
    // The stats and the IR stay the authored frame.
    expect(stats.width).toBe(1080);
    expect(stats.height).toBe(1920);
    // Backing store = panel size x pixel scale, whatever the zoom.
    expect(renderer.canvas.width).toBe(Math.round(640 * 0.625));
    expect(renderer.canvas.height).toBe(Math.round(360 * 0.625));
    expect(renderer.canvas.style.width).toBe('640px');
    expect(renderer.canvas.style.height).toBe('360px');
    renderer.destroy();
  });

  it('a zoom change does not change the backing store size', async () => {
    const renderer = await createBrowserPixiRenderer();
    renderer.setPixelScale(2);
    renderer.setView({ zoom: 0.1, panX: 0, panY: 0 }, { width: 500, height: 300 });
    renderer.render(frame(1920, 1080));
    const small = renderer.canvas.width;
    renderer.setView({ zoom: 8, panX: -9000, panY: -4000 }, { width: 500, height: 300 });
    expect(renderer.canvas.width).toBe(small);
    expect(renderer.canvas.width).toBe(1000);
    renderer.destroy();
  });

  it('returns to the authored size when the view is cleared', async () => {
    const renderer = await createBrowserPixiRenderer({ resolution: 1 });
    renderer.setView({ zoom: 2, panX: 10, panY: 10 }, { width: 300, height: 200 });
    renderer.render(frame(1280, 720));
    expect(renderer.canvas.width).toBe(300);
    renderer.setView(undefined);
    expect(renderer.canvas.width).toBe(1280);
    expect(renderer.canvas.style.width).toBe('');
    renderer.destroy();
  });
});

describe('text fonts that finish loading after the first Monitor frame', () => {
  it('reuses one measurement canvas when multiple RTL text nodes wrap in a frame', async () => {
    const context = {
      font: '',
      direction: 'ltr' as 'ltr' | 'rtl',
      measureText: vi.fn((text: string) => ({ width: [...text].length * 12 })),
    };
    const createElement = vi.fn(() => ({ getContext: () => context }));
    vi.stubGlobal('document', { createElement });
    vi.spyOn(CanvasTextMetrics, 'measureText').mockImplementation((text, style) => {
      const content = String(text ?? '');
      const fontSize = Number(style?.fontSize ?? 16);
      const width = [...content].length * fontSize * 0.6;
      return {
        text: content,
        style,
        width,
        height: fontSize * 1.2,
        lines: [content],
        lineWidths: [width],
        lineHeight: fontSize * 1.2,
        maxLineWidth: width,
        fontProperties: { ascent: fontSize * 0.8, descent: fontSize * 0.2, fontSize },
      } as unknown as ReturnType<typeof CanvasTextMetrics.measureText>;
    });
    const textNode = (id: string, text: string) => ({
      kind: 'text' as const,
      id,
      zIndex: 0,
      opacity: 1,
      transform: { translateX: 0, translateY: 0, scaleX: 1, scaleY: 1 },
      text,
      direction: 'rtl' as const,
      maxWidth: 100,
      fontSizePx: 16,
      color: { r: 255, g: 255, b: 255, a: 255 },
    });
    const renderer = await createBrowserPixiRenderer();
    const elementCountBeforeRender = createElement.mock.calls.length;

    renderer.render({
      ...frame(320, 180),
      nodes: [
        textNode('one', '\u0633\u0644\u0627\u0645'),
        textNode('two', '\u0645\u0631\u062D\u0628\u0627'),
      ],
    });

    expect(createElement.mock.calls.length - elementCountBeforeRender).toBe(2);
    renderer.destroy();
  });

  it('refreshes Persian titles and captions after their font subset loads while keeping English metrics', async () => {
    const fonts = Object.assign(new EventTarget(), {
      load: vi.fn(async (_font: string, _text?: string) => []),
    });
    const context = {
      direction: 'inherit' as 'ltr' | 'rtl' | 'inherit',
      textAlign: 'start' as 'left' | 'right' | 'center' | 'start' | 'end',
      fillText: () => undefined,
      strokeText: () => undefined,
      measureText: (text: string) => ({ width: [...text].length * 14 }),
    };
    vi.stubGlobal('document', {
      createElement: () => ({ getContext: () => context }),
      fonts,
    });
    vi.spyOn(CanvasTextMetrics, 'measureText').mockImplementation((text, style) => {
      const content = String(text ?? '');
      const fontSize = Number(style?.fontSize ?? 16);
      const width = [...content].reduce((sum, character) => {
        if (/\s/u.test(character)) return sum + fontSize * 0.28;
        if (/[\u0590-\u08ff]/u.test(character)) {
          return sum + fontSize * (harness.persianFontReady ? 0.48 : 0.62);
        }
        return sum + fontSize * 0.56;
      }, 0);
      const metrics = {
        text: content,
        style,
        width,
        height: fontSize * 1.2,
        lines: [content],
        lineWidths: [width],
        lineHeight: fontSize * 1.2,
        maxLineWidth: width,
        fontProperties: {
          ascent: fontSize * 0.8,
          descent: fontSize * 0.2,
          fontSize,
        },
      };
      return metrics as unknown as ReturnType<typeof CanvasTextMetrics.measureText>;
    });

    const textNode = (id: string, text: string, direction: 'ltr' | 'auto', fontSizePx: number) => ({
      kind: 'text' as const,
      id,
      zIndex: 0,
      opacity: 1,
      transform: { translateX: 400, translateY: 200, scaleX: 1, scaleY: 1 },
      text,
      direction,
      align: 'center' as const,
      fontFamily: direction === 'ltr' ? 'Inter Variable' : 'Vazirmatn Variable',
      fontSizePx,
      color: { r: 255, g: 255, b: 255, a: 255 },
    });
    const title = textNode('rtl-title', 'سلام دنیا JOY ۱۲۳', 'auto', 96);
    const caption = textNode('rtl-caption', 'این یک کپشن است', 'auto', 48);
    const englishTitle = textNode('ltr-title', 'A Better Story', 'ltr', 96);
    const renderer = await createBrowserPixiRenderer();
    renderer.render({ ...frame(800, 450), nodes: [title, caption, englishTitle] });

    const before = {
      title: renderer.nodeBounds(title.id)!.width,
      caption: renderer.nodeBounds(caption.id)!.width,
      english: renderer.nodeBounds(englishTitle.id)!.width,
    };
    expect(before.title).toBeGreaterThan(0);
    expect(before.caption).toBeGreaterThan(0);
    expect(before.english).toBeGreaterThan(0);

    harness.persianFontReady = true;
    const rendersBeforeFontReady = harness.renders;
    fonts.dispatchEvent(new Event('loadingdone'));

    expect(harness.renders).toBeGreaterThan(rendersBeforeFontReady);
    expect(renderer.nodeBounds(title.id)!.width).toBeLessThan(before.title);
    expect(renderer.nodeBounds(caption.id)!.width).toBeLessThan(before.caption);
    expect(renderer.nodeBounds(englishTitle.id)!.width).toBe(before.english);
    renderer.destroy();
  });

  it('waits for a Persian title font and changes Pixi’s text cache key after loadingdone', async () => {
    const pendingLoads: Array<{ font: string; text: string; resolve: () => void }> = [];
    const titleText = '\u0633\u0644\u0627\u0645 \u06f1\u06f2\u06f3';
    const fonts = Object.assign(new EventTarget(), {
      load: vi.fn((font: string, text = '') => {
        if (font.startsWith('16px ')) return Promise.resolve([]);
        return new Promise<FontFace[]>((resolve) => {
          pendingLoads.push({ font, text, resolve: () => resolve([]) });
        });
      }),
    });
    vi.stubGlobal('document', {
      createElement: () => ({ getContext: () => null }),
      fonts,
    });
    stubTextMetrics();

    const renderer = await createBrowserPixiRenderer();
    try {
      const title = {
        kind: 'text' as const,
        id: 'late-persian-title',
        zIndex: 0,
        opacity: 1,
        transform: { translateX: 0, translateY: 0, scaleX: 1, scaleY: 1 },
        text: titleText,
        direction: 'auto' as const,
        align: 'start' as const,
        fontFamily: 'Vazirmatn Variable',
        fontSizePx: 108,
        fontWeight: 850,
        color: { r: 255, g: 255, b: 255, a: 255 },
      };
      renderer.render({ ...frame(800, 450), nodes: [title] });

      const before = harness.renderedText.find(({ label }) => label === 'text:late-persian-title');
      expect(before?.visible).toBe(false);
      expect(pendingLoads).toContainEqual({
        font: '850 108px "Vazirmatn Variable"',
        text: titleText,
        resolve: expect.any(Function),
      });
      expect(before?.style).toMatchObject({ fontWeight: '850' });

      const beforeStyleKey = before!.styleKey;
      pendingLoads.forEach(({ resolve }) => resolve());
      fonts.dispatchEvent(new Event('loadingdone'));

      await vi.waitFor(() => {
        const after = harness.renderedText.find(({ label }) => label === 'text:late-persian-title');
        expect(after?.visible).toBe(true);
        expect(after?.styleKey).not.toBe(beforeStyleKey);
      });
    } finally {
      renderer.destroy();
    }
  });

  it('paints text on the first frame when its requested font is already ready', async () => {
    const fonts = Object.assign(new EventTarget(), {
      load: vi.fn(async (_font: string, _text?: string) => []),
      check: vi.fn(() => true),
    });
    const context = {
      font: '',
      direction: 'ltr' as 'ltr' | 'rtl',
      textAlign: 'left' as 'left' | 'right' | 'center' | 'start' | 'end',
      measureText: (text: string) => ({ width: [...text].length * 12 }),
    };
    vi.stubGlobal('document', {
      createElement: () => ({ getContext: () => context }),
      fonts,
    });
    stubTextMetrics();

    const renderer = await createBrowserPixiRenderer({ cspSafe: true });
    try {
      renderer.render({
        ...frame(800, 450),
        nodes: [
          {
            kind: 'text',
            id: 'ready-persian-caption',
            zIndex: 900,
            opacity: 1,
            transform: { translateX: 400, translateY: 400, scaleX: 1, scaleY: 1 },
            text: 'حالا می‌رویم',
            direction: 'rtl',
            align: 'center',
            maxWidth: 640,
            fontSizePx: 20,
            color: { r: 255, g: 255, b: 255, a: 255 },
          },
        ],
      });

      expect(fonts.check).toHaveBeenCalled();
      expect(fonts.load.mock.calls.every(([font]) => font.startsWith('16px '))).toBe(true);
      expect(
        harness.renderedText.find(({ label }) => label === 'text:ready-persian-caption')?.visible,
      ).toBe(true);
      expect(harness.renders).toBe(1);
    } finally {
      renderer.destroy();
    }
  });

  it('waits for every frame text font and honors abort and timeout', async () => {
    const text = {
      kind: 'text' as const,
      id: 'mixed-caption',
      zIndex: 900,
      opacity: 1,
      transform: { translateX: 320, translateY: 330, scaleX: 1, scaleY: 1 },
      text: 'سلام Česko',
      direction: 'rtl' as const,
      align: 'center' as const,
      maxWidth: 512,
      fontSizePx: 20,
      color: { r: 255, g: 255, b: 255, a: 255 },
    };
    const frameWithText = { ...frame(640, 360), nodes: [text] };
    let releaseLatinFont: (() => void) | undefined;
    const fonts = Object.assign(new EventTarget(), {
      load: vi.fn((font: string, sample = '') => {
        if (font.includes('Inter Variable') && sample.includes('Česko'))
          return new Promise<FontFace[]>((resolve) => {
            releaseLatinFont = () => resolve([]);
          });
        return Promise.resolve([] as FontFace[]);
      }),
      check: vi.fn(() => false),
    });
    vi.stubGlobal('document', {
      createElement: () => ({ getContext: () => null }),
      fonts,
    });
    const abort = new AbortController();
    let completed = false;
    const pending = waitForFrameTextFonts(frameWithText, abort.signal, 250).then(() => {
      completed = true;
    });
    await Promise.resolve();
    expect(fonts.load).toHaveBeenCalledWith(
      expect.stringContaining('Inter Variable'),
      'سلام Česko',
    );
    expect(completed).toBe(false);
    releaseLatinFont?.();
    await pending;
    expect(completed).toBe(true);

    const stuckFonts = Object.assign(new EventTarget(), {
      load: vi.fn(() => new Promise<FontFace[]>(() => undefined)),
      check: vi.fn(() => false),
    });
    vi.stubGlobal('document', {
      createElement: () => ({ getContext: () => null }),
      fonts: stuckFonts,
    });
    const cancelled = new AbortController();
    const cancellation = waitForFrameTextFonts(frameWithText, cancelled.signal, 250);
    cancelled.abort(new Error('frame sampling cancelled'));
    await expect(cancellation).rejects.toThrow('frame sampling cancelled');

    vi.useFakeTimers();
    try {
      const timedOut = waitForFrameTextFonts(frameWithText, new AbortController().signal, 40);
      const rejection = expect(timedOut).rejects.toThrow('frame text fonts did not load');
      await vi.advanceTimersByTimeAsync(40);
      await rejection;
    } finally {
      vi.useRealTimers();
    }
  });

  it('uses automatic direction for Persian text nodes without a stored direction', async () => {
    stubTextMetrics();
    const renderer = await createBrowserPixiRenderer();
    try {
      renderer.render({
        ...frame(800, 450),
        nodes: [
          {
            kind: 'text',
            id: 'legacy-persian-title',
            zIndex: 0,
            opacity: 1,
            transform: { translateX: 0, translateY: 0, scaleX: 1, scaleY: 1 },
            text: '\u0633\u0644\u0627\u0645',
            color: { r: 255, g: 255, b: 255, a: 255 },
          },
        ],
      });

      const rendered = harness.renderedText.find(
        ({ label }) => label === 'text:legacy-persian-title',
      );
      expect(rendered).toBeDefined();
      expect(pixiTextDirectionOf(rendered!.style)).toMatchObject({
        direction: 'auto',
        lineDirections: ['rtl'],
      });
    } finally {
      renderer.destroy();
    }
  });

  it('keeps a cold Persian RTL title visible on the very first capture frame after waitForFrameTextFonts', async () => {
    stubTextMetrics();
    const loadedCalls: Array<{ font: string; text: string }> = [];
    let fallbackLoaded = false;
    const fonts = Object.assign(new EventTarget(), {
      size: 4,
      load: vi.fn(async (font: string, sample = '') => {
        loadedCalls.push({ font, text: sample });
        if (font.includes('Noto Sans Arabic') || font.includes('Noto Naskh Arabic')) {
          await Promise.resolve();
          fallbackLoaded = true;
        }
        return [] as FontFace[];
      }),
      // Simulate Chromium returning false for an optional fallback family even after load() settles.
      check: vi.fn((font: string) =>
        font.includes('Vazirmatn Variable') || !fallbackLoaded
          ? font.includes('Vazirmatn Variable')
          : false,
      ),
    });
    vi.stubGlobal('document', {
      createElement: () => ({ getContext: () => null }),
      fonts,
    });

    const persianTitle = {
      kind: 'text' as const,
      id: 'rtl-editorial-title',
      zIndex: 4,
      opacity: 1,
      transform: { translateX: 1728, translateY: 540, scaleX: 1, scaleY: 1 },
      text: 'داستان از اینجا شروع می‌شود',
      direction: 'rtl' as const,
      align: 'start' as const,
      fontFamily: 'Vazirmatn Variable',
      fontSizePx: 96,
      fontWeight: 700,
      italic: false,
      color: { r: 248, g: 242, b: 230, a: 255 },
    };
    const frame90 = { ...frame(1920, 1080), timeUs: 3_000_000, nodes: [persianTitle] };
    const renderer = await createBrowserPixiRenderer({ width: 1920, height: 1080, resolution: 1 });
    try {
      await waitForFrameTextFonts(frame90, new AbortController().signal);
      // Generic CSS family keywords like 'sans-serif' must not be quoted as custom font names.
      expect(loadedCalls.some(({ font }) => font.includes('"sans-serif"'))).toBe(false);
      // Exact weight and Persian text must be requested for both primary and RTL fallback families.
      expect(
        loadedCalls.some(
          ({ font, text }) =>
            font.includes('700 96px "Vazirmatn Variable"') && text === persianTitle.text,
        ),
      ).toBe(true);
      expect(
        loadedCalls.some(
          ({ font, text }) =>
            font.includes('700 96px "Noto Sans Arabic"') && text === persianTitle.text,
        ),
      ).toBe(true);

      // First capture render (frame 90) must keep the text visual immediately visible — never hidden!
      renderer.render(frame90);
      const rendered = harness.renderedText.find(
        ({ label }) => label === 'text:rtl-editorial-title',
      );
      expect(rendered).toBeDefined();
      expect((rendered as unknown as { visible: boolean }).visible).toBe(true);

      // Subsequent static frames (frames 91-94) hit the fast path without redundant fonts.load calls.
      const loadCountAfterFirstFrame = loadedCalls.length;
      await waitForFrameTextFonts({ ...frame90, timeUs: 3_033_333 }, new AbortController().signal);
      await waitForFrameTextFonts({ ...frame90, timeUs: 3_066_666 }, new AbortController().signal);
      expect(loadedCalls.length).toBe(loadCountAfterFirstFrame);

      // If a new project font is registered later (FontFaceSet.size changes), it re-checks cleanly.
      fonts.size = 5;
      await waitForFrameTextFonts({ ...frame90, timeUs: 3_100_000 }, new AbortController().signal);
      expect(loadedCalls.length).toBeGreaterThan(loadCountAfterFirstFrame);
    } finally {
      renderer.destroy();
    }
  });

  it('loads multi-span mixed RTL/LTR overrides and keeps the span container visible on first capture frame', async () => {
    stubTextMetrics();
    const loadedCalls: Array<{ font: string; text: string }> = [];
    const fonts = Object.assign(new EventTarget(), {
      size: 4,
      load: vi.fn(async (font: string, sample = '') => {
        loadedCalls.push({ font, text: sample });
        return [] as FontFace[];
      }),
      check: vi.fn(() => false),
    });
    vi.stubGlobal('document', {
      createElement: () => ({ getContext: () => null }),
      fonts,
    });

    const multiSpan = {
      kind: 'text' as const,
      id: 'mixed-span-export',
      zIndex: 5,
      opacity: 1,
      transform: { translateX: 960, translateY: 540, scaleX: 1, scaleY: 1 },
      text: 'داستان JOY',
      direction: 'auto' as const,
      align: 'center' as const,
      fontFamily: 'Vazirmatn Variable',
      fontSizePx: 64,
      fontWeight: 700,
      color: { r: 255, g: 255, b: 255, a: 255 },
      spans: [
        { text: 'داستان ', color: { r: 255, g: 255, b: 255, a: 255 } },
        {
          text: 'JOY',
          color: { r: 67, g: 224, b: 172, a: 255 },
          fontFamily: 'Inter Variable',
          fontSizePx: 40,
          fontWeight: 500,
          italic: true,
        },
      ],
    };
    const exportFrame = { ...frame(1920, 1080), timeUs: 3_000_000, nodes: [multiSpan] };
    const renderer = await createBrowserPixiRenderer({ width: 1920, height: 1080, resolution: 1 });
    try {
      await waitForFrameTextFonts(exportFrame, new AbortController().signal);
      expect(
        loadedCalls.some(
          ({ font, text }) => font.includes('700 64px "Vazirmatn Variable"') && text === 'داستان ',
        ),
      ).toBe(true);
      expect(
        loadedCalls.some(
          ({ font, text }) => font.includes('italic 500 40px "Inter Variable"') && text === 'JOY',
        ),
      ).toBe(true);
      // Even the Latin span inside an RTL paragraph includes RTL script fallbacks from the parent direction.
      expect(
        loadedCalls.some(
          ({ font, text }) => font.includes('"Noto Sans Arabic"') && text === 'داستان ',
        ),
      ).toBe(true);

      renderer.render(exportFrame);
      const renderedSpans = harness.renderedText.filter(({ label }) =>
        label.startsWith('text:mixed-span-export:span:'),
      );
      expect(renderedSpans).toHaveLength(2);
      expect(renderedSpans.every(({ visible }) => visible)).toBe(true);
      const spanContainer = harness.stage?.getChildByLabel('text:mixed-span-export', true);
      expect(spanContainer).toBeDefined();
      expect(spanContainer?.visible).toBe(true);
    } finally {
      renderer.destroy();
    }
  });
});
