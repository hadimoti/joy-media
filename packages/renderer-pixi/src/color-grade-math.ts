import type { ColorGradeIR } from '@joy-media/render-ir';
import type { ParsedCubeLut } from './lut.js';
import { sampleCubeLutInto } from './lut.js';
import { ColorCurveSpline } from './color-curve-spline.js';

export type Rgb = readonly [number, number, number];
export type ColorCurveLuts = Readonly<Record<'rgb' | 'red' | 'green' | 'blue', Uint8Array>>;
export type NormalizedHslBand = {
  readonly hue: number;
  readonly hueShift: number;
  readonly hueWidth: number;
  readonly softness: number;
  readonly saturation: number;
  readonly luminance: number;
};

export const MAX_COLOR_GRADE_HSL_BANDS = 8;
export const MAX_COLOR_GRADE_HUE_WIDTH = 180;
export const MAX_COLOR_GRADE_HUE_SHIFT = 180;

const CURVE_LUT_CACHE_LIMIT = 64;
const curveLutCache = new Map<string, ColorCurveLuts>();

/**
 * Canonical content key for animated curve values. Evaluator snapshots often
 * allocate new objects for unchanged points, so object identity is not stable.
 */
export function colorCurvesKey(curves: NonNullable<ColorGradeIR['curves']>): string {
  return JSON.stringify(
    (['rgb', 'red', 'green', 'blue'] as const).map((channel) =>
      curves[channel].map((point) => [point.x, point.y]),
    ),
  );
}

/** Reuses CPU spline tables for equal curve points, including animated copies. */
export function getColorCurveLuts(curves: NonNullable<ColorGradeIR['curves']>): ColorCurveLuts {
  const key = colorCurvesKey(curves);
  const cached = curveLutCache.get(key);
  if (cached !== undefined) {
    // Refresh insertion order so frequently animated curves stay in the cache.
    curveLutCache.delete(key);
    curveLutCache.set(key, cached);
    return cached;
  }
  const tables: ColorCurveLuts = {
    rgb: buildColorCurveLut(curves.rgb),
    red: buildColorCurveLut(curves.red),
    green: buildColorCurveLut(curves.green),
    blue: buildColorCurveLut(curves.blue),
  };
  curveLutCache.set(key, tables);
  if (curveLutCache.size > CURVE_LUT_CACHE_LIMIT) {
    const oldest = curveLutCache.keys().next().value as string | undefined;
    if (oldest !== undefined) curveLutCache.delete(oldest);
  }
  return tables;
}

/** Shared input normalization for both CPU pixels and GPU HSL uniforms. */
export function normalizeColorGradeHslBands(
  bands: ColorGradeIR['hsl'],
): readonly NormalizedHslBand[] {
  return (bands ?? []).slice(0, MAX_COLOR_GRADE_HSL_BANDS).map((band) => ({
    hue: wrapHue(finiteOr(band.hue, 0)),
    hueShift: clamp(
      finiteOr(band.hueShift ?? 0, 0),
      -MAX_COLOR_GRADE_HUE_SHIFT,
      MAX_COLOR_GRADE_HUE_SHIFT,
    ),
    hueWidth: clamp(finiteOr(band.hueWidth, 0), 0, MAX_COLOR_GRADE_HUE_WIDTH),
    softness: clamp(finiteOr(band.softness, 0), 0, 1),
    saturation: finiteOr(band.saturation, 0),
    luminance: finiteOr(band.luminance, 0),
  }));
}

interface PreparedHslBand {
  readonly hue: number;
  readonly hueShift: number;
  readonly edge0: number;
  readonly edge1: number;
  readonly saturation: number;
  readonly luminance: number;
}

/**
 * Per-frame precomputed state for v2 CPU color grading.
 * Hoists exposure/wheels/contrast (including exact 256-entry 8-bit pre-tonal channel LUTs),
 * tonal multipliers, monotone spline curve LUTs, normalized HSL bands, look, and safety
 * parameters outside the pixel loop so per-pixel execution allocates zero objects or arrays.
 */
