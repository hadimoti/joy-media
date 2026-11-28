import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import {
  MAX_ANIMATED_CACHE_BYTES,
  StickerImageCache,
  prepareExportStickerImageCache,
} from './sticker-image-cache.js';
import * as animatedModule from './animated-image-decoder.js';

const fixtureRoot = join(
  dirname(fileURLToPath(import.meta.url)),
  '../../../packages/test-fixtures/media',
);

describe('StickerImageCache animated ownership', () => {
  it('selects animated frames by source time and disposes on replacement', async () => {
    const cache = new StickerImageCache();
    const blob = animatedGifBlob();
    const animation = {
      frameCount: 4,
      cycleDurationUs: 1_000_000,
      loopCount: 0,
      hasAlpha: true,
    } as const;

    await cache.syncObject({
      objectId: 'object',
      assetId: 'asset',
      crop: emptyCrop(),
      animation,
      mimeType: 'image/gif',
      loadBlob: async () => blob,
    });
    const first = cache.bitmaps(0).get('object')!;
    const second = cache.bitmaps(300_000).get('object')!;
    expect(first.data).not.toEqual(second.data);

    cache.clearObject('object');
    expect(cache.bitmaps()).not.toHaveProperty('object');
  });

  it('keeps the whole picture when the object has a crop: the renderer cuts the drawn box, not the pixels', async () => {
    const cache = new StickerImageCache();
    const blob = animatedGifBlob();
    const animation = {
      frameCount: 4,
      cycleDurationUs: 1_000_000,
      loopCount: 0,
      hasAlpha: true,
    } as const;
    const options = {
      objectId: 'object',
      assetId: 'asset',
      animation,
      mimeType: 'image/gif',
      loadBlob: async () => blob,
    };
    await cache.syncObject({ ...options, crop: emptyCrop() });
    const whole = cache.bitmaps(0).get('object')!;
    await cache.syncObject({
      ...options,
      crop: { left: 0.25, top: 0.1, right: 0.3, bottom: 0.2 },
    });
    const cropped = cache.bitmaps(0).get('object')!;
    expect([cropped.width, cropped.height]).toEqual([whole.width, whole.height]);
  });

  it('does not publish a stale async load after the object is cleared', async () => {
    const cache = new StickerImageCache();
    const blob = animatedGifBlob();
    let release: (() => void) | undefined;
    const pending = new Promise<Blob>((resolve) => {
      release = () => resolve(blob);
    });

    const loading = cache.syncObject({
      objectId: 'object',
      assetId: 'asset',
      crop: emptyCrop(),
      animation: {
        frameCount: 4,
        cycleDurationUs: 1_000_000,
        loopCount: 0,
        hasAlpha: true,
      },
      mimeType: 'image/gif',
      loadBlob: async () => pending,
    });
    cache.clearObject('object');
    release!();
    await loading;
    expect(cache.bitmaps()).toEqual(new Map());
  });

  it('evicts least-recently-used animated frames above the byte budget', async () => {
    const first = new StickerImageCache();
    const blob = animatedGifBlob();
    const animation = {
      frameCount: 4,
      cycleDurationUs: 1_000_000,
      loopCount: 0,
      hasAlpha: true,
    } as const;
    const firstBitmap = await first.syncObject({
      objectId: 'first',
      assetId: 'asset-first',
      crop: emptyCrop(),
      animation,
      mimeType: 'image/gif',
      loadBlob: async () => blob,
    });
    expect(firstBitmap).toBeDefined();
    const oneFrameBytes = firstBitmap!.data.byteLength;
    const cache = new StickerImageCache(oneFrameBytes * 4 + 1);
    await cache.syncObject({
      objectId: 'first',
      assetId: 'asset-first',
      crop: emptyCrop(),
      animation,
      mimeType: 'image/gif',
      loadBlob: async () => blob,
    });
    cache.get('first');
    await cache.syncObject({
      objectId: 'second',
      assetId: 'asset-second',
      crop: emptyCrop(),
      animation,
      mimeType: 'image/gif',
      loadBlob: async () => blob,
    });
    expect(cache.get('first')).toBeUndefined();
    expect(cache.get('second')).toBeDefined();
    expect(MAX_ANIMATED_CACHE_BYTES).toBeGreaterThan(0);
  });
});

function animatedGifBlob(): Blob {
  return new Blob([readFileSync(join(fixtureRoot, 'animated.gif'))], { type: 'image/gif' });
}

