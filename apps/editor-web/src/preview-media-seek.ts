/**
 * Seek preview media and resolve only when the browser has a frame for the
 * requested time. Assigning currentTime updates synchronously while decoding
 * continues asynchronously, so an equal timestamp is not ready while the
 * element still reports `seeking`.
 */
export function seekPreviewMedia(video: HTMLVideoElement, timeUs: number): Promise<void> {
  const seconds = timeUs / 1_000_000;
  const alreadyAtTarget = Math.abs(video.currentTime - seconds) < 0.001;
  if (alreadyAtTarget && !video.seeking) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const cleanup = () => {
      video.removeEventListener('seeked', onSeeked);
      video.removeEventListener('error', onError);
    };
    const onSeeked = () => {
      cleanup();
      resolve();
    };
    const onError = () => {
      cleanup();
      reject(new Error(`Unable to seek preview media to ${seconds}s`));
    };
    video.addEventListener('seeked', onSeeked, { once: true });
    video.addEventListener('error', onError, { once: true });
    if (!alreadyAtTarget) video.currentTime = seconds;
  });
}

export const PREVIEW_MEDIA_FRAME_TIMEOUT_MS = 10_000;

export interface PreviewMediaFrameOptions {
  readonly signal?: AbortSignal;
  readonly sourceUrl: string;
  readonly expectedTimeSeconds: number;
  readonly timeoutMs?: number;
}

interface ColdPreviewPresentation {
  readonly sourceUrl: string;
  presented: boolean;
  readonly isStopped: () => boolean;
  readonly listeners: Set<() => void>;
  readonly stop: () => void;
}

const coldPresentations = new WeakMap<HTMLVideoElement, ColdPreviewPresentation>();

export function forgetPreviewMediaPresentation(video: HTMLVideoElement): void {
  coldPresentations.get(video)?.stop();
  coldPresentations.delete(video);
}

function observeColdPreviewPresentation(
  video: HTMLVideoElement,
  sourceUrl: string,
): ColdPreviewPresentation | undefined {
  const existing = coldPresentations.get(video);
  const sameLoad = existing?.sourceUrl === sourceUrl;
  if (sameLoad && (existing.presented || !existing.isStopped())) return existing;
  if (existing !== undefined) forgetPreviewMediaPresentation(video);
  if (
    typeof video.requestVideoFrameCallback !== 'function' ||
    typeof video.cancelVideoFrameCallback !== 'function' ||
    (!sameLoad && video.readyState >= 2 && video.currentSrc === sourceUrl)
  ) {
    return undefined;
  }

  // Chromium can report HAVE_ENOUGH_DATA before the first frame is drawable.
  // Observe the load itself, so a new seek can replace its waiter without
  // missing the one callback a newly loaded paused source may produce.
  let callback: number | undefined;
  let stopped = false;
  const stop = () => {
    stopped = true;
    clearTimeout(timeout);
    if (callback !== undefined) video.cancelVideoFrameCallback(callback);
    callback = undefined;
    video.removeEventListener('error', stop);
  };
  const presentation: ColdPreviewPresentation = {
    sourceUrl,
    presented: false,
    isStopped: () => stopped,
    listeners: new Set(),
    stop,
  };
  const onFrame = () => {
    if (stopped) return;
    callback = undefined;
    if (video.src !== sourceUrl) {
      forgetPreviewMediaPresentation(video);
    } else if (video.currentSrc === sourceUrl) {
      // A paused seek can present its only frame before seeked/loadeddata.
      // Remember presentation now. hasExpectedFrame still gates capture.
      presentation.presented = true;
      stop();
      for (const listener of presentation.listeners) listener();
    } else {
      callback = video.requestVideoFrameCallback(onFrame);
    }
  };
  const timeout = setTimeout(stop, PREVIEW_MEDIA_FRAME_TIMEOUT_MS);
  coldPresentations.set(video, presentation);
  video.addEventListener('error', stop, { once: true });
  callback = video.requestVideoFrameCallback(onFrame);
  return presentation;
}

/** Apply the target when metadata is ready, then wait boundedly for a drawable frame. */
export function seekAndWaitForPreviewMediaFrame(
  video: HTMLVideoElement,
  options: PreviewMediaFrameOptions,
): Promise<void> {
  if (options.signal?.aborted || !hasExpectedSource(video, options)) {
    return Promise.reject(previewAbortError());
  }
  if (video.error !== null && video.error !== undefined) {
    return Promise.reject(new Error('Unable to load preview media'));
  }
  const presentation = observeColdPreviewPresentation(video, options.sourceUrl);
  const canCapture = () => presentation?.presented !== false && hasExpectedFrame(video, options);
  if (canCapture()) return Promise.resolve();

  return new Promise((resolve, reject) => {
    let settled = false;
    let targetApplied = false;
    const cleanup = () => {
      clearTimeout(timeout);
      presentation?.listeners.delete(onReady);
      video.removeEventListener('loadedmetadata', onReady);
      video.removeEventListener('loadeddata', onReady);
      video.removeEventListener('canplay', onReady);
      video.removeEventListener('seeked', onReady);
      video.removeEventListener('error', onError);
      options.signal?.removeEventListener('abort', onAbort);
    };
    const finish = (error?: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (error === undefined) resolve();
      else reject(error);
    };
    const onReady = () => {
      if (!hasExpectedSource(video, options)) {
        finish(previewAbortError());
        return;
      }
      if (!targetApplied && video.readyState >= 1) {
        if (Math.abs(video.currentTime - options.expectedTimeSeconds) < 0.001) {
          targetApplied = true;
        } else {
          try {
            video.currentTime = options.expectedTimeSeconds;
            targetApplied = true;
          } catch (reason) {
            finish(
              reason instanceof Error
                ? reason
                : new Error(`Unable to seek preview media to ${options.expectedTimeSeconds}s`),
            );
            return;
          }
        }
      }
      if (targetApplied && canCapture()) finish();
    };
    const onError = () => finish(new Error('Unable to load preview media'));
    const onAbort = () => finish(previewAbortError());
    const timeout = setTimeout(
      () => finish(new Error('Timed out waiting for preview media to decode a frame')),
      options.timeoutMs ?? PREVIEW_MEDIA_FRAME_TIMEOUT_MS,
    );
    video.addEventListener('loadedmetadata', onReady);
    video.addEventListener('loadeddata', onReady);
    video.addEventListener('canplay', onReady);
    video.addEventListener('seeked', onReady);
    video.addEventListener('error', onError);
    options.signal?.addEventListener('abort', onAbort, { once: true });
    presentation?.listeners.add(onReady);
    onReady();
  });
}

function hasExpectedFrame(video: HTMLVideoElement, options: PreviewMediaFrameOptions): boolean {
  return (
    video.readyState >= 2 &&
    video.videoWidth > 0 &&
    video.videoHeight > 0 &&
    !video.seeking &&
    Math.abs(video.currentTime - options.expectedTimeSeconds) < 0.001
  );
}

function hasExpectedSource(video: HTMLVideoElement, options: PreviewMediaFrameOptions): boolean {
  return video.src === options.sourceUrl;
}

function previewAbortError(): Error {
  const error = new Error('Preview media operation was replaced');
  error.name = 'AbortError';
  return error;
}
