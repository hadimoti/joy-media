import { type WaveformBucket, WaveformPeakAccumulator } from '@joy-media/audio-core';
import { BoundedFrameStore } from './timeline-frame-store.js';
import type { TimelineMediaCacheScope } from './timeline-media-cache-scope.js';

export { TimelineMediaCacheScope } from './timeline-media-cache-scope.js';

const VIDEO_THUMBNAIL_WIDTH = 160;
const VIDEO_THUMBNAIL_HEIGHT = 90;
const MAX_SOURCE_CACHE_BYTES = 8 * 1024 * 1024;
const WAVEFORM_BUCKETS = 512;

const assetBlobs = new BoundedFrameStore<string, Blob>({
  maxEntries: 8,
  maxBytes: 64 * 1024 * 1024,
  estimateBytes: (blob) => blob.size,
});
const filmstripFrames = new BoundedFrameStore<string, string>({
  maxEntries: 384,
  maxBytes: 20 * 1024 * 1024,
  estimateBytes: (dataUrl) => dataUrl.length * 2,
});
const waveforms = new BoundedFrameStore<string, readonly WaveformBucket[]>({
  maxEntries: 48,
  maxBytes: 2 * 1024 * 1024,
  estimateBytes: (peaks) => peaks.length * 24,
});
interface DecodeTask<T> {
  controller: AbortController;
  subscribers: number;
  settled: boolean;
  promise: Promise<T | undefined>;
  remove: () => void;
}
const pendingBlobs = new Map<string, DecodeTask<Blob>>();
const pendingFrames = new Map<string, DecodeTask<ReadonlyMap<number, string>>>();
/** The source length (microseconds) a peaks array covers, so a trimmed clip can show its own part. */
const waveformSourceDurationUs = new WeakMap<readonly WaveformBucket[], number>();
export function getWaveformSourceDurationUs(peaks: readonly WaveformBucket[]): number | undefined {
  return waveformSourceDurationUs.get(peaks);
}

const pendingWaveforms = new Map<string, DecodeTask<readonly WaveformBucket[]>>();
let cacheEpoch = 0;

export type FilmstripFrameLoader = (
  sourceTimesUs: readonly number[],
  signal: AbortSignal,
) => Promise<ReadonlyMap<number, string>>;

/** Invalidate shared work when the session's authoritative asset identity advances. */
function bindTaskToAsset(
  scope: TimelineMediaCacheScope,
  assetId: string,
  controller: AbortController,
): () => void {
  const signal = scope.assetSignal(assetId);
  const abort = () => controller.abort();
  signal.addEventListener('abort', abort, { once: true });
  if (signal.aborted) abort();
  return () => signal.removeEventListener('abort', abort);
}

/** One bounded, shared blob load for clips that use the same project asset. */
export async function loadTimelineAssetBlob(
  scope: TimelineMediaCacheScope,
  assetId: string,
  loadBlob: (assetId: string) => Promise<Blob | undefined>,
  signal?: AbortSignal,
): Promise<Blob | undefined> {
  if (signal?.aborted) return undefined;
  const key = scope.assetKey(assetId);
  const cached = assetBlobs.get(key);
  if (cached !== undefined) return cached;
  let task = pendingBlobs.get(key);
  if (task === undefined) {
    const epoch = cacheEpoch;
    const controller = new AbortController();
    const unbind = bindTaskToAsset(scope, assetId, controller);
    const created: DecodeTask<Blob> = {
      controller,
      subscribers: 0,
      settled: false,
      promise: Promise.resolve(undefined),
      remove: () => {
        if (pendingBlobs.get(key) === created) pendingBlobs.delete(key);
      },
    };
    task = created;
    pendingBlobs.set(key, task);
    task.promise = Promise.resolve()
      .then(() => (controller.signal.aborted ? undefined : loadBlob(assetId)))
      .catch(() => undefined)
      .then((blob) => {
        if (controller.signal.aborted || epoch !== cacheEpoch || scope.assetKey(assetId) !== key)
          return undefined;
        if (blob !== undefined) assetBlobs.put(key, blob);
        return blob;
      })
      .finally(() => {
        unbind();
        created.settled = true;
        created.remove();
      });
  }
  return subscribe(task, signal);
}

