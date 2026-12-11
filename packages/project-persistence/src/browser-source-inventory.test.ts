import { describe, expect, it } from 'vitest';
import { inventoryBrowserSources } from './browser.js';

const provenance = { origin: 'synthetic://renderer', profileId: 'synthetic-profile' };

function memoryStorage(initial: Record<string, string> = {}) {
  const values = new Map(Object.entries(initial));
  let writes = 0;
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
      setItem: () => {
        writes++;
        throw new Error('unexpected storage write');
      },
      removeItem: () => {
        writes++;
        throw new Error('unexpected storage write');
      },
      clear: () => {
        writes++;
        throw new Error('unexpected storage write');
      },
    },
  };
}

function file(name: string, size: number, lastModified = 1, writes: string[] = []) {
  const handle = {
    kind: 'file' as const,
    name,
    isSameEntry: async (other: unknown) => other === handle,
    getFile: async () => ({
      size,
      lastModified,
      arrayBuffer: () => {
        throw new Error('file contents must not be read');
      },
    }),
    createWritable: () => {
      writes.push('createWritable');
      throw new Error('unexpected OPFS write');
    },
  };
  return handle;
}

function directory(
  name: string,
  children: readonly { readonly name: string }[] = [],
  writes: string[] = [],
) {
  const entries = new Map<string, unknown>(children.map((child) => [child.name, child]));
  const handle = {
    kind: 'directory' as const,
    name,
    isSameEntry: async (other: unknown) => other === handle,
    async *entries() {
      for (const entry of entries) yield entry;
    },
    removeEntry: () => {
      writes.push('removeEntry');
      throw new Error('unexpected OPFS removal');
    },
    getFileHandle: () => {
      writes.push('getFileHandle');
      throw new Error('unexpected OPFS lookup or creation');
    },
    getDirectoryHandle: () => {
      writes.push('getDirectoryHandle');
      throw new Error('unexpected OPFS lookup or creation');
    },
  };
  return { handle, entries };
}

function fixture() {
  const storage = memoryStorage({ 'joy.log': 'private-value', other: 'value' });
  const opfsWrites: string[] = [];
  const nested = directory('assets', [file('one.bin', 7, 25, opfsWrites)], opfsWrites);
  const root = directory('', [], opfsWrites);
  root.entries.set('assets', nested.handle);
  root.entries.set('empty', directory('empty', [], opfsWrites).handle);
  return { storage, root, nested, opfsWrites };
}

function input(f: ReturnType<typeof fixture>) {
  return { provenance, storage: f.storage.capability, opfsRoot: f.root.handle };
}

function expectIncomplete(result: unknown, source: string, code: string) {
  expect(result).toMatchObject({
    status: 'incomplete',
    migrationEligible: false,
    backup: false,
    diagnostic: { source, code },
  });
  expect(result).not.toHaveProperty('storage');
  expect(result).not.toHaveProperty('opfs');
}

