import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createEmptyEditorProject, emptyLookInstancesDocument } from '@joy-media/project-schema';
import {
  createProjectFolder,
  materializeProjectFolderAsset,
  openProjectFolder,
  readLegacyProjectFenceMetadata,
  readSavedProjectHeadFromDatabase,
  SqliteProjectFolderCatalog,
  SqliteProjectHeadStore,
  verifyPreMigrationSqliteBackup,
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

function createDisposableLegacyV112Fixture(options: {
  readonly root: string;
  readonly projectId: string;
  readonly title: string;
  readonly mediaFileName: string;
  readonly mediaPayload: Buffer;
}) {
  const legacyDir = join(options.root, 'legacy');
  mkdirSync(legacyDir, { recursive: true });
  const mediaPath = join(legacyDir, options.mediaFileName);
  writeFileSync(mediaPath, options.mediaPayload);
  const mediaSha256 = createHash('sha256').update(options.mediaPayload).digest('hex');
  const assetId = `asset-${mediaSha256}`;
  const sourceDbPath = join(legacyDir, 'legacy-v112.sqlite');

  const { timeline, visual } = createEmptyEditorProject({
    projectId: options.projectId,
    title: options.title,
    now: '2026-01-15T10:00:00.000Z',
    width: 1280,
    height: 720,
    fps: 30,
  });

  const db = new DatabaseSync(sourceDbPath);
  try {
    db.exec('PRAGMA journal_mode = WAL');
    const headStore = new SqliteProjectHeadStore({ database: db });
    try {
      headStore.commit({
        projectId: options.projectId,
        requestKey: 'legacy-v112-seed',
        expectedRevision: null,
        policyDigest: 'legacy-v112',
        operationDigest: 'legacy-v112-op',
        bundle: {
          timeline,
          visual: {
            ...visual,
            legacyField: { v: '1.1.2', tags: ['fa', 'en'] },
            assets: {
              [assetId]: {
                id: assetId,
                kind: 'video',
                displayName: options.mediaFileName,
                sha256: mediaSha256,
                bytes: options.mediaPayload.byteLength,
                descriptor: {
                  mimeType: 'video/mp4',
                  durationUs: 1_000_000,
                  width: 1280,
                  height: 720,
                },
              },
            },
          } as typeof visual,
          lookInstances: emptyLookInstancesDocument(options.projectId),
        },
      });
    } finally {
      headStore.close();
    }
    db.exec(`CREATE TABLE IF NOT EXISTS local_assets (
      asset_id TEXT PRIMARY KEY,
      kind TEXT NOT NULL,
      display_name TEXT NOT NULL,
      sha256 TEXT NOT NULL,
      bytes INTEGER NOT NULL,
      stored_path TEXT,
      descriptor_json TEXT
    )`);
    db.prepare(
      'INSERT INTO local_assets (asset_id, kind, display_name, sha256, bytes, stored_path, descriptor_json) VALUES (?, ?, ?, ?, ?, ?, ?)',
    ).run(
      assetId,
      'video',
      options.mediaFileName,
      mediaSha256,
      options.mediaPayload.byteLength,
      options.mediaFileName,
      JSON.stringify({ mimeType: 'video/mp4' }),
    );
  } finally {
    db.close();
  }

  return { sourceDbPath, mediaPath, mediaSha256, assetId };
}

describe('CLI legacy v1.1.2 migration rollback and corrupt-input refusal (PORT-02-T3)', () => {
  it('migrates a disposable v1.1.2 fixture, verifies T1 backup before rollback, and preserves identity, media bindings, and backup bytes', async () => {
    const root = mkdtempSync(join(tmpdir(), 'joy-cli-port02-t3-'));
    roots.push(root);
    const projectId = '8a7b6c5d-4321-4abc-9def-0123456789ab';
    const mediaPayload = Buffer.from('disposable-v112-video-bytes');
    const fixtureData = createDisposableLegacyV112Fixture({
      root,
      projectId,
      title: 'CLI Migration Rollback',
      mediaFileName: 'sample-v112.bin',
      mediaPayload,
    });

    const projectsRoot = join(root, 'projects');
    const backupDir = join(root, 'backup');
    const catalogPath = join(root, 'profile-catalog.sqlite');
    const restoreDbPath = join(root, 'restored', 'legacy-restored.sqlite');
    mkdirSync(projectsRoot, { recursive: true });

    const sourceBytesBefore = readFileSync(fixtureData.sourceDbPath);

    // 1. Approval gate refuses migration without --apply and touches nothing.
    const deniedMigrate = await runJson([
      'project',
      'migrate',
      projectId,
      '--source-db',
      fixtureData.sourceDbPath,
      '--backup-dir',
      backupDir,
      '--projects-root',
      projectsRoot,
      '--idempotency-key',
      'migrate-denied-1',
      '--sqlite-path',
      catalogPath,
    ]);
    expect(deniedMigrate.code).toBe(1);
    expect(deniedMigrate.body).toMatchObject({ ok: false, error: { code: 'APPROVAL_REQUIRED' } });
    expect(existsSync(backupDir)).toBe(false);
    expect(existsSync(catalogPath)).toBe(false);
    expect(readdirSync(projectsRoot)).toEqual([]);

    // 2. Approved CLI migration creates verified T1 backup, .joyproj folder, and catalog pointer.
    const migrated = await runJson([
      'project',
      'migrate',
      projectId,
      '--source-db',
      fixtureData.sourceDbPath,
      '--backup-dir',
      backupDir,
      '--projects-root',
      projectsRoot,
      '--idempotency-key',
      'migrate-apply-1',
      '--apply',
      '--sqlite-path',
      catalogPath,
    ]);
    expect(migrated.code).toBe(0);
    expect(migrated.body).toMatchObject({
      ok: true,
      result: {
        kind: 'project-migrated',
        projectId,
        importedAssetIds: [fixtureData.assetId],
      },
    });
    const folderRoot = migrated.body.result.folderRoot as string;
    const backupManifestSha256 = migrated.body.result.backupManifestSha256 as string;
    const snapshotSha256 = migrated.body.result.snapshotSha256 as string;
    expect(migrated.body.result.sourceSha256).toBe(
      createHash('sha256').update(sourceBytesBefore).digest('hex'),
    );
    const fenceMetaAfterMigrate = readLegacyProjectFenceMetadata(
      fixtureData.sourceDbPath,
      projectId,
    );
    expect(fenceMetaAfterMigrate).toMatchObject({
      projectId,
      backupManifestSha256,
      migrationState: 'migrated',
    });
    expect(() => {
      const probeDb = new DatabaseSync(fixtureData.sourceDbPath);
      try {
        probeDb.prepare('DELETE FROM project_heads WHERE project_id = ?').run(projectId);
      } finally {
        probeDb.close();
      }
    }).toThrow(/JOY_LEGACY_PROJECT_FENCED/u);

    const statusBeforeRollback = await status([projectId, '--sqlite-path', catalogPath]);
    expect(statusBeforeRollback.code).toBe(0);
    expect(statusBeforeRollback.body).toMatchObject({
      ok: true,
      result: { projectId, status: 'found', title: 'CLI Migration Rollback' },
    });

    const backupSnapshotBytesBefore = readFileSync(join(backupDir, 'snapshot.sqlite'));
    const backupManifestBytesBefore = readFileSync(join(backupDir, 'backup-manifest.json'));

    // 3. Approval gate refuses rollback without --apply and preserves catalog + backup.
    const deniedRollback = await runJson([
      'project',
      'migrate-rollback',
      projectId,
      '--backup-dir',
      backupDir,
      '--expected-backup-digest',
      backupManifestSha256,
      '--restore-db',
      restoreDbPath,
      '--idempotency-key',
      'rollback-denied-1',
      '--sqlite-path',
      catalogPath,
    ]);
    expect(deniedRollback.code).toBe(1);
    expect(deniedRollback.body).toMatchObject({ ok: false, error: { code: 'APPROVAL_REQUIRED' } });
    expect(existsSync(restoreDbPath)).toBe(false);

    // 4. Approved CLI rollback verifies T1 backup, restores legacy DB, and unregisters catalog pointer.
    const rolledBack = await runJson([
      'project',
      'migrate-rollback',
      projectId,
      '--backup-dir',
      backupDir,
      '--expected-backup-digest',
      backupManifestSha256,
      '--restore-db',
      restoreDbPath,
      '--idempotency-key',
      'rollback-apply-1',
      '--apply',
      '--sqlite-path',
      catalogPath,
    ]);
    expect(rolledBack.code).toBe(0);
    expect(rolledBack.body).toMatchObject({
      ok: true,
      result: {
        kind: 'project-migration-rolled-back',
        projectId,
        backupManifestSha256,
        snapshotSha256,
        catalogUnregistered: true,
        unregisteredFolderRoot: folderRoot,
        preservedAssetIds: [fixtureData.assetId],
        restoredDbPath: restoreDbPath,
      },
    });

    // T1 backup bytes, fenced legacy DB state, restored DB snapshot, UUID, and folder media bindings stay intact.
    expect(readFileSync(join(backupDir, 'snapshot.sqlite'))).toEqual(backupSnapshotBytesBefore);
    expect(readFileSync(join(backupDir, 'backup-manifest.json'))).toEqual(
      backupManifestBytesBefore,
    );
    expect(readLegacyProjectFenceMetadata(fixtureData.sourceDbPath, projectId)).toEqual(
      fenceMetaAfterMigrate,
    );
    expect(createHash('sha256').update(readFileSync(restoreDbPath)).digest('hex')).toBe(
      snapshotSha256,
    );
    expect(
      verifyPreMigrationSqliteBackup(backupDir, { expectedManifestSha256: backupManifestSha256 })
        .manifestSha256,
    ).toBe(backupManifestSha256);

    const statusAfterRollback = await status([projectId, '--sqlite-path', catalogPath]);
    expect(statusAfterRollback.code).toBe(0);
    expect(statusAfterRollback.body).toMatchObject({
      ok: true,
      result: { projectId, status: 'missing', revision: null },
    });

    const catalogAfter = new SqliteProjectFolderCatalog(catalogPath, { readOnly: true });
    try {
      expect(catalogAfter.get(projectId)).toBeUndefined();
    } finally {
      catalogAfter.close();
    }

    const reopenedFolder = await openProjectFolder(folderRoot, projectId, 'read-only');
    expect(reopenedFolder.ok).toBe(true);
    if (reopenedFolder.ok) {
      try {
        const readHead = await withProjectFolderOperation(
          reopenedFolder.value,
          projectId,
          false,
          (db) => readSavedProjectHeadFromDatabase(db, projectId),
        );
        expect(readHead.ok && readHead.value?.projectId === projectId).toBe(true);
        const materialized = await materializeProjectFolderAsset(
          reopenedFolder.value,
          {
            id: fixtureData.assetId,
            kind: 'video',
            sha256: fixtureData.mediaSha256,
            bytes: mediaPayload.byteLength,
          },
          root,
        );
        expect(materialized.ok).toBe(true);
        if (materialized.ok) {
          expect(
            createHash('sha256').update(readFileSync(materialized.value.path)).digest('hex'),
          ).toBe(fixtureData.mediaSha256);
          await materialized.value.dispose();
        }
      } finally {
        await reopenedFolder.value.close();
      }
    }
  });

  it('refuses corrupt legacy input and corrupt or mismatched T1 backups non-destructively via CLI', async () => {
    const root = mkdtempSync(join(tmpdir(), 'joy-cli-port02-corrupt-'));
    roots.push(root);
    const projectId = '9a7b6c5d-4321-4abc-9def-0123456789ab';
    const projectsRoot = join(root, 'projects');
    const catalogPath = join(root, 'catalog.sqlite');
    mkdirSync(projectsRoot, { recursive: true });

    // 1. Corrupt non-SQLite legacy input is refused with typed error and zero catalog/folder creation.
    const corruptSourceDb = join(root, 'corrupt-v112.sqlite');
    writeFileSync(corruptSourceDb, 'corrupt-legacy-bytes-not-sqlite');
    const corruptBefore = readFileSync(corruptSourceDb);
    const corruptMigrate = await runJson([
      'project',
      'migrate',
      projectId,
      '--source-db',
      corruptSourceDb,
      '--backup-dir',
      join(root, 'backup-corrupt-input'),
      '--projects-root',
      projectsRoot,
      '--idempotency-key',
      'corrupt-migrate-1',
      '--apply',
      '--sqlite-path',
      catalogPath,
    ]);
    expect(corruptMigrate.code).toBe(1);
    expect(corruptMigrate.body).toMatchObject({
      ok: false,
      error: { code: 'PROJECT_MIGRATION_BACKUP_FAILED' },
    });
    expect(readFileSync(corruptSourceDb)).toEqual(corruptBefore);
    expect(existsSync(catalogPath)).toBe(false);
    expect(readdirSync(projectsRoot)).toEqual([]);

    // 2. Corrupt JSON inside valid SQLite DB is refused with PROJECT_FOLDER_DAMAGED before cutover.
    const corruptJsonDb = join(root, 'corrupt-json-v112.sqlite');
    {
      const db = new DatabaseSync(corruptJsonDb);
      db.exec(
        'CREATE TABLE project_heads (project_id TEXT PRIMARY KEY, revision TEXT NOT NULL, bundle_json TEXT NOT NULL)',
      );
      db.prepare('INSERT INTO project_heads VALUES (?, ?, ?)').run(projectId, 'rev-1', '{bad-json');
      db.close();
    }
    const corruptJsonMigrate = await runJson([
      'project',
      'migrate',
      projectId,
      '--source-db',
      corruptJsonDb,
      '--backup-dir',
      join(root, 'backup-corrupt-json'),
      '--projects-root',
      projectsRoot,
      '--idempotency-key',
      'corrupt-json-1',
      '--apply',
      '--sqlite-path',
      catalogPath,
    ]);
    expect(corruptJsonMigrate.code).toBe(1);
    expect(corruptJsonMigrate.body).toMatchObject({
      ok: false,
      error: { code: 'PROJECT_FOLDER_DAMAGED' },
    });
    expect(existsSync(catalogPath)).toBe(false);
    expect(readdirSync(projectsRoot)).toEqual([]);

    // 3. Migrate a valid fixture, then refuse rollback when T1 backup or expected digest is corrupt/mismatched.
    const fixtureData = createDisposableLegacyV112Fixture({
      root,
      projectId,
      title: 'Backup Tamper Refusal',
      mediaFileName: 'keep.bin',
      mediaPayload: Buffer.from('keep-this-media-intact'),
    });
    const validBackupDir = join(root, 'backup-valid');
    const validMigrate = await runJson([
      'project',
      'migrate',
      projectId,
      '--source-db',
      fixtureData.sourceDbPath,
      '--backup-dir',
      validBackupDir,
      '--projects-root',
      projectsRoot,
      '--idempotency-key',
      'valid-migrate-1',
      '--apply',
      '--sqlite-path',
      catalogPath,
    ]);
    expect(validMigrate.code).toBe(0);
    const folderRoot = validMigrate.body.result.folderRoot as string;
    const validManifestSha256 = validMigrate.body.result.backupManifestSha256 as string;
    const folderInventoryBefore = inventory(folderRoot);

    const tamperedBackupDir = join(root, 'backup-tampered');
    cpSync(validBackupDir, tamperedBackupDir, { recursive: true });
    writeFileSync(
      join(tamperedBackupDir, 'snapshot.sqlite'),
      Buffer.from('corrupt-backup-snapshot'),
    );
    const restoreAttemptPath = join(root, 'should-not-exist.sqlite');

    const tamperedRollback = await runJson([
      'project',
      'migrate-rollback',
      projectId,
      '--backup-dir',
      tamperedBackupDir,
      '--expected-backup-digest',
      validManifestSha256,
      '--restore-db',
      restoreAttemptPath,
      '--idempotency-key',
      'tampered-rollback-1',
      '--apply',
      '--sqlite-path',
      catalogPath,
    ]);
    expect(tamperedRollback.code).toBe(1);
    expect(tamperedRollback.body).toMatchObject({
      ok: false,
      error: { code: 'PROJECT_MIGRATION_BACKUP_FAILED' },
    });
    expect(existsSync(restoreAttemptPath)).toBe(false);
    expect(inventory(folderRoot)).toEqual(folderInventoryBefore);

    const wrongDigestRollback = await runJson([
      'project',
      'migrate-rollback',
      projectId,
      '--backup-dir',
      validBackupDir,
      '--expected-backup-digest',
      '0'.repeat(64),
      '--restore-db',
      restoreAttemptPath,
      '--idempotency-key',
      'wrong-digest-rollback-1',
      '--apply',
      '--sqlite-path',
      catalogPath,
    ]);
    expect(wrongDigestRollback.code).toBe(1);
    expect(wrongDigestRollback.body).toMatchObject({
      ok: false,
      error: { code: 'PROJECT_MIGRATION_BACKUP_FAILED' },
    });
    expect(existsSync(restoreAttemptPath)).toBe(false);
    expect(inventory(folderRoot)).toEqual(folderInventoryBefore);
    expect(verifyPreMigrationSqliteBackup(validBackupDir).manifestSha256).toBe(validManifestSha256);

    // Catalog binding remains intact after refused rollbacks.
    const statusStillFound = await status([projectId, '--sqlite-path', catalogPath]);
    expect(statusStillFound.code).toBe(0);
    expect(statusStillFound.body).toMatchObject({
      ok: true,
      result: { projectId, status: 'found', title: 'Backup Tamper Refusal' },
    });
  });

  it('refuses CLI rollback targeting folder media/db, WAL sidecars, or edited folders while preserving all state', async () => {
    const root = mkdtempSync(join(tmpdir(), 'joy-cli-port02-audit-'));
    roots.push(root);
    const projectId = 'aa7b6c5d-4321-4abc-9def-0123456789ab';
    const mediaPayload = Buffer.from('audit-preserved-media-payload');
    const fixtureData = createDisposableLegacyV112Fixture({
      root,
      projectId,
      title: 'CLI Rollback Audit',
      mediaFileName: 'audit-clip.bin',
      mediaPayload,
    });

    const projectsRoot = join(root, 'projects');
    const backupDir = join(root, 'backup');
    const catalogPath = join(root, 'profile-catalog.sqlite');
    mkdirSync(projectsRoot, { recursive: true });

    const migrated = await runJson([
      'project',
      'migrate',
      projectId,
      '--source-db',
      fixtureData.sourceDbPath,
      '--backup-dir',
      backupDir,
      '--projects-root',
      projectsRoot,
      '--idempotency-key',
      'audit-migrate-1',
      '--apply',
      '--sqlite-path',
      catalogPath,
    ]);
    expect(migrated.code).toBe(0);
    const folderRoot = migrated.body.result.folderRoot as string;
    const backupManifestSha256 = migrated.body.result.backupManifestSha256 as string;
    const folderRevision = migrated.body.result.revision as string;
    const folderInventoryBefore = inventory(folderRoot);
    const ownedOriginalPath = join(folderRoot, 'assets', `${fixtureData.mediaSha256}.bin`);

    // 1. Refuse --restore-db/--replace targeting project DB, owned media original, or catalog sidecar.
    for (const unsafeTarget of [
      join(folderRoot, 'project.sqlite'),
      ownedOriginalPath,
      `${catalogPath}-wal`,
    ]) {
      const unsafeRollback = await runJson([
        'project',
        'migrate-rollback',
        projectId,
        '--backup-dir',
        backupDir,
        '--expected-backup-digest',
        backupManifestSha256,
        '--restore-db',
        unsafeTarget,
        '--replace',
        '--idempotency-key',
        'audit-unsafe-target',
        '--apply',
        '--sqlite-path',
        catalogPath,
      ]);
      expect(unsafeRollback.code).toBe(1);
      expect(unsafeRollback.body).toMatchObject({
        ok: false,
        error: { code: 'PROJECT_FOLDER_UNSAFE_PATH' },
      });
    }
    expect(inventory(folderRoot)).toEqual(folderInventoryBefore);

    // 2. Refuse --restore-db/--replace targeting an existing database with WAL/SHM sidecars.
    const liveWalTarget = join(root, 'concurrent-live.sqlite');
    {
      const db = new DatabaseSync(liveWalTarget);
      try {
        db.exec(
          "PRAGMA journal_mode = WAL; CREATE TABLE notes (k TEXT); INSERT INTO notes VALUES ('live');",
        );
      } finally {
        db.close();
      }
    }
    writeFileSync(`${liveWalTarget}-wal`, Buffer.from('live-uncheckpointed-wal'));
    writeFileSync(`${liveWalTarget}-shm`, Buffer.from('live-shm'));
    const liveBytesBefore = readFileSync(liveWalTarget);
    const liveWalBefore = readFileSync(`${liveWalTarget}-wal`);
    const liveShmBefore = readFileSync(`${liveWalTarget}-shm`);

    const walRefused = await runJson([
      'project',
      'migrate-rollback',
      projectId,
      '--backup-dir',
      backupDir,
      '--expected-backup-digest',
      backupManifestSha256,
      '--restore-db',
      liveWalTarget,
      '--replace',
      '--idempotency-key',
      'audit-wal-refused',
      '--apply',
      '--sqlite-path',
      catalogPath,
    ]);
    expect(walRefused.code).toBe(1);
    expect(walRefused.body).toMatchObject({
      ok: false,
      error: { code: 'PROJECT_FOLDER_BUSY' },
    });
    expect(readFileSync(liveWalTarget)).toEqual(liveBytesBefore);
    expect(readFileSync(`${liveWalTarget}-wal`)).toEqual(liveWalBefore);
    expect(readFileSync(`${liveWalTarget}-shm`)).toEqual(liveShmBefore);

    // 3. Edit the migrated folder via CLI rename, then refuse rollback without unregistering.
    const renamed = await runJson([
      'project',
      'rename',
      projectId,
      'CLI Edited After Migration',
      '--expected-revision',
      folderRevision,
      '--idempotency-key',
      'audit-rename-1',
      '--apply',
      '--sqlite-path',
      catalogPath,
    ]);
    expect(renamed.code).toBe(0);

    const freshRestoreTarget = join(root, 'restored', 'after-edit-refused.sqlite');
    const editedRollback = await runJson([
      'project',
      'migrate-rollback',
      projectId,
      '--backup-dir',
      backupDir,
      '--expected-backup-digest',
      backupManifestSha256,
      '--restore-db',
      freshRestoreTarget,
      '--idempotency-key',
      'audit-edited-rollback',
      '--apply',
      '--sqlite-path',
      catalogPath,
    ]);
    expect(editedRollback.code).toBe(1);
    expect(editedRollback.body).toMatchObject({
      ok: false,
      error: { code: 'PROJECT_FOLDER_CHANGED' },
    });
    expect(existsSync(freshRestoreTarget)).toBe(false);

    const statusAfterEditRefusal = await status([projectId, '--sqlite-path', catalogPath]);
    expect(statusAfterEditRefusal.code).toBe(0);
    expect(statusAfterEditRefusal.body).toMatchObject({
      ok: true,
      result: { projectId, status: 'found', title: 'CLI Edited After Migration' },
    });
    expect(readFileSync(ownedOriginalPath)).toEqual(mediaPayload);
  });

  it('refuses CLI migration when legacy DB is actively locked by a writer (Part 1)', async () => {
    const root = mkdtempSync(join(tmpdir(), 'joy-cli-port02-locked-'));
    roots.push(root);
    const projectId = 'ba7b6c5d-4321-4abc-9def-0123456789ab';
    const fixtureData = createDisposableLegacyV112Fixture({
      root,
      projectId,
      title: 'CLI Locked Source',
      mediaFileName: 'locked.bin',
      mediaPayload: Buffer.from('locked-legacy-bytes'),
    });
    const sourceBefore = readFileSync(fixtureData.sourceDbPath);
    const catalogPath = join(root, 'locked-catalog.sqlite');

    const lockHolder = spawn(
      process.execPath,
      [
        '-e',
        `
      const { DatabaseSync } = require('node:sqlite');
      const db = new DatabaseSync(process.argv[1]);
      db.exec('BEGIN IMMEDIATE');
      process.stdout.write('locked\\n');
      process.stdin.resume();
      process.stdin.on('end', () => { try { db.exec('ROLLBACK'); } catch {} db.close(); process.exit(0); });
    `,
        fixtureData.sourceDbPath,
      ],
      { stdio: ['pipe', 'pipe', 'pipe'] },
    );
    const exit = once(lockHolder, 'exit');
    try {
      const [ready] = await once(lockHolder.stdout, 'data');
      expect(String(ready).trim()).toBe('locked');
      const lockedMigrate = await runJson([
        'project',
        'migrate',
        projectId,
        '--source-db',
        fixtureData.sourceDbPath,
        '--backup-dir',
        join(root, 'backup-locked'),
        '--projects-root',
        join(root, 'projects'),
        '--idempotency-key',
        'locked-migrate-1',
        '--apply',
        '--sqlite-path',
        catalogPath,
      ]);
      expect(lockedMigrate.code).toBe(1);
      expect(lockedMigrate.body).toMatchObject({
        ok: false,
        error: { code: 'PROJECT_FOLDER_BUSY' },
      });
      expect(readFileSync(fixtureData.sourceDbPath)).toEqual(sourceBefore);
      expect(existsSync(catalogPath)).toBe(false);
    } finally {
      lockHolder.stdin.end();
      await exit;
    }
  });

  it('enforces detect-refuse-preserve on CLI rollback for divergent --source-db and preserves V12-32 unknown claims', async () => {
    const root = mkdtempSync(join(tmpdir(), 'joy-cli-port02-preserve-'));
    roots.push(root);
    const projectId = 'ca7b6c5d-4321-4abc-9def-0123456789ab';
    const mediaPayload = Buffer.from('cli-v12-32-media');
    const fixtureData = createDisposableLegacyV112Fixture({
      root,
      projectId,
      title: 'CLI Preserve Both',
      mediaFileName: 'preserve.bin',
      mediaPayload,
    });
    const backupDir = join(root, 'backup');
    const projectsRoot = join(root, 'projects');
    const catalogPath = join(root, 'catalog.sqlite');

    const migrated = await runJson([
      'project',
      'migrate',
      projectId,
      '--source-db',
      fixtureData.sourceDbPath,
      '--backup-dir',
      backupDir,
      '--projects-root',
      projectsRoot,
      '--idempotency-key',
      'preserve-migrate-1',
      '--apply',
      '--sqlite-path',
      catalogPath,
    ]);
    expect(migrated.code).toBe(0);
    const folderRoot = migrated.body.result.folderRoot as string;
    const backupManifestSha256 = migrated.body.result.backupManifestSha256 as string;

    // Verify unknown legacyField and single canonical UUID survived into migrated folder.
    const opened = await openProjectFolder(folderRoot, projectId, 'read-only');
    expect(opened.ok).toBe(true);
    if (opened.ok) {
      try {
        const head = await withProjectFolderOperation(opened.value, projectId, false, (db) =>
          readSavedProjectHeadFromDatabase(db, projectId),
        );
        expect(head.ok).toBe(true);
        if (head.ok && head.value) {
          expect(head.value.projectId).toBe(projectId);
          expect(
            (head.value.bundle.visual as unknown as Record<string, unknown>)['legacyField'],
          ).toEqual({ v: '1.1.2', tags: ['fa', 'en'] });
        }
      } finally {
        await opened.value.close();
      }
    }

    // Simulate non-cooperating post-fence write dropping a fence trigger and mutating sourceDbPath.
    const rogue = new DatabaseSync(fixtureData.sourceDbPath);
    try {
      rogue.exec('DROP TRIGGER joy_legacy_fence_project_heads_update');
      rogue
        .prepare(
          "UPDATE project_heads SET bundle_json = json_set(bundle_json, '$.rogueCliEdit', 'diverged') WHERE project_id = ?",
        )
        .run(projectId);
    } finally {
      rogue.close();
    }

    const restoreAttemptPath = join(root, 'restored', 'should-not-exist.sqlite');
    const divergedRollback = await runJson([
      'project',
      'migrate-rollback',
      projectId,
      '--backup-dir',
      backupDir,
      '--expected-backup-digest',
      backupManifestSha256,
      '--source-db',
      fixtureData.sourceDbPath,
      '--restore-db',
      restoreAttemptPath,
      '--idempotency-key',
      'preserve-rollback-1',
      '--apply',
      '--sqlite-path',
      catalogPath,
    ]);
    expect(divergedRollback.code).toBe(1);
    expect(divergedRollback.body).toMatchObject({
      ok: false,
      error: { code: 'PROJECT_FOLDER_CHANGED' },
    });
    expect(existsSync(restoreAttemptPath)).toBe(false);

    // Omitting --source-db STILL catches post-fence divergence via catalog source_identity and refuses destructive rollback.
    const omittedSourceRollback = await runJson([
      'project',
      'migrate-rollback',
      projectId,
      '--backup-dir',
      backupDir,
      '--expected-backup-digest',
      backupManifestSha256,
      '--restore-db',
      restoreAttemptPath,
      '--idempotency-key',
      'preserve-rollback-omitted-1',
      '--apply',
      '--sqlite-path',
      catalogPath,
    ]);
    expect(omittedSourceRollback.code).toBe(1);
    expect(omittedSourceRollback.body).toMatchObject({
      ok: false,
      error: { code: 'PROJECT_FOLDER_CHANGED' },
    });
    expect(existsSync(restoreAttemptPath)).toBe(false);

    // Both generations remain intact and readable.
    const statusAfter = await runJson([
      'project',
      'status',
      projectId,
      '--sqlite-path',
      catalogPath,
    ]);
    expect(statusAfter.code).toBe(0);
    expect(statusAfter.body).toMatchObject({ ok: true, result: { projectId, status: 'found' } });
    const rogueRead = new DatabaseSync(fixtureData.sourceDbPath, { readOnly: true });
    try {
      const row = rogueRead
        .prepare('SELECT bundle_json FROM project_heads WHERE project_id = ?')
        .get(projectId) as { bundle_json: string };
      expect(JSON.parse(row.bundle_json).rogueCliEdit).toBe('diverged');
    } finally {
      rogueRead.close();
    }
    expect(readFileSync(fixtureData.mediaPath)).toEqual(mediaPayload);
  });
});
