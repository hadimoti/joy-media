import { describe, expect, it } from 'vitest';
import type { ColorGradeIR } from '@joy-media/render-ir';
import { applyColorGradeToPixels, applyVignetteToPixels } from './effects-cpu.js';
import { applyColorGradeV2, prepareColorGradeV2 } from './color-grade-math.js';
import { parseCubeLut, sampleCubeLut } from './lut.js';
import { createBt709YuvExportVideoFrame } from './browser-export.js';

function makeDiverseRgbPatches(): Uint8Array {
  const colors: Array<[number, number, number, number]> = [
    [0, 0, 0, 255],
    [255, 255, 255, 255],
    [255, 0, 0, 255],
    [0, 255, 0, 255],
    [0, 0, 255, 255],
    [255, 255, 0, 255],
    [0, 255, 255, 255],
    [255, 0, 255, 255],
    [128, 128, 128, 128],
    [16, 16, 16, 200],
    [235, 235, 235, 255],
  ];
  // 8x8x8 uniform RGB cube (512 patches) covering the full color gamut.
  for (let r = 0; r < 8; r += 1) {
    for (let g = 0; g < 8; g += 1) {
      for (let b = 0; b < 8; b += 1) {
        colors.push([
          Math.round((r * 255) / 7),
          Math.round((g * 255) / 7),
          Math.round((b * 255) / 7),
          (r * 32 + g * 4 + b) & 255,
        ]);
      }
    }
  }
  const out = new Uint8Array(colors.length * 4);
  for (let i = 0; i < colors.length; i += 1) {
    const [r, g, b, a] = colors[i]!;
    out[i * 4] = r;
    out[i * 4 + 1] = g;
    out[i * 4 + 2] = b;
    out[i * 4 + 3] = a;
  }
  return out;
}

function referenceConvertSrgbRgbaToBt709I420(
  rgba: Uint8Array,
  width: number,
  height: number,
  offset: number,
  stride: number,
): Uint8Array {
  const chromaWidth = width / 2;
  const lumaSize = width * height;
  const chromaSize = lumaSize / 4;
  const output = new Uint8Array(lumaSize + chromaSize * 2);
  const clampByte = (value: number): number => Math.min(255, Math.max(0, Math.round(value)));

  for (let y = 0; y < height; y += 2) {
    for (let x = 0; x < width; x += 2) {
      let cbTotal = 0;
      let crTotal = 0;
      for (let row = y; row < y + 2; row += 1) {
        let sourceOffset = offset + row * stride + x * 4;
        const rowStart = row * width;
        for (let column = x; column < x + 2; column += 1) {
          const r = rgba[sourceOffset]! / 255;
          const g = rgba[sourceOffset + 1]! / 255;
          const b = rgba[sourceOffset + 2]! / 255;
          const yPrime = 0.2126 * r + 0.7152 * g + 0.0722 * b;
          output[rowStart + column] = clampByte(16 + 219 * yPrime);
          cbTotal += 128 + (224 * (b - yPrime)) / (2 * (1 - 0.0722));
          crTotal += 128 + (224 * (r - yPrime)) / (2 * (1 - 0.2126));
          sourceOffset += 4;
        }
      }
      const chromaPixel = (y / 2) * chromaWidth + x / 2;
      output[lumaSize + chromaPixel] = clampByte(cbTotal / 4);
      output[lumaSize + chromaSize + chromaPixel] = clampByte(crTotal / 4);
    }
  }
  return output;
}

function referenceVignette(
  pixels: Uint8Array,
  width: number,
  height: number,
  amount: number,
): void {
  if (amount <= 0) return;
  const cx = width / 2;
  const cy = height / 2;
  const maxDist = Math.hypot(cx, cy);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const dist = Math.hypot(x - cx, y - cy) / maxDist;
      const vig = Math.max(0, (dist - 0.35) / 0.65) * amount;
      if (vig <= 0) continue;
      const offset = (y * width + x) * 4;
      const factor = 1 - vig;
      pixels[offset] = Math.max(0, Math.min(255, Math.round(pixels[offset]! * factor)));
      pixels[offset + 1] = Math.max(0, Math.min(255, Math.round(pixels[offset + 1]! * factor)));
      pixels[offset + 2] = Math.max(0, Math.min(255, Math.round(pixels[offset + 2]! * factor)));
    }
  }
}

