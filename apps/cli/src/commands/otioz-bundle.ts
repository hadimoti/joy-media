import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { constants } from 'node:fs';
import { lstat, open, realpath } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { Zip, ZipPassThrough } from 'fflate';

// ZIP32 only: bounded below its size and entry-count limits. Media is stored,
// not compressed, and both input and output are processed in bounded chunks.
export const MAX_OTIOZ_MEDIA_BYTES = 2 * 1024 * 1024 * 1024;
export const MAX_OTIOZ_ASSETS = 256;
const MAX_OTIO_BYTES = 1024 * 1024;
const MAX_ARCHIVE_BYTES = MAX_OTIOZ_MEDIA_BYTES + MAX_OTIO_BYTES + MAX_OTIOZ_ASSETS * 512 + 65536;
const CHUNK_BYTES = 1024 * 1024;

/** Resolve the existing parent before creating any stage, including junction aliases. */
export async function otiozOutsideProject(
  projectRoot: string,
  destination: string,
): Promise<string> {
  const root = await realpath(projectRoot);
  const parent = await realpath(dirname(resolve(destination)));
  const child = relative(root, parent);
  if (child === '' || (!isAbsolute(child) && child !== '..' && !child.startsWith(`..${sep}`)))
    throw new Error('Choose an OTIOZ destination outside the saved project folder.');
  return join(parent, basename(destination));
}

export interface OtiozOwnedMedia {
  readonly assetId: string;
  /** Already source-bound private copy; never serialized in the archive. */
  readonly path: string;
  readonly sha256: string;
  readonly bytes: number;
  /** Extension obtained from a verified media-type probe, not the source path. */
  readonly extension: 'mp4' | 'mov';
}

/** Inspect only a verified private copy; never derive archive names from its path. */
export async function probeOtiozMedia(path: string, signal?: AbortSignal): Promise<'mp4' | 'mov'> {
  signal?.throwIfAborted();
  const output = await new Promise<string>((resolve, reject) => {
    const child = spawn(
      'ffprobe',
      [
        '-v',
        'error',
        '-protocol_whitelist',
        'file,pipe',
        '-show_entries',
        'format=format_name:format_tags=major_brand:stream=codec_type',
        '-of',
        'json',
        path,
      ],
      { shell: false, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] },
    );
    let text = '';
    let failed = false;
    const timeout = setTimeout(() => {
      failed = true;
      child.kill();
    }, 15_000);
    const abort = () => {
      failed = true;
      child.kill();
    };
    signal?.addEventListener('abort', abort, { once: true });
    if (signal?.aborted) abort();
    child.stdout.on('data', (chunk: Buffer) => {
      text += chunk.toString('utf8');
      if (text.length > 65536) {
        failed = true;
        child.kill();
      }
    });
    child.once('error', () => {
      failed = true;
    });
    child.once('close', (code) => {
      clearTimeout(timeout);
      signal?.removeEventListener('abort', abort);
      if (signal?.aborted) {
        reject(signal.reason);
        return;
      }
      if (failed || code !== 0) {
        reject(new Error('The verified original media type could not be checked.'));
        return;
      }
      resolve(text);
    });
  });
  let probe: {
    format?: { format_name?: string; tags?: { major_brand?: string } };
    streams?: { codec_type?: string }[];
  };
  try {
    probe = JSON.parse(output) as typeof probe;
  } catch {
    throw new Error('The verified original media type could not be checked.');
  }
  if (
    !probe.format?.format_name?.split(',').includes('mov') ||
    !probe.streams?.some((stream) => stream.codec_type === 'video')
  )
    throw new Error('Only verified MP4 and QuickTime video originals can be bundled.');
  const brand = probe.format.tags?.major_brand;
  if (brand === 'qt  ') return 'mov';
  if (brand && ['isom', 'iso2', 'mp41', 'mp42', 'avc1', 'dash', 'M4V '].includes(brand))
    return 'mp4';
  throw new Error('The verified original has an unsupported video container brand.');
}

