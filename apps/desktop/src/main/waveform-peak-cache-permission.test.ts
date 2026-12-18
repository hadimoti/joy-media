import { it, expect, vi, beforeEach } from 'vitest';
import { encodeWaveformPeakFile } from '@joy-media/audio-core';
const fake = vi.hoisted(() => ({
  readdir: vi.fn(),
  lstat: vi.fn(),
  readFile: vi.fn(),
  mkdir: vi.fn(),
  writeFile: vi.fn(),
  unlink: vi.fn(),
  rename: vi.fn(),
}));
vi.mock('node:fs/promises', () => ({
  readdir: fake.readdir,
  lstat: fake.lstat,
  readFile: fake.readFile,
  mkdir: fake.mkdir,
  writeFile: fake.writeFile,
  unlink: fake.unlink,
}));
vi.mock('node:fs', () => ({ renameSync: fake.rename }));
import { WaveformPeakCache } from './waveform-peak-cache.js';
const identity = {
  sha256: 'ab'.repeat(32),
  sourceBytes: 12,
  streamIndex: 0,
  decoderVersion: 1,
  sampleRate: 256,
  channels: 1,
  sampleCount: 4,
  durationUs: 30000,
};
const bytes = () =>
  encodeWaveformPeakFile({
    identity,
    levels: [256, 64, 16, 4].map((rate) => ({
      bucketsPerSecond: rate,
      channels: [
        Array.from({ length: Math.ceil((4 * rate) / 256) }, () => ({
          min: 0,
          max: 0,
        })),
      ],
    })),
  });
const err = (code: string) => Object.assign(new Error(code), { code });
beforeEach(() => {
  vi.clearAllMocks();
  fake.readdir.mockReset().mockResolvedValue([]);
  fake.lstat.mockReset().mockRejectedValue(err('ENOENT'));
  fake.mkdir.mockReset().mockResolvedValue(undefined);
  fake.writeFile.mockReset().mockResolvedValue(undefined);
  fake.unlink.mockReset().mockRejectedValue(err('ENOENT'));
  fake.rename.mockReset();
});
it('retries failed startup rather than retaining a rejected promise', async () => {
  fake.readdir.mockRejectedValueOnce(err('EIO')).mockResolvedValue([]);
  const cache = new WaveformPeakCache('cache', 0, 0);
  await expect(
    cache.get(
      identity,
      () => true,
      async () => bytes(),
    ),
  ).rejects.toMatchObject({ code: 'EIO' });
  expect(
    await cache.get(
      identity,
      () => true,
      async () => bytes(),
    ),
  ).toEqual(bytes());
  expect(fake.readdir).toHaveBeenCalledTimes(2);
});
it.each(['EACCES', 'EPERM'])(
  'bypasses derivative cache permission %s with a fresh validated build',
  async (code) => {
    fake.readdir.mockRejectedValueOnce(err(code));
    const cache = new WaveformPeakCache('cache', 0, 10000),
      build = vi.fn(async () => bytes());
    expect(await cache.get(identity, () => true, build)).toEqual(bytes());
    expect(build).toHaveBeenCalledOnce();
    expect(fake.writeFile).not.toHaveBeenCalled();
  },
);
it('ignores a disappeared entry during trim', async () => {
  fake.readdir.mockResolvedValueOnce(['a'.repeat(64) + '.jwpk']);
  fake.lstat.mockRejectedValue(err('ENOENT'));
  const cache = new WaveformPeakCache('cache', 0, 0);
  expect(
    await cache.get(
      identity,
      () => true,
      async () => bytes(),
    ),
  ).toEqual(bytes());
});
it('does not swallow source revalidation access errors during publication', async () => {
  const cache = new WaveformPeakCache('cache', 0, 10000);
  let count = 0;
  await expect(
    cache.get(
      identity,
      () => true,
      async () => bytes(),
      async () => {
        if (++count === 2) throw err('EACCES');
        return true;
      },
    ),
  ).rejects.toMatchObject({ code: 'EACCES' });
  expect(fake.rename).not.toHaveBeenCalled();
});
it('does not publish after the owner becomes stale on a permission fallback', async () => {
  fake.readdir.mockRejectedValueOnce(err('EPERM'));
  const cache = new WaveformPeakCache('cache', 0, 10000);
  let current = true;
  await expect(
    cache.get(
      identity,
      () => current,
      async () => {
        current = false;
        return bytes();
      },
    ),
  ).rejects.toMatchObject({ name: 'AbortError' });
  expect(fake.writeFile).not.toHaveBeenCalled();
});
it('rebuilds in memory when derivative reads or writes are denied', async () => {
  const readDenied = new WaveformPeakCache('read', 0, 10000);
  fake.lstat.mockRejectedValueOnce(err('EACCES'));
  expect(
    await readDenied.get(
      identity,
      () => true,
      async () => bytes(),
    ),
  ).toEqual(bytes());
  expect(fake.writeFile).not.toHaveBeenCalled();
  fake.lstat.mockRejectedValue(err('ENOENT'));
  fake.writeFile.mockRejectedValueOnce(err('EPERM'));
  const writeDenied = new WaveformPeakCache('write', 0, 10000);
  expect(
    await writeDenied.get(
      identity,
      () => true,
      async () => bytes(),
    ),
  ).toEqual(bytes());
  expect(fake.rename).not.toHaveBeenCalled();
});
