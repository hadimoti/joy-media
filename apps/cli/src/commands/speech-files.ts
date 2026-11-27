import { createHash, randomUUID } from 'node:crypto';
import {
  closeSync,
  constants,
  fstatSync,
  fsyncSync,
  linkSync,
  lstatSync,
  openSync,
  readSync,
  realpathSync,
  writeFileSync,
  type BigIntStats,
} from 'node:fs';
import { open, type FileHandle } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { linkLinuxSpeechStage, openLinuxSpeechStage } from './speech-linux-stage.js';

export const MAX_SPEECH_SOURCE_BYTES = 128 * 1024 * 1024;
const MAX_SPEECH_OUTPUT_BYTES = 32 * 1024 * 1024;
const CHUNK_BYTES = 128 * 1024;
const SHA256 = /^[a-f0-9]{64}$/u;
const INPUT_OPEN_FLAGS =
  constants.O_RDONLY |
  (process.platform === 'win32' ? 0 : (constants.O_NONBLOCK ?? 0) | (constants.O_NOFOLLOW ?? 0));
const WINDOWS_TEMPORARY = (constants as unknown as { readonly UV_FS_O_TEMPORARY?: number })
  .UV_FS_O_TEMPORARY;
const STAGE_OPEN_FLAGS =
  constants.O_RDWR |
  constants.O_CREAT |
  constants.O_EXCL |
  (process.platform === 'win32' ? (WINDOWS_TEMPORARY ?? 0) : 0);

type SpeechFileErrorCode =
  | 'SOURCE_UNAVAILABLE'
  | 'SOURCE_CHANGED'
  | 'INVALID_OUTPUT'
  | 'OUTPUT_EXISTS'
  | 'OUTPUT_UNVERIFIED'
  | 'CANCELED';

const MESSAGES: Readonly<Record<SpeechFileErrorCode, string>> = {
  SOURCE_UNAVAILABLE: 'The speech input must be an available, bounded regular file.',
  SOURCE_CHANGED: 'The speech input or its verified copy changed.',
  INVALID_OUTPUT: 'Choose a new speech output in an existing ordinary directory.',
  OUTPUT_EXISTS: 'The speech output already exists. Choose a new path.',
  OUTPUT_UNVERIFIED:
    'The speech output could not be verified. An unverified file may remain; inspect it before retrying.',
  CANCELED: 'The speech operation was canceled.',
};

export class SpeechFileError extends Error {
  constructor(readonly code: SpeechFileErrorCode) {
    super(MESSAGES[code]);
    this.name = 'SpeechFileError';
  }
}

interface DirectoryIdentity {
  readonly path: string;
  readonly stats: BigIntStats;
}

export interface SpeechWorkspace {
  readonly directory: string;
  readonly output: string;
  publish(
    bytes: Uint8Array,
    expectedSha256: string,
    signal?: AbortSignal,
    beforeCommit?: () => void,
  ): void;
  preserve(): void;
  dispose(): void;
}

function fail(code: SpeechFileErrorCode): never {
  throw new SpeechFileError(code);
}

function checkCancellation(signal?: AbortSignal): void {
  if (signal?.aborted === true) fail('CANCELED');
}

function samePath(left: string, right: string): boolean {
  return process.platform === 'win32' ? left.toLowerCase() === right.toLowerCase() : left === right;
}

function sameIdentity(left: BigIntStats, right: BigIntStats): boolean {
  return left.dev === right.dev && left.ino === right.ino;
}

function sameVersion(left: BigIntStats, right: BigIntStats): boolean {
  return (
    sameIdentity(left, right) &&
    left.size === right.size &&
    left.mtimeNs === right.mtimeNs &&
    left.ctimeNs === right.ctimeNs
  );
}

function directoryIdentity(path: string): DirectoryIdentity {
  const resolved = resolve(path);
  const stats = lstatSync(resolved, { bigint: true });
  if (!stats.isDirectory() || stats.isSymbolicLink() || !samePath(realpathSync(resolved), resolved))
    fail('INVALID_OUTPUT');
  return { path: resolved, stats };
}

function assertDirectory(identity: DirectoryIdentity): void {
  const current = directoryIdentity(identity.path);
  if (!sameIdentity(current.stats, identity.stats)) fail('INVALID_OUTPUT');
}

