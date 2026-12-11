import { describe, expect, it, vi } from 'vitest';
import { captureBrowserSources } from './browser.js';
import { captureLegacyBrowserFixture } from './legacy-browser-capture.js';

const provenance = { origin: 'synthetic://renderer', profileId: 'synthetic-profile' };

function memoryStorage(initial: Record<string, string> = {}) {
  const values = new Map(Object.entries(initial));
  let writes = 0;
  const failWrite = () => {
    writes++;
    throw new Error('unexpected write');
  };
  return {
    values,
    get writes() {
      return writes;
    },
    capability: {
      get length() {
        return values.size;
      },
      key: (index: number) => [...values.keys()][index] ?? null,
      getItem: (key: string) => values.get(key) ?? null,
      setItem: failWrite,
      removeItem: failWrite,
      clear: failWrite,
    },
  };
}

function file(name: string, contents: number[]) {
  const fixture = {
    bytes: new Uint8Array(contents),
    onStream: undefined as (() => void) | undefined,
    writes: 0,
  };
  const handle = {
    name,
    kind: 'file' as const,
    isSameEntry: async (other: unknown) => other === handle,
    getFile: async () => {
      const snapshot = Uint8Array.from(fixture.bytes);
      return {
        size: snapshot.length,
        lastModified: 123,
        stream: () => {
          fixture.onStream?.();
          const chunks =
            snapshot.length > 1
              ? [snapshot.slice(0, 1), snapshot.slice(1)]
              : snapshot.length === 0
                ? []
                : [snapshot];
          let index = 0;
          return {
            getReader: () => ({
              read: async () =>
                index < chunks.length
                  ? { done: false, value: chunks[index++] }
                  : { done: true, value: undefined },
              releaseLock: () => undefined,
            }),
          };
        },
      };
    },
    createWritable: () => {
      fixture.writes++;
      throw new Error('unexpected write');
    },
  };
  return { fixture, handle };
}

function directory(name: string) {
  const children = new Map<string, unknown>();
  let writes = 0;
  const failWrite = () => {
    writes++;
    throw new Error('unexpected write');
  };
  const handle = {
    name,
    kind: 'directory' as const,
    isSameEntry: async (other: unknown) => other === handle,
    async *entries() {
      yield* children;
    },
    getFileHandle: failWrite,
    getDirectoryHandle: failWrite,
    removeEntry: failWrite,
  };
  return {
    handle,
    children,
    get writes() {
      return writes;
    },
  };
}

function fixture() {
  const storage = memoryStorage({ 'opaque-key': 'before\ud800\0after', empty: '' });
  const root = directory('');
  const nested = directory('nested');
  const empty = directory('empty-dir');
  const data = file('binary.bin', [0, 255, 128, 1]);
  const zero = file('zero.bin', []);
  nested.children.set(data.handle.name, data.handle);
  nested.children.set(zero.handle.name, zero.handle);
  root.children.set(nested.handle.name, nested.handle);
  root.children.set(empty.handle.name, empty.handle);
  return { storage, root, nested, empty, data, zero };
}

function input(f: ReturnType<typeof fixture>) {
  return { provenance, storage: f.storage.capability, opfsRoot: f.root.handle };
}

function incomplete(result: unknown, source: string, code: string) {
  expect(result).toEqual({
    status: 'incomplete',
    trust: 'untrusted',
    completeness: 'unproven',
    backup: false,
    migrationEligible: false,
    diagnostic: { source, code },
  });
}

