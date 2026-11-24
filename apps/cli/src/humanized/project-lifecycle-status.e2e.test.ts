import { existsSync, readFileSync } from 'node:fs';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { createEmptyEditorProject, emptyLookInstancesDocument } from '@joy-media/project-schema';
import type { ProjectDocumentBundle } from '@joy-media/project-persistence';
import { SqliteProjectHeadStore } from '@joy-media/project-persistence/desktop';
import { createDefaultProject, saveProject } from '../utils/project-loader.js';
import { createSandbox, type Sandbox } from './harness.js';

let sandbox: Sandbox;
beforeEach(() => {
  sandbox = createSandbox('project-lifecycle-status');
});
afterEach(() => sandbox.cleanup());

function bundle(projectId: string): ProjectDocumentBundle {
  const { timeline, visual } = createEmptyEditorProject({
    projectId,
    title: 'Lifecycle fixture',
    width: 640,
    height: 360,
    fps: 30,
    now: '2026-11-24T10:00:00.000Z',
  });
  return { timeline, visual, lookInstances: emptyLookInstancesDocument(projectId) };
}

function seed(database: string, projectId: string): string {
  const store = new SqliteProjectHeadStore(database);
  const receipt = store.commit({
    projectId,
    requestKey: 'lifecycle-seed',
    expectedRevision: null,
    policyDigest: 'fixture-policy',
    operationDigest: 'fixture-project',
    bundle: bundle(projectId),
  });
  store.close();
  return receipt.resultingRevision;
}

it('reads native found, missing, purged and legacy status without changing profile data', async () => {
  const database = sandbox.path('native project.sqlite3');
  const foundId = 'lifecycle-found-project';
  const revision = seed(database, foundId);
  const missingId = 'lifecycle-missing-project';
  const purgedId = 'lifecycle-purged-project';
  seed(database, purgedId);
  const purge = new SqliteProjectHeadStore(database);
  purge.purgeHead(purgedId, purge.readHead(purgedId)!.revision);
  purge.close();

  const legacyId = 'lifecycle-legacy-project';
  saveProject(
    { ...createDefaultProject('Legacy lifecycle fixture'), id: legacyId },
    {
      source: 'sqlite',
      path: database,
      revision: 0,
    },
  );
  const profileBeforeReads = readFileSync(database);
  const flags = ['--sqlite-path', database, '--format=json'];

  const found = await sandbox.run(['project', 'status', foundId, ...flags]);
  expect(found.code, found.all).toBe(0);
  expect(found.json()).toMatchObject({
    ok: true,
    result: {
      version: 1,
      kind: 'project-lifecycle-status',
      projectId: foundId,
      status: 'found',
      revision,
      capabilities: {
        nativeTrashRestore: 'unsupported',
        nativePermanentPurge: 'desktop-host-only',
      },
    },
  });

  const missing = await sandbox.run(['project', 'status', missingId, ...flags]);
  expect(missing.code, missing.all).toBe(0);
  expect(missing.json()).toMatchObject({
    ok: true,
    result: { kind: 'project-lifecycle-status', projectId: missingId, status: 'missing' },
  });

  const purged = await sandbox.run(['project', 'status', purgedId, ...flags]);
  expect(purged.code, purged.all).toBe(0);
  expect(purged.json()).toMatchObject({
    ok: true,
    result: { kind: 'project-lifecycle-status', projectId: purgedId, status: 'purged' },
  });

  const legacy = await sandbox.run(['project', 'status', legacyId, ...flags]);
  expect(legacy.code, legacy.all).toBe(0);
  expect(legacy.json()).toMatchObject({
    ok: true,
    result: { kind: 'project-lifecycle-status', projectId: legacyId, status: 'legacy' },
  });

  const rejectedApply = await sandbox.run(['project', 'status', foundId, '--apply', ...flags]);
  expect(rejectedApply.code).toBe(2);
  expect(rejectedApply.json()).toMatchObject({
    ok: false,
    error: { code: 'USAGE' },
  });
  expect(readFileSync(database)).toEqual(profileBeforeReads);
});

it('does not provision a database for a missing native project status', async () => {
  const missingDatabase = sandbox.path('missing-profile.sqlite3');
  const result = await sandbox.run([
    'project',
    'status',
    'missing-project',
    '--sqlite-path',
    missingDatabase,
    '--format=json',
  ]);
  expect(result.code, result.all).toBe(0);
  expect(result.json()).toMatchObject({
    ok: true,
    result: { kind: 'project-lifecycle-status', status: 'missing' },
  });
  expect(existsSync(missingDatabase)).toBe(false);
});

it('publishes project lifecycle status and the missing native trash/restore boundary', async () => {
  const help = await sandbox.run(['project', '--help']);
  expect(help.code, help.all).toBe(0);
  expect(help.out).toContain('status <catalog-id>');
  expect(help.out).toContain(
    'Native project heads do not have a reversible trash/restore marker; the native store only exposes irreversible purge to the Desktop host.',
  );

  const versioned = await sandbox.run(['project', '--help', '--format=json']);
  expect(versioned.code, versioned.all).toBe(0);
  expect(versioned.json()).toMatchObject({
    result: {
      machineActions: [
        'list',
        'create',
        'show',
        'open',
        'rename',
        'duplicate',
        'status',
        'export',
        'import',
      ],
      notes: [
        'Rename changes the native saved bundle and listing. Reopen the verified project in Desktop to refresh its library title.',
        'Duplicate creates a new native project head and reuses the source project’s saved media references in this profile.',
        'Native project heads do not have a reversible trash/restore marker; the native store only exposes irreversible purge to the Desktop host.',
      ],
    },
  });
});
