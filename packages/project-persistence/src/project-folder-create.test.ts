import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { createLegacyAnimationFixture, emptySpikeProject } from '@joy-media/test-fixtures';
import { createFolderProject, type CreateFolderProjectOptions } from './project-folder-create.js';
import { SqliteProjectFolderCatalog } from './project-folder-catalog.js';
import { createProjectFolder, projectFolderName } from './project-folder-store.js';

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

function fixture(): CreateFolderProjectOptions {
  const root = mkdtempSync(join(tmpdir(), 'joy-create-'));
  roots.push(root);
  return {
    catalogPath: join(root, 'profile.sqlite'), projectsRoot: root, title: 'Project',
    commit: {
      projectId: 'p1', requestKey: 'request-1', expectedRevision: null,
      policyDigest: 'policy', operationDigest: 'create',
      bundle: {
        timeline: { ...emptySpikeProject(), id: 'p1' },
        visual: { ...createLegacyAnimationFixture(), id: 'p1' },
        lookInstances: { id: 'p1', schemaVersion: 1, instances: {} },
      },
    },
  };
}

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
  try { expect(catalog.list()).toEqual([{ projectId: 'p1', root: join(options.projectsRoot, projectFolderName(options.title, 'p1')) }]); }
  finally { catalog.close(); }
});

it('reconciles only a folder carrying its own interrupted intent token', async () => {
  const options = fixture();
  const digest = createHash('sha256').update(JSON.stringify({
    projectsRoot: options.projectsRoot, title: options.title, commit: options.commit,
  })).digest('hex');
  const intent = { projectId: 'p1', requestKeyDigest: createHash('sha256').update('request-1').digest('hex'),
    operationDigest: digest, token: 'token-1', root: join(options.projectsRoot, projectFolderName(options.title, 'p1')) };
  const catalog = new SqliteProjectFolderCatalog(options.catalogPath);
  expect(catalog.reserveCreate(intent)).toBe('reserved');
  catalog.close();
  const folder = await createProjectFolder(options.projectsRoot, options.title, 'p1', {
    token: 'foreign-token', operationDigest: digest,
  });
  expect(folder.ok).toBe(true);
  if (!folder.ok) return;
  await folder.value.close();
  const result = await createFolderProject(options);
  expect(result).toMatchObject({ ok: false, code: 'wrong-project' });
  const again = new SqliteProjectFolderCatalog(options.catalogPath, { readOnly: true });
  try { expect(again.list()).toEqual([]); expect(again.readCreateIntent('p1')).toEqual(intent); }
  finally { again.close(); }
});

it('resumes an interrupted intent when folder token and digest match', async () => {
  const options = fixture();
  const digest = createHash('sha256').update(JSON.stringify({
    projectsRoot: options.projectsRoot, title: options.title, commit: options.commit,
  })).digest('hex');
  const intent = { projectId: 'p1', requestKeyDigest: createHash('sha256').update('request-1').digest('hex'),
    operationDigest: digest, token: 'token-1', root: join(options.projectsRoot, projectFolderName(options.title, 'p1')) };
  const catalog = new SqliteProjectFolderCatalog(options.catalogPath);
  expect(catalog.reserveCreate(intent)).toBe('reserved');
  catalog.close();
  const folder = await createProjectFolder(options.projectsRoot, options.title, 'p1', {
    token: intent.token, operationDigest: digest,
  });
  expect(folder.ok).toBe(true);
  if (!folder.ok) return;
  await folder.value.close();
  const result = await createFolderProject(options);
  expect(result).toMatchObject({ ok: true, value: { projectId: 'p1' } });
  const again = new SqliteProjectFolderCatalog(options.catalogPath, { readOnly: true });
  try {
    expect(again.list()).toEqual([{ projectId: 'p1', root: intent.root }]);
    expect(again.readCreateIntent('p1')?.revision).toBeTruthy();
  } finally { again.close(); }
});