export interface PreparedColorGradeV2 {
  readonly exposure: number;
  readonly rShift: number;
  readonly gShift: number;
  readonly bShift: number;
  readonly hasWheels: boolean;
  readonly liftR: number;
  readonly liftG: number;
  readonly liftB: number;
  readonly invGammaR: number;
  readonly invGammaG: number;
  readonly invGammaB: number;
  readonly gainMulR: number;
  readonly gainMulG: number;
  readonly gainMulB: number;
  readonly offsetR: number;
  readonly offsetG: number;
  readonly offsetB: number;
  readonly pivot: number;
  readonly contrast: number;
  readonly preTonalR: Float64Array;
  readonly preTonalG: Float64Array;
  readonly preTonalB: Float64Array;
  readonly hasTonal: boolean;
  readonly shadowsMul: number;
  readonly highlightsMul: number;
  readonly blacksMul: number;
  readonly whitesMul: number;
  readonly curveRgb: Uint8Array | undefined;
  readonly curveRed: Uint8Array | undefined;
  readonly curveGreen: Uint8Array | undefined;
  readonly curveBlue: Uint8Array | undefined;
  readonly hslBands: readonly PreparedHslBand[];
  readonly saturation: number;
  readonly vibrance: number;
  readonly hasSatVib: boolean;
  readonly hueShift: number;
  readonly lookId: string;
  readonly intensity: number;
  readonly hasBuiltInLook: boolean;
  readonly cubeLut: ParsedCubeLut | undefined;
  readonly softClip: number;
  readonly legalRange: boolean;
}

/** Precomputes all frame-invariant v2 color-grade parameters once before grading pixels. */
export function prepareColorGradeV2(
  grade: ColorGradeIR,
  cubeLut?: ParsedCubeLut,
): PreparedColorGradeV2 {
  const adjust = grade.adjust;
  const exposure = 2 ** (adjust?.exposure ?? 0);
  const temperature = adjust?.temperature ?? 0;
  const tint = adjust?.tint ?? 0;
  const rShift = temperature * 0.06 + tint * 0.02;
  const gShift = -tint * 0.03;
  const bShift = -temperature * 0.06 - tint * 0.02;

  const wheels = grade.wheels;
  const hasWheels = wheels !== undefined;
  const liftR = hasWheels ? wheels.lift.r + wheels.lift.master : 0;
  const liftG = hasWheels ? wheels.lift.g + wheels.lift.master : 0;
  const liftB = hasWheels ? wheels.lift.b + wheels.lift.master : 0;
  const invGammaR = hasWheels ? 1 / Math.max(0.05, 1 + wheels.gamma.r + wheels.gamma.master) : 1;
  const invGammaG = hasWheels ? 1 / Math.max(0.05, 1 + wheels.gamma.g + wheels.gamma.master) : 1;
  const invGammaB = hasWheels ? 1 / Math.max(0.05, 1 + wheels.gamma.b + wheels.gamma.master) : 1;
  const gainMulR = hasWheels ? 1 + wheels.gain.r + wheels.gain.master : 1;
  const gainMulG = hasWheels ? 1 + wheels.gain.g + wheels.gain.master : 1;
  const gainMulB = hasWheels ? 1 + wheels.gain.b + wheels.gain.master : 1;
  const offsetR = hasWheels ? wheels.offset.r + wheels.offset.master : 0;
  const offsetG = hasWheels ? wheels.offset.g + wheels.offset.master : 0;
  const offsetB = hasWheels ? wheels.offset.b + wheels.offset.master : 0;

  const pivot = adjust?.pivot ?? 0.5;
  const contrast = 1 + (adjust?.contrast ?? 0);

  // Stages 1..3 (exposure/temp/tint -> wheels -> contrast) are strictly per-channel,
  // so 8-bit pixel inputs map bit-identically through 3x256 Float64 LUTs with zero Math.pow in the loop.
  const preTonalR = new Float64Array(256);
  const preTonalG = new Float64Array(256);
  const preTonalB = new Float64Array(256);
  for (let i = 0; i < 256; i += 1) {
    const base = i / 255;
    let r = base * exposure + rShift;
    let g = base * exposure + gShift;
    let b = base * exposure + bShift;
    if (hasWheels) {
      const liftedR = r + liftR * (1 - r) ** 2;
      r = Math.pow(liftedR > 0 ? liftedR : 0, invGammaR) * gainMulR + offsetR;
      const liftedG = g + liftG * (1 - g) ** 2;
      g = Math.pow(liftedG > 0 ? liftedG : 0, invGammaG) * gainMulG + offsetG;
      const liftedB = b + liftB * (1 - b) ** 2;
      b = Math.pow(liftedB > 0 ? liftedB : 0, invGammaB) * gainMulB + offsetB;
    }
    preTonalR[i] = pivot + (r - pivot) * contrast;
    preTonalG[i] = pivot + (g - pivot) * contrast;
    preTonalB[i] = pivot + (b - pivot) * contrast;
  }

  const shadowsMul = (adjust?.shadows ?? 0) * 0.25;
  const highlightsMul = (adjust?.highlights ?? 0) * 0.25;
  const blacksMul = (adjust?.blacks ?? 0) * 0.25;
  const whitesMul = (adjust?.whites ?? 0) * 0.25;
  const hasTonal = shadowsMul !== 0 || highlightsMul !== 0 || blacksMul !== 0 || whitesMul !== 0;

  const curveTables = grade.curves !== undefined ? getColorCurveLuts(grade.curves) : undefined;

  const hslBands: PreparedHslBand[] = normalizeColorGradeHslBands(grade.hsl).map((band) => {
    const halfWidth = Math.max(0.001, band.hueWidth / 2);
    const feather = Math.max(0.5, halfWidth * band.softness);
    return {
      hue: band.hue,
      hueShift: band.hueShift,
      edge0: halfWidth - feather,
      edge1: halfWidth + feather,
      saturation: band.saturation,
      luminance: band.luminance,
    };
  });

  const saturation = adjust?.saturation ?? grade.saturation;
  const vibrance = adjust?.vibrance ?? 0;
  const hasSatVib = saturation !== 1 || vibrance !== 0;
  const hueShift = adjust?.hue ?? 0;

  const lut = grade.lut;
  const intensity = Math.max(0, Math.min(1, lut?.intensity ?? 1));
  const lookId = lut?.builtIn ?? grade.lutId ?? 'none';
  const hasBuiltInLook = intensity > 0 && lookId !== 'none';
  const activeCubeLut =
    intensity > 0 && cubeLut !== undefined && (lut?.assetId !== undefined || !!lut?.sha256)
      ? cubeLut
      : undefined;

  const softClip = Math.max(0, grade.outputSafety?.softClip ?? 0);
  const legalRange = grade.outputSafety?.legalRange === true;

  return {
    exposure,
    rShift,
    gShift,
    bShift,
    hasWheels,
    liftR,
    liftG,
    liftB,
    invGammaR,
    invGammaG,
    invGammaB,
    gainMulR,
    gainMulG,
    gainMulB,
    offsetR,
    offsetG,
    offsetB,
    pivot,
    contrast,
    preTonalR,
    preTonalG,
    preTonalB,
    hasTonal,
    shadowsMul,
    highlightsMul,
    blacksMul,
    whitesMul,
    curveRgb: curveTables?.rgb,
    curveRed: curveTables?.red,
    curveGreen: curveTables?.green,
    curveBlue: curveTables?.blue,
    hslBands,
    saturation,
    vibrance,
    hasSatVib,
    hueShift,
    lookId,
    intensity,
    hasBuiltInLook,
    cubeLut: activeCubeLut,
    softClip,
    legalRange,
  };
}

