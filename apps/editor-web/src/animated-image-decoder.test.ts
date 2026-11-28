import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import { createAnimatedImageFrameSource } from './animated-image-decoder.js';

const fixtureRoot = join(
  dirname(fileURLToPath(import.meta.url)),
  '../../../packages/test-fixtures/media',
);

describe('createAnimatedImageFrameSource', () => {
  it('composites GIF frames and wraps time within the cycle', async () => {
    const source = await createAnimatedImageFrameSource(blobFromBytes(gifFixture(), 'image/gif'), {
      frameCount: 2,
      cycleDurationUs: 150_000,
      loopCount: 0,
      hasAlpha: true,
    });
    expect(source.frames).toHaveLength(2);
    expect(source.frameAt(1_000).startUs).toBe(0);
    expect(source.frameAt(120_000).startUs).toBe(50_000);
    expect(source.frameAt(151_000).startUs).toBe(0);
    expect(source.frames[0]!.bitmap.data.length).toBe(4);
    source.dispose();
  });

  it('fails closed for animated WebP until a compatible decoder is available', async () => {
    await expect(
      createAnimatedImageFrameSource(blobFromBytes(new Uint8Array([1, 2, 3]), 'image/webp'), {
        frameCount: 2,
        cycleDurationUs: 100_000,
        loopCount: 0,
        hasAlpha: false,
      }),
    ).rejects.toThrow('animated WebP decoding');
  });

  it('decodes the committed animated GIF fixture into distinct timed frames', async () => {
    const bytes = readFileSync(join(fixtureRoot, 'animated.gif'));
    const source = await createAnimatedImageFrameSource(new Blob([bytes], { type: 'image/gif' }), {
      frameCount: 4,
      cycleDurationUs: 1_000_000,
      loopCount: 0,
      hasAlpha: true,
    });
    expect(source.frames).toHaveLength(4);
    expect(source.frames.map((frame) => frame.endUs - frame.startUs)).toEqual([
      250_000, 250_000, 250_000, 250_000,
    ]);
    expect(source.frameAt(0).bitmap.data).not.toEqual(source.frameAt(300_000).bitmap.data);
    source.dispose();
  });

  it('rejects an over-budget descriptor before decoding bytes', async () => {
    await expect(
      createAnimatedImageFrameSource(new Blob(['not decoded'], { type: 'image/gif' }), {
        frameCount: 10_001,
        cycleDurationUs: 1_000_000,
        loopCount: 0,
        hasAlpha: false,
      }),
    ).rejects.toThrow('frame-count resource limit');
  });
});

function gifFixture(): Uint8Array {
  return Uint8Array.from([
    ...text('GIF89a'),
    1,
    0,
    1,
    0,
    0x80,
    0,
    0,
    0,
    0,
    0,
    255,
    255,
    255,
    ...graphicControl(5),
    ...imageFrame(),
    ...graphicControl(10),
    ...imageFrame(),
    0x3b,
  ]);
}

function graphicControl(delayCs: number): number[] {
  return [0x21, 0xf9, 0x04, 0, delayCs & 0xff, delayCs >> 8, 0, 0];
}

function imageFrame(): number[] {
  return [0x2c, 0, 0, 0, 0, 1, 0, 1, 0, 0, 0x02, 0x02, 0x44, 0x01, 0];
}

function text(value: string): number[] {
  return [...value].map((character) => character.charCodeAt(0));
}

function blobFromBytes(bytes: Uint8Array, type: string): Blob {
  const copy = bytes.slice().buffer as ArrayBuffer;
  return new Blob([copy], { type });
}

it('closes an in-flight WebP decoder on abort and never requests another frame', async () => {
  const controller = new AbortController();
  let release!: (value: { image: { copyTo: () => Promise<void>; close: () => void } }) => void;
  const deferred = new Promise<{ image: { copyTo: () => Promise<void>; close: () => void } }>(
    (resolve) => {
      release = resolve;
    },
  );
  const frameClose = vi.fn();
  const copy = vi.fn(async () => undefined);
  const close = vi.fn();
  const decode = vi.fn(() => deferred);
  vi.stubGlobal(
    'ImageDecoder',
    class {
      completed = Promise.resolve();
      tracks = {
        ready: Promise.resolve(),
        selectedTrack: { frameCount: 3, codedWidth: 1, codedHeight: 1 },
      };
      decode = decode;
      close = close;
    },
  );
  const work = createAnimatedImageFrameSource(
    new Blob(['synthetic'], { type: 'image/webp' }),
    { frameCount: 3, cycleDurationUs: 300_000, loopCount: 0, hasAlpha: true },
    controller.signal,
  );
  const outcome = work.then(
    () => 'resolved',
    (error: Error) => error.name,
  );
  try {
    await vi.waitFor(() => expect(decode).toHaveBeenCalledOnce());
    controller.abort();
    expect(close).toHaveBeenCalledOnce();
  } finally {
    release({ image: { copyTo: copy, close: frameClose } });
    await outcome;
    vi.unstubAllGlobals();
  }
  expect(await outcome).toBe('AbortError');
  expect(decode).toHaveBeenCalledTimes(1);
  expect(copy).not.toHaveBeenCalled();
  expect(frameClose).toHaveBeenCalledOnce();
});

