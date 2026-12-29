import { describe, expect, it } from 'vitest';
import { compositeRgbaOver } from './film-render-compositor.js';

function referenceCompositeRgbaOver(
  dest: Uint8Array,
  destW: number,
  destH: number,
  src: Uint8Array,
  srcW: number,
  srcH: number,
  destX: number,
  destY: number,
  targetW: number,
  targetH: number,
  opacity: number,
): void {
  const clampedOpacity = Math.max(0, Math.min(1, opacity));
  if (clampedOpacity <= 0 || srcW <= 0 || srcH <= 0 || targetW <= 0 || targetH <= 0) return;

  const x0 = Math.max(0, Math.floor(destX));
  const y0 = Math.max(0, Math.floor(destY));
  const x1 = Math.min(destW, Math.ceil(destX + targetW));
  const y1 = Math.min(destH, Math.ceil(destY + targetH));

  for (let y = y0; y < y1; y += 1) {
    const v = (y - destY) / Math.max(1, targetH);
    const sy = Math.min(srcH - 1, Math.max(0, Math.floor(v * srcH)));
    for (let x = x0; x < x1; x += 1) {
      const u = (x - destX) / Math.max(1, targetW);
      const sx = Math.min(srcW - 1, Math.max(0, Math.floor(u * srcW)));
      const sOff = (sy * srcW + sx) * 4;
      const sa = (src[sOff + 3]! / 255) * clampedOpacity;
      if (sa <= 0) continue;
      const dOff = (y * destW + x) * 4;
      const da = dest[dOff + 3]! / 255;
      const outA = sa + da * (1 - sa);
      if (outA <= 0) continue;
      dest[dOff] = Math.round((src[sOff]! * sa + dest[dOff]! * da * (1 - sa)) / outA);
      dest[dOff + 1] = Math.round((src[sOff + 1]! * sa + dest[dOff + 1]! * da * (1 - sa)) / outA);
      dest[dOff + 2] = Math.round((src[sOff + 2]! * sa + dest[dOff + 2]! * da * (1 - sa)) / outA);
      dest[dOff + 3] = Math.round(outA * 255);
    }
  }
}

function makePatternRgba(width: number, height: number, seed: number): Uint8Array {
  const buf = new Uint8Array(width * height * 4);
  for (let p = 0; p < width * height; p += 1) {
    const off = p * 4;
    buf[off] = (p * 17 + seed) & 255;
    buf[off + 1] = (p * 31 + seed * 3) & 255;
    buf[off + 2] = (p * 53 + seed * 7) & 255;
    const mod = (p + seed) % 5;
    buf[off + 3] = mod === 0 ? 0 : mod === 1 ? 255 : (p * 47 + 20) & 255;
  }
  return buf;
}

describe('compositeRgbaOver bit-exact parity (H-R3)', () => {
  it.each([
    {
      name: '1:1 full-frame opaque+semi-transparent at opacity 1',
      destW: 32,
      destH: 20,
      srcW: 32,
      srcH: 20,
      destX: 0,
      destY: 0,
      targetW: 32,
      targetH: 20,
      opacity: 1,
    },
    {
      name: 'scaled up with fractional offset and clipping',
      destW: 40,
      destH: 28,
      srcW: 16,
      srcH: 12,
      destX: -4.25,
      destY: 5.5,
      targetW: 38.75,
      targetH: 27.25,
      opacity: 1,
    },
    {
      name: 'scaled down at partial opacity 0.63',
      destW: 30,
      destH: 20,
      srcW: 48,
      srcH: 36,
      destX: 5,
      destY: 3,
      targetW: 20,
      targetH: 14,
      opacity: 0.63,
    },
  ])('matches reference alpha-over byte-for-byte ($name)', (c) => {
    const destInit = makePatternRgba(c.destW, c.destH, 11);
    const src = makePatternRgba(c.srcW, c.srcH, 29);
    const expected = new Uint8Array(destInit);
    const actual = new Uint8Array(destInit);

    referenceCompositeRgbaOver(
      expected,
      c.destW,
      c.destH,
      src,
      c.srcW,
      c.srcH,
      c.destX,
      c.destY,
      c.targetW,
      c.targetH,
      c.opacity,
    );
    compositeRgbaOver(
      actual,
      c.destW,
      c.destH,
      src,
      c.srcW,
      c.srcH,
      c.destX,
      c.destY,
      c.targetW,
      c.targetH,
      c.opacity,
    );

    expect(actual).toEqual(expected);
  });

  it('handles unaligned byteOffset subarrays identically via byte fallback', () => {
    const destBacking = new Uint8Array(16 * 12 * 4 + 3);
    const srcBacking = new Uint8Array(16 * 12 * 4 + 3);
    const destUnaligned = destBacking.subarray(1, 1 + 16 * 12 * 4);
    const srcUnaligned = srcBacking.subarray(2, 2 + 16 * 12 * 4);
    destUnaligned.set(makePatternRgba(16, 12, 3));
    srcUnaligned.set(makePatternRgba(16, 12, 7));

    const expected = new Uint8Array(destUnaligned);
    referenceCompositeRgbaOver(expected, 16, 12, srcUnaligned, 16, 12, 0, 0, 16, 12, 1);
    compositeRgbaOver(destUnaligned, 16, 12, srcUnaligned, 16, 12, 0, 0, 16, 12, 1);

    expect(destUnaligned).toEqual(expected);
  });
});
