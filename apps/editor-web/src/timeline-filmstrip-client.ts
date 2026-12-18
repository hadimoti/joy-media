import {
  decodeFilmstripFrames,
  type FilmstripDecodeOptions,
} from './timeline-filmstrip-decoder.js';
import type { FilmstripResponse } from './timeline-filmstrip.worker.js';
import {
  VisibleFilmstripBatchScheduler,
  filmstripCacheKey,
  type FilmstripBatchRequest,
  type FilmstripBitmapResource,
  type FilmstripCacheIdentity,
  type FilmstripDecodeFn,
  type FilmstripTileCrop,
  type FilmstripTilePriority,
} from './timeline-filmstrip-scheduler.js';

export {
  VisibleFilmstripBatchScheduler,
  filmstripCacheKey,
  type FilmstripBatchRequest,
  type FilmstripBitmapResource,
  type FilmstripCacheIdentity,
  type FilmstripDecodeFn,
  type FilmstripDecodeOptions,
  type FilmstripTileCrop,
  type FilmstripTilePriority,
};

type Finish = (frames: ReadonlyMap<number, string> | undefined) => void;

interface FilmstripWorkerState {
  readonly worker: Worker;
  readonly requests: Map<number, Finish>;
  readonly stop: () => void;
  sequence: number;
}

const workers = new WeakMap<AbortSignal, FilmstripWorkerState | null>();

function filmstripWorker(owner: AbortSignal | undefined): FilmstripWorkerState | undefined {
  if (
    owner === undefined ||
    owner.aborted ||
    typeof window === 'undefined' ||
    window.joyDesktop === undefined ||
    typeof Worker !== 'function' ||
    typeof OffscreenCanvas !== 'function'
  )
    return undefined;
  const previous = workers.get(owner);
  if (previous !== undefined) return previous ?? undefined;

  try {
    const worker = new Worker(new URL('./timeline-filmstrip.worker.ts', import.meta.url), {
      type: 'module',
    });
    const requests = new Map<number, Finish>();
    const stop = () => {
      if (workers.get(owner)?.worker !== worker) return;
      workers.set(owner, null);
      owner.removeEventListener('abort', stop);
      worker.terminate();
      for (const resolve of requests.values()) resolve(undefined);
    };
    const state = { worker, requests, stop, sequence: 0 };
    workers.set(owner, state);
    owner.addEventListener('abort', stop, { once: true });
    worker.onmessage = ({ data }: MessageEvent<FilmstripResponse>) =>
      requests.get(data.id)?.(data.frames);
    worker.onerror = stop;
    worker.onmessageerror = stop;
    return state;
  } catch {
    workers.set(owner, null);
    return undefined;
  }
}

/** Thumbnail decoding is independent of playback and ends with its editor session. */
export async function decodeTimelineFilmstripFrames(
  blob: Blob,
  times: readonly number[],
  signal?: AbortSignal,
  owner?: AbortSignal,
  options?: FilmstripDecodeOptions,
): Promise<ReadonlyMap<number, string>> {
  if (signal?.aborted || owner?.aborted || times.length === 0 || typeof document === 'undefined')
    return new Map();
  const active = filmstripWorker(owner);
  if (active !== undefined) {
    const result = await new Promise<ReadonlyMap<number, string> | undefined>((resolve) => {
      const id = ++active.sequence;
      const finish = (frames: ReadonlyMap<number, string> | undefined) => {
        signal?.removeEventListener('abort', abort);
        active.requests.delete(id);
        resolve(frames);
      };
      const abort = () => {
        try {
          active.worker.postMessage({ kind: 'cancel', id });
        } catch {
          active.stop();
        }
        finish(undefined);
      };
      active.requests.set(id, finish);
      signal?.addEventListener('abort', abort, { once: true });
      try {
        active.worker.postMessage(
          options === undefined
            ? { kind: 'decode', id, blob, times }
            : { kind: 'decode', id, blob, times, options },
        );
      } catch {
        active.stop();
      }
    });
    if (signal?.aborted || owner?.aborted) return new Map();
    if (result !== undefined) return result;
  }
  const lifetime =
    signal !== undefined && owner !== undefined
      ? AbortSignal.any([signal, owner])
      : (signal ?? owner);
  return decodeFilmstripFrames(blob, times, lifetime, options);
}