function rgbToHslInto(r: number, g: number, b: number, out: Float64Array): void {
  const max = r > g ? (r > b ? r : b) : g > b ? g : b;
  const min = r < g ? (r < b ? r : b) : g < b ? g : b;
  const delta = max - min;
  const lightness = (max + min) * 0.5;
  if (delta === 0) {
    out[0] = 0;
    out[1] = 0;
    out[2] = lightness;
    return;
  }
  const saturation = delta / (1 - Math.abs(2 * lightness - 1));
  let hue =
    max === r ? ((g - b) / delta) % 6 : max === g ? (b - r) / delta + 2 : (r - g) / delta + 4;
  hue *= 60;
  out[0] = wrapHue(hue);
  out[1] = saturation;
  out[2] = lightness;
}

function hslToRgbInto(hue: number, saturation: number, lightness: number, out: Float64Array): void {
  const chroma = (1 - Math.abs(2 * lightness - 1)) * saturation;
  const segment = wrapHue(hue) / 60;
  const second = chroma * (1 - Math.abs((segment % 2) - 1));
  const offset = lightness - chroma * 0.5;
  if (segment < 1) {
    out[0] = chroma + offset;
    out[1] = second + offset;
    out[2] = offset;
  } else if (segment < 2) {
    out[0] = second + offset;
    out[1] = chroma + offset;
    out[2] = offset;
  } else if (segment < 3) {
    out[0] = offset;
    out[1] = chroma + offset;
    out[2] = second + offset;
  } else if (segment < 4) {
    out[0] = offset;
    out[1] = second + offset;
    out[2] = chroma + offset;
  } else if (segment < 5) {
    out[0] = second + offset;
    out[1] = offset;
    out[2] = chroma + offset;
  } else {
    out[0] = chroma + offset;
    out[1] = offset;
    out[2] = second + offset;
  }
}

