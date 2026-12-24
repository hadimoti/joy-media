import { createHash } from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import {
  cpSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createEmptyEditorProject, emptyLookInstancesDocument } from '@joy-media/project-schema';
import { SqliteProjectFolderCatalog } from './project-folder-catalog.js';
import {
  migrateLegacyProjectToFolder,
  rollbackLegacyProjectMigration,
} from './project-folder-migration.js';
import { readLegacyProjectFenceMetadata } from './legacy-migration-fence.js';
import {
  importProjectFolderAsset,
  materializeProjectFolderAsset,
} from './project-folder-resolver.js';
import {
  createProjectFolder,
  resumeProjectFolder,
  captureProjectFolderBinding,
  openProjectFolder,
  openProjectFolderDiscover,
  inspectProjectFolder,
  projectFolderName,
  withProjectFolderOperation,
  type ProjectFolderBinding,
} from './project-folder-store.js';
import { readSavedProjectHeadFromDatabase, SqliteProjectHeadStore } from './project-head-store.js';
import { createPreMigrationSqliteBackup, verifyPreMigrationSqliteBackup } from './sqlite-backup.js';
import * as backupModule from './sqlite-backup.js';

const dirs: string[] = [];
function fixture(): string {
  const path = mkdtempSync(join(tmpdir(), 'joy-folder-'));
  dirs.push(path);
  return path;
}
afterEach(() => {
  for (const path of dirs.splice(0)) rmSync(path, { recursive: true, force: true });
});

describe('project folder identity', () => {
  it('creates a Unicode folder, refuses another writer, and reopens closed folder', async () => {
    const parent = fixture();
    const created = await createProjectFolder(parent, 'پروژه', 'project-1');
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    expect(created.value.root).toContain('پروژه-');
    expect(created.value.root.endsWith('.joyproj')).toBe(true);
    const busy = await openProjectFolder(created.value.root, 'project-1', 'write');
    expect(busy).toMatchObject({ ok: false, code: 'busy' });
    const readWhileWriting = await openProjectFolder(created.value.root, 'other', 'read-only');
    expect(readWhileWriting).toMatchObject({ ok: false, code: 'busy' });
    await created.value.close();
    const wrong = await openProjectFolder(created.value.root, 'other', 'read-only');
    expect(wrong).toMatchObject({ ok: false, code: 'wrong-project' });
    const opened = await openProjectFolder(created.value.root, 'project-1', 'write');
    expect(opened.ok).toBe(true);
    if (opened.ok) await opened.value.close();
  });

  it('keeps v1 folders readable and refuses creation identity adoption', async () => {
    const parent = fixture();
    expect(projectFolderName('Same', 'one')).not.toBe(projectFolderName('Same', 'two'));
    const created = await createProjectFolder(parent, 'Same', 'one', {
      token: 'token',
      operationDigest: 'digest',
    });
    if (!created.ok) throw new Error(created.message);
    const root = created.value.root;
    const dropped = await withProjectFolderOperation(created.value, 'one', true, (db) =>
      db.exec('DROP TABLE joy_folder_creation'),
    );
    expect(dropped.ok).toBe(true);
    await created.value.close();
    const normal = await openProjectFolder(root, 'one', 'read-only');
    expect(normal.ok).toBe(true);
    if (normal.ok) await normal.value.close();
    const adopt = await openProjectFolder(root, 'one', 'read-only', {
      token: 'token',
      operationDigest: 'digest',
    });
    expect(adopt).toMatchObject({ ok: false, code: 'wrong-project' });
  });

  it('resumes only a matching reserved skeleton and preserves unmarked partials', async () => {
    const parent = fixture(),
      creation = { token: 'request', operationDigest: 'digest' };
    let reserved: ProjectFolderBinding | undefined;
    const interrupted = await createProjectFolder(
      parent,
      'Interrupted',
      'p',
      creation,
      (binding) => {
        reserved = binding;
        throw new Error('stop before marker');
      },
    );
    expect(interrupted).toMatchObject({
      ok: false,
      code: 'recovery',
      recovery: { projectId: 'p', operationId: 'request' },
    });
    if (interrupted.ok || !reserved || !interrupted.recovery)
      throw new Error('missing recovery details');
    const incomplete = interrupted.recovery.path;
    const inventory = () =>
      Object.fromEntries(
        readdirSync(incomplete, { recursive: true, withFileTypes: true })
          .filter((x) => x.isFile())
          .map((x) => {
            const file = join(x.parentPath, x.name);
            return [
              file.slice(incomplete.length),
              createHash('sha256').update(readFileSync(file)).digest('hex'),
            ];
          }),
      );
    const before = inventory();
    expect(await resumeProjectFolder(incomplete, 'p', creation, reserved)).toMatchObject({
      ok: false,
      code: 'recovery',
    });
    expect(inventory()).toEqual(before);
    writeFileSync(join(incomplete, 'project.sqlite-wal'), 'uncheckpointed');
    const pending = inventory();
    expect(await resumeProjectFolder(incomplete, 'p', creation, reserved)).toMatchObject({
      ok: false,
      code: 'recovery',
    });
    expect(inventory()).toEqual(pending);

    const created = await createProjectFolder(parent, 'Recoverable', 'q', creation);
    if (!created.ok) throw new Error(created.message);
    const root = created.value.root;
    const binding = captureProjectFolderBinding(created.value);
    if (!binding.ok) throw new Error(binding.message);
    try {
      const drop = await withProjectFolderOperation(created.value, 'q', true, (db) =>
        db.exec('DROP TABLE joy_folder_metadata'),
      );
      expect(drop.ok).toBe(true);
    } finally {
      await created.value.close();
    }
    const copy = join(parent, 'copy.joyproj');
    cpSync(root, copy, { recursive: true });
    expect(await resumeProjectFolder(copy, 'q', creation, binding.value)).toMatchObject({
      ok: false,
      code: 'changed',
    });
    const resumed = await resumeProjectFolder(root, 'q', creation, binding.value);
    if (!resumed.ok) throw new Error(resumed.message);
    await resumed.value.close();
  });

  it('releases its writer guard even when the canonical database close fails', async () => {
    const parent = fixture();
    const opened = await createProjectFolder(parent, 'Close failure', 'p');
    if (!opened.ok) throw new Error(opened.message);
    const root = opened.value.root;
    await withProjectFolderOperation(opened.value, 'p', true, (db) => db.close());
    await expect(opened.value.close()).rejects.toThrow();
    const retried = await openProjectFolder(root, 'p', 'write');
    if (!retried.ok) throw new Error(retried.message);
    await retried.value.close();
  });

  it('inspects a closed folder without changing its inventory or bytes', async () => {
    const parent = fixture();
    const created = await createProjectFolder(parent, 'Inspect', 'p');
    if (!created.ok) throw new Error(created.message);
    const root = created.value.root;
    await created.value.close();
    const inventory = () =>
      Object.fromEntries(
        readdirSync(root, { recursive: true, withFileTypes: true })
          .filter((x) => x.isFile())
          .map((x) => {
            const file = join(x.parentPath, x.name);
            return [
              file.slice(root.length),
              createHash('sha256').update(readFileSync(file)).digest('hex'),
            ];
          }),
      );
    const before = inventory();
    const inspected = await inspectProjectFolder(root);
    expect(inspected).toMatchObject({ ok: true, value: { projectId: 'p' } });
    expect(inventory()).toEqual(before);
    const discovered = await openProjectFolderDiscover(root, 'read-only');
    if (!discovered.ok) throw new Error(discovered.message);
    expect(discovered.value.projectId).toBe('p');
    await discovered.value.close();
    expect(inventory()).toEqual(before);
    writeFileSync(join(root, 'project.sqlite-wal'), 'pending');
    const withJournal = inventory();
    expect(await inspectProjectFolder(root)).toMatchObject({ ok: false, code: 'busy' });
    expect(inventory()).toEqual(withJournal);
  });

  it('reports a corrupt database without modifying it during inspection', async () => {
    const parent = fixture();
    const created = await createProjectFolder(parent, 'Project', 'p');
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    const { root, databasePath } = created.value;
    await created.value.close();
    writeFileSync(databasePath, 'broken');
    const before = readFileSync(databasePath);
    expect(await openProjectFolder(root, 'p', 'read-only')).toMatchObject({
      ok: false,
      code: 'damaged',
    });
    expect(readFileSync(databasePath)).toEqual(before);
  });

  it('reports missing .joyproj folders as missing rather than unsupported', async () => {
    const parent = fixture();
    const missing = join(parent, 'absent.joyproj');
    expect(await openProjectFolder(missing, 'p', 'read-only')).toMatchObject({
      ok: false,
      code: 'missing',
    });
    expect(await openProjectFolderDiscover(missing, 'read-only')).toMatchObject({
      ok: false,
      code: 'missing',
    });
  });

  it.skipIf(process.platform !== 'linux')(
    'rejects non-WAL SQLite folders as unsupported and symlinked folders as unsafe-path on Linux',
    async () => {
      const parent = fixture();
      const created = await createProjectFolder(parent, 'NonWal', 'p');
      expect(created.ok).toBe(true);
      if (!created.ok) return;
      const { root, databasePath } = created.value;
      await created.value.close();

      const db = new DatabaseSync(databasePath);
      try {
        db.exec('PRAGMA journal_mode = DELETE');
      } finally {
        db.close();
      }
      expect(await openProjectFolder(root, 'p', 'read-only')).toMatchObject({
        ok: false,
        code: 'unsupported',
      });

      const linked = join(parent, 'linked.joyproj');
      symlinkSync(root, linked, 'dir');
      expect(await openProjectFolder(linked, 'p', 'read-only')).toMatchObject({
        ok: false,
        code: 'unsafe-path',
      });
    },
  );
});

function sha256OfFile(filePath: string): string {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex');
}

