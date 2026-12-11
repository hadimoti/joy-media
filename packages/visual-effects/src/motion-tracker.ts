/**
 * Pure deterministic 2D point (ZNCC + sub-pixel refinement) and 4-corner planar
 * homography motion tracker producing editable rational-time keyframes.
 *
 * Operates strictly on local RGBA frame buffers with zero network calls.
 */

export interface RationalFrameRate {
  readonly num: number;
  readonly den: number;
}

export interface TrackerFrame {
  readonly width: number;
  readonly height: number;
  readonly rgba: Uint8Array | Uint8ClampedArray;
  readonly timeUs?: number;
}

export interface NormalizedPoint2D {
  readonly x: number;
  readonly y: number;
}

export interface PlanarQuad {
  readonly topLeft: NormalizedPoint2D;
  readonly topRight: NormalizedPoint2D;
  readonly bottomRight: NormalizedPoint2D;
  readonly bottomLeft: NormalizedPoint2D;
}

export type TrackingDirection = 'forward' | 'backward' | 'both';
export type TrackFrameStatus =
  'tracked' | 'low-confidence' | 'out-of-frame' | 'occluded' | 'canceled';

export interface RationalKeyframeScalar {
  readonly timeUs: number;
  readonly value: number;
  readonly interpolation: 'linear';
}

export interface RationalScalarCurve {
  readonly keyframes: readonly RationalKeyframeScalar[];
}

export interface PointTrackOptions {
  readonly seedPoint: NormalizedPoint2D;
  readonly seedFrameIndex?: number;
  readonly direction?: TrackingDirection;
  readonly frameRate?: RationalFrameRate;
  readonly patchRadiusPx?: number;
  readonly searchRadiusPx?: number;
  readonly confidenceThreshold?: number;
  readonly signal?: AbortSignal;
}

export interface PointTrackKeyframe {
  readonly frameIndex: number;
  readonly timeUs: number;
  readonly x: number;
  readonly y: number;
  readonly confidence: number;
  readonly status: TrackFrameStatus;
  readonly outOfFrame: boolean;
}

export interface PointTrackResult {
  readonly status: 'completed' | 'canceled';
  readonly seedFrameIndex: number;
  readonly keyframes: readonly PointTrackKeyframe[];
  readonly positionCurves: {
    readonly x: RationalScalarCurve;
    readonly y: RationalScalarCurve;
  };
}

export interface PlanarTrackOptions {
  readonly seedQuad: PlanarQuad;
  readonly seedFrameIndex?: number;
  readonly direction?: TrackingDirection;
  readonly frameRate?: RationalFrameRate;
  readonly patchRadiusPx?: number;
  readonly searchRadiusPx?: number;
  readonly confidenceThreshold?: number;
  readonly signal?: AbortSignal;
}

export type HomographyMatrix3x3 = readonly [
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
];

export interface DecomposedQuadTransform {
  readonly center: NormalizedPoint2D;
  readonly scaleX: number;
  readonly scaleY: number;
  readonly rotationDeg: number;
}

export interface PlanarTrackKeyframe {
  readonly frameIndex: number;
  readonly timeUs: number;
  readonly quad: PlanarQuad;
  readonly center: NormalizedPoint2D;
  readonly scaleX: number;
  readonly scaleY: number;
  readonly rotationDeg: number;
  readonly homography: HomographyMatrix3x3;
  readonly confidence: number;
  readonly reprojectionErrorPx: number;
  readonly status: TrackFrameStatus;
  readonly outOfFrame: boolean;
}

export interface PlanarTrackResult {
  readonly status: 'completed' | 'canceled';
  readonly seedFrameIndex: number;
  readonly keyframes: readonly PlanarTrackKeyframe[];
  readonly calloutCurves: {
    readonly x: RationalScalarCurve;
    readonly y: RationalScalarCurve;
    readonly scaleX: RationalScalarCurve;
    readonly scaleY: RationalScalarCurve;
    readonly rotationDeg: RationalScalarCurve;
  };
}

