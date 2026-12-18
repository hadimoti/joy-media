import { revokeDetachedObjectUrl } from './media-object-url.js';

export type VideoPosterResult =
  | {
      readonly status: 'ready';
      readonly posterUrl: string;
      readonly width: number;
      readonly height: number;
      /** True when posterUrl was allocated via URL.createObjectURL and must be revoked on eviction. */
      readonly ownedObjectUrl?: boolean;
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
  /** Maximum cached poster URLs retained in memory (default 128). */
  readonly maxCacheEntries?: number;
  /** Maximum poster width in CSS pixels (default 240). */
  readonly maxWidth?: number;
  /** Maximum poster height in CSS pixels (default 135). */
  readonly maxHeight?: number;
  /** Per-video decode timeout in ms (default 5000). */
  readonly timeoutMs?: number;
  /** Injectable decoder hook for deterministic unit tests. */
  readonly decodePoster?: (
    url: string,
    signal: AbortSignal,
    limits: { readonly maxWidth: number; readonly maxHeight: number; readonly timeoutMs: number },
  ) => Promise<VideoPosterResult>;
  /** Injectable object URL revoker for deterministic leak/eviction tests. */
  readonly revokeObjectUrl?: (url: string) => void;
}

export interface VideoPosterExtractorStats {
  readonly activeCount: number;
  readonly peakActiveCount: number;
  readonly queuedCount: number;
  readonly cacheSize: number;
  readonly completedCount: number;
  readonly ownedObjectUrlCount: number;
}

export interface VideoPosterExtractor {
  requestPoster(url: string, signal?: AbortSignal): Promise<VideoPosterResult>;
  getCachedPoster(url: string): string | undefined;
  evict(url: string): void;
  clear(): void;
  stats(): VideoPosterExtractorStats;
}

interface IdleCallbackWindow {
  requestIdleCallback?: (
    cb: (deadline: { readonly didTimeout: boolean; timeRemaining(): number }) => void,
    options?: { readonly timeout?: number },
  ) => number;
  cancelIdleCallback?: (id: number) => void;
}