function externalLegacyWrite(dbPath: string, projectId: string, value: string): string {
  const script = `
    const { DatabaseSync } = require('node:sqlite');
    let db;
    try {
      db = new DatabaseSync(process.argv[1]);
      db.exec('PRAGMA busy_timeout = 0');
      const result = db.prepare("UPDATE project_heads SET bundle_json = json_set(bundle_json, '$.externalWrite', ?) WHERE project_id = ?").run(process.argv[3], process.argv[2]);
      if (result.changes !== 1) throw new Error('Expected exactly one updated project');
      process.stdout.write('accepted');
    } catch (error) {
      if (String(error.message).includes('database is locked')) process.stdout.write('busy');
      else if (String(error.message).includes('JOY_LEGACY_PROJECT_FENCED')) process.stdout.write('fenced');
      else { process.stderr.write(String(error)); process.exitCode = 1; }
    } finally { db?.close(); }
  `;
  const child = spawnSync(process.execPath, ['-e', script, dbPath, projectId, value], {
    encoding: 'utf8',
    timeout: 10_000,
  });
  if (child.error || child.status !== 0) {
    throw new Error(`External SQLite writer failed: ${child.error?.message ?? child.stderr}`);
  }
  return child.stdout;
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

/** Construct a formerly migrated project without invoking the disabled migration entry point. */
async function rollbackFixture() {
  const root = fixture();
  const projectId = '550e8400-e29b-41d4-a716-446655440000';
  const sourceDbPath = join(root, 'legacy.sqlite');
  const mediaPath = join(root, 'media.bin');
  const backupDir = join(root, 'backup');
  const catalogPath = join(root, 'catalog.sqlite');
  const projectsRoot = join(root, 'projects');
  writeFileSync(mediaPath, 'original fixture media');
  mkdirSync(projectsRoot);
  const legacy = createLegacyV112Database({
    dbPath: sourceDbPath,
    projectId,
    title: 'Rollback',
    mediaPath,
    unknownNested: { retained: 'yes' },
    pinUncheckpointedWal: true,
  });
  try {
    const backup = await createPreMigrationSqliteBackup({ sourceDbPath, backupDir });
    const snapshot = verifyPreMigrationSqliteBackup(backupDir, {
      expectedManifestSha256: backup.manifestSha256,
    });
    const artifact = snapshot.manifest.artifacts.find((item) => item.role === 'sqlite-database');
    if (artifact === undefined) throw new Error('Fixture snapshot artifact missing');
    const sourceDb = new DatabaseSync(
      `${pathToFileURL(snapshot.snapshotDbPath).href}?immutable=1`,
      { readOnly: true },
    );
    let saved;
    try {
      saved = readSavedProjectHeadFromDatabase(sourceDb, projectId);
    } finally {
      sourceDb.close();
    }
    if (saved === undefined) throw new Error('Fixture project head missing');

    const created = await createProjectFolder(projectsRoot, 'Rollback', projectId);
    if (!created.ok) throw new Error(created.message);
    const folderRoot = created.value.root;
    const sourceSha256 = sha256OfFile(sourceDbPath);
    const migrationDigest = createHash('sha256')
      .update(
        JSON.stringify({
          version: 1,
          projectId,
          sourceFormat: 'project_heads',
          sourceSha256,
          backupManifestSha256: backup.manifestSha256,
          snapshotSha256: artifact.sha256,
        }),
      )
      .digest('hex');
    let binding;
    try {
      const imported = await importProjectFolderAsset(created.value, {
        id: legacy.assetId,
        kind: 'video',
        displayName: 'legacy-sample.mp4',
        path: mediaPath,
        expectedSha256: legacy.mediaSha256,
        expectedBytes: legacy.mediaBytes,
        mimeType: 'video/mp4',
      });
      if (!imported.ok) throw new Error(imported.message);
      const committed = await withProjectFolderOperation(created.value, projectId, true, (db) => {
        const store = new SqliteProjectHeadStore({ database: db });
        try {
          store.commit({
            projectId,
            requestKey: `legacy-migration-${migrationDigest}`,
            expectedRevision: null,
            bundle: saved!.bundle,
            policyDigest: 'legacy-project-folder-migration-v1',
            operationDigest: migrationDigest,
          });
        } finally {
          store.close();
        }
        db.exec(`CREATE TABLE joy_folder_migration (
          project_id TEXT PRIMARY KEY NOT NULL, source_format TEXT NOT NULL, source_file_name TEXT NOT NULL,
          source_sha256 TEXT NOT NULL, backup_manifest_sha256 TEXT NOT NULL, snapshot_sha256 TEXT NOT NULL,
          migrated_at TEXT NOT NULL
        )`);
        db.prepare('INSERT INTO joy_folder_migration VALUES (?, ?, ?, ?, ?, ?, ?)').run(
          projectId,
          'project_heads',
          'legacy.sqlite',
          sourceSha256,
          backup.manifestSha256,
          artifact.sha256,
          '2026-01-15T10:00:00.000Z',
        );
      });
      if (!committed.ok) throw new Error(committed.message);
      const captured = captureProjectFolderBinding(created.value);
      if (!captured.ok) throw new Error(captured.message);
      binding = captured.value;
    } finally {
      await created.value.close();
    }
    const catalog = new SqliteProjectFolderCatalog(catalogPath);
    try {
      if (catalog.register({ projectId, root: folderRoot, binding }).kind !== 'registered') {
        throw new Error('Fixture catalog registration failed');
      }
    } finally {
      catalog.close();
    }
    const protectedPaths = [
      sourceDbPath,
      `${sourceDbPath}-wal`,
      `${sourceDbPath}-shm`,
      mediaPath,
      snapshot.snapshotDbPath,
      snapshot.manifestPath,
      catalogPath,
      join(folderRoot, 'project.sqlite'),
      join(folderRoot, 'assets', `${legacy.mediaSha256}.bin`),
    ];
    if (!existsSync(`${sourceDbPath}-wal`))
      throw new Error('Fixture must retain an uncheckpointed WAL');
    const inventory = () =>
      protectedPaths.map((path) => (existsSync(path) ? readFileSync(path) : null));
    return {
      root,
      projectId,
      backupDir,
      backup,
      snapshot,
      catalogPath,
      folderRoot,
      legacy,
      inventory,
    };
  } catch (error) {
    legacy.walPin?.close();
    throw error;
  }
}

function attemptGuardedFolderWrite(f: Awaited<ReturnType<typeof rollbackFixture>>): number | null {
  const writer = `
    const { DatabaseSync } = require('node:sqlite');
    const lease = new DatabaseSync(process.env.JOY_TEST_GUARD_FILE);
    try {
      lease.exec('PRAGMA busy_timeout=0; BEGIN IMMEDIATE');
      const db = new DatabaseSync(process.env.JOY_TEST_DB_FILE);
      try {
        const result = db.prepare('UPDATE project_heads SET revision = ? WHERE project_id = ?')
          .run('competing-revision', process.env.JOY_TEST_PROJECT_ID);
        if (result.changes !== 1) process.exitCode = 74;
      } finally { db.close(); }
      lease.exec('ROLLBACK');
    } finally { lease.close(); }
  `;
  const env = {
    ...process.env,
    JOY_TEST_GUARD_FILE: join(f.folderRoot, 'assets', '.anchor.sqlite'),
    JOY_TEST_DB_FILE: join(f.folderRoot, 'project.sqlite'),
    JOY_TEST_PROJECT_ID: f.projectId,
    JOY_TEST_NODE: process.execPath,
    JOY_TEST_WRITER: writer,
  };
  const child =
    process.platform === 'win32'
      ? spawnSync(
          'powershell.exe',
          [
            '-NoProfile',
            '-NonInteractive',
            '-Command',
            `
        try { $guard = [IO.File]::Open($env:JOY_TEST_GUARD_FILE, 'Open', 'ReadWrite', 'ReadWrite') }
        catch { exit 32 }
        try { & $env:JOY_TEST_NODE -e $env:JOY_TEST_WRITER; $status = $LASTEXITCODE }
        finally { $guard.Dispose() }
        exit $status
      `,
          ],
          { env, encoding: 'utf8', timeout: 10_000 },
        )
      : spawnSync('flock', ['-n', '-x', env.JOY_TEST_GUARD_FILE, process.execPath, '-e', writer], {
          env,
          encoding: 'utf8',
          timeout: 10_000,
        });
  if (child.error) throw child.error;
  return child.status;
}

describe('PORT-02 rollback publication from a direct backup fixture', () => {
  it('keeps the folder writer guard through the final backup verification', async () => {
    const f = await rollbackFixture();
    const verifyBackup = backupModule.verifyPreMigrationSqliteBackup;
    let checks = 0;
    let writerStatus: number | null | undefined;
    const spy = vi
      .spyOn(backupModule, 'verifyPreMigrationSqliteBackup')
      .mockImplementation((...args) => {
        const verified = verifyBackup(...args);
        checks += 1;
        if (checks === 2) writerStatus = attemptGuardedFolderWrite(f);
        return verified;
      });
    try {
      const result = await rollbackLegacyProjectMigration({
        projectId: f.projectId,
        backupDir: f.backupDir,
        expectedBackupManifestSha256: f.backup.manifestSha256,
        folderRoot: f.folderRoot,
      });
      expect(result.ok, result.ok ? '' : result.message).toBe(true);
      expect(checks).toBe(2);
      expect(writerStatus).toBe(process.platform === 'win32' ? 32 : 1);
      const catalog = new SqliteProjectFolderCatalog(f.catalogPath, { readOnly: true });
      try {
        expect(catalog.get(f.projectId)?.root).toBe(f.folderRoot);
      } finally {
        catalog.close();
      }
      const db = new DatabaseSync(join(f.folderRoot, 'project.sqlite'), { readOnly: true });
      try {
        expect(readSavedProjectHeadFromDatabase(db, f.projectId)?.revision).not.toBe(
          'competing-revision',
        );
      } finally {
        db.close();
      }
    } finally {
      spy.mockRestore();
      f.legacy.walPin?.close();
    }
  });

  it('refuses to unregister a different catalog binding at the same root', async () => {
    const f = await rollbackFixture();
    try {
      const catalog = new SqliteProjectFolderCatalog(f.catalogPath);
      try {
        const record = catalog.get(f.projectId);
        expect(record?.binding).toBeDefined();
        const expected = record!.binding!;
        const replacement = {
          ...expected,
          root: { ...expected.root, ino: (BigInt(expected.root.ino) + 1n).toString() },
        };
        const other = new DatabaseSync(f.catalogPath);
        try {
          other
            .prepare('UPDATE project_folder_catalog SET binding_json = ? WHERE project_id = ?')
            .run(JSON.stringify(replacement), f.projectId);
        } finally {
          other.close();
        }
        const outcome = catalog.unregister(f.projectId, f.folderRoot, expected);
        expect(outcome.kind).toBe('conflict');
        expect(catalog.get(f.projectId)?.binding).toEqual(replacement);
        expect(catalog.unregister(f.projectId, f.folderRoot, replacement).kind).toBe(
          'unregistered',
        );
      } finally {
        catalog.close();
      }
    } finally {
      f.legacy.walPin?.close();
    }
  });

  it('preserves a competing committed edit and refuses later folder verification', async () => {
    const f = await rollbackFixture();
    try {
      const opened = await openProjectFolder(f.folderRoot, f.projectId, 'write');
      expect(opened.ok).toBe(true);
      if (!opened.ok) return;
      let editedRevision = '';
      try {
        const committed = await withProjectFolderOperation(
          opened.value,
          f.projectId,
          true,
          (db) => {
            const store = new SqliteProjectHeadStore({ database: db });
            try {
              const current = store.readHead(f.projectId)!;
              return store.commitWithUndo({
                projectId: f.projectId,
                requestKey: 'competing-edit',
                expectedRevision: current.revision,
                bundle: {
                  ...current.bundle,
                  visual: { ...current.bundle.visual, title: 'Competing edit' },
                },
                policyDigest: 'competing-edit',
                operationDigest: 'b'.repeat(64),
              });
            } finally {
              store.close();
            }
          },
        );
        expect(committed.ok).toBe(true);
        if (!committed.ok) return;
        editedRevision = committed.value.resultingRevision;
        const busy = await rollbackLegacyProjectMigration({
          projectId: f.projectId,
          backupDir: f.backupDir,
          expectedBackupManifestSha256: f.backup.manifestSha256,
          catalogPath: f.catalogPath,
          restoreDbPath: join(f.root, 'contended-restore', 'legacy.sqlite'),
        });
        expect(busy).toMatchObject({ ok: false, code: 'busy' });
      } finally {
        await opened.value.close();
      }
      const refused = await rollbackLegacyProjectMigration({
        projectId: f.projectId,
        backupDir: f.backupDir,
        expectedBackupManifestSha256: f.backup.manifestSha256,
        catalogPath: f.catalogPath,
        restoreDbPath: join(f.root, 'contended-restore', 'legacy.sqlite'),
      });
      expect(refused).toMatchObject({ ok: false, code: 'changed' });
      const catalog = new SqliteProjectFolderCatalog(f.catalogPath, { readOnly: true });
      try {
        expect(catalog.get(f.projectId)?.root).toBe(f.folderRoot);
      } finally {
        catalog.close();
      }
      const db = new DatabaseSync(join(f.folderRoot, 'project.sqlite'), { readOnly: true });
      try {
        const head = readSavedProjectHeadFromDatabase(db, f.projectId);
        expect(head?.revision).toBe(editedRevision);
        expect(head?.bundle.visual.title).toBe('Competing edit');
      } finally {
        db.close();
      }
    } finally {
      f.legacy.walPin?.close();
    }
  });

  it('keeps a previously located writer visible when rollback is refused', async () => {
    const f = await rollbackFixture();
    try {
      const catalog = new SqliteProjectFolderCatalog(f.catalogPath, { readOnly: true });
      let located;
      try {
        located = catalog.get(f.projectId);
      } finally {
        catalog.close();
      }
      expect(located?.binding).toBeDefined();
      const staleRestoreDir = join(f.root, 'stale-locator-restore');
      mkdirSync(staleRestoreDir, { recursive: true });
      const conflictingRestoreTarget = join(staleRestoreDir, 'legacy.sqlite');
      writeFileSync(conflictingRestoreTarget, 'existing-conflicting-db');
      const refused = await rollbackLegacyProjectMigration({
        projectId: f.projectId,
        backupDir: f.backupDir,
        expectedBackupManifestSha256: f.backup.manifestSha256,
        catalogPath: f.catalogPath,
        restoreDbPath: conflictingRestoreTarget,
      });
      expect(refused).toMatchObject({ ok: false, code: 'exists' });
      expect(readFileSync(conflictingRestoreTarget, 'utf8')).toBe('existing-conflicting-db');
      const opened = await openProjectFolder(
        located!.root,
        f.projectId,
        'write',
        undefined,
        located!.binding,
      );
      expect(opened.ok).toBe(true);
      if (!opened.ok) return;
      let revision = '';
      try {
        const committed = await withProjectFolderOperation(
          opened.value,
          f.projectId,
          true,
          (db) => {
            const store = new SqliteProjectHeadStore({ database: db });
            try {
              const current = store.readHead(f.projectId)!;
              return store.commitWithUndo({
                projectId: f.projectId,
                requestKey: 'previously-located-writer',
                expectedRevision: current.revision,
                bundle: {
                  ...current.bundle,
                  visual: { ...current.bundle.visual, title: 'Still visible' },
                },
                policyDigest: 'previously-located-writer',
                operationDigest: 'c'.repeat(64),
              });
            } finally {
              store.close();
            }
          },
        );
        expect(committed.ok).toBe(true);
        if (!committed.ok) return;
        revision = committed.value.resultingRevision;
      } finally {
        await opened.value.close();
      }
      const after = new SqliteProjectFolderCatalog(f.catalogPath, { readOnly: true });
      try {
        expect(after.get(f.projectId)).toEqual(located);
      } finally {
        after.close();
      }
      const db = new DatabaseSync(join(f.folderRoot, 'project.sqlite'), { readOnly: true });
      try {
        const head = readSavedProjectHeadFromDatabase(db, f.projectId);
        expect(head?.revision).toBe(revision);
        expect(head?.bundle.visual.title).toBe('Still visible');
      } finally {
        db.close();
      }
    } finally {
      f.legacy.walPin?.close();
    }
  });

  it('refuses a bound folder whose catalog has lost its exact binding', async () => {
    const f = await rollbackFixture();
    try {
      const db = new DatabaseSync(f.catalogPath);
      try {
        db.prepare(
          'UPDATE project_folder_catalog SET binding_json = NULL WHERE project_id = ?',
        ).run(f.projectId);
      } finally {
        db.close();
      }
      const refused = await rollbackLegacyProjectMigration({
        projectId: f.projectId,
        backupDir: f.backupDir,
        expectedBackupManifestSha256: f.backup.manifestSha256,
        catalogPath: f.catalogPath,
        restoreDbPath: join(f.root, 'unbound-restore', 'legacy.sqlite'),
      });
      expect(refused).toMatchObject({ ok: false, code: 'changed' });
      const catalog = new SqliteProjectFolderCatalog(f.catalogPath, { readOnly: true });
      try {
        expect(catalog.get(f.projectId)?.root).toBe(f.folderRoot);
      } finally {
        catalog.close();
      }
    } finally {
      f.legacy.walPin?.close();
    }
  });

  // This stays an ordinary failing test until real restore publication and the
  // post-release writer handoff are both safe; neither refusal is bypassed here.
  it('blocks an in-flight folder writer through restore and catalog unregister', async () => {
    const f = await rollbackFixture();
    const unregister = SqliteProjectFolderCatalog.prototype.unregister;
    let writerStatus: number | null | undefined;
    const spy = vi
      .spyOn(SqliteProjectFolderCatalog.prototype, 'unregister')
      .mockImplementation(function (this: SqliteProjectFolderCatalog, ...args) {
        writerStatus = attemptGuardedFolderWrite(f);
        return unregister.apply(this, args);
      });
    try {
      const result = await rollbackLegacyProjectMigration({
        projectId: f.projectId,
        backupDir: f.backupDir,
        expectedBackupManifestSha256: f.backup.manifestSha256,
        catalogPath: f.catalogPath,
        restoreDbPath: join(f.root, 'in-flight-restore', 'legacy.sqlite'),
      });
      expect(result.ok, result.ok ? '' : result.message).toBe(true);
      expect(writerStatus).toBe(process.platform === 'win32' ? 32 : 1);
      if (!result.ok) return;
      expect(result.value.catalogUnregistered).toBe(true);
      const catalog = new SqliteProjectFolderCatalog(f.catalogPath, { readOnly: true });
      try {
        expect(catalog.get(f.projectId)).toBeUndefined();
      } finally {
        catalog.close();
      }
      const db = new DatabaseSync(join(f.folderRoot, 'project.sqlite'), { readOnly: true });
      try {
        expect(readSavedProjectHeadFromDatabase(db, f.projectId)?.revision).not.toBe(
          'competing-revision',
        );
      } finally {
        db.close();
      }
    } finally {
      spy.mockRestore();
      f.legacy.walPin?.close();
    }
  });

  it('verifies the backup for read-only recovery without changing the catalog', async () => {
    const f = await rollbackFixture();
    try {
      const before = f.inventory();
      const result = await rollbackLegacyProjectMigration({
        projectId: f.projectId,
        backupDir: f.backupDir,
        expectedBackupManifestSha256: f.backup.manifestSha256,
      });
      expect(result).toMatchObject({
        ok: true,
        value: { projectId: f.projectId, catalogUnregistered: false },
      });
      expect(f.inventory()).toEqual(before);
      const recovered = new DatabaseSync(
        `${pathToFileURL(f.snapshot.snapshotDbPath).href}?immutable=1`,
        { readOnly: true },
      );
      try {
        const head = readSavedProjectHeadFromDatabase(recovered, f.projectId);
        expect(
          (head?.bundle.visual as unknown as Record<string, unknown>)['legacyUnknownRoot'],
        ).toEqual({ retained: 'yes' });
      } finally {
        recovered.close();
      }
      expect(f.inventory()).toEqual(before);
    } finally {
      f.legacy.walPin?.close();
    }
  });

  it('restores a verified backup into a fresh private directory before unregistering the catalog', async () => {
    const f = await rollbackFixture();
    try {
      const before = f.inventory();
      const restoreDbPath = join(f.root, 'fresh-restore', 'legacy.sqlite');
      const result = await rollbackLegacyProjectMigration({
        projectId: f.projectId,
        backupDir: f.backupDir,
        expectedBackupManifestSha256: f.backup.manifestSha256,
        catalogPath: f.catalogPath,
        restoreDbPath,
      });
      if (!result.ok) {
        expect(existsSync(join(f.root, 'fresh-restore'))).toBe(false);
        expect(f.inventory()).toEqual(before);
        const catalog = new SqliteProjectFolderCatalog(f.catalogPath, { readOnly: true });
        try {
          expect(catalog.get(f.projectId)?.root).toBe(f.folderRoot);
        } finally {
          catalog.close();
        }
      }
      expect(result.ok, result.ok ? '' : result.message).toBe(true);
      if (!result.ok) return;
      expect(result.value).toMatchObject({
        restoredDbPath: restoreDbPath,
        catalogUnregistered: true,
      });
      expect(readFileSync(restoreDbPath)).toEqual(readFileSync(f.snapshot.snapshotDbPath));
      const recovered = new DatabaseSync(restoreDbPath, { readOnly: true });
      try {
        const head = readSavedProjectHeadFromDatabase(recovered, f.projectId);
        expect(
          (head?.bundle.visual as unknown as Record<string, unknown>)['legacyUnknownRoot'],
        ).toEqual({ retained: 'yes' });
      } finally {
        recovered.close();
      }
      const after = f.inventory();
      for (let i = 0; i < before.length; i += 1) {
        if (i !== 6) expect(after[i]).toEqual(before[i]); // The catalog is the only intended mutation.
      }
      const catalog = new SqliteProjectFolderCatalog(f.catalogPath, { readOnly: true });
      try {
        expect(catalog.get(f.projectId)).toBeUndefined();
      } finally {
        catalog.close();
      }
    } finally {
      f.legacy.walPin?.close();
    }
  });

  it('does not unregister a catalog entry when no restored database was published', async () => {
    const f = await rollbackFixture();
    try {
      const before = f.inventory();
      const result = await rollbackLegacyProjectMigration({
        projectId: f.projectId,
        backupDir: f.backupDir,
        expectedBackupManifestSha256: f.backup.manifestSha256,
        catalogPath: f.catalogPath,
      });
      expect(result).toMatchObject({ ok: false, code: 'invalid-input' });
      expect(f.inventory()).toEqual(before);
      const catalog = new SqliteProjectFolderCatalog(f.catalogPath, { readOnly: true });
      try {
        expect(catalog.get(f.projectId)?.root).toBe(f.folderRoot);
      } finally {
        catalog.close();
      }
    } finally {
      f.legacy.walPin?.close();
    }
  });

  it('refuses a parent directory created by another process even without SQLite sidecars', async () => {
    const f = await rollbackFixture();
    const privateDir = join(f.root, 'other-process-restore');
    const marker = join(privateDir, 'other-process-file');
    const restoreDbPath = join(privateDir, 'legacy.sqlite');
    const child = spawn(
      process.execPath,
      [
        '-e',
        `
      const fs = require('node:fs');
      fs.mkdirSync(process.argv[1], { mode: 0o700 });
      fs.writeFileSync(process.argv[2], 'foreign marker', { flag: 'wx' });
      process.stdout.write('ready');
      process.stdin.resume();
      process.stdin.on('end', () => process.exit(0));
    `,
        privateDir,
        marker,
      ],
      { stdio: ['pipe', 'pipe', 'pipe'] },
    );
    const exit = once(child, 'exit');
    try {
      const [ready] = await Promise.race([
        once(child.stdout, 'data'),
        exit.then(([code]) => {
          throw new Error(`Contending process exited before readiness: ${code}`);
        }),
      ]);
      expect(String(ready)).toBe('ready');
      const before = f.inventory();
      const result = await rollbackLegacyProjectMigration({
        projectId: f.projectId,
        backupDir: f.backupDir,
        expectedBackupManifestSha256: f.backup.manifestSha256,
        catalogPath: f.catalogPath,
        restoreDbPath,
      });
      expect(result.ok).toBe(false);
      if (!result.ok) expect(['busy', 'exists']).toContain(result.code);
      expect(existsSync(restoreDbPath)).toBe(false);
      expect(readFileSync(marker, 'utf8')).toBe('foreign marker');
      expect(f.inventory()).toEqual(before);
    } finally {
      child.stdin.end();
      await exit;
      f.legacy.walPin?.close();
    }
  }, 15_000);

  it.each(['', '-wal', '-shm', '-journal'])(
    "preserves a live second process's destination%s and other files",
    async (suffix) => {
      const f = await rollbackFixture();
      const privateDir = join(f.root, 'restore-owned');
      mkdirSync(privateDir, { mode: 0o700 });
      const restoreDbPath = join(privateDir, 'legacy.sqlite');
      const foreignPath = `${restoreDbPath}${suffix}`;
      const marker = join(privateDir, 'other-process-file');
      expect(existsSync(foreignPath)).toBe(false);
      const child = spawn(
        process.execPath,
        [
          '-e',
          `
      const fs = require('node:fs');
      const fd = fs.openSync(process.argv[1], 'wx');
      fs.writeFileSync(fd, 'foreign SQLite state');
      fs.writeFileSync(process.argv[2], 'foreign marker', { flag: 'wx' });
      process.stdout.write('ready');
      process.stdin.resume();
      process.stdin.on('end', () => { fs.closeSync(fd); process.exit(0); });
    `,
          foreignPath,
          marker,
        ],
        { stdio: ['pipe', 'pipe', 'pipe'] },
      );
      const exit = once(child, 'exit');
      try {
        const [ready] = await Promise.race([
          once(child.stdout, 'data'),
          exit.then(([code]) => {
            throw new Error(`Contending process exited before readiness: ${code}`);
          }),
        ]);
        expect(String(ready)).toBe('ready');
        const before = f.inventory();
        const result = await rollbackLegacyProjectMigration({
          projectId: f.projectId,
          backupDir: f.backupDir,
          expectedBackupManifestSha256: f.backup.manifestSha256,
          catalogPath: f.catalogPath,
          restoreDbPath,
          overwriteRestoreDb: true,
        });
        expect(result).toMatchObject({ ok: false, code: suffix === '' ? 'exists' : 'busy' });
        expect(child.exitCode).toBeNull();
        expect(readFileSync(foreignPath, 'utf8')).toBe('foreign SQLite state');
        expect(readFileSync(marker, 'utf8')).toBe('foreign marker');
        expect(f.inventory()).toEqual(before);
        const catalog = new SqliteProjectFolderCatalog(f.catalogPath, { readOnly: true });
        try {
          expect(catalog.get(f.projectId)?.root).toBe(f.folderRoot);
        } finally {
          catalog.close();
        }
      } finally {
        child.stdin.end();
        await exit;
        f.legacy.walPin?.close();
      }
    },
    15_000,
  );
});

describe('rollback restore replacement safety without migration', () => {
  it.each([false, true])(
    'refuses existing files, even identical bytes, with replace=%s',
    async (overwriteRestoreDb) => {
      const root = fixture();
      const sourceDbPath = join(root, 'legacy.sqlite');
      const mediaPath = join(root, 'media.bin');
      const projectId = '550e8400-e29b-41d4-a716-446655440000';
      writeFileSync(mediaPath, 'fixture media');
      const legacy = createLegacyV112Database({
        dbPath: sourceDbPath,
        projectId,
        title: 'Legacy',
        mediaPath,
        unknownNested: {},
      });
      try {
        const backupDir = join(root, 'backup');
        const backup = await createPreMigrationSqliteBackup({ sourceDbPath, backupDir });
        const snapshot = verifyPreMigrationSqliteBackup(backupDir, {
          expectedManifestSha256: backup.manifestSha256,
        });
        const snapshotBytes = readFileSync(snapshot.snapshotDbPath);
        for (const bytes of [Buffer.from('concurrent edit'), snapshotBytes]) {
          const restoreDbPath = join(root, `existing-${bytes.length}.sqlite`);
          writeFileSync(restoreDbPath, bytes);
          const result = await rollbackLegacyProjectMigration({
            projectId,
            backupDir,
            expectedBackupManifestSha256: backup.manifestSha256,
            restoreDbPath,
            overwriteRestoreDb,
          });
          expect(result.ok).toBe(false);
          if (!result.ok) expect(result.code).toBe('exists');
          expect(readFileSync(restoreDbPath)).toEqual(bytes);
          expect(readFileSync(snapshot.snapshotDbPath)).toEqual(snapshotBytes);
        }
      } finally {
        legacy.walPin?.close();
      }
    },
  );

  it.each(['-wal', '-shm', '-journal'])('preserves an existing %s sidecar', async (suffix) => {
    const root = fixture();
    const sourceDbPath = join(root, 'legacy.sqlite');
    const mediaPath = join(root, 'media.bin');
    const projectId = '550e8400-e29b-41d4-a716-446655440000';
    writeFileSync(mediaPath, 'fixture media');
    const legacy = createLegacyV112Database({
      dbPath: sourceDbPath,
      projectId,
      title: 'Legacy',
      mediaPath,
      unknownNested: {},
    });
    try {
      const backupDir = join(root, 'backup');
      const backup = await createPreMigrationSqliteBackup({ sourceDbPath, backupDir });
      const restoreDbPath = join(root, 'restore.sqlite');
      const sidecar = `${restoreDbPath}${suffix}`;
      writeFileSync(sidecar, 'contending sidecar');
      const result = await rollbackLegacyProjectMigration({
        projectId,
        backupDir,
        expectedBackupManifestSha256: backup.manifestSha256,
        restoreDbPath,
        overwriteRestoreDb: true,
      });
      expect(result.ok).toBe(false);
      expect(readFileSync(sidecar, 'utf8')).toBe('contending sidecar');
      expect(existsSync(restoreDbPath)).toBe(false);
    } finally {
      legacy.walPin?.close();
    }
  });

  it('refuses a non-isolated pre-existing parent directory and restores cleanly into a fresh isolated directory', async () => {
    const root = fixture();
    const sourceDbPath = join(root, 'legacy.sqlite');
    const mediaPath = join(root, 'media.bin');
    const projectId = '550e8400-e29b-41d4-a716-446655440000';
    writeFileSync(mediaPath, 'fixture media');
    const legacy = createLegacyV112Database({
      dbPath: sourceDbPath,
      projectId,
      title: 'Legacy',
      mediaPath,
      unknownNested: {},
    });
    try {
      const backupDir = join(root, 'backup');
      const backup = await createPreMigrationSqliteBackup({ sourceDbPath, backupDir });
      const restoreDbPath = join(root, 'restore.sqlite');
      const result = await rollbackLegacyProjectMigration({
        projectId,
        backupDir,
        expectedBackupManifestSha256: backup.manifestSha256,
        restoreDbPath,
        overwriteRestoreDb: true,
      });
      expect(result).toMatchObject({ ok: false, code: 'busy' });
      if (!result.ok) expect(result.message).toContain('already contains files');
      expect(existsSync(restoreDbPath)).toBe(false);
      for (const suffix of ['-wal', '-shm', '-journal'])
        expect(existsSync(`${restoreDbPath}${suffix}`)).toBe(false);

      const isolatedRestoreDbPath = join(root, 'fresh-isolated-restore', 'restore.sqlite');
      const okRestore = await rollbackLegacyProjectMigration({
        projectId,
        backupDir,
        expectedBackupManifestSha256: backup.manifestSha256,
        restoreDbPath: isolatedRestoreDbPath,
      });
      expect(okRestore.ok, okRestore.ok ? '' : okRestore.message).toBe(true);
      expect(existsSync(isolatedRestoreDbPath)).toBe(true);
    } finally {
      legacy.walPin?.close();
    }
  });
});

describe('legacy v1.1.2 to v1.1.4 project folder migration (PORT-02-T2)', () => {
  it.each(['DELETE', 'WAL'] as const)(
    'includes a previously committed %s edit rather than an older snapshot',
    async (mode) => {
      const root = fixture();
      const sourceDbPath = join(root, 'legacy.sqlite');
      const mediaPath = join(root, 'media.bin');
      const backupDir = join(root, 'snapshot');
      const catalogPath = join(root, 'catalog.sqlite');
      const projectId = '550e8400-e29b-41d4-a716-446655440000';
      writeFileSync(mediaPath, 'disposable media');
      const legacy = createLegacyV112Database({
        dbPath: sourceDbPath,
        projectId,
        title: 'Legacy',
        mediaPath,
        unknownNested: {},
        pinUncheckpointedWal: mode === 'WAL',
      });
      const writer = new DatabaseSync(sourceDbPath);
      try {
        if (mode === 'DELETE') writer.exec('PRAGMA journal_mode = DELETE');
        const backup = await createPreMigrationSqliteBackup({ sourceDbPath, backupDir });
        const snapshot = verifyPreMigrationSqliteBackup(backupDir, {
          expectedManifestSha256: backup.manifestSha256,
        });
        const snapshotBytes = readFileSync(snapshot.snapshotDbPath);
        writer
          .prepare(
            "UPDATE project_heads SET bundle_json = json_set(bundle_json, '$.lateEdit', 'accepted') WHERE project_id = ?",
          )
          .run(projectId);
        const result = await migrateLegacyProjectToFolder({
          sourceDbPath,
          projectId,
          backupDir: join(root, 'migration-backup'),
          projectsRoot: join(root, 'projects'),
          catalogPath,
        });
        expect(result.ok, result.ok ? '' : result.message).toBe(true);
        if (!result.ok) return;
        // Verified backup snapshot was taken BEFORE installing the post-backup durable fence.
        expect(readFileSync(snapshot.snapshotDbPath)).toEqual(snapshotBytes);
        expect(existsSync(catalogPath)).toBe(true);
        const fenceMeta = readLegacyProjectFenceMetadata(sourceDbPath, projectId);
        expect(fenceMeta).toMatchObject({
          projectId,
          migrationState: 'migrated',
          backupManifestSha256: result.value.backupManifestSha256,
        });
        const row = writer
          .prepare('SELECT project_id, bundle_json FROM project_heads WHERE project_id = ?')
          .get(projectId) as { project_id: string; bundle_json: string };
        expect(row.project_id).toBe(projectId);
        expect(JSON.parse(row.bundle_json).lateEdit).toBe('accepted');
        const saved = new DatabaseSync(snapshot.snapshotDbPath, { readOnly: true });
        try {
          const old = saved
            .prepare('SELECT project_id, bundle_json FROM project_heads WHERE project_id = ?')
            .get(projectId) as { project_id: string; bundle_json: string };
          expect(old.project_id).toBe(projectId);
          expect(JSON.parse(old.bundle_json).lateEdit).toBeUndefined();
        } finally {
          saved.close();
        }
        const current = verifyPreMigrationSqliteBackup(result.value.backupDir, {
          expectedManifestSha256: result.value.backupManifestSha256,
        });
        const currentDb = new DatabaseSync(current.snapshotDbPath, { readOnly: true });
        try {
          const latest = currentDb
            .prepare('SELECT bundle_json FROM project_heads WHERE project_id = ?')
            .get(projectId) as { bundle_json: string };
          expect(JSON.parse(latest.bundle_json).lateEdit).toBe('accepted');
        } finally {
          currentDb.close();
        }
        const opened = await openProjectFolder(result.value.folderRoot, projectId, 'read-only');
        if (!opened.ok) throw new Error(opened.message);
        try {
          const head = await withProjectFolderOperation(opened.value, projectId, false, (db) =>
            readSavedProjectHeadFromDatabase(db, projectId),
          );
          expect(head.ok).toBe(true);
          if (head.ok)
            expect((head.value?.bundle as unknown as Record<string, unknown>)['lateEdit']).toBe(
              'accepted',
            );
        } finally {
          await opened.value.close();
        }
      } finally {
        writer.close();
        legacy.walPin?.close();
      }
    },
  );

  it.each(['DELETE', 'WAL'] as const)(
    'blocks an independent %s writer during and after catalog cutover',
    async (mode) => {
      const root = fixture();
      const sourceDbPath = join(root, 'legacy.sqlite');
      const mediaPath = join(root, 'media.bin');
      const projectId = '550e8400-e29b-41d4-a716-446655440000';
      writeFileSync(mediaPath, 'disposable media');
      const legacy = createLegacyV112Database({
        dbPath: sourceDbPath,
        projectId,
        title: 'Legacy',
        mediaPath,
        unknownNested: {},
        pinUncheckpointedWal: mode === 'WAL',
      });
      try {
        if (mode === 'DELETE') {
          const db = new DatabaseSync(sourceDbPath);
          try {
            db.exec('PRAGMA journal_mode = DELETE');
          } finally {
            db.close();
          }
        }
        expect(externalLegacyWrite(sourceDbPath, projectId, 'before')).toBe('accepted');
        let attempted = false;
        const result = await migrateLegacyProjectToFolder({
          sourceDbPath,
          projectId,
          backupDir: join(root, 'backup'),
          projectsRoot: join(root, 'projects'),
          catalogPath: join(root, 'catalog.sqlite'),
          beforeCatalogCutover: () => {
            attempted = true;
            expect(['busy', 'fenced']).toContain(
              externalLegacyWrite(sourceDbPath, projectId, 'during'),
            );
          },
        });
        expect(result.ok, result.ok ? '' : result.message).toBe(true);
        if (!result.ok) return;
        expect(attempted).toBe(true);
        expect(externalLegacyWrite(sourceDbPath, projectId, 'after')).toBe('fenced');
        const opened = await openProjectFolder(result.value.folderRoot, projectId, 'read-only');
        if (!opened.ok) throw new Error(opened.message);
        try {
          const head = await withProjectFolderOperation(opened.value, projectId, false, (db) =>
            readSavedProjectHeadFromDatabase(db, projectId),
          );
          expect(head.ok).toBe(true);
          if (head.ok)
            expect(
              (head.value?.bundle as unknown as Record<string, unknown>)['externalWrite'],
            ).toBe('before');
        } finally {
          await opened.value.close();
        }
        const source = new DatabaseSync(sourceDbPath, { readOnly: true });
        try {
          const row = source
            .prepare('SELECT bundle_json FROM project_heads WHERE project_id = ?')
            .get(projectId) as { bundle_json: string };
          expect(JSON.parse(row.bundle_json).externalWrite).toBe('before');
        } finally {
          source.close();
        }
      } finally {
        legacy.walPin?.close();
      }
    },
  );

  it('refuses an unpaired WAL without -shm non-destructively and captures crash-leftover WAL+SHM edits cleanly', async () => {
    const root = fixture();
    const unpairedDbPath = join(root, 'unpaired.sqlite');
    const sourceDbPath = join(root, 'orphan.sqlite');
    const projectId = '550e8400-e29b-41d4-a716-446655440000';
    const mediaPath = join(root, 'media.bin');
    writeFileSync(mediaPath, 'disposable media');

    // 1. Unpaired WAL without -shm MUST refuse cleanly without touching DB or WAL bytes.
    createLegacyV112Database({
      dbPath: unpairedDbPath,
      projectId,
      title: 'Unpaired',
      mediaPath,
      unknownNested: {},
    });
    const walOnlyChild = spawnSync(
      process.execPath,
      [
        '-e',
        `
      const { DatabaseSync } = require('node:sqlite');
      const db = new DatabaseSync(process.argv[1]);
      db.exec('PRAGMA wal_autocheckpoint=0');
      db.prepare("UPDATE project_heads SET bundle_json = json_set(bundle_json, '$.orphanEdit', 'unrecovered') WHERE project_id = ?").run(process.argv[2]);
      process.exit(0);
    `,
        unpairedDbPath,
        projectId,
      ],
      { encoding: 'utf8', timeout: 10_000 },
    );
    expect(walOnlyChild.status).toBe(0);
    unlinkSync(`${unpairedDbPath}-shm`);
    const unpairedBefore = [unpairedDbPath, `${unpairedDbPath}-wal`].map((p) => readFileSync(p));
    const unpairedResult = await migrateLegacyProjectToFolder({
      sourceDbPath: unpairedDbPath,
      projectId,
      backupDir: join(root, 'backup-unpaired'),
      projectsRoot: join(root, 'projects-unpaired'),
      catalogPath: join(root, 'catalog-unpaired.sqlite'),
    });
    expect(unpairedResult).toMatchObject({ ok: false, code: 'backup-failed' });
    expect([unpairedDbPath, `${unpairedDbPath}-wal`].map((p) => readFileSync(p))).toEqual(
      unpairedBefore,
    );
    expect(existsSync(join(root, 'catalog-unpaired.sqlite'))).toBe(false);

    // 2. Crash-leftover WAL+SHM captures committed WAL edit faithfully into verified backup and migrated folder BEFORE fencing.
    createLegacyV112Database({
      dbPath: sourceDbPath,
      projectId,
      title: 'Legacy',
      mediaPath,
      unknownNested: {},
    });
    const child = spawnSync(
      process.execPath,
      [
        '-e',
        `
      const { DatabaseSync } = require('node:sqlite');
      const db = new DatabaseSync(process.argv[1]);
      db.exec('PRAGMA wal_autocheckpoint=0');
      db.prepare("UPDATE project_heads SET bundle_json = json_set(bundle_json, '$.orphanEdit', 'uncheckpointed') WHERE project_id = ?").run(process.argv[2]);
      process.exit(0);
    `,
        sourceDbPath,
        projectId,
      ],
      { encoding: 'utf8', timeout: 10_000 },
    );
    expect(child.error).toBeUndefined();
    expect(child.status, child.stderr).toBe(0);
    expect(existsSync(`${sourceDbPath}-wal`)).toBe(true);
    expect(existsSync(`${sourceDbPath}-shm`)).toBe(true);
    const result = await migrateLegacyProjectToFolder({
      sourceDbPath,
      projectId,
      backupDir: join(root, 'backup'),
      projectsRoot: join(root, 'projects'),
      catalogPath: join(root, 'catalog.sqlite'),
    });
    expect(result.ok, result.ok ? '' : result.message).toBe(true);
    if (!result.ok) return;
    const reopened = await openProjectFolder(result.value.folderRoot, projectId, 'read-only');
    expect(reopened.ok).toBe(true);
    if (reopened.ok) {
      try {
        const head = await withProjectFolderOperation(reopened.value, projectId, false, (db) =>
          readSavedProjectHeadFromDatabase(db, projectId),
        );
        expect(
          head.ok && (head.value?.bundle as unknown as Record<string, unknown>)['orphanEdit'],
        ).toBe('uncheckpointed');
      } finally {
        await reopened.value.close();
      }
    }
  });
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
      expect(migrated.value.postFenceDigest).toMatch(/^[a-f0-9]{64}$/u);
      expect(migrated.value.fencedAt).toBeTruthy();

      // Post-backup durable migration fence recorded in source DB while project rows remain intact.
      const fenceMeta = readLegacyProjectFenceMetadata(sourceDbPath, canonicalUuid);
      expect(fenceMeta).toMatchObject({
        projectId: canonicalUuid,
        backupManifestSha256: migrated.value.backupManifestSha256,
        preFenceSourceSha256: sourceHashBefore,
        postFenceDigest: migrated.value.postFenceDigest,
        migrationState: 'migrated',
      });

      // Verified T1 backup remains valid and intact.
      const verifiedBackup = verifyPreMigrationSqliteBackup(migrated.value.backupDir, {
        expectedManifestSha256: migrated.value.backupManifestSha256,
      });
      expect(verifiedBackup.manifestSha256).toBe(migrated.value.backupManifestSha256);

      // Close source WAL connection and verify destination folder is self-contained & reopenable.
      legacy.walPin?.close();

      const inspected = await inspectProjectFolder(migrated.value.folderRoot);
      expect(inspected).toEqual({ ok: true, value: { projectId: canonicalUuid } });

      const reopened = await openProjectFolder(
        migrated.value.folderRoot,
        canonicalUuid,
        'read-only',
      );
      expect(reopened.ok).toBe(true);
      if (!reopened.ok) return;
      try {
        const readHead = await withProjectFolderOperation(
          reopened.value,
          canonicalUuid,
          false,
          (db) => readSavedProjectHeadFromDatabase(db, canonicalUuid),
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
        expect(
          (visualRecord['assets'] as Record<string, Record<string, unknown>>)[legacy.assetId]?.[
            'customAssetTag'
          ],
        ).toEqual({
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
          {
            id: legacy.assetId,
            kind: 'video',
            sha256: legacy.mediaSha256,
            bytes: legacy.mediaBytes,
          },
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
        // Catalog pointer must NOT point to the folder before final cutover (only pending intent exists).
        const preCutoverCatalog = new SqliteProjectFolderCatalog(catalogPath, { readOnly: true });
        try {
          expect(preCutoverCatalog.get(projectId)).toBeUndefined();
          expect(preCutoverCatalog.projectDisposition(projectId)).toEqual({ kind: 'pending' });
        } finally {
          preCutoverCatalog.close();
        }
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

    const legacyUuid = '9c8d7e6f-aaaa-4bbb-8ccc-ddddeeeeffff';
    createLegacyV112Database({
      dbPath: sourceDbPath,
      projectId: legacyUuid,
      title: 'Partial Failure',
      mediaPath,
      unknownNested: { keep: { v: 1 } },
    });

    // Case A: fail mid-folder population before head commit (leaves partial folder & catalog pointer unbound).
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
      const partialHead = await withProjectFolderOperation(
        partialOpen.value,
        legacyUuid,
        false,
        (db) => readSavedProjectHeadFromDatabase(db, legacyUuid),
      );
      expect(partialHead).toEqual({ ok: true, value: undefined });
      await partialOpen.value.close();
    }

    // Case A single-resume: re-running migration with the same backupDir resumes and finishes cutover cleanly.
    const resumedAfterPartial = await migrateLegacyProjectToFolder({
      sourceDbPath,
      projectId: legacyUuid,
      backupDir: partialBackupDir,
      projectsRoot,
      catalogPath,
    });
    expect(resumedAfterPartial.ok, resumedAfterPartial.ok ? '' : resumedAfterPartial.message).toBe(
      true,
    );
    if (resumedAfterPartial.ok) {
      expect(resumedAfterPartial.value.resumed).toBe(true);
      expect(resumedAfterPartial.value.folderRoot).toBe(partialRoot);
    }

    // Case B: simulated crash right before catalog cutover on a fresh project leaves catalog pointer unchanged, then resumes once.
    const cutoverUuid = '9c8d7e6f-aaaa-4bbb-8ccc-000000000002';
    const cutoverSourceDbPath = join(legacyDir, 'legacy-cutover.sqlite');
    createLegacyV112Database({
      dbPath: cutoverSourceDbPath,
      projectId: cutoverUuid,
      title: 'Cutover Crash',
      mediaPath,
      unknownNested: { keep: { v: 2 } },
    });
    const cutoverBackupDir = join(root, 'backup-cutover');
    const cutoverFailure = await migrateLegacyProjectToFolder({
      sourceDbPath: cutoverSourceDbPath,
      projectId: cutoverUuid,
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

    const catalogAfterCutoverFailure = new SqliteProjectFolderCatalog(catalogPath, {
      readOnly: true,
    });
    try {
      expect(catalogAfterCutoverFailure.get(existingId)?.root).toBe(existingFolder.value.root);
      expect(catalogAfterCutoverFailure.get(cutoverUuid)).toBeUndefined();
    } finally {
      catalogAfterCutoverFailure.close();
    }

    const cutoverResumed = await migrateLegacyProjectToFolder({
      sourceDbPath: cutoverSourceDbPath,
      projectId: cutoverUuid,
      backupDir: cutoverBackupDir,
      projectsRoot,
      catalogPath,
    });
    expect(cutoverResumed.ok, cutoverResumed.ok ? '' : cutoverResumed.message).toBe(true);
    if (!cutoverResumed.ok) return;
    expect(cutoverResumed.value.resumed).toBe(true);
    const catalogAfterResume = new SqliteProjectFolderCatalog(catalogPath, { readOnly: true });
    try {
      expect(catalogAfterResume.get(cutoverUuid)?.root).toBe(cutoverResumed.value.folderRoot);
    } finally {
      catalogAfterResume.close();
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
      db.exec(
        'CREATE TABLE project_heads (project_id TEXT PRIMARY KEY, revision TEXT NOT NULL, bundle_json TEXT NOT NULL)',
      );
      db.prepare('INSERT INTO project_heads VALUES (?, ?, ?)').run(
        targetId,
        'rev-1',
        '{not-valid-json',
      );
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
      db.exec(
        'CREATE TABLE project_heads (project_id TEXT PRIMARY KEY, revision TEXT NOT NULL, bundle_json TEXT NOT NULL)',
      );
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
                  descriptor: {
                    mimeType: 'video/mp4',
                    durationUs: 1_000_000,
                    width: 1280,
                    height: 720,
                  },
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
    writeFileSync(
      join(tamperedBackupDir, 'snapshot.sqlite'),
      Buffer.from('tampered-snapshot-bytes'),
    );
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
          {
            id: legacy.assetId,
            kind: 'video',
            sha256: legacy.mediaSha256,
            bytes: legacy.mediaBytes,
          },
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
      liveDb.exec(
        'PRAGMA journal_mode = WAL; CREATE TABLE live_work (id INTEGER PRIMARY KEY, note TEXT);',
      );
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
    expect(readFileSync(`${orphanWalBase}-journal`)).toEqual(
      Buffer.from('active-rollback-journal-bytes'),
    );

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
          {
            id: legacy.assetId,
            kind: 'video',
            sha256: legacy.mediaSha256,
            bytes: legacy.mediaBytes,
          },
          root,
        );
        expect(materialized.ok).toBe(true);
        if (materialized.ok) await materialized.value.dispose();
      } finally {
        await reopened.value.close();
      }
    }
  });

  it('refuses migration when an active external writer holds a SQLite transaction or OS file lock (Part 1)', async () => {
    const root = fixture();
    const sourceDbPath = join(root, 'locked-legacy.sqlite');
    const mediaPath = join(root, 'media.bin');
    const projectId = '11223344-5566-4777-8888-999900001122';
    writeFileSync(mediaPath, Buffer.from('active-writer-lock-media'));
    createLegacyV112Database({
      dbPath: sourceDbPath,
      projectId,
      title: 'Actively Locked',
      mediaPath,
      unknownNested: { active: true },
    });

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
        sourceDbPath,
      ],
      { stdio: ['pipe', 'pipe', 'pipe'] },
    );
    const exit = once(lockHolder, 'exit');
    try {
      const [ready] = await once(lockHolder.stdout, 'data');
      expect(String(ready).trim()).toBe('locked');
      const sourceBefore = readFileSync(sourceDbPath);
      const lockedRes = await migrateLegacyProjectToFolder({
        sourceDbPath,
        projectId,
        backupDir: join(root, 'backup-locked'),
        projectsRoot: join(root, 'projects'),
        catalogPath: join(root, 'catalog.sqlite'),
      });
      expect(lockedRes).toMatchObject({ ok: false, code: 'busy' });
      expect(readFileSync(sourceDbPath)).toEqual(sourceBefore);
      expect(existsSync(join(root, 'catalog.sqlite'))).toBe(false);
    } finally {
      lockHolder.stdin.end();
      await exit;
    }

    // Active rollback journal on disk also causes immediate non-destructive busy refusal.
    writeFileSync(`${sourceDbPath}-journal`, 'hot-rollback-journal');
    const journalRes = await migrateLegacyProjectToFolder({
      sourceDbPath,
      projectId,
      backupDir: join(root, 'backup-journal'),
      projectsRoot: join(root, 'projects'),
      catalogPath: join(root, 'catalog.sqlite'),
    });
    expect(journalRes).toMatchObject({ ok: false, code: 'busy' });
    unlinkSync(`${sourceDbPath}-journal`);
  });

  it('detect-refuse-preserve rejects non-cooperating post-fence mutations before cutover and during rollback (Part 3 & V12-32)', async () => {
    const root = fixture();
    const sourceDbPath = join(root, 'divergent-legacy.sqlite');
    const mediaPath = join(root, 'media.bin');
    const projectsRoot = join(root, 'projects');
    const catalogPath = join(root, 'catalog.sqlite');
    const backupDir = join(root, 'backup');
    mkdirSync(projectsRoot, { recursive: true });
    writeFileSync(mediaPath, Buffer.from('detect-refuse-preserve-media'));

    const projectId = '22334455-6677-4888-9999-aaaabbbbcccc';
    createLegacyV112Database({
      dbPath: sourceDbPath,
      projectId,
      title: 'Divergence Target',
      mediaPath,
      unknownNested: { claim: 'keep-both-generations' },
    });

    // 1. Simulate a non-cooperating writer bypassing triggers and mutating legacy DB before final cutover.
    let createdFolderRoot = '';
    const divergedCutover = await migrateLegacyProjectToFolder({
      sourceDbPath,
      projectId,
      backupDir,
      projectsRoot,
      catalogPath,
      beforeCatalogCutover: ({ folderRoot }) => {
        createdFolderRoot = folderRoot;
        const rogueDb = new DatabaseSync(sourceDbPath);
        try {
          rogueDb.exec('DROP TRIGGER joy_legacy_fence_project_heads_update');
          rogueDb
            .prepare(
              "UPDATE project_heads SET bundle_json = json_set(bundle_json, '$.rogueEdit', 'bypassed-fence') WHERE project_id = ?",
            )
            .run(projectId);
        } finally {
          rogueDb.close();
        }
      },
    });
    expect(divergedCutover.ok).toBe(false);
    if (!divergedCutover.ok) {
      expect(divergedCutover.code).toBe('changed');
      expect(divergedCutover.preservedGenerations).toMatchObject({
        legacyDbPath: sourceDbPath,
        legacyBackupDir: backupDir,
        folderRoot: createdFolderRoot,
      });
    }

    // Both generations remain intact and readable, and catalog pointer was NOT switched.
    const catalog = new SqliteProjectFolderCatalog(catalogPath, { readOnly: true });
    try {
      expect(catalog.get(projectId)).toBeUndefined();
    } finally {
      catalog.close();
    }
    const rogueRead = new DatabaseSync(sourceDbPath, { readOnly: true });
    try {
      const row = rogueRead
        .prepare('SELECT bundle_json FROM project_heads WHERE project_id = ?')
        .get(projectId) as { bundle_json: string };
      expect(JSON.parse(row.bundle_json).rogueEdit).toBe('bypassed-fence');
    } finally {
      rogueRead.close();
    }
    const backupVerified = verifyPreMigrationSqliteBackup(backupDir);
    const snapshotDb = new DatabaseSync(
      `${pathToFileURL(backupVerified.snapshotDbPath).href}?immutable=1`,
      { readOnly: true },
    );
    try {
      const orig = snapshotDb
        .prepare('SELECT bundle_json FROM project_heads WHERE project_id = ?')
        .get(projectId) as { bundle_json: string };
      expect(JSON.parse(orig.bundle_json).rogueEdit).toBeUndefined();
    } finally {
      snapshotDb.close();
    }
    const reopenedFolder = await openProjectFolder(createdFolderRoot, projectId, 'read-only');
    expect(reopenedFolder.ok).toBe(true);
    if (reopenedFolder.ok) await reopenedFolder.value.close();

    // 2. Rollback with sourceDbPath supplied also detects post-fence divergence and preserves both generations.
    const rollbackDiverged = await rollbackLegacyProjectMigration({
      projectId,
      backupDir,
      expectedBackupManifestSha256: backupVerified.manifestSha256,
      sourceDbPath,
      restoreDbPath: join(root, 'should-not-overwrite-diverged', 'legacy.sqlite'),
    });
    expect(rollbackDiverged).toMatchObject({ ok: false, code: 'changed' });
    expect(existsSync(join(root, 'should-not-overwrite-diverged'))).toBe(false);

    // 3. Non-cooperating alternate/fallback profile holding an unfenced copy also triggers detect-refuse-preserve.
    const altPrimaryDb = join(root, 'alt-primary.sqlite');
    const altFallbackDb = join(root, 'alt-fallback.sqlite');
    const altId = '66778899-aaaa-4bbb-8ccc-ddddeeee0001';
    createLegacyV112Database({
      dbPath: altPrimaryDb,
      projectId: altId,
      title: 'Primary',
      mediaPath,
      unknownNested: {},
    });
    createLegacyV112Database({
      dbPath: altFallbackDb,
      projectId: altId,
      title: 'Fallback',
      mediaPath,
      unknownNested: { fallback: true },
    });
    const altDiverged = await migrateLegacyProjectToFolder({
      sourceDbPath: altPrimaryDb,
      alternateSourceDbPaths: [altFallbackDb],
      projectId: altId,
      backupDir: join(root, 'backup-alt'),
      projectsRoot,
      catalogPath: join(root, 'catalog-alt.sqlite'),
    });
    expect(altDiverged).toMatchObject({
      ok: false,
      code: 'changed',
      preservedGenerations: {
        legacyDbPath: altPrimaryDb,
        legacyBackupDir: join(root, 'backup-alt'),
      },
    });
    expect(existsSync(join(root, 'catalog-alt.sqlite'))).toBe(false);
  });

  it('scans all schema-owned project ID positions, rejects mismatched projectId claims, and preserves unknown JSON claims (V12-32)', async () => {
    const root = fixture();
    const projectsRoot = join(root, 'projects');
    const catalogPath = join(root, 'catalog.sqlite');
    const mediaPath = join(root, 'media.bin');
    mkdirSync(projectsRoot, { recursive: true });
    writeFileSync(mediaPath, Buffer.from('v12-32-id-scan-media'));

    const projectId = '33445566-7788-4999-aaaa-bbbbccccdddd';
    const badDbPath = join(root, 'bad-claim.sqlite');
    createLegacyV112Database({
      dbPath: badDbPath,
      projectId,
      title: 'Bad Inner Claim',
      mediaPath,
      unknownNested: {},
    });
    {
      const db = new DatabaseSync(badDbPath);
      db.prepare(
        "UPDATE project_heads SET bundle_json = json_set(bundle_json, '$.visual.projectId', 'foreign-project-uuid') WHERE project_id = ?",
      ).run(projectId);
      db.close();
    }
    const rejectedClaim = await migrateLegacyProjectToFolder({
      sourceDbPath: badDbPath,
      projectId,
      backupDir: join(root, 'backup-bad-claim'),
      projectsRoot,
      catalogPath,
    });
    expect(rejectedClaim).toMatchObject({ ok: false, code: 'wrong-project' });
    expect(existsSync(catalogPath)).toBe(false);

    // Unknown claims on bundle/root/visual/timeline/lookInstances/asset survive intact when all schema IDs match.
    const goodDbPath = join(root, 'unknown-claims.sqlite');
    createLegacyV112Database({
      dbPath: goodDbPath,
      projectId,
      title: 'Unknown Claims',
      mediaPath,
      unknownNested: { customClaim: { tier: 'v1.1.2-experimental', list: [10, 'rtl-برچسب'] } },
    });
    {
      const db = new DatabaseSync(goodDbPath);
      db.prepare(
        'UPDATE project_heads SET bundle_json = json_set(bundle_json, \'$.unknownBundleClaim\', json(\'{"opaque":true,"tag":"سلام"}\')) WHERE project_id = ?',
      ).run(projectId);
      db.close();
    }
    const goodMigrated = await migrateLegacyProjectToFolder({
      sourceDbPath: goodDbPath,
      projectId,
      backupDir: join(root, 'backup-good-claim'),
      projectsRoot,
      catalogPath,
    });
    expect(goodMigrated.ok, goodMigrated.ok ? '' : goodMigrated.message).toBe(true);
    if (!goodMigrated.ok) return;
    const reopened = await openProjectFolder(goodMigrated.value.folderRoot, projectId, 'read-only');
    expect(reopened.ok).toBe(true);
    if (reopened.ok) {
      try {
        const head = await withProjectFolderOperation(reopened.value, projectId, false, (db) =>
          readSavedProjectHeadFromDatabase(db, projectId),
        );
        expect(head.ok).toBe(true);
        if (head.ok && head.value) {
          expect(
            (head.value.bundle as unknown as Record<string, unknown>)['unknownBundleClaim'],
          ).toEqual({ opaque: true, tag: 'سلام' });
          expect(
            (head.value.bundle.visual as unknown as Record<string, unknown>)['legacyUnknownRoot'],
          ).toEqual({
            customClaim: { tier: 'v1.1.2-experimental', list: [10, 'rtl-برچسب'] },
          });
        }
      } finally {
        await reopened.value.close();
      }
    }
  });

  it('refuses active WAL writer non-mutatingly BEFORE backupDir and preserves exact DB/WAL/SHM bytes on refusals (Blocker #1)', async () => {
    const root = fixture();
    const sourceDbPath = join(root, 'active-wal.sqlite');
    const mediaPath = join(root, 'media.bin');
    const backupDir = join(root, 'backup-should-not-exist');
    const projectsRoot = join(root, 'projects');
    const catalogPath = join(root, 'catalog.sqlite');
    const projectId = '778899aa-bbcc-4ddd-8eee-ff0011223344';
    mkdirSync(projectsRoot, { recursive: true });
    writeFileSync(mediaPath, Buffer.from('non-mutating-wal-media'));

    const legacy = createLegacyV112Database({
      dbPath: sourceDbPath,
      projectId,
      title: 'WAL Non-Mutating Refusal',
      mediaPath,
      unknownNested: {},
      pinUncheckpointedWal: true,
    });
    try {
      expect(statSync(`${sourceDbPath}-wal`).size).toBeGreaterThan(0);
      expect(existsSync(`${sourceDbPath}-shm`)).toBe(true);

      // 1. Active WAL writer holding BEGIN IMMEDIATE refuses 'busy' BEFORE creating backupDir and touches zero bytes across DB/WAL/SHM.
      const writer = spawn(
        process.execPath,
        [
          '-e',
          `
        const { DatabaseSync } = require('node:sqlite');
        const db = new DatabaseSync(process.argv[1]);
        db.exec('PRAGMA wal_autocheckpoint = 0; BEGIN IMMEDIATE');
        process.stdout.write('locked\\n');
        process.stdin.resume();
        process.stdin.on('end', () => { try { db.exec('ROLLBACK'); } catch {} db.close(); process.exit(0); });
      `,
          sourceDbPath,
        ],
        { stdio: ['pipe', 'pipe', 'pipe'] },
      );
      const writerExit = once(writer, 'exit');
      try {
        await once(writer.stdout, 'data');
        const dbHashBefore = sha256OfFile(sourceDbPath);
        const walHashBefore = sha256OfFile(`${sourceDbPath}-wal`);
        const shmSizeBefore = statSync(`${sourceDbPath}-shm`).size;
        const shmMtimeBefore = statSync(`${sourceDbPath}-shm`).mtimeMs;

        const busyResult = await migrateLegacyProjectToFolder({
          sourceDbPath,
          projectId,
          backupDir,
          projectsRoot,
          catalogPath,
        });
        expect(busyResult).toMatchObject({ ok: false, code: 'busy' });
        expect(existsSync(backupDir)).toBe(false);
        expect(existsSync(catalogPath)).toBe(false);
        expect(sha256OfFile(sourceDbPath)).toBe(dbHashBefore);
        expect(sha256OfFile(`${sourceDbPath}-wal`)).toBe(walHashBefore);
        expect(statSync(`${sourceDbPath}-shm`).size).toBe(shmSizeBefore);
        expect(statSync(`${sourceDbPath}-shm`).mtimeMs).toBe(shmMtimeBefore);
      } finally {
        writer.stdin.end();
        await writerExit;
      }

      // 2. Subsequent preflight refusal (symlinked projectsRoot) on non-empty WAL also leaves DB/WAL/SHM byte-for-byte unchanged and creates no backupDir.
      const linkParent = join(root, 'real-projects');
      const symlinkProjectsRoot = join(root, 'linked-projects');
      mkdirSync(linkParent, { recursive: true });
      symlinkSync(
        linkParent,
        symlinkProjectsRoot,
        process.platform === 'win32' ? 'junction' : 'dir',
      );
      const idleDbBefore = sha256OfFile(sourceDbPath);
      const idleWalBefore = sha256OfFile(`${sourceDbPath}-wal`);
      const idleShmBefore = sha256OfFile(`${sourceDbPath}-shm`);

      const unsafeRes = await migrateLegacyProjectToFolder({
        sourceDbPath,
        projectId,
        backupDir: join(root, 'backup-unsafe-root'),
        projectsRoot: symlinkProjectsRoot,
        catalogPath,
      });
      expect(unsafeRes).toMatchObject({ ok: false, code: 'unsafe-path' });
      expect(existsSync(join(root, 'backup-unsafe-root'))).toBe(false);
      expect(sha256OfFile(sourceDbPath)).toBe(idleDbBefore);
      expect(sha256OfFile(`${sourceDbPath}-wal`)).toBe(idleWalBefore);
      expect(sha256OfFile(`${sourceDbPath}-shm`)).toBe(idleShmBefore);
    } finally {
      legacy.walPin?.close();
    }
  });

  it('losslessly projects populated v1.1.2 project_documents (tracks, clips, audio, captions, transitions, rational rates, unknown claims) and fails closed on unsupported tracks (Blockers #2 & #3)', async () => {
    const root = fixture();
    const legacyDir = join(root, 'legacy');
    const projectsRoot = join(root, 'projects');
    const catalogPath = join(root, 'catalog.sqlite');
    mkdirSync(legacyDir, { recursive: true });
    mkdirSync(projectsRoot, { recursive: true });

    const videoBytes = Buffer.from('populated-video-bytes-v112');
    const audioBytes = Buffer.from('populated-audio-bytes-v112');
    const fontBytes = Buffer.from('0123456789abcdef-font-bytes');
    const videoSha = createHash('sha256').update(videoBytes).digest('hex');
    const audioSha = createHash('sha256').update(audioBytes).digest('hex');
    const fontSha = createHash('sha256').update(fontBytes).digest('hex');
    const videoPath = join(legacyDir, 'clip.mp4');
    const audioPath = join(legacyDir, 'voice.wav');
    const fontPath = join(legacyDir, 'brand.woff2');
    writeFileSync(videoPath, videoBytes);
    writeFileSync(audioPath, audioBytes);
    writeFileSync(fontPath, fontBytes);

    const projectId = '8899aabb-ccdd-4eee-8fff-001122334455';
    const videoAssetId = `asset-${videoSha}`;
    const audioAssetId = `asset-${audioSha}`;
    const fontAssetId = `asset-${fontSha}`;
    const unresolvedAssetId = 'unresolved-import-777';

    const { visual: baseVisual } = createEmptyEditorProject({
      projectId,
      title: 'Populated v1.1.2 Docs',
      now: '2026-02-01T10:00:00.000Z',
      width: 1920,
      height: 1080,
      fps: 24,
      durationUs: 10_000_000,
    });

    const populatedVisual = {
      ...baseVisual,
      assets: {
        [videoAssetId]: {
          id: videoAssetId,
          kind: 'video',
          displayName: 'clip.mp4',
          sha256: videoSha,
          bytes: videoBytes.byteLength,
          descriptor: { mimeType: 'video/mp4', durationUs: 10_000_000, width: 1920, height: 1080 },
        },
        [audioAssetId]: {
          id: audioAssetId,
          kind: 'audio',
          displayName: 'voice.wav',
          sha256: audioSha,
          bytes: audioBytes.byteLength,
          descriptor: { mimeType: 'audio/wav', durationUs: 5_000_000 },
        },
        [fontAssetId]: {
          id: fontAssetId,
          kind: 'other',
          displayName: 'brand.woff2',
          sha256: fontSha,
          bytes: fontBytes.byteLength,
          descriptor: { mimeType: 'font/woff2' },
        },
        [unresolvedAssetId]: {
          id: unresolvedAssetId,
          kind: 'image',
          displayName: 'missing-ref.png',
          originalIdentity: { state: 'unresolved-import', futureOrigin: 'v1.1.2-cloud-stub' },
        },
      },
      projectFonts: {
        brand: {
          assetId: fontAssetId,
          sha256: fontSha,
          fallbackFamily: 'Vazirmatn',
          unknownClaim: { weight: 700 },
        },
      },
      captionDocuments: {
        'cap-doc-1': {
          id: 'cap-doc-1',
          language: 'fa-IR',
          direction: 'rtl',
          speakers: [{ id: 'spk-1', name: 'گوینده' }],
          words: {
            w1: { id: 'w1', text: 'سلام', startUs: 0, endUs: 500_000 },
          },
          segments: [{ id: 'seg-1', startUs: 0, endUs: 500_000, wordIds: ['w1'] }],
          transcriptSource: {
            version: 1,
            sourceBytes: 'unverified',
            editorProjectId: projectId,
            timelineProjectId: projectId,
            visualProjectId: projectId,
            controlPlaneProjectId: projectId,
            compositionId: 'root',
            documentId: 'cap-doc-1',
            media: {
              trackId: 'v-track',
              clip: {
                id: 'v1',
                kind: 'video',
                assetId: videoAssetId,
                startUs: 0,
                durationUs: 2_000_000,
                sourceInUs: 0,
              },
              sourceEndUs: 2_000_000,
              asset: {
                id: videoAssetId,
                kind: 'video',
                sha256: videoSha,
                bytes: videoBytes.byteLength,
              },
            },
            caption: {
              visualTrackId: 'c-track',
              timelineTrackId: 'c-track',
              visualClip: {
                id: 'c1',
                kind: 'caption',
                captionDocumentId: 'cap-doc-1',
                startUs: 0,
                durationUs: 2_000_000,
              },
              timelineClip: {
                id: 'c1',
                kind: 'video',
                assetId: 'joy-caption-layer',
                startUs: 0,
                durationUs: 2_000_000,
                sourceInUs: 0,
              },
            },
            language: 'fa-IR',
            speakers: [{ id: 'spk-1', name: 'گوینده' }],
            sourceWords: { w1: { id: 'w1', text: 'سلام', startUs: 0, endUs: 500_000 } },
            placedWords: { w1: { id: 'w1', text: 'سلام', startUs: 0, endUs: 500_000 } },
            placedSegments: [{ id: 'seg-1', startUs: 0, endUs: 500_000, wordIds: ['w1'] }],
          },
        },
      },
      linkGroups: [{ id: 'lg-1', compositionId: 'root', clipIds: ['v1', 'a1'] }],
      transitions: [
        {
          id: 'tr-1',
          trackId: 'v-track',
          leftClipId: 'v1',
          rightClipId: 'v2',
          type: 'crossfade',
          durationUs: 250_000,
        },
      ],
      compositions: {
        root: {
          id: 'root',
          name: 'Main Sequence',
          width: 1920,
          height: 1080,
          pixelAspectRatio: { num: 1, den: 1 },
          frameRate: { num: 24000, den: 1001 },
          durationUs: 10_000_000,
          background: '#000000',
          tracks: [
            {
              id: 'v-track',
              kind: 'video',
              family: 'visual',
              name: 'Video 1',
              order: 1,
              enabled: true,
              locked: false,
              clips: [
                {
                  id: 'v1',
                  kind: 'video',
                  assetId: videoAssetId,
                  startUs: 0,
                  durationUs: 2_000_000,
                  sourceInUs: 500_000,
                  playbackRate: 1.5,
                },
                {
                  id: 'v2',
                  kind: 'video',
                  assetId: videoAssetId,
                  startUs: 2_000_000,
                  durationUs: 2_000_000,
                  sourceInUs: 2_500_000,
                  reversed: true,
                },
                {
                  id: 'comp-clip-1',
                  kind: 'composition',
                  compositionId: 'subcomp-1',
                  startUs: 4_000_000,
                  durationUs: 2_000_000,
                  childOffsetUs: 100_000,
                },
              ],
            },
            {
              id: 'a-track',
              kind: 'audio',
              family: 'audio',
              name: 'Voiceover',
              order: 0,
              enabled: true,
              locked: false,
              solo: true,
              clips: [
                {
                  id: 'a1',
                  kind: 'video',
                  assetId: audioAssetId,
                  startUs: 0,
                  durationUs: 2_000_000,
                  sourceInUs: 0,
                },
              ],
            },
            {
              id: 'c-track',
              kind: 'caption',
              name: 'Captions',
              order: 2,
              enabled: true,
              locked: false,
              clips: [
                {
                  id: 'c1',
                  kind: 'caption',
                  captionDocumentId: 'cap-doc-1',
                  startUs: 0,
                  durationUs: 2_000_000,
                },
              ],
            },
          ],
        },
        'subcomp-1': {
          id: 'subcomp-1',
          name: 'Nested Comp',
          width: 1280,
          height: 720,
          pixelAspectRatio: { num: 1, den: 1 },
          frameRate: { num: 30, den: 1 },
          durationUs: 3_000_000,
          background: '#111111',
          tracks: [
            {
              id: 'sub-v',
              kind: 'video',
              family: 'visual',
              name: 'Sub Video',
              order: 0,
              enabled: true,
              locked: false,
              clips: [
                {
                  id: 'sv1',
                  kind: 'video',
                  assetId: videoAssetId,
                  startUs: 0,
                  durationUs: 3_000_000,
                  sourceInUs: 0,
                },
              ],
            },
          ],
        },
      },
    };

    const dbPath = join(legacyDir, 'populated-project-docs.sqlite');
    {
      const db = new DatabaseSync(dbPath);
      db.exec(`CREATE TABLE project_documents (
        project_id TEXT PRIMARY KEY, revision_id TEXT NOT NULL, document_json TEXT NOT NULL,
        look_instances_json TEXT, updated_at TEXT NOT NULL
      )`);
      db.exec(`CREATE TABLE local_assets (
        asset_id TEXT PRIMARY KEY, kind TEXT NOT NULL, display_name TEXT NOT NULL,
        sha256 TEXT NOT NULL, bytes INTEGER NOT NULL, stored_path TEXT, descriptor_json TEXT
      )`);
      db.prepare('INSERT INTO project_documents VALUES (?, ?, ?, ?, ?)').run(
        projectId,
        'rev-populated-1',
        JSON.stringify(populatedVisual),
        JSON.stringify(emptyLookInstancesDocument(projectId)),
        '2026-02-01T10:00:00.000Z',
      );
      db.prepare('INSERT INTO local_assets VALUES (?, ?, ?, ?, ?, ?, ?)').run(
        videoAssetId,
        'video',
        'clip.mp4',
        videoSha,
        videoBytes.byteLength,
        videoPath,
        JSON.stringify({ mimeType: 'video/mp4' }),
      );
      db.prepare('INSERT INTO local_assets VALUES (?, ?, ?, ?, ?, ?, ?)').run(
        audioAssetId,
        'audio',
        'voice.wav',
        audioSha,
        audioBytes.byteLength,
        audioPath,
        JSON.stringify({ mimeType: 'audio/wav' }),
      );
      db.prepare('INSERT INTO local_assets VALUES (?, ?, ?, ?, ?, ?, ?)').run(
        fontAssetId,
        'other',
        'brand.woff2',
        fontSha,
        fontBytes.byteLength,
        fontPath,
        JSON.stringify({ mimeType: 'font/woff2' }),
      );
      db.close();
    }

    const migrated = await migrateLegacyProjectToFolder({
      sourceDbPath: dbPath,
      projectId,
      backupDir: join(root, 'backup-populated'),
      projectsRoot,
      catalogPath,
    });
    expect(migrated.ok, migrated.ok ? '' : migrated.message).toBe(true);
    if (!migrated.ok) return;
    expect(migrated.value.sourceFormat).toBe('project_documents');

    const reopened = await openProjectFolder(migrated.value.folderRoot, projectId, 'read-only');
    expect(reopened.ok).toBe(true);
    if (reopened.ok) {
      try {
        const head = await withProjectFolderOperation(reopened.value, projectId, false, (db) =>
          readSavedProjectHeadFromDatabase(db, projectId),
        );
        expect(head.ok).toBe(true);
        if (head.ok && head.value) {
          const tl = head.value.bundle.timeline;
          const vis = head.value.bundle.visual;
          expect(Object.keys(tl.compositions).sort()).toEqual(['root', 'subcomp-1']);
          expect(tl.compositions['root']!.frameRate).toEqual({ num: 24000, den: 1001 });
          expect(
            tl.compositions['root']!.tracks.map((t) => [t.id, t.family, t.clips.length]),
          ).toEqual([
            ['v-track', 'visual', 3],
            ['a-track', 'audio', 1],
            ['c-track', 'visual', 1],
          ]);
          expect(tl.compositions['root']!.tracks[0]!.clips[0]).toMatchObject({
            id: 'v1',
            playbackRate: 1.5,
            sourceInUs: 500_000,
          });
          expect(tl.compositions['root']!.tracks[0]!.clips[1]).toMatchObject({
            id: 'v2',
            reversed: true,
            sourceInUs: 2_500_000,
          });
          expect(tl.compositions['root']!.tracks[0]!.clips[2]).toMatchObject({
            id: 'comp-clip-1',
            kind: 'composition',
            compositionId: 'subcomp-1',
          });
          expect(tl.compositions['root']!.tracks[2]!.clips[0]).toMatchObject({
            id: 'c1',
            kind: 'video',
            assetId: 'joy-caption-layer',
          });
          expect(tl.linkGroups).toEqual(populatedVisual.linkGroups);
          expect(vis.transitions).toEqual(populatedVisual.transitions);
          expect(vis.projectFonts?.['brand']).toMatchObject({
            assetId: fontAssetId,
            sha256: fontSha,
            fallbackFamily: 'Vazirmatn',
            unknownClaim: { weight: 700 },
          });
          expect(vis.assets[unresolvedAssetId]?.originalIdentity).toEqual({
            state: 'unresolved-import',
            futureOrigin: 'v1.1.2-cloud-stub',
          });
        }
      } finally {
        await reopened.value.close();
      }
    }

    // Mismatched transcriptSource.timelineProjectId in captionDocuments must fail closed with 'wrong-project'.
    const badTranscriptDb = join(legacyDir, 'bad-transcript-id.sqlite');
    const badTranscriptVisual = structuredClone(populatedVisual);
    badTranscriptVisual.captionDocuments['cap-doc-1'].transcriptSource.timelineProjectId =
      'foreign-timeline-uuid';
    {
      const db = new DatabaseSync(badTranscriptDb);
      try {
        db.exec(
          `CREATE TABLE project_documents (project_id TEXT PRIMARY KEY, revision_id TEXT NOT NULL, document_json TEXT NOT NULL, look_instances_json TEXT, updated_at TEXT NOT NULL)`,
        );
        db.exec(
          `CREATE TABLE local_assets (asset_id TEXT PRIMARY KEY, kind TEXT NOT NULL, display_name TEXT NOT NULL, sha256 TEXT NOT NULL, bytes INTEGER NOT NULL, stored_path TEXT, descriptor_json TEXT)`,
        );
        db.prepare('INSERT INTO project_documents VALUES (?, ?, ?, ?, ?)').run(
          projectId,
          'rev-bad-ts',
          JSON.stringify(badTranscriptVisual),
          null,
          '2026-02-01T10:00:00.000Z',
        );
        db.prepare('INSERT INTO local_assets VALUES (?, ?, ?, ?, ?, ?, ?)').run(
          videoAssetId,
          'video',
          'clip.mp4',
          videoSha,
          videoBytes.byteLength,
          videoPath,
          JSON.stringify({ mimeType: 'video/mp4' }),
        );
        db.prepare('INSERT INTO local_assets VALUES (?, ?, ?, ?, ?, ?, ?)').run(
          audioAssetId,
          'audio',
          'voice.wav',
          audioSha,
          audioBytes.byteLength,
          audioPath,
          JSON.stringify({ mimeType: 'audio/wav' }),
        );
        db.prepare('INSERT INTO local_assets VALUES (?, ?, ?, ?, ?, ?, ?)').run(
          fontAssetId,
          'other',
          'brand.woff2',
          fontSha,
          fontBytes.byteLength,
          fontPath,
          JSON.stringify({ mimeType: 'font/woff2' }),
        );
      } finally {
        db.close();
      }
    }
    const badTsRes = await migrateLegacyProjectToFolder({
      sourceDbPath: badTranscriptDb,
      projectId,
      backupDir: join(root, 'backup-bad-ts'),
      projectsRoot,
      catalogPath: join(root, 'catalog-bad-ts.sqlite'),
    });
    expect(badTsRes).toMatchObject({ ok: false, code: 'wrong-project' });

    // Unsupported object track kind in project_documents fails closed with 'unsupported'.
    const unsupportedTrackDb = join(legacyDir, 'unsupported-object-track.sqlite');
    const unsupportedVisual = structuredClone(populatedVisual);
    (unsupportedVisual.compositions.root.tracks as unknown[]).push({
      id: 'obj-track',
      kind: 'object',
      name: 'Objects',
      order: 3,
      enabled: true,
      locked: false,
      clips: [],
    });
    {
      const db = new DatabaseSync(unsupportedTrackDb);
      try {
        db.exec(
          `CREATE TABLE project_documents (project_id TEXT PRIMARY KEY, revision_id TEXT NOT NULL, document_json TEXT NOT NULL, look_instances_json TEXT, updated_at TEXT NOT NULL)`,
        );
        db.prepare('INSERT INTO project_documents VALUES (?, ?, ?, ?, ?)').run(
          projectId,
          'rev-unsup',
          JSON.stringify(unsupportedVisual),
          null,
          '2026-02-01T10:00:00.000Z',
        );
      } finally {
        db.close();
      }
    }
    const unsupRes = await migrateLegacyProjectToFolder({
      sourceDbPath: unsupportedTrackDb,
      projectId,
      backupDir: join(root, 'backup-unsup'),
      projectsRoot,
      catalogPath: join(root, 'catalog-unsup.sqlite'),
    });
    expect(unsupRes).toMatchObject({ ok: false, code: 'unsupported' });
  });

  it('enforces catalog-bound source_identity fence check during rollback even when sourceDbPath is omitted and fences retired-request tables (Blocker #4 & Polish #6)', async () => {
    const root = fixture();
    const legacyDir = join(root, 'legacy');
    const projectsRoot = join(root, 'projects');
    const backupDir = join(root, 'backup');
    const catalogPath = join(root, 'catalog.sqlite');
    const mediaPath = join(legacyDir, 'media.bin');
    const sourceDbPath = join(legacyDir, 'fenced-catalog-bound.sqlite');
    mkdirSync(legacyDir, { recursive: true });
    mkdirSync(projectsRoot, { recursive: true });
    writeFileSync(mediaPath, Buffer.from('catalog-bound-fence-media'));

    const projectId = '99001122-3344-4555-8666-778899aabbcc';
    createLegacyV112Database({
      dbPath: sourceDbPath,
      projectId,
      title: 'Bound Fence Check',
      mediaPath,
      unknownNested: {},
    });
    {
      const db = new DatabaseSync(sourceDbPath);
      try {
        db.prepare(
          'INSERT INTO project_head_retired_requests (project_id, request_key_digest, base_revision, input_digest, policy_digest_hash, operation_digest_hash) VALUES (?, ?, ?, ?, ?, ?)',
        ).run(
          projectId,
          'd'.repeat(64),
          'rev-base-1',
          'a'.repeat(64),
          'b'.repeat(64),
          'c'.repeat(64),
        );
        db.prepare(
          'INSERT INTO project_head_command_history (project_id, position, command_json, inverse_json, applied, head_revision) VALUES (?, 0, ?, ?, 1, ?)',
        ).run(
          projectId,
          JSON.stringify({ cmd: 'init' }),
          JSON.stringify({ cmd: 'undo' }),
          'rev-base-1',
        );
      } finally {
        db.close();
      }
    }

    const migrated = await migrateLegacyProjectToFolder({
      sourceDbPath,
      projectId,
      backupDir,
      projectsRoot,
      catalogPath,
    });
    expect(migrated.ok, migrated.ok ? '' : migrated.message).toBe(true);
    if (!migrated.ok) return;

    // Non-cooperating mutation dropping fence trigger + tampering project_head_retired_requests.
    const rogue = new DatabaseSync(sourceDbPath);
    try {
      rogue.exec('DROP TRIGGER IF EXISTS joy_legacy_fence_project_head_retired_requests_update');
      rogue
        .prepare('UPDATE project_head_retired_requests SET input_digest = ? WHERE project_id = ?')
        .run('f'.repeat(64), projectId);
    } finally {
      rogue.close();
    }

    // Calling rollback WITHOUT passing sourceDbPath must STILL resolve catalog source_identity and refuse 'changed'!
    const restoreAttempt = join(root, 'restored-omitted', 'legacy.sqlite');
    const refusedOmitted = await rollbackLegacyProjectMigration({
      projectId,
      backupDir,
      expectedBackupManifestSha256: migrated.value.backupManifestSha256,
      catalogPath,
      restoreDbPath: restoreAttempt,
    });
    expect(refusedOmitted).toMatchObject({
      ok: false,
      code: 'changed',
      preservedGenerations: {
        legacyBackupDir: backupDir,
        folderRoot: migrated.value.folderRoot,
      },
    });
    expect(existsSync(restoreAttempt)).toBe(false);
    const catCheck = new SqliteProjectFolderCatalog(catalogPath, { readOnly: true });
    try {
      expect(catCheck.get(projectId)?.root).toBe(migrated.value.folderRoot);
    } finally {
      catCheck.close();
    }

    // Passing a mismatched explicit sourceDbPath refuses 'wrong-project'.
    const otherDb = join(legacyDir, 'other-legacy.sqlite');
    createLegacyV112Database({
      dbPath: otherDb,
      projectId,
      title: 'Other Legacy',
      mediaPath,
      unknownNested: {},
    });
    const refusedMismatch = await rollbackLegacyProjectMigration({
      projectId,
      backupDir,
      expectedBackupManifestSha256: migrated.value.backupManifestSha256,
      catalogPath,
      sourceDbPath: otherDb,
      restoreDbPath: join(root, 'restored-mismatch', 'legacy.sqlite'),
    });
    expect(refusedMismatch).toMatchObject({ ok: false, code: 'wrong-project' });
  });
});

