import {
  GAUSSIAN_BLUR_WEIGHTS,
  gaussianBlurPlan,
  type GaussianBlurPass,
} from '@joy-media/visual-effects/blur-contract';

/** Apply the shared six-pass blur to straight RGBA; the internal surface is premultiplied. */
export function applyGaussianBlur(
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
  const srcRowBytes = width * 4;
  const padRowBytes = paddedWidth * 4;
  const padOffsetBytes = padding * 4;

  for (let y = 0; y < height; y++) {
    let inOff = y * srcRowBytes;
    let outOff = (y + padding) * padRowBytes + padOffsetBytes;
    const rowEnd = inOff + srcRowBytes;
    for (; inOff < rowEnd; inOff += 4, outOff += 4) {
      const alpha = pixels[inOff + 3]!;
      if (alpha === 0) continue;
      if (alpha === 255) {
        current[outOff] = pixels[inOff]!;
        current[outOff + 1] = pixels[inOff + 1]!;
        current[outOff + 2] = pixels[inOff + 2]!;
        current[outOff + 3] = 255;
      } else {
        current[outOff] = Math.round((pixels[inOff]! * alpha) / 255);
        current[outOff + 1] = Math.round((pixels[inOff + 1]! * alpha) / 255);
        current[outOff + 2] = Math.round((pixels[inOff + 2]! * alpha) / 255);
        current[outOff + 3] = alpha;
      }
    }
  }
  for (const pass of plan.passes) {
    blurPass(current, next, paddedWidth, paddedHeight, pass);
    [current, next] = [next, current];
  }
  for (let y = 0; y < height; y++) {
    let inOff = (y + padding) * padRowBytes + padOffsetBytes;
    let outOff = y * srcRowBytes;
    const rowEnd = outOff + srcRowBytes;
    for (; outOff < rowEnd; inOff += 4, outOff += 4) {
      const alpha = current[inOff + 3]!;
      if (alpha === 0) {
        pixels[outOff] = 0;
        pixels[outOff + 1] = 0;
        pixels[outOff + 2] = 0;
        pixels[outOff + 3] = 0;
      } else if (alpha === 255) {
        pixels[outOff] = current[inOff]!;
        pixels[outOff + 1] = current[inOff + 1]!;
        pixels[outOff + 2] = current[inOff + 2]!;
        pixels[outOff + 3] = 255;
      } else {
        const r = Math.round((current[inOff]! * 255) / alpha);
        const g = Math.round((current[inOff + 1]! * 255) / alpha);
        const b = Math.round((current[inOff + 2]! * 255) / alpha);
        pixels[outOff] = r > 255 ? 255 : r;
        pixels[outOff + 1] = g > 255 ? 255 : g;
        pixels[outOff + 2] = b > 255 ? 255 : b;
        pixels[outOff + 3] = alpha;
      }
    }
  }
}

