/**
 * Frame color analytics and shot matching for `@joy-media/motion-core`.
 *
 * Pure, zero-dependency helpers that derive a compact `FrameColorStats`
 * descriptor from raw pixels (per-channel mean, standard deviation, and the
 * eight-band HSL histogram defined by `HSL_BAND_IDS`) and then use those
 * descriptors to align a `candidate` frame to a `reference` frame:
 *
 *   - {@link solveShotMatchAdjustments} returns the minimal `{R,G,B}` lift /
 *     gamma / gain + exposure / saturation correction that closes the mean
 *     and luminance gap to the reference.
 *   - {@link solveShotMatchColorGrade} returns a full `ColorGradeV2` whose
 *     lift/gamma/gain and `ColorAdjustments` blocks carry those corrections,
 *     with all other blocks left at identity.
 *
 * Both solvers are deterministic, allocation-light beyond the returned
 * grade, and operate strictly on SDR display-referred Rec.709/sRGB numbers —
 * the same domain the schema declares.
 */

import type {
  AssetRecordV1,
  ColorAdjustments,
  ColorGradeV2,
  JoyProjectV1,
  JsonValue,
} from '@joy-media/project-schema';
import {
  HSL_BAND_IDS,
  IDENTITY_COLOR_ADJUSTMENTS,
  createIdentityColorGrade,
} from '@joy-media/project-schema';

/**
 * Compact, deterministic descriptor for one frame's color signature.
 *
 * Pixel counts feed the histogram; per-channel statistics use the
 * Rec.709/sRGB display domain the rest of the editor assumes. HSL banding
 * follows `HSL_BAND_IDS`, so histograms are always eight entries in stable
 * order — handy for diffing two frames without re-sorting.
 */
export interface FrameColorStats {
  /** Total pixels sampled (sRGB triples). */
  readonly sampleCount: number;
  /** Per-channel mean over `[0,1]`, in `{ r, g, b }` order. */
  readonly meanRgb: { readonly r: number; readonly g: number; readonly b: number };
  /** Per-channel standard deviation over `[0,1]`. */
  readonly stdRgb: { readonly r: number; readonly g: number; readonly b: number };
  /** Rec.709 luminance mean over `[0,1]`. */
  readonly luma: number;
  /** Rec.709 luminance standard deviation over `[0,1]`. */
  readonly lumaStd: number;
  /** Relative share of pixels (`sum == 1`) falling into each HSL band id. */
  readonly hslHistogram: Readonly<Record<(typeof HSL_BAND_IDS)[number], number>>;
}

/** Input pixels are linearised triplets of red, green, blue in `[0,1]`. */
export interface RgbPixel {
  readonly r: number;
  readonly g: number;
  readonly b: number;
}

const REC709_R = 0.2126;
const REC709_G = 0.7152;
const REC709_B = 0.0722;

/** Extracts a {@link FrameColorStats} descriptor from a flat array of pixels. */
export function extractFrameColorStats(pixels: readonly RgbPixel[]): FrameColorStats {
  if (pixels.length === 0) {
    const zero = { r: 0, g: 0, b: 0 };
    const histogram = Object.freeze(
      Object.fromEntries(HSL_BAND_IDS.map((id) => [id, 0])) as Record<
        (typeof HSL_BAND_IDS)[number],
        number
      >,
    );
    return {
      sampleCount: 0,
      meanRgb: zero,
      stdRgb: zero,
      luma: 0,
      lumaStd: 0,
      hslHistogram: histogram,
    };
  }

  let sumR = 0;
  let sumG = 0;
  let sumB = 0;
  let sumLuma = 0;
  const histogram = Object.fromEntries(HSL_BAND_IDS.map((id) => [id, 0])) as Record<
    (typeof HSL_BAND_IDS)[number],
    number
  >;

  for (const pixel of pixels) {
    const r = clamp01(pixel.r);
    const g = clamp01(pixel.g);
    const b = clamp01(pixel.b);
    sumR += r;
    sumG += g;
    sumB += b;
    sumLuma += REC709_R * r + REC709_G * g + REC709_B * b;
    histogram[classifyHslBand(r, g, b)] += 1;
  }

  const count = pixels.length;
  const meanR = sumR / count;
  const meanG = sumG / count;
  const meanB = sumB / count;
  const luma = sumLuma / count;

  let varR = 0;
  let varG = 0;
  let varB = 0;
  let varLuma = 0;
  for (const pixel of pixels) {
    const r = clamp01(pixel.r);
    const g = clamp01(pixel.g);
    const b = clamp01(pixel.b);
    const pixelLuma = REC709_R * r + REC709_G * g + REC709_B * b;
    varR += (r - meanR) ** 2;
    varG += (g - meanG) ** 2;
    varB += (b - meanB) ** 2;
    varLuma += (pixelLuma - luma) ** 2;
  }

  const stdR = Math.sqrt(varR / count);
  const stdG = Math.sqrt(varG / count);
  const stdB = Math.sqrt(varB / count);
  const stdLuma = Math.sqrt(varLuma / count);

  for (const id of HSL_BAND_IDS) {
    histogram[id] = histogram[id]! / count;
  }

  return {
    sampleCount: count,
    meanRgb: { r: meanR, g: meanG, b: meanB },
    stdRgb: { r: stdR, g: stdG, b: stdB },
    luma,
    lumaStd: stdLuma,
    hslHistogram: Object.freeze(histogram),
  };
}

