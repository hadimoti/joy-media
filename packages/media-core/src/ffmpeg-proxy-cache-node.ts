import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { derivativeCacheKey } from './pipeline.js';
import type { ProxyProfile } from './pipeline.js';

/** An in-memory, disposable proxy cache. Inputs and outputs are bytes, never paths. */
export class FfmpegProxyCache {
  readonly #entries = new Map<string, Buffer>();

  getOrCreate(source: Uint8Array, sourceContentHash: string, profile: ProxyProfile): Buffer {
    if (source.byteLength === 0 || source.byteLength > 64 * 1024 * 1024)
      throw new RangeError('proxy source must be between 1 byte and 64 MiB');
    const actualHash = `sha256:${createHash('sha256').update(source).digest('hex')}`;
    if (sourceContentHash !== actualHash) throw new Error('proxy source hash mismatch');
    if (
      !Number.isSafeInteger(profile.maxHeight) ||
      profile.maxHeight < 2 ||
      profile.maxHeight > 2160 ||
      profile.videoCodec !== 'h264' ||
      profile.audioCodec !== 'aac'
    )
      throw new RangeError('unsupported proxy profile');

    const key = derivativeCacheKey(sourceContentHash, profile);
    const existing = this.#entries.get(key);
    if (existing) return Buffer.from(existing);
    const result = spawnSync(
      'ffmpeg',
      [
        '-hide_banner',
        '-loglevel',
        'error',
        '-protocol_whitelist',
        'pipe',
        '-i',
        'pipe:0',
        '-map',
        '0:v:0',
        '-map',
        '0:a:0?',
        '-vf',
        `scale=-2:'min(ih,${profile.maxHeight})':force_divisible_by=2`,
        '-c:v',
        'libx264',
        '-pix_fmt',
        'yuv420p',
        '-c:a',
        'aac',
        '-movflags',
        'frag_keyframe+empty_moov',
        '-f',
        'mp4',
        'pipe:1',
      ],
      { input: source, maxBuffer: 64 * 1024 * 1024, timeout: 60_000, windowsHide: true },
    );
    if (result.error || result.status !== 0 || result.stdout.length === 0)
      throw new Error('FFmpeg proxy generation failed', { cause: result.error });
    this.#entries.set(key, Buffer.from(result.stdout));
    return Buffer.from(result.stdout);
  }

  clear(): void {
    this.#entries.clear();
  }
}
