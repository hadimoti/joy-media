import { describe, expect, it } from 'vitest';
import type { RenderFrameIR, SpriteNode } from '@joy-media/render-ir';
import { applyGaussianBlur } from './blur-pixels.js';
import { applyHeadlessEffects, renderHeadlessFrame } from './index.js';

function impulse(size: number): Uint8Array {
  const pixels = new Uint8Array(size * size * 4);
  const center = Math.floor(size / 2);
  pixels.set([255, 255, 255, 255], (center * size + center) * 4);
  return pixels;
}

function frame(node: SpriteNode, width = 65, height = 65): RenderFrameIR {
  return {
    version: 1,
    compositionId: 'blur-regression',
    timeUs: 0,
    viewport: { width, height, dpr: 1 },
    background: { r: 0, g: 0, b: 0, a: 0 },
    nodes: [node],
  };
}

const rectangle: SpriteNode = {
  kind: 'sprite',
  id: 'rectangle',
  zIndex: 0,
  opacity: 1,
  width: 24,
  height: 20,
  transform: { translateX: 20, translateY: 20, scaleX: 1, scaleY: 1 },
  color: { r: 240, g: 20, b: 130, a: 255 },
  effects: [{ id: 'blur', kind: 'gaussian-blur', enabled: true, params: { amount: 4 } }],
};

describe('Gaussian blur pixel semantics', () => {
  it('spreads alpha with the color and preserves a symmetric impulse', () => {
    const pixels = impulse(21);
    applyGaussianBlur(pixels, 21, 21, 1);
    const center = (10 * 21 + 10) * 4;
    expect(pixels[center + 3]).toBeGreaterThan(0);
    expect(pixels[center + 3]).toBeLessThan(255);
    expect(pixels[center + 7]).toBeGreaterThan(0);
    for (let y = 0; y < 21; y++) {
      for (let x = 0; x < 21; x++) {
        expect(pixels[(y * 21 + x) * 4 + 3]).toBe(pixels[((20 - y) * 21 + 20 - x) * 4 + 3]);
      }
    }
  });

  it('does not leak hidden RGB from transparent pixels', () => {
    const clean = impulse(21);
    const hidden = Uint8Array.from(clean);
    for (let i = 0; i < hidden.length; i += 4) {
      if (hidden[i + 3] === 0) hidden.set([255, 0, 255], i);
    }
    applyGaussianBlur(clean, 21, 21, 1);
    applyGaussianBlur(hidden, 21, 21, 1);
    expect(hidden).toEqual(clean);
  });

  it('retains fractional strengths instead of rounding them to one pixel', () => {
    const tiny = impulse(21);
    const ordinary = impulse(21);
    applyGaussianBlur(tiny, 21, 21, 0.1);
    applyGaussianBlur(ordinary, 21, 21, 1);
    const center = (10 * 21 + 10) * 4 + 3;
    expect(tiny[center]).toBeLessThan(255);
    expect(tiny[center]).toBeGreaterThan(ordinary[center]!);
  });

  it('applies the clip crop after filtering its complete source layer', () => {
    const complete = renderHeadlessFrame(frame(rectangle)).pixels;
    const cropped = renderHeadlessFrame(
      frame({
        ...rectangle,
        transform: { ...rectangle.transform, crop: { left: 0.25, top: 0, right: 0, bottom: 0.25 } },
      }),
    ).pixels;
    for (let y = 0; y < 65; y++) {
      for (let x = 0; x < 65; x++) {
        const start = (y * 65 + x) * 4;
        const visible = x >= 26 && x < 44 && y >= 20 && y < 35;
        expect(cropped.subarray(start, start + 4)).toEqual(
          visible ? complete.subarray(start, start + 4) : new Uint8Array(4),
        );
      }
    }
  });

  it('keeps off-frame source pixels that contribute to the visible blur', () => {
    const outside = { ...rectangle, transform: { ...rectangle.transform, translateX: -8 } };
    const actual = renderHeadlessFrame(frame(outside)).pixels;
    const shifted = {
      ...outside,
      transform: { ...outside.transform, translateX: outside.transform.translateX + 16 },
    };
    const wider = renderHeadlessFrame(frame(shifted, 97, 65)).pixels;
    for (let y = 0; y < 65; y++) {
      expect(actual.subarray(y * 65 * 4, (y + 1) * 65 * 4)).toEqual(
        wider.subarray((y * 97 + 16) * 4, (y * 97 + 81) * 4),
      );
    }
  });
});

