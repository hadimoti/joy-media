import { decodeFilmstripFrames } from './timeline-filmstrip-decoder.js';
import type { FilmstripResponse } from './timeline-filmstrip.worker.js';

let worker: Worker | undefined;
let workerUnavailable = false;
let sequence = 0;
const requests = new Map<number, (response: ReadonlyMap<number, string> | undefined) => void>();

function filmstripWorker(): Worker | undefined {
  if (
    workerUnavailable ||
    typeof window === 'undefined' ||
    window.joyDesktop === undefined ||
    typeof Worker !== 'function' ||
    typeof OffscreenCanvas !== 'function'
  )
    return undefined;
  if (worker !== undefined) return worker;

  try {
    worker = new Worker(new URL('./timeline-filmstrip.worker.ts', import.meta.url), {
      type: 'module',
    });
    worker.onmessage = ({ data }: MessageEvent<FilmstripResponse>) =>
      requests.get(data.id)?.(data.frames);
    worker.onerror = failWorker;
    worker.onmessageerror = failWorker;
  } catch {
    workerUnavailable = true;
  }
  return worker;
}

function failWorker(): void {
  workerUnavailable = true;
  worker?.terminate();
  worker = undefined;
  for (const resolve of requests.values()) resolve(undefined);
}

/** Thumbnail work is independent of playback and releases the decoder when its asset is invalidated. */
export async function decodeTimelineFilmstripFrames(
  blob: Blob,
  times: readonly number[],
  signal?: AbortSignal,
): Promise<ReadonlyMap<number, string>> {
  if (signal?.aborted || times.length === 0 || typeof document === 'undefined') return new Map();
  const active = filmstripWorker();
  if (active !== undefined) {
    const result = await new Promise<ReadonlyMap<number, string> | undefined>((resolve) => {
      const id = ++sequence;
      const finish = (frames: ReadonlyMap<number, string> | undefined) => {
        signal?.removeEventListener('abort', abort);
        requests.delete(id);
        if (worker === active && requests.size === 0) {
          worker = undefined;
          active.terminate();
        }
        resolve(frames);
      };
      const abort = () => {
        active.postMessage({ kind: 'cancel', id });
        finish(undefined);
      };
      requests.set(id, finish);
      signal?.addEventListener('abort', abort, { once: true });
      try {
        active.postMessage({ kind: 'decode', id, blob, times });
      } catch {
        failWorker();
      }
    });
    if (signal?.aborted) return new Map();
    if (result !== undefined) return result;
  }
  return decodeFilmstripFrames(blob, times, signal);
}