/** A caller owns one subscription per shared task, including batches shared by overlapping frames. */
function subscribe<T>(task: DecodeTask<T>, signal?: AbortSignal): Promise<T | undefined> {
  if (signal?.aborted) return Promise.resolve(undefined);
  task.subscribers += 1;
  return new Promise((resolve) => {
    let finished = false;
    const finish = (value: T | undefined) => {
      if (finished) return;
      finished = true;
      signal?.removeEventListener('abort', onAbort);
      task.controller.signal.removeEventListener('abort', onAbort);
      task.subscribers -= 1;
      if (task.subscribers === 0 && !task.settled) {
        task.remove();
        task.controller.abort();
      }
      resolve(value);
    };
    const onAbort = () => finish(undefined);
    signal?.addEventListener('abort', onAbort, { once: true });
    task.controller.signal.addEventListener('abort', onAbort, { once: true });
    if (task.controller.signal.aborted) finish(undefined);
    void task.promise.then(finish);
  });
}

/** Returns cached frames immediately and decodes only the missing source times. */
export async function getCachedFilmstripFrames(
  scope: TimelineMediaCacheScope,
  assetId: string,
  sourceTimesUs: readonly number[],
  loadMissing: FilmstripFrameLoader,
  signal?: AbortSignal,
): Promise<ReadonlyMap<number, string>> {
  const result = new Map<number, string>();
  if (signal?.aborted) return result;
  const scopedAssetId = scope.assetKey(assetId);
  const requested = [...new Set(sourceTimesUs)];
  const tasks = new Map<DecodeTask<ReadonlyMap<number, string>>, number[]>();
  const missing: number[] = [];
  for (const time of requested) {
    const key = frameKey(scopedAssetId, time);
    const cached = filmstripFrames.get(key);
    if (cached !== undefined) result.set(time, cached);
    else {
      const existing = pendingFrames.get(key);
      if (existing === undefined) missing.push(time);
      else tasks.set(existing, [...(tasks.get(existing) ?? []), time]);
    }
  }
  if (missing.length > 0) {
    const epoch = cacheEpoch;
    const controller = new AbortController();
    const unbind = bindTaskToAsset(scope, assetId, controller);
    const task: DecodeTask<ReadonlyMap<number, string>> = {
      controller,
      subscribers: 0,
      settled: false,
      promise: Promise.resolve(undefined),
      remove: () => {
        for (const time of missing) {
          const key = frameKey(scopedAssetId, time);
          if (pendingFrames.get(key) === task) pendingFrames.delete(key);
        }
      },
    };
    for (const time of missing) pendingFrames.set(frameKey(scopedAssetId, time), task);
    task.promise = Promise.resolve()
      .then(() => (controller.signal.aborted ? undefined : loadMissing(missing, controller.signal)))
      .catch(() => undefined)
      .then((decoded) => {
        if (
          controller.signal.aborted ||
          epoch !== cacheEpoch ||
          scope.assetKey(assetId) !== scopedAssetId
        )
          return undefined;
        if (decoded !== undefined)
          for (const time of missing) {
            const value = decoded.get(time);
            if (value !== undefined) filmstripFrames.put(frameKey(scopedAssetId, time), value);
          }
        return decoded;
      })
      .finally(() => {
        unbind();
        task.settled = true;
        task.remove();
      });
    tasks.set(task, missing);
  }
  await Promise.all(
    [...tasks].map(async ([task, times]) => {
      const decoded = await subscribe(task, signal);
      if (decoded !== undefined)
        for (const time of times) {
          const value = decoded.get(time);
          if (value !== undefined) result.set(time, value);
        }
    }),
  );
  return signal?.aborted || scope.assetKey(assetId) !== scopedAssetId ? new Map() : result;
}

/** One bounded waveform extraction per asset, shared across visible clips. */
export function getCachedWaveformPeaks(
  scope: TimelineMediaCacheScope,
  assetId: string,
  loadPeaks: (signal: AbortSignal) => Promise<readonly WaveformBucket[] | undefined>,
  signal?: AbortSignal,
): Promise<readonly WaveformBucket[] | undefined> {
  if (signal?.aborted) return Promise.resolve(undefined);
  const key = scope.assetKey(assetId);
  const cached = waveforms.get(key);
  if (cached !== undefined) return Promise.resolve(cached);
  let task = pendingWaveforms.get(key);
  if (task === undefined) {
    const epoch = cacheEpoch;
    const controller = new AbortController();
    const unbind = bindTaskToAsset(scope, assetId, controller);
    const created: DecodeTask<readonly WaveformBucket[]> = {
      controller,
      subscribers: 0,
      settled: false,
      promise: Promise.resolve(undefined),
      remove: () => {
        if (pendingWaveforms.get(key) === created) pendingWaveforms.delete(key);
      },
    };
    task = created;
    pendingWaveforms.set(key, task);
    task.promise = Promise.resolve()
      .then(() => (controller.signal.aborted ? undefined : loadPeaks(controller.signal)))
      .catch(() => undefined)
      .then((peaks) => {
        if (controller.signal.aborted || epoch !== cacheEpoch || scope.assetKey(assetId) !== key)
          return undefined;
        if (peaks !== undefined) waveforms.put(key, peaks);
        return peaks;
      })
      .finally(() => {
        unbind();
        created.settled = true;
        created.remove();
      });
  }
  return subscribe(task, signal);
}

