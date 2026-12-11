import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { emptyLookInstancesDocument, createEmptyEditorProject } from '@joy-media/project-schema';
import type { ProjectDocumentBundle } from '@joy-media/project-persistence';
import { SqliteProjectHeadStore } from '@joy-media/project-persistence/desktop';
import { createDefaultProject, saveProject } from '../utils/project-loader.js';
import { createSandbox, type Sandbox } from './harness.js';

let sandbox: Sandbox;
beforeEach(() => {
  sandbox = createSandbox('project-duplicate');
});
afterEach(() => sandbox.cleanup());

function sourceBundle(projectId: string): ProjectDocumentBundle {
  const { timeline: baseTimeline, visual: baseVisual } = createEmptyEditorProject({
    projectId,
    title: 'Original title',
    width: 640,
    height: 360,
    fps: 30,
    now: '2026-11-24T10:00:00.000Z',
  });
  const movieClip = {
    id: 'source-movie-clip',
    kind: 'video' as const,
    assetId: 'shared-video-asset',
    startUs: 1_000_000,
    durationUs: 4_000_000,
    sourceInUs: 2_000_000,
    playbackRate: 1.5,
  };
  const root = baseTimeline.compositions.root!;
  const timeline = {
    ...baseTimeline,
    compositions: {
      ...baseTimeline.compositions,
      root: {
        ...root,
        tracks: root.tracks.map((track) =>
          track.id === 'track-0' ? { ...track, clips: [movieClip] } : track,
        ),
      },
    },
  };
  const visual = {
    ...baseVisual,
    assets: {
      'shared-video-asset': {
        id: 'shared-video-asset',
        kind: 'video' as const,
        displayName: 'Shared video source',
        sha256: 'a'.repeat(64),
        bytes: 4096,
        descriptor: { mimeType: 'video/mp4', durationUs: 20_000_000 },
      },
    },
    audio: {
      clips: {
        'source-movie-clip': {
          gain: 0.65,
          pan: -0.25,
          mute: false,
          solo: false,
          fadeInUs: 150_000,
          fadeOutUs: 250_000,
        },
      },
      buses: [],
      effects: [],
    },
  };
  return {
    timeline,
    visual,
    graph: {
      schemaVersion: 1,
      nodes: [],
      edges: [],
    },
    artifacts: {
      artifacts: {
        preservedNote: {
          id: 'preservedNote',
          kind: 'metadata',
          schemaVersion: 1,
          revision: 1,
          label: 'Preserved note',
          contentRef: { type: 'inline', value: 'keep this artifact' },
          binding: { type: 'global' },
          provenance: {
            sourceArtifactIds: [],
            inputHashes: [],
            createdBy: { type: 'human', id: 'fixture' },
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
}

function seedSource(database: string, projectId: string) {
  const bundle = sourceBundle(projectId);
  const store = new SqliteProjectHeadStore(database);
  const receipt = store.commit({
    projectId,
    requestKey: 'seed-source',
    expectedRevision: null,
    policyDigest: 'fixture-policy',
    operationDigest: 'fixture-source',
    bundle,
  });
  store.close();
  return { bundle, receipt };
}

it('duplicates a complete native bundle with stable concurrent receipt replay and shared media references', async () => {
  const database = sandbox.path('native project.sqlite3');
  const sourceId = 'duplicate-source-project';
  const { bundle: originalBundle, receipt: sourceReceipt } = seedSource(database, sourceId);
  const args = [
    'project',
    'duplicate',
    sourceId,
    'Original copy',
    '--expected-revision',
    sourceReceipt.resultingRevision,
    '--idempotency-key',
    'duplicate-request-1',
    '--apply',
    '--sqlite-path',
    database,
    '--format=json',
  ];

  const [first, concurrentReplay] = await Promise.all([sandbox.run(args), sandbox.run(args)]);
  expect(first.code, first.all).toBe(0);
  expect(concurrentReplay.code, concurrentReplay.all).toBe(0);
  const firstResult = first.json<{
    result: {
      kind: string;
      sourceProjectId: string;
      sourceRevision: string;
      projectId: string;
      title: string;
      baseRevision: string | null;
      resultingRevision: string;
      replayed: boolean;
    };
  }>().result;
  const concurrentResult = concurrentReplay.json<{ result: typeof firstResult }>().result;
  expect(firstResult).toMatchObject({
    version: 1,
    kind: 'project-duplicated',
    sourceProjectId: sourceId,
    sourceRevision: sourceReceipt.resultingRevision,
    title: 'Original copy',
    baseRevision: null,
    resultingRevision: expect.stringMatching(/^revision-/),
  });
  expect(firstResult.projectId).toMatch(/^duplicate-[a-f0-9]{64}$/u);
  expect(firstResult.projectId).not.toBe(sourceId);
  expect(concurrentResult).toMatchObject({
    projectId: firstResult.projectId,
    resultingRevision: firstResult.resultingRevision,
  });

  const store = new SqliteProjectHeadStore(database);
  const duplicated = store.readHead(firstResult.projectId)!;
  const sourceBeforeEdit = store.readHead(sourceId)!;
  expect(sourceBeforeEdit).toEqual({
    projectId: sourceId,
    revision: sourceReceipt.resultingRevision,
    bundle: originalBundle,
  });
  expect(duplicated.bundle).toEqual({
    ...originalBundle,
    timeline: { ...originalBundle.timeline, id: firstResult.projectId },
    visual: {
      ...originalBundle.visual,
      id: firstResult.projectId,
      title: 'Original copy',
      createdAt: '2026-11-24T10:00:00.001Z',
      updatedAt: '2026-11-24T10:00:00.001Z',
    },
    lookInstances: { ...originalBundle.lookInstances, id: firstResult.projectId },
  });
  expect(duplicated.bundle.timeline.compositions.root?.tracks[0]?.clips[0]).toMatchObject({
    assetId: 'shared-video-asset',
  });
  expect(duplicated.bundle.visual.audio).toEqual(originalBundle.visual.audio);
  expect(duplicated.bundle.visual.assets['shared-video-asset']).toEqual(
    originalBundle.visual.assets['shared-video-asset'],
  );
  store.close();

  const opened = await sandbox.run([
    'project',
    'open',
    firstResult.projectId,
    '--sqlite-path',
    database,
    '--format=json',
  ]);
  expect(opened.code, opened.all).toBe(0);
  expect(opened.json()).toMatchObject({
    ok: true,
    result: { kind: 'project-head', projectId: firstResult.projectId, title: 'Original copy' },
  });

  const laterEdit = new SqliteProjectHeadStore(database);
  laterEdit.commit({
    projectId: sourceId,
    requestKey: 'later-source-edit',
    expectedRevision: sourceReceipt.resultingRevision,
    policyDigest: 'fixture-policy',
    operationDigest: 'fixture-source-edit',
    bundle: { ...originalBundle, visual: { ...originalBundle.visual, title: 'Edited source' } },
  });
  const duplicateBeforeEdit = laterEdit.readHead(firstResult.projectId)!;
  laterEdit.commit({
    projectId: firstResult.projectId,
    requestKey: 'later-duplicate-edit',
    expectedRevision: duplicateBeforeEdit.revision,
    policyDigest: 'fixture-policy',
    operationDigest: 'fixture-copy-edit',
    bundle: {
      ...duplicateBeforeEdit.bundle,
      visual: {
        ...duplicateBeforeEdit.bundle.visual,
        title: 'Edited copy',
      },
    },
  });
  const currentDuplicate = laterEdit.readHead(firstResult.projectId)!;
  laterEdit.close();

  const purgeSource = new SqliteProjectHeadStore(database);
  const sourceAtPurge = purgeSource.readHead(sourceId)!;
  purgeSource.purgeHead(sourceId, sourceAtPurge.revision);
  purgeSource.close();
  const beforeSourceMissingReplay = readFileSync(database);

  const replay = await sandbox.run(args);
  expect(replay.code, replay.all).toBe(0);
  expect(replay.json()).toMatchObject({
    ok: true,
    result: {
      kind: 'project-duplicated',
      projectId: firstResult.projectId,
      resultingRevision: firstResult.resultingRevision,
      replayed: true,
    },
  });
  expect(readFileSync(database)).toEqual(beforeSourceMissingReplay);
  const afterReplay = new SqliteProjectHeadStore(database);
  expect(afterReplay.readHead(firstResult.projectId)).toEqual(currentDuplicate);
  afterReplay.close();

  const changedRequestArgs = [...args];
  changedRequestArgs[3] = 'Different copy title';
  const changedRequest = await sandbox.run(changedRequestArgs);
  expect(changedRequest.code).toBe(1);
  expect(changedRequest.json()).toMatchObject({
    ok: false,
    error: { code: 'PROJECT_HEAD_REQUEST_CONFLICT' },
  });
  expect(readFileSync(database)).toEqual(beforeSourceMissingReplay);
});

it('requires approval and classifies stale, missing, and legacy sources without writing', async () => {
  const database = sandbox.path('native project.sqlite3');
  const legacyId = 'legacy-project-only';
  const legacy = { ...createDefaultProject('Legacy source'), id: legacyId };
  saveProject(legacy, { source: 'sqlite', path: database, revision: 0 });
  const sourceId = 'duplicate-guard-source';
  const { receipt } = seedSource(database, sourceId);
  const beforeDenied = readFileSync(database);
  const flags = ['--sqlite-path', database, '--format=json'];
  const request = [
    'project',
    'duplicate',
    sourceId,
    'Denied copy',
    '--expected-revision',
    receipt.resultingRevision,
    '--idempotency-key',
    'denied-copy-key',
  ];
  const denied = await sandbox.run([...request, ...flags]);
  expect(denied.code).toBe(1);
  expect(denied.json()).toMatchObject({
    ok: false,
    error: {
      code: 'APPROVAL_REQUIRED',
      message: 'Project duplication requires explicit approval.',
      remediation: 'Review the source project and pass --apply to create the duplicate.',
    },
  });
  expect(readFileSync(database)).toEqual(beforeDenied);

  const absentProfile = sandbox.path('absent-profile.sqlite3');
  const absentResult = await sandbox.run([
    'project',
    'duplicate',
    'missing-project',
    'No copy',
    '--expected-revision',
    'revision-absent',
    '--idempotency-key',
    'absent-profile-key',
    '--apply',
    '--sqlite-path',
    absentProfile,
    '--format=json',
  ]);
  expect(absentResult.code).toBe(1);
  expect(absentResult.json()).toMatchObject({
    ok: false,
    error: { code: 'PROJECT_HEAD_NOT_FOUND' },
  });
  expect(() => readFileSync(absentProfile)).toThrow();

  const stale = await sandbox.run([
    ...request,
    '--expected-revision',
    'revision-stale',
    '--apply',
    ...flags,
  ]);
  expect(stale.code).toBe(1);
  expect(stale.json()).toMatchObject({
    ok: false,
    error: { code: 'STALE_REVISION', currentRevision: receipt.resultingRevision },
  });
  expect(readFileSync(database)).toEqual(beforeDenied);

  const missing = await sandbox.run([
    'project',
    'duplicate',
    'missing-native-source',
    'Missing copy',
    '--expected-revision',
    'revision-any',
    '--idempotency-key',
    'missing-copy-key',
    '--apply',
    ...flags,
  ]);
  expect(missing.code).toBe(1);
  expect(missing.json()).toMatchObject({ ok: false, error: { code: 'PROJECT_HEAD_NOT_FOUND' } });
  expect(readFileSync(database)).toEqual(beforeDenied);

  const legacyBefore = readFileSync(database);
  const legacyResult = await sandbox.run([
    'project',
    'duplicate',
    legacyId,
    'Legacy copy',
    '--expected-revision',
    'legacy-revision',
    '--idempotency-key',
    'legacy-copy-key',
    '--apply',
    ...flags,
  ]);
  expect(legacyResult.code).toBe(1);
  expect(legacyResult.json()).toMatchObject({
    ok: false,
    error: { code: 'PROJECT_DUPLICATE_LEGACY_UNSUPPORTED' },
  });
  expect(readFileSync(database)).toEqual(legacyBefore);

  const legacyOnlyDatabase = sandbox.path('legacy-only.sqlite3');
  saveProject(legacy, { source: 'sqlite', path: legacyOnlyDatabase, revision: 0 });
  const legacyOnlyBefore = readFileSync(legacyOnlyDatabase);
  const legacyOnlyResult = await sandbox.run([
    'project',
    'duplicate',
    legacyId,
    'Legacy copy',
    '--expected-revision',
    'legacy-revision',
    '--idempotency-key',
    'legacy-only-key',
    '--apply',
    '--sqlite-path',
    legacyOnlyDatabase,
    '--format=json',
  ]);
  expect(legacyOnlyResult.code).toBe(1);
  expect(legacyOnlyResult.json()).toMatchObject({
    ok: false,
    error: { code: 'PROJECT_DUPLICATE_LEGACY_UNSUPPORTED' },
  });
  expect(readFileSync(legacyOnlyDatabase)).toEqual(legacyOnlyBefore);
});

it('publishes native project duplicate syntax in command help', async () => {
  const help = await sandbox.run(['project', '--help']);
  expect(help.code, help.all).toBe(0);
  expect(help.out).toContain('duplicate <source-catalog-id> <title...>');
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
    },
  });
});
