import { clearWitnessedWaveforms } from './witnessed-waveform.js';
import { WaveformPendingScheduler } from './waveform-pending-scheduler.js';
import {
  type PackedWaveformPeaks,
  type WaveformBucket,
  WaveformPeakAccumulator,
  type WaveformPeakIdentity,
} from '@joy-media/audio-core';
import { BoundedFrameStore } from './timeline-frame-store.js';
export { decodeTimelineFilmstripFrames } from './timeline-filmstrip-client.js';
import type { TimelineMediaCacheScope } from './timeline-media-cache-scope.js';

export { TimelineMediaCacheScope } from './timeline-media-cache-scope.js';

export type CachedProjectWaveformSource =
  | {
      readonly sourceKey: string;
      readonly origin: 'packed';
      readonly peaks: PackedWaveformPeaks;
      readonly bucketUs: number;
      readonly identity: WaveformPeakIdentity;
    }
  | {
      readonly sourceKey: string;
      readonly origin: 'decoded';
      readonly decoded: readonly WaveformBucket[];
      readonly durationUs: number;
      readonly bucketUs: number;
    };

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
const projectWaveformSources = new BoundedFrameStore<string, CachedProjectWaveformSource>({
  maxEntries: 32,
  maxBytes: 16 * 1024 * 1024,
  estimateBytes: (entry) =>
    entry.origin === 'packed' ? entry.peaks.byteLength : entry.decoded.length * 24,
});

function projectWaveformSourceCacheKey(
  scope: TimelineMediaCacheScope,
  assetId: string,
  sourceKey: string,
): string {
  return `${scope.assetKey(assetId)}\0${sourceKey}`;
}

export function peekCachedProjectWaveformSource(
  scope: TimelineMediaCacheScope,
  assetId: string | undefined,
  sourceKey: string | undefined,
): CachedProjectWaveformSource | undefined {
  if (assetId === undefined || sourceKey === undefined || scope.assetSignal(assetId).aborted) {
    return undefined;
  }
  return projectWaveformSources.get(projectWaveformSourceCacheKey(scope, assetId, sourceKey));
}

export function putCachedProjectWaveformSource(
  scope: TimelineMediaCacheScope,
  assetId: string,
  sourceKey: string,
  entry: CachedProjectWaveformSource,
): void {
  const signal = scope.assetSignal(assetId);
  if (signal.aborted) return;
  const key = projectWaveformSourceCacheKey(scope, assetId, sourceKey);
  projectWaveformSources.put(key, entry);
  signal.addEventListener(
    'abort',
    () => {
      projectWaveformSources.delete(key);
    },
    { once: true },
  );
}

export function peekCachedWaveformPeaks(
  scope: TimelineMediaCacheScope,
  assetId: string | undefined,
  verifiedRevision?: string,
): readonly WaveformBucket[] | undefined {
  if (assetId === undefined || scope.assetSignal(assetId).aborted) return undefined;
  const assetKey = scope.assetKey(assetId);
  const key = verifiedRevision === undefined ? assetKey : assetKey + '\0' + verifiedRevision;
  return waveforms.get(key);
}

