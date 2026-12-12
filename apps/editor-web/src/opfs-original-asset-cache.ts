import { createSha256 } from '@joy-media/workflow-engine';
import type { OpfsDirectoryHandle, WritableOpfsFile } from './opfs-asset-cache.js';
import { sha256OfBlob } from './blob-sha256.js';
import type { PutIfAbsentOptions } from './media-relink.js';

export interface OriginalAssetDescriptor {
  readonly assetId: string;
  readonly sha256: string;
  readonly bytes: number;
  readonly mimeType: string;
}

const WRITE_CHUNK_BYTES = 8 * 1024 * 1024;

/** An origin-wide lock shared by every renderer that writes original assets. */
export interface OriginalAssetLocks {
  request<T>(name: string, callback: () => Promise<T>): Promise<T>;
}

function browserLocks(): OriginalAssetLocks | null {
  if (typeof navigator === 'undefined' || typeof navigator.locks?.request !== 'function')
    return null;
  return {
    async request<T>(name: string, callback: () => Promise<T>): Promise<T> {
      return await navigator.locks.request(name, callback);
    },
  };
}

/** Stores a selected original in the current browser profile without exposing a path. */
export class OpfsOriginalAssetCache {
  constructor(
    private readonly root: OpfsDirectoryHandle | undefined,
    private readonly locks: OriginalAssetLocks | null = browserLocks(),
  ) {}

  async put(descriptor: OriginalAssetDescriptor, file: Blob): Promise<void> {
    validate(descriptor, file);
    if (this.root === undefined) throw new Error('OPFS is unavailable in this browser');
    const hash = await sha256OfBlob(file);
    if (hash !== descriptor.sha256) throw new Error('selected asset changed while registering');
    await this.mutate(descriptor.assetId, async () => {
      const directory = await this.root!.getDirectoryHandle('joy-media-assets', { create: true });
      const existed = await hasOriginal(directory, descriptor.assetId);
      await writeOriginal(directory, descriptor.assetId, file, existed, true, this.locks !== null);
    });
  }

  /** True when writes can take a lock shared across windows; `putIfAbsent` refuses without one. */
  hasSharedLock(): boolean {
    return this.locks !== null;
  }

  /**
   * True when `putIfAbsent` can write conditionally and atomically: a Web Lock shared across
   * windows serialises every writer of an id, and the OPFS writable stream stages its data until
   * `close()` commits it (an aborted stream commits nothing). A guarded relink needs both.
   */
  supportsGuardedWrite(): boolean {
    return this.root !== undefined && this.locks !== null;
  }

  /**
   * Writes only when no file is stored under the id, under the id's lock. With `stillWanted`, the
   * write is fenced inside that same lock: checked before anything is created, again at the commit
   * point (just before `close()`), and again after it. Once false, this call discards only what it
   * created while holding the lock (the staged data, and the empty entry it made), and returns
   * false. Nothing is ever removed after the lock is released, so a writer queued behind this one
   * (a user's put of the same id) can never lose its bytes to this call's cleanup.
   */
  async putIfAbsent(
    descriptor: OriginalAssetDescriptor,
    file: Blob,
    options: PutIfAbsentOptions = {},
  ): Promise<boolean> {
    validate(descriptor, file);
    if (this.root === undefined) throw new Error('OPFS is unavailable in this browser');
    if (this.locks === null) return false;
    if ((await sha256OfBlob(file)) !== descriptor.sha256)
      throw new Error('selected asset changed while registering');
    const stillWanted = options.stillWanted ?? (() => true);
    return this.mutate(descriptor.assetId, async () => {
      // Under the lock, before anything is created.
      if (!stillWanted()) return false;
      const directory = await this.root!.getDirectoryHandle('joy-media-assets', { create: true });
      if (await hasOriginal(directory, descriptor.assetId)) return false;
      // The id was empty when this lock hold began, and every writer of the id takes this lock,
      // so until it is released the entry created here is this call's alone.
      return writeOriginal(directory, descriptor.assetId, file, false, true, true, stillWanted);
    });
  }

