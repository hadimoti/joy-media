import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { OpfsOriginalAssetCache } from './opfs-original-asset-cache.js';
import type { OpfsDirectoryHandle } from './opfs-asset-cache.js';

class TestLocks {
  private tails = new Map<string, Promise<void>>();
  private requests = 0;
  private waiters: { count: number; resolve: () => void }[] = [];

  waitForRequests(count: number): Promise<void> {
    if (this.requests >= count) return Promise.resolve();
    return new Promise((resolve) => {
      this.waiters.push({ count, resolve });
    });
  }

  async request<T>(name: string, callback: () => Promise<T>): Promise<T> {
    this.requests += 1;
    for (const waiter of this.waiters) if (this.requests >= waiter.count) waiter.resolve();
    const previous = this.tails.get(name) ?? Promise.resolve();
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    this.tails.set(
      name,
      previous.then(() => held),
    );
    await previous;
    try {
      return await callback();
    } finally {
      release();
    }
  }
}

function descriptor(blob: Blob, sha256: string) {
  return { assetId: 'asset-intro', bytes: blob.size, sha256, mimeType: 'video/mp4' };
}

function fixture() {
  const files = new Map<string, Blob>();
  const operations: string[] = [];
  let gateClose: (() => Promise<void>) | undefined;
  let failClose = false;
  let failProbe = false;
  const root: OpfsDirectoryHandle = {
    getDirectoryHandle: async () => root,
    getFileHandle: async (name, options) => {
      operations.push(`${options?.create ? 'create' : 'probe'}:${name}`);
      if (!options?.create && failProbe) throw new DOMException('denied', 'SecurityError');
      if (!files.has(name)) {
        if (!options?.create) throw new DOMException('missing', 'NotFoundError');
        files.set(name, new Blob());
      }
      return {
        getFile: async () => new File([files.get(name)!], name),
        createWritable: async () => {
          let pending = new Blob();
          return {
            write: async (data: Blob) => {
              pending = data;
            },
            close: async () => {
              if (gateClose) await gateClose();
              if (failClose) throw new Error('write failed');
              files.set(name, pending);
            },
            abort: async () => undefined,
          };
        },
      };
    },
    removeEntry: async (name) => {
      operations.push(`remove:${name}`);
      files.delete(name);
    },
  };
  return {
    root,
    files,
    operations,
    gate: (fn: () => Promise<void>) => {
      gateClose = fn;
    },
    fail: () => {
      failClose = true;
    },
    denyProbe: () => {
      failProbe = true;
    },
  };
}

async function blob(value: string) {
  const data = Buffer.from(value);
  const file = new Blob([data], { type: 'video/mp4' });
  return { file, info: descriptor(file, createHash('sha256').update(data).digest('hex')) };
}

