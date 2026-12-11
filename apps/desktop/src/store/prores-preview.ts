import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdtemp, realpath, rm, stat, statfs, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { ReadableStream as NodeReadableStream } from 'node:stream/web';
import type { SavedOriginalRequest } from './saved-folder-original.js';
import type { createSavedFolderOriginalControl } from './saved-folder-original-service.js';
import { localMediaResponse } from '../main/local-media-response.js';

// Derivatives are private and never enter the original or export registries.
const MAX_OUTPUT = 1024 * 1024 * 1024;
const MAX_ACTIVE = 2;
const MAX_ENTRIES = 8;
const TIMEOUT_MS = 30 * 60_000;
type Originals = ReturnType<typeof createSavedFolderOriginalControl>;
type Entry = {
  projectId: string;
  token: string;
  directory: string;
  sourceToken: string;
  controller: AbortController;
  sourceSha256: string;
  sha256: string;
  bytes: number;
  path: string;
  readers: Set<Promise<void>>;
};

async function command(program: string, args: string[], signal: AbortSignal): Promise<string> {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const child = spawn(program, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
    let output = '',
      failed = false;
    const abort = () => {
      failed = true;
      child.kill();
    };
    signal.addEventListener('abort', abort, { once: true });
    if (signal.aborted) abort();
    child.stdout.on('data', (chunk: Buffer) => {
      output += chunk.toString();
      if (output.length > 64 * 1024) abort();
    });
    child.on('error', () => {
      failed = true;
    });
    child.on('close', (code) => {
      signal.removeEventListener('abort', abort);
      if (failed || code !== 0) reject(new Error('Preview conversion failed'));
      else resolve(output);
    });
  });
}

/** ffprobe output is consumed incrementally; long clips do not accumulate packet lists. */
async function packetSpan(path: string, stream: 'v:0' | 'a:0', signal: AbortSignal) {
  signal.throwIfAborted();
  return new Promise<{ start: number; end: number }>((resolve, reject) => {
    const child = spawn(
      'ffprobe',
      [
        '-v',
        'error',
        '-select_streams',
        stream,
        '-show_packets',
        '-show_entries',
        'packet=pts_time,duration_time',
        '-of',
        'csv=p=0',
        path,
      ],
      { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] },
    );
    let pending = '',
      start = Infinity,
      end = -Infinity,
      failed = false;
    const abort = () => {
      failed = true;
      child.kill();
    };
    const line = (value: string) => {
      if (!value.trim()) return;
      const fields = value.split(',');
      const pts = Number(fields[0]),
        duration = Number(fields[1]);
      if (
        !fields[0] ||
        !fields[1] ||
        !Number.isFinite(pts) ||
        !Number.isFinite(duration) ||
        duration < 0
      ) {
        abort();
        return;
      }
      start = Math.min(start, pts);
      end = Math.max(end, pts + duration);
    };
    signal.addEventListener('abort', abort, { once: true });
    if (signal.aborted) abort();
    child.stdout.on('data', (chunk: Buffer) => {
      pending += chunk.toString();
      const lines = pending.split('\n');
      pending = lines.pop()!;
      if (pending.length > 4096) abort();
      for (const value of lines) line(value);
    });
    child.on('error', () => {
      failed = true;
    });
    child.on('close', (code) => {
      signal.removeEventListener('abort', abort);
      if (pending) line(pending);
      if (failed || code !== 0 || !Number.isFinite(start) || end <= start)
        reject(new Error('Cannot verify preview timing'));
      else resolve({ start, end });
    });
  });
}

/** Owns source leases and private seekable derivative files. Paths stay in the main process. */
export class ProresPreviewController {
  private readonly entries = new Map<string, Entry>();
  private readonly pending = new Map<AbortController, string>();
  private readonly tasks = new Map<Promise<unknown>, string>();
  private closed = false;
  constructor(
    private readonly originals: Originals,
    private readonly scratchRoot?: string,
  ) {}

  prepare(projectId: string, request: SavedOriginalRequest, expectedSha256: string) {
    if (
      this.closed ||
      this.pending.size >= MAX_ACTIVE ||
      this.pending.size + this.entries.size >= MAX_ENTRIES ||
      !/^[a-f0-9]{64}$/u.test(expectedSha256)
    )
      return Promise.resolve({ kind: 'unavailable' } as const);
    const controller = new AbortController();
    this.pending.set(controller, projectId);
    const task = this.run(projectId, request, expectedSha256, controller);
    this.tasks.set(task, projectId);
    void task.finally(() => this.tasks.delete(task)).catch(() => undefined);
    return task;
  }