function blurPass(
  input: Uint8Array,
  output: Uint8Array,
  width: number,
  height: number,
  pass: GaussianBlurPass,
): void {
  if (GAUSSIAN_BLUR_WEIGHTS.length !== 5) {
    blurPassGeneric(input, output, width, height, pass);
    return;
  }

  const w0 = GAUSSIAN_BLUR_WEIGHTS[0]!;
  const w1 = GAUSSIAN_BLUR_WEIGHTS[1]!;
  const w2 = GAUSSIAN_BLUR_WEIGHTS[2]!;
  const w3 = GAUSSIAN_BLUR_WEIGHTS[3]!;
  const w4 = GAUSSIAN_BLUR_WEIGHTS[4]!;
  const spacing = pass.spacing;
  const rowBytes = width * 4;
  const isIntSpacing = Number.isInteger(spacing);

  if (pass.axis === 'x') {
    if (isIntSpacing) {
      const step = spacing;
      const s1 = step * 4;
      const s2 = s1 * 2;
      const margin = Math.abs(step) * 2;
      const xInteriorStart = Math.min(width, margin);
      const xInteriorEnd = Math.max(xInteriorStart, width - margin);

      for (let y = 0; y < height; y++) {
        const rowStart = y * rowBytes;

        // Left border (bounds-checked)
        for (let x = 0; x < xInteriorStart; x++) {
          const base = rowStart + x * 4;
          const x0 = x - 2 * step;
          const x1 = x - step;
          const x3 = x + step;
          const x4 = x + 2 * step;
          const o0 = x0 >= 0 && x0 < width ? rowStart + x0 * 4 : -1;
          const o1 = x1 >= 0 && x1 < width ? rowStart + x1 * 4 : -1;
          const o3 = x3 >= 0 && x3 < width ? rowStart + x3 * 4 : -1;
          const o4 = x4 >= 0 && x4 < width ? rowStart + x4 * 4 : -1;
          for (let c = 0; c < 4; c++) {
            const val =
              (o0 >= 0 ? input[o0 + c]! : 0) * w0 +
              (o1 >= 0 ? input[o1 + c]! : 0) * w1 +
              input[base + c]! * w2 +
              (o3 >= 0 ? input[o3 + c]! : 0) * w3 +
              (o4 >= 0 ? input[o4 + c]! : 0) * w4;
            output[base + c] = Math.round(val);
          }
        }

        // Interior fast path: zero bounds checks, zero linear interpolation, 4-channel unrolled.
        const interiorEndOff = rowStart + xInteriorEnd * 4;
        for (let off = rowStart + xInteriorStart * 4; off < interiorEndOff; off += 4) {
          output[off] =
            (input[off - s2]! * w0 +
              input[off - s1]! * w1 +
              input[off]! * w2 +
              input[off + s1]! * w3 +
              input[off + s2]! * w4 +
              0.5) |
            0;
          output[off + 1] =
            (input[off - s2 + 1]! * w0 +
              input[off - s1 + 1]! * w1 +
              input[off + 1]! * w2 +
              input[off + s1 + 1]! * w3 +
              input[off + s2 + 1]! * w4 +
              0.5) |
            0;
          output[off + 2] =
            (input[off - s2 + 2]! * w0 +
              input[off - s1 + 2]! * w1 +
              input[off + 2]! * w2 +
              input[off + s1 + 2]! * w3 +
              input[off + s2 + 2]! * w4 +
              0.5) |
            0;
          output[off + 3] =
            (input[off - s2 + 3]! * w0 +
              input[off - s1 + 3]! * w1 +
              input[off + 3]! * w2 +
              input[off + s1 + 3]! * w3 +
              input[off + s2 + 3]! * w4 +
              0.5) |
            0;
        }

        // Right border (bounds-checked)
        for (let x = xInteriorEnd; x < width; x++) {
          const base = rowStart + x * 4;
          const x0 = x - 2 * step;
          const x1 = x - step;
          const x3 = x + step;
          const x4 = x + 2 * step;
          const o0 = x0 >= 0 && x0 < width ? rowStart + x0 * 4 : -1;
          const o1 = x1 >= 0 && x1 < width ? rowStart + x1 * 4 : -1;
          const o3 = x3 >= 0 && x3 < width ? rowStart + x3 * 4 : -1;
          const o4 = x4 >= 0 && x4 < width ? rowStart + x4 * 4 : -1;
          for (let c = 0; c < 4; c++) {
            const val =
              (o0 >= 0 ? input[o0 + c]! : 0) * w0 +
              (o1 >= 0 ? input[o1 + c]! : 0) * w1 +
              input[base + c]! * w2 +
              (o3 >= 0 ? input[o3 + c]! : 0) * w3 +
              (o4 >= 0 ? input[o4 + c]! : 0) * w4;
            output[base + c] = Math.round(val);
          }
        }
      }
      return;
    }

    // Horizontal fractional spacing: hoist integer offsets & interpolation weights outside pixel loop.
    const d0 = Math.floor(-2 * spacing);
    const d1 = Math.floor(-spacing);
    const d3 = Math.floor(spacing);
    const d4 = Math.floor(2 * spacing);
    const f0 = -2 * spacing - d0;
    const f1 = -spacing - d1;
    const f3 = spacing - d3;
    const f4 = 2 * spacing - d4;
    const omf0 = 1 - f0;
    const omf1 = 1 - f1;
    const omf3 = 1 - f3;
    const omf4 = 1 - f4;
    const o0L = d0 * 4;
    const o0H = (d0 + 1) * 4;
    const o1L = d1 * 4;
    const o1H = (d1 + 1) * 4;
    const o3L = d3 * 4;
    const o3H = (d3 + 1) * 4;
    const o4L = d4 * 4;
    const o4H = (d4 + 1) * 4;

    const leftMargin = Math.max(0, -d0, -d1, -d3, -d4);
    const rightMargin = Math.max(0, d0 + 1, d1 + 1, d3 + 1, d4 + 1);
    const xInteriorStart = Math.min(width, leftMargin);
    const xInteriorEnd = Math.max(xInteriorStart, width - rightMargin);

    const blurHorizontalEdgePixel = (rowStart: number, x: number): void => {
      const base = rowStart + x * 4;
      const s0 = x - 2 * spacing;
      const l0 = Math.floor(s0);
      const fr0 = s0 - l0;
      const s1 = x - spacing;
      const l1 = Math.floor(s1);
      const fr1 = s1 - l1;
      const s3 = x + spacing;
      const l3 = Math.floor(s3);
      const fr3 = s3 - l3;
      const s4 = x + 2 * spacing;
      const l4 = Math.floor(s4);
      const fr4 = s4 - l4;

      const p0L = l0 >= 0 && l0 < width ? rowStart + l0 * 4 : -1;
      const p0H = l0 + 1 >= 0 && l0 + 1 < width ? rowStart + (l0 + 1) * 4 : -1;
      const p1L = l1 >= 0 && l1 < width ? rowStart + l1 * 4 : -1;
      const p1H = l1 + 1 >= 0 && l1 + 1 < width ? rowStart + (l1 + 1) * 4 : -1;
      const p3L = l3 >= 0 && l3 < width ? rowStart + l3 * 4 : -1;
      const p3H = l3 + 1 >= 0 && l3 + 1 < width ? rowStart + (l3 + 1) * 4 : -1;
      const p4L = l4 >= 0 && l4 < width ? rowStart + l4 * 4 : -1;
      const p4H = l4 + 1 >= 0 && l4 + 1 < width ? rowStart + (l4 + 1) * 4 : -1;

      for (let c = 0; c < 4; c++) {
        const v0 =
          ((p0L >= 0 ? input[p0L + c]! : 0) * (1 - fr0) + (p0H >= 0 ? input[p0H + c]! : 0) * fr0) *
          w0;
        const v1 =
          ((p1L >= 0 ? input[p1L + c]! : 0) * (1 - fr1) + (p1H >= 0 ? input[p1H + c]! : 0) * fr1) *
          w1;
        const v2 = input[base + c]! * w2;
        const v3 =
          ((p3L >= 0 ? input[p3L + c]! : 0) * (1 - fr3) + (p3H >= 0 ? input[p3H + c]! : 0) * fr3) *
          w3;
        const v4 =
          ((p4L >= 0 ? input[p4L + c]! : 0) * (1 - fr4) + (p4H >= 0 ? input[p4H + c]! : 0) * fr4) *
          w4;
        output[base + c] = Math.round(v0 + v1 + v2 + v3 + v4);
      }
    };

    for (let y = 0; y < height; y++) {
      const rowStart = y * rowBytes;
      for (let x = 0; x < xInteriorStart; x++) {
        blurHorizontalEdgePixel(rowStart, x);
      }

      const interiorEndOff = rowStart + xInteriorEnd * 4;
      for (let p = rowStart + xInteriorStart * 4; p < interiorEndOff; p++) {
        const val =
          (input[p + o0L]! * omf0 + input[p + o0H]! * f0) * w0 +
          (input[p + o1L]! * omf1 + input[p + o1H]! * f1) * w1 +
          input[p]! * w2 +
          (input[p + o3L]! * omf3 + input[p + o3H]! * f3) * w3 +
          (input[p + o4L]! * omf4 + input[p + o4H]! * f4) * w4;
        output[p] = (val + 0.5) | 0;
      }

      for (let x = xInteriorEnd; x < width; x++) {
        blurHorizontalEdgePixel(rowStart, x);
      }
    }
    return;
  }

  // Vertical pass (`axis === 'y'`): all row coordinates and weights are invariant across `x`!
  if (isIntSpacing) {
    const step = spacing;
    for (let y = 0; y < height; y++) {
      const dstRow = y * rowBytes;
      const y0 = y - 2 * step;
      const y1 = y - step;
      const y3 = y + step;
      const y4 = y + 2 * step;
      const inBounds =
        y0 >= 0 &&
        y0 < height &&
        y1 >= 0 &&
        y1 < height &&
        y3 >= 0 &&
        y3 < height &&
        y4 >= 0 &&
        y4 < height;
      if (inBounds) {
        const r0 = y0 * rowBytes;
        const r1 = y1 * rowBytes;
        const r2 = dstRow;
        const r3 = y3 * rowBytes;
        const r4 = y4 * rowBytes;
        for (let i = 0; i < rowBytes; i++) {
          output[dstRow + i] =
            (input[r0 + i]! * w0 +
              input[r1 + i]! * w1 +
              input[r2 + i]! * w2 +
              input[r3 + i]! * w3 +
              input[r4 + i]! * w4 +
              0.5) |
            0;
        }
      } else {
        const r0 = y0 >= 0 && y0 < height ? y0 * rowBytes : -1;
        const r1 = y1 >= 0 && y1 < height ? y1 * rowBytes : -1;
        const r2 = dstRow;
        const r3 = y3 >= 0 && y3 < height ? y3 * rowBytes : -1;
        const r4 = y4 >= 0 && y4 < height ? y4 * rowBytes : -1;
        for (let i = 0; i < rowBytes; i++) {
          const val =
            (r0 >= 0 ? input[r0 + i]! : 0) * w0 +
            (r1 >= 0 ? input[r1 + i]! : 0) * w1 +
            input[r2 + i]! * w2 +
            (r3 >= 0 ? input[r3 + i]! : 0) * w3 +
            (r4 >= 0 ? input[r4 + i]! : 0) * w4;
          output[dstRow + i] = Math.round(val);
        }
      }
    }
    return;
  }

  // Vertical fractional spacing: compute all 5 tap row offsets & fractions ONCE per row.
  for (let y = 0; y < height; y++) {
    const dstRow = y * rowBytes;
    const s0 = y - 2 * spacing;
    const l0 = Math.floor(s0);
    const f0 = s0 - l0;
    const omf0 = 1 - f0;

    const s1 = y - spacing;
    const l1 = Math.floor(s1);
    const f1 = s1 - l1;
    const omf1 = 1 - f1;

    const s3 = y + spacing;
    const l3 = Math.floor(s3);
    const f3 = s3 - l3;
    const omf3 = 1 - f3;

    const s4 = y + 2 * spacing;
    const l4 = Math.floor(s4);
    const f4 = s4 - l4;
    const omf4 = 1 - f4;

    const allInBounds =
      l0 >= 0 &&
      l0 + 1 < height &&
      l1 >= 0 &&
      l1 + 1 < height &&
      l3 >= 0 &&
      l3 + 1 < height &&
      l4 >= 0 &&
      l4 + 1 < height;

    if (allInBounds) {
      const r0L = l0 * rowBytes;
      const r0H = (l0 + 1) * rowBytes;
      const r1L = l1 * rowBytes;
      const r1H = (l1 + 1) * rowBytes;
      const r2 = dstRow;
      const r3L = l3 * rowBytes;
      const r3H = (l3 + 1) * rowBytes;
      const r4L = l4 * rowBytes;
      const r4H = (l4 + 1) * rowBytes;
      for (let i = 0; i < rowBytes; i++) {
        const val =
          (input[r0L + i]! * omf0 + input[r0H + i]! * f0) * w0 +
          (input[r1L + i]! * omf1 + input[r1H + i]! * f1) * w1 +
          input[r2 + i]! * w2 +
          (input[r3L + i]! * omf3 + input[r3H + i]! * f3) * w3 +
          (input[r4L + i]! * omf4 + input[r4H + i]! * f4) * w4;
        output[dstRow + i] = (val + 0.5) | 0;
      }
    } else {
      const r0L = l0 >= 0 && l0 < height ? l0 * rowBytes : -1;
      const r0H = l0 + 1 >= 0 && l0 + 1 < height ? (l0 + 1) * rowBytes : -1;
      const r1L = l1 >= 0 && l1 < height ? l1 * rowBytes : -1;
      const r1H = l1 + 1 >= 0 && l1 + 1 < height ? (l1 + 1) * rowBytes : -1;
      const r2 = dstRow;
      const r3L = l3 >= 0 && l3 < height ? l3 * rowBytes : -1;
      const r3H = l3 + 1 >= 0 && l3 + 1 < height ? (l3 + 1) * rowBytes : -1;
      const r4L = l4 >= 0 && l4 < height ? l4 * rowBytes : -1;
      const r4H = l4 + 1 >= 0 && l4 + 1 < height ? (l4 + 1) * rowBytes : -1;
      for (let i = 0; i < rowBytes; i++) {
        const v0 =
          ((r0L >= 0 ? input[r0L + i]! : 0) * omf0 + (r0H >= 0 ? input[r0H + i]! : 0) * f0) * w0;
        const v1 =
          ((r1L >= 0 ? input[r1L + i]! : 0) * omf1 + (r1H >= 0 ? input[r1H + i]! : 0) * f1) * w1;
        const v2 = input[r2 + i]! * w2;
        const v3 =
          ((r3L >= 0 ? input[r3L + i]! : 0) * omf3 + (r3H >= 0 ? input[r3H + i]! : 0) * f3) * w3;
        const v4 =
          ((r4L >= 0 ? input[r4L + i]! : 0) * omf4 + (r4H >= 0 ? input[r4H + i]! : 0) * f4) * w4;
        output[dstRow + i] = Math.round(v0 + v1 + v2 + v3 + v4);
      }
    }
  }
}

function blurPassGeneric(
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
