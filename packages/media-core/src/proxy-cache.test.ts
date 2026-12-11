import { describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { ProxyCache } from './proxy-cache.js';
import { FfmpegProxyCache } from './ffmpeg-proxy-cache-node.js';
describe('proxy cache', () => {
  it('deduplicates, profiles, and invalidates source requests', () => {
    const cache = new ProxyCache();
    const low = { maxHeight: 540, videoCodec: 'h264', audioCodec: 'aac' } as const;
    const request = cache.request('sha256:source', low);
    cache.store(request, 'proxy-1');
    expect(cache.lookup('sha256:source', low)).toBe('proxy-1');
    expect(cache.lookup('sha256:source', { ...low, maxHeight: 720 })).toBeUndefined();
    expect(cache.request('sha256:source', low).idempotencyKey).toBe(request.idempotencyKey);
    cache.invalidateSource('sha256:source');
    expect(cache.lookup('sha256:source', low)).toBeUndefined();
  });

  it('generates and rebuilds a playable proxy without changing the synthetic original', () => {
    const fixture = spawnSync(
      'ffmpeg',
      [
        '-hide_banner',
        '-loglevel',
        'error',
        '-f',
        'lavfi',
        '-i',
        'testsrc2=size=160x120:rate=5',
        '-t',
        '1',
        '-c:v',
        'libx264',
        '-movflags',
        'frag_keyframe+empty_moov',
        '-f',
        'mp4',
        'pipe:1',
      ],
      { maxBuffer: 4 * 1024 * 1024 },
    );
    expect(fixture.status).toBe(0);
    const source = fixture.stdout;
    const hash = () => `sha256:${createHash('sha256').update(source).digest('hex')}`;
    const originalHash = hash();
    const profile = { maxHeight: 60, videoCodec: 'h264', audioCodec: 'aac' } as const;
    const cache = new FfmpegProxyCache();
    const proxy = cache.getOrCreate(source, originalHash, profile);
    const probe = spawnSync(
      'ffprobe',
      [
        '-v',
        'error',
        '-select_streams',
        'v:0',
        '-show_entries',
        'stream=codec_name,height',
        '-of',
        'json',
        'pipe:0',
      ],
      { input: proxy },
    );
    expect(probe.status).toBe(0);
    expect(JSON.parse(probe.stdout.toString()).streams).toMatchObject([
      { codec_name: 'h264', height: 60 },
    ]);
    const savedProxy = Buffer.from(proxy);
    proxy.fill(0);
    expect(cache.getOrCreate(source, originalHash, profile)).toEqual(savedProxy);
    cache.clear();
    const rebuilt = cache.getOrCreate(source, originalHash, profile);
    const decoded = spawnSync('ffmpeg', ['-v', 'error', '-i', 'pipe:0', '-f', 'null', '-'], {
      input: rebuilt,
    });
    expect(decoded.status).toBe(0);
    expect(hash()).toBe(originalHash);
    expect(() => cache.getOrCreate(source, 'sha256:wrong', profile)).toThrow('hash mismatch');
    expect(() =>
      cache.getOrCreate(source, originalHash, { ...profile, videoCodec: 'bad' }),
    ).toThrow('unsupported');
  });
});
