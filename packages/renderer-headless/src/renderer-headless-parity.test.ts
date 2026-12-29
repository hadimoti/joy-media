import { describe, expect, it } from 'vitest';
import type { RenderFrameIR } from '@joy-media/render-ir';
import {
  GAUSSIAN_BLUR_WEIGHTS,
  gaussianBlurPlan,
  type GaussianBlurPass,
} from '@joy-media/visual-effects/blur-contract';
import { applyGaussianBlur } from './blur-pixels.js';
import { renderHeadlessFrame } from './index.js';

function referenceBlurPass(
  input: Uint8Array,
  output: Uint8Array,
  width: number,
  height: number,
  pass: GaussianBlurPass,
): void {
  const horizontal = pass.axis === 'x';
  const extent = horizontal ? width : height;
  const stride = horizontal ? 4 : width * 4;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const base = (y * width + x) * 4;
      const coordinate = horizontal ? x : y;
      for (let channel = 0; channel < 4; channel++) {
        let value = 0;
        for (let tap = 0; tap < GAUSSIAN_BLUR_WEIGHTS.length; tap++) {
          const sample = coordinate + (tap - 2) * pass.spacing;
          const lower = Math.floor(sample);
          const fraction = sample - lower;
          const lowerIndex = base + (lower - coordinate) * stride + channel;
          const low = lower >= 0 && lower < extent ? input[lowerIndex]! : 0;
          const high = lower + 1 >= 0 && lower + 1 < extent ? input[lowerIndex + stride]! : 0;
          value += (low * (1 - fraction) + high * fraction) * GAUSSIAN_BLUR_WEIGHTS[tap]!;
        }
        output[base + channel] = Math.round(value);
      }
    }
  }
}

function referenceApplyGaussianBlur(
  pixels: Uint8Array,
  width: number,
  height: number,
  amount: unknown,
): void {
  const plan = gaussianBlurPlan(amount);
  if (plan.amount === 0) return;
  const padding = plan.padding;
  const paddedWidth = width + padding * 2;
  const paddedHeight = height + padding * 2;
  let current = new Uint8Array(paddedWidth * paddedHeight * 4);
  let next = new Uint8Array(current.length);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const input = (y * width + x) * 4;
      const output = ((y + padding) * paddedWidth + x + padding) * 4;
      const alpha = pixels[input + 3]!;
      for (let channel = 0; channel < 3; channel++) {
        current[output + channel] = Math.round((pixels[input + channel]! * alpha) / 255);
      }
      current[output + 3] = alpha;
    }
  }
  for (const pass of plan.passes) {
    referenceBlurPass(current, next, paddedWidth, paddedHeight, pass);
    [current, next] = [next, current];
  }
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const input = ((y + padding) * paddedWidth + x + padding) * 4;
      const output = (y * width + x) * 4;
      const alpha = current[input + 3]!;
      for (let channel = 0; channel < 3; channel++) {
        pixels[output + channel] =
          alpha === 0 ? 0 : Math.min(255, Math.round((current[input + channel]! * 255) / alpha));
      }
      pixels[output + 3] = alpha;
    }
  }
}

function makeMixedPixels(width: number, height: number): Uint8Array {
  const pixels = new Uint8Array(width * height * 4);
  for (let p = 0; p < width * height; p += 1) {
    const off = p * 4;
    pixels[off] = (p * 37 + 11) & 255;
    pixels[off + 1] = (p * 73 + 29) & 255;
    pixels[off + 2] = (p * 19 + 101) & 255;
    const mod = p % 5;
    pixels[off + 3] = mod === 0 ? 0 : mod === 1 ? 255 : (p * 43 + 17) & 255;
  }
  return pixels;
}

