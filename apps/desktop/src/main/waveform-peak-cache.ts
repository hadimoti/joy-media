import { createHash, randomUUID } from 'node:crypto';
import { renameSync } from 'node:fs';
import { lstat, mkdir, readFile, readdir, unlink, writeFile } from 'node:fs/promises';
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

class DerivativeCacheUnavailable extends Error {}
function isMissing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException)?.code === 'ENOENT';
}
function cacheError(error: unknown): never {
  const code = (error as NodeJS.ErrnoException)?.code;
  if (code === 'EACCES' || code === 'EPERM') throw new DerivativeCacheUnavailable();
  throw error;
}
async function cacheIO<T>(operation: () => Promise<T>): Promise<T> {
  try {
    return await operation();
  } catch (error) {
    return cacheError(error);
  }
}
function cacheSync<T>(operation: () => T): T {
  try {
    return operation();
  } catch (error) {
    return cacheError(error);
  }
}

function check(current: () => boolean) {
  if (!current()) throw new DOMException('Waveform owner changed', 'AbortError');
}

/** One owner per private cache directory. Only publication and eviction serialize. */
export class WaveformPeakCache {
  readonly #memory = new Map<string, Uint8Array>();
  #used = 0;
  #writes = Promise.resolve();
  #startup: Promise<void> | undefined;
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
    revalidate?: () => Promise<boolean>,
  ): Promise<Uint8Array> {
    check(isCurrent);
    const expected = { ...identity };
    const key = waveformPeakKey(expected);
    let diskAvailable = true;
    this.#startup ??= this.#trim();
    const startup = this.#startup;
    try {
      await startup;
    } catch (error) {
      if (this.#startup === startup) this.#startup = undefined;
      if (!(error instanceof DerivativeCacheUnavailable)) throw error;
      diskAvailable = false;
    }
    check(isCurrent);
    const hit = diskAvailable ? this.#memory.get(key) : undefined;
    if (hit) {
      this.#memory.delete(key);
      this.#memory.set(key, hit);
      return hit.slice();
    }
    const path = join(this.directory, key + '.jwpk');
    let bytes: Uint8Array | undefined;
    if (diskAvailable && this.diskBytes) {
      try {
        const stat = await cacheIO(() => lstat(path));
        if (stat.isFile() && stat.size <= Math.min(this.diskBytes, 64 * 1024 * 1024)) {
          const data = await cacheIO(() => readFile(path));
          validateWaveformPeakFile(data, expected);
          bytes = new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
        }
      } catch (error) {
        if (error instanceof DerivativeCacheUnavailable) diskAvailable = false;
        else if (!(error instanceof RangeError) && !isMissing(error)) throw error;
      }
    }
    check(isCurrent);
    if (!bytes) {
      const built = await build();
      if (revalidate && !(await revalidate()))
        throw new DOMException('Waveform owner changed', 'AbortError');
      check(isCurrent);
      validateWaveformPeakFile(built, expected);
      const packed = new Uint8Array(built);
      if (diskAvailable && packed.length <= this.diskBytes) {
        const publish = this.#writes.then(() => this.#publish(path, packed, isCurrent, revalidate));
        this.#writes = publish.catch(() => {});
        try {
          await publish;
        } catch (error) {
          if (!(error instanceof DerivativeCacheUnavailable)) throw error;
        }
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

  async #trim(keep?: string) {
    let names: string[];
    try {
      names = await cacheIO(() => readdir(this.directory));
    } catch (error) {
      if (isMissing(error)) return;
      throw error;
    }
    const entries = [];
    let size = 0;
    for (const name of names) {
      const abandoned =
        keep === undefined &&
        /^[a-f0-9]{64}\.jwpk\.[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}\.tmp$/.test(name);
      if (!abandoned && !/^[a-f0-9]{64}\.jwpk$/.test(name)) continue;
      const file = join(this.directory, name);
      let stat;
      try {
        stat = await cacheIO(() => lstat(file));
      } catch (error) {
        if (isMissing(error)) continue;
        throw error;
      }
      if (!stat.isFile()) continue;
      if (abandoned) {
        try {
          await cacheIO(() => unlink(file));
        } catch (error) {
          if (!isMissing(error)) throw error;
        }
        continue;
      }
      if (file !== keep) entries.push({ file, size: stat.size, time: stat.mtimeMs });
      size += stat.size;
    }
    for (const entry of entries.sort((a, b) => a.time - b.time)) {
      if (size <= this.diskBytes) break;
      try {
        await cacheIO(() => unlink(entry.file));
      } catch (error) {
        if (!isMissing(error)) throw error;
      }
      size -= entry.size;
    }
  }

  async #publish(
    path: string,
    bytes: Uint8Array,
    current: () => boolean,
    revalidate?: () => Promise<boolean>,
  ) {
    check(current);
    await cacheIO(() => mkdir(this.directory, { recursive: true }));
    const tmp = path + '.' + randomUUID() + '.tmp';
    try {
      await cacheIO(() => writeFile(tmp, bytes, { flag: 'wx' }));
      if (revalidate && !(await revalidate()))
        throw new DOMException('Waveform owner changed', 'AbortError');
      // No event-loop turn between checking ownership and the atomic commit.
      // Only a committed file can displace an existing entry.
      check(current);
      cacheSync(() => renameSync(tmp, path));
      await this.#trim(path);
    } finally {
      await cacheIO(() => unlink(tmp)).catch((error: unknown) => {
        if (!isMissing(error) && !(error instanceof DerivativeCacheUnavailable)) throw error;
      });
    }
  }
}