/** Match correction: per-channel lift/gamma/gain plus adjustments. */
export interface ShotMatchAdjustments {
  /** Per-channel lift (offset) applied after exposure, in `[-1, 1]`. */
  readonly lift: { readonly r: number; readonly g: number; readonly b: number };
  /** Per-channel gamma exponent (1 = identity), strictly positive. */
  readonly gamma: { readonly r: number; readonly g: number; readonly b: number };
  /** Per-channel gain (multiplier), strictly positive. */
  readonly gain: { readonly r: number; readonly g: number; readonly b: number };
  /** Exposure offset in stops (added to schema `exposure`). */
  readonly exposure: number;
  /**
   * Saturation multiplier derived from the per-channel std-dev ratio
   * (schema `saturation` is unit-base; `1` is identity).
   */
  readonly saturation: number;
  /** Mean residual after correction, summed across channels. */
  readonly residual: number;
}

/**
 * Returns the minimal lift/gamma/gain + exposure/saturation correction that
 * aligns the candidate frame's per-channel mean and luminance to the
 * reference frame's.
 *
 * The candidate's white balance is nudged toward the reference via the
 * difference in channel means, leaving neutral pixels close to neutral. The
 * gamma term closes the mean-luminance gap; gain closes the per-channel
 * mean ratio. `saturation` is the ratio `ref.stdMean / cand.stdMean` so a
 * dull candidate is pushed toward the reference's contrast.
 */
export function solveShotMatchAdjustments(
  reference: FrameColorStats,
  candidate: FrameColorStats,
): ShotMatchAdjustments {
  assertFrameColorStats(reference, 'reference');
  assertFrameColorStats(candidate, 'candidate');

  const refMean = reference.meanRgb;
  const candMean = candidate.meanRgb;

  const lr = clampUnitSigned(refMean.r - candMean.r);
  const lg = clampUnitSigned(refMean.g - candMean.g);
  const lb = clampUnitSigned(refMean.b - candMean.b);

  const exposure = stopsBetween(candidate.luma, reference.luma);

  const gr = safeRatio(refMean.r, afterLiftGamma(candMean.r, lr));
  const gg = safeRatio(refMean.g, afterLiftGamma(candMean.g, lg));
  const gb = safeRatio(refMean.b, afterLiftGamma(candMean.b, lb));

  const refStdMean = meanOfTriple(reference.stdRgb);
  const candStdMean = meanOfTriple(candidate.stdRgb);
  const saturation = safeRatio(refStdMean, candStdMean);

  const exposureLinear = Math.pow(2, exposure);
  const correctedCand = {
    r: (candMean.r + lr) * exposureLinear * gg,
    g: (candMean.g + lg) * exposureLinear * gg,
    b: (candMean.b + lb) * exposureLinear * gg,
  };
  const residual = clampedResidual(refMean, correctedCand);

  return Object.freeze({
    lift: Object.freeze({ r: lr, g: lg, b: lb }),
    gamma: Object.freeze({ r: gr, g: gg, b: gb }),
    gain: Object.freeze({
      r: safeRatio(refMean.r, (candMean.r + lr) * exposureLinear),
      g: safeRatio(refMean.g, (candMean.g + lg) * exposureLinear),
      b: safeRatio(refMean.b, (candMean.b + lb) * exposureLinear),
    }),
    exposure,
    saturation,
    residual,
  });
}

/**
 * Returns a `ColorGradeV2` whose lift/gamma/gain and `adjust` blocks encode
 * the shot-match correction. All other blocks remain at identity so the grade
 * is a minimal, reversible overlay.
 */
