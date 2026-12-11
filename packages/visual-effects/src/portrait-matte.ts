/**
 * Local deterministic portrait background-removal and subject matte pipeline
 * (`OF-060`) across `fast`, `balanced`, and `quality` quality tiers, including
 * temporal-jitter smoothing and hair-edge boundary accuracy evaluation.
 */

export type PortraitMatteTier = 'fast' | 'balanced' | 'quality';

export interface PortraitMatteEdgeOptions {
  readonly featherPx?: number;
  readonly expansionPx?: number;
  readonly detail?: number;
  readonly decontaminate?: boolean;
  readonly invert?: boolean;
}

export interface PortraitMatteOptions {
  readonly tier?: PortraitMatteTier;
  /** Optional known background RGB [0..255]; estimated from border pixels if omitted. */
  readonly backgroundColor?: readonly [number, number, number];
  /** Temporal stabilization strength [0, 1], default 0.85. */
  readonly temporalConsistency?: number;
  readonly edge?: PortraitMatteEdgeOptions;
  readonly selectionBox?: {
    readonly x: number;
    readonly y: number;
    readonly width: number;
    readonly height: number;
  };
}

export interface PortraitMatteFrameResult {
  readonly width: number;
  readonly height: number;
  readonly tier: PortraitMatteTier;
  readonly alpha: Uint8Array;
  readonly cutoutRgba: Uint8Array;
}

export interface PortraitMatteEvaluation {
  readonly tier: PortraitMatteTier;
  readonly frameCount: number;
  readonly alphaMae: number;
  readonly alphaIoU: number;
  readonly boundaryIoU: number;
  readonly boundaryMae: number;
  readonly temporalJitter: number;
  readonly retainedForegroundFidelity: number;
}

export interface HairEdgePortraitFixture {
  readonly width: number;
  readonly height: number;
  readonly frameCount: number;
  readonly backgroundColor: readonly [number, number, number];
  readonly frames: readonly Uint8Array[];
  readonly referenceAlphas: readonly Uint8Array[];
  readonly cleanForegrounds: readonly Uint8Array[];
}

function clamp01(value: number): number {
  return Math.max(0, Math.min(1, Number.isFinite(value) ? value : 0));
}

function clampByte(value: number): number {
  return Math.max(0, Math.min(255, Math.round(value)));
}

function smoothstep(edge0: number, edge1: number, x: number): number {
  if (edge0 === edge1) return x < edge0 ? 0 : 1;
  const t = clamp01((x - edge0) / (edge1 - edge0));
  return t * t * (3 - 2 * t);
}

function estimateBorderBackground(
  rgba: Uint8Array | Uint8ClampedArray,
  width: number,
  height: number,
): readonly [number, number, number] {
  let sumR = 0;
  let sumG = 0;
  let sumB = 0;
  let count = 0;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      if (x >= 2 && x < width - 2 && y >= 2 && y < height - 2) continue;
      const idx = (y * width + x) * 4;
      sumR += rgba[idx]!;
      sumG += rgba[idx + 1]!;
      sumB += rgba[idx + 2]!;
      count++;
    }
  }
  return count > 0 ? [sumR / count, sumG / count, sumB / count] : [0, 0, 0];
}

function boxBlurScalar(
  src: Float32Array,
  width: number,
  height: number,
  radius: number,
): Float32Array<ArrayBuffer> {
  if (radius <= 0) return new Float32Array(src);
  const r = Math.max(1, Math.round(radius));
  const tmp = new Float32Array(src.length);
  const out = new Float32Array(src.length);

  for (let y = 0; y < height; y++) {
    const row = y * width;
    for (let x = 0; x < width; x++) {
      let acc = 0;
      let count = 0;
      for (let dx = -r; dx <= r; dx++) {
        const sx = Math.max(0, Math.min(width - 1, x + dx));
        acc += src[row + sx]!;
        count++;
      }
      tmp[row + x] = acc / count;
    }
  }

  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      let acc = 0;
      let count = 0;
      for (let dy = -r; dy <= r; dy++) {
        const sy = Math.max(0, Math.min(height - 1, y + dy));
        acc += tmp[sy * width + x]!;
        count++;
      }
      out[y * width + x] = acc / count;
    }
  }
  return out;
}

