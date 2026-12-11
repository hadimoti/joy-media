import { createHash } from 'node:crypto';
import { constants, type BigIntStats } from 'node:fs';
import { lstat, mkdtemp, open, realpath, rmdir, unlink, type FileHandle } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { SavedOriginalRequest } from './saved-folder-original.js';

interface SpeechIdentity extends SavedOriginalRequest {
  readonly projectId: string;
  readonly bytes: number;
  readonly sha256: string;
  readonly mimeType: string;
}

type CopySavedOriginal = (
  projectId: string,
  request: SavedOriginalRequest,
  signal: AbortSignal,
  write: (block: Uint8Array) => Promise<void>,
) => Promise<SpeechIdentity>;

const MAX_BYTES = 128 * 1024 * 1024;
const MAX_BLOCK = 1024 * 1024;
const MAX_ACTIVE = 4;
let active = 0;
const failure = () => new Error('Saved speech staging unavailable');

// This is deliberately not configurable. Replacing this gate requires verified
// private creation, race-free cleanup, and supervised descriptor ownership.
function privateStagingIsVerified(): boolean {
  return false;
}

/** Main-process prerequisite only; disabled until its security guarantees are verified.
 * This does not attest a transcript or keep the saved revision current after the
 * transfer. scratchRoot is trusted main-process configuration, never renderer input. */
export function createSavedSpeechStaging(copy: CopySavedOriginal, scratchRoot?: string) {
  return async function withSavedSpeechSource<T>(
    projectId: string,
    request: SavedOriginalRequest,
    signal: AbortSignal,
    consume: (source: SpeechIdentity & { readonly sourceFd: number }) => Promise<T>,
  ): Promise<T> {
    if (!privateStagingIsVerified()) throw failure();
    signal.throwIfAborted();
    if (active >= MAX_ACTIVE) throw failure();
    active++;
    let directory: string | undefined;
    let directoryIdentity: BigIntStats | undefined;
    let file: FileHandle | undefined;
    let fileIdentity: BigIntStats | undefined;
    let path: string | undefined;
    try {
      const root = await realpath(scratchRoot ?? tmpdir());
      signal.throwIfAborted();
      directory = await mkdtemp(join(root, 'joy-speech-source-'));
      directoryIdentity = await lstat(directory, { bigint: true });
      if (!directoryIdentity.isDirectory() || directoryIdentity.ino === 0n) throw failure();
      path = join(directory, 'source.bin');
      file = await open(
        path,
        constants.O_CREAT | constants.O_EXCL | constants.O_RDWR | (constants.O_NOFOLLOW ?? 0),
        0o600,
      );
      fileIdentity = await file.stat({ bigint: true });
      if (!fileIdentity.isFile() || fileIdentity.ino === 0n) throw failure();
      let written = 0;
      const identity = await copy(projectId, request, signal, async (block) => {
        signal.throwIfAborted();
        if (
          !(block instanceof Uint8Array) ||
          block.byteLength < 1 ||
          block.byteLength > MAX_BLOCK ||
          written + block.byteLength > MAX_BYTES
        )
          throw failure();
        let offset = 0;
        while (offset < block.byteLength) {
          signal.throwIfAborted();
          const part = await file!.write(
            block,
            offset,
            block.byteLength - offset,
            written + offset,
          );
          if (part.bytesWritten < 1) throw failure();
          offset += part.bytesWritten;
        }
        written += block.byteLength;
        signal.throwIfAborted();
      });
      signal.throwIfAborted();
      if (
        identity.projectId !== projectId ||
        identity.assetId !== request.assetId ||
        identity.revision !== request.revision ||
        !Number.isSafeInteger(identity.bytes) ||
        identity.bytes < 1 ||
        identity.bytes > MAX_BYTES ||
        written !== identity.bytes ||
        !/^[a-f0-9]{64}$/u.test(identity.sha256) ||
        !/^(audio|video)\/[a-z0-9.+-]+$/u.test(identity.mimeType) ||
        identity.mimeType.length > 255
      )
        throw failure();
      const before = await file.stat({ bigint: true });
      if (
        !before.isFile() ||
        before.size !== BigInt(identity.bytes) ||
        before.dev !== fileIdentity.dev ||
        before.ino !== fileIdentity.ino
      )
        throw failure();
      const hash = createHash('sha256');
      const buffer = Buffer.alloc(Math.min(MAX_BLOCK, identity.bytes));
      let position = 0;
      while (position < identity.bytes) {
        signal.throwIfAborted();
        const part = await file.read(
          buffer,
          0,
          Math.min(buffer.length, identity.bytes - position),
          position,
        );
        if (part.bytesRead < 1) throw failure();
        hash.update(buffer.subarray(0, part.bytesRead));
        position += part.bytesRead;
      }
      const after = await file.stat({ bigint: true });
      if (
        after.size !== BigInt(identity.bytes) ||
        after.dev !== before.dev ||
        after.ino !== before.ino ||
        after.mtimeNs !== before.mtimeNs ||
        after.ctimeNs !== before.ctimeNs ||
        hash.digest('hex') !== identity.sha256
      )
        throw failure();
      signal.throwIfAborted();
      const result = await consume({
        projectId,
        revision: identity.revision,
        assetId: identity.assetId,
        bytes: identity.bytes,
        sha256: identity.sha256,
        mimeType: identity.mimeType,
        sourceFd: file.fd,
      });
      signal.throwIfAborted();
      return result;
    } finally {
      let closed = file === undefined;
      try {
        if (file !== undefined) {
          await file.close();
          closed = true;
        }
        // These pathname identity checks are not atomic with removal. This code
        // must remain disabled until replacement-safe cleanup is implemented.
        if (directory !== undefined && directoryIdentity !== undefined) {
          const currentDirectory = await lstat(directory, { bigint: true }).catch(() => undefined);
          if (
            currentDirectory?.isDirectory() &&
            currentDirectory.dev === directoryIdentity.dev &&
            currentDirectory.ino === directoryIdentity.ino
          ) {
            if (path !== undefined && fileIdentity !== undefined) {
              const currentFile = await lstat(path, { bigint: true }).catch(() => undefined);
              if (
                currentFile?.isFile() &&
                currentFile.dev === fileIdentity.dev &&
                currentFile.ino === fileIdentity.ino
              )
                await unlink(path);
            }
            await rmdir(directory).catch((error) => {
              if ((error as NodeJS.ErrnoException).code !== 'ENOTEMPTY') throw error;
            });
          }
        }
      } finally {
        // A failed close cannot prove the descriptor was released; keep its slot reserved.
        if (closed) active--;
      }
    }
  };
}