  private async run(
    projectId: string,
    request: SavedOriginalRequest,
    expectedSha256: string,
    controller: AbortController,
  ) {
    const timeout = setTimeout(() => controller.abort(), TIMEOUT_MS);
    let directory: string | undefined,
      sourceToken: string | undefined,
      retained = false;
    try {
      const source = await this.originals.open(projectId, request);
      if (source.kind !== 'opened' || !('token' in source)) return { kind: 'unavailable' } as const;
      if (source.sha256 !== expectedSha256 || !source.mimeType.startsWith('video/')) {
        await this.originals.release(projectId, source.token);
        return { kind: 'unavailable' } as const;
      }
      sourceToken = source.token;
      controller.signal.throwIfAborted();
      const scratch = await realpath(this.scratchRoot ?? tmpdir());
      const space = await statfs(scratch, { bigint: true });
      if (space.bavail * space.bsize < BigInt(source.bytes + MAX_OUTPUT + 256 * 1024 * 1024))
        throw new Error('Insufficient preview staging space');
      directory = await mkdtemp(join(scratch, 'joy-prores-preview-'));
      const original = join(directory, 'original.mov');
      const url = 'joy-media-app://renderer/_joy-saved-folder-original/' + sourceToken;
      const response = await this.originals.serve(new Request(url, { signal: controller.signal }));
      if (!response.ok || !response.body) throw new Error('Original unavailable');
      const hash = createHash('sha256');
      let bytes = 0;
      const body = Readable.fromWeb(response.body as NodeReadableStream);
      body.on('data', (block: Buffer) => {
        bytes += block.length;
        hash.update(block);
      });
      await pipeline(body, createWriteStream(original, { flags: 'wx', mode: 0o600 }), {
        signal: controller.signal,
      });
      if (bytes !== source.bytes || hash.digest('hex') !== source.sha256)
        throw new Error('Original changed');
      const inspect = async (file: string) =>
        JSON.parse(
          await command(
            'ffprobe',
            [
              '-v',
              'error',
              '-count_frames',
              '-show_entries',
              'stream=codec_type,codec_name,profile,pix_fmt,nb_read_frames,duration:stream_tags=alpha_mode:format=duration',
              '-of',
              'json',
              file,
            ],
            controller.signal,
          ),
        ) as {
          format?: { duration?: string };
          streams?: Array<{
            codec_type?: string;
            codec_name?: string;
            profile?: string;
            pix_fmt?: string;
            nb_read_frames?: string;
            duration?: string;
            tags?: { alpha_mode?: string };
          }>;
        };
      const probe = await inspect(original);
      const video = probe.streams?.find((stream) => stream.codec_type === 'video');
      if (
        video?.codec_name !== 'prores' ||
        !video.profile?.includes('4444') ||
        !video.pix_fmt?.startsWith('yuva444')
      )
        return { kind: 'unsupported' } as const;
      if (
        !video.nb_read_frames ||
        !/^\d+$/u.test(video.nb_read_frames) ||
        Number(video.nb_read_frames) < 1
      )
        throw new Error('Cannot verify source frames');
      const path = join(directory, 'preview.webm');
      await command(
        'ffmpeg',
        [
          '-hide_banner',
          '-loglevel',
          'error',
          '-nostdin',
          '-copyts',
          '-start_at_zero',
          '-i',
          original,
          '-map',
          '0:v:0',
          '-map',
          '0:a:0?',
          '-fps_mode',
          'passthrough',
          '-c:v',
          'libvpx-vp9',
          '-pix_fmt',
          'yuva420p',
          '-auto-alt-ref',
          '0',
          '-c:a',
          'libopus',
          '-fs',
          String(MAX_OUTPUT),
          '-f',
          'webm',
          path,
        ],
        controller.signal,
      );
      const info = await stat(path);
      if (!info.isFile() || info.size < 1 || info.size >= MAX_OUTPUT - 16 * 1024 * 1024)
        throw new Error('Preview exceeds size limit');
      const converted = await inspect(path);
      const resultVideo = converted.streams?.find((stream) => stream.codec_type === 'video');
      const sourceDuration = Number(probe.format?.duration),
        outputDuration = Number(converted.format?.duration);
      if (
        resultVideo?.codec_name !== 'vp9' ||
        resultVideo.tags?.alpha_mode !== '1' ||
        resultVideo.nb_read_frames !== video.nb_read_frames ||
        !Number.isFinite(sourceDuration) ||
        sourceDuration <= 0 ||
        !Number.isFinite(outputDuration) ||
        Math.abs(sourceDuration - outputDuration) > 0.1 ||
        (probe.streams?.some((stream) => stream.codec_type === 'audio') &&
          !converted.streams?.some(
            (stream) => stream.codec_type === 'audio' && stream.codec_name === 'opus',
          ))
      )
        throw new Error('Incomplete preview conversion');
      const sourceVideo = await packetSpan(original, 'v:0', controller.signal);
      const outputVideo = await packetSpan(path, 'v:0', controller.signal);
      if (
        Math.abs(sourceVideo.end - sourceVideo.start - (outputVideo.end - outputVideo.start)) > 0.04
      )
        throw new Error('Preview video timing differs');
      if (probe.streams?.some((stream) => stream.codec_type === 'audio')) {
        const sourceAudio = await packetSpan(original, 'a:0', controller.signal);
        const outputAudio = await packetSpan(path, 'a:0', controller.signal);
        if (
          Math.abs(sourceAudio.end - sourceAudio.start - (outputAudio.end - outputAudio.start)) >
            0.05 ||
          Math.abs(
            sourceAudio.start - sourceVideo.start - (outputAudio.start - outputVideo.start),
          ) > 0.05
        )
          throw new Error('Preview audio timing differs');
      }
      const digest = createHash('sha256');
      for await (const block of createReadStream(path, { signal: controller.signal }))
        digest.update(block as Buffer);
      const current = await this.originals.serve(
        new Request(url, { method: 'HEAD', signal: controller.signal }),
      );
      if (!current.ok || this.closed) throw new Error('Original changed');
      await unlink(original);
      const token = randomBytes(24).toString('hex');
      const entry: Entry = {
        projectId,
        token,
        directory,
        sourceToken: source.token,
        controller,
        sourceSha256: source.sha256,
        sha256: digest.digest('hex'),
        bytes: info.size,
        path,
        readers: new Set(),
      };
      this.entries.set(token, entry);
      retained = true;
      return {
        kind: 'ready',
        token,
        sourceSha256: entry.sourceSha256,
        sha256: entry.sha256,
        bytes: entry.bytes,
        mimeType: 'video/webm',
      } as const;
    } catch {
      return { kind: 'unavailable' } as const;
    } finally {
      clearTimeout(timeout);
      this.pending.delete(controller);
      if (!retained) {
        if (sourceToken) await this.originals.release(projectId, sourceToken);
        if (directory) await rm(directory, { recursive: true, force: true });
      }
    }
  }