const DEFAULT_FPS: RationalFrameRate = { num: 30, den: 1 };
const US_PER_SECOND = 1_000_000n;

function assertValidRationalFrameRate(frameRate: RationalFrameRate): void {
  if (!Number.isSafeInteger(frameRate.num) || frameRate.num <= 0) {
    throw new RangeError(`frameRate.num must be a positive safe integer, got ${frameRate.num}`);
  }
  if (!Number.isSafeInteger(frameRate.den) || frameRate.den <= 0) {
    throw new RangeError(`frameRate.den must be a positive safe integer, got ${frameRate.den}`);
  }
}

/**
 * Converts a frame index to exact integer microseconds under a rational FPS,
 * using BigInt ceiling division (`ceil(frameIndex * 1e6 * den / num)`) to match
 * `@joy-media/project-schema`'s `frameStartUs` / `frameIndexAtUs` contract.
 */
export function frameIndexToRationalTimeUs(
  frameIndex: number,
  frameRate: RationalFrameRate = DEFAULT_FPS,
): number {
  if (!Number.isSafeInteger(frameIndex) || frameIndex < 0) {
    throw new RangeError(`frameIndex must be a non-negative safe integer, got ${frameIndex}`);
  }
  assertValidRationalFrameRate(frameRate);
  const num = BigInt(frameRate.num);
  const den = BigInt(frameRate.den);
  const numer = BigInt(frameIndex) * US_PER_SECOND * den;
  const startUs = (numer + num - 1n) / num;
  if (startUs > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new RangeError(`frameIndexToRationalTimeUs exceeds safe integer range: ${startUs}`);
  }
  return Number(startUs);
}

function clamp(v: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, v));
}

function frameLuma(frame: TrackerFrame): Float32Array {
  const { width, height, rgba } = frame;
  const expected = width * height * 4;
  if (width <= 0 || height <= 0 || rgba.length !== expected) {
    throw new RangeError(`Expected ${expected} RGBA bytes for ${width}x${height}`);
  }
  const luma = new Float32Array(width * height);
  for (let i = 0; i < width * height; i++) {
    const base = i * 4;
    luma[i] = 0.2126 * rgba[base]! + 0.7152 * rgba[base + 1]! + 0.0722 * rgba[base + 2]!;
  }
  return luma;
}

function sampleBilinear(
  luma: Float32Array,
  width: number,
  height: number,
  x: number,
  y: number,
): number {
  const cx = clamp(x, 0, width - 1);
  const cy = clamp(y, 0, height - 1);
  const x0 = Math.floor(cx);
  const y0 = Math.floor(cy);
  const x1 = Math.min(width - 1, x0 + 1);
  const y1 = Math.min(height - 1, y0 + 1);
  const fx = cx - x0;
  const fy = cy - y0;
  const v00 = luma[y0 * width + x0]!;
  const v10 = luma[y0 * width + x1]!;
  const v01 = luma[y1 * width + x0]!;
  const v11 = luma[y1 * width + x1]!;
  return (v00 * (1 - fx) + v10 * fx) * (1 - fy) + (v01 * (1 - fx) + v11 * fx) * fy;
}

interface PatchStats {
  readonly values: Float32Array;
  readonly mean: number;
  readonly norm: number;
  readonly radius: number;
}

function extractPatch(
  luma: Float32Array,
  width: number,
  height: number,
  cx: number,
  cy: number,
  radius: number,
): PatchStats {
  const size = radius * 2 + 1;
  const values = new Float32Array(size * size);
  let sum = 0;
  let k = 0;
  for (let dy = -radius; dy <= radius; dy++) {
    for (let dx = -radius; dx <= radius; dx++) {
      const val = sampleBilinear(luma, width, height, cx + dx, cy + dy);
      values[k++] = val;
      sum += val;
    }
  }
  const mean = sum / values.length;
  let energy = 0;
  for (let i = 0; i < values.length; i++) {
    const centered = values[i]! - mean;
    values[i] = centered;
    energy += centered * centered;
  }
  return { values, mean, norm: Math.sqrt(energy), radius };
}