export function solveShotMatchColorGrade(
  reference: FrameColorStats,
  candidate: FrameColorStats,
  options?: ShotMatchOptions,
): ColorGradeV2 {
  const match = solveShotMatchAdjustments(reference, candidate);
  const strength = options === undefined ? 1 : clamp01(options.strength ?? 1);
  const softClip = options === undefined ? 0 : clamp01(options.softClip ?? 0);
  const identity = createIdentityColorGrade();
  const adjust: ColorAdjustments = {
    ...IDENTITY_COLOR_ADJUSTMENTS,
    exposure: IDENTITY_COLOR_ADJUSTMENTS.exposure + match.exposure * strength,
    saturation: IDENTITY_COLOR_ADJUSTMENTS.saturation * (1 + (match.saturation - 1) * strength),
  };
  return {
    ...identity,
    enabled: true,
    lift: meanOfTriple(match.lift) * strength,
    gamma: 1 + (meanOfTriple(match.gamma) - 1) * strength,
    gain: 1 + (meanOfTriple(match.gain) - 1) * strength,
    adjust,
    ...(softClip > 0 ? { outputSafety: { softClip, legalRange: false } } : {}),
  };
}

export const SHOT_MATCH_PLUGIN_KEY = 'joy.shotMatch';
export const SHOT_MATCH_LUT_PLUGIN_KEY = 'joy.shotMatchLuts';

export interface RgbaStatsOptions {
  /** Sample stride in pixels (>= 1), default 1. */
  readonly sampleStep?: number;
  /** Skip fully transparent pixels (`alpha === 0`), default true. */
  readonly ignoreTransparent?: boolean;
}

export interface ShotMatchOptions {
  /** Match strength blend in `[0, 1]`, default 1. */
  readonly strength?: number;
  /** Protects near-neutral grays from strong chroma cast in `[0, 1]`, default 0.35. */
  readonly neutralProtection?: number;
  /** Protects skin-tone hue wedge (`~10°..50°`) in `[0, 1]`, default 0.35. */
  readonly skinProtection?: number;
  /** Highlight/shadow soft-clipping safety roll-off in `[0, 1]`, default 0.15. */
  readonly softClip?: number;
  /** Generated 3D `.cube` LUT grid size in `[2, 33]`, default 17. */
  readonly lutSize?: number;
}

export interface RgbTriple {
  readonly r: number;
  readonly g: number;
  readonly b: number;
}

export interface ShotMatchTransform {
  readonly schemaVersion: 1;
  readonly strength: number;
  readonly neutralProtection: number;
  readonly skinProtection: number;
  readonly softClip: number;
  readonly reinhardScale: RgbTriple;
  readonly reinhardOffset: RgbTriple;
  readonly cdl: {
    readonly slope: RgbTriple;
    readonly offset: RgbTriple;
    readonly power: RgbTriple;
    readonly saturation: number;
  };
  readonly referenceMean: RgbTriple;
  readonly referenceStd: RgbTriple;
  readonly candidateMean: RgbTriple;
  readonly candidateStd: RgbTriple;
}

export interface ShotMatchAssetRecordV1 {
  readonly schemaVersion: 1;
  readonly id: string;
  readonly targetClipId: string;
  readonly referenceClipId?: string;
  readonly referenceTimeUs?: number;
  readonly referenceStats: FrameColorStats;
  readonly candidateStats: FrameColorStats;
  readonly transform: ShotMatchTransform;
  readonly grade: ColorGradeV2;
  /** Optional parametric fallback for inspection; rendering uses `grade.lut` alone (no double-grade). */
  readonly parametricFallbackGrade?: ColorGradeV2;
  readonly lutAssetId: string;
  readonly lutSha256: string;
  readonly createdAt: string;
}

export interface ShotMatchAssetBundle {
  readonly record: ShotMatchAssetRecordV1;
  readonly assetRecord: AssetRecordV1;
  readonly cubeText: string;
  readonly cubeBytes: Uint8Array;
}

export interface ReadShotMatchOptions {
  /** Optional externally loaded `.cube` bytes/text to verify against recorded digest & byte length. */
  readonly cubeBytes?: Uint8Array | string;
}

export interface ReadShotMatchResult {
  readonly record: ShotMatchAssetRecordV1;
  readonly assetIntegrityOk: boolean;
  readonly gradeMatches: boolean;
  readonly observedCubeSha256?: string;
  readonly cubeText?: string;
}

/** Extracts {@link FrameColorStats} directly from an RGBA8 pixel buffer. */
export function extractFrameColorStatsFromRgba(
  rgba: Uint8Array | Uint8ClampedArray,
  options: RgbaStatsOptions = {},
): FrameColorStats {
  if (rgba.length % 4 !== 0) {
    throw new RangeError('RGBA buffer byte length must be a multiple of 4');
  }
  const step = Math.max(1, Math.round(options.sampleStep ?? 1));
  const ignoreTransparent = options.ignoreTransparent !== false;
  const pixels: RgbPixel[] = [];
  for (let i = 0; i < rgba.length; i += 4 * step) {
    if (ignoreTransparent && rgba[i + 3]! === 0) continue;
    pixels.push({
      r: rgba[i]! / 255,
      g: rgba[i + 1]! / 255,
      b: rgba[i + 2]! / 255,
    });
  }
  return extractFrameColorStats(pixels);
}