it('stops after an aborted WebP frame copy and closes the produced frame', async () => {
  const controller = new AbortController();
  let release!: () => void;
  const waiting = new Promise<void>((resolve) => {
    release = resolve;
  });
  const copy = vi.fn(() => waiting);
  const frameClose = vi.fn();
  const decoderClose = vi.fn();
  const decode = vi.fn(async () => ({ image: { copyTo: copy, close: frameClose } }));
  vi.stubGlobal(
    'ImageDecoder',
    class {
      completed = Promise.resolve();
      tracks = {
        ready: Promise.resolve(),
        selectedTrack: { frameCount: 3, codedWidth: 1, codedHeight: 1 },
      };
      decode = decode;
      close = decoderClose;
    },
  );
  const work = createAnimatedImageFrameSource(
    new Blob(['fake'], { type: 'image/webp' }),
    { frameCount: 3, cycleDurationUs: 300_000, loopCount: 0, hasAlpha: true },
    controller.signal,
  );
  const outcome = work.then(
    () => 'resolved',
    (error: Error) => error.name,
  );
  try {
    await vi.waitFor(() => expect(copy).toHaveBeenCalledOnce());
    controller.abort();
    expect(decoderClose).toHaveBeenCalledOnce();
  } finally {
    release();
    await outcome;
    vi.unstubAllGlobals();
  }
  expect(await outcome).toBe('AbortError');
  expect(frameClose).toHaveBeenCalledOnce();
  expect(decode).toHaveBeenCalledTimes(1);
});

it('does not read GIF bytes when already canceled', async () => {
  const controller = new AbortController();
  controller.abort();
  const blob = blobFromBytes(gifFixture(), 'image/gif');
  const read = vi.spyOn(blob, 'arrayBuffer');
  await expect(
    createAnimatedImageFrameSource(
      blob,
      { frameCount: 2, cycleDurationUs: 150_000, loopCount: 0, hasAlpha: true },
      controller.signal,
    ),
  ).rejects.toMatchObject({ name: 'AbortError' });
  expect(read).not.toHaveBeenCalled();
  vi.restoreAllMocks();
});

it('stops GIF decoding when cancellation occurs during the byte read', async () => {
  const controller = new AbortController();
  const blob = blobFromBytes(gifFixture(), 'image/gif');
  let release!: (bytes: ArrayBuffer) => void;
  const waiting = new Promise<ArrayBuffer>((resolve) => {
    release = resolve;
  });
  vi.spyOn(blob, 'arrayBuffer').mockReturnValue(waiting);
  const work = createAnimatedImageFrameSource(
    blob,
    { frameCount: 2, cycleDurationUs: 150_000, loopCount: 0, hasAlpha: true },
    controller.signal,
  );
  const outcome = work.then(
    () => 'resolved',
    (error: Error) => error.name,
  );
  controller.abort();
  release(gifFixture().slice().buffer as ArrayBuffer);
  expect(await outcome).toBe('AbortError');
  vi.restoreAllMocks();
});

it('preserves no-signal WebP frame timing and decoder cleanup', async () => {
  const close = vi.fn();
  const frameClose = vi.fn();
  const decode = vi.fn(async ({ frameIndex }: { frameIndex: number }) => ({
    image: {
      copyTo: async (pixels: Uint8Array) => {
        pixels[0] = frameIndex + 1;
      },
      close: frameClose,
    },
  }));
  vi.stubGlobal(
    'ImageDecoder',
    class {
      completed = Promise.resolve();
      tracks = {
        ready: Promise.resolve(),
        selectedTrack: { frameCount: 2, codedWidth: 1, codedHeight: 1 },
      };
      decode = decode;
      close = close;
    },
  );
  try {
    const source = await createAnimatedImageFrameSource(
      new Blob(['fake'], { type: 'image/webp' }),
      { frameCount: 2, cycleDurationUs: 100_000, loopCount: 0, hasAlpha: true },
    );
    expect(source.frames).toHaveLength(2);
    expect(source.frameAt(0).bitmap.data[0]).toBe(1);
    expect(source.frameAt(60_000).bitmap.data[0]).toBe(2);
    expect(source.frameAt(110_000).bitmap.data[0]).toBe(1);
    expect(frameClose).toHaveBeenCalledTimes(2);
    expect(close).toHaveBeenCalledOnce();
    source.dispose();
  } finally {
    vi.unstubAllGlobals();
  }
});
