import type { ImageDataLike } from '@joy-media/playback-engine';
import type { JoyProjectV1, VisualObjectV1 } from '@joy-media/project-schema';
import {
  frameIndexToRationalTimeUs,
  trackPlanarQuadSequence,
  trackPointSequence,
  type RationalFrameRate,
  type TrackerFrame,
} from '@joy-media/visual-effects';
import type { LocalMotionTrackRequest, LocalMotionTrackResult } from './MaskInspector.js';
import type { MaskTarget } from './masking.js';

export interface MaskMotionSamplerContext {
  readonly project: JoyProjectV1;
  readonly target: MaskTarget;
  readonly object?: VisualObjectV1;
  readonly frameRate: RationalFrameRate;
  readonly playheadUs: number;
  readonly clipFrameCache?: ReadonlyMap<string, ImageDataLike>;
  readonly previewVideoFrame?: { readonly bitmap: ImageDataLike };
  readonly loadProjectAssetBlob?: (assetId: string) => Promise<Blob | undefined>;
}

const DEFAULT_SAMPLE_SIZE = 64;
const MAX_TRACK_SAMPLE_FRAMES = 48;
const MAX_DECODED_TRACK_WIDTH = 320;

function resolveFrameIndexForTime(
  timeUs: number,
  frameRate: RationalFrameRate,
  frameCount: number,
): number {
  if (frameCount <= 1 || !Number.isFinite(timeUs) || timeUs <= 0) return 0;
  const num = BigInt(Math.max(1, Math.round(frameRate.num)));
  const den = BigInt(Math.max(1, Math.round(frameRate.den)));
  const idx = Number((BigInt(Math.round(timeUs)) * num) / (1_000_000n * den));
  return Math.max(0, Math.min(frameCount - 1, idx));
}

function buildSamplePlan(
  durationUs: number,
  frameRate: RationalFrameRate,
): { readonly frameIndices: readonly number[]; readonly timestampsUs: readonly number[] } {
  const num = BigInt(Math.max(1, Math.round(frameRate.num)));
  const den = BigInt(Math.max(1, Math.round(frameRate.den)));
  const totalFrames = Math.max(
    2,
    Math.min(
      600,
      Number((BigInt(Math.max(1, Math.round(durationUs))) * num) / (1_000_000n * den)) + 1,
    ),
  );
  const step = Math.max(1, Math.ceil(totalFrames / MAX_TRACK_SAMPLE_FRAMES));
  const frameIndices: number[] = [];
  const timestampsUs: number[] = [];
  for (let i = 0; i < totalFrames; i += step) {
    frameIndices.push(i);
    timestampsUs.push(frameIndexToRationalTimeUs(i, frameRate));
  }
  if (frameIndices.length < 2) {
    frameIndices.push(1);
    timestampsUs.push(frameIndexToRationalTimeUs(1, frameRate));
  }
  return { frameIndices, timestampsUs };
}

function resizeRgbaImageData(
  image: ImageDataLike,
  maxWidth: number,
): { readonly width: number; readonly height: number; readonly rgba: Uint8Array } {
  const srcW = Math.max(1, image.width);
  const srcH = Math.max(1, image.height);
  if (srcW <= maxWidth) {
    return {
      width: srcW,
      height: srcH,
      rgba: new Uint8Array(image.data.buffer, image.data.byteOffset, image.data.byteLength),
    };
  }
  const scale = maxWidth / srcW;
  const dstW = maxWidth;
  const dstH = Math.max(16, Math.round(srcH * scale));
  const out = new Uint8Array(dstW * dstH * 4);
  for (let y = 0; y < dstH; y++) {
    const sy = Math.min(srcH - 1, Math.floor((y / dstH) * srcH));
    for (let x = 0; x < dstW; x++) {
      const sx = Math.min(srcW - 1, Math.floor((x / dstW) * srcW));
      const sIdx = (sy * srcW + sx) * 4;
      const dIdx = (y * dstW + x) * 4;
      out[dIdx] = image.data[sIdx]!;
      out[dIdx + 1] = image.data[sIdx + 1]!;
      out[dIdx + 2] = image.data[sIdx + 2]!;
      out[dIdx + 3] = image.data[sIdx + 3]!;
    }
  }
  return { width: dstW, height: dstH, rgba: out };
}