describe('H-R1 prepared color-grade v2 & v1 parity', () => {
  const baseV2: ColorGradeIR = {
    version: 2,
    enabled: true,
    lift: 0,
    gamma: 1,
    gain: 1,
    saturation: 1,
  };

  const sampleLut = parseCubeLut(
    [
      'LUT_3D_SIZE 2',
      'DOMAIN_MIN 0.05 0.0 0.0',
      'DOMAIN_MAX 0.95 1.0 1.0',
      '0.02 0.01 0.03',
      '0.92 0.08 0.04',
      '0.05 0.94 0.06',
      '0.96 0.91 0.09',
      '0.04 0.07 0.95',
      '0.93 0.11 0.92',
      '0.08 0.95 0.94',
      '0.98 0.97 0.96',
    ].join('\n'),
  );

  const grades: Array<{
    name: string;
    grade: ColorGradeIR;
    lut?: ReturnType<typeof parseCubeLut>;
  }> = [
    {
      name: 'pure per-channel adjust + wheels + legalRange + softClip',
      grade: {
        ...baseV2,
        adjust: {
          exposure: 0.4,
          temperature: 0.3,
          tint: -0.2,
          contrast: 0.25,
          pivot: 0.42,
        },
        wheels: {
          lift: { r: 0.04, g: -0.02, b: 0.01, master: 0.02 },
          gamma: { r: 0.08, g: -0.05, b: 0.03, master: -0.01 },
          gain: { r: 0.06, g: 0.02, b: -0.04, master: 0.03 },
          offset: { r: -0.01, g: 0.01, b: 0.02, master: 0.01 },
        },
        outputSafety: { softClip: 0.2, legalRange: true },
      },
    },
    {
      name: 'tonal + curves (RGB & per-channel)',
      grade: {
        ...baseV2,
        adjust: {
          exposure: -0.2,
          shadows: 0.35,
          highlights: -0.25,
          blacks: -0.15,
          whites: 0.2,
          saturation: 1.25,
          vibrance: 0.3,
          hue: 18,
        },
        curves: {
          rgb: [
            { x: 0, y: 0.02 },
            { x: 0.3, y: 0.24 },
            { x: 0.7, y: 0.78 },
            { x: 1, y: 0.98 },
          ],
          red: [
            { x: 0, y: 0 },
            { x: 0.5, y: 0.56 },
            { x: 1, y: 1 },
          ],
          green: [
            { x: 0, y: 0 },
            { x: 0.5, y: 0.48 },
            { x: 1, y: 1 },
          ],
          blue: [
            { x: 0, y: 0 },
            { x: 0.5, y: 0.44 },
            { x: 1, y: 1 },
          ],
        },
      },
    },
    {
      name: 'HSL multi-band selectors with circular hue wrap + soft-film look',
      grade: {
        ...baseV2,
        hsl: [
          { hue: 355, hueShift: 15, hueWidth: 35, softness: 0.5, saturation: 0.3, luminance: 0.1 },
          {
            hue: 185,
            hueShift: -20,
            hueWidth: 60,
            softness: 0.25,
            saturation: -0.4,
            luminance: -0.08,
          },
        ],
        lut: { builtIn: 'soft-film', intensity: 0.75 },
      },
    },
    {
      name: 'full pipeline with wheels + tonal + curves + HSL + warm-cinema + .cube LUT + safety',
      grade: {
        ...baseV2,
        adjust: {
          exposure: 0.25,
          temperature: -0.15,
          tint: 0.12,
          contrast: 0.18,
          pivot: 0.48,
          shadows: 0.2,
          highlights: -0.15,
          blacks: -0.08,
          whites: 0.1,
          saturation: 1.1,
          vibrance: 0.22,
          hue: -12,
        },
        wheels: {
          lift: { r: 0.02, g: 0, b: -0.02, master: 0.01 },
          gamma: { r: 0.03, g: -0.01, b: 0.02, master: 0 },
          gain: { r: 0.05, g: 0.01, b: -0.03, master: 0.02 },
          offset: { r: 0, g: 0.01, b: -0.01, master: 0 },
        },
        curves: {
          rgb: [
            { x: 0, y: 0 },
            { x: 0.5, y: 0.55 },
            { x: 1, y: 1 },
          ],
          red: [
            { x: 0, y: 0 },
            { x: 1, y: 1 },
          ],
          green: [
            { x: 0, y: 0 },
            { x: 1, y: 1 },
          ],
          blue: [
            { x: 0, y: 0 },
            { x: 1, y: 1 },
          ],
        },
        hsl: [
          { hue: 30, hueShift: 10, hueWidth: 45, softness: 0.6, saturation: 0.25, luminance: 0.04 },
        ],
        lut: { builtIn: 'warm-cinema', assetId: 'lut-1', sha256: 'a'.repeat(64), intensity: 0.65 },
        outputSafety: { softClip: 0.15, legalRange: true },
      },
      lut: sampleLut,
    },
    {
      name: 'cool-fade + monochrome looks',
      grade: {
        ...baseV2,
        lut: { builtIn: 'cool-fade', intensity: 0.8 },
      },
    },
    {
      name: 'monochrome look',
      grade: {
        ...baseV2,
        lut: { builtIn: 'monochrome', intensity: 1 },
      },
    },
    {
      name: 'rec709 built-in look',
      grade: {
        ...baseV2,
        lut: { builtIn: 'rec709', intensity: 0.9 },
      },
    },
  ];

  it.each(grades)(
    'applyColorGradeToPixels matches scalar applyColorGradeV2 byte-for-byte ($name)',
    ({ grade, lut }) => {
      const patches = makeDiverseRgbPatches();
      const expected = new Uint8Array(patches);
      for (let offset = 0; offset < expected.length; offset += 4) {
        const [r, g, b] = applyColorGradeV2(
          expected[offset]! / 255,
          expected[offset + 1]! / 255,
          expected[offset + 2]! / 255,
          grade,
          lut,
        );
        expected[offset] = Math.max(0, Math.min(255, Math.round(r * 255)));
        expected[offset + 1] = Math.max(0, Math.min(255, Math.round(g * 255)));
        expected[offset + 2] = Math.max(0, Math.min(255, Math.round(b * 255)));
      }

      const actual = new Uint8Array(patches);
      applyColorGradeToPixels(actual, grade, lut);

      expect(actual).toEqual(expected);
      // Verify prepareColorGradeV2 precomputes curves/HSL cleanly.
      const prepared = prepareColorGradeV2(grade, lut);
      expect(prepared.preTonalR).toHaveLength(256);
    },
  );

  it('sampleCubeLut preserves exact trilinear output across custom domains', () => {
    expect(sampleCubeLut(sampleLut, 0.05, 0, 0)[0]).toBeCloseTo(0.02, 6);
    expect(sampleCubeLut(sampleLut, 0.95, 1, 1)[2]).toBeCloseTo(0.96, 6);
    const mid = sampleCubeLut(sampleLut, 0.5, 0.5, 0.5);
    expect(mid[0]).toBeGreaterThan(0.45);
    expect(mid[1]).toBeGreaterThan(0.45);
    expect(mid[2]).toBeGreaterThan(0.45);
  });

  it('v1 color grade preserves alpha and handles saturation=1 fast path & saturation!=1 path', () => {
    const patches = makeDiverseRgbPatches();
    const v1Sat1: ColorGradeIR = {
      enabled: true,
      lift: 0.05,
      gamma: 1.2,
      gain: 1.1,
      saturation: 1,
      lutId: 'contrast',
    };
    const v1SatBoost: ColorGradeIR = { ...v1Sat1, saturation: 1.4, lutId: 'rec709' };

    for (const grade of [v1Sat1, v1SatBoost]) {
      const actual = new Uint8Array(patches);
      applyColorGradeToPixels(actual, grade);
      for (let offset = 0; offset < patches.length; offset += 4) {
        expect(actual[offset + 3]).toBe(patches[offset + 3]);
      }
      expect(actual).not.toEqual(patches);
    }
  });
});