  /**
   * Writes when no file is stored under the id, or overwrites an existing entry whose size or
   * SHA-256 is corrupt, all inside one shared Web Lock hold. If another writer repaired the entry
   * while this call waited for the lock, the valid entry is left untouched and false is returned.
   * Cancellation never deletes an existing entry.
   */
  async putIfAbsentOrCorrupt(
    descriptor: OriginalAssetDescriptor,
    file: Blob,
    options: PutIfAbsentOptions = {},
  ): Promise<boolean> {
    validate(descriptor, file);
    if (this.root === undefined) throw new Error('OPFS is unavailable in this browser');
    if (this.locks === null) return false;
    if ((await sha256OfBlob(file)) !== descriptor.sha256)
      throw new Error('selected asset changed while registering');
    const stillWanted = options.stillWanted ?? (() => true);
    return this.mutate(descriptor.assetId, async () => {
      if (!stillWanted()) return false;
      const directory = await this.root!.getDirectoryHandle('joy-media-assets', { create: true });
      let existed = false;
      let existingFile: Blob | undefined;
      try {
        const existingHandle = await directory.getFileHandle(`${descriptor.assetId}.bin`, {
          create: false,
        });
        existed = true;
        existingFile = await existingHandle.getFile().catch(() => undefined);
      } catch (error) {
        if (!isNotFoundError(error)) throw error;
      }
      if (existed) {
        if (
          existingFile !== undefined &&
          existingFile.size === descriptor.bytes &&
          (await sha256OfBlob(existingFile).catch(() => undefined)) === descriptor.sha256
        ) {
          return false;
        }
        if (!stillWanted()) return false;
        return writeOriginal(directory, descriptor.assetId, file, true, true, true, stillWanted);
      }
      return writeOriginal(directory, descriptor.assetId, file, false, true, true, stillWanted);
    });
  }

