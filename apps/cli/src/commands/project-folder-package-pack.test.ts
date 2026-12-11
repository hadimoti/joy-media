import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createEmptyEditorProject, emptyLookInstancesDocument } from '@joy-media/project-schema';
import { parseProjectPackage } from '@joy-media/project-persistence';
import {
  captureProjectFolderBinding,
  createProjectFolder,
  importProjectFolderAsset,
  SqliteProjectFolderCatalog,
  SqliteProjectHeadStore,
  withProjectFolderOperation,
} from '@joy-media/project-persistence/desktop';
import { runCli } from '../cli.js';

const roots: string[] = [];
const digest = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
afterEach(() => {
  vi.restoreAllMocks();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function inventory(root: string) {
  const files: { path: string; sha256: string }[] = [];
  function visit(dir: string) {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) visit(path);
      else if (entry.isFile())
        files.push({ path: relative(root, path), sha256: digest(readFileSync(path)) });
    }
  }
  visit(root);
  return files.sort((a, b) => a.path.localeCompare(b.path));
}

async function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'joy-cli-folder-package-test-'));
  roots.push(root);
  const id = 'folder-package-fixture';
  const source = join(root, 'disposable-source.wav');
  const bytes = Buffer.from('owned portable audio fixture');
  writeFileSync(source, bytes);
  const opened = await createProjectFolder(root, 'Portable folder package', id);
  if (!opened.ok) throw new Error(opened.message);
  const folder = opened.value;
  let revision: string;
  let binding;
  const owned = {
    id: 'owned-audio',
    kind: 'audio' as const,
    displayName: 'sample.wav',
    sha256: digest(bytes),
    bytes: bytes.length,
  };
  const missing = {
    id: 'offline-audio',
    kind: 'audio' as const,
    displayName: 'offline.wav',
    sha256: digest(Buffer.from('unavailable original')),
    bytes: 20,
  };
  const { timeline, visual } = createEmptyEditorProject({
    projectId: id,
    title: 'Portable folder package',
    now: '2026-01-01T00:00:00.000Z',
    width: 640,
    height: 360,
    fps: 30,
  });
  const bundle = {
    timeline,
    visual: { ...visual, assets: { [owned.id]: owned, [missing.id]: missing } },
    lookInstances: emptyLookInstancesDocument(id),
  };
  try {
    const imported = await importProjectFolderAsset(folder, {
      id: owned.id,
      kind: owned.kind,
      displayName: owned.displayName,
      path: source,
      expectedSha256: owned.sha256,
      expectedBytes: owned.bytes,
    });
    expect(imported.ok).toBe(true);
    const saved = await withProjectFolderOperation(folder, id, true, (db) => {
      const store = new SqliteProjectHeadStore({ database: db });
      try {
        return store.commit({
          projectId: id,
          requestKey: 'seed-package',
          expectedRevision: null,
          policyDigest: 'fixture',
          operationDigest: 'fixture',
          bundle,
        });
      } finally {
        store.close();
      }
    });
    if (!saved.ok) throw new Error(saved.message);
    revision = saved.value.resultingRevision;
    const captured = captureProjectFolderBinding(folder);
    if (!captured.ok) throw new Error(captured.message);
    binding = captured.value;
  } finally {
    await folder.close();
  }
  rmSync(source);
  const database = join(root, 'profile.sqlite3');
  return {
    root,
    id,
    database,
    folder: folder.root,
    revision,
    binding,
    bundle,
    owned,
    missing,
    bytes,
  };
}