function znccScore(
  template: PatchStats,
  luma: Float32Array,
  width: number,
  height: number,
  cx: number,
  cy: number,
): number {
  if (template.norm < 1e-3) return 0;
  const r = template.radius;
  const size = r * 2 + 1;
  const count = size * size;
  let sum = 0;
  let sumSq = 0;
  let dot = 0;
  let k = 0;
  for (let dy = -r; dy <= r; dy++) {
    const sy = clamp(Math.round(cy + dy), 0, height - 1);
    const row = sy * width;
    for (let dx = -r; dx <= r; dx++) {
      const sx = clamp(Math.round(cx + dx), 0, width - 1);
      const val = luma[row + sx]!;
      sum += val;
      sumSq += val * val;
      dot += val * template.values[k++]!;
    }
  }
  const candEnergy = Math.max(0, sumSq - (sum * sum) / count);
  const candNorm = Math.sqrt(candEnergy);
  if (candNorm < 1e-3) return 0;
  // Since template.values is zero-mean, dot(template, cand - mean) == dot(template, cand).
  return dot / (template.norm * candNorm);
}

function matchPatchInFrame(
  template: PatchStats,
  luma: Float32Array,
  width: number,
  height: number,
  guessX: number,
  guessY: number,
  searchRadius: number,
): { readonly x: number; readonly y: number; readonly confidence: number } {
  const minX = Math.max(template.radius, Math.floor(guessX - searchRadius));
  const maxX = Math.min(width - 1 - template.radius, Math.ceil(guessX + searchRadius));
  const minY = Math.max(template.radius, Math.floor(guessY - searchRadius));
  const maxY = Math.min(height - 1 - template.radius, Math.ceil(guessY + searchRadius));

  if (minX > maxX || minY > maxY) {
    return { x: guessX, y: guessY, confidence: 0 };
  }

  let bestX = clamp(Math.round(guessX), minX, maxX);
  let bestY = clamp(Math.round(guessY), minY, maxY);
  let bestScore = znccScore(template, luma, width, height, bestX, bestY);
  let bestDistSq = (bestX - guessX) ** 2 + (bestY - guessY) ** 2;

  const isBetter = (score: number, x: number, y: number): boolean => {
    if (score > bestScore + 1e-5) return true;
    if (Math.abs(score - bestScore) <= 1e-5) {
      return (x - guessX) ** 2 + (y - guessY) ** 2 < bestDistSq;
    }
    return false;
  };

  // Use full-resolution 1px search up to radius 24 so 1px high-frequency features never alias on odd shifts;
  // for larger radii, coarse step=2 locates the basin then fine ±2px refines at full resolution.
  const coarseStep = searchRadius <= 24 ? 1 : 2;
  for (let y = minY; y <= maxY; y += coarseStep) {
    for (let x = minX; x <= maxX; x += coarseStep) {
      const score = znccScore(template, luma, width, height, x, y);
      if (isBetter(score, x, y)) {
        bestScore = score;
        bestX = x;
        bestY = y;
        bestDistSq = (x - guessX) ** 2 + (y - guessY) ** 2;
      }
    }
  }

  if (coarseStep > 1) {
    const fineMinX = Math.max(minX, bestX - 2);
    const fineMaxX = Math.min(maxX, bestX + 2);
    const fineMinY = Math.max(minY, bestY - 2);
    const fineMaxY = Math.min(maxY, bestY + 2);
    for (let y = fineMinY; y <= fineMaxY; y++) {
      for (let x = fineMinX; x <= fineMaxX; x++) {
        const score = znccScore(template, luma, width, height, x, y);
        if (isBetter(score, x, y)) {
          bestScore = score;
          bestX = x;
          bestY = y;
          bestDistSq = (x - guessX) ** 2 + (y - guessY) ** 2;
        }
      }
    }
  }

  // Parabolic sub-pixel refinement along x and y when interior
  let subX = bestX;
  let subY = bestY;
  if (bestX > minX && bestX < maxX) {
    const left = znccScore(template, luma, width, height, bestX - 1, bestY);
    const right = znccScore(template, luma, width, height, bestX + 1, bestY);
    const denom = 2 * (left - 2 * bestScore + right);
    if (Math.abs(denom) > 1e-6) {
      subX += clamp((left - right) / denom, -0.5, 0.5);
    }
  }
  if (bestY > minY && bestY < maxY) {
    const up = znccScore(template, luma, width, height, bestX, bestY - 1);
    const down = znccScore(template, luma, width, height, bestX, bestY + 1);
    const denom = 2 * (up - 2 * bestScore + down);
    if (Math.abs(denom) > 1e-6) {
      subY += clamp((up - down) / denom, -0.5, 0.5);
    }
  }

  return { x: subX, y: subY, confidence: clamp(bestScore, 0, 1) };
}

