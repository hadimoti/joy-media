import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { link, mkdtemp, open, realpath, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const MAX_OUTPUT = 8 * 1024 * 1024;
const MAX_ENTRIES = 8;

/** Only sources with explicit, well-understood opaque SDR signaling can use the lossy proxy. */
async function assertProxyEligible(source: Uint8Array, signal?: AbortSignal): Promise<void> {
  signal?.throwIfAborted();
  const metadata = await new Promise<string>((resolve, reject) => {
    const child = spawn(
      'ffprobe',
      [
        '-v',
        'error',
        '-protocol_whitelist',
        'pipe',
        '-show_entries',
        'stream=codec_type,codec_name,pix_fmt,color_space,color_transfer,color_primaries,color_range,field_order,sample_aspect_ratio:stream_tags:stream_side_data:format_tags',
        '-of',
        'json',
        'pipe:0',
      ],
      { windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] },
    );
    let output = '',
      failed = false;
    const abort = () => {
      failed = true;
      child.kill();
    };
    const timer = setTimeout(abort, 15_000);
    signal?.addEventListener('abort', abort, { once: true });
    if (signal?.aborted) abort();
    child.stdout.on('data', (bytes: Buffer) => {
      output += bytes.toString();
      if (output.length > 65536) abort();
    });
    child.stdin.on('error', (error: NodeJS.ErrnoException) => {
      // ffprobe may exit after metadata while the remaining pipe bytes are still queued.
      // Exit status and the complete parsed metadata remain mandatory below.
      if (error.code !== 'EPIPE' && error.code !== 'EOF') failed = true;
    });
    child.on('error', () => {
      failed = true;
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
      if (failed || code !== 0) reject(new Error('Unsupported proxy source'));
      else resolve(output);
    });
    child.stdin.end(source);
  });
  let stream: Record<string, unknown>;
  try {
    const parsed = JSON.parse(metadata) as {
      streams?: Array<Record<string, unknown>>;
      format?: { tags?: Record<string, unknown> };
    };
    const videos = parsed.streams?.filter((value) => value.codec_type === 'video');
    if (
      videos?.length !== 1 ||
      Object.keys(parsed.format?.tags ?? {}).some((key) => /alpha|rotate/i.test(key))
    )
      throw new Error();
    stream = videos[0]!;
  } catch {
    throw new Error('Unsupported proxy source');
  }
  const tags = stream.tags as Record<string, unknown> | undefined;
  if (
    !['h264', 'hevc'].includes(String(stream.codec_name)) ||
    !['yuv420p', 'yuv420p10le'].includes(String(stream.pix_fmt)) ||
    stream.color_space !== 'bt709' ||
    stream.color_transfer !== 'bt709' ||
    stream.color_primaries !== 'bt709' ||
    stream.color_range !== 'tv' ||
    stream.field_order !== 'progressive' ||
    stream.sample_aspect_ratio !== '1:1' ||
    (stream.side_data_list !== undefined &&
      (!Array.isArray(stream.side_data_list) || stream.side_data_list.length > 0)) ||
    (tags !== undefined && Object.keys(tags).some((key) => /alpha|rotate/i.test(key)))
  )
    throw new Error('Unsupported proxy source (alpha, color, rotation or format)');
  signal?.throwIfAborted();
}

/** Private per-worker disposable cache. Only verified original bytes enter this class. */
export class FolderProxyCache {
  private directory?: Promise<string>;
  private readonly entries = new Set<string>();
  private readonly ready = new Map<string, string>();
  private readonly reservations = new Map<string, number>();
  private active = 0;

  constructor(
    private readonly scratchRoot?: string,
    private readonly generate: typeof generateFolderProxy = generateFolderProxy,
  ) {}

