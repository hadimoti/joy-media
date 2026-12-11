import { chromaKeyColor, chromaKeyParams } from './chroma-key.js';

export type ChromaScreen = 'green' | 'blue';

export interface ChromaKeyBufferParams {
  readonly screen?: ChromaScreen | 0 | 1;
  readonly similarity?: number;
  readonly blend?: number;
  readonly spill?: number;
}

export interface ChromaKeyMatteEvaluation {
  readonly sampleCount: number;
  readonly boundarySampleCount: number;
  readonly foregroundSampleCount: number;
  readonly alphaMae: number;
  readonly alphaIoU: number;
  readonly thresholdIoU: number;
  readonly boundaryIoU: number;
  readonly boundaryMae: number;
  readonly retainedForegroundFidelity: number;
  readonly retainedForegroundMaxDelta: number;
  readonly sourceSpillMean: number;
  readonly postKeySpillMean: number;
  readonly spillSuppressionRatio: number;
}

export interface KeyedTransitionOptions {
  /** Normalized transition progress [0, 1]. Default 1 (full keyed foreground). */
  readonly transitionProgress?: number;
  readonly transitionMode?: 'over' | 'dissolve' | 'wipe-left';
}

export interface MovingEdgeChromaFixture {
  readonly width: number;
  readonly height: number;
  readonly screen: ChromaScreen;
  readonly sourceRgba: Uint8Array;
  readonly backgroundRgba: Uint8Array;
  readonly cleanForegroundRgba: Uint8Array;
  readonly groundTruthAlpha: Uint8Array;
}

function resolveScreenFlag(screen: ChromaKeyBufferParams['screen']): number {
  return screen === 'blue' || screen === 1 ? 1 : 0;
}

function clampByte(value: number): number {
  return Math.max(0, Math.min(255, Math.round(value)));
}

function clamp01(value: number): number {
  return Math.max(0, Math.min(1, Number.isFinite(value) ? value : 0));
}

/**
 * Applies the shared straight-RGBA chroma key & spill suppression contract to a
 * full pixel buffer without mutating the source buffer.
 */
export function applyChromaKeyBuffer(
  rgba: Uint8Array | Uint8ClampedArray,
  width: number,
  height: number,
  params: ChromaKeyBufferParams = {},
): Uint8Array {
  const expectedLength = width * height * 4;
  if (width <= 0 || height <= 0 || rgba.length !== expectedLength) {
    throw new RangeError(`Expected ${expectedLength} RGBA bytes for ${width}x${height}`);
  }
  const resolved = chromaKeyParams({
    screen: resolveScreenFlag(params.screen),
    ...(params.similarity === undefined ? {} : { similarity: params.similarity }),
    ...(params.blend === undefined ? {} : { blend: params.blend }),
    ...(params.spill === undefined ? {} : { spill: params.spill }),
  });
  const output = new Uint8Array(expectedLength);
  for (let i = 0; i < expectedLength; i += 4) {
    const [r, g, b, a] = chromaKeyColor(
      rgba[i]!,
      rgba[i + 1]!,
      rgba[i + 2]!,
      rgba[i + 3]!,
      resolved,
    );
    output[i] = clampByte(r);
    output[i + 1] = clampByte(g);
    output[i + 2] = clampByte(b);
    output[i + 3] = clampByte(a);
  }
  return output;
}

/**
 * Composites straight-RGBA keyed foreground over a background RGBA buffer,
 * optionally applying a keyed transition (`dissolve` or `wipe-left`) without
 * introducing green/blue edge halos.
 */
