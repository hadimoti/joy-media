import { createHash, randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { constants, linkSync } from 'node:fs';
import { lstat, mkdir, open, realpath, rmdir, unlink } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { otiozOutsideProject, probeOtiozMedia } from './otioz-bundle.js';

const MAX_PROBE_BYTES = 8 * 1024 * 1024;
const MAX_FRAMES = 180_000;
export class FcpxmlOutputUnsafeError extends Error {}
type Rate = { numerator: number; denominator: number };
export interface FcpxmlVerifiedMedia {
  readonly assetId: string;
  readonly path: string;
  readonly sha256: string;
  readonly bytes: number;
  readonly relativePath: string;
  readonly width: number;
  readonly height: number;
  readonly frameRate: Rate;
  readonly durationUs: number;
  readonly startUs: 0;
  readonly constantFrameRate: true;
}
function fraction(value: unknown): [bigint, bigint] | undefined {
  if (typeof value !== 'string' || value.length > 32 || !/^[0-9]+\/[0-9]+$/u.test(value))
    return undefined;
  const [a, b] = value.split('/').map(BigInt) as [bigint, bigint];
  return a > 0n && b > 0n && a <= 1_000_000_000n && b <= 1_000_000_000n ? [a, b] : undefined;
}
async function probe(args: string[], signal?: AbortSignal): Promise<string> {
  signal?.throwIfAborted();
  return await new Promise((resolve, reject) => {
    const child = spawn('ffprobe', ['-v', 'error', '-protocol_whitelist', 'file,pipe', ...args], {
      shell: false,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    const chunks: Buffer[] = [];
    let size = 0;
    let failed = false;
    const abort = () => {
      failed = true;
      child.kill();
    };
    const timer = setTimeout(abort, 60_000);
    signal?.addEventListener('abort', abort, { once: true });
    if (signal?.aborted) abort();
    child.stdout.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_PROBE_BYTES) abort();
      else chunks.push(chunk);
    });
    child.once('error', () => {
      failed = true;
    });
    child.once('close', (code) => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
      if (signal?.aborted) {
        reject(signal.reason);
        return;
      }
      if (failed || code !== 0) {
        reject(new Error('Source video could not be verified.'));
        return;
      }
      resolve(Buffer.concat(chunks).toString('utf8'));
    });
  });
}

/** Prove every decoded frame timestamp and duration on one exact zero-based grid. */
export function validateFcpxmlCadence(
  metadata: unknown,
  frames: string,
): { width: number; height: number; frameRate: Rate; durationUs: number } {
  const info = metadata as { streams?: Array<Record<string, unknown>> };
  if (!info || !Array.isArray(info.streams) || info.streams.length !== 1)
    throw new Error('Expected one video stream.');
  const stream = info.streams[0]!;
  const rate = fraction(stream.r_frame_rate),
    avg = fraction(stream.avg_frame_rate),
    timebase = fraction(stream.time_base);
  const count = Number(stream.nb_read_frames),
    durationTicks = Number(stream.duration_ts);
  if (
    !rate ||
    !avg ||
    !timebase ||
    rate[0] * avg[1] !== avg[0] * rate[1] ||
    !Number.isSafeInteger(stream.width) ||
    !Number.isSafeInteger(stream.height) ||
    Number(stream.width) < 1 ||
    Number(stream.height) < 1 ||
    !Number.isSafeInteger(count) ||
    count < 1 ||
    count > MAX_FRAMES ||
    !Number.isSafeInteger(durationTicks) ||
    durationTicks < 1 ||
    stream.start_pts !== 0 ||
    rate[0] > 1_000_000n ||
    rate[1] > 1_000_000n
  )
    throw new Error('Video metadata does not prove a supported frame grid.');
  const numerator = timebase[1] * rate[1],
    denominator = timebase[0] * rate[0];
  if (numerator % denominator !== 0n)
    throw new Error('Video cadence cannot be represented exactly in its timebase.');
  const ticks = numerator / denominator;
  const lines = frames.split(/\r?\n/u).filter(Boolean);
  if (lines.length !== count || BigInt(durationTicks) !== BigInt(count) * ticks)
    throw new Error('Video frame count or duration differs.');
  for (let i = 0; i < lines.length; i++) {
    const [pts, duration] = lines[i]!.split(',');
    if (
      !pts ||
      !duration ||
      pts.length > 20 ||
      duration.length > 20 ||
      !/^\d+$/u.test(pts) ||
      !/^\d+$/u.test(duration) ||
      BigInt(pts) !== BigInt(i) * ticks ||
      BigInt(duration) !== ticks
    )
      throw new Error('Video timestamps or frame durations are not constant.');
  }
  const us = (BigInt(durationTicks) * timebase[0] * 1_000_000n + timebase[1] / 2n) / timebase[1];
  if (us > BigInt(Number.MAX_SAFE_INTEGER))
    throw new Error('Video duration exceeds supported precision.');
  return {
    width: Number(stream.width),
    height: Number(stream.height),
    frameRate: { numerator: Number(rate[0]), denominator: Number(rate[1]) },
    durationUs: Number(us),
  };
}