function emptyCrop() {
  return { left: 0, top: 0, right: 0, bottom: 0 } as const;
}

it('does not insert a still whose pending decode finishes after the export cache is cleared', async () => {
  const cache = new StickerImageCache();
  let release!: (value: { width: number; height: number; close: () => void }) => void;
  const close = vi.fn();
  const decode = new Promise<{ width: number; height: number; close: () => void }>((resolve) => {
    release = resolve;
  });
  const create = vi.fn(() => decode);
  vi.stubGlobal('createImageBitmap', create);
  vi.stubGlobal('document', {
    createElement: () => ({
      width: 0,
      height: 0,
      getContext: () => ({
        clearRect: () => undefined,
        drawImage: () => undefined,
        getImageData: () => ({ width: 1, height: 1, data: new Uint8ClampedArray([0, 0, 0, 255]) }),
      }),
    }),
  });
  try {
    const pending = cache.syncObject({
      objectId: 'pending',
      assetId: 'asset',
      crop: emptyCrop(),
      mimeType: 'image/png',
      loadBlob: async () => new Blob(['synthetic']),
    });
    await vi.waitFor(() => expect(create).toHaveBeenCalledOnce());
    cache.clear();
    release({ width: 1, height: 1, close });
    expect(await pending).toBeUndefined();
    expect(cache.bitmaps().size).toBe(0);
    expect(close).toHaveBeenCalledOnce();
  } finally {
    cache.clear();
    vi.unstubAllGlobals();
  }
});

it('disposes a late animated source after cancellation while its matte is pending', async () => {
  const cache = new StickerImageCache();
  const controller = new AbortController();
  const frame = { width: 1, height: 1, data: new Uint8ClampedArray([0, 0, 0, 255]) };
  const dispose = vi.fn();
  vi.spyOn(animatedModule, 'createAnimatedImageFrameSource').mockResolvedValue({
    width: 1,
    height: 1,
    frames: [{ startUs: 0, endUs: 1000, bitmap: frame }],
    frameAt: () => ({ startUs: 0, endUs: 1000, bitmap: frame }),
    dispose,
  });
  let release!: (blob: Blob) => void;
  const matte = new Promise<Blob>((resolve) => {
    release = resolve;
  });
  const loadBlob = vi.fn(async (id: string, _signal?: AbortSignal) =>
    id === 'matte' ? matte : new Blob(['animated']),
  );
  try {
    const pending = cache.syncObject({
      objectId: 'pending',
      assetId: 'asset',
      matteAssetId: 'matte',
      crop: emptyCrop(),
      animation: { frameCount: 1, cycleDurationUs: 1000, loopCount: 0, hasAlpha: true },
      signal: controller.signal,
      loadBlob,
    });
    await vi.waitFor(() => expect(loadBlob).toHaveBeenCalledTimes(2));
    controller.abort();
    cache.clear();
    release(new Blob(['matte']));
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    expect(loadBlob).toHaveBeenLastCalledWith('matte', controller.signal);
    expect(dispose).toHaveBeenCalledOnce();
    expect(cache.bitmaps().size).toBe(0);
    expect(cache.hasBlob('matte')).toBe(false);
  } finally {
    cache.clear();
    vi.restoreAllMocks();
  }
});

it('disposes an animated source that finishes after a sibling preparation fails', async () => {
  const frame = { width: 1, height: 1, data: new Uint8ClampedArray([0, 0, 0, 255]) };
  const dispose = vi.fn();
  let release!: (source: animatedModule.AnimatedImageFrameSource) => void;
  const deferred = new Promise<animatedModule.AnimatedImageFrameSource>((resolve) => {
    release = resolve;
  });
  vi.spyOn(animatedModule, 'createAnimatedImageFrameSource').mockReturnValue(deferred);
  let pending!: Promise<unknown>;
  let captured!: StickerImageCache;
  try {
    await expect(
      prepareExportStickerImageCache(async (cache) => {
        captured = cache;
        pending = cache.syncObject({
          objectId: 'pending',
          assetId: 'asset',
          crop: emptyCrop(),
          animation: { frameCount: 1, cycleDurationUs: 1000, loopCount: 0, hasAlpha: true },
          loadBlob: async () => new Blob(['animated']),
        });
        await vi.waitFor(() =>
          expect(animatedModule.createAnimatedImageFrameSource).toHaveBeenCalledOnce(),
        );
        throw new Error('sibling failed');
      }),
    ).rejects.toThrow('sibling failed');
    release({
      width: 1,
      height: 1,
      frames: [{ startUs: 0, endUs: 1000, bitmap: frame }],
      frameAt: () => ({ startUs: 0, endUs: 1000, bitmap: frame }),
      dispose,
    });
    expect(await pending).toBeUndefined();
    expect(dispose).toHaveBeenCalledOnce();
    expect(captured.bitmaps().size).toBe(0);
  } finally {
    vi.restoreAllMocks();
  }
});

