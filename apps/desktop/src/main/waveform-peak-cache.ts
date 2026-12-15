import { createHash, randomUUID } from 'node:crypto';
import { lstat, mkdir, readFile, readdir, rename, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { validateWaveformPeakFile, type WaveformPeakIdentity } from '@joy-media/audio-core';

// Only the verified media owner supplies this identity. Zoom and project UI state
// must never participate in content reuse.
export function waveformPeakKey(i: WaveformPeakIdentity): string {
  return createHash('sha256')
    .update(
      JSON.stringify([
        'jwpk-v1',
        i.sha256,
        i.sourceBytes,
        i.streamIndex,
        i.decoderVersion,
        i.sampleRate,
        i.channels,
        i.sampleCount,
        i.durationUs,
      ]),
    )
    .digest('hex');
}

function check(current: () => boolean) {
  if (!current()) throw new DOMException('Waveform owner changed', 'AbortError');
}

/** One owner per private cache directory. Only publication and eviction serialize. */
export class WaveformPeakCache {
  readonly #memory = new Map<string, Uint8Array>();
  #used = 0;
  #writes = Promise.resolve();
  constructor(
    private readonly directory: string,
    private readonly memoryBytes: number,
    private readonly diskBytes: number,
  ) {
    for (const n of [memoryBytes, diskBytes])
      if (!Number.isSafeInteger(n) || n < 0) throw new RangeError('Invalid peak cache budget');
  }
  get memoryUsed() {
    return this.#used;
  }

  async get(
    identity: WaveformPeakIdentity,
    isCurrent: () => boolean,
    build: () => Promise<Uint8Array>,
  ): Promise<Uint8Array> {
    check(isCurrent);
    const expected = { ...identity };
    const key = waveformPeakKey(expected);
    const hit = this.#memory.get(key);
    if (hit) {
      this.#memory.delete(key);
      this.#memory.set(key, hit);
      return hit.slice();
    }
    const path = join(this.directory, key + '.jwpk');
    let bytes: Uint8Array | undefined;
    if (this.diskBytes) {
      try {
        const stat = await lstat(path);
        if (stat.isFile() && stat.size <= Math.min(this.diskBytes, 64 * 1024 * 1024)) {
          const data = await readFile(path);
          validateWaveformPeakFile(data, expected);
          bytes = new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
        }
      } catch (error) {
        if (!(error instanceof RangeError) && (error as NodeJS.ErrnoException).code !== 'ENOENT')
          throw error;
      }
    }
    check(isCurrent);
    if (!bytes) {
      const built = await build();
      check(isCurrent);
      validateWaveformPeakFile(built, expected);
      const packed = new Uint8Array(built);
      if (packed.length <= this.diskBytes) {
        const publish = this.#writes.then(() => this.#publish(path, packed, isCurrent));
        this.#writes = publish.catch(() => {});
        await publish;
      }
      bytes = packed;
    }
    check(isCurrent);
    if (bytes.length <= this.memoryBytes && !this.#memory.has(key)) {
      while (this.#used + bytes.length > this.memoryBytes) {
        const oldest = this.#memory.entries().next().value!;
        this.#memory.delete(oldest[0]);
        this.#used -= oldest[1].length;
      }
      this.#memory.set(key, bytes);
      this.#used += bytes.length;
    }
    return bytes.slice();
  }

  async #publish(path: string, bytes: Uint8Array, current: () => boolean) {
    check(current);
    await mkdir(this.directory, { recursive: true });
    const tmp = path + '.' + randomUUID() + '.tmp';
    try {
      await writeFile(tmp, bytes, { flag: 'wx' });
      const entries = [];
      let size = bytes.length;
      for (const name of await readdir(this.directory)) {
        if (!/^[a-f0-9]{64}\.jwpk$/.test(name)) continue;
        const file = join(this.directory, name);
        if (file === path) continue;
        const stat = await lstat(file);
        if (!stat.isFile()) continue;
        entries.push({ file, size: stat.size, time: stat.mtimeMs });
        size += stat.size;
      }
      for (const entry of entries.sort((a, b) => a.time - b.time)) {
        if (size <= this.diskBytes) break;
        check(current);
        await unlink(entry.file);
        size -= entry.size;
      }
      check(current);
      await rename(tmp, path);
    } finally {
      await unlink(tmp).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== 'ENOENT') throw error;
      });
    }
  }
}