function applyPostTonalStages(
  r: number,
  g: number,
  b: number,
  p: PreparedColorGradeV2,
  scratch: Float64Array,
): void {
  // Stage 4: Tonal range controls share luminance weights so neutral patches stay neutral.
  if (p.hasTonal) {
    const luminance = 0.2126 * r + 0.7152 * g + 0.0722 * b;
    const sShadow = 1 - smoothstep(0.02, 0.45, luminance);
    const sHigh = smoothstep(0.55, 0.98, luminance);
    const sBlack = 1 - smoothstep(0.08, 0.55, luminance);
    const sWhite = smoothstep(0.45, 0.92, luminance);
    const tonalDelta =
      p.shadowsMul * sShadow * sShadow +
      p.highlightsMul * sHigh * sHigh +
      p.blacksMul * sBlack * sBlack +
      p.whitesMul * sWhite * sWhite;
    r += tonalDelta;
    g += tonalDelta;
    b += tonalDelta;
  }

  // Stage 5: Curves evaluated from 256-sample monotone cubic spline LUTs.
  const curveRgb = p.curveRgb;
  if (curveRgb !== undefined) {
    r = sampleCurveLut(p.curveRed!, sampleCurveLut(curveRgb, r));
    g = sampleCurveLut(p.curveGreen!, sampleCurveLut(curveRgb, g));
    b = sampleCurveLut(p.curveBlue!, sampleCurveLut(curveRgb, b));
  }

  // Stage 6: HSL selectors use circular hue distance and a smooth edge around each band.
  const hslBands = p.hslBands;
  const bandCount = hslBands.length;
  if (bandCount > 0) {
    rgbToHslInto(r, g, b, scratch);
    let h = scratch[0]!;
    let s = scratch[1]!;
    let l = scratch[2]!;
    for (let i = 0; i < bandCount; i += 1) {
      const band = hslBands[i]!;
      const distance = circularDistance(h, band.hue);
      const weight = 1 - smoothstep(band.edge0, band.edge1, distance);
      h = wrapHue(h + band.hueShift * weight);
      const nextS = s * (1 + band.saturation * weight);
      s = nextS < 0 ? 0 : nextS > 1 ? 1 : nextS;
      const nextL = l + band.luminance * weight;
      l = nextL < 0 ? 0 : nextL > 1 ? 1 : nextL;
    }
    hslToRgbInto(h, s, l, scratch);
    r = scratch[0]!;
    g = scratch[1]!;
    b = scratch[2]!;
  }

  // Stage 7: Global saturation, vibrance, then hue rotation.
  if (p.hasSatVib) {
    const luminance = 0.2126 * r + 0.7152 * g + 0.0722 * b;
    const max = r > g ? (r > b ? r : b) : g > b ? g : b;
    const min = r < g ? (r < b ? r : b) : g < b ? g : b;
    const factor = p.saturation + p.vibrance * (1 - (max - min));
    r = luminance + (r - luminance) * factor;
    g = luminance + (g - luminance) * factor;
    b = luminance + (b - luminance) * factor;
  }
  if (p.hueShift !== 0) {
    rgbToHslInto(r, g, b, scratch);
    hslToRgbInto(wrapHue(scratch[0]! + p.hueShift), scratch[1]!, scratch[2]!, scratch);
    r = scratch[0]!;
    g = scratch[1]!;
    b = scratch[2]!;
  }

  // Stage 8: Built-in looks and optional 3D .cube LUT with independent intensity mix.
  if (p.hasBuiltInLook) {
    const intensity = p.intensity;
    let lr = r;
    let lg = g;
    let lb = b;
    switch (p.lookId) {
      case 'clean-contrast':
      case 'contrast':
        lr = 0.5 + (r - 0.5) * 1.22;
        lg = 0.5 + (g - 0.5) * 1.22;
        lb = 0.5 + (b - 0.5) * 1.22;
        break;
      case 'rec709':
        lr = 0.5 + (r - 0.5) * 1.1;
        lg = 0.5 + (g - 0.5) * 1.1;
        lb = 0.5 + (b - 0.5) * 1.1;
        break;
      case 'soft-film':
        lr = 0.035 + 0.91 * Math.pow(clamp01(r), 0.92);
        lg = 0.03 + 0.91 * Math.pow(clamp01(g), 0.96);
        lb = 0.025 + 0.91 * Math.pow(clamp01(b), 1.04);
        break;
      case 'warm-cinema': {
        const lum = 0.2126 * r + 0.7152 * g + 0.0722 * b;
        lr = r + 0.055 * (1 - lum);
        lg = g + 0.012 * (1 - lum);
        lb = b - 0.045 * lum;
        break;
      }
      case 'cool-fade': {
        const lum = 0.2126 * r + 0.7152 * g + 0.0722 * b;
        lr = r + 0.025 * (1 - lum);
        lg = g + 0.02 * (1 - lum);
        lb = b + 0.055 * (1 - lum);
        break;
      }
      case 'monochrome': {
        const lum = 0.2126 * r + 0.7152 * g + 0.0722 * b;
        lr = lum;
        lg = lum;
        lb = lum;
        break;
      }
      default:
        break;
    }
    r = r + (lr - r) * intensity;
    g = g + (lg - g) * intensity;
    b = b + (lb - b) * intensity;
  }
  if (p.cubeLut !== undefined) {
    sampleCubeLutInto(p.cubeLut, r, g, b, scratch);
    const intensity = p.intensity;
    r = r + (scratch[0]! - r) * intensity;
    g = g + (scratch[1]! - g) * intensity;
    b = b + (scratch[2]! - b) * intensity;
  }

  // Stage 9: Soft clip and legal range are the final output operations.
  if (p.softClip > 0) {
    const sc = p.softClip;
    r = r / (1 + sc * (r > 0 ? r : 0));
    g = g / (1 + sc * (g > 0 ? g : 0));
    b = b / (1 + sc * (b > 0 ? b : 0));
  }
  if (p.legalRange) {
    const lo = 16 / 255;
    const hi = 235 / 255;
    r = r < lo ? lo : r > hi ? hi : r;
    g = g < lo ? lo : g > hi ? hi : g;
    b = b < lo ? lo : b > hi ? hi : b;
  }
  scratch[0] = r < 0 ? 0 : r > 1 ? 1 : r;
  scratch[1] = g < 0 ? 0 : g > 1 ? 1 : g;
  scratch[2] = b < 0 ? 0 : b > 1 ? 1 : b;
}

