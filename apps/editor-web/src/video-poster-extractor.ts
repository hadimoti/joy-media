export type VideoPosterResult =
  | {
      readonly status: 'ready';
      readonly posterUrl: string;
      readonly width: number;
      readonly height: number;
    }
  | {
      readonly status: 'error';
      readonly reason: string;
    }
  | {
      readonly status: 'aborted';
    };

export interface VideoPosterExtractorOptions {
  /** Maximum concurrent video elements decoding posters (default 1 to stay within the 2-decoder budget alongside Monitor). */
  readonly maxConcurrent?: number;
  /** Maximum cached poster data URLs retained in memory (default 128). */
  readonly maxCacheEntries?: number;
  /** Maximum poster width in CSS pixels (default 320). */
  readonly maxWidth?: number;
  /** Maximum poster height in CSS pixels (default 180). */
  readonly maxHeight?: number;
  /** Per-video decode timeout in ms (default 4000). */
  readonly timeoutMs?: number;
  /** Injectable decoder hook for deterministic unit tests. */
  readonly decodePoster?: (
    url: string,
    signal: AbortSignal,
    limits: { readonly maxWidth: number; readonly maxHeight: number; readonly timeoutMs: number },
  ) => Promise<VideoPosterResult>;
}

export interface VideoPosterExtractorStats {
  readonly activeCount: number;
  readonly peakActiveCount: number;
  readonly queuedCount: number;
  readonly cacheSize: number;
  readonly completedCount: number;
}

export interface VideoPosterExtractor {
  requestPoster(url: string, signal?: AbortSignal): Promise<VideoPosterResult>;
  getCachedPoster(url: string): string | undefined;
  evict(url: string): void;
  clear(): void;
  stats(): VideoPosterExtractorStats;
}

/**
 * Returns true in real browser/Chromium runtimes capable of rasterizing a video frame
 * onto a 2D canvas, and false in headless jsdom environments without 2D canvas support.
 */
export function canExtractVideoPosterInEnvironment(): boolean {
  if (typeof document === 'undefined' || typeof HTMLCanvasElement === 'undefined') return false;
  if (typeof navigator !== 'undefined' && /jsdom/iu.test(navigator.userAgent)) return false;
  try {
    const canvas = document.createElement('canvas');
    return typeof canvas.getContext === 'function' && canvas.getContext('2d') !== null;
  } catch {
    return false;
  }
}

function fitDimensions(
  naturalWidth: number,
  naturalHeight: number,
  maxWidth: number,
  maxHeight: number,
): { readonly width: number; readonly height: number } {
  const safeW = Number.isFinite(naturalWidth) && naturalWidth > 0 ? naturalWidth : maxWidth;
  const safeH = Number.isFinite(naturalHeight) && naturalHeight > 0 ? naturalHeight : maxHeight;
  const scale = Math.min(1, maxWidth / safeW, maxHeight / safeH);
  return {
    width: Math.max(1, Math.round(safeW * scale)),
    height: Math.max(1, Math.round(safeH * scale)),
  };
}

