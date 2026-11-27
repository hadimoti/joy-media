import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, readdirSync, unlinkSync } from 'node:fs';
import {
  access,
  link,
  lstat,
  mkdir,
  open,
  rename,
  unlink,
  writeFile,
  type FileHandle,
} from 'node:fs/promises';
import { join } from 'node:path';
import type { LocalAssetRegistration, SqliteLocalAssetStore } from '../store/local-assets.js';

/** Largest original the editor may upload for a local render. */
export const MAX_LOCAL_ORIGINAL_BYTES = 5 * 1024 * 1024 * 1024;

/** Largest piece of an original that one chunked upload message may carry. */
export const MAX_ORIGINAL_CHUNK_BYTES = 16 * 1024 * 1024;

export type StoreOriginalResult =
  { readonly ok: true } | { readonly ok: false; readonly error: string };

export interface LocalOriginalWriter {
  storeOriginal(assetId: string, bytes: Uint8Array): Promise<StoreOriginalResult>;
  /** Stage and verify bytes before atomically publishing the registration. */
  storeRegisteredOriginal?(
    asset: LocalAssetRegistration,
    bytes: Uint8Array,
  ): Promise<StoreOriginalResult>;
  /** Starts a staged copy before its content hash and final asset ID are known. */
  beginOriginalUpload(uploadId: string, expectedBytes: number): Promise<StoreOriginalResult>;
  /**
   * Writes the next piece of a chunked upload. `offset` must equal the bytes already written, and
   * offset 0 starts a new upload, replacing any unfinished one.
   */
  appendOriginalChunk(
    assetId: string,
    offset: number,
    bytes: Uint8Array,
  ): Promise<StoreOriginalResult>;
  /** Checks a finished upload against its registration and commits it under its checksum. */
  finishOriginalUpload(uploadId: string, assetId?: string): Promise<StoreOriginalResult>;
  /** Marks a finished upload as accepted by its caller; the checksum blob is already retained. */
  commitOriginalUpload(uploadId: string): void;
  /** Drops unfinished bytes without deleting a finished checksum blob another asset may share. */
  abortOriginalUpload(uploadId: string): Promise<void>;
  /** Drops every unfinished chunked upload and its temporary file. Called when the app quits. */
  abortAllOriginalUploads(): Promise<void>;
}

/** The message the renderer gets when a write fails. It never carries a file path. */
const STORE_FAILED = 'Original could not be stored';

/** An upload that is still being written in pieces, before it is checked and committed. */
interface PartialUpload {
  readonly path: string;
  readonly handle: FileHandle;
  readonly expectedBytes: number;
  written: number;
}

/**
 * Writes an uploaded original to `directory`, named by its checksum, after checking it against the
 * registration. A write goes to a temporary name first, so a crash never leaves a half file under
 * the final name. A filesystem error gets the fixed message above, because the Node error text
 * carries the full path.
 *
 * A chunked upload is written piece by piece to its own temporary name, and only the finished file
 * is checked and committed, so no piece has to hold the whole original.
 */