function isOutOfFramePixel(
  x: number,
  y: number,
  width: number,
  height: number,
  margin: number,
): boolean {
  return x < margin || x > width - 1 - margin || y < margin || y > height - 1 - margin;
}

function buildDirectionalIndices(
  frameCount: number,
  seedFrameIndex: number,
  direction: TrackingDirection,
): { readonly forward: readonly number[]; readonly backward: readonly number[] } {
  const forward: number[] = [];
  const backward: number[] = [];
  if (direction === 'forward' || direction === 'both') {
    for (let i = seedFrameIndex + 1; i < frameCount; i++) forward.push(i);
  }
  if (direction === 'backward' || direction === 'both') {
    for (let i = seedFrameIndex - 1; i >= 0; i--) backward.push(i);
  }
  return { forward, backward };
}

function timeForFrame(frame: TrackerFrame, index: number, fps: RationalFrameRate): number {
  return frame.timeUs ?? frameIndexToRationalTimeUs(index, fps);
}

/**
 * Tracks a single 2D point across frames using template ZNCC + sub-pixel
 * refinement, handling out-of-frame exits, occlusion confidence drops, and
 * clean abort-signal cancellation.
 */
export function trackPointSequence(
  frames: readonly TrackerFrame[],
  options: PointTrackOptions,
): PointTrackResult {
  if (frames.length === 0) {
    throw new RangeError('Cannot track an empty frame sequence');
  }
  const fps = options.frameRate ?? DEFAULT_FPS;
  assertValidRationalFrameRate(fps);
  const seedIdx = Math.max(0, Math.min(frames.length - 1, Math.round(options.seedFrameIndex ?? 0)));
  const direction = options.direction ?? 'forward';
  const confidenceThreshold = clamp(options.confidenceThreshold ?? 0.55, 0.05, 0.99);

  const seedFrame = frames[seedIdx]!;
  const maxRadius = Math.max(2, Math.floor(Math.min(seedFrame.width, seedFrame.height) / 6));
  const patchRadius = Math.min(maxRadius, Math.max(2, Math.round(options.patchRadiusPx ?? 6)));
  const searchRadius = Math.max(4, Math.round(options.searchRadiusPx ?? 18));

  const lumas = frames.map(frameLuma);
  const seedPxX = clamp(options.seedPoint.x, 0, 1) * (seedFrame.width - 1);
  const seedPxY = clamp(options.seedPoint.y, 0, 1) * (seedFrame.height - 1);
  const template = extractPatch(
    lumas[seedIdx]!,
    seedFrame.width,
    seedFrame.height,
    seedPxX,
    seedPxY,
    patchRadius,
  );

  const seedOob = isOutOfFramePixel(seedPxX, seedPxY, seedFrame.width, seedFrame.height, 1);
  const byFrame = new Map<number, PointTrackKeyframe>();
  byFrame.set(seedIdx, {
    frameIndex: seedIdx,
    timeUs: timeForFrame(seedFrame, seedIdx, fps),
    x: seedPxX / Math.max(1, seedFrame.width - 1),
    y: seedPxY / Math.max(1, seedFrame.height - 1),
    confidence: template.norm >= 1e-3 ? 1 : 0,
    status: seedOob ? 'out-of-frame' : template.norm >= 1e-3 ? 'tracked' : 'low-confidence',
    outOfFrame: seedOob,
  });

  let canceled = options.signal?.aborted === true;

  const walk = (indices: readonly number[]) => {
    let currX = seedPxX;
    let currY = seedPxY;
    let prevTemplate = template;
    let velocityX = 0;
    let velocityY = 0;

    for (const idx of indices) {
      if (options.signal?.aborted) {
        canceled = true;
        break;
      }
      const frame = frames[idx]!;
      const luma = lumas[idx]!;
      const predX = currX + velocityX;
      const predY = currY + velocityY;

      if (isOutOfFramePixel(predX, predY, frame.width, frame.height, 1)) {
        const clampedX = clamp(predX / Math.max(1, frame.width - 1), 0, 1);
        const clampedY = clamp(predY / Math.max(1, frame.height - 1), 0, 1);
        byFrame.set(idx, {
          frameIndex: idx,
          timeUs: timeForFrame(frame, idx, fps),
          x: clampedX,
          y: clampedY,
          confidence: 0,
          status: 'out-of-frame',
          outOfFrame: true,
        });
        currX = predX;
        currY = predY;
        continue;
      }

      // Match against original seed template first; fallback to prevTemplate if confidence dips slightly
      let match = matchPatchInFrame(
        template,
        luma,
        frame.width,
        frame.height,
        predX,
        predY,
        searchRadius,
      );
      if (match.confidence < confidenceThreshold && prevTemplate !== template) {
        const alt = matchPatchInFrame(
          prevTemplate,
          luma,
          frame.width,
          frame.height,
          predX,
          predY,
          searchRadius,
        );
        if (alt.confidence > match.confidence) match = alt;
      }

      const oob = isOutOfFramePixel(match.x, match.y, frame.width, frame.height, 1);
      let status: TrackFrameStatus = 'tracked';
      if (oob) status = 'out-of-frame';
      else if (match.confidence < 0.25) status = 'occluded';
      else if (match.confidence < confidenceThreshold) status = 'low-confidence';

      if (status === 'tracked') {
        velocityX = match.x - currX;
        velocityY = match.y - currY;
        currX = match.x;
        currY = match.y;
        prevTemplate = extractPatch(luma, frame.width, frame.height, currX, currY, patchRadius);
      } else {
        currX = predX;
        currY = predY;
      }

      byFrame.set(idx, {
        frameIndex: idx,
        timeUs: timeForFrame(frame, idx, fps),
        x: clamp(currX / Math.max(1, frame.width - 1), 0, 1),
        y: clamp(currY / Math.max(1, frame.height - 1), 0, 1),
        confidence: match.confidence,
        status,
        outOfFrame: oob,
      });
    }
  };

  if (!canceled) {
    const { forward, backward } = buildDirectionalIndices(frames.length, seedIdx, direction);
    walk(forward);
    if (!canceled) walk(backward);
  }

  const keyframes = [...byFrame.values()].sort((a, b) => a.frameIndex - b.frameIndex);
  return {
    status: canceled ? 'canceled' : 'completed',
    seedFrameIndex: seedIdx,
    keyframes,
    positionCurves: {
      x: {
        keyframes: keyframes.map((k) => ({
          timeUs: k.timeUs,
          value: k.x,
          interpolation: 'linear',
        })),
      },
      y: {
        keyframes: keyframes.map((k) => ({
          timeUs: k.timeUs,
          value: k.y,
          interpolation: 'linear',
        })),
      },
    },
  };
}

