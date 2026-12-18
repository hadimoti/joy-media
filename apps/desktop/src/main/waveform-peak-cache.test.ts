import { mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { encodeWaveformPeakFile, type WaveformPeakIdentity } from '@joy-media/audio-core';
import { WaveformPeakCache, waveformPeakKey } from './waveform-peak-cache.js';

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});
async function directory() {
  const root = await mkdtemp(join(tmpdir(), 'joy-peaks-cache-'));
  roots.push(root);
  return root;
}
const identity: WaveformPeakIdentity = {
  sha256: 'ab'.repeat(32),
  sourceBytes: 1234,
  streamIndex: 0,
  decoderVersion: 1,
  sampleRate: 256,
  channels: 1,
  sampleCount: 4,
  durationUs: 30000,
};
function packed(i: WaveformPeakIdentity) {
  return encodeWaveformPeakFile({
    identity: i,
    levels: [256, 64, 16, 4].map((rate) => ({
      bucketsPerSecond: rate,
      channels: Array.from({ length: i.channels }, () =>
        Array.from({ length: Math.ceil((i.sampleCount * rate) / i.sampleRate) }, () => ({
          min: -0.5,
          max: 0.5,
        })),
      ),
    })),
  });
}
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => (resolve = done));
  return { promise, resolve };
}

describe('waveform peak cache', () => {
  it('keys verified source, stream, channel and decoder generations separately', () => {
    const key = waveformPeakKey(identity);
    expect(key).toMatch(/^[a-f0-9]{64}$/);
    for (const changed of [
      { sha256: 'cd'.repeat(32) },
      { streamIndex: 1 },
      { decoderVersion: 2 },
      { channels: 2 },
      { sampleRate: 512 },
      { sampleCount: 5 },
      { sourceBytes: 1235 },
      { durationUs: 30001 },
    ])
      expect(waveformPeakKey({ ...identity, ...changed })).not.toBe(key);
  });
  it('returns fresh copies on build and memory hits and persists a verified file', async () => {
    const dir = await directory(),
      bytes = packed(identity),
      cache = new WaveformPeakCache(dir, bytes.length * 2, bytes.length * 2),
      build = vi.fn(async () => bytes);
    const first = await cache.get(identity, () => true, build);
    first[0] = first[0]! ^ 255;
    const second = await cache.get(identity, () => true, build);
    expect(second).toEqual(bytes);
    expect(second).not.toBe(bytes);
    expect(build).toHaveBeenCalledOnce();
    expect(cache.memoryUsed).toBeLessThanOrEqual(bytes.length * 2);
    expect(new Uint8Array(await readFile(join(dir, `${waveformPeakKey(identity)}.jwpk`)))).toEqual(
      bytes,
    );
  });
  it('rebuilds corrupt files and rejects malformed build output', async () => {
    const dir = await directory(),
      bytes = packed(identity),
      file = join(dir, `${waveformPeakKey(identity)}.jwpk`);
    await writeFile(file, Uint8Array.of(1, 2, 3));
    const cache = new WaveformPeakCache(dir, 0, bytes.length * 2),
      build = vi.fn(async () => bytes);
    expect(await cache.get(identity, () => true, build)).toEqual(bytes);
    expect(build).toHaveBeenCalledOnce();
    const other = { ...identity, streamIndex: 1 };
    await expect(
      cache.get(
        other,
        () => true,
        async () => Uint8Array.of(1, 2, 3),
      ),
    ).rejects.toThrow();
    expect(await readdir(dir)).not.toContain(`${waveformPeakKey(other)}.jwpk`);
  });
  it('does not publish a result when its generation becomes stale during build', async () => {
    const dir = await directory(),
      bytes = packed(identity),
      cache = new WaveformPeakCache(dir, bytes.length * 2, bytes.length * 2),
      pending = deferred<Uint8Array>();
    const entered = deferred<void>();
    let current = true;
    const request = cache.get(
      identity,
      () => current,
      () => {
        entered.resolve();
        return pending.promise;
      },
    );
    await entered.promise;
    current = false;
    pending.resolve(bytes);
    await expect(request).rejects.toMatchObject({ name: 'AbortError' });
    expect(await readdir(dir)).not.toContain(`${waveformPeakKey(identity)}.jwpk`);
    expect(cache.memoryUsed).toBe(0);
  });
  it('honors memory and disk byte budgets across distinct identities', async () => {
    const dir = await directory(),
      bytes = packed(identity),
      cache = new WaveformPeakCache(dir, bytes.length, bytes.length);
    const next = { ...identity, streamIndex: 1 };
    await cache.get(
      identity,
      () => true,
      async () => bytes,
    );
    await cache.get(
      next,
      () => true,
      async () => packed(next),
    );
    expect(cache.memoryUsed).toBeLessThanOrEqual(bytes.length);
    const files = (await readdir(dir)).filter((n) => n.endsWith('.jwpk'));
    const sizes = await Promise.all(files.map((n) => stat(join(dir, n))));
    expect(sizes.reduce((a, b) => a + b.size, 0)).toBeLessThanOrEqual(bytes.length);
  });
});