export function createLocalOriginalWriter(options: {
  readonly directory: string;
  readonly assets: SqliteLocalAssetStore;
}): LocalOriginalWriter {
  const uploads = new Map<string, PartialUpload>();
  // The last step queued for each asset, so pieces, finish and abort for one asset never interleave.
  const queues = new Map<string, Promise<unknown>>();

  removeStaleUploads(options.directory);

  const discardUpload = async (assetId: string): Promise<void> => {
    const upload = uploads.get(assetId);
    if (upload === undefined) return;
    uploads.delete(assetId);
    await upload.handle.close().catch(() => undefined);
    await unlink(upload.path).catch(() => undefined);
  };

  const startUpload = async (uploadId: string, expectedBytes: number): Promise<boolean> => {
    const path = join(options.directory, `${randomUUID()}.upload`);
    try {
      await mkdir(options.directory, { recursive: true });
      uploads.set(uploadId, {
        path,
        handle: await open(path, 'w'),
        expectedBytes,
        written: 0,
      });
      return true;
    } catch {
      await unlink(path).catch(() => undefined);
      return false;
    }
  };

  /** Runs `step` once every earlier step for this asset has finished. */
  const inOrder = <T>(assetId: string, step: () => Promise<T>): Promise<T> => {
    const previous = queues.get(assetId) ?? Promise.resolve();
    const next = previous.then(step);
    const settled = next.catch(() => undefined);
    queues.set(assetId, settled);
    void settled.then(() => {
      if (queues.get(assetId) === settled) queues.delete(assetId);
    });
    return next;
  };

  return {
    async storeRegisteredOriginal(asset, bytes) {
      if (
        bytes.byteLength !== asset.bytes ||
        createHash('sha256').update(bytes).digest('hex') !== asset.sha256
      )
        return { ok: false, error: 'Original does not match its registration' };
      const target = join(options.directory, `${asset.sha256}.bin`);
      const partial = `${target}.${randomUUID()}.partial`;
      try {
        await mkdir(options.directory, { recursive: true });
        const directory = await lstat(options.directory);
        if (!directory.isDirectory() || directory.isSymbolicLink())
          throw new Error('unsafe directory');
        const staged = await open(partial, 'wx');
        try {
          await staged.writeFile(bytes);
        } finally {
          await staged.close();
        }
        try {
          await link(partial, target);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
        }
        await unlink(partial);
        const before = await lstat(target);
        if (!before.isFile() || before.isSymbolicLink()) throw new Error('unsafe target');
        const handle = await open(target, 'r');
        try {
          const opened = await handle.stat();
          if (opened.dev !== before.dev || opened.ino !== before.ino || opened.size !== asset.bytes)
            throw new Error('changed target');
          const hash = createHash('sha256');
          for await (const chunk of handle.createReadStream({ autoClose: false }))
            hash.update(chunk);
          if (hash.digest('hex') !== asset.sha256) throw new Error('changed target');
          const latest = await lstat(target);
          const latestDirectory = await lstat(options.directory);
          if (
            !latest.isFile() ||
            latest.isSymbolicLink() ||
            latest.dev !== opened.dev ||
            latest.ino !== opened.ino ||
            !latestDirectory.isDirectory() ||
            latestDirectory.isSymbolicLink() ||
            latestDirectory.dev !== directory.dev ||
            latestDirectory.ino !== directory.ino
          )
            throw new Error('changed target');
          if (!options.assets.registerStored(asset, target))
            return {
              ok: false,
              error: 'Speech reference registration conflicts with existing media',
            };
          return { ok: true };
        } finally {
          await handle.close().catch(() => undefined);
        }
      } catch {
        await unlink(partial).catch(() => undefined);
        return { ok: false, error: STORE_FAILED };
      }
    },

    async storeOriginal(assetId, bytes) {
      const asset = options.assets.get(assetId);
      if (asset === undefined) return { ok: false, error: 'Asset is not registered' };
      if (bytes.byteLength !== asset.bytes) {
        return { ok: false, error: 'Original size does not match its registration' };
      }
      const sha256 = createHash('sha256').update(bytes).digest('hex');
      if (sha256 !== asset.sha256) {
        return { ok: false, error: 'Original does not match its registered checksum' };
      }
      const target = join(options.directory, `${sha256}.bin`);
      const partial = `${target}.${randomUUID()}.partial`;
      try {
        await mkdir(options.directory, { recursive: true });
        await writeFile(partial, bytes);
        // The name is the checksum of the content, so a file already there holds these bytes.
        if (await exists(target)) await unlink(partial);
        else await rename(partial, target);
      } catch {
        await unlink(partial).catch(() => undefined);
        return { ok: false, error: STORE_FAILED };
      }
      options.assets.markStored(assetId, target);
      return { ok: true };
    },

    beginOriginalUpload(uploadId, expectedBytes) {
      return inOrder<StoreOriginalResult>(uploadId, async () => {
        if (
          !Number.isSafeInteger(expectedBytes) ||
          expectedBytes < 1 ||
          expectedBytes > MAX_LOCAL_ORIGINAL_BYTES
        ) {
          return { ok: false, error: 'Original size is invalid' };
        }
        await discardUpload(uploadId);
        return (await startUpload(uploadId, expectedBytes))
          ? { ok: true }
          : { ok: false, error: STORE_FAILED };
      });
    },

    appendOriginalChunk(assetId, offset, bytes) {
      return inOrder<StoreOriginalResult>(assetId, async () => {
        const asset = options.assets.get(assetId);
        if (bytes.byteLength > MAX_ORIGINAL_CHUNK_BYTES) {
          return { ok: false, error: 'Original piece is larger than one message allows' };
        }
        let upload = uploads.get(assetId);
        if (upload === undefined) {
          if (asset === undefined) return { ok: false, error: 'Asset is not registered' };
          if (offset !== 0) return { ok: false, error: 'Original upload is out of order' };
          if (!(await startUpload(assetId, asset.bytes))) {
            return { ok: false, error: STORE_FAILED };
          }
          upload = uploads.get(assetId);
        } else if (offset === 0 && upload.written > 0) {
          await discardUpload(assetId);
          if (asset === undefined) return { ok: false, error: 'Asset is not registered' };
          if (!(await startUpload(assetId, asset.bytes))) {
            return { ok: false, error: STORE_FAILED };
          }
          upload = uploads.get(assetId);
        }
        if (upload === undefined) return { ok: false, error: STORE_FAILED };
        if (offset !== upload.written) {
          await discardUpload(assetId);
          return { ok: false, error: 'Original upload is out of order' };
        }
        if (upload.written + bytes.byteLength > upload.expectedBytes) {
          await discardUpload(assetId);
          return { ok: false, error: 'Original size does not match its registration' };
        }
        try {
          let position = 0;
          while (position < bytes.byteLength) {
            const { bytesWritten } = await upload.handle.write(
              bytes,
              position,
              bytes.byteLength - position,
            );
            position += bytesWritten;
          }
        } catch {
          await discardUpload(assetId);
          return { ok: false, error: STORE_FAILED };
        }
        upload.written += bytes.byteLength;
        return { ok: true };
      });
    },

    finishOriginalUpload(uploadId, assetId = uploadId) {
      return inOrder<StoreOriginalResult>(uploadId, async () => {
        const asset = options.assets.get(assetId);
        if (asset === undefined) return { ok: false, error: 'Asset is not registered' };
        const upload = uploads.get(uploadId);
        if (upload === undefined) return { ok: false, error: 'Original upload is incomplete' };
        uploads.delete(uploadId);
        // Flush the bytes before the file gets its final name, so a crash cannot commit a short file.
        const flushed = await upload.handle.sync().then(
          () => true,
          () => false,
        );
        await upload.handle.close().catch(() => undefined);
        if (!flushed) {
          await unlink(upload.path).catch(() => undefined);
          return { ok: false, error: STORE_FAILED };
        }
        if (upload.written !== asset.bytes) {
          await unlink(upload.path).catch(() => undefined);
          return { ok: false, error: 'Original size does not match its registration' };
        }
        if (upload.expectedBytes !== asset.bytes) {
          await unlink(upload.path).catch(() => undefined);
          return { ok: false, error: 'Original size does not match its registration' };
        }
        const sha256 = await sha256OfFile(upload.path).catch(() => undefined);
        if (sha256 === undefined) {
          await unlink(upload.path).catch(() => undefined);
          return { ok: false, error: STORE_FAILED };
        }
        if (sha256 !== asset.sha256) {
          await unlink(upload.path).catch(() => undefined);
          return { ok: false, error: 'Original does not match its registered checksum' };
        }
        const target = join(options.directory, `${sha256}.bin`);
        try {
          // The name is the checksum of the content, so a file already there holds these bytes.
          if (await exists(target)) await unlink(upload.path);
          else await rename(upload.path, target);
        } catch {
          await unlink(upload.path).catch(() => undefined);
          return { ok: false, error: STORE_FAILED };
        }
        options.assets.markStored(assetId, target);
        return { ok: true };
      });
    },

    commitOriginalUpload() {
      // Final checksum-named files are immutable shared blobs; ownership lives in local_assets.
    },

    abortOriginalUpload(assetId) {
      return inOrder<void>(assetId, async () => discardUpload(assetId));
    },

    async abortAllOriginalUploads() {
      for (const assetId of [...uploads.keys()]) await discardUpload(assetId);
    },
  };
}

/** Removes the temporary files of uploads that an earlier run never finished. */
function removeStaleUploads(directory: string): void {
  let names: string[];
  try {
    names = readdirSync(directory);
  } catch {
    return;
  }
  for (const name of names) {
    if (!name.endsWith('.upload')) continue;
    try {
      unlinkSync(join(directory, name));
    } catch {
      // A file that cannot be removed is tried again the next time the app starts.
    }
  }
}

/** The SHA-256 of a file, read in pieces, so the whole file is never held in memory. */
async function sha256OfFile(path: string): Promise<string> {
  const hash = createHash('sha256');
  for await (const piece of createReadStream(path)) hash.update(piece);
  return hash.digest('hex');
}

async function exists(path: string): Promise<boolean> {
  return access(path).then(
    () => true,
    () => false,
  );
}
