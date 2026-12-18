import { createHash } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { sliceExportAudioRange } from './export-audio-range.js';
import {
  appendArrayBufferInChunks,
  appendBlobInChunks,
  appendInterleavedPcm,
  shouldUseNativeAacFallback,
} from './headless-render-chunks.js';

describe('appendArrayBufferInChunks', () => {
  it('selects the fallback only for an enabled native route with unsupported AAC', () => {
    const aac = {
      ok: false,
      reason: 'This browser cannot encode AAC audio, so it cannot export MP4 with audio.',
    };
    expect(shouldUseNativeAacFallback(aac, true)).toBe(true);
    expect(shouldUseNativeAacFallback(aac, false)).toBe(false);
    expect(shouldUseNativeAacFallback({ ok: false, reason: 'video unavailable' }, true)).toBe(
      false,
    );
    expect(shouldUseNativeAacFallback({ ok: true }, true)).toBe(false);
  });
  it('streams ordered little-endian interleaved stereo PCM and refuses mismatched channels', async () => {
    const chunks: Buffer[] = [];
    await appendInterleavedPcm(
      [Float32Array.from([0.25, -0.5]), Float32Array.from([0.75, -1])],
      async (bytes) => {
        chunks.push(Buffer.from(bytes));
      },
    );
    const pcm = Buffer.concat(chunks);
    expect([0, 4, 8, 12].map((offset) => pcm.readFloatLE(offset))).toEqual([0.25, 0.75, -0.5, -1]);
    await expect(
      appendInterleavedPcm([new Float32Array(1), new Float32Array(2)], async () => {}),
    ).rejects.toThrow();
    const append = vi.fn(async () => {});
    await expect(
      appendInterleavedPcm([new Float32Array(2), new Float32Array(2)], append, 3),
    ).rejects.toThrow(/invalid stereo pcm/i);
    await expect(
      appendInterleavedPcm([new Float32Array(2), new Float32Array(2)], append, 1),
    ).rejects.toThrow(/invalid stereo pcm/i);
    expect(append).not.toHaveBeenCalled();
  });
  it('partitions adjacent sub-sample tails without dropping or adding a PCM frame', async () => {
    const mixed = { startUs: 0, endUs: 44 };
    const full = [Float32Array.of(1, 2, 3), Float32Array.of(-1, -2, -3)];
    const first = sliceExportAudioRange(full, 48_000, mixed, { startUs: 0, endUs: 21 });
    const empty = sliceExportAudioRange(full, 48_000, mixed, { startUs: 21, endUs: 22 });
    const last = sliceExportAudioRange(full, 48_000, mixed, { startUs: 22, endUs: 44 });
    expect(first.map((channel) => channel.length)).toEqual([2, 2]);
    expect(empty.map((channel) => channel.length)).toEqual([0, 0]);
    expect(last.map((channel) => channel.length)).toEqual([1, 1]);
    const chunks: Buffer[] = [];
    for (const channels of [first, last])
      await appendInterleavedPcm(channels, async (chunk) => {
        chunks.push(Buffer.from(chunk));
      });
    const wire = Buffer.concat(chunks);
    expect([0, 4, 8, 12, 16, 20].map((offset) => wire.readFloatLE(offset))).toEqual([
      1, -1, 2, -2, 3, -3,
    ]);
  });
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