describe('read-only browser source capture', () => {
  it('captures exact strings and file bytes without writing and remains compatible with synthetic fixture analysis', async () => {
    const f = fixture();
    const beforeStorage = [...f.storage.values];
    const result = await captureBrowserSources(input(f));
    expect(result).toMatchObject({
      status: 'captured',
      trust: 'untrusted',
      completeness: 'unproven',
      provenance: { ...provenance, verification: 'caller-supplied-unverified' },
      backup: false,
      migrationEligible: false,
      localStorage: [
        { key: 'empty', value: '' },
        { key: 'opaque-key', value: 'before\ud800\0after' },
      ],
      opfs: { state: 'available', directories: ['empty-dir', 'nested'] },
    });
    if (result.status !== 'captured') throw new Error('capture unexpectedly incomplete');
    expect(result.opfs.files.map(({ path, bytes }) => [path, [...bytes]])).toEqual([
      ['nested/binary.bin', [0, 255, 128, 1]],
      ['nested/zero.bin', []],
    ]);
    const analysis = captureLegacyBrowserFixture({
      fixtureId: 'synthetic-only',
      origin: provenance.origin,
      localStorage: result.localStorage,
      opfs: result.opfs,
    });
    expect(analysis.migrationEligible).toBe(false);
    expect(analysis.localStorage[1]?.value).toBe('before\ud800\0after');
    if (analysis.opfs.state !== 'available') throw new Error('synthetic files unavailable');
    expect([...analysis.opfs.files[0]!.bytes]).toEqual([0, 255, 128, 1]);
    f.data.fixture.bytes[0] = 77;
    expect([...result.opfs.files[0]!.bytes]).toEqual([0, 255, 128, 1]);
    expect([...f.storage.values]).toEqual(beforeStorage);
    expect([
      f.storage.writes,
      f.root.writes,
      f.nested.writes,
      f.empty.writes,
      f.data.fixture.writes,
      f.zero.fixture.writes,
    ]).toEqual([0, 0, 0, 0, 0, 0]);
  });

  it('captures empty sources without claiming they are complete or safe to migrate', async () => {
    const storage = memoryStorage();
    const root = directory('');
    expect(
      await captureBrowserSources({
        provenance,
        storage: storage.capability,
        opfsRoot: root.handle,
      }),
    ).toMatchObject({
      status: 'captured',
      trust: 'untrusted',
      completeness: 'unproven',
      backup: false,
      migrationEligible: false,
      localStorage: [],
      opfs: { state: 'available', files: [], directories: [] },
    });
  });

  it('refuses missing capabilities and unsupported entries', async () => {
    const f = fixture();
    incomplete(
      await captureBrowserSources({ ...input(f), storage: null }),
      'storage',
      'missing-capability',
    );
    incomplete(
      await captureBrowserSources({ ...input(f), opfsRoot: { kind: 'directory' } }),
      'opfs',
      'missing-capability',
    );
    f.root.children.set('odd', { name: 'odd', kind: 'socket', isSameEntry: async () => true });
    incomplete(await captureBrowserSources(input(f)), 'opfs', 'unknown-entry');
  });

  it('enforces caller-lowered bounds and refuses attempts to raise them', async () => {
    const f = fixture();
    const cases = [
      [{ maxEntriesPerSource: 1 }, 'entry-limit'],
      [{ maxDepth: 1 }, 'depth-limit'],
      [{ maxStorageCodeUnits: 1 }, 'size-limit'],
      [{ maxOpfsPathCodeUnits: 1 }, 'size-limit'],
      [{ maxOpfsBytes: 3 }, 'size-limit'],
      [{ maxFileBytes: 3 }, 'size-limit'],
      [{ maxChunksPerFile: 1 }, 'size-limit'],
    ] as const;
    for (const [limits, code] of cases) {
      const source =
        'maxStorageCodeUnits' in limits || 'maxEntriesPerSource' in limits ? 'storage' : 'opfs';
      incomplete(await captureBrowserSources({ ...input(f), limits }), source, code);
    }
    incomplete(
      await captureBrowserSources({
        ...input(f),
        limits: { maxOpfsBytes: Number.MAX_SAFE_INTEGER },
      }),
      'input',
      'invalid-input',
    );
    incomplete(
      await captureBrowserSources({ ...input(f), limits: { maxFileBytes: -1 } }),
      'input',
      'invalid-input',
    );
  });

  it('redacts exceptions and source contents and does not log errors', async () => {
    const f = fixture();
    const bad = {
      name: 'secret-path',
      kind: 'file' as const,
      isSameEntry: async (other: unknown) => other === bad,
      getFile: async () => ({
        size: 1,
        lastModified: 123,
        stream: () => {
          throw new Error('sensitive-exception');
        },
      }),
    };
    f.nested.children.set('secret-path', bad);
    const log = vi.spyOn(console, 'log');
    const warn = vi.spyOn(console, 'warn');
    const error = vi.spyOn(console, 'error');
    try {
      const result = await captureBrowserSources(input(f));
      incomplete(result, 'opfs', 'read-error');
      expect(JSON.stringify(result)).not.toMatch(
        /secret-path|sensitive-exception|opaque-key|before/,
      );
      expect(log).not.toHaveBeenCalled();
      expect(warn).not.toHaveBeenCalled();
      expect(error).not.toHaveBeenCalled();
    } finally {
      log.mockRestore();
      warn.mockRestore();
      error.mockRestore();
    }
  });

  it('rejects an OPFS stream whose actual bytes disagree with its reported size', async () => {
    const f = fixture();
    const original = f.data.handle.getFile;
    f.nested.children.set('binary.bin', {
      ...f.data.handle,
      getFile: async () => ({ ...(await original()), size: 3 }),
    });
    incomplete(await captureBrowserSources(input(f)), 'opfs', 'race');
  });

  it('drops partial capture and releases the reader when a stream read rejects', async () => {
    const f = fixture();
    let releases = 0;
    const bad = {
      name: 'broken.bin',
      kind: 'file' as const,
      isSameEntry: async (other: unknown) => other === bad,
      getFile: async () => ({
        size: 1,
        lastModified: 1,
        stream: () => ({
          getReader: () => ({
            read: async () => {
              throw new Error('sensitive-stream-error');
            },
            releaseLock: () => {
              releases++;
            },
          }),
        }),
      }),
    };
    f.root.children.set(bad.name, bad);
    const result = await captureBrowserSources(input(f));
    incomplete(result, 'opfs', 'read-error');
    expect(JSON.stringify(result)).not.toMatch(/broken\.bin|sensitive-stream-error|opaque-key/);
    expect(releases).toBe(1);
    expect(f.storage.writes).toBe(0);
    expect(f.root.writes).toBe(0);
  });

  it('detects changed file bytes even with the same size and timestamp', async () => {
    const f = fixture();
    f.data.fixture.onStream = () => {
      f.data.fixture.bytes = new Uint8Array([0, 9, 128, 1]);
      f.data.fixture.onStream = undefined;
    };
    incomplete(await captureBrowserSources(input(f)), 'opfs', 'race');
  });

  it('detects an entry replaced during capture despite matching bytes and metadata', async () => {
    const f = fixture();
    f.data.fixture.onStream = () => {
      f.nested.children.set('binary.bin', file('binary.bin', [0, 255, 128, 1]).handle);
      f.data.fixture.onStream = undefined;
    };
    incomplete(await captureBrowserSources(input(f)), 'opfs', 'race');
  });

  it('detects a same-length Storage change while reading OPFS', async () => {
    const f = fixture();
    f.data.fixture.onStream = () => {
      f.storage.values.set('opaque-key', 'Before\ud800\0after');
      f.data.fixture.onStream = undefined;
    };
    incomplete(await captureBrowserSources(input(f)), 'storage', 'race');
  });

  it('detects a Storage change across the inventory and capture boundary', async () => {
    const f = fixture();
    let reads = 0;
    const storage = {
      length: 1,
      key: () => 'synthetic-key',
      getItem: () => (++reads <= 2 ? 'abc' : 'def'),
    };
    incomplete(await captureBrowserSources({ ...input(f), storage }), 'storage', 'race');
  });

  it('rejects a stream that returns data with its end-of-stream marker', async () => {
    const f = fixture();
    const bad = {
      kind: 'file' as const,
      name: 'bad.bin',
      isSameEntry: async (other: unknown) => other === bad,
      getFile: async () => ({
        size: 0,
        lastModified: 1,
        stream: () => ({
          getReader: () => ({
            read: async () => ({ done: true, value: new Uint8Array([42]) }),
            releaseLock: () => undefined,
          }),
        }),
      }),
    };
    f.root.children.set('bad.bin', bad);
    incomplete(await captureBrowserSources(input(f)), 'opfs', 'unknown-entry');
  });

  it('does not claim to detect a transient source change that is restored between observations', async () => {
    const f = fixture();
    f.data.fixture.onStream = () => {
      f.storage.values.set('empty', 'x');
      f.storage.values.set('empty', '');
      f.data.fixture.onStream = undefined;
    };
    const result = await captureBrowserSources(input(f));
    expect(result).toMatchObject({
      status: 'captured',
      completeness: 'unproven',
      migrationEligible: false,
      backup: false,
    });
  });
});