function defaultDecodeVideoPoster(
  url: string,
  signal: AbortSignal,
  limits: { readonly maxWidth: number; readonly maxHeight: number; readonly timeoutMs: number },
): Promise<VideoPosterResult> {
  if (signal.aborted) return Promise.resolve({ status: 'aborted' });
  if (typeof document === 'undefined') {
    return Promise.resolve({ status: 'error', reason: 'Document unavailable for poster decode' });
  }

  return new Promise<VideoPosterResult>((resolve) => {
    const video = document.createElement('video');
    video.muted = true;
    video.playsInline = true;
    video.preload = 'metadata';

    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const releaseVideo = () => {
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
      video.removeEventListener('loadeddata', onLoadedData);
      video.removeEventListener('error', onError);
      signal.removeEventListener('abort', onAbort);
      try {
        video.pause();
        video.removeAttribute('src');
        video.load();
      } catch {
        // Ignore teardown errors on detached elements.
      }
    };

    const finish = (result: VideoPosterResult) => {
      if (settled) return;
      settled = true;
      releaseVideo();
      resolve(result);
    };

    const onLoadedData = () => {
      try {
        const dims = fitDimensions(
          video.videoWidth,
          video.videoHeight,
          limits.maxWidth,
          limits.maxHeight,
        );
        const canvas = document.createElement('canvas');
        canvas.width = dims.width;
        canvas.height = dims.height;
        const ctx = canvas.getContext('2d');
        if (!ctx) {
          finish({ status: 'error', reason: 'Canvas 2D context unavailable' });
          return;
        }
        ctx.drawImage(video, 0, 0, dims.width, dims.height);
        const posterUrl = canvas.toDataURL('image/jpeg', 0.82);
        finish({
          status: 'ready',
          posterUrl,
          width: dims.width,
          height: dims.height,
        });
      } catch (error) {
        finish({
          status: 'error',
          reason: error instanceof Error ? error.message : 'Poster draw failed',
        });
      }
    };

    const onError = () => {
      finish({ status: 'error', reason: 'Video metadata/frame load failed' });
    };

    const onAbort = () => {
      finish({ status: 'aborted' });
    };

    video.addEventListener('loadeddata', onLoadedData, { once: true });
    video.addEventListener('error', onError, { once: true });
    signal.addEventListener('abort', onAbort, { once: true });

    timer = setTimeout(() => {
      finish({ status: 'error', reason: 'Poster decode timed out' });
    }, limits.timeoutMs);

    video.src = url;
    try {
      video.load();
    } catch {
      // Some environments begin loading on src assignment alone.
    }
  });
}

interface PendingJob {
  readonly url: string;
  readonly controller: AbortController;
  readonly waiters: Set<{
    readonly signal?: AbortSignal;
    readonly resolve: (result: VideoPosterResult) => void;
    readonly onAbort?: () => void;
  }>;
  started: boolean;
}

/**
 * Serialized single-slot video poster extractor for Media Library cards (`0A-04`).
 *
 * Ensures Media Library cards never spawn N simultaneous hardware `<video>` decoders
 * alongside the Program Monitor (`peakConcurrentDecoders <= 2`), immediately tears down
 * each offscreen `<video>` element after capturing a bounded thumbnail poster, and
 * caches posters in an LRU map for instant re-renders.
 */
