// @vitest-environment node
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { localMediaResponse } from './local-media-response.js';

/**
 * The packaged first open of the built-in samples: the renderer's /media/reference files go
 * through the same handler electron-entry.ts registers for joy-media-app://renderer (MP4 and M4A
 * with byte ranges; the PNG goes through net.fetch, which this Node harness cannot run). The
 * checksum and size are the ones the fresh seed records declare (editor-web shipped-samples.ts).
 */
const RENDERER_MEDIA = join(
  import.meta.dirname,
  '..',
  '..',
  '..',
  'editor-web',
  'public',
  'media',
  'reference',
);
const SAMPLES = [
  [
    'asset-intro.mp4',
    'video/mp4',
    '251bfbd224c94447c39fbd8f5d58b58130e9c773e6a304a3de6e74f5325b66a7',
    466_206,
  ],
  [
    'asset-product.mp4',
    'video/mp4',
    '908ad9eaf7bb739fab7565b77126816c333e8d952df0abca08f837b455868484',
    474_001,
  ],
  [
    'asset-outro.mp4',
    'video/mp4',
    '6f2f49088596919d2b406d994e54b896b416a89ed3ffd21d573feedc7bcf20d8',
    439_333,
  ],
  [
    'showcase-audio-asset.m4a',
    'audio/mp4',
    '82e5a58fa07ee030185b67c14d24c9ca14c0919c48be0df92f135c3c0b5ee852',
    184_994,
  ],
] as const;

describe('shipped sample media through the packaged renderer handler', () => {
  it.each(SAMPLES)(
    '%s: full body is the declared file, and a range read answers 206',
    async (name, mimeType, sha256, bytes) => {
      const path = join(RENDERER_MEDIA, name);
      const full = localMediaResponse(path, mimeType, 'GET', null);
      expect(full.status).toBe(200);
      expect(full.headers.get('content-type')).toBe(mimeType);
      expect(full.headers.get('accept-ranges')).toBe('bytes');
      const body = new Uint8Array(await full.arrayBuffer());
      expect(body.byteLength).toBe(bytes);
      expect(createHash('sha256').update(body).digest('hex')).toBe(sha256);
      const range = localMediaResponse(path, mimeType, 'GET', 'bytes=0-1');
      expect(range.status).toBe(206);
      expect(range.headers.get('content-range')).toBe(`bytes 0-1/${bytes}`);
    },
  );
});