  /**
   * Streams, verifies, and stages an original into OPFS in a single pass with bounded O(1) memory
   * (never buffering chunks in an array or constructing a full-size Blob), inside one shared Web
   * Lock hold when OPFS + Web Locks are available. If a valid OPFS entry already exists, returns
   * `{ verified: true, cached: true }` with zero stream reads. If OPFS is unavailable or hits
   * quota during streaming, finishes streaming through SHA-256 verification and returns
   * `{ verified: true, cached: false }`.
   */
  async putStreamIfAbsentOrCorrupt(
    descriptor: OriginalAssetDescriptor,
    openStream: () => Promise<ReadableStream<Uint8Array>>,
    options: PutIfAbsentOptions & { readonly signal?: AbortSignal | undefined } = {},
  ): Promise<{ readonly verified: boolean; readonly cached: boolean }> {
    validateDescriptor(descriptor);
    const signal = options.signal;
    const isWanted = () => (options.stillWanted?.() ?? true) && signal?.aborted !== true;
    if (!isWanted()) {
      return { verified: false, cached: false };
    }

    if (this.root === undefined || this.locks === null) {
      const stream = await openStream();
      if (!isWanted()) {
        await stream.cancel().catch(() => undefined);
        return { verified: false, cached: false };
      }
      const reader = stream.getReader();
      const hasher = createSha256();
      let totalBytes = 0;
      try {
        for (;;) {
          if (!isWanted()) {
            await reader.cancel().catch(() => undefined);
            return { verified: false, cached: false };
          }
          const { done, value } = await reader.read();
          if (done) break;
          const chunk = asStreamChunkBytes(value);
          if (chunk === undefined) {
            await reader.cancel().catch(() => undefined);
            return { verified: false, cached: false };
          }
          totalBytes += chunk.byteLength;
          if (totalBytes > descriptor.bytes) {
            await reader.cancel().catch(() => undefined);
            return { verified: false, cached: false };
          }
          hasher.update(chunk);
        }
      } catch {
        await reader.cancel().catch(() => undefined);
        return { verified: false, cached: false };
      }
      if (!isWanted()) {
        return { verified: false, cached: false };
      }
      const verified = totalBytes === descriptor.bytes && hasher.hexDigest() === descriptor.sha256;
      return { verified, cached: false };
    }

    const hasValidCachedEntryUnderLock = await this.mutate(descriptor.assetId, async () => {
      if (!isWanted()) return false;
      try {
        const directory = await this.root!.getDirectoryHandle('joy-media-assets', {
          create: false,
        });
        const existingHandle = await directory.getFileHandle(`${descriptor.assetId}.bin`, {
          create: false,
        });
        const existingFile = await existingHandle.getFile().catch(() => undefined);
        if (
          existingFile !== undefined &&
          existingFile.size === descriptor.bytes &&
          (await sha256OfBlob(existingFile, { ...(signal === undefined ? {} : { signal }) }).catch(
            () => undefined,
          )) === descriptor.sha256
        ) {
          return isWanted();
        }
      } catch (error) {
        if (!isNotFoundError(error)) {
          return false;
        }
      }
      return false;
    });
    if (!isWanted()) {
      return { verified: false, cached: false };
    }
    if (hasValidCachedEntryUnderLock) {
      return { verified: true, cached: true };
    }

    const stream = await openStream();
    if (!isWanted()) {
      await stream.cancel().catch(() => undefined);
      return { verified: false, cached: false };
    }

    return this.mutate(descriptor.assetId, async () => {
      if (!isWanted()) {
        await stream.cancel().catch(() => undefined);
        return { verified: false, cached: false };
      }
      let directory: OpfsDirectoryHandle | undefined;
      let existed = false;
      let existingFile: Blob | undefined;
      try {
        directory = await this.root!.getDirectoryHandle('joy-media-assets', { create: true });
        try {
          const existingHandle = await directory.getFileHandle(`${descriptor.assetId}.bin`, {
            create: false,
          });
          existed = true;
          existingFile = await existingHandle.getFile().catch(() => undefined);
        } catch (error) {
          if (!isNotFoundError(error)) throw error;
        }
      } catch {
        directory = undefined;
      }
      if (!isWanted()) {
        await stream.cancel().catch(() => undefined);
        return { verified: false, cached: false };
      }
      if (
        existed &&
        existingFile !== undefined &&
        existingFile.size === descriptor.bytes &&
        (await sha256OfBlob(existingFile, { ...(signal === undefined ? {} : { signal }) }).catch(
          () => undefined,
        )) === descriptor.sha256
      ) {
        await stream.cancel().catch(() => undefined);
        if (!isWanted()) {
          return { verified: false, cached: false };
        }
        return { verified: true, cached: true };
      }

      const reader = stream.getReader();
      let writable: WritableOpfsFile | undefined;
      let acquiredHandle = false;
      let writableFailed = directory === undefined;
      const discardCreatedEntry = async () => {
        if (existed || !acquiredHandle || directory === undefined) return;
        acquiredHandle = false;
        try {
          await directory.removeEntry(`${descriptor.assetId}.bin`);
        } catch (error) {
          if (!isNotFoundError(error)) {
            /* Best-effort cleanup of newly created empty entry. */
          }
        }
      };
      const abortWritableAndDiscardIfCreated = async () => {
        const staged = writable;
        writable = undefined;
        if (staged !== undefined) {
          if (staged.abort !== undefined) {
            await staged.abort().catch(() => undefined);
          } else if (!existed) {
            await staged.close().catch(() => undefined);
          }
        }
        await discardCreatedEntry();
      };

      if (directory !== undefined) {
        try {
          const handle = await directory.getFileHandle(`${descriptor.assetId}.bin`, {
            create: true,
          });
          acquiredHandle = true;
          writable = await handle.createWritable();
        } catch {
          writableFailed = true;
          await abortWritableAndDiscardIfCreated();
        }
      }

      const hasher = createSha256();
      let totalBytes = 0;
      try {
        for (;;) {
          if (!isWanted()) {
            await reader.cancel().catch(() => undefined);
            await abortWritableAndDiscardIfCreated();
            return { verified: false, cached: false };
          }
          const { done, value } = await reader.read();
          if (done) break;
          const chunk = asStreamChunkBytes(value);
          if (chunk === undefined) {
            await reader.cancel().catch(() => undefined);
            await abortWritableAndDiscardIfCreated();
            return { verified: false, cached: false };
          }
          totalBytes += chunk.byteLength;
          if (totalBytes > descriptor.bytes) {
            await reader.cancel().catch(() => undefined);
            await abortWritableAndDiscardIfCreated();
            return { verified: false, cached: false };
          }
          hasher.update(chunk);
          if (writable !== undefined) {
            try {
              await (writable.write as (data: Blob | Uint8Array) => Promise<void>)(chunk);
            } catch {
              writableFailed = true;
              await abortWritableAndDiscardIfCreated();
            }
          }
        }
      } catch {
        await reader.cancel().catch(() => undefined);
        await abortWritableAndDiscardIfCreated();
        return { verified: false, cached: false };
      }

      if (
        !isWanted() ||
        totalBytes !== descriptor.bytes ||
        hasher.hexDigest() !== descriptor.sha256
      ) {
        await abortWritableAndDiscardIfCreated();
        return { verified: false, cached: false };
      }

      if (writable !== undefined) {
        const staged = writable;
        writable = undefined;
        try {
          await staged.close();
        } catch {
          writableFailed = true;
          if (staged.abort !== undefined) {
            await staged.abort().catch(() => undefined);
          }
          await discardCreatedEntry();
        }
      }

      if (!isWanted()) {
        if (!writableFailed && !existed) {
          await discardCreatedEntry();
        }
        return { verified: false, cached: false };
      }

      return { verified: true, cached: !writableFailed };
    });
  }