export interface TimelineFilmstripBatchClientOptions {
  readonly owner: AbortSignal;
  readonly maxCacheBytes?: number;
  readonly maxConcurrent?: number;
  readonly onResourceClosed?: (key: string) => void;
}

export interface TimelineFilmstripBatchClient {
  readonly scheduler: VisibleFilmstripBatchScheduler;
  requestVisibleBatch(params: {
    readonly consumerId: string;
    readonly blob: Blob;
    readonly visibleIdentities: readonly FilmstripCacheIdentity[];
    readonly overscanIdentities?: readonly FilmstripCacheIdentity[];
    readonly signal?: AbortSignal;
  }): Promise<ReadonlyMap<number, string>>;
  retireConsumer(consumerId: string): void;
  invalidateSource(sourceId: string): number;
  onUndoOrSameIdRestore(): number;
  close(): void;
}

const DEFAULT_FILMSTRIP_CACHE_BYTES = 16 * 1024 * 1024;

/**
 * Owner-scoped visible-first filmstrip batch client (`5B-03`).
 * Adapts the shared filmstrip worker/decoder to visible-first bounded batches,
 * shared in-flight request deduplication, independent consumer retirement,
 * LRU bitmap resource cleanup, and generation-safe Undo/same-ID/project-close disposal.
 */
export function createTimelineFilmstripBatchClient(
  options: TimelineFilmstripBatchClientOptions,
): TimelineFilmstripBatchClient {
  const blobsByKey = new Map<string, Blob>();
  const scheduler = new VisibleFilmstripBatchScheduler({
    maxCacheBytes: options.maxCacheBytes ?? DEFAULT_FILMSTRIP_CACHE_BYTES,
    maxConcurrent: options.maxConcurrent ?? 2,
    decode: async (identity, signal) => {
      const key = filmstripCacheKey(identity);
      const blob = blobsByKey.get(key);
      if (blob === undefined || signal.aborted || options.owner.aborted) return undefined;
      const decodeOptions: FilmstripDecodeOptions = {
        widthPx: identity.widthPx,
        heightPx: identity.heightPx,
        dpr: identity.dpr,
        ...(identity.crop === undefined ? {} : { crop: identity.crop }),
      };
      const frames = await decodeTimelineFilmstripFrames(
        blob,
        [identity.ptsUs],
        signal,
        options.owner,
        decodeOptions,
      );
      const dataUrl = frames.get(identity.ptsUs);
      if (dataUrl === undefined) return undefined;
      let closed = false;
      const estimatedBytes = Math.max(
        1,
        Math.round(identity.widthPx * identity.dpr * identity.heightPx * identity.dpr * 4),
      );
      return {
        byteLength: Math.max(dataUrl.length, estimatedBytes),
        dataUrl,
        close() {
          if (closed) return;
          closed = true;
          blobsByKey.delete(key);
          options.onResourceClosed?.(key);
        },
      };
    },
  });

  const closeAll = () => {
    blobsByKey.clear();
    scheduler.close();
  };
  if (options.owner.aborted) {
    closeAll();
  } else {
    options.owner.addEventListener('abort', closeAll, { once: true });
  }

  return {
    scheduler,
    async requestVisibleBatch({
      consumerId,
      blob,
      visibleIdentities,
      overscanIdentities = [],
      signal,
    }) {
      const items: { identity: FilmstripCacheIdentity; priority: FilmstripTilePriority }[] = [];
      for (const identity of visibleIdentities) {
        blobsByKey.set(filmstripCacheKey(identity), blob);
        items.push({ identity, priority: 'visible' });
      }
      for (const identity of overscanIdentities) {
        blobsByKey.set(filmstripCacheKey(identity), blob);
        items.push({ identity, priority: 'overscan' });
      }
      const resources = await scheduler.requestBatch(consumerId, items, signal);
      const urls = new Map<number, string>();
      for (const [ptsUs, resource] of resources) {
        if (resource.dataUrl !== undefined) urls.set(ptsUs, resource.dataUrl);
      }
      return urls;
    },
    retireConsumer(consumerId) {
      scheduler.retireConsumer(consumerId);
    },
    invalidateSource(sourceId) {
      return scheduler.invalidateSource(sourceId);
    },
    onUndoOrSameIdRestore() {
      blobsByKey.clear();
      return scheduler.onUndoOrSameIdRestore();
    },
    close() {
      options.owner.removeEventListener('abort', closeAll);
      closeAll();
    },
  };
}
