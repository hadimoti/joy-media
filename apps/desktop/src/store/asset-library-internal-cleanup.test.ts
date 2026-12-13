import { qualifiedTestRoot } from '../../../../tooling/qa/qualified-test-root.mjs';
import { mkdir, mkdtemp, readFile, readdir, stat, utimes, writeFile } from 'node:fs/promises';
import { mkdirSync, realpathSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import {
  acquireAssetCatalogLock,
  createAssetCatalogLockToken,
} from '@joy-media/project-persistence/desktop';
import { describe, expect, it } from 'vitest';
import { createMediaChannelHandlers, type MediaChannelDeps } from '../main/media-channel.js';
import {
  ASSET_LIBRARY_IDENTITY_UNAVAILABLE,
  ASSET_LIBRARY_IDENTITY_UNSUPPORTED,
  ASSET_LIBRARY_ROOT_CHANGED,
  captureAssetLibraryCatalogBinding,
  createAssetLibrary as createActualAssetLibrary,
  createAssetLibraryCatalogWitnesses,
  type AssetLibraryPort,
  type AssetLibraryRootBinding,
} from './asset-library.js';

type Cleanup = 'asset' | 'bulk';
const cleanups: Cleanup[] = ['asset', 'bulk'];
const libraryOptions = new WeakMap<
  AssetLibraryPort,
  Parameters<typeof createActualAssetLibrary>[0]
>();
function createAssetLibrary(
  options: Parameters<typeof createActualAssetLibrary>[0],
): AssetLibraryPort {
  const library = createActualAssetLibrary(options);
  libraryOptions.set(library, options);
  return library;
}

async function fixtureBinding(library: AssetLibraryPort): Promise<AssetLibraryRootBinding> {
  const options = libraryOptions.get(library);
  const witnesses = options?.catalogWitnesses;
  if (options === undefined || witnesses === undefined) {
    throw new Error(ASSET_LIBRARY_IDENTITY_UNAVAILABLE);
  }
  const read = await witnesses.beginRead(options.directory());
  const binding = witnesses.resolve(await witnesses.finishRead(read));
  if (binding === undefined) throw new Error(ASSET_LIBRARY_ROOT_CHANGED);
  return binding;
}

function moveFixture(root: string, source: string, destination: string): void {
  const actualRoot = realpathSync(root);
  const within = (base: string, target: string): boolean => {
    const relative = path.relative(base, target);
    return (
      relative !== '' &&
      relative !== '..' &&
      !relative.startsWith(`..${path.sep}`) &&
      !path.isAbsolute(relative)
    );
  };
  if (
    !within(realpathSync(qualifiedTestRoot()), actualRoot) ||
    !within(actualRoot, realpathSync(source)) ||
    realpathSync(path.dirname(destination)) !== actualRoot ||
    !within(actualRoot, path.resolve(destination))
  ) {
    throw new Error('Fixture move escapes the synthetic root');
  }
  renameSync(source, destination);
}
const catalog = JSON.stringify({
  version: 1,
  assets: [
    { id: 'visible', kind: 'image' },
    { id: 'shared', kind: 'video', internal: true, internalAssetIds: ['stage-1', 'stage-2'] },
    { id: 'private', kind: 'video', internal: true, internalAssetIds: ['stage-3'] },
  ],
});

// These tests deliberately retain their synthetic fixtures under C:\jgp.
async function fixture() {
  const root = await mkdtemp(path.join(qualifiedTestRoot(), 'joy-port04-internal-cleanup-'));
  const first = path.join(root, 'first');
  const second = path.join(root, 'second');
  await mkdir(first);
  await mkdir(second);
  await writeFile(path.join(first, 'catalog.json'), catalog);
  await writeFile(path.join(second, 'catalog.json'), catalog);
  await writeFile(path.join(first, 'synthetic-media.bin'), 'first media');
  await writeFile(path.join(second, 'synthetic-media.bin'), 'second media');
  return { root, first, second };
}

async function cleanup(library: AssetLibraryPort, mode: Cleanup): Promise<unknown> {
  return mode === 'asset'
    ? library.removeInternalAsset('stage-1', await fixtureBinding(library))
    : library.removeInternalEntries();
}

async function exists(filePath: string): Promise<boolean> {
  return stat(filePath).then(
    () => true,
    () => false,
  );
}

describe.skipIf(process.platform !== 'win32')('internal catalog cleanup root binding', () => {
  it.each(cleanups)('preserves safe %s cleanup and the stored media', async (mode) => {
    const { first, second } = await fixture();
    const witnesses = createAssetLibraryCatalogWitnesses(() => first);
    const library = createAssetLibrary({
      directory: () => first,
      registrations: { get: () => undefined },
      catalogWitnesses: witnesses,
    });

    const result = await cleanup(library, mode);
    if (mode === 'asset') expect(result).toEqual({ removed: true });
    const updated = JSON.parse(await readFile(path.join(first, 'catalog.json'), 'utf8')) as {
      assets: unknown[];
      counts: unknown;
    };
    expect(updated.assets).toEqual(
      mode === 'asset'
        ? [
            { id: 'visible', kind: 'image' },
            { id: 'shared', kind: 'video', internal: true, internalAssetIds: ['stage-2'] },
            { id: 'private', kind: 'video', internal: true, internalAssetIds: ['stage-3'] },
          ]
        : [{ id: 'visible', kind: 'image' }],
    );
    expect(updated.counts).toEqual({ total: 1, audio: 0, image: 1, video: 0 });
    expect(await readFile(path.join(first, 'catalog.json.joy-media-backup'), 'utf8')).toBe(catalog);
    expect(await readFile(path.join(first, 'synthetic-media.bin'), 'utf8')).toBe('first media');
    expect(await readFile(path.join(second, 'catalog.json'), 'utf8')).toBe(catalog);
    expect(await exists(path.join(first, 'catalog.json.lock'))).toBe(false);
  });

  it.each(cleanups)('refuses %s cleanup without the settings witness', async (mode) => {
    const { first } = await fixture();
    const before = (await readdir(first)).sort();
    const library = createAssetLibrary({
      directory: () => first,
      registrations: { get: () => undefined },
    });

    await expect(cleanup(library, mode)).rejects.toThrow(ASSET_LIBRARY_IDENTITY_UNAVAILABLE);
    expect((await readdir(first)).sort()).toEqual(before);
    expect(await readFile(path.join(first, 'catalog.json'), 'utf8')).toBe(catalog);
  });

  it.each(
    cleanups.flatMap((mode) =>
      (['parent', 'generation'] as const).map((missing) => ({ mode, missing })),
    ),
  )(
    'refuses $mode cleanup when the witness lacks its $missing binding',
    async ({ mode, missing }) => {
      const { first } = await fixture();
      const witnesses = createAssetLibraryCatalogWitnesses(() => first);
      const before = (await readdir(first)).sort();
      const library = createAssetLibrary({
        directory: () => first,
        registrations: { get: () => undefined },
        catalogWitnesses: {
          ...witnesses,
          resolve: (token) => {
            const binding = witnesses.resolve(token);
            if (binding === undefined) return undefined;
            return {
              directory: binding.directory,
              dev: binding.dev,
              ino: binding.ino,
              birthtimeNs: binding.birthtimeNs,
              ...(missing === 'parent' || binding.parent === undefined
                ? {}
                : { parent: binding.parent }),
              ...(missing === 'generation' || binding.isValid === undefined
                ? {}
                : { isValid: binding.isValid }),
            };
          },
        },
      });

      await expect(cleanup(library, mode)).rejects.toThrow(ASSET_LIBRARY_IDENTITY_UNAVAILABLE);
      expect((await readdir(first)).sort()).toEqual(before);
      expect(await readFile(path.join(first, 'catalog.json'), 'utf8')).toBe(catalog);
    },
  );

  it.each(cleanups)('does not create a missing root for %s cleanup', async (mode) => {
    const { root } = await fixture();
    const missing = path.join(root, 'missing');
    const library = createAssetLibrary({
      directory: () => missing,
      registrations: { get: () => undefined },
      catalogWitnesses: createAssetLibraryCatalogWitnesses(() => missing),
    });

    await expect(cleanup(library, mode)).rejects.toThrow(ASSET_LIBRARY_IDENTITY_UNAVAILABLE);
    expect(await exists(missing)).toBe(false);
  });

  it.each(cleanups)('refuses %s cleanup on unsupported identity data', async (mode) => {
    const { first } = await fixture();
    const witnesses = createAssetLibraryCatalogWitnesses(() => first);
    const before = (await readdir(first)).sort();
    const library = createAssetLibrary({
      directory: () => first,
      registrations: { get: () => undefined },
      catalogWitnesses: {
        ...witnesses,
        beginRead: async () => {
          await captureAssetLibraryCatalogBinding(first, async () => ({
            dev: 1n,
            ino: 0n,
            birthtimeNs: 1n,
            ctimeNs: 1n,
            mtimeNs: 1n,
            isDirectory: () => true,
          }));
          throw new Error('Expected unsupported identity');
        },
      },
    });

    await expect(cleanup(library, mode)).rejects.toThrow(ASSET_LIBRARY_IDENTITY_UNSUPPORTED);
    expect((await readdir(first)).sort()).toEqual(before);
    expect(await readFile(path.join(first, 'catalog.json'), 'utf8')).toBe(catalog);
  });

  it.each(cleanups)('cleans its own artifacts after a %s catalog write failure', async (mode) => {
    const { first } = await fixture();
    const library = createAssetLibrary({
      directory: () => first,
      registrations: { get: () => undefined },
      catalogWitnesses: createAssetLibraryCatalogWitnesses(() => first),
      writeCatalogTemporaryFile: async (filePath, data) => {
        await writeFile(filePath, data);
        throw new Error('synthetic write failure');
      },
    });

    await expect(cleanup(library, mode)).rejects.toThrow('synthetic write failure');
    expect(await readFile(path.join(first, 'catalog.json'), 'utf8')).toBe(catalog);
    expect(await readFile(path.join(first, 'catalog.json.joy-media-backup'), 'utf8')).toBe(catalog);
    expect(await exists(path.join(first, 'catalog.json.lock'))).toBe(false);
    expect((await readdir(first)).some((name) => name.endsWith('.tmp'))).toBe(false);
  });

  it('keeps a no-match internal removal as a no-op', async () => {
    const { first } = await fixture();
    const library = createAssetLibrary({
      directory: () => first,
      registrations: { get: () => undefined },
      catalogWitnesses: createAssetLibraryCatalogWitnesses(() => first),
    });

    await expect(
      library.removeInternalAsset('no-such-stage', await fixtureBinding(library)),
    ).resolves.toEqual({ removed: false });
    expect(await readFile(path.join(first, 'catalog.json'), 'utf8')).toBe(catalog);
    expect(await exists(path.join(first, 'catalog.json.joy-media-backup'))).toBe(false);
    expect(await exists(path.join(first, 'catalog.json.lock'))).toBe(false);
  });

  it.each(cleanups)(
    'keeps a published %s cleanup successful if lock disposal fails',
    async (mode) => {
      const { first } = await fixture();
      const library = createAssetLibrary({
        directory: () => first,
        registrations: { get: () => undefined },
        catalogWitnesses: createAssetLibraryCatalogWitnesses(() => first),
        unlinkLock: async () => {
          throw new Error('synthetic lock disposal failure');
        },
      });

      const result = await cleanup(library, mode);
      if (mode === 'asset') expect(result).toEqual({ removed: true });
      const updated = JSON.parse(await readFile(path.join(first, 'catalog.json'), 'utf8')) as {
        assets: unknown[];
      };
      expect(updated.assets).toHaveLength(mode === 'asset' ? 3 : 1);
      expect(await exists(path.join(first, 'catalog.json.lock'))).toBe(true);
    },
  );

  it.each(cleanups)('stops %s cleanup when settings change after locking', async (mode) => {
    const { first, second } = await fixture();
    let current = first;
    const witnesses = createAssetLibraryCatalogWitnesses(() => current);
    const library = createAssetLibrary({
      directory: () => current,
      registrations: { get: () => undefined },
      catalogWitnesses: witnesses,
      writeOwnerToken: async (handle, token) => {
        await handle.writeFile(token);
        current = second;
        witnesses.invalidate();
      },
    });

    await expect(cleanup(library, mode)).rejects.toThrow(ASSET_LIBRARY_ROOT_CHANGED);
    expect(await readFile(path.join(first, 'catalog.json'), 'utf8')).toBe(catalog);
    expect(await readFile(path.join(second, 'catalog.json'), 'utf8')).toBe(catalog);
    expect((await readdir(second)).sort()).toEqual(['catalog.json', 'synthetic-media.bin']);
    expect(await exists(path.join(first, 'catalog.json.joy-media-backup'))).toBe(false);
    expect(await exists(path.join(first, 'catalog.json.lock'))).toBe(false);
  });

  it.each(cleanups)(
    'stops %s cleanup when settings switch away and back before publication',
    async (mode) => {
      const { first, second } = await fixture();
      let current = first;
      const witnesses = createAssetLibraryCatalogWitnesses(() => current);
      const library = createAssetLibrary({
        directory: () => current,
        registrations: { get: () => undefined },
        catalogWitnesses: witnesses,
        writeCatalogTemporaryFile: async (filePath, data) => {
          await writeFile(filePath, data);
          current = second;
          witnesses.invalidate();
          current = first;
          witnesses.invalidate();
        },
      });

      await expect(cleanup(library, mode)).rejects.toThrow(ASSET_LIBRARY_ROOT_CHANGED);
      expect(await readFile(path.join(first, 'catalog.json'), 'utf8')).toBe(catalog);
      expect(await readFile(path.join(second, 'catalog.json'), 'utf8')).toBe(catalog);
      expect((await readdir(second)).sort()).toEqual(['catalog.json', 'synthetic-media.bin']);
      expect(await exists(path.join(first, 'catalog.json.lock'))).toBe(false);
      expect((await readdir(first)).some((name) => name.endsWith('.tmp'))).toBe(false);
    },
  );

  it('refuses internal export cleanup through IPC without registration provenance', async () => {
    const { first, second } = await fixture();
    const current = first;
    const witnesses = createAssetLibraryCatalogWitnesses(() => current);
    const library = createAssetLibrary({
      directory: () => current,
      registrations: { get: () => undefined },
      catalogWitnesses: witnesses,
    });
    const handlers = createMediaChannelHandlers({
      assets: { get: () => ({ internal: true }) },
      library,
    } as unknown as MediaChannelDeps);

    await expect(
      handlers['desktop.media.asset.remove-internal']({ assetId: 'stage-1' }),
    ).resolves.toEqual({ ok: false, error: 'Internal asset cleanup failed' });
    expect(await readFile(path.join(first, 'catalog.json'), 'utf8')).toBe(catalog);
    expect(await readFile(path.join(second, 'catalog.json'), 'utf8')).toBe(catalog);
  });

  it.each(cleanups)('does not touch a replacement root after %s cleanup locks', async (mode) => {
    const { root, first } = await fixture();
    const moved = path.join(root, 'moved-first');
    let replaceAfterLock = false;
    let lockToken = '';
    const directory = () => {
      if (replaceAfterLock) {
        replaceAfterLock = false;
        moveFixture(root, first, moved);
        mkdirSync(first);
        writeFileSync(path.join(first, 'catalog.json'), catalog);
        writeFileSync(path.join(first, 'catalog.json.lock'), lockToken);
      }
      return first;
    };
    const library = createAssetLibrary({
      directory,
      registrations: { get: () => undefined },
      catalogWitnesses: createAssetLibraryCatalogWitnesses(directory),
      writeOwnerToken: async (handle, token) => {
        await handle.writeFile(token);
        lockToken = token;
        replaceAfterLock = true;
      },
    });

    await expect(cleanup(library, mode)).rejects.toThrow(ASSET_LIBRARY_ROOT_CHANGED);
    expect(await readFile(path.join(first, 'catalog.json'), 'utf8')).toBe(catalog);
    expect(await readFile(path.join(moved, 'catalog.json'), 'utf8')).toBe(catalog);
    expect(await readFile(path.join(first, 'catalog.json.lock'), 'utf8')).toBe(lockToken);
    expect(await exists(path.join(first, 'catalog.json.joy-media-backup'))).toBe(false);
  });

  it.each(cleanups)(
    'does not publish or remove replacement-root artifacts during %s cleanup',
    async (mode) => {
      const { root, first } = await fixture();
      const moved = path.join(root, 'moved-first');
      const witnesses = createAssetLibraryCatalogWitnesses(() => first);
      let temporaryName = '';
      let lockToken = '';
      const library = createAssetLibrary({
        directory: () => first,
        registrations: { get: () => undefined },
        catalogWitnesses: witnesses,
        writeCatalogTemporaryFile: async (filePath, data) => {
          await writeFile(filePath, data);
          temporaryName = path.basename(filePath);
          lockToken = await readFile(path.join(first, 'catalog.json.lock'), 'utf8');
          moveFixture(root, first, moved);
          await mkdir(first);
          await writeFile(path.join(first, 'catalog.json'), catalog);
          await writeFile(path.join(first, 'catalog.json.lock'), lockToken);
          await writeFile(path.join(first, temporaryName), 'replacement temporary');
        },
      });

      await expect(cleanup(library, mode)).rejects.toThrow(ASSET_LIBRARY_ROOT_CHANGED);
      expect(await readFile(path.join(first, 'catalog.json'), 'utf8')).toBe(catalog);
      expect(await readFile(path.join(moved, 'catalog.json'), 'utf8')).toBe(catalog);
      expect(await readFile(path.join(first, 'catalog.json.lock'), 'utf8')).toBe(lockToken);
      expect(await readFile(path.join(first, temporaryName), 'utf8')).toBe('replacement temporary');
      expect(await readFile(path.join(moved, 'synthetic-media.bin'), 'utf8')).toBe('first media');
    },
  );

  it.each(cleanups)(
    'detects a physical root moved away and returned during %s cleanup',
    async (mode) => {
      const { root, first, second } = await fixture();
      const moved = path.join(root, 'moved-first');
      const witnesses = createAssetLibraryCatalogWitnesses(() => first);
      const library = createAssetLibrary({
        directory: () => first,
        registrations: { get: () => undefined },
        catalogWitnesses: witnesses,
        writeCatalogTemporaryFile: async (filePath, data) => {
          await writeFile(filePath, data);
          moveFixture(root, first, moved);
          moveFixture(root, second, first);
          moveFixture(root, first, second);
          moveFixture(root, moved, first);
          // Ensure the synthetic parent's timestamp changes even on coarse filesystems.
          const later = new Date(Date.now() + 10_000);
          await utimes(root, later, later);
        },
      });

      await expect(cleanup(library, mode)).rejects.toThrow(ASSET_LIBRARY_ROOT_CHANGED);
      expect(await readFile(path.join(first, 'catalog.json'), 'utf8')).toBe(catalog);
      expect(await readFile(path.join(second, 'catalog.json'), 'utf8')).toBe(catalog);
      expect(await exists(path.join(first, 'catalog.json.lock'))).toBe(true);
      expect((await readdir(first)).some((name) => name.endsWith('.tmp'))).toBe(true);
    },
  );

  it.each(['retry', 'stale reclaim'] as const)(
    'rechecks the root before a lock %s mutation',
    async (scenario) => {
      const { first } = await fixture();
      const lockPath = path.join(first, 'catalog.json.lock');
      await writeFile(lockPath, 'synthetic-owner');
      if (scenario === 'stale reclaim') {
        const stale = new Date(Date.now() - 120_000);
        await utimes(lockPath, stale, stale);
      }
      let checks = 0;

      await expect(
        acquireAssetCatalogLock({
          lockPath,
          lockWaitMs: 1_000,
          ownerToken: createAssetCatalogLockToken(),
          onAcquired: () => undefined,
          writeOwnerToken: async (handle, token) => handle.writeFile(token),
          verifyBeforeMutation: async () => {
            checks += 1;
            if (checks === 2) throw new Error(ASSET_LIBRARY_ROOT_CHANGED);
          },
        }),
      ).rejects.toThrow(ASSET_LIBRARY_ROOT_CHANGED);
      expect(checks).toBe(2);
      expect(await readFile(lockPath, 'utf8')).toBe('synthetic-owner');
      expect(await readFile(path.join(first, 'catalog.json'), 'utf8')).toBe(catalog);
    },
  );
});
