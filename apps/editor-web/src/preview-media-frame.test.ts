import { describe, expect, it } from 'vitest';
import {
  forgetPreviewMediaPresentation,
  seekAndWaitForPreviewMediaFrame,
} from './preview-media-seek.js';

class PreviewFrameVideo extends EventTarget {
  #currentTime = 0;
  readyState = 0;
  videoWidth = 0;
  videoHeight = 0;
  seeking = false;
  error: MediaError | null = null;
  src = 'blob:showcase';
  readonly listenerCounts = new Map<string, number>();

  get currentTime(): number {
    return this.#currentTime;
  }

  set currentTime(value: number) {
    this.#currentTime = value;
    this.seeking = true;
  }

  override addEventListener(
    type: string,
    listener: EventListenerOrEventListenerObject | null,
    options?: boolean | AddEventListenerOptions,
  ): void {
    this.listenerCounts.set(type, (this.listenerCounts.get(type) ?? 0) + 1);
    super.addEventListener(type, listener, options);
  }

  override removeEventListener(
    type: string,
    listener: EventListenerOrEventListenerObject | null,
    options?: boolean | EventListenerOptions,
  ): void {
    this.listenerCounts.set(type, Math.max(0, (this.listenerCounts.get(type) ?? 0) - 1));
    super.removeEventListener(type, listener, options);
  }

  publishDecodedFrame(time = this.currentTime): void {
    this.#currentTime = time;
    this.seeking = false;
    this.readyState = 2;
    this.videoWidth = 1920;
    this.videoHeight = 1080;
    this.dispatchEvent(new Event('loadeddata'));
  }

  publishMetadata(): void {
    this.readyState = 1;
    this.dispatchEvent(new Event('loadedmetadata'));
  }

  finishSeek(): void {
    this.seeking = false;
    this.dispatchEvent(new Event('seeked'));
  }
}

class PresentedPreviewFrameVideo extends PreviewFrameVideo {
  #nextFrameId = 0;
  readonly frames = new Map<number, () => void>();
  currentSrc = this.src;

  requestVideoFrameCallback(callback: () => void): number {
    const id = this.#nextFrameId++;
    this.frames.set(id, callback);
    return id;
  }

  cancelVideoFrameCallback(id: number): void {
    this.frames.delete(id);
  }

  presentFrame(): void {
    const callbacks = [...this.frames.values()];
    this.frames.clear();
    for (const callback of callbacks) callback();
  }
}

function options(video: PreviewFrameVideo, expectedTimeSeconds = 0) {
  return {
    sourceUrl: video.src,
    expectedTimeSeconds,
    timeoutMs: 50,
  };
}

