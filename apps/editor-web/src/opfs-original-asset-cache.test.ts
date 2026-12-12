import { createHash } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { openOpfsOriginalAssetCache, OpfsOriginalAssetCache } from './opfs-original-asset-cache.js';
import { cacheSpeechLibraryReference } from './speech-library-reference.js';
import { sha256OfBlob } from './blob-sha256.js';
import type { OpfsDirectoryHandle, WritableOpfsFile } from './opfs-asset-cache.js';

const immediateLocks = { request: async <T>(_name: string, action: () => Promise<T>) => action() };

function makeCacheRoot() {
  const files = new Map<string, Blob>();
  let currentName = '';
  const writable: WritableOpfsFile = {
    write: vi.fn(async (blob: Blob) => {
      files.set(currentName, blob);
    }),
    close: vi.fn(async () => undefined),
    abort: vi.fn(async () => undefined),
  };
  const fileHandle = {
    createWritable: async () => writable,
    getFile: async () => {
      const blob = files.get(currentName);
      if (blob === undefined) throw new Error('cache entry is missing');
      return new File([blob], currentName);
    },
  };
  const directory: OpfsDirectoryHandle = {
    getDirectoryHandle: async () => directory,
    getFileHandle: async (name: string, options) => {
      currentName = name;
      if (!files.has(name)) {
        if (!options?.create) throw new DOMException('missing', 'NotFoundError');
        files.set(name, new Blob());
      }
      return fileHandle;
    },
    removeEntry: vi.fn(async (name: string) => {
      files.delete(name);
    }),
  };

  return { root: directory, files, writable, removeEntry: directory.removeEntry };
}

function descriptor(bytes: Uint8Array, assetId = 'asset-1') {
  return {
    assetId,
    sha256: createHash('sha256').update(bytes).digest('hex'),
    bytes: bytes.byteLength,
    mimeType: 'video/mp4',
  };
}