export function peekCachedFilmstripFrames(
  scope: TimelineMediaCacheScope,
  assetId: string | undefined,
  sourceTimesUs: readonly number[],
): ReadonlyMap<number, string> | undefined {
  if (assetId === undefined || sourceTimesUs.length === 0 || scope.assetSignal(assetId).aborted) {
    return undefined;
  }
  const scopedAssetId = scope.assetKey(assetId);
  const result = new Map<number, string>();
  for (const time of sourceTimesUs) {
    const cached = filmstripFrames.get(frameKey(scopedAssetId, time));
    if (cached !== undefined) result.set(time, cached);
  }
  return result.size > 0 ? result : undefined;
}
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
  loadBlob: (assetId: string, signal?: AbortSignal) => Promise<Blob | undefined>,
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
      .then(() => (controller.signal.aborted ? undefined : loadBlob(assetId, controller.signal)))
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
  verifiedRevision?: string,
): Promise<readonly WaveformBucket[] | undefined> {
  if (signal?.aborted) return Promise.resolve(undefined);
  const assetKey = scope.assetKey(assetId);
  const key = verifiedRevision === undefined ? assetKey : assetKey + '\0' + verifiedRevision;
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
        if (
          controller.signal.aborted ||
          epoch !== cacheEpoch ||
          scope.assetKey(assetId) !== assetKey
        )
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

const MAX_FLAC_BYTES = 32 * 1024 * 1024;
function sourcePeakCount(
  frames: number,
  durationSeconds: number,
  separateChannels: boolean,
): number {
  return Math.min(frames, separateChannels ? 80 : timelineSourcePeakCount(durationSeconds));
}

export function timelineSourcePeakCount(durationSeconds: number): number {
  return Math.min(MAX_SOURCE_PEAKS, Math.max(512, Math.ceil(durationSeconds * 128)));
}
/** FLAC fallback is limited by the verified STREAMINFO sample clock before decodeAudioData. */
async function decodeBoundedFlacPeaks(
  blob: Blob,
  separateChannels: boolean,
  signal?: AbortSignal,
): Promise<readonly (readonly WaveformBucket[])[] | undefined> {
  if (signal?.aborted || blob.size < 42 || blob.size > MAX_FLAC_BYTES) return undefined;
  const header = new Uint8Array(await blob.slice(0, 42).arrayBuffer());
  if (
    signal?.aborted ||
    header.length !== 42 ||
    header[0] !== 0x66 ||
    header[1] !== 0x4c ||
    header[2] !== 0x61 ||
    header[3] !== 0x43 ||
    (header[4]! & 0x7f) !== 0 ||
    header[5] !== 0 ||
    header[6] !== 0 ||
    header[7] !== 34
  )
    return undefined;
  const clock = new DataView(header.buffer, header.byteOffset, header.byteLength).getBigUint64(
    18,
    false,
  );
  const rate = Number(clock >> 44n),
    channels = Number((clock >> 41n) & 7n) + 1,
    bits = Number((clock >> 36n) & 31n) + 1,
    frames = Number(clock & ((1n << 36n) - 1n));
  if (
    rate < 8000 ||
    rate > 192000 ||
    channels < 1 ||
    channels > 8 ||
    bits < 4 ||
    bits > 32 ||
    !Number.isSafeInteger(frames) ||
    frames < 1 ||
    frames * channels * 4 > MAX_FLAC_BYTES ||
    typeof OfflineAudioContext === 'undefined'
  )
    return undefined;
  const bytes = await blob.arrayBuffer();
  if (signal?.aborted || bytes.byteLength !== blob.size) return undefined;
  const context = new OfflineAudioContext(channels, 1, rate);
  // Web Audio cannot interrupt this decode. Keep its scheduler slot until it settles.
  const decoded = await context.decodeAudioData(bytes);
  if (
    signal?.aborted ||
    !decoded ||
    decoded.sampleRate !== rate ||
    decoded.numberOfChannels !== channels ||
    decoded.length !== frames
  )
    return undefined;
  const durationSeconds = frames / rate;
  const buckets = sourcePeakCount(frames, durationSeconds, separateChannels);
  const peaks = Array.from(
    { length: separateChannels ? channels : 1 },
    () => new WaveformPeakAccumulator(frames, buckets),
  );
  for (let channel = 0; channel < channels; channel++) {
    const samples = decoded.getChannelData(channel);
    if (
      samples.length !== frames ||
      samples.some((value) => !Number.isFinite(value) || value < -1 || value > 1)
    )
      return undefined;
    peaks[separateChannels ? channel : 0]!.add(samples, 0);
  }
  if (signal?.aborted) return undefined;
  const result = peaks.map((peak) => peak.finish());
  waveformSourceDurationUs.set(result[0]!, Math.round(durationSeconds * 1_000_000));
  return result;
}

/** Cards retain independent channel extrema. Timeline bars combine extrema without summing PCM. */
export async function decodeSourcePeaks(
  blob: Blob,
  separateChannels: boolean,
  signal?: AbortSignal,
): Promise<readonly (readonly WaveformBucket[])[] | undefined> {
  if (signal?.aborted) return undefined;
  const signature = new Uint8Array(await blob.slice(0, 4).arrayBuffer());
  if (signal?.aborted) return undefined;
  if (
    signature.length === 4 &&
    signature[0] === 0x66 &&
    signature[1] === 0x4c &&
    signature[2] === 0x61 &&
    signature[3] === 0x43
  ) {
    try {
      const decoded = await decodeBoundedFlacPeaks(blob, separateChannels, signal);
      if (decoded || signal?.aborted) return decoded;
    } catch {
      if (signal?.aborted) return undefined;
      // A native decoder rejection can still be handled by the streaming decoder.
    }
  }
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
        const buckets = sourcePeakCount(sampleCount, durationSeconds, separateChannels);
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
      for (const store of [assetBlobs, filmstripFrames, waveforms, projectWaveformSources]) {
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
  clearWitnessedWaveforms();
  waveformScheduler.dispose();
  waveformScheduler = new WaveformPendingScheduler<readonly WaveformBucket[] | undefined>();
  assetBlobs.clear();
  filmstripFrames.clear();
  waveforms.clear();
  projectWaveformSources.clear();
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
