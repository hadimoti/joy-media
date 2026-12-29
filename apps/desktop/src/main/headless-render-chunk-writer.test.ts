import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { open, type FileHandle } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { HeadlessChunkFileWriter } from './headless-render-chunk-writer.js';

const tempDirs: string[] = [];

function makeTempDir(prefix = 'joy-chunk-writer-test-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

describe('HeadlessChunkFileWriter', () => {
  it('streams multiple chunks with exact byte-for-byte parity and closes handle cleanly for Windows unlink', async () => {
    const dir = makeTempDir();
    const outPath = join(dir, 'encoded.mp4');
    const writer = new HeadlessChunkFileWriter();
    const expectedHash = createHash('sha256');
    const chunks: Buffer[] = [];
    for (let i = 0; i < 8; i++) {
      const buf = Buffer.alloc(64 * 1024, (i * 37 + 13) & 0xff);
      chunks.push(buf);
      expectedHash.update(buf);
    }

    try {
      let total = 0;
      for (const chunk of chunks) {
        total = await writer.append(outPath, chunk, {
          maxTotalBytes: 1024 * 1024,
          maxChunkBytes: 128 * 1024,
        });
      }
      expect(total).toBe(8 * 64 * 1024);
      expect(writer.isOpen).toBe(true);
    } finally {
      await writer.close();
    }

    expect(writer.isOpen).toBe(false);
    expect(writer.isClosed).toBe(true);
    const written = readFileSync(outPath);
    expect(written.byteLength).toBe(8 * 64 * 1024);
    expect(createHash('sha256').update(written).digest('hex')).toBe(expectedHash.digest('hex'));

    // Immediate unlink on Windows proves no leaked handle
    unlinkSync(outPath);
    expect(existsSync(outPath)).toBe(false);
  });

  it('preserves exclusive creation (wx) and refuses overwriting an existing file', async () => {
    const dir = makeTempDir();
    const outPath = join(dir, 'existing.mp4');
    writeFileSync(outPath, 'sentinel-content', 'utf8');
    const writer = new HeadlessChunkFileWriter();

    await expect(
      writer.append(outPath, Buffer.from('overwrite-attempt'), {
        maxTotalBytes: 1024,
      }),
    ).rejects.toThrow(/EEXIST/i);
    expect(writer.isOpen).toBe(false);
    expect(readFileSync(outPath, 'utf8')).toBe('sentinel-content');
    await writer.close();
  });

  it('enforces maxTotalBytes, maxChunkBytes, and path stability, and closes cleanly for unlink', async () => {
    const dir = makeTempDir();
    const outPath = join(dir, 'bounded.mp4');
    const otherPath = join(dir, 'other.mp4');
    const writer = new HeadlessChunkFileWriter();

    try {
      await writer.append(outPath, Buffer.alloc(600, 1), {
        maxTotalBytes: 1000,
        maxChunkBytes: 700,
        maxTotalBytesMessage: 'ProRes limit exceeded',
      });

      // Exceeding maxTotalBytes rejects with custom message without writing
      await expect(
        writer.append(outPath, Buffer.alloc(401, 2), {
          maxTotalBytes: 1000,
          maxChunkBytes: 700,
          maxTotalBytesMessage: 'ProRes limit exceeded',
        }),
      ).rejects.toThrow('ProRes limit exceeded');

      // Exceeding maxChunkBytes rejects
      await expect(
        writer.append(outPath, Buffer.alloc(300, 3), {
          maxTotalBytes: 1000,
          maxChunkBytes: 256,
          invalidChunkMessage: 'Chunk too big',
        }),
      ).rejects.toThrow('Chunk too big');

      // Changing path after opening rejects
      await expect(
        writer.append(otherPath, Buffer.alloc(10, 4), {
          maxTotalBytes: 1000,
          invalidChunkMessage: 'Invalid path change',
        }),
      ).rejects.toThrow('Invalid path change');

      expect(writer.bytesWritten).toBe(600);
    } finally {
      await writer.close();
    }

    expect(readFileSync(outPath).byteLength).toBe(600);
    unlinkSync(outPath);
    expect(existsSync(outPath)).toBe(false);
  });

  it('maps ENOSPC on write failure and closes the real OS FileHandle immediately so Windows unlink succeeds', async () => {
    const dir = makeTempDir();
    const outPath = join(dir, 'enospc.pngstream');
    let writeCalls = 0;
    let realCloseCalls = 0;

    const writer = new HeadlessChunkFileWriter(async (filePath, flags) => {
      const realHandle = await open(filePath, flags);
      const wrapped = {
        write: async (buffer: Uint8Array, offset?: number, length?: number) => {
          writeCalls++;
          if (writeCalls === 2) {
            const err = new Error('no space left on device') as NodeJS.ErrnoException;
            err.code = 'ENOSPC';
            throw err;
          }
          return realHandle.write(buffer, offset, length);
        },
        close: async () => {
          realCloseCalls++;
          return realHandle.close();
        },
      } as unknown as FileHandle;
      return wrapped;
    });

    await writer.append(outPath, Buffer.alloc(1024, 0xab), {
      maxTotalBytes: 10_000,
      enospcMessage: 'The ProRes staging volume ran out of disk space.',
    });

    await expect(
      writer.append(outPath, Buffer.alloc(1024, 0xcd), {
        maxTotalBytes: 10_000,
        enospcMessage: 'The ProRes staging volume ran out of disk space.',
      }),
    ).rejects.toThrow('The ProRes staging volume ran out of disk space.');

    expect(realCloseCalls).toBe(1);
    expect(writer.isOpen).toBe(false);
    expect(writer.isClosed).toBe(true);

    // Must unlink immediately on Windows without needing another close() call
    unlinkSync(outPath);
    expect(existsSync(outPath)).toBe(false);
  });

  it('handles partial short writes from FileHandle.write without dropping or duplicating bytes', async () => {
    const dir = makeTempDir();
    const outPath = join(dir, 'partial.bin');
    const payload = Buffer.from('ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789', 'utf8');

    const writer = new HeadlessChunkFileWriter(async (filePath, flags) => {
      const realHandle = await open(filePath, flags);
      return {
        write: async (buffer: Uint8Array, offset = 0, length = buffer.byteLength) => {
          // Force short writes of at most 7 bytes per syscall
          const step = Math.min(7, length);
          return realHandle.write(buffer, offset, step);
        },
        close: () => realHandle.close(),
      } as unknown as FileHandle;
    });

    try {
      await writer.append(outPath, payload, { maxTotalBytes: 1024 });
    } finally {
      await writer.close();
    }

    expect(readFileSync(outPath, 'utf8')).toBe(payload.toString('utf8'));
    unlinkSync(outPath);
  });

  it('closes deterministically without racing when close() is called mid-write (cancel/abort)', async () => {
    const dir = makeTempDir();
    const outPath = join(dir, 'cancelled.mp4');
    let releaseWrite!: () => void;
    let writeStarted!: () => void;
    const writeStartedPromise = new Promise<void>((r) => {
      writeStarted = r;
    });
    const events: string[] = [];

    const writer = new HeadlessChunkFileWriter(async (filePath, flags) => {
      const realHandle = await open(filePath, flags);
      return {
        write: async (buffer: Uint8Array, offset?: number, length?: number) => {
          events.push('write-start');
          writeStarted();
          await new Promise<void>((r) => {
            releaseWrite = r;
          });
          const res = await realHandle.write(buffer, offset, length);
          events.push('write-end');
          return res;
        },
        close: async () => {
          events.push('close');
          return realHandle.close();
        },
      } as unknown as FileHandle;
    });

    const appendPromise = writer.append(outPath, Buffer.alloc(2048, 0x55), {
      maxTotalBytes: 10_000,
    });
    await writeStartedPromise;

    // Trigger close() while write() is still awaiting (simulating cancel/abort/window close)
    const closePromise = writer.close();
    // Subsequent appends must immediately reject while closing
    await expect(
      writer.append(outPath, Buffer.alloc(16, 0x11), { maxTotalBytes: 10_000 }),
    ).rejects.toThrow(/closed/i);

    releaseWrite();
    await appendPromise;
    await closePromise;

    expect(events).toEqual(['write-start', 'write-end', 'close']);
    expect(writer.isOpen).toBe(false);
    unlinkSync(outPath);
    expect(existsSync(outPath)).toBe(false);
  });
});