/** Decode a small set of source frames using Mediabunny without touching playback. */
export async function decodeTimelineFilmstripFrames(
  blob: Blob,
  sourceTimesUs: readonly number[],
  signal?: AbortSignal,
): Promise<ReadonlyMap<number, string>> {
  if (signal?.aborted || sourceTimesUs.length === 0 || typeof document === 'undefined')
    return new Map();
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
    const canvas = document.createElement('canvas');
    canvas.width = VIDEO_THUMBNAIL_WIDTH;
    canvas.height = VIDEO_THUMBNAIL_HEIGHT;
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
    const canvas = document.createElement('canvas');
    canvas.width = VIDEO_THUMBNAIL_WIDTH;
    canvas.height = VIDEO_THUMBNAIL_HEIGHT;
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

/** Decode source audio in chunks and retain only 512 real min/max peaks. */
export async function decodeTimelineWaveform(
  blob: Blob,
  signal?: AbortSignal,
): Promise<readonly WaveformBucket[] | undefined> {
  if (signal?.aborted) return undefined;
  const { ALL_FORMATS, AudioBufferSink, BlobSource, Input } = await import('mediabunny');
  const input = new Input({
    formats: ALL_FORMATS,
    source: new BlobSource(blob, { maxCacheSize: MAX_SOURCE_CACHE_BYTES }),
  });
  const abort = () => input.dispose();
  signal?.addEventListener('abort', abort, { once: true });
  try {
    if (signal?.aborted) return undefined;
    const track = await input.getPrimaryAudioTrack();
    if (track === null || !(await track.canDecode())) return undefined;
    const sampleRate = await track.getSampleRate();
    const startTime = await input.getFirstTimestamp([track]);
    const metadataEnd = await input.getDurationFromMetadata([track]);
    const endTime = metadataEnd ?? (await input.computeDuration([track]));
    const durationSeconds = Math.max(0, endTime - startTime);
    const sampleCount = Math.ceil(durationSeconds * sampleRate);
    if (!Number.isSafeInteger(sampleCount) || sampleCount < 1) return undefined;

    const peaks = new WaveformPeakAccumulator(sampleCount, WAVEFORM_BUCKETS);
    const sink = new AudioBufferSink(track);
    for await (const wrapped of sink.buffers(startTime, endTime)) {
      if (signal?.aborted) return undefined;
      const offset = Math.max(0, Math.round((wrapped.timestamp - startTime) * sampleRate));
      for (let channel = 0; channel < wrapped.buffer.numberOfChannels; channel += 1)
        peaks.add(wrapped.buffer.getChannelData(channel), offset);
    }
    if (signal?.aborted) return undefined;
    const finished = peaks.finish();
    waveformSourceDurationUs.set(finished, Math.round(durationSeconds * 1_000_000));
    return finished;
  } finally {
    signal?.removeEventListener('abort', abort);
    input.dispose();
  }
}

/** Clear all bounded stores; used by deterministic cache tests. */
export function clearTimelineMediaCaches(): void {
  cacheEpoch += 1;
  assetBlobs.clear();
  filmstripFrames.clear();
  waveforms.clear();
  for (const task of pendingBlobs.values()) task.controller.abort();
  pendingBlobs.clear();
  for (const task of new Set(pendingFrames.values())) task.controller.abort();
  for (const task of pendingWaveforms.values()) task.controller.abort();
  pendingFrames.clear();
  pendingWaveforms.clear();
}

function frameKey(assetId: string, sourceTimeUs: number): string {
  return `${assetId}\0${sourceTimeUs}`;
}

async function encodeCanvasFrame(canvas: HTMLCanvasElement): Promise<string | undefined> {
  const blob = await new Promise<Blob | null>((resolve) =>
    canvas.toBlob(resolve, 'image/webp', 0.72),
  );
  if (blob === null) return undefined;
  return new Promise((resolve) => {
    const reader = new FileReader();
    reader.onload = () => resolve(typeof reader.result === 'string' ? reader.result : undefined);
    reader.onerror = () => resolve(undefined);
    reader.readAsDataURL(blob);
  });
}