/**
 * Applies a precomputed v2 color grade across an RGBA8 buffer in-place with zero
 * per-pixel allocations while preserving exact CPU/GPU operation order.
 */
export function applyPreparedColorGradeV2ToPixels(
  pixels: Uint8Array | Uint8ClampedArray,
  prepared: PreparedColorGradeV2,
): void {
  const preR = prepared.preTonalR;
  const preG = prepared.preTonalG;
  const preB = prepared.preTonalB;
  const scratch = new Float64Array(3);
  const len = pixels.length;

  // Fast path when only Stages 1..3 + clamp01/output-safety are active (no cross-channel ops):
  // fold softClip/legalRange/clampByte straight into three 256-byte LUTs for O(1) lookup!
  const isPurePerChannel =
    !prepared.hasTonal &&
    prepared.curveRgb === undefined &&
    prepared.hslBands.length === 0 &&
    !prepared.hasSatVib &&
    prepared.hueShift === 0 &&
    !prepared.hasBuiltInLook &&
    prepared.cubeLut === undefined;

  if (isPurePerChannel) {
    const lutR = new Uint8Array(256);
    const lutG = new Uint8Array(256);
    const lutB = new Uint8Array(256);
    const sc = prepared.softClip;
    const legal = prepared.legalRange;
    const lo = 16 / 255;
    const hi = 235 / 255;
    const finish = (v: number): number => {
      let x = sc > 0 ? v / (1 + sc * (v > 0 ? v : 0)) : v;
      if (legal) x = x < lo ? lo : x > hi ? hi : x;
      return x <= 0 ? 0 : x >= 1 ? 255 : Math.round(x * 255);
    };
    for (let i = 0; i < 256; i += 1) {
      lutR[i] = finish(preR[i]!);
      lutG[i] = finish(preG[i]!);
      lutB[i] = finish(preB[i]!);
    }
    for (let offset = 0; offset < len; offset += 4) {
      pixels[offset] = lutR[pixels[offset]!]!;
      pixels[offset + 1] = lutG[pixels[offset + 1]!]!;
      pixels[offset + 2] = lutB[pixels[offset + 2]!]!;
    }
    return;
  }

  // Fast path: hoist all frame constants into locals so V8 keeps r, g, b unboxed in registers.
  const hasTonal = prepared.hasTonal;
  const shadowsMul = prepared.shadowsMul;
  const highlightsMul = prepared.highlightsMul;
  const blacksMul = prepared.blacksMul;
  const whitesMul = prepared.whitesMul;
  const curveRgb = prepared.curveRgb;
  const curveRed = prepared.curveRed;
  const curveGreen = prepared.curveGreen;
  const curveBlue = prepared.curveBlue;
  const hslBands = prepared.hslBands;
  const bandCount = hslBands.length;
  const hasSatVib = prepared.hasSatVib;
  const saturation = prepared.saturation;
  const vibrance = prepared.vibrance;
  const hueShift = prepared.hueShift;
  const hasBuiltInLook = prepared.hasBuiltInLook;
  const lookId = prepared.lookId;
  const intensity = prepared.intensity;
  const cubeLut = prepared.cubeLut;
  const softClip = prepared.softClip;
  const legalRange = prepared.legalRange;
  const loLegal = 16 / 255;
  const hiLegal = 235 / 255;

  for (let offset = 0; offset < len; offset += 4) {
    let r = preR[pixels[offset]!]!;
    let g = preG[pixels[offset + 1]!]!;
    let b = preB[pixels[offset + 2]!]!;

    if (hasTonal) {
      const luminance = 0.2126 * r + 0.7152 * g + 0.0722 * b;
      let t0 = (luminance - 0.02) / (0.45 - 0.02);
      t0 = t0 <= 0 ? 0 : t0 >= 1 ? 1 : t0;
      const sShadow = 1 - t0 * t0 * (3 - 2 * t0);

      let t1 = (luminance - 0.55) / (0.98 - 0.55);
      t1 = t1 <= 0 ? 0 : t1 >= 1 ? 1 : t1;
      const sHigh = t1 * t1 * (3 - 2 * t1);

      let t2 = (luminance - 0.08) / (0.55 - 0.08);
      t2 = t2 <= 0 ? 0 : t2 >= 1 ? 1 : t2;
      const sBlack = 1 - t2 * t2 * (3 - 2 * t2);

      let t3 = (luminance - 0.45) / (0.92 - 0.45);
      t3 = t3 <= 0 ? 0 : t3 >= 1 ? 1 : t3;
      const sWhite = t3 * t3 * (3 - 2 * t3);

      const tonalDelta =
        shadowsMul * sShadow * sShadow +
        highlightsMul * sHigh * sHigh +
        blacksMul * sBlack * sBlack +
        whitesMul * sWhite * sWhite;
      r += tonalDelta;
      g += tonalDelta;
      b += tonalDelta;
    }

    if (curveRgb !== undefined) {
      // Red
      let pos = (r <= 0 ? 0 : r >= 1 ? 1 : r) * 255;
      let lo = pos | 0;
      let hi = lo < 255 ? lo + 1 : 255;
      let common = (curveRgb[lo]! + (curveRgb[hi]! - curveRgb[lo]!) * (pos - lo)) / 255;
      pos = (common <= 0 ? 0 : common >= 1 ? 1 : common) * 255;
      lo = pos | 0;
      hi = lo < 255 ? lo + 1 : 255;
      r = (curveRed![lo]! + (curveRed![hi]! - curveRed![lo]!) * (pos - lo)) / 255;

      // Green
      pos = (g <= 0 ? 0 : g >= 1 ? 1 : g) * 255;
      lo = pos | 0;
      hi = lo < 255 ? lo + 1 : 255;
      common = (curveRgb[lo]! + (curveRgb[hi]! - curveRgb[lo]!) * (pos - lo)) / 255;
      pos = (common <= 0 ? 0 : common >= 1 ? 1 : common) * 255;
      lo = pos | 0;
      hi = lo < 255 ? lo + 1 : 255;
      g = (curveGreen![lo]! + (curveGreen![hi]! - curveGreen![lo]!) * (pos - lo)) / 255;

      // Blue
      pos = (b <= 0 ? 0 : b >= 1 ? 1 : b) * 255;
      lo = pos | 0;
      hi = lo < 255 ? lo + 1 : 255;
      common = (curveRgb[lo]! + (curveRgb[hi]! - curveRgb[lo]!) * (pos - lo)) / 255;
      pos = (common <= 0 ? 0 : common >= 1 ? 1 : common) * 255;
      lo = pos | 0;
      hi = lo < 255 ? lo + 1 : 255;
      b = (curveBlue![lo]! + (curveBlue![hi]! - curveBlue![lo]!) * (pos - lo)) / 255;
    }

    if (bandCount > 0) {
      rgbToHslInto(r, g, b, scratch);
      let h = scratch[0]!;
      let s = scratch[1]!;
      let l = scratch[2]!;
      for (let i = 0; i < bandCount; i += 1) {
        const band = hslBands[i]!;
        let dist = h - band.hue;
        if (dist < 0) dist = -dist;
        if (dist > 180) dist = 360 - dist;
        let weight: number;
        if (dist <= band.edge0) {
          weight = 1;
        } else if (dist >= band.edge1) {
          weight = 0;
        } else {
          const x = (dist - band.edge0) / (band.edge1 - band.edge0);
          weight = 1 - x * x * (3 - 2 * x);
        }
        if (weight > 0) {
          h += band.hueShift * weight;
          if (h >= 360) h -= 360;
          else if (h < 0) h += 360;
          s *= 1 + band.saturation * weight;
          l += band.luminance * weight;
        }
        s = s < 0 ? 0 : s > 1 ? 1 : s;
        l = l < 0 ? 0 : l > 1 ? 1 : l;
      }
      hslToRgbInto(h, s, l, scratch);
      r = scratch[0]!;
      g = scratch[1]!;
      b = scratch[2]!;
    }

    if (hasSatVib) {
      const luminance = 0.2126 * r + 0.7152 * g + 0.0722 * b;
      const max = r > g ? (r > b ? r : b) : g > b ? g : b;
      const min = r < g ? (r < b ? r : b) : g < b ? g : b;
      const factor = saturation + vibrance * (1 - (max - min));
      r = luminance + (r - luminance) * factor;
      g = luminance + (g - luminance) * factor;
      b = luminance + (b - luminance) * factor;
    }

    if (hueShift !== 0) {
      rgbToHslInto(r, g, b, scratch);
      hslToRgbInto(wrapHue(scratch[0]! + hueShift), scratch[1]!, scratch[2]!, scratch);
      r = scratch[0]!;
      g = scratch[1]!;
      b = scratch[2]!;
    }

    if (hasBuiltInLook) {
      let lr = r;
      let lg = g;
      let lb = b;
      switch (lookId) {
        case 'clean-contrast':
        case 'contrast':
          lr = 0.5 + (r - 0.5) * 1.22;
          lg = 0.5 + (g - 0.5) * 1.22;
          lb = 0.5 + (b - 0.5) * 1.22;
          break;
        case 'rec709':
          lr = 0.5 + (r - 0.5) * 1.1;
          lg = 0.5 + (g - 0.5) * 1.1;
          lb = 0.5 + (b - 0.5) * 1.1;
          break;
        case 'soft-film':
          lr = 0.035 + 0.91 * Math.pow(r <= 0 ? 0 : r >= 1 ? 1 : r, 0.92);
          lg = 0.03 + 0.91 * Math.pow(g <= 0 ? 0 : g >= 1 ? 1 : g, 0.96);
          lb = 0.025 + 0.91 * Math.pow(b <= 0 ? 0 : b >= 1 ? 1 : b, 1.04);
          break;
        case 'warm-cinema': {
          const lum = 0.2126 * r + 0.7152 * g + 0.0722 * b;
          lr = r + 0.055 * (1 - lum);
          lg = g + 0.012 * (1 - lum);
          lb = b - 0.045 * lum;
          break;
        }
        case 'cool-fade': {
          const lum = 0.2126 * r + 0.7152 * g + 0.0722 * b;
          lr = r + 0.025 * (1 - lum);
          lg = g + 0.02 * (1 - lum);
          lb = b + 0.055 * (1 - lum);
          break;
        }
        case 'monochrome': {
          const lum = 0.2126 * r + 0.7152 * g + 0.0722 * b;
          lr = lum;
          lg = lum;
          lb = lum;
          break;
        }
        default:
          break;
      }
      r = r + (lr - r) * intensity;
      g = g + (lg - g) * intensity;
      b = b + (lb - b) * intensity;
    }

    if (cubeLut !== undefined) {
      sampleCubeLutInto(cubeLut, r, g, b, scratch);
      r = r + (scratch[0]! - r) * intensity;
      g = g + (scratch[1]! - g) * intensity;
      b = b + (scratch[2]! - b) * intensity;
    }

    if (softClip > 0) {
      r = r / (1 + softClip * (r > 0 ? r : 0));
      g = g / (1 + softClip * (g > 0 ? g : 0));
      b = b / (1 + softClip * (b > 0 ? b : 0));
    }

    if (legalRange) {
      r = r < loLegal ? loLegal : r > hiLegal ? hiLegal : r;
      g = g < loLegal ? loLegal : g > hiLegal ? hiLegal : g;
      b = b < loLegal ? loLegal : b > hiLegal ? hiLegal : b;
    }

    pixels[offset] = r <= 0 ? 0 : r >= 1 ? 255 : (r * 255 + 0.5) | 0;
    pixels[offset + 1] = g <= 0 ? 0 : g >= 1 ? 255 : (g * 255 + 0.5) | 0;
    pixels[offset + 2] = b <= 0 ? 0 : b >= 1 ? 255 : (b * 255 + 0.5) | 0;
  }
}

