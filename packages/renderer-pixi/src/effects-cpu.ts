/**
 * CPU-side effect / color-grade helpers shared by the Node software rasterizer.
 * Browser Pixi filter construction lives in `effects-pixi.ts` so this module
 * stays free of `pixi.js` (required for Node vitest / golden parity).
 */

import type { ColorGradeIR, EffectInstanceIR, NodeRect, Rgba } from '@joy-media/render-ir';
import {
  bezierMaskAlpha,
  bezierMaskGeometry,
  chromaKeyColor,
  chromaKeyParams,
  log100ToSrgb,
  rectangleMaskAlpha,
  rectangleMaskGeometry,
} from '@joy-media/visual-effects';
import { applyPreparedColorGradeV2ToPixels, prepareColorGradeV2 } from './color-grade-math.js';
import type { ParsedCubeLut } from './lut.js';

export function isIdentityColorGrade(grade: ColorGradeIR | undefined): boolean {
  if (grade === undefined) return true;
  if (grade.enabled === false) return true;
  if (grade.version === 2) {
    const a = grade.adjust;
    const wheels = grade.wheels;
    const sectionsIdentity =
      (a === undefined ||
        (a.temperature === 0 &&
          a.tint === 0 &&
          a.exposure === 0 &&
          a.contrast === 0 &&
          a.highlights === 0 &&
          a.shadows === 0 &&
          a.whites === 0 &&
          a.blacks === 0 &&
          a.saturation === 1 &&
          a.vibrance === 0 &&
          a.hue === 0)) &&
      (wheels === undefined ||
        Object.values(wheels).every(
          (wheel) => wheel.r === 0 && wheel.g === 0 && wheel.b === 0 && wheel.master === 0,
        )) &&
      (grade.curves === undefined ||
        Object.values(grade.curves).every(
          (points) =>
            points.length >= 2 &&
            points[0]?.x === 0 &&
            points.at(-1)?.x === 1 &&
            points.every((point) => point.x === point.y),
        )) &&
      (grade.hsl === undefined ||
        grade.hsl.every(
          (band) => band.saturation === 0 && band.luminance === 0 && (band.hueShift ?? 0) === 0,
        )) &&
      (grade.lut === undefined ||
        grade.lut.intensity === 0 ||
        (grade.lut.assetId === undefined &&
          !grade.lut.sha256 &&
          (grade.lut.builtIn === undefined || grade.lut.builtIn === 'none'))) &&
      (grade.lutId === undefined || grade.lutId === 'none') &&
      (grade.outputSafety === undefined ||
        (grade.outputSafety.softClip === 0 && !grade.outputSafety.legalRange));
    return sectionsIdentity;
  }
  return (
    grade.lift === 0 &&
    grade.gamma === 1 &&
    grade.gain === 1 &&
    grade.saturation === 1 &&
    (grade.lutId === undefined || grade.lutId === 'none')
  );
}

export function effectsSignature(effects: readonly EffectInstanceIR[] | undefined): string {
  if (effects === undefined || effects.length === 0) return '';
  return effects
    .filter((effect) => effect.enabled)
    .map((effect) => `${effect.id}:${effect.kind}:${stableParams(effect.params)}`)
    .join('|');
}

export function colorGradeSignature(grade: ColorGradeIR | undefined): string {
  if (grade === undefined || isIdentityColorGrade(grade)) return '';
  return JSON.stringify(grade);
}

/** CPU color-grade of a full RGBA8 surface (Node / parity path). */
export function applyColorGradeToPixels(
  pixels: Uint8Array | Uint8ClampedArray,
  grade: ColorGradeIR | undefined,
  cubeLut?: ParsedCubeLut,
): void {
  if (grade === undefined || isIdentityColorGrade(grade)) return;
  if (grade.version === 2) {
    applyPreparedColorGradeV2ToPixels(pixels, prepareColorGradeV2(grade, cubeLut));
    return;
  }
  const channelLut = new Float64Array(256);
  for (let i = 0; i < 256; i += 1) {
    channelLut[i] = gradeChannel(i / 255, grade);
  }
  const saturation = grade.saturation;
  const contrastAmount = grade.lutId === 'contrast' ? 0.25 : grade.lutId === 'rec709' ? 0.1 : 0;
  if (saturation === 1) {
    const byteLut = new Uint8Array(256);
    for (let i = 0; i < 256; i += 1) {
      let v = channelLut[i]!;
      if (contrastAmount !== 0) v = contrastChannel(v, contrastAmount);
      byteLut[i] = clampByte(v * 255);
    }
    for (let offset = 0; offset < pixels.length; offset += 4) {
      pixels[offset] = byteLut[pixels[offset]!]!;
      pixels[offset + 1] = byteLut[pixels[offset + 1]!]!;
      pixels[offset + 2] = byteLut[pixels[offset + 2]!]!;
    }
    return;
  }
  for (let offset = 0; offset < pixels.length; offset += 4) {
    let r = channelLut[pixels[offset]!]!;
    let g = channelLut[pixels[offset + 1]!]!;
    let b = channelLut[pixels[offset + 2]!]!;
    const lum = 0.2126 * r + 0.7152 * g + 0.0722 * b;
    r = lum + (r - lum) * saturation;
    g = lum + (g - lum) * saturation;
    b = lum + (b - lum) * saturation;
    if (contrastAmount !== 0) {
      r = contrastChannel(r, contrastAmount);
      g = contrastChannel(g, contrastAmount);
      b = contrastChannel(b, contrastAmount);
    }
    pixels[offset] = clampByte(r * 255);
    pixels[offset + 1] = clampByte(g * 255);
    pixels[offset + 2] = clampByte(b * 255);
  }
}

