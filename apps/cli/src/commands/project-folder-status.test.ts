import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createEmptyEditorProject, emptyLookInstancesDocument } from '@joy-media/project-schema';
import {
  createProjectFolder,
  SqliteProjectHeadStore,
  withProjectFolderOperation,
} from '@joy-media/project-persistence/desktop';
import { runCli } from '../cli.js';
import { createDefaultProject, saveProject } from '../utils/project-loader.js';
import * as folderRoutes from '../utils/project-folder-route.js';

const roots: string[] = [];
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
        files.push({
          path: relative(root, path),
          sha256: createHash('sha256').update(readFileSync(path)).digest('hex'),
        });
    }
  }
  visit(root);
  return files.sort((a, b) => a.path.localeCompare(b.path));
}

async function fixture() {
  const parent = mkdtempSync(join(tmpdir(), 'joy-cli-folder-status-'));
  roots.push(parent);
  const id = 'portable-status-fixture';
  const opened = await createProjectFolder(parent, 'نمونه', id);
  if (!opened.ok) throw new Error(opened.message);
  const handle = opened.value;
  const { timeline, visual } = createEmptyEditorProject({
    projectId: id,
    title: 'نمونه',
    now: '2026-01-01T00:00:00.000Z',
    width: 640,
    height: 360,
    fps: 30,
  });
  let revision: string;
  try {
    const saved = await withProjectFolderOperation(handle, id, true, (db) => {
      const store = new SqliteProjectHeadStore({ database: db });
      try {
        return store.commit({
          projectId: id,
          requestKey: 'seed-status',
          expectedRevision: null,
          policyDigest: 'fixture',
          operationDigest: 'fixture',
          bundle: { timeline, visual, lookInstances: emptyLookInstancesDocument(id) },
        });
      } finally {
        store.close();
      }
    });
    if (!saved.ok) throw new Error(saved.message);
    revision = saved.value.resultingRevision;
  } finally {
    await handle.close();
  }
  return { parent, id, revision, folder: handle.root, profile: join(parent, 'absent.sqlite') };
}

async function runJson(args: string[]) {
  const output: string[] = [];
  const spy = vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
    output.push(String(chunk));
    return true;
  });
  try {
    const code = await runCli([...args, '--format=json']);
    return { code, body: JSON.parse(output.join('')) };
  } finally {
    spy.mockRestore();
  }
}

async function status(args: string[]) {
  return runJson(['project', 'status', ...args]);
}