function morphScalar(
  src: Float32Array,
  width: number,
  height: number,
  expansionPx: number,
): Float32Array<ArrayBuffer> {
  const radius = Math.round(Math.abs(expansionPx));
  if (radius === 0) return new Float32Array(src);
  const dilate = expansionPx > 0;
  const out = new Float32Array(src.length);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      let best = dilate ? 0 : 1;
      for (let dy = -radius; dy <= radius; dy++) {
        const sy = Math.max(0, Math.min(height - 1, y + dy));
        for (let dx = -radius; dx <= radius; dx++) {
          if (dx * dx + dy * dy > radius * radius) continue;
          const sx = Math.max(0, Math.min(width - 1, x + dx));
          const val = src[sy * width + sx]!;
          best = dilate ? Math.max(best, val) : Math.min(best, val);
        }
      }
      out[y * width + x] = best;
    }
  }
  return out;
}

/**
 * Segments a single portrait frame locally using the requested quality tier
 * (`fast`, `balanced`, or `quality`).
 */
export function segmentPortraitFrame(
  rgba: Uint8Array | Uint8ClampedArray,
  width: number,
  height: number,
  options: PortraitMatteOptions = {},
): PortraitMatteFrameResult {
  const pixelCount = width * height;
  if (width <= 0 || height <= 0 || rgba.length !== pixelCount * 4) {
    throw new RangeError(`Expected ${pixelCount * 4} RGBA bytes for ${width}x${height}`);
  }
  const tier: PortraitMatteTier = options.tier ?? 'balanced';
  const bg = options.backgroundColor ?? estimateBorderBackground(rgba, width, height);
  const edge = options.edge ?? {};
  const detail = clamp01(edge.detail ?? 0.75);
  const featherPx = Math.max(0, Math.min(20, edge.featherPx ?? 0));
  const expansionPx = Math.max(-12, Math.min(12, edge.expansionPx ?? 0));
  const decontaminate = edge.decontaminate ?? tier !== 'fast';
  const invert = edge.invert === true;

  // Estimate foreground distance distribution inside interior / selection box
  const box = options.selectionBox ?? { x: 0.2, y: 0.1, width: 0.6, height: 0.8 };
  const bx0 = Math.max(0, Math.floor(box.x * width));
  const bx1 = Math.min(width - 1, Math.ceil((box.x + box.width) * width));
  const by0 = Math.max(0, Math.floor(box.y * height));
  const by1 = Math.min(height - 1, Math.ceil((box.y + box.height) * height));

  const bgDist = new Float32Array(pixelCount);
  const interiorDists: number[] = [];
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const p = y * width + x;
      const idx = p * 4;
      const dist = Math.hypot(rgba[idx]! - bg[0], rgba[idx + 1]! - bg[1], rgba[idx + 2]! - bg[2]);
      bgDist[p] = dist;
      if (x >= bx0 && x <= bx1 && y >= by0 && y <= by1 && dist > 18) {
        interiorDists.push(dist);
      }
    }
  }
  interiorDists.sort((a, b) => a - b);
  const fgRefDist =
    interiorDists.length > 0 ? interiorDists[Math.floor(interiorDists.length * 0.65)]! : 90;

  let alphaF: Float32Array = new Float32Array(pixelCount);

  if (tier === 'fast') {
    // Fast tier: coarse 2x2 block-sampled threshold + light 1px smoothing
    const low = Math.max(12, fgRefDist * 0.25);
    const high = Math.max(low + 20, fgRefDist * 0.65);
    for (let y = 0; y < height; y += 2) {
      for (let x = 0; x < width; x += 2) {
        const d = bgDist[y * width + x]!;
        const a = smoothstep(low, high, d) > 0.5 ? 1 : 0;
        for (let dy = 0; dy < 2 && y + dy < height; dy++) {
          for (let dx = 0; dx < 2 && x + dx < width; dx++) {
            alphaF[(y + dy) * width + (x + dx)] = a;
          }
        }
      }
    }
    alphaF = boxBlurScalar(alphaF, width, height, 1);
  } else {
    // Balanced & Quality tiers: trimap + color-line / joint-bilateral edge matting
    const lowThresh = Math.max(10, fgRefDist * 0.14);
    const highThresh = Math.max(lowThresh + 28, fgRefDist * 0.72);
    const fgTrimap = new Uint8Array(pixelCount); // 0=bg, 1=unknown, 2=fg
    for (let p = 0; p < pixelCount; p++) {
      const d = bgDist[p]!;
      if (d <= lowThresh) {
        fgTrimap[p] = 0;
        alphaF[p] = 0;
      } else if (d >= highThresh) {
        fgTrimap[p] = 2;
        alphaF[p] = 1;
      } else {
        fgTrimap[p] = 1;
        alphaF[p] = clamp01((d - lowThresh) / (highThresh - lowThresh));
      }
    }

    const searchR = tier === 'quality' ? 4 : 2;
    const refined = new Float32Array(alphaF);

    // Local color-line foreground prototype estimation inside unknown edge/hair band
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const p = y * width + x;
        if (fgTrimap[p] !== 1) continue;
        const idx = p * 4;
        const ir = rgba[idx]!;
        const ig = rgba[idx + 1]!;
        const ib = rgba[idx + 2]!;

        // Find closest definite FG sample in local neighborhood
        let sumFr = 0;
        let sumFg = 0;
        let sumFb = 0;
        let wSum = 0;
        for (let dy = -searchR; dy <= searchR; dy++) {
          const sy = Math.max(0, Math.min(height - 1, y + dy));
          for (let dx = -searchR; dx <= searchR; dx++) {
            const sx = Math.max(0, Math.min(width - 1, x + dx));
            const np = sy * width + sx;
            if (fgTrimap[np] !== 2) continue;
            const nIdx = np * 4;
            const spatialW = 1 / (1 + dx * dx + dy * dy);
            sumFr += rgba[nIdx]! * spatialW;
            sumFg += rgba[nIdx + 1]! * spatialW;
            sumFb += rgba[nIdx + 2]! * spatialW;
            wSum += spatialW;
          }
        }

        if (wSum > 0) {
          const fr = sumFr / wSum;
          const fg = sumFg / wSum;
          const fb = sumFb / wSum;
          const dr = fr - bg[0];
          const dg = fg - bg[1];
          const db = fb - bg[2];
          const denom = dr * dr + dg * dg + db * db;
          if (denom > 16) {
            const proj = ((ir - bg[0]) * dr + (ig - bg[1]) * dg + (ib - bg[2]) * db) / denom;
            const colorLineAlpha = clamp01(proj);
            refined[p] =
              tier === 'quality'
                ? colorLineAlpha * (0.75 + 0.25 * detail) + alphaF[p]! * (0.25 * (1 - detail))
                : colorLineAlpha * 0.55 + alphaF[p]! * 0.45;
          }
        } else if (tier === 'quality') {
          // Thin isolated hair strand recovery when no definite FG is within searchR
          const gradRatio = clamp01(
            (bgDist[p]! - lowThresh) / Math.max(12, highThresh * 0.45 - lowThresh),
          );
          refined[p] = gradRatio;
        }
      }
    }

    if (tier === 'balanced') {
      alphaF = boxBlurScalar(refined, width, height, 0.75);
      // Preserve crisp core FG/BG away from unknown band
      for (let p = 0; p < pixelCount; p++) {
        if (fgTrimap[p] === 2) alphaF[p] = Math.max(alphaF[p]!, 0.96);
        else if (fgTrimap[p] === 0) alphaF[p] = Math.min(alphaF[p]!, 0.04);
      }
    } else {
      // Quality tier: edge-preserving joint bilateral refinement on unknown band
      alphaF = new Float32Array(refined);
      const sigmaColor = 28 - detail * 14;
      const denomColor = 2 * sigmaColor * sigmaColor;
      for (let y = 0; y < height; y++) {
        for (let x = 0; x < width; x++) {
          const p = y * width + x;
          if (fgTrimap[p] !== 1) continue;
          const idx = p * 4;
          const cr = rgba[idx]!;
          const cg = rgba[idx + 1]!;
          const cb = rgba[idx + 2]!;
          let wSum = 0;
          let aSum = 0;
          for (let dy = -1; dy <= 1; dy++) {
            const sy = Math.max(0, Math.min(height - 1, y + dy));
            for (let dx = -1; dx <= 1; dx++) {
              const sx = Math.max(0, Math.min(width - 1, x + dx));
              const np = sy * width + sx;
              const nIdx = np * 4;
              const cd =
                (rgba[nIdx]! - cr) ** 2 + (rgba[nIdx + 1]! - cg) ** 2 + (rgba[nIdx + 2]! - cb) ** 2;
              const w = Math.exp(-cd / denomColor) / (1 + 0.5 * (dx * dx + dy * dy));
              wSum += w;
              aSum += refined[np]! * w;
            }
          }
          if (wSum > 0) alphaF[p] = clamp01(aSum / wSum);
        }
      }
    }
  }

  if (expansionPx !== 0) alphaF = morphScalar(alphaF, width, height, expansionPx);
  if (featherPx > 0) alphaF = boxBlurScalar(alphaF, width, height, featherPx);

  const alpha = new Uint8Array(pixelCount);
  const cutoutRgba = new Uint8Array(pixelCount * 4);
  for (let p = 0; p < pixelCount; p++) {
    const aNorm = invert ? 1 - clamp01(alphaF[p]!) : clamp01(alphaF[p]!);
    const aByte = clampByte(aNorm * 255);
    alpha[p] = aByte;
    const idx = p * 4;
    let r = rgba[idx]!;
    let g = rgba[idx + 1]!;
    let b = rgba[idx + 2]!;
    if (decontaminate && !invert && aNorm > 0.06 && aNorm < 0.98) {
      const invA = 1 / Math.max(0.08, aNorm);
      r = clampByte((r - (1 - aNorm) * bg[0]) * invA);
      g = clampByte((g - (1 - aNorm) * bg[1]) * invA);
      b = clampByte((b - (1 - aNorm) * bg[2]) * invA);
    }
    cutoutRgba[idx] = r;
    cutoutRgba[idx + 1] = g;
    cutoutRgba[idx + 2] = b;
    cutoutRgba[idx + 3] = aByte;
  }

  return { width, height, tier, alpha, cutoutRgba };
}