/** Applies the v2 grade in the documented, shared CPU/GPU operation order. */
export function applyColorGradeV2(
  r: number,
  g: number,
  b: number,
  grade: ColorGradeIR,
  cubeLut?: ParsedCubeLut,
): Rgb {
  const p = prepareColorGradeV2(grade, cubeLut);
  let cr = r * p.exposure + p.rShift;
  let cg = g * p.exposure + p.gShift;
  let cb = b * p.exposure + p.bShift;
  if (p.hasWheels) {
    const liftedR = cr + p.liftR * (1 - cr) ** 2;
    cr = Math.pow(liftedR > 0 ? liftedR : 0, p.invGammaR) * p.gainMulR + p.offsetR;
    const liftedG = cg + p.liftG * (1 - cg) ** 2;
    cg = Math.pow(liftedG > 0 ? liftedG : 0, p.invGammaG) * p.gainMulG + p.offsetG;
    const liftedB = cb + p.liftB * (1 - cb) ** 2;
    cb = Math.pow(liftedB > 0 ? liftedB : 0, p.invGammaB) * p.gainMulB + p.offsetB;
  }
  cr = p.pivot + (cr - p.pivot) * p.contrast;
  cg = p.pivot + (cg - p.pivot) * p.contrast;
  cb = p.pivot + (cb - p.pivot) * p.contrast;
  const scratch = new Float64Array(3);
  applyPostTonalStages(cr, cg, cb, p, scratch);
  return [scratch[0]!, scratch[1]!, scratch[2]!];
}