/**
 * Solves a 3x3 planar homography matrix H mapping 4 source points -> 4 destination
 * points via Normalized Direct Linear Transform (Hartley conditioning + Gaussian elimination).
 */
export function solveHomography2D(
  src: readonly [NormalizedPoint2D, NormalizedPoint2D, NormalizedPoint2D, NormalizedPoint2D],
  dst: readonly [NormalizedPoint2D, NormalizedPoint2D, NormalizedPoint2D, NormalizedPoint2D],
): HomographyMatrix3x3 {
  const normalize = (pts: readonly NormalizedPoint2D[]) => {
    let mx = 0;
    let my = 0;
    for (const p of pts) {
      mx += p.x;
      my += p.y;
    }
    mx /= pts.length;
    my /= pts.length;
    let dist = 0;
    for (const p of pts) dist += Math.hypot(p.x - mx, p.y - my);
    const meanDist = dist / pts.length;
    const scale = meanDist > 1e-6 ? Math.SQRT2 / meanDist : 1;
    const tx = -scale * mx;
    const ty = -scale * my;
    return {
      pts: pts.map((p) => ({ x: scale * p.x + tx, y: scale * p.y + ty })),
      T: [scale, 0, tx, 0, scale, ty, 0, 0, 1] as const,
      Tinv: [1 / scale, 0, mx, 0, 1 / scale, my, 0, 0, 1] as const,
    };
  };

  const nSrc = normalize(src);
  const nDst = normalize(dst);

  // Build 8x8 linear system A * h = b where h = [h0..h7], h8 = 1
  const A: number[][] = Array.from({ length: 8 }, () => new Array<number>(8).fill(0));
  const b: number[] = new Array<number>(8).fill(0);
  for (let i = 0; i < 4; i++) {
    const sx = nSrc.pts[i]!.x;
    const sy = nSrc.pts[i]!.y;
    const dx = nDst.pts[i]!.x;
    const dy = nDst.pts[i]!.y;
    const r0 = i * 2;
    const r1 = i * 2 + 1;
    A[r0] = [sx, sy, 1, 0, 0, 0, -dx * sx, -dx * sy];
    b[r0] = dx;
    A[r1] = [0, 0, 0, sx, sy, 1, -dy * sx, -dy * sy];
    b[r1] = dy;
  }

  const h8 = solveLinear8x8(A, b);
  if (h8 === undefined) {
    return [1, 0, 0, 0, 1, 0, 0, 0, 1];
  }
  const Hnorm: readonly number[] = [...h8, 1];
  // Denormalize: H = inv(T_dst) * H_norm * T_src
  const combined = mat3Mul(nDst.Tinv, mat3Mul(Hnorm, nSrc.T));
  const scale = Math.abs(combined[8]!) > 1e-9 ? combined[8]! : 1;
  return [
    combined[0]! / scale,
    combined[1]! / scale,
    combined[2]! / scale,
    combined[3]! / scale,
    combined[4]! / scale,
    combined[5]! / scale,
    combined[6]! / scale,
    combined[7]! / scale,
    1,
  ];
}

