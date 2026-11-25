// @vitest-environment node
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { localMediaResponse } from './local-media-response.js';

describe('localMediaResponse', () => {
  let root: string;
  let file: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'joy-media-response-'));
    file = join(root, 'sample.mp4');
    writeFileSync(file, '0123456789');
  });

  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it.each([
    ['bytes=2-4', '234', 'bytes 2-4/10'],
    ['bytes=7-', '789', 'bytes 7-9/10'],
    ['bytes=7-100', '789', 'bytes 7-9/10'],
    ['bytes=-2', '89', 'bytes 8-9/10'],
  ])('returns exact media bytes and range headers for %s', async (range, body, contentRange) => {
    const response = localMediaResponse(file, 'video/mp4', 'GET', range);
    expect(response.status).toBe(206);
    expect(response.headers.get('content-range')).toBe(contentRange);
    expect(response.headers.get('content-length')).toBe(String(body.length));
    expect(response.headers.get('content-type')).toBe('video/mp4');
    expect(response.headers.get('accept-ranges')).toBe('bytes');
    expect(await response.text()).toBe(body);
  });

  it('serves the full body and announces the same length on HEAD', async () => {
    const full = localMediaResponse(file, 'audio/mp4', 'GET', null);
    const head = localMediaResponse(file, 'audio/mp4', 'HEAD', null);
    expect(full.status).toBe(200);
    expect(head.status).toBe(200);
    expect(head.headers.get('content-length')).toBe('10');
    expect(head.headers.get('content-type')).toBe('audio/mp4');
    expect(head.body).toBeNull();
    expect(await full.text()).toBe('0123456789');
  });

  it.each(['bytes=10-', 'bytes=9-8', 'bytes=-0', 'bytes=0-2,4-6'])(
    'refuses unsatisfiable ranges with the representation length for %s',
    (range) => {
      const response = localMediaResponse(file, 'video/mp4', 'GET', range);
      expect(response.status).toBe(416);
      expect(response.headers.get('content-range')).toBe('bytes */10');
      expect(response.body).toBeNull();
    },
  );

  it('handles missing and zero-length files without trying to stream them', () => {
    expect(localMediaResponse(join(root, 'missing.mp4'), 'video/mp4', 'GET', null).status).toBe(
      404,
    );
    writeFileSync(file, '');
    expect(localMediaResponse(file, 'video/mp4', 'GET', 'bytes=0-').status).toBe(416);
    const blank = localMediaResponse(file, 'video/mp4', 'GET', null);
    expect(blank.body).toBeNull();
    expect(blank.headers.get('content-length')).toBe('0');
  });
});