  async access(projectId: string, token: string) {
    const entry = this.entries.get(token);
    if (!entry || entry.projectId !== projectId || entry.controller.signal.aborted)
      return undefined;
    const url = 'joy-media-app://renderer/_joy-saved-folder-original/' + entry.sourceToken;
    const current = await this.originals
      .serve(new Request(url, { method: 'HEAD', signal: entry.controller.signal }))
      .catch(() => undefined);
    return current?.ok && this.entries.get(token) === entry ? entry : undefined;
  }

  async release(projectId: string, token: string) {
    const entry = this.entries.get(token);
    if (!entry || entry.projectId !== projectId) return;
    entry.controller.abort();
    await Promise.allSettled([...entry.readers]);
    await this.originals.release(projectId, entry.sourceToken);
    await rm(entry.directory, { recursive: true, force: true });
    this.entries.delete(token);
  }

  async serve(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const token = /^\/_joy-prores-preview\/([a-f0-9]{48})$/u.exec(url.pathname)?.[1];
    if (
      url.protocol !== 'joy-media-app:' ||
      url.hostname !== 'renderer' ||
      url.port ||
      url.username ||
      url.password ||
      url.search ||
      url.hash ||
      token === undefined ||
      (request.method !== 'GET' && request.method !== 'HEAD')
    )
      return new Response(null, { status: 404 });
    const entry = this.entries.get(token);
    if (!entry || !(await this.access(entry.projectId, token)) || request.signal.aborted)
      return new Response(null, { status: 404 });
    return localMediaResponse(
      entry.path,
      'video/webm',
      request.method,
      request.headers.get('range'),
      {
        expectedBytes: entry.bytes,
        signal: AbortSignal.any([entry.controller.signal, request.signal]),
        onReader: (closed) => {
          entry.readers.add(closed);
          void closed.then(() => entry.readers.delete(closed));
        },
      },
    );
  }

  async revoke() {
    for (const controller of this.pending.keys()) controller.abort();
    await Promise.allSettled([...this.tasks.keys()]);
    await Promise.all(
      [...this.entries.values()].map((entry) => this.release(entry.projectId, entry.token)),
    );
  }

  async close() {
    this.closed = true;
    await this.revoke();
  }

  async releaseProject(projectId: string) {
    for (const [controller, owner] of this.pending) if (owner === projectId) controller.abort();
    await Promise.allSettled(
      [...this.tasks].filter(([, owner]) => owner === projectId).map(([task]) => task),
    );
    await Promise.all(
      [...this.entries.values()]
        .filter((entry) => entry.projectId === projectId)
        .map((entry) => this.release(projectId, entry.token)),
    );
  }
}
