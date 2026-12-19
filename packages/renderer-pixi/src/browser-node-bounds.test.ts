import { beforeEach, describe, expect, it, vi } from 'vitest';
import type * as Pixi from 'pixi.js';
import type { RenderFrameIR, RenderNode, Transform2D } from '@joy-media/render-ir';
import { textPlateBounds } from '@joy-media/render-ir';
import { createBrowserPixiRenderer, waitForFrameTextFonts } from './browser.js';

/**
 * T-M15 `nodeBounds(id)` on the browser renderer. As in
 * `browser-monitor-view.test.ts`, the Pixi Application (it needs a GPU) is a
 * stand-in. `Text` is a stand-in too, because measuring glyphs needs a
 * browser canvas: it measures 10 px per character and 20 px high. Every
 * other Pixi class (Container, Graphics) is real, so the layer transforms
 * checked below are Pixi's own maths.
 */
const harness = vi.hoisted(() => ({ stages: [] as unknown[] }));

const CHAR_WIDTH = 10;
const LINE_HEIGHT = 20;

vi.mock('pixi.js', async (importOriginal) => {
  const actual = await importOriginal<typeof Pixi>();
  class FakeApplication {
    readonly canvas = { width: 0, height: 0, style: { width: '', height: '' } };
    readonly stage = new actual.Container();
    readonly renderer = {
      resolution: 1,
      resize: (width: number, height: number, resolution = 1): void => {
        this.canvas.width = Math.round(width * resolution);
        this.canvas.height = Math.round(height * resolution);
      },
      render: (): void => {},
    };
    async init(options: { width: number; height: number; resolution: number }): Promise<void> {
      this.renderer.resize(options.width, options.height, options.resolution);
      harness.stages.push(this.stage);
    }
    destroy(): void {}
  }
  class FakeText extends actual.Container {
    private textValue = '';
    private styleValue: unknown = {};
    get text(): string {
      return this.textValue;
    }
    set text(value: string) {
      this.textValue = value;
      this.syncBoundsArea();
    }
    get style(): unknown {
      return this.styleValue;
    }
    set style(value: unknown) {
      this.styleValue = value;
      this.syncBoundsArea();
    }
    private syncBoundsArea(): void {
      this.boundsArea = new actual.Rectangle(0, 0, this.width, this.height);
    }
    readonly anchor = {
      x: 0,
      y: 0,
      set(x: number, y: number): void {
        this.x = x;
        this.y = y;
      },
    };
    private get lines(): string[] {
      if (this.text.trim().length === 0) return [];
      const style = this.style as {
        readonly wordWrap?: boolean;
        readonly wordWrapWidth?: number;
        readonly breakWords?: boolean;
      };
      if (style.wordWrap !== true || style.wordWrapWidth === undefined) {
        return this.text.split(/\r\n|\n|\r/u);
      }

      const maxCharacters = Math.max(1, Math.floor(style.wordWrapWidth / CHAR_WIDTH));
      const lines: string[] = [];
      for (const paragraph of this.text.split(/\r\n|\n|\r/u)) {
        let line = '';
        for (const word of paragraph.split(/\s+/u).filter(Boolean)) {
          if (
            line.length > 0 &&
            (line.length + 1 + word.length) * CHAR_WIDTH > style.wordWrapWidth
          ) {
            lines.push(line);
            line = '';
          }
          if (style.breakWords === true && word.length > maxCharacters) {
            let rest = word;
            while (rest.length > maxCharacters) {
              if (line.length > 0) lines.push(line);
              lines.push(rest.slice(0, maxCharacters));
              rest = rest.slice(maxCharacters);
            }
            line = rest;
          } else {
            line = line.length === 0 ? word : `${line} ${word}`;
          }
        }
        lines.push(line);
      }
      return lines;
    }

    override get width(): number {
      return Math.max(...this.lines.map((line) => line.length), 0) * CHAR_WIDTH;
    }
    override set width(_value: number) {}
    override get height(): number {
      return this.lines.length * LINE_HEIGHT;
    }
    override set height(_value: number) {}
  }
  return { ...actual, Application: FakeApplication, Text: FakeText };
});

