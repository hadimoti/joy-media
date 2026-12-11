import { describe, expect, it, vi } from 'vitest';
import type { OpfsDirectoryHandle } from './opfs-asset-cache.js';
import { JOYCODE_ASSET_MAX_BYTES, JoyCodeOpfsAssetCache } from './joycode-opfs-assets.js';

const directory = 'joy-media-assets/joycode';
const indexPath = `${directory}/index.json`;
const assetId = 'jc-legacy';
const assetPath = `${directory}/${assetId}.bin`;
const helloSha256 = '2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824';

function legacyMeta(overrides: Record<string, unknown> = {}) {
  return {
    assetId,
    displayName: 'hello.md',
    kind: 'markdown',
    mimeType: 'text/markdown',
    sha256: helloSha256,
    bytes: 5,
    createdAt: '2024-01-01T00:00:00.000Z',
    ...overrides,
  };
}

function memoryOpfs(beforeWrite?: (path: string) => Promise<void>) {
  const files = new Map<string, File>();
  const directories = new Set(['', 'joy-media-assets', directory]);
  let mutations = 0;

  function handle(path: string): OpfsDirectoryHandle {
    return {
      async getDirectoryHandle(name, options) {
        const next = path === '' ? name : `${path}/${name}`;
        if (!directories.has(next)) {
          if (!options?.create) throw new DOMException('missing', 'NotFoundError');
          directories.add(next);
          mutations += 1;
        }
        return handle(next);
      },
      async getFileHandle(name, options) {
        const filePath = path === '' ? name : `${path}/${name}`;
        if (!files.has(filePath)) {
          if (!options?.create) throw new DOMException('missing', 'NotFoundError');
          files.set(filePath, new File([], name));
          mutations += 1;
        }
        return {
          async getFile() {
            const file = files.get(filePath);
            if (file === undefined) throw new DOMException('missing', 'NotFoundError');
            return file;
          },
          async createWritable() {
            let pending = new Blob();
            return {
              async write(data) {
                await beforeWrite?.(filePath);
                pending = data;
              },
              async close() {
                // OPFS .bin files do not retain the Blob's MIME type.
                files.set(filePath, new File([pending], name));
                mutations += 1;
              },
            };
          },
        };
      },
      async removeEntry(name) {
        const filePath = path === '' ? name : `${path}/${name}`;
        if (!files.delete(filePath)) throw new DOMException('missing', 'NotFoundError');
        mutations += 1;
      },
    };
  }

  return { root: handle(''), files, mutationCount: () => mutations };
}

function legacyFixture(index: unknown = [legacyMeta()], contents = 'hello') {
  const storage = memoryOpfs();
  storage.files.set(indexPath, new File([JSON.stringify(index)], 'index.json'));
  storage.files.set(assetPath, new File([contents], `${assetId}.bin`));
  return { ...storage, cache: new JoyCodeOpfsAssetCache(storage.root) };
}

async function expectReadOnlyMiss(fixture: ReturnType<typeof legacyFixture>, id = assetId) {
  const before = [...fixture.files];
  const mutations = fixture.mutationCount();
  expect(await fixture.cache.get(id)).toBeUndefined();
  expect(await fixture.cache.getVerified(id)).toBeUndefined();
  expect(fixture.mutationCount()).toBe(mutations);
  expect(fixture.files.size).toBe(before.length);
  for (const [path, file] of before) expect(fixture.files.get(path)).toBe(file);
}

async function expectPutRejectedWithoutMutation(fixture: ReturnType<typeof legacyFixture>) {
  const before = [...fixture.files];
  const mutations = fixture.mutationCount();
  await expect(
    fixture.cache.put(new File(['next'], 'next.md', { type: 'text/markdown' })),
  ).rejects.toThrow();
  expect(fixture.mutationCount()).toBe(mutations);
  expect(fixture.files.size).toBe(before.length);
  for (const [path, file] of before) expect(fixture.files.get(path)).toBe(file);
}

