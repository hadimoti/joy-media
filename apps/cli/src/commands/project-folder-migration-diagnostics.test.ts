import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import * as persistence from '@joy-media/project-persistence/desktop';
import { runCli } from '../cli.js';
import { runProjectMigrate } from './project-folder-migration.js';
import { reportFailure } from '../utils/project-loader.js';
import type { CliFlags } from '../cli.js';

vi.mock('@joy-media/project-persistence/desktop', async (importOriginal) => {
  const original = await importOriginal<typeof persistence>();
  return {
    ...original,
    migrateLegacyProjectToFolder: vi.fn(original.migrateLegacyProjectToFolder),
    rollbackLegacyProjectMigration: vi.fn(original.rollbackLegacyProjectMigration),
  };
});

const root = mkdtempSync(join(tmpdir(), 'joy-migration-diagnostics-'));
const flags = {
  sourceDb: join(root, 'source.sqlite'),
  backupDir: join(root, 'backup'),
  projectsRoot: root,
  sqlitePath: join(root, 'catalog.sqlite'),
  idempotencyKey: 'fixture',
  apply: true,
} as CliFlags;
const recovery = {
  path: 'CANARY_SECRET_PATH',
  projectId: 'CANARY_SECRET_ID',
  operationId: 'legacy-migration-rollback',
  action: 'Repair or supply an intact verified T1 pre-migration backup before attempting rollback.',
};
const manifestSha256 = 'a'.repeat(64);

afterEach(() => {
  vi.restoreAllMocks();
});
afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

