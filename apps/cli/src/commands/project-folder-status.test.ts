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

async function status(args: string[]) {
  const output: string[] = [];
  const spy = vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
    output.push(String(chunk));
    return true;
  });
  try {
    const code = await runCli(['project', 'status', ...args, '--format=json']);
    return { code, body: JSON.parse(output.join('')) };
  } finally {
    spy.mockRestore();
  }
}

describe('explicit folder project lifecycle status', () => {
  it('reads the portable saved head and reports unsupported whole-folder mutations without provisioning a profile', async () => {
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
        capabilities: { nativeTrashRestore: 'unsupported', nativePermanentPurge: 'unsupported' },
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

  it('reports an empty folder as missing with unsupported mutation capabilities and no catalog creation', async () => {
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
        capabilities: { nativeTrashRestore: 'unsupported', nativePermanentPurge: 'unsupported' },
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
        capabilities: { nativeTrashRestore: 'unsupported', nativePermanentPurge: 'unsupported' },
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
});