describe('folder project editable package pack', () => {
  it('packs verified owned bytes from an explicit closed folder and does not provision the profile', async () => {
    const f = await fixture();
    const before = inventory(f.folder);
    const output = join(f.root, 'portable.joyproject.json');
    const stdout = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
    expect(
      await runCli([
        'project',
        'package',
        'pack',
        f.id,
        '--project-folder',
        f.folder,
        '--sqlite-path',
        f.database,
        '--expected-revision',
        f.revision,
        '--output',
        output,
        '--json',
      ]),
    ).toBe(0);
    expect(JSON.parse(String(stdout.mock.calls.at(-1)?.[0]))).toMatchObject({
      ok: true,
      result: {
        kind: 'project-package-created',
        projectId: f.id,
        revision: f.revision,
        warnings: [{ code: 'PROJECT_PACKAGE_MEDIA_MISSING', assetId: f.missing.id }],
        warningsOmitted: 0,
      },
    });
    const pkg = parseProjectPackage(JSON.parse(readFileSync(output, 'utf8')));
    expect(pkg.documents).toEqual(f.bundle);
    expect(pkg.media).toEqual([
      { asset: f.owned, status: 'embedded', dataBase64: f.bytes.toString('base64') },
      { asset: f.missing, status: 'missing', missingReason: 'unavailable' },
    ]);
    expect(inventory(f.folder)).toEqual(before);
    expect(existsSync(f.database)).toBe(false);
  });

  it('uses the registered folder scope and keeps its catalog unchanged', async () => {
    const f = await fixture();
    const catalog = new SqliteProjectFolderCatalog(f.database);
    try {
      expect(catalog.register({ projectId: f.id, root: f.folder, binding: f.binding }).kind).toBe(
        'registered',
      );
    } finally {
      catalog.close();
    }
    const before = inventory(f.folder);
    const profileBefore = digest(readFileSync(f.database));
    const output = join(f.root, 'catalog.joyproject.json');
    const stdout = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
    expect(
      await runCli([
        'project',
        'package',
        'pack',
        f.id,
        '--sqlite-path',
        f.database,
        '--output',
        output,
        '--json',
      ]),
    ).toBe(0);
    expect(JSON.parse(String(stdout.mock.calls.at(-1)?.[0]))).toMatchObject({
      kind: 'project-package-created',
      revision: f.revision,
    });
    expect(parseProjectPackage(JSON.parse(readFileSync(output, 'utf8'))).media[0]).toMatchObject({
      status: 'embedded',
      dataBase64: f.bytes.toString('base64'),
    });
    expect(inventory(f.folder)).toEqual(before);
    expect(digest(readFileSync(f.database))).toBe(profileBefore);
  });

  it('refuses a stale revision, mismatched project and destination inside the source folder', async () => {
    const f = await fixture();
    const before = inventory(f.folder);
    const output = join(f.root, 'refused.joyproject.json');
    const stdout = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
    vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    const base = [
      'project',
      'package',
      'pack',
      f.id,
      '--project-folder',
      f.folder,
      '--sqlite-path',
      f.database,
      '--output',
      output,
      '--json',
    ];
    expect(await runCli([...base, '--expected-revision', 'stale-revision'])).toBe(1);
    expect(JSON.parse(String(stdout.mock.calls.at(-1)?.[0]))).toMatchObject({
      ok: false,
      error: { code: 'PROJECT_PACKAGE_STALE' },
    });
    expect(await runCli(base.map((x, i) => (i === 3 ? 'different-id' : x)))).toBe(1);
    expect(JSON.parse(String(stdout.mock.calls.at(-1)?.[0]))).toMatchObject({
      code: 'PROJECT_FOLDER_WRONG_PROJECT',
    });
    const internal = join(f.folder, 'internal.joyproject.json');
    expect(await runCli(base.map((x) => (x === output ? internal : x)))).toBe(1);
    expect(JSON.parse(String(stdout.mock.calls.at(-1)?.[0]))).toMatchObject({
      code: 'PROJECT_PACKAGE_OUTPUT_INVALID',
    });
    expect(existsSync(output)).toBe(false);
    expect(existsSync(internal)).toBe(false);
    expect(existsSync(f.database)).toBe(false);
    expect(inventory(f.folder)).toEqual(before);
  });
});
