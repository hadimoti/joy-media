import { qualifiedTestRoot } from '../../../../tooling/qa/qualified-test-root.mjs';
import { createHash } from 'node:crypto';
import { mkdirSync, realpathSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import {
  access,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rename,
  rm,
  stat,
  symlink,
  unlink,
  utimes,
  writeFile,
} from 'node:fs/promises';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  ASSET_LIBRARY_IDENTITY_UNSUPPORTED,
  captureAssetLibraryCatalogBinding,
  createAssetLibrary,
  createAssetLibraryCatalogWitnesses,
  readVerifiedAssetLibraryOriginal,
  resolveLibraryFolderSource,
  type AssetLibraryRootBinding,
} from './asset-library.js';
import type { LocalAsset } from './local-assets.js';

const directories: string[] = [];

async function temporaryDirectory(): Promise<string> {
  const directory = await mkdtemp(path.join(qualifiedTestRoot(), 'joy-asset-library-'));
  directories.push(directory);
  return directory;
}

function verifySyntheticMove(root: string, source: string, destination: string): void {
  const normalize = (value: string) => (process.platform === 'win32' ? value.toLowerCase() : value);
  const realRoot = realpathSync(root);
  if (
    normalize(path.dirname(realpathSync(source))) !== normalize(realRoot) ||
    normalize(path.dirname(path.resolve(destination))) !== normalize(realRoot)
  ) {
    throw new Error('Synthetic move escaped its fixture');
  }
}

afterEach(() => {
  // Retain synthetic fixtures for inspection.
  directories.length = 0;
});

function registration(
  overrides: Partial<Omit<LocalAsset, 'storedPath'>> = {},
  bytes = Buffer.from('library media'),
): LocalAsset {
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  return {
    id: 'asset-1',
    kind: 'image',
    displayName: 'image.png',
    sha256,
    bytes: bytes.byteLength,
    ...overrides,
  };
}

async function writeOriginal(
  temporaryDirectory: string,
  asset: LocalAsset,
  bytes = Buffer.from('library media'),
): Promise<LocalAsset> {
  const storedPath = path.join(temporaryDirectory, `original-${asset.sha256}.bin`);
  await writeFile(storedPath, bytes);
  return { ...asset, storedPath };
}

async function exists(filePath: string): Promise<boolean> {
  return access(filePath).then(
    () => true,
    () => false,
  );
}