export async function probeFcpxmlMedia(
  assetId: string,
  path: string,
  sha256: string,
  bytes: number,
  signal?: AbortSignal,
): Promise<FcpxmlVerifiedMedia> {
  const extension = await probeOtiozMedia(path, signal);
  const metadata = JSON.parse(
    await probe(
      [
        '-select_streams',
        'v:0',
        '-count_frames',
        '-show_entries',
        'stream=width,height,r_frame_rate,avg_frame_rate,time_base,start_pts,duration_ts,nb_read_frames',
        '-of',
        'json',
        path,
      ],
      signal,
    ),
  ) as unknown;
  const frames = await probe(
    [
      '-select_streams',
      'v:0',
      '-show_frames',
      '-show_entries',
      'frame=best_effort_timestamp,duration',
      '-of',
      'csv=p=0',
      path,
    ],
    signal,
  );
  return {
    assetId,
    path,
    sha256,
    bytes,
    relativePath: `./media/${sha256}.${extension}`,
    ...validateFcpxmlCadence(metadata, frames),
    startUs: 0,
    constantFrameRate: true,
  };
}

/** Publish Info.fcpxml last, after exclusive directory creation and verified media copies. */
export async function publishFcpxmlDirectory(
  output: string,
  projectRoot: string,
  xml: string,
  media: readonly FcpxmlVerifiedMedia[],
  assertCurrent: () => void,
  signal?: AbortSignal,
): Promise<boolean> {
  signal?.throwIfAborted();
  const safeOutput = async () => {
    try {
      if ((await otiozOutsideProject(projectRoot, output)) !== output) throw new Error('changed');
    } catch {
      signal?.throwIfAborted();
      throw new FcpxmlOutputUnsafeError('Output parent changed.');
    }
  };
  await safeOutput();
  await mkdir(output, { mode: 0o700 });
  const owned = await lstat(output);
  const ownedFiles: Array<{
    path: string;
    dev: number;
    ino: number;
    size?: number;
    mtimeMs?: number;
    ctimeMs?: number;
  }> = [];
  let mediaDir: Awaited<ReturnType<typeof lstat>> | undefined;
  let published = false;
  let cleanupWarning = false;
  const sameDirectory = async (
    path: string,
    expected: Awaited<ReturnType<typeof lstat>>,
  ): Promise<boolean> => {
    try {
      const actual = await lstat(path);
      return (
        actual.isDirectory() &&
        !actual.isSymbolicLink() &&
        actual.dev === expected.dev &&
        actual.ino === expected.ino
      );
    } catch {
      return false;
    }
  };
  try {
    try {
      if ((await realpath(output)) !== output) throw new Error('changed');
    } catch {
      signal?.throwIfAborted();
      throw new FcpxmlOutputUnsafeError('Output directory changed.');
    }
    await safeOutput();
    const dir = join(output, 'media');
    await mkdir(dir, { mode: 0o700 });
    mediaDir = await lstat(dir);
    const hashes = new Set<string>();
    for (const item of media) {
      if (hashes.has(item.sha256)) continue;
      hashes.add(item.sha256);
      signal?.throwIfAborted();
      if (!(await sameDirectory(output, owned)) || !(await sameDirectory(dir, mediaDir)))
        throw new FcpxmlOutputUnsafeError('Output directory changed.');
      const source = await open(item.path, constants.O_RDONLY | constants.O_NOFOLLOW);
      let target: Awaited<ReturnType<typeof open>> | undefined;
      try {
        const targetPath = join(output, item.relativePath.slice(2));
        target = await open(targetPath, 'wx', 0o600);
        const identity = await target.stat();
        ownedFiles.push({ path: targetPath, dev: identity.dev, ino: identity.ino });
        const hash = createHash('sha256');
        let bytes = 0;
        for (;;) {
          signal?.throwIfAborted();
          const data = Buffer.allocUnsafe(1024 * 1024);
          const { bytesRead } = await source.read(data, 0, data.length, null);
          if (!bytesRead) break;
          bytes += bytesRead;
          if (bytes > item.bytes) throw new Error('Source size changed.');
          hash.update(data.subarray(0, bytesRead));
          let pos = 0;
          while (pos < bytesRead) {
            const write = await target.write(data, pos, bytesRead - pos, null);
            if (!write.bytesWritten) throw new Error('Short media write.');
            pos += write.bytesWritten;
          }
        }
        if (bytes !== item.bytes || hash.digest('hex') !== item.sha256)
          throw new Error('Source identity changed.');
        await target.sync();
      } finally {
        await source.close();
        if (target) await target.close();
      }
      const targetPath = join(output, item.relativePath.slice(2));
      const expected = ownedFiles.at(-1)!;
      const check = await open(targetPath, constants.O_RDONLY | constants.O_NOFOLLOW);
      try {
        const before = await check.stat();
        if (
          !before.isFile() ||
          before.dev !== expected.dev ||
          before.ino !== expected.ino ||
          before.size !== item.bytes
        )
          throw new Error('Published media stage changed.');
        const hash = createHash('sha256');
        let count = 0;
        for (;;) {
          signal?.throwIfAborted();
          const data = Buffer.allocUnsafe(1024 * 1024);
          const { bytesRead } = await check.read(data, 0, data.length, null);
          if (!bytesRead) break;
          count += bytesRead;
          if (count > item.bytes) throw new Error('Published media stage changed.');
          hash.update(data.subarray(0, bytesRead));
        }
        const after = await check.stat();
        if (
          count !== item.bytes ||
          hash.digest('hex') !== item.sha256 ||
          after.size !== before.size ||
          after.dev !== before.dev ||
          after.ino !== before.ino ||
          after.mtimeMs !== before.mtimeMs ||
          after.ctimeMs !== before.ctimeMs
        )
          throw new Error('Published media stage changed.');
        expected.size = after.size;
        expected.mtimeMs = after.mtimeMs;
        expected.ctimeMs = after.ctimeMs;
      } finally {
        await check.close();
      }
    }
    const temp = join(output, `.info-${randomUUID()}.tmp`);
    const info = await open(temp, 'wx', 0o600);
    try {
      const identity = await info.stat();
      const file = {
        path: temp,
        dev: identity.dev,
        ino: identity.ino,
        size: 0,
        mtimeMs: 0,
        ctimeMs: 0,
      };
      ownedFiles.push(file);
      await info.writeFile(xml, 'utf8');
      await info.sync();
      const after = await info.stat();
      file.size = after.size;
      file.mtimeMs = after.mtimeMs;
      file.ctimeMs = after.ctimeMs;
    } finally {
      await info.close();
    }
    signal?.throwIfAborted();
    try {
      if (
        !(await sameDirectory(output, owned)) ||
        !(await sameDirectory(dir, mediaDir)) ||
        (await realpath(output)) !== output
      )
        throw new FcpxmlOutputUnsafeError('Output directory changed.');
      await safeOutput();
    } catch {
      signal?.throwIfAborted();
      throw new FcpxmlOutputUnsafeError('Output directory changed.');
    }
    for (const file of ownedFiles) {
      const info = await lstat(file.path);
      if (
        !info.isFile() ||
        info.isSymbolicLink() ||
        info.dev !== file.dev ||
        info.ino !== file.ino ||
        info.size !== file.size ||
        info.mtimeMs !== file.mtimeMs ||
        info.ctimeMs !== file.ctimeMs
      )
        throw new Error('An output stage changed.');
    }
    assertCurrent();
    linkSync(temp, join(output, 'Info.fcpxml'));
    published = true;
  } finally {
    for (const file of ownedFiles.reverse()) {
      if (published && !file.path.endsWith('.tmp')) continue;
      try {
        if (
          !(await sameDirectory(output, owned)) ||
          (dirname(file.path) === join(output, 'media') &&
            mediaDir &&
            !(await sameDirectory(join(output, 'media'), mediaDir)))
        ) {
          cleanupWarning = true;
          continue;
        }
        const stat = await lstat(file.path);
        if (
          stat.isFile() &&
          !stat.isSymbolicLink() &&
          stat.dev === file.dev &&
          stat.ino === file.ino
        )
          await unlink(file.path);
        else cleanupWarning = true;
      } catch {
        cleanupWarning = true;
      }
    }
    if (!published) {
      try {
        const stat = await lstat(join(output, 'media'));
        if (mediaDir && stat.dev === mediaDir.dev && stat.ino === mediaDir.ino)
          await rmdir(join(output, 'media'));
      } catch {
        /* Preserve nonempty or changed directories. */
      }
      try {
        const stat = await lstat(output);
        if (stat.dev === owned.dev && stat.ino === owned.ino) await rmdir(output);
      } catch {
        /* Preserve nonempty or changed directories. */
      }
    }
  }
  return cleanupWarning;
}
