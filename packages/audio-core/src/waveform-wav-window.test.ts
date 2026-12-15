import { it, expect, vi } from 'vitest';
import { readVerifiedWavWindow } from './waveform-wav-window.js';
function fixture(frames: number) {
  const format = new Uint8Array(16),
    v = new DataView(format.buffer);
  v.setUint16(0, 1, true);
  v.setUint16(2, 2, true);
  v.setUint32(4, 48000, true);
  v.setUint32(8, 192000, true);
  v.setUint16(12, 4, true);
  v.setUint16(14, 16, true);
  const data = new Uint8Array(frames * 4),
    d = new DataView(data.buffer);
  for (let i = 0; i < frames; i++) {
    d.setInt16(i * 4, 16384, true);
    d.setInt16(i * 4 + 2, -32768, true);
  }
  return {
    scan: {
      identity: {
        sha256: 'ab'.repeat(32),
        sourceBytes: data.length + 44,
        streamIndex: 0,
        decoderVersion: 1,
        sampleRate: 48000,
        channels: 2,
        sampleCount: frames,
        durationUs: 10000000,
      },
      dataOffset: 44,
      dataLength: data.length,
      format,
    },
    data,
  };
}
it('reads only bounded requested stereo frames, in <=64 KiB pieces', async () => {
  const { scan, data } = fixture(65536);
  const read = vi.fn(async (offset: number, length: number) =>
    data.slice(offset - 44, offset - 44 + length),
  );
  const result = await readVerifiedWavWindow(scan, 1, 65536, read);
  expect(result[0]).toHaveLength(65535);
  expect(result[0]![0]).toBe(0.5);
  expect(result[1]![65534]).toBe(-1);
  expect(read.mock.calls[0]).toEqual([48, 65536]);
  expect(read.mock.calls.every(([, length]) => length <= 65536)).toBe(true);
  expect(read.mock.calls.reduce((sum, [, length]) => sum + length, 0)).toBe(65535 * 4);
});
it('rejects invalid bounds, mismatched source metadata and short reads', async () => {
  const { scan, data } = fixture(4);
  const read = async () => data;
  await expect(readVerifiedWavWindow(scan, 0, 5, read)).rejects.toThrow();
  await expect(readVerifiedWavWindow({ ...scan, dataLength: 1 }, 0, 1, read)).rejects.toThrow();
  await expect(readVerifiedWavWindow(scan, 0, 1, async () => new Uint8Array(0))).rejects.toThrow();
});
it('does not deliver data after abort during a read', async () => {
  const { scan } = fixture(4);
  const controller = new AbortController();
  await expect(
    readVerifiedWavWindow(
      scan,
      0,
      1,
      async () => {
        controller.abort();
        return new Uint8Array(4);
      },
      controller.signal,
    ),
  ).rejects.toMatchObject({ name: 'AbortError' });
});