function regularFile(path: string, code: SpeechFileErrorCode): BigIntStats {
  const info = lstatSync(path, { bigint: true });
  if (!info.isFile() || info.isSymbolicLink() || !samePath(realpathSync(path), path)) fail(code);
  return info;
}

function assertAbsent(path: string): void {
  if (lstatSync(path, { bigint: true, throwIfNoEntry: false }) !== undefined) fail('OUTPUT_EXISTS');
}

function closeQuietly(fd: number | undefined): void {
  if (fd !== undefined) {
    try {
      closeSync(fd);
    } catch {
      // Preserve the classified operation outcome.
    }
  }
}

function hashDescriptor(fd: number, expectedBytes: number): string {
  const hash = createHash('sha256');
  const buffer = Buffer.alloc(Math.min(CHUNK_BYTES, expectedBytes + 1));
  let count = 0;
  for (;;) {
    const read = readSync(fd, buffer, 0, Math.min(buffer.length, expectedBytes + 1 - count), count);
    if (read === 0) break;
    count += read;
    if (count > expectedBytes) fail('INVALID_OUTPUT');
    hash.update(buffer.subarray(0, read));
  }
  if (count !== expectedBytes) fail('INVALID_OUTPUT');
  return hash.digest('hex');
}

/** Recheck the exact catalog-bound original before publishing a derivative. */
export function assertSpeechSourceUnchanged(source: {
  readonly path: string;
  readonly sha256: string;
  readonly bytes: number;
}): void {
  let fd: number | undefined;
  try {
    if (
      !Number.isSafeInteger(source.bytes) ||
      source.bytes < 1 ||
      source.bytes > MAX_SPEECH_SOURCE_BYTES ||
      !SHA256.test(source.sha256)
    )
      fail('SOURCE_CHANGED');
    const path = resolve(source.path);
    const before = regularFile(path, 'SOURCE_CHANGED');
    if (before.size !== BigInt(source.bytes)) fail('SOURCE_CHANGED');
    fd = openSync(path, INPUT_OPEN_FLAGS);
    const opened = fstatSync(fd, { bigint: true });
    if (!opened.isFile() || !sameVersion(before, opened)) fail('SOURCE_CHANGED');
    if (hashDescriptor(fd, source.bytes) !== source.sha256) fail('SOURCE_CHANGED');
    if (
      !sameVersion(before, fstatSync(fd, { bigint: true })) ||
      !sameVersion(before, regularFile(path, 'SOURCE_CHANGED'))
    )
      fail('SOURCE_CHANGED');
  } catch {
    fail('SOURCE_CHANGED');
  } finally {
    closeQuietly(fd);
  }
}

/** Read a bounded UTF-8 script through the same file identity that was inspected. */
export function readSpeechTextFile(path: string, maxBytes: number): string {
  let fd: number | undefined;
  try {
    if (
      typeof path !== 'string' ||
      path.length === 0 ||
      !Number.isSafeInteger(maxBytes) ||
      maxBytes < 1 ||
      maxBytes > MAX_SPEECH_SOURCE_BYTES
    )
      fail('SOURCE_UNAVAILABLE');
    const target = resolve(path);
    const before = regularFile(target, 'SOURCE_UNAVAILABLE');
    if (before.size > BigInt(maxBytes)) fail('SOURCE_UNAVAILABLE');
    fd = openSync(target, INPUT_OPEN_FLAGS);
    const opened = fstatSync(fd, { bigint: true });
    if (!opened.isFile() || !sameVersion(opened, before)) fail('SOURCE_CHANGED');
    const bytes = Buffer.alloc(Number(before.size) + 1);
    let count = 0;
    while (count < bytes.length) {
      const read = readSync(fd, bytes, count, bytes.length - count, count);
      if (read === 0) break;
      count += read;
    }
    const after = fstatSync(fd, { bigint: true });
    if (
      count !== Number(before.size) ||
      !sameVersion(before, after) ||
      !sameVersion(before, regularFile(target, 'SOURCE_CHANGED'))
    )
      fail('SOURCE_CHANGED');
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, count));
  } catch (error) {
    if (error instanceof SpeechFileError) throw error;
    fail('SOURCE_UNAVAILABLE');
  } finally {
    closeQuietly(fd);
  }
}