const ORIGIN_CASES: readonly {
  readonly label: string;
  readonly kind: string;
  readonly params: Readonly<Record<string, number>>;
}[] = [
  { label: 'Pixelate', kind: 'pixelate', params: { blockSize: 8 } },
  { label: 'Mosaic', kind: 'mosaic', params: { blockSize: 11 } },
  {
    label: 'Bayer',
    kind: 'bayer-dither',
    params: { cellSize: 3, levels: 4, strength: 0.8, colorMode: 1 },
  },
  {
    label: 'Glyph',
    kind: 'glyph-matrix',
    params: { cellWidth: 7, cellHeight: 9, flow: 0.6, density: 1.2, style: 2, colorMode: 1 },
  },
  {
    label: 'Scatter',
    kind: 'scatter-mosaic',
    params: { cellSize: 7, scatter: 0.75, seed: 4, colorMode: 1 },
  },
  {
    label: 'Tone Geometry',
    kind: 'tone-geometry',
    params: { cellSize: 7, angle: 33, scale: 0.8, shape: 2, colorMode: 1 },
  },
  {
    label: 'Pixel Sort vertical',
    kind: 'pixel-sort',
    params: {
      direction: 1,
      length: 11,
      lowThreshold: 0.05,
      highThreshold: 0.95,
      intensity: 0.6,
      colorMode: 1,
    },
  },
  {
    label: 'Pixel Sort horizontal',
    kind: 'pixel-sort',
    params: {
      direction: 0,
      length: 11,
      lowThreshold: 0.05,
      highThreshold: 0.95,
      intensity: 0.6,
      colorMode: 1,
    },
  },
  {
    label: 'centered Halftone',
    kind: 'halftone',
    params: { cellSize: 7, angle: 22.5, colorMode: 1 },
  },
  { label: 'local Contour', kind: 'contour-map', params: { detail: 2 } },
];

function worldPattern(width: number, height: number, origin = { x: 0, y: 0 }): Uint8Array {
  const pixels = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y++)
    for (let x = 0; x < width; x++) {
      const gx = x + origin.x,
        gy = y + origin.y;
      pixels.set(
        [
          (gx * 17 + gy * 23 + 4096) % 256,
          (gx * 7 + gy * 29 + 4096) % 256,
          (gx * 31 + gy * 11 + 4096) % 256,
          100 + ((gx + gy + 1000) % 156),
        ],
        (y * width + x) * 4,
      );
    }
  return pixels;
}

describe('creative effect frame coordinates under blur padding', () => {
  it('keeps the 3 by 3 sprite at (4,4) visible through Pixelate 8 then blur 0.1', () => {
    const pixelate = { id: 'pixelate', kind: 'pixelate', enabled: true, params: { blockSize: 8 } };
    const node: SpriteNode = {
      ...rectangle,
      width: 3,
      height: 3,
      transform: { translateX: 4, translateY: 4, scaleX: 1, scaleY: 1 },
      color: { r: 255, g: 0, b: 0, a: 255 },
      effects: [pixelate],
    };
    const expected = renderHeadlessFrame(frame(node, 16, 16)).pixels;
    expect(expected[(4 * 16 + 4) * 4 + 3]).toBe(255);
    applyGaussianBlur(expected, 16, 16, 0.1);
    const actual = renderHeadlessFrame(
      frame(
        {
          ...node,
          effects: [
            pixelate,
            { id: 'blur', kind: 'gaussian-blur', enabled: true, params: { amount: 0.1 } },
          ],
        },
        16,
        16,
      ),
    ).pixels;
    expect(actual[(4 * 16 + 4) * 4 + 3]).toBeGreaterThan(0);
    expect(actual).toEqual(expected);
  });

  it.each(ORIGIN_CASES)(
    '$label keeps its frame phase and sample locations in a larger backing buffer',
    ({ kind, params }) => {
      const size = 64,
        padding = 5,
        paddedSize = size + padding * 2;
      const original = worldPattern(size, size);
      const padded = worldPattern(paddedSize, paddedSize, { x: -padding, y: -padding });
      const effect = { id: 'grid', kind, enabled: true, params };
      applyHeadlessEffects(original, size, size, [effect]);
      applyHeadlessEffects(padded, paddedSize, paddedSize, [effect], { x: -padding, y: -padding });
      // Interior samples have the same source support in both images; boundary
      // clamping is deliberately excluded from this grid/coordinate invariant.
      for (let y = 16; y < 48; y++) {
        expect(
          padded.subarray(
            ((y + padding) * paddedSize + 16 + padding) * 4,
            ((y + padding) * paddedSize + 48 + padding) * 4,
          ),
        ).toEqual(original.subarray((y * size + 16) * 4, (y * size + 48) * 4));
      }
    },
  );

  it.each(ORIGIN_CASES)(
    '$label keeps the default zero-origin API unchanged',
    ({ kind, params }) => {
      const omitted = worldPattern(32, 24),
        explicit = Uint8Array.from(omitted);
      const effect = { id: 'grid', kind, enabled: true, params };
      applyHeadlessEffects(omitted, 32, 24, [effect]);
      applyHeadlessEffects(explicit, 32, 24, [effect], { x: 0, y: 0 });
      expect(omitted).toEqual(explicit);
    },
  );

  it('wraps Bayer phase consistently for negative frame coordinates', () => {
    const negative = new Uint8Array(16 * 16 * 4),
      positive = new Uint8Array(negative.length);
    for (let i = 0; i < negative.length; i += 4) {
      negative.set([111, 143, 177, 255], i);
      positive.set([111, 143, 177, 255], i);
    }
    const effect = {
      id: 'dither',
      kind: 'bayer-dither',
      enabled: true,
      params: { cellSize: 3, levels: 3, strength: 1, colorMode: 1 },
    };
    applyHeadlessEffects(negative, 16, 16, [effect], { x: -7, y: -5 });
    applyHeadlessEffects(positive, 16, 16, [effect], { x: 5, y: 7 });
    expect(negative).toEqual(positive);
  });
});