/** Write one private staged archive. Caller owns publication and stage cleanup. */
export async function createOtiozBundle(
  outputPath: string,
  cutTimeline: Record<string, unknown>,
  media: readonly OtiozOwnedMedia[],
  signal?: AbortSignal,
): Promise<{ readonly bytes: number; readonly sha256: string; readonly mediaCount: number }> {
  if (media.length < 1 || media.length > MAX_OTIOZ_ASSETS)
    throw new Error('The OTIO bundle has too many or no media assets.');
  const byAsset = new Map<string, OtiozOwnedMedia>();
  const byHash = new Map<string, OtiozOwnedMedia>();
  let total = 0;
  for (const item of media) {
    if (
      !item.assetId ||
      byAsset.has(item.assetId) ||
      !/^[a-f0-9]{64}$/u.test(item.sha256) ||
      !Number.isSafeInteger(item.bytes) ||
      item.bytes < 1 ||
      item.bytes > MAX_OTIOZ_MEDIA_BYTES ||
      !['mp4', 'mov'].includes(item.extension)
    )
      throw new Error('The OTIO bundle media identity is invalid.');
    const same = byHash.get(item.sha256);
    if (same && (same.bytes !== item.bytes || same.extension !== item.extension))
      throw new Error('The OTIO bundle media identities conflict.');
    byAsset.set(item.assetId, item);
    total += item.bytes;
    if (!same) byHash.set(item.sha256, item);
    if (total > MAX_OTIOZ_MEDIA_BYTES)
      throw new Error('The OTIO bundle exceeds its 2 GiB media limit.');
  }
  const timeline = JSON.parse(JSON.stringify(cutTimeline)) as Record<string, unknown>;
  const stack = timeline.tracks as { children?: unknown[] } | undefined;
  const track = stack?.children?.[0] as { children?: unknown[] } | undefined;
  if (
    timeline.OTIO_SCHEMA !== 'Timeline.1' ||
    stack?.children?.length !== 1 ||
    !track ||
    !Array.isArray(track.children) ||
    !track.children.length
  )
    throw new Error('The OTIO bundle timeline is not a supported cut list.');
  const used = new Set<string>();
  for (const raw of track.children) {
    const clip = raw as {
      OTIO_SCHEMA?: unknown;
      active_media_reference_key?: unknown;
      media_references?: Record<string, unknown>;
    };
    const reference = clip?.media_references?.DEFAULT_MEDIA as
      { OTIO_SCHEMA?: unknown; name?: unknown } | undefined;
    if (
      clip?.OTIO_SCHEMA !== 'Clip.2' ||
      clip.active_media_reference_key !== 'DEFAULT_MEDIA' ||
      !clip.media_references ||
      Object.keys(clip.media_references).length !== 1 ||
      reference?.OTIO_SCHEMA !== 'MissingReference.1' ||
      typeof reference.name !== 'string'
    )
      throw new Error('The OTIO bundle contains an unsupported media reference.');
    const item = byAsset.get(reference.name);
    if (!item) throw new Error('A selected original is missing from the OTIO bundle.');
    used.add(item.assetId);
    clip.media_references.DEFAULT_MEDIA = {
      OTIO_SCHEMA: 'ExternalReference.1',
      name: item.assetId,
      target_url: `media/${item.sha256}.${item.extension}`,
    };
  }
  if (used.size !== byAsset.size) throw new Error('The OTIO bundle contains unused media.');
  const content = Buffer.from(JSON.stringify(timeline, null, 2), 'utf8');
  if (content.length > MAX_OTIO_BYTES) throw new Error('The OTIO bundle timeline exceeds 1 MiB.');

  signal?.throwIfAborted();
  const output = await open(outputPath, 'wx', 0o600);
  let archiveBytes = 0;
  let writeFailure: Error | undefined;
  let writes = Promise.resolve();
  const archiveHash = createHash('sha256');
  const zip = new Zip((error, chunk) => {
    if (error) {
      writeFailure ??= error;
      return;
    }
    if (!chunk.length) return;
    archiveBytes += chunk.length;
    if (archiveBytes > MAX_ARCHIVE_BYTES) {
      writeFailure ??= new Error('The OTIO bundle exceeds its size limit.');
      return;
    }
    archiveHash.update(chunk);
    writes = writes
      .then(async () => {
        let offset = 0;
        while (offset < chunk.length) {
          const result = await output.write(chunk, offset, chunk.length - offset, null);
          if (!result.bytesWritten) throw new Error('The OTIO bundle stage could not be written.');
          offset += result.bytesWritten;
        }
      })
      .catch((failure: unknown) => {
        writeFailure ??=
          failure instanceof Error
            ? failure
            : new Error('The OTIO bundle stage could not be written.');
      });
  });
  const flush = async () => {
    await writes;
    if (writeFailure) throw writeFailure;
    signal?.throwIfAborted();
  };
  const addBytes = async (name: string, bytes: Uint8Array) => {
    const entry = new ZipPassThrough(name);
    zip.add(entry);
    entry.push(bytes, true);
    await flush();
  };
  try {
    await addBytes('version.txt', Buffer.from('1.0.0'));
    await addBytes('content.otio', content);
    const writtenHashes = new Set<string>();
    for (const item of media) {
      signal?.throwIfAborted();
      const beforePath = await lstat(item.path);
      if (
        !beforePath.isFile() ||
        beforePath.isSymbolicLink() ||
        beforePath.nlink !== 1 ||
        beforePath.size !== item.bytes
      )
        throw new Error('An OTIO bundle original changed or is unavailable.');
      const source = await open(item.path, constants.O_RDONLY | constants.O_NOFOLLOW);
      try {
        const before = await source.stat();
        if (
          !before.isFile() ||
          before.dev !== beforePath.dev ||
          before.ino !== beforePath.ino ||
          before.size !== item.bytes
        )
          throw new Error('An OTIO bundle original changed before reading.');
        const entry = writtenHashes.has(item.sha256)
          ? undefined
          : new ZipPassThrough(`media/${item.sha256}.${item.extension}`);
        if (entry) zip.add(entry);
        const hash = createHash('sha256');
        let count = 0;
        for (;;) {
          signal?.throwIfAborted();
          const buffer = Buffer.allocUnsafe(CHUNK_BYTES);
          const read = await source.read(buffer, 0, buffer.length, null);
          if (!read.bytesRead) break;
          count += read.bytesRead;
          if (count > item.bytes) throw new Error('An OTIO bundle original changed size.');
          const chunk = buffer.subarray(0, read.bytesRead);
          hash.update(chunk);
          entry?.push(chunk, false);
          await flush();
        }
        const after = await source.stat();
        const afterPath = await lstat(item.path);
        if (
          count !== item.bytes ||
          hash.digest('hex') !== item.sha256 ||
          after.dev !== before.dev ||
          after.ino !== before.ino ||
          after.size !== before.size ||
          after.mtimeMs !== before.mtimeMs ||
          after.ctimeMs !== before.ctimeMs ||
          !afterPath.isFile() ||
          afterPath.isSymbolicLink() ||
          afterPath.dev !== before.dev ||
          afterPath.ino !== before.ino
        )
          throw new Error('An OTIO bundle original changed while reading.');
        entry?.push(new Uint8Array(0), true);
        await flush();
        writtenHashes.add(item.sha256);
      } finally {
        await source.close();
      }
    }
    zip.end();
    await flush();
    await output.sync();
    return { bytes: archiveBytes, sha256: archiveHash.digest('hex'), mediaCount: byHash.size };
  } finally {
    await output.close();
  }
}
