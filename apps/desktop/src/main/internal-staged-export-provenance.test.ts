import { qualifiedTestRoot } from '../../../../tooling/qa/qualified-test-root.mjs';
import { createHash } from 'node:crypto';
import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rename,
  writeFile,
  type FileHandle,
} from 'node:fs/promises';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import { createLocalOriginalWriter } from './local-originals.js';
import { createMediaChannelHandlers, type MediaChannelDeps } from './media-channel.js';
import {
  ASSET_LIBRARY_IDENTITY_UNAVAILABLE,
  createAssetLibrary,
  createAssetLibraryCatalogWitnesses,
  type AssetLibraryRootBinding,
} from '../store/asset-library.js';
import { ensureLocalAssetSchema, SqliteLocalAssetStore } from '../store/local-assets.js';

const databases: DatabaseSync[] = [];
afterEach(() => {
  for (const database of databases.splice(0)) database.close();
});

// Fixtures are synthetic and deliberately retained under C:\jgp for inspection.
async function fixture(
  options: {
    witnesses?: boolean;
    switchDuringAdd?: boolean;
    switchDuringCleanup?: boolean;
  } = {},
) {
  const root = await mkdtemp(path.join(qualifiedTestRoot(), 'joy-port04-stage-provenance-'));
  const first = path.join(root, 'first');
  const second = path.join(root, 'second');
  await mkdir(first);
  await mkdir(second);
  let current = first;
  const witnesses = createAssetLibraryCatalogWitnesses(() => current);
  const database = new DatabaseSync(':memory:');
  databases.push(database);
  ensureLocalAssetSchema(database);
  const assets = new SqliteLocalAssetStore(database, () => '2026-12-04T00:00:00.000Z');
  const originals = createLocalOriginalWriter({ directory: path.join(root, 'originals'), assets });
  const library = createAssetLibrary({
    directory: () => current,
    registrations: assets,
    ...(options.witnesses === false ? {} : { catalogWitnesses: witnesses }),
    ...(options.switchDuringAdd === true
      ? {
          writeOwnerToken: async (handle: FileHandle, token: string) => {
            await handle.writeFile(token);
            current = second;
            witnesses.invalidate();
          },
        }
      : {}),
    ...(options.switchDuringCleanup === true
      ? {
          writeCatalogTemporaryFile: async (filePath: string, data: string) => {
            await writeFile(filePath, data);
            current = second;
            witnesses.invalidate();
          },
        }
      : {}),
  });
  const dependencies = { assets, originals, library } as unknown as MediaChannelDeps;
  const handlers = createMediaChannelHandlers(dependencies);
  return {
    root,
    first,
    second,
    handlers,
    library,
    restartHandlers: () => createMediaChannelHandlers(dependencies),
    setRoot: (directory: string) => {
      witnesses.invalidate();
      current = directory;
    },
  };
}

type Fixture = Awaited<ReturnType<typeof fixture>>;
const bytes = Buffer.from('synthetic staged export bytes');
const assetId = 'export-source-synthetic';

async function registerAndUpload(
  f: Fixture,
  mode: 'single' | 'chunks' = 'single',
  beforeUpload?: () => void,
) {
  const registration = {
    id: assetId,
    kind: 'video',
    displayName: 'synthetic.mp4.stage',
    sha256: createHash('sha256').update(bytes).digest('hex'),
    bytes: bytes.byteLength,
    internal: true,
  };
  expect(await f.handlers['desktop.media.asset.register'](registration)).toEqual({
    ok: true,
    data: { id: assetId },
  });
  beforeUpload?.();
  if (mode === 'single') {
    expect(await f.handlers['desktop.media.asset.upload-original']({ assetId, bytes })).toEqual({
      ok: true,
      data: { assetId },
    });
  } else {
    const split = 7;
    expect(
      await f.handlers['desktop.media.asset.upload-original-chunk']({
        assetId,
        offset: 0,
        bytes: bytes.subarray(0, split),
      }),
    ).toEqual({ ok: true, data: { assetId } });
    expect(
      await f.handlers['desktop.media.asset.upload-original-chunk']({
        assetId,
        offset: split,
        bytes: bytes.subarray(split),
      }),
    ).toEqual({ ok: true, data: { assetId } });
    expect(await f.handlers['desktop.media.asset.upload-original-finish']({ assetId })).toEqual({
      ok: true,
      data: { assetId },
    });
  }
}

