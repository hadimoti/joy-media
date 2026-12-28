import { describe, expect, it } from 'vitest';
import { createHtmlMediaDecoder } from './html-decoder.js';
import type {
  HtmlCanvas2DContextLike,
  HtmlCanvasElementLike,
  HtmlVideoElementLike,
} from './html-decoder.js';

class FakeVideo implements HtmlVideoElementLike {
  videoWidth = 0;
  videoHeight = 0;
  src = '';
  crossOrigin: string | null = null;
  currentTime = 0;
  readyState = 4;
  readonly seekListeners: Array<() => void> = [];
  readonly errorListeners: Array<() => void> = [];
  addEventListener(
    type: 'seeked' | 'error',
    listener: () => void,
    _options?: { once?: boolean },
  ): void {
    if (type === 'seeked') this.seekListeners.push(listener);
    else this.errorListeners.push(listener);
  }
  removeEventListener(type: 'seeked' | 'error', listener: () => void): void {
    const list = type === 'seeked' ? this.seekListeners : this.errorListeners;
    const i = list.indexOf(listener);
    if (i >= 0) list.splice(i, 1);
  }
}

class FakeContext implements HtmlCanvas2DContextLike {
  drawCalls: Array<{ dw: number; dh: number }> = [];
  clearCalls: Array<{ dx: number; dy: number; dw: number; dh: number }> = [];
  operations: string[] = [];
  constructor(public readonly canvas: { width: number; height: number }) {}
  clearRect(dx: number, dy: number, dw: number, dh: number): void {
    this.clearCalls.push({ dx, dy, dw, dh });
    this.operations.push(`clear:${dw}x${dh}`);
  }
  drawImage(_image: HtmlVideoElementLike, _dx: number, _dy: number, dw: number, dh: number): void {
    this.drawCalls.push({ dw, dh });
    this.operations.push(`draw:${dw}x${dh}`);
  }
  getImageData(_dx: number, _dy: number, sw: number, sh: number) {
    return {
      width: sw,
      height: sh,
      data: new Uint8ClampedArray(sw * sh * 4),
    };
  }
}

class FakeCanvas implements HtmlCanvasElementLike {
  readonly context: FakeContext;
  constructor(
    public width: number,
    public height: number,
  ) {
    this.context = new FakeContext(this);
  }
  getContext(kind: '2d'): HtmlCanvas2DContextLike | null {
    return kind === '2d' ? this.context : null;
  }
}