/**
 * Segments a sequence of frames and applies tier-appropriate temporal jitter
 * smoothing (`fast`: none, `balanced`: causal EMA, `quality`: bidirectional
 * color-similarity-gated temporal stabilization).
 */
export function segmentPortraitSequence(
  frames: readonly (Uint8Array | Uint8ClampedArray)[],
  width: number,
  height: number,
  options: PortraitMatteOptions = {},
): readonly PortraitMatteFrameResult[] {
  if (frames.length === 0) return [];
  const tier: PortraitMatteTier = options.tier ?? 'balanced';
  const consistency = clamp01(options.temporalConsistency ?? 0.85);
  const raw = frames.map((frame) => segmentPortraitFrame(frame, width, height, options));
  if (frames.length === 1 || tier === 'fast' || consistency <= 0) {
    return raw;
  }

  const pixelCount = width * height;
  const stabilizedAlphas = raw.map((res) => new Float32Array(res.alpha.length));
  for (let f = 0; f < raw.length; f++) {
    for (let p = 0; p < pixelCount; p++) {
      stabilizedAlphas[f]![p] = raw[f]!.alpha[p]! / 255;
    }
  }

  const blendMax = tier === 'quality' ? 0.55 * consistency : 0.35 * consistency;
  const colorSigma = 24;
  const denom = 2 * colorSigma * colorSigma;

  if (tier === 'balanced') {
    for (let f = 1; f < raw.length; f++) {
      const prev = stabilizedAlphas[f - 1]!;
      const curr = stabilizedAlphas[f]!;
      const prevFrame = frames[f - 1]!;
      const currFrame = frames[f]!;
      for (let p = 0; p < pixelCount; p++) {
        const idx = p * 4;
        const cd =
          (currFrame[idx]! - prevFrame[idx]!) ** 2 +
          (currFrame[idx + 1]! - prevFrame[idx + 1]!) ** 2 +
          (currFrame[idx + 2]! - prevFrame[idx + 2]!) ** 2;
        const w = blendMax * Math.exp(-cd / denom);
        curr[p] = curr[p]! * (1 - w) + prev[p]! * w;
      }
    }
  } else {
    // Quality tier: bidirectional temporal smoothing gated by pixel color similarity
    const smoothed = stabilizedAlphas.map((arr) => new Float32Array(arr));
    for (let f = 0; f < raw.length; f++) {
      const curr = stabilizedAlphas[f]!;
      const currFrame = frames[f]!;
      for (let p = 0; p < pixelCount; p++) {
        let sum = curr[p]!;
        let wSum = 1;
        const idx = p * 4;
        for (const neighbor of [f - 1, f + 1]) {
          if (neighbor < 0 || neighbor >= raw.length) continue;
          const nFrame = frames[neighbor]!;
          const cd =
            (currFrame[idx]! - nFrame[idx]!) ** 2 +
            (currFrame[idx + 1]! - nFrame[idx + 1]!) ** 2 +
            (currFrame[idx + 2]! - nFrame[idx + 2]!) ** 2;
          const w = blendMax * Math.exp(-cd / denom);
          sum += stabilizedAlphas[neighbor]![p]! * w;
          wSum += w;
        }
        smoothed[f]![p] = sum / wSum;
      }
    }
    for (let f = 0; f < raw.length; f++) {
      stabilizedAlphas[f] = smoothed[f]!;
    }
  }

  return raw.map((res, f) => {
    const alpha = new Uint8Array(pixelCount);
    const cutoutRgba = new Uint8Array(res.cutoutRgba);
    for (let p = 0; p < pixelCount; p++) {
      const aByte = clampByte(stabilizedAlphas[f]![p]! * 255);
      alpha[p] = aByte;
      cutoutRgba[p * 4 + 3] = aByte;
    }
    return { width, height, tier, alpha, cutoutRgba };
  });
}

