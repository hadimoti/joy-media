/** H.273 Log 100 (BT.709 primaries) to working sRGB, with its 1% floor rebased to black. */
export function log100ToSrgb(code: number): number {
  const value = Math.max(0, Math.min(1, code));
  const linear = Math.max(0, (10 ** (2 * (value - 1)) - 0.01) / 0.99);
  return linear <= 0.0031308 ? linear * 12.92 : 1.055 * linear ** (1 / 2.4) - 0.055;
}

const LOG100_BYTES = Uint8Array.from({ length: 256 }, (_, value) =>
  Math.round(log100ToSrgb(value / 255) * 255),
);

/** Transform straight RGBA bytes in place; alpha is unchanged. */
export function applyLog100ToRgba(pixels: Uint8Array | Uint8ClampedArray): void {
  for (let offset = 0; offset + 3 < pixels.length; offset += 4) {
    pixels[offset] = LOG100_BYTES[pixels[offset]!]!;
    pixels[offset + 1] = LOG100_BYTES[pixels[offset + 1]!]!;
    pixels[offset + 2] = LOG100_BYTES[pixels[offset + 2]!]!;
  }
}
