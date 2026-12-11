import { existsSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createDefaultProject } from '../utils/project-loader.js';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { emptyLookInstancesDocument, createEmptyEditorProject } from '@joy-media/project-schema';
import { SqliteProjectHeadStore } from '@joy-media/project-persistence/desktop';
import { createSandbox, type Sandbox } from './harness.js';

let sandbox: Sandbox;
beforeEach(() => {
  sandbox = createSandbox('project-rename');
});
afterEach(() => sandbox.cleanup());

it('renames a native project with approval, CAS and exact replay while preserving documents', async () => {
  const projectId = 'rename-native-project';
  const database = sandbox.path('native project.sqlite3');
  const { timeline, visual } = createEmptyEditorProject({
    projectId,
    title: 'Before rename',
    width: 640,
    height: 360,
    fps: 30,
    now: '2026-11-24T10:00:00.000Z',
  });
  const initialBundle = {
    timeline,
    visual,
    graph: { schemaVersion: 1 as const, nodes: [], edges: [] },
    artifacts: {
      artifacts: {
        preservedNote: {
          id: 'preservedNote',
          kind: 'metadata' as const,
          schemaVersion: 1,
          revision: 1,
          label: 'Preserved note',
          contentRef: { type: 'inline' as const, value: 'keep this artifact' },
          binding: { type: 'global' as const },
          provenance: {
            sourceArtifactIds: [],
            inputHashes: [],
            createdBy: { type: 'human' as const, id: 'fixture' },
          },
          createdAt: '2026-11-24T10:00:00.000Z',
          updatedAt: '2026-11-24T10:00:00.000Z',
        },
      },
      versions: {},
    },
    lookInstances: {
      ...emptyLookInstancesDocument(projectId),
      instances: {
        preservedLook: {
          id: 'preservedLook',
          definitionId: 'fixture-look',
          definitionVersion: 1,
          compositionId: 'root',
          entityBindings: {},
          controlValues: {},
          overriddenBindingIds: [],
          createdEntityIds: [],
        },
      },
    },
  };
  const seedStore = new SqliteProjectHeadStore(database);
  const seedReceipt = seedStore.commit({
    projectId,
    expectedRevision: null,
    requestKey: 'seed',
    policyDigest: 'fixture-policy',
    operationDigest: 'fixture-seed',
    bundle: initialBundle,
  });
  seedStore.close();
  const flags = ['--sqlite-path', database, '--format=json'];
  const request = [
    'project',
    'rename',
    projectId,
    'Renamed title',
    '--expected-revision',
    seedReceipt.resultingRevision,
    '--idempotency-key',
    'rename-title-1',
  ];

  const denied = await sandbox.run([...request, ...flags]);
  expect(denied.code, denied.all).toBe(1);
  expect(denied.json()).toMatchObject({ ok: false, error: { code: 'APPROVAL_REQUIRED' } });
  let store = new SqliteProjectHeadStore(database);
  expect(store.readHead(projectId)).toMatchObject({
    revision: seedReceipt.resultingRevision,
    bundle: { visual: { title: 'Before rename' } },
  });
  store.close();

  const applied = await sandbox.run([...request, '--apply', ...flags]);
  expect(applied.code, applied.all).toBe(0);
  const result = applied.json<{
    result: {
      kind: string;
      projectId: string;
      title: string;
      baseRevision: string;
      resultingRevision: string;
    };
  }>().result;
  expect(result).toMatchObject({
    version: 1,
    kind: 'project-renamed',
    projectId,
    title: 'Renamed title',
    baseRevision: seedReceipt.resultingRevision,
    resultingRevision: expect.stringMatching(/^revision-/),
  });
  const reopenedSummary = await sandbox.run(['project', 'open', projectId, ...flags]);
  expect(reopenedSummary.code, reopenedSummary.all).toBe(0);
  expect(reopenedSummary.json()).toMatchObject({
    ok: true,
    result: { kind: 'project-head', projectId, title: 'Renamed title' },
  });
  const nativeList = await sandbox.run(['project', 'list', '--native', ...flags]);
  expect(nativeList.code, nativeList.all).toBe(0);
  expect(nativeList.json()).toMatchObject({
    ok: true,
    result: {
      kind: 'saved-project-list',
      items: [expect.objectContaining({ projectId, title: 'Renamed title' })],
    },
  });

  store = new SqliteProjectHeadStore(database);
  const renamed = store.readHead(projectId)!;
  expect(renamed.revision).toBe(result.resultingRevision);
  expect(renamed.bundle.visual.title).toBe('Renamed title');
  expect({
    ...renamed.bundle.visual,
    title: initialBundle.visual.title,
    updatedAt: initialBundle.visual.updatedAt,
  }).toEqual(initialBundle.visual);
  expect(renamed.bundle.visual.updatedAt).toBe('2026-11-24T10:00:00.001Z');
  expect(renamed.bundle.timeline).toEqual(initialBundle.timeline);
  expect(renamed.bundle.graph).toEqual(initialBundle.graph);
  expect(renamed.bundle.artifacts).toEqual(initialBundle.artifacts);
  expect(renamed.bundle.lookInstances).toEqual(initialBundle.lookInstances);
  store.close();

  const replay = await sandbox.run([...request, '--apply', ...flags]);
  expect(replay.code, replay.all).toBe(0);
  expect(replay.json()).toMatchObject({
    ok: true,
    result: {
      kind: 'project-renamed',
      replayed: true,
      resultingRevision: result.resultingRevision,
    },
  });
  store = new SqliteProjectHeadStore(database);
  const afterReplay = store.readHead(projectId)!;
  expect(afterReplay).toEqual(renamed);
  const laterReceipt = store.commit({
    projectId,
    expectedRevision: renamed.revision,
    requestKey: 'later-project-edit',
    policyDigest: 'fixture-policy',
    operationDigest: 'fixture-later-edit',
    bundle: {
      ...renamed.bundle,
      visual: { ...renamed.bundle.visual, title: 'Later title' },
    },
  });
  store.close();

  const replayAfterLaterEdit = await sandbox.run([...request, '--apply', ...flags]);
  expect(replayAfterLaterEdit.code, replayAfterLaterEdit.all).toBe(0);
  expect(replayAfterLaterEdit.json()).toMatchObject({
    ok: true,
    result: {
      kind: 'project-renamed',
      replayed: true,
      resultingRevision: result.resultingRevision,
    },
  });

  const changedInput = await sandbox.run([
    'project',
    'rename',
    projectId,
    'Different title',
    '--expected-revision',
    seedReceipt.resultingRevision,
    '--idempotency-key',
    'rename-title-1',
    '--apply',
    ...flags,
  ]);
  expect(changedInput.code).toBe(1);
  expect(changedInput.json()).toMatchObject({
    ok: false,
    error: { code: 'PROJECT_HEAD_REQUEST_CONFLICT' },
  });

  const stale = await sandbox.run([
    'project',
    'rename',
    projectId,
    'Stale title',
    '--expected-revision',
    seedReceipt.resultingRevision,
    '--idempotency-key',
    'rename-title-stale',
    '--apply',
    ...flags,
  ]);
  expect(stale.code).toBe(1);
  expect(stale.json()).toMatchObject({
    ok: false,
    error: { code: 'STALE_REVISION', currentRevision: laterReceipt.resultingRevision },
  });
  store = new SqliteProjectHeadStore(database);
  expect(store.readHead(projectId)).toMatchObject({
    revision: laterReceipt.resultingRevision,
    bundle: { visual: { title: 'Later title' } },
  });
  store.close();
});

