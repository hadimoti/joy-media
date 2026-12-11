import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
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
      lifecycleState: 'active',
      generation: 0,
      capabilities: {
        nativeTrashRestore: 'supported',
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

it('denies a delayed generation-1 restore after generation-3 trash but preserves exact replay', async () => {
  const database = sandbox.path('native lifecycle generation.sqlite3');
  const projectId = 'lifecycle-generations';
  const revision = seed(database, projectId);
  const flags = ['--sqlite-path', database, '--format=json'];
  const transition = async (action: 'trash' | 'restore', generation: number, key: string) =>
    sandbox.run([
      'project',
      action,
      projectId,
      '--expected-revision',
      revision,
      '--expected-generation',
      String(generation),
      '--idempotency-key',
      key,
      '--apply',
      ...flags,
    ]);

  expect((await transition('trash', 0, 'trash-0')).code).toBe(0);
  expect((await transition('restore', 1, 'restore-1')).code).toBe(0);
  expect((await transition('trash', 2, 'trash-2')).code).toBe(0);
  const delayed = await transition('restore', 1, 'delayed-restore-1');
  expect(delayed.code).toBe(1);
  expect(delayed.json()).toMatchObject({
    ok: false,
    error: { code: 'PROJECT_LIFECYCLE_CONFLICT' },
  });
  expect((await sandbox.run(['project', 'status', projectId, ...flags])).json()).toMatchObject({
    result: { lifecycleState: 'trashed', generation: 3 },
  });

  const replay = await transition('restore', 1, 'restore-1');
  expect(replay.code, replay.all).toBe(0);
  expect(replay.json()).toMatchObject({ ok: true, result: { replayed: true } });
  expect((await sandbox.run(['project', 'status', projectId, ...flags])).json()).toMatchObject({
    result: { lifecycleState: 'trashed', generation: 3 },
  });
});

it('denies lifecycle mutation of a legacy project without provisioning native tables', async () => {
  const database = sandbox.path('legacy lifecycle denied.sqlite3');
  const projectId = 'legacy-lifecycle-denied';
  saveProject(
    { ...createDefaultProject('Legacy only'), id: projectId },
    { source: 'sqlite', path: database, revision: 0 },
  );
  const before = readFileSync(database);
  const denied = await sandbox.run([
    'project',
    'trash',
    projectId,
    '--expected-revision',
    'legacy-revision',
    '--expected-generation',
    '0',
    '--idempotency-key',
    'legacy-trash',
    '--apply',
    '--sqlite-path',
    database,
    '--format=json',
  ]);
  expect(denied.code).toBe(1);
  expect(denied.json()).toMatchObject({
    ok: false,
    error: { code: 'PROJECT_HEAD_NOT_FOUND' },
  });
  expect(readFileSync(database)).toEqual(before);
});

it('returns PROJECT_TRASHED for edit preparation and apply while preserving the saved plan', async () => {
  const database = sandbox.path('native edit trashed.sqlite3');
  const projectId = 'lifecycle-edit-trashed';
  const revision = seed(database, projectId);
  const flags = ['--sqlite-path', database, '--format=json'];
  const prepared = await sandbox.run([
    'edit',
    'prepare',
    'text.insertTemplate',
    'clean-title',
    'Synthetic title',
    '--project',
    projectId,
    '--start',
    '0.2',
    '--duration',
    '1',
    '--expected-revision',
    revision,
    ...flags,
  ]);
  expect(prepared.code, prepared.all).toBe(0);
  const planPath = sandbox.path('prepared edit.json');
  writeFileSync(planPath, prepared.stdout);
  const trashed = await sandbox.run([
    'project',
    'trash',
    projectId,
    '--expected-revision',
    revision,
    '--expected-generation',
    '0',
    '--idempotency-key',
    'trash-before-edit',
    '--apply',
    ...flags,
  ]);
  expect(trashed.code).toBe(0);

  const prepareAgain = await sandbox.run([
    'edit',
    'prepare',
    'text.insertTemplate',
    'clean-title',
    'No mutation',
    '--project',
    projectId,
    '--start',
    '0.2',
    '--duration',
    '1',
    '--expected-revision',
    revision,
    ...flags,
  ]);
  expect(prepareAgain.code).toBe(1);
  expect(prepareAgain.json()).toMatchObject({ ok: false, error: { code: 'PROJECT_TRASHED' } });

  const apply = await sandbox.run([
    'edit',
    'apply',
    '--project',
    projectId,
    '--input',
    planPath,
    '--expected-revision',
    revision,
    '--apply',
    ...flags,
  ]);
  expect(apply.code).toBe(1);
  expect(apply.json()).toMatchObject({ ok: false, error: { code: 'PROJECT_TRASHED' } });
  const readback = new SqliteProjectHeadStore(database);
  try {
    expect(readback.projectLifecycle(projectId)).toMatchObject({ state: 'trashed', generation: 1 });
    expect(readback.readHead(projectId)?.revision).toBe(revision);
  } finally {
    readback.close();
  }
});

it('refuses edit preparation when a compatibility writer changed a trashed head', async () => {
  const database = sandbox.path('compatibility-drift.sqlite3');
  const projectId = 'lifecycle-compatibility-drift';
  const revision = seed(database, projectId);
  const store = new SqliteProjectHeadStore(database);
  try {
    store.transitionProjectLifecycle({
      projectId,
      action: 'trash',
      expectedRevision: revision,
      expectedGeneration: 0,
      requestKey: 'fixture-trash',
      policyDigest: 'fixture-policy',
      operationDigest: 'fixture-trash',
    });
  } finally {
    store.close();
  }

  const fixtureWriter = new DatabaseSync(database);
  try {
    fixtureWriter.exec('DROP TRIGGER project_heads_block_trashed_update');
    fixtureWriter
      .prepare('UPDATE project_heads SET revision = ? WHERE project_id = ?')
      .run('revision-fixture-compatibility-drift', projectId);
  } finally {
    fixtureWriter.close();
  }

  const flags = ['--sqlite-path', database, '--format=json'];
  const status = await sandbox.run(['project', 'status', projectId, ...flags]);
  expect(status.json()).toMatchObject({ ok: true, result: { status: 'trashed-changed' } });
  const snapshot = readFileSync(database);
  const result = await sandbox.run([
    'edit',
    'prepare',
    'timeline.addTrack',
    'visual',
    'Reviewed row',
    '--track',
    'reviewed-row',
    '--project',
    projectId,
    ...flags,
  ]);
  expect(result.code, result.all).toBe(1);
  expect(result.stderr).toBe('');
  expect(result.json()).toMatchObject({ ok: false, error: { code: 'PROJECT_TRASHED' } });
  expect(readFileSync(database)).toEqual(snapshot);
});

it('trashes and restores a native project with explicit approval, CAS, replay, and head retention', async () => {
  const database = sandbox.path('native reversible lifecycle.sqlite3');
  const projectId = 'lifecycle-reversible';
  const revision = seed(database, projectId);
  const flags = ['--sqlite-path', database, '--format=json'];

  const denied = await sandbox.run([
    'project',
    'trash',
    projectId,
    '--expected-revision',
    revision,
    '--expected-generation',
    '0',
    '--idempotency-key',
    'trash-key',
    ...flags,
  ]);
  expect(denied.code).toBe(1);
  expect(denied.json()).toMatchObject({
    ok: false,
    error: { code: 'APPROVAL_REQUIRED' },
  });
  expect((await sandbox.run(['project', 'status', projectId, ...flags])).json()).toMatchObject({
    result: { status: 'found', lifecycleState: 'active', generation: 0 },
  });

  const trashed = await sandbox.run([
    'project',
    'trash',
    projectId,
    '--expected-revision',
    revision,
    '--expected-generation',
    '0',
    '--idempotency-key',
    'trash-key',
    '--apply',
    ...flags,
  ]);
  expect(trashed.code, trashed.all).toBe(0);
  expect(trashed.json()).toMatchObject({
    ok: true,
    result: {
      version: 1,
      kind: 'project-trashed',
      projectId,
      baseRevision: revision,
      resultingRevision: revision,
      replayed: false,
    },
  });
  expect((await sandbox.run(['project', 'status', projectId, ...flags])).json()).toMatchObject({
    result: { status: 'trashed', lifecycleState: 'trashed', generation: 1, revision },
  });
  expect((await sandbox.run(['project', 'list', '--native', ...flags])).json()).toMatchObject({
    result: {
      kind: 'saved-project-list',
      items: [{ projectId, revision, lifecycleState: 'trashed', lifecycleGeneration: 1 }],
    },
  });
  const open = await sandbox.run(['project', 'open', projectId, ...flags]);
  expect(open.code).toBe(1);
  expect(open.json()).toMatchObject({ ok: false, error: { code: 'PROJECT_TRASHED' } });

  const staleRestore = await sandbox.run([
    'project',
    'restore',
    projectId,
    '--expected-revision',
    'stale-revision',
    '--expected-generation',
    '1',
    '--idempotency-key',
    'restore-key',
    '--apply',
    ...flags,
  ]);
  expect(staleRestore.code).toBe(1);
  expect(staleRestore.json()).toMatchObject({
    ok: false,
    error: { code: 'STALE_REVISION', currentRevision: revision },
  });

  const restored = await sandbox.run([
    'project',
    'restore',
    projectId,
    '--expected-revision',
    revision,
    '--expected-generation',
    '1',
    '--idempotency-key',
    'restore-key',
    '--apply',
    ...flags,
  ]);
  expect(restored.code, restored.all).toBe(0);
  expect(restored.json()).toMatchObject({
    ok: true,
    result: { kind: 'project-restored', projectId, resultingRevision: revision, replayed: false },
  });
  const replay = await sandbox.run([
    'project',
    'trash',
    projectId,
    '--expected-revision',
    revision,
    '--expected-generation',
    '0',
    '--idempotency-key',
    'trash-key',
    '--apply',
    ...flags,
  ]);
  expect(replay.code, replay.all).toBe(0);
  expect(replay.json()).toMatchObject({
    ok: true,
    result: { kind: 'project-trashed', resultingRevision: revision, replayed: true },
  });
  expect((await sandbox.run(['project', 'status', projectId, ...flags])).json()).toMatchObject({
    result: { status: 'found', lifecycleState: 'active', generation: 2, revision },
  });
  const readback = new SqliteProjectHeadStore(database);
  try {
    expect(readback.readHead(projectId)?.revision).toBe(revision);
    expect(readback.readHead(projectId)?.bundle).toEqual(bundle(projectId));
  } finally {
    readback.close();
  }
});

it('publishes native reversible project lifecycle actions and status', async () => {
  const help = await sandbox.run(['project', '--help']);
  expect(help.code, help.all).toBe(0);
  expect(help.out).toContain('status <catalog-id>');
  expect(help.out).toContain(
    'Trash and restore update versioned native lifecycle metadata without changing the saved project head or media. SQLite guards reject writes from older clients while a project is trashed.',
  );

  const versioned = await sandbox.run(['project', '--help', '--format=json']);
  expect(versioned.code, versioned.all).toBe(0);
  expect(versioned.json()).toMatchObject({
    result: {
      machineActions: [
        'list',
        'create',
        'show',
        'inspect',
        'open',
        'rename',
        'duplicate',
        'trash',
        'restore',
        'status',
        'migrate',
        'migrate-rollback',
        'export',
        'import',
        'package',
        'interchange',
      ],
      notes: [
        'Rename changes the native saved bundle and listing. Reopen the verified project in Desktop to refresh its library title.',
        'Duplicate creates a new native project head and reuses the source project’s saved media references in this profile.',
        'Trash and restore update versioned native lifecycle metadata without changing the saved project head or media. SQLite guards reject writes from older clients while a project is trashed.',
      ],
    },
  });
});