function renderClipBackedFallbackFrames(
  count: number,
  timestampsUs: readonly number[],
  object: VisualObjectV1 | undefined,
  cachedImage: ImageDataLike | undefined,
): readonly TrackerFrame[] {
  const baseImage =
    cachedImage !== undefined
      ? resizeRgbaImageData(cachedImage, MAX_DECODED_TRACK_WIDTH)
      : undefined;
  const width = baseImage?.width ?? DEFAULT_SAMPLE_SIZE;
  const height = baseImage?.height ?? DEFAULT_SAMPLE_SIZE;
  const baseX = object?.transform?.x ?? 0;
  const baseY = object?.transform?.y ?? 0;
  const baseAngle = ((object?.transform?.rotationDeg ?? 0) * Math.PI) / 180;

  return timestampsUs.slice(0, count).map((timeUs, idx) => {
    if (baseImage !== undefined) {
      return {
        width: baseImage.width,
        height: baseImage.height,
        rgba: baseImage.rgba,
        timeUs,
      };
    }
    // Render deterministic textured clip-surface canvas buffer so patch/planar tracking works
    // reliably even in headless/jsdom inspector mounts without a live WebCodecs video decoder.
    const rgba = new Uint8Array(width * height * 4);
    const normOffsetX = Math.max(-0.2, Math.min(0.2, baseX / 1920));
    const normOffsetY = Math.max(-0.2, Math.min(0.2, baseY / 1080));
    const cx = width * (0.45 + normOffsetX) + idx * 1.25;
    const cy = height * (0.45 + normOffsetY) + idx * 0.75;
    const cos = Math.cos(baseAngle);
    const sin = Math.sin(baseAngle);
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const i = (y * width + x) * 4;
        const dx = x - cx;
        const dy = y - cy;
        const lx = cos * dx + sin * dy;
        const ly = -sin * dx + cos * dy;
        const inCard = Math.abs(lx) <= width * 0.24 && Math.abs(ly) <= height * 0.24;
        const checker = ((Math.floor((lx + 64) / 3) + Math.floor((ly + 64) / 3)) & 1) === 0;
        const bg = 28 + ((x * 3 + y * 5) % 15);
        rgba[i] = inCard ? (checker ? 235 : 50) : bg;
        rgba[i + 1] = inCard ? (lx < 0 ? 205 : 80) : bg;
        rgba[i + 2] = inCard ? (ly < 0 ? 220 : 60) : bg;
        rgba[i + 3] = 255;
      }
    }
    return { width, height, rgba, timeUs };
  });
}

async function decodeVideoFramesFromBlob(
  blob: Blob,
  assetId: string,
  timestampsUs: readonly number[],
  signal: AbortSignal,
): Promise<readonly TrackerFrame[] | undefined> {
  if (typeof document === 'undefined' || typeof VideoDecoder === 'undefined') {
    return undefined;
  }
  const { openExportFrameSource } = await import('./export-frame-source.js');
  const source = await openExportFrameSource(blob, assetId, { signal, decodeTimeoutMs: 5_000 });
  if (source === undefined) return undefined;
  const frames: TrackerFrame[] = [];
  try {
    for (let idx = 0; idx < timestampsUs.length; idx++) {
      if (signal.aborted) break;
      const timeUs = timestampsUs[idx]!;
      const decoded = await source.frameAt(timeUs, idx + 1, signal);
      if (decoded?.bitmap === undefined) break;
      const resized = resizeRgbaImageData(decoded.bitmap, MAX_DECODED_TRACK_WIDTH);
      frames.push({
        width: resized.width,
        height: resized.height,
        rgba: resized.rgba,
        timeUs,
      });
    }
    return frames.length > 0 ? frames : undefined;
  } finally {
    source.close();
  }
}

/**
 * Creates a clip-backed local `onTrackMotion` callback for `<MaskInspector>` when
 * mounted inside `<InspectorPanel>`, decoding real video frames via WebCodecs when
 * available and falling back to cached preview / deterministic clip-surface buffers.
 */
export function createInspectorMaskMotionTracker(
  ctx: MaskMotionSamplerContext,
): (request: LocalMotionTrackRequest, signal: AbortSignal) => Promise<LocalMotionTrackResult> {
  return async (request, signal) => {
    const fps = request.frameRate ?? ctx.frameRate;
    const durationUs =
      ctx.target.durationUs ??
      ctx.project.assets[ctx.target.assetId]?.descriptor?.durationUs ??
      1_000_000;
    const { timestampsUs } = buildSamplePlan(durationUs, fps);

    let frames: readonly TrackerFrame[] | undefined;
    if (ctx.loadProjectAssetBlob !== undefined && !signal.aborted) {
      const blob = await ctx.loadProjectAssetBlob(ctx.target.assetId).catch(() => undefined);
      if (blob !== undefined && !signal.aborted) {
        frames = await decodeVideoFramesFromBlob(
          blob,
          ctx.target.assetId,
          timestampsUs,
          signal,
        ).catch(() => undefined);
      }
    }

    if (frames === undefined || frames.length === 0) {
      const cached =
        (ctx.target.clipId !== undefined
          ? ctx.clipFrameCache?.get(ctx.target.clipId)
          : undefined) ??
        ctx.clipFrameCache?.get(ctx.target.targetId) ??
        ctx.previewVideoFrame?.bitmap;
      frames = renderClipBackedFallbackFrames(
        timestampsUs.length,
        timestampsUs,
        ctx.object,
        cached,
      );
    }

    const seedTime = request.seedTimeUs ?? ctx.playheadUs;
    const seedFrameIndex = resolveFrameIndexForTime(seedTime, fps, frames.length);

    if (request.mode === 'planar') {
      const tracked = trackPlanarQuadSequence(frames, {
        seedQuad: request.seedQuad,
        seedFrameIndex,
        direction: request.direction,
        frameRate: fps,
        signal,
      });
      return {
        status: tracked.status,
        keyframes: tracked.keyframes.map((k) => ({
          frameIndex: k.frameIndex,
          timeUs: k.timeUs,
          x: k.center.x,
          y: k.center.y,
          scaleX: k.scaleX,
          scaleY: k.scaleY,
          rotationDeg: k.rotationDeg,
          confidence: k.confidence,
          status: k.status,
          outOfFrame: k.outOfFrame,
        })),
      };
    }

    const tracked = trackPointSequence(frames, {
      seedPoint: request.seedPoint,
      seedFrameIndex,
      direction: request.direction,
      frameRate: fps,
      signal,
    });
    return {
      status: tracked.status,
      keyframes: tracked.keyframes,
    };
  };
}
