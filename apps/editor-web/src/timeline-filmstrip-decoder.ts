import type { FilmstripTileCrop } from './timeline-filmstrip-scheduler.js';

const VIDEO_THUMBNAIL_WIDTH = 160;
const VIDEO_THUMBNAIL_HEIGHT = 90;
const MAX_THUMBNAIL_WIDTH = 320;
const MAX_THUMBNAIL_HEIGHT = 180;
const MAX_SOURCE_CACHE_BYTES = 8 * 1024 * 1024;

export interface FilmstripDecodeOptions {
  readonly widthPx?: number;
  readonly heightPx?: number;
  readonly dpr?: number;
  readonly crop?: FilmstripTileCrop;
}

function resolveThumbnailSize(options?: FilmstripDecodeOptions): {
  readonly width: number;
  readonly height: number;
} {
  if (options === undefined) {
    return { width: VIDEO_THUMBNAIL_WIDTH, height: VIDEO_THUMBNAIL_HEIGHT };
  }
  const dpr =
    options.dpr !== undefined && Number.isFinite(options.dpr) && options.dpr > 0
      ? Math.min(3, Math.max(0.5, options.dpr))
      : 1;
  const rawW =
    options.widthPx !== undefined && Number.isFinite(options.widthPx) && options.widthPx > 0
      ? Math.round(options.widthPx * dpr)
      : VIDEO_THUMBNAIL_WIDTH;
  const rawH =
    options.heightPx !== undefined && Number.isFinite(options.heightPx) && options.heightPx > 0
      ? Math.round(options.heightPx * dpr)
      : VIDEO_THUMBNAIL_HEIGHT;
  return {
    width: Math.max(32, Math.min(MAX_THUMBNAIL_WIDTH, rawW)),
    height: Math.max(18, Math.min(MAX_THUMBNAIL_HEIGHT, rawH)),
  };
}

function createThumbnailCanvas(
  width = VIDEO_THUMBNAIL_WIDTH,
  height = VIDEO_THUMBNAIL_HEIGHT,
): HTMLCanvasElement | OffscreenCanvas {
  if (typeof document === 'undefined') return new OffscreenCanvas(width, height);
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  return canvas;
}

/** Decode a small set of source frames using Mediabunny without touching playback. */
export async function decodeFilmstripFrames(
  blob: Blob,
  sourceTimesUs: readonly number[],
  signal?: AbortSignal,
  options?: FilmstripDecodeOptions,
): Promise<ReadonlyMap<number, string>> {
  if (signal?.aborted || sourceTimesUs.length === 0) return new Map();
  const targetSize = resolveThumbnailSize(options);
  if (!blob.type.startsWith('video/') && !blob.type.startsWith('audio/')) {
    // A still picture (or a file with no type): try it as an image first, then as a video.
    try {
      const still = await decodeStillImageFrames(
        blob,
        sourceTimesUs,
        signal,
        targetSize,
        options?.crop,
      );
      if (still.size > 0) return still;
    } catch {
      // not an image: fall through to the video decoder
    }
  }
  if (signal?.aborted) return new Map();
  const { ALL_FORMATS, BlobSource, Input, VideoSampleSink } = await import('mediabunny');
  const input = new Input({
    formats: ALL_FORMATS,
    source: new BlobSource(blob, { maxCacheSize: MAX_SOURCE_CACHE_BYTES }),
  });
  const abort = () => input.dispose();
  signal?.addEventListener('abort', abort, { once: true });
  try {
    if (signal?.aborted) return new Map();
    const track = await input.getPrimaryVideoTrack();
    if (track === null || !(await track.canDecode())) return new Map();
    const sink = new VideoSampleSink(track);
    const canvas = createThumbnailCanvas(targetSize.width, targetSize.height);
    const context = canvas.getContext('2d');
    if (context === null) return new Map();

    const times = [...new Set(sourceTimesUs)].sort((left, right) => left - right);
    const frames = new Map<number, string>();
    const samples = sink.samplesAtTimestamps(times.map((timeUs) => timeUs / 1_000_000));
    let index = 0;
    for await (const sample of samples) {
      if (signal?.aborted) {
        sample?.close();
        break;
      }
      const sourceTimeUs = times[index++];
      if (sourceTimeUs === undefined) {
        sample?.close();
        continue;
      }
      if (sample === null) continue;
      try {
        context.clearRect(0, 0, targetSize.width, targetSize.height);
        const scale = Math.min(
          targetSize.width / Math.max(1, sample.displayWidth),
          targetSize.height / Math.max(1, sample.displayHeight),
        );
        const width = Math.max(1, Math.round(sample.displayWidth * scale));
        const height = Math.max(1, Math.round(sample.displayHeight * scale));
        sample.draw(
          context,
          Math.round((targetSize.width - width) / 2),
          Math.round((targetSize.height - height) / 2),
          width,
          height,
        );
        const dataUrl = await encodeCanvasFrame(canvas);
        if (dataUrl !== undefined) frames.set(sourceTimeUs, dataUrl);
      } finally {
        sample.close();
      }
    }
    return frames;
  } finally {
    signal?.removeEventListener('abort', abort);
    input.dispose();
  }
}

/** A still picture has one frame: every requested time shares one small fitted thumbnail. */
async function decodeStillImageFrames(
  blob: Blob,
  sourceTimesUs: readonly number[],
  signal?: AbortSignal,
  targetSize: { readonly width: number; readonly height: number } = {
    width: VIDEO_THUMBNAIL_WIDTH,
    height: VIDEO_THUMBNAIL_HEIGHT,
  },
  crop?: FilmstripTileCrop,
): Promise<ReadonlyMap<number, string>> {
  const bitmap = await createImageBitmap(blob);
  try {
    if (signal?.aborted) return new Map();
    const canvas = createThumbnailCanvas(targetSize.width, targetSize.height);
    const context = canvas.getContext('2d');
    if (context === null) return new Map();
    const sx = Math.max(0, Math.round((crop?.left ?? 0) * bitmap.width));
    const sy = Math.max(0, Math.round((crop?.top ?? 0) * bitmap.height));
    const sw = Math.max(1, Math.round(bitmap.width * (1 - (crop?.left ?? 0) - (crop?.right ?? 0))));
    const sh = Math.max(
      1,
      Math.round(bitmap.height * (1 - (crop?.top ?? 0) - (crop?.bottom ?? 0))),
    );
    const scale = Math.min(targetSize.width / sw, targetSize.height / sh);
    const width = Math.max(1, Math.round(sw * scale));
    const height = Math.max(1, Math.round(sh * scale));
    context.drawImage(
      bitmap,
      sx,
      sy,
      sw,
      sh,
      Math.round((targetSize.width - width) / 2),
      Math.round((targetSize.height - height) / 2),
      width,
      height,
    );
    const dataUrl = await encodeCanvasFrame(canvas);
    if (dataUrl === undefined) return new Map();
    return new Map([...new Set(sourceTimesUs)].map((timeUs) => [timeUs, dataUrl] as const));
  } finally {
    bitmap.close();
  }
}

async function encodeCanvasFrame(
  canvas: HTMLCanvasElement | OffscreenCanvas,
): Promise<string | undefined> {
  const blob =
    'convertToBlob' in canvas
      ? await canvas.convertToBlob({ type: 'image/webp', quality: 0.72 })
      : await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/webp', 0.72));
  if (blob === null) return undefined;
  return new Promise((resolve) => {
    const reader = new FileReader();
    reader.onload = () => resolve(typeof reader.result === 'string' ? reader.result : undefined);
    reader.onerror = () => resolve(undefined);
    reader.readAsDataURL(blob);
  });
}
