import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import { registerSampleMedia, SAMPLE_MEDIA, SAMPLE_MEDIA_BASE_URL } from './sample-media-cache.js';
import type { RelinkCache } from './media-relink.js';
import type { OriginalAssetDescriptor } from './opfs-original-asset-cache.js';

/**
 * T-R01: a sample project's media is copied into the original cache on first open. Fake cache and fake
 * fetch only; the project record is never touched.
 */

function memoryCache(seed: readonly string[] = []) {
  const files = new Map<string, Blob>(seed.map((id) => [id, new Blob(['cached'])]));
  const puts: { descriptor: OriginalAssetDescriptor; file: Blob }[] = [];
  const cache: RelinkCache & {
    putIfAbsent(descriptor: OriginalAssetDescriptor, file: Blob): Promise<boolean>;
  } = {
    get: async (assetId) => files.get(assetId),
    put: async (descriptor, file) => {
      puts.push({ descriptor, file });
      files.set(descriptor.assetId, file);
    },
    putIfAbsent: async (descriptor, file) => {
      if (files.has(descriptor.assetId)) return false;
      puts.push({ descriptor, file });
      files.set(descriptor.assetId, file);
      return true;
    },
  };
  return { cache, puts };
}

function fakeFetch() {
  const requested: string[] = [];
  const fetchFile = vi.fn(async (url: string) => {
    requested.push(url);
    return new Blob([`bytes of ${url}`]);
  });
  return { fetchFile, requested };
}