function solveLinear8x8(A: number[][], b: number[]): number[] | undefined {
  const n = 8;
  const aug = A.map((row, idx) => [...row, b[idx]!]);
  for (let col = 0; col < n; col++) {
    let pivot = col;
    for (let row = col + 1; row < n; row++) {
      if (Math.abs(aug[row]![col]!) > Math.abs(aug[pivot]![col]!)) pivot = row;
    }
    if (Math.abs(aug[pivot]![col]!) < 1e-10) return undefined;
    if (pivot !== col) {
      const tmp = aug[col]!;
      aug[col] = aug[pivot]!;
      aug[pivot] = tmp;
    }
    const div = aug[col]![col]!;
    for (let j = col; j <= n; j++) aug[col]![j]! /= div;
    for (let row = 0; row < n; row++) {
      if (row === col) continue;
      const factor = aug[row]![col]!;
      if (factor === 0) continue;
      for (let j = col; j <= n; j++) aug[row]![j]! -= factor * aug[col]![j]!;
    }
  }
  return aug.map((row) => row[n]!);
}

function mat3Mul(a: readonly number[], b: readonly number[]): readonly number[] {
  const out = new Array<number>(9).fill(0);
  for (let r = 0; r < 3; r++) {
    for (let c = 0; c < 3; c++) {
      out[r * 3 + c] = a[r * 3]! * b[c]! + a[r * 3 + 1]! * b[3 + c]! + a[r * 3 + 2]! * b[6 + c]!;
    }
  }
  return out;
}