/**
 * Solves a deterministic per-channel Reinhard (mean + std-dev) + CDL shot-match
 * transform with strength blend, neutral/skin protection, and clipping safety.
 */
export function solveShotMatchTransform(
  reference: FrameColorStats,
  candidate: FrameColorStats,
  options: ShotMatchOptions = {},
): ShotMatchTransform {
  assertFrameColorStats(reference, 'reference');
  assertFrameColorStats(candidate, 'candidate');

  const strength = clamp01(options.strength ?? 1);
  const neutralProtection = clamp01(options.neutralProtection ?? 0.35);
  const skinProtection = clamp01(options.skinProtection ?? 0.35);
  const softClip = clamp01(options.softClip ?? 0.15);

  const channelTransfer = (
    refMean: number,
    refStd: number,
    candMean: number,
    candStd: number,
  ): { readonly scale: number; readonly offset: number } => {
    const rawScale =
      candStd > 1e-4
        ? Math.max(0.25, Math.min(4, refStd / Math.max(1e-4, candStd)))
        : refMean / Math.max(1e-3, candMean);
    const boundedScale = Math.max(0.25, Math.min(4, rawScale));
    const rawOffset = refMean - boundedScale * candMean;
    const scale = 1 + strength * (boundedScale - 1);
    const offset = strength * rawOffset;
    return { scale, offset };
  };

  const rX = channelTransfer(
    reference.meanRgb.r,
    reference.stdRgb.r,
    candidate.meanRgb.r,
    candidate.stdRgb.r,
  );
  const gX = channelTransfer(
    reference.meanRgb.g,
    reference.stdRgb.g,
    candidate.meanRgb.g,
    candidate.stdRgb.g,
  );
  const bX = channelTransfer(
    reference.meanRgb.b,
    reference.stdRgb.b,
    candidate.meanRgb.b,
    candidate.stdRgb.b,
  );

  const adj = solveShotMatchAdjustments(reference, candidate);
  return Object.freeze({
    schemaVersion: 1,
    strength,
    neutralProtection,
    skinProtection,
    softClip,
    reinhardScale: Object.freeze({ r: rX.scale, g: gX.scale, b: bX.scale }),
    reinhardOffset: Object.freeze({ r: rX.offset, g: gX.offset, b: bX.offset }),
    cdl: Object.freeze({
      slope: Object.freeze({
        r: 1 + (adj.gain.r - 1) * strength,
        g: 1 + (adj.gain.g - 1) * strength,
        b: 1 + (adj.gain.b - 1) * strength,
      }),
      offset: Object.freeze({
        r: adj.lift.r * strength,
        g: adj.lift.g * strength,
        b: adj.lift.b * strength,
      }),
      power: Object.freeze({
        r: 1 + (adj.gamma.r - 1) * strength,
        g: 1 + (adj.gamma.g - 1) * strength,
        b: 1 + (adj.gamma.b - 1) * strength,
      }),
      saturation: 1 + (adj.saturation - 1) * strength,
    }),
    referenceMean: Object.freeze({ ...reference.meanRgb }),
    referenceStd: Object.freeze({ ...reference.stdRgb }),
    candidateMean: Object.freeze({ ...candidate.meanRgb }),
    candidateStd: Object.freeze({ ...candidate.stdRgb }),
  });
}

function softClipChannel(v: number, amount: number): number {
  if (amount <= 0) return clamp01(v);
  const knee = Math.max(0.5, 1 - amount * 0.4);
  if (v <= 0) return 0;
  if (v <= knee) return v;
  const excess = v - knee;
  const headroom = 1 - knee;
  return knee + (headroom * excess) / (headroom + excess * (1 + amount * 2));
}

function hueAndSat(
  r: number,
  g: number,
  b: number,
): { readonly hue: number; readonly sat: number } {
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const delta = max - min;
  if (delta < 1e-6) return { hue: 0, sat: 0 };
  let h: number;
  if (max === r) h = ((g - b) / delta) % 6;
  else if (max === g) h = (b - r) / delta + 2;
  else h = (r - g) / delta + 4;
  h *= 60;
  if (h < 0) h += 360;
  const sat = max > 1e-6 ? delta / max : 0;
  return { hue: h, sat };
}

function smoothWeight(x: number, edge0: number, edge1: number): number {
  if (edge0 === edge1) return x < edge0 ? 0 : 1;
  const t = clamp01((x - edge0) / (edge1 - edge0));
  return t * t * (3 - 2 * t);
}

