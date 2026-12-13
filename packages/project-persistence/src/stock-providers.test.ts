import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createStockSearchPager,
  downloadStockAssetToLibrary,
  fetchStockPreviewByToken,
  isAllowedStockMediaUrl,
  isAllowedUnsplashDownloadCallback,
  isPrivateOrReservedIp,
  listStockProvidersStatus,
  removeStockProviderKey,
  resolveStockPreviewToken,
  sanitizePublicAttributionUrl,
  searchStockAssets,
  setStockProviderKey,
  toPublicStockAssetItem,
  toSafeStockErrorMessage,
  type StockAssetItem,
  type StockSecretProtector,
} from './stock-providers.js';

const FAKE_PROTECTOR: StockSecretProtector = {
  name: 'test-xor',
  protect: (plain) => Buffer.from(plain, 'utf8').toString('base64'),
  unprotect: (cipher) => Buffer.from(cipher, 'base64').toString('utf8'),
};

const tempDirs: string[] = [];
function makeTmp(): string {
  const dir = mkdtempSync(join(tmpdir(), 'joy-stock-test-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

// Minimal valid JPEG (SOI + APP0 + EOI) and minimal valid MP4 (`ftyp` + `moov`).
const VALID_JPEG = Buffer.from([
  0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01,
  0x00, 0x01, 0x00, 0x00, 0xff, 0xd9,
]);
const VALID_MP4 = Buffer.from([
  0x00, 0x00, 0x00, 0x10, 0x66, 0x74, 0x79, 0x70, 0x6d, 0x70, 0x34, 0x32, 0x00, 0x00, 0x00, 0x00,
  0x00, 0x00, 0x00, 0x08, 0x6d, 0x6f, 0x6f, 0x76,
]);

describe('stock-providers', () => {
  it('does not leave an original when a catalog-locked import is canceled, and preserves shared originals', async () => {
    const url = 'https://images.pexels.com/photos/5/photo.jpg';
    const item: StockAssetItem = {
      id: 'pexels:image:5',
      provider: 'pexels',
      providerAssetId: '5',
      kind: 'image',
      title: 'Fixture',
      author: 'Creator',
      thumbnailToken: 'thumbnail',
      previewToken: 'preview',
      thumbnailUrl: url,
      previewUrl: url,
      downloadUrl: url,
      width: 640,
      height: 480,
      mimeType: 'image/jpeg',
      tags: [],
    };
    const fetchImpl: typeof fetch = async () =>
      new Response(VALID_JPEG, { headers: { 'content-type': 'image/jpeg' } });
    for (const preexisting of [false, true]) {
      const library = join(makeTmp(), 'library');
      mkdirSync(library, { recursive: true });
      if (preexisting)
        await downloadStockAssetToLibrary(
          { item, libraryDirectory: library },
          { fetchImpl, env: {} },
        );
      const digest = createHash('sha256').update(VALID_JPEG).digest('hex');
      const original = join(library, 'images', `joylib-${digest}`);
      const catalog = join(library, 'catalog.json');
      const before = preexisting ? readFileSync(catalog) : undefined;
      const lock = `${catalog}.lock`;
      writeFileSync(lock, 'held-by-test', { flag: 'wx' });
      const controller = new AbortController();
      const pending = downloadStockAssetToLibrary(
        { item, libraryDirectory: library },
        { fetchImpl, env: {}, signal: controller.signal },
      );
      const assertion = expect(pending).rejects.toThrow('Stock request was canceled.');
      await new Promise((resolve) => setTimeout(resolve, 200));
      expect(existsSync(original)).toBe(preexisting);
      controller.abort();
      unlinkSync(lock);
      await assertion;
      expect(existsSync(original)).toBe(preexisting);
      if (preexisting) {
        expect(readFileSync(original)).toEqual(VALID_JPEG);
        expect(readFileSync(catalog)).toEqual(before);
      } else {
        expect(existsSync(catalog)).toBe(false);
      }
    }
  });
  it('exposes a separate safe poster token and does not retry inside the proxy', async () => {
    const calls: string[] = [];
    const fetchImpl: typeof fetch = async (input) => {
      const url = String(input);
      calls.push(url);
      if (url.startsWith('https://api.coverr.co/'))
        return Response.json({
          hits: [
            {
              id: 'thumbnail-fallback',
              thumbnail: 'https://cdn.coverr.co/thumb',
              poster: 'https://cdn.coverr.co/poster',
              urls: { mp4: 'https://cdn.coverr.co/video.mp4' },
            },
          ],
        });
      if (url.endsWith('/poster'))
        return new Response('unsupported', { headers: { 'content-type': 'image/avif' } });
      return new Response(VALID_JPEG, { headers: { 'content-type': 'image/jpeg' } });
    };
    const result = await searchStockAssets(
      { query: 'coffee', kind: 'video', provider: 'coverr' },
      {
        env: { COVERR_API_KEY: 'fixture' },
        fetchImpl,
        storePath: join(makeTmp(), 'keys.json'),
        protector: FAKE_PROTECTOR,
      },
    );
    expect(result.items).toHaveLength(1);
    await expect(
      fetchStockPreviewByToken(result.items[0]!.thumbnailToken, { fetchImpl }),
    ).rejects.toThrow();
    expect(calls.slice(1)).toEqual(['https://cdn.coverr.co/poster']);
    expect(toPublicStockAssetItem(result.items[0]!).thumbnailFallbackToken).toBeDefined();
    await fetchStockPreviewByToken(result.items[0]!.thumbnailFallbackToken!, { fetchImpl });
    expect(calls.at(-1)).toBe('https://cdn.coverr.co/thumb');
  });
  it('bounds each single-token request and propagates cancellation', async () => {
    const searchFetch: typeof fetch = async () =>
      Response.json({
        hits: [
          {
            id: 'deadline-test',
            thumbnail: 'https://cdn.coverr.co/deadline-thumb',
            poster: 'https://cdn.coverr.co/deadline-poster',
            urls: { mp4: 'https://cdn.coverr.co/video.mp4' },
          },
        ],
      });
    const result = await searchStockAssets(
      { query: 'coffee', kind: 'video', provider: 'coverr' },
      {
        env: { COVERR_API_KEY: 'fixture' },
        fetchImpl: searchFetch,
        storePath: join(makeTmp(), 'keys.json'),
        protector: FAKE_PROTECTOR,
      },
    );
    const token = result.items[0]!.thumbnailToken;
    vi.useFakeTimers();
    try {
      const attempts: string[] = [];
      const slowFetch: typeof fetch = (input, init) =>
        new Promise((resolve, reject) => {
          attempts.push(String(input));
          const timer = setTimeout(() => resolve(new Response('bad', { status: 404 })), 800);
          init?.signal?.addEventListener(
            'abort',
            () => {
              clearTimeout(timer);
              reject(new Error('aborted'));
            },
            { once: true },
          );
        });
      const pending = fetchStockPreviewByToken(token, { fetchImpl: slowFetch, timeoutMs: 100 });
      const rejected = expect(pending).rejects.toThrow();
      await vi.advanceTimersByTimeAsync(100);
      await rejected;
      expect(attempts).toHaveLength(1);

      const controller = new AbortController();
      const cancelled = fetchStockPreviewByToken(token, {
        fetchImpl: slowFetch,
        timeoutMs: 1000,
        signal: controller.signal,
      });
      const cancelledAssertion = expect(cancelled).rejects.toThrow();
      controller.abort();
      await cancelledAssertion;
      expect(attempts).toHaveLength(2);

      const secondController = new AbortController();
      const secondCancelled = fetchStockPreviewByToken(result.items[0]!.thumbnailFallbackToken!, {
        fetchImpl: slowFetch,
        timeoutMs: 1000,
        signal: secondController.signal,
      });
      const secondAssertion = expect(secondCancelled).rejects.toThrow();
      expect(attempts).toHaveLength(3);
      secondController.abort();
      await secondAssertion;
    } finally {
      vi.useRealTimers();
    }
  });
  it('uses the Coverr thumbnail directly and never falls back to an unsafe poster', async () => {
    const calls: string[] = [];
    const fetchImpl: typeof fetch = async (input) => {
      const url = String(input);
      calls.push(url);
      if (url.startsWith('https://api.coverr.co/'))
        return Response.json({
          hits: [
            {
              id: 'thumbnail-safe',
              thumbnail: 'https://cdn.coverr.co/thumb-safe',
              poster: 'https://127.0.0.1/poster',
              urls: { mp4: 'https://cdn.coverr.co/video.mp4' },
            },
          ],
        });
      return new Response(VALID_JPEG, { headers: { 'content-type': 'image/jpeg' } });
    };
    const result = await searchStockAssets(
      { query: 'coffee', kind: 'video', provider: 'coverr' },
      {
        env: { COVERR_API_KEY: 'fixture' },
        fetchImpl,
        storePath: join(makeTmp(), 'keys.json'),
        protector: FAKE_PROTECTOR,
      },
    );
    expect(result.items).toHaveLength(1);
    await fetchStockPreviewByToken(result.items[0]!.thumbnailToken, { fetchImpl });
    expect(calls.slice(1)).toEqual(['https://cdn.coverr.co/thumb-safe']);
  });
  it('selects a safe HD Pexels rendition for portrait video and preserves its dimensions', async () => {
    const calls: string[] = [];
    const fetchImpl: typeof fetch = async (input) => {
      const url = String(input);
      calls.push(url);
      if (url.startsWith('https://api.pexels.com/videos/search')) {
        return new Response(
          JSON.stringify({
            videos: [
              {
                id: 9876123,
                duration: 10,
                image: 'https://images.pexels.com/videos/thumb.jpg',
                video_files: [
                  {
                    link: 'https://videos.pexels.com/4k.mp4',
                    file_type: 'video/mp4',
                    width: 1920,
                    height: 3840,
                  },
                  {
                    link: 'https://127.0.0.1/unsafe.mp4',
                    file_type: 'video/mp4',
                    width: 1080,
                    height: 1920,
                  },
                  {
                    link: 'https://videos.pexels.com/hd.mp4',
                    file_type: 'video/mp4',
                    width: 1080,
                    height: 1920,
                  },
                  {
                    link: 'https://videos.pexels.com/sd.mp4',
                    file_type: 'video/mp4',
                    width: 720,
                    height: 1280,
                  },
                ],
              },
            ],
          }),
        );
      }
      if (url === 'https://videos.pexels.com/hd.mp4') {
        return new Response(null, { headers: { 'content-length': '9999999999' } });
      }
      if (url === 'https://videos.pexels.com/sd.mp4') {
        return new Response(VALID_MP4, { headers: { 'content-type': 'video/mp4' } });
      }
      throw new Error(`Unexpected request: ${url}`);
    };
    const dir = makeTmp();
    const result = await searchStockAssets(
      { query: 'ocean', kind: 'video', provider: 'pexels' },
      { storePath: join(dir, 'absent.json'), env: { PEXELS_API_KEY: 'fixture' }, fetchImpl },
    );
    expect(result.items).toHaveLength(1);
    const item = result.items[0]!;
    expect(item).toMatchObject({
      downloadUrl: 'https://videos.pexels.com/hd.mp4',
      width: 1080,
      height: 1920,
      durationSec: 10,
    });
    await downloadStockAssetToLibrary(
      { item, libraryDirectory: join(dir, 'library') },
      { fetchImpl, env: {} },
    );
    expect(calls).toContain('https://videos.pexels.com/hd.mp4');
    expect(calls).toContain('https://videos.pexels.com/sd.mp4');
    expect(calls).not.toContain('https://127.0.0.1/unsafe.mp4');
    const catalog = JSON.parse(readFileSync(join(dir, 'library', 'catalog.json'), 'utf8'));
    expect(catalog.assets[0].descriptor).toMatchObject({
      width: 720,
      height: 1280,
      mimeType: 'video/mp4',
    });
  });
  it('rejects filesystem errors with fixed messages at the library and credential boundaries', async () => {
    const blockedPath = join(makeTmp(), 'blocked-file');
    writeFileSync(blockedPath, 'fixture');
    const url = 'https://images.pexels.com/photos/5/photo.jpg';
    const item: StockAssetItem = {
      id: 'pexels:image:5',
      provider: 'pexels',
      providerAssetId: '5',
      kind: 'image',
      title: 'Fixture photo',
      author: 'Creator',
      thumbnailToken: 'thumbnail',
      previewToken: 'preview',
      thumbnailUrl: url,
      previewUrl: url,
      downloadUrl: url,
      width: 640,
      height: 480,
      mimeType: 'image/jpeg',
      tags: [],
    };
    await expect(
      downloadStockAssetToLibrary(
        { item, libraryDirectory: join(blockedPath, 'library') },
        {
          fetchImpl: async () =>
            new Response(VALID_JPEG, { headers: { 'content-type': 'image/jpeg' } }),
        },
      ),
    ).rejects.toHaveProperty(
      'message',
      'Failed to save the stock media asset to the local Asset Library.',
    );
    await expect(
      setStockProviderKey('pexels', 'fixture-key', {
        storePath: join(blockedPath, 'stock-providers.json'),
        protector: FAKE_PROTECTOR,
      }),
    ).rejects.toHaveProperty('message', 'Stock provider credential storage failed.');
    expect(readFileSync(blockedPath, 'utf8')).toBe('fixture');
  });

  it('retains bounded stock error details and falls back on arbitrary exception text', () => {
    const fallback = 'Stock asset download failed.';
    for (const message of [
      "EACCES: mkdir '/Volumes/Private Library'",
      "EROFS: rename '/run/user/stock.tmp'",
      'Stock provider returned HTTP 503. /data/private',
    ]) {
      expect(toSafeStockErrorMessage(new Error(message), fallback)).toBe(fallback);
    }
    expect(toSafeStockErrorMessage(new Error('Stock provider returned HTTP 503.'), fallback)).toBe(
      'Stock provider returned HTTP 503.',
    );
    expect(toSafeStockErrorMessage('Stock request was canceled.', fallback)).toBe(
      'Stock request was canceled.',
    );
  });

  it('stores, resolves, and removes provider keys asynchronously without disclosing key characters', async () => {
    const dir = makeTmp();
    const storePath = join(dir, 'stock-providers.json');
    const opts = { storePath, protector: FAKE_PROTECTOR, env: {} };

    expect(listStockProvidersStatus(opts).every((p) => !p.configured)).toBe(true);
    const saved = await setStockProviderKey('pexels', 'px_1234', opts);
    expect(saved.configured).toBe(true);
    expect('maskedKey' in saved).toBe(false);
    expect(readFileSync(storePath, 'utf8')).not.toContain('px_1234');

    const status = listStockProvidersStatus({
      ...opts,
      env: { UNSPLASH_ACCESS_KEY: 'un_env_9999' },
    });
    expect(status.find((p) => p.id === 'pexels')?.source).toBe('stored');
    expect(status.find((p) => p.id === 'unsplash')?.source).toBe('env');

    const removed = await removeStockProviderKey('pexels', opts);
    expect(removed.configured).toBe(false);
  });

  it('enforces strict provider hosts, attribution URL stripping, and full RFC 6890 IPv4/IPv6 reserved blocks', () => {
    expect(
      isAllowedStockMediaUrl('https://images.pexels.com/photos/1/pexels-photo-1.jpeg', 'pexels'),
    ).toBe(true);
    expect(isAllowedStockMediaUrl('https://images.pexels.com:8443/photos/1/a.jpeg', 'pexels')).toBe(
      false,
    );
    expect(
      isAllowedStockMediaUrl('https://cdn.coverr.co/videos/coverr-1/1080p.mp4', 'coverr'),
    ).toBe(true);
    expect(
      isAllowedStockMediaUrl('https://storage.googleapis.com/coverr-main/mp4/a.mp4', 'coverr'),
    ).toBe(false);
    expect(
      isAllowedUnsplashDownloadCallback('https://api.unsplash.com/photos/u-404/download', 'u-404'),
    ).toBe(true);
    expect(
      isAllowedUnsplashDownloadCallback('https://images.pexels.com/photos/u-404/download', 'u-404'),
    ).toBe(false);
    expect(
      sanitizePublicAttributionUrl('unsplash', 'https://unsplash.com/@dan?token=secret#frag'),
    ).toBe('https://unsplash.com/@dan');
    expect(isPrivateOrReservedIp('127.0.0.1')).toBe(true);
    expect(isPrivateOrReservedIp('192.0.2.1')).toBe(true);
    expect(isPrivateOrReservedIp('203.0.113.5')).toBe(true);
    expect(isPrivateOrReservedIp('::ffff:10.0.0.1')).toBe(true);
    expect(isPrivateOrReservedIp('2001:db8::1')).toBe(true);
    expect(isPrivateOrReservedIp('64:ff9b::10.0.0.1')).toBe(true);
    expect(isPrivateOrReservedIp('104.18.12.34')).toBe(false);
  });

  it('searches all 4 providers, rejects mismatched/corrupt containers, fails closed on checksum mismatch, and promotes hidden internal entries', async () => {
    const dir = makeTmp();
    const storePath = join(dir, 'stock-providers.json');
    const libDir = join(dir, 'library');
    const env = {
      PEXELS_API_KEY: 'k-pexels-secret',
      PIXABAY_API_KEY: 'k-pixabay-secret',
      UNSPLASH_ACCESS_KEY: 'k-unsplash-secret',
      COVERR_API_KEY: 'k-coverr-secret',
    };
    let unsplashCallbackFired = false;

    const mockFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url.startsWith('https://api.pexels.com/v1/search')) {
        return new Response(
          JSON.stringify({
            photos: [
              {
                id: 101,
                alt: 'Sunset beach k-pexels-secret',
                photographer: 'Alice',
                width: 1920,
                height: 1080,
                src: {
                  large2x: 'https://images.pexels.com/photos/101/sunset.jpg',
                  medium: 'https://images.pexels.com/photos/101/thumb.jpg',
                },
              },
            ],
          }),
          { status: 200 },
        );
      }
      if (url.startsWith('https://api.pexels.com/videos/search')) {
        return new Response(
          JSON.stringify({
            videos: [
              {
                id: 202,
                duration: 8,
                image: 'https://images.pexels.com/videos/202/thumb.jpg',
                url: 'https://www.pexels.com/video/ocean-waves-202/',
                user: { name: 'Bob' },
                video_files: [
                  {
                    link: 'https://videos.pexels.com/202/hd.mp4',
                    file_type: 'video/mp4',
                    width: 1920,
                    height: 1080,
                  },
                ],
              },
            ],
          }),
          { status: 200 },
        );
      }
      if (url.startsWith('https://pixabay.com/api/videos/')) {
        return new Response(
          JSON.stringify({
            hits: [
              {
                id: 303,
                tags: 'city, night',
                user: 'Carol',
                duration: 12,
                videos: {
                  large: {
                    url: 'https://cdn.pixabay.com/video/303.mp4',
                    width: 1920,
                    height: 1080,
                    thumbnail: 'https://cdn.pixabay.com/video/303.jpg',
                  },
                },
              },
            ],
          }),
          { status: 200 },
        );
      }
      if (url.startsWith('https://pixabay.com/api/')) {
        return new Response(
          JSON.stringify({
            hits: [
              {
                id: 304,
                tags: 'forest, mist',
                user: 'Carol',
                imageWidth: 1600,
                imageHeight: 900,
                largeImageURL: 'https://cdn.pixabay.com/photo/304.jpg',
                webformatURL: 'https://cdn.pixabay.com/photo/304-sm.jpg',
              },
            ],
          }),
          { status: 200 },
        );
      }
      if (url.startsWith('https://api.unsplash.com/search/photos')) {
        return new Response(
          JSON.stringify({
            results: [
              {
                id: 'u-404',
                alt_description: 'Mountain peak',
                width: 2400,
                height: 1600,
                user: { name: 'Dan', links: { html: 'https://unsplash.com/@dan?utm_source=x' } },
                urls: {
                  regular: 'https://images.unsplash.com/photo-404',
                  small: 'https://images.unsplash.com/photo-404-sm',
                },
                links: {
                  html: 'https://unsplash.com/photos/u-404',
                  download_location: 'https://api.unsplash.com/photos/u-404/download',
                },
              },
            ],
          }),
          { status: 200 },
        );
      }
      if (url.startsWith('https://api.unsplash.com/photos/u-404/download')) {
        unsplashCallbackFired = true;
        return new Response(JSON.stringify({ url: 'https://images.unsplash.com/photo-404' }), {
          status: 200,
        });
      }
      if (url.startsWith('https://api.coverr.co/videos')) {
        return new Response(
          JSON.stringify({
            hits: [
              {
                id: 'cov-505',
                title: 'Drone coastline',
                duration: 15,
                max_width: 1920,
                max_height: 1080,
                poster: 'https://cdn.coverr.co/posters/505.jpg',
                urls: {
                  mp4_download: 'https://cdn.coverr.co/videos/505.mp4',
                  mp4_preview: 'https://cdn.coverr.co/videos/505-sm.mp4',
                },
              },
            ],
          }),
          { status: 200 },
        );
      }
      if (url.includes('sunset.jpg')) {
        // Declared PNG with JPEG bytes -> must fail exact MIME compatibility check!
        return new Response(VALID_JPEG, { status: 200, headers: { 'content-type': 'image/png' } });
      }
      if (url.includes('photo-404')) {
        return new Response(VALID_JPEG, { status: 200, headers: { 'content-type': 'image/jpeg' } });
      }
      if (url.includes('505.mp4')) {
        return new Response(VALID_MP4, { status: 200, headers: { 'content-type': 'video/mp4' } });
      }
      return new Response('not found', { status: 404 });
    };

    const res = await searchStockAssets(
      { query: 'nature', kind: 'all', provider: 'all', limit: 12 },
      { storePath, protector: FAKE_PROTECTOR, env, fetchImpl: mockFetch },
    );
    expect(res.providerErrors).toEqual([]);
    const pexelsItem = toPublicStockAssetItem(res.items.find((i) => i.id === 'pexels:image:101')!);
    expect(pexelsItem.title).not.toContain('k-pexels-secret');

    const unsplashItem = res.items.find((i) => i.id === 'unsplash:image:u-404')!;
    expect(unsplashItem.authorUrl).toBe('https://unsplash.com/@dan');
    const preview = await fetchStockPreviewByToken(unsplashItem.thumbnailToken, {
      fetchImpl: mockFetch,
    });
    expect(preview.contentType).toBe('image/jpeg');

    // Exact MIME mismatch (image/png header with JPEG bytes) rejected
    await expect(
      downloadStockAssetToLibrary(
        { stockId: 'pexels:image:101', libraryDirectory: libDir },
        { storePath, protector: FAKE_PROTECTOR, env, fetchImpl: mockFetch },
      ),
    ).rejects.toThrow(/content type did not match/i);

    const dlImg = await downloadStockAssetToLibrary(
      { stockId: 'unsplash:image:u-404', libraryDirectory: libDir },
      { storePath, protector: FAKE_PROTECTOR, env, fetchImpl: mockFetch },
    );
    expect(dlImg.assetId).toMatch(/^joylib-[0-9a-f]{64}$/);
    expect(dlImg.mimeType).toBe('image/jpeg');
    expect(dlImg.alreadyInLibrary).toBe(false);
    expect(dlImg.attributionTracked).toBe(true);
    expect(existsSync(dlImg.absolutePath)).toBe(true);
    expect(unsplashCallbackFired).toBe(true);

    // Fail-closed when existing content-addressed file has corrupted checksum (never overwrite!)
    writeFileSync(dlImg.absolutePath, Buffer.from('corrupt-bytes'));
    await expect(
      downloadStockAssetToLibrary(
        { stockId: 'unsplash:image:u-404', libraryDirectory: libDir },
        { storePath, protector: FAKE_PROTECTOR, env, fetchImpl: mockFetch },
      ),
    ).rejects.toThrow(/unexpected checksum/i);

    // Restore valid bytes and verify hidden internal entry is promoted to visible!
    writeFileSync(dlImg.absolutePath, VALID_JPEG);
    const catalogPath = join(libDir, 'catalog.json');
    const cat = JSON.parse(readFileSync(catalogPath, 'utf8')) as {
      assets: Array<Record<string, unknown>>;
    };
    cat.assets[0] = { ...cat.assets[0], internal: true };
    writeFileSync(catalogPath, JSON.stringify(cat, null, 2));
    const dlPromoted = await downloadStockAssetToLibrary(
      { stockId: 'unsplash:image:u-404', libraryDirectory: libDir },
      { storePath, protector: FAKE_PROTECTOR, env, fetchImpl: mockFetch },
    );
    expect(dlPromoted.alreadyInLibrary).toBe(false);

    const dlVid = await downloadStockAssetToLibrary(
      { stockId: 'coverr:video:cov-505', libraryDirectory: libDir },
      { storePath, protector: FAKE_PROTECTOR, env, fetchImpl: mockFetch },
    );
    expect(dlVid.kind).toBe('video');
    expect(dlVid.mimeType).toBe('video/mp4');
    expect(dlVid.durationUs).toBe(15_000_000);
  });
});

function cursorPhoto(id: number) {
  return { id, src: { large: `https://images.pexels.com/photos/${id}/photo.jpg` } };
}

function cursorVideo(id: number) {
  return {
    id,
    image: `https://images.pexels.com/videos/${id}/thumb.jpg`,
    video_files: [{ link: `https://videos.pexels.com/${id}.mp4`, width: 1280, height: 720 }],
  };
}

describe('desktop stock search cursor', () => {
  const request = { query: 'ocean', limit: 3, searchId: 'search-1' };
  const makePager = (fetchImpl: typeof fetch, now?: () => number) =>
    createStockSearchPager(
      {
        storePath: join(makeTmp(), 'absent.json'),
        env: { PEXELS_API_KEY: 'fixture-only', COVERR_API_KEY: 'cover-fixture' },
        fetchImpl,
      },
      now,
    );

  it('drains mixed media and provider buffers before requesting the next upstream pages', async () => {
    const calls: string[] = [];
    const images = [1, 2, 3, 4, 4, 5, 6, 7, 8].map(cursorPhoto);
    const videos = [21, 22].map(cursorVideo);
    const coverr = [31, 32, 33, 34].map((id) => ({
      id: String(id),
      title: 'Ocean',
      thumbnail: `https://cdn.coverr.co/videos/${id}.jpg`,
      urls: { mp4: `https://cdn.coverr.co/videos/${id}.mp4` },
    }));
    const pager = makePager(async (input) => {
      const url = new URL(String(input));
      const page = Number(url.searchParams.get('page'));
      const isCoverr = url.hostname === 'api.coverr.co';
      const size = Number(url.searchParams.get(isCoverr ? 'page_size' : 'per_page'));
      if (isCoverr) {
        calls.push(`coverr:${page}`);
        return Response.json({ hits: coverr.slice(page * size, (page + 1) * size), pages: 1 });
      }
      const isVideo = url.pathname.includes('/videos/');
      const rows = isVideo ? videos : images;
      calls.push(`${isVideo ? 'video' : 'image'}:${page}`);
      return Response.json({
        [isVideo ? 'videos' : 'photos']: rows.slice((page - 1) * size, page * size),
        total_results: rows.length,
      });
    });

    const first = await pager.search('owner', request);
    expect(first.items).toHaveLength(3);
    const second = await pager.search('owner', { ...request, cursor: first.nextCursor! });
    expect(second.items).toHaveLength(3);
    expect(calls).toEqual(['image:1', 'video:1', 'coverr:0']);
    expect(await pager.search('owner', { ...request, cursor: first.nextCursor! })).toEqual(second);
    const returned = [...first.items, ...second.items].map(({ id }) => id);
    let cursor = second.nextCursor;
    for (let count = 0; cursor && count < 10; count++) {
      const response = await pager.search('owner', { ...request, cursor });
      expect(response.items.length).toBeLessThanOrEqual(request.limit);
      returned.push(...response.items.map(({ id }) => id));
      cursor = response.nextCursor;
    }
    expect(cursor).toBeUndefined();
    expect(returned).toHaveLength(14);
    expect(new Set(returned)).toEqual(
      new Set([
        ...[1, 2, 3, 4, 5, 6, 7, 8].map((id) => `pexels:image:${id}`),
        'pexels:video:21',
        'pexels:video:22',
        ...[31, 32, 33, 34].map((id) => `coverr:video:${id}`),
      ]),
    );
    expect(calls).toEqual(['image:1', 'video:1', 'coverr:0', 'image:2', 'image:3']);
  });

  it('binds tokens to filters and owner and expires them without disclosing tokens', async () => {
    let now = 0;
    const pager = makePager(
      async () =>
        Response.json({
          photos: [201, 202, 203, 204].map(cursorPhoto),
          total_results: 4,
        }),
      () => now,
    );
    const filters = { ...request, provider: 'pexels' as const, kind: 'image' as const };
    const first = await pager.search('owner', filters);
    const next = { ...filters, cursor: first.nextCursor! };
    for (const change of [
      { query: 'coffee' },
      { kind: 'all' as const },
      { limit: 2 },
      { provider: 'all' as const },
      { searchId: 'different' },
    ]) {
      await expect(pager.search('owner', { ...next, ...change })).rejects.toThrow(
        'Stock search expired',
      );
    }
    await expect(pager.search('different owner', next)).rejects.toThrow('Stock search expired');
    now = 10 * 60 * 1000;
    await expect(pager.search('owner', next)).rejects.toThrow('Stock search expired');
  });

  it('retires an unauthorized stream, drains healthy pages, and replays the final page', async () => {
    const calls: string[] = [];
    const pager = makePager(async (input) => {
      const url = new URL(String(input));
      const page = Number(url.searchParams.get('page'));
      const isCoverr = url.hostname === 'api.coverr.co';
      calls.push(`${isCoverr ? 'coverr' : 'pexels'}:${page}`);
      if (!isCoverr) return new Response('fixture-only', { status: 401 });
      return Response.json({
        pages: 3,
        hits: Array.from({ length: 4 }, (_, index) => {
          const id = page * 4 + index + 300;
          return {
            id: String(id),
            thumbnail: `https://cdn.coverr.co/videos/${id}.jpg`,
            urls: { mp4: `https://cdn.coverr.co/videos/${id}.mp4` },
          };
        }),
      });
    });

    const filters = { ...request, kind: 'video' as const, limit: 4 };
    const error = [{ provider: 'pexels', message: 'Invalid or unauthorized API key.' }];
    const first = await pager.search('owner', filters);
    expect(first.items).toHaveLength(4);
    expect(first.providerErrors).toEqual(error);
    const secondRequest = { ...filters, cursor: first.nextCursor! };
    const second = await pager.search('owner', secondRequest);
    expect(second.items).toHaveLength(4);
    expect(second.providerErrors).toEqual(error);
    const finalRequest = { ...filters, cursor: second.nextCursor! };
    const finalPage = await pager.search('owner', finalRequest);
    expect(finalPage.items).toHaveLength(4);
    expect(finalPage.providerErrors).toEqual(error);
    expect(finalPage.nextCursor).toBeUndefined();
    expect(await pager.search('owner', finalRequest)).toEqual(finalPage);
    await expect(pager.search('owner', secondRequest)).rejects.toThrow('Stock search expired');
    expect(calls).toEqual(['pexels:1', 'coverr:0', 'coverr:1', 'coverr:2']);

    const unauthorized = await pager.search('other owner', { ...filters, provider: 'pexels' });
    expect(unauthorized.items).toEqual([]);
    expect(unauthorized.nextCursor).toBeUndefined();
    expect(unauthorized.providerErrors).toEqual(error);
  });

  it('retries the same failed upstream page and recognizes an exact final page', async () => {
    const calls: number[] = [];
    const pager = makePager(async (input) => {
      const page = Number(new URL(String(input)).searchParams.get('page'));
      calls.push(page);
      if (page === 2 && calls.length === 2) return new Response('fixture-only', { status: 429 });
      return Response.json({
        photos: (page === 1 ? [211, 212, 213, 214] : [215, 216, 217, 218]).map(cursorPhoto),
        total_results: 8,
      });
    });
    const filters = { ...request, provider: 'pexels' as const, kind: 'image' as const, limit: 4 };
    const first = await pager.search('owner', filters);
    const failed = await pager.search('owner', { ...filters, cursor: first.nextCursor! });
    expect(failed.items).toEqual([]);
    expect(failed.providerErrors).toEqual([
      { provider: 'pexels', message: 'Rate limit reached. Try again shortly.' },
    ]);
    const retried = await pager.search('owner', { ...filters, cursor: failed.nextCursor! });
    expect(retried.items.map(({ id }) => id)).toEqual(
      [215, 216, 217, 218].map((id) => `pexels:image:${id}`),
    );
    expect(retried.nextCursor).toBeUndefined();
    expect(retried.providerErrors).toEqual([]);
    expect(calls).toEqual([1, 2, 2]);
  });

  it('refreshes buffered and replayed previews after another owner evicts their tokens', async () => {
    let now = 0;
    const calls: string[] = [];
    const fixture = (id: number) => ({
      id: String(id),
      poster: `https://cdn.coverr.co/videos/${id}/poster.jpg?signature=test-only`,
      thumbnail: `https://cdn.coverr.co/videos/${id}/thumbnail.jpg?signature=test-only`,
      urls: { mp4: `https://cdn.coverr.co/videos/${id}/preview.mp4?signature=test-only` },
    });
    const pager = makePager(
      async (input) => {
        const url = new URL(String(input));
        const query = url.searchParams.get('query');
        const page = Number(url.searchParams.get('page'));
        const pageSize = Number(url.searchParams.get('page_size'));
        calls.push(`${query}:${page}`);
        if (query === 'ocean')
          return Response.json({ pages: 1, hits: [901, 902, 903, 904].map(fixture) });
        const base = query === 'eviction-1' ? 1000 : 2000;
        return Response.json({
          pages: 14,
          hits: Array.from({ length: pageSize }, (_, index) =>
            fixture(base + page * pageSize + index),
          ),
        });
      },
      () => now,
    );
    const filters = { ...request, kind: 'video' as const, provider: 'coverr' as const, limit: 1 };

    const evict = async (round: number) => {
      const churn = {
        ...filters,
        query: `eviction-${round}`,
        searchId: `churn-${round}`,
        limit: 30,
      };
      let page = await pager.search('other-owner', churn);
      for (let count = 1; count < 14; count++) {
        expect(page.items).toHaveLength(30);
        expect(page.nextCursor).toBeDefined();
        page = await pager.search('other-owner', { ...churn, cursor: page.nextCursor! });
      }
      expect(page.items).toHaveLength(30);
      expect(page.nextCursor).toBeUndefined();
      // 420 unrelated results register 1260 distinct URL bindings, exceeding the cache's 1200.
    };
    const expectBoundTokens = (item: StockAssetItem, id: number) => {
      const { poster, thumbnail, urls } = fixture(id);
      expect(resolveStockPreviewToken(item.thumbnailToken)).toEqual({
        provider: 'coverr',
        kind: 'image',
        url: poster,
      });
      expect(resolveStockPreviewToken(item.thumbnailFallbackToken!)).toEqual({
        provider: 'coverr',
        kind: 'image',
        url: thumbnail,
      });
      expect(resolveStockPreviewToken(item.previewToken)).toEqual({
        provider: 'coverr',
        kind: 'video',
        url: urls.mp4,
      });
      const publicItem = toPublicStockAssetItem(item);
      expect(JSON.stringify(publicItem)).not.toContain('signature=');
      expect(publicItem).not.toHaveProperty('thumbnailFallbackUrl');
      expect(publicItem.thumbnailFallbackToken).toBe(item.thumbnailFallbackToken);
    };

    const first = await pager.search('owner', filters);
    expectBoundTokens(first.items[0]!, 901);
    await evict(1);
    expect(resolveStockPreviewToken(first.items[0]!.thumbnailToken)).toBeUndefined();
    const secondRequest = { ...filters, cursor: first.nextCursor! };
    const second = await pager.search('owner', secondRequest);
    expectBoundTokens(second.items[0]!, 902);
    await evict(2);
    expect(resolveStockPreviewToken(second.items[0]!.thumbnailFallbackToken!)).toBeUndefined();

    const replay = await pager.search('owner', secondRequest);
    expect(replay.nextCursor).toBe(second.nextCursor);
    expect(replay.items[0]!.thumbnailToken).not.toBe(second.items[0]!.thumbnailToken);
    expectBoundTokens(replay.items[0]!, 902);
    const third = await pager.search('owner', { ...filters, cursor: replay.nextCursor! });
    const final = await pager.search('owner', { ...filters, cursor: third.nextCursor! });
    expect([first, replay, third, final].flatMap((page) => page.items.map(({ id }) => id))).toEqual(
      [901, 902, 903, 904].map((id) => `coverr:video:${id}`),
    );
    expect(final.nextCursor).toBeUndefined();
    expect(calls.filter((call) => call.startsWith('ocean:'))).toEqual(['ocean:0']);
    now = 10 * 60 * 1000;
    await expect(pager.search('owner', { ...filters, cursor: third.nextCursor! })).rejects.toThrow(
      'Stock search expired',
    );
  });

  it('cancels a pending session and ignores data returned by a stale provider response', async () => {
    let finish!: (response: Response) => void;
    let activeSignal: AbortSignal | undefined;
    const pager = makePager(async (_input, init) => {
      activeSignal = init?.signal ?? undefined;
      return new Promise((resolve) => {
        finish = resolve;
      });
    });
    const pending = pager.search('owner', { ...request, kind: 'image', provider: 'pexels' });
    expect(pager.cancel('other', request.searchId)).toBe(false);
    expect(pager.cancel('owner', request.searchId)).toBe(true);
    expect(activeSignal?.aborted).toBe(true);
    finish(Response.json({ photos: [221, 222, 223, 224].map(cursorPhoto), total_results: 4 }));
    await expect(pending).rejects.toThrow();
  });
});
