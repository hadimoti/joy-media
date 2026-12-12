import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  downloadStockAssetToLibrary,
  fetchStockPreviewByToken,
  isAllowedStockMediaUrl,
  isAllowedUnsplashDownloadCallback,
  isPrivateOrReservedIp,
  listStockProvidersStatus,
  removeStockProviderKey,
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