async function catalog(directory: string): Promise<string> {
  return readFile(path.join(directory, 'catalog.json'), 'utf8');
}

describe.skipIf(process.platform !== 'win32')('staged export catalog provenance', () => {
  it.each(['single', 'chunks'] as const)(
    'cleans the root actually used by a %s upload',
    async (mode) => {
      const f = await fixture();
      await registerAndUpload(f, mode);
      const before = await catalog(f.first);
      await writeFile(path.join(f.second, 'catalog.json'), before);

      expect(await f.handlers['desktop.media.asset.remove-internal']({ assetId })).toEqual({
        ok: true,
        data: { removed: true },
      });
      expect(JSON.parse(await catalog(f.first)).assets).toEqual([]);
      expect(await catalog(f.second)).toBe(before);
      const digest = createHash('sha256').update(bytes).digest('hex');
      expect(await readFile(path.join(f.root, 'originals', `${digest}.bin`))).toEqual(bytes);
    },
  );

  it.each(['single', 'chunks'] as const)(
    'refuses %s cleanup after switching to a colliding catalog',
    async (mode) => {
      const f = await fixture();
      await registerAndUpload(f, mode);
      const before = await catalog(f.first);
      await writeFile(path.join(f.second, 'catalog.json'), before);
      const secondFiles = (await readdir(f.second)).sort();
      f.setRoot(f.second);

      expect(await f.handlers['desktop.media.asset.remove-internal']({ assetId })).toEqual({
        ok: false,
        error: 'Internal asset cleanup failed',
      });
      expect(await catalog(f.first)).toBe(before);
      expect(await catalog(f.second)).toBe(before);
      expect((await readdir(f.second)).sort()).toEqual(secondFiles);
    },
  );

  it('binds to the upload root if settings changed after registration', async () => {
    const f = await fixture();
    const firstBefore = JSON.stringify({ version: 1, assets: [{ id: 'first-only' }] });
    await writeFile(path.join(f.first, 'catalog.json'), firstBefore);
    await registerAndUpload(f, 'single', () => f.setRoot(f.second));

    expect(await f.handlers['desktop.media.asset.remove-internal']({ assetId })).toEqual({
      ok: true,
      data: { removed: true },
    });
    expect(await catalog(f.first)).toBe(firstBefore);
    expect(JSON.parse(await catalog(f.second)).assets).toEqual([]);
  });

  it('keeps an existing public row when the staged bytes are identical', async () => {
    const f = await fixture();
    const userId = 'synthetic-user-asset';
    expect(
      await f.handlers['desktop.media.asset.register']({
        id: userId,
        kind: 'video',
        displayName: 'synthetic-user.mp4',
        sha256: createHash('sha256').update(bytes).digest('hex'),
        bytes: bytes.byteLength,
      }),
    ).toEqual({ ok: true, data: { id: userId } });
    expect(
      await f.handlers['desktop.media.asset.upload-original']({ assetId: userId, bytes }),
    ).toEqual({ ok: true, data: { assetId: userId } });
    const before = await catalog(f.first);
    await registerAndUpload(f);

    expect(await f.handlers['desktop.media.asset.remove-internal']({ assetId })).toEqual({
      ok: true,
      data: { removed: false },
    });
    expect(await catalog(f.first)).toBe(before);
  });

  it('does not bind or delete when settings change during catalog registration', async () => {
    const f = await fixture({ switchDuringAdd: true });
    const before = JSON.stringify({
      version: 1,
      assets: [{ id: 'synthetic', kind: 'video', internal: true, internalAssetIds: [assetId] }],
    });
    await writeFile(path.join(f.first, 'catalog.json'), before);
    await writeFile(path.join(f.second, 'catalog.json'), before);
    await registerAndUpload(f);

    expect(await f.handlers['desktop.media.asset.remove-internal']({ assetId })).toMatchObject({
      ok: false,
    });
    expect(await catalog(f.first)).toBe(before);
    expect(await catalog(f.second)).toBe(before);
    expect((await readdir(f.second)).sort()).toEqual(['catalog.json']);
  });

  it('refuses cleanup after the setting switches away and back', async () => {
    const f = await fixture();
    await registerAndUpload(f);
    const before = await catalog(f.first);
    f.setRoot(f.second);
    f.setRoot(f.first);

    expect(await f.handlers['desktop.media.asset.remove-internal']({ assetId })).toMatchObject({
      ok: false,
    });
    expect(await catalog(f.first)).toBe(before);
  });

  it('refuses cleanup when the root is physically replaced at the same path', async () => {
    const f = await fixture();
    await registerAndUpload(f);
    const before = await catalog(f.first);
    const displaced = path.join(f.root, 'displaced-first');
    const actualBase = await realpath(qualifiedTestRoot());
    const actualRoot = await realpath(f.root);
    const rootRelative = path.relative(actualBase, actualRoot);
    if (
      rootRelative === '' ||
      rootRelative === '..' ||
      rootRelative.startsWith(`..${path.sep}`) ||
      path.isAbsolute(rootRelative) ||
      (await realpath(f.first)) !== path.join(actualRoot, 'first') ||
      (await realpath(path.dirname(displaced))) !== actualRoot ||
      path.resolve(displaced) !== path.join(actualRoot, 'displaced-first')
    ) {
      throw new Error('Fixture move escapes the synthetic root');
    }
    await rename(f.first, displaced);
    await mkdir(f.first);
    await writeFile(path.join(f.first, 'catalog.json'), before);

    expect(await f.handlers['desktop.media.asset.remove-internal']({ assetId })).toMatchObject({
      ok: false,
    });
    expect(await catalog(f.first)).toBe(before);
    expect(await catalog(displaced)).toBe(before);
    expect((await readdir(f.first)).sort()).toEqual(['catalog.json']);
  });

  it('fails closed after main-process provenance is lost', async () => {
    const f = await fixture();
    await registerAndUpload(f);
    const before = await catalog(f.first);

    expect(
      await f.restartHandlers()['desktop.media.asset.remove-internal']({ assetId }),
    ).toMatchObject({ ok: false });
    expect(await catalog(f.first)).toBe(before);
  });

  it('refuses a store-level deletion when no binding is supplied', async () => {
    const f = await fixture();
    await registerAndUpload(f);
    const before = await catalog(f.first);

    await expect(
      f.library.removeInternalAsset(assetId, undefined as unknown as AssetLibraryRootBinding),
    ).rejects.toThrow(ASSET_LIBRARY_IDENTITY_UNAVAILABLE);
    expect(await catalog(f.first)).toBe(before);
  });

  it('leaves a colliding catalog untouched when registration provenance is unavailable', async () => {
    const f = await fixture({ witnesses: false });
    const before = JSON.stringify({
      version: 1,
      assets: [{ id: 'synthetic', kind: 'video', internal: true, internalAssetIds: [assetId] }],
    });
    await writeFile(path.join(f.first, 'catalog.json'), before);
    await registerAndUpload(f);

    expect(await f.handlers['desktop.media.asset.remove-internal']({ assetId })).toMatchObject({
      ok: false,
    });
    expect(await catalog(f.first)).toBe(before);
  });

  it('rechecks the registration binding during cleanup publication', async () => {
    const f = await fixture({ switchDuringCleanup: true });
    await registerAndUpload(f);
    const before = await catalog(f.first);
    await writeFile(path.join(f.second, 'catalog.json'), before);
    const secondFiles = (await readdir(f.second)).sort();

    expect(await f.handlers['desktop.media.asset.remove-internal']({ assetId })).toMatchObject({
      ok: false,
    });
    expect(await catalog(f.first)).toBe(before);
    expect(await catalog(f.second)).toBe(before);
    expect((await readdir(f.second)).sort()).toEqual(secondFiles);
  });
});
