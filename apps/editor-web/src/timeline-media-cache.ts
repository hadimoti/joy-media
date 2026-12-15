import { WaveformPendingScheduler } from './waveform-pending-scheduler.js';
import { type WaveformBucket, WaveformPeakAccumulator } from '@joy-media/audio-core';
import { BoundedFrameStore } from './timeline-frame-store.js';
export { decodeTimelineFilmstripFrames } from './timeline-filmstrip-client.js';
import type { TimelineMediaCacheScope } from './timeline-media-cache-scope.js';

export { TimelineMediaCacheScope } from './timeline-media-cache-scope.js';

const MAX_SOURCE_CACHE_BYTES = 8 * 1024 * 1024;
const MAX_SOURCE_PEAKS = 8192;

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
let waveformScheduler = new WaveformPendingScheduler<readonly WaveformBucket[] | undefined>();
function scheduleWaveform(
  key: string,
  signal: AbortSignal,
  load: (signal: AbortSignal) => Promise<readonly WaveformBucket[] | undefined>,
): Promise<readonly WaveformBucket[] | undefined> {
  return new Promise((resolve) => {
    if (signal.aborted) {
      resolve(undefined);
      return;
    }
    let release: (() => void) | undefined;
    const abort = () => {
      release?.();
      resolve(undefined);
    };
    signal.addEventListener('abort', abort, { once: true });
    const finish = (value: readonly WaveformBucket[] | undefined) => {
      signal.removeEventListener('abort', abort);
      resolve(signal.aborted ? undefined : value);
    };
    try {
      release = waveformScheduler.acquire(key, key, true, load, finish, () => finish(undefined));
    } catch {
      finish(undefined);
    }
    if (signal.aborted) abort();
  });
}
const workspaceOwners = new WeakMap<TimelineMediaCacheScope, { count: number }>();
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
    task.promise = scheduleWaveform(key, controller.signal, loadPeaks)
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

export async function decodeTimelineWaveform(
  blob: Blob,
  signal?: AbortSignal,
): Promise<readonly WaveformBucket[] | undefined> {
  return (await decodeSourcePeaks(blob, false, signal))?.[0];
}

/** Cards retain independent channel extrema. Timeline bars combine extrema without summing PCM. */
export async function decodeSourcePeaks(
  blob: Blob,
  separateChannels: boolean,
  signal?: AbortSignal,
): Promise<readonly (readonly WaveformBucket[])[] | undefined> {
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
    // Container time bases can place an exact frame boundary a few ulps above
    // its integer value (e.g. 46,080 AAC samples at 44.1 kHz).
    const frames = durationSeconds * sampleRate;
    const nearest = Math.round(frames);
    const sampleCount =
      Math.abs(frames - nearest) <= 4 * Number.EPSILON * frames ? nearest : Math.ceil(frames);
    if (!Number.isSafeInteger(sampleCount) || sampleCount < 1) return undefined;

    const peaks: WaveformPeakAccumulator[] = [];
    const sink = new AudioBufferSink(track);
    let covered = 0;
    for await (const wrapped of sink.buffers(startTime, endTime)) {
      if (signal?.aborted) return undefined;
      const offset = Math.max(0, Math.round((wrapped.timestamp - startTime) * sampleRate));
      const channels = wrapped.buffer.numberOfChannels;
      if (channels < 1 || channels > 32 || offset > covered) return undefined;
      const lanes = separateChannels ? channels : 1;
      if (!peaks.length) {
        // Retain finer timing for trimmed clips while bounding each cached source.
        const timelineBins = Math.min(
          MAX_SOURCE_PEAKS,
          Math.max(512, Math.ceil(durationSeconds * 128)),
        );
        const buckets = Math.min(sampleCount, separateChannels ? 80 : timelineBins);
        for (let lane = 0; lane < lanes; lane++)
          peaks.push(new WaveformPeakAccumulator(sampleCount, buckets));
      }
      if (peaks.length !== lanes) return undefined;
      const length = wrapped.buffer.length;
      if (!Number.isSafeInteger(length) || length < 1) return undefined;
      for (let channel = 0; channel < wrapped.buffer.numberOfChannels; channel += 1)
        peaks[separateChannels ? channel : 0]!.add(wrapped.buffer.getChannelData(channel), offset);
      covered = Math.max(covered, offset + length);
    }
    if (signal?.aborted || covered < sampleCount) return undefined;
    const finished = peaks.map((lane) => lane.finish());
    waveformSourceDurationUs.set(finished[0]!, Math.round(durationSeconds * 1_000_000));
    return finished;
  } finally {
    signal?.removeEventListener('abort', abort);
    input.dispose();
  }
}

/** Bind one mounted workspace to this cache until its last owner unmounts. */
export function mountTimelineMediaCache(scope: TimelineMediaCacheScope): () => void {
  const owners = workspaceOwners.get(scope) ?? { count: 0 };
  workspaceOwners.set(scope, owners);
  owners.count += 1;
  return () => {
    owners.count -= 1;
    if (owners.count !== 0) return;
    // StrictMode's matching setup happens within this commit. Keep its cache
    // and worker, but retire a genuinely closed workspace before the next task.
    queueMicrotask(() => {
      if (owners.count !== 0 || workspaceOwners.get(scope) !== owners) return;
      workspaceOwners.delete(scope);
      const prefix = scope.releaseCache();
      for (const store of [assetBlobs, filmstripFrames, waveforms]) {
        for (const key of store.keys()) {
          if (key.startsWith(prefix)) store.delete(key);
        }
      }
    });
  };
}

/** Clear all bounded stores; used by deterministic cache tests. */
export function clearTimelineMediaCaches(): void {
  cacheEpoch += 1;
  waveformScheduler.dispose();
  waveformScheduler = new WaveformPendingScheduler<readonly WaveformBucket[] | undefined>();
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