export function applyHomographyPoint(
  h: HomographyMatrix3x3,
  pt: NormalizedPoint2D,
): NormalizedPoint2D {
  const w = h[6] * pt.x + h[7] * pt.y + h[8];
  const denom = Math.abs(w) > 1e-9 ? w : 1;
  return {
    x: (h[0] * pt.x + h[1] * pt.y + h[2]) / denom,
    y: (h[3] * pt.x + h[4] * pt.y + h[5]) / denom,
  };
}

export function decomposeQuadTransform(
  quad: PlanarQuad,
  referenceQuad: PlanarQuad,
): DecomposedQuadTransform {
  const center = {
    x: (quad.topLeft.x + quad.topRight.x + quad.bottomRight.x + quad.bottomLeft.x) / 4,
    y: (quad.topLeft.y + quad.topRight.y + quad.bottomRight.y + quad.bottomLeft.y) / 4,
  };
  const topWidth = Math.hypot(quad.topRight.x - quad.topLeft.x, quad.topRight.y - quad.topLeft.y);
  const leftHeight = Math.hypot(
    quad.bottomLeft.x - quad.topLeft.x,
    quad.bottomLeft.y - quad.topLeft.y,
  );
  const refWidth = Math.max(
    1e-4,
    Math.hypot(
      referenceQuad.topRight.x - referenceQuad.topLeft.x,
      referenceQuad.topRight.y - referenceQuad.topLeft.y,
    ),
  );
  const refHeight = Math.max(
    1e-4,
    Math.hypot(
      referenceQuad.bottomLeft.x - referenceQuad.topLeft.x,
      referenceQuad.bottomLeft.y - referenceQuad.topLeft.y,
    ),
  );
  const currAngle = Math.atan2(quad.topRight.y - quad.topLeft.y, quad.topRight.x - quad.topLeft.x);
  const refAngle = Math.atan2(
    referenceQuad.topRight.y - referenceQuad.topLeft.y,
    referenceQuad.topRight.x - referenceQuad.topLeft.x,
  );
  const rotationDeg = ((currAngle - refAngle) * 180) / Math.PI;
  return {
    center,
    scaleX: topWidth / refWidth,
    scaleY: leftHeight / refHeight,
    rotationDeg,
  };
}

/**
 * Tracks a 4-corner planar callout/mask region across frames by tracking each
 * corner patch and fitting a 2D planar homography (`3x3`) per frame, producing
 * editable rational-time keyframes for corner quads and callout transforms.
 */