const WHITE = { r: 255, g: 255, b: 255, a: 255 };

function frame(nodes: readonly RenderNode[]): RenderFrameIR {
  return {
    version: 1,
    compositionId: 'root',
    timeUs: 0,
    viewport: { width: 1080, height: 1920, dpr: 1 },
    background: { r: 0, g: 0, b: 0, a: 255 },
    nodes,
  };
}

const at = (translateX: number, translateY: number, scale = 1): Transform2D => ({
  translateX,
  translateY,
  scaleX: scale,
  scaleY: scale,
});

/** One node per element kind, shaped as `visualObjectToRenderNode`, the editor and captions build them. */
const kinds = {
  // VisualObject kind 'text' (align 'center').
  text: {
    kind: 'text',
    id: 'text-1',
    zIndex: 0,
    opacity: 1,
    transform: at(540, 300),
    text: 'Hello',
    color: WHITE,
    align: 'center',
    fontSizePx: 48,
  },
  // A burned-in caption line (`caption:<clip>:<segment>:line<n>`), with its plate.
  caption: {
    kind: 'text',
    id: 'caption:clip-cc:seg-1:line0',
    zIndex: 900,
    opacity: 1,
    transform: at(540, 1700),
    text: 'Burned in',
    color: WHITE,
    align: 'center',
    fontSizePx: 50,
    background: { r: 0, g: 0, b: 0, a: 160 },
  },
  // VisualObject kind 'shape': a fixed 100x100 sprite.
  shape: {
    kind: 'sprite',
    id: 'shape-1',
    zIndex: 0,
    opacity: 1,
    transform: { translateX: 100, translateY: 200, scaleX: 2, scaleY: 0.5 },
    width: 100,
    height: 100,
    color: WHITE,
  },
  // VisualObject kind 'image' with a known size: a video-frame of the picture's size.
  image: {
    kind: 'video-frame',
    id: 'image-1',
    zIndex: 10,
    opacity: 1,
    transform: at(10, 20, 0.5),
    width: 800,
    height: 600,
    sourceTimeUs: 0,
    color: { r: 0, g: 0, b: 0, a: 0 },
  },
  // A timeline video clip: keyed by its clip id, the media's size.
  video: {
    kind: 'video-frame',
    id: 'clip-video-1',
    zIndex: 0,
    opacity: 1,
    transform: at(0, 656, 0.5625),
    width: 1920,
    height: 1080,
    sourceTimeUs: 1_000_000,
    color: { r: 0, g: 0, b: 0, a: 255 },
  },
  // VisualObject kind 'html-scene' (the 3D element): a fixed 1080x1920 video-frame.
  scene3d: {
    kind: 'video-frame',
    id: 'scene-3d-1',
    zIndex: 0,
    opacity: 1,
    transform: at(0, 0),
    width: 1080,
    height: 1920,
    sourceTimeUs: 0,
    color: { r: 0, g: 0, b: 0, a: 0 },
  },
} satisfies Record<string, RenderNode>;

/** Expected unrotated aabb for each kind (authored pixels). */
const expected = {
  text: { x: 540 - 25, y: 300, width: 50, height: 20 },
  // Plate padding = max(2, round(50 * 0.12)) = 6.
  caption: { x: 540 - 45 - 6, y: 1700 - 6, width: 90 + 12, height: 20 + 12 },
  shape: { x: 100, y: 200, width: 200, height: 50 },
  image: { x: 10, y: 20, width: 400, height: 300 },
  video: { x: 0, y: 656, width: 1080, height: 607.5 },
  scene3d: { x: 0, y: 0, width: 1080, height: 1920 },
} as const;

/** Finds the layer container the renderer made for a node id. */
function layerOf(id: string): Pixi.Container {
  const stage = harness.stages[harness.stages.length - 1] as Pixi.Container;
  const found = stage.getChildByLabel(`layer:${id}`, true);
  if (found === null) throw new Error(`no layer for ${id}`);
  return found;
}

beforeEach(() => {
  harness.stages.length = 0;
});