describe('OPFS original asset cache availability and removal', () => {
  it('says it is unavailable when the browser has no OPFS, and available when it has', () => {
    expect(new OpfsOriginalAssetCache(undefined).isAvailable()).toBe(false);
    expect(new OpfsOriginalAssetCache(makeCacheRoot().root).isAvailable()).toBe(true);
  });

  it('removes one cached original and leaves the others', async () => {
    const { root, files } = makeCacheRoot();
    files.set('replacement-1.bin', new Blob(['one']));
    files.set('asset-1.bin', new Blob(['two']));
    await new OpfsOriginalAssetCache(root).remove('replacement-1');
    expect([...files.keys()]).toEqual(['asset-1.bin']);
  });

  it('ignores a removal of an id that is not an opaque asset id, and one without OPFS', async () => {
    const { root, files } = makeCacheRoot();
    files.set('asset-1.bin', new Blob(['two']));
    await new OpfsOriginalAssetCache(root).remove('../asset-1');
    await new OpfsOriginalAssetCache(undefined).remove('asset-1');
    expect([...files.keys()]).toEqual(['asset-1.bin']);
  });

  it('surfaces storage errors during removal so the caller can retry', async () => {
    const { root, removeEntry } = makeCacheRoot();
    const storageError = new Error('disk is unavailable');
    vi.mocked(removeEntry).mockRejectedValueOnce(storageError);

    await expect(new OpfsOriginalAssetCache(root).remove('replacement-1')).rejects.toBe(
      storageError,
    );
  });

  it('starts with an unavailable cache when OPFS rejects access', async () => {
    vi.stubGlobal('navigator', {
      storage: {
        getDirectory: vi
          .fn()
          .mockRejectedValue(new DOMException('Storage is blocked', 'SecurityError')),
      },
    });
    try {
      const cache = await openOpfsOriginalAssetCache();
      expect(cache.isAvailable()).toBe(false);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe('speech reference cache protection', () => {
  it('preserves conflicting cached media and refuses import before desktop persistence or project mutation', async () => {
    const { root, files, writable } = makeCacheRoot();
    const bytes = new Uint8Array([1, 2, 3, 4]);
    const existing = new Blob([new Uint8Array([4, 3, 2, 1])]);
    const expected = descriptor(
      bytes,
      `joylib-${createHash('sha256').update(bytes).digest('hex')}`,
    );
    files.set(`${expected.assetId}.bin`, existing);
    const cache = new OpfsOriginalAssetCache(root, immediateLocks);
    const persist = vi.fn();
    const project = { assets: [] as string[] };
    const attempt = async () => {
      await cacheSpeechLibraryReference(
        cache,
        {
          id: expected.assetId,
          label: 'voice.wav',
          sha256: expected.sha256,
          bytes: expected.bytes,
          mimeType: 'audio/wav',
        },
        new Blob([bytes]),
        sha256OfBlob,
        () => undefined,
      );
      persist();
      project.assets.push(expected.assetId);
    };
    await expect(attempt()).rejects.toThrow('conflicts');
    expect(files.get(`${expected.assetId}.bin`)).toBe(existing);
    expect(writable.write).not.toHaveBeenCalled();
    expect(persist).not.toHaveBeenCalled();
    expect(project.assets).toEqual([]);
  });
});

describe('OPFS original asset cache', () => {
  it('skips a same-size desktop import Blob when its SHA-256 differs', async () => {
    const { root, files, writable } = makeCacheRoot();
    const expected = new Uint8Array([1, 2, 3, 4]);
    const rendererBytes = new Uint8Array([4, 3, 2, 1]);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    try {
      await new OpfsOriginalAssetCache(root).putFromVerifiedDesktopImport(
        descriptor(expected),
        new Blob([rendererBytes], { type: 'video/mp4' }),
      );

      expect(files.size).toBe(0);
      expect(writable.write).not.toHaveBeenCalled();
      expect(warn).toHaveBeenCalledOnce();
    } finally {
      warn.mockRestore();
    }
  });

  it('caches a desktop import Blob when its SHA-256 matches', async () => {
    const { root, files, writable } = makeCacheRoot();
    const bytes = new Uint8Array([1, 2, 3, 4]);
    const file = new Blob([bytes], { type: 'video/mp4' });

    await new OpfsOriginalAssetCache(root).putFromVerifiedDesktopImport(descriptor(bytes), file);

    expect(writable.write).toHaveBeenCalledWith(file);
    expect(files.get('asset-1.bin')).toBe(file);
  });

  it('does not read a whole file buffer while hashing and writing an original', async () => {
    const { root, files } = makeCacheRoot();
    const bytes = new Uint8Array([1, 2, 3, 4]);
    const file = new Blob([bytes], { type: 'video/mp4' });
    const wholeFileRead = vi
      .spyOn(file, 'arrayBuffer')
      .mockRejectedValue(new Error('whole-file read'));

    try {
      await new OpfsOriginalAssetCache(root).put(descriptor(bytes), file);
      expect(wholeFileRead).not.toHaveBeenCalled();
      expect(await files.get('asset-1.bin')?.text()).toBe('\u0001\u0002\u0003\u0004');
    } finally {
      wholeFileRead.mockRestore();
    }
  });

  it('aborts and removes a partially written original when a write fails', async () => {
    const { root, files, writable, removeEntry } = makeCacheRoot();
    const bytes = new Uint8Array([1, 2, 3, 4]);
    const file = new Blob([bytes], { type: 'video/mp4' });
    const writeError = new Error('quota exceeded');
    vi.mocked(writable.write).mockRejectedValueOnce(writeError);

    await expect(
      new OpfsOriginalAssetCache(root, immediateLocks).put(descriptor(bytes), file),
    ).rejects.toBe(writeError);

    expect(writable.abort).toHaveBeenCalledOnce();
    expect(writable.close).not.toHaveBeenCalled();
    expect(removeEntry).toHaveBeenCalledWith('asset-1.bin');
    expect(files.has('asset-1.bin')).toBe(false);
  });

  it('preserves the original write error if removing its partial entry fails', async () => {
    const { root, writable, removeEntry } = makeCacheRoot();
    const bytes = new Uint8Array([1, 2, 3, 4]);
    const writeError = new Error('quota exceeded');
    const cleanupError = new Error('cleanup failed');
    vi.mocked(writable.write).mockRejectedValueOnce(writeError);
    vi.mocked(removeEntry).mockRejectedValueOnce(cleanupError);

    await expect(
      new OpfsOriginalAssetCache(root, immediateLocks).put(
        descriptor(bytes),
        new Blob([bytes], { type: 'video/mp4' }),
      ),
    ).rejects.toBe(writeError);
  });

  it('repairs a corrupt entry atomically under one lock and preserves another writer’s valid repair on cancellation (Round 9 #4)', async () => {
    const files = new Map<string, Blob>();
    const operations: string[] = [];
    const stagedRoot: OpfsDirectoryHandle = {
      getDirectoryHandle: async () => stagedRoot,
      getFileHandle: async (name: string, options) => {
        if (!files.has(name)) {
          if (!options?.create) throw new DOMException('missing', 'NotFoundError');
          files.set(name, new Blob());
        }
        return {
          getFile: async () => {
            const current = files.get(name);
            if (current === undefined) throw new DOMException('missing', 'NotFoundError');
            return new File([current], name);
          },
          createWritable: async () => {
            let staged = new Blob();
            return {
              write: async (chunk: Blob) => {
                staged = new Blob([staged, chunk]);
              },
              close: async () => {
                operations.push(`close:${name}`);
                files.set(name, staged);
              },
              abort: async () => {
                operations.push(`abort:${name}`);
              },
            };
          },
        };
      },
      removeEntry: vi.fn(async (name: string) => {
        operations.push(`remove:${name}`);
        files.delete(name);
      }),
    };

    const lockQueues = new Map<string, Promise<void>>();
    const fifoLocks = {
      request: <T>(name: string, action: () => Promise<T>): Promise<T> => {
        const previous = lockQueues.get(name) ?? Promise.resolve();
        const current = previous.then(action);
        const tail = current.then(
          () => undefined,
          () => undefined,
        );
        lockQueues.set(name, tail);
        return current;
      },
    };

    const validBytes = new TextEncoder().encode('round9-valid-primary-bytes');
    const corruptBytes = new TextEncoder().encode('round9-corrupt-wrong-bytes');
    expect(corruptBytes.byteLength).toBe(validBytes.byteLength);
    const assetSha = createHash('sha256').update(validBytes).digest('hex');
    const assetId = `joylib-${assetSha}`;
    const desc = descriptor(validBytes, assetId);
    files.set(`${assetId}.bin`, new Blob([corruptBytes], { type: 'video/mp4' }));

    const writerACache = new OpfsOriginalAssetCache(stagedRoot, fifoLocks);
    const writerBCache = new OpfsOriginalAssetCache(stagedRoot, fifoLocks);

    // 1) Writer B holds the lock to repair the corrupt entry while Writer A queues behind it and is cancelled:
    let releaseWriterB!: () => void;
    let writerBEnteredLock = false;
    const lockName = `joy-media:original:${assetId}`;
    const holdWriterBTurn = fifoLocks.request(lockName, async () => {
      writerBEnteredLock = true;
      await new Promise<void>((resolve) => {
        releaseWriterB = resolve;
      });
    });
    await vi.waitFor(() => {
      expect(writerBEnteredLock).toBe(true);
    });

    const writerBRepair = writerBCache.putIfAbsentOrCorrupt(
      desc,
      new Blob([validBytes], { type: 'video/mp4' }),
    );
    let writerAWanted = true;
    const writerARepair = writerACache.putIfAbsentOrCorrupt(
      desc,
      new Blob([validBytes], { type: 'video/mp4' }),
      { stillWanted: () => writerAWanted },
    );

    writerAWanted = false;
    releaseWriterB();
    await holdWriterBTurn;

    expect(await writerBRepair).toBe(true);
    expect(await writerARepair).toBe(false);
    expect(operations).not.toContain(`remove:${assetId}.bin`);
    const repairedBlob = await writerBCache.get(assetId);
    expect(repairedBlob).toBeDefined();
    expect(await sha256OfBlob(repairedBlob!)).toBe(assetSha);

    // 2) Even if Writer A is NOT cancelled before acquiring the lock after Writer B already repaired it,
    // putIfAbsentOrCorrupt sees the valid copy under the lock and returns false without rewriting or deleting:
    const operationsBeforeSecondCheck = operations.length;
    expect(
      await writerACache.putIfAbsentOrCorrupt(desc, new Blob([validBytes], { type: 'video/mp4' })),
    ).toBe(false);
    expect(operations.slice(operationsBeforeSecondCheck)).toEqual([]);
    expect(await sha256OfBlob((await writerBCache.get(assetId))!)).toBe(assetSha);
  });

  it('streams a 33 MiB Primary original via putStreamIfAbsentOrCorrupt in O(1) bounded memory without constructing a full-size Blob or double-hashing, and degrades cleanly on OPFS quota failure (Round 10 #4)', async () => {
    const chunkSize = 1024 * 1024;
    const chunkCount = 33; // 33 MiB (> 32 MiB)
    const totalBytes = chunkSize * chunkCount;
    const templateChunk = new Uint8Array(chunkSize);
    for (let i = 0; i < templateChunk.byteLength; i += 1) {
      templateChunk[i] = (i * 31 + 7) & 0xff;
    }
    const expectedHash = createHash('sha256');
    for (let i = 0; i < chunkCount; i += 1) {
      expectedHash.update(templateChunk);
    }
    const expectedSha256 = expectedHash.digest('hex');
    const assetId = `joylib-${expectedSha256}`;
    const desc = {
      assetId,
      sha256: expectedSha256,
      bytes: totalBytes,
      mimeType: 'video/mp4',
    };

    // Track every write call to OPFS writable in a streaming digest without allocating a 33 MiB buffer:
    const committedDigests = new Map<string, { readonly bytes: number; readonly sha256: string }>();
    const existingBlobs = new Map<string, Blob>();
    let failOnChunkIndex: number | undefined;
    let writableAborts = 0;
    let removedEntries = 0;
    let writtenChunkCount = 0;

    const streamingOpfsRoot: OpfsDirectoryHandle = {
      getDirectoryHandle: async () => streamingOpfsRoot,
      getFileHandle: async (name, options) => {
        const exists = committedDigests.has(name) || existingBlobs.has(name);
        if (!exists && !options?.create) {
          throw new DOMException('missing', 'NotFoundError');
        }
        return {
          getFile: async () => {
            const existing = existingBlobs.get(name);
            if (existing === undefined) {
              throw new DOMException('missing', 'NotFoundError');
            }
            return new File([existing], name);
          },
          createWritable: async () => {
            const stagedHasher = createHash('sha256');
            let stagedBytes = 0;
            let chunkIdx = 0;
            return {
              write: async (data: Blob | Uint8Array) => {
                chunkIdx += 1;
                if (failOnChunkIndex !== undefined && chunkIdx === failOnChunkIndex) {
                  throw new DOMException('Quota exceeded', 'QuotaExceededError');
                }
                if (data instanceof Uint8Array) {
                  stagedHasher.update(data);
                  stagedBytes += data.byteLength;
                  writtenChunkCount += 1;
                } else {
                  const buf = new Uint8Array(await data.arrayBuffer());
                  stagedHasher.update(buf);
                  stagedBytes += buf.byteLength;
                  writtenChunkCount += 1;
                }
              },
              close: async () => {
                committedDigests.set(name, {
                  bytes: stagedBytes,
                  sha256: stagedHasher.digest('hex'),
                });
              },
              abort: async () => {
                writableAborts += 1;
              },
            };
          },
        };
      },
      removeEntry: async (name) => {
        removedEntries += 1;
        committedDigests.delete(name);
        existingBlobs.delete(name);
      },
    };

    const OriginalBlob = globalThis.Blob;
    let maxConstructedBlobBytes = 0;
    const BlobSpy = class extends OriginalBlob {
      constructor(blobParts?: BlobPart[], options?: BlobPropertyBag) {
        super(blobParts, options);
        if (this.size > maxConstructedBlobBytes) {
          maxConstructedBlobBytes = this.size;
        }
      }
    };
    vi.stubGlobal('Blob', BlobSpy);

    try {
      const make33MiBStream = () => {
        let emitted = 0;
        return new ReadableStream<Uint8Array>({
          pull(streamController) {
            if (emitted >= chunkCount) {
              streamController.close();
              return;
            }
            emitted += 1;
            streamController.enqueue(templateChunk);
          },
        });
      };

      const cache = new OpfsOriginalAssetCache(streamingOpfsRoot, immediateLocks);
      let openStreamCalls = 0;
      const result = await cache.putStreamIfAbsentOrCorrupt(desc, async () => {
        openStreamCalls += 1;
        return make33MiBStream();
      });

      expect(result).toEqual({ verified: true, cached: true });
      expect(openStreamCalls).toBe(1);
      expect(writtenChunkCount).toBe(chunkCount);
      // Zero Blob constructions during the entire 33 MiB stream:
      expect(maxConstructedBlobBytes).toBe(0);
      expect(committedDigests.get(`${assetId}.bin`)).toEqual({
        bytes: totalBytes,
        sha256: expectedSha256,
      });

      // Quota failure mid-stream aborts writable, removes newly created entry, and STILL finishes O(1) SHA-256 verification:
      committedDigests.clear();
      failOnChunkIndex = 10;
      let streamedChunksOnQuotaFail = 0;
      const quotaResult = await cache.putStreamIfAbsentOrCorrupt(desc, async () => {
        let emitted = 0;
        return new ReadableStream<Uint8Array>({
          pull(streamController) {
            if (emitted >= chunkCount) {
              streamController.close();
              return;
            }
            emitted += 1;
            streamedChunksOnQuotaFail += 1;
            streamController.enqueue(templateChunk);
          },
        });
      });
      expect(quotaResult).toEqual({ verified: true, cached: false });
      expect(streamedChunksOnQuotaFail).toBe(chunkCount);
      expect(writableAborts).toBe(1);
      expect(removedEntries).toBe(1);
      expect(committedDigests.has(`${assetId}.bin`)).toBe(false);
      expect(maxConstructedBlobBytes).toBe(0);

      // Valid pre-existing OPFS entry returns { verified: true, cached: true } with 0 openStream calls:
      const smallValid = new Uint8Array([10, 20, 30, 40]);
      const smallDesc = descriptor(
        smallValid,
        `joylib-${createHash('sha256').update(smallValid).digest('hex')}`,
      );
      existingBlobs.set(
        `${smallDesc.assetId}.bin`,
        new OriginalBlob([smallValid], { type: 'video/mp4' }),
      );
      let cachedOpenCalls = 0;
      expect(
        await cache.putStreamIfAbsentOrCorrupt(smallDesc, async () => {
          cachedOpenCalls += 1;
          return new ReadableStream<Uint8Array>();
        }),
      ).toEqual({ verified: true, cached: true });
      expect(cachedOpenCalls).toBe(0);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