interface VideoFrameCallbackHost {
  requestVideoFrameCallback?: (cb: () => void) => number;
  cancelVideoFrameCallback?: (id: number) => void;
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

/**
 * Selects a non-zero poster timestamp so H.264/fade-in clips do not capture a pure black `t=0` frame.
 * - Attempt 0: `min(0.25s, duration * 0.1)` when `duration > 0.05s`, else `0`.
 * - Attempt 1 (retry when attempt 0 was nearly black): `min(1.0s, duration * 0.25)` when `duration > 0.5s`, else `0`.
 */
export function choosePosterSeekTimeSec(durationSec: number, attempt: 0 | 1 = 0): number {
  if (!Number.isFinite(durationSec) || durationSec <= 0.05) return 0;
  if (attempt === 1) {
    if (durationSec <= 0.5) return 0;
    return Number(Math.min(1.0, durationSec * 0.25).toFixed(3));
  }
  return Number(Math.min(0.25, durationSec * 0.1).toFixed(3));
}

/**
 * Fast bounded pixel-luminance check (<0.05ms, samples <=64 pixels) to detect pure-black
 * or unpresented `t=0` frames without rejecting moody dark footage.
 */
export function isPosterFrameNearlyBlack(rgba: Uint8ClampedArray): boolean {
  const pixelCount = Math.floor(rgba.length / 4);
  if (pixelCount <= 0) return true;
  const stride = Math.max(1, Math.floor(pixelCount / 64));
  let sampled = 0;
  let lumaSum = 0;
  let maxLuma = 0;
  for (let p = 0; p < pixelCount; p += stride) {
    const offset = p * 4;
    const r = rgba[offset] ?? 0;
    const g = rgba[offset + 1] ?? 0;
    const b = rgba[offset + 2] ?? 0;
    const luma = 0.2126 * r + 0.7152 * g + 0.0722 * b;
    lumaSum += luma;
    if (luma > maxLuma) maxLuma = luma;
    sampled += 1;
  }
  if (sampled === 0) return true;
  const meanLuma = lumaSum / sampled;
  return meanLuma < 8 && maxLuma < 18;
}

/**
 * Schedules a non-urgent poster step off the critical render path via `requestIdleCallback`
 * (with a bounded `setTimeout` fallback) and returns an idempotent cancel handle.
 */
export function scheduleIdlePosterStep(fn: () => void, timeoutMs = 140): () => void {
  let cancelled = false;
  const run = () => {
    if (cancelled) return;
    cancelled = true;
    fn();
  };
  const win = typeof window !== 'undefined' ? (window as unknown as IdleCallbackWindow) : undefined;
  if (win && typeof win.requestIdleCallback === 'function') {
    const idleId = win.requestIdleCallback(() => run(), { timeout: timeoutMs });
    return () => {
      if (cancelled) return;
      cancelled = true;
      if (typeof win.cancelIdleCallback === 'function') {
        try {
          win.cancelIdleCallback(idleId);
        } catch {
          // Ignore invalid handle errors during teardown.
        }
      }
    };
  }
  const timerId = setTimeout(run, Math.min(32, timeoutMs));
  return () => {
    if (cancelled) return;
    cancelled = true;
    clearTimeout(timerId);
  };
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

function yieldMacrotask(signal: AbortSignal): Promise<boolean> {
  if (signal.aborted) return Promise.resolve(false);
  return new Promise<boolean>((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve(false);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve(!signal.aborted);
    }, 0);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

function waitForPresentedVideoFrame(
  video: HTMLVideoElement,
  signal: AbortSignal,
): Promise<boolean> {
  if (signal.aborted) return Promise.resolve(false);
  const rvfcVideo = video as unknown as VideoFrameCallbackHost;
  const requestFrame = rvfcVideo.requestVideoFrameCallback;
  const cancelFrame = rvfcVideo.cancelVideoFrameCallback;
  if (typeof requestFrame === 'function') {
    return new Promise<boolean>((resolve) => {
      let done = false;
      let frameId: number | undefined;
      const finish = (ok: boolean) => {
        if (done) return;
        done = true;
        clearTimeout(safetyTimer);
        signal.removeEventListener('abort', onAbort);
        if (frameId !== undefined && typeof cancelFrame === 'function') {
          try {
            cancelFrame.call(video, frameId);
          } catch {
            // Ignore already-fired callback handle.
          }
        }
        resolve(ok);
      };
      const onAbort = () => finish(false);
      // Bounded fallback: paused seeks sometimes do not fire rVFC in headless/backgrounded tabs.
      const safetyTimer = setTimeout(() => finish(!signal.aborted), 180);
      signal.addEventListener('abort', onAbort, { once: true });
      try {
        frameId = requestFrame.call(video, () => finish(!signal.aborted));
      } catch {
        finish(!signal.aborted);
      }
    });
  }
  return yieldMacrotask(signal);
}

function waitForVideoEvent(
  video: HTMLVideoElement,
  eventName: 'loadedmetadata' | 'loadeddata' | 'seeked',
  signal: AbortSignal,
  timeoutMs: number,
): Promise<'ok' | 'error' | 'aborted' | 'timeout'> {
  if (signal.aborted) return Promise.resolve('aborted');
  return new Promise((resolve) => {
    let settled = false;
    const finish = (outcome: 'ok' | 'error' | 'aborted' | 'timeout') => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      video.removeEventListener(eventName, onTarget);
      video.removeEventListener('error', onError);
      signal.removeEventListener('abort', onAbort);
      resolve(outcome);
    };
    const onTarget = () => finish('ok');
    const onError = () => finish('error');
    const onAbort = () => finish('aborted');
    const timer = setTimeout(() => finish('timeout'), timeoutMs);
    video.addEventListener(eventName, onTarget, { once: true });
    video.addEventListener('error', onError, { once: true });
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

async function rasterizeVideoFrame(
  video: HTMLVideoElement,
  ctx: CanvasRenderingContext2D,
  width: number,
  height: number,
  signal: AbortSignal,
): Promise<boolean> {
  if (signal.aborted) return false;
  if (typeof createImageBitmap === 'function') {
    try {
      const bitmap = await createImageBitmap(video, {
        resizeWidth: width,
        resizeHeight: height,
        resizeQuality: 'medium',
      });
      try {
        if (signal.aborted) return false;
        ctx.clearRect(0, 0, width, height);
        ctx.drawImage(bitmap, 0, 0, width, height);
        return true;
      } finally {
        bitmap.close();
      }
    } catch {
      // Fallback to direct 2D canvas draw when createImageBitmap rejects on a given surface.
    }
  }
  if (signal.aborted) return false;
  ctx.clearRect(0, 0, width, height);
  ctx.drawImage(video, 0, 0, width, height);
  return true;
}

function encodeCanvasPosterAsync(
  canvas: HTMLCanvasElement,
  signal: AbortSignal,
): Promise<{ readonly posterUrl: string; readonly ownedObjectUrl: boolean } | null> {
  if (signal.aborted) return Promise.resolve(null);
  if (
    typeof canvas.toBlob === 'function' &&
    typeof URL !== 'undefined' &&
    typeof URL.createObjectURL === 'function'
  ) {
    return new Promise((resolve) => {
      try {
        canvas.toBlob(
          (blob) => {
            if (!blob || signal.aborted) {
              resolve(null);
              return;
            }
            try {
              const objectUrl = URL.createObjectURL(blob);
              resolve({ posterUrl: objectUrl, ownedObjectUrl: true });
            } catch {
              resolve(null);
            }
          },
          'image/jpeg',
          0.78,
        );
      } catch {
        resolve(null);
      }
    });
  }
  try {
    return Promise.resolve({
      posterUrl: canvas.toDataURL('image/jpeg', 0.78),
      ownedObjectUrl: false,
    });
  } catch {
    return Promise.resolve(null);
  }
}

async function teardownVideoInSeparateTask(video: HTMLVideoElement): Promise<void> {
  await new Promise<void>((resolve) => {
    setTimeout(() => {
      try {
        video.pause();
        video.removeAttribute('src');
        video.load();
      } catch {
        // Ignore teardown errors on detached elements.
      }
      resolve();
    }, 0);
  });
}

async function defaultDecodeVideoPoster(
  url: string,
  signal: AbortSignal,
  limits: { readonly maxWidth: number; readonly maxHeight: number; readonly timeoutMs: number },
): Promise<VideoPosterResult> {
  if (signal.aborted) return { status: 'aborted' };
  if (typeof document === 'undefined') {
    return { status: 'error', reason: 'Document unavailable for poster decode' };
  }

  // Defer decode off cold-open initial paint so renderer main thread stays < 150ms (0A-04).
  const idleOk = await new Promise<boolean>((resolve) => {
    const cancelIdle = scheduleIdlePosterStep(() => {
      signal.removeEventListener('abort', onAbort);
      resolve(!signal.aborted);
    }, 140);
    const onAbort = () => {
      cancelIdle();
      resolve(false);
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
  if (!idleOk || signal.aborted) return { status: 'aborted' };

  const video = document.createElement('video');
  video.muted = true;
  video.playsInline = true;
  video.preload = 'auto';
  // Required for cross-scheme/custom-protocol URLs (e.g. joy-asset://) so drawing
  // a decoded frame to canvas does not taint the canvas and reject toBlob/toDataURL.
  if (!/^(?:blob|data):/i.test(url)) {
    video.crossOrigin = 'anonymous';
  }

  try {
    const metadataPromise = waitForVideoEvent(video, 'loadedmetadata', signal, limits.timeoutMs);
    video.src = url;
    try {
      video.load();
    } catch {
      // Some environments begin loading on src assignment alone.
    }

    const metaOutcome = await metadataPromise;
    if (metaOutcome === 'aborted' || signal.aborted) return { status: 'aborted' };
    if (metaOutcome !== 'ok') {
      return {
        status: 'error',
        reason:
          metaOutcome === 'timeout' ? 'Poster metadata timed out' : 'Video metadata load failed',
      };
    }

    const firstSeekSec = choosePosterSeekTimeSec(video.duration, 0);
    if (firstSeekSec > 0) {
      const seekPromise = waitForVideoEvent(
        video,
        'seeked',
        signal,
        Math.min(2500, limits.timeoutMs),
      );
      try {
        video.currentTime = firstSeekSec;
      } catch {
        // If seeking fails before data arrives, fall through to loadeddata wait.
      }
      const seekOutcome = await seekPromise;
      if (seekOutcome === 'aborted' || signal.aborted) return { status: 'aborted' };
      if (seekOutcome === 'error') return { status: 'error', reason: 'Video seek failed' };
      if (seekOutcome === 'timeout' && video.readyState < 2) {
        const dataOutcome = await waitForVideoEvent(
          video,
          'loadeddata',
          signal,
          Math.min(2000, limits.timeoutMs),
        );
        if (dataOutcome === 'aborted' || signal.aborted) return { status: 'aborted' };
        if (dataOutcome !== 'ok' && video.readyState < 2) {
          return {
            status: 'error',
            reason:
              dataOutcome === 'timeout' ? 'Poster frame timed out' : 'Video frame load failed',
          };
        }
      }
    } else if (video.readyState < 2) {
      const dataOutcome = await waitForVideoEvent(
        video,
        'loadeddata',
        signal,
        Math.min(2500, limits.timeoutMs),
      );
      if (dataOutcome === 'aborted' || signal.aborted) return { status: 'aborted' };
      if (dataOutcome !== 'ok') {
        return {
          status: 'error',
          reason: dataOutcome === 'timeout' ? 'Poster frame timed out' : 'Video frame load failed',
        };
      }
    }

    if (!(await waitForPresentedVideoFrame(video, signal))) return { status: 'aborted' };
    if (!(await yieldMacrotask(signal))) return { status: 'aborted' };

    const dims = fitDimensions(
      video.videoWidth,
      video.videoHeight,
      limits.maxWidth,
      limits.maxHeight,
    );
    const canvas = document.createElement('canvas');
    canvas.width = dims.width;
    canvas.height = dims.height;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    if (!ctx) {
      return { status: 'error', reason: 'Canvas 2D context unavailable' };
    }

    const drewFirst = await rasterizeVideoFrame(video, ctx, dims.width, dims.height, signal);
    if (!drewFirst || signal.aborted) return { status: 'aborted' };

    // If the initial poster frame is pure black (fade-from-black), sample once further in.
    let needsRetry = false;
    try {
      const imageData = ctx.getImageData(0, 0, dims.width, dims.height);
      needsRetry = isPosterFrameNearlyBlack(imageData.data);
    } catch {
      needsRetry = false;
    }

    const retrySeekSec = choosePosterSeekTimeSec(video.duration, 1);
    if (needsRetry && retrySeekSec > firstSeekSec + 0.05) {
      const retryPromise = waitForVideoEvent(
        video,
        'seeked',
        signal,
        Math.min(2000, limits.timeoutMs),
      );
      try {
        video.currentTime = retrySeekSec;
      } catch {
        // Keep first frame if retry seek is rejected.
      }
      const retryOutcome = await retryPromise;
      if (retryOutcome === 'aborted' || signal.aborted) return { status: 'aborted' };
      if (retryOutcome === 'ok') {
        if (!(await waitForPresentedVideoFrame(video, signal))) return { status: 'aborted' };
        await rasterizeVideoFrame(video, ctx, dims.width, dims.height, signal);
      }
    }

    if (!(await yieldMacrotask(signal))) return { status: 'aborted' };
    const encoded = await encodeCanvasPosterAsync(canvas, signal);
    if (signal.aborted) {
      if (encoded?.ownedObjectUrl) {
        try {
          revokeDetachedObjectUrl(encoded.posterUrl);
        } catch {
          // Ignore revoke errors.
        }
      }
      return { status: 'aborted' };
    }
    if (!encoded) {
      return { status: 'error', reason: 'Poster encode failed' };
    }

    return {
      status: 'ready',
      posterUrl: encoded.posterUrl,
      width: dims.width,
      height: dims.height,
      ownedObjectUrl: encoded.ownedObjectUrl,
    };
  } catch (error) {
    return {
      status: 'error',
      reason: error instanceof Error ? error.message : 'Poster draw failed',
    };
  } finally {
    // Release the hardware video pipeline in a separate macrotask BEFORE returning control
    // so teardown never stacks onto the encode task AND completes before the next queued slot starts.
    await teardownVideoInSeparateTask(video);
  }
}

interface PendingJob {
  readonly url: string;
  readonly controller: AbortController;
  readonly waiters: Set<{
    readonly signal?: AbortSignal;
    readonly resolve: (result: VideoPosterResult) => void;
    onAbort?: () => void;
  }>;
  started: boolean;
}

interface CacheEntry {
  readonly posterUrl: string;
  readonly width: number;
  readonly height: number;
  readonly ownedObjectUrl: boolean;
}

/**
 * Serialized single-slot video poster extractor for Media Library cards (`0A-04`).
 *
 * - Serializes offscreen `<video>` poster decodes (`maxConcurrent = 1`) so hardware decoders stay <= 2.
 * - Defers decode via `requestIdleCallback`, seeks past black `t=0` frames, and uses async
 *   `createImageBitmap` + `canvas.toBlob` -> `URL.createObjectURL` so renderer tasks stay < 150ms.
 * - Strictly revokes owned object URLs on LRU eviction, `evict()`, and `clear()` (zero memory leak).
 */
export function createSerializedVideoPosterExtractor(
  options: VideoPosterExtractorOptions = {},
): VideoPosterExtractor {
  const maxConcurrent = Math.max(1, Math.floor(options.maxConcurrent ?? 1));
  const maxCacheEntries = Math.max(1, Math.floor(options.maxCacheEntries ?? 128));
  const limits = {
    maxWidth: options.maxWidth ?? 240,
    maxHeight: options.maxHeight ?? 135,
    timeoutMs: options.timeoutMs ?? 5000,
  };
  const decodePoster = options.decodePoster ?? defaultDecodeVideoPoster;
  const revokeObjectUrl =
    options.revokeObjectUrl ??
    ((objectUrl: string) => {
      try {
        revokeDetachedObjectUrl(objectUrl);
      } catch {
        // Ignore revoke errors during teardown.
      }
    });

  const cache = new Map<string, CacheEntry>();
  const ownedObjectUrls = new Set<string>();
  const jobsByUrl = new Map<string, PendingJob>();
  const queue: PendingJob[] = [];

  let activeCount = 0;
  let peakActiveCount = 0;
  let completedCount = 0;

  const revokeIfOwned = (entry: CacheEntry | undefined) => {
    if (!entry || !entry.ownedObjectUrl) return;
    if (ownedObjectUrls.delete(entry.posterUrl)) {
      revokeObjectUrl(entry.posterUrl);
    }
  };

  const touchCache = (url: string, entry: CacheEntry) => {
    const existing = cache.get(url);
    if (existing && existing.posterUrl !== entry.posterUrl) {
      revokeIfOwned(existing);
    }
    cache.delete(url);
    cache.set(url, entry);
    if (entry.ownedObjectUrl) {
      ownedObjectUrls.add(entry.posterUrl);
    }
    while (cache.size > maxCacheEntries) {
      const oldestKey = cache.keys().next().value;
      if (oldestKey === undefined) break;
      const oldest = cache.get(oldestKey);
      cache.delete(oldestKey);
      revokeIfOwned(oldest);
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
        .catch((error): VideoPosterResult => ({
          status: 'error',
          reason: error instanceof Error ? error.message : String(error),
        }))
        .then((result) => {
          activeCount = Math.max(0, activeCount - 1);
          completedCount += 1;
          if (result.status === 'ready') {
            touchCache(next.url, {
              posterUrl: result.posterUrl,
              width: result.width,
              height: result.height,
              ownedObjectUrl: result.ownedObjectUrl === true,
            });
          }
          settleJob(next, result);
          // Yield a macrotask boundary so Chromium's kWebMediaPlayerDestroyed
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
          ownedObjectUrl: cached.ownedObjectUrl,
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
      const existing = cache.get(url);
      cache.delete(url);
      revokeIfOwned(existing);
    },

    clear(): void {
      for (const entry of cache.values()) {
        revokeIfOwned(entry);
      }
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
        ownedObjectUrlCount: ownedObjectUrls.size,
      };
    },
  };
}

export const sharedVideoPosterExtractor = createSerializedVideoPosterExtractor({
  maxConcurrent: 1,
  maxCacheEntries: 128,
});