describe('HTML media decoder tier', () => {
  it('seeks in source time and labels the request generation (no canvas)', async () => {
    const video = new FakeVideo();
    await expect(createHtmlMediaDecoder(video).decode('proxy-url', 1_250_000, 7)).resolves.toEqual({
      assetId: 'proxy-url',
      sourceTimeUs: 1_250_000,
      token: 'html-media:7',
    });
    expect(video.currentTime).toBe(1.25);
  });

  it('captures an ImageData bitmap when a canvas and intrinsic size are available', async () => {
    const video = new FakeVideo();
    video.videoWidth = 640;
    video.videoHeight = 360;
    const canvas = new FakeCanvas(320, 180);
    const decoded = await createHtmlMediaDecoder(video, canvas).decode('proxy-url', 0, 3);
    expect(decoded.bitmap).toBeDefined();
    expect(decoded.bitmap?.width).toBe(320);
    expect(decoded.bitmap?.height).toBe(180);
    expect(decoded.bitmap?.data.length).toBe(320 * 180 * 4);
    expect(canvas.context.drawCalls).toEqual([{ dw: 320, dh: 180 }]);
  });

  it('sizes a zero-sized capture canvas to the decoded media dimensions', async () => {
    const video = new FakeVideo();
    video.videoWidth = 640;
    video.videoHeight = 360;
    const canvas = new FakeCanvas(0, 0);
    const decoded = await createHtmlMediaDecoder(video, canvas).decode('proxy-url', 0, 4);
    expect(canvas.width).toBe(640);
    expect(canvas.height).toBe(360);
    expect(decoded.bitmap?.width).toBe(640);
    expect(decoded.bitmap?.height).toBe(360);
  });

  it('tracks intrinsic dimensions across source changes on an initially zero-sized canvas', async () => {
    const video = new FakeVideo();
    const canvas = new FakeCanvas(0, 0);
    const decoder = createHtmlMediaDecoder(video, canvas);

    video.videoWidth = 320;
    video.videoHeight = 180;
    const first = await decoder.decode('small.mp4', 0, 1);
    expect(first.bitmap).toMatchObject({ width: 320, height: 180 });

    video.videoWidth = 640;
    video.videoHeight = 360;
    const larger = await decoder.decode('large.mp4', 0, 2);
    expect(larger.bitmap).toMatchObject({ width: 640, height: 360 });
    expect(larger.bitmap?.data.length).toBe(640 * 360 * 4);

    video.videoWidth = 240;
    video.videoHeight = 400;
    const portrait = decoder.captureCurrentFrame(3);
    expect(portrait.bitmap).toMatchObject({ width: 240, height: 400 });
    expect(portrait.bitmap?.data.length).toBe(240 * 400 * 4);
    expect([canvas.width, canvas.height]).toEqual([240, 400]);
    expect(canvas.context.drawCalls).toEqual([
      { dw: 320, dh: 180 },
      { dw: 640, dh: 360 },
      { dw: 240, dh: 400 },
    ]);

    video.videoWidth = 0;
    video.videoHeight = 0;
    expect(decoder.captureCurrentFrame(4).bitmap).toBeUndefined();
    expect([canvas.width, canvas.height]).toEqual([240, 400]);
    expect(canvas.context.drawCalls).toHaveLength(3);
  });

  it('keeps an explicitly sized canvas as a cap across source changes', async () => {
    const video = new FakeVideo();
    const canvas = new FakeCanvas(320, 180);
    const decoder = createHtmlMediaDecoder(video, canvas);
    video.videoWidth = 640;
    video.videoHeight = 360;
    expect((await decoder.decode('large.mp4', 0, 1)).bitmap).toMatchObject({
      width: 320,
      height: 180,
    });
    video.videoWidth = 160;
    video.videoHeight = 90;
    expect(decoder.captureCurrentFrame(2).bitmap).toMatchObject({ width: 160, height: 90 });
    expect([canvas.width, canvas.height]).toEqual([320, 180]);
  });

  it('captures the already-presented media frame without seeking it again', () => {
    const video = new FakeVideo();
    video.src = 'already-playing.mp4';
    video.currentTime = 3.25;
    video.videoWidth = 320;
    video.videoHeight = 180;
    const decoded = createHtmlMediaDecoder(video, new FakeCanvas(320, 180)).captureCurrentFrame(8);
    expect(decoded.assetId).toBe('already-playing.mp4');
    expect(decoded.sourceTimeUs).toBe(3_250_000);
    expect(decoded.token).toBe('html-media:8');
    expect(decoded.bitmap?.width).toBe(320);
    expect(video.currentTime).toBe(3.25);
  });

  it('omits the bitmap when the video has no decoded frame yet', async () => {
    const video = new FakeVideo();
    const canvas = new FakeCanvas(64, 64);
    const decoded = await createHtmlMediaDecoder(video, canvas).decode('proxy-url', 0, 1);
    expect(decoded.bitmap).toBeUndefined();
  });

  it('waits for the seeked event when readyState is below HAVE_CURRENT_DATA', async () => {
    const video = new FakeVideo();
    video.readyState = 0;
    const canvas = new FakeCanvas(64, 64);
    video.videoWidth = 64;
    video.videoHeight = 64;
    const pending = createHtmlMediaDecoder(video, canvas).decode('proxy-url', 500_000, 9);
    expect(video.currentTime).toBe(0.5);
    const listener = video.seekListeners[0];
    expect(listener).toBeDefined();
    listener!();
    const decoded = await pending;
    expect(decoded.sourceTimeUs).toBe(500_000);
  });

  it('clears the capture canvas before every drawImage to prevent alpha frame compounding', async () => {
    const video = new FakeVideo();
    video.videoWidth = 1080;
    video.videoHeight = 1920;
    const canvas = new FakeCanvas(0, 0);
    const decoder = createHtmlMediaDecoder(video, canvas);

    await decoder.decode('captions-alpha.webm', 0, 1);
    decoder.captureCurrentFrame(2);
    decoder.captureCurrentFrame(3);

    expect(canvas.context.clearCalls).toEqual([
      { dx: 0, dy: 0, dw: 1080, dh: 1920 },
      { dx: 0, dy: 0, dw: 1080, dh: 1920 },
      { dx: 0, dy: 0, dw: 1080, dh: 1920 },
    ]);
    expect(canvas.context.operations).toEqual([
      'clear:1080x1920',
      'draw:1080x1920',
      'clear:1080x1920',
      'draw:1080x1920',
      'clear:1080x1920',
      'draw:1080x1920',
    ]);
  });
});