export function compositeKeyedOverBackground(
  foregroundRgba: Uint8Array | Uint8ClampedArray,
  backgroundRgba: Uint8Array | Uint8ClampedArray,
  width: number,
  height: number,
  options: KeyedTransitionOptions = {},
): Uint8Array {
  const expectedLength = width * height * 4;
  if (foregroundRgba.length !== expectedLength || backgroundRgba.length !== expectedLength) {
    throw new RangeError(`Expected ${expectedLength} RGBA bytes for ${width}x${height}`);
  }
  const mode = options.transitionMode ?? 'over';
  const progress = clamp01(options.transitionProgress ?? 1);
  const out = new Uint8Array(expectedLength);

  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const idx = (y * width + x) * 4;
      let transitionGate = 1;
      if (mode === 'dissolve') {
        transitionGate = progress;
      } else if (mode === 'wipe-left') {
        const edgeX = progress * width;
        const feather = 2;
        transitionGate = clamp01((edgeX - x + feather * 0.5) / feather);
      }

      const fgAlpha = (foregroundRgba[idx + 3]! / 255) * transitionGate;
      const bgAlpha = backgroundRgba[idx + 3]! / 255;
      const outAlpha = fgAlpha + bgAlpha * (1 - fgAlpha);
      if (outAlpha <= 1e-6) {
        out[idx] = 0;
        out[idx + 1] = 0;
        out[idx + 2] = 0;
        out[idx + 3] = 0;
        continue;
      }
      for (let c = 0; c < 3; c++) {
        const fg = foregroundRgba[idx + c]!;
        const bg = backgroundRgba[idx + c]!;
        out[idx + c] = clampByte((fg * fgAlpha + bg * bgAlpha * (1 - fgAlpha)) / outAlpha);
      }
      out[idx + 3] = clampByte(outAlpha * 255);
    }
  }
  return out;
}

/**
 * Evaluates chroma-key alpha fidelity, moving/colored boundary accuracy,
 * retained foreground RGB fidelity, and screen spill suppression against a
 * manually labeled ground-truth alpha matte.
 */