describe('sample media on first open (T-R01)', () => {
  it('copies the sample files a project uses, with the hash and size of each file', async () => {
    const { cache, puts } = memoryCache();
    const { fetchFile, requested } = fakeFetch();

    const copied = await registerSampleMedia(['asset-intro', 'product-still'], {
      cache,
      fetchFile,
    });

    expect(copied).toEqual(['asset-intro', 'product-still']);
    expect(requested).toEqual([
      `${SAMPLE_MEDIA_BASE_URL}/asset-intro.mp4`,
      `${SAMPLE_MEDIA_BASE_URL}/product-still.png`,
    ]);
    const intro = puts.find((put) => put.descriptor.assetId === 'asset-intro');
    expect(intro?.descriptor.bytes).toBe(intro?.file.size);
    expect(intro?.descriptor.mimeType).toBe('video/mp4');
    expect(intro?.descriptor.sha256).toMatch(/^[a-f0-9]{64}$/);
  });

  it('copies the sharp variants under their own verified cache identities', async () => {
    const { cache, puts } = memoryCache();
    const copied = await registerSampleMedia(['asset-intro-sharp', 'asset-product-sharp'], {
      cache,
      fetchFile: async (url) => {
        const bytes = readFileSync(new URL(`../public${url}`, import.meta.url));
        return new Blob([new Uint8Array(bytes)], { type: 'video/mp4' });
      },
    });
    expect(copied).toEqual(['asset-intro-sharp', 'asset-product-sharp']);
    expect(
      puts.map((entry) => [
        entry.descriptor.assetId,
        entry.descriptor.sha256,
        entry.descriptor.bytes,
      ]),
    ).toEqual([
      [
        'asset-intro-sharp',
        '226eb7a8b17a03c04b4ec8286893366dab93989cb6bfd4fdc6cf0d434f1fadf8',
        2_413_161,
      ],
      [
        'asset-product-sharp',
        'f1377aaf1fbadbec5129d521228e428d9d4222f87055960d326ee2703279f57d',
        2_587_002,
      ],
    ]);
    expect(await cache.get('asset-intro')).toBeUndefined();
    expect(await cache.get('asset-product')).toBeUndefined();
  });

  it('does not copy a file that the project does not use', async () => {
    const { cache, puts } = memoryCache();
    const { fetchFile } = fakeFetch();

    await registerSampleMedia(['asset-intro'], { cache, fetchFile });

    expect(puts.map((put) => put.descriptor.assetId)).toEqual(['asset-intro']);
  });

  it('skips a file the cache already holds, so a second open fetches nothing', async () => {
    const { cache, puts } = memoryCache(['asset-intro']);
    const { fetchFile } = fakeFetch();

    const copied = await registerSampleMedia(['asset-intro', 'asset-outro'], { cache, fetchFile });

    expect(copied).toEqual(['asset-outro']);
    expect(fetchFile).toHaveBeenCalledTimes(1);
    expect(puts.map((put) => put.descriptor.assetId)).toEqual(['asset-outro']);
  });

  it('does not overwrite a relink that lands while the sample file is fetched (T-R01)', async () => {
    const { cache, puts } = memoryCache();
    const relinked = new Blob(['the original the user relinked']);
    const fetchFile = vi.fn(async () => {
      // The user relinks the intro while the copy's fetch is still running.
      await cache.put(
        {
          assetId: 'asset-intro',
          sha256: 'b'.repeat(64),
          bytes: relinked.size,
          mimeType: 'video/mp4',
        },
        relinked,
      );
      return new Blob(['sample bytes']);
    });

    const copied = await registerSampleMedia(['asset-intro'], { cache, fetchFile });

    expect(copied).toEqual([]);
    expect(await cache.get('asset-intro')).toBe(relinked);
    expect(puts.map((put) => put.file)).toEqual([relinked]);
  });

  it('does not overwrite a relink that completes after the sample write begins', async () => {
    const files = new Map<string, Blob>();
    const sample = new Blob(['sample bytes']);
    const relinked = new Blob(['user original']);
    let startSample!: () => void;
    let releaseSample!: () => void;
    const sampleStarted = new Promise<void>((resolve) => {
      startSample = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      releaseSample = resolve;
    });
    const cache: RelinkCache & {
      putIfAbsent(descriptor: OriginalAssetDescriptor, file: Blob): Promise<boolean>;
    } = {
      get: async (id) => files.get(id),
      put: async (descriptor, file) => {
        if (file === sample) {
          startSample();
          await gate;
        }
        files.set(descriptor.assetId, file);
      },
      putIfAbsent: async (descriptor, file) => {
        startSample();
        await gate;
        if (files.has(descriptor.assetId)) return false;
        files.set(descriptor.assetId, file);
        return true;
      },
    };
    const copying = registerSampleMedia(['asset-intro'], { cache, fetchFile: async () => sample });
    await sampleStarted;
    await cache.put(
      {
        assetId: 'asset-intro',
        sha256: 'b'.repeat(64),
        bytes: relinked.size,
        mimeType: 'video/mp4',
      },
      relinked,
    );
    releaseSample();
    await copying;
    expect(files.get('asset-intro')).toBe(relinked);
  });

  it('a project with no sample assets copies nothing', async () => {
    const { cache, puts } = memoryCache();
    const { fetchFile } = fakeFetch();

    expect(await registerSampleMedia(['joy-user-clip-1'], { cache, fetchFile })).toEqual([]);
    expect(fetchFile).not.toHaveBeenCalled();
    expect(puts).toEqual([]);
  });

  it('does not write or fetch samples through a cache without atomic insertion', async () => {
    const put = vi.fn();
    const fetchFile = vi.fn();
    const cache = { get: async () => undefined, put };
    expect(await registerSampleMedia(['asset-intro'], { cache, fetchFile })).toEqual([]);
    expect(fetchFile).not.toHaveBeenCalled();
    expect(put).not.toHaveBeenCalled();
  });

  it('covers every sample asset the two sample projects reference', () => {
    expect(SAMPLE_MEDIA.map((sample) => sample.assetId).sort()).toEqual(
      [
        'asset-intro',
        'asset-intro-sharp',
        'asset-outro',
        'asset-product',
        'asset-product-sharp',
        'product-still',
        'showcase-audio-asset',
      ].sort(),
    );
  });
});