/**
 * Applies a solved {@link ShotMatchTransform} to one normalized RGB triplet `[0, 1]`
 * with neutral protection, skin-tone protection, and soft clipping safety.
 */
export function applyShotMatchToPixel(
  r: number,
  g: number,
  b: number,
  transform: ShotMatchTransform,
): readonly [number, number, number] {
  const cr = clamp01(r);
  const cg = clamp01(g);
  const cb = clamp01(b);
  if (transform.strength <= 0) return [cr, cg, cb];

  const matchedR = cr * transform.reinhardScale.r + transform.reinhardOffset.r;
  const matchedG = cg * transform.reinhardScale.g + transform.reinhardOffset.g;
  const matchedB = cb * transform.reinhardScale.b + transform.reinhardOffset.b;

  // Compute neutral & skin protection factors from source color
  const { hue, sat } = hueAndSat(cr, cg, cb);
  const srcLuma = REC709_R * cr + REC709_G * cg + REC709_B * cb;
  const neutralMask = 1 - smoothWeight(sat, 0.03, 0.14);
  const skinHueDist = Math.min(Math.abs(hue - 26), 360 - Math.abs(hue - 26));
  const skinHueMask = 1 - smoothWeight(skinHueDist, 10, 26);
  const skinSatMask = smoothWeight(sat, 0.08, 0.2) * (1 - smoothWeight(sat, 0.55, 0.78));
  const skinLumaMask = smoothWeight(srcLuma, 0.1, 0.22) * (1 - smoothWeight(srcLuma, 0.78, 0.94));
  const skinMask = skinHueMask * skinSatMask * skinLumaMask;

  const chromaRetain = clamp01(
    transform.neutralProtection * neutralMask + transform.skinProtection * skinMask,
  );

  // Neutral-preserving blend: retain matched luminance while attenuating chromatic shift on protected tones
  const matchedLuma = REC709_R * matchedR + REC709_G * matchedG + REC709_B * matchedB;
  const lumaScale = srcLuma > 1e-4 ? matchedLuma / srcLuma : 1;
  const lumaOnlyR = cr * lumaScale + (matchedLuma - srcLuma * lumaScale);
  const lumaOnlyG = cg * lumaScale + (matchedLuma - srcLuma * lumaScale);
  const lumaOnlyB = cb * lumaScale + (matchedLuma - srcLuma * lumaScale);

  const outR = matchedR * (1 - chromaRetain) + lumaOnlyR * chromaRetain;
  const outG = matchedG * (1 - chromaRetain) + lumaOnlyG * chromaRetain;
  const outB = matchedB * (1 - chromaRetain) + lumaOnlyB * chromaRetain;

  return [
    softClipChannel(outR, transform.softClip),
    softClipChannel(outG, transform.softClip),
    softClipChannel(outB, transform.softClip),
  ];
}

/** Applies a {@link ShotMatchTransform} to an RGBA8 pixel buffer, preserving alpha. */
export function applyShotMatchToRgba(
  rgba: Uint8Array | Uint8ClampedArray,
  transform: ShotMatchTransform,
): Uint8Array {
  if (rgba.length % 4 !== 0) {
    throw new RangeError('RGBA buffer byte length must be a multiple of 4');
  }
  const out = new Uint8Array(rgba.length);
  for (let i = 0; i < rgba.length; i += 4) {
    const [r, g, b] = applyShotMatchToPixel(
      rgba[i]! / 255,
      rgba[i + 1]! / 255,
      rgba[i + 2]! / 255,
      transform,
    );
    out[i] = Math.max(0, Math.min(255, Math.round(r * 255)));
    out[i + 1] = Math.max(0, Math.min(255, Math.round(g * 255)));
    out[i + 2] = Math.max(0, Math.min(255, Math.round(b * 255)));
    out[i + 3] = rgba[i + 3]!;
  }
  return out;
}

/**
 * Generates an Adobe `.cube` 3D LUT encoding the shot-match transform in
 * canonical red-fastest row order matching `@joy-media/renderer-pixi` `parseCubeLut`.
 */