describe('P2-4: qualifyWin32Drive caching & transient DriveFormat handling', () => {
  it('does not poison cache when DriveFormat is empty or probe throws, and caches definite formats', async () => {
    const { qualifyWin32Drive } = await import('./project-folder-store.js');
    const cache = new Map<string, boolean>();
    let calls = 0;

    // Transient empty DriveFormat (e.g. BitLocker-locked or unready drive) -> false, NOT cached
    expect(
      qualifyWin32Drive(
        'E:',
        () => {
          calls += 1;
          return ':3';
        },
        cache,
      ),
    ).toBe(false);
    expect(cache.has('E:')).toBe(false);

    // Probe error -> false, NOT cached
    expect(
      qualifyWin32Drive(
        'E:',
        () => {
          calls += 1;
          throw new Error('drive locked');
        },
        cache,
      ),
    ).toBe(false);
    expect(cache.has('E:')).toBe(false);

    // Subsequent unlock returning NTFS:3 succeeds and caches true
    expect(
      qualifyWin32Drive(
        'e:',
        () => {
          calls += 1;
          return 'NTFS:3';
        },
        cache,
      ),
    ).toBe(true);
    expect(cache.get('E:')).toBe(true);
    expect(calls).toBe(3);

    // Cached hit avoids re-probing
    expect(
      qualifyWin32Drive(
        'E:',
        () => {
          calls += 1;
          return 'FAT32:2';
        },
        cache,
      ),
    ).toBe(true);
    expect(calls).toBe(3);

    // Definite non-NTFS / removable drive caches false
    let removableCalls = 0;
    expect(
      qualifyWin32Drive(
        'F:',
        () => {
          removableCalls += 1;
          return 'exFAT:2';
        },
        cache,
      ),
    ).toBe(false);
    expect(cache.get('F:')).toBe(false);
    expect(
      qualifyWin32Drive(
        'F:',
        () => {
          removableCalls += 1;
          return 'NTFS:3';
        },
        cache,
      ),
    ).toBe(false);
    expect(removableCalls).toBe(1);
  });
});
