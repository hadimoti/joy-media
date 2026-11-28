/**
 * Gaussian blur contract shared by the Pixi, CPU and native FFmpeg adapters.
 *
 * Strength is a continuous pixel spacing, not a box radius or FFmpeg sigma.
 * Match Pixi 8's five-tap, three-pass optimized kernel on each axis. Work in
 * premultiplied RGBA8, round after each pass, and extend the image with
 * transparent black. Crop only after all six passes.
 */
export const GAUSSIAN_BLUR_WEIGHTS = [0.153388, 0.221461, 0.250301, 0.221461, 0.153388] as const;
export const GAUSSIAN_BLUR_QUALITY = 3;
export const GAUSSIAN_BLUR_KERNEL_SIZE = 5;

export interface GaussianBlurPass {
  readonly axis: 'x' | 'y';
  readonly spacing: number;
}

export interface GaussianBlurPlan {
  readonly amount: number;
  readonly padding: number;
  readonly passes: readonly GaussianBlurPass[];
}

export function gaussianBlurPlan(value: unknown = 4): GaussianBlurPlan {
  const amount =
    typeof value === 'number' && Number.isFinite(value) ? Math.max(0, Math.min(40, value)) : 4;
  if (amount === 0) return { amount, padding: 0, passes: [] };
  const initial = amount / Math.sqrt(1 + 0.25 + 0.0625);
  const spacings = [initial, initial / 2, initial / 4];
  return {
    amount,
    // Bilinear sampling reaches the adjacent texel in each pass, so add the
    // integer supports, rather than rounding only their combined distance.
    padding: spacings.reduce((total, spacing) => total + Math.ceil(2 * spacing), 0),
    passes: (['x', 'y'] as const).flatMap((axis) => spacings.map((spacing) => ({ axis, spacing }))),
  };
}