export function createSerializedVideoPosterExtractor(
  options: VideoPosterExtractorOptions = {},
): VideoPosterExtractor {
  const maxConcurrent = Math.max(1, Math.floor(options.maxConcurrent ?? 1));
  const maxCacheEntries = Math.max(1, Math.floor(options.maxCacheEntries ?? 128));
  const limits = {
    maxWidth: options.maxWidth ?? 320,
    maxHeight: options.maxHeight ?? 180,
    timeoutMs: options.timeoutMs ?? 4000,
  };
  const decodePoster = options.decodePoster ?? defaultDecodeVideoPoster;

  const cache = new Map<string, { readonly posterUrl: string; readonly width: number; readonly height: number }>();
  const jobsByUrl = new Map<string, PendingJob>();
  const queue: PendingJob[] = [];

  let activeCount = 0;
  let peakActiveCount = 0;
  let completedCount = 0;

  const touchCache = (
    url: string,
    entry: { readonly posterUrl: string; readonly width: number; readonly height: number },
  ) => {
    cache.delete(url);
    cache.set(url, entry);
    while (cache.size > maxCacheEntries) {
      const oldestKey = cache.keys().next().value;
      if (oldestKey !== undefined) cache.delete(oldestKey);
    }
  };

  const settleJob = (job: PendingJob, result: VideoPosterResult) => {
    jobsByUrl.delete(job.url);
    for (const waiter of [...job.waiters]) {
      if (waiter.onAbort && waiter.signal) {
        waiter.signal.removeEventListener('abort', waiter.onAbort);
      }
      waiter.resolve(result);
    }
    job.waiters.clear();
  };

  const pump = () => {
    while (activeCount < maxConcurrent && queue.length > 0) {
      const next = queue.shift()!;
      if (next.waiters.size === 0 || next.controller.signal.aborted) {
        jobsByUrl.delete(next.url);
        continue;
      }
      next.started = true;
      activeCount += 1;
      peakActiveCount = Math.max(peakActiveCount, activeCount);

      void Promise.resolve()
        .then((): Promise<VideoPosterResult> | VideoPosterResult =>
          next.controller.signal.aborted
            ? { status: 'aborted' }
            : decodePoster(next.url, next.controller.signal, limits),
        )
        .catch(
          (error): VideoPosterResult => ({
            status: 'error',
            reason: error instanceof Error ? error.message : String(error),
          }),
        )
        .then((result) => {
          activeCount = Math.max(0, activeCount - 1);
          completedCount += 1;
          if (result.status === 'ready') {
            touchCache(next.url, {
              posterUrl: result.posterUrl,
              width: result.width,
              height: result.height,
            });
          }
          settleJob(next, result);
          // Yield a microtask/macrotask boundary so Chromium's kWebMediaPlayerDestroyed
          // settles before starting the next queued video poster slot.
          if (queue.length > 0) {
            setTimeout(pump, 0);
          }
        });
    }
  };

  return {
    getCachedPoster(url: string): string | undefined {
      const hit = cache.get(url);
      if (!hit) return undefined;
      touchCache(url, hit);
      return hit.posterUrl;
    },

    requestPoster(url: string, signal?: AbortSignal): Promise<VideoPosterResult> {
      if (signal?.aborted) return Promise.resolve({ status: 'aborted' });

      const cached = cache.get(url);
      if (cached !== undefined) {
        touchCache(url, cached);
        return Promise.resolve({
          status: 'ready',
          posterUrl: cached.posterUrl,
          width: cached.width,
          height: cached.height,
        });
      }

      return new Promise<VideoPosterResult>((resolve) => {
        let job = jobsByUrl.get(url);
        if (job === undefined) {
          job = {
            url,
            controller: new AbortController(),
            waiters: new Set(),
            started: false,
          };
          jobsByUrl.set(url, job);
          queue.push(job);
        }

        const activeJob = job;
        const waiter: {
          readonly signal?: AbortSignal;
          readonly resolve: (result: VideoPosterResult) => void;
          onAbort?: () => void;
        } = {
          ...(signal === undefined ? {} : { signal }),
          resolve,
        };

        if (signal !== undefined) {
          waiter.onAbort = () => {
            activeJob.waiters.delete(waiter);
            resolve({ status: 'aborted' });
            if (activeJob.waiters.size === 0) {
              activeJob.controller.abort();
              if (!activeJob.started) {
                const idx = queue.indexOf(activeJob);
                if (idx >= 0) queue.splice(idx, 1);
                jobsByUrl.delete(activeJob.url);
              }
            }
          };
          signal.addEventListener('abort', waiter.onAbort, { once: true });
        }

        activeJob.waiters.add(waiter);
        pump();
      });
    },

    evict(url: string): void {
      cache.delete(url);
    },

    clear(): void {
      cache.clear();
      for (const job of queue.splice(0)) {
        job.controller.abort();
        settleJob(job, { status: 'aborted' });
      }
      for (const job of [...jobsByUrl.values()]) {
        job.controller.abort();
        settleJob(job, { status: 'aborted' });
      }
    },

    stats(): VideoPosterExtractorStats {
      return {
        activeCount,
        peakActiveCount,
        queuedCount: queue.length,
        cacheSize: cache.size,
        completedCount,
      };
    },
  };
}

export const sharedVideoPosterExtractor = createSerializedVideoPosterExtractor({
  maxConcurrent: 1,
  maxCacheEntries: 128,
});