/** The output is committed by one exclusive hardlink; an existing path is never replaced. */
export function createSpeechWorkspace(output: string, linuxPython?: string): SpeechWorkspace {
  let parent: DirectoryIdentity;
  let destination: string;
  try {
    if (
      typeof output !== 'string' ||
      output.length === 0 ||
      !['win32', 'linux'].includes(process.platform)
    )
      fail('INVALID_OUTPUT');
    destination = resolve(output);
    if (
      process.platform === 'win32' &&
      /[:]|[. ]$|^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/iu.test(basename(destination))
    )
      fail('INVALID_OUTPUT');
    parent = directoryIdentity(dirname(destination));
    assertAbsent(destination);
  } catch (error) {
    if (error instanceof SpeechFileError) throw error;
    fail('INVALID_OUTPUT');
  }
  let disposed = false;
  let published = false;
  let terminalFailure: 'INVALID_OUTPUT' | 'OUTPUT_UNVERIFIED' | undefined;
  const assertOwned = () => {
    if (disposed) fail('INVALID_OUTPUT');
    assertDirectory(parent);
  };
  return {
    directory: parent.path,
    output: destination,
    publish(bytes, expectedSha256, signal, beforeCommit) {
      let fd: number | undefined;
      let parentFd: number | undefined;
      let stageIdentity: BigIntStats | undefined;
      let linkAttempted = false;
      let linked = false;
      let beforeCommitFailed = false;
      const stage = join(parent.path, `.joy-speech-publication-${randomUUID()}.tmp`);
      try {
        checkCancellation(signal);
        assertOwned();
        if (published) fail('OUTPUT_EXISTS');
        if (terminalFailure !== undefined) fail(terminalFailure);
        assertAbsent(destination);
        if (
          !SHA256.test(expectedSha256) ||
          bytes.byteLength < 1 ||
          bytes.byteLength > MAX_SPEECH_OUTPUT_BYTES ||
          createHash('sha256').update(bytes).digest('hex') !== expectedSha256
        )
          fail('INVALID_OUTPUT');
        if (process.platform === 'win32' && WINDOWS_TEMPORARY === undefined) fail('INVALID_OUTPUT');
        if (process.platform === 'linux') {
          if (linuxPython === undefined) fail('INVALID_OUTPUT');
          parentFd = openSync(
            parent.path,
            constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
          );
          const heldParent = fstatSync(parentFd, { bigint: true });
          if (!heldParent.isDirectory() || !sameIdentity(heldParent, parent.stats))
            fail('INVALID_OUTPUT');
          fd = openLinuxSpeechStage(`/proc/self/fd/${parentFd}`);
        } else {
          fd = openSync(stage, STAGE_OPEN_FLAGS, 0o600);
        }
        stageIdentity = fstatSync(fd, { bigint: true });
        if (!stageIdentity.isFile() || stageIdentity.size !== 0n) fail('INVALID_OUTPUT');
        writeFileSync(fd, bytes);
        fsyncSync(fd);
        const written = fstatSync(fd, { bigint: true });
        if (
          !sameIdentity(written, stageIdentity) ||
          written.size !== BigInt(bytes.byteLength) ||
          hashDescriptor(fd, bytes.byteLength) !== expectedSha256 ||
          !sameVersion(written, fstatSync(fd, { bigint: true })) ||
          (process.platform !== 'linux' &&
            !sameVersion(written, regularFile(stage, 'INVALID_OUTPUT')))
        )
          fail('INVALID_OUTPUT');
        assertOwned();
        assertAbsent(destination);
        checkCancellation(signal);
        try {
          beforeCommit?.();
        } catch (error) {
          beforeCommitFailed = true;
          throw error;
        }
        checkCancellation(signal);
        // Link is the cancellation commit point; success also requires destination readback.
        linkAttempted = true;
        if (process.platform === 'linux') {
          if (linuxPython === undefined || parentFd === undefined) fail('INVALID_OUTPUT');
          linkLinuxSpeechStage(linuxPython, fd, parentFd, basename(destination));
        } else {
          linkSync(stage, destination);
        }
        linked = true;
        assertOwned();
        const retained = fstatSync(fd, { bigint: true });
        const installed = regularFile(destination, 'INVALID_OUTPUT');
        if (
          !sameIdentity(retained, written) ||
          !sameIdentity(installed, written) ||
          retained.size !== BigInt(bytes.byteLength) ||
          installed.size !== BigInt(bytes.byteLength) ||
          hashDescriptor(fd, bytes.byteLength) !== expectedSha256
        )
          fail('INVALID_OUTPUT');
        const verified = fstatSync(fd, { bigint: true });
        if (
          !sameVersion(retained, verified) ||
          !sameVersion(verified, regularFile(destination, 'INVALID_OUTPUT'))
        )
          fail('INVALID_OUTPUT');
        assertOwned();
        published = true;
      } catch (error) {
        if (beforeCommitFailed) throw error;
        if (linkAttempted) {
          if (!linked && (error as NodeJS.ErrnoException).code === 'EEXIST') fail('OUTPUT_EXISTS');
          // A pathname cannot be atomically unlinked only if it still names our inode.
          // Preserve uncertain output and workspace instead of deleting a replacement.
          terminalFailure = 'OUTPUT_UNVERIFIED';
          fail(terminalFailure);
        }
        if (error instanceof SpeechFileError) throw error;
        if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
          fail('OUTPUT_EXISTS');
        }
        fail('INVALID_OUTPUT');
      } finally {
        // The Windows stage is deleted by its held handle; Linux uses no name.
        closeQuietly(fd);
        closeQuietly(parentFd);
      }
    },
    preserve() {
      // There is no directory or foreign pathname to clean up.
    },
    dispose() {
      disposed = true;
    },
  };
}

