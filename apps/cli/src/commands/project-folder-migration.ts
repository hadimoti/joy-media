import { resolve } from 'node:path';
import {
  migrateLegacyProjectToFolder,
  rollbackLegacyProjectMigration,
  type ProjectMigrationErrorCode,
} from '@joy-media/project-persistence/desktop';
import type { CliFlags } from '../cli.js';
import { migrationDiagnostics } from '../utils/migration-diagnostics.js';
import { FOLDER_MIGRATION_CLEANUP_WARNING } from '../utils/folder-cleanup-warning.js';
import { c, logStep, logSuccess, logWarn } from '../utils/logger.js';
import {
  CommandFailure,
  emitJson,
  getDefaultSqlitePath,
  usageFailure,
} from '../utils/project-loader.js';

function safeMigrationFailureMessage(
  code: ProjectMigrationErrorCode,
  operation: 'migration' | 'rollback',
): string {
  switch (code) {
    case 'backup-failed':
      return operation === 'rollback'
        ? 'Verified pre-migration backup check failed.'
        : 'Verified pre-migration backup failed.';
    case 'catalog-conflict':
      return 'Project catalog holds a conflicting migration entry.';
    case 'recovery':
      return operation === 'rollback'
        ? 'Migration rollback interrupted.'
        : 'Migration interrupted.';
    case 'busy':
      return 'Legacy source database or destination is busy in another process.';
    case 'changed':
      return operation === 'rollback'
        ? 'Legacy source or migrated folder diverged after fencing; rollback refused without deleting either generation.'
        : 'Legacy source or catalog state diverged; both generations were preserved without destructive overwrite.';
    case 'wrong-project':
      return 'Legacy source or folder does not match the requested project.';
    case 'unsafe-path':
      return 'Migration path failed canonical filesystem safety validation.';
    case 'damaged':
      return 'Legacy project database or backup failed integrity validation.';
    case 'unsupported':
      return 'Legacy project format is unsupported for automated migration.';
    case 'exists':
      return operation === 'rollback'
        ? 'Restore destination already exists.'
        : 'Project is already migrated in the catalog.';
    case 'invalid-input':
      return 'Migration parameters failed validation.';
    case 'missing':
      return 'Required legacy source or media binding could not be located.';
    case 'io':
      return 'Filesystem operation failed during migration.';
    case 'writer-exclusion-unavailable':
      return 'OS writer exclusion could not be established safely.';
    default:
      return 'Migration operation failed.';
  }
}

function toMigrationCommandFailure(
  result: {
    readonly code: ProjectMigrationErrorCode;
    readonly message: string;
    readonly recovery?: unknown;
    readonly backup?: unknown;
    readonly cleanupWarning?: true;
  },
  operation: 'migration' | 'rollback',
  redact: boolean,
): CommandFailure {
  const { code } = result;
  const warning = operation === 'migration' && result.cleanupWarning === true;
  const message = redact ? safeMigrationFailureMessage(code, operation) : result.message;
  const safeMessage = warning ? `${message} ${FOLDER_MIGRATION_CLEANUP_WARNING}` : message;
  const diagnostics = {
    ...migrationDiagnostics(result, operation),
    ...(warning ? { cleanupWarning: true } : {}),
  };
  if (code === 'backup-failed') {
    return new CommandFailure('PROJECT_MIGRATION_BACKUP_FAILED', safeMessage, 1, diagnostics);
  }
  if (code === 'catalog-conflict') {
    return new CommandFailure('PROJECT_MIGRATION_CATALOG_CONFLICT', safeMessage, 1, diagnostics);
  }
  return new CommandFailure(
    `PROJECT_FOLDER_${code.toUpperCase().replaceAll('-', '_')}`,
    safeMessage,
    1,
    diagnostics,
  );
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
    flags.dryRun === true ||
    flags.project !== undefined ||
    flags.native === true ||
    flags.replace === true ||
    flags.projectFolder !== undefined ||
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
  const result = await migrateLegacyProjectToFolder({
    sourceDbPath: resolve(flags.sourceDb),
    projectId,
    backupDir: resolve(flags.backupDir),
    projectsRoot: resolve(flags.projectsRoot),
    catalogPath,
  });

  if (!result.ok) {
    throw toMigrationCommandFailure(result, 'migration', json || flags.machine !== undefined);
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
    ...(result.cleanupWarning
      ? { cleanupWarning: true, warnings: [FOLDER_MIGRATION_CLEANUP_WARNING] }
      : {}),
  };
  if (json) emitJson(response);
  else {
    logSuccess(`Migrated legacy project ${c(projectId, 'bold')} into ${result.value.folderRoot}.`);
    logStep('Verified backup', result.value.backupDir);
    logStep('Backup manifest SHA-256', result.value.backupManifestSha256);
    if (result.cleanupWarning) logWarn(FOLDER_MIGRATION_CLEANUP_WARNING);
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
    'Usage: joy-media project migrate-rollback <project-id> --backup-dir <directory> --expected-backup-digest <sha256> [--restore-db <legacy.sqlite>] [--source-db <legacy.sqlite>] [--replace] [--project-folder <directory>] --idempotency-key <key> --apply [--sqlite-path <catalog.sqlite>] [--format=json].';
  if (
    args.length !== 2 ||
    projectId === undefined ||
    flags.backupDir === undefined ||
    flags.expectedBackupDigest === undefined ||
    flags.idempotencyKey === undefined ||
    flags.idempotencyKey.trim().length === 0 ||
    flags.idempotencyKey.length > 256 ||
    flags.dryRun === true ||
    flags.project !== undefined ||
    flags.native === true ||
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
    expectedBackupManifestSha256: flags.expectedBackupDigest,
    catalogPath,
    ...(flags.projectFolder === undefined ? {} : { folderRoot: resolve(flags.projectFolder) }),
    ...(flags.restoreDb === undefined ? {} : { restoreDbPath: resolve(flags.restoreDb) }),
    ...(flags.sourceDb === undefined ? {} : { sourceDbPath: resolve(flags.sourceDb) }),
    overwriteRestoreDb: flags.replace === true,
  });

  if (!result.ok) {
    throw toMigrationCommandFailure(result, 'rollback', json || flags.machine !== undefined);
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