describe('seekAndWaitForPreviewMediaFrame', () => {
  it('waits for a cold frame to reach Chromium before attempting the first paint', async () => {
    const video = new PresentedPreviewFrameVideo();
    let resolved = false;
    const pending = seekAndWaitForPreviewMediaFrame(
      video as unknown as HTMLVideoElement,
      options(video),
    ).then(() => {
      resolved = true;
    });

    video.publishDecodedFrame();
    await Promise.resolve();
    expect(resolved).toBe(false);
    expect(video.frames.size).toBe(1);

    video.presentFrame();
    await pending;
    expect(video.frames.size).toBe(0);
    expect(video.listenerCounts.get('loadeddata')).toBe(0);
  });

  it('waits until a cold frame is presented and the target seek completes in either order', async () => {
    const video = new PresentedPreviewFrameVideo();
    const pending = seekAndWaitForPreviewMediaFrame(
      video as unknown as HTMLVideoElement,
      options(video, 7.5),
    );

    video.publishMetadata();
    expect(video.currentTime).toBe(7.5);
    expect(video.frames.size).toBe(1);
    video.publishDecodedFrame(7.5);
    video.seeking = true;
    video.presentFrame();
    expect(video.listenerCounts.get('seeked')).toBe(1);
    video.finishSeek();
    await expect(pending).resolves.toBeUndefined();
  });

  it('accepts a cold presentation before seek and decoded data finish', async () => {
    const video = new PresentedPreviewFrameVideo();
    let resolved = false;
    const pending = seekAndWaitForPreviewMediaFrame(
      video as unknown as HTMLVideoElement,
      options(video, 7.5),
    ).then(() => {
      resolved = true;
    });
    video.publishMetadata();
    expect(video.readyState).toBe(1);
    expect(video.seeking).toBe(true);
    expect(video.currentSrc).toBe(video.src);
    video.presentFrame();
    await Promise.resolve();
    expect(resolved).toBe(false);
    video.finishSeek();
    video.publishDecodedFrame(7.5);
    await expect(pending).resolves.toBeUndefined();
    expect(video.frames.size).toBe(0);
    for (const count of video.listenerCounts.values()) expect(count).toBe(0);
  });

  it('keeps the same cold source observation across superseded waits', async () => {
    const video = new PresentedPreviewFrameVideo();
    const controller = new AbortController();
    const media = video as unknown as HTMLVideoElement;
    const pending = seekAndWaitForPreviewMediaFrame(media, {
      ...options(video),
      signal: controller.signal,
    });
    void pending.catch(() => undefined);
    expect(video.frames.size).toBe(1);
    video.publishDecodedFrame();
    controller.abort();

    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    expect(video.listenerCounts.get('loadeddata')).toBe(0);
    expect(video.frames.size).toBe(1);
    let resolved = false;
    const replacement = seekAndWaitForPreviewMediaFrame(media, options(video)).then(() => {
      resolved = true;
    });
    await Promise.resolve();
    expect(resolved).toBe(false);
    video.presentFrame();
    await replacement;
    expect(video.frames.size).toBe(0);
  });

  it('cancels the old source observation on release', async () => {
    const video = new PresentedPreviewFrameVideo();
    const media = video as unknown as HTMLVideoElement;
    const controller = new AbortController();
    const pending = seekAndWaitForPreviewMediaFrame(media, {
      ...options(video),
      signal: controller.signal,
    });
    void pending.catch(() => undefined);
    expect(video.frames.size).toBe(1);
    controller.abort();
    forgetPreviewMediaPresentation(media);
    expect(video.frames.size).toBe(0);
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
  });

  it('rearms a stopped observation if the same source is retried', async () => {
    const video = new PresentedPreviewFrameVideo();
    const media = video as unknown as HTMLVideoElement;
    const first = seekAndWaitForPreviewMediaFrame(media, options(video));
    video.dispatchEvent(new Event('error'));
    await expect(first).rejects.toThrow('Unable to load preview media');
    expect(video.frames.size).toBe(0);

    video.publishDecodedFrame();
    const second = seekAndWaitForPreviewMediaFrame(media, options(video));
    expect(video.frames.size).toBe(1);
    video.presentFrame();
    await expect(second).resolves.toBeUndefined();
  });

  it('keeps the immediate path for an already presented frame at the target', async () => {
    const video = new PresentedPreviewFrameVideo();
    video.publishDecodedFrame();

    await expect(
      seekAndWaitForPreviewMediaFrame(video as unknown as HTMLVideoElement, options(video)),
    ).resolves.toBeUndefined();
    expect(video.frames.size).toBe(0);
  });

  it('waits for the first decoded frame at time zero', async () => {
    const video = new PreviewFrameVideo();
    const pending = seekAndWaitForPreviewMediaFrame(
      video as unknown as HTMLVideoElement,
      options(video),
    );

    expect(video.listenerCounts.get('loadeddata')).toBe(1);
    video.publishMetadata();
    video.publishDecodedFrame(0);

    await expect(pending).resolves.toBeUndefined();
    expect(video.listenerCounts.get('loadeddata')).toBe(0);
    expect(video.listenerCounts.get('seeked')).toBe(0);
  });

  it('applies a nonzero target after metadata and waits for the decoded seeked frame', async () => {
    const video = new PreviewFrameVideo();
    const pending = seekAndWaitForPreviewMediaFrame(
      video as unknown as HTMLVideoElement,
      options(video, 7.5),
    );

    video.publishMetadata();
    expect(video.currentTime).toBe(7.5);
    expect(video.seeking).toBe(true);
    video.finishSeek();
    expect(video.listenerCounts.get('loadeddata')).toBe(1);
    video.publishDecodedFrame(7.5);

    await expect(pending).resolves.toBeUndefined();
    expect(video.listenerCounts.get('loadeddata')).toBe(0);
  });

  it('aborts a superseded wait and removes readiness listeners', async () => {
    const video = new PreviewFrameVideo();
    const controller = new AbortController();
    const pending = seekAndWaitForPreviewMediaFrame(video as unknown as HTMLVideoElement, {
      ...options(video),
      signal: controller.signal,
    });

    controller.abort();

    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    expect(video.listenerCounts.get('loadeddata')).toBe(0);
    expect(video.listenerCounts.get('loadedmetadata')).toBe(0);
    expect(video.listenerCounts.get('canplay')).toBe(0);
    expect(video.listenerCounts.get('seeked')).toBe(0);
    expect(video.listenerCounts.get('error')).toBe(0);
  });

  it('rejects media errors and bounded timeouts with listener cleanup', async () => {
    const errored = new PreviewFrameVideo();
    const errorPending = seekAndWaitForPreviewMediaFrame(
      errored as unknown as HTMLVideoElement,
      options(errored),
    );
    errored.dispatchEvent(new Event('error'));
    await expect(errorPending).rejects.toThrow(/Unable to load preview media/u);
    expect(errored.listenerCounts.get('loadeddata')).toBe(0);

    const timedOut = new PreviewFrameVideo();
    await expect(
      seekAndWaitForPreviewMediaFrame(timedOut as unknown as HTMLVideoElement, options(timedOut)),
    ).rejects.toThrow(/timed out/iu);
    expect(timedOut.listenerCounts.get('loadedmetadata')).toBe(0);
    expect(timedOut.listenerCounts.get('loadeddata')).toBe(0);
    expect(timedOut.listenerCounts.get('seeked')).toBe(0);
    expect(timedOut.listenerCounts.get('error')).toBe(0);
  });

  it('refuses a frame after its source changes', async () => {
    const video = new PreviewFrameVideo();
    const pending = seekAndWaitForPreviewMediaFrame(
      video as unknown as HTMLVideoElement,
      options(video),
    );
    video.src = 'blob:replacement';
    video.publishDecodedFrame();

    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    expect(video.listenerCounts.get('loadeddata')).toBe(0);
  });

  it('bounds a nonzero seek when no seeked or error event arrives and removes its listeners', async () => {
    const video = new PreviewFrameVideo();
    const pending = seekAndWaitForPreviewMediaFrame(video as unknown as HTMLVideoElement, {
      ...options(video, 15),
      timeoutMs: 10,
    });
    video.publishMetadata();
    expect(video.currentTime).toBe(15);

    await expect(pending).rejects.toThrow(/timed out/iu);
    expect(video.listenerCounts.get('loadedmetadata')).toBe(0);
    expect(video.listenerCounts.get('loadeddata')).toBe(0);
    expect(video.listenerCounts.get('canplay')).toBe(0);
    expect(video.listenerCounts.get('seeked')).toBe(0);
    expect(video.listenerCounts.get('error')).toBe(0);
  });
});