export function evaluateChromaKeyMatte(options: {
  readonly sourceRgba: Uint8Array | Uint8ClampedArray;
  readonly keyedRgba: Uint8Array | Uint8ClampedArray;
  readonly groundTruthAlpha: Uint8Array | Uint8ClampedArray;
  readonly width: number;
  readonly height: number;
  readonly screen: ChromaScreen;
}): ChromaKeyMatteEvaluation {
  const { sourceRgba, keyedRgba, groundTruthAlpha, width, height, screen } = options;
  const pixelCount = width * height;
  if (
    width <= 0 ||
    height <= 0 ||
    sourceRgba.length !== pixelCount * 4 ||
    keyedRgba.length !== pixelCount * 4 ||
    groundTruthAlpha.length !== pixelCount
  ) {
    throw new RangeError('Mismatched buffer dimensions for chroma-key matte evaluation');
  }

  let absAlphaErr = 0;
  let softInter = 0;
  let softUnion = 0;
  let binInter = 0;
  let binUnion = 0;
  let boundaryCount = 0;
  let boundaryAbsErr = 0;
  let boundaryInter = 0;
  let boundaryUnion = 0;
  let fgCount = 0;
  let fgDeltaSum = 0;
  let fgMaxDelta = 0;
  let spillWeightSum = 0;
  let sourceSpillSum = 0;
  let postSpillSum = 0;

  const isEdgePixel = (x: number, y: number): boolean => {
    const center = groundTruthAlpha[y * width + x]!;
    if (center > 4 && center < 250) return true;
    for (let dy = -1; dy <= 1; dy++) {
      for (let dx = -1; dx <= 1; dx++) {
        if (dx === 0 && dy === 0) continue;
        const nx = x + dx;
        const ny = y + dy;
        if (nx < 0 || ny < 0 || nx >= width || ny >= height) continue;
        if (Math.abs(groundTruthAlpha[ny * width + nx]! - center) >= 32) return true;
      }
    }
    return false;
  };

  const screenExcess = (r: number, g: number, b: number): number =>
    screen === 'blue' ? Math.max(0, b - Math.max(r, g)) : Math.max(0, g - Math.max(r, b));

  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const p = y * width + x;
      const rgbaIdx = p * 4;
      const predA = keyedRgba[rgbaIdx + 3]! / 255;
      const gtA = groundTruthAlpha[p]! / 255;

      absAlphaErr += Math.abs(predA - gtA);
      softInter += Math.min(predA, gtA);
      softUnion += Math.max(predA, gtA);

      const predBin = predA >= 0.5 ? 1 : 0;
      const gtBin = gtA >= 0.5 ? 1 : 0;
      if (predBin === 1 && gtBin === 1) binInter++;
      if (predBin === 1 || gtBin === 1) binUnion++;

      if (isEdgePixel(x, y)) {
        boundaryCount++;
        boundaryAbsErr += Math.abs(predA - gtA);
        boundaryInter += Math.min(predA, gtA);
        boundaryUnion += Math.max(predA, gtA);
      }

      if (gtA >= 0.98) {
        fgCount++;
        const dr = Math.abs(keyedRgba[rgbaIdx]! - sourceRgba[rgbaIdx]!);
        const dg = Math.abs(keyedRgba[rgbaIdx + 1]! - sourceRgba[rgbaIdx + 1]!);
        const db = Math.abs(keyedRgba[rgbaIdx + 2]! - sourceRgba[rgbaIdx + 2]!);
        fgDeltaSum += (dr + dg + db) / (3 * 255);
        fgMaxDelta = Math.max(fgMaxDelta, dr, dg, db);
      }

      if (gtA > 0.05) {
        const srcSpill = screenExcess(
          sourceRgba[rgbaIdx]!,
          sourceRgba[rgbaIdx + 1]!,
          sourceRgba[rgbaIdx + 2]!,
        );
        if (srcSpill > 0) {
          const dstSpill = screenExcess(
            keyedRgba[rgbaIdx]!,
            keyedRgba[rgbaIdx + 1]!,
            keyedRgba[rgbaIdx + 2]!,
          );
          spillWeightSum += gtA;
          sourceSpillSum += (srcSpill / 255) * gtA;
          postSpillSum += (dstSpill / 255) * gtA;
        }
      }
    }
  }

  const sourceSpillMean = spillWeightSum > 0 ? sourceSpillSum / spillWeightSum : 0;
  const postKeySpillMean = spillWeightSum > 0 ? postSpillSum / spillWeightSum : 0;
  const spillSuppressionRatio =
    sourceSpillMean > 1e-6 ? clamp01(1 - postKeySpillMean / sourceSpillMean) : 1;

  return {
    sampleCount: pixelCount,
    boundarySampleCount: boundaryCount,
    foregroundSampleCount: fgCount,
    alphaMae: absAlphaErr / pixelCount,
    alphaIoU: softUnion > 0 ? softInter / softUnion : 1,
    thresholdIoU: binUnion > 0 ? binInter / binUnion : 1,
    boundaryIoU: boundaryUnion > 0 ? boundaryInter / boundaryUnion : 1,
    boundaryMae: boundaryCount > 0 ? boundaryAbsErr / boundaryCount : 0,
    retainedForegroundFidelity: fgCount > 0 ? 1 - fgDeltaSum / fgCount : 1,
    retainedForegroundMaxDelta: fgMaxDelta,
    sourceSpillMean,
    postKeySpillMean,
    spillSuppressionRatio,
  };
}

/**
 * Generates a deterministic moving-edge chroma-key fixture with colorful
 * foreground regions, anti-aliased edge spill, and a manually labeled alpha matte.
 */