describe('Joy Code OPFS asset integrity', () => {
  it('reads the exact bytes written by put using its recorded digest and length', async () => {
    const storage = memoryOpfs();
    const cache = new JoyCodeOpfsAssetCache(storage.root);
    const meta = await cache.put(new File(['hello'], 'hello.md', { type: 'text/markdown' }));

    expect(meta.sha256).toBe(helloSha256);
    expect(meta.bytes).toBe(5);
    const verified = await cache.get(meta.assetId);
    expect(await verified?.text()).toBe('hello');
    expect(verified?.type).toBe('text/markdown');
    const binding = await cache.getVerified(meta.assetId);
    expect(binding).toMatchObject({ sha256: helloSha256, bytes: 5 });
    expect(await binding?.blob.text()).toBe('hello');
  });

  it('reads an unambiguous released-format entry and ignores unknown metadata fields', async () => {
    const fixture = legacyFixture([legacyMeta({ futureField: { preserved: true } })]);
    const before = [...fixture.files];

    const verified = await fixture.cache.get(assetId);
    expect(await verified?.text()).toBe('hello');
    expect(verified?.type).toBe('text/markdown');
    expect(fixture.mutationCount()).toBe(0);
    for (const [path, file] of before) expect(fixture.files.get(path)).toBe(file);
  });

  it('returns the verified bytes if the backing entry changes after the read', async () => {
    const fixture = legacyFixture();
    let contents = 'hello';
    fixture.files.set(assetPath, {
      size: 5,
      type: '',
      async arrayBuffer() {
        return new Blob([contents]).arrayBuffer();
      },
      async text() {
        return contents;
      },
    } as File);

    const verified = await fixture.cache.get(assetId);
    contents = 'jello';
    expect(await verified?.text()).toBe('hello');
  });

  it.each(['jello', 'hell', 'hello!'])(
    'rejects changed cached bytes %s without altering either file',
    async (contents) => {
      await expectReadOnlyMiss(legacyFixture([legacyMeta()], contents));
    },
  );

  it.each([
    ['missing digest', { sha256: undefined }],
    ['malformed digest', { sha256: 'not-a-sha256' }],
    ['uppercase digest', { sha256: helloSha256.toUpperCase() }],
    ['different digest', { sha256: '0'.repeat(64) }],
    ['missing length', { bytes: undefined }],
    ['zero length', { bytes: 0 }],
    ['negative length', { bytes: -1 }],
    ['fractional length', { bytes: 5.5 }],
    ['string length', { bytes: '5' }],
    ['wrong length', { bytes: 6 }],
    ['unsupported kind', { kind: 'video' }],
    ['missing display name', { displayName: undefined }],
    ['missing MIME type', { mimeType: undefined }],
    ['noncanonical MIME type', { mimeType: 'text/mark\u0000down' }],
    ['uppercase MIME type', { mimeType: 'TEXT/MARKDOWN' }],
    ['missing creation time', { createdAt: undefined }],
  ] as const)('rejects %s metadata without changing the cache', async (_label, overrides) => {
    await expectReadOnlyMiss(legacyFixture([legacyMeta(overrides)]));
  });

  it('rejects duplicate identities even when one row matches the bytes', async () => {
    await expectReadOnlyMiss(
      legacyFixture([legacyMeta(), legacyMeta({ sha256: '0'.repeat(64) })]),
    );
  });

  it.each([
    ['missing index', undefined],
    ['invalid JSON', '{bad'],
    ['non-array index', '{"assetId":"jc-legacy"}'],
    ['different identity', JSON.stringify([legacyMeta({ assetId: 'jc-other' })])],
  ] as const)('rejects an unprovable identity with a %s', async (_label, indexText) => {
    const fixture = legacyFixture();
    if (indexText === undefined) fixture.files.delete(indexPath);
    else fixture.files.set(indexPath, new File([indexText], 'index.json'));
    await expectReadOnlyMiss(fixture);
  });

  it('rejects an index containing invalid UTF-8 even when replacement decoding would parse', async () => {
    const fixture = legacyFixture();
    const json = JSON.stringify([legacyMeta({ futureField: 'SENTINEL' })]);
    const bytes = new TextEncoder().encode(json);
    bytes[json.indexOf('SENTINEL')] = 0xff;
    fixture.files.set(indexPath, new File([bytes], 'index.json'));
    await expectReadOnlyMiss(fixture);
  });

  it('rejects invalid IDs and absent files without changing the cache', async () => {
    const fixture = legacyFixture();
    await expectReadOnlyMiss(fixture, '../jc-legacy');
    fixture.files.delete(assetPath);
    await expectReadOnlyMiss(fixture);
    expect(await new JoyCodeOpfsAssetCache(undefined).get(assetId)).toBeUndefined();
  });

  it('does not read an oversized cached file even when its metadata claims the same size', async () => {
    const fixture = legacyFixture([legacyMeta({ bytes: JOYCODE_ASSET_MAX_BYTES + 1 })]);
    let read = false;
    fixture.files.set(assetPath, {
      size: JOYCODE_ASSET_MAX_BYTES + 1,
      async arrayBuffer() {
        read = true;
        return new ArrayBuffer(0);
      },
    } as File);

    await expectReadOnlyMiss(fixture);
    expect(read).toBe(false);
  });

  it('rejects a file whose returned buffer has a different length', async () => {
    const fixture = legacyFixture();
    fixture.files.set(assetPath, {
      size: 5,
      async arrayBuffer() {
        return new ArrayBuffer(4);
      },
    } as File);
    await expectReadOnlyMiss(fixture);
  });

  it('does not parse an index larger than the read limit', async () => {
    const fixture = legacyFixture();
    let read = false;
    fixture.files.set(indexPath, {
      size: 1024 * 1024 + 1,
      async arrayBuffer() {
        read = true;
        return new ArrayBuffer(0);
      },
    } as File);

    await expectReadOnlyMiss(fixture);
    expect(read).toBe(false);
  });

  it('fails closed if hashing is unavailable', async () => {
    const fixture = legacyFixture();
    const digest = vi.spyOn(crypto.subtle, 'digest').mockRejectedValue(new Error('unavailable'));
    try {
      await expectReadOnlyMiss(fixture);
      expect(digest).toHaveBeenCalledTimes(2);
    } finally {
      digest.mockRestore();
    }
  });
});