describe('createAssetLibrary', () => {
  it('adds an image, copies the previous catalog to backup, and copies the original bytes', async () => {
    const root = await temporaryDirectory();
    const directory = path.join(root, 'library');
    const bytes = Buffer.from('library media');
    const asset = await writeOriginal(
      root,
      registration({ descriptor: { mimeType: 'image/png', width: 20 } }, bytes),
      bytes,
    );
    const originalCatalog = JSON.stringify({
      version: 1,
      counts: { total: 0, audio: 0, image: 0 },
      assets: [],
    });
    await mkdir(directory, { recursive: true });
    await writeFile(path.join(directory, 'catalog.json'), originalCatalog);
    const library = createAssetLibrary({
      directory: () => directory,
      registrations: { get: () => asset },
    });

    expect(await library.addAsset(asset.id)).toEqual({ ok: true });

    const catalog = JSON.parse(await readFile(path.join(directory, 'catalog.json'), 'utf8'));
    const id = `joylib-${asset.sha256}`;
    expect(catalog.assets).toHaveLength(1);
    expect(catalog.assets[0]).toMatchObject({ id, relativePath: `images/${id}`, kind: 'image' });
    expect(catalog.counts).toEqual({ total: 1, audio: 0, image: 1, video: 0 });
    expect(await readFile(path.join(directory, `images/${id}`))).toEqual(bytes);
    expect(await readFile(path.join(directory, 'catalog.json.joy-media-backup'), 'utf8')).toBe(
      originalCatalog,
    );
  });

  it('marks an internal export row in the catalog without relying on its name', async () => {
    const root = await temporaryDirectory();
    const directory = path.join(root, 'library');
    const bytes = Buffer.from('internal export bytes');
    const internal = await writeOriginal(
      root,
      {
        ...registration({ id: 'export-attempt-1', kind: 'video', displayName: 'render.stage' }),
        internal: true,
      } as LocalAsset,
      bytes,
    );
    const library = createAssetLibrary({
      directory: () => directory,
      registrations: { get: (assetId) => (assetId === internal.id ? internal : undefined) },
    });

    expect(await library.addAsset(internal.id)).toEqual({ ok: true });

    const catalog = JSON.parse(await readFile(path.join(directory, 'catalog.json'), 'utf8'));
    expect(catalog.assets).toHaveLength(1);
    expect(catalog.assets[0]).toMatchObject({ internal: true });
  });

  it('keeps a user row when an internal export has the same bytes', async () => {
    const root = await temporaryDirectory();
    const directory = path.join(root, 'library');
    const bytes = Buffer.from('same user and export bytes');
    const user = await writeOriginal(
      root,
      registration({ id: 'user-video', kind: 'video', displayName: 'my-video.mp4' }),
      bytes,
    );
    const internal = await writeOriginal(
      root,
      {
        ...registration({
          id: 'export-attempt-2',
          kind: 'video',
          displayName: 'my-video.mp4.stage',
        }),
        internal: true,
      } as LocalAsset,
      bytes,
    );
    const registrations = new Map([
      [user.id, user],
      [internal.id, internal],
    ]);
    const library = createAssetLibrary({
      directory: () => directory,
      registrations: { get: (assetId) => registrations.get(assetId) },
    });

    expect(await library.addAsset(user.id)).toEqual({ ok: true });
    expect(await library.addAsset(internal.id)).toEqual({ ok: true });

    const catalog = JSON.parse(await readFile(path.join(directory, 'catalog.json'), 'utf8'));
    expect(catalog.assets).toHaveLength(1);
    expect(catalog.assets[0]).toMatchObject({ displayName: 'my-video.mp4' });
    expect(catalog.assets[0].internal).not.toBe(true);
  });

  it('removes an internal row by registration id, never by its content id', async () => {
    const root = await temporaryDirectory();
    const directory = path.join(root, 'library');
    const internal = await writeOriginal(root, {
      ...registration({ id: 'stage-attempt-3', kind: 'video', displayName: 'render.mp4.stage' }),
      internal: true,
    } as LocalAsset);
    const library = createAssetLibrary({
      directory: () => directory,
      registrations: { get: (assetId) => (assetId === internal.id ? internal : undefined) },
      catalogWitnesses: createAssetLibraryCatalogWitnesses(() => directory),
    });
    let stagedRoot: AssetLibraryRootBinding | undefined;
    await library.addAsset(internal.id, undefined, (root) => {
      stagedRoot = root;
    });
    expect(stagedRoot).toBeDefined();
    const cleanup = (
      library as unknown as {
        removeInternalAsset?: (
          assetId: string,
          root: AssetLibraryRootBinding,
        ) => Promise<{ readonly removed: boolean }>;
      }
    ).removeInternalAsset;

    expect(cleanup).toBeTypeOf('function');
    await expect(cleanup!.call(library, `joylib-${internal.sha256}`, stagedRoot!)).resolves.toEqual(
      {
        removed: false,
      },
    );
    expect(
      JSON.parse(await readFile(path.join(directory, 'catalog.json'), 'utf8')).assets,
    ).toHaveLength(1);
    await expect(cleanup!.call(library, internal.id, stagedRoot!)).resolves.toEqual({
      removed: true,
    });
    expect(
      JSON.parse(await readFile(path.join(directory, 'catalog.json'), 'utf8')).assets,
    ).toHaveLength(0);
  });

  it('clears leftover internal rows in a bulk cleanup and leaves user rows intact', async () => {
    const root = await temporaryDirectory();
    const directory = path.join(root, 'library');
    const user = await writeOriginal(
      root,
      registration({ id: 'user-image', displayName: 'keep.png' }),
    );
    const internal = await writeOriginal(
      root,
      {
        ...registration({ id: 'stage-attempt-4', kind: 'video', displayName: 'render.mp4.stage' }),
        internal: true,
      } as LocalAsset,
      Buffer.from('leftover export bytes'),
    );
    const registrations = new Map([
      [user.id, user],
      [internal.id, internal],
    ]);
    const library = createAssetLibrary({
      directory: () => directory,
      registrations: { get: (assetId) => registrations.get(assetId) },
      catalogWitnesses: createAssetLibraryCatalogWitnesses(() => directory),
    });
    await library.addAsset(user.id);
    await library.addAsset(internal.id);
    const cleanup = (library as unknown as { removeInternalEntries?: () => Promise<void> })
      .removeInternalEntries;

    expect(cleanup).toBeTypeOf('function');
    await cleanup!.call(library);

    const catalog = JSON.parse(await readFile(path.join(directory, 'catalog.json'), 'utf8'));
    expect(catalog.assets).toHaveLength(1);
    expect(catalog.assets[0]).toMatchObject({
      id: `joylib-${user.sha256}`,
      displayName: 'keep.png',
    });
    expect(catalog.counts).toEqual({ total: 1, audio: 0, image: 1, video: 0 });
  });

  it('shows the newest name when the same content is added again under another name', async () => {
    const root = await temporaryDirectory();
    const directory = path.join(root, 'library');
    const bytes = Buffer.from('library media');
    const first = await writeOriginal(
      root,
      registration({ id: 'asset-1', displayName: 'first.png' }, bytes),
      bytes,
    );
    const second = await writeOriginal(
      root,
      registration({ id: 'asset-2', displayName: 'second.png' }, bytes),
      bytes,
    );
    const registrations = new Map([first, second].map((asset) => [asset.id, asset] as const));
    const library = createAssetLibrary({
      directory: () => directory,
      registrations: { get: (assetId) => registrations.get(assetId) },
    });

    expect(await library.addAsset(first.id)).toEqual({ ok: true });
    expect(await library.addAsset(second.id)).toEqual({ ok: true });

    const catalog = JSON.parse(await readFile(path.join(directory, 'catalog.json'), 'utf8'));
    expect(catalog.assets).toHaveLength(1);
    expect(catalog.counts).toEqual({ total: 1, audio: 0, image: 1, video: 0 });
    expect(catalog.assets[0]).toMatchObject({
      id: `joylib-${first.sha256}`,
      displayName: 'second.png',
      sortName: 'second.png',
    });
  });

  it('renames every legacy entry for the same content', async () => {
    const root = await temporaryDirectory();
    const directory = path.join(root, 'library');
    const bytes = Buffer.from('library media');
    const asset = await writeOriginal(
      root,
      registration({ id: 'asset-1', displayName: 'current.png' }, bytes),
      bytes,
    );
    const id = `joylib-${asset.sha256}`;
    const legacy = {
      id,
      kind: 'image',
      sha256: asset.sha256,
      displayName: 'old.png',
      sortName: 'old.png',
      relativePath: `images/${id}`,
    };
    await mkdir(directory, { recursive: true });
    await writeFile(
      path.join(directory, 'catalog.json'),
      JSON.stringify({ version: 1, assets: [legacy, legacy] }),
    );
    const library = createAssetLibrary({
      directory: () => directory,
      registrations: { get: () => asset },
    });

    expect(await library.addAsset(asset.id)).toEqual({ ok: true });

    const catalog = JSON.parse(await readFile(path.join(directory, 'catalog.json'), 'utf8'));
    expect(catalog.assets.map((item: { displayName: string }) => item.displayName)).toEqual([
      'current.png',
      'current.png',
    ]);
  });

  it('keeps only one entry when the same content is added twice', async () => {
    const root = await temporaryDirectory();
    const directory = path.join(root, 'library');
    const asset = await writeOriginal(root, registration());
    const library = createAssetLibrary({
      directory: () => directory,
      registrations: { get: () => asset },
    });
    expect(await library.addAsset(asset.id)).toEqual({ ok: true });
    expect(await library.addAsset(asset.id)).toEqual({ ok: true });
    expect(
      JSON.parse(await readFile(path.join(directory, 'catalog.json'), 'utf8')).assets,
    ).toHaveLength(1);
  });

  it('removes a catalog entry without deleting its media file', async () => {
    const root = await temporaryDirectory();
    const directory = path.join(root, 'library');
    const asset = registration();
    const id = `joylib-${asset.sha256}`;
    const mediaPath = path.join(directory, 'images', id);
    await mkdir(path.dirname(mediaPath), { recursive: true });
    await writeFile(mediaPath, 'keep this media');
    await writeFile(
      path.join(directory, 'catalog.json'),
      JSON.stringify({
        version: 1,
        counts: { total: 1, audio: 0, image: 1, video: 0 },
        assets: [{ id, kind: 'image', relativePath: `images/${id}` }],
      }),
    );
    const library = createAssetLibrary({
      directory: () => directory,
      registrations: { get: () => undefined },
    });

    await expect(library.removeEntry(id)).resolves.toEqual({ removed: true });
    expect(JSON.parse(await readFile(path.join(directory, 'catalog.json'), 'utf8'))).toMatchObject({
      counts: { total: 0, audio: 0, image: 0, video: 0 },
      assets: [],
    });
    expect(await readFile(mediaPath, 'utf8')).toBe('keep this media');
  });

  it('refuses a same-path replacement made after the catalog witness was issued', async () => {
    const root = await temporaryDirectory();
    const directory = path.join(root, 'library');
    const moved = path.join(root, 'original-library');
    const id = `joylib-${'a'.repeat(64)}`;
    const catalog = JSON.stringify({ version: 1, assets: [{ id, kind: 'image' }] });
    await mkdir(path.join(directory, 'images'), { recursive: true });
    await writeFile(path.join(directory, 'catalog.json'), catalog);
    await writeFile(path.join(directory, 'images', id), 'original media');
    const witnesses = createAssetLibraryCatalogWitnesses(() => directory);
    const token = await witnesses.finishRead(await witnesses.beginRead(directory));
    const binding = witnesses.resolve(token)!;
    verifySyntheticMove(root, directory, moved);
    await rename(directory, moved);
    await mkdir(directory);
    await writeFile(path.join(directory, 'catalog.json'), catalog);
    const library = createAssetLibrary({
      directory: () => directory,
      registrations: { get: () => undefined },
    });

    await expect(library.removeEntry(id, binding)).rejects.toThrow(/asset library folder changed/i);
    expect(await readFile(path.join(directory, 'catalog.json'), 'utf8')).toBe(catalog);
    expect(await readFile(path.join(moved, 'catalog.json'), 'utf8')).toBe(catalog);
    expect(await readFile(path.join(moved, 'images', id), 'utf8')).toBe('original media');
  });

  it('uses an unchanged witness for catalog-only deletion and reuses it on an unchanged refresh', async () => {
    const root = await temporaryDirectory();
    const directory = path.join(root, 'library');
    const id = `joylib-${'a'.repeat(64)}`;
    await mkdir(path.join(directory, 'images'), { recursive: true });
    await writeFile(path.join(directory, 'images', id), 'original media');
    await writeFile(
      path.join(directory, 'catalog.json'),
      JSON.stringify({ version: 1, assets: [{ id }] }),
    );
    const witnesses = createAssetLibraryCatalogWitnesses(() => directory);
    const token = await witnesses.finishRead(await witnesses.beginRead(directory));
    expect(await witnesses.finishRead(await witnesses.beginRead(directory))).toBe(token);
    const library = createAssetLibrary({
      directory: () => directory,
      registrations: { get: () => undefined },
    });

    await expect(library.removeEntry(id, witnesses.resolve(token)!)).resolves.toEqual({
      removed: true,
    });
    expect(JSON.parse(await readFile(path.join(directory, 'catalog.json'), 'utf8')).assets).toEqual(
      [],
    );
    expect(await readFile(path.join(directory, 'images', id), 'utf8')).toBe('original media');
  });

  it('does not issue a witness when settings change A-B-A during a catalog read', async () => {
    const root = await temporaryDirectory();
    const directory = path.join(root, 'library');
    await mkdir(directory);
    let configured = directory;
    const witnesses = createAssetLibraryCatalogWitnesses(() => configured);
    const read = await witnesses.beginRead(directory);
    configured = path.join(root, 'other');
    witnesses.invalidate();
    configured = directory;
    witnesses.invalidate();
    await expect(witnesses.finishRead(read)).rejects.toThrow(/asset library folder changed/i);
  });

  it('accepts the same physical library after it is moved away and restored to its path', async () => {
    const root = await temporaryDirectory();
    const directory = path.join(root, 'library');
    const original = path.join(root, 'original');
    const replacement = path.join(root, 'replacement');
    const id = `joylib-${'a'.repeat(64)}`;
    const catalog = JSON.stringify({ version: 1, assets: [{ id, kind: 'image' }] });
    await mkdir(directory);
    await writeFile(path.join(directory, 'catalog.json'), catalog);
    const witnesses = createAssetLibraryCatalogWitnesses(() => directory);
    const token = await witnesses.finishRead(await witnesses.beginRead(directory));
    const binding = witnesses.resolve(token)!;
    verifySyntheticMove(root, directory, original);
    await rename(directory, original);
    await mkdir(directory);
    verifySyntheticMove(root, directory, replacement);
    await rename(directory, replacement);
    verifySyntheticMove(root, original, directory);
    await rename(original, directory);
    const library = createAssetLibrary({
      directory: () => directory,
      registrations: { get: () => undefined },
    });

    await expect(library.removeEntry(id, binding)).resolves.toEqual({ removed: true });
    expect(JSON.parse(await readFile(path.join(directory, 'catalog.json'), 'utf8')).assets).toEqual(
      [],
    );
  });

  it('keeps a witness valid across sibling CRUD while mutating the same library root', async () => {
    const parent = await temporaryDirectory();
    const directory = path.join(parent, 'library');
    const sibling = path.join(parent, 'unrelated');
    const id = `joylib-${'a'.repeat(64)}`;
    const catalog = JSON.stringify({ version: 1, assets: [{ id, kind: 'image' }] });
    await mkdir(directory);
    await writeFile(path.join(directory, 'catalog.json'), catalog);
    const witnesses = createAssetLibraryCatalogWitnesses(() => directory);
    const token = await witnesses.finishRead(await witnesses.beginRead(directory));
    const binding = witnesses.resolve(token)!;
    const library = createAssetLibrary({
      directory: () => directory,
      registrations: { get: () => undefined },
      catalogWitnesses: witnesses,
    });

    await mkdir(sibling);
    await writeFile(path.join(sibling, 'note.txt'), 'unrelated sibling write');
    await rm(sibling, { recursive: true });

    await expect(library.removeEntry(id, binding)).resolves.toEqual({ removed: true });
    expect(JSON.parse(await readFile(path.join(directory, 'catalog.json'), 'utf8')).assets).toEqual(
      [],
    );
  });

  it('rejects a library moved under a replacement parent even when its root directory is preserved', async () => {
    const sandbox = await temporaryDirectory();
    const parent = path.join(sandbox, 'parent');
    const movedParent = path.join(sandbox, 'moved-parent');
    const directory = path.join(parent, 'library');
    await mkdir(directory, { recursive: true });
    await writeFile(
      path.join(directory, 'catalog.json'),
      JSON.stringify({ version: 1, assets: [] }),
    );
    const witnesses = createAssetLibraryCatalogWitnesses(() => directory);
    const read = await witnesses.beginRead(directory);
    await witnesses.finishRead(read);

    await rename(parent, movedParent);
    await mkdir(parent);
    await rename(path.join(movedParent, 'library'), directory);

    await expect(witnesses.finishRead(read)).rejects.toThrow(/asset library folder changed/i);
  });

  it('rejects a symlink or junction root both at capture and after a witnessed root is replaced', async () => {
    const parent = await temporaryDirectory();
    const directory = path.join(parent, 'library');
    const target = path.join(parent, 'target');
    const moved = path.join(parent, 'moved-library');
    await mkdir(directory);
    await writeFile(
      path.join(directory, 'catalog.json'),
      JSON.stringify({ version: 1, assets: [] }),
    );
    const witnesses = createAssetLibraryCatalogWitnesses(() => directory);
    const read = await witnesses.beginRead(directory);
    await witnesses.finishRead(read);

    await rename(directory, moved);
    await mkdir(target);
    await symlink(target, directory, 'junction');

    await expect(witnesses.finishRead(read)).rejects.toThrow(/asset library folder changed/i);
    const linkedWitnesses = createAssetLibraryCatalogWitnesses(() => directory);
    await expect(linkedWitnesses.beginRead(directory)).rejects.toThrow(
      /supported asset library identity/i,
    );
  });

  it('rechecks witness invalidation after locking, including a settings A-B-A', async () => {
    const root = await temporaryDirectory();
    const directory = path.join(root, 'library');
    const other = path.join(root, 'other');
    const id = `joylib-${'a'.repeat(64)}`;
    const catalog = JSON.stringify({ version: 1, assets: [{ id, kind: 'image' }] });
    await mkdir(directory);
    await writeFile(path.join(directory, 'catalog.json'), catalog);
    let configured = directory;
    const witnesses = createAssetLibraryCatalogWitnesses(() => configured);
    const token = await witnesses.finishRead(await witnesses.beginRead(directory));
    const binding = witnesses.resolve(token)!;
    const library = createAssetLibrary({
      directory: () => configured,
      registrations: { get: () => undefined },
      writeOwnerToken: async (handle, ownerToken) => {
        await handle.writeFile(ownerToken);
        configured = other;
        witnesses.invalidate();
        configured = directory;
        witnesses.invalidate();
      },
    });

    await expect(library.removeEntry(id, binding)).rejects.toThrow(/asset library folder changed/i);
    expect(await readFile(path.join(directory, 'catalog.json'), 'utf8')).toBe(catalog);
    expect(witnesses.resolve(token)).toBeUndefined();
  });

  it('rechecks the physical root immediately after the catalog lock is acquired', async () => {
    const root = await temporaryDirectory();
    const directory = path.join(root, 'library');
    const moved = path.join(root, 'original-library');
    const id = `joylib-${'a'.repeat(64)}`;
    const catalog = JSON.stringify({ version: 1, assets: [{ id }] });
    await mkdir(directory);
    await writeFile(path.join(directory, 'catalog.json'), catalog);
    const witnesses = createAssetLibraryCatalogWitnesses(() => directory);
    const token = await witnesses.finishRead(await witnesses.beginRead(directory));
    let replaceAfterLock = false;
    const library = createAssetLibrary({
      directory: () => {
        if (replaceAfterLock) {
          replaceAfterLock = false;
          verifySyntheticMove(root, directory, moved);
          renameSync(directory, moved);
          mkdirSync(directory);
          writeFileSync(path.join(directory, 'catalog.json'), catalog);
        }
        return directory;
      },
      registrations: { get: () => undefined },
      writeOwnerToken: async (handle, ownerToken) => {
        await handle.writeFile(ownerToken);
        replaceAfterLock = true;
      },
    });

    await expect(library.removeEntry(id, witnesses.resolve(token)!)).rejects.toThrow(
      /asset library folder changed/i,
    );
    expect(await readFile(path.join(directory, 'catalog.json'), 'utf8')).toBe(catalog);
    expect(await readFile(path.join(moved, 'catalog.json'), 'utf8')).toBe(catalog);
    expect(await readdir(directory)).toEqual(['catalog.json']);
  });

  it('explicitly rejects a filesystem that does not supply stable identity fields', async () => {
    const info = {
      isDirectory: () => true,
      dev: 1n,
      ino: 0n,
      birthtimeNs: 1n,
      ctimeNs: 1n,
      mtimeNs: 1n,
    };
    await expect(
      captureAssetLibraryCatalogBinding(path.join('fixture', 'library'), async () => info),
    ).rejects.toThrow(ASSET_LIBRARY_IDENTITY_UNSUPPORTED);
    const missing = { ...info, ino: 1n, birthtimeNs: undefined } as unknown as typeof info;
    await expect(
      captureAssetLibraryCatalogBinding(path.join('fixture', 'library'), async () => missing),
    ).rejects.toThrow(ASSET_LIBRARY_IDENTITY_UNSUPPORTED);
  });

  it('rejects a mismatched expected root before creating or changing a catalog', async () => {
    const root = await temporaryDirectory();
    const first = path.join(root, 'first');
    const second = path.join(root, 'second');
    const library = createAssetLibrary({
      directory: () => second,
      registrations: { get: () => undefined },
    });

    await expect(library.removeEntry(`joylib-${'a'.repeat(64)}`, first)).rejects.toThrow(
      /asset library folder changed/i,
    );
    expect(await exists(first)).toBe(false);
    expect(await exists(second)).toBe(false);
  });

  it('stops before publishing a catalog update if its configured root changes during the operation', async () => {
    const root = await temporaryDirectory();
    const first = path.join(root, 'first');
    const second = path.join(root, 'second');
    const id = `joylib-${'a'.repeat(64)}`;
    const original = JSON.stringify({ version: 1, assets: [{ id, kind: 'image' }] });
    await mkdir(first, { recursive: true });
    await mkdir(second, { recursive: true });
    await writeFile(path.join(first, 'catalog.json'), original);
    await writeFile(path.join(second, 'catalog.json'), original);
    let configured = first;
    const library = createAssetLibrary({
      directory: () => configured,
      registrations: { get: () => undefined },
      writeCatalogTemporaryFile: async (filePath, data) => {
        await writeFile(filePath, data);
        configured = second;
      },
    });

    await expect(library.removeEntry(id, first)).rejects.toThrow(/asset library folder changed/i);
    expect(await readFile(path.join(first, 'catalog.json'), 'utf8')).toBe(original);
    expect(await readFile(path.join(second, 'catalog.json'), 'utf8')).toBe(original);
  });

  it('rejects a replacement directory at the same path before publishing a removal', async () => {
    const root = await temporaryDirectory();
    const directory = path.join(root, 'library');
    const moved = path.join(root, 'moved-library');
    const id = `joylib-${'a'.repeat(64)}`;
    const original = JSON.stringify({ version: 1, assets: [{ id, kind: 'image' }] });
    await mkdir(directory, { recursive: true });
    await writeFile(path.join(directory, 'catalog.json'), original);
    const library = createAssetLibrary({
      directory: () => directory,
      registrations: { get: () => undefined },
      writeCatalogTemporaryFile: async (filePath, data) => {
        await writeFile(filePath, data);
        verifySyntheticMove(root, directory, moved);
        await rename(directory, moved);
        await mkdir(directory);
        await writeFile(path.join(directory, 'catalog.json'), original);
      },
    });

    await expect(library.removeEntry(id, directory)).rejects.toThrow(
      /asset library folder changed/i,
    );
    expect(await readFile(path.join(directory, 'catalog.json'), 'utf8')).toBe(original);
    expect(await readFile(path.join(moved, 'catalog.json'), 'utf8')).toBe(original);
  });

  it('binds compensation to the root used for a new row and issues no receipt for an existing row', async () => {
    const root = await temporaryDirectory();
    const directory = path.join(root, 'library');
    const moved = path.join(root, 'moved-library');
    const asset = await writeOriginal(root, registration());
    const library = createAssetLibrary({
      directory: () => directory,
      registrations: { get: () => asset },
    });
    const receipts: AssetLibraryRootBinding[] = [];
    expect(await library.addAsset(asset.id, (binding) => receipts.push(binding))).toEqual({
      ok: true,
    });
    expect(await library.addAsset(asset.id, (binding) => receipts.push(binding))).toEqual({
      ok: true,
    });
    expect(receipts).toHaveLength(1);
    const original = await readFile(path.join(directory, 'catalog.json'), 'utf8');
    verifySyntheticMove(root, directory, moved);
    await rename(directory, moved);
    await mkdir(directory);
    await writeFile(path.join(directory, 'catalog.json'), original);

    await expect(library.removeEntry(`joylib-${asset.sha256}`, receipts[0])).rejects.toThrow(
      /asset library folder changed/i,
    );
    expect(await readFile(path.join(directory, 'catalog.json'), 'utf8')).toBe(original);
    expect(await readFile(path.join(moved, 'catalog.json'), 'utf8')).toBe(original);
  });

  it('allows compensation when the captured physical root is unchanged', async () => {
    const root = await temporaryDirectory();
    const directory = path.join(root, 'library');
    const asset = await writeOriginal(root, registration());
    const library = createAssetLibrary({
      directory: () => directory,
      registrations: { get: () => asset },
    });
    const receipts: AssetLibraryRootBinding[] = [];
    expect(await library.addAsset(asset.id, (binding) => receipts.push(binding))).toEqual({
      ok: true,
    });
    expect(receipts).toHaveLength(1);
    await expect(library.removeEntry(`joylib-${asset.sha256}`, receipts[0]!)).resolves.toEqual({
      removed: true,
    });
    expect(JSON.parse(await readFile(path.join(directory, 'catalog.json'), 'utf8')).assets).toEqual(
      [],
    );
  });

  it('removes every catalog entry with the requested id', async () => {
    const root = await temporaryDirectory();
    const directory = path.join(root, 'library');
    const id = `joylib-${'d'.repeat(64)}`;
    await mkdir(directory, { recursive: true });
    await writeFile(
      path.join(directory, 'catalog.json'),
      JSON.stringify({
        version: 1,
        assets: [{ id, kind: 'image' }, { id, kind: 'image' }, { id: 'other' }],
      }),
    );
    const library = createAssetLibrary({
      directory: () => directory,
      registrations: { get: () => undefined },
    });

    await expect(library.removeEntry(id)).resolves.toEqual({ removed: true });
    expect(JSON.parse(await readFile(path.join(directory, 'catalog.json'), 'utf8')).assets).toEqual(
      [{ id: 'other' }],
    );
  });

  it('returns removed after the catalog rename even when lock cleanup fails', async () => {
    const root = await temporaryDirectory();
    const directory = path.join(root, 'library');
    const id = `joylib-${'c'.repeat(64)}`;
    await mkdir(directory, { recursive: true });
    await writeFile(
      path.join(directory, 'catalog.json'),
      JSON.stringify({ version: 1, assets: [{ id, kind: 'image' }] }),
    );
    const library = createAssetLibrary({
      directory: () => directory,
      registrations: { get: () => undefined },
      unlinkLock: async () => {
        throw new Error('lock cleanup failed');
      },
    });

    await expect(library.removeEntry(id)).resolves.toEqual({ removed: true });
    expect(JSON.parse(await readFile(path.join(directory, 'catalog.json'), 'utf8')).assets).toEqual(
      [],
    );
  });

  it('returns removed false when the id is not in the catalog', async () => {
    const root = await temporaryDirectory();
    const directory = path.join(root, 'library');
    await mkdir(directory, { recursive: true });
    const catalog = JSON.stringify({ version: 1, assets: [] });
    await writeFile(path.join(directory, 'catalog.json'), catalog);
    const library = createAssetLibrary({
      directory: () => directory,
      registrations: { get: () => undefined },
    });

    await expect(library.removeEntry(`joylib-${'a'.repeat(64)}`)).resolves.toEqual({
      removed: false,
    });
    expect(await readFile(path.join(directory, 'catalog.json'), 'utf8')).toBe(catalog);
  });

  it('rejects an invalid id before touching the catalog or library directory', async () => {
    const root = await temporaryDirectory();
    const directory = path.join(root, 'library');
    const library = createAssetLibrary({
      directory: () => directory,
      registrations: { get: () => undefined },
    });

    await expect(library.removeEntry('../catalog.json')).rejects.toThrow(
      /Invalid asset library entry id/,
    );
    expect(await exists(directory)).toBe(false);
  });

  it.each([42, { toString: () => `joylib-${'a'.repeat(64)}` }])(
    'rejects a non-string id (%j) with the validation error',
    async (id) => {
      const root = await temporaryDirectory();
      const directory = path.join(root, 'library');
      const library = createAssetLibrary({
        directory: () => directory,
        registrations: { get: () => undefined },
      });

      await expect(library.removeEntry(id as string)).rejects.toThrow(
        /Invalid asset library entry id/,
      );
      expect(await exists(directory)).toBe(false);
    },
  );

  it.each(['write', 'rename'] as const)(
    'leaves the original catalog unchanged and cleans up after a catalog %s failure',
    async (failure) => {
      const root = await temporaryDirectory();
      const directory = path.join(root, 'library');
      const id = `joylib-${'e'.repeat(64)}`;
      const catalogPath = path.join(directory, 'catalog.json');
      const originalCatalog = Buffer.from(JSON.stringify({ version: 1, assets: [{ id }] }));
      await mkdir(directory, { recursive: true });
      await writeFile(catalogPath, originalCatalog);
      const library = createAssetLibrary({
        directory: () => directory,
        registrations: { get: () => undefined },
        ...(failure === 'write'
          ? {
              writeCatalogTemporaryFile: async (filePath: string, data: string) => {
                await writeFile(filePath, data);
                throw new Error('catalog write failed');
              },
            }
          : {
              renameCatalogTemporaryFile: async () => {
                throw new Error('catalog rename failed');
              },
            }),
      });

      await expect(library.removeEntry(id)).rejects.toThrow(`catalog ${failure} failed`);
      expect(await readFile(catalogPath)).toEqual(originalCatalog);
      expect(await exists(`${catalogPath}.lock`)).toBe(false);
      expect((await readdir(directory)).filter((name) => name.endsWith('.tmp'))).toEqual([]);
    },
  );

  it('uses the catalog lock when removing an entry', async () => {
    const root = await temporaryDirectory();
    const directory = path.join(root, 'library');
    const id = `joylib-${'b'.repeat(64)}`;
    await mkdir(directory, { recursive: true });
    await writeFile(
      path.join(directory, 'catalog.json'),
      JSON.stringify({ version: 1, assets: [{ id }] }),
    );
    const lockPath = path.join(directory, 'catalog.json.lock');
    await writeFile(lockPath, 'held');
    const library = createAssetLibrary({
      directory: () => directory,
      registrations: { get: () => undefined },
      lockWaitMs: 20,
    });

    await expect(library.removeEntry(id)).rejects.toThrow(/asset library is busy/i);
    expect(await exists(lockPath)).toBe(true);
    expect(
      JSON.parse(await readFile(path.join(directory, 'catalog.json'), 'utf8')).assets,
    ).toHaveLength(1);
  });

  it.each([
    ['unknown id', undefined, false],
    ['no stored original', {}, false],
    ['bad sha256', { sha256: 'A'.repeat(64) }, true],
    ['unsupported kind', { kind: 'document' }, true],
  ])('fails without writing for %s', async (_name, overrides, hasOriginal) => {
    const root = await temporaryDirectory();
    const directory = path.join(root, 'library');
    const asset = overrides === undefined ? undefined : registration(overrides);
    const storedAsset =
      asset !== undefined && hasOriginal ? await writeOriginal(root, asset) : asset;
    const library = createAssetLibrary({
      directory: () => directory,
      registrations: { get: () => storedAsset },
    });
    expect(await library.addAsset('asset-1')).toMatchObject({
      ok: false,
      error: expect.stringMatching(/^The asset library could not be updated: /),
    });
    expect(await exists(path.join(directory, 'catalog.json'))).toBe(false);
    expect(await exists(path.join(directory, 'catalog.json.lock'))).toBe(false);
  });

  it('does not reference a missing original when the copy fails', async () => {
    const root = await temporaryDirectory();
    const directory = path.join(root, 'library');
    const asset = registration();
    const missingOriginal = { ...asset, storedPath: path.join(root, 'missing-original.bin') };
    const library = createAssetLibrary({
      directory: () => directory,
      registrations: { get: () => missingOriginal },
    });

    expect(await library.addAsset(asset.id)).toMatchObject({
      ok: false,
      error: expect.stringMatching(/^The asset library could not be updated: /),
    });
    expect(await exists(path.join(directory, 'catalog.json'))).toBe(false);
    expect(await exists(path.join(directory, 'catalog.json.lock'))).toBe(false);
  });

  it('places audio files in audio', async () => {
    const root = await temporaryDirectory();
    const directory = path.join(root, 'library');
    const asset = await writeOriginal(root, registration({ kind: 'audio' }));
    const library = createAssetLibrary({
      directory: () => directory,
      registrations: { get: () => asset },
    });
    expect(await library.addAsset(asset.id)).toEqual({ ok: true });
    expect(await exists(path.join(directory, 'audio', `joylib-${asset.sha256}`))).toBe(true);
  });

  it('leaves an invalid catalog byte-identical when refusing to update it', async () => {
    const root = await temporaryDirectory();
    const directory = path.join(root, 'library');
    const asset = await writeOriginal(root, registration());
    const invalidCatalog = Buffer.from('{broken catalog');
    await mkdir(directory, { recursive: true });
    await writeFile(path.join(directory, 'catalog.json'), invalidCatalog);
    const library = createAssetLibrary({
      directory: () => directory,
      registrations: { get: () => asset },
    });
    expect((await library.addAsset(asset.id)).ok).toBe(false);
    expect(await readFile(path.join(directory, 'catalog.json'))).toEqual(invalidCatalog);
    expect(await exists(path.join(directory, 'catalog.json.joy-media-backup'))).toBe(false);
    expect(await exists(path.join(directory, `images/joylib-${asset.sha256}`))).toBe(true);
  });

  it('times out on a fresh lock and removes its own lock file', async () => {
    const root = await temporaryDirectory();
    const directory = path.join(root, 'library');
    const asset = await writeOriginal(root, registration());
    await mkdir(directory, { recursive: true });
    await writeFile(path.join(directory, 'catalog.json.lock'), 'held');
    const library = createAssetLibrary({
      directory: () => directory,
      registrations: { get: () => asset },
      lockWaitMs: 20,
    });
    const result = await library.addAsset(asset.id);
    expect(result).toEqual({
      ok: false,
      error: 'The asset library is busy. Try the import again.',
    });
    expect(await exists(path.join(directory, 'catalog.json'))).toBe(false);
    expect(await exists(path.join(directory, 'catalog.json.lock'))).toBe(true);
  });

  it('copies the original before taking the lock', async () => {
    const root = await temporaryDirectory();
    const directory = path.join(root, 'library');
    const asset = await writeOriginal(root, registration());
    await mkdir(directory, { recursive: true });
    await writeFile(path.join(directory, 'catalog.json.lock'), 'held');
    const library = createAssetLibrary({
      directory: () => directory,
      registrations: { get: () => asset },
      lockWaitMs: 20,
    });
    const id = `joylib-${asset.sha256}`;
    const targetPath = path.join(directory, 'images', id);

    expect(await library.addAsset(asset.id)).toEqual({
      ok: false,
      error: 'The asset library is busy. Try the import again.',
    });
    expect(await exists(targetPath)).toBe(true);
    expect(await exists(path.join(directory, 'catalog.json'))).toBe(false);
  });

  it('keeps the media file that is already stored when the same content is added again', async () => {
    const root = await temporaryDirectory();
    const directory = path.join(root, 'library');
    const asset = await writeOriginal(root, registration());
    const library = createAssetLibrary({
      directory: () => directory,
      registrations: { get: () => asset },
    });
    expect(await library.addAsset(asset.id)).toEqual({ ok: true });

    const targetPath = path.join(directory, 'images', `joylib-${asset.sha256}`);
    await writeFile(targetPath, 'the bytes that are already stored');

    expect(await library.addAsset(asset.id)).toEqual({ ok: true });
    expect(await readFile(targetPath, 'utf8')).toBe('the bytes that are already stored');
    expect(
      JSON.parse(await readFile(path.join(directory, 'catalog.json'), 'utf8')).assets,
    ).toHaveLength(1);
  });

  it('leaves a partial lock token after a write failure until it is stale', async () => {
    const root = await temporaryDirectory();
    const directory = path.join(root, 'library');
    const asset = await writeOriginal(root, registration());
    let failTokenWrite = true;
    const library = createAssetLibrary({
      directory: () => directory,
      registrations: { get: () => asset },
      lockWaitMs: 100,
      writeOwnerToken: async (handle, token) => {
        if (failTokenWrite) {
          failTokenWrite = false;
          await handle.writeFile(token.slice(0, 5));
          throw new Error('token write failed');
        }
        await handle.writeFile(token);
      },
    });
    const lockPath = path.join(directory, 'catalog.json.lock');

    expect(await library.addAsset(asset.id)).toEqual({
      ok: false,
      error: 'The asset library could not be updated: token write failed',
    });
    expect(await exists(lockPath)).toBe(true);
    const staleTime = new Date(Date.now() - 61_000);
    await utimes(lockPath, staleTime, staleTime);
    expect(await library.addAsset(asset.id)).toEqual({ ok: true });
  });

  it('removes a stale lock and completes the add', async () => {
    const root = await temporaryDirectory();
    const directory = path.join(root, 'library');
    const asset = await writeOriginal(root, registration());
    await mkdir(directory, { recursive: true });
    const lockPath = path.join(directory, 'catalog.json.lock');
    await writeFile(lockPath, 'stale');
    const staleTime = new Date(Date.now() - 61_000);
    await utimes(lockPath, staleTime, staleTime);
    const library = createAssetLibrary({
      directory: () => directory,
      registrations: { get: () => asset },
    });
    expect(await library.addAsset(asset.id)).toEqual({ ok: true });
    expect(await exists(lockPath)).toBe(false);
    expect(await stat(path.join(directory, 'catalog.json'))).toBeDefined();
  });

  it('waits for a stale-aged live owner and merges its completed catalog update', async () => {
    const root = await temporaryDirectory();
    const directory = path.join(root, 'library');
    const asset = await writeOriginal(root, registration());
    await mkdir(directory, { recursive: true });
    const lockPath = path.join(directory, 'catalog.json.lock');
    const catalogPath = path.join(directory, 'catalog.json');
    const ownerToken =
      `joy-media-catalog-lock-v1:${process.pid}:` + '4e1d2ea0-83f6-48d9-94b1-b80f68cdb422';
    await writeFile(lockPath, ownerToken);
    const staleTime = new Date(Date.now() - 61_000);
    await utimes(lockPath, staleTime, staleTime);
    const library = createAssetLibrary({
      directory: () => directory,
      registrations: { get: () => asset },
      lockWaitMs: 1_000,
    });

    const addResult = library.addAsset(asset.id);
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 30));
    expect(await readFile(lockPath, 'utf8')).toBe(ownerToken);

    const ownerEntry = { id: 'owner-completed-write', kind: 'audio' };
    await writeFile(catalogPath, JSON.stringify({ version: 1, assets: [ownerEntry] }));
    await unlink(lockPath);
    expect(await addResult).toEqual({ ok: true });
    const catalog = JSON.parse(await readFile(catalogPath, 'utf8')) as {
      readonly assets: readonly { readonly id: string }[];
    };
    expect(catalog.assets.map((entry) => entry.id)).toEqual([
      ownerEntry.id,
      `joylib-${asset.sha256}`,
    ]);
  });

  it('preserves a different owner token if the lock changes during the add', async () => {
    const root = await temporaryDirectory();
    const directory = path.join(root, 'library');
    const asset = await writeOriginal(root, registration());
    const lockPath = path.join(directory, 'catalog.json.lock');
    await mkdir(directory, { recursive: true });
    const takeoverAsset = {
      ...asset,
      get displayName() {
        writeFileSync(lockPath, 'another-owner-token');
        return asset.displayName;
      },
    };
    const library = createAssetLibrary({
      directory: () => directory,
      registrations: { get: () => takeoverAsset },
    });

    expect(await library.addAsset(asset.id)).toEqual({ ok: true });
    expect(await readFile(lockPath, 'utf8')).toBe('another-owner-token');
  });

  it('keeps success when the catalog is written but lock cleanup fails', async () => {
    const root = await temporaryDirectory();
    const directory = path.join(root, 'library');
    const asset = await writeOriginal(root, registration());
    const lockPath = path.join(directory, 'catalog.json.lock');
    let replacedLock = false;
    const takeoverAsset = {
      ...asset,
      get displayName() {
        if (!replacedLock) {
          unlinkSync(lockPath);
          mkdirSync(lockPath);
          replacedLock = true;
        }
        return asset.displayName;
      },
    };
    const library = createAssetLibrary({
      directory: () => directory,
      registrations: { get: () => takeoverAsset },
    });

    expect(await library.addAsset(asset.id)).toEqual({ ok: true });
    expect(await exists(path.join(directory, 'catalog.json'))).toBe(true);
    expect((await stat(lockPath)).isDirectory()).toBe(true);
  });

  it('returns prefixed errors when registration or directory lookup throws', async () => {
    const root = await temporaryDirectory();
    const asset = await writeOriginal(root, registration());
    const throwingRegistration = createAssetLibrary({
      directory: () => root,
      registrations: {
        get: () => {
          throw new Error('registration failed');
        },
      },
    });
    const throwingDirectory = createAssetLibrary({
      directory: () => {
        throw new Error('directory failed');
      },
      registrations: { get: () => asset },
    });

    expect(await throwingRegistration.addAsset(asset.id)).toEqual({
      ok: false,
      error: 'The asset library could not be updated: registration failed',
    });
    expect(await throwingDirectory.addAsset(asset.id)).toEqual({
      ok: false,
      error: 'The asset library could not be updated: directory failed',
    });
  });

  it('fails when an existing catalog has no assets array', async () => {
    const root = await temporaryDirectory();
    const directory = path.join(root, 'library');
    const asset = await writeOriginal(root, registration());
    await mkdir(directory, { recursive: true });
    const invalidCatalog = '{"version":1}';
    await writeFile(path.join(directory, 'catalog.json'), invalidCatalog);
    const library = createAssetLibrary({
      directory: () => directory,
      registrations: { get: () => asset },
    });
    expect((await library.addAsset(asset.id)).ok).toBe(false);
    expect(await readFile(path.join(directory, 'catalog.json'), 'utf8')).toBe(invalidCatalog);
  });
});

