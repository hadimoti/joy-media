/**
 * Reversible legacy/v1.1.2 single-file SQLite project migration into a v1.1.4
 * self-contained `.joyproj` project folder (PORT-02-T2).
 *
 * Preconditions & invariants:
 * - Creates and verifies a T1 pre-migration SQLite/WAL backup before reading
 *   project payloads or creating any destination folder.
 * - Reads legacy project data exclusively from the verified `?immutable=1`
 *   backup snapshot so the legacy database and its WAL are never mutated.
 * - Preserves one canonical project UUID across source, folder metadata,
 *   persisted head/documents, and the final catalog entry.
 * - Preserves unknown JSON fields losslessly without reconstructing documents
 *   from narrowed TypeScript shapes.
 * - Switches the catalog pointer only after the destination folder is complete,
 *   verified, closed, reopened, and confirmed.
 */
import { createHash } from 'node:crypto';
import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  fsyncSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readSync,
  realpathSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeSync,
  type BigIntStats,
  type Stats,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, normalize, parse, relative, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { applyTransaction, type CommandTransaction } from '@joy-media/commands';
import {
  createEmptyEditorProject,
  emptyLookInstancesDocument,
  isUnresolvedImportAssetId,
  NON_FILE_ASSET_KINDS,
  validateJoyProjectV1,
  validateLookInstancesDocument,
  validateSpikeProject,
  type AssetRecordV1,
  type JoyProjectV1,
  type LookInstancesDocument,
  type SpikeProject,
} from '@joy-media/project-schema';
import { SqliteProjectFolderCatalog } from './project-folder-catalog.js';
import { hasLegacyProjectIdentity } from './project-folder-admission.js';
import {
  folderError,
  MAX_FOLDER_ORIGINAL_BYTES,
  type FolderErrorCode,
  type FolderRecovery,
  type FolderResult,
  type ProjectFolderHandle,
} from './project-folder-contract.js';
import { importProjectFolderAsset, materializeProjectFolderAsset } from './project-folder-resolver.js';
import {
  captureProjectFolderBinding,
  createProjectFolder,
  inspectProjectFolder,
  openProjectFolder,
  sameProjectFolderBinding,
  withProjectFolderOperation,
  type ProjectFolderBinding,
} from './project-folder-store.js';
import {
  assertValidProjectHeadCommitRequest,
  InvalidProjectHeadInputError,
  readProjectHeadRequestFromDatabase,
  readSavedProjectHeadFromDatabase,
  SqliteProjectHeadStore,
  type ProjectHeadCommitRequest,
} from './project-head-store.js';
import type { ProjectDocumentBundle } from './project-package.js';
import {
  PRE_MIGRATION_BACKUP_DB_FILENAME,
  PRE_MIGRATION_BACKUP_MANIFEST_FILENAME,
  createPreMigrationSqliteBackup,
  SqliteBackupError,
  verifyPreMigrationSqliteBackup,
  type VerifiedPreMigrationSqliteBackup,
} from './sqlite-backup.js';

const PROJECT_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,255}$/u;
const SHA256_RE = /^[a-f0-9]{64}$/u;
const VALID_MEDIA_MIME_RE = /^(audio|video|image)\/[a-z0-9.+-]+$/u;
const MIGRATION_POLICY_DIGEST = 'legacy-project-folder-migration-v1' as const;
const SQLITE_SIDECAR_SUFFIXES = ['-wal', '-shm', '-journal'] as const;

export type LegacyProjectSourceFormat = 'project_heads' | 'project_documents' | 'snapshots';

export type ProjectMigrationErrorCode =
  | FolderErrorCode
  | 'backup-failed'
  | 'catalog-conflict';

export interface MigrateLegacyProjectOptions {
  readonly sourceDbPath: string;
  readonly projectId: string;
  readonly backupDir: string;
  readonly projectsRoot: string;
  readonly catalogPath: string;
  readonly overwriteBackup?: boolean;
  readonly busyTimeoutMs?: number;
  /** Optional explicit source file paths keyed by asset ID for media bindings without `local_assets`. */
  readonly mediaSourcePaths?: Readonly<Record<string, string>>;
  /** Test/lifecycle hook invoked after creating the destination folder and before committing the project head. */
  readonly beforeHeadCommit?: (context: {
    readonly projectId: string;
    readonly folderRoot: string;
  }) => Promise<void> | void;
  /** Test/lifecycle hook invoked after folder verification and before switching the catalog pointer. */
  readonly beforeCatalogCutover?: (context: {
    readonly projectId: string;
    readonly folderRoot: string;
    readonly binding: ProjectFolderBinding;
    readonly backupDir: string;
  }) => Promise<void> | void;
}

export interface MigratedFolderProject {
  readonly projectId: string;
  readonly folderRoot: string;
  readonly revision: string;
  readonly sourceFormat: LegacyProjectSourceFormat;
  readonly sourceSha256: string;
  readonly backupDir: string;
  readonly backupManifestPath: string;
  readonly backupManifestSha256: string;
  readonly snapshotSha256: string;
  readonly importedAssetIds: readonly string[];
  readonly binding: ProjectFolderBinding;
}

export type MigrateLegacyProjectResult =
  | { readonly ok: true; readonly value: MigratedFolderProject }
  | {
      readonly ok: false;
      readonly code: ProjectMigrationErrorCode;
      readonly message: string;
      readonly recovery?: FolderRecovery;
      readonly backup?: {
        readonly backupDir: string;
        readonly manifestPath: string;
        readonly manifestSha256: string;
      };
    };

interface LegacyLocalAssetRow {
  readonly asset_id: string;
  readonly kind: string;
  readonly display_name: string;
  readonly sha256: string;
  readonly bytes: number;
  readonly stored_path: string | null;
  readonly descriptor_json: string | null;
}

interface PendingMediaImport {
  readonly assetId: string;
  readonly kind: string;
  readonly displayName: string;
  readonly sourcePath: string;
  readonly expectedSha256?: string;
  readonly expectedBytes?: number;
  readonly mimeType?: string;
}

interface ExtractedLegacyProject {
  readonly sourceFormat: LegacyProjectSourceFormat;
  readonly title: string;
  readonly bundle: ProjectDocumentBundle;
  readonly mediaImports: readonly PendingMediaImport[];
  readonly legacyProjectDocument?: {
    readonly revisionId: string;
    readonly documentJson: string;
    readonly lookInstancesJson: string | null;
  };
}

/**
 * Migrate one legacy v1.1.2 single-file SQLite project into a v1.1.4 `.joyproj` folder.
 *
 * Refuses migration unless the T1 SQLite/WAL backup is created and verified first,
 * keeps the legacy source immutable, and updates the catalog pointer last.
 */
