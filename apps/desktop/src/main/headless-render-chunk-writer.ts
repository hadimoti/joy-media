import { open, type FileHandle } from 'node:fs/promises';

export interface HeadlessChunkWriteLimits {
  readonly maxTotalBytes: number;
  readonly maxChunkBytes?: number;
  readonly maxTotalBytesMessage?: string;
  readonly invalidChunkMessage?: string;
  readonly enospcMessage?: string;
}

export type ChunkFileOpener = (path: string, flags: string) => Promise<FileHandle>;

/**
 * Persistent exclusive-create sequential chunk writer for offscreen export streams.
 *
 * Replaces per-chunk `appendFile()` calls with a single `FileHandle` opened lazily on
 * the first chunk using `'wx'` (preserving exclusive-creation / no-overwrite path
 * safety) and closed deterministically on completion, cancel, abort, or error so no
 * file handles leak on Windows.
 */
export class HeadlessChunkFileWriter {
  readonly #openFile: ChunkFileOpener;
  #handle: FileHandle | undefined;
  #openedPath: string | undefined;
  #bytesWritten = 0;
  #writing = false;
  #closed = false;
  #inFlight: Promise<void> | undefined;
  #closePromise: Promise<void> | undefined;

  constructor(openFile: ChunkFileOpener = (path, flags) => open(path, flags)) {
    this.#openFile = openFile;
  }

  get bytesWritten(): number {
    return this.#bytesWritten;
  }

  get isOpen(): boolean {
    return this.#handle !== undefined;
  }

  get isWriting(): boolean {
    return this.#writing;
  }

  get isClosed(): boolean {
    return this.#closed;
  }

  async append(
    filePath: string,
    chunk: Uint8Array,
    limits: HeadlessChunkWriteLimits,
  ): Promise<number> {
    if (this.#closed) {
      throw new Error(limits.invalidChunkMessage ?? 'The output chunk writer is closed.');
    }
    if (
      chunk.byteLength === 0 ||
      (limits.maxChunkBytes !== undefined && chunk.byteLength > limits.maxChunkBytes)
    ) {
      throw new Error(limits.invalidChunkMessage ?? 'The output chunk size is invalid.');
    }
    if (this.#bytesWritten + chunk.byteLength > limits.maxTotalBytes) {
      throw new Error(
        limits.maxTotalBytesMessage ??
          limits.invalidChunkMessage ??
          'The output stream exceeded its byte limit.',
      );
    }
    if (this.#writing) {
      throw new Error(
        limits.invalidChunkMessage ?? 'A concurrent output chunk write is already in progress.',
      );
    }
    if (this.#openedPath !== undefined && this.#openedPath !== filePath) {
      throw new Error(limits.invalidChunkMessage ?? 'The output chunk path changed after opening.');
    }

    this.#writing = true;
    let releaseInFlight!: () => void;
    this.#inFlight = new Promise<void>((resolve) => {
      releaseInFlight = resolve;
    });

    try {
      if (this.#handle === undefined) {
        this.#handle = await this.#openFile(filePath, 'wx');
        this.#openedPath = filePath;
        if (this.#closed) {
          const handleToClose = this.#handle;
          this.#handle = undefined;
          await handleToClose.close().catch(() => undefined);
          throw new Error(limits.invalidChunkMessage ?? 'The output chunk writer is closed.');
        }
      }

      const handle = this.#handle;
      let offset = 0;
      while (offset < chunk.byteLength) {
        const result = await handle.write(chunk, offset, chunk.byteLength - offset);
        if (result.bytesWritten <= 0) {
          throw new Error('Failed to write output chunk bytes.');
        }
        offset += result.bytesWritten;
      }
      this.#bytesWritten += chunk.byteLength;
      return this.#bytesWritten;
    } catch (error) {
      const handleToClose = this.#handle;
      this.#handle = undefined;
      this.#closed = true;
      if (handleToClose !== undefined) {
        await handleToClose.close().catch(() => undefined);
      }
      if (
        limits.enospcMessage !== undefined &&
        (error as NodeJS.ErrnoException).code === 'ENOSPC'
      ) {
        throw new Error(limits.enospcMessage, { cause: error });
      }
      throw error;
    } finally {
      this.#writing = false;
      this.#inFlight = undefined;
      releaseInFlight();
    }
  }

  async close(): Promise<void> {
    if (this.#closePromise !== undefined) return this.#closePromise;
    this.#closed = true;
    this.#closePromise = (async () => {
      if (this.#inFlight !== undefined) {
        await this.#inFlight;
      }
      const handle = this.#handle;
      this.#handle = undefined;
      if (handle !== undefined) {
        await handle.close();
      }
    })();
    return this.#closePromise;
  }
}