it('refuses a legacy-only project without creating native tables in the database', async () => {
  const database = sandbox.path('legacy-only.sqlite3');
  const flags = ['--sqlite-path', database];
  const seedFile = join(sandbox.home, '.seed-legacy-rename.json');
  writeFileSync(seedFile, JSON.stringify(createDefaultProject('Legacy fixture')), 'utf8');
  let id: string;
  try {
    const created = await sandbox.run(['project', 'import', seedFile, ...flags, '--json']);
    expect(created.code, created.all).toBe(0);
    ({ id } = created.json() as { id: string });
  } finally {
    if (existsSync(seedFile)) unlinkSync(seedFile);
  }
  const initial = readFileSync(database);
  const rename = await sandbox.run([
    'project',
    'rename',
    id,
    'Unapproved native conversion',
    '--expected-revision',
    'revision-legacy',
    '--idempotency-key',
    'legacy-rename',
    '--apply',
    ...flags,
    '--format=json',
  ]);
  expect(rename.code, rename.all).toBe(1);
  expect(rename.json()).toMatchObject({ error: { code: 'PROJECT_HEAD_NOT_FOUND' } });
  expect(readFileSync(database)).toEqual(initial);
});

it('publishes project rename syntax in command help', async () => {
  const help = await sandbox.run(['project', '--help']);
  expect(help.code, help.all).toBe(0);
  expect(help.out).toContain('rename <catalog-id> <title...>');
  expect(help.out).toContain('--expected-revision');
  expect(help.out).toContain('--idempotency-key');
  expect(help.out).toContain('--apply');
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