  /**
   * Caches a disk-backed File after the desktop main process has verified its ticket path and
   * SHA-256. The renderer verifies the Blob too because it may not contain the same bytes as the
   * separately streamed main-process file. Hashing is chunked, so the whole file is not copied
   * into a renderer ArrayBuffer.
   */
  async putFromVerifiedDesktopImport(
    descriptor: OriginalAssetDescriptor,
    file: Blob,
  ): Promise<void> {
    validate(descriptor, file);
    if (this.root === undefined) throw new Error('OPFS is unavailable in this browser');
    let hash: string;
    try {
      hash = await sha256OfBlob(file);
    } catch {
      console.warn(
        'Skipping the local original cache because the dropped file could not be verified.',
      );
      return;
    }
    if (hash !== descriptor.sha256) {
      console.warn(
        'Skipping the local original cache because the dropped file SHA-256 does not match.',
      );
      return;
    }
    await this.mutate(descriptor.assetId, async () => {
      const directory = await this.root!.getDirectoryHandle('joy-media-assets', { create: true });
      const existed = await hasOriginal(directory, descriptor.assetId);
      await writeOriginal(directory, descriptor.assetId, file, existed, false, this.locks !== null);
    });
  }

  /**
   * False when the browser has no OPFS. `get` then returns undefined for every asset, which says
   * nothing about whether a file is missing, so callers that list missing media check this first.
   */
  isAvailable(): boolean {
    return this.root !== undefined;
  }

  /** Removes one cached original. A missing entry is already removed; storage errors surface for retry. */
  async remove(assetId: string): Promise<void> {
    if (this.root === undefined) return;
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(assetId)) return;
    await this.mutate(assetId, async () => {
      try {
        const directory = await this.root!.getDirectoryHandle('joy-media-assets', {
          create: false,
        });
        await directory.removeEntry(`${assetId}.bin`);
      } catch (error) {
        if (!isNotFoundError(error)) throw error;
      }
    });
  }

  private mutate<T>(assetId: string, action: () => Promise<T>): Promise<T> {
    return this.locks?.request(`joy-media:original:${assetId}`, action) ?? action();
  }

  /** Returns the cached original blob when present in this browser profile. */
  async get(assetId: string): Promise<Blob | undefined> {
    if (this.root === undefined) return undefined;
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(assetId)) return undefined;
    try {
      const directory = await this.root.getDirectoryHandle('joy-media-assets', { create: false });
      const handle = await directory.getFileHandle(`${assetId}.bin`, { create: false });
      return await handle.getFile();
    } catch {
      return undefined;
    }
  }
}

async function hasOriginal(directory: OpfsDirectoryHandle, assetId: string): Promise<boolean> {
  try {
    await directory.getFileHandle(`${assetId}.bin`, { create: false });
    return true;
  } catch (error) {
    if (isNotFoundError(error)) return false;
    throw error;
  }
}