describe('browser source inventory', () => {
  it('observes supplied Storage and nested OPFS metadata without reading file contents or mutating either', async () => {
    const f = fixture();
    const before = [...f.storage.values];
    const result = await inventoryBrowserSources(input(f));

    expect(result).toMatchObject({
      status: 'observed',
      scope: 'metadata-only-two-pass',
      provenance: { ...provenance, verification: 'caller-supplied-unverified' },
      migrationEligible: false,
      backup: false,
      storage: [
        { key: 'joy.log', valueCodeUnits: 13 },
        { key: 'other', valueCodeUnits: 5 },
      ],
      opfs: [
        { path: 'assets', kind: 'directory' },
        { path: 'assets/one.bin', kind: 'file', size: 7, lastModified: 25 },
        { path: 'empty', kind: 'directory' },
      ],
    });
    expect(JSON.stringify(result)).not.toContain('private-value');
    expect([...f.storage.values]).toEqual(before);
    expect(f.storage.writes).toBe(0);
    expect(f.opfsWrites).toEqual([]);
    expect([...f.root.entries.keys()]).toEqual(['assets', 'empty']);
    expect([...f.nested.entries.keys()]).toEqual(['one.bin']);
  });

  it('returns incomplete when either supplied source lacks enumeration capability', async () => {
    const f = fixture();
    expectIncomplete(
      await inventoryBrowserSources({ ...input(f), storage: { getItem: () => null } }),
      'storage',
      'missing-capability',
    );
    expectIncomplete(
      await inventoryBrowserSources({ ...input(f), opfsRoot: { kind: 'directory' } }),
      'opfs',
      'missing-capability',
    );
  });

  it('redacts names, values and thrown details from storage and OPFS errors', async () => {
    const f = fixture();
    const badStorage = {
      length: 1,
      key: () => 'secret-key',
      getItem: () => {
        throw new Error('sensitive-storage-error');
      },
    };
    const storageResult = await inventoryBrowserSources({ ...input(f), storage: badStorage });
    expectIncomplete(storageResult, 'storage', 'read-error');
    expect(JSON.stringify(storageResult)).not.toMatch(/secret-key|sensitive-storage-error/);

    const badFile = {
      ...file('secret-path', 1, 1, f.opfsWrites),
      getFile: async () => {
        throw new Error('sensitive-opfs-error');
      },
    };
    const badRoot = directory('', [badFile], f.opfsWrites);
    const opfsResult = await inventoryBrowserSources({ ...input(f), opfsRoot: badRoot.handle });
    expectIncomplete(opfsResult, 'opfs', 'read-error');
    expect(JSON.stringify(opfsResult)).not.toMatch(
      /secret-path|sensitive-opfs-error|private-value/,
    );
    expect([...f.storage.values]).toEqual([
      ['joy.log', 'private-value'],
      ['other', 'value'],
    ]);
    expect(f.storage.writes).toBe(0);
    expect(f.opfsWrites).toEqual([]);
  });

  it('detects a same-length Storage value change between observations', async () => {
    const f = fixture();
    let reads = 0;
    const storage = { length: 1, key: () => 'k', getItem: () => (++reads === 1 ? 'one' : 'two') };
    expectIncomplete(await inventoryBrowserSources({ ...input(f), storage }), 'storage', 'race');
  });

  it('detects a key disappearing or repeating during Storage enumeration', async () => {
    const f = fixture();
    const missing = { length: 1, key: () => 'k', getItem: () => null };
    const repeated = { length: 2, key: () => 'k', getItem: () => 'v' };
    expectIncomplete(
      await inventoryBrowserSources({ ...input(f), storage: missing }),
      'storage',
      'race',
    );
    expectIncomplete(
      await inventoryBrowserSources({ ...input(f), storage: repeated }),
      'storage',
      'race',
    );
  });

  it('detects OPFS metadata and entry identity changes between observations', async () => {
    const f = fixture();
    let reads = 0;
    const changing = {
      ...file('race.bin', 1),
      getFile: async () => ({ size: ++reads, lastModified: 1 }),
    };
    const changingRoot = directory('', [changing]);
    expectIncomplete(
      await inventoryBrowserSources({ ...input(f), opfsRoot: changingRoot.handle }),
      'opfs',
      'race',
    );

    const first = file('same.bin', 4);
    const second = file('same.bin', 4);
    let scans = 0;
    const replacedRoot = {
      kind: 'directory',
      async *entries() {
        yield ['same.bin', ++scans === 1 ? first : second] as const;
      },
    };
    expectIncomplete(
      await inventoryBrowserSources({ ...input(f), opfsRoot: replacedRoot }),
      'opfs',
      'race',
    );
  });

  it('detects an OPFS entry disappearing between enumeration passes', async () => {
    const f = fixture();
    const item = file('vanished.bin', 3);
    let scans = 0;
    const root = {
      kind: 'directory',
      async *entries() {
        if (++scans === 1) yield ['vanished.bin', item] as const;
      },
    };
    expectIncomplete(
      await inventoryBrowserSources({ ...input(f), opfsRoot: root }),
      'opfs',
      'race',
    );
  });

  it('reports an iterator failure without revealing its message or partial entries', async () => {
    const f = fixture();
    const item = file('private-name.bin', 3);
    const root = {
      kind: 'directory',
      async *entries() {
        yield ['private-name.bin', item] as const;
        throw new Error('sensitive iterator failure');
      },
    };
    const result = await inventoryBrowserSources({ ...input(f), opfsRoot: root });
    expectIncomplete(result, 'opfs', 'read-error');
    expect(JSON.stringify(result)).not.toMatch(/private-name|sensitive iterator failure/);
  });

  it('returns incomplete for unsupported or malformed entries and absent file/identity capabilities', async () => {
    const f = fixture();
    const root = directory('');
    root.entries.set('mystery', { kind: 'other', name: 'mystery' });
    expectIncomplete(
      await inventoryBrowserSources({ ...input(f), opfsRoot: root.handle }),
      'opfs',
      'unknown-entry',
    );
    root.entries.set('mystery', { kind: 'file' });
    expectIncomplete(
      await inventoryBrowserSources({ ...input(f), opfsRoot: root.handle }),
      'opfs',
      'unknown-entry',
    );
    root.entries.set('mystery', { kind: 'file', name: 'mystery' });
    expectIncomplete(
      await inventoryBrowserSources({ ...input(f), opfsRoot: root.handle }),
      'opfs',
      'missing-capability',
    );
    root.entries.set('mystery', { ...file('mystery', 1), isSameEntry: undefined });
    expectIncomplete(
      await inventoryBrowserSources({ ...input(f), opfsRoot: root.handle }),
      'opfs',
      'missing-capability',
    );
    root.entries.set('mystery', {
      ...file('mystery', 1),
      isSameEntry: async () => 'not-a-boolean',
    });
    expectIncomplete(
      await inventoryBrowserSources({ ...input(f), opfsRoot: root.handle }),
      'opfs',
      'unknown-entry',
    );
    root.entries.set('mystery', {
      ...file('mystery', 1),
      getFile: async () => ({ size: -1, lastModified: 1 }),
    });
    expectIncomplete(
      await inventoryBrowserSources({ ...input(f), opfsRoot: root.handle }),
      'opfs',
      'unknown-entry',
    );
  });

  it('stops with typed limits for entry count, depth, Storage size, paths, and OPFS size', async () => {
    const f = fixture();
    for (const [limits, source, code] of [
      [{ maxEntriesPerSource: 1 }, 'storage', 'entry-limit'],
      [{ maxDepth: 1 }, 'opfs', 'depth-limit'],
      [{ maxStorageCodeUnits: 3 }, 'storage', 'size-limit'],
      [{ maxOpfsPathCodeUnits: 2 }, 'opfs', 'size-limit'],
      [{ maxOpfsBytes: 6 }, 'opfs', 'size-limit'],
    ] as const) {
      expectIncomplete(await inventoryBrowserSources({ ...input(f), limits }), source, code);
    }
    expectIncomplete(
      await inventoryBrowserSources({
        ...input(f),
        storage: memoryStorage().capability,
        limits: { maxEntriesPerSource: 1 },
      }),
      'opfs',
      'entry-limit',
    );
  });

  it('rejects invalid provenance and limits without echoing supplied data', async () => {
    const f = fixture();
    const noProvenance = await inventoryBrowserSources({
      ...input(f),
      provenance: { origin: '', profileId: 'secret-id' },
    });
    expectIncomplete(noProvenance, 'input', 'invalid-input');
    expect(JSON.stringify(noProvenance)).not.toContain('secret-id');
    expectIncomplete(
      await inventoryBrowserSources({ ...input(f), limits: { maxDepth: -1 } }),
      'input',
      'invalid-input',
    );
  });
});