export interface HeldSpeechSource {
  readonly fd: number;
  readonly path: string;
  close(): Promise<void>;
}

/** Hold and verify the registered original; the worker copies from this descriptor. */
export async function retainSpeechSource(
  source: { readonly path: string; readonly sha256: string; readonly bytes: number },
  directory: string,
  signal?: AbortSignal,
): Promise<HeldSpeechSource> {
  let input: FileHandle | undefined;
  try {
    checkCancellation(signal);
    if (
      !['linux', 'win32'].includes(process.platform) ||
      !Number.isSafeInteger(source.bytes) ||
      source.bytes < 1 ||
      source.bytes > MAX_SPEECH_SOURCE_BYTES ||
      !SHA256.test(source.sha256)
    )
      fail('SOURCE_UNAVAILABLE');
    const sourcePath = resolve(source.path);
    const before = regularFile(sourcePath, 'SOURCE_UNAVAILABLE');
    if (before.size !== BigInt(source.bytes)) fail('SOURCE_CHANGED');
    const parent = directoryIdentity(directory);
    try {
      input = await open(sourcePath, INPUT_OPEN_FLAGS);
    } catch (error) {
      checkCancellation(signal);
      if (['ENOENT', 'ENOTDIR', 'ELOOP'].includes((error as NodeJS.ErrnoException).code ?? ''))
        fail('SOURCE_CHANGED');
      throw error;
    }
    const opened = await input.stat({ bigint: true });
    if (!opened.isFile() || !sameVersion(before, opened)) fail('SOURCE_CHANGED');
    const hash = createHash('sha256');
    const buffer = Buffer.alloc(CHUNK_BYTES);
    let count = 0;
    for (;;) {
      checkCancellation(signal);
      const { bytesRead } = await input.read(
        buffer,
        0,
        Math.min(buffer.length, source.bytes + 1 - count),
        count,
      );
      if (bytesRead === 0) break;
      count += bytesRead;
      if (count > source.bytes) fail('SOURCE_CHANGED');
      hash.update(buffer.subarray(0, bytesRead));
    }
    if (
      count !== source.bytes ||
      hash.digest('hex') !== source.sha256 ||
      !sameVersion(before, await input.stat({ bigint: true })) ||
      !sameVersion(before, regularFile(sourcePath, 'SOURCE_CHANGED'))
    )
      fail('SOURCE_CHANGED');
    assertDirectory(parent);
    checkCancellation(signal);
    const held = input;
    input = undefined;
    let closing: Promise<void> | undefined;
    return {
      fd: held.fd,
      path: sourcePath,
      close() {
        closing ??= held.close();
        return closing;
      },
    };
  } catch (error) {
    if (error instanceof SpeechFileError) throw error;
    if (signal?.aborted === true) fail('CANCELED');
    return fail('SOURCE_UNAVAILABLE');
  } finally {
    await input?.close().catch(() => undefined);
  }
}