describe('nodeBounds without rotation', () => {
  it.each(Object.keys(kinds) as (keyof typeof kinds)[])(
    'returns the drawn box of a %s node',
    async (kind) => {
      const renderer = await createBrowserPixiRenderer();
      const node = kinds[kind];
      renderer.render(frame([node]));
      const bounds = renderer.nodeBounds(node.id)!;
      expect(bounds).toBeDefined();
      expect(bounds.id).toBe(node.id);
      expect(bounds.rotationDeg).toBe(0);
      expect(bounds.aabb).toEqual(expected[kind]);
      expect(bounds.width).toBe(expected[kind].width);
      expect(bounds.height).toBe(expected[kind].height);
      expect(bounds.corners[0]).toEqual({ x: expected[kind].x, y: expected[kind].y });
      // Placement is exactly the old one: position = translate, no pivot, no rotation.
      const layer = layerOf(node.id);
      expect(layer.position.x).toBe(node.transform.translateX);
      expect(layer.position.y).toBe(node.transform.translateY);
      expect(layer.pivot.x).toBe(0);
      expect(layer.pivot.y).toBe(0);
      expect(layer.rotation).toBe(0);
      renderer.destroy();
    },
  );

  it('finds every node of a frame with all kinds, and nothing for unknown or removed ids', async () => {
    const renderer = await createBrowserPixiRenderer();
    renderer.render(frame(Object.values(kinds)));
    for (const node of Object.values(kinds)) expect(renderer.nodeBounds(node.id)).toBeDefined();
    expect(renderer.nodeBounds('nope')).toBeUndefined();
    renderer.render(frame([kinds.shape]));
    expect(renderer.nodeBounds(kinds.text.id)).toBeUndefined();
    expect(renderer.nodeBounds(kinds.shape.id)).toBeDefined();
    renderer.destroy();
    expect(renderer.nodeBounds(kinds.shape.id)).toBeUndefined();
  });

  it('is in authored pixels: the Monitor view does not change it', async () => {
    const renderer = await createBrowserPixiRenderer();
    renderer.setView({ zoom: 3, panX: -500, panY: 40 }, { width: 600, height: 400 });
    renderer.render(frame([kinds.shape]));
    expect(renderer.nodeBounds(kinds.shape.id)!.aabb).toEqual(expected.shape);
    renderer.destroy();
  });
});