it('settles cancellation and clears export inventory before a deferred image load finishes', async () => {
  const controller = new AbortController();
  let release!: (value: Blob) => void;
  const deferred = new Promise<Blob>((resolve) => {
    release = resolve;
  });
  let captured!: StickerImageCache;
  let pending!: Promise<unknown>;
  const preparing = prepareExportStickerImageCache(async (cache) => {
    captured = cache;
    cache.rememberBlob('private-fixture', new Blob(['fixture']));
    pending = cache.syncObject({
      objectId: 'pending',
      assetId: 'asset',
      crop: emptyCrop(),
      signal: controller.signal,
      loadBlob: async (_id, signal) => {
        expect(signal).toBe(controller.signal);
        return deferred;
      },
    });
    await pending;
    return new Set(['pending']);
  }, controller.signal);
  const settled = preparing.then(
    () => 'resolved',
    (error: Error) => error.name,
  );
  controller.abort();
  try {
    expect(
      await Promise.race([
        settled,
        new Promise<string>((resolve) => setImmediate(() => resolve('not-settled'))),
      ]),
    ).toBe('AbortError');
    expect(captured.hasBlob('private-fixture')).toBe(false);
  } finally {
    release(new Blob(['late']));
    await pending.catch(() => undefined);
    await settled;
    captured.clear();
  }
  expect(captured.bitmaps().size).toBe(0);
});

it('removes the export cancellation listener after successful preparation', async () => {
  const controller = new AbortController();
  const add = vi.spyOn(controller.signal, 'addEventListener');
  const remove = vi.spyOn(controller.signal, 'removeEventListener');
  try {
    const result = await prepareExportStickerImageCache(async () => new Set(), controller.signal);
    const listener = add.mock.calls.find((call) => call[0] === 'abort')?.[1];
    expect(listener).toBeDefined();
    expect(remove).toHaveBeenCalledWith('abort', listener);
    result.cache.clear();
  } finally {
    vi.restoreAllMocks();
  }
});

it('aborts the production WebP decoder when a sibling preparation fails', async () => {
  const decodeClose = vi.fn();
  const frameClose = vi.fn();
  const copy = vi.fn(async () => undefined);
  let release!: (value: { image: { copyTo: () => Promise<void>; close: () => void } }) => void;
  const frame = new Promise<{ image: { copyTo: () => Promise<void>; close: () => void } }>(
    (resolve) => {
      release = resolve;
    },
  );
  const decode = vi.fn(() => frame);
  vi.stubGlobal(
    'ImageDecoder',
    class {
      completed = Promise.resolve();
      tracks = {
        ready: Promise.resolve(),
        selectedTrack: { frameCount: 3, codedWidth: 1, codedHeight: 1 },
      };
      decode = decode;
      close = decodeClose;
    },
  );
  let pending!: Promise<string>;
  let captured!: StickerImageCache;
  try {
    await expect(
      prepareExportStickerImageCache(async (cache, signal) => {
        captured = cache;
        pending = cache
          .syncObject({
            objectId: 'animation',
            assetId: 'asset',
            crop: emptyCrop(),
            signal,
            animation: { frameCount: 3, cycleDurationUs: 300_000, loopCount: 0, hasAlpha: true },
            mimeType: 'image/webp',
            loadBlob: async () => new Blob(['fake'], { type: 'image/webp' }),
          })
          .then(
            () => 'resolved',
            (error: Error) => error.message,
          );
        await vi.waitFor(() => expect(decode).toHaveBeenCalledOnce());
        throw new Error('sibling failed');
      }),
    ).rejects.toThrow('sibling failed');
    expect(decodeClose).toHaveBeenCalledOnce();
    release({ image: { copyTo: copy, close: frameClose } });
    expect(await pending).toBe('sibling failed');
    expect(frameClose).toHaveBeenCalledOnce();
    expect(copy).not.toHaveBeenCalled();
    expect(decode).toHaveBeenCalledTimes(1);
    expect(captured.bitmaps().size).toBe(0);
  } finally {
    vi.unstubAllGlobals();
  }
});
