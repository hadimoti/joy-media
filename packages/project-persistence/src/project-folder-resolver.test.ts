import { createHash } from 'node:crypto';
import {
  cpSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
  existsSync,
  readFileSync,
  renameSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createProjectFolder, openProjectFolder } from './project-folder-store.js';
import {
  importProjectFolderAsset,
  materializeProjectFolderAsset,
} from './project-folder-resolver.js';

const dirs: string[] = [];
function fixture(): string {
  const path = mkdtempSync(join(tmpdir(), 'joy-folder-'));
  dirs.push(path);
  return path;
}
afterEach(() => {
  for (const path of dirs.splice(0)) rmSync(path, { recursive: true, force: true });
});

describe('project folder media', () => {
  it.each(['empty', 'unrelated', 'substitution'])(
    'cleans failed copy registration without deleting unowned contents (%s)',
    async (mode) => {
      const root = fixture();
      const path = join(root, 'asset.bin');
      writeFileSync(path, 'bytes');
      const project = await createProjectFolder(root, 'Test', 'p');
      if (!project.ok) throw Error(project.message);
      try {
        const imported = await importProjectFolderAsset(project.value, {
          id: 'a',
          kind: 'video',
          displayName: 'x',
          path,
        });
        if (!imported.ok) throw Error(imported.message);
        let copy = '';
        const result = await materializeProjectFolderAsset(
          project.value,
          { id: 'a' },
          root,
          undefined,
          {
            onCopyCreated(target) {
              copy = target;
              if (mode === 'unrelated')
                writeFileSync(join(dirname(target), 'sentinel'), 'unrelated');
              if (mode === 'substitution') {
                renameSync(target, join(root, 'moved-empty-file'));
                writeFileSync(target, '');
              }
              throw Error('simulated registration failure');
            },
          },
        );
        expect(result).toMatchObject({ ok: false, code: 'io' });
        expect(copy).not.toBe('');
        expect(existsSync(copy)).toBe(mode === 'substitution');
        if (mode === 'empty') expect(existsSync(dirname(copy))).toBe(false);
        if (mode === 'unrelated')
          expect(readFileSync(join(dirname(copy), 'sentinel'), 'utf8')).toBe('unrelated');
        if (mode === 'substitution') expect(existsSync(join(root, 'moved-empty-file'))).toBe(true);
      } finally {
        await project.value.close();
      }
    },
  );
  it('resolves from folder alone and detects equal-sized changed bytes', async () => {
    const parent = fixture();
    const source = join(parent, 'منبع.bin');
    writeFileSync(source, 'abcd');
    const project = await createProjectFolder(parent, 'رسانه', 'p');
    expect(project.ok).toBe(true);
    if (!project.ok) return;
    const imported = await importProjectFolderAsset(project.value, {
      id: 'a',
      kind: 'video',
      displayName: 'منبع',
      path: source,
    });
    expect(imported.ok).toBe(true);
    if (!imported.ok) return;
    expect(imported.value.sha256).toBe(createHash('sha256').update('abcd').digest('hex'));
    rmSync(source);
    const found = await materializeProjectFolderAsset(
      project.value,
      { id: 'a', sha256: imported.value.sha256 },
      parent,
    );
    expect(found.ok).toBe(true);
    if (!found.ok) return;
    await found.value.dispose();
    writeFileSync(join(project.value.root, imported.value.relativePath), 'wxyz');
    expect(await materializeProjectFolderAsset(project.value, { id: 'a' }, parent)).toMatchObject({
      ok: false,
      code: 'changed',
    });
    await project.value.close();
  });

  it('reopens an isolated copied project after deleting its cache and source', async () => {
    const parent = fixture();
    const source = join(parent, 'source.bin');
    writeFileSync(source, 'portable');
    const created = await createProjectFolder(parent, '移動', 'p');
    if (!created.ok) throw new Error(created.message);
    const imported = await importProjectFolderAsset(created.value, {
      id: 'a',
      kind: 'video',
      displayName: '素材',
      path: source,
    });
    if (!imported.ok) throw new Error(imported.message);
    const original = created.value.root;
    await created.value.close();
    const destination = join(parent, 'copy.joyproj');
    cpSync(original, destination, { recursive: true });
    rmSync(join(destination, 'cache'), { recursive: true });
    rmSync(original, { recursive: true });
    rmSync(source);
    const opened = await openProjectFolder(destination, 'p', 'write');
    if (!opened.ok) throw new Error(opened.message);
    const result = await materializeProjectFolderAsset(
      opened.value,
      { id: 'a', sha256: imported.value.sha256 },
      parent,
    );
    expect(result).toMatchObject({ ok: true, value: { asset: { sha256: imported.value.sha256 } } });
    if (result.ok) await result.value.dispose();
    await opened.value.close();
  });

  it('drains verified media consumers before releasing the writer', async () => {
    const parent = fixture();
    const path = join(parent, 'source');
    writeFileSync(path, 'bytes');
    const created = await createProjectFolder(parent, 'drain', 'p');
    if (!created.ok) throw new Error(created.message);
    const imported = await importProjectFolderAsset(created.value, {
      id: 'a',
      kind: 'video',
      displayName: 'x',
      path,
    });
    if (!imported.ok) throw new Error(imported.message);
    const materialized = await materializeProjectFolderAsset(created.value, { id: 'a' }, parent);
    if (!materialized.ok) throw new Error(materialized.message);
    let closed = false;
    const closing = created.value.close().then(() => {
      closed = true;
    });
    await Promise.resolve();
    expect(closed).toBe(false);
    expect(await openProjectFolder(created.value.root, 'p', 'write')).toMatchObject({
      ok: false,
      code: 'busy',
    });
    await materialized.value.dispose();
    await closing;
    expect(closed).toBe(true);
    const reopened = await openProjectFolder(created.value.root, 'p', 'write');
    if (!reopened.ok) throw new Error(reopened.message);
    await reopened.value.close();
  });

  it('refuses a foreign ID, mismatched source and writes to read-only handles', async () => {
    const parent = fixture();
    const path = join(parent, 'source');
    writeFileSync(path, 'bytes');
    const created = await createProjectFolder(parent, 'Project', 'p');
    if (!created.ok) throw new Error(created.message);
    expect(
      await importProjectFolderAsset(created.value, {
        id: 'a',
        kind: 'video',
        displayName: 'x',
        path,
        expectedSha256: '0'.repeat(64),
      }),
    ).toMatchObject({ ok: false, code: 'changed' });
    expect(
      await materializeProjectFolderAsset(created.value, { id: 'foreign' }, parent),
    ).toMatchObject({ ok: false, code: 'missing' });
    const root = created.value.root;
    await created.value.close();
    const read = await openProjectFolder(root, 'p', 'read-only');
    if (!read.ok) throw new Error(read.message);
    expect(
      await importProjectFolderAsset(read.value, {
        id: 'a',
        kind: 'video',
        displayName: 'x',
        path,
      }),
    ).toMatchObject({ ok: false, code: 'read-only' });
    await read.value.close();
  });
});
