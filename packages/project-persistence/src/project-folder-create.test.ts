import { createHash } from 'node:crypto';
import {
  cpSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { createLegacyAnimationFixture, emptySpikeProject } from '@joy-media/test-fixtures';
import {
  createFolderProject,
  finishFolderCreation,
  type CreateFolderProjectOptions,
  type CreateFolderProjectResult,
} from './project-folder-create.js';
import { SqliteProjectFolderCatalog } from './project-folder-catalog.js';
import {
  createProjectFolder,
  openProjectFolder,
  projectFolderName,
  withProjectFolderOperation,
} from './project-folder-store.js';
import { SqliteProjectHeadStore } from './project-head-store.js';

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function fixture(): CreateFolderProjectOptions {
  const root = mkdtempSync(join(tmpdir(), 'joy-create-'));
  roots.push(root);
  return {
    catalogPath: join(root, 'profile.sqlite'),
    projectsRoot: root,
    title: 'Project',
    commit: {
      projectId: 'p1',
      requestKey: 'request-1',
      expectedRevision: null,
      policyDigest: 'policy',
      operationDigest: 'create',
      bundle: {
        timeline: { ...emptySpikeProject(), id: 'p1' },
        visual: { ...createLegacyAnimationFixture(), id: 'p1' },
        lookInstances: { id: 'p1', schemaVersion: 1, instances: {} },
      },
    },
  };
}

it('preserves an application creation receipt and attempts both cleanup callbacks', async () => {
  const receipt: CreateFolderProjectResult = {
    ok: true,
    value: { projectId: 'p1', revision: 'r1', replayed: false },
  };
  const closeFolder = vi.fn(async () => {
    throw new Error('private close detail');
  });
  const closeCatalog = vi.fn(() => {
    throw new Error('another private detail');
  });
  expect(await finishFolderCreation(receipt, closeFolder, closeCatalog)).toEqual({
    ...receipt,
    cleanupWarning: true,
  });
  expect(closeFolder).toHaveBeenCalledOnce();
  expect(closeCatalog).toHaveBeenCalledOnce();
  expect(
    await finishFolderCreation(
      receipt,
      async () => {},
      () => {},
    ),
  ).toEqual(receipt);
  expect(await finishFolderCreation(receipt, async () => {}, closeCatalog)).toEqual({
    ...receipt,
    cleanupWarning: true,
  });
});

it('preserves an application creation refusal alongside an unconfirmed cleanup', async () => {
  const refusal: CreateFolderProjectResult = {
    ok: false,
    code: 'changed',
    message: 'Original conflict',
    reservationConflict: true,
  };
  const closeCatalog = vi.fn();
  const closeFolder = vi.fn(async () => {
    throw new Error('private detail');
  });
  expect(await finishFolderCreation(refusal, closeFolder, closeCatalog)).toEqual({
    ...refusal,
    cleanupWarning: true,
  });
  expect(closeFolder).toHaveBeenCalledOnce();
  expect(closeCatalog).toHaveBeenCalledOnce();
});

it('creates once, replays the same receipt, and refuses changed request content', async () => {
  const options = fixture();
  const created = await createFolderProject(options);
  expect(created.ok).toBe(true);
  if (!created.ok) return;
  const replay = await createFolderProject(options);
  expect(replay).toEqual({ ok: true, value: { ...created.value, replayed: true } });
  const changed = await createFolderProject({ ...options, title: 'Changed' });
  expect(changed).toMatchObject({ ok: false, code: 'changed' });
  const catalog = new SqliteProjectFolderCatalog(options.catalogPath, { readOnly: true });
  try {
    expect(catalog.list()).toMatchObject([
      { projectId: 'p1', root: join(options.projectsRoot, projectFolderName(options.title, 'p1')) },
    ]);
  } finally {
    catalog.close();
  }
});

it('reconciles only a folder carrying its own interrupted intent token', async () => {
  const options = fixture();
  const digest = createHash('sha256')
    .update(
      JSON.stringify({
        projectsRoot: options.projectsRoot,
        title: options.title,
        commit: options.commit,
      }),
    )
    .digest('hex');
  const intent = {
    projectId: 'p1',
    requestKeyDigest: createHash('sha256').update('request-1').digest('hex'),
    operationDigest: digest,
    token: 'token-1',
    root: join(options.projectsRoot, projectFolderName(options.title, 'p1')),
  };
  const catalog = new SqliteProjectFolderCatalog(options.catalogPath);
  expect(catalog.reserveCreate(intent)).toBe('reserved');
  const folder = await createProjectFolder(
    options.projectsRoot,
    options.title,
    'p1',
    {
      token: 'foreign-token',
      operationDigest: digest,
    },
    (binding) => {
      expect(catalog.bindCreateIntent(intent, binding)).toBe(true);
    },
  );
  catalog.close();
  expect(folder.ok).toBe(true);
  if (!folder.ok) return;
  await folder.value.close();
  const result = await createFolderProject(options);
  expect(result).toMatchObject({ ok: false, code: 'wrong-project' });
  const again = new SqliteProjectFolderCatalog(options.catalogPath, { readOnly: true });
  try {
    expect(again.list()).toEqual([]);
    expect(again.readCreateIntent('p1')).toMatchObject(intent);
  } finally {
    again.close();
  }
});

it('resumes an interrupted intent when folder token and digest match', async () => {
  const options = fixture();
  const digest = createHash('sha256')
    .update(
      JSON.stringify({
        projectsRoot: options.projectsRoot,
        title: options.title,
        commit: options.commit,
      }),
    )
    .digest('hex');
  const intent = {
    projectId: 'p1',
    requestKeyDigest: createHash('sha256').update('request-1').digest('hex'),
    operationDigest: digest,
    token: 'token-1',
    root: join(options.projectsRoot, projectFolderName(options.title, 'p1')),
  };
  const catalog = new SqliteProjectFolderCatalog(options.catalogPath);
  expect(catalog.reserveCreate(intent)).toBe('reserved');
  const folder = await createProjectFolder(
    options.projectsRoot,
    options.title,
    'p1',
    {
      token: intent.token,
      operationDigest: digest,
    },
    (binding) => {
      expect(catalog.bindCreateIntent(intent, binding)).toBe(true);
    },
  );
  catalog.close();
  expect(folder.ok).toBe(true);
  if (!folder.ok) return;
  await folder.value.close();
  const result = await createFolderProject(options);
  expect(result).toMatchObject({ ok: true, value: { projectId: 'p1' } });
  const again = new SqliteProjectFolderCatalog(options.catalogPath, { readOnly: true });
  try {
    expect(again.list()).toMatchObject([{ projectId: 'p1', root: intent.root }]);
    expect(again.readCreateIntent('p1')?.revision).toBeTruthy();
  } finally {
    again.close();
  }
});

it.skipIf(process.env['PORT01_CHILD_REPLAY'] === undefined)('PORT01_child_replay', async () => {
  const input = process.env['PORT01_CHILD_REPLAY']!;
  const options = JSON.parse(readFileSync(input, 'utf8')) as CreateFolderProjectOptions;
  const result = await createFolderProject(options);
  writeFileSync(input + '.result', JSON.stringify(result));
});

it('never recreates a completed project moved away, including in a separate process', async () => {
  const options = fixture();
  const created = await createFolderProject(options);
  expect(created.ok).toBe(true);
  if (!created.ok) return;
  const projectRoot = join(
    options.projectsRoot,
    projectFolderName(options.title, options.commit.projectId),
  );
  const opened = await openProjectFolder(projectRoot, options.commit.projectId, 'write');
  expect(opened.ok).toBe(true);
  if (!opened.ok) return;
  const edit = await withProjectFolderOperation(
    opened.value,
    options.commit.projectId,
    true,
    (database) => {
      const store = new SqliteProjectHeadStore({ database });
      try {
        return store.commitWithUndo({
          ...options.commit,
          requestKey: 'later-edit',
          expectedRevision: created.value.revision,
          operationDigest: 'later',
          bundle: {
            ...options.commit.bundle,
            visual: { ...options.commit.bundle.visual, title: 'Edited after create' },
          },
        });
      } finally {
        store.close();
      }
    },
  );
  await opened.value.close();
  expect(edit.ok).toBe(true);
  const catalogBefore = new SqliteProjectFolderCatalog(options.catalogPath, { readOnly: true });
  const priorIntent = catalogBefore.readCreateIntent(options.commit.projectId);
  catalogBefore.close();
  const moved = join(options.projectsRoot, 'moved.joyproj');
  renameSync(projectRoot, moved);
  const digest = createHash('sha256')
    .update(readFileSync(join(moved, 'project.sqlite')))
    .digest('hex');
  const input = join(options.projectsRoot, 'child-input.json');
  writeFileSync(input, JSON.stringify(options));
  const child = spawnSync(
    process.execPath,
    [
      join(process.cwd(), 'node_modules', 'vitest', 'vitest.mjs'),
      'run',
      'packages/project-persistence/src/project-folder-create.test.ts',
      '--config',
      'vitest.config.ts',
      '-t',
      'PORT01_child_replay',
    ],
    {
      cwd: process.cwd(),
      env: { ...process.env, PORT01_CHILD_REPLAY: input },
      encoding: 'utf8',
      timeout: 30000,
    },
  );
  expect(child.status, child.stderr + child.stdout).toBe(0);
  expect(JSON.parse(readFileSync(input + '.result', 'utf8'))).toMatchObject({
    ok: false,
    code: 'missing',
  });
  expect(existsSync(projectRoot)).toBe(false);
  expect(
    createHash('sha256')
      .update(readFileSync(join(moved, 'project.sqlite')))
      .digest('hex'),
  ).toBe(digest);
  const catalogAfter = new SqliteProjectFolderCatalog(options.catalogPath, { readOnly: true });
  try {
    expect(catalogAfter.readCreateIntent(options.commit.projectId)).toEqual(priorIntent);
  } finally {
    catalogAfter.close();
  }
}, 45000);

it('does not recreate a missing receipt in a completed folder', async () => {
  const options = fixture();
  const created = await createFolderProject(options);
  expect(created.ok).toBe(true);
  if (!created.ok) return;
  const projectRoot = join(
    options.projectsRoot,
    projectFolderName(options.title, options.commit.projectId),
  );
  const opened = await openProjectFolder(projectRoot, options.commit.projectId, 'write');
  expect(opened.ok).toBe(true);
  if (!opened.ok) return;
  const removed = await withProjectFolderOperation(
    opened.value,
    options.commit.projectId,
    true,
    (database) => {
      database
        .prepare('DELETE FROM project_head_receipts WHERE project_id = ?')
        .run(options.commit.projectId);
    },
  );
  await opened.value.close();
  expect(removed.ok).toBe(true);
  const before = createHash('sha256')
    .update(readFileSync(join(projectRoot, 'project.sqlite')))
    .digest('hex');
  expect(await createFolderProject(options)).toMatchObject({ ok: false, code: 'changed' });
  expect(
    createHash('sha256')
      .update(readFileSync(join(projectRoot, 'project.sqlite')))
      .digest('hex'),
  ).toBe(before);
});

it('refuses a byte-identical same-ID copy substituted at the completed locator', async () => {
  const options = fixture();
  const created = await createFolderProject(options);
  expect(created.ok).toBe(true);
  if (!created.ok) return;
  const path = join(
    options.projectsRoot,
    projectFolderName(options.title, options.commit.projectId),
  );
  const original = join(options.projectsRoot, 'original.joyproj');
  renameSync(path, original);
  cpSync(original, path, { recursive: true });
  const hash = (root: string) =>
    createHash('sha256')
      .update(readFileSync(join(root, 'project.sqlite')))
      .digest('hex');
  const beforeOriginal = hash(original);
  const beforeCopy = hash(path);
  expect(beforeCopy).toBe(beforeOriginal);
  expect(await createFolderProject(options)).toMatchObject({ ok: false, code: 'changed' });
  expect(hash(original)).toBe(beforeOriginal);
  expect(hash(path)).toBe(beforeCopy);
});