describe('inline text spans', () => {
  it.each([
    ['ltr', 'left', [0, 12]],
    ['rtl', 'right', [-12, -48]],
  ] as const)(
    'positions unwrapped mixed-size %s runs with their own synthetic widths',
    async (direction, align, expected) => {
      const renderer = await createBrowserPixiRenderer();
      const node = {
        ...kinds.text,
        id: `mixed-${direction}`,
        text: 'abCD',
        direction,
        align,
        fontSizePx: 10,
        spans: [
          { text: 'ab', color: WHITE, fontSizePx: 10 },
          { text: 'CD', color: WHITE, fontSizePx: 30, fontFamily: 'Synthetic' },
        ],
      };
      renderer.render(frame([node]));
      const visual = layerOf(node.id).getChildByLabel(`text:${node.id}`, true) as Pixi.Container;
      const children = visual.children as Pixi.Text[];
      expect(children.map((child) => child.position.x)).toEqual(expected);
      expect(children.map((child) => child.style)).toMatchObject([
        { fontSize: 10 },
        { fontSize: 30 },
      ]);
      renderer.destroy();
    },
  );

  it('renders LTR and Persian RTL runs in measured order and reuses their Text children', async () => {
    const renderer = await createBrowserPixiRenderer();
    const colors = [
      { r: 230, g: 40, b: 50, a: 255 },
      { r: 40, g: 210, b: 70, a: 255 },
      { r: 40, g: 80, b: 230, a: 255 },
    ] as const;
    const ltr = {
      ...kinds.text,
      id: 'karaoke-ltr',
      align: 'left' as const,
      direction: 'ltr' as const,
      text: 'JOY sings now',
      fontSizePx: 50 / 3,
      background: { r: 10, g: 20, b: 30, a: 200 },
      spans: [
        { text: 'JOY ', color: colors[0] },
        { text: 'sings ', color: colors[1] },
        { text: 'now', color: colors[2] },
      ],
    };
    renderer.render(frame([ltr]));

    const ltrLayer = layerOf(ltr.id);
    const ltrVisual = ltrLayer.getChildByLabel(`text:${ltr.id}`, true) as Pixi.Container;
    expect(ltrVisual.children).toHaveLength(3);
    const ltrChildren = ltrVisual.children as Pixi.Text[];
    expect(ltrChildren.map((child) => child.text)).toEqual(['JOY ', 'sings ', 'now']);
    expect(ltrChildren.map((child) => child.style)).toMatchObject([
      { fill: '#e62832' },
      { fill: '#28d246' },
      { fill: '#2850e6' },
    ]);
    expect(ltrChildren[0]!.position.x).toBeLessThan(ltrChildren[1]!.position.x);
    expect(ltrChildren[1]!.position.x).toBeLessThan(ltrChildren[2]!.position.x);
    expect(ltrLayer.getChildByLabel(`text-background:${ltr.id}`, true)).not.toBeNull();
    expect(renderer.nodeBounds(ltr.id)!.aabb).toEqual({ x: 538, y: 298, width: 134, height: 24 });

    const updated = {
      ...ltr,
      spans: [
        { text: 'JOY s', color: colors[2] },
        { text: 'ings ', color: colors[0] },
        { text: 'now', color: colors[1] },
      ],
    };
    renderer.render(frame([updated]));
    const reusedVisual = layerOf(ltr.id).getChildByLabel(`text:${ltr.id}`, true) as Pixi.Container;
    expect(reusedVisual).toBe(ltrVisual);
    expect(reusedVisual.children).toEqual(ltrChildren);
    expect(ltrChildren.map((child) => child.text)).toEqual(['JOY s', 'ings ', 'now']);
    ltrChildren.forEach((child, index) =>
      expect(child.position.x).toBeCloseTo([0, 50, 100][index]!),
    );
    expect(ltrChildren.map((child) => child.style)).toMatchObject([
      { fill: '#2850e6' },
      { fill: '#e62832' },
      { fill: '#28d246' },
    ]);

    const rtl = {
      ...kinds.text,
      id: 'karaoke-rtl',
      align: 'start' as const,
      direction: 'rtl' as const,
      text: '\u0633\u0644\u0627\u0645 \u062f\u0646\u06cc\u0627 \u062e\u0648\u0628',
      spans: [
        { text: '\u0633\u0644\u0627\u0645 ', color: colors[0] },
        { text: '\u062f\u0646\u06cc\u0627 ', color: colors[1] },
        { text: '\u062e\u0648\u0628', color: colors[2] },
      ],
    };
    renderer.render(frame([rtl]));
    const rtlLayer = layerOf(rtl.id);
    const rtlVisual = rtlLayer.getChildByLabel(`text:${rtl.id}`, true) as Pixi.Container;
    expect(rtlVisual.children).toHaveLength(3);
    const rtlChildren = rtlVisual.children as Pixi.Text[];
    expect(rtlChildren.map((child) => child.text)).toEqual(rtl.spans.map((span) => span.text));
    expect(rtlChildren.map((child) => child.style)).toMatchObject([
      { fill: '#e62832' },
      { fill: '#28d246' },
      { fill: '#2850e6' },
    ]);
    expect(rtlChildren[0]!.position.x).toBeGreaterThan(rtlChildren[1]!.position.x);
    expect(rtlChildren[1]!.position.x).toBeGreaterThan(rtlChildren[2]!.position.x);
    renderer.destroy();
  });

  it('keeps a single span on the existing Text path with matching single-colour geometry', async () => {
    const renderer = await createBrowserPixiRenderer();
    const red = { r: 230, g: 40, b: 50, a: 255 };
    const plain = { ...kinds.text, id: 'plain-single', color: WHITE };
    const singleSpan = {
      ...kinds.text,
      id: 'single-span-red',
      spans: [{ text: 'Hello', color: red }],
    };
    renderer.render(frame([plain, singleSpan]));

    const plainText = layerOf(plain.id).getChildByLabel(`text:${plain.id}`, true) as Pixi.Text;
    const oneSpanText = layerOf(singleSpan.id).getChildByLabel(
      `text:${singleSpan.id}`,
      true,
    ) as Pixi.Text;
    expect(oneSpanText.style).toEqual(plainText.style);
    expect(renderer.nodeBounds(singleSpan.id)).toMatchObject({
      width: renderer.nodeBounds(plain.id)!.width,
      height: renderer.nodeBounds(plain.id)!.height,
      aabb: renderer.nodeBounds(plain.id)!.aabb,
    });
    renderer.destroy();
  });

  it('applies per-run typography overrides to single and multi-run RTL titles', async () => {
    const renderer = await createBrowserPixiRenderer();
    const single = {
      ...kinds.text,
      id: 'rtl-title-single-run',
      align: 'start' as const,
      direction: 'rtl' as const,
      text: 'متن عنوان',
      fontFamily: 'Vazirmatn Variable',
      fontSizePx: 96,
      fontWeight: 800,
      italic: false,
      spans: [
        {
          text: 'متن عنوان',
          color: WHITE,
          fontFamily: 'Vazirmatn Variable',
          fontSizePx: 56,
          fontWeight: 650,
          italic: true,
        },
      ],
    };
    const multi = {
      ...kinds.text,
      id: 'rtl-title-multi-run',
      align: 'start' as const,
      direction: 'rtl' as const,
      text: 'داستان JOY',
      fontFamily: 'Vazirmatn Variable',
      fontSizePx: 96,
      fontWeight: 800,
      italic: false,
      spans: [
        { text: 'داستان ', color: WHITE, fontSizePx: 64, fontWeight: 700, italic: false },
        {
          text: 'JOY',
          color: { r: 67, g: 224, b: 172, a: 255 },
          fontFamily: 'Inter Variable',
          fontSizePx: 36,
          fontWeight: 500,
          italic: true,
        },
      ],
    };
    renderer.render(frame([single, multi]));

    const singleText = layerOf(single.id).getChildByLabel(`text:${single.id}`, true) as Pixi.Text;
    expect(singleText.text).toBe(single.text);
    expect(singleText.style).toMatchObject({
      fontSize: 56,
      fontWeight: '650',
      fontStyle: 'italic',
      fontFamily: expect.arrayContaining(['Vazirmatn Variable']),
    });

    const multiVisual = layerOf(multi.id).getChildByLabel(
      `text:${multi.id}`,
      true,
    ) as Pixi.Container;
    const multiTexts = multiVisual.children as Pixi.Text[];
    expect(multiTexts.map((text) => text.text)).toEqual(['داستان ', 'JOY']);
    expect(multiTexts.map((text) => text.style)).toMatchObject([
      {
        fontSize: 64,
        fontWeight: '700',
        fontStyle: 'normal',
        fontFamily: expect.arrayContaining(['Vazirmatn Variable']),
      },
      {
        fill: '#43e0ac',
        fontSize: 36,
        fontWeight: '500',
        fontStyle: 'italic',
        fontFamily: expect.arrayContaining(['Inter Variable']),
      },
    ]);
    const loadedFonts: string[] = [];
    vi.stubGlobal('document', {
      fonts: {
        load: async (font: string, text: string) => {
          loadedFonts.push(`${font}|${text}`);
          return [];
        },
      },
    });
    try {
      await waitForFrameTextFonts(frame([single, multi]), new AbortController().signal);
    } finally {
      vi.unstubAllGlobals();
    }
    expect(
      loadedFonts.some(
        (request) => request.includes('"Inter Variable"') && request.includes('JOY'),
      ),
    ).toBe(true);
    renderer.destroy();
  });
});