describe('multi-root catalog witnesses and verified originals', () => {
  it('issues independent witnesses only while each configured root remains authorized', async () => {
    const parent = await temporaryDirectory();
    const first = path.join(parent, 'first');
    const second = path.join(parent, 'second');
    await mkdir(first);
    await mkdir(second);
    const roots = [first, second];
    const witnesses = createAssetLibraryCatalogWitnesses(() => roots);
    const firstToken = await witnesses.finishRead(await witnesses.beginRead(first));
    const secondToken = await witnesses.finishRead(await witnesses.beginRead(second));

    expect(witnesses.resolve(firstToken)?.directory).toBe(first);
    expect(witnesses.resolve(secondToken)?.directory).toBe(second);
    roots.splice(1, 1);
    expect(witnesses.resolve(firstToken)?.isValid?.()).toBe(true);
    expect(witnesses.resolve(secondToken)?.isValid?.()).toBe(false);
    await expect(witnesses.beginRead(second)).rejects.toThrow(/changed/i);
  });

  it('reads a bounded original only when the catalog, root witness, size, and digest match', async () => {
    const parent = await temporaryDirectory();
    const directory = path.join(parent, 'library');
    const imageDirectory = path.join(directory, 'images');
    const bytes = Buffer.from('verified library original');
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    const id = `joylib-${sha256}`;
    await mkdir(imageDirectory, { recursive: true });
    await writeFile(
      path.join(directory, 'catalog.json'),
      JSON.stringify({
        version: 1,
        assets: [
          {
            id,
            kind: 'image',
            sha256,
            bytes: bytes.byteLength,
            displayName: 'cover.png',
            descriptor: { mimeType: 'image/png' },
          },
        ],
      }),
    );
    await writeFile(path.join(imageDirectory, id), bytes);
    const witnesses = createAssetLibraryCatalogWitnesses(() => [directory]);
    const token = await witnesses.finishRead(await witnesses.beginRead(directory));
    const binding = witnesses.resolve(token)!;

    await expect(readVerifiedAssetLibraryOriginal(binding, id)).resolves.toMatchObject({
      data: new Uint8Array(bytes),
      sha256,
      kind: 'image',
      mimeType: 'image/png',
      displayName: 'cover.png',
    });
    await writeFile(path.join(imageDirectory, id), Buffer.from('modified original bytes'));
    await expect(readVerifiedAssetLibraryOriginal(binding, id)).rejects.toThrow(/changed/i);
  });

  it('resolves nested catalog relativePath originals (such as pack SVGs) while rejecting traversal and symlink escapes', async () => {
    const parent = await temporaryDirectory();
    const directory = path.join(parent, 'library');
    const relativePath =
      '2d/icons/game-icons-svg/svg-white-transparent/icons/ffffff/transparent/1x1/delapouite/abacus.svg';
    const svgPath = path.join(directory, ...relativePath.split('/'));
    const bytes = Buffer.from(
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512"><path d="M0 0h512v512H0z"/></svg>',
    );
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    const id = `joylib-${sha256}`;
    const displayName = 'Abacus — Game-Icons Vector Icon SVG (by Delapouite)';
    await mkdir(path.dirname(svgPath), { recursive: true });
    await writeFile(svgPath, bytes);

    const outsidePath = path.join(parent, 'outside.svg');
    await writeFile(outsidePath, bytes);
    const traversalSha = createHash('sha256').update(Buffer.from('<svg/>')).digest('hex');
    const traversalId = `joylib-${traversalSha}`;
    const absoluteId = `joylib-${'b'.repeat(64)}`;
    const symlinkId = `joylib-${'c'.repeat(64)}`;
    const symlinkDir = path.join(directory, '2d', 'linked-dir');
    let symlinkCreated = false;
    try {
      await symlink(parent, symlinkDir, process.platform === 'win32' ? 'junction' : 'dir');
      symlinkCreated = true;
    } catch {
      symlinkCreated = false;
    }

    await writeFile(
      path.join(directory, 'catalog.json'),
      JSON.stringify({
        version: 1,
        assets: [
          {
            id,
            kind: 'image',
            sha256,
            bytes: bytes.byteLength,
            displayName,
            relativePath,
            descriptor: { mimeType: 'image/svg+xml', width: 512, height: 512 },
          },
          {
            id: traversalId,
            kind: 'image',
            sha256: traversalSha,
            bytes: 6,
            displayName: 'escape.svg',
            relativePath: '../outside.svg',
            descriptor: { mimeType: 'image/svg+xml' },
          },
          {
            id: absoluteId,
            kind: 'image',
            sha256: 'b'.repeat(64),
            bytes: bytes.byteLength,
            displayName: 'absolute.svg',
            relativePath: outsidePath,
            descriptor: { mimeType: 'image/svg+xml' },
          },
          {
            id: symlinkId,
            kind: 'image',
            sha256: 'c'.repeat(64),
            bytes: bytes.byteLength,
            displayName: 'symlink.svg',
            relativePath: '2d/linked-dir/outside.svg',
            descriptor: { mimeType: 'image/svg+xml' },
          },
        ],
      }),
    );

    const witnesses = createAssetLibraryCatalogWitnesses(() => [directory]);
    const token = await witnesses.finishRead(await witnesses.beginRead(directory));
    const binding = witnesses.resolve(token)!;

    await expect(readVerifiedAssetLibraryOriginal(binding, id)).resolves.toMatchObject({
      data: new Uint8Array(bytes),
      sha256,
      kind: 'image',
      mimeType: 'image/svg+xml',
      displayName,
    });

    const folderSource = await resolveLibraryFolderSource(binding, id);
    expect(folderSource).toMatchObject({
      id,
      sha256,
      bytes: bytes.byteLength,
      kind: 'image',
      mimeType: 'image/svg+xml',
      displayName,
    });
    expect(await folderSource.valid()).toBe(true);

    // Traversal, absolute path, and symlinked ancestor directory must all stay rejected.
    await expect(readVerifiedAssetLibraryOriginal(binding, traversalId)).rejects.toThrow();
    await expect(resolveLibraryFolderSource(binding, traversalId)).rejects.toThrow();
    await expect(readVerifiedAssetLibraryOriginal(binding, absoluteId)).rejects.toThrow();
    await expect(resolveLibraryFolderSource(binding, absoluteId)).rejects.toThrow();
    if (symlinkCreated) {
      await expect(readVerifiedAssetLibraryOriginal(binding, symlinkId)).rejects.toThrow();
      await expect(resolveLibraryFolderSource(binding, symlinkId)).rejects.toThrow();
    }

    // Mutating the underlying SVG invalidates both the existing folder source and future reads.
    await writeFile(svgPath, Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"></svg>'));
    expect(await folderSource.valid()).toBe(false);
    await expect(readVerifiedAssetLibraryOriginal(binding, id)).rejects.toThrow(/changed/i);
  });
});