describe('H-R5 BT.709 I420 parity and concurrent buffer isolation', () => {
  it('matches legacy BT.709 limited-range output across full color grid and padded stride/offset', async () => {
    const width = 32;
    const height = 16;
    const offset = 12;
    const stride = width * 4 + 16;
    const rgba = new Uint8Array(offset + height * stride);
    for (let y = 0; y < height; y += 1) {
      for (let x = 0; x < width; x += 1) {
        const p = offset + y * stride + x * 4;
        rgba[p] = (x * 8 + y) & 255;
        rgba[p + 1] = (y * 16 + x * 3) & 255;
        rgba[p + 2] = ((x + y) * 7) & 255;
        rgba[p + 3] = 255;
      }
    }
    const expected = referenceConvertSrgbRgbaToBt709I420(rgba, width, height, offset, stride);

    let capturedI420: Uint8Array | undefined;
    class FakeVideoFrame {
      readonly codedWidth = width;
      readonly codedHeight = height;
      readonly timestamp = 0;
      constructor(source: unknown, init?: { format?: string }) {
        if (init?.format === 'I420' && source instanceof Uint8Array) {
          capturedI420 = source;
        }
      }
      allocationSize(): number {
        return rgba.byteLength;
      }
      async copyTo(dest: AllowSharedBufferSource): Promise<PlaneLayout[]> {
        const target =
          dest instanceof Uint8Array
            ? dest
            : new Uint8Array(
                ArrayBuffer.isView(dest) ? dest.buffer : dest,
                ArrayBuffer.isView(dest) ? dest.byteOffset : 0,
                dest.byteLength,
              );
        target.set(rgba);
        return [{ offset, stride }];
      }
      close(): void {}
    }

    const frame = await createBt709YuvExportVideoFrame(
      {} as CanvasImageSource,
      { timestamp: 0 },
      FakeVideoFrame as unknown as Parameters<typeof createBt709YuvExportVideoFrame>[2],
    );
    frame.close();
    expect(capturedI420).toBeDefined();
    expect(capturedI420).toEqual(expected);
  });

  it('never aliases input RGBA scratch or output I420 buffers across concurrent async calls', async () => {
    const width = 4;
    const height = 4;
    const seenInputBuffers: Uint8Array[] = [];
    const seenOutputBuffers: Uint8Array[] = [];
    const resolvers: Array<() => void> = [];

    const makeFrameCtor = (fillByte: number) =>
      class ConcurrentFakeVideoFrame {
        readonly codedWidth = width;
        readonly codedHeight = height;
        readonly timestamp = 0;
        constructor(source: unknown, init?: { format?: string }) {
          if (init?.format === 'I420' && source instanceof Uint8Array) {
            seenOutputBuffers.push(source);
          }
        }
        allocationSize(): number {
          return width * height * 4;
        }
        async copyTo(dest: AllowSharedBufferSource): Promise<PlaneLayout[]> {
          const target = dest as Uint8Array;
          seenInputBuffers.push(target);
          target.fill(fillByte);
          // Suspend both calls simultaneously to prove no scratch aliasing occurs.
          await new Promise<void>((resolve) => {
            resolvers.push(resolve);
            if (resolvers.length === 2) {
              for (const r of resolvers) r();
            }
          });
          return [{ offset: 0, stride: width * 4 }];
        }
        close(): void {}
      };

    const [frameA, frameB] = await Promise.all([
      createBt709YuvExportVideoFrame(
        {} as CanvasImageSource,
        { timestamp: 0 },
        makeFrameCtor(20) as unknown as Parameters<typeof createBt709YuvExportVideoFrame>[2],
      ),
      createBt709YuvExportVideoFrame(
        {} as CanvasImageSource,
        { timestamp: 33_333 },
        makeFrameCtor(220) as unknown as Parameters<typeof createBt709YuvExportVideoFrame>[2],
      ),
    ]);
    frameA.close();
    frameB.close();

    expect(seenInputBuffers).toHaveLength(2);
    expect(seenInputBuffers[0]).not.toBe(seenInputBuffers[1]);
    expect(seenOutputBuffers).toHaveLength(2);
    expect(seenOutputBuffers[0]).not.toBe(seenOutputBuffers[1]);
    // Verify frameA stayed dark (20) and frameB stayed bright (220) without cross-contamination.
    expect(seenOutputBuffers[0]![0]).toBeLessThan(40);
    expect(seenOutputBuffers[1]![0]).toBeGreaterThan(190);
  });

  it('still throws RangeError for odd dimensions', async () => {
    class OddVideoFrame {
      readonly codedWidth = 3;
      readonly codedHeight = 2;
      readonly timestamp = 0;
      close(): void {}
    }
    await expect(
      createBt709YuvExportVideoFrame(
        {} as CanvasImageSource,
        { timestamp: 0 },
        OddVideoFrame as unknown as Parameters<typeof createBt709YuvExportVideoFrame>[2],
      ),
    ).rejects.toThrow(RangeError);
  });
});

describe('H-R7b applyVignetteToPixels parity', () => {
  it.each([
    { width: 64, height: 36, amount: 0.6 },
    { width: 63, height: 37, amount: 0.85 },
    { width: 32, height: 32, amount: 1.5 },
    { width: 16, height: 16, amount: 0 },
  ])(
    'matches legacy Math.hypot vignette byte-for-byte ($width x $height, amount=$amount)',
    ({ width, height, amount }) => {
      const source = new Uint8Array(width * height * 4);
      for (let i = 0; i < source.length; i += 4) {
        source[i] = (i * 13) & 255;
        source[i + 1] = (i * 29 + 7) & 255;
        source[i + 2] = (i * 53 + 19) & 255;
        source[i + 3] = (i * 7 + 100) & 255;
      }
      const expected = new Uint8Array(source);
      const actual = new Uint8Array(source);

      referenceVignette(expected, width, height, amount);
      applyVignetteToPixels(actual, width, height, amount);

      expect(actual).toEqual(expected);
    },
  );
});