export async function migrateLegacyProjectToFolder(
  options: MigrateLegacyProjectOptions,
): Promise<MigrateLegacyProjectResult> {
  const inputCheck = validateMigrationOptions(options);
  if (!inputCheck.ok) return inputCheck;
  const { sourceDbPath, backupDir, projectsRoot, catalogPath, projectId } = inputCheck.value;

  const catalogPreflight = preflightCatalog(catalogPath, sourceDbPath, projectId);
  if (!catalogPreflight.ok) return catalogPreflight;

  let backupMeta:
    | {
        readonly backupDir: string;
        readonly manifestPath: string;
        readonly manifestSha256: string;
        readonly snapshotDbPath: string;
        readonly snapshotSha256: string;
        readonly sourceFileName: string;
      }
    | undefined;

  try {
    const createdBackup = await createPreMigrationSqliteBackup({
      sourceDbPath,
      backupDir,
      ...(options.overwriteBackup === undefined ? {} : { overwrite: options.overwriteBackup }),
      ...(options.busyTimeoutMs === undefined ? {} : { busyTimeoutMs: options.busyTimeoutMs }),
    });
    const verifiedBackup = verifyPreMigrationSqliteBackup(createdBackup.backupDir, {
      expectedManifestSha256: createdBackup.manifestSha256,
    });
    const dbArtifact = verifiedBackup.manifest.artifacts.find(
      (artifact) => artifact.role === 'sqlite-database',
    );
    if (dbArtifact === undefined) {
      return {
        ok: false,
        code: 'backup-failed',
        message: 'Verified pre-migration backup manifest does not contain a database artifact.',
      };
    }
    backupMeta = {
      backupDir: verifiedBackup.backupDir,
      manifestPath: verifiedBackup.manifestPath,
      manifestSha256: verifiedBackup.manifestSha256,
      snapshotDbPath: verifiedBackup.snapshotDbPath,
      snapshotSha256: dbArtifact.sha256,
      sourceFileName: verifiedBackup.manifest.source.fileName,
    };
  } catch (error) {
    return {
      ok: false,
      code: 'backup-failed',
      message:
        error instanceof SqliteBackupError
          ? error.message
          : `Pre-migration backup failed: ${errorMessage(error)}`,
    };
  }

  const resolvedBackupMeta = backupMeta;
  const withBackupDiagnostics = (
    failure: Omit<Extract<MigrateLegacyProjectResult, { readonly ok: false }>, 'backup'>,
  ): MigrateLegacyProjectResult => ({
    ...failure,
    backup: {
      backupDir: resolvedBackupMeta.backupDir,
      manifestPath: resolvedBackupMeta.manifestPath,
      manifestSha256: resolvedBackupMeta.manifestSha256,
    },
  });

  let sourceSha256: string;
  try {
    sourceSha256 = hashRegularFileReadOnly(sourceDbPath);
  } catch (error) {
    return withBackupDiagnostics({
      ok: false,
      code: 'io',
      message: `Failed to read legacy source digest: ${errorMessage(error)}`,
    });
  }

  const extracted = extractLegacyProjectFromVerifiedSnapshot(
    resolvedBackupMeta.snapshotDbPath,
    sourceDbPath,
    projectId,
    options.mediaSourcePaths,
  );
  if (!extracted.ok) return withBackupDiagnostics(extracted);

  const migrationDigest = createHash('sha256')
    .update(
      JSON.stringify({
        version: 1,
        projectId,
        sourceFormat: extracted.value.sourceFormat,
        sourceSha256,
        backupManifestSha256: resolvedBackupMeta.manifestSha256,
        snapshotSha256: resolvedBackupMeta.snapshotSha256,
      }),
      'utf8',
    )
    .digest('hex');

  const commitRequest: ProjectHeadCommitRequest = {
    projectId,
    requestKey: `legacy-migration-${migrationDigest}`,
    expectedRevision: null,
    bundle: extracted.value.bundle,
    policyDigest: MIGRATION_POLICY_DIGEST,
    operationDigest: migrationDigest,
  };

  try {
    assertValidProjectHeadCommitRequest(commitRequest);
  } catch (error) {
    return withBackupDiagnostics({
      ok: false,
      code: error instanceof InvalidProjectHeadInputError ? 'damaged' : 'invalid-input',
      message: `Legacy project bundle failed validation: ${errorMessage(error)}`,
    });
  }

  const mediaPreflight = preflightMediaImportSources(
    extracted.value.mediaImports,
    projectId,
    sourceDbPath,
  );
  if (!mediaPreflight.ok) return withBackupDiagnostics(mediaPreflight);

  const createdFolder = await createProjectFolder(
    projectsRoot,
    extracted.value.title,
    projectId,
  );
  if (!createdFolder.ok) return withBackupDiagnostics(createdFolder);

  const handle = createdFolder.value;
  const folderRoot = handle.root;
  const recovery = (action: string): FolderRecovery => ({
    path: folderRoot,
    projectId,
    operationId: migrationDigest,
    action,
  });

  let revision: string;
  const importedAssetIds: string[] = [];

  try {
    for (const media of extracted.value.mediaImports) {
      const imported = await importProjectFolderAsset(handle, {
        id: media.assetId,
        kind: media.kind,
        displayName: media.displayName,
        path: media.sourcePath,
        ...(media.expectedSha256 === undefined ? {} : { expectedSha256: media.expectedSha256 }),
        ...(media.expectedBytes === undefined ? {} : { expectedBytes: media.expectedBytes }),
        ...(media.mimeType === undefined ? {} : { mimeType: media.mimeType }),
      });
      if (!imported.ok) {
        return withBackupDiagnostics({
          ok: false,
          code: imported.code,
          message: `Failed to import media binding "${media.assetId}": ${imported.message}`,
          recovery: recovery(
            'Destination folder was not registered in the catalog; inspect or remove the partial folder and retry from the intact legacy source and backup.',
          ),
        });
      }
      importedAssetIds.push(imported.value.id);
    }

    if (options.beforeHeadCommit !== undefined) {
      await options.beforeHeadCommit({ projectId, folderRoot });
    }

    const committed = await withProjectFolderOperation(handle, projectId, true, (database) => {
      const headStore = new SqliteProjectHeadStore({ database });
      try {
        const receipt = headStore.commit(commitRequest);
        if (extracted.value.legacyProjectDocument !== undefined) {
          database.exec(`CREATE TABLE IF NOT EXISTS project_documents (
            project_id TEXT PRIMARY KEY,
            revision_id TEXT NOT NULL,
            document_json TEXT NOT NULL,
            look_instances_json TEXT,
            updated_at TEXT NOT NULL
          )`);
          database
            .prepare(
              `INSERT INTO project_documents
                 (project_id, revision_id, document_json, look_instances_json, updated_at)
               VALUES (?, ?, ?, ?, ?)`,
            )
            .run(
              projectId,
              extracted.value.legacyProjectDocument.revisionId,
              extracted.value.legacyProjectDocument.documentJson,
              extracted.value.legacyProjectDocument.lookInstancesJson,
              new Date().toISOString(),
            );
        }
        database.exec(`CREATE TABLE IF NOT EXISTS joy_folder_migration (
          project_id TEXT PRIMARY KEY NOT NULL,
          source_format TEXT NOT NULL,
          source_file_name TEXT NOT NULL,
          source_sha256 TEXT NOT NULL,
          backup_manifest_sha256 TEXT NOT NULL,
          snapshot_sha256 TEXT NOT NULL,
          migrated_at TEXT NOT NULL
        )`);
        database
          .prepare(
            `INSERT INTO joy_folder_migration
               (project_id, source_format, source_file_name, source_sha256, backup_manifest_sha256, snapshot_sha256, migrated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            projectId,
            extracted.value.sourceFormat,
            resolvedBackupMeta.sourceFileName,
            sourceSha256,
            resolvedBackupMeta.manifestSha256,
            resolvedBackupMeta.snapshotSha256,
            new Date().toISOString(),
          );
        return receipt;
      } finally {
        headStore.close();
      }
    });

    if (!committed.ok) {
      return withBackupDiagnostics({
        ok: false,
        code: committed.code,
        message: `Failed to write migrated project head: ${committed.message}`,
        recovery: recovery(
          'Destination folder was not registered in the catalog; inspect or remove the partial folder and retry.',
        ),
      });
    }
    revision = committed.value.resultingRevision;
  } catch (error) {
    return withBackupDiagnostics({
      ok: false,
      code: 'io',
      message: `Migration interrupted while populating destination folder: ${errorMessage(error)}`,
      recovery: recovery(
        'Destination folder was not registered in the catalog; legacy source and backup remain intact.',
      ),
    });
  } finally {
    try {
      await handle.close();
    } catch {
      // Handled by reopen verification below if close left an unsafe or locked state.
    }
  }

  const verifiedDestination = await verifyClosedAndReopenableDestination({
    folderRoot,
    projectId,
    commitRequest,
    expectedRevision: revision,
    expectedSourceSha256: sourceSha256,
    expectedBackupManifestSha256: resolvedBackupMeta.manifestSha256,
    mediaImports: extracted.value.mediaImports,
  });
  if (!verifiedDestination.ok) {
    return withBackupDiagnostics({
      ok: false,
      code: verifiedDestination.code,
      message: verifiedDestination.message,
      recovery: recovery(
        'Destination folder failed post-close verification and was not registered in the catalog.',
      ),
    });
  }

  const verifiedBinding = verifiedDestination.value;

  if (options.beforeCatalogCutover !== undefined) {
    try {
      await options.beforeCatalogCutover({
        projectId,
        folderRoot,
        binding: verifiedBinding,
        backupDir: resolvedBackupMeta.backupDir,
      });
    } catch (error) {
      return withBackupDiagnostics({
        ok: false,
        code: 'recovery',
        message: `Migration interrupted before catalog cutover: ${errorMessage(error)}`,
        recovery: recovery(
          'Destination folder is intact on disk, but catalog pointer was not switched.',
        ),
      });
    }
  }

  const catalogResult = cutOverCatalogPointer(catalogPath, projectId, folderRoot, verifiedBinding);
  if (!catalogResult.ok) {
    return withBackupDiagnostics({
      ok: false,
      code: catalogResult.code,
      message: catalogResult.message,
      recovery: recovery(
        'Destination folder is verified on disk, but catalog cutover was refused; existing catalog pointer was left unchanged.',
      ),
    });
  }

  return {
    ok: true,
    value: {
      projectId,
      folderRoot,
      revision,
      sourceFormat: extracted.value.sourceFormat,
      sourceSha256,
      backupDir: resolvedBackupMeta.backupDir,
      backupManifestPath: resolvedBackupMeta.manifestPath,
      backupManifestSha256: resolvedBackupMeta.manifestSha256,
      snapshotSha256: resolvedBackupMeta.snapshotSha256,
      importedAssetIds,
      binding: verifiedBinding,
    },
  };
}

export interface RollbackLegacyProjectOptions {
  readonly projectId: string;
  readonly backupDir: string;
  readonly expectedBackupManifestSha256?: string;
  readonly catalogPath?: string;
  readonly folderRoot?: string;
  readonly restoreDbPath?: string;
  readonly overwriteRestoreDb?: boolean;
}

export interface RolledBackLegacyMigration {
  readonly projectId: string;
  readonly backupDir: string;
  readonly backupManifestPath: string;
  readonly backupManifestSha256: string;
  readonly snapshotSha256: string;
  readonly sourceFormat: LegacyProjectSourceFormat;
  readonly catalogUnregistered: boolean;
  readonly unregisteredFolderRoot?: string;
  readonly verifiedFolderRoot?: string;
  readonly preservedAssetIds: readonly string[];
  readonly restoredDbPath?: string;
}

export type RollbackLegacyProjectResult =
  | { readonly ok: true; readonly value: RolledBackLegacyMigration }
  | {
      readonly ok: false;
      readonly code: ProjectMigrationErrorCode;
      readonly message: string;
      readonly recovery?: FolderRecovery;
    };

/**
 * Roll back a legacy-to-folder migration safely from a verified T1 pre-migration backup.
 *
 * Always verifies the T1 SQLite/WAL backup and snapshot contents before inspecting or mutating
 * the catalog or restore target, preserves canonical project UUID, media bindings, folder media
 * originals, and T1 backup bytes, and unregisters the folder catalog pointer when bound.
 */
export async function rollbackLegacyProjectMigration(
  options: RollbackLegacyProjectOptions,
): Promise<RollbackLegacyProjectResult> {
  const inputCheck = validateRollbackOptions(options);
  if (!inputCheck.ok) return inputCheck;
  const {
    projectId,
    backupDir,
    expectedBackupManifestSha256,
    catalogPath,
    folderRoot,
    restoreDbPath,
    overwriteRestoreDb,
  } = inputCheck.value;

  const rollbackRecovery = (targetPath: string, action: string): FolderRecovery => ({
    path: targetPath,
    projectId,
    operationId: 'legacy-migration-rollback',
    action,
  });

  let verifiedBackup: VerifiedPreMigrationSqliteBackup;
  let snapshotSha256: string;
  try {
    verifiedBackup = verifyPreMigrationSqliteBackup(
      backupDir,
      expectedBackupManifestSha256 === undefined
        ? {}
        : { expectedManifestSha256: expectedBackupManifestSha256 },
    );
    const dbArtifact = verifiedBackup.manifest.artifacts.find(
      (artifact) => artifact.role === 'sqlite-database',
    );
    if (dbArtifact === undefined) {
      return {
        ok: false,
        code: 'backup-failed',
        message: 'Verified pre-migration backup manifest does not contain a database artifact.',
        recovery: rollbackRecovery(
          backupDir,
          'Supply a complete verified T1 pre-migration backup directory and retry rollback.',
        ),
      };
    }
    snapshotSha256 = dbArtifact.sha256;
  } catch (error) {
    return {
      ok: false,
      code: 'backup-failed',
      message:
        error instanceof SqliteBackupError
          ? error.message
          : `Pre-migration backup verification failed: ${errorMessage(error)}`,
      recovery: rollbackRecovery(
        backupDir,
        'Repair or supply an intact verified T1 pre-migration backup before attempting rollback.',
      ),
    };
  }

  const snapshotPayload = readVerifiedSnapshotBundleAndLocalAssets(
    verifiedBackup.snapshotDbPath,
    verifiedBackup.snapshotDbPath,
    projectId,
  );
  if (!snapshotPayload.ok) {
    return {
      ok: false,
      code: snapshotPayload.code,
      message: snapshotPayload.message,
      recovery:
        snapshotPayload.recovery ??
        rollbackRecovery(
          verifiedBackup.snapshotDbPath,
          'Backup snapshot payload is invalid or does not match the target project UUID.',
        ),
    };
  }

  try {
    assertValidProjectHeadCommitRequest({
      projectId,
      requestKey: `legacy-rollback-verify-${verifiedBackup.manifestSha256}`,
      expectedRevision: null,
      bundle: snapshotPayload.value.bundle,
      policyDigest: MIGRATION_POLICY_DIGEST,
      operationDigest: verifiedBackup.manifestSha256,
    });
  } catch (error) {
    return {
      ok: false,
      code: error instanceof InvalidProjectHeadInputError ? 'damaged' : 'invalid-input',
      message: `Backup snapshot bundle failed validation: ${errorMessage(error)}`,
      recovery: rollbackRecovery(
        verifiedBackup.snapshotDbPath,
        'Backup snapshot contains an invalid project bundle; rollback refused without changing state.',
      ),
    };
  }

  const mediaBindings = collectRollbackMediaBindings(
    snapshotPayload.value.bundle.visual.assets,
    snapshotPayload.value.localAssets,
  );
  if (!mediaBindings.ok) return mediaBindings;

  const catalogInspection = inspectCatalogForRollback(catalogPath, projectId, folderRoot);
  if (!catalogInspection.ok) return catalogInspection;

  const targetFolderRoot = catalogInspection.value.folderRoot ?? folderRoot;
  const disjointCheck = validateRollbackPathDisjointness({
    backupDir: verifiedBackup.backupDir,
    ...(catalogPath === undefined ? {} : { catalogPath }),
    ...(targetFolderRoot === undefined ? {} : { folderRoot: targetFolderRoot }),
    ...(folderRoot === undefined ? {} : { explicitFolderRoot: folderRoot }),
    ...(restoreDbPath === undefined ? {} : { restoreDbPath }),
  });
  if (!disjointCheck.ok) return disjointCheck;

  let restorePreflight: RestoreTargetPreflight | undefined;
  if (restoreDbPath !== undefined) {
    const preflight = preflightRestoreTarget({
      restoreDbPath,
      overwriteRestoreDb,
      expectedSnapshotSha256: snapshotSha256,
      snapshotDbPath: verifiedBackup.snapshotDbPath,
      backupDir: verifiedBackup.backupDir,
      ...(catalogPath === undefined ? {} : { catalogPath }),
      ...(targetFolderRoot === undefined ? {} : { folderRoot: targetFolderRoot }),
      ...(folderRoot === undefined ? {} : { explicitFolderRoot: folderRoot }),
      projectId,
    });
    if (!preflight.ok) return preflight;
    restorePreflight = preflight.value;
  }

  if (catalogPath !== undefined && catalogInspection.value.bound) {
    const catalogWritable = verifyCatalogWritableBeforeMutation(catalogPath);
    if (!catalogWritable.ok) return catalogWritable;
  }

  if (targetFolderRoot !== undefined) {
    const folderCheck = await verifyMigratedFolderForRollback({
      folderRoot: targetFolderRoot,
      projectId,
      ...(catalogInspection.value.binding === undefined
        ? {}
        : { expectedBinding: catalogInspection.value.binding }),
      expectedBackupManifestSha256: verifiedBackup.manifestSha256,
      expectedSnapshotSha256: snapshotSha256,
      expectedSourceFormat: snapshotPayload.value.sourceFormat,
      expectedBundle: snapshotPayload.value.bundle,
      ...(snapshotPayload.value.legacyProjectDocument === undefined
        ? {}
        : { expectedLegacyProjectDocument: snapshotPayload.value.legacyProjectDocument }),
      expectedMediaBindings: mediaBindings.value,
    });
    if (!folderCheck.ok) return folderCheck;
  }

  let wroteFreshRestoreDb = false;
  if (restoreDbPath !== undefined && restorePreflight !== undefined && !restorePreflight.alreadyRestored) {
    const restored = restoreSnapshotDatabaseAtomically({
      snapshotDbPath: verifiedBackup.snapshotDbPath,
      expectedSnapshotSha256: snapshotSha256,
      restoreDbPath,
      overwriteRestoreDb,
      preflight: restorePreflight,
      projectId,
    });
    if (!restored.ok) return restored;
    wroteFreshRestoreDb = !restorePreflight.existedBefore;
  }

  let catalogUnregistered = false;
  let unregisteredFolderRoot: string | undefined;
  if (catalogPath !== undefined && catalogInspection.value.bound) {
    const unregisterResult = unregisterMigratedFolderFromCatalog(
      catalogPath,
      projectId,
      catalogInspection.value.folderRoot,
    );
    if (!unregisterResult.ok) {
      if (wroteFreshRestoreDb && restoreDbPath !== undefined) {
        try {
          unlinkSync(restoreDbPath);
        } catch {
          // Best-effort cleanup of freshly written restore file after catalog failure.
        }
      }
      return unregisterResult;
    }
    catalogUnregistered = unregisterResult.value.unregistered;
    unregisteredFolderRoot = unregisterResult.value.root;
  }

  try {
    const postCheck = verifyPreMigrationSqliteBackup(backupDir, {
      expectedManifestSha256: verifiedBackup.manifestSha256,
    });
    if (postCheck.manifestSha256 !== verifiedBackup.manifestSha256) {
      return {
        ok: false,
        code: 'backup-failed',
        message: 'Pre-migration backup manifest digest changed during rollback.',
      };
    }
  } catch (error) {
    return {
      ok: false,
      code: 'backup-failed',
      message: `Post-rollback backup verification failed: ${errorMessage(error)}`,
    };
  }

  return {
    ok: true,
    value: {
      projectId,
      backupDir: verifiedBackup.backupDir,
      backupManifestPath: verifiedBackup.manifestPath,
      backupManifestSha256: verifiedBackup.manifestSha256,
      snapshotSha256,
      sourceFormat: snapshotPayload.value.sourceFormat,
      catalogUnregistered,
      ...(unregisteredFolderRoot === undefined ? {} : { unregisteredFolderRoot }),
      ...(targetFolderRoot === undefined ? {} : { verifiedFolderRoot: targetFolderRoot }),
      preservedAssetIds: mediaBindings.value.map((binding) => binding.assetId),
      ...(restoreDbPath === undefined ? {} : { restoredDbPath: restoreDbPath }),
    },
  };
}

function validateRollbackOptions(options: RollbackLegacyProjectOptions): FolderResult<{
  readonly projectId: string;
  readonly backupDir: string;
  readonly expectedBackupManifestSha256?: string;
  readonly catalogPath?: string;
  readonly folderRoot?: string;
  readonly restoreDbPath?: string;
  readonly overwriteRestoreDb: boolean;
}> {
  if (typeof options !== 'object' || options === null) {
    return folderError('invalid-input', 'Rollback options must be an object.');
  }
  const {
    projectId,
    backupDir,
    expectedBackupManifestSha256,
    catalogPath,
    folderRoot,
    restoreDbPath,
    overwriteRestoreDb,
  } = options;
  if (
    typeof projectId !== 'string' ||
    !PROJECT_ID_RE.test(projectId) ||
    !isWellFormedUnicode(projectId)
  ) {
    return folderError('invalid-input', 'projectId must be a valid non-empty project identifier.');
  }
  if (typeof backupDir !== 'string' || backupDir.trim().length === 0 || backupDir.includes('\0')) {
    return folderError('invalid-input', 'backupDir must be a non-empty path without null bytes.');
  }
  if (
    expectedBackupManifestSha256 !== undefined &&
    (typeof expectedBackupManifestSha256 !== 'string' || !SHA256_RE.test(expectedBackupManifestSha256))
  ) {
    return folderError(
      'invalid-input',
      'expectedBackupManifestSha256 must be a 64-character lowercase SHA-256 hex digest.',
    );
  }
  if (overwriteRestoreDb === true && restoreDbPath === undefined) {
    return folderError('invalid-input', 'overwriteRestoreDb requires restoreDbPath.');
  }
  const resolvedBackup = resolve(backupDir);

  let resolvedCatalog: string | undefined;
  if (catalogPath !== undefined) {
    if (typeof catalogPath !== 'string' || catalogPath.trim().length === 0 || catalogPath.includes('\0')) {
      return folderError('invalid-input', 'catalogPath must be a non-empty path without null bytes.');
    }
    if (!isAbsolute(catalogPath) || normalize(catalogPath) !== catalogPath) {
      return folderError('invalid-input', 'catalogPath must be an absolute normalized path.');
    }
    resolvedCatalog = resolve(catalogPath);
  }

  let resolvedFolderRoot: string | undefined;
  if (folderRoot !== undefined) {
    if (typeof folderRoot !== 'string' || folderRoot.trim().length === 0 || folderRoot.includes('\0')) {
      return folderError('invalid-input', 'folderRoot must be a non-empty path without null bytes.');
    }
    if (!isAbsolute(folderRoot) || normalize(folderRoot) !== folderRoot) {
      return folderError('invalid-input', 'folderRoot must be an absolute normalized path.');
    }
    resolvedFolderRoot = resolve(folderRoot);
  }

  let resolvedRestoreDb: string | undefined;
  if (restoreDbPath !== undefined) {
    if (
      typeof restoreDbPath !== 'string' ||
      restoreDbPath.trim().length === 0 ||
      restoreDbPath.includes('\0')
    ) {
      return folderError('invalid-input', 'restoreDbPath must be a non-empty path without null bytes.');
    }
    if (!isAbsolute(restoreDbPath) || normalize(restoreDbPath) !== restoreDbPath) {
      return folderError('invalid-input', 'restoreDbPath must be an absolute normalized path.');
    }
    resolvedRestoreDb = resolve(restoreDbPath);
  }

  const staticDisjointCheck = validateRollbackPathDisjointness({
    backupDir: resolvedBackup,
    ...(resolvedCatalog === undefined ? {} : { catalogPath: resolvedCatalog }),
    ...(resolvedFolderRoot === undefined ? {} : { folderRoot: resolvedFolderRoot }),
    ...(resolvedRestoreDb === undefined ? {} : { restoreDbPath: resolvedRestoreDb }),
  });
  if (!staticDisjointCheck.ok) return staticDisjointCheck;

  return {
    ok: true,
    value: {
      projectId,
      backupDir: resolvedBackup,
      ...(expectedBackupManifestSha256 === undefined ? {} : { expectedBackupManifestSha256 }),
      ...(resolvedCatalog === undefined ? {} : { catalogPath: resolvedCatalog }),
      ...(resolvedFolderRoot === undefined ? {} : { folderRoot: resolvedFolderRoot }),
      ...(resolvedRestoreDb === undefined ? {} : { restoreDbPath: resolvedRestoreDb }),
      overwriteRestoreDb: overwriteRestoreDb === true,
    },
  };
}

function validateMigrationOptions(options: MigrateLegacyProjectOptions): FolderResult<{
  readonly sourceDbPath: string;
  readonly backupDir: string;
  readonly projectsRoot: string;
  readonly catalogPath: string;
  readonly projectId: string;
}> {
  if (typeof options !== 'object' || options === null) {
    return folderError('invalid-input', 'Migration options must be an object.');
  }
  const { projectId, sourceDbPath, backupDir, projectsRoot, catalogPath } = options;
  if (
    typeof projectId !== 'string' ||
    !PROJECT_ID_RE.test(projectId) ||
    !isWellFormedUnicode(projectId)
  ) {
    return folderError('invalid-input', 'projectId must be a valid non-empty project identifier.');
  }
  for (const [label, value] of [
    ['sourceDbPath', sourceDbPath],
    ['backupDir', backupDir],
    ['projectsRoot', projectsRoot],
    ['catalogPath', catalogPath],
  ] as const) {
    if (typeof value !== 'string' || value.trim().length === 0 || value.includes('\0')) {
      return folderError('invalid-input', `${label} must be a non-empty path without null bytes.`);
    }
  }
  const resolvedSource = resolve(sourceDbPath);
  const resolvedBackup = resolve(backupDir);
  const resolvedRoot = resolve(projectsRoot);
  const resolvedCatalog = resolve(catalogPath);

  if (!isAbsolute(projectsRoot) || normalize(projectsRoot) !== projectsRoot) {
    return folderError('invalid-input', 'projectsRoot must be an absolute normalized path.');
  }
  if (!isAbsolute(catalogPath) || normalize(catalogPath) !== catalogPath) {
    return folderError('invalid-input', 'catalogPath must be an absolute normalized path.');
  }
  if (samePath(resolvedSource, resolvedCatalog) || sqliteWithSidecars(resolvedSource).some((sidecar) => samePath(sidecar, resolvedCatalog)) || sqliteWithSidecars(resolvedCatalog).some((sidecar) => samePath(resolvedSource, sidecar))) {
    return folderError(
      'unsafe-path',
      'catalogPath cannot alias the immutable legacy source database or its sidecars.',
    );
  }
  if (isSameOrInsidePath(resolvedSource, resolvedBackup) || isSameOrInsidePath(resolvedBackup, resolvedSource)) {
    return folderError(
      'unsafe-path',
      'backupDir cannot alias or contain the immutable legacy source database.',
    );
  }
  if (
    isSameOrInsidePath(resolvedCatalog, resolvedBackup) ||
    sqliteWithSidecars(resolvedCatalog).some((sidecar) => isSameOrInsidePath(sidecar, resolvedBackup))
  ) {
    return folderError(
      'unsafe-path',
      'catalogPath cannot reside inside the pre-migration backup directory.',
    );
  }
  return {
    ok: true,
    value: {
      sourceDbPath: resolvedSource,
      backupDir: resolvedBackup,
      projectsRoot: resolvedRoot,
      catalogPath: resolvedCatalog,
      projectId,
    },
  };
}

function preflightCatalog(
  catalogPath: string,
  sourceDbPath: string,
  projectId: string,
): FolderResult<true> {
  let catalogStat: Stats | undefined;
  try {
    catalogStat = lstatSync(catalogPath, { throwIfNoEntry: false });
  } catch (error) {
    return folderError('io', `Cannot inspect catalog "${catalogPath}": ${errorMessage(error)}`);
  }
  if (catalogStat === undefined) return { ok: true, value: true };
  if (catalogStat.isSymbolicLink() || !catalogStat.isFile()) {
    return folderError('unsafe-path', `Catalog path "${catalogPath}" is not a regular file.`);
  }
  try {
    if (existsSync(sourceDbPath) && realpathSync(catalogPath) === realpathSync(sourceDbPath)) {
      return folderError(
        'unsafe-path',
        'catalogPath cannot resolve to the immutable legacy source database.',
      );
    }
  } catch (error) {
    return folderError('io', `Cannot resolve catalog or source path: ${errorMessage(error)}`);
  }

  let catalog: SqliteProjectFolderCatalog | undefined;
  let rawDb: DatabaseSync | undefined;
  try {
    catalog = new SqliteProjectFolderCatalog(catalogPath, { readOnly: true });
    const disposition = catalog.projectDisposition(projectId);
    if (disposition.kind === 'pending') {
      return folderError(
        'recovery',
        `Catalog already has a pending creation reservation for "${projectId}".`,
      );
    }
    if (disposition.kind === 'bound') {
      return folderError(
        'exists',
        `Project "${projectId}" is already registered in the catalog at "${disposition.record.root}".`,
      );
    }
    rawDb = new DatabaseSync(catalogPath, { readOnly: true });
    if (hasLegacyProjectIdentity(rawDb, projectId)) {
      return folderError(
        'changed',
        `Catalog database "${catalogPath}" already holds legacy rows for "${projectId}".`,
      );
    }
    return { ok: true, value: true };
  } catch (error) {
    return folderError('damaged', `Cannot inspect catalog "${catalogPath}": ${errorMessage(error)}`);
  } finally {
    try {
      rawDb?.close();
    } catch {
      // Ignore close error.
    }
    try {
      catalog?.close();
    } catch {
      // Ignore close error.
    }
  }
}

interface SnapshotBundleAndLocalAssets {
  readonly sourceFormat: LegacyProjectSourceFormat;
  readonly bundle: ProjectDocumentBundle;
  readonly legacyProjectDocument?: ExtractedLegacyProject['legacyProjectDocument'];
  readonly localAssets: ReadonlyMap<string, LegacyLocalAssetRow>;
}

function readVerifiedSnapshotBundleAndLocalAssets(
  snapshotDbPath: string,
  originalSourceDbPath: string,
  projectId: string,
): FolderResult<SnapshotBundleAndLocalAssets> {
  let db: DatabaseSync | undefined;
  try {
    const immutableUri = `${pathToFileURL(snapshotDbPath).href}?immutable=1`;
    db = new DatabaseSync(immutableUri, { readOnly: true });

    const tableExists = (name: string): boolean =>
      db!
        .prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = ?")
        .get(name) !== undefined;

    if (
      tableExists('project_head_tombstones') &&
      db.prepare('SELECT 1 FROM project_head_tombstones WHERE project_id = ?').get(projectId) !==
        undefined
    ) {
      return folderError('damaged', `Legacy project "${projectId}" has been purged.`);
    }

    if (tableExists('project_lifecycle_v1')) {
      const lifecycle = db
        .prepare('SELECT schema_version, state FROM project_lifecycle_v1 WHERE project_id = ?')
        .get(projectId) as { readonly schema_version: unknown; readonly state: unknown } | undefined;
      if (lifecycle !== undefined) {
        if (lifecycle.schema_version !== 1) {
          return folderError(
            'unsupported',
            `Legacy project "${projectId}" has unsupported lifecycle schema version.`,
          );
        }
        if (lifecycle.state !== 'active') {
          return folderError(
            'changed',
            `Legacy project "${projectId}" is in lifecycle state "${String(lifecycle.state)}" and cannot be migrated directly.`,
          );
        }
      }
    }

    let extractedPayload:
      | {
          readonly sourceFormat: LegacyProjectSourceFormat;
          readonly bundle: ProjectDocumentBundle;
          readonly legacyProjectDocument?: ExtractedLegacyProject['legacyProjectDocument'];
        }
      | undefined;

    if (tableExists('project_heads')) {
      const headResult = readLegacyHeadBundle(db, projectId);
      if (!headResult.ok) return headResult;
      if (headResult.value !== undefined) {
        extractedPayload = { sourceFormat: 'project_heads', bundle: headResult.value };
      }
    }

    if (extractedPayload === undefined && tableExists('project_documents')) {
      const docResult = readLegacyProjectDocumentBundle(db, projectId);
      if (!docResult.ok) return docResult;
      if (docResult.value !== undefined) {
        extractedPayload = {
          sourceFormat: 'project_documents',
          bundle: docResult.value.bundle,
          legacyProjectDocument: docResult.value.legacyProjectDocument,
        };
      }
    }

    if (extractedPayload === undefined && tableExists('snapshots')) {
      const snapshotResult = readLegacySnapshotBundle(db, projectId, tableExists('transactions'));
      if (!snapshotResult.ok) return snapshotResult;
      if (snapshotResult.value !== undefined) {
        extractedPayload = { sourceFormat: 'snapshots', bundle: snapshotResult.value };
      }
    }

    if (extractedPayload === undefined) {
      return folderError(
        'missing',
        `Legacy project "${projectId}" was not found in "${originalSourceDbPath}".`,
      );
    }

    const { sourceFormat, bundle, legacyProjectDocument } = extractedPayload;

    const localAssets = new Map<string, LegacyLocalAssetRow>();
    if (tableExists('local_assets')) {
      const columns = db
        .prepare('PRAGMA table_info(local_assets)')
        .all() as Array<{ readonly name: string }>;
      const hasDescriptor = columns.some((column) => column.name === 'descriptor_json');
      const selectSql = hasDescriptor
        ? 'SELECT asset_id, kind, display_name, sha256, bytes, stored_path, descriptor_json FROM local_assets WHERE asset_id = ?'
        : 'SELECT asset_id, kind, display_name, sha256, bytes, stored_path, NULL AS descriptor_json FROM local_assets WHERE asset_id = ?';
      const stmt = db.prepare(selectSql);
      for (const assetId of Object.keys(bundle.visual.assets)) {
        const row = stmt.get(assetId) as LegacyLocalAssetRow | undefined;
        if (row !== undefined) localAssets.set(assetId, row);
      }
    }

    return {
      ok: true,
      value: {
        sourceFormat,
        bundle,
        localAssets,
        ...(legacyProjectDocument === undefined ? {} : { legacyProjectDocument }),
      },
    };
  } catch (error) {
    return folderError(
      'damaged',
      `Failed to read legacy snapshot "${snapshotDbPath}": ${errorMessage(error)}`,
    );
  } finally {
    try {
      db?.close();
    } catch {
      // Ignore close error.
    }
  }
}

function extractLegacyProjectFromVerifiedSnapshot(
  snapshotDbPath: string,
  originalSourceDbPath: string,
  projectId: string,
  mediaSourcePaths?: Readonly<Record<string, string>>,
): FolderResult<ExtractedLegacyProject> {
  const snapshotResult = readVerifiedSnapshotBundleAndLocalAssets(
    snapshotDbPath,
    originalSourceDbPath,
    projectId,
  );
  if (!snapshotResult.ok) return snapshotResult;
  const { sourceFormat, bundle, localAssets, legacyProjectDocument } = snapshotResult.value;

  const mediaImportsResult = collectMediaImports(
    projectId,
    bundle.visual.assets,
    localAssets,
    originalSourceDbPath,
    mediaSourcePaths,
  );
  if (!mediaImportsResult.ok) return mediaImportsResult;

  return {
    ok: true,
    value: {
      sourceFormat,
      title: bundle.visual.title,
      bundle,
      mediaImports: mediaImportsResult.value,
      ...(legacyProjectDocument === undefined ? {} : { legacyProjectDocument }),
    },
  };
}

function readLegacyHeadBundle(
  db: DatabaseSync,
  projectId: string,
): FolderResult<ProjectDocumentBundle | undefined> {
  const headRow = db
    .prepare('SELECT project_id, revision, bundle_json FROM project_heads WHERE project_id = ?')
    .get(projectId) as
    | { readonly project_id: unknown; readonly revision: unknown; readonly bundle_json: unknown }
    | undefined;
  if (headRow === undefined) return { ok: true, value: undefined };
  if (headRow.project_id !== projectId || typeof headRow.bundle_json !== 'string') {
    return folderError('damaged', 'Legacy project_heads row is malformed.');
  }
  const parsedBundle = parseJsonRecord(headRow.bundle_json, 'project_heads.bundle_json');
  if (!parsedBundle.ok) return parsedBundle;

  const raw = parsedBundle.value;
  if (
    !isPlainObject(raw['timeline']) ||
    !isPlainObject(raw['visual']) ||
    !isPlainObject(raw['lookInstances'])
  ) {
    return folderError(
      'damaged',
      'Legacy project_heads bundle must contain timeline, visual, and lookInstances objects.',
    );
  }
  if (
    raw['timeline']['id'] !== projectId ||
    raw['visual']['id'] !== projectId ||
    raw['lookInstances']['id'] !== projectId
  ) {
    return folderError(
      'wrong-project',
      'Legacy project bundle document IDs do not match the requested project UUID.',
    );
  }
  return { ok: true, value: raw as unknown as ProjectDocumentBundle };
}

function readLegacyProjectDocumentBundle(
  db: DatabaseSync,
  projectId: string,
): FolderResult<
  | {
      readonly bundle: ProjectDocumentBundle;
      readonly legacyProjectDocument: NonNullable<ExtractedLegacyProject['legacyProjectDocument']>;
    }
  | undefined
> {
  const docRow = db
    .prepare(
      'SELECT revision_id, document_json, look_instances_json FROM project_documents WHERE project_id = ?',
    )
    .get(projectId) as
    | {
        readonly revision_id: unknown;
        readonly document_json: unknown;
        readonly look_instances_json: unknown;
      }
    | undefined;
  if (docRow === undefined) return { ok: true, value: undefined };
  if (
    typeof docRow.revision_id !== 'string' ||
    docRow.revision_id.length === 0 ||
    typeof docRow.document_json !== 'string' ||
    (docRow.look_instances_json !== null && typeof docRow.look_instances_json !== 'string')
  ) {
    return folderError('damaged', 'Legacy project_documents row is malformed.');
  }
  const parsedVisual = parseJsonRecord(docRow.document_json, 'project_documents.document_json');
  if (!parsedVisual.ok) return parsedVisual;
  if (parsedVisual.value['id'] !== projectId) {
    return folderError(
      'wrong-project',
      'Legacy project document ID does not match the requested project UUID.',
    );
  }
  const visualDiagnostics = validateJoyProjectV1(parsedVisual.value);
  if (visualDiagnostics.length > 0) {
    return folderError(
      'damaged',
      `Legacy project document failed validation: ${visualDiagnostics[0]!.message}`,
    );
  }

  let lookInstances: LookInstancesDocument;
  if (docRow.look_instances_json !== null) {
    const parsedLooks = parseJsonRecord(
      docRow.look_instances_json,
      'project_documents.look_instances_json',
    );
    if (!parsedLooks.ok) return parsedLooks;
    if (parsedLooks.value['id'] !== projectId) {
      return folderError(
        'wrong-project',
        'Legacy look instances document ID does not match the requested project UUID.',
      );
    }
    const lookDiagnostics = validateLookInstancesDocument(parsedLooks.value);
    if (lookDiagnostics.length > 0) {
      return folderError(
        'damaged',
        `Legacy look instances document failed validation: ${lookDiagnostics[0]!.message}`,
      );
    }
    lookInstances = parsedLooks.value as unknown as LookInstancesDocument;
  } else {
    lookInstances = emptyLookInstancesDocument(projectId);
  }

  const visual = parsedVisual.value as unknown as JoyProjectV1;
  return {
    ok: true,
    value: {
      bundle: {
        timeline: buildTimelineFromVisual(visual),
        visual,
        lookInstances,
      },
      legacyProjectDocument: {
        revisionId: docRow.revision_id,
        documentJson: docRow.document_json,
        lookInstancesJson: docRow.look_instances_json,
      },
    },
  };
}

function readLegacySnapshotBundle(
  db: DatabaseSync,
  projectId: string,
  hasTransactionsTable: boolean,
): FolderResult<ProjectDocumentBundle | undefined> {
  const snapshotRow = db
    .prepare(
      'SELECT revision, schema_version, payload, checksum FROM snapshots WHERE project_id = ? ORDER BY revision DESC LIMIT 1',
    )
    .get(projectId) as
    | {
        readonly revision: unknown;
        readonly schema_version: unknown;
        readonly payload: unknown;
        readonly checksum: unknown;
      }
    | undefined;
  if (snapshotRow === undefined) return { ok: true, value: undefined };
  if (
    !Number.isSafeInteger(snapshotRow.revision) ||
    typeof snapshotRow.payload !== 'string' ||
    typeof snapshotRow.checksum !== 'string' ||
    snapshotRow.checksum.length === 0
  ) {
    return folderError('damaged', 'Legacy snapshot row is malformed.');
  }
  const parsedSnapshot = parseJsonRecord(snapshotRow.payload, 'snapshots.payload');
  if (!parsedSnapshot.ok) return parsedSnapshot;
  const payload = parsedSnapshot.value;
  if (payload['id'] !== projectId) {
    return folderError(
      'wrong-project',
      'Legacy snapshot project ID does not match the requested project UUID.',
    );
  }

  if (snapshotRow.schema_version === 1) {
    const diagnostics = validateJoyProjectV1(payload);
    if (diagnostics.length > 0) {
      return folderError(
        'damaged',
        `Legacy snapshot visual document failed validation: ${diagnostics[0]!.message}`,
      );
    }
    const visual = payload as unknown as JoyProjectV1;
    return {
      ok: true,
      value: {
        timeline: buildTimelineFromVisual(visual),
        visual,
        lookInstances: emptyLookInstancesDocument(projectId),
      },
    };
  }

  if (snapshotRow.schema_version !== 0) {
    return folderError(
      'unsupported',
      `Legacy snapshot schema_version ${String(snapshotRow.schema_version)} is unsupported.`,
    );
  }

  let timeline = payload as unknown as SpikeProject;
  const initialDiagnostics = validateSpikeProject(timeline);
  if (initialDiagnostics.length > 0) {
    return folderError(
      'damaged',
      `Legacy snapshot timeline document failed validation: ${initialDiagnostics[0]!.message}`,
    );
  }
  if (hasTransactionsTable) {
    const txRows = db
      .prepare(
        'SELECT revision, payload, checksum FROM transactions WHERE project_id = ? AND revision > ? ORDER BY revision ASC',
      )
      .all(projectId, snapshotRow.revision as number) as Array<{
      readonly revision: unknown;
      readonly payload: unknown;
      readonly checksum: unknown;
    }>;
    for (const txRow of txRows) {
      if (
        !Number.isSafeInteger(txRow.revision) ||
        typeof txRow.payload !== 'string' ||
        typeof txRow.checksum !== 'string' ||
        txRow.checksum.length === 0
      ) {
        return folderError('damaged', 'Legacy transaction row is malformed.');
      }
      const parsedTx = parseJsonRecord(txRow.payload, 'transactions.payload');
      if (!parsedTx.ok) return parsedTx;
      try {
        timeline = applyTransaction(
          timeline,
          parsedTx.value as unknown as CommandTransaction,
        ).project;
      } catch (error) {
        return folderError('damaged', `Legacy transaction replay failed: ${errorMessage(error)}`);
      }
      const txDiagnostics = validateSpikeProject(timeline);
      if (txDiagnostics.length > 0) {
        return folderError(
          'damaged',
          `Legacy replayed timeline failed validation: ${txDiagnostics[0]!.message}`,
        );
      }
    }
  }
  const title = deriveTimelineTitle(timeline);
  const { visual } = createEmptyEditorProject({
    projectId,
    title,
    now: new Date().toISOString(),
    width: timeline.compositions[timeline.rootCompositionId]?.width ?? 1080,
    height: timeline.compositions[timeline.rootCompositionId]?.height ?? 1920,
    fps: 30,
    durationUs: timeline.compositions[timeline.rootCompositionId]?.durationUs ?? 60_000_000,
  });
  return {
    ok: true,
    value: {
      timeline,
      visual,
      lookInstances: emptyLookInstancesDocument(projectId),
    },
  };
}

interface ExpectedMediaBinding {
  readonly assetId: string;
  readonly kind: string;
  readonly expectedSha256?: string;
  readonly expectedBytes?: number;
}

function validateFileBackedAssetMetadata(
  assetKey: string,
  asset: AssetRecordV1,
  localRow: LegacyLocalAssetRow | undefined,
): FolderResult<'skip' | 'ok'> {
  if (assetKey !== asset.id) {
    return folderError('damaged', `Asset "${assetKey}" key does not match asset.id.`);
  }
  if (
    NON_FILE_ASSET_KINDS.has(asset.kind) ||
    asset.originalIdentity?.state === 'unresolved-import' ||
    isUnresolvedImportAssetId(asset.id)
  ) {
    return { ok: true, value: 'skip' };
  }
  if (localRow !== undefined) {
    if (localRow.kind !== asset.kind) {
      return folderError(
        'changed',
        `Media binding "${asset.id}" kind mismatch between project (${asset.kind}) and local_assets (${localRow.kind}).`,
      );
    }
    if (
      !SHA256_RE.test(localRow.sha256) ||
      !Number.isSafeInteger(localRow.bytes) ||
      localRow.bytes < 1
    ) {
      return folderError(
        'damaged',
        `Media binding "${asset.id}" in local_assets has invalid integrity metadata.`,
      );
    }
    if (asset.sha256 !== undefined && asset.sha256 !== localRow.sha256) {
      return folderError(
        'changed',
        `Media binding "${asset.id}" SHA-256 differs between project and local_assets.`,
      );
    }
    if (asset.bytes !== undefined && asset.bytes !== localRow.bytes) {
      return folderError(
        'changed',
        `Media binding "${asset.id}" byte size differs between project and local_assets.`,
      );
    }
  }
  return { ok: true, value: 'ok' };
}

function collectRollbackMediaBindings(
  assets: Readonly<Record<string, AssetRecordV1>>,
  localAssets: ReadonlyMap<string, LegacyLocalAssetRow>,
): FolderResult<ExpectedMediaBinding[]> {
  const bindings: ExpectedMediaBinding[] = [];
  for (const [assetKey, asset] of Object.entries(assets)) {
    const localRow = localAssets.get(asset.id);
    const check = validateFileBackedAssetMetadata(assetKey, asset, localRow);
    if (!check.ok) return check;
    if (check.value === 'skip') continue;
    const expectedSha256 = asset.sha256 ?? localRow?.sha256;
    const expectedBytes = asset.bytes ?? localRow?.bytes;
    bindings.push({
      assetId: asset.id,
      kind: asset.kind,
      ...(expectedSha256 === undefined ? {} : { expectedSha256 }),
      ...(expectedBytes === undefined ? {} : { expectedBytes }),
    });
  }
  bindings.sort((a, b) => (a.assetId < b.assetId ? -1 : a.assetId > b.assetId ? 1 : 0));
  return { ok: true, value: bindings };
}

function collectMediaImports(
  projectId: string,
  assets: Readonly<Record<string, AssetRecordV1>>,
  localAssets: ReadonlyMap<string, LegacyLocalAssetRow>,
  originalSourceDbPath: string,
  mediaSourcePaths?: Readonly<Record<string, string>>,
): FolderResult<PendingMediaImport[]> {
  const sourceDir = dirname(resolve(originalSourceDbPath));
  const imports: PendingMediaImport[] = [];

  for (const [assetKey, asset] of Object.entries(assets)) {
    const localRow = localAssets.get(asset.id);
    const check = validateFileBackedAssetMetadata(assetKey, asset, localRow);
    if (!check.ok) return check;
    if (check.value === 'skip') continue;

    const explicitPath = mediaSourcePaths?.[asset.id];
    let resolvedSourcePath: string | undefined;
    if (explicitPath !== undefined) {
      if (explicitPath.trim().length === 0 || explicitPath.includes('\0')) {
        return folderError(
          'invalid-input',
          `Media binding "${asset.id}" mediaSourcePaths override must be a non-empty path without null bytes.`,
        );
      }
      resolvedSourcePath = resolve(explicitPath);
    } else if (localRow?.stored_path !== undefined && localRow.stored_path !== null) {
      if (localRow.stored_path.includes('\0')) {
        return folderError(
          'unsafe-path',
          `Media binding "${asset.id}" local_assets.stored_path contains a null byte.`,
        );
      }
      if (localRow.stored_path.trim().length > 0) {
        resolvedSourcePath = isAbsolute(localRow.stored_path)
          ? resolve(localRow.stored_path)
          : resolve(sourceDir, localRow.stored_path);
      }
    }

    if (resolvedSourcePath === undefined) {
      const lookupSha256 = asset.sha256 ?? localRow?.sha256;
      if (lookupSha256 !== undefined && SHA256_RE.test(lookupSha256)) {
        const candidate = join(sourceDir, 'media', 'originals', `${lookupSha256}.bin`);
        if (lstatSync(candidate, { throwIfNoEntry: false }) !== undefined) {
          resolvedSourcePath = candidate;
        }
      }
    }

    if (resolvedSourcePath === undefined) {
      return folderError(
        'missing',
        `Media binding "${asset.id}" has no usable source path (no local_assets.stored_path, mediaSourcePaths override, or media/originals file).`,
        {
          path: originalSourceDbPath,
          projectId,
          operationId: 'legacy-media-resolution',
          action: `Provide a valid source file for media binding "${asset.id}" via mediaSourcePaths, local_assets.stored_path, or media/originals, then retry migration.`,
        },
      );
    }

    const expectedSha256 = asset.sha256 ?? localRow?.sha256;
    const expectedBytes = asset.bytes ?? localRow?.bytes;
    const descriptorMime =
      asset.descriptor?.mimeType ?? parseDescriptorMime(localRow?.descriptor_json);
    const mimeType =
      typeof descriptorMime === 'string' &&
      descriptorMime.length <= 255 &&
      VALID_MEDIA_MIME_RE.test(descriptorMime) &&
      descriptorMime.startsWith(`${asset.kind}/`)
        ? descriptorMime
        : undefined;

    imports.push({
      assetId: asset.id,
      kind: asset.kind,
      displayName: asset.displayName,
      sourcePath: resolvedSourcePath,
      ...(expectedSha256 === undefined ? {} : { expectedSha256 }),
      ...(expectedBytes === undefined ? {} : { expectedBytes }),
      ...(mimeType === undefined ? {} : { mimeType }),
    });
  }

  imports.sort((a, b) => (a.assetId < b.assetId ? -1 : a.assetId > b.assetId ? 1 : 0));
  return { ok: true, value: imports };
}

function preflightMediaImportSources(
  mediaImports: readonly PendingMediaImport[],
  projectId: string,
  originalSourceDbPath: string,
): FolderResult<true> {
  const mediaRecovery = (assetId: string, detail: string): FolderRecovery => ({
    path: originalSourceDbPath,
    projectId,
    operationId: 'legacy-media-resolution',
    action: detail,
  });

  for (const media of mediaImports) {
    let stat: Stats | undefined;
    try {
      stat = lstatSync(media.sourcePath, { throwIfNoEntry: false });
    } catch (error) {
      return folderError(
        'io',
        `Cannot inspect media source for "${media.assetId}": ${errorMessage(error)}`,
        mediaRecovery(
          media.assetId,
          `Verify read permissions for "${media.sourcePath}" or provide mediaSourcePaths["${media.assetId}"] and retry.`,
        ),
      );
    }
    if (stat === undefined) {
      return folderError(
        'missing',
        `Media binding "${media.assetId}" source file "${media.sourcePath}" is missing.`,
        mediaRecovery(
          media.assetId,
          `Restore "${media.sourcePath}" or provide a valid mediaSourcePaths["${media.assetId}"] override and retry.`,
        ),
      );
    }
    if (stat.isSymbolicLink() || !stat.isFile() || realpathSync(media.sourcePath) !== media.sourcePath) {
      return folderError(
        'unsafe-path',
        `Media binding "${media.assetId}" source path "${media.sourcePath}" is a link or alias.`,
        mediaRecovery(
          media.assetId,
          `Replace link/alias "${media.sourcePath}" with a regular file or provide mediaSourcePaths["${media.assetId}"] and retry.`,
        ),
      );
    }
    if (stat.size < 1 || stat.size > MAX_FOLDER_ORIGINAL_BYTES) {
      return folderError(
        'invalid-input',
        `Media binding "${media.assetId}" size (${stat.size}) is outside supported limits.`,
        mediaRecovery(
          media.assetId,
          `Provide a valid regular media file within size limits for "${media.assetId}" and retry.`,
        ),
      );
    }
    if (media.expectedBytes !== undefined && stat.size !== media.expectedBytes) {
      return folderError(
        'changed',
        `Media binding "${media.assetId}" byte size mismatch: expected ${media.expectedBytes}, got ${stat.size}.`,
        mediaRecovery(
          media.assetId,
          `Restore the unmodified original (${media.expectedBytes} bytes) for "${media.assetId}" and retry.`,
        ),
      );
    }
    if (media.expectedSha256 !== undefined) {
      let actualSha256: string;
      try {
        actualSha256 = hashRegularFileReadOnly(media.sourcePath);
      } catch (error) {
        return folderError(
          'io',
          `Cannot hash media source for "${media.assetId}": ${errorMessage(error)}`,
          mediaRecovery(
            media.assetId,
            `Verify read permissions for "${media.sourcePath}" and retry.`,
          ),
        );
      }
      if (actualSha256 !== media.expectedSha256) {
        return folderError(
          'changed',
          `Media binding "${media.assetId}" SHA-256 mismatch: expected ${media.expectedSha256}, got ${actualSha256}.`,
          mediaRecovery(
            media.assetId,
            `Restore the original bytes matching SHA-256 ${media.expectedSha256} for "${media.assetId}" and retry.`,
          ),
        );
      }
    }
  }
  return { ok: true, value: true };
}

async function verifyClosedAndReopenableDestination(input: {
  readonly folderRoot: string;
  readonly projectId: string;
  readonly commitRequest: ProjectHeadCommitRequest;
  readonly expectedRevision: string;
  readonly expectedSourceSha256: string;
  readonly expectedBackupManifestSha256: string;
  readonly mediaImports: readonly PendingMediaImport[];
}): Promise<FolderResult<ProjectFolderBinding>> {
  const inspected = await inspectProjectFolder(input.folderRoot);
  if (!inspected.ok) return inspected;
  if (inspected.value.projectId !== input.projectId) {
    return folderError('wrong-project', 'Migrated folder projectId differs from canonical UUID.');
  }

  const reopened = await openProjectFolder(input.folderRoot, input.projectId, 'read-only');
  if (!reopened.ok) return reopened;

  let scratchDir: string | undefined;
  try {
    const bindingResult = captureProjectFolderBinding(reopened.value);
    if (!bindingResult.ok) return bindingResult;

    const headCheck = await withProjectFolderOperation(
      reopened.value,
      input.projectId,
      false,
      (db) => {
        const head = readSavedProjectHeadFromDatabase(db, input.projectId);
        if (head === undefined || head.revision !== input.expectedRevision) {
          return folderError('damaged', 'Migrated project head could not be read back after close.');
        }
        if (
          head.projectId !== input.projectId ||
          head.bundle.timeline.id !== input.projectId ||
          head.bundle.visual.id !== input.projectId ||
          head.bundle.lookInstances.id !== input.projectId
        ) {
          return folderError('wrong-project', 'Migrated project head lost canonical UUID parity.');
        }
        const receipt = readProjectHeadRequestFromDatabase(db, input.commitRequest);
        if (
          receipt.kind !== 'found' ||
          receipt.receipt.resultingRevision !== input.expectedRevision
        ) {
          return folderError('damaged', 'Migrated project head receipt could not be verified.');
        }
        const migrationRow = db
          .prepare(
            'SELECT project_id, source_sha256, backup_manifest_sha256 FROM joy_folder_migration WHERE project_id = ?',
          )
          .get(input.projectId) as
          | {
              readonly project_id: string;
              readonly source_sha256: string;
              readonly backup_manifest_sha256: string;
            }
          | undefined;
        if (
          migrationRow === undefined ||
          migrationRow.project_id !== input.projectId ||
          migrationRow.source_sha256 !== input.expectedSourceSha256 ||
          migrationRow.backup_manifest_sha256 !== input.expectedBackupManifestSha256
        ) {
          return folderError('damaged', 'Migrated folder provenance metadata is missing or invalid.');
        }
        return { ok: true as const, value: true as const };
      },
    );
    if (!headCheck.ok) return headCheck;
    if (!headCheck.value.ok) return headCheck.value;

    if (input.mediaImports.length > 0) {
      scratchDir = mkdtempSync(join(tmpdir(), 'joy-migrate-verify-'));
      for (const media of input.mediaImports) {
        const materialized = await materializeProjectFolderAsset(
          reopened.value,
          {
            id: media.assetId,
            kind: media.kind,
            ...(media.expectedSha256 === undefined ? {} : { sha256: media.expectedSha256 }),
            ...(media.expectedBytes === undefined ? {} : { bytes: media.expectedBytes }),
            ...(media.mimeType === undefined ? {} : { mimeType: media.mimeType }),
          },
          scratchDir,
        );
        if (!materialized.ok) return materialized;
        await materialized.value.dispose();
      }
    }

    return { ok: true, value: bindingResult.value };
  } finally {
    if (scratchDir !== undefined) {
      try {
        rmSync(scratchDir, { recursive: true, force: true });
      } catch {
        // Best-effort temp verification scratch cleanup.
      }
    }
    try {
      await reopened.value.close();
    } catch {
      // Preserve prior verification failure or surface clean close.
    }
  }
}

function cutOverCatalogPointer(
  catalogPath: string,
  projectId: string,
  folderRoot: string,
  binding: ProjectFolderBinding,
): { readonly ok: true } | { readonly ok: false; readonly code: ProjectMigrationErrorCode; readonly message: string } {
  const catalog = new SqliteProjectFolderCatalog(catalogPath);
  try {
    const registration = catalog.register({ projectId, root: folderRoot, binding });
    if (registration.kind === 'conflict') {
      return {
        ok: false,
        code: 'catalog-conflict',
        message: `Catalog refused registration for "${projectId}"; existing catalog state was preserved.`,
      };
    }
    const stored = catalog.get(projectId);
    if (
      stored === undefined ||
      stored.projectId !== projectId ||
      stored.root !== folderRoot ||
      stored.binding === undefined ||
      !sameProjectFolderBinding(stored.binding, binding)
    ) {
      return {
        ok: false,
        code: 'changed',
        message: `Catalog verification failed after registering "${projectId}".`,
      };
    }
    return { ok: true };
  } catch (error) {
    return {
      ok: false,
      code: 'io',
      message: `Catalog cutover failed: ${errorMessage(error)}`,
    };
  } finally {
    catalog.close();
  }
}

function buildTimelineFromVisual(visual: JoyProjectV1): SpikeProject {
  const rootComp = visual.compositions[visual.rootCompositionId];
  const width = rootComp?.width ?? 1080;
  const height = rootComp?.height ?? 1920;
  const fps =
    rootComp?.frameRate && rootComp.frameRate.den > 0
      ? Math.max(1, Math.round(rootComp.frameRate.num / rootComp.frameRate.den))
      : 30;
  const durationUs = rootComp?.durationUs ?? 60_000_000;
  const { timeline } = createEmptyEditorProject({
    projectId: visual.id,
    title: visual.title,
    now: visual.updatedAt,
    width,
    height,
    fps,
    durationUs,
  });
  if (rootComp?.frameRate && rootComp.frameRate.num > 0 && rootComp.frameRate.den > 0) {
    const targetComp = timeline.compositions[timeline.rootCompositionId]!;
    return {
      ...timeline,
      compositions: {
        ...timeline.compositions,
        [timeline.rootCompositionId]: {
          ...targetComp,
          frameRate: rootComp.frameRate,
        },
      },
    };
  }
  return timeline;
}

function deriveTimelineTitle(timeline: SpikeProject): string {
  const rootComp = timeline.compositions[timeline.rootCompositionId];
  if (rootComp && typeof rootComp.name === 'string' && rootComp.name.trim().length > 0) {
    return rootComp.name.trim().slice(0, 255);
  }
  return 'Project';
}

function parseDescriptorMime(descriptorJson: string | null | undefined): string | undefined {
  if (typeof descriptorJson !== 'string' || descriptorJson.length === 0) return undefined;
  try {
    const parsed: unknown = JSON.parse(descriptorJson);
    if (!isPlainObject(parsed)) return undefined;
    return typeof parsed['mimeType'] === 'string' ? parsed['mimeType'] : undefined;
  } catch {
    return undefined;
  }
}

function parseJsonRecord(
  rawJson: string,
  label: string,
): FolderResult<Record<string, unknown>> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch (error) {
    return folderError('damaged', `${label} is not valid JSON: ${errorMessage(error)}`);
  }
  if (!isPlainObject(parsed)) {
    return folderError('damaged', `${label} must be a JSON object.`);
  }
  return { ok: true, value: parsed };
}

function hashRegularFileReadOnly(filePath: string): string {
  const noFollow = (constants as { readonly O_NOFOLLOW?: number }).O_NOFOLLOW ?? 0;
  const fd = openSync(filePath, constants.O_RDONLY | noFollow);
  try {
    const stats = fstatSync(fd);
    if (!stats.isFile()) {
      throw new Error(`"${filePath}" is not a regular file.`);
    }
    const hash = createHash('sha256');
    const chunk = Buffer.allocUnsafe(64 * 1024);
    let offset = 0;
    while (offset < stats.size) {
      const read = readSync(
        fd,
        chunk,
        0,
        Math.min(chunk.byteLength, stats.size - offset),
        offset,
      );
      if (read === 0) throw new Error(`Unexpected EOF while hashing "${filePath}".`);
      hash.update(chunk.subarray(0, read));
      offset += read;
    }
    return hash.digest('hex');
  } finally {
    closeSync(fd);
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isWellFormedUnicode(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(index + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return false;
      index += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return false;
    }
  }
  return true;
}

function normalizePathKey(filePath: string): string {
  const resolved = resolve(filePath);
  const rootLen = parse(resolved).root.length;
  const trimmed = resolved.length > rootLen ? resolved.replace(/[\\/]+$/u, '') : resolved;
  return process.platform === 'win32' ? trimmed.toLowerCase() : trimmed;
}

function samePath(left: string, right: string): boolean {
  return normalizePathKey(left) === normalizePathKey(right);
}

function isSameOrInsidePath(candidatePath: string, protectedPath: string): boolean {
  const rel = relative(normalizePathKey(protectedPath), normalizePathKey(candidatePath));
  return rel === '' || (rel.split(/[\\/]/u)[0] !== '..' && !isAbsolute(rel));
}

function sqliteWithSidecars(dbPath: string): readonly string[] {
  return [dbPath, ...SQLITE_SIDECAR_SUFFIXES.map((suffix) => `${dbPath}${suffix}`)];
}

function resolveRealpathPreservingTail(targetPath: string): {
  readonly lexical: string;
  readonly real: string;
  readonly deepestExisting: string;
  readonly deepestExistingReal: string;
  readonly hasSymlinkOrAlias: boolean;
} {
  const lexical = resolve(targetPath);
  const tail: string[] = [];
  let probe = lexical;
  let deepestExistingStat: Stats | undefined;
  let hasSymlink = false;

  for (;;) {
    const stat = lstatSync(probe, { throwIfNoEntry: false });
    if (stat !== undefined) {
      deepestExistingStat = stat;
      if (stat.isSymbolicLink()) hasSymlink = true;
      break;
    }
    const parent = dirname(probe);
    if (parent === probe) break;
    tail.push(basename(probe));
    probe = parent;
  }

  const deepestExisting = probe;
  // Also inspect all existing ancestors above deepestExisting for symlinks.
  let cursor = deepestExisting;
  let ancestor = dirname(cursor);
  while (ancestor !== cursor) {
    const stat = lstatSync(ancestor, { throwIfNoEntry: false });
    if (stat?.isSymbolicLink()) {
      hasSymlink = true;
      break;
    }
    cursor = ancestor;
    ancestor = dirname(cursor);
  }

  let deepestExistingReal = deepestExisting;
  if (deepestExistingStat !== undefined) {
    try {
      deepestExistingReal = realpathSync.native(deepestExisting);
    } catch {
      deepestExistingReal = deepestExisting;
      hasSymlink = true;
    }
  }
  const real = tail.length === 0 ? deepestExistingReal : join(deepestExistingReal, ...tail.reverse());
  const aliasMismatch = !samePath(deepestExistingReal, deepestExisting);
  return {
    lexical,
    real,
    deepestExisting,
    deepestExistingReal,
    hasSymlinkOrAlias: hasSymlink || aliasMismatch,
  };
}

function hasJoyprojOrProjectFolderAncestor(targetPath: string): boolean {
  let current = dirname(resolve(targetPath));
  for (;;) {
    if (basename(current).toLowerCase().endsWith('.joyproj')) return true;
    const projectDb = join(current, 'project.sqlite');
    const anchorDb = join(current, 'assets', '.anchor.sqlite');
    if (
      lstatSync(projectDb, { throwIfNoEntry: false }) !== undefined &&
      lstatSync(anchorDb, { throwIfNoEntry: false }) !== undefined
    ) {
      return true;
    }
    const parent = dirname(current);
    if (parent === current) return false;
    current = parent;
  }
}

function validateRollbackPathDisjointness(input: {
  readonly backupDir: string;
  readonly catalogPath?: string;
  readonly folderRoot?: string;
  readonly explicitFolderRoot?: string;
  readonly restoreDbPath?: string;
}): FolderResult<true> {
  const backupPaths = [resolve(input.backupDir)];
  try {
    if (existsSync(input.backupDir)) backupPaths.push(realpathSync.native(input.backupDir));
  } catch {
    // Verified separately by backup verifier.
  }

  const folderRoots: string[] = [];
  for (const candidateRoot of [input.folderRoot, input.explicitFolderRoot]) {
    if (candidateRoot === undefined) continue;
    folderRoots.push(resolve(candidateRoot));
    try {
      if (existsSync(candidateRoot)) folderRoots.push(realpathSync.native(candidateRoot));
    } catch {
      // Verified separately by folder verifier.
    }
  }

  const catalogPaths: string[] = [];
  if (input.catalogPath !== undefined) {
    for (const item of sqliteWithSidecars(input.catalogPath)) {
      catalogPaths.push(resolve(item));
      try {
        if (existsSync(item)) catalogPaths.push(realpathSync.native(item));
      } catch {
        // Ignore non-existent sidecars.
      }
    }
  }

  for (const backupPath of backupPaths) {
    for (const folderPath of folderRoots) {
      if (isSameOrInsidePath(backupPath, folderPath) || isSameOrInsidePath(folderPath, backupPath)) {
        return folderError(
          'unsafe-path',
          'backupDir cannot overlap with the migrated project folder.',
        );
      }
    }
    for (const catalogEntry of catalogPaths) {
      if (isSameOrInsidePath(catalogEntry, backupPath) || isSameOrInsidePath(backupPath, catalogEntry)) {
        return folderError(
          'unsafe-path',
          'catalogPath and its sidecars cannot overlap with the pre-migration backup directory.',
        );
      }
    }
  }

  for (const catalogEntry of catalogPaths) {
    for (const folderPath of folderRoots) {
      if (isSameOrInsidePath(catalogEntry, folderPath) || isSameOrInsidePath(folderPath, catalogEntry)) {
        return folderError(
          'unsafe-path',
          'catalogPath and its sidecars cannot overlap with the migrated project folder.',
        );
      }
    }
  }

  if (input.restoreDbPath !== undefined) {
    const resolvedRestore = resolveRealpathPreservingTail(input.restoreDbPath);
    if (resolvedRestore.hasSymlinkOrAlias) {
      return folderError(
        'unsafe-path',
        `Restore destination "${input.restoreDbPath}" traverses a symbolic link or path alias.`,
      );
    }
    for (const restoreCandidate of [
      ...sqliteWithSidecars(resolvedRestore.lexical),
      ...sqliteWithSidecars(resolvedRestore.real),
    ]) {
      for (const backupPath of backupPaths) {
        if (isSameOrInsidePath(restoreCandidate, backupPath) || isSameOrInsidePath(backupPath, restoreCandidate)) {
          return folderError(
            'unsafe-path',
            'restoreDbPath and its sidecars cannot touch or overlap the pre-migration backup tree.',
          );
        }
      }
      for (const catalogEntry of catalogPaths) {
        if (isSameOrInsidePath(restoreCandidate, catalogEntry) || isSameOrInsidePath(catalogEntry, restoreCandidate)) {
          return folderError(
            'unsafe-path',
            'restoreDbPath and its sidecars cannot alias the project folder catalog or its sidecars.',
          );
        }
      }
      for (const folderPath of folderRoots) {
        if (isSameOrInsidePath(restoreCandidate, folderPath) || isSameOrInsidePath(folderPath, restoreCandidate)) {
          return folderError(
            'unsafe-path',
            'restoreDbPath and its sidecars cannot target or reside inside the migrated project folder.',
          );
        }
      }
      if (
        hasJoyprojOrProjectFolderAncestor(resolvedRestore.lexical) ||
        hasJoyprojOrProjectFolderAncestor(resolvedRestore.real)
      ) {
        return folderError(
          'unsafe-path',
          'restoreDbPath cannot target a path inside a JOY project folder.',
        );
      }
    }
  }

  return { ok: true, value: true };
}

interface RestoreTargetPreflight {
  readonly existedBefore: boolean;
  readonly alreadyRestored: boolean;
  readonly existingDev?: bigint;
  readonly existingIno?: bigint;
}

function collectProtectedFileIdentities(input: {
  readonly backupDir: string;
  readonly snapshotDbPath: string;
  readonly catalogPath?: string;
  readonly folderRoot?: string;
}): ReadonlyArray<{ readonly dev: bigint; readonly ino: bigint }> {
  const result: Array<{ readonly dev: bigint; readonly ino: bigint }> = [];
  const addFile = (filePath: string) => {
    const stat = lstatSync(filePath, { bigint: true, throwIfNoEntry: false });
    if (stat !== undefined && stat.isFile() && !stat.isSymbolicLink()) {
      result.push({ dev: stat.dev, ino: stat.ino });
    }
  };
  const walkTree = (dirPath: string) => {
    const dirStat = lstatSync(dirPath, { throwIfNoEntry: false });
    if (dirStat === undefined || dirStat.isSymbolicLink() || !dirStat.isDirectory()) return;
    for (const entry of readdirSync(dirPath, { withFileTypes: true })) {
      const fullPath = join(dirPath, entry.name);
      if (entry.isDirectory()) walkTree(fullPath);
      else if (entry.isFile()) addFile(fullPath);
    }
  };

  addFile(input.snapshotDbPath);
  walkTree(input.backupDir);
  if (input.catalogPath !== undefined) {
    for (const item of sqliteWithSidecars(input.catalogPath)) addFile(item);
  }
  if (input.folderRoot !== undefined) {
    walkTree(input.folderRoot);
  }
  return result;
}

function isProtectedJoySqliteDatabase(filePath: string): boolean {
  let db: DatabaseSync | undefined;
  try {
    const uri = `${pathToFileURL(filePath).href}?immutable=1`;
    db = new DatabaseSync(uri, { readOnly: true });
    const row = db
      .prepare(
        "SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name IN ('joy_folder_metadata', 'joy_folder_assets', 'project_folder_catalog') LIMIT 1",
      )
      .get();
    return row !== undefined;
  } catch {
    return false;
  } finally {
    try {
      db?.close();
    } catch {
      // Ignore close error.
    }
  }
}

function preflightRestoreTarget(input: {
  readonly restoreDbPath: string;
  readonly overwriteRestoreDb: boolean;
  readonly expectedSnapshotSha256: string;
  readonly snapshotDbPath: string;
  readonly backupDir: string;
  readonly catalogPath?: string;
  readonly folderRoot?: string;
  readonly explicitFolderRoot?: string;
  readonly projectId: string;
}): FolderResult<RestoreTargetPreflight> {
  const recovery = (action: string): FolderRecovery => ({
    path: input.restoreDbPath,
    projectId: input.projectId,
    operationId: 'legacy-migration-rollback',
    action,
  });

  const protectedIds = collectProtectedFileIdentities({
    backupDir: input.backupDir,
    snapshotDbPath: input.snapshotDbPath,
    ...(input.catalogPath === undefined ? {} : { catalogPath: input.catalogPath }),
    ...(input.folderRoot === undefined ? {} : { folderRoot: input.folderRoot }),
  });
  const matchesProtectedInode = (stat: BigIntStats): boolean =>
    protectedIds.some((id) => id.dev === stat.dev && id.ino === stat.ino);

  for (const suffix of SQLITE_SIDECAR_SUFFIXES) {
    const sidecarPath = `${input.restoreDbPath}${suffix}`;
    const sidecarStat = lstatSync(sidecarPath, { bigint: true, throwIfNoEntry: false });
    if (sidecarStat === undefined) continue;
    if (sidecarStat.isSymbolicLink() || !sidecarStat.isFile() || sidecarStat.nlink > 1n || matchesProtectedInode(sidecarStat)) {
      return folderError(
        'unsafe-path',
        `Restore destination sidecar "${sidecarPath}" is a symlink, hardlink, or non-regular file; rollback refused without modifying disk or catalog.`,
        recovery('Choose a fresh --restore-db path away from active or linked SQLite sidecars.'),
      );
    }
    return folderError(
      'busy',
      `Restore destination has existing SQLite sidecar "${sidecarPath}" (active or uncheckpointed state); rollback refused rather than deleting or overwriting live data.`,
      recovery('Choose a fresh --restore-db path instead of targeting a database with active or uncheckpointed sidecars.'),
    );
  }

  const existing = lstatSync(input.restoreDbPath, { bigint: true, throwIfNoEntry: false });
  if (existing === undefined) {
    return { ok: true, value: { existedBefore: false, alreadyRestored: false } };
  }
  if (existing.isSymbolicLink() || !existing.isFile()) {
    return folderError(
      'unsafe-path',
      `Restore destination "${input.restoreDbPath}" is not a regular file.`,
      recovery('Choose a fresh --restore-db regular file path.'),
    );
  }
  if (existing.nlink > 1n || matchesProtectedInode(existing)) {
    return folderError(
      'unsafe-path',
      `Restore destination "${input.restoreDbPath}" is a hardlink or aliases a protected file; rollback refused.`,
      recovery('Choose a fresh, unlinked --restore-db path.'),
    );
  }
  if (isProtectedJoySqliteDatabase(input.restoreDbPath)) {
    return folderError(
      'unsafe-path',
      `Restore destination "${input.restoreDbPath}" is a JOY project folder or catalog database; rollback refused.`,
      recovery('Choose a fresh --restore-db path that does not target a JOY folder or catalog database.'),
    );
  }

  if (!input.overwriteRestoreDb) {
    if (hashRegularFileReadOnly(input.restoreDbPath) === input.expectedSnapshotSha256) {
      return {
        ok: true,
        value: {
          existedBefore: true,
          alreadyRestored: true,
          existingDev: existing.dev,
          existingIno: existing.ino,
        },
      };
    }
    return folderError(
      'exists',
      `Restore destination "${input.restoreDbPath}" already exists; choose a fresh path or pass --replace only for a safe non-live destination.`,
      recovery('Specify a fresh --restore-db path (preferred) or --replace to restore the verified legacy SQLite snapshot.'),
    );
  }

  // Verify destination is writable / not exclusively locked before any mutations.
  const noFollow = (constants as { readonly O_NOFOLLOW?: number }).O_NOFOLLOW ?? 0;
  let fd: number | undefined;
  try {
    fd = openSync(input.restoreDbPath, constants.O_RDWR | noFollow);
  } catch (error) {
    return folderError(
      'busy',
      `Restore destination "${input.restoreDbPath}" cannot be safely replaced (${errorMessage(error)}); rollback refused.`,
      recovery('Close any process using the destination file or choose a fresh --restore-db path.'),
    );
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // Ignore close error.
      }
    }
  }

  return {
    ok: true,
    value: {
      existedBefore: true,
      alreadyRestored: false,
      existingDev: existing.dev,
      existingIno: existing.ino,
    },
  };
}

function verifyCatalogWritableBeforeMutation(catalogPath: string): FolderResult<true> {
  const resolved = resolveRealpathPreservingTail(catalogPath);
  if (resolved.hasSymlinkOrAlias) {
    return folderError('unsafe-path', `Catalog path "${catalogPath}" traverses a symbolic link or alias.`);
  }
  const stat = lstatSync(catalogPath, { bigint: true, throwIfNoEntry: false });
  if (stat === undefined || stat.isSymbolicLink() || !stat.isFile() || stat.nlink > 1n) {
    return folderError('unsafe-path', `Catalog path "${catalogPath}" is not a safe regular file.`);
  }
  const noFollow = (constants as { readonly O_NOFOLLOW?: number }).O_NOFOLLOW ?? 0;
  let fd: number | undefined;
  try {
    fd = openSync(catalogPath, constants.O_RDWR | noFollow);
  } catch (error) {
    return folderError('busy', `Catalog database "${catalogPath}" is not writable: ${errorMessage(error)}`);
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // Ignore close error.
      }
    }
  }
  return { ok: true, value: true };
}

function inspectCatalogForRollback(
  catalogPath: string | undefined,
  projectId: string,
  explicitFolderRoot: string | undefined,
): FolderResult<{
  readonly bound: boolean;
  readonly folderRoot?: string;
  readonly binding?: ProjectFolderBinding;
}> {
  if (catalogPath === undefined) {
    return { ok: true, value: { bound: false } };
  }
  let stat: Stats | undefined;
  try {
    stat = lstatSync(catalogPath, { throwIfNoEntry: false });
  } catch (error) {
    return folderError('io', `Cannot inspect catalog "${catalogPath}": ${errorMessage(error)}`);
  }
  if (stat === undefined) {
    return { ok: true, value: { bound: false } };
  }
  if (stat.isSymbolicLink() || !stat.isFile()) {
    return folderError('unsafe-path', `Catalog path "${catalogPath}" is not a regular file.`);
  }
  let catalog: SqliteProjectFolderCatalog | undefined;
  try {
    catalog = new SqliteProjectFolderCatalog(catalogPath, { readOnly: true });
    const disposition = catalog.projectDisposition(projectId);
    if (disposition.kind === 'pending') {
      return folderError(
        'recovery',
        `Catalog has an incomplete creation reservation for "${projectId}".`,
      );
    }
    if (disposition.kind === 'unbound') {
      return { ok: true, value: { bound: false } };
    }
    if (
      explicitFolderRoot !== undefined &&
      !samePath(disposition.record.root, explicitFolderRoot)
    ) {
      return folderError(
        'wrong-project',
        `Catalog binding for "${projectId}" points to "${disposition.record.root}", not "${explicitFolderRoot}".`,
      );
    }
    return {
      ok: true,
      value: {
        bound: true,
        folderRoot: disposition.record.root,
        ...(disposition.record.binding === undefined ? {} : { binding: disposition.record.binding }),
      },
    };
  } catch (error) {
    return folderError('damaged', `Cannot inspect catalog "${catalogPath}": ${errorMessage(error)}`);
  } finally {
    try {
      catalog?.close();
    } catch {
      // Ignore close error.
    }
  }
}

async function verifyMigratedFolderForRollback(input: {
  readonly folderRoot: string;
  readonly projectId: string;
  readonly expectedBinding?: ProjectFolderBinding;
  readonly expectedBackupManifestSha256: string;
  readonly expectedSnapshotSha256: string;
  readonly expectedSourceFormat: LegacyProjectSourceFormat;
  readonly expectedBundle: ProjectDocumentBundle;
  readonly expectedLegacyProjectDocument?: ExtractedLegacyProject['legacyProjectDocument'];
  readonly expectedMediaBindings: readonly ExpectedMediaBinding[];
}): Promise<FolderResult<true>> {
  const editRecovery = (detail: string): FolderRecovery => ({
    path: input.folderRoot,
    projectId: input.projectId,
    operationId: 'legacy-migration-rollback',
    action: `${detail} Export or preserve the edited project folder instead of rolling back without preserving edits.`,
  });

  const inspected = await inspectProjectFolder(input.folderRoot);
  if (!inspected.ok) return inspected;
  if (inspected.value.projectId !== input.projectId) {
    return folderError(
      'wrong-project',
      `Folder "${input.folderRoot}" belongs to "${inspected.value.projectId}", not "${input.projectId}".`,
    );
  }

  const reopened = await openProjectFolder(
    input.folderRoot,
    input.projectId,
    'read-only',
    undefined,
    input.expectedBinding,
  );
  if (!reopened.ok) return reopened;

  let scratchDir: string | undefined;
  try {
    const provenanceCheck = await withProjectFolderOperation(
      reopened.value,
      input.projectId,
      false,
      (db) => {
        const tableExists = (name: string): boolean =>
          db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = ?").get(name) !== undefined;
        const tableCount = (name: string): number =>
          (db.prepare(`SELECT COUNT(*) AS count FROM "${name}"`).get() as { readonly count: number }).count;

        if (!tableExists('joy_folder_migration')) {
          return folderError(
            'wrong-project',
            `Folder "${input.folderRoot}" does not carry migration provenance metadata.`,
          );
        }
        if (tableCount('joy_folder_migration') !== 1) {
          return folderError(
            'changed',
            `Folder "${input.folderRoot}" has unexpected migration provenance rows; rollback refused.`,
            editRecovery('Migration provenance changed after migration.'),
          );
        }
        const row = db
          .prepare(
            'SELECT project_id, source_format, source_sha256, backup_manifest_sha256, snapshot_sha256 FROM joy_folder_migration WHERE project_id = ?',
          )
          .get(input.projectId) as
          | {
              readonly project_id: string;
              readonly source_format: string;
              readonly source_sha256: string;
              readonly backup_manifest_sha256: string;
              readonly snapshot_sha256: string;
            }
          | undefined;
        if (row === undefined) {
          return folderError(
            'wrong-project',
            `Folder "${input.folderRoot}" has no migration provenance row for "${input.projectId}".`,
          );
        }
        if (
          row.backup_manifest_sha256 !== input.expectedBackupManifestSha256 ||
          row.snapshot_sha256 !== input.expectedSnapshotSha256 ||
          row.source_format !== input.expectedSourceFormat ||
          !SHA256_RE.test(row.source_sha256)
        ) {
          return folderError(
            'changed',
            'Backup manifest, source format, or snapshot digest does not match this migrated project folder.',
          );
        }

        const expectedMigrationDigest = createHash('sha256')
          .update(
            JSON.stringify({
              version: 1,
              projectId: input.projectId,
              sourceFormat: row.source_format,
              sourceSha256: row.source_sha256,
              backupManifestSha256: input.expectedBackupManifestSha256,
              snapshotSha256: input.expectedSnapshotSha256,
            }),
            'utf8',
          )
          .digest('hex');
        const expectedRequestKeyDigest = createHash('sha256')
          .update(`legacy-migration-${expectedMigrationDigest}`, 'utf8')
          .digest('hex');
        const expectedPolicyHash = createHash('sha256').update(MIGRATION_POLICY_DIGEST, 'utf8').digest('hex');
        const expectedOperationHash = createHash('sha256').update(expectedMigrationDigest, 'utf8').digest('hex');

        if (!tableExists('project_head_receipts') || !tableExists('project_heads')) {
          return folderError(
            'damaged',
            `Folder "${input.folderRoot}" is missing project head or receipt tables.`,
          );
        }
        if (tableCount('project_head_receipts') !== 1) {
          return folderError(
            'changed',
            `Folder "${input.folderRoot}" has post-migration operations recorded; rollback refused without unregistering or discarding edits.`,
            editRecovery('Additional post-migration receipts were found in the project folder.'),
          );
        }
        const receiptRow = db
          .prepare(
            `SELECT project_id, request_key_digest, base_revision, input_digest, policy_digest_hash, operation_digest_hash, resulting_revision
             FROM project_head_receipts WHERE project_id = ? AND request_key_digest = ?`,
          )
          .get(input.projectId, expectedRequestKeyDigest) as
          | {
              readonly project_id: string;
              readonly request_key_digest: string;
              readonly base_revision: string | null;
              readonly input_digest: string;
              readonly policy_digest_hash: string;
              readonly operation_digest_hash: string;
              readonly resulting_revision: string;
            }
          | undefined;
        if (
          receiptRow === undefined ||
          receiptRow.base_revision !== null ||
          receiptRow.policy_digest_hash !== expectedPolicyHash ||
          receiptRow.operation_digest_hash !== expectedOperationHash
        ) {
          return folderError(
            'changed',
            `Folder "${input.folderRoot}" migration receipt was modified or replaced after migration; rollback refused.`,
            editRecovery('The initial migration receipt no longer matches.'),
          );
        }
        if (input.expectedSourceFormat !== 'snapshots') {
          const expectedBundleDigest = createHash('sha256')
            .update(JSON.stringify(input.expectedBundle), 'utf8')
            .digest('hex');
          if (receiptRow.input_digest !== expectedBundleDigest) {
            return folderError(
              'changed',
              `Folder "${input.folderRoot}" project payload no longer matches the T1 backup snapshot; rollback refused.`,
              editRecovery('Project contents differ from the pre-migration backup snapshot.'),
            );
          }
        }

        if (tableCount('project_heads') !== 1) {
          return folderError(
            'changed',
            `Folder "${input.folderRoot}" has modified project head rows; rollback refused without unregistering or discarding edits.`,
            editRecovery('Unexpected project head rows were found in the folder database.'),
          );
        }
        const headRow = db
          .prepare('SELECT revision, bundle_json FROM project_heads WHERE project_id = ?')
          .get(input.projectId) as { readonly revision: string; readonly bundle_json: string } | undefined;
        const savedHead = readSavedProjectHeadFromDatabase(db, input.projectId);
        if (
          headRow === undefined ||
          savedHead === undefined ||
          headRow.revision !== receiptRow.resulting_revision ||
          savedHead.revision !== receiptRow.resulting_revision
        ) {
          return folderError(
            'changed',
            `Folder "${input.folderRoot}" has post-migration edits (head revision changed); rollback refused without unregistering or discarding edits.`,
            editRecovery('The migrated project folder head revision advanced after migration.'),
          );
        }
        const actualBundleDigest = createHash('sha256').update(headRow.bundle_json, 'utf8').digest('hex');
        if (actualBundleDigest !== receiptRow.input_digest) {
          return folderError(
            'changed',
            `Folder "${input.folderRoot}" has post-migration edits (project head payload modified); rollback refused without unregistering or discarding edits.`,
            editRecovery('The migrated project folder payload was modified after migration.'),
          );
        }

        for (const nonEmptyTable of [
          'project_head_retired_requests',
          'project_head_tombstones',
          'project_head_undo',
          'project_lifecycle_v1',
        ] as const) {
          if (tableExists(nonEmptyTable) && tableCount(nonEmptyTable) > 0) {
            return folderError(
              'changed',
              `Folder "${input.folderRoot}" has post-migration ${nonEmptyTable} state; rollback refused without unregistering or discarding edits.`,
              editRecovery(`Post-migration state was recorded in ${nonEmptyTable}.`),
            );
          }
        }

        const sessionTables = db
          .prepare("SELECT name FROM sqlite_schema WHERE type = 'table' AND name LIKE 'joy_code_session_%'")
          .all() as Array<{ readonly name: string }>;
        for (const sessionTable of sessionTables) {
          if (tableCount(sessionTable.name) > 0) {
            return folderError(
              'changed',
              `Folder "${input.folderRoot}" has post-migration session edits (${sessionTable.name}); rollback refused without unregistering or discarding edits.`,
              editRecovery(`Post-migration session records exist in ${sessionTable.name}.`),
            );
          }
        }

        if (tableExists('project_documents')) {
          if (input.expectedLegacyProjectDocument === undefined) {
            if (tableCount('project_documents') > 0) {
              return folderError(
                'changed',
                `Folder "${input.folderRoot}" has unexpected project_documents edits; rollback refused.`,
                editRecovery('Unexpected project_documents rows were added after migration.'),
              );
            }
          } else {
            if (tableCount('project_documents') !== 1) {
              return folderError(
                'changed',
                `Folder "${input.folderRoot}" project_documents row count changed after migration; rollback refused.`,
                editRecovery('project_documents rows changed after migration.'),
              );
            }
            const docRow = db
              .prepare(
                'SELECT revision_id, document_json, look_instances_json FROM project_documents WHERE project_id = ?',
              )
              .get(input.projectId) as
              | {
                  readonly revision_id: string;
                  readonly document_json: string;
                  readonly look_instances_json: string | null;
                }
              | undefined;
            if (
              docRow === undefined ||
              docRow.revision_id !== input.expectedLegacyProjectDocument.revisionId ||
              docRow.document_json !== input.expectedLegacyProjectDocument.documentJson ||
              docRow.look_instances_json !== input.expectedLegacyProjectDocument.lookInstancesJson
            ) {
              return folderError(
                'changed',
                `Folder "${input.folderRoot}" project_documents payload was edited after migration; rollback refused.`,
                editRecovery('project_documents payload changed after migration.'),
              );
            }
          }
        } else if (input.expectedLegacyProjectDocument !== undefined) {
          return folderError(
            'changed',
            `Folder "${input.folderRoot}" is missing migrated project_documents row; rollback refused.`,
            editRecovery('project_documents row is missing.'),
          );
        }

        if (!tableExists('joy_folder_assets')) {
          return folderError('damaged', `Folder "${input.folderRoot}" is missing joy_folder_assets table.`);
        }
        const folderAssets = db
          .prepare('SELECT asset_id, kind, sha256, bytes, relative_path FROM joy_folder_assets ORDER BY asset_id')
          .all() as Array<{
          readonly asset_id: string;
          readonly kind: string;
          readonly sha256: string;
          readonly bytes: number;
          readonly relative_path: string;
        }>;
        if (folderAssets.length !== input.expectedMediaBindings.length) {
          return folderError(
            'changed',
            `Folder "${input.folderRoot}" media assets changed after migration; rollback refused without unregistering or discarding edits.`,
            editRecovery('Media assets were added or removed in the migrated folder.'),
          );
        }
        const expectedFileNames = new Set<string>();
        for (let i = 0; i < folderAssets.length; i += 1) {
          const actual = folderAssets[i]!;
          const expected = input.expectedMediaBindings[i]!;
          if (
            actual.asset_id !== expected.assetId ||
            actual.kind !== expected.kind ||
            (expected.expectedSha256 !== undefined && actual.sha256 !== expected.expectedSha256) ||
            (expected.expectedBytes !== undefined && actual.bytes !== expected.expectedBytes) ||
            !SHA256_RE.test(actual.sha256) ||
            actual.relative_path !== `assets/${actual.sha256}.bin`
          ) {
            return folderError(
              'changed',
              `Folder "${input.folderRoot}" media asset "${actual.asset_id}" differs from the pre-migration snapshot; rollback refused.`,
              editRecovery(`Media asset "${actual.asset_id}" changed after migration.`),
            );
          }
          expectedFileNames.add(`${actual.sha256}.bin`);
        }

        const assetsEntries = readdirSync(join(input.folderRoot, 'assets'));
        for (const entryName of assetsEntries) {
          if (entryName !== '.anchor.sqlite' && !expectedFileNames.has(entryName)) {
            return folderError(
              'changed',
              `Folder "${input.folderRoot}" contains unexpected asset file "${entryName}" added after migration; rollback refused.`,
              editRecovery(`Unexpected asset file "${entryName}" exists in the migrated folder.`),
            );
          }
        }

        return { ok: true as const, value: true as const };
      },
    );
    if (!provenanceCheck.ok) return provenanceCheck;
    if (!provenanceCheck.value.ok) return provenanceCheck.value;

    if (input.expectedMediaBindings.length > 0) {
      scratchDir = mkdtempSync(join(tmpdir(), 'joy-rollback-verify-'));
      for (const media of input.expectedMediaBindings) {
        const materialized = await materializeProjectFolderAsset(
          reopened.value,
          {
            id: media.assetId,
            kind: media.kind,
            ...(media.expectedSha256 === undefined ? {} : { sha256: media.expectedSha256 }),
            ...(media.expectedBytes === undefined ? {} : { bytes: media.expectedBytes }),
          },
          scratchDir,
        );
        if (!materialized.ok) return materialized;
        await materialized.value.dispose();
      }
    }
    return { ok: true, value: true };
  } finally {
    if (scratchDir !== undefined) {
      try {
        rmSync(scratchDir, { recursive: true, force: true });
      } catch {
        // Best-effort temp scratch cleanup.
      }
    }
    try {
      await reopened.value.close();
    } catch {
      // Preserve prior verification result.
    }
  }
}

function restoreSnapshotDatabaseAtomically(input: {
  readonly snapshotDbPath: string;
  readonly expectedSnapshotSha256: string;
  readonly restoreDbPath: string;
  readonly overwriteRestoreDb: boolean;
  readonly preflight: RestoreTargetPreflight;
  readonly projectId: string;
}): FolderResult<true> {
  const parentDir = dirname(input.restoreDbPath);
  mkdirSync(parentDir, { recursive: true });
  const parentCheck = resolveRealpathPreservingTail(parentDir);
  if (parentCheck.hasSymlinkOrAlias) {
    return folderError(
      'unsafe-path',
      `Restore parent directory "${parentDir}" traverses a symbolic link or path alias.`,
    );
  }
  const stageDir = mkdtempSync(join(parentDir, '.joy-rollback-stage-'));
  const stagedPath = join(stageDir, 'restored.sqlite');
  try {
    const noFollow = (constants as { readonly O_NOFOLLOW?: number }).O_NOFOLLOW ?? 0;
    const inFd = openSync(input.snapshotDbPath, constants.O_RDONLY | noFollow);
    const outFd = openSync(stagedPath, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600);
    try {
      const hash = createHash('sha256');
      const chunk = Buffer.allocUnsafe(64 * 1024);
      const stats = fstatSync(inFd);
      let offset = 0;
      while (offset < stats.size) {
        const bytesRead = readSync(
          inFd,
          chunk,
          0,
          Math.min(chunk.byteLength, stats.size - offset),
          offset,
        );
        if (bytesRead === 0) {
          return folderError('io', 'Unexpected EOF while copying verified backup snapshot.');
        }
        const slice = chunk.subarray(0, bytesRead);
        hash.update(slice);
        let written = 0;
        while (written < bytesRead) {
          const count = writeSync(outFd, slice, written, bytesRead - written);
          if (count === 0) return folderError('io', 'Short write while staging restored database.');
          written += count;
        }
        offset += bytesRead;
      }
      if (hash.digest('hex') !== input.expectedSnapshotSha256) {
        return folderError('changed', 'Verified backup snapshot digest changed during restore.');
      }
      fsyncSync(outFd);
    } finally {
      try {
        closeSync(outFd);
      } catch {
        // Ignore close error.
      }
      try {
        closeSync(inFd);
      } catch {
        // Ignore close error.
      }
    }

    for (const suffix of SQLITE_SIDECAR_SUFFIXES) {
      const sidecar = `${input.restoreDbPath}${suffix}`;
      if (lstatSync(sidecar, { throwIfNoEntry: false }) !== undefined) {
        return folderError(
          'busy',
          `Restore destination sidecar "${sidecar}" appeared before commit; rollback refused without overwriting or deleting live data.`,
        );
      }
    }

    if (!input.overwriteRestoreDb) {
      try {
        linkSync(stagedPath, input.restoreDbPath);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
          return folderError(
            'exists',
            `Restore destination "${input.restoreDbPath}" appeared concurrently; choose a fresh path.`,
          );
        }
        throw error;
      }
      try {
        unlinkSync(stagedPath);
      } catch {
        // Stage cleanup in finally will remove the remaining entry if needed.
      }
    } else {
      const current = lstatSync(input.restoreDbPath, { bigint: true, throwIfNoEntry: false });
      if (input.preflight.existedBefore) {
        if (
          current === undefined ||
          current.isSymbolicLink() ||
          !current.isFile() ||
          current.nlink > 1n ||
          current.dev !== input.preflight.existingDev ||
          current.ino !== input.preflight.existingIno
        ) {
          return folderError(
            'changed',
            `Restore destination "${input.restoreDbPath}" changed or became unsafe before commit; rollback refused.`,
          );
        }
      } else if (current !== undefined) {
        return folderError(
          'exists',
          `Restore destination "${input.restoreDbPath}" appeared concurrently before commit; rollback refused.`,
        );
      }
      renameSync(stagedPath, input.restoreDbPath);
    }

    const finalStat = lstatSync(input.restoreDbPath, { bigint: true, throwIfNoEntry: false });
    if (
      finalStat === undefined ||
      finalStat.isSymbolicLink() ||
      !finalStat.isFile() ||
      finalStat.nlink !== 1n
    ) {
      return folderError('unsafe-path', 'Restored database destination failed final link/type verification.');
    }
    if (hashRegularFileReadOnly(input.restoreDbPath) !== input.expectedSnapshotSha256) {
      return folderError('changed', 'Restored database digest verification failed after commit.');
    }
    return { ok: true, value: true };
  } catch (error) {
    return folderError('io', `Failed to restore legacy database: ${errorMessage(error)}`);
  } finally {
    try {
      rmSync(stageDir, { recursive: true, force: true });
    } catch {
      // Best-effort stage cleanup.
    }
  }
}

function unregisterMigratedFolderFromCatalog(
  catalogPath: string,
  projectId: string,
  expectedRoot: string | undefined,
): FolderResult<{ readonly unregistered: boolean; readonly root?: string }> {
  const catalog = new SqliteProjectFolderCatalog(catalogPath);
  try {
    const result = catalog.unregister(projectId, expectedRoot);
    if (result.kind === 'conflict') {
      return folderError(
        'changed',
        `Catalog pointer for "${projectId}" changed to "${result.existingRoot}" before rollback completed.`,
      );
    }
    if (catalog.get(projectId) !== undefined) {
      return folderError('io', `Catalog entry for "${projectId}" remained bound after unregister.`);
    }
    return {
      ok: true,
      value: {
        unregistered: result.kind === 'unregistered',
        ...(result.kind === 'unregistered' ? { root: result.root } : {}),
      },
    };
  } catch (error) {
    return folderError('io', `Failed to unregister folder catalog pointer: ${errorMessage(error)}`);
  } finally {
    catalog.close();
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