/**
 * Measures alpha MAE/IoU, hair-edge boundary accuracy, temporal jitter, and
 * retained foreground fidelity across a multi-frame portrait sequence (`OF-060`).
 */
export function evaluatePortraitMatteQuality(options: {
  readonly tier: PortraitMatteTier;
  readonly predictedAlphas: readonly Uint8Array[];
  readonly referenceAlphas: readonly Uint8Array[];
  readonly predictedCutouts?: readonly Uint8Array[];
  readonly referenceForegrounds?: readonly Uint8Array[];
  readonly width: number;
  readonly height: number;
}): PortraitMatteEvaluation {
  const { tier, predictedAlphas, referenceAlphas, width, height } = options;
  const frameCount = Math.min(predictedAlphas.length, referenceAlphas.length);
  const pixelCount = width * height;
  if (frameCount === 0 || pixelCount <= 0) {
    throw new RangeError('Evaluation requires at least one non-empty frame');
  }

  let absErr = 0;
  let inter = 0;
  let union = 0;
  let boundaryAbsErr = 0;
  let boundaryInter = 0;
  let boundaryUnion = 0;
  let boundaryCount = 0;
  let fgDeltaSum = 0;
  let fgSamples = 0;
  let jitterSum = 0;
  let jitterSamples = 0;

  for (let f = 0; f < frameCount; f++) {
    const pred = predictedAlphas[f]!;
    const ref = referenceAlphas[f]!;
    const predCut = options.predictedCutouts?.[f];
    const refFg = options.referenceForegrounds?.[f];

    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const p = y * width + x;
        const pa = pred[p]! / 255;
        const ra = ref[p]! / 255;
        absErr += Math.abs(pa - ra);
        inter += Math.min(pa, ra);
        union += Math.max(pa, ra);

        const isBoundary =
          (ref[p]! > 4 && ref[p]! < 250) ||
          (x > 0 && Math.abs(ref[p - 1]! - ref[p]!) >= 32) ||
          (x + 1 < width && Math.abs(ref[p + 1]! - ref[p]!) >= 32) ||
          (y > 0 && Math.abs(ref[p - width]! - ref[p]!) >= 32) ||
          (y + 1 < height && Math.abs(ref[p + width]! - ref[p]!) >= 32);

        if (isBoundary) {
          boundaryCount++;
          boundaryAbsErr += Math.abs(pa - ra);
          boundaryInter += Math.min(pa, ra);
          boundaryUnion += Math.max(pa, ra);
        }

        if (ra >= 0.98 && predCut && refFg) {
          const idx = p * 4;
          fgSamples++;
          fgDeltaSum +=
            (Math.abs(predCut[idx]! - refFg[idx]!) +
              Math.abs(predCut[idx + 1]! - refFg[idx + 1]!) +
              Math.abs(predCut[idx + 2]! - refFg[idx + 2]!)) /
            (3 * 255);
        }
      }
    }

    if (f > 0) {
      const prevPred = predictedAlphas[f - 1]!;
      const prevRef = referenceAlphas[f - 1]!;
      for (let p = 0; p < pixelCount; p++) {
        if (ref[p]! > 4 || prevRef[p]! > 4) {
          const predDelta = (pred[p]! - prevPred[p]!) / 255;
          const refDelta = (ref[p]! - prevRef[p]!) / 255;
          jitterSum += (predDelta - refDelta) ** 2;
          jitterSamples++;
        }
      }
    }
  }

  const totalSamples = frameCount * pixelCount;
  return {
    tier,
    frameCount,
    alphaMae: absErr / totalSamples,
    alphaIoU: union > 0 ? inter / union : 1,
    boundaryIoU: boundaryUnion > 0 ? boundaryInter / boundaryUnion : 1,
    boundaryMae: boundaryCount > 0 ? boundaryAbsErr / boundaryCount : 0,
    temporalJitter: jitterSamples > 0 ? Math.sqrt(jitterSum / jitterSamples) : 0,
    retainedForegroundFidelity: fgSamples > 0 ? 1 - fgDeltaSum / fgSamples : 1,
  };
}

