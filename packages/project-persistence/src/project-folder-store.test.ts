import { createHash } from 'node:crypto';
import { cpSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import { createEmptyEditorProject, emptyLookInstancesDocument } from '@joy-media/project-schema';
import { SqliteProjectFolderCatalog } from './project-folder-catalog.js';
import {
  migrateLegacyProjectToFolder,
  rollbackLegacyProjectMigration,
} from './project-folder-migration.js';
import { materializeProjectFolderAsset } from './project-folder-resolver.js';
import { createProjectFolder, resumeProjectFolder, captureProjectFolderBinding, openProjectFolder, openProjectFolderDiscover, inspectProjectFolder, projectFolderName, withProjectFolderOperation } from './project-folder-store.js';
import { readSavedProjectHeadFromDatabase, SqliteProjectHeadStore } from './project-head-store.js';
import { verifyPreMigrationSqliteBackup } from './sqlite-backup.js';

const dirs: string[] = [];
function fixture(): string { const path = mkdtempSync(join(tmpdir(), 'joy-folder-')); dirs.push(path); return path; }
afterEach(() => { for (const path of dirs.splice(0)) rmSync(path, {recursive:true, force:true}); });

describe('project folder identity', () => {
  it('creates a Unicode folder, refuses another writer, and reopens closed folder', async () => {
    const parent = fixture();
    const created = await createProjectFolder(parent, 'پروژه', 'project-1');
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    expect(created.value.root).toContain('پروژه-');
    expect(created.value.root.endsWith('.joyproj')).toBe(true);
    const busy = await openProjectFolder(created.value.root, 'project-1', 'write');
    expect(busy).toMatchObject({ok:false,code:'busy'});
    const readWhileWriting = await openProjectFolder(created.value.root, 'other', 'read-only');
    expect(readWhileWriting).toMatchObject({ok:false,code:'busy'});
    await created.value.close();
    const wrong = await openProjectFolder(created.value.root, 'other', 'read-only');
    expect(wrong).toMatchObject({ok:false,code:'wrong-project'});
    const opened = await openProjectFolder(created.value.root, 'project-1', 'write');
    expect(opened.ok).toBe(true);
    if (opened.ok) await opened.value.close();
  });

  it('keeps v1 folders readable and refuses creation identity adoption', async () => {
    const parent=fixture();
    expect(projectFolderName('Same','one')).not.toBe(projectFolderName('Same','two'));
    const created=await createProjectFolder(parent,'Same','one',{token:'token',operationDigest:'digest'});
    if(!created.ok) throw new Error(created.message);
    const root=created.value.root;
    const dropped=await withProjectFolderOperation(created.value,'one',true,db=>db.exec('DROP TABLE joy_folder_creation'));
    expect(dropped.ok).toBe(true);
    await created.value.close();
    const normal=await openProjectFolder(root,'one','read-only');
    expect(normal.ok).toBe(true);
    if(normal.ok) await normal.value.close();
    const adopt=await openProjectFolder(root,'one','read-only',{token:'token',operationDigest:'digest'});
    expect(adopt).toMatchObject({ok:false,code:'wrong-project'});
  });

  it('resumes only a matching reserved skeleton and preserves unmarked partials', async () => {
    const parent=fixture(), creation={token:'request',operationDigest:'digest'};
    let reserved:import('./project-folder-store.js').ProjectFolderBinding|undefined;
    const interrupted=await createProjectFolder(parent,'Interrupted','p',creation,binding=>{reserved=binding;throw new Error('stop before marker');});
    expect(interrupted).toMatchObject({ok:false,code:'recovery',recovery:{projectId:'p',operationId:'request'}});
    if(interrupted.ok || !reserved || !interrupted.recovery) throw new Error('missing recovery details');
    const incomplete=interrupted.recovery.path;
    const inventory=()=>Object.fromEntries(readdirSync(incomplete,{recursive:true,withFileTypes:true})
      .filter(x=>x.isFile()).map(x=>{const file=join(x.parentPath,x.name);
        return [file.slice(incomplete.length),createHash('sha256').update(readFileSync(file)).digest('hex')];}));
    const before=inventory();
    expect(await resumeProjectFolder(incomplete,'p',creation,reserved)).toMatchObject({ok:false,code:'recovery'});
    expect(inventory()).toEqual(before);
    writeFileSync(join(incomplete,'project.sqlite-wal'),'uncheckpointed');
    const pending=inventory();
    expect(await resumeProjectFolder(incomplete,'p',creation,reserved)).toMatchObject({ok:false,code:'recovery'});
    expect(inventory()).toEqual(pending);

    const created=await createProjectFolder(parent,'Recoverable','q',creation);
    if(!created.ok) throw new Error(created.message);
    const root=created.value.root;
    const binding=captureProjectFolderBinding(created.value);
    if(!binding.ok) throw new Error(binding.message);
    try {
      const drop=await withProjectFolderOperation(created.value,'q',true,db=>db.exec('DROP TABLE joy_folder_metadata'));
      expect(drop.ok).toBe(true);
    } finally { await created.value.close(); }
    const copy=join(parent,'copy.joyproj'); cpSync(root,copy,{recursive:true});
    expect(await resumeProjectFolder(copy,'q',creation,binding.value)).toMatchObject({ok:false,code:'changed'});
    const resumed=await resumeProjectFolder(root,'q',creation,binding.value);
    if(!resumed.ok) throw new Error(resumed.message);
    await resumed.value.close();
  });

  it('releases its writer guard even when the canonical database close fails', async () => {
    const parent=fixture();
    const opened=await createProjectFolder(parent,'Close failure','p');
    if(!opened.ok) throw new Error(opened.message);
    const root=opened.value.root;
    await withProjectFolderOperation(opened.value,'p',true,db=>db.close());
    await expect(opened.value.close()).rejects.toThrow();
    const retried=await openProjectFolder(root,'p','write');
    if(!retried.ok) throw new Error(retried.message);
    await retried.value.close();
  });

  it('inspects a closed folder without changing its inventory or bytes', async () => {
    const parent=fixture();
    const created=await createProjectFolder(parent,'Inspect','p');
    if(!created.ok) throw new Error(created.message);
    const root=created.value.root;
    await created.value.close();
    const inventory=()=>Object.fromEntries(readdirSync(root,{recursive:true,withFileTypes:true})
      .filter(x=>x.isFile()).map(x=>{const file=join(x.parentPath,x.name);
        return [file.slice(root.length),createHash('sha256').update(readFileSync(file)).digest('hex')];}));
    const before=inventory();
    const inspected=await inspectProjectFolder(root);
    expect(inspected).toMatchObject({ok:true,value:{projectId:'p'}});
    expect(inventory()).toEqual(before);
    const discovered=await openProjectFolderDiscover(root,'read-only');
    if(!discovered.ok) throw new Error(discovered.message);
    expect(discovered.value.projectId).toBe('p');
    await discovered.value.close();
    expect(inventory()).toEqual(before);
    writeFileSync(join(root,'project.sqlite-wal'),'pending');
    const withJournal=inventory();
    expect(await inspectProjectFolder(root)).toMatchObject({ok:false,code:'busy'});
    expect(inventory()).toEqual(withJournal);
  });

  it('reports a corrupt database without modifying it during inspection', async () => {
    const parent = fixture();
    const created = await createProjectFolder(parent, 'Project', 'p');
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    const {root,databasePath} = created.value;
    await created.value.close();
    writeFileSync(databasePath, 'broken');
    const before = readFileSync(databasePath);
    expect(await openProjectFolder(root, 'p', 'read-only')).toMatchObject({ok:false,code:'damaged'});
    expect(readFileSync(databasePath)).toEqual(before);
  });
});

function sha256OfFile(filePath: string): string {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex');
}

function createLegacyV112Database(options: {
  readonly dbPath: string;
  readonly projectId: string;
  readonly title: string;
  readonly mediaPath: string;
  readonly unknownNested: Record<string, unknown>;
  readonly pinUncheckpointedWal?: boolean;
}): {
  readonly assetId: string;
  readonly mediaSha256: string;
  readonly mediaBytes: number;
  readonly walPin?: DatabaseSync;
} {
  const mediaContent = readFileSync(options.mediaPath);
  const mediaSha256 = createHash('sha256').update(mediaContent).digest('hex');
  const mediaBytes = mediaContent.byteLength;
  const assetId = 'legacy-asset-video-1';
  const { timeline, visual } = createEmptyEditorProject({
    projectId: options.projectId,
    title: options.title,
    now: '2026-01-15T10:00:00.000Z',
    width: 1280,
    height: 720,
    fps: 30,
  });

  const bundleWithUnknownAndMedia = {
    timeline,
    visual: {
      ...visual,
      assets: {
        [assetId]: {
          id: assetId,
          kind: 'video' as const,
          displayName: 'legacy-sample.mp4',
          sha256: mediaSha256,
          bytes: mediaBytes,
          descriptor: { mimeType: 'video/mp4', durationUs: 2_000_000, width: 1280, height: 720 },
          customAssetTag: { preserved: true, layer: 'asset-level' },
        },
      },
      legacyUnknownRoot: options.unknownNested,
    },
    lookInstances: emptyLookInstancesDocument(options.projectId),
    bundleCustomMeta: { migratedFrom: 'v1.1.2', nested: { flags: [1, 2, 3] } },
  };

  const db = new DatabaseSync(options.dbPath);
  let walPin: DatabaseSync | undefined;
  try {
    db.exec('PRAGMA journal_mode = WAL');
    db.exec(`CREATE TABLE IF NOT EXISTS local_assets (
      asset_id TEXT PRIMARY KEY,
      kind TEXT NOT NULL,
      display_name TEXT NOT NULL,
      sha256 TEXT NOT NULL,
      bytes INTEGER NOT NULL,
      stored_path TEXT,
      created_at TEXT NOT NULL,
      descriptor_json TEXT,
      internal INTEGER NOT NULL DEFAULT 0
    )`);
    db.prepare(
      `INSERT INTO local_assets (asset_id, kind, display_name, sha256, bytes, stored_path, created_at, descriptor_json, internal)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0)`,
    ).run(
      assetId,
      'video',
      'legacy-sample.mp4',
      mediaSha256,
      mediaBytes,
      options.mediaPath,
      '2026-01-15T10:00:00.000Z',
      JSON.stringify({ mimeType: 'video/mp4', durationUs: 2_000_000, width: 1280, height: 720 }),
    );

    if (options.pinUncheckpointedWal) {
      db.exec('PRAGMA wal_autocheckpoint = 0');
      walPin = new DatabaseSync(options.dbPath);
      walPin.exec('PRAGMA wal_autocheckpoint = 0');
      walPin.prepare('SELECT 1 FROM sqlite_schema LIMIT 1').get();
    }

    const headStore = new SqliteProjectHeadStore({ database: db });
    try {
      headStore.commit({
        projectId: options.projectId,
        requestKey: 'legacy-initial-save',
        expectedRevision: null,
        policyDigest: 'legacy-v112',
        operationDigest: 'legacy-v112-save',
        bundle: bundleWithUnknownAndMedia as never,
      });
    } finally {
      headStore.close();
    }
    if (walPin !== undefined) {
      walPin.exec('BEGIN');
      walPin.prepare('SELECT COUNT(*) AS count FROM project_heads').get();
    }
  } finally {
    db.close();
  }

  return { assetId, mediaSha256, mediaBytes, ...(walPin ? { walPin } : {}) };
}

describe('legacy v1.1.2 to v1.1.4 project folder migration (PORT-02-T2)', () => {
  it('migrates preserving canonical UUID, nested unknown JSON fields, media bindings, legacy source hash, and verified T1 backup', async () => {
    const root = fixture();
    const legacyDir = join(root, 'legacy');
    const projectsRoot = join(root, 'projects');
    const backupDir = join(root, 'backup');
    const catalogPath = join(root, 'catalog.sqlite');
    const mediaPath = join(legacyDir, 'sample-video.bin');
    const sourceDbPath = join(legacyDir, 'legacy-v112.sqlite');
    mkdirSync(legacyDir, { recursive: true });
    mkdirSync(projectsRoot, { recursive: true });
    writeFileSync(mediaPath, Buffer.from('legacy-video-payload-bytes-v112'));

    const canonicalUuid = '550e8400-e29b-41d4-a716-446655440000';
    const unknownNested = {
      pluginVersion: '1.1.2',
      deep: { enabled: true, tags: ['color', 'rtl'], counts: { passes: 3 } },
    };

    const legacy = createLegacyV112Database({
      dbPath: sourceDbPath,
      projectId: canonicalUuid,
      title: 'Legacy Project',
      mediaPath,
      unknownNested,
      pinUncheckpointedWal: true,
    });

    try {
      const sourceHashBefore = sha256OfFile(sourceDbPath);
      const sourceWalPath = `${sourceDbPath}-wal`;
      expect(existsSync(sourceWalPath)).toBe(true);
      expect(statSync(sourceWalPath).size).toBeGreaterThan(0);
      const sourceWalHashBefore = sha256OfFile(sourceWalPath);

      const migrated = await migrateLegacyProjectToFolder({
        sourceDbPath,
        projectId: canonicalUuid,
        backupDir,
        projectsRoot,
        catalogPath,
      });

      expect(migrated.ok).toBe(true);
      if (!migrated.ok) return;

      // Canonical UUID preserved across result, folder inspection, reopened document, and catalog.
      expect(migrated.value.projectId).toBe(canonicalUuid);
      expect(migrated.value.sourceSha256).toBe(sourceHashBefore);
      expect(migrated.value.importedAssetIds).toEqual([legacy.assetId]);

      // Legacy source DB and WAL bytes must remain completely untouched.
      expect(sha256OfFile(sourceDbPath)).toBe(sourceHashBefore);
      expect(sha256OfFile(sourceWalPath)).toBe(sourceWalHashBefore);

      // Verified T1 backup remains valid and intact.
      const verifiedBackup = verifyPreMigrationSqliteBackup(migrated.value.backupDir, {
        expectedManifestSha256: migrated.value.backupManifestSha256,
      });
      expect(verifiedBackup.manifestSha256).toBe(migrated.value.backupManifestSha256);

      // Close source WAL connection and verify destination folder is self-contained & reopenable.
      legacy.walPin?.close();

      const inspected = await inspectProjectFolder(migrated.value.folderRoot);
      expect(inspected).toEqual({ ok: true, value: { projectId: canonicalUuid } });

      const reopened = await openProjectFolder(migrated.value.folderRoot, canonicalUuid, 'read-only');
      expect(reopened.ok).toBe(true);
      if (!reopened.ok) return;
      try {
        const readHead = await withProjectFolderOperation(reopened.value, canonicalUuid, false, (db) =>
          readSavedProjectHeadFromDatabase(db, canonicalUuid),
        );
        expect(readHead.ok).toBe(true);
        if (!readHead.ok) return;
        expect(readHead.value?.projectId).toBe(canonicalUuid);
        expect(readHead.value?.bundle.timeline.id).toBe(canonicalUuid);
        expect(readHead.value?.bundle.visual.id).toBe(canonicalUuid);
        expect(readHead.value?.bundle.lookInstances.id).toBe(canonicalUuid);

        // Nested unknown JSON fields preserved losslessly.
        const visualRecord = readHead.value?.bundle.visual as unknown as Record<string, unknown>;
        const bundleRecord = readHead.value?.bundle as unknown as Record<string, unknown>;
        expect(visualRecord['legacyUnknownRoot']).toEqual(unknownNested);
        expect((visualRecord['assets'] as Record<string, Record<string, unknown>>)[legacy.assetId]?.['customAssetTag']).toEqual({
          preserved: true,
          layer: 'asset-level',
        });
        expect(bundleRecord['bundleCustomMeta']).toEqual({
          migratedFrom: 'v1.1.2',
          nested: { flags: [1, 2, 3] },
        });

        // Media binding preserved and self-contained inside destination folder even after removing original source media.
        rmSync(mediaPath);
        const materialized = await materializeProjectFolderAsset(
          reopened.value,
          { id: legacy.assetId, kind: 'video', sha256: legacy.mediaSha256, bytes: legacy.mediaBytes },
          root,
        );
        expect(materialized.ok).toBe(true);
        if (materialized.ok) {
          expect(sha256OfFile(materialized.value.path)).toBe(legacy.mediaSha256);
          await materialized.value.dispose();
        }
      } finally {
        await reopened.value.close();
      }

      // Catalog entry identifies the exact same canonical UUID and verified folder binding.
      const catalog = new SqliteProjectFolderCatalog(catalogPath, { readOnly: true });
      try {
        const entry = catalog.get(canonicalUuid);
        expect(entry).toEqual({
          projectId: canonicalUuid,
          root: migrated.value.folderRoot,
          binding: migrated.value.binding,
        });
      } finally {
        catalog.close();
      }
    } finally {
      try {
        legacy.walPin?.close();
      } catch {
        // Ignore cleanup close error.
      }
    }
  });

  it('switches the catalog pointer only after a complete, verified folder is ready', async () => {
    const root = fixture();
    const legacyDir = join(root, 'legacy');
    const projectsRoot = join(root, 'projects');
    const backupDir = join(root, 'backup');
    const catalogPath = join(root, 'catalog.sqlite');
    const mediaPath = join(legacyDir, 'clip.bin');
    const sourceDbPath = join(legacyDir, 'legacy.sqlite');
    mkdirSync(legacyDir, { recursive: true });
    mkdirSync(projectsRoot, { recursive: true });
    writeFileSync(mediaPath, Buffer.from('catalog-ordering-check'));

    const projectId = '7b6b5c4d-1111-4222-8333-444455556666';
    createLegacyV112Database({
      dbPath: sourceDbPath,
      projectId,
      title: 'Ordering Check',
      mediaPath,
      unknownNested: { orderCheck: { ok: true } },
    });

    let cutoverChecked = false;
    const migrated = await migrateLegacyProjectToFolder({
      sourceDbPath,
      projectId,
      backupDir,
      projectsRoot,
      catalogPath,
      beforeCatalogCutover: async ({ folderRoot }) => {
        cutoverChecked = true;
        // Catalog must not exist / must not point to the folder before cutover.
        expect(existsSync(catalogPath)).toBe(false);
        // Meanwhile the destination folder is already complete, closed, and reopenable.
        expect(await inspectProjectFolder(folderRoot)).toEqual({ ok: true, value: { projectId } });
        const reopened = await openProjectFolder(folderRoot, projectId, 'read-only');
        expect(reopened.ok).toBe(true);
        if (reopened.ok) {
          const head = await withProjectFolderOperation(reopened.value, projectId, false, (db) =>
            readSavedProjectHeadFromDatabase(db, projectId),
          );
          expect(head.ok && head.value?.projectId === projectId).toBe(true);
          await reopened.value.close();
        }
      },
    });

    expect(cutoverChecked).toBe(true);
    expect(migrated.ok).toBe(true);
    if (!migrated.ok) return;

    const catalog = new SqliteProjectFolderCatalog(catalogPath, { readOnly: true });
    try {
      expect(catalog.get(projectId)?.root).toBe(migrated.value.folderRoot);
    } finally {
      catalog.close();
    }
  });

  it('leaves original catalog pointer and legacy source unchanged on simulated failure and does not publish a partial destination', async () => {
    const root = fixture();
    const legacyDir = join(root, 'legacy');
    const projectsRoot = join(root, 'projects');
    const catalogPath = join(root, 'catalog.sqlite');
    const mediaPath = join(legacyDir, 'clip.bin');
    const sourceDbPath = join(legacyDir, 'legacy.sqlite');
    mkdirSync(legacyDir, { recursive: true });
    mkdirSync(projectsRoot, { recursive: true });
    writeFileSync(mediaPath, Buffer.from('failure-immutability-media'));

    // Seed an existing catalog entry to prove original catalog pointers stay untouched.
    const existingId = 'existing-project-0';
    const existingFolder = await createProjectFolder(projectsRoot, 'Existing', existingId);
    expect(existingFolder.ok).toBe(true);
    if (!existingFolder.ok) return;
    const existingBinding = captureProjectFolderBinding(existingFolder.value);
    await existingFolder.value.close();
    expect(existingBinding.ok).toBe(true);
    if (!existingBinding.ok) return;

    const seedCatalog = new SqliteProjectFolderCatalog(catalogPath);
    seedCatalog.setProjectsRoot(projectsRoot);
    expect(
      seedCatalog.register({
        projectId: existingId,
        root: existingFolder.value.root,
        binding: existingBinding.value,
      }),
    ).toEqual({ kind: 'registered' });
    const catalogBeforeList = seedCatalog.list();
    seedCatalog.close();

    const catalogHashBefore = sha256OfFile(catalogPath);

    const legacyUuid = '9c8d7e6f-aaaa-4bbb-8ccc-ddddeeeeffff';
    createLegacyV112Database({
      dbPath: sourceDbPath,
      projectId: legacyUuid,
      title: 'Partial Failure',
      mediaPath,
      unknownNested: { keep: { v: 1 } },
    });
    const sourceHashBefore = sha256OfFile(sourceDbPath);

    // Case A: fail mid-folder population before head commit (leaves partial folder on disk).
    const partialBackupDir = join(root, 'backup-partial');
    let partialRoot = '';
    const partialFailure = await migrateLegacyProjectToFolder({
      sourceDbPath,
      projectId: legacyUuid,
      backupDir: partialBackupDir,
      projectsRoot,
      catalogPath,
      beforeHeadCommit: ({ folderRoot }) => {
        partialRoot = folderRoot;
        throw new Error('simulated crash before head commit');
      },
    });

    expect(partialFailure.ok).toBe(false);
    if (partialFailure.ok) return;
    expect(partialFailure.recovery?.path).toBe(partialRoot);
    expect(partialFailure.backup?.backupDir).toBe(partialBackupDir);
    expect(sha256OfFile(sourceDbPath)).toBe(sourceHashBefore);
    expect(sha256OfFile(catalogPath)).toBe(catalogHashBefore);
    expect(verifyPreMigrationSqliteBackup(partialBackupDir).manifestSha256).toBe(
      partialFailure.backup?.manifestSha256,
    );

    const catalogAfterPartial = new SqliteProjectFolderCatalog(catalogPath, { readOnly: true });
    try {
      expect(catalogAfterPartial.list()).toEqual(catalogBeforeList);
      expect(catalogAfterPartial.get(legacyUuid)).toBeUndefined();
    } finally {
      catalogAfterPartial.close();
    }

    // Partial folder must not contain a valid migrated head.
    const partialOpen = await openProjectFolder(partialRoot, legacyUuid, 'read-only');
    expect(partialOpen.ok).toBe(true);
    if (partialOpen.ok) {
      const partialHead = await withProjectFolderOperation(partialOpen.value, legacyUuid, false, (db) =>
        readSavedProjectHeadFromDatabase(db, legacyUuid),
      );
      expect(partialHead).toEqual({ ok: true, value: undefined });
      await partialOpen.value.close();
    }

    // Clean up partial folder for Case B, then simulate failure right before catalog cutover.
    rmSync(partialRoot, { recursive: true, force: true });
    const cutoverBackupDir = join(root, 'backup-cutover');
    const cutoverFailure = await migrateLegacyProjectToFolder({
      sourceDbPath,
      projectId: legacyUuid,
      backupDir: cutoverBackupDir,
      projectsRoot,
      catalogPath,
      beforeCatalogCutover: () => {
        throw new Error('simulated failure before catalog cutover');
      },
    });

    expect(cutoverFailure.ok).toBe(false);
    if (cutoverFailure.ok) return;
    expect(cutoverFailure.code).toBe('recovery');
    expect(sha256OfFile(sourceDbPath)).toBe(sourceHashBefore);
    expect(sha256OfFile(catalogPath)).toBe(catalogHashBefore);

    const catalogAfterCutoverFailure = new SqliteProjectFolderCatalog(catalogPath, { readOnly: true });
    try {
      expect(catalogAfterCutoverFailure.list()).toEqual(catalogBeforeList);
      expect(catalogAfterCutoverFailure.get(legacyUuid)).toBeUndefined();
    } finally {
      catalogAfterCutoverFailure.close();
    }
  });

  it('refuses invalid or corrupt legacy input before catalog cutover', async () => {
    const root = fixture();
    const projectsRoot = join(root, 'projects');
    const catalogPath = join(root, 'catalog.sqlite');
    mkdirSync(projectsRoot, { recursive: true });
    const targetId = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';

    // 1. Corrupt non-SQLite database bytes.
    const corruptFile = join(root, 'corrupt.sqlite');
    writeFileSync(corruptFile, 'not-a-sqlite-file');
    const corruptHashBefore = sha256OfFile(corruptFile);
    const corruptRes = await migrateLegacyProjectToFolder({
      sourceDbPath: corruptFile,
      projectId: targetId,
      backupDir: join(root, 'backup-corrupt-file'),
      projectsRoot,
      catalogPath,
    });
    expect(corruptRes).toMatchObject({ ok: false, code: 'backup-failed' });
    expect(sha256OfFile(corruptFile)).toBe(corruptHashBefore);
    expect(existsSync(catalogPath)).toBe(false);
    expect(readdirSync(projectsRoot)).toEqual([]);

    // 2. Valid SQLite DB with corrupt JSON payload in project_heads.
    const corruptJsonDb = join(root, 'corrupt-json.sqlite');
    {
      const db = new DatabaseSync(corruptJsonDb);
      db.exec('CREATE TABLE project_heads (project_id TEXT PRIMARY KEY, revision TEXT NOT NULL, bundle_json TEXT NOT NULL)');
      db.prepare('INSERT INTO project_heads VALUES (?, ?, ?)').run(targetId, 'rev-1', '{not-valid-json');
      db.close();
    }
    const corruptJsonHashBefore = sha256OfFile(corruptJsonDb);
    const corruptJsonRes = await migrateLegacyProjectToFolder({
      sourceDbPath: corruptJsonDb,
      projectId: targetId,
      backupDir: join(root, 'backup-corrupt-json'),
      projectsRoot,
      catalogPath,
    });
    expect(corruptJsonRes).toMatchObject({ ok: false, code: 'damaged' });
    expect(sha256OfFile(corruptJsonDb)).toBe(corruptJsonHashBefore);
    expect(existsSync(catalogPath)).toBe(false);
    expect(readdirSync(projectsRoot)).toEqual([]);

    // 3. Valid SQLite DB with mismatched inner UUID (visual.id !== projectId).
    const mismatchDb = join(root, 'mismatch-uuid.sqlite');
    {
      const { timeline, visual } = createEmptyEditorProject({
        projectId: targetId,
        title: 'Mismatch',
        now: '2026-01-15T10:00:00.000Z',
        width: 1280,
        height: 720,
        fps: 30,
      });
      const db = new DatabaseSync(mismatchDb);
      db.exec('CREATE TABLE project_heads (project_id TEXT PRIMARY KEY, revision TEXT NOT NULL, bundle_json TEXT NOT NULL)');
      db.prepare('INSERT INTO project_heads VALUES (?, ?, ?)').run(
        targetId,
        'rev-1',
        JSON.stringify({
          timeline,
          visual: { ...visual, id: 'different-uuid' },
          lookInstances: emptyLookInstancesDocument(targetId),
        }),
      );
      db.close();
    }
    const mismatchRes = await migrateLegacyProjectToFolder({
      sourceDbPath: mismatchDb,
      projectId: targetId,
      backupDir: join(root, 'backup-mismatch'),
      projectsRoot,
      catalogPath,
    });
    expect(mismatchRes).toMatchObject({ ok: false, code: 'wrong-project' });
    expect(existsSync(catalogPath)).toBe(false);
    expect(readdirSync(projectsRoot)).toEqual([]);

    // 4. Legacy WAL DB missing its -shm sidecar must be refused by T1 backup precondition.
    const walNoShmDb = join(root, 'wal-no-shm.sqlite');
    const dummyMedia = join(root, 'dummy.bin');
    writeFileSync(dummyMedia, 'dummy');
    createLegacyV112Database({
      dbPath: walNoShmDb,
      projectId: targetId,
      title: 'Wal Missing Shm',
      mediaPath: dummyMedia,
      unknownNested: {},
      pinUncheckpointedWal: false,
    });
    writeFileSync(`${walNoShmDb}-wal`, 'unpaired-wal-bytes');
    if (existsSync(`${walNoShmDb}-shm`)) unlinkSync(`${walNoShmDb}-shm`);
    const walRes = await migrateLegacyProjectToFolder({
      sourceDbPath: walNoShmDb,
      projectId: targetId,
      backupDir: join(root, 'backup-wal-no-shm'),
      projectsRoot,
      catalogPath,
    });
    expect(walRes).toMatchObject({ ok: false, code: 'backup-failed' });
    expect(existsSync(catalogPath)).toBe(false);
    expect(readdirSync(projectsRoot)).toEqual([]);

    // 5. Missing project UUID in an otherwise valid SQLite DB.
    const missingRes = await migrateLegacyProjectToFolder({
      sourceDbPath: walNoShmDb.replace('wal-no-shm.sqlite', 'mismatch-uuid.sqlite'),
      projectId: '11111111-2222-4333-8444-555555555555',
      backupDir: join(root, 'backup-missing-id'),
      projectsRoot,
      catalogPath,
    });
    expect(missingRes).toMatchObject({ ok: false, code: 'missing' });
    expect(existsSync(catalogPath)).toBe(false);
    expect(readdirSync(projectsRoot)).toEqual([]);
  });

  it('fails closed before catalog cutover when a file-backed asset has no usable source path', async () => {
    const root = fixture();
    const legacyDir = join(root, 'legacy');
    const projectsRoot = join(root, 'projects');
    const catalogPath = join(root, 'catalog.sqlite');
    const sourceDbPath = join(legacyDir, 'missing-asset-source.sqlite');
    mkdirSync(legacyDir, { recursive: true });
    mkdirSync(projectsRoot, { recursive: true });

    // Seed an existing catalog entry to verify it stays completely unchanged on failure.
    const existingId = 'existing-catalog-project';
    const existingFolder = await createProjectFolder(projectsRoot, 'Existing', existingId);
    expect(existingFolder.ok).toBe(true);
    if (!existingFolder.ok) return;
    const existingBinding = captureProjectFolderBinding(existingFolder.value);
    await existingFolder.value.close();
    expect(existingBinding.ok).toBe(true);
    if (!existingBinding.ok) return;
    {
      const seedCatalog = new SqliteProjectFolderCatalog(catalogPath);
      seedCatalog.setProjectsRoot(projectsRoot);
      expect(
        seedCatalog.register({
          projectId: existingId,
          root: existingFolder.value.root,
          binding: existingBinding.value,
        }),
      ).toEqual({ kind: 'registered' });
      seedCatalog.close();
    }
    const catalogHashBefore = sha256OfFile(catalogPath);
    const projectDirsBefore = readdirSync(projectsRoot);

    const projectId = '3f7c2b1a-4d5e-4f6a-8b9c-0d1e2f3a4b5c';
    const missingBytes = Buffer.from('missing-source-media-payload');
    const missingSha = createHash('sha256').update(missingBytes).digest('hex');
    const assetId = `asset-${missingSha}`;
    const { timeline, visual } = createEmptyEditorProject({
      projectId,
      title: 'Missing Asset Source',
      now: '2026-01-15T10:00:00.000Z',
      width: 1280,
      height: 720,
      fps: 30,
    });

    const db = new DatabaseSync(sourceDbPath);
    try {
      const headStore = new SqliteProjectHeadStore({ database: db });
      try {
        headStore.commit({
          projectId,
          requestKey: 'legacy-missing-asset-save',
          expectedRevision: null,
          policyDigest: 'legacy-v112',
          operationDigest: 'legacy-missing-asset-op',
          bundle: {
            timeline,
            visual: {
              ...visual,
              assets: {
                [assetId]: {
                  id: assetId,
                  kind: 'video',
                  displayName: 'unbacked-clip.mp4',
                  sha256: missingSha,
                  bytes: missingBytes.byteLength,
                  descriptor: { mimeType: 'video/mp4', durationUs: 1_000_000, width: 1280, height: 720 },
                },
              },
            },
            lookInstances: emptyLookInstancesDocument(projectId),
          },
        });
      } finally {
        headStore.close();
      }
    } finally {
      db.close();
    }

    const sourceHashBefore = sha256OfFile(sourceDbPath);
    const backupDir = join(root, 'backup-missing-source');
    const failed = await migrateLegacyProjectToFolder({
      sourceDbPath,
      projectId,
      backupDir,
      projectsRoot,
      catalogPath,
    });

    expect(failed.ok).toBe(false);
    if (failed.ok) return;
    expect(failed.code).toBe('missing');
    expect(failed.message).toContain(assetId);
    expect(failed.recovery).toMatchObject({
      path: sourceDbPath,
      projectId,
      operationId: 'legacy-media-resolution',
    });
    expect(failed.backup?.backupDir).toBe(backupDir);
    expect(sha256OfFile(sourceDbPath)).toBe(sourceHashBefore);
    expect(sha256OfFile(catalogPath)).toBe(catalogHashBefore);
    expect(readdirSync(projectsRoot)).toEqual(projectDirsBefore);

    const catalogAfter = new SqliteProjectFolderCatalog(catalogPath, { readOnly: true });
    try {
      expect(catalogAfter.get(projectId)).toBeUndefined();
      expect(catalogAfter.get(existingId)?.root).toBe(existingFolder.value.root);
    } finally {
      catalogAfter.close();
    }

    // Retrying with an explicit mediaSourcePaths override recovers and succeeds.
    const recoveredMediaPath = join(legacyDir, 'recovered-clip.mp4');
    writeFileSync(recoveredMediaPath, missingBytes);
    const recovered = await migrateLegacyProjectToFolder({
      sourceDbPath,
      projectId,
      backupDir: join(root, 'backup-recovered-source'),
      projectsRoot,
      catalogPath,
      mediaSourcePaths: { [assetId]: recoveredMediaPath },
    });
    expect(recovered.ok).toBe(true);
    if (recovered.ok) {
      expect(recovered.value.importedAssetIds).toEqual([assetId]);
    }
  });

  it('fails closed on missing or tampered local_assets files and supports media/originals fallback and project_documents migration', async () => {
    const root = fixture();
    const legacyDir = join(root, 'legacy');
    const projectsRoot = join(root, 'projects');
    const catalogPath = join(root, 'catalog.sqlite');
    mkdirSync(legacyDir, { recursive: true });
    mkdirSync(projectsRoot, { recursive: true });

    // 1. local_assets.stored_path pointing to a deleted file fails closed before destination creation.
    const missingMediaPath = join(legacyDir, 'deleted-clip.bin');
    writeFileSync(missingMediaPath, Buffer.from('temporary-media-bytes'));
    const missingDbPath = join(legacyDir, 'missing-stored-path.sqlite');
    const missingProjectId = '12345678-1234-4123-8123-1234567890ab';
    createLegacyV112Database({
      dbPath: missingDbPath,
      projectId: missingProjectId,
      title: 'Deleted Stored Path',
      mediaPath: missingMediaPath,
      unknownNested: {},
    });
    unlinkSync(missingMediaPath);

    const missingResult = await migrateLegacyProjectToFolder({
      sourceDbPath: missingDbPath,
      projectId: missingProjectId,
      backupDir: join(root, 'backup-missing-file'),
      projectsRoot,
      catalogPath,
    });
    expect(missingResult.ok).toBe(false);
    if (!missingResult.ok) {
      expect(missingResult.code).toBe('missing');
      expect(missingResult.recovery).toMatchObject({
        path: missingDbPath,
        projectId: missingProjectId,
        operationId: 'legacy-media-resolution',
      });
    }
    expect(existsSync(catalogPath)).toBe(false);
    expect(readdirSync(projectsRoot)).toEqual([]);

    // 2. Modified local_assets source file fails closed with changed before destination creation.
    const tamperedMediaPath = join(legacyDir, 'tampered-clip.bin');
    const originalTamperBytes = Buffer.from('original-expected-bytes-1234');
    writeFileSync(tamperedMediaPath, originalTamperBytes);
    const tamperedDbPath = join(legacyDir, 'tampered-media.sqlite');
    const tamperedProjectId = '22345678-1234-4123-8123-1234567890ab';
    createLegacyV112Database({
      dbPath: tamperedDbPath,
      projectId: tamperedProjectId,
      title: 'Tampered Media',
      mediaPath: tamperedMediaPath,
      unknownNested: {},
    });
    writeFileSync(tamperedMediaPath, Buffer.from('modified-unexpected-bytes-999'));
    const tamperedResult = await migrateLegacyProjectToFolder({
      sourceDbPath: tamperedDbPath,
      projectId: tamperedProjectId,
      backupDir: join(root, 'backup-tampered-file'),
      projectsRoot,
      catalogPath,
    });
    expect(tamperedResult.ok).toBe(false);
    if (!tamperedResult.ok) {
      expect(tamperedResult.code).toBe('changed');
      expect(tamperedResult.recovery?.operationId).toBe('legacy-media-resolution');
    }
    expect(existsSync(catalogPath)).toBe(false);
    expect(readdirSync(projectsRoot)).toEqual([]);

    // 3. Legacy project_documents format with media/originals/<sha256>.bin fallback and non-file LUT asset.
    const docMediaBytes = Buffer.from('project-documents-original-media');
    const docMediaSha = createHash('sha256').update(docMediaBytes).digest('hex');
    const originalsDir = join(legacyDir, 'media', 'originals');
    mkdirSync(originalsDir, { recursive: true });
    writeFileSync(join(originalsDir, `${docMediaSha}.bin`), docMediaBytes);

    const docProjectId = '32345678-1234-4123-8123-1234567890ab';
    const docAssetId = `asset-${docMediaSha}`;
    const lutAssetId = 'lut-film-look';
    const { visual } = createEmptyEditorProject({
      projectId: docProjectId,
      title: 'Legacy Project Document',
      now: '2026-01-16T08:00:00.000Z',
      width: 1920,
      height: 1080,
      fps: 24,
    });
    const visualWithMedia = {
      ...visual,
      customDocFlag: { preserved: 'project-documents-v1' },
      assets: {
        [docAssetId]: {
          id: docAssetId,
          kind: 'video',
          displayName: 'doc-clip.mp4',
          sha256: docMediaSha,
          bytes: docMediaBytes.byteLength,
          descriptor: { mimeType: 'video/mp4', durationUs: 1_000_000, width: 1920, height: 1080 },
        },
        [lutAssetId]: {
          id: lutAssetId,
          kind: 'lut',
          displayName: 'Warm Film',
        },
      },
    };
    const docDbPath = join(legacyDir, 'legacy-project-documents.sqlite');
    {
      const db = new DatabaseSync(docDbPath);
      db.exec(`CREATE TABLE project_documents (
        project_id TEXT PRIMARY KEY,
        revision_id TEXT NOT NULL,
        document_json TEXT NOT NULL,
        look_instances_json TEXT,
        updated_at TEXT NOT NULL
      )`);
      db.exec(`CREATE TABLE local_assets (
        asset_id TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        display_name TEXT NOT NULL,
        sha256 TEXT NOT NULL,
        bytes INTEGER NOT NULL,
        stored_path TEXT,
        descriptor_json TEXT
      )`);
      db.prepare('INSERT INTO project_documents VALUES (?, ?, ?, ?, ?)').run(
        docProjectId,
        'rev-doc-1',
        JSON.stringify(visualWithMedia),
        JSON.stringify(emptyLookInstancesDocument(docProjectId)),
        '2026-01-16T08:00:00.000Z',
      );
      db.prepare('INSERT INTO local_assets VALUES (?, ?, ?, ?, ?, ?, ?)').run(
        docAssetId,
        'video',
        'doc-clip.mp4',
        docMediaSha,
        docMediaBytes.byteLength,
        null,
        JSON.stringify({ mimeType: 'video/mp4' }),
      );
      db.close();
    }

    const docMigrated = await migrateLegacyProjectToFolder({
      sourceDbPath: docDbPath,
      projectId: docProjectId,
      backupDir: join(root, 'backup-doc-project'),
      projectsRoot,
      catalogPath,
    });
    expect(docMigrated.ok).toBe(true);
    if (!docMigrated.ok) return;
    expect(docMigrated.value.sourceFormat).toBe('project_documents');
    expect(docMigrated.value.importedAssetIds).toEqual([docAssetId]);
  });

  it('rolls back a migrated folder from a verified T1 backup while preserving UUID, media bindings, folder originals, and backup bytes (PORT-02-T3)', async () => {
    const root = fixture();
    const legacyDir = join(root, 'legacy');
    const projectsRoot = join(root, 'projects');
    const backupDir = join(root, 'backup');
    const catalogPath = join(root, 'catalog.sqlite');
    const mediaPath = join(legacyDir, 'rollback-clip.bin');
    const sourceDbPath = join(legacyDir, 'legacy-rollback.sqlite');
    const restoreDbPath = join(root, 'restored', 'legacy-restored.sqlite');
    mkdirSync(legacyDir, { recursive: true });
    mkdirSync(projectsRoot, { recursive: true });
    const mediaBytes = Buffer.from('rollback-media-original-bytes-v112');
    writeFileSync(mediaPath, mediaBytes);

    const canonicalUuid = '44445555-6666-4777-8888-9999aaaabbbb';
    const legacy = createLegacyV112Database({
      dbPath: sourceDbPath,
      projectId: canonicalUuid,
      title: 'Rollback Fixture',
      mediaPath,
      unknownNested: { preserve: true },
    });

    const migrated = await migrateLegacyProjectToFolder({
      sourceDbPath,
      projectId: canonicalUuid,
      backupDir,
      projectsRoot,
      catalogPath,
    });
    expect(migrated.ok).toBe(true);
    if (!migrated.ok) return;

    const snapshotBytesBefore = sha256OfFile(join(backupDir, 'snapshot.sqlite'));
    const manifestBytesBefore = sha256OfFile(join(backupDir, 'backup-manifest.json'));

    // Tampered backup must be refused BEFORE modifying catalog or creating restoreDbPath.
    const tamperedBackupDir = join(root, 'backup-tampered');
    cpSync(backupDir, tamperedBackupDir, { recursive: true });
    writeFileSync(join(tamperedBackupDir, 'snapshot.sqlite'), Buffer.from('tampered-snapshot-bytes'));
    const tamperedRollback = await rollbackLegacyProjectMigration({
      projectId: canonicalUuid,
      backupDir: tamperedBackupDir,
      expectedBackupManifestSha256: migrated.value.backupManifestSha256,
      catalogPath,
      restoreDbPath,
    });
    expect(tamperedRollback.ok).toBe(false);
    if (!tamperedRollback.ok) expect(tamperedRollback.code).toBe('backup-failed');
    expect(existsSync(restoreDbPath)).toBe(false);
    {
      const catalogCheck = new SqliteProjectFolderCatalog(catalogPath, { readOnly: true });
      try {
        expect(catalogCheck.get(canonicalUuid)?.root).toBe(migrated.value.folderRoot);
      } finally {
        catalogCheck.close();
      }
    }

    // Valid rollback verifies backup first, restores legacy snapshot, and unregisters catalog pointer.
    const rolledBack = await rollbackLegacyProjectMigration({
      projectId: canonicalUuid,
      backupDir,
      expectedBackupManifestSha256: migrated.value.backupManifestSha256,
      catalogPath,
      restoreDbPath,
    });
    expect(rolledBack.ok).toBe(true);
    if (!rolledBack.ok) return;
    expect(rolledBack.value.projectId).toBe(canonicalUuid);
    expect(rolledBack.value.catalogUnregistered).toBe(true);
    expect(rolledBack.value.unregisteredFolderRoot).toBe(migrated.value.folderRoot);
    expect(rolledBack.value.preservedAssetIds).toEqual([legacy.assetId]);
    expect(rolledBack.value.restoredDbPath).toBe(restoreDbPath);

    // Backup bytes and manifest remain byte-for-byte identical.
    expect(sha256OfFile(join(backupDir, 'snapshot.sqlite'))).toBe(snapshotBytesBefore);
    expect(sha256OfFile(join(backupDir, 'backup-manifest.json'))).toBe(manifestBytesBefore);
    expect(sha256OfFile(restoreDbPath)).toBe(snapshotBytesBefore);

    // Catalog pointer is removed while folder media original remains preserved on disk.
    const catalogAfter = new SqliteProjectFolderCatalog(catalogPath, { readOnly: true });
    try {
      expect(catalogAfter.get(canonicalUuid)).toBeUndefined();
    } finally {
      catalogAfter.close();
    }
    const reopened = await openProjectFolder(migrated.value.folderRoot, canonicalUuid, 'read-only');
    expect(reopened.ok).toBe(true);
    if (reopened.ok) {
      try {
        const materialized = await materializeProjectFolderAsset(
          reopened.value,
          { id: legacy.assetId, kind: 'video', sha256: legacy.mediaSha256, bytes: legacy.mediaBytes },
          root,
        );
        expect(materialized.ok).toBe(true);
        if (materialized.ok) {
          expect(sha256OfFile(materialized.value.path)).toBe(legacy.mediaSha256);
          await materialized.value.dispose();
        }
      } finally {
        await reopened.value.close();
      }
    }
  });

  it('refuses rollback targeting project-owned media/db, hardlinks/aliases, and live WAL/journal sidecars without touching disk or catalog', async () => {
    const root = fixture();
    const legacyDir = join(root, 'legacy');
    const projectsRoot = join(root, 'projects');
    const backupDir = join(root, 'backup');
    const catalogPath = join(root, 'catalog.sqlite');
    const mediaPath = join(legacyDir, 'protected-media.bin');
    const sourceDbPath = join(legacyDir, 'legacy-protected.sqlite');
    mkdirSync(legacyDir, { recursive: true });
    mkdirSync(projectsRoot, { recursive: true });
    writeFileSync(mediaPath, Buffer.from('protected-project-owned-original-media-v112'));

    const projectId = '55556666-7777-4888-9999-000011112222';
    const legacy = createLegacyV112Database({
      dbPath: sourceDbPath,
      projectId,
      title: 'Protected Target Refusal',
      mediaPath,
      unknownNested: { keep: true },
    });

    const migrated = await migrateLegacyProjectToFolder({
      sourceDbPath,
      projectId,
      backupDir,
      projectsRoot,
      catalogPath,
    });
    expect(migrated.ok).toBe(true);
    if (!migrated.ok) return;

    const folderRoot = migrated.value.folderRoot;
    const ownedOriginalPath = join(folderRoot, 'assets', `${legacy.mediaSha256}.bin`);
    const folderDbPath = join(folderRoot, 'project.sqlite');
    const anchorDbPath = join(folderRoot, 'assets', '.anchor.sqlite');
    const snapshotBefore = sha256OfFile(join(backupDir, 'snapshot.sqlite'));
    const manifestBefore = sha256OfFile(join(backupDir, 'backup-manifest.json'));
    const originalMediaHashBefore = sha256OfFile(ownedOriginalPath);
    const folderDbHashBefore = sha256OfFile(folderDbPath);
    const anchorDbHashBefore = sha256OfFile(anchorDbPath);

    // 1. Refuse targeting project folder DB, anchor DB, owned media original, catalog sidecars, and backup subtree.
    const unsafeTargets = [
      folderDbPath,
      ownedOriginalPath,
      anchorDbPath,
      `${catalogPath}-wal`,
      `${catalogPath}-shm`,
      `${catalogPath}-journal`,
      join(backupDir, 'nested', 'restore.sqlite'),
    ];
    for (const target of unsafeTargets) {
      for (const overwriteRestoreDb of [false, true] as const) {
        const refused = await rollbackLegacyProjectMigration({
          projectId,
          backupDir,
          expectedBackupManifestSha256: migrated.value.backupManifestSha256,
          catalogPath,
          restoreDbPath: target,
          overwriteRestoreDb,
        });
        expect(refused.ok).toBe(false);
        if (!refused.ok) expect(refused.code).toBe('unsafe-path');
      }
    }

    // 2. Refuse hardlink alias pointing to owned original media or folder DB.
    const hardlinkMediaAlias = join(root, 'hardlink-to-media.sqlite');
    linkSync(ownedOriginalPath, hardlinkMediaAlias);
    const hardlinkRefused = await rollbackLegacyProjectMigration({
      projectId,
      backupDir,
      expectedBackupManifestSha256: migrated.value.backupManifestSha256,
      catalogPath,
      restoreDbPath: hardlinkMediaAlias,
      overwriteRestoreDb: true,
    });
    expect(hardlinkRefused.ok).toBe(false);
    if (!hardlinkRefused.ok) expect(hardlinkRefused.code).toBe('unsafe-path');

    // 3. Refuse directory junction / symlink alias pointing to the migrated project folder.
    const folderAlias = join(root, 'folder-alias');
    symlinkSync(folderRoot, folderAlias, process.platform === 'win32' ? 'junction' : 'dir');
    const symlinkAliasRefused = await rollbackLegacyProjectMigration({
      projectId,
      backupDir,
      expectedBackupManifestSha256: migrated.value.backupManifestSha256,
      catalogPath,
      restoreDbPath: join(folderAlias, 'assets', `${legacy.mediaSha256}.bin`),
      overwriteRestoreDb: true,
    });
    expect(symlinkAliasRefused.ok).toBe(false);
    if (!symlinkAliasRefused.ok) expect(symlinkAliasRefused.code).toBe('unsafe-path');

    // 4. Refuse existing destinations with active/uncheckpointed WAL/SHM or rollback journal sidecars,
    // and orphaned sidecars without base DB, preserving every byte without unlinking sidecars.
    const liveWalDb = join(root, 'live-wal', 'concurrent.sqlite');
    mkdirSync(join(root, 'live-wal'), { recursive: true });
    {
      const liveDb = new DatabaseSync(liveWalDb);
      liveDb.exec('PRAGMA journal_mode = WAL; CREATE TABLE live_work (id INTEGER PRIMARY KEY, note TEXT);');
      liveDb.prepare('INSERT INTO live_work VALUES (1, ?)').run('uncheckpointed-concurrent-data');
      // Leave WAL/SHM uncheckpointed on disk before closing or keep sidecar bytes intact.
      liveDb.close();
    }
    writeFileSync(`${liveWalDb}-wal`, Buffer.from('synthetic-uncheckpointed-wal-frames'));
    writeFileSync(`${liveWalDb}-shm`, Buffer.from('synthetic-shm-index'));
    const liveDbHashBefore = sha256OfFile(liveWalDb);
    const liveWalHashBefore = sha256OfFile(`${liveWalDb}-wal`);
    const liveShmHashBefore = sha256OfFile(`${liveWalDb}-shm`);

    for (const overwriteRestoreDb of [false, true] as const) {
      const walRefused = await rollbackLegacyProjectMigration({
        projectId,
        backupDir,
        expectedBackupManifestSha256: migrated.value.backupManifestSha256,
        catalogPath,
        restoreDbPath: liveWalDb,
        overwriteRestoreDb,
      });
      expect(walRefused.ok).toBe(false);
      if (!walRefused.ok) expect(walRefused.code).toBe('busy');
    }
    expect(sha256OfFile(liveWalDb)).toBe(liveDbHashBefore);
    expect(sha256OfFile(`${liveWalDb}-wal`)).toBe(liveWalHashBefore);
    expect(sha256OfFile(`${liveWalDb}-shm`)).toBe(liveShmHashBefore);

    const orphanWalBase = join(root, 'live-wal', 'orphan.sqlite');
    writeFileSync(`${orphanWalBase}-journal`, Buffer.from('active-rollback-journal-bytes'));
    const orphanRefused = await rollbackLegacyProjectMigration({
      projectId,
      backupDir,
      expectedBackupManifestSha256: migrated.value.backupManifestSha256,
      catalogPath,
      restoreDbPath: orphanWalBase,
      overwriteRestoreDb: true,
    });
    expect(orphanRefused.ok).toBe(false);
    if (!orphanRefused.ok) expect(orphanRefused.code).toBe('busy');
    expect(existsSync(orphanWalBase)).toBe(false);
    expect(readFileSync(`${orphanWalBase}-journal`)).toEqual(Buffer.from('active-rollback-journal-bytes'));

    // Verify all protected project/backup/catalog files remain untouched and bound.
    expect(sha256OfFile(ownedOriginalPath)).toBe(originalMediaHashBefore);
    expect(sha256OfFile(folderDbPath)).toBe(folderDbHashBefore);
    expect(sha256OfFile(anchorDbPath)).toBe(anchorDbHashBefore);
    expect(sha256OfFile(join(backupDir, 'snapshot.sqlite'))).toBe(snapshotBefore);
    expect(sha256OfFile(join(backupDir, 'backup-manifest.json'))).toBe(manifestBefore);
    {
      const catalogAfterRefusals = new SqliteProjectFolderCatalog(catalogPath, { readOnly: true });
      try {
        expect(catalogAfterRefusals.get(projectId)?.root).toBe(folderRoot);
      } finally {
        catalogAfterRefusals.close();
      }
    }

    // 5. Rolling back to a fresh destination succeeds cleanly and preserves independent project media.
    const freshRestorePath = join(root, 'fresh-restore', 'legacy-restored.sqlite');
    const cleanRollback = await rollbackLegacyProjectMigration({
      projectId,
      backupDir,
      expectedBackupManifestSha256: migrated.value.backupManifestSha256,
      catalogPath,
      restoreDbPath: freshRestorePath,
    });
    expect(cleanRollback.ok).toBe(true);
    expect(sha256OfFile(freshRestorePath)).toBe(snapshotBefore);
    expect(sha256OfFile(ownedOriginalPath)).toBe(originalMediaHashBefore);
  });

  it('refuses rollback without unregistering when the migrated folder has post-migration edits', async () => {
    const root = fixture();
    const legacyDir = join(root, 'legacy');
    const projectsRoot = join(root, 'projects');
    const backupDir = join(root, 'backup');
    const catalogPath = join(root, 'catalog.sqlite');
    const mediaPath = join(legacyDir, 'edited-folder-clip.bin');
    const sourceDbPath = join(legacyDir, 'legacy-edited.sqlite');
    mkdirSync(legacyDir, { recursive: true });
    mkdirSync(projectsRoot, { recursive: true });
    writeFileSync(mediaPath, Buffer.from('edited-folder-media-original-bytes'));

    const projectId = '66667777-8888-4999-8000-111122223333';
    const legacy = createLegacyV112Database({
      dbPath: sourceDbPath,
      projectId,
      title: 'Before Post-Migration Edit',
      mediaPath,
      unknownNested: { stage: 'pre-edit' },
    });

    const migrated = await migrateLegacyProjectToFolder({
      sourceDbPath,
      projectId,
      backupDir,
      projectsRoot,
      catalogPath,
    });
    expect(migrated.ok).toBe(true);
    if (!migrated.ok) return;

    // Apply a real post-migration edit inside the .joyproj folder.
    let editedRevision: string;
    const opened = await openProjectFolder(migrated.value.folderRoot, projectId, 'write');
    expect(opened.ok).toBe(true);
    if (!opened.ok) return;
    try {
      const committed = await withProjectFolderOperation(opened.value, projectId, true, (db) => {
        const headStore = new SqliteProjectHeadStore({ database: db });
        try {
          const current = headStore.readHead(projectId);
          expect(current?.revision).toBe(migrated.value.revision);
          const nextBundle = {
            ...current!.bundle,
            visual: {
              ...current!.bundle.visual,
              title: 'Edited After Migration',
              updatedAt: '2026-02-01T12:00:00.000Z',
            },
          };
          return headStore.commitWithUndo({
            projectId,
            requestKey: 'post-migration-edit-1',
            expectedRevision: current!.revision,
            bundle: nextBundle,
            policyDigest: 'post-migration-edit-policy',
            operationDigest: 'a'.repeat(64),
          });
        } finally {
          headStore.close();
        }
      });
      expect(committed.ok).toBe(true);
      if (!committed.ok) return;
      editedRevision = committed.value.resultingRevision;
    } finally {
      await opened.value.close();
    }

    const restoreAttemptPath = join(root, 'should-not-create-after-edit.sqlite');
    const refused = await rollbackLegacyProjectMigration({
      projectId,
      backupDir,
      expectedBackupManifestSha256: migrated.value.backupManifestSha256,
      catalogPath,
      restoreDbPath: restoreAttemptPath,
    });
    expect(refused.ok).toBe(false);
    if (!refused.ok) {
      expect(refused.code).toBe('changed');
      expect(refused.message).toMatch(/post-migration|edited|changed/iu);
    }
    expect(existsSync(restoreAttemptPath)).toBe(false);

    // Catalog entry remains bound and post-migration edits & original media remain intact.
    const catalogAfter = new SqliteProjectFolderCatalog(catalogPath, { readOnly: true });
    try {
      expect(catalogAfter.get(projectId)?.root).toBe(migrated.value.folderRoot);
    } finally {
      catalogAfter.close();
    }
    const reopened = await openProjectFolder(migrated.value.folderRoot, projectId, 'read-only');
    expect(reopened.ok).toBe(true);
    if (reopened.ok) {
      try {
        const readHead = await withProjectFolderOperation(reopened.value, projectId, false, (db) =>
          readSavedProjectHeadFromDatabase(db, projectId),
        );
        expect(readHead.ok && readHead.value?.revision === editedRevision).toBe(true);
        expect(readHead.ok && readHead.value?.bundle.visual.title).toBe('Edited After Migration');
        const materialized = await materializeProjectFolderAsset(
          reopened.value,
          { id: legacy.assetId, kind: 'video', sha256: legacy.mediaSha256, bytes: legacy.mediaBytes },
          root,
        );
        expect(materialized.ok).toBe(true);
        if (materialized.ok) await materialized.value.dispose();
      } finally {
        await reopened.value.close();
      }
    }
  });
});