describe('migration failure diagnostics', () => {
  it.each([true, false])(
    'keeps the migration decision when cleanup is unconfirmed (published=%s)',
    async (published) => {
      const identity = { dev: '1', ino: '2', birthtimeNs: '3' };
      vi.mocked(persistence.migrateLegacyProjectToFolder).mockResolvedValueOnce(
        published
          ? {
              ok: true,
              cleanupWarning: true,
              value: {
                projectId: 'fixture',
                folderRoot: root,
                revision: 'r1',
                sourceFormat: 'project_heads',
                sourceSha256: manifestSha256,
                backupDir: root,
                backupManifestPath: join(root, 'backup.json'),
                backupManifestSha256: manifestSha256,
                snapshotSha256: manifestSha256,
                importedAssetIds: [],
                binding: {
                  version: 1,
                  scheme: 'win32-ntfs-dev-ino',
                  root: identity,
                  assets: identity,
                  database: identity,
                  anchor: identity,
                },
              },
            }
          : {
              ok: false,
              cleanupWarning: true,
              code: 'changed',
              message: 'PRIVATE_CLOSE_CANARY',
              backup: { backupDir: 'CANARY', manifestPath: 'CANARY', manifestSha256 },
            },
      );
      const output: string[] = [];
      vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
        output.push(String(chunk));
        return true;
      });
      const exit = await runCli([
        'project',
        'migrate',
        'fixture',
        '--source-db',
        flags.sourceDb!,
        '--backup-dir',
        flags.backupDir!,
        '--projects-root',
        root,
        '--sqlite-path',
        flags.sqlitePath!,
        '--idempotency-key',
        'fixture',
        '--apply',
        '--format=json',
      ]);
      expect(exit).toBe(published ? 0 : 1);
      const body = JSON.parse(output.join(''));
      expect(body).toMatchObject(
        published
          ? { ok: true, result: { kind: 'project-migrated', revision: 'r1' } }
          : { ok: false, error: { code: 'PROJECT_FOLDER_CHANGED', backup: { manifestSha256 } } },
      );
      expect(body.warnings).toEqual([
        'Migration cleanup was not confirmed. Project folder resources may remain open.',
      ]);
      expect(JSON.stringify(body)).not.toContain('CANARY');
    },
  );

  it('maps verified migration backup and recovery to legacy JSON and human stderr without private fields', async () => {
    vi.mocked(persistence.migrateLegacyProjectToFolder).mockResolvedValueOnce({
      ok: false,
      code: 'recovery',
      message: 'Migration interrupted.',
      recovery,
      backup: {
        backupDir: 'CANARY_SECRET_DIR',
        manifestPath: 'CANARY_SECRET_MANIFEST',
        manifestSha256,
      },
    });
    const output = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    let caught: unknown;
    try {
      await runProjectMigrate(['migrate', 'fixture'], flags, true);
    } catch (error) {
      caught = error;
    }
    expect(reportFailure(caught, true, 'migrate')).toBe(1);
    const body = JSON.parse(String(output.mock.calls[0]?.[0]));
    expect(body).toEqual({
      type: 'error',
      code: 'PROJECT_FOLDER_RECOVERY',
      message: 'Migration interrupted.',
      recovery: { operation: 'rollback', action: recovery.action },
      backup: { manifestSha256 },
    });
    expect(JSON.stringify([body, errors.mock.calls])).not.toContain('CANARY');
    expect(JSON.stringify(errors.mock.calls)).toContain(manifestSha256);
    expect(JSON.stringify(errors.mock.calls)).toContain(recovery.action);
  });

  it('maps rollback backup failure into the machine envelope without leaking paths or unverified backup data', async () => {
    vi.mocked(persistence.rollbackLegacyProjectMigration).mockResolvedValueOnce({
      ok: false,
      code: 'backup-failed',
      message: 'CANARY_SECRET_MESSAGE',
      recovery,
    });
    const output: string[] = [];
    vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
      output.push(String(chunk));
      return true;
    });
    const exit = await runCli([
      'project',
      'migrate-rollback',
      'fixture',
      '--backup-dir',
      flags.backupDir!,
      '--expected-backup-digest',
      manifestSha256,
      '--sqlite-path',
      flags.sqlitePath!,
      '--idempotency-key',
      'fixture',
      '--apply',
      '--format=json',
    ]);
    expect(exit).toBe(1);
    const body = JSON.parse(output.join(''));
    expect(body.error).toMatchObject({
      code: 'PROJECT_MIGRATION_BACKUP_FAILED',
      recovery: { operation: 'rollback', action: recovery.action },
    });
    expect(body.error.backup).toBeUndefined();
    expect(JSON.stringify(body)).not.toContain('CANARY');
  });

  it('maps missing migration source into a sanitized backup failure without writing catalog', async () => {
    const output: string[] = [];
    vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
      output.push(String(chunk));
      return true;
    });
    const exit = await runCli([
      'project',
      'migrate',
      'fixture',
      '--source-db',
      flags.sourceDb!,
      '--backup-dir',
      flags.backupDir!,
      '--projects-root',
      root,
      '--sqlite-path',
      flags.sqlitePath!,
      '--idempotency-key',
      'fixture',
      '--apply',
      '--format=json',
    ]);
    expect(exit).toBe(1);
    expect(JSON.parse(output.join('')).error.code).toBe('PROJECT_MIGRATION_BACKUP_FAILED');
  });

  it('carries a verified backup digest through the machine envelope and rejects free-form recovery secrets', async () => {
    vi.mocked(persistence.migrateLegacyProjectToFolder).mockResolvedValueOnce({
      ok: false,
      code: 'recovery',
      message: 'CANARY_MESSAGE',
      recovery: { ...recovery, operationId: 'a'.repeat(64), action: 'CANARY_ACTION' },
      backup: { backupDir: 'CANARY_DIR', manifestPath: 'CANARY_PATH', manifestSha256 },
    });
    const output: string[] = [];
    vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
      output.push(String(chunk));
      return true;
    });
    const exit = await runCli([
      'project',
      'migrate',
      'fixture',
      '--source-db',
      flags.sourceDb!,
      '--backup-dir',
      flags.backupDir!,
      '--projects-root',
      root,
      '--sqlite-path',
      flags.sqlitePath!,
      '--idempotency-key',
      'fixture',
      '--apply',
      '--format=json',
    ]);
    expect(exit).toBe(1);
    const body = JSON.parse(output.join(''));
    expect(body.error).toMatchObject({
      code: 'PROJECT_FOLDER_RECOVERY',
      backup: { manifestSha256 },
      recovery: {
        operation: 'migration',
        action: 'Inspect the project and backup before retrying.',
      },
    });
    expect(JSON.stringify(body)).not.toContain('CANARY');
  });

  it('maps an actual missing rollback backup to a typed failure without claiming it was verified', async () => {
    const output: string[] = [];
    vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
      output.push(String(chunk));
      return true;
    });
    const exit = await runCli([
      'project',
      'migrate-rollback',
      'fixture',
      '--backup-dir',
      join(root, 'missing'),
      '--expected-backup-digest',
      manifestSha256,
      '--sqlite-path',
      flags.sqlitePath!,
      '--idempotency-key',
      'fixture',
      '--apply',
      '--format=json',
    ]);
    expect(exit).toBe(1);
    expect(JSON.parse(output.join('')).error).toMatchObject({
      code: 'PROJECT_MIGRATION_BACKUP_FAILED',
      recovery: { operation: 'rollback', action: recovery.action },
    });
    expect(JSON.parse(output.join('')).error.backup).toBeUndefined();
  });

  it('sanitizes detect-refuse-preserve divergence recovery actions without leaking canary paths or IDs', async () => {
    const preserveAction =
      'Non-cooperating legacy mutation detected before catalog cutover; preserve both the verified folder and divergent legacy source without deleting either.';
    vi.mocked(persistence.migrateLegacyProjectToFolder).mockResolvedValueOnce({
      ok: false,
      code: 'changed',
      message: 'Catalog cutover refused.',
      recovery: {
        path: 'CANARY_FOLDER',
        projectId: 'CANARY_ID',
        operationId: 'a'.repeat(64),
        action: preserveAction,
      },
      preservedGenerations: {
        reason: 'CANARY_REASON',
        legacyDbPath: 'CANARY_LEGACY',
        legacyBackupDir: 'CANARY_BACKUP',
        folderRoot: 'CANARY_FOLDER',
      },
      backup: { backupDir: 'CANARY_BACKUP', manifestPath: 'CANARY_MANIFEST', manifestSha256 },
    });
    const output: string[] = [];
    vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
      output.push(String(chunk));
      return true;
    });
    const exit = await runCli([
      'project',
      'migrate',
      'fixture',
      '--source-db',
      flags.sourceDb!,
      '--backup-dir',
      flags.backupDir!,
      '--projects-root',
      root,
      '--sqlite-path',
      flags.sqlitePath!,
      '--idempotency-key',
      'fixture',
      '--apply',
      '--format=json',
    ]);
    expect(exit).toBe(1);
    const body = JSON.parse(output.join(''));
    expect(body.error).toMatchObject({
      code: 'PROJECT_FOLDER_CHANGED',
      backup: { manifestSha256 },
      recovery: { operation: 'migration', action: preserveAction },
    });
    expect(JSON.stringify(body)).not.toContain('CANARY');
  });

  it('redacts raw paths, project IDs, and exception details in --json failure envelopes for migrate and migrate-rollback (Blocker #5)', async () => {
    const output: string[] = [];
    vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
      output.push(String(chunk));
      return true;
    });
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});

    vi.mocked(persistence.migrateLegacyProjectToFolder).mockResolvedValueOnce({
      ok: false,
      code: 'changed',
      message:
        'Catalog cutover refused for project CANARY_SECRET_ID at CANARY_SECRET_PATH/source.sqlite.',
      recovery: {
        path: 'CANARY_SECRET_PATH/folder',
        projectId: 'CANARY_SECRET_ID',
        operationId: 'a'.repeat(64),
        action:
          'Non-cooperating legacy mutation detected before catalog cutover; preserve both the verified folder and divergent legacy source without deleting either.',
      },
      preservedGenerations: {
        reason: 'CANARY_RAW_REASON',
        legacyDbPath: 'CANARY_SECRET_PATH/source.sqlite',
        legacyBackupDir: 'CANARY_SECRET_PATH/backup',
        folderRoot: 'CANARY_SECRET_PATH/folder',
      },
      backup: {
        backupDir: 'CANARY_SECRET_PATH/backup',
        manifestPath: 'CANARY_SECRET_PATH/manifest.json',
        manifestSha256,
      },
    });

    const migrateExit = await runCli([
      'project',
      'migrate',
      'CANARY_SECRET_ID',
      '--source-db',
      flags.sourceDb!,
      '--backup-dir',
      flags.backupDir!,
      '--projects-root',
      root,
      '--sqlite-path',
      flags.sqlitePath!,
      '--idempotency-key',
      'fixture',
      '--apply',
      '--json',
    ]);
    expect(migrateExit).toBe(1);
    const migrateBody = JSON.parse(output.splice(0).join(''));
    expect(migrateBody).toMatchObject({
      type: 'error',
      code: 'PROJECT_FOLDER_CHANGED',
      backup: { manifestSha256 },
      recovery: { operation: 'migration' },
    });
    expect(JSON.stringify([migrateBody, errors.mock.calls])).not.toContain('CANARY');

    vi.mocked(persistence.rollbackLegacyProjectMigration).mockResolvedValueOnce({
      ok: false,
      code: 'unsupported',
      message:
        'Unsupported layout in CANARY_SECRET_PATH/backup/snapshot.sqlite for CANARY_SECRET_ID.',
      recovery: {
        path: 'CANARY_SECRET_PATH/backup/snapshot.sqlite',
        projectId: 'CANARY_SECRET_ID',
        operationId: 'legacy-migration-rollback',
        action:
          'Keep the verified backup; this format requires a recovery path that preserves all project documents.',
      },
    });
    const rollbackExit = await runCli([
      'project',
      'migrate-rollback',
      'CANARY_SECRET_ID',
      '--backup-dir',
      flags.backupDir!,
      '--expected-backup-digest',
      manifestSha256,
      '--sqlite-path',
      flags.sqlitePath!,
      '--idempotency-key',
      'fixture',
      '--apply',
      '--json',
    ]);
    expect(rollbackExit).toBe(1);
    const rollbackBody = JSON.parse(output.splice(0).join(''));
    expect(rollbackBody).toMatchObject({
      type: 'error',
      code: 'PROJECT_FOLDER_UNSUPPORTED',
      recovery: {
        operation: 'rollback',
        action:
          'Keep the verified backup; this format requires a recovery path that preserves all project documents.',
      },
    });
    expect(JSON.stringify([rollbackBody, errors.mock.calls])).not.toContain('CANARY');
  });

  it('rejects unsupported flags on project migrate with exit 2', async () => {
    vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    for (const extra of [
      ['--dry-run'],
      ['--project', 'other'],
      ['-p', 'other'],
      ['--native'],
      ['--replace'],
    ]) {
      const code = await runCli([
        'project',
        'migrate',
        'fixture',
        '--source-db',
        flags.sourceDb!,
        '--backup-dir',
        flags.backupDir!,
        '--projects-root',
        root,
        '--sqlite-path',
        flags.sqlitePath!,
        '--idempotency-key',
        'fixture',
        '--apply',
        '--json',
        ...extra,
      ]);
      expect(code).toBe(2);
    }
    expect(persistence.migrateLegacyProjectToFolder).not.toHaveBeenCalled();
  });
});
