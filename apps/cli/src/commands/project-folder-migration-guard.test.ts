import { mkdirSync } from 'node:fs';
import type * as FileSystem from 'node:fs';
import { resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { expect, it, vi } from 'vitest';
import { runProjectMigrate } from './project-folder-migration.js';
import type { CliFlags } from '../cli.js';

vi.mock('node:fs', async (importOriginal) => ({
  ...(await importOriginal<typeof FileSystem>()),
  mkdirSync: vi.fn(),
}));
vi.mock('node:sqlite', () => ({ DatabaseSync: vi.fn(), backup: vi.fn() }));
vi.mock('@joy-media/project-persistence/desktop', async () => {
  const migration =
    await import('../../../../packages/project-persistence/src/project-folder-migration.js');
  return {
    migrateLegacyProjectToFolder: migration.migrateLegacyProjectToFolder,
    rollbackLegacyProjectMigration: vi.fn(),
  };
});
vi.mock('../utils/project-loader.js', () => ({
  CommandFailure: class extends Error {
    constructor(
      readonly code: string,
      message: string,
      readonly exitCode = 1,
      readonly diagnostics?: unknown,
    ) {
      super(message);
    }
  },
  emitJson: vi.fn(),
  getDefaultSqlitePath: vi.fn(),
  usageFailure: vi.fn(),
}));
vi.mock('../utils/logger.js', () => ({ c: vi.fn(), logStep: vi.fn(), logSuccess: vi.fn() }));

it('fails preflight non-destructively before creating the catalog parent or opening a database when source is missing', async () => {
  const root = resolve('synthetic-migration-guard');
  const flags = {
    sourceDb: resolve(root, 'source.sqlite'),
    backupDir: resolve(root, 'backup'),
    projectsRoot: resolve(root, 'projects'),
    sqlitePath: resolve(root, 'new-parent', 'catalog.sqlite'),
    idempotencyKey: 'fixture',
    apply: true,
  } as CliFlags;

  await expect(runProjectMigrate(['migrate', 'fixture'], flags, true)).rejects.toMatchObject({
    code: 'PROJECT_MIGRATION_BACKUP_FAILED',
    exitCode: 1,
  });
  expect(mkdirSync).not.toHaveBeenCalled();
  expect(DatabaseSync).not.toHaveBeenCalled();
});