/** Builds a 256-entry, channel-addressable LUT from monotone cubic splines. */
export function buildColorCurveLut(points: readonly { x: number; y: number }[]): Uint8Array {
  // The spline is prepared once for the whole table, not once per entry.
  const spline = new ColorCurveSpline(points.length).prepare(points);
  const lut = new Uint8Array(256);
  for (let index = 0; index < 256; index += 1)
    lut[index] = Math.round(spline.valueAt(index / 255) * 255);
  return lut;
}

/** One spline reused by every single sample, so a sample allocates nothing new. */
const sharedSpline = new ColorCurveSpline();

/**
 * One sample of the monotone cubic spline through `points`. To sample one
 * curve many times, prepare a `ColorCurveSpline` once instead.
 */
export function sampleColorCurve(
  points: readonly { x: number; y: number }[],
  input: number,
): number {
  return sharedSpline.prepare(points).valueAt(input);
}

function rgbToHsl(r: number, g: number, b: number): [number, number, number] {
  const out = new Float64Array(3);
  rgbToHslInto(r, g, b, out);
  return [out[0]!, out[1]!, out[2]!];
}

function sampleCurveLut(table: Uint8Array, value: number): number {
  const position = clamp01(value) * 255;
  const lower = Math.floor(position);
  const upper = Math.min(255, lower + 1);
  const amount = position - lower;
  return (table[lower]! + (table[upper]! - table[lower]!) * amount) / 255;
}
function circularDistance(a: number, b: number): number {
  const distance = Math.abs(a - b) % 360;
  return Math.min(distance, 360 - distance);
}
function wrapHue(hue: number): number {
  return ((hue % 360) + 360) % 360;
}
function smoothstep(edge0: number, edge1: number, value: number): number {
  if (edge0 === edge1) return value < edge0 ? 0 : 1;
  const x = clamp01((value - edge0) / (edge1 - edge0));
  return x * x * (3 - 2 * x);
}
function clamp01(value: number): number {
  return Math.max(0, Math.min(1, value));
}

function finiteOr(value: number, fallback: number): number {
  return Number.isFinite(value) ? value : fallback;
}

function clamp(value: number, minimum: number, maximum: number): number {
  return Math.max(minimum, Math.min(maximum, value));
}

/**
 * Hue (degrees, 0 up to 360), saturation and lightness of an RGB colour
 * (channels 0..1), with the conversion the HSL bands select on. The editor's
 * eyedropper (T-K04) uses it, so a picked colour lands in the band the
 * engine would put it in.
 */
export function colorGradeRgbToHsl(r: number, g: number, b: number): [number, number, number] {
  return rgbToHsl(r, g, b);
}

/** The distance between two hues around the colour circle, in degrees (0..180). */
export function circularHueDistance(a: number, b: number): number {
  return circularDistance(wrapHue(a), wrapHue(b));
}