describe('explicit folder project lifecycle status', () => {
  it('reads the portable saved head and reports trash/restore supported and purge unsupported without provisioning a profile', async () => {
    const f = await fixture();
    const before = inventory(f.folder);
    const result = await status([f.id, '--project-folder', f.folder, '--sqlite-path', f.profile]);
    expect(result.code).toBe(0);
    expect(result.body).toMatchObject({
      ok: true,
      result: {
        kind: 'project-lifecycle-status',
        projectId: f.id,
        status: 'found',
        revision: f.revision,
        title: 'نمونه',
        lifecycleState: 'active',
        generation: 0,
        capabilities: { nativeTrashRestore: 'supported', nativePermanentPurge: 'unsupported' },
      },
    });
    const denied = await status([
      f.id,
      '--project-folder',
      f.folder,
      '--sqlite-path',
      f.profile,
      '--apply',
    ]);
    expect(denied.code).toBe(2);
    expect(denied.body).toMatchObject({ ok: false, error: { code: 'USAGE' } });
    expect(existsSync(f.profile)).toBe(false);
    expect(inventory(f.folder)).toEqual(before);
  });

  it('reports an empty folder as missing with trash/restore supported and purge unsupported and no catalog creation', async () => {
    const parent = mkdtempSync(join(tmpdir(), 'joy-cli-folder-status-'));
    roots.push(parent);
    const id = 'empty-portable-status';
    const created = await createProjectFolder(parent, 'Empty', id);
    if (!created.ok) throw new Error(created.message);
    const folder = created.value.root;
    await created.value.close();
    const profile = join(parent, 'absent.sqlite');
    const before = inventory(folder);
    const result = await status([id, '--project-folder', folder, '--sqlite-path', profile]);
    expect(result.code).toBe(0);
    expect(result.body).toMatchObject({
      ok: true,
      result: {
        projectId: id,
        status: 'missing',
        revision: null,
        capabilities: { nativeTrashRestore: 'supported', nativePermanentPurge: 'unsupported' },
      },
    });
    expect(existsSync(profile)).toBe(false);
    expect(inventory(folder)).toEqual(before);
  });

  it('preserves the legacy catalog fallback only when no explicit folder was selected', async () => {
    const parent = mkdtempSync(join(tmpdir(), 'joy-cli-folder-status-'));
    roots.push(parent);
    const id = 'catalog-legacy-status';
    const created = await createProjectFolder(parent, 'Empty folder', id);
    if (!created.ok) throw new Error(created.message);
    const handle = created.value;
    const folder = handle.root;
    await handle.close();
    const profile = join(parent, 'profile.sqlite');
    saveProject(
      { ...createDefaultProject('Legacy project'), id },
      { source: 'sqlite', path: profile, revision: 0 },
    );
    // Current admission refuses creating a mixed legacy/catalog identity. Model a
    // historical catalog lookup at the read-only selector boundary instead. Use
    // the real folder opener and real legacy profile, with no conflicting writes.
    const realSelect = folderRoutes.openSelectedFolder;
    const selector = vi
      .spyOn(folderRoutes, 'openSelectedFolder')
      .mockImplementation((catalogPath, projectId, explicitPath, mode) => {
        expect(catalogPath).toBe(profile);
        expect(projectId).toBe(id);
        expect(mode).toBe('read-only');
        return realSelect(catalogPath, projectId, explicitPath ?? folder, mode);
      });
    const before = inventory(folder);
    const profileBefore = readFileSync(profile);
    const catalogStatus = await status([id, '--sqlite-path', profile]);
    expect(catalogStatus.code).toBe(0);
    expect(catalogStatus.body).toMatchObject({
      ok: true,
      result: {
        projectId: id,
        status: 'legacy',
        revision: null,
        capabilities: {
          nativeTrashRestore: 'supported',
          nativePermanentPurge: 'desktop-host-only',
        },
      },
    });
    const explicitStatus = await status([id, '--project-folder', folder, '--sqlite-path', profile]);
    expect(explicitStatus.code).toBe(0);
    expect(explicitStatus.body).toMatchObject({
      ok: true,
      result: {
        projectId: id,
        status: 'missing',
        revision: null,
        capabilities: { nativeTrashRestore: 'supported', nativePermanentPurge: 'unsupported' },
      },
    });
    expect(selector).toHaveBeenNthCalledWith(1, profile, id, undefined, 'read-only');
    expect(selector).toHaveBeenNthCalledWith(2, profile, id, folder, 'read-only');
    expect(readFileSync(profile)).toEqual(profileBefore);
    expect(inventory(folder)).toEqual(before);
  });

  it('rejects an explicit foreign project ID without silently reporting a missing legacy project', async () => {
    const f = await fixture();
    const before = inventory(f.folder);
    const result = await status([
      'foreign-project',
      '--project-folder',
      f.folder,
      '--sqlite-path',
      f.profile,
    ]);
    expect(result.code).toBe(1);
    expect(result.body).toMatchObject({
      ok: false,
      error: { code: 'PROJECT_FOLDER_WRONG_PROJECT' },
    });
    expect(existsSync(f.profile)).toBe(false);
    expect(inventory(f.folder)).toEqual(before);
  });

  it('refuses an explicitly missing folder instead of falling back to a saved native head with the same ID', async () => {
    const f = await fixture();
    const store = new SqliteProjectHeadStore(f.profile);
    try {
      const { timeline, visual } = createEmptyEditorProject({
        projectId: f.id,
        title: 'Other native head',
        now: '2026-01-01T00:00:00.000Z',
        width: 640,
        height: 360,
        fps: 30,
      });
      store.commit({
        projectId: f.id,
        requestKey: 'seed-other',
        expectedRevision: null,
        policyDigest: 'fixture',
        operationDigest: 'fixture',
        bundle: { timeline, visual, lookInstances: emptyLookInstancesDocument(f.id) },
      });
    } finally {
      store.close();
    }
    const before = readFileSync(f.profile);
    const folderBefore = inventory(f.folder);
    const selected = await status([f.id, '--project-folder', f.folder, '--sqlite-path', f.profile]);
    expect(selected.code).toBe(0);
    expect(selected.body).toMatchObject({
      ok: true,
      result: { projectId: f.id, revision: f.revision, title: 'نمونه' },
    });
    const result = await status([
      f.id,
      '--project-folder',
      join(f.parent, 'absent.joyproj'),
      '--sqlite-path',
      f.profile,
    ]);
    expect(result.code).toBe(1);
    expect(result.body).toMatchObject({ ok: false, error: { code: 'PROJECT_FOLDER_MISSING' } });
    expect(readFileSync(f.profile)).toEqual(before);
    expect(inventory(f.folder)).toEqual(folderBefore);
  });

  it('trashes and restores explicit and catalog-registered folder projects while rejecting mismatched targets and preserving siblings', async () => {
    const f1 = await fixture();
    const root2 = mkdtempSync(join(tmpdir(), 'joy-cli-folder-trash-'));
    roots.push(root2);
    const profile = join(root2, 'profile.sqlite');

    const created1 = await runJson([
      'project',
      'create',
      'Folder One',
      '--projects-root',
      root2,
      '--sqlite-path',
      profile,
      '--idempotency-key',
      'trash-f1',
    ]);
    const created2 = await runJson([
      'project',
      'create',
      'Folder Two',
      '--projects-root',
      root2,
      '--sqlite-path',
      profile,
      '--idempotency-key',
      'trash-f2',
    ]);
    expect(created1.code).toBe(0);
    expect(created2.code).toBe(0);
    const id1 = created1.body.result.projectId as string;
    const rev1 = created1.body.result.revision as string;
    const id2 = created2.body.result.projectId as string;

    const approvalDenied = await runJson([
      'project',
      'trash',
      id1,
      '--expected-revision',
      rev1,
      '--expected-generation',
      '0',
      '--idempotency-key',
      'trash-no-apply',
      '--sqlite-path',
      profile,
    ]);
    expect(approvalDenied.code).toBe(1);
    expect(approvalDenied.body).toMatchObject({ ok: false, error: { code: 'APPROVAL_REQUIRED' } });

    const wrongExplicit = await runJson([
      'project',
      'trash',
      id2,
      '--project-folder',
      f1.folder,
      '--expected-revision',
      f1.revision,
      '--expected-generation',
      '0',
      '--idempotency-key',
      'trash-wrong',
      '--apply',
      '--sqlite-path',
      f1.profile,
    ]);
    expect(wrongExplicit.code).toBe(1);
    expect(wrongExplicit.body).toMatchObject({
      ok: false,
      error: { code: 'PROJECT_FOLDER_WRONG_PROJECT' },
    });

    const trashCatalog = await runJson([
      'project',
      'trash',
      id1,
      '--expected-revision',
      rev1,
      '--expected-generation',
      '0',
      '--idempotency-key',
      'trash-k1',
      '--apply',
      '--sqlite-path',
      profile,
    ]);
    expect(trashCatalog.code).toBe(0);
    expect(trashCatalog.body).toMatchObject({
      ok: true,
      result: { kind: 'project-trashed', projectId: id1, replayed: false },
    });

    const trashReplay = await runJson([
      'project',
      'trash',
      id1,
      '--expected-revision',
      rev1,
      '--expected-generation',
      '0',
      '--idempotency-key',
      'trash-k1',
      '--apply',
      '--sqlite-path',
      profile,
    ]);
    expect(trashReplay.code).toBe(0);
    expect(trashReplay.body).toMatchObject({
      ok: true,
      result: { kind: 'project-trashed', projectId: id1, replayed: true },
    });

    const statusTrashed = await status([id1, '--sqlite-path', profile]);
    expect(statusTrashed.code).toBe(0);
    expect(statusTrashed.body).toMatchObject({
      ok: true,
      result: { projectId: id1, status: 'trashed', lifecycleState: 'trashed', generation: 1 },
    });

    const openWhileTrashed = await runJson(['project', 'open', id1, '--sqlite-path', profile]);
    expect(openWhileTrashed.code).toBe(1);
    expect(openWhileTrashed.body).toMatchObject({ ok: false, error: { code: 'PROJECT_TRASHED' } });

    const siblingStatus = await status([id2, '--sqlite-path', profile]);
    expect(siblingStatus.code).toBe(0);
    expect(siblingStatus.body).toMatchObject({
      ok: true,
      result: { projectId: id2, status: 'found', lifecycleState: 'active', generation: 0 },
    });

    const restoreCatalog = await runJson([
      'project',
      'restore',
      id1,
      '--expected-revision',
      rev1,
      '--expected-generation',
      '1',
      '--idempotency-key',
      'restore-k1',
      '--apply',
      '--sqlite-path',
      profile,
    ]);
    expect(restoreCatalog.code).toBe(0);
    expect(restoreCatalog.body).toMatchObject({
      ok: true,
      result: { kind: 'project-restored', projectId: id1, replayed: false },
    });

    const openRestored = await runJson(['project', 'open', id1, '--sqlite-path', profile]);
    expect(openRestored.code).toBe(0);
    expect(openRestored.body).toMatchObject({
      ok: true,
      result: { kind: 'project-head', projectId: id1, revision: rev1 },
    });

    const explicitTrash = await runJson([
      'project',
      'trash',
      f1.id,
      '--project-folder',
      f1.folder,
      '--expected-revision',
      f1.revision,
      '--expected-generation',
      '0',
      '--idempotency-key',
      'explicit-trash-1',
      '--apply',
      '--sqlite-path',
      f1.profile,
    ]);
    expect(explicitTrash.code).toBe(0);
    expect(explicitTrash.body).toMatchObject({
      ok: true,
      result: { kind: 'project-trashed', projectId: f1.id, replayed: false },
    });
    expect(existsSync(f1.profile)).toBe(false);

    const explicitRestore = await runJson([
      'project',
      'restore',
      f1.id,
      '--project-folder',
      f1.folder,
      '--expected-revision',
      f1.revision,
      '--expected-generation',
      '1',
      '--idempotency-key',
      'explicit-restore-1',
      '--apply',
      '--sqlite-path',
      f1.profile,
    ]);
    expect(explicitRestore.code).toBe(0);
    expect(explicitRestore.body).toMatchObject({
      ok: true,
      result: { kind: 'project-restored', projectId: f1.id, replayed: false },
    });
    expect(existsSync(f1.profile)).toBe(false);
  });
});