async function writeOriginal(
  directory: OpfsDirectoryHandle,
  assetId: string,
  file: Blob,
  existed: boolean,
  chunked: boolean,
  cleanupUnderLock: boolean,
  /** The commit fence of a conditional write (see putIfAbsent); only for an id that was empty. */
  stillWanted?: () => boolean,
): Promise<boolean> {
  let writable: WritableOpfsFile | undefined;
  let acquiredHandle = false;
  /** Removes the entry this call created; only ever called while the caller holds the id's lock. */
  const discardCreatedEntry = async () => {
    try {
      await directory.removeEntry(`${assetId}.bin`);
    } catch (error) {
      if (!isNotFoundError(error)) throw error;
    }
  };
  try {
    const handle = await directory.getFileHandle(`${assetId}.bin`, { create: true });
    acquiredHandle = true;
    writable = await handle.createWritable();
    if (chunked) {
      for (let offset = 0; offset < file.size; offset += WRITE_CHUNK_BYTES) {
        if (stillWanted !== undefined && !stillWanted()) {
          const staged = writable;
          writable = undefined;
          if (staged.abort !== undefined) await staged.abort();
          else if (!existed) await staged.close();
          if (!existed) {
            await discardCreatedEntry();
          }
          return false;
        }
        await writable.write(file.slice(offset, Math.min(file.size, offset + WRITE_CHUNK_BYTES)));
      }
    } else {
      await writable.write(file);
    }
    // The commit fence: the staged data is not visible until close() commits it.
    if (stillWanted !== undefined && !stillWanted()) {
      const staged = writable;
      writable = undefined;
      if (staged.abort !== undefined) await staged.abort();
      else if (!existed) await staged.close();
      if (!existed) {
        await discardCreatedEntry();
      }
      return false;
    }
    await writable.close();
    writable = undefined;
    // After the commit, still under the lock: an entry created from absent is this call's own,
    // so it can be removed; an existing entry was just repaired with verified bytes and must stay.
    if (stillWanted !== undefined && !stillWanted()) {
      if (!existed) {
        await discardCreatedEntry();
      }
      return false;
    }
    return true;
  } catch (error) {
    await writable?.abort?.().catch(() => undefined);
    if (!existed && acquiredHandle && cleanupUnderLock) {
      try {
        await directory.removeEntry(`${assetId}.bin`);
      } catch {
        /* Preserve the original failure. */
      }
    }
    throw error;
  }
}

export async function openOpfsOriginalAssetCache(): Promise<OpfsOriginalAssetCache> {
  try {
    const storage = globalThis.navigator?.storage as
      (StorageManager & { readonly getDirectory?: () => Promise<OpfsDirectoryHandle> }) | undefined;
    if (storage?.getDirectory === undefined) return new OpfsOriginalAssetCache(undefined);
    return new OpfsOriginalAssetCache(await storage.getDirectory());
  } catch {
    return new OpfsOriginalAssetCache(undefined);
  }
}

function validateDescriptor(descriptor: OriginalAssetDescriptor): void {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(descriptor.assetId))
    throw new Error('asset ID must be opaque');
  if (
    !/^[a-f0-9]{64}$/.test(descriptor.sha256) ||
    !Number.isSafeInteger(descriptor.bytes) ||
    descriptor.bytes < 0
  )
    throw new Error('selected asset integrity metadata is invalid');
  if (!/^(video|audio|image)\/[a-z0-9.+-]+$/i.test(descriptor.mimeType))
    throw new Error('selected asset type is unsupported');
}

function validate(descriptor: OriginalAssetDescriptor, file: Blob): void {
  validateDescriptor(descriptor);
  if (descriptor.bytes !== file.size)
    throw new Error('selected asset integrity metadata is invalid');
}
export async function sha256Hex(blob: Blob): Promise<string> {
  return sha256OfBlob(blob);
}

function asStreamChunkBytes(value: unknown): Uint8Array | undefined {
  if (value instanceof Uint8Array) return value;
  if (ArrayBuffer.isView(value)) {
    return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  }
  if (
    typeof value === 'object' &&
    value !== null &&
    Object.prototype.toString.call(value) === '[object Uint8Array]'
  ) {
    const view = value as Uint8Array;
    return new Uint8Array(view.buffer, view.byteOffset, view.byteLength);
  }
  return undefined;
}

function isNotFoundError(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'name' in error &&
    (error as { readonly name?: unknown }).name === 'NotFoundError'
  );
}
