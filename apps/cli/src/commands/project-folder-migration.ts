import { mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import {
  migrateLegacyProjectToFolder,
  rollbackLegacyProjectMigration,
  type ProjectMigrationErrorCode,
} from '@joy-media/project-persistence/desktop';
import type { CliFlags } from '../cli.js';
import { c, logStep, logSuccess } from '../utils/logger.js';
import {
  CommandFailure,
  emitJson,
  getDefaultSqlitePath,
  usageFailure,
} from '../utils/project-loader.js';

function toMigrationCommandFailure(
  code: ProjectMigrationErrorCode,
  message: string,
): CommandFailure {
  if (code === 'backup-failed') {
    return new CommandFailure('PROJECT_MIGRATION_BACKUP_FAILED', message);
  }
  if (code === 'catalog-conflict') {
    return new CommandFailure('PROJECT_MIGRATION_CATALOG_CONFLICT', message);
  }
  return new CommandFailure(`PROJECT_FOLDER_${code.toUpperCase().replaceAll('-', '_')}`, message);
}

export async function runProjectMigrate(
  args: string[],
  flags: CliFlags,
  json: boolean,
): Promise<number> {
  const projectId = args[1];
  const usage =
    'Usage: joy-media project migrate <project-id> --source-db <legacy.sqlite> --backup-dir <directory> --projects-root <directory> --idempotency-key <key> --apply [--sqlite-path <catalog.sqlite>] [--format=json].';
  if (
    args.length !== 2 ||
    projectId === undefined ||
    flags.sourceDb === undefined ||
    flags.backupDir === undefined ||
    flags.projectsRoot === undefined ||
    flags.idempotencyKey === undefined ||
    flags.idempotencyKey.trim().length === 0 ||
    flags.idempotencyKey.length > 256 ||
    flags.output !== undefined ||
    flags.restoreDb !== undefined ||
    flags.expectedBackupDigest !== undefined ||
    flags.expectedRevision !== undefined ||
    flags.expectedGeneration !== undefined
  ) {
    throw usageFailure(usage);
  }
  if (!flags.apply) {
    throw new CommandFailure(
      'APPROVAL_REQUIRED',
      'Legacy project migration requires explicit --apply approval. No project data was changed.',
    );
  }

  flags.machine?.signal.throwIfAborted();
  const catalogPath = resolve(flags.sqlitePath ?? getDefaultSqlitePath({ provision: false }));
  mkdirSync(dirname(catalogPath), { recursive: true });
  const result = await migrateLegacyProjectToFolder({
    sourceDbPath: resolve(flags.sourceDb),
    projectId,
    backupDir: resolve(flags.backupDir),
    projectsRoot: resolve(flags.projectsRoot),
    catalogPath,
  });

  if (!result.ok) {
    throw toMigrationCommandFailure(result.code, result.message);
  }

  const response = {
    version: 1 as const,
    kind: 'project-migrated' as const,
    projectId: result.value.projectId,
    folderRoot: result.value.folderRoot,
    revision: result.value.revision,
    sourceFormat: result.value.sourceFormat,
    sourceSha256: result.value.sourceSha256,
    backupDir: result.value.backupDir,
    backupManifestPath: result.value.backupManifestPath,
    backupManifestSha256: result.value.backupManifestSha256,
    snapshotSha256: result.value.snapshotSha256,
    importedAssetIds: result.value.importedAssetIds,
  };
  if (json) emitJson(response);
  else {
    logSuccess(`Migrated legacy project ${c(projectId, 'bold')} into ${result.value.folderRoot}.`);
    logStep('Verified backup', result.value.backupDir);
    logStep('Backup manifest SHA-256', result.value.backupManifestSha256);
  }
  return 0;
}

export async function runProjectMigrateRollback(
  args: string[],
  flags: CliFlags,
  json: boolean,
): Promise<number> {
  const projectId = args[1];
  const usage =
    'Usage: joy-media project migrate-rollback <project-id> --backup-dir <directory> [--expected-backup-digest <sha256>] [--restore-db <legacy.sqlite>] [--replace] [--project-folder <directory>] --idempotency-key <key> --apply [--sqlite-path <catalog.sqlite>] [--format=json].';
  if (
    args.length !== 2 ||
    projectId === undefined ||
    flags.backupDir === undefined ||
    flags.idempotencyKey === undefined ||
    flags.idempotencyKey.trim().length === 0 ||
    flags.idempotencyKey.length > 256 ||
    flags.sourceDb !== undefined ||
    flags.projectsRoot !== undefined ||
    flags.output !== undefined ||
    flags.expectedRevision !== undefined ||
    flags.expectedGeneration !== undefined ||
    (flags.replace === true && flags.restoreDb === undefined)
  ) {
    throw usageFailure(usage);
  }
  if (!flags.apply) {
    throw new CommandFailure(
      'APPROVAL_REQUIRED',
      'Legacy project migration rollback requires explicit --apply approval. No project data was changed.',
    );
  }

  flags.machine?.signal.throwIfAborted();
  const catalogPath = resolve(flags.sqlitePath ?? getDefaultSqlitePath({ provision: false }));
  const result = await rollbackLegacyProjectMigration({
    projectId,
    backupDir: resolve(flags.backupDir),
    ...(flags.expectedBackupDigest === undefined
      ? {}
      : { expectedBackupManifestSha256: flags.expectedBackupDigest }),
    catalogPath,
    ...(flags.projectFolder === undefined ? {} : { folderRoot: resolve(flags.projectFolder) }),
    ...(flags.restoreDb === undefined ? {} : { restoreDbPath: resolve(flags.restoreDb) }),
    overwriteRestoreDb: flags.replace === true,
  });

  if (!result.ok) {
    throw toMigrationCommandFailure(result.code, result.message);
  }

  const response = {
    version: 1 as const,
    kind: 'project-migration-rolled-back' as const,
    ...result.value,
  };
  if (json) emitJson(response);
  else {
    logSuccess(`Rolled back migration for ${c(projectId, 'bold')} from verified T1 backup.`);
    logStep('Verified backup', result.value.backupDir);
    logStep('Backup manifest SHA-256', result.value.backupManifestSha256);
    if (result.value.restoredDbPath !== undefined) {
      logStep('Restored legacy DB', result.value.restoredDbPath);
    }
  }
  return 0;
}