export function trackPlanarQuadSequence(
  frames: readonly TrackerFrame[],
  options: PlanarTrackOptions,
): PlanarTrackResult {
  if (frames.length === 0) {
    throw new RangeError('Cannot track an empty frame sequence');
  }
  const fps = options.frameRate ?? DEFAULT_FPS;
  assertValidRationalFrameRate(fps);
  const seedIdx = Math.max(0, Math.min(frames.length - 1, Math.round(options.seedFrameIndex ?? 0)));
  const direction = options.direction ?? 'forward';
  const confidenceThreshold = clamp(options.confidenceThreshold ?? 0.5, 0.05, 0.99);
  const seedQuad = options.seedQuad;

  const cornerResults = (
    [seedQuad.topLeft, seedQuad.topRight, seedQuad.bottomRight, seedQuad.bottomLeft] as const
  ).map((corner) =>
    trackPointSequence(frames, {
      seedPoint: corner,
      seedFrameIndex: seedIdx,
      direction,
      frameRate: fps,
      ...(options.patchRadiusPx === undefined ? {} : { patchRadiusPx: options.patchRadiusPx }),
      ...(options.searchRadiusPx === undefined ? {} : { searchRadiusPx: options.searchRadiusPx }),
      confidenceThreshold,
      ...(options.signal === undefined ? {} : { signal: options.signal }),
    }),
  );

  const canceled = cornerResults.some((result) => result.status === 'canceled');
  const seedFrame = frames[seedIdx]!;
  const seedCorners = [
    seedQuad.topLeft,
    seedQuad.topRight,
    seedQuad.bottomRight,
    seedQuad.bottomLeft,
  ] as const;

  const toFrameMap = (result: PointTrackResult) => {
    const map = new Map<number, PointTrackKeyframe>();
    for (const kf of result.keyframes) {
      map.set(kf.frameIndex, kf);
    }
    return map;
  };
  const m0 = toFrameMap(cornerResults[0]!);
  const m1 = toFrameMap(cornerResults[1]!);
  const m2 = toFrameMap(cornerResults[2]!);
  const m3 = toFrameMap(cornerResults[3]!);

  // Emit planar keyframes strictly for frameIndex values present in all 4 corner maps
  // so mid-run cancellation under `both` / `backward` never mixes corners from different frames.
  const commonFrameIndices = [...m0.keys()]
    .filter((frameIdx) => m1.has(frameIdx) && m2.has(frameIdx) && m3.has(frameIdx))
    .sort((a, b) => a - b);

  const keyframes: PlanarTrackKeyframe[] = [];

  for (const frameIndex of commonFrameIndices) {
    const k0 = m0.get(frameIndex)!;
    const k1 = m1.get(frameIndex)!;
    const k2 = m2.get(frameIndex)!;
    const k3 = m3.get(frameIndex)!;
    const frame = frames[frameIndex] ?? seedFrame;

    const trackedCorners = [
      { x: k0.x, y: k0.y },
      { x: k1.x, y: k1.y },
      { x: k2.x, y: k2.y },
      { x: k3.x, y: k3.y },
    ] as const;
    const quad: PlanarQuad = {
      topLeft: trackedCorners[0],
      topRight: trackedCorners[1],
      bottomRight: trackedCorners[2],
      bottomLeft: trackedCorners[3],
    };

    const homography = solveHomography2D(seedCorners, trackedCorners);
    let errSum = 0;
    for (let c = 0; c < 4; c++) {
      const projected = applyHomographyPoint(homography, seedCorners[c]!);
      errSum += Math.hypot(
        (projected.x - trackedCorners[c]!.x) * frame.width,
        (projected.y - trackedCorners[c]!.y) * frame.height,
      );
    }
    const reprojectionErrorPx = errSum / 4;
    const confidence = Math.min(k0.confidence, k1.confidence, k2.confidence, k3.confidence);
    const outOfFrame = k0.outOfFrame || k1.outOfFrame || k2.outOfFrame || k3.outOfFrame;
    const status: TrackFrameStatus = outOfFrame
      ? 'out-of-frame'
      : confidence < 0.25
        ? 'occluded'
        : confidence < confidenceThreshold
          ? 'low-confidence'
          : 'tracked';

    const decomposed = decomposeQuadTransform(quad, seedQuad);
    keyframes.push({
      frameIndex: k0.frameIndex,
      timeUs: k0.timeUs,
      quad,
      center: decomposed.center,
      scaleX: decomposed.scaleX,
      scaleY: decomposed.scaleY,
      rotationDeg: decomposed.rotationDeg,
      homography,
      confidence,
      reprojectionErrorPx,
      status,
      outOfFrame,
    });
  }

  return {
    status: canceled ? 'canceled' : 'completed',
    seedFrameIndex: seedIdx,
    keyframes,
    calloutCurves: {
      x: {
        keyframes: keyframes.map((k) => ({
          timeUs: k.timeUs,
          value: k.center.x,
          interpolation: 'linear',
        })),
      },
      y: {
        keyframes: keyframes.map((k) => ({
          timeUs: k.timeUs,
          value: k.center.y,
          interpolation: 'linear',
        })),
      },
      scaleX: {
        keyframes: keyframes.map((k) => ({
          timeUs: k.timeUs,
          value: k.scaleX,
          interpolation: 'linear',
        })),
      },
      scaleY: {
        keyframes: keyframes.map((k) => ({
          timeUs: k.timeUs,
          value: k.scaleY,
          interpolation: 'linear',
        })),
      },
      rotationDeg: {
        keyframes: keyframes.map((k) => ({
          timeUs: k.timeUs,
          value: k.rotationDeg,
          interpolation: 'linear',
        })),
      },
    },
  };
}