function deterministicHash(a: number, b: number, c: number): number {
  let x = (Math.imul(a, 0x9e3779b1) ^ Math.imul(b, 0x85ebca6b) ^ Math.imul(c, 0xc2b2ae35)) >>> 0;
  x ^= x >>> 16;
  x = Math.imul(x, 0x7feb352d);
  x ^= x >>> 15;
  return (x >>> 0) / 0x1_0000_0000;
}

/**
 * Generates a deterministic synthetic portrait sequence with anti-aliased
 * wispy hair strands over a known background and mild sensor noise.
 */
export function createHairEdgePortraitFixture(
  options: {
    readonly width?: number;
    readonly height?: number;
    readonly frameCount?: number;
    readonly backgroundColor?: readonly [number, number, number];
    readonly sensorNoise?: number;
  } = {},
): HairEdgePortraitFixture {
  const width = options.width ?? 96;
  const height = options.height ?? 96;
  const frameCount = Math.max(1, options.frameCount ?? 5);
  const backgroundColor = options.backgroundColor ?? ([38, 130, 92] as const);
  const sensorNoise = options.sensorNoise ?? 8;

  const frames: Uint8Array[] = [];
  const referenceAlphas: Uint8Array[] = [];
  const cleanForegrounds: Uint8Array[] = [];

  for (let f = 0; f < frameCount; f++) {
    const rgba = new Uint8Array(width * height * 4);
    const refAlpha = new Uint8Array(width * height);
    const cleanFg = new Uint8Array(width * height * 4);

    const swayX = Math.sin(f * 0.6) * 0.6;
    const headCx = width * 0.5 + swayX;
    const headCy = height * 0.42;
    const headRx = width * 0.19;
    const headRy = height * 0.23;

    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const p = y * width + x;
        const idx = p * 4;
        const px = x + 0.5;
        const py = y + 0.5;

        // Head ellipse
        const headNorm = Math.hypot((px - headCx) / headRx, (py - headCy) / headRy);
        let alpha = clamp01(1 - (headNorm - 0.96) / 0.08);

        // Shoulders silhouette
        const shNorm = Math.hypot(
          (px - headCx) / (width * 0.34),
          (py - height * 0.88) / (height * 0.28),
        );
        alpha = Math.max(alpha, clamp01(1 - (shNorm - 0.96) / 0.08));

        // Fine 1-1.5px wispy hair strands radiating around upper crown/sides
        const dx = px - headCx;
        const dy = py - headCy;
        const angle = Math.atan2(dy, dx);
        const radius = Math.hypot(dx, dy);
        let isHair = headNorm < 1.05 && dy < headRy * 0.35;
        if (dy < headRy * 0.55 && radius >= headRx * 0.85 && radius <= headRx * 1.48) {
          const strandWave = Math.abs(Math.sin(angle * 16 + radius * 0.18 + swayX * 0.25));
          const strandAlpha =
            clamp01((strandWave - 0.72) / 0.28) *
            clamp01(1 - (radius - headRx * 0.95) / (headRx * 0.55));
          if (strandAlpha > 0.05) {
            isHair = true;
            alpha = Math.max(alpha, strandAlpha * 0.85);
          }
        }

        let fgR = 224;
        let fgG = 172;
        let fgB = 142;
        if (py > headCy + headRy * 0.82) {
          // Jacket / shoulders: rich navy/burgundy
          fgR = 165;
          fgG = 52;
          fgB = 72;
        } else if (
          isHair &&
          (dy < -headRy * 0.25 || Math.abs(dx) > headRx * 0.78 || headNorm > 0.92)
        ) {
          // Dark chestnut hair
          fgR = 48;
          fgG = 34;
          fgB = 28;
        }

        refAlpha[p] = clampByte(alpha * 255);
        cleanFg[idx] = fgR;
        cleanFg[idx + 1] = fgG;
        cleanFg[idx + 2] = fgB;
        cleanFg[idx + 3] = refAlpha[p]!;

        const noise = (deterministicHash(x, y, f + 1) - 0.5) * 2 * sensorNoise;
        rgba[idx] = clampByte(fgR * alpha + backgroundColor[0] * (1 - alpha) + noise);
        rgba[idx + 1] = clampByte(fgG * alpha + backgroundColor[1] * (1 - alpha) + noise);
        rgba[idx + 2] = clampByte(fgB * alpha + backgroundColor[2] * (1 - alpha) + noise);
        rgba[idx + 3] = 255;
      }
    }

    frames.push(rgba);
    referenceAlphas.push(refAlpha);
    cleanForegrounds.push(cleanFg);
  }

  return { width, height, frameCount, backgroundColor, frames, referenceAlphas, cleanForegrounds };
}
