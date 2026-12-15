import { mkdtemp, readdir, readFile, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { encodeWaveformPeakFile, type WaveformPeakIdentity } from '@joy-media/audio-core';
// Complements waveform-peak-cache.test.ts with startup disk inventory checks.
import { WaveformPeakCache, waveformPeakKey } from './waveform-peak-cache.js';

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});
const source: WaveformPeakIdentity = {
  sha256: 'ab'.repeat(32),
  sourceBytes: 1234,
  streamIndex: 0,
  decoderVersion: 1,
  sampleRate: 256,
  channels: 1,
  sampleCount: 4,
  durationUs: 30000,
};
function packed(identity: WaveformPeakIdentity) {
  return encodeWaveformPeakFile({
    identity,
    levels: [256, 64, 16, 4].map((rate) => ({
      bucketsPerSecond: rate,
      channels: [
        Array.from(
          { length: Math.ceil((identity.sampleCount * rate) / identity.sampleRate) },
          () => ({ min: -0.5, max: 0.5 }),
        ),
      ],
    })),
  });
}
const file = (identity: WaveformPeakIdentity) => waveformPeakKey(identity) + '.jwpk';

describe('waveform cache startup inventory', () => {
  it('enforces the disk quota on a cold read and keeps the requested entry', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'joy-peaks-start-'));
    roots.push(dir);
    const old = { ...source, streamIndex: 1 };
    const recent = { ...source, streamIndex: 2 };
    const bytes = packed(source);
    for (const [id, time] of [
      [old, 1000],
      [recent, 2000],
      [source, 3000],
    ] as const) {
      await writeFile(join(dir, file(id)), packed(id));
      await utimes(join(dir, file(id)), time, time);
    }
    const build = vi.fn(async () => bytes);
    const cache = new WaveformPeakCache(dir, 0, bytes.length * 2);
    expect(await cache.get(source, () => true, build)).toEqual(bytes);
    expect(build).not.toHaveBeenCalled();
    const names = await readdir(dir);
    expect(names).toContain(file(source));
    expect(names).not.toContain(file(old));
    expect(names).toContain(file(recent));
  });

  it('removes abandoned cache temporary files only', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'joy-peaks-start-'));
    roots.push(dir);
    const bytes = packed(source);
    const temp = file(source) + '.12345678-1234-4234-8234-123456789abc.tmp';
    const unrelated = ['notes.tmp', 'other.jwpk.tmp', file(source) + '.not-a-uuid.tmp'];
    await writeFile(join(dir, file(source)), bytes);
    for (const name of [temp, ...unrelated]) await writeFile(join(dir, name), 'retained fixture');
    const cache = new WaveformPeakCache(dir, 0, 10000);
    expect(
      await cache.get(
        source,
        () => true,
        async () => bytes,
      ),
    ).toEqual(bytes);
    const names = await readdir(dir);
    expect(names).not.toContain(temp);
    for (const name of unrelated) {
      expect(names).toContain(name);
      expect(await readFile(join(dir, name), 'utf8')).toBe('retained fixture');
    }
    expect(new Uint8Array(await readFile(join(dir, file(source))))).toEqual(bytes);
  });
});