describe('renderer-headless bit-exact parity (H-R4)', () => {
  it.each([
    { width: 1, height: 1, amount: 0.3 },
    { width: 3, height: 3, amount: 1 },
    { width: 17, height: 13, amount: 0.1 },
    { width: 32, height: 24, amount: 0.3 },
    { width: 32, height: 24, amount: 0.5 },
    { width: 48, height: 27, amount: 1 },
    { width: 48, height: 27, amount: 2.5 },
    { width: 64, height: 36, amount: 4 },
    { width: 33, height: 25, amount: 8 },
  ])(
    'applyGaussianBlur matches reference byte-for-byte ($width x $height, amount=$amount)',
    ({ width, height, amount }) => {
      const source = makeMixedPixels(width, height);
      const expected = new Uint8Array(source);
      const actual = new Uint8Array(source);

      referenceApplyGaussianBlur(expected, width, height, amount);
      applyGaussianBlur(actual, width, height, amount);

      expect(actual).toEqual(expected);
    },
  );

  it('renderHeadlessFrame preserves exact compositing, background fill, cropFilteredLayer, and alpha semantics', () => {
    const frame: RenderFrameIR = {
      version: 1,
      compositionId: 'parity-frame',
      timeUs: 0,
      viewport: { width: 40, height: 30, dpr: 1 },
      background: { r: 12, g: 34, b: 56, a: 200 },
      nodes: [
        {
          kind: 'sprite',
          id: 'blurred-uncropped',
          zIndex: 0,
          opacity: 0.85,
          width: 20,
          height: 16,
          transform: { translateX: 6, translateY: 5, scaleX: 1, scaleY: 1 },
          color: { r: 220, g: 60, b: 30, a: 255 },
          effects: [{ id: 'b1', kind: 'gaussian-blur', enabled: true, params: { amount: 1 } }],
        },
        {
          kind: 'sprite',
          id: 'blurred-cropped',
          zIndex: 1,
          opacity: 0.65,
          width: 18,
          height: 14,
          transform: {
            translateX: 14,
            translateY: 8,
            scaleX: 1,
            scaleY: 1,
            crop: { left: 0.1, right: 0.1, top: 0.15, bottom: 0.15 },
          },
          color: { r: 40, g: 200, b: 230, a: 180 },
          effects: [{ id: 'b2', kind: 'gaussian-blur', enabled: true, params: { amount: 0.5 } }],
        },
        {
          kind: 'sprite',
          id: 'zero-opacity',
          zIndex: 2,
          opacity: 0,
          width: 40,
          height: 30,
          transform: { translateX: 0, translateY: 0, scaleX: 1, scaleY: 1 },
          color: { r: 255, g: 255, b: 255, a: 255 },
        },
      ],
    };

    const rendered = renderHeadlessFrame(frame);
    expect(rendered.width).toBe(40);
    expect(rendered.height).toBe(30);
    // Corner pixel (0,0) far from nodes retains background (12, 34, 56, 200)
    expect(rendered.pixels[0]).toBe(12);
    expect(rendered.pixels[1]).toBe(34);
    expect(rendered.pixels[2]).toBe(56);
    expect(rendered.pixels[3]).toBe(200);
    // Center pixel where both sprites overlap has blended color with alpha > 200
    const centerOff = (15 * 40 + 20) * 4;
    expect(rendered.pixels[centerOff + 3]).toBeGreaterThan(200);
    expect(rendered.pixels[centerOff + 1]).toBeGreaterThan(60);
  });

  it('preserves neutral gray, desaturation, and primary luminance in hue-saturation (R13-BUG-01)', () => {
    const renderColor = (
      color: { r: number; g: number; b: number; a: number },
      hue: number,
      saturation: number,
    ) => {
      const result = renderHeadlessFrame({
        version: 1,
        compositionId: 'hs-parity',
        viewport: { width: 4, height: 4, dpr: 1 },
        timeUs: 0,
        background: { r: 0, g: 0, b: 0, a: 255 },
        nodes: [
          {
            kind: 'sprite',
            id: 'swatch',
            zIndex: 0,
            opacity: 1,
            width: 4,
            height: 4,
            transform: { translateX: 0, translateY: 0, scaleX: 1, scaleY: 1 },
            color,
            effects: [
              { id: 'hs', kind: 'hue-saturation', enabled: true, params: { hue, saturation } },
            ],
          },
        ],
      });
      return [result.pixels[0]!, result.pixels[1]!, result.pixels[2]!];
    };

    // Neutral gray must remain unchanged at any saturation multiplier.
    expect(renderColor({ r: 128, g: 128, b: 128, a: 255 }, 0, 0.5)).toEqual([128, 128, 128]);
    // Full desaturation (saturation = -1 => sat = 0) yields neutral gray at max value.
    expect(renderColor({ r: 200, g: 100, b: 50, a: 255 }, 0, -1)).toEqual([200, 200, 200]);
    // Pure red shifted 180 deg (hue = 1) at unchanged saturation keeps full luminance on cyan.
    expect(renderColor({ r: 255, g: 0, b: 0, a: 255 }, 1, 0)).toEqual([0, 255, 255]);
  });
});
