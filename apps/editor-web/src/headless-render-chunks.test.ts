import { createHash } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { appendArrayBufferInChunks, appendBlobInChunks } from './headless-render-chunks.js';

describe('appendArrayBufferInChunks', () => {
  it('shares the bounded ordered protocol with Blob exports', async () => {
    const bytes = Uint8Array.from({ length: 1024 * 1024 + 13 }, (_, index) => index % 239);
    const appended: Uint8Array[] = [];
    await appendBlobInChunks(new Blob([bytes]), async (chunk) => {
      appended.push(new Uint8Array(chunk));
    });

    const reconstructed = Buffer.concat(appended.map((chunk) => Buffer.from(chunk)));
    expect(appended.map((chunk) => chunk.byteLength)).toEqual([1024 * 1024, 13]);
    expect(reconstructed).toEqual(Buffer.from(bytes));
  });

  it('sends a large frame in exact, ordered chunks before completing', async () => {
    const bytes = Uint8Array.from({ length: 2 * 1024 * 1024 + 37 }, (_, index) => index % 251);
    const appended: Uint8Array[] = [];
    const append = vi.fn(async (chunk: ArrayBuffer) => {
      appended.push(new Uint8Array(chunk));
    });

    await appendArrayBufferInChunks(bytes.buffer, append);

    expect(append).toHaveBeenCalledTimes(3);
    expect(appended.map((chunk) => chunk.byteLength)).toEqual([1024 * 1024, 1024 * 1024, 37]);
    const reconstructed = Buffer.concat(appended.map((chunk) => Buffer.from(chunk)));
    expect(reconstructed).toHaveLength(bytes.byteLength);
    expect(createHash('sha256').update(reconstructed).digest('hex')).toBe(
      createHash('sha256').update(bytes).digest('hex'),
    );
  });

  it('stops on an interrupted chunk and leaves completion to the caller', async () => {
    const bytes = new Uint8Array(2 * 1024 * 1024 + 1).buffer;
    const append = vi.fn(async (_chunk: ArrayBuffer) => {
      if (append.mock.calls.length === 2) throw new Error('interrupted append');
    });
    const finish = vi.fn();

    await expect(appendArrayBufferInChunks(bytes, append).then(finish)).rejects.toThrow(
      'interrupted append',
    );

    expect(append).toHaveBeenCalledTimes(2);
    expect(finish).not.toHaveBeenCalled();
  });
});
