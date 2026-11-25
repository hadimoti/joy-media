import { describe, expect, it } from 'vitest';
import { seekAndWaitForPreviewMediaFrame } from './preview-media-seek.js';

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

function options(video: PreviewFrameVideo, expectedTimeSeconds = 0) {
  return {
    sourceUrl: video.src,
    expectedTimeSeconds,
    timeoutMs: 50,
  };
}

describe('seekAndWaitForPreviewMediaFrame', () => {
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