/** Sample a color after per-object CPU effects (grain / simple glow tint). */
export function applyCpuEffectsToColor(
  color: Rgba,
  effects: readonly EffectInstanceIR[] | undefined,
  localX: number,
  localY: number,
  box?: NodeRect,
  bezierCache?: Map<EffectInstanceIR, ReturnType<typeof bezierMaskGeometry>>,
): Rgba {
  if (effects === undefined || effects.length === 0) return color;
  let r = color.r;
  let g = color.g;
  let b = color.b;
  let a = color.a;
  if (effects.some((effect) => effect.enabled && effect.kind === 'log100-input')) {
    r = clampByte(log100ToSrgb(r / 255) * 255);
    g = clampByte(log100ToSrgb(g / 255) * 255);
    b = clampByte(log100ToSrgb(b / 255) * 255);
  }
  for (const effect of effects) {
    if (!effect.enabled) continue;
    switch (effect.kind) {
      case 'chroma-key': {
        [r, g, b, a] = chromaKeyColor(r, g, b, a, chromaKeyParams(effect.params)).map(
          clampByte,
        ) as [number, number, number, number];
        break;
      }
      case 'bezier-mask': {
        if (box) {
          let geometry = bezierCache?.get(effect);
          if (!geometry) {
            geometry = bezierMaskGeometry(effect.params, box.width, box.height);
            bezierCache?.set(effect, geometry);
          }
          a = clampByte(a * bezierMaskAlpha(geometry, localX - box.x, localY - box.y));
        }
        break;
      }
      case 'rectangle-mask': {
        if (box)
          a = clampByte(
            a *
              rectangleMaskAlpha(
                rectangleMaskGeometry(effect.params, box.width, box.height),
                localX - box.x,
                localY - box.y,
              ),
          );
        break;
      }
      case 'grain': {
        const amount = effect.params.amount ?? 0.2;
        const n = (hashNoise(localX, localY) - 0.5) * amount * 255;
        r = clampByte(r + n);
        g = clampByte(g + n);
        b = clampByte(b + n);
        break;
      }
      case 'glow': {
        const amount = effect.params.amount ?? 0.4;
        r = clampByte(r + amount * 40);
        g = clampByte(g + amount * 40);
        b = clampByte(b + amount * 40);
        break;
      }
      case 'sharpen': {
        const amount = effect.params.amount ?? 0.3;
        r = clampByte(lumPush(r, amount));
        g = clampByte(lumPush(g, amount));
        b = clampByte(lumPush(b, amount));
        break;
      }
      case 'shadow': {
        const opacity = effect.params.opacity ?? 0.5;
        a = clampByte(a * (1 - opacity * 0.15));
        break;
      }
      default:
        break;
    }
  }
  return { r, g, b, a };
}

/** Frame-level vignette darken for Node surfaces. */
export function applyVignetteToPixels(
  pixels: Uint8Array,
  width: number,
  height: number,
  amount: number,
): void {
  if (amount <= 0 || width <= 0 || height <= 0) return;
  const cx = width * 0.5;
  const cy = height * 0.5;
  const maxDist = Math.hypot(cx, cy);
  if (maxDist <= 0) return;
  const innerRadius = 0.35 * maxDist;
  const innerRadiusSq = innerRadius * innerRadius;
  const invOuterSpan = amount / (0.65 * maxDist);
  const rowStride = width * 4;
  for (let y = 0; y < height; y++) {
    const dy = y - cy;
    const dySq = dy * dy;
    const rowOffset = y * rowStride;
    for (let x = 0; x < width; x++) {
      const dx = x - cx;
      const distSq = dx * dx + dySq;
      if (distSq <= innerRadiusSq) continue;
      const vig = (Math.sqrt(distSq) - innerRadius) * invOuterSpan;
      if (vig <= 0) continue;
      const offset = rowOffset + x * 4;
      const factor = 1 - vig;
      if (factor <= 0) {
        pixels[offset] = 0;
        pixels[offset + 1] = 0;
        pixels[offset + 2] = 0;
      } else {
        const r = pixels[offset]! * factor;
        const g = pixels[offset + 1]! * factor;
        const b = pixels[offset + 2]! * factor;
        pixels[offset] = r >= 255 ? 255 : (r + 0.5) | 0;
        pixels[offset + 1] = g >= 255 ? 255 : (g + 0.5) | 0;
        pixels[offset + 2] = b >= 255 ? 255 : (b + 0.5) | 0;
      }
    }
  }
}

function gradeChannel(v: number, grade: ColorGradeIR): number {
  let x = v * grade.gain + grade.lift;
  x = Math.max(0, x);
  if (grade.gamma !== 1 && x > 0) {
    x = Math.pow(x, 1 / Math.max(0.01, grade.gamma));
  }
  return Math.min(1, Math.max(0, x));
}

function contrastChannel(v: number, amount: number): number {
  return Math.min(1, Math.max(0, (v - 0.5) * (1 + amount) + 0.5));
}

function lumPush(v: number, amount: number): number {
  return v + (v - 128) * amount;
}

function clampByte(value: number): number {
  return Math.max(0, Math.min(255, Math.round(value)));
}

function hashNoise(x: number, y: number): number {
  const n = Math.sin(x * 12.9898 + y * 78.233) * 43758.5453;
  return n - Math.floor(n);
}

function stableParams(params: Readonly<Record<string, number>>): string {
  return Object.keys(params)
    .sort()
    .map((key) => `${key}=${params[key]}`)
    .join(',');
}
