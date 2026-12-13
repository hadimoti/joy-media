import { computeLegacyProjectFenceDigest } from './legacy-migration-fence.js';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { expect, it, vi } from 'vitest';
import * as folderStore from './project-folder-store.js';
import { SqliteProjectFolderCatalog } from './project-folder-catalog.js';
import { createEmptyEditorProject, emptyLookInstancesDocument } from '@joy-media/project-schema';
import { SqliteJoyCodeSessionStore } from './joy-code-session-store.js';
import { SqliteProjectHeadStore } from './project-head-store.js';
import {
  migrateLegacyProjectToFolder,
  rollbackLegacyProjectMigration,
} from './project-folder-migration.js';
import { verifyPreMigrationSqliteBackup } from './sqlite-backup.js';

const projectId = '550e8400-e29b-41d4-a716-446655440000';
const now = '2026-11-24T10:00:00.000Z';
const id = 'session-qa';
const payload = JSON.stringify({
  schemaVersion: 3,
  projectId,
  revision: 0,
  activeSessionId: id,
  sessions: [
    {
      id,
      createdAt: now,
      updatedAt: now,
      conversation: { version: 1, id, status: 'draft', messages: [], updatedAt: now },
    },
  ],
  events: [],
});

it.each([
  'rollback',
  'edit',
  'resume',
  'diverged',
  'empty',
  'invalid',
  'historical',
  'historical-edit',
  'cutover',
  'close-committed',
  'close-catalog',
  'close-refused',
])('preserves scoped Joy Code session CAS across migration (%s)', async (mode) => {
  const root = mkdtempSync(join(tmpdir(), 'joy-session-migration-'));
  const options = {
    sourceDbPath: join(root, 'source.sqlite'),
    projectId,
    backupDir: join(root, 'backup'),
    catalogPath: join(root, 'catalog.sqlite'),
    projectsRoot: join(root, 'projects'),
  };
  const source = new DatabaseSync(options.sourceDbPath);
  try {
    const { timeline, visual } = createEmptyEditorProject({
      projectId,
      title: 'Migration',
      now,
      width: 1280,
      height: 720,
      fps: 30,
    });
    const head = new SqliteProjectHeadStore({ database: source });
    const expectedProjectRevision = head.commit({
      projectId,
      requestKey: 'seed',
      expectedRevision: null,
      policyDigest: 'fixture',
      operationDigest: 'fixture',
      bundle: { timeline, visual, lookInstances: emptyLookInstancesDocument(projectId) },
    }).resultingRevision;
    head.close();
    const request = {
      projectId,
      expectedProjectRevision,
      revision: 'r1',
      expectedRevision: null,
      operationId: 'op-1',
      payload,
    };
    if (mode !== 'empty') {
      const store = new SqliteJoyCodeSessionStore(source);
      if (mode === 'rollback')
        expect(store.commit({ ...request, sessionId: id })).toMatchObject({ status: 'committed' });
      expect(store.commitProject(request)).toMatchObject({ status: 'committed' });
      source
        .prepare(
          "INSERT INTO joy_code_session_project_records VALUES ('other',1,'r1','foreign','invalid')",
        )
        .run();
      source
        .prepare(
          "INSERT INTO joy_code_session_project_quarantine VALUES (?, 'bad', 1,'r1','private-raw','invalid','now')",
        )
        .run(projectId);
      if (mode === 'invalid')
        source
          .prepare(
            "UPDATE joy_code_session_project_records SET payload='malformed' WHERE project_id=?",
          )
          .run(projectId);
    }
    let folder = '';
    const first = await migrateLegacyProjectToFolder({
      ...options,
      beforeCatalogCutover({ folderRoot }) {
        folder = folderRoot;
        if (mode === 'close-catalog') {
          const close = SqliteProjectFolderCatalog.prototype.close;
          vi.spyOn(SqliteProjectFolderCatalog.prototype, 'close').mockImplementationOnce(function (
            this: SqliteProjectFolderCatalog,
          ) {
            close.call(this);
            throw new Error('PRIVATE_CLOSE_CANARY');
          });
        } else if (mode.startsWith('close-')) {
          const open = folderStore.openProjectFolder;
          vi.spyOn(folderStore, 'openProjectFolder').mockImplementationOnce(async (...args) => {
            const opened = await open(...args);
            if (opened.ok) {
              const close = opened.value.close.bind(opened.value);
              vi.spyOn(opened.value, 'close').mockImplementationOnce(async () => {
                await close();
                throw new Error('PRIVATE_CLOSE_CANARY');
              });
            }
            return opened;
          });
        }
        if (mode === 'cutover' || mode === 'close-refused') {
          const d = new DatabaseSync(join(folder, 'project.sqlite'));
          try {
            d.exec("UPDATE joy_code_session_project_records SET revision='edited'");
          } finally {
            d.close();
          }
        }
        if (mode === 'resume' || mode === 'diverged') throw new Error('test interruption');
      },
    });
    if (mode.startsWith('close-')) {
      const committed = mode !== 'close-refused';
      const catalog = new SqliteProjectFolderCatalog(options.catalogPath, { readOnly: true });
      try {
        expect(catalog.get(projectId)?.root).toBe(committed ? folder : undefined);
      } finally {
        catalog.close();
      }
      const digest = verifyPreMigrationSqliteBackup(options.backupDir).manifestSha256;
      expect(first).toMatchObject(
        committed
          ? {
              ok: true,
              cleanupWarning: true,
              value: { projectId, folderRoot: folder, backupManifestSha256: digest },
            }
          : {
              ok: false,
              cleanupWarning: true,
              code: 'changed',
              backup: { manifestSha256: digest },
            },
      );
      expect(JSON.stringify(first)).not.toContain('PRIVATE_CLOSE_CANARY');
      if (committed)
        expect(
          source
            .prepare(
              'SELECT migration_state FROM joy_legacy_migration_fence_metadata WHERE project_id=?',
            )
            .get(projectId)?.migration_state,
        ).toBe('migrated');
      return;
    }
    if (mode === 'invalid') {
      expect(first.ok).toBe(false);
      return;
    }
    const result =
      mode === 'resume' || mode === 'diverged'
        ? await (async () => {
            expect(first.ok).toBe(false);
            if (mode === 'diverged') {
              const d = new DatabaseSync(join(folder, 'project.sqlite'));
              try {
                d.exec("UPDATE joy_code_session_project_records SET revision='edited'");
              } finally {
                d.close();
              }
            }
            return migrateLegacyProjectToFolder(options);
          })()
        : first;
    if (mode === 'diverged' || mode === 'cutover') {
      expect(result.ok).toBe(false);
      const d = new DatabaseSync(join(folder, 'project.sqlite'));
      try {
        expect(
          d.prepare('SELECT revision FROM joy_code_session_project_records').get()?.revision,
        ).toBe('edited');
      } finally {
        d.close();
      }
      return;
    }
    if (!result.ok) throw new Error(result.message);
    const db = new DatabaseSync(join(result.value.folderRoot, 'project.sqlite'));
    try {
      const dest = new SqliteJoyCodeSessionStore(db);
      if (mode === 'rollback') {
        expect(dest.read(projectId, id)).toMatchObject({ payload, revision: 'r1' });
        expect(db.prepare('SELECT * FROM joy_code_session_receipts').all()).toEqual(
          source.prepare('SELECT * FROM joy_code_session_receipts').all(),
        );
      }
      const read = dest.readProjectInProjectScope(projectId, result.value.revision);
      expect(read).toMatchObject(
        mode === 'empty'
          ? { status: 'missing' }
          : { status: 'ready', record: { revision: 'r1', payload } },
      );
      expect(db.prepare('SELECT COUNT(*) n FROM joy_code_session_project_receipts').get()?.n).toBe(
        mode === 'empty' ? 0 : 1,
      );
      expect(
        db.prepare("SELECT 1 FROM joy_code_session_project_records WHERE project_id='other'").get(),
      ).toBeUndefined();
      expect(db.prepare('SELECT 1 FROM joy_code_session_project_quarantine').get()).toBeUndefined();
      const next = {
        ...request,
        operationId: 'op-2',
        revision: 'r2',
        expectedRevision: mode === 'empty' ? null : 'r1',
      };
      expect(() => new SqliteJoyCodeSessionStore(source).commitProject(next)).toThrow(
        'JOY_LEGACY_PROJECT_FENCED',
      );
      if (mode.startsWith('historical')) {
        // Recreate the older release's durable, non-session trigger set
        // and empty folder baseline without changing the verified backup.
        for (const row of source
          .prepare(
            "SELECT name FROM sqlite_schema WHERE type='trigger' AND name GLOB 'joy_legacy_fence_joy_code_session_*'",
          )
          .all()) {
          source.exec(`DROP TRIGGER ${row.name}`);
        }
        source
          .prepare(
            'UPDATE joy_legacy_migration_fence_metadata SET post_fence_digest=? WHERE project_id=?',
          )
          .run(
            computeLegacyProjectFenceDigest(source, projectId, [], 'before-session-fences'),
            projectId,
          );
        db.exec(
          'DELETE FROM joy_code_session_project_records; DELETE FROM joy_code_session_project_receipts',
        );
        if (mode === 'historical-edit')
          expect(new SqliteJoyCodeSessionStore(source).commitProject(next)).toMatchObject({
            status: 'committed',
          });
      }
      if (mode === 'edit')
        expect(
          dest.commitProject({ ...next, expectedProjectRevision: result.value.revision }),
        ).toMatchObject({ status: 'committed' });
    } finally {
      db.close();
    }
    const restoreDbPath = join(root, 'restore', 'legacy.sqlite');
    const rollback = await rollbackLegacyProjectMigration({
      projectId,
      backupDir: options.backupDir,
      expectedBackupManifestSha256: result.value.backupManifestSha256,
      catalogPath: options.catalogPath,
      restoreDbPath,
      folderRoot: result.value.folderRoot,
    });
    expect(rollback, rollback.ok ? '' : rollback.message).toMatchObject(
      mode.endsWith('edit') ? { ok: false, code: 'changed' } : { ok: true },
    );
    expect(existsSync(restoreDbPath)).toBe(!mode.endsWith('edit'));
    expect(verifyPreMigrationSqliteBackup(options.backupDir).manifestSha256).toBe(
      result.value.backupManifestSha256,
    );
  } finally {
    vi.restoreAllMocks();
    source.close();
    rmSync(root, { recursive: true, force: true });
  }
});
