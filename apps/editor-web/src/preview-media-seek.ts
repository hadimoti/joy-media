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

/** Apply the target when metadata is ready, then wait boundedly for a drawable frame. */
export function seekAndWaitForPreviewMediaFrame(
  video: HTMLVideoElement,
  options: PreviewMediaFrameOptions,
): Promise<void> {
  if (options.signal?.aborted || !hasExpectedSource(video, options)) {
    return Promise.reject(previewAbortError());
  }
  // Chromium can report HAVE_ENOUGH_DATA before the first frame is drawable.
  // A cold source already needs to wait, so let its frame presentation drive
  // capture. A warm source can reuse its current frame or await an ordinary seek.
  const needsPresentation =
    typeof video.requestVideoFrameCallback === 'function' &&
    (video.readyState < 2 || video.currentSrc !== options.sourceUrl);
  if (!needsPresentation && hasExpectedFrame(video, options)) return Promise.resolve();
  if (video.error !== null && video.error !== undefined) {
    return Promise.reject(new Error('Unable to load preview media'));
  }

  return new Promise((resolve, reject) => {
    let settled = false;
    let targetApplied = false;
    let presentationCallback: number | undefined;
    const cleanup = () => {
      clearTimeout(timeout);
      if (presentationCallback !== undefined) video.cancelVideoFrameCallback(presentationCallback);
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
      if (!needsPresentation && targetApplied && hasExpectedFrame(video, options)) finish();
    };
    const onFramePresented = () => {
      presentationCallback = undefined;
      if (settled) return;
      if (!hasExpectedSource(video, options)) {
        finish(previewAbortError());
      } else if (
        targetApplied &&
        video.currentSrc === options.sourceUrl &&
        hasExpectedFrame(video, options)
      ) {
        finish();
      } else {
        presentationCallback = video.requestVideoFrameCallback(onFramePresented);
      }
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
    if (needsPresentation) {
      presentationCallback = video.requestVideoFrameCallback(onFramePresented);
    }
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