describe('nodeBounds and drawing with rotation', () => {
  it.each(Object.keys(kinds) as (keyof typeof kinds)[])(
    'a rotated %s node turns about its centre, and the box matches what Pixi draws',
    async (kind) => {
      const renderer = await createBrowserPixiRenderer();
      const base = kinds[kind];
      const node = { ...base, transform: { ...base.transform, rotationDeg: 30 } } as RenderNode;
      renderer.render(frame([node]));
      const bounds = renderer.nodeBounds(node.id)!;
      const plain = expected[kind];
      // The centre stays put, the size of the box is kept, the aabb is the turned box's.
      expect(bounds.center.x).toBeCloseTo(plain.x + plain.width / 2, 6);
      expect(bounds.center.y).toBeCloseTo(plain.y + plain.height / 2, 6);
      expect(bounds.width).toBeCloseTo(plain.width, 9);
      expect(bounds.height).toBeCloseTo(plain.height, 9);
      expect(bounds.rotationDeg).toBe(30);
      const cos = Math.cos(Math.PI / 6);
      const sin = Math.sin(Math.PI / 6);
      expect(bounds.aabb.width).toBeCloseTo(plain.width * cos + plain.height * sin, 6);
      expect(bounds.aabb.height).toBeCloseTo(plain.width * sin + plain.height * cos, 6);
      // Pixi's own layer matrix maps the local box corners onto the reported corners.
      const layer = layerOf(node.id);
      layer.updateLocalTransform();
      const scaleX = node.transform.scaleX;
      const scaleY = node.transform.scaleY;
      const local = [
        { x: plain.x, y: plain.y },
        { x: plain.x + plain.width, y: plain.y },
        { x: plain.x + plain.width, y: plain.y + plain.height },
        { x: plain.x, y: plain.y + plain.height },
      ].map((point) => ({
        x: (point.x - node.transform.translateX) / scaleX,
        y: (point.y - node.transform.translateY) / scaleY,
      }));
      local.forEach((point, index) => {
        const drawn = layer.localTransform.apply(point);
        expect(drawn.x).toBeCloseTo(bounds.corners[index]!.x, 6);
        expect(drawn.y).toBeCloseTo(bounds.corners[index]!.y, 6);
      });
      renderer.destroy();
    },
  );

  it('the origin is the pivot: a top-left origin keeps the top-left corner in place', async () => {
    const renderer = await createBrowserPixiRenderer();
    const node = {
      ...kinds.shape,
      transform: { ...kinds.shape.transform, rotationDeg: 90, origin: { x: 0, y: 0 } },
    };
    renderer.render(frame([node]));
    const bounds = renderer.nodeBounds(node.id)!;
    expect(bounds.origin).toEqual({ x: 100, y: 200 });
    expect(bounds.corners[0].x).toBeCloseTo(100, 9);
    expect(bounds.corners[0].y).toBeCloseTo(200, 9);
    // 200 wide (scaled) swings down; 50 high swings left.
    expect(bounds.aabb.x).toBeCloseTo(50, 9);
    expect(bounds.aabb.y).toBeCloseTo(200, 9);
    expect(bounds.aabb.width).toBeCloseTo(50, 9);
    expect(bounds.aabb.height).toBeCloseTo(200, 9);
    renderer.destroy();
  });

  it('clips a rotated image to its crop and reports the cropped box', async () => {
    const renderer = await createBrowserPixiRenderer();
    const crop = { left: 0.25, top: 0.1, right: 0.25, bottom: 0.1 };
    const node = {
      ...kinds.image,
      transform: { ...kinds.image.transform, rotationDeg: 90, crop } as Transform2D,
    };
    renderer.render(frame([node]));

    const bounds = renderer.nodeBounds(node.id)!;
    expect(bounds.width).toBe(200);
    expect(bounds.height).toBe(240);
    expect(bounds.center).toEqual({ x: 210, y: 170 });
    expect(bounds.aabb.x).toBeCloseTo(90, 9);
    expect(bounds.aabb.y).toBeCloseTo(70, 9);
    expect(bounds.aabb.width).toBeCloseTo(240, 9);
    expect(bounds.aabb.height).toBeCloseTo(200, 9);

    const layer = layerOf(node.id);
    expect(layer.mask).toBeDefined();
    const mask = layer.mask as Pixi.Graphics;
    expect(mask.getLocalBounds()).toMatchObject({ x: 200, y: 60, width: 400, height: 480 });

    // Resetting a reused layer to the old zero-crop transform removes the mask.
    renderer.render(frame([kinds.image]));
    expect(layer.mask).toBeFalsy();
    expect(renderer.nodeBounds(node.id)!.aabb).toEqual(expected.image);
    renderer.destroy();
  });

  it('turning back to 0 restores the old placement on a reused layer', async () => {
    const renderer = await createBrowserPixiRenderer();
    const turned = { ...kinds.shape, transform: { ...kinds.shape.transform, rotationDeg: 45 } };
    renderer.render(frame([turned]));
    expect(layerOf(kinds.shape.id).rotation).not.toBe(0);
    renderer.render(frame([kinds.shape]));
    const layer = layerOf(kinds.shape.id);
    expect(layer.rotation).toBe(0);
    expect(layer.pivot.x).toBe(0);
    expect(layer.position.x).toBe(100);
    expect(layer.position.y).toBe(200);
    expect(renderer.nodeBounds(kinds.shape.id)!.aabb).toEqual(expected.shape);
    renderer.destroy();
  });

  it('text bounds follow the alignment (left, centre, right)', async () => {
    const renderer = await createBrowserPixiRenderer();
    for (const align of ['left', 'center', 'right'] as const) {
      const node = { ...kinds.text, id: `t-${align}`, align };
      renderer.render(frame([node]));
      const box = textPlateBounds(50, LINE_HEIGHT, align);
      expect(renderer.nodeBounds(node.id)!.aabb).toEqual({
        x: 540 + box.x,
        y: 300,
        width: 50,
        height: LINE_HEIGHT,
      });
    }
    renderer.destroy();
  });

  it('configures bounded text to wrap words and break oversized words at graphemes', async () => {
    const renderer = await createBrowserPixiRenderer();
    const node = { ...kinds.text, id: 'wrapped', text: 'a word wider than its box', maxWidth: 80 };
    renderer.render(frame([node]));

    const text = layerOf(node.id).getChildByLabel(`text:${node.id}`, true) as Pixi.Text;
    expect(text.style).toMatchObject({
      wordWrap: true,
      wordWrapWidth: 80,
      breakWords: true,
    });
    renderer.destroy();
  });

  it.each([
    {
      scaleX: 2,
      scaleY: 4,
      rotationDeg: 90,
      text: 'This title uses several words',
      expectedLocalWrapWidth: 40,
      expectedHeightAbove: LINE_HEIGHT,
    },
    {
      scaleX: 0.5,
      scaleY: 2,
      rotationDeg: 0,
      text: 'A clear title',
      expectedLocalWrapWidth: 160,
      expectedHeightAbove: 0,
    },
  ])(
    'keeps the frame wrap limit at horizontal scale $scaleX',
    async ({ scaleX, scaleY, rotationDeg, text, expectedLocalWrapWidth, expectedHeightAbove }) => {
      const renderer = await createBrowserPixiRenderer();
      const node = {
        ...kinds.text,
        id: `wrapped-scale-${scaleX}`,
        text,
        maxWidth: 80,
        transform: { ...kinds.text.transform, scaleX, scaleY, rotationDeg },
      };
      renderer.render(frame([node]));

      const textVisual = layerOf(node.id).getChildByLabel(`text:${node.id}`, true) as Pixi.Text;
      expect(textVisual.style).toMatchObject({
        wordWrap: true,
        wordWrapWidth: expectedLocalWrapWidth,
      });
      const bounds = renderer.nodeBounds(node.id)!;
      expect(bounds.width).toBeLessThanOrEqual(80);
      if (expectedHeightAbove > 0)
        expect(bounds.height).toBeGreaterThan(expectedHeightAbove * scaleY);
      else expect(bounds.height).toBe(LINE_HEIGHT * scaleY);
      renderer.destroy();
    },
  );

  it('reports the wrapped text extent used by Monitor selection bounds', async () => {
    const renderer = await createBrowserPixiRenderer();
    const node = {
      ...kinds.text,
      id: 'wrapped-size',
      text: 'This title uses several words',
      maxWidth: 80,
    };
    renderer.render(frame([node]));

    const bounds = renderer.nodeBounds(node.id)!;
    expect(bounds.width).toBeLessThanOrEqual(80);
    expect(bounds.height).toBeGreaterThan(LINE_HEIGHT);
    renderer.destroy();
  });

  it.each(['', '   '])('draws no text plate or padding for blank title %j', async (text) => {
    const renderer = await createBrowserPixiRenderer();
    const node = {
      ...kinds.text,
      id: `blank-${text.length}`,
      text,
      background: { r: 0, g: 0, b: 0, a: 255 },
    };
    renderer.render(frame([{ ...node, text: 'Visible title' }]));
    const layer = layerOf(node.id);
    expect(layer.getChildByLabel(`text-background:${node.id}`, true)).not.toBeNull();
    renderer.render(frame([node]));

    expect(layer.getChildByLabel(`text-background:${node.id}`, true)).toBeNull();
    expect(renderer.nodeBounds(node.id)!.aabb).toMatchObject({
      x: 540,
      y: 300,
      width: 0,
      height: 0,
    });
    renderer.destroy();
  });

  it('uses the same wrapped bounds in Monitor and export renderer instances', async () => {
    const node = {
      ...kinds.text,
      id: 'shared-wrapped-size',
      text: 'This title uses several words',
      maxWidth: 80,
    };
    const monitor = await createBrowserPixiRenderer({ width: 1080, height: 1920 });
    const exporter = await createBrowserPixiRenderer({ width: 1080, height: 1920 });
    const renderFrame = frame([node]);

    monitor.render(renderFrame);
    exporter.render(renderFrame);
    expect(exporter.nodeBounds(node.id)).toEqual(monitor.nodeBounds(node.id));
    monitor.destroy();
    exporter.destroy();
  });

  it('stacks explicit \\n line breaks and wraps maxWidth on multi-span LTR/styled titles instead of flattening onto y=0 (BUG-QA-07)', async () => {
    const renderer = await createBrowserPixiRenderer({ width: 1080, height: 1920 });
    const bone = { r: 245, g: 240, b: 232, a: 255 };
    const amber = { r: 246, g: 196, b: 83, a: 255 };
    const multilineSpanNode = {
      ...kinds.text,
      id: 'hero-multiline-spans',
      text: 'Funding is a\nsmaller room.',
      spans: [
        { text: 'Funding is a\n', color: bone },
        { text: 'smaller room.', color: amber },
      ],
    };
    const wrappedSpanNode = {
      ...kinds.text,
      id: 'hero-wrapped-spans',
      text: 'This multi span headline wraps cleanly',
      maxWidth: 120,
      spans: [
        { text: 'This multi span ', color: bone },
        { text: 'headline wraps cleanly', color: amber },
      ],
    };

    const centeredMultilineNode = {
      ...kinds.text,
      id: 'hero-centered-multiline',
      align: 'center' as const,
      transform: { ...kinds.text.transform, translateX: 540, translateY: 385 },
      text: 'Master stillness\nbefore size.',
      shadow: { color: { r: 0, g: 0, b: 0, a: 140 }, offsetX: 0, offsetY: 4, blurPx: 24 },
      spans: [
        { text: 'Master stillness', color: amber },
        { text: '\n', color: bone },
        { text: 'before size.', color: bone },
      ],
    };

    renderer.render(frame([multilineSpanNode, wrappedSpanNode, centeredMultilineNode]));

    const multilineBounds = renderer.nodeBounds(multilineSpanNode.id)!;
    expect(multilineBounds.height).toBeGreaterThan(LINE_HEIGHT);

    const wrappedBounds = renderer.nodeBounds(wrappedSpanNode.id)!;
    expect(wrappedBounds.width).toBeLessThanOrEqual(120);
    expect(wrappedBounds.height).toBeGreaterThan(LINE_HEIGHT);

    const centeredBounds = renderer.nodeBounds(centeredMultilineNode.id)!;
    expect(centeredBounds.aabb.x + centeredBounds.aabb.width / 2).toBe(540);
    renderer.destroy();
  });
});
