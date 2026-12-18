import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { encodeWaveformPeakFile, type WaveformPeakIdentity } from '@joy-media/audio-core';
// Complements waveform-peak-cache.test.ts with cross-instance and generation cases.
import { WaveformPeakCache, waveformPeakKey } from './waveform-peak-cache.js';

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});
async function directory() {
  const root = await mkdtemp(join(tmpdir(), 'joy-peaks-extra-'));
  roots.push(root);
  return root;
}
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

describe('waveform cache generation and disk boundaries', () => {
  it('discards an old project build completing after a new project publishes', async () => {
    const dir = await directory();
    const cache = new WaveformPeakCache(dir, 10000, 10000);
    const next = { ...source, sha256: 'cd'.repeat(32) };
    let release!: (bytes: Uint8Array) => void;
    let entered!: () => void;
    const started = new Promise<void>((resolve) => (entered = resolve));
    const pending = new Promise<Uint8Array>((resolve) => (release = resolve));
    let generation = 1;
    const old = cache.get(
      source,
      () => generation === 1,
      () => {
        entered();
        return pending;
      },
    );
    const rejected = expect(old).rejects.toMatchObject({ name: 'AbortError' });
    await started;
    generation = 2;
    const fresh = await cache.get(
      next,
      () => generation === 2,
      async () => packed(next),
    );
    release(packed(source));
    await rejected;
    expect(fresh).toEqual(packed(next));
    expect((await readdir(dir)).filter((name) => name.endsWith('.jwpk'))).toEqual([file(next)]);
    expect(cache.memoryUsed).toBe(fresh.length);
  });

  it('reuses verified disk content in a fresh cache instance', async () => {
    const dir = await directory();
    const bytes = packed(source);
    await new WaveformPeakCache(dir, 0, 10000).get(
      source,
      () => true,
      async () => bytes,
    );
    const build = vi.fn(async () => bytes);
    const cold = new WaveformPeakCache(dir, 0, 10000);
    expect(await cold.get(source, () => true, build)).toEqual(bytes);
    expect(build).not.toHaveBeenCalled();
    expect(cold.memoryUsed).toBe(0);
  });

  it('returns an oversized build without evicting existing disk entries', async () => {
    const dir = await directory();
    const bytes = packed(source);
    const cache = new WaveformPeakCache(dir, 0, bytes.length);
    await cache.get(
      source,
      () => true,
      async () => bytes,
    );
    const large = { ...source, sha256: 'ef'.repeat(32), sampleCount: 100, durationUs: 400000 };
    const largeBytes = packed(large);
    expect(largeBytes.length).toBeGreaterThan(bytes.length);
    expect(
      await cache.get(
        large,
        () => true,
        async () => largeBytes,
      ),
    ).toEqual(largeBytes);
    expect((await readdir(dir)).filter((name) => name.endsWith('.jwpk'))).toEqual([file(source)]);
    expect(new Uint8Array(await readFile(join(dir, file(source))))).toEqual(bytes);
  });
});