describe('creative effect sampling at the unpadded viewport boundary', () => {
  it.each(['pixelate', 'mosaic'])(
    '%s preserves partial right and bottom blocks before a fractional blur',
    (kind) => {
      for (const side of ['right', 'bottom']) {
        const effect = { id: 'grid', kind, enabled: true, params: { blockSize: 12 } };
        const node: SpriteNode = {
          ...rectangle,
          width: side === 'right' ? 1 : 16,
          height: side === 'bottom' ? 1 : 16,
          transform: {
            translateX: side === 'right' ? 15 : 0,
            translateY: side === 'bottom' ? 15 : 0,
            scaleX: 1,
            scaleY: 1,
          },
          color: { r: 255, g: 0, b: 0, a: 255 },
          effects: [effect],
        };
        const expected = renderHeadlessFrame(frame(node, 16, 16)).pixels;
        expect(Array.from(expected).filter((value, i) => i % 4 === 3 && value > 0)).toHaveLength(
          64,
        );
        applyGaussianBlur(expected, 16, 16, 0.1);
        const actual = renderHeadlessFrame(
          frame(
            {
              ...node,
              effects: [
                effect,
                { id: 'blur', kind: 'gaussian-blur', enabled: true, params: { amount: 0.1 } },
              ],
            },
            16,
            16,
          ),
        ).pixels;
        const boundary = side === 'right' ? (6 * 16 + 15) * 4 + 3 : (15 * 16 + 6) * 4 + 3;
        expect(expected[boundary]).toBe(236);
        expect(actual[boundary]).toBe(expected[boundary]);
        expect(actual).toEqual(expected);
      }
    },
  );

  it.each(ORIGIN_CASES)(
    '$label preserves every visible sample, including edge clamping, inside a padded buffer',
    ({ kind, params }) => {
      const width = 34,
        height = 27,
        padding = 5;
      const paddedWidth = width + padding * 2,
        paddedHeight = height + padding * 2;
      const original = worldPattern(width, height);
      const padded = worldPattern(paddedWidth, paddedHeight, { x: -padding, y: -padding });
      const effect = { id: 'grid', kind, enabled: true, params };
      applyHeadlessEffects(original, width, height, [effect]);
      applyHeadlessEffects(padded, paddedWidth, paddedHeight, [effect], {
        x: -padding,
        y: -padding,
        frameWidth: width,
        frameHeight: height,
      });
      for (let y = 0; y < height; y++) {
        expect(
          padded.subarray(
            ((y + padding) * paddedWidth + padding) * 4,
            ((y + padding) * paddedWidth + padding + width) * 4,
          ),
        ).toEqual(original.subarray(y * width * 4, (y + 1) * width * 4));
      }
    },
  );
});
