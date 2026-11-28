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
    blurPass(current, next, paddedWidth, paddedHeight, pass);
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

function blurPass(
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