  async getOrCreate(
    source: Uint8Array,
    sha256: string,
    height: number,
    signal?: AbortSignal,
  ): Promise<Uint8Array> {
    signal?.throwIfAborted();
    if (
      !/^[a-f0-9]{64}$/u.test(sha256) ||
      source.byteLength < 1 ||
      source.byteLength > 32 * 1024 * 1024 ||
      createHash('sha256').update(source).digest('hex') !== sha256 ||
      !Number.isSafeInteger(height) ||
      height < 2 ||
      height > 2160
    )
      throw new Error('Invalid proxy identity');
    await assertProxyEligible(source, signal);
    const key = createHash('sha256')
      .update(JSON.stringify([sha256, height, 'h264', 'video-only', 'passthrough', 4]))
      .digest('hex');
    if (this.active >= 2) throw new Error('Proxy generation busy');
    const cacheable = this.entries.has(key) || this.entries.size < MAX_ENTRIES;
    if (cacheable) {
      this.entries.add(key);
      this.reservations.set(key, (this.reservations.get(key) ?? 0) + 1);
    }
    this.active++;
    try {
      if (!cacheable) return await this.generate(source, height, signal);
      this.directory ??= realpath(this.scratchRoot ?? tmpdir())
        .then((root) => mkdtemp(join(root, 'joy-proxy-')))
        .catch((error) => {
          delete this.directory;
          throw error;
        });
      const dir = await this.directory;
      const target = join(dir, key + '.mp4');
      if (this.ready.has(key))
        try {
          const file = await open(target, 'r');
          try {
            const stat = await file.stat();
            if (!stat.isFile() || stat.size < 1 || stat.size > MAX_OUTPUT)
              throw new Error('Invalid proxy cache entry');
            const cached = Buffer.alloc(stat.size + 1);
            let offset = 0;
            while (offset < cached.length) {
              const { bytesRead } = await file.read(cached, offset, cached.length - offset, offset);
              if (!bytesRead) break;
              offset += bytesRead;
            }
            if (offset !== stat.size) throw new Error('Invalid proxy cache entry');
            signal?.throwIfAborted();
            const bytes = cached.subarray(0, offset);
            if (this.ready.get(key) !== createHash('sha256').update(bytes).digest('hex'))
              throw new Error('Invalid proxy cache entry');
            return bytes;
          } finally {
            await file.close();
          }
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
          this.ready.delete(key);
        }
      const data = await this.generate(source, height, signal);
      signal?.throwIfAborted();
      const temporary = join(dir, randomBytes(16).toString('hex') + '.tmp');
      await writeFile(temporary, data, { flag: 'wx', mode: 0o600 });
      try {
        signal?.throwIfAborted();
        try {
          await link(temporary, target);
          this.ready.set(key, createHash('sha256').update(data).digest('hex'));
        } catch (error) {
          // This request already owns its independently generated bytes. A concurrent
          // winner's cache file is never adopted without the normal digest check.
          if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
          signal?.throwIfAborted();
        }
      } finally {
        await unlink(temporary);
      }
      return data;
    } finally {
      this.active--;
      if (cacheable) {
        const remaining = this.reservations.get(key)! - 1;
        if (remaining) this.reservations.set(key, remaining);
        else {
          this.reservations.delete(key);
          if (!this.ready.has(key)) this.entries.delete(key);
        }
      }
    }
  }
}

export function generateFolderProxy(
  source: Uint8Array,
  height: number,
  signal?: AbortSignal,
  launch: typeof spawn = spawn,
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error('Proxy generation cancelled'));
      return;
    }
    // Avoid reordered H.264 output: the fragmented MP4 duration otherwise
    // truncates the final presented frame of the synthetic VFR fixture.
    const child = launch(
      'ffmpeg',
      [
        '-hide_banner',
        '-loglevel',
        'error',
        '-copyts',
        '-protocol_whitelist',
        'pipe',
        '-i',
        'pipe:0',
        '-map',
        '0:v:0',
        '-an',
        '-vf',
        `scale=-2:'min(ih,${height})':force_divisible_by=2`,
        '-fps_mode',
        'passthrough',
        '-c:v',
        'libx264',
        '-bf',
        '0',
        '-pix_fmt',
        'yuv420p',
        '-avoid_negative_ts',
        'disabled',
        '-movflags',
        'frag_keyframe+delay_moov',
        '-f',
        'mp4',
        'pipe:1',
      ],
      { windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] },
    );
    const chunks: Buffer[] = [];
    let size = 0,
      failed = false;
    const abort = () => {
      failed = true;
      child.kill();
    };
    signal?.addEventListener('abort', abort, { once: true });
    if (signal?.aborted) abort();
    const timer = setTimeout(() => {
      failed = true;
      child.kill();
    }, 60_000);
    child.stdout.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_OUTPUT) {
        failed = true;
        child.kill();
      } else chunks.push(chunk);
    });
    child.stdin.on('error', () => {
      failed = true;
    });
    child.on('error', () => {
      failed = true;
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
      if (failed || code !== 0 || size === 0) reject(new Error('Proxy generation failed'));
      else resolve(Buffer.concat(chunks));
    });
    child.stdin.end(source);
  });
}