describe('original asset mutations', () => {
  it('serializes sample insertion and a user replacement across cache instances', async () => {
    const f = fixture();
    const locks = new TestLocks();
    const sample = await blob('sample');
    const user = await blob('user-original');
    const first = new OpfsOriginalAssetCache(f.root, locks);
    const second = new OpfsOriginalAssetCache(f.root, locks);
    let entered!: () => void;
    let release!: () => void;
    const started = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let firstClose = true;
    f.gate(async () => {
      if (firstClose) {
        firstClose = false;
        entered();
        await gate;
      }
    });
    const copying = first.putIfAbsent(sample.info, sample.file);
    await started;
    const beforeRelink = f.operations.length;
    const relinking = second.put(user.info, user.file);
    await locks.waitForRequests(2);
    expect(f.operations).toHaveLength(beforeRelink);
    release();
    expect(await copying).toBe(true);
    await relinking;
    expect(await f.files.get('asset-intro.bin')?.text()).toBe('user-original');
    expect(await first.putIfAbsent(sample.info, sample.file)).toBe(false);
  });

  it.each(['put', 'putFromVerifiedDesktopImport'] as const)(
    'lets an in-flight %s finish before a sample insert checks the cache',
    async (method) => {
      const f = fixture();
      const locks = new TestLocks();
      const sample = await blob('sample');
      const user = await blob('user-original');
      const first = new OpfsOriginalAssetCache(f.root, locks);
      const second = new OpfsOriginalAssetCache(f.root, locks);
      let entered!: () => void;
      let release!: () => void;
      const started = new Promise<void>((resolve) => {
        entered = resolve;
      });
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      f.gate(async () => {
        entered();
        await gate;
      });
      const relinking = first[method](user.info, user.file);
      await started;
      const beforeCopy = f.operations.length;
      const copying = second.putIfAbsent(sample.info, sample.file);
      await locks.waitForRequests(2);
      expect(f.operations).toHaveLength(beforeCopy);
      release();
      await relinking;
      expect(await copying).toBe(false);
      expect(await f.files.get('asset-intro.bin')?.text()).toBe('user-original');
    },
  );

  it('does not insert optional sample media without a cross-window lock', async () => {
    const f = fixture();
    const sample = await blob('sample');
    const cache = new OpfsOriginalAssetCache(f.root, null);
    expect(await cache.putIfAbsent(sample.info, sample.file)).toBe(false);
    expect(f.files.size).toBe(0);
  });

  it("does not delete another writer's file after an unlocked create fails", async () => {
    const files = new Map<string, Blob>();
    let entered!: () => void;
    let release!: () => void;
    const started = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const root: OpfsDirectoryHandle = {
      getDirectoryHandle: async () => root,
      getFileHandle: async (_name, options) => {
        if (!options?.create) throw new DOMException('missing', 'NotFoundError');
        entered();
        await gate;
        throw new Error('create failed');
      },
      removeEntry: async (name) => {
        files.delete(name);
      },
    };
    const cache = new OpfsOriginalAssetCache(root, null);
    const attempt = await blob('attempt');
    const writing = cache.putFromVerifiedDesktopImport(attempt.info, attempt.file);
    await started;
    files.set('asset-intro.bin', new Blob(['another original']));
    release();
    await expect(writing).rejects.toThrow('create failed');
    expect(await files.get('asset-intro.bin')?.text()).toBe('another original');
  });

  it('allows only one of two simultaneous sample insertions', async () => {
    const f = fixture();
    const locks = new TestLocks();
    const sample = await blob('sample');
    const first = new OpfsOriginalAssetCache(f.root, locks);
    const second = new OpfsOriginalAssetCache(f.root, locks);
    const results = await Promise.all([
      first.putIfAbsent(sample.info, sample.file),
      second.putIfAbsent(sample.info, sample.file),
    ]);
    expect(results.sort()).toEqual([false, true]);
    expect(await f.files.get('asset-intro.bin')?.text()).toBe('sample');
  });

  it('orders removal after a sample write that already holds the lock', async () => {
    const f = fixture();
    const locks = new TestLocks();
    const sample = await blob('sample');
    const first = new OpfsOriginalAssetCache(f.root, locks);
    const second = new OpfsOriginalAssetCache(f.root, locks);
    let entered!: () => void;
    let release!: () => void;
    const started = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    f.gate(async () => {
      entered();
      await gate;
    });
    const copying = first.putIfAbsent(sample.info, sample.file);
    await started;
    const beforeRemove = f.operations.length;
    const removing = second.remove('asset-intro');
    await locks.waitForRequests(2);
    expect(f.operations).toHaveLength(beforeRemove);
    release();
    await copying;
    await removing;
    expect(f.files.has('asset-intro.bin')).toBe(false);
  });

  it('does not delete an existing original when replacement fails', async () => {
    const f = fixture();
    const cache = new OpfsOriginalAssetCache(f.root, new TestLocks());
    const user = await blob('user-original');
    await cache.put(user.info, user.file);
    f.fail();
    const replacement = await blob('replacement');
    await expect(cache.put(replacement.info, replacement.file)).rejects.toThrow('write failed');
    expect(await f.files.get('asset-intro.bin')?.text()).toBe('user-original');
  });

  it('removes a new placeholder after a failed write', async () => {
    const f = fixture();
    f.fail();
    const sample = await blob('sample');
    const cache = new OpfsOriginalAssetCache(f.root, new TestLocks());
    await expect(cache.putIfAbsent(sample.info, sample.file)).rejects.toThrow('write failed');
    expect(f.files.size).toBe(0);
  });

  it('does not treat an access error as an absent file', async () => {
    const f = fixture();
    f.denyProbe();
    const sample = await blob('sample');
    const cache = new OpfsOriginalAssetCache(f.root, new TestLocks());
    await expect(cache.putIfAbsent(sample.info, sample.file)).rejects.toMatchObject({
      name: 'SecurityError',
    });
    expect(f.files.size).toBe(0);
  });
});