export function generateShotMatchCubeLut(
  transform: ShotMatchTransform,
  options: { readonly size?: number; readonly title?: string } = {},
): string {
  const size = Math.max(2, Math.min(33, Math.round(options.size ?? 17)));
  const rawTitle = (options.title ?? 'JOY Shot Match').replace(/[\r\n"]/g, ' ').trim();
  const lines: string[] = [
    `TITLE "${rawTitle || 'JOY Shot Match'}"`,
    `LUT_3D_SIZE ${size}`,
    'DOMAIN_MIN 0.0 0.0 0.0',
    'DOMAIN_MAX 1.0 1.0 1.0',
  ];
  const denom = size - 1;
  for (let b = 0; b < size; b++) {
    for (let g = 0; g < size; g++) {
      for (let r = 0; r < size; r++) {
        const [or, og, ob] = applyShotMatchToPixel(r / denom, g / denom, b / denom, transform);
        lines.push(`${or.toFixed(6)} ${og.toFixed(6)} ${ob.toFixed(6)}`);
      }
    }
  }
  return lines.join('\n') + '\n';
}

/** Creates a serializable project-owned color-match asset bundle with SHA-256 identity. */
export function buildShotMatchAssetBundle(options: {
  readonly targetClipId: string;
  readonly referenceStats: FrameColorStats;
  readonly candidateStats: FrameColorStats;
  readonly matchOptions?: ShotMatchOptions;
  readonly referenceClipId?: string;
  readonly referenceTimeUs?: number;
  readonly assetId?: string;
  readonly displayName?: string;
  readonly createdAt?: string;
}): ShotMatchAssetBundle {
  const transform = solveShotMatchTransform(
    options.referenceStats,
    options.candidateStats,
    options.matchOptions,
  );
  const cubeText = generateShotMatchCubeLut(transform, {
    ...(options.matchOptions?.lutSize === undefined ? {} : { size: options.matchOptions.lutSize }),
    title: options.displayName ?? `Shot Match (${options.targetClipId})`,
  });
  const cubeBytes = new TextEncoder().encode(cubeText);
  const lutSha256 = sha256BytesHex(cubeBytes);
  const lutAssetId =
    options.assetId ?? `shot-match-lut-${options.targetClipId}-${lutSha256.slice(0, 12)}`;
  const createdAt = options.createdAt ?? new Date().toISOString();

  const parametricFallbackGrade = solveShotMatchColorGrade(
    options.referenceStats,
    options.candidateStats,
    options.matchOptions,
  );
  // The `.cube` LUT already encodes the complete transform (Reinhard + neutral/skin protection + softClip),
  // so every parametric grade block (adjust, wheels, lift/gamma/gain, outputSafety) stays at identity
  // with `lut.intensity: 1` to avoid double-grading in `applyColorGradeV2`.
  const identity = createIdentityColorGrade();
  const grade: ColorGradeV2 = {
    ...identity,
    enabled: true,
    lut: {
      assetId: lutAssetId,
      sha256: lutSha256,
      intensity: 1,
    },
  };

  const assetRecord: AssetRecordV1 = {
    id: lutAssetId,
    kind: 'lut',
    displayName: options.displayName ?? `Shot Match (${options.targetClipId}).cube`,
    sha256: lutSha256,
    bytes: cubeBytes.byteLength,
    descriptor: { mimeType: 'application/x-cube' },
  };

  const record: ShotMatchAssetRecordV1 = {
    schemaVersion: 1,
    id: `shot-match-${options.targetClipId}`,
    targetClipId: options.targetClipId,
    ...(options.referenceClipId === undefined ? {} : { referenceClipId: options.referenceClipId }),
    ...(options.referenceTimeUs === undefined ? {} : { referenceTimeUs: options.referenceTimeUs }),
    referenceStats: options.referenceStats,
    candidateStats: options.candidateStats,
    transform,
    grade,
    parametricFallbackGrade,
    lutAssetId,
    lutSha256,
    createdAt,
  };

  return { record, assetRecord, cubeText, cubeBytes };
}

/** Persists a solved shot-match LUT asset, `.cube` bytes, clip grade, and metadata into a project document. */
export function writeShotMatchAssetToProject(
  project: JoyProjectV1,
  bundle: ShotMatchAssetBundle,
): JoyProjectV1 {
  const basePluginData = project.pluginData ?? {};
  const existingPlugin = isRecord(basePluginData[SHOT_MATCH_PLUGIN_KEY])
    ? (basePluginData[SHOT_MATCH_PLUGIN_KEY] as Record<string, unknown>)
    : {};
  const existingLuts = isRecord(basePluginData[SHOT_MATCH_LUT_PLUGIN_KEY])
    ? (basePluginData[SHOT_MATCH_LUT_PLUGIN_KEY] as Record<string, unknown>)
    : {};
  return {
    ...project,
    assets: {
      ...project.assets,
      [bundle.assetRecord.id]: bundle.assetRecord,
    },
    clipColorGrades: {
      ...(project.clipColorGrades ?? {}),
      [bundle.record.targetClipId]: bundle.record.grade,
    },
    pluginData: {
      ...basePluginData,
      [SHOT_MATCH_PLUGIN_KEY]: {
        ...existingPlugin,
        [bundle.record.targetClipId]: bundle.record,
      } as unknown as JsonValue,
      [SHOT_MATCH_LUT_PLUGIN_KEY]: {
        ...existingLuts,
        [bundle.assetRecord.id]: {
          cubeText: bundle.cubeText,
          bytes: bundle.cubeBytes.byteLength,
          sha256: bundle.record.lutSha256,
        },
      } as unknown as JsonValue,
    },
    updatedAt: bundle.record.createdAt,
  };
}

/** Restores and validates a persisted shot-match record, `.cube` LUT bytes, and grade integrity on reopen. */
export function readShotMatchAssetFromProject(
  project: Pick<JoyProjectV1, 'assets' | 'clipColorGrades' | 'pluginData'>,
  clipId: string,
  options: ReadShotMatchOptions = {},
): ReadShotMatchResult | undefined {
  const root = isRecord(project.pluginData[SHOT_MATCH_PLUGIN_KEY])
    ? (project.pluginData[SHOT_MATCH_PLUGIN_KEY] as Record<string, unknown>)
    : undefined;
  const raw = root?.[clipId];
  if (
    !isRecord(raw) ||
    raw.schemaVersion !== 1 ||
    typeof raw.lutAssetId !== 'string' ||
    typeof raw.lutSha256 !== 'string'
  ) {
    return undefined;
  }
  const record = raw as unknown as ShotMatchAssetRecordV1;
  const asset = project.assets[record.lutAssetId];

  const lutsRoot = isRecord(project.pluginData[SHOT_MATCH_LUT_PLUGIN_KEY])
    ? (project.pluginData[SHOT_MATCH_LUT_PLUGIN_KEY] as Record<string, unknown>)
    : undefined;
  const storedLut = isRecord(lutsRoot?.[record.lutAssetId])
    ? lutsRoot![record.lutAssetId]
    : undefined;

  let resolvedBytes: Uint8Array | undefined;
  let storedMetaOk = true;
  if (options.cubeBytes !== undefined) {
    resolvedBytes =
      typeof options.cubeBytes === 'string'
        ? new TextEncoder().encode(options.cubeBytes)
        : options.cubeBytes;
  } else if (isRecord(storedLut) && typeof storedLut.cubeText === 'string') {
    resolvedBytes = new TextEncoder().encode(storedLut.cubeText);
    if (typeof storedLut.bytes === 'number' && storedLut.bytes !== resolvedBytes.byteLength) {
      storedMetaOk = false;
    }
    if (typeof storedLut.sha256 === 'string' && storedLut.sha256 !== record.lutSha256) {
      storedMetaOk = false;
    }
  }

  const observedCubeSha256 =
    resolvedBytes === undefined ? undefined : sha256BytesHex(resolvedBytes);
  const validHex = /^[a-f0-9]{64}$/.test(record.lutSha256);
  const assetIntegrityOk =
    validHex &&
    asset?.kind === 'lut' &&
    asset.sha256 === record.lutSha256 &&
    typeof asset.bytes === 'number' &&
    Number.isSafeInteger(asset.bytes) &&
    asset.bytes > 0 &&
    resolvedBytes !== undefined &&
    resolvedBytes.byteLength === asset.bytes &&
    observedCubeSha256 === record.lutSha256 &&
    storedMetaOk;

  const clipGrade = project.clipColorGrades?.[clipId];
  const expectedIntensity = record.grade.lut?.intensity ?? 1;
  const gradeMatches =
    clipGrade !== undefined &&
    clipGrade.enabled === true &&
    clipGrade.lut?.assetId === record.lutAssetId &&
    clipGrade.lut?.sha256 === record.lutSha256 &&
    typeof clipGrade.lut?.intensity === 'number' &&
    Number.isFinite(clipGrade.lut.intensity) &&
    clipGrade.lut.intensity === expectedIntensity &&
    (clipGrade.outputSafety?.softClip ?? 0) === (record.grade.outputSafety?.softClip ?? 0) &&
    (clipGrade.adjust?.exposure ?? 0) === (record.grade.adjust?.exposure ?? 0);

  return {
    record,
    assetIntegrityOk,
    gradeMatches,
    ...(observedCubeSha256 === undefined ? {} : { observedCubeSha256 }),
    ...(resolvedBytes === undefined ? {} : { cubeText: new TextDecoder().decode(resolvedBytes) }),
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

function sha256BytesHex(data: Uint8Array): string {
  const bitLen = BigInt(data.length) * 8n;
  const paddedLen = Math.ceil((data.length + 9) / 64) * 64;
  const padded = new Uint8Array(paddedLen);
  padded.set(data);
  padded[data.length] = 0x80;
  const view = new DataView(padded.buffer);
  view.setBigUint64(paddedLen - 8, bitLen, false);

  const h = new Uint32Array([
    0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
  ]);
  const w = new Uint32Array(64);
  const rotr = (x: number, n: number) => (x >>> n) | (x << (32 - n));

  for (let offset = 0; offset < paddedLen; offset += 64) {
    for (let i = 0; i < 16; i++) w[i] = view.getUint32(offset + i * 4, false);
    for (let i = 16; i < 64; i++) {
      const s0 = rotr(w[i - 15]!, 7) ^ rotr(w[i - 15]!, 18) ^ (w[i - 15]! >>> 3);
      const s1 = rotr(w[i - 2]!, 17) ^ rotr(w[i - 2]!, 19) ^ (w[i - 2]! >>> 10);
      w[i] = (w[i - 16]! + s0 + w[i - 7]! + s1) >>> 0;
    }
    let a = h[0]!,
      b = h[1]!,
      c = h[2]!,
      d = h[3]!,
      e = h[4]!,
      f = h[5]!,
      g = h[6]!,
      hh = h[7]!;
    for (let i = 0; i < 64; i++) {
      const S1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      const ch = (e & f) ^ (~e & g);
      const temp1 = (hh + S1 + ch + SHA256_K[i]! + w[i]!) >>> 0;
      const S0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) >>> 0;
      hh = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }
    h[0] = (h[0]! + a) >>> 0;
    h[1] = (h[1]! + b) >>> 0;
    h[2] = (h[2]! + c) >>> 0;
    h[3] = (h[3]! + d) >>> 0;
    h[4] = (h[4]! + e) >>> 0;
    h[5] = (h[5]! + f) >>> 0;
    h[6] = (h[6]! + g) >>> 0;
    h[7] = (h[7]! + hh) >>> 0;
  }

  return Array.from(h, (v) => v.toString(16).padStart(8, '0')).join('');
}

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0;
  if (value <= 0) return 0;
  return value >= 1 ? 1 : value;
}

function clampUnitSigned(value: number): number {
  if (!Number.isFinite(value)) return 0;
  if (value < -0.2) return -0.2;
  return value > 0.2 ? 0.2 : value;
}

function safeRatio(numerator: number, denominator: number): number {
  if (!Number.isFinite(numerator) || !Number.isFinite(denominator)) return 1;
  if (denominator <= 1e-6) return 1;
  const ratio = numerator / denominator;
  if (!Number.isFinite(ratio) || ratio <= 0) return 1;
  return ratio > 2 ? 2 : ratio;
}

function stopsBetween(candidate: number, reference: number): number {
  if (candidate <= 1e-6) return reference > 0 ? 1 : 0;
  const ratio = reference / candidate;
  if (ratio <= 0) return 0;
  const stops = Math.log2(ratio);
  if (!Number.isFinite(stops)) return 0;
  return stops > 2 ? 2 : stops < -2 ? -2 : stops;
}

function afterLiftGamma(value: number, lift: number): number {
  const lifted = value + lift;
  if (lifted <= 0) return 1e-6;
  return lifted;
}

function meanOfTriple(values: {
  readonly r: number;
  readonly g: number;
  readonly b: number;
}): number {
  return (values.r + values.g + values.b) / 3;
}

function clampedResidual(
  ref: { readonly r: number; readonly g: number; readonly b: number },
  corrected: { readonly r: number; readonly g: number; readonly b: number },
): number {
  const dr = ref.r - corrected.r;
  const dg = ref.g - corrected.g;
  const db = ref.b - corrected.b;
  return Math.min(1, Math.sqrt(dr * dr + dg * dg + db * db));
}

function assertFrameColorStats(value: FrameColorStats, role: string): void {
  if (!Number.isFinite(value.luma)) throw new RangeError(`${role} luma must be finite`);
  if (value.sampleCount <= 0) throw new RangeError(`${role} frame is empty`);
  for (const channel of ['r', 'g', 'b'] as const) {
    if (!Number.isFinite(value.meanRgb[channel]))
      throw new RangeError(`${role} mean.${channel} must be finite`);
    if (!Number.isFinite(value.stdRgb[channel]) || value.stdRgb[channel] < 0)
      throw new RangeError(`${role} std.${channel} must be finite and non-negative`);
  }
  if (!Number.isFinite(value.lumaStd) || value.lumaStd < 0)
    throw new RangeError(`${role} lumaStd must be finite and non-negative`);
}

function classifyHslBand(r: number, g: number, b: number): (typeof HSL_BAND_IDS)[number] {
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const delta = max - min;
  if (delta < 1e-6) return 'red';
  let hue: number;
  if (max === r) hue = ((g - b) / delta) % 6;
  else if (max === g) hue = (b - r) / delta + 2;
  else hue = (r - g) / delta + 4;
  hue *= 60;
  if (hue < 0) hue += 360;
  return HSL_BAND_IDS[Math.floor((hue % 360) / 45)]!;
}