export function createMovingEdgeChromaFixture(
  options: {
    readonly width?: number;
    readonly height?: number;
    readonly screen?: ChromaScreen;
    readonly frameIndex?: number;
    readonly frames?: number;
  } = {},
): MovingEdgeChromaFixture {
  const width = options.width ?? 96;
  const height = options.height ?? 72;
  const screen: ChromaScreen = options.screen ?? 'green';
  const frameIndex = options.frameIndex ?? 0;
  const frames = Math.max(1, options.frames ?? 6);
  const phase = (frameIndex / frames) * Math.PI * 2;

  const sourceRgba = new Uint8Array(width * height * 4);
  const backgroundRgba = new Uint8Array(width * height * 4);
  const cleanForegroundRgba = new Uint8Array(width * height * 4);
  const groundTruthAlpha = new Uint8Array(width * height);

  const screenRgb: readonly [number, number, number] =
    screen === 'blue' ? [0, 0, 255] : [0, 255, 0];
  const centerX = width * 0.5 + Math.sin(phase) * (width * 0.1);
  const centerY = height * 0.5 + Math.cos(phase) * (height * 0.06);
  const radius = Math.min(width, height) * 0.28;

  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const idx = y * width + x;
      const rgbaIdx = idx * 4;

      // Rich non-screen background target (warm sunset gradient + grid lines)
      const bgR = clampByte(180 + (x / width) * 55);
      const bgG = clampByte(90 + (y / height) * 60);
      const bgB = clampByte(45 + ((x + y) % 16 === 0 ? 40 : 0));
      backgroundRgba[rgbaIdx] = bgR;
      backgroundRgba[rgbaIdx + 1] = bgG;
      backgroundRgba[rgbaIdx + 2] = bgB;
      backgroundRgba[rgbaIdx + 3] = 255;

      // Colored edge + multi-tone moving subject
      const dx = x + 0.5 - centerX;
      const dy = y + 0.5 - centerY;
      const angle = Math.atan2(dy, dx);
      const modulatedRadius = radius * (1 + 0.12 * Math.sin(angle * 3 + phase));
      const dist = Math.hypot(dx, dy);
      const edgeDist = modulatedRadius - dist;
      const alpha = clamp01(0.5 + edgeDist / 2.0);
      groundTruthAlpha[idx] = clampByte(alpha * 255);

      let fgR = 220;
      let fgG = 160;
      let fgB = 125;
      if (dy < 0 && dx < 0) {
        // Warm amber/crimson quadrant
        fgR = 228;
        fgG = 72;
        fgB = 54;
      } else if (dy < 0 && dx >= 0) {
        // Neutral cream/white patch
        fgR = 232;
        fgG = 228;
        fgB = 222;
      } else if (dy >= 0 && dx < 0) {
        // Opposite chroma accent (magenta/violet)
        fgR = 196;
        fgG = 64;
        fgB = screen === 'blue' ? 40 : 185;
      } else {
        // Golden yellow accent
        fgR = 235;
        fgG = screen === 'green' ? 175 : 205;
        fgB = 42;
      }

      cleanForegroundRgba[rgbaIdx] = fgR;
      cleanForegroundRgba[rgbaIdx + 1] = fgG;
      cleanForegroundRgba[rgbaIdx + 2] = fgB;
      cleanForegroundRgba[rgbaIdx + 3] = clampByte(alpha * 255);

      // Composite foreground onto studio green/blue screen + add physical edge spill bounce
      const spillBounce = alpha > 0.05 && alpha < 0.99 ? (1 - alpha) * 95 : 0;
      const mixedR = fgR * alpha + screenRgb[0] * (1 - alpha);
      const mixedG =
        fgG * alpha + screenRgb[1] * (1 - alpha) + (screen === 'green' ? spillBounce : 0);
      const mixedB =
        fgB * alpha + screenRgb[2] * (1 - alpha) + (screen === 'blue' ? spillBounce : 0);

      sourceRgba[rgbaIdx] = clampByte(mixedR);
      sourceRgba[rgbaIdx + 1] = clampByte(mixedG);
      sourceRgba[rgbaIdx + 2] = clampByte(mixedB);
      sourceRgba[rgbaIdx + 3] = 255;
    }
  }

  return {
    width,
    height,
    screen,
    sourceRgba,
    backgroundRgba,
    cleanForegroundRgba,
    groundTruthAlpha,
  };
}