describe('Joy Code OPFS index writes', () => {
  it.each([
    ['invalid JSON', '{bad'],
    ['non-array JSON', '{"assetId":"jc-legacy"}'],
    ['an invalid row', JSON.stringify([legacyMeta(), { assetId: 'jc-other' }])],
    ['a malformed MIME type', JSON.stringify([legacyMeta({ mimeType: 'text/mark\u0000down' })])],
    ['duplicate identities', JSON.stringify([legacyMeta(), legacyMeta()])],
  ] as const)('preserves an index containing %s', async (_label, contents) => {
    const fixture = legacyFixture();
    fixture.files.set(indexPath, new File([contents], 'index.json'));
    await expectPutRejectedWithoutMutation(fixture);
  });

  it('preserves an index with invalid UTF-8', async () => {
    const fixture = legacyFixture();
    const json = JSON.stringify([legacyMeta({ futureField: 'SENTINEL' })]);
    const bytes = new TextEncoder().encode(json);
    bytes[json.indexOf('SENTINEL')] = 0xff;
    fixture.files.set(indexPath, new File([bytes], 'index.json'));
    await expectPutRejectedWithoutMutation(fixture);
  });

  it('refuses an oversized existing index without reading it', async () => {
    const fixture = legacyFixture();
    let read = false;
    fixture.files.set(indexPath, {
      size: 1024 * 1024 + 1,
      async arrayBuffer() {
        read = true;
        return new ArrayBuffer(0);
      },
      async text() {
        read = true;
        return '[]';
      },
    } as File);
    await expectPutRejectedWithoutMutation(fixture);
    expect(read).toBe(false);
  });

  it.each(['read failure', 'short read'] as const)(
    'preserves an index on %s',
    async (failure) => {
      const fixture = legacyFixture();
      fixture.files.set(indexPath, {
        size: 3,
        async arrayBuffer() {
          if (failure === 'read failure') throw new Error('unavailable');
          return new ArrayBuffer(2);
        },
        async text() {
          if (failure === 'read failure') throw new Error('unavailable');
          return '[]';
        },
      } as File);
      await expectPutRejectedWithoutMutation(fixture);
    },
  );

  it('refuses a prospective oversized index before creating a binary', async () => {
    const fixture = legacyFixture([
      legacyMeta({ futureField: 'x'.repeat(1024 * 1024 - 300) }),
    ]);
    expect(fixture.files.get(indexPath)!.size).toBeLessThanOrEqual(1024 * 1024);
    await expectPutRejectedWithoutMutation(fixture);
  });

  it('counts UTF-8 bytes when checking the prospective index', async () => {
    const fixture = legacyFixture();
    const before = [...fixture.files];
    await expect(
      fixture.cache.put(new File(['next'], `${'é'.repeat(600_000)}.md`)),
    ).rejects.toThrow();
    expect(fixture.mutationCount()).toBe(0);
    expect(fixture.files.size).toBe(before.length);
    for (const [path, file] of before) expect(fixture.files.get(path)).toBe(file);
  });

  it('allows an index exactly at the read limit', async () => {
    const uuid = '00000000-0000-4000-8000-000000000000';
    const sample = {
      assetId: `jc-${uuid.replace(/-/g, '').slice(0, 24)}`,
      displayName: 'next.md',
      kind: 'markdown',
      mimeType: 'text/markdown',
      sha256: '0'.repeat(64),
      bytes: 4,
      createdAt: '2000-01-01T00:00:00.000Z',
    };
    const emptyPadding = legacyMeta({ futureField: '' });
    const remaining = 1024 * 1024 - new Blob([JSON.stringify([emptyPadding, sample])]).size;
    const fixture = legacyFixture([legacyMeta({ futureField: 'x'.repeat(remaining) })]);
    const randomUUID = vi.spyOn(crypto, 'randomUUID').mockReturnValue(uuid);
    try {
      const added = await fixture.cache.put(
        new File(['next'], 'next.md', { type: 'text/markdown' }),
      );
      expect(fixture.files.get(indexPath)!.size).toBe(1024 * 1024);
      expect(await (await fixture.cache.get(added.assetId))?.text()).toBe('next');
    } finally {
      randomUUID.mockRestore();
    }
  });

  it('preserves existing metadata when appending a valid entry', async () => {
    const fixture = legacyFixture([legacyMeta({ futureField: { preserved: true } })]);
    const added = await fixture.cache.put(
      new File(['next'], 'next.md', { type: 'text/markdown' }),
    );
    const stored = JSON.parse(await fixture.files.get(indexPath)!.text()) as unknown[];
    expect(stored).toEqual([legacyMeta({ futureField: { preserved: true } }), added]);
    expect(await (await fixture.cache.get(assetId))?.text()).toBe('hello');
    expect(await (await fixture.cache.get(added.assetId))?.text()).toBe('next');
  });

  it('does not overwrite an existing binary if a generated identity collides', async () => {
    const fixture = legacyFixture();
    const uuid = '00000000-0000-4000-8000-000000000000';
    const collisionPath = `${directory}/jc-${uuid.replace(/-/g, '').slice(0, 24)}.bin`;
    fixture.files.set(collisionPath, new File(['keep'], 'existing.bin'));
    const randomUUID = vi.spyOn(crypto, 'randomUUID').mockReturnValue(uuid);
    try {
      await expectPutRejectedWithoutMutation(fixture);
    } finally {
      randomUUID.mockRestore();
    }
  });

  it('does not duplicate an indexed identity whose binary is missing', async () => {
    const uuid = '00000000-0000-4000-8000-000000000000';
    const collisionId = `jc-${uuid.replace(/-/g, '').slice(0, 24)}`;
    const fixture = legacyFixture([legacyMeta({ assetId: collisionId })]);
    const randomUUID = vi.spyOn(crypto, 'randomUUID').mockReturnValue(uuid);
    try {
      await expectPutRejectedWithoutMutation(fixture);
    } finally {
      randomUUID.mockRestore();
    }
  });

  it('allows a later write after a rejected mutation', async () => {
    const fixture = legacyFixture();
    fixture.files.set(indexPath, new File(['{bad'], 'index.json'));
    await expectPutRejectedWithoutMutation(fixture);
    fixture.files.set(indexPath, new File([JSON.stringify([legacyMeta()])], 'index.json'));
    const added = await fixture.cache.put(new File(['next'], 'next.md'));
    expect(await (await fixture.cache.get(added.assetId))?.text()).toBe('next');
  });

  it('does not commit a partial index if writing it fails', async () => {
    const storage = memoryOpfs(async (path) => {
      if (path === indexPath) throw new Error('write failed');
    });
    const previousIndex = new File([JSON.stringify([legacyMeta()])], 'index.json');
    storage.files.set(indexPath, previousIndex);
    storage.files.set(assetPath, new File(['hello'], `${assetId}.bin`));
    const cache = new JoyCodeOpfsAssetCache(storage.root);
    await expect(cache.put(new File(['next'], 'next.md'))).rejects.toThrow();
    expect(storage.files.get(indexPath)).toBe(previousIndex);
    expect(await (await cache.get(assetId))?.text()).toBe('hello');
  });

  it('serializes simultaneous puts from separate cache instances', async () => {
    let releaseWrite!: () => void;
    let writing!: () => void;
    let secondHashed!: () => void;
    const blocked = new Promise<void>((resolve) => {
      releaseWrite = resolve;
    });
    const started = new Promise<void>((resolve) => {
      writing = resolve;
    });
    const hashed = new Promise<void>((resolve) => {
      secondHashed = resolve;
    });
    let firstBinary = true;
    const storage = memoryOpfs(async (path) => {
      if (firstBinary && path.endsWith('.bin')) {
        firstBinary = false;
        writing();
        await blocked;
      }
    });
    const digestOriginal = crypto.subtle.digest.bind(crypto.subtle);
    let digests = 0;
    const digest = vi.spyOn(crypto.subtle, 'digest').mockImplementation(async (algorithm, data) => {
      const result = await digestOriginal(algorithm, data);
      if (++digests === 2) secondHashed();
      return result;
    });
    const first = new JoyCodeOpfsAssetCache(storage.root).put(new File(['one'], 'one.md'));
    let second: Promise<unknown> | undefined;
    try {
      await started;
      second = new JoyCodeOpfsAssetCache(storage.root).put(new File(['two'], 'two.md'));
      await hashed;
      await new Promise((resolve) => setTimeout(resolve, 0));
    } finally {
      releaseWrite();
      digest.mockRestore();
    }
    await Promise.all([first, second]);
    const entries = JSON.parse(await storage.files.get(indexPath)!.text()) as {
      displayName: string;
    }[];
    expect(entries.map((entry) => entry.displayName).sort()).toEqual(['one.md', 'two.md']);
  });

  it('serializes removal with a simultaneous put', async () => {
    let releaseWrite!: () => void;
    let writing!: () => void;
    const blocked = new Promise<void>((resolve) => {
      releaseWrite = resolve;
    });
    const started = new Promise<void>((resolve) => {
      writing = resolve;
    });
    const storage = memoryOpfs(async (path) => {
      if (path.endsWith('.bin')) {
        writing();
        await blocked;
      }
    });
    storage.files.set(indexPath, new File([JSON.stringify([legacyMeta()])], 'index.json'));
    storage.files.set(assetPath, new File(['hello'], `${assetId}.bin`));
    const first = new JoyCodeOpfsAssetCache(storage.root).put(new File(['next'], 'next.md'));
    let removal: Promise<void> | undefined;
    try {
      await started;
      removal = new JoyCodeOpfsAssetCache(storage.root).remove(assetId);
      await new Promise((resolve) => setTimeout(resolve, 0));
    } finally {
      releaseWrite();
    }
    const [added] = await Promise.all([first, removal]);
    const entries = JSON.parse(await storage.files.get(indexPath)!.text()) as { assetId: string }[];
    expect(entries.map((entry) => entry.assetId)).toEqual([added.assetId]);
    expect(storage.files.has(assetPath)).toBe(false);
  });

  it('does not remove a binary or rewrite a malformed index', async () => {
    const fixture = legacyFixture();
    fixture.files.set(indexPath, new File(['{bad'], 'index.json'));
    const before = [...fixture.files];
    await expect(fixture.cache.remove(assetId)).rejects.toThrow();
    expect(fixture.mutationCount()).toBe(0);
    expect(fixture.files.size).toBe(before.length);
    for (const [path, file] of before) expect(fixture.files.get(path)).toBe(file);
  });
});
