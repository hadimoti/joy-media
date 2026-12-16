import { decodeFilmstripFrames } from './timeline-filmstrip-decoder.js';
import type { FilmstripResponse } from './timeline-filmstrip.worker.js';
export {
  VisibleFilmstripBatchScheduler,
  filmstripCacheKey,
  type FilmstripBatchRequest,
  type FilmstripBitmapResource,
  type FilmstripCacheIdentity,
  type FilmstripDecodeFn,
  type FilmstripTileCrop,
  type FilmstripTilePriority,
} from './timeline-filmstrip-scheduler.js';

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
    typeof Worker !== 'function' || typeof OffscreenCanvas !== 'function'
  ) return undefined;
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
        active.worker.postMessage({ kind: 'decode', id, blob, times });
      } catch {
        active.stop();
      }
    });
    if (signal?.aborted || owner?.aborted) return new Map();
    if (result !== undefined) return result;
  }
  const lifetime =
    signal !== undefined && owner !== undefined ? AbortSignal.any([signal, owner]) : signal ?? owner;
  return decodeFilmstripFrames(blob, times, lifetime);
}
