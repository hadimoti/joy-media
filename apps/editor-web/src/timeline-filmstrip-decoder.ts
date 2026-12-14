const VIDEO_THUMBNAIL_WIDTH = 160;
const VIDEO_THUMBNAIL_HEIGHT = 90;
const MAX_SOURCE_CACHE_BYTES = 8 * 1024 * 1024;

function createThumbnailCanvas(): HTMLCanvasElement | OffscreenCanvas {
  if (typeof document === 'undefined')
    return new OffscreenCanvas(VIDEO_THUMBNAIL_WIDTH, VIDEO_THUMBNAIL_HEIGHT);
  const canvas = document.createElement('canvas');
  canvas.width = VIDEO_THUMBNAIL_WIDTH;
  canvas.height = VIDEO_THUMBNAIL_HEIGHT;
  return canvas;
}

/** Decode a small set of source frames using Mediabunny without touching playback. */
export async function decodeFilmstripFrames(
  blob: Blob,
  sourceTimesUs: readonly number[],
  signal?: AbortSignal,
): Promise<ReadonlyMap<number, string>> {
  if (signal?.aborted || sourceTimesUs.length === 0) return new Map();
  if (!blob.type.startsWith('video/') && !blob.type.startsWith('audio/')) {
    // A still picture (or a file with no type): try it as an image first, then as a video.
    try {
      const still = await decodeStillImageFrames(blob, sourceTimesUs, signal);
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
    const canvas = createThumbnailCanvas();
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
        context.clearRect(0, 0, VIDEO_THUMBNAIL_WIDTH, VIDEO_THUMBNAIL_HEIGHT);
        const scale = Math.min(
          VIDEO_THUMBNAIL_WIDTH / Math.max(1, sample.displayWidth),
          VIDEO_THUMBNAIL_HEIGHT / Math.max(1, sample.displayHeight),
        );
        const width = Math.max(1, Math.round(sample.displayWidth * scale));
        const height = Math.max(1, Math.round(sample.displayHeight * scale));
        sample.draw(
          context,
          Math.round((VIDEO_THUMBNAIL_WIDTH - width) / 2),
          Math.round((VIDEO_THUMBNAIL_HEIGHT - height) / 2),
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
): Promise<ReadonlyMap<number, string>> {
  const bitmap = await createImageBitmap(blob);
  try {
    if (signal?.aborted) return new Map();
    const canvas = createThumbnailCanvas();
    const context = canvas.getContext('2d');
    if (context === null) return new Map();
    const scale = Math.min(
      VIDEO_THUMBNAIL_WIDTH / Math.max(1, bitmap.width),
      VIDEO_THUMBNAIL_HEIGHT / Math.max(1, bitmap.height),
    );
    const width = Math.max(1, Math.round(bitmap.width * scale));
    const height = Math.max(1, Math.round(bitmap.height * scale));
    context.drawImage(
      bitmap,
      Math.round((VIDEO_THUMBNAIL_WIDTH - width) / 2),
      Math.round((VIDEO_THUMBNAIL_HEIGHT - height) / 2),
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
