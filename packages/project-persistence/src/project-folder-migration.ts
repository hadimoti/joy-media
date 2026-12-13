import { isDeepStrictEqual } from 'node:util';
import {
  ensureSessionMigrationTables,
  readMigrationSessions,
  SESSION_MIGRATION_TABLES,
} from './joy-code-session-store.js';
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
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  accessSync,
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
  rmSync,
  unlinkSync,
  writeSync,
  type BigIntStats,
  type Stats,
} from 'node:fs';
import { tmpdir } from 'node:os';
import {
  basename,
  dirname,
  isAbsolute,
  join,
  normalize,
  parse,
  relative,
  resolve,
} from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { applyTransaction, type CommandTransaction } from '@joy-media/commands';
import { verifyCanonicalProjectIdPositions } from './project-bundle-identity.js';
import {
  CLASSIC_CAPTION_ASSET_ID,
  emptyLookInstancesDocument,
  isTimelineTrackLabelColor,
  isUnresolvedImportAssetId,
  NON_FILE_ASSET_KINDS,
  rational,
  validateJoyProjectV1,
  validateLookInstancesDocument,
  validateSpikeProject,
  type AssetRecordV1,
  type Clip,
  type Composition,
  type JoyProjectV1,
  type SpikeProject,
  type TimeRemapV2,
  type TimelineTrackLabelColor,
  type Track,
} from '@joy-media/project-schema';
import {
  installLegacyProjectSourceFence,
  LegacyMigrationFenceError,
  readLegacyProjectFenceMetadata,
  updateLegacyProjectFenceState,
  verifyLegacyProjectFenceIntegrity,
  type LegacyProjectFenceMetadata,
} from './legacy-migration-fence.js';
import {
  SqliteProjectFolderCatalog,
  type ProjectFolderMigrationIntent,
} from './project-folder-catalog.js';
import { hasLegacyProjectIdentity } from './project-folder-admission.js';
import {
  folderError,
  MAX_FOLDER_ORIGINAL_BYTES,
  type FolderErrorCode,
  type FolderRecovery,
  type FolderResult,
  type ProjectFolderHandle,
} from './project-folder-contract.js';
import {
  importProjectFolderAsset,
  materializeProjectFolderAsset,
} from './project-folder-resolver.js';
import { legacyPersistenceChecksum } from './persistence.js';
import {
  captureProjectFolderBinding,
  createProjectFolder,
  inspectProjectFolder,
  openProjectFolder,
  projectFolderName,
  resumeProjectFolder,
  resumeUnboundMigrationFolder,
  sameProjectFolderBinding,
  withProjectFolderOperation,
  type ProjectFolderBinding,
} from './project-folder-store.js';
import {
  assertValidProjectHeadCommitRequest,
  InvalidProjectHeadInputError,
  MAX_PROJECT_HEAD_RESPONSE_BYTES,
  readProjectHeadRequestFromDatabase,
  readSavedProjectHeadFromDatabase,
  SqliteProjectHeadStore,
  type ProjectHeadCommitRequest,
} from './project-head-store.js';
import type { ProjectDocumentBundle } from './project-package.js';
import {
  createPreMigrationSqliteBackup,
  SqliteBackupError,
  syncVerifiedPreMigrationBackupForFence,
  verifyPreMigrationSqliteBackup,
  type VerifiedPreMigrationSqliteBackup,
} from './sqlite-backup.js';

const PROJECT_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,255}$/u;
const SHA256_RE = /^[a-f0-9]{64}$/u;
const LEGACY_CHECKSUM_RE = /^[a-f0-9]{8}$/u;
const MAX_LEGACY_SNAPSHOT_BYTES = MAX_PROJECT_HEAD_RESPONSE_BYTES;
const MAX_LEGACY_REPLAY_BYTES = MAX_PROJECT_HEAD_RESPONSE_BYTES;
const MAX_LEGACY_REPLAY_TRANSACTIONS = 10_000;
const VALID_MEDIA_MIME_RE = /^(audio|video|image)\/[a-z0-9.+-]+$/u;
const MIGRATION_POLICY_DIGEST = 'legacy-project-folder-migration-v1' as const;
const SQLITE_SIDECAR_SUFFIXES = ['-wal', '-shm', '-journal'] as const;

export type LegacyProjectSourceFormat = 'project_heads' | 'project_documents' | 'snapshots';

export type ProjectMigrationErrorCode =
  FolderErrorCode | 'backup-failed' | 'catalog-conflict' | 'writer-exclusion-unavailable';

export interface PreservedMigrationGenerations {
  readonly reason: string;
  readonly legacyDbPath?: string;
  readonly legacyBackupDir?: string;
  readonly folderRoot?: string;
  readonly postFenceDigest?: string;
}

export interface MigrateLegacyProjectOptions {
  readonly sourceDbPath: string;
  readonly projectId: string;
  readonly backupDir: string;
  readonly projectsRoot: string;
  readonly catalogPath: string;
  readonly overwriteBackup?: boolean;
  readonly busyTimeoutMs?: number;
  /** Optional alternate legacy SQLite DB paths to scan for non-cooperating divergent edits. */
  readonly alternateSourceDbPaths?: readonly string[];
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
  readonly resumed?: boolean;
  readonly postFenceDigest?: string;
  readonly fencedAt?: string;
}

export type MigrateLegacyProjectResult = (
  | { readonly ok: true; readonly value: MigratedFolderProject }
  | {
      readonly ok: false;
      readonly code: ProjectMigrationErrorCode;
      readonly message: string;
      readonly recovery?: FolderRecovery;
      readonly preservedGenerations?: PreservedMigrationGenerations;
      readonly backup?: {
        readonly backupDir: string;
        readonly manifestPath: string;
        readonly manifestSha256: string;
      };
    }
) & { readonly cleanupWarning?: true };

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
  readonly localAssetIds: readonly string[];
  readonly legacyProjectDocument?: {
    readonly revisionId: string;
    readonly documentJson: string;
    readonly lookInstancesJson: string | null;
  };
}

/**
 * Migrate one legacy v1.1.2 single-file SQLite project into a v1.1.4 `.joyproj` folder.
 *
 * Enforces the 3-part owner-settled protocol:
 * 1. OS-enforced active legacy writer exclusion before mutating state.
 * 2. Verified & synced T1 SQLite/WAL backup FIRST, then durable post-backup legacy SQLite fence.
 * 3. Mandatory detect-refuse-preserve for non-cooperating divergence + catalog cutover LAST
 *    with single-resume crash recovery (JOY-15) and full schema-owned ID parity (V12-32).
 */
export async function migrateLegacyProjectToFolder(
  options: MigrateLegacyProjectOptions,
): Promise<MigrateLegacyProjectResult> {
  const inputCheck = validateMigrationOptions(options);
  if (!inputCheck.ok) return inputCheck;
  const { sourceDbPath, backupDir, projectsRoot, catalogPath, projectId } = inputCheck.value;
  const lockBusyTimeoutMs = options.busyTimeoutMs ?? 0;

  const catalogPreflight = preflightCatalogForMigration(
    catalogPath,
    sourceDbPath,
    backupDir,
    projectId,
  );
  if (!catalogPreflight.ok) return catalogPreflight;
  const resumingBackup = catalogPreflight.value.resumingBackup;

  const lockCheck = verifySourceNotActivelyLocked(sourceDbPath, lockBusyTimeoutMs);
  if (!lockCheck.ok) return lockCheck;

  const projectsRootCheck = resolveRealpathPreservingTail(projectsRoot);
  if (projectsRootCheck.hasSymlinkOrAlias) {
    return folderError(
      'unsafe-path',
      `projectsRoot "${projectsRoot}" traverses a symbolic link or path alias.`,
    );
  }

  let verifiedBackup: VerifiedPreMigrationSqliteBackup;
  let backupMeta: {
    readonly backupDir: string;
    readonly manifestPath: string;
    readonly manifestSha256: string;
    readonly snapshotDbPath: string;
    readonly snapshotSha256: string;
    readonly sourceFileName: string;
  };

  try {
    if (resumingBackup !== undefined) {
      syncVerifiedPreMigrationBackupForFence(resumingBackup);
      verifiedBackup = resumingBackup;
    } else {
      const createdBackup = await createPreMigrationSqliteBackup({
        sourceDbPath,
        backupDir,
        ...(options.overwriteBackup === undefined ? {} : { overwrite: options.overwriteBackup }),
        ...(options.busyTimeoutMs === undefined ? {} : { busyTimeoutMs: options.busyTimeoutMs }),
      });
      verifiedBackup = verifyPreMigrationSqliteBackup(createdBackup.backupDir, {
        expectedManifestSha256: createdBackup.manifestSha256,
      });
      syncVerifiedPreMigrationBackupForFence(verifiedBackup);
    }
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

  let currentSourceSha256: string;
  try {
    currentSourceSha256 = hashRegularFileReadOnly(sourceDbPath);
  } catch (error) {
    return withBackupDiagnostics({
      ok: false,
      code: 'io',
      message: `Failed to read legacy source digest: ${errorMessage(error)}`,
    });
  }

  const existingFenceMeta = readLegacyProjectFenceMetadata(sourceDbPath, projectId);
  const preFenceSourceSha256 =
    existingFenceMeta !== undefined &&
    existingFenceMeta.backupManifestSha256 === resolvedBackupMeta.manifestSha256
      ? existingFenceMeta.preFenceSourceSha256
      : currentSourceSha256;

  const extracted = extractLegacyProjectFromVerifiedSnapshot(
    resolvedBackupMeta.snapshotDbPath,
    sourceDbPath,
    projectId,
    options.mediaSourcePaths,
  );
  if (!extracted.ok) return withBackupDiagnostics(extracted);

  let sessionBaseline: SessionBaseline;
  try {
    sessionBaseline = readSessionBaseline(resolvedBackupMeta.snapshotDbPath, projectId);
  } catch {
    return withBackupDiagnostics({
      ok: false,
      code: 'damaged',
      message:
        'Joy Code sessions could not be verified. Preserve the legacy source and backup for recovery.',
    });
  }

  const idParity = verifyCanonicalProjectIdPositions(extracted.value.bundle, projectId);
  if (!idParity.ok) return withBackupDiagnostics(idParity);

  const migrationDigest = createHash('sha256')
    .update(
      JSON.stringify({
        version: 1,
        projectId,
        sourceFormat: extracted.value.sourceFormat,
        sourceSha256: preFenceSourceSha256,
        backupManifestSha256: resolvedBackupMeta.manifestSha256,
        snapshotSha256: resolvedBackupMeta.snapshotSha256,
      }),
      'utf8',
    )
    .digest('hex');

  const ownerToken = createHash('sha256')
    .update(
      JSON.stringify({
        version: 1,
        role: 'legacy-migration-owner',
        projectId,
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

  const alternateDrift = checkAlternateLegacySources(
    options.alternateSourceDbPaths,
    sourceDbPath,
    projectId,
    resolvedBackupMeta.manifestSha256,
  );
  if (!alternateDrift.ok) {
    return withBackupDiagnostics({
      ok: false,
      code: alternateDrift.code,
      message: alternateDrift.message,
      preservedGenerations: {
        reason: alternateDrift.message,
        legacyDbPath: sourceDbPath,
        legacyBackupDir: resolvedBackupMeta.backupDir,
      },
      recovery: {
        path: resolvedBackupMeta.backupDir,
        projectId,
        operationId: migrationDigest,
        action:
          'Divergent alternate legacy database detected before fencing; reconcile edits and preserve both backup and alternate legacy state.',
      },
    });
  }

  const expectedFolderRoot = join(
    projectsRoot,
    projectFolderName(extracted.value.title, projectId),
  );
  let sourceRealPath: string;
  try {
    sourceRealPath = normalizePathKey(realpathSync.native(sourceDbPath));
  } catch (error) {
    return withBackupDiagnostics({
      ok: false,
      code: 'unsafe-path',
      message: `Cannot resolve canonical legacy source path: ${errorMessage(error)}`,
    });
  }

  try {
    mkdirSync(dirname(catalogPath), { recursive: true });
    mkdirSync(projectsRoot, { recursive: true });
  } catch (error) {
    return withBackupDiagnostics({
      ok: false,
      code: 'io',
      message: `Cannot create migration destination directories: ${errorMessage(error)}`,
    });
  }

  const intent: ProjectFolderMigrationIntent = {
    projectId,
    operationId: migrationDigest,
    ownerToken,
    sourceIdentity: sourceRealPath,
    backupDigest: resolvedBackupMeta.manifestSha256,
    root: expectedFolderRoot,
  };

  let intentPhase: 'prepared' | 'fenced' | 'bound';
  let existingBoundBinding: ProjectFolderBinding | undefined;
  const catalog = new SqliteProjectFolderCatalog(catalogPath);
  try {
    const reserved = catalog.reserveMigration(intent);
    if (reserved === 'conflict') {
      return withBackupDiagnostics({
        ok: false,
        code: 'catalog-conflict',
        message: `Catalog already holds a conflicting migration or project entry for "${projectId}".`,
      });
    }
    const inspectedIntent = catalog.inspectMigration(intent);
    if (inspectedIntent.kind === 'published') {
      return withBackupDiagnostics({
        ok: false,
        code: 'exists',
        message: `Project "${projectId}" is already published in the catalog at "${expectedFolderRoot}".`,
      });
    }
    if (inspectedIntent.kind === 'bound') {
      intentPhase = 'bound';
      existingBoundBinding = inspectedIntent.binding;
    } else if (inspectedIntent.kind === 'fenced') {
      intentPhase = 'fenced';
    } else if (inspectedIntent.kind === 'prepared') {
      intentPhase = 'prepared';
    } else {
      return withBackupDiagnostics({
        ok: false,
        code: 'recovery',
        message: `Catalog migration intent for "${projectId}" is in a recovery or conflicting state.`,
      });
    }
  } finally {
    catalog.close();
  }

  const fencedAssetIds = [...extracted.value.localAssetIds].sort();
  const fenceInstall = installDurableLegacySourceFence({
    sourceDbPath,
    projectId,
    ownerToken,
    backupDir: resolvedBackupMeta.backupDir,
    expectedManifestSha256: resolvedBackupMeta.manifestSha256,
    sourceFormat: extracted.value.sourceFormat,
    preFenceSourceSha256,
    assetIds: fencedAssetIds,
    busyTimeoutMs: lockBusyTimeoutMs,
  });
  if (!fenceInstall.ok) {
    return withBackupDiagnostics({
      ok: false,
      code: fenceInstall.code,
      message: fenceInstall.message,
      ...(fenceInstall.code === 'changed'
        ? {
            preservedGenerations: {
              reason: fenceInstall.message,
              legacyDbPath: sourceDbPath,
              legacyBackupDir: resolvedBackupMeta.backupDir,
            },
            recovery: {
              path: sourceDbPath,
              projectId,
              operationId: migrationDigest,
              action:
                'Legacy source diverged from verified backup before fencing; inspect and preserve both legacy database and verified backup.',
            },
          }
        : {}),
    });
  }
  const fenceMeta: LegacyProjectFenceMetadata = fenceInstall.value.metadata;
  const resumed = resumingBackup !== undefined || fenceInstall.value.replayed;

  if (intentPhase === 'prepared') {
    const advanceCatalog = new SqliteProjectFolderCatalog(catalogPath);
    try {
      if (!advanceCatalog.advanceMigration(intent, 'fenced')) {
        return withBackupDiagnostics({
          ok: false,
          code: 'recovery',
          message: `Failed to advance catalog migration intent to fenced phase for "${projectId}".`,
        });
      }
      intentPhase = 'fenced';
    } finally {
      advanceCatalog.close();
    }
  }

  const creation = {
    token: ownerToken,
    operationDigest: migrationDigest,
    stagedMarker: true,
  };

  let handle: ProjectFolderHandle | undefined;
  let folderRoot = expectedFolderRoot;
  let folderWasResumed = false;
  if (
    intentPhase === 'bound' &&
    existingBoundBinding !== undefined &&
    existsSync(expectedFolderRoot)
  ) {
    const reopenedBound = await resumeProjectFolder(
      expectedFolderRoot,
      projectId,
      creation,
      existingBoundBinding,
    );
    if (!reopenedBound.ok) return withBackupDiagnostics(reopenedBound);
    handle = reopenedBound.value;
    folderRoot = handle.root;
    folderWasResumed = true;
  } else if (existsSync(expectedFolderRoot)) {
    const unbound = await resumeUnboundMigrationFolder(
      expectedFolderRoot,
      projectId,
      creation,
      () => {},
    );
    if (!unbound.ok) return withBackupDiagnostics(unbound);
    handle = unbound.value;
    folderRoot = handle.root;
    folderWasResumed = true;
  } else {
    const createdFolder = await createProjectFolder(
      projectsRoot,
      extracted.value.title,
      projectId,
      creation,
    );
    if (!createdFolder.ok) return withBackupDiagnostics(createdFolder);
    handle = createdFolder.value;
    folderRoot = handle.root;
  }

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

    const existingHeadResult = await withProjectFolderOperation(
      handle,
      projectId,
      false,
      (database) => readSavedProjectHeadFromDatabase(database, projectId),
    );
    if (!existingHeadResult.ok) return withBackupDiagnostics(existingHeadResult);

    if (options.beforeHeadCommit !== undefined && existingHeadResult.value === undefined) {
      await options.beforeHeadCommit({ projectId, folderRoot });
    }

    const committed = await withProjectFolderOperation(handle, projectId, true, (database) => {
      const headStore = new SqliteProjectHeadStore({ database });
      try {
        stageMigrationSessions(database, projectId, sessionBaseline, intentPhase === 'bound');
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
              `INSERT OR IGNORE INTO project_documents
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
            `INSERT OR IGNORE INTO joy_folder_migration
               (project_id, source_format, source_file_name, source_sha256, backup_manifest_sha256, snapshot_sha256, migrated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            projectId,
            extracted.value.sourceFormat,
            resolvedBackupMeta.sourceFileName,
            preFenceSourceSha256,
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
      code: 'recovery',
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
    sessionBaseline,
    folderRoot,
    projectId,
    commitRequest,
    expectedRevision: revision,
    expectedSourceSha256: preFenceSourceSha256,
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

  if (intentPhase !== 'bound') {
    const bindCatalog = new SqliteProjectFolderCatalog(catalogPath);
    try {
      if (!bindCatalog.advanceMigration(intent, 'bound', verifiedBinding)) {
        return withBackupDiagnostics({
          ok: false,
          code: 'catalog-conflict',
          message: `Catalog refused binding phase update for "${projectId}".`,
          recovery: recovery(
            'Destination folder is verified on disk, but catalog binding could not be recorded.',
          ),
        });
      }
      intentPhase = 'bound';
    } finally {
      bindCatalog.close();
    }
  }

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

  // The cutover hook may yield to another writer. Pin the verified folder
  // again and hold its read guard until the catalog decision is durable.
  const guarded = await openProjectFolder(
    folderRoot,
    projectId,
    'read-only',
    undefined,
    verifiedBinding,
  );
  if (!guarded.ok) return withBackupDiagnostics(guarded);
  let cutoverCatalog: SqliteProjectFolderCatalog | undefined;
  const decideCutover = async (): Promise<MigrateLegacyProjectResult> => {
    const checked = await withProjectFolderOperation(guarded.value, projectId, false, (db) =>
      verifyFolderSessions(db, projectId, sessionBaseline),
    );
    if (!checked.ok || !checked.value)
      return withBackupDiagnostics({
        ok: false,
        code: 'changed',
        message:
          'Destination sessions changed before catalog cutover. Both generations were retained.',
      });
    // Part 3 mandatory detect-refuse-preserve check right before final catalog pointer cutover.
    const fenceCheck = verifyLegacyProjectFenceIntegrity(sourceDbPath, {
      projectId,
      expectedManifestSha256: resolvedBackupMeta.manifestSha256,
      ownerToken,
      expectedPostFenceDigest: fenceMeta.postFenceDigest,
      expectedAssetIds: fencedAssetIds,
    });
    if (!fenceCheck.ok) {
      return withBackupDiagnostics({
        ok: false,
        code: 'changed',
        message: `Catalog cutover refused (${fenceCheck.reason}); both the migrated folder and divergent legacy database have been preserved.`,
        preservedGenerations: {
          reason: fenceCheck.reason,
          legacyDbPath: sourceDbPath,
          legacyBackupDir: resolvedBackupMeta.backupDir,
          folderRoot,
          postFenceDigest: fenceMeta.postFenceDigest,
        },
        recovery: recovery(
          'Non-cooperating legacy mutation detected before catalog cutover; preserve both the verified folder and divergent legacy source without deleting either.',
        ),
      });
    }

    const postAlternateDrift = checkAlternateLegacySources(
      options.alternateSourceDbPaths,
      sourceDbPath,
      projectId,
      resolvedBackupMeta.manifestSha256,
    );
    if (!postAlternateDrift.ok) {
      return withBackupDiagnostics({
        ok: false,
        code: postAlternateDrift.code,
        message: `Catalog cutover refused (${postAlternateDrift.message}); both the migrated folder and divergent alternate legacy database have been preserved.`,
        preservedGenerations: {
          reason: postAlternateDrift.message,
          legacyDbPath: sourceDbPath,
          legacyBackupDir: resolvedBackupMeta.backupDir,
          folderRoot,
          postFenceDigest: fenceMeta.postFenceDigest,
        },
        recovery: recovery(
          'Divergent alternate legacy profile detected before catalog cutover; preserve both generations without destructive overwrite.',
        ),
      });
    }

    cutoverCatalog = new SqliteProjectFolderCatalog(catalogPath);
    const catalogResult = cutOverCatalogPointer(
      cutoverCatalog,
      projectId,
      folderRoot,
      verifiedBinding,
      intent,
    );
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
        sourceSha256: preFenceSourceSha256,
        backupDir: resolvedBackupMeta.backupDir,
        backupManifestPath: resolvedBackupMeta.manifestPath,
        backupManifestSha256: resolvedBackupMeta.manifestSha256,
        snapshotSha256: resolvedBackupMeta.snapshotSha256,
        importedAssetIds,
        binding: verifiedBinding,
        ...(resumed || folderWasResumed ? { resumed: true } : {}),
        postFenceDigest: fenceMeta.postFenceDigest,
        fencedAt: fenceMeta.fencedAt,
      },
    };
  };

  // A release failure cannot reverse a durable publication or replace a
  // refusal and its recovery evidence. Keep raw filesystem errors private.
  let outcome: MigrateLegacyProjectResult;
  let cleanupFailed = false;
  try {
    outcome = await decideCutover();
  } finally {
    try {
      cutoverCatalog?.close();
    } catch {
      cleanupFailed = true;
    }
    try {
      await guarded.value.close();
    } catch {
      cleanupFailed = true;
    }
  }
  if (outcome.ok)
    markLegacyFenceMigratedBestEffort({
      sourceDbPath,
      projectId,
      ownerToken,
      postFenceDigest: fenceMeta.postFenceDigest,
    });
  return cleanupFailed ? { ...outcome, cleanupWarning: true } : outcome;
}

export interface RollbackLegacyProjectOptions {
  readonly projectId: string;
  readonly backupDir: string;
  readonly expectedBackupManifestSha256: string;
  readonly catalogPath?: string;
  readonly folderRoot?: string;
  readonly restoreDbPath?: string;
  readonly overwriteRestoreDb?: boolean;
  /** Optional fenced legacy source database path to verify against post-fence divergence before rollback. */
  readonly sourceDbPath?: string;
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
      readonly preservedGenerations?: PreservedMigrationGenerations;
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
    sourceDbPath,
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
    verifiedBackup = verifyPreMigrationSqliteBackup(backupDir, {
      expectedManifestSha256: expectedBackupManifestSha256,
    });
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
          snapshotPayload.code === 'unsupported'
            ? 'Keep the verified backup; this format requires a recovery path that preserves all project documents.'
            : 'Backup snapshot payload is invalid or does not match the target project UUID.',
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
  if (catalogInspection.value.bound && restoreDbPath === undefined) {
    return folderError(
      'invalid-input',
      'A verified restored database must be published before unregistering the folder catalog entry.',
      rollbackRecovery(
        backupDir,
        'Supply a fresh restore destination before attempting catalog rollback.',
      ),
    );
  }
  if (catalogInspection.value.bound && catalogInspection.value.binding === undefined) {
    return folderError(
      'changed',
      'The catalog folder binding is missing; rollback requires explicit recovery.',
    );
  }

  const targetFolderRoot = catalogInspection.value.folderRoot ?? folderRoot;
  const disjointCheck = validateRollbackPathDisjointness({
    backupDir: verifiedBackup.backupDir,
    ...(catalogPath === undefined ? {} : { catalogPath }),
    ...(targetFolderRoot === undefined ? {} : { folderRoot: targetFolderRoot }),
    ...(folderRoot === undefined ? {} : { explicitFolderRoot: folderRoot }),
    ...(restoreDbPath === undefined ? {} : { restoreDbPath }),
  });
  if (!disjointCheck.ok) return disjointCheck;

  if (
    catalogInspection.value.intentBackupDigest !== undefined &&
    catalogInspection.value.intentBackupDigest !== verifiedBackup.manifestSha256
  ) {
    return {
      ok: false,
      code: 'changed',
      message:
        'Catalog migration intent records a different verified backup manifest digest; rollback refused without changing state.',
      preservedGenerations: {
        reason: 'Backup manifest digest disagrees with catalog migration intent.',
        legacyBackupDir: verifiedBackup.backupDir,
        ...(catalogInspection.value.intentSourceIdentity === undefined
          ? {}
          : { legacyDbPath: catalogInspection.value.intentSourceIdentity }),
        ...(targetFolderRoot === undefined ? {} : { folderRoot: targetFolderRoot }),
      },
      recovery: rollbackRecovery(
        verifiedBackup.backupDir,
        'Supply the matching verified T1 pre-migration backup directory before attempting rollback.',
      ),
    };
  }

  const recordedSourceIdentity = catalogInspection.value.intentSourceIdentity;
  let effectiveSourceDbPath = sourceDbPath;
  if (recordedSourceIdentity !== undefined) {
    if (sourceDbPath !== undefined) {
      let explicitSourceRealPath: string;
      try {
        explicitSourceRealPath = normalizePathKey(realpathSync.native(sourceDbPath));
      } catch (error) {
        return folderError(
          'unsafe-path',
          `Cannot resolve rollback legacy source database "${sourceDbPath}": ${errorMessage(error)}`,
        );
      }
      if (explicitSourceRealPath !== recordedSourceIdentity) {
        return {
          ok: false,
          code: 'wrong-project',
          message: `Supplied sourceDbPath "${sourceDbPath}" does not match the catalog-bound legacy database "${recordedSourceIdentity}".`,
          preservedGenerations: {
            reason: 'Supplied rollback --source-db does not match catalog source_identity.',
            legacyDbPath: recordedSourceIdentity,
            legacyBackupDir: verifiedBackup.backupDir,
            ...(targetFolderRoot === undefined ? {} : { folderRoot: targetFolderRoot }),
          },
          recovery: rollbackRecovery(
            recordedSourceIdentity,
            'Verify the original fenced legacy database matches the migrated project before attempting rollback.',
          ),
        };
      }
    }
    const boundSourcePath = sourceDbPath ?? recordedSourceIdentity;
    effectiveSourceDbPath = boundSourcePath;

    const boundSourceStat = lstatSync(boundSourcePath, { bigint: true, throwIfNoEntry: false });
    if (boundSourceStat === undefined) {
      return {
        ok: false,
        code: 'changed',
        message: `Catalog-bound legacy source database "${boundSourcePath}" is missing; rollback refused to prevent unverified fence bypass.`,
        preservedGenerations: {
          reason: 'Catalog-bound legacy database is missing or moved.',
          legacyDbPath: boundSourcePath,
          legacyBackupDir: verifiedBackup.backupDir,
          ...(targetFolderRoot === undefined ? {} : { folderRoot: targetFolderRoot }),
        },
        recovery: rollbackRecovery(
          boundSourcePath,
          'Non-cooperating writer or external removal altered the bound legacy database; preserve both generations and reconcile before rollback.',
        ),
      };
    }
    if (
      boundSourceStat.isSymbolicLink() ||
      !boundSourceStat.isFile() ||
      boundSourceStat.nlink > 1n
    ) {
      return folderError(
        'unsafe-path',
        `Catalog-bound legacy database "${boundSourcePath}" is not a canonical regular file.`,
      );
    }
  }

  let sessionBaseline: SessionBaseline;
  try {
    sessionBaseline = readSessionBaseline(verifiedBackup.snapshotDbPath, projectId);
  } catch {
    return folderError(
      'damaged',
      'Rollback refused because backup sessions could not be verified.',
    );
  }
  if (effectiveSourceDbPath !== undefined) {
    const fencedAssetIds = [...snapshotPayload.value.localAssets.keys()].sort();
    const fenceCheck = verifyLegacyProjectFenceIntegrity(effectiveSourceDbPath, {
      projectId,
      expectedManifestSha256: verifiedBackup.manifestSha256,
      expectedAssetIds: fencedAssetIds,
      rollbackSessions: sessionBaseline,
    });
    if (!fenceCheck.ok) {
      return {
        ok: false,
        code: 'changed',
        message: `Rollback refused (${fenceCheck.reason}); both the verified backup and divergent legacy database have been preserved.`,
        preservedGenerations: {
          reason: fenceCheck.reason,
          legacyDbPath: effectiveSourceDbPath,
          legacyBackupDir: verifiedBackup.backupDir,
          ...(targetFolderRoot === undefined ? {} : { folderRoot: targetFolderRoot }),
        },
        recovery: rollbackRecovery(
          effectiveSourceDbPath,
          'Non-cooperating writer mutated the legacy database after migration fence; preserve both generations and reconcile before rollback.',
        ),
      };
    }
    if (fenceCheck.historical)
      sessionBaseline = sessionBaseline.map((table) => ({ ...table, rows: [] }));
  }

  let heldFolder: { readonly handle: ProjectFolderHandle; readonly revision: string } | undefined;
  if (targetFolderRoot !== undefined) {
    const folderCheck = await verifyMigratedFolderForRollback({
      folderRoot: targetFolderRoot,
      projectId,
      ...(catalogInspection.value.binding === undefined
        ? {}
        : { expectedBinding: catalogInspection.value.binding }),
      expectedBackupManifestSha256: verifiedBackup.manifestSha256,
      expectedSnapshotSha256: snapshotSha256,
      sessionBaseline,
      expectedSourceFormat: snapshotPayload.value.sourceFormat,
      expectedBundle: snapshotPayload.value.bundle,
      ...(snapshotPayload.value.legacyProjectDocument === undefined
        ? {}
        : { expectedLegacyProjectDocument: snapshotPayload.value.legacyProjectDocument }),
      expectedMediaBindings: mediaBindings.value,
    });
    if (!folderCheck.ok) return folderCheck;
    heldFolder = folderCheck.value;
  }

  // The read-only folder guard excludes normal writers and refuses active or
  // uncheckpointed journals. Keep it alive until every rollback decision ends.
  try {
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

    let restoreVerifiedPublished = false;
    if (
      restoreDbPath !== undefined &&
      restorePreflight !== undefined &&
      !restorePreflight.alreadyRestored
    ) {
      const restored = restoreSnapshotDatabaseAtomically({
        snapshotDbPath: verifiedBackup.snapshotDbPath,
        expectedSnapshotSha256: snapshotSha256,
        restoreDbPath,
        overwriteRestoreDb,
        preflight: restorePreflight,
        projectId,
      });
      if (!restored.ok) return restored;
      restoreVerifiedPublished = true;
    }

    let catalogUnregistered = false;
    let unregisteredFolderRoot: string | undefined;
    if (catalogPath !== undefined && catalogInspection.value.bound) {
      if (!restoreVerifiedPublished) {
        return folderError(
          'invalid-input',
          'A verified restored database must be published before unregistering the folder catalog entry.',
          rollbackRecovery(
            backupDir,
            'Supply a fresh restore destination before attempting catalog rollback.',
          ),
        );
      }
      if (
        heldFolder === undefined ||
        catalogInspection.value.binding === undefined ||
        catalogInspection.value.folderRoot === undefined
      ) {
        return folderError(
          'changed',
          'The verified folder binding is unavailable; rollback refused.',
        );
      }
      const binding = captureProjectFolderBinding(heldFolder.handle);
      if (!binding.ok) return binding;
      if (!sameProjectFolderBinding(binding.value, catalogInspection.value.binding)) {
        return folderError(
          'changed',
          'The verified folder binding changed before catalog rollback.',
        );
      }
      const revisionCheck = await withProjectFolderOperation(
        heldFolder.handle,
        projectId,
        false,
        (db) => {
          const head = readSavedProjectHeadFromDatabase(db, projectId);
          const receipts = db
            .prepare('SELECT resulting_revision FROM project_head_receipts WHERE project_id = ?')
            .all(projectId) as Array<{ readonly resulting_revision: string }>;
          return (
            head?.revision === heldFolder!.revision &&
            receipts.length === 1 &&
            receipts[0]?.resulting_revision === heldFolder!.revision
          );
        },
      );
      if (!revisionCheck.ok) return revisionCheck;
      if (!revisionCheck.value)
        return folderError('changed', 'The folder revision changed before catalog rollback.');
      const unregisterResult = unregisterMigratedFolderFromCatalog(
        catalogPath,
        projectId,
        catalogInspection.value.folderRoot,
        catalogInspection.value.binding,
        verifiedBackup.manifestSha256,
      );
      if (!unregisterResult.ok) return unregisterResult;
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
  } finally {
    if (heldFolder !== undefined) {
      try {
        await heldFolder.handle.close();
      } catch {
        /* Preserve the rollback result. */
      }
    }
  }
}

function validateRollbackOptions(options: RollbackLegacyProjectOptions): FolderResult<{
  readonly projectId: string;
  readonly backupDir: string;
  readonly expectedBackupManifestSha256: string;
  readonly catalogPath?: string;
  readonly folderRoot?: string;
  readonly restoreDbPath?: string;
  readonly overwriteRestoreDb: boolean;
  readonly sourceDbPath?: string;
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
    sourceDbPath,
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
    typeof expectedBackupManifestSha256 !== 'string' ||
    !SHA256_RE.test(expectedBackupManifestSha256)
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
    if (
      typeof catalogPath !== 'string' ||
      catalogPath.trim().length === 0 ||
      catalogPath.includes('\0')
    ) {
      return folderError(
        'invalid-input',
        'catalogPath must be a non-empty path without null bytes.',
      );
    }
    if (!isAbsolute(catalogPath) || normalize(catalogPath) !== catalogPath) {
      return folderError('invalid-input', 'catalogPath must be an absolute normalized path.');
    }
    resolvedCatalog = resolve(catalogPath);
  }

  let resolvedFolderRoot: string | undefined;
  if (folderRoot !== undefined) {
    if (
      typeof folderRoot !== 'string' ||
      folderRoot.trim().length === 0 ||
      folderRoot.includes('\0')
    ) {
      return folderError(
        'invalid-input',
        'folderRoot must be a non-empty path without null bytes.',
      );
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
      return folderError(
        'invalid-input',
        'restoreDbPath must be a non-empty path without null bytes.',
      );
    }
    if (!isAbsolute(restoreDbPath) || normalize(restoreDbPath) !== restoreDbPath) {
      return folderError('invalid-input', 'restoreDbPath must be an absolute normalized path.');
    }
    resolvedRestoreDb = resolve(restoreDbPath);
  }

  let resolvedSourceDb: string | undefined;
  if (sourceDbPath !== undefined) {
    if (
      typeof sourceDbPath !== 'string' ||
      sourceDbPath.trim().length === 0 ||
      sourceDbPath.includes('\0')
    ) {
      return folderError(
        'invalid-input',
        'sourceDbPath must be a non-empty path without null bytes.',
      );
    }
    if (!isAbsolute(sourceDbPath) || normalize(sourceDbPath) !== sourceDbPath) {
      return folderError('invalid-input', 'sourceDbPath must be an absolute normalized path.');
    }
    resolvedSourceDb = resolve(sourceDbPath);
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
      expectedBackupManifestSha256,
      ...(resolvedCatalog === undefined ? {} : { catalogPath: resolvedCatalog }),
      ...(resolvedFolderRoot === undefined ? {} : { folderRoot: resolvedFolderRoot }),
      ...(resolvedRestoreDb === undefined ? {} : { restoreDbPath: resolvedRestoreDb }),
      overwriteRestoreDb: overwriteRestoreDb === true,
      ...(resolvedSourceDb === undefined ? {} : { sourceDbPath: resolvedSourceDb }),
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
  if (
    samePath(resolvedSource, resolvedCatalog) ||
    sqliteWithSidecars(resolvedSource).some((sidecar) => samePath(sidecar, resolvedCatalog)) ||
    sqliteWithSidecars(resolvedCatalog).some((sidecar) => samePath(resolvedSource, sidecar))
  ) {
    return folderError(
      'unsafe-path',
      'catalogPath cannot alias the immutable legacy source database or its sidecars.',
    );
  }
  if (
    isSameOrInsidePath(resolvedSource, resolvedBackup) ||
    isSameOrInsidePath(resolvedBackup, resolvedSource)
  ) {
    return folderError(
      'unsafe-path',
      'backupDir cannot alias or contain the immutable legacy source database.',
    );
  }
  if (
    isSameOrInsidePath(resolvedCatalog, resolvedBackup) ||
    sqliteWithSidecars(resolvedCatalog).some((sidecar) =>
      isSameOrInsidePath(sidecar, resolvedBackup),
    )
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

function preflightCatalogForMigration(
  catalogPath: string,
  sourceDbPath: string,
  backupDir: string,
  projectId: string,
):
  | {
      readonly ok: true;
      readonly value: { readonly resumingBackup?: VerifiedPreMigrationSqliteBackup };
    }
  | {
      readonly ok: false;
      readonly code: ProjectMigrationErrorCode;
      readonly message: string;
      readonly recovery?: FolderRecovery;
    } {
  let catalogStat: Stats | undefined;
  try {
    catalogStat = lstatSync(catalogPath, { throwIfNoEntry: false });
  } catch (error) {
    return folderError('io', `Cannot inspect catalog "${catalogPath}": ${errorMessage(error)}`);
  }
  if (catalogStat === undefined) return { ok: true, value: {} };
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
    if (disposition.kind === 'bound') {
      return folderError(
        'exists',
        `Project "${projectId}" is already registered in the catalog at "${disposition.record.root}".`,
      );
    }
    if (disposition.kind === 'trashed') {
      return folderError(
        'exists',
        `Project "${projectId}" is currently in trash (${disposition.trashId}); restore or permanently delete it before migrating.`,
      );
    }
    rawDb = new DatabaseSync(catalogPath, { readOnly: true });
    if (hasLegacyProjectIdentity(rawDb, projectId)) {
      return folderError(
        'changed',
        `Catalog database "${catalogPath}" already holds legacy rows for "${projectId}".`,
      );
    }
    if (disposition.kind === 'pending') {
      const hasIntentsTable =
        rawDb
          .prepare(
            "SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'project_folder_migration_intents'",
          )
          .get() !== undefined;
      const intentRow = hasIntentsTable
        ? (rawDb
            .prepare(
              'SELECT source_identity, backup_digest, phase FROM project_folder_migration_intents WHERE project_id = ?',
            )
            .get(projectId) as
            | {
                readonly source_identity: unknown;
                readonly backup_digest: unknown;
                readonly phase: unknown;
              }
            | undefined)
        : undefined;
      if (
        intentRow === undefined ||
        typeof intentRow.source_identity !== 'string' ||
        typeof intentRow.backup_digest !== 'string' ||
        (intentRow.phase !== 'prepared' &&
          intentRow.phase !== 'fenced' &&
          intentRow.phase !== 'bound') ||
        !existsSync(sourceDbPath) ||
        !existsSync(join(backupDir, 'backup-manifest.json'))
      ) {
        return folderError(
          'recovery',
          `Catalog already has a pending creation reservation for "${projectId}".`,
        );
      }
      const verifiedBackup = verifyPreMigrationSqliteBackup(backupDir, {
        expectedManifestSha256: intentRow.backup_digest,
      });
      const sourceIdentity = normalizePathKey(realpathSync.native(sourceDbPath));
      if (intentRow.source_identity !== sourceIdentity) {
        return {
          ok: false,
          code: 'catalog-conflict',
          message: `Pending migration intent for "${projectId}" references a different source database.`,
        };
      }
      return { ok: true, value: { resumingBackup: verifiedBackup } };
    }
    return { ok: true, value: {} };
  } catch (error) {
    if (error instanceof SqliteBackupError) {
      return { ok: false, code: 'backup-failed', message: error.message };
    }
    return folderError(
      'damaged',
      `Cannot inspect catalog "${catalogPath}": ${errorMessage(error)}`,
    );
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

function isProcessAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

function hasSqliteMagicHeader(filePath: string): boolean {
  let fd: number | undefined;
  try {
    fd = openSync(
      filePath,
      constants.O_RDONLY | ((constants as { readonly O_NOFOLLOW?: number }).O_NOFOLLOW ?? 0),
    );
    const buf = Buffer.allocUnsafe(16);
    const read = readSync(fd, buf, 0, 16, 0);
    return read === 16 && buf.equals(Buffer.from('SQLite format 3\0', 'ascii'));
  } catch {
    return false;
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // Ignore close error.
      }
    }
  }
}

function isSqliteBusyError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  const candidate = error as { code?: unknown; errcode?: unknown; message?: unknown };
  const errcode = typeof candidate.errcode === 'number' ? candidate.errcode : undefined;
  if (
    errcode === 5 ||
    errcode === 6 ||
    (errcode !== undefined && ((errcode & 0xff) === 5 || (errcode & 0xff) === 6))
  ) {
    return true;
  }
  const msg = typeof candidate.message === 'string' ? candidate.message.toLowerCase() : '';
  return (
    msg.includes('database is locked') ||
    msg.includes('database table is locked') ||
    msg.includes('sqlite_busy')
  );
}

function verifySourceNotActivelyLocked(
  sourceDbPath: string,
  busyTimeoutMs: number,
): FolderResult<true> {
  const sourceStat = lstatSync(sourceDbPath, { bigint: true, throwIfNoEntry: false });
  if (sourceStat === undefined) {
    return { ok: true, value: true };
  }
  if (sourceStat.isSymbolicLink() || !sourceStat.isFile() || sourceStat.nlink > 1n) {
    return folderError(
      'unsafe-path',
      `Legacy source "${sourceDbPath}" is a symlink, hardlink, or non-regular file.`,
    );
  }
  if (!samePath(realpathSync.native(sourceDbPath), sourceDbPath)) {
    return folderError(
      'unsafe-path',
      `Legacy source "${sourceDbPath}" traverses a symbolic link or alias.`,
    );
  }

  const journalPath = `${sourceDbPath}-journal`;
  if (lstatSync(journalPath, { throwIfNoEntry: false }) !== undefined) {
    return folderError(
      'busy',
      `Legacy source "${sourceDbPath}" has an active or unrecovered rollback journal ("${journalPath}"); close active writers before migration.`,
    );
  }

  const noFollow = (constants as { readonly O_NOFOLLOW?: number }).O_NOFOLLOW ?? 0;
  for (const candidate of sqliteWithSidecars(sourceDbPath)) {
    const stat = lstatSync(candidate, { bigint: true, throwIfNoEntry: false });
    if (stat === undefined) continue;
    if (stat.isSymbolicLink() || !stat.isFile()) {
      return folderError(
        'unsafe-path',
        `Legacy database file "${candidate}" is not a canonical regular file.`,
      );
    }
    let fd: number | undefined;
    try {
      // Avoid openSync+closeSync on Linux: closing any fd drops same-process POSIX fcntl locks on that inode.
      if (process.platform === 'linux') {
        accessSync(candidate, constants.R_OK | constants.W_OK);
      } else {
        fd = openSync(candidate, constants.O_RDWR | noFollow);
      }
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'EBUSY' || code === 'EPERM' || code === 'EACCES' || code === 'EROFS') {
        return folderError(
          'busy',
          `Legacy database file "${candidate}" is exclusively locked (${code}) by an active process; close JOY Media v1.1.2 before migrating.`,
        );
      }
      return folderError(
        'io',
        `Cannot inspect lock state for "${candidate}": ${errorMessage(error)}`,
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
  }

  const profileDir = dirname(sourceDbPath);
  const singletonLock = join(profileDir, 'SingletonLock');
  const singletonStat = lstatSync(singletonLock, { throwIfNoEntry: false });
  if (singletonStat !== undefined) {
    if (singletonStat.isSymbolicLink()) {
      try {
        const target = realpathSync(singletonLock);
        const match = /-(\d+)$/u.exec(basename(target));
        const pid = match ? Number(match[1]) : NaN;
        if (pid !== process.pid && isProcessAlive(pid)) {
          return folderError(
            'busy',
            `Active Chromium/Electron profile lock (${basename(target)}) detected next to "${sourceDbPath}"; close the active app before migrating.`,
          );
        }
      } catch {
        // Broken symlink target cannot hold an active lock; check lockfile probe below if regular.
      }
    }
  }
  for (const lockName of ['lockfile', 'profile.lock', `${basename(sourceDbPath)}.lock`]) {
    const lockPath = join(profileDir, lockName);
    const lockStat = lstatSync(lockPath, { throwIfNoEntry: false });
    if (lockStat === undefined || lockStat.isSymbolicLink() || !lockStat.isFile()) continue;
    let fd: number | undefined;
    try {
      fd = openSync(lockPath, constants.O_RDWR | noFollow);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'EBUSY' || code === 'EPERM' || code === 'EACCES') {
        return folderError(
          'busy',
          `Active profile lock file "${lockPath}" is held by another process (${code}); close JOY Media v1.1.2 before migrating.`,
        );
      }
    } finally {
      if (fd !== undefined) {
        try {
          closeSync(fd);
        } catch {
          // Ignore close error.
        }
      }
    }
  }

  // Probe active SQLite write locks without triggering WAL cleanup checkpointing or mutating source/WAL/SHM bytes.
  const walStat = lstatSync(`${sourceDbPath}-wal`, { bigint: true, throwIfNoEntry: false });
  const shmStat = lstatSync(`${sourceDbPath}-shm`, { bigint: true, throwIfNoEntry: false });
  const hasUnpairedWalWithoutShm = walStat !== undefined && shmStat === undefined;
  if (!hasUnpairedWalWithoutShm && hasSqliteMagicHeader(sourceDbPath)) {
    if (process.platform === 'win32') {
      const shmPath = shmStat !== undefined ? `${sourceDbPath}-shm` : undefined;
      const winBusy = probeWindowsSqliteWriteLocks(sourceDbPath, shmPath, busyTimeoutMs);
      if (winBusy === 'busy') {
        return folderError(
          'busy',
          `Legacy source database "${sourceDbPath}" has an active SQLite write transaction; close JOY Media v1.1.2 before migrating.`,
        );
      }
    } else if (walStat !== undefined) {
      let roPin: DatabaseSync | undefined;
      let probeDb: DatabaseSync | undefined;
      try {
        roPin = new DatabaseSync(sourceDbPath, { readOnly: true });
        roPin.exec(`PRAGMA busy_timeout = ${busyTimeoutMs}`);
        roPin.exec('BEGIN; SELECT 1 FROM sqlite_schema LIMIT 1;');
        probeDb = new DatabaseSync(sourceDbPath);
        probeDb.exec('PRAGMA wal_autocheckpoint = 0');
        probeDb.exec(`PRAGMA busy_timeout = ${busyTimeoutMs}`);
        probeDb.exec('BEGIN IMMEDIATE');
        probeDb.exec('ROLLBACK');
      } catch (error) {
        if (isSqliteBusyError(error)) {
          return folderError(
            'busy',
            `Legacy source database "${sourceDbPath}" has an active SQLite write transaction; close JOY Media v1.1.2 before migrating.`,
          );
        }
      } finally {
        if (probeDb !== undefined) {
          try {
            if (probeDb.isTransaction) probeDb.exec('ROLLBACK');
          } catch {
            // Ignore rollback error.
          }
          try {
            probeDb.close();
          } catch {
            // Ignore close error.
          }
        }
        if (roPin !== undefined) {
          try {
            if (roPin.isTransaction) roPin.exec('ROLLBACK');
          } catch {
            // Ignore rollback error.
          }
          try {
            roPin.close();
          } catch {
            // Ignore close error.
          }
        }
      }
    } else {
      let probeDb: DatabaseSync | undefined;
      try {
        probeDb = new DatabaseSync(sourceDbPath);
        probeDb.exec(`PRAGMA busy_timeout = ${busyTimeoutMs}`);
        probeDb.exec('BEGIN IMMEDIATE');
        probeDb.exec('ROLLBACK');
      } catch (error) {
        if (isSqliteBusyError(error)) {
          return folderError(
            'busy',
            `Legacy source database "${sourceDbPath}" has an active SQLite write transaction; close JOY Media v1.1.2 before migrating.`,
          );
        }
      } finally {
        if (probeDb !== undefined) {
          try {
            if (probeDb.isTransaction) probeDb.exec('ROLLBACK');
          } catch {
            // Ignore rollback error.
          }
          try {
            probeDb.close();
          } catch {
            // Ignore close error.
          }
        }
      }
    }
  }

  return { ok: true, value: true };
}

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function probeWindowsSqliteWriteLocks(
  dbPath: string,
  shmPath: string | undefined,
  busyTimeoutMs: number,
): 'free' | 'busy' {
  // SQLite Windows VFS lock offsets: PENDING_BYTE (0x40000000 = 1073741824),
  // RESERVED_BYTE (1073741825) on main DB, and WAL_WRITE_LOCK (120) on -shm.
  const script = `
$ErrorActionPreference = 'Stop'
function Test-ByteLocks([string]$p, [long[]]$offsets) {
  $fs = $null
  try {
    $fs = [System.IO.File]::Open($p, [System.IO.FileMode]::Open, [System.IO.FileAccess]::Read, [System.IO.FileShare]::ReadWrite)
  } catch {
    return $true
  }
  try {
    foreach ($off in $offsets) {
      try {
        $fs.Lock($off, 1)
        $fs.Unlock($off, 1)
      } catch {
        return $true
      }
    }
    return $false
  } finally {
    if ($null -ne $fs) { $fs.Dispose() }
  }
}
if (Test-ByteLocks $env:JOY_SQLITE_DB @(1073741824, 1073741825)) {
  [Console]::Out.Write('BUSY')
  exit 0
}
if ($env:JOY_SQLITE_SHM.Length -gt 0 -and (Test-Path -LiteralPath $env:JOY_SQLITE_SHM)) {
  if (Test-ByteLocks $env:JOY_SQLITE_SHM @(120)) {
    [Console]::Out.Write('BUSY')
    exit 0
  }
}
[Console]::Out.Write('FREE')
`.trim();

  const deadline = Date.now() + Math.max(0, busyTimeoutMs);
  for (;;) {
    try {
      const result = execFileSync(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-Command', script],
        {
          env: {
            ...process.env,
            JOY_SQLITE_DB: dbPath,
            JOY_SQLITE_SHM: shmPath ?? '',
          },
          encoding: 'utf8',
          windowsHide: true,
        },
      );
      if (result.trim() === 'FREE') return 'free';
    } catch {
      return 'busy';
    }
    const remaining = deadline - Date.now();
    if (remaining <= 0) return 'busy';
    sleepSync(Math.min(25, remaining));
  }
}

function checkAlternateLegacySources(
  alternatePaths: readonly string[] | undefined,
  primarySourceDbPath: string,
  projectId: string,
  expectedManifestSha256: string,
): FolderResult<true> {
  if (alternatePaths === undefined || alternatePaths.length === 0) {
    return { ok: true, value: true };
  }
  for (const altRaw of alternatePaths) {
    if (typeof altRaw !== 'string' || altRaw.trim().length === 0 || altRaw.includes('\0')) continue;
    const altPath = resolve(altRaw);
    if (samePath(altPath, primarySourceDbPath) || !existsSync(altPath)) continue;
    let altDb: DatabaseSync | undefined;
    try {
      altDb = new DatabaseSync(altPath, { readOnly: true });
      const hasProject = hasLegacyProjectIdentity(altDb, projectId);
      if (!hasProject) continue;
      const altFence = readLegacyProjectFenceMetadata(altPath, projectId);
      if (altFence === undefined || altFence.backupManifestSha256 !== expectedManifestSha256) {
        return folderError(
          'changed',
          `Non-cooperating alternate legacy profile "${altPath}" contains an unfenced or newer copy of project "${projectId}".`,
        );
      }
    } catch (error) {
      return folderError(
        'changed',
        `Cannot verify alternate legacy database "${altPath}" for project "${projectId}": ${errorMessage(error)}`,
      );
    } finally {
      try {
        altDb?.close();
      } catch {
        // Ignore close error.
      }
    }
  }
  return { ok: true, value: true };
}

function installDurableLegacySourceFence(input: {
  readonly sourceDbPath: string;
  readonly projectId: string;
  readonly ownerToken: string;
  readonly backupDir: string;
  readonly expectedManifestSha256: string;
  readonly sourceFormat: LegacyProjectSourceFormat;
  readonly preFenceSourceSha256: string;
  readonly assetIds: readonly string[];
  readonly busyTimeoutMs: number;
}):
  | {
      readonly ok: true;
      readonly value: { readonly replayed: boolean; readonly metadata: LegacyProjectFenceMetadata };
    }
  | {
      readonly ok: false;
      readonly code: ProjectMigrationErrorCode;
      readonly message: string;
    } {
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(input.sourceDbPath);
    db.exec(`PRAGMA busy_timeout = ${input.busyTimeoutMs}`);
    if (existsSync(`${input.sourceDbPath}-wal`)) {
      db.exec('PRAGMA wal_autocheckpoint = 0');
    }
    const currentSync = db.prepare('PRAGMA synchronous').get()?.['synchronous'];
    if (currentSync !== 2 && currentSync !== 3) {
      db.exec('PRAGMA synchronous = FULL');
    }
    const modeRow = db.prepare('PRAGMA journal_mode').get() as
      { readonly journal_mode?: unknown } | undefined;
    const mode =
      typeof modeRow?.journal_mode === 'string' ? modeRow.journal_mode.toLowerCase() : '';
    if (mode !== 'wal' && mode !== 'delete') {
      db.exec('PRAGMA journal_mode = WAL');
    }
    db.exec('BEGIN IMMEDIATE');
    const result = installLegacyProjectSourceFence(db, {
      projectId: input.projectId,
      ownerToken: input.ownerToken,
      backupDir: input.backupDir,
      expectedManifestSha256: input.expectedManifestSha256,
      sourceFormat: input.sourceFormat,
      preFenceSourceSha256: input.preFenceSourceSha256,
      assetIds: input.assetIds,
    });
    db.exec('COMMIT');
    return { ok: true, value: result };
  } catch (error) {
    if (db !== undefined && db.isTransaction) {
      try {
        db.exec('ROLLBACK');
      } catch {
        // Ignore rollback failure.
      }
    }
    if (isSqliteBusyError(error)) {
      return folderError(
        'busy',
        `Legacy source "${input.sourceDbPath}" is held by an active writer; close JOY Media v1.1.2 before migrating.`,
      );
    }
    if (error instanceof LegacyMigrationFenceError) {
      if (error.code === 'DIVERGED') {
        return folderError('changed', error.message);
      }
      if (error.code === 'CONFLICT' || error.code === 'UNSAFE_SCHEMA') {
        return folderError('changed', error.message);
      }
      if (error.code === 'BACKUP_FAILED' || error.code === 'DURABILITY_UNSUPPORTED') {
        return { ok: false, code: 'backup-failed', message: error.message };
      }
      return folderError('invalid-input', error.message);
    }
    return folderError(
      'io',
      `Failed to install durable legacy migration fence: ${errorMessage(error)}`,
    );
  } finally {
    if (db !== undefined) {
      try {
        if (db.isTransaction) db.exec('ROLLBACK');
      } catch {
        // Ignore close cleanup error.
      }
      try {
        db.close();
      } catch {
        // Ignore close error.
      }
    }
  }
}

function markLegacyFenceMigratedBestEffort(input: {
  readonly sourceDbPath: string;
  readonly projectId: string;
  readonly ownerToken: string;
  readonly postFenceDigest: string;
}): void {
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(input.sourceDbPath);
    db.exec('PRAGMA busy_timeout = 0');
    if (existsSync(`${input.sourceDbPath}-wal`)) {
      db.exec('PRAGMA wal_autocheckpoint = 0');
    }
    db.exec('BEGIN IMMEDIATE');
    updateLegacyProjectFenceState(db, {
      projectId: input.projectId,
      ownerToken: input.ownerToken,
      expectedPostFenceDigest: input.postFenceDigest,
      migrationState: 'migrated',
    });
    db.exec('COMMIT');
  } catch {
    // Non-fatal metadata update; durable fence triggers and postFenceDigest are already committed.
  } finally {
    if (db !== undefined) {
      try {
        if (db.isTransaction) db.exec('ROLLBACK');
      } catch {
        // Ignore rollback error.
      }
      try {
        db.close();
      } catch {
        // Ignore close error.
      }
    }
  }
}

type SessionBaseline = ReturnType<typeof readMigrationSessions>;

function readSessionBaseline(snapshotDbPath: string, projectId: string): SessionBaseline {
  const snapshot = new DatabaseSync(`${pathToFileURL(snapshotDbPath).href}?immutable=1`, {
    readOnly: true,
  });
  try {
    return readMigrationSessions(snapshot, projectId);
  } finally {
    snapshot.close();
  }
}

function verifyFolderSessions(
  db: DatabaseSync,
  projectId: string,
  baseline: SessionBaseline,
): boolean {
  try {
    return isDeepStrictEqual(readMigrationSessions(db, projectId, true), baseline);
  } catch {
    return false;
  }
}

function stageMigrationSessions(
  db: DatabaseSync,
  projectId: string,
  baseline: SessionBaseline,
  bound: boolean,
): void {
  db.exec('SAVEPOINT joy_session_migration');
  try {
    const current = readMigrationSessions(db, projectId, true);
    if (!isDeepStrictEqual(current, baseline)) {
      // Only the private, unpopulated generation may receive the snapshot.
      // Replays must match exactly, even when a later edit cleared all rows.
      if (
        bound ||
        current.some(({ rows }) => rows.length > 0) ||
        db.prepare("SELECT 1 FROM sqlite_schema WHERE name='joy_folder_migration'").get()
      )
        throw new Error('Migration session baseline changed.');
      ensureSessionMigrationTables(db);
      for (const { table, columns, rows } of baseline) {
        const insert = db.prepare(
          `INSERT INTO ${table} (${columns.join(',')}) VALUES (${columns.map(() => '?').join(',')})`,
        );
        for (const row of rows) insert.run(...columns.map((column) => row[column]!));
      }
      if (!verifyFolderSessions(db, projectId, baseline))
        throw new Error('Migration session verification failed.');
    }
    db.exec('RELEASE joy_session_migration');
  } catch {
    db.exec('ROLLBACK TO joy_session_migration; RELEASE joy_session_migration');
    throw new Error(
      'Joy Code migration cannot verify the session baseline. Preserve both generations.',
    );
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
      db!.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = ?").get(name) !==
      undefined;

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
        .get(projectId) as
        { readonly schema_version: unknown; readonly state: unknown } | undefined;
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
      const columns = db.prepare('PRAGMA table_info(local_assets)').all() as Array<{
        readonly name: string;
      }>;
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
      localAssetIds: [...localAssets.keys()],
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

/** @internal Reads a legacy document row; this does not authorize migration. */
export function readLegacyProjectDocumentBundle(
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
  if (typeof parsedVisual.value['id'] === 'string' && parsedVisual.value['id'] !== projectId) {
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

  let lookInstances = emptyLookInstancesDocument(projectId);
  if (docRow.look_instances_json !== null) {
    const parsedLooks = parseJsonRecord(
      docRow.look_instances_json,
      'project_documents.look_instances_json',
    );
    if (!parsedLooks.ok) return parsedLooks;
    if (typeof parsedLooks.value['id'] === 'string' && parsedLooks.value['id'] !== projectId) {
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
    lookInstances = parsedLooks.value as unknown as ReturnType<typeof emptyLookInstancesDocument>;
  }

  const hasTable = (tableName: string): boolean =>
    db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = ?").get(tableName) !==
    undefined;
  const snapshotsCount = hasTable('snapshots')
    ? ((
        db
          .prepare('SELECT count(*) AS count FROM snapshots WHERE project_id = ?')
          .get(projectId) as {
          readonly count: number;
        }
      )?.count ?? 0)
    : 0;
  const transactionsCount = hasTable('transactions')
    ? ((
        db
          .prepare('SELECT count(*) AS count FROM transactions WHERE project_id = ?')
          .get(projectId) as {
          readonly count: number;
        }
      )?.count ?? 0)
    : 0;

  let timeline: SpikeProject | undefined;
  if (snapshotsCount > 0 || transactionsCount > 0) {
    // Only pair an authoritative v0 timeline snapshot+replay when present; never fabricate over conflicting snapshots/transactions.
    const companionV0 =
      snapshotsCount > 0
        ? (db
            .prepare(
              'SELECT revision, schema_version, payload, checksum FROM snapshots WHERE project_id = ? AND schema_version = 0 ORDER BY revision DESC LIMIT 1',
            )
            .get(projectId) as
            | { readonly revision: unknown; readonly payload: unknown; readonly checksum: unknown }
            | undefined)
        : undefined;
    if (
      companionV0 === undefined ||
      !Number.isSafeInteger(companionV0.revision) ||
      typeof companionV0.payload !== 'string' ||
      !isLegacyChecksum(companionV0.checksum)
    ) {
      return folderError(
        'unsupported',
        'Legacy project document has no proven timeline companion.',
      );
    }
    const parsedTimeline = parseJsonRecord(companionV0.payload, 'snapshots.payload');
    if (
      !parsedTimeline.ok ||
      legacyPersistenceChecksum(parsedTimeline.value) !== companionV0.checksum ||
      parsedTimeline.value['id'] !== projectId
    ) {
      return folderError(
        'unsupported',
        'Legacy project document has no proven timeline companion.',
      );
    }
    const txs = hasTable('transactions')
      ? readLegacyTransactions(db, projectId, companionV0.revision as number)
      : { ok: true as const, value: [] };
    if (!txs.ok) return txs;
    let replayed = parsedTimeline.value as unknown as SpikeProject;
    if (validateSpikeProject(replayed).length > 0) {
      return folderError(
        'unsupported',
        'Legacy project document has no proven timeline companion.',
      );
    }
    for (const tx of txs.value) {
      try {
        replayed = applyTransaction(replayed, tx as unknown as CommandTransaction).project;
      } catch {
        return folderError('damaged', 'Legacy companion transaction replay failed.');
      }
      if (validateSpikeProject(replayed).length > 0) {
        return folderError('damaged', 'Legacy companion replayed timeline failed validation.');
      }
    }
    timeline = replayed;
  } else {
    const projectedTimeline = buildTimelineFromVisual(
      parsedVisual.value as unknown as JoyProjectV1,
    );
    if (!projectedTimeline.ok) return projectedTimeline;
    timeline = projectedTimeline.value;
  }

  const visual = parsedVisual.value as unknown as JoyProjectV1;
  return {
    ok: true,
    value: {
      bundle: {
        timeline,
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

function buildTimelineFromVisual(visual: JoyProjectV1): FolderResult<SpikeProject> {
  if (
    !isPlainObject(visual.compositions) ||
    visual.compositions[visual.rootCompositionId] === undefined
  ) {
    return folderError(
      'unsupported',
      'Legacy project visual document is missing its root composition.',
    );
  }

  const compositions: Record<string, Composition> = {};
  for (const [compKey, comp] of Object.entries(visual.compositions)) {
    if (comp.id !== compKey) {
      return folderError('damaged', `Visual composition "${compKey}" id disagrees with its key.`);
    }
    let frameRate;
    try {
      frameRate = rational(comp.frameRate.num, comp.frameRate.den);
    } catch {
      return folderError(
        'unsupported',
        `Composition "${compKey}" has an invalid rational frame rate.`,
      );
    }

    const projectedTracks: Track[] = [];
    for (const track of comp.tracks) {
      if (track.kind !== 'video' && track.kind !== 'audio' && track.kind !== 'caption') {
        return folderError(
          'unsupported',
          `Track "${track.id}" has kind "${track.kind}" which cannot project to timeline without loss.`,
        );
      }
      const expectedFamily = track.kind === 'audio' ? 'audio' : 'visual';
      const family = track.family ?? expectedFamily;
      if (track.kind === 'audio' && family !== 'audio') {
        return folderError(
          'unsupported',
          `Audio track "${track.id}" carries conflicting visual family.`,
        );
      }
      if (track.kind === 'caption' && family !== 'visual') {
        return folderError(
          'unsupported',
          `Caption track "${track.id}" carries conflicting audio family.`,
        );
      }

      const trackRecord = track as unknown as Record<string, unknown>;
      const rawLabelColor = trackRecord['labelColor'];
      let labelColor: TimelineTrackLabelColor | undefined;
      if (rawLabelColor !== undefined) {
        if (!isTimelineTrackLabelColor(rawLabelColor)) {
          return folderError(
            'unsupported',
            `Track "${track.id}" carries an unsupported label color.`,
          );
        }
        labelColor = rawLabelColor;
      }

      const projectedClips: Clip[] = [];
      for (const clip of track.clips) {
        const clipRecord = clip as unknown as Record<string, unknown>;
        const linkIdentity =
          typeof clipRecord['linkIdentity'] === 'string' ? clipRecord['linkIdentity'] : undefined;
        if (clip.kind === 'video') {
          if (track.kind === 'caption') {
            return folderError(
              'unsupported',
              `Video clip "${clip.id}" cannot appear on caption track "${track.id}".`,
            );
          }
          const timeRemap = clipRecord['timeRemap'] as TimeRemapV2 | undefined;
          projectedClips.push({
            id: clip.id,
            kind: 'video',
            assetId: clip.assetId,
            startUs: clip.startUs,
            durationUs: clip.durationUs,
            sourceInUs: clip.sourceInUs,
            ...(clip.playbackRate === undefined ? {} : { playbackRate: clip.playbackRate }),
            ...(clip.reversed === undefined ? {} : { reversed: clip.reversed }),
            ...(timeRemap === undefined ? {} : { timeRemap }),
            ...(linkIdentity === undefined ? {} : { linkIdentity }),
          });
        } else if (clip.kind === 'composition') {
          if (track.kind === 'caption') {
            return folderError(
              'unsupported',
              `Composition clip "${clip.id}" cannot appear on caption track "${track.id}".`,
            );
          }
          projectedClips.push({
            id: clip.id,
            kind: 'composition',
            compositionId: clip.compositionId,
            startUs: clip.startUs,
            durationUs: clip.durationUs,
            childOffsetUs: clip.childOffsetUs,
            ...(linkIdentity === undefined ? {} : { linkIdentity }),
          });
        } else if (clip.kind === 'caption') {
          if (track.kind !== 'caption') {
            return folderError(
              'unsupported',
              `Caption clip "${clip.id}" must reside on a caption track.`,
            );
          }
          if (!Object.hasOwn(visual.captionDocuments, clip.captionDocumentId)) {
            return folderError(
              'damaged',
              `Caption clip "${clip.id}" references missing document "${clip.captionDocumentId}".`,
            );
          }
          projectedClips.push({
            id: clip.id,
            kind: 'video',
            assetId: CLASSIC_CAPTION_ASSET_ID,
            startUs: clip.startUs,
            durationUs: clip.durationUs,
            sourceInUs: 0,
            ...(linkIdentity === undefined ? {} : { linkIdentity }),
          });
        } else {
          return folderError('unsupported', `Legacy visual clip has unsupported kind.`);
        }
      }

      projectedTracks.push({
        id: track.id,
        kind: 'video',
        family,
        name: track.name,
        order: track.order,
        enabled: track.enabled,
        locked: track.locked,
        ...(typeof trackRecord['muted'] === 'boolean' ? { muted: trackRecord['muted'] } : {}),
        ...(track.solo === undefined ? {} : { solo: track.solo }),
        ...(labelColor === undefined ? {} : { labelColor }),
        clips: projectedClips,
      });
    }

    compositions[compKey] = {
      id: comp.id,
      name: comp.name,
      width: comp.width,
      height: comp.height,
      frameRate,
      durationUs: comp.durationUs,
      tracks: projectedTracks,
    };
  }

  const timeline: SpikeProject = {
    schemaVersion: 0,
    id: visual.id,
    rootCompositionId: visual.rootCompositionId,
    compositions,
    ...(visual.linkGroups === undefined ? {} : { linkGroups: visual.linkGroups }),
  };

  const diagnostics = validateSpikeProject(timeline);
  if (diagnostics.length > 0) {
    return folderError(
      'unsupported',
      `Projected visual timeline failed validation: ${diagnostics[0]!.message}`,
    );
  }
  return { ok: true, value: timeline };
}

/** @internal Reads the already-verified snapshot database; this does not authorize migration. */
export function readLegacySnapshotBundle(
  db: DatabaseSync,
  projectId: string,
  hasTransactionsTable: boolean,
): FolderResult<ProjectDocumentBundle | undefined> {
  const snapshotRow = db
    .prepare(
      `SELECT CASE WHEN typeof(revision) = 'integer' THEN revision END AS revision,
         CASE WHEN typeof(schema_version) = 'integer' THEN schema_version END AS schema_version,
         length(CAST(payload AS BLOB)) AS payload_bytes,
         CASE WHEN typeof(payload) = 'text' AND length(CAST(payload AS BLOB)) <= ?
           THEN payload END AS payload,
         CASE WHEN typeof(checksum) = 'text' AND length(CAST(checksum AS BLOB)) = 8
           THEN checksum END AS checksum
       FROM snapshots AS legacy_snapshot WHERE legacy_snapshot.project_id = ?
       ORDER BY legacy_snapshot.revision DESC LIMIT 1`,
    )
    .get(MAX_LEGACY_SNAPSHOT_BYTES, projectId) as
    | {
        readonly revision: unknown;
        readonly schema_version: unknown;
        readonly payload_bytes: unknown;
        readonly payload: unknown;
        readonly checksum: unknown;
      }
    | undefined;
  if (snapshotRow === undefined) return { ok: true, value: undefined };
  if (!Number.isSafeInteger(snapshotRow.revision)) {
    return folderError('damaged', 'Legacy snapshot row is malformed.');
  }
  if (
    typeof snapshotRow.payload_bytes === 'number' &&
    snapshotRow.payload_bytes > MAX_LEGACY_SNAPSHOT_BYTES
  ) {
    return folderError('unsupported', 'Legacy snapshot exceeds the migration size limit.');
  }
  if (typeof snapshotRow.payload !== 'string') {
    return folderError('damaged', 'Legacy snapshot row is malformed.');
  }
  if (!isLegacyChecksum(snapshotRow.checksum)) {
    return folderError('damaged', 'Legacy snapshot checksum is malformed or unsupported.');
  }
  if (snapshotRow.schema_version !== 0 && snapshotRow.schema_version !== 1) {
    return folderError(
      'unsupported',
      `Legacy snapshot schema_version ${String(snapshotRow.schema_version)} is unsupported.`,
    );
  }
  const parsedSnapshot = parseJsonRecord(snapshotRow.payload, 'snapshots.payload');
  if (!parsedSnapshot.ok) return parsedSnapshot;
  const payload = parsedSnapshot.value;
  if (legacyPersistenceChecksum(payload) !== snapshotRow.checksum) {
    return folderError('damaged', 'Legacy snapshot checksum mismatch.');
  }
  if (payload['schemaVersion'] !== snapshotRow.schema_version) {
    return folderError('damaged', 'Legacy snapshot schema version does not match its payload.');
  }
  if (payload['id'] !== projectId) {
    return folderError(
      'wrong-project',
      'Legacy snapshot project ID does not match the requested project UUID.',
    );
  }

  const transactions = hasTransactionsTable
    ? readLegacyTransactions(db, projectId, snapshotRow.revision as number)
    : { ok: true as const, value: [] };
  if (!transactions.ok) return transactions;

  if (snapshotRow.schema_version === 1) {
    const diagnostics = validateJoyProjectV1(payload);
    if (diagnostics.length > 0) {
      return folderError(
        'damaged',
        `Legacy snapshot visual document failed validation: ${diagnostics[0]!.message}`,
      );
    }
    if (transactions.value.length > 0) {
      return folderError(
        'unsupported',
        'Legacy visual snapshot has pending transactions that cannot be replayed.',
      );
    }
    return folderError('unsupported', 'Legacy visual snapshot has no proven timeline companion.');
  }

  let timeline = payload as unknown as SpikeProject;
  const initialDiagnostics = validateSpikeProject(timeline);
  if (initialDiagnostics.length > 0) {
    return folderError(
      'damaged',
      `Legacy snapshot timeline document failed validation: ${initialDiagnostics[0]!.message}`,
    );
  }
  for (const transaction of transactions.value) {
    try {
      timeline = applyTransaction(timeline, transaction as unknown as CommandTransaction).project;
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
  // A timeline alone cannot prove the independently editable visual document.
  return folderError('unsupported', 'Legacy timeline snapshot has no proven visual companion.');
}

function readLegacyTransactions(
  db: DatabaseSync,
  projectId: string,
  snapshotRevision: number,
): FolderResult<readonly Record<string, unknown>[]> {
  // The caller supplies an immutable verified backup. Bound its row count and
  // total payload before materializing the selected transactions in JS.
  const totals = db
    .prepare(
      `SELECT count(*) AS row_count,
       coalesce(sum(CASE WHEN typeof(payload) = 'text' THEN length(CAST(payload AS BLOB)) ELSE 0 END), 0) AS payload_bytes
     FROM (SELECT payload FROM transactions WHERE project_id = ? AND revision > ?
       ORDER BY revision ASC LIMIT ?)`,
    )
    .get(projectId, snapshotRevision, MAX_LEGACY_REPLAY_TRANSACTIONS + 1) as {
    readonly row_count: number;
    readonly payload_bytes: number;
  };
  if (
    totals.row_count > MAX_LEGACY_REPLAY_TRANSACTIONS ||
    totals.payload_bytes > MAX_LEGACY_REPLAY_BYTES
  ) {
    return folderError('unsupported', 'Legacy transaction replay exceeds the migration limit.');
  }

  const rows = db
    .prepare(
      `SELECT CASE WHEN typeof(revision) = 'integer' THEN revision END AS revision,
       CASE WHEN typeof(payload) = 'text' AND length(CAST(payload AS BLOB)) <= ?
         THEN payload END AS payload,
       CASE WHEN typeof(checksum) = 'text' AND length(CAST(checksum AS BLOB)) = 8
         THEN checksum END AS checksum
     FROM transactions WHERE project_id = ? AND revision > ? ORDER BY revision ASC LIMIT ?`,
    )
    .all(
      MAX_LEGACY_REPLAY_BYTES,
      projectId,
      snapshotRevision,
      MAX_LEGACY_REPLAY_TRANSACTIONS + 1,
    ) as Array<{
    readonly revision: unknown;
    readonly payload: unknown;
    readonly checksum: unknown;
  }>;
  if (rows.length > MAX_LEGACY_REPLAY_TRANSACTIONS) {
    return folderError('unsupported', 'Legacy transaction replay exceeds the migration limit.');
  }
  const transactions: Record<string, unknown>[] = [];
  for (const row of rows) {
    if (!Number.isSafeInteger(row.revision) || typeof row.payload !== 'string') {
      return folderError('damaged', 'Legacy transaction row is malformed.');
    }
    if (!isLegacyChecksum(row.checksum)) {
      return folderError('damaged', 'Legacy transaction checksum is malformed or unsupported.');
    }
    const parsed = parseJsonRecord(row.payload, 'transactions.payload');
    if (!parsed.ok) return parsed;
    if (legacyPersistenceChecksum(parsed.value) !== row.checksum) {
      return folderError('damaged', 'Legacy transaction checksum mismatch.');
    }
    transactions.push(parsed.value);
  }
  return { ok: true, value: transactions };
}

function isLegacyChecksum(value: unknown): value is string {
  return typeof value === 'string' && value.length === 8 && LEGACY_CHECKSUM_RE.test(value);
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
    asset.kind === 'lut' &&
    asset.descriptor?.mimeType === 'application/x-cube' &&
    typeof asset.sha256 === 'string' &&
    typeof asset.bytes === 'number'
  )
    return folderError(
      'invalid-input',
      `Project LUT "${asset.id}" requires a supported original migration.`,
    );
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
    if (
      stat.isSymbolicLink() ||
      !stat.isFile() ||
      realpathSync(media.sourcePath) !== media.sourcePath
    ) {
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
  readonly sessionBaseline: SessionBaseline;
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
        if (!verifyFolderSessions(db, input.projectId, input.sessionBaseline))
          return folderError('changed', 'Migrated session records changed before publication.');
        const head = readSavedProjectHeadFromDatabase(db, input.projectId);
        if (head === undefined || head.revision !== input.expectedRevision) {
          return folderError(
            'damaged',
            'Migrated project head could not be read back after close.',
          );
        }
        const parity = verifyCanonicalProjectIdPositions(head.bundle, input.projectId);
        if (!parity.ok) return parity;
        const metadataRow = db
          .prepare('SELECT project_id FROM joy_folder_metadata LIMIT 1')
          .get() as { readonly project_id?: unknown } | undefined;
        if (metadataRow?.project_id !== input.projectId) {
          return folderError(
            'wrong-project',
            'Migrated folder metadata project_id lost canonical UUID parity.',
          );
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
          return folderError(
            'damaged',
            'Migrated folder provenance metadata is missing or invalid.',
          );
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
  catalog: SqliteProjectFolderCatalog,
  projectId: string,
  folderRoot: string,
  binding: ProjectFolderBinding,
  intent?: ProjectFolderMigrationIntent,
):
  | { readonly ok: true }
  | { readonly ok: false; readonly code: ProjectMigrationErrorCode; readonly message: string } {
  try {
    if (intent !== undefined) {
      const completed = catalog.completeMigration(intent, binding);
      if (!completed) {
        return {
          ok: false,
          code: 'catalog-conflict',
          message: `Catalog refused migration publication for "${projectId}"; existing catalog state was preserved.`,
        };
      }
    } else {
      const registration = catalog.register({ projectId, root: folderRoot, binding });
      if (registration.kind === 'conflict') {
        return {
          ok: false,
          code: 'catalog-conflict',
          message: `Catalog refused registration for "${projectId}"; existing catalog state was preserved.`,
        };
      }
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
  }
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

function parseJsonRecord(rawJson: string, label: string): FolderResult<Record<string, unknown>> {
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
      const read = readSync(fd, chunk, 0, Math.min(chunk.byteLength, stats.size - offset), offset);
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
  const real =
    tail.length === 0 ? deepestExistingReal : join(deepestExistingReal, ...tail.reverse());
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
      if (
        isSameOrInsidePath(backupPath, folderPath) ||
        isSameOrInsidePath(folderPath, backupPath)
      ) {
        return folderError(
          'unsafe-path',
          'backupDir cannot overlap with the migrated project folder.',
        );
      }
    }
    for (const catalogEntry of catalogPaths) {
      if (
        isSameOrInsidePath(catalogEntry, backupPath) ||
        isSameOrInsidePath(backupPath, catalogEntry)
      ) {
        return folderError(
          'unsafe-path',
          'catalogPath and its sidecars cannot overlap with the pre-migration backup directory.',
        );
      }
    }
  }

  for (const catalogEntry of catalogPaths) {
    for (const folderPath of folderRoots) {
      if (
        isSameOrInsidePath(catalogEntry, folderPath) ||
        isSameOrInsidePath(folderPath, catalogEntry)
      ) {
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
        if (
          isSameOrInsidePath(restoreCandidate, backupPath) ||
          isSameOrInsidePath(backupPath, restoreCandidate)
        ) {
          return folderError(
            'unsafe-path',
            'restoreDbPath and its sidecars cannot touch or overlap the pre-migration backup tree.',
          );
        }
      }
      for (const catalogEntry of catalogPaths) {
        if (
          isSameOrInsidePath(restoreCandidate, catalogEntry) ||
          isSameOrInsidePath(catalogEntry, restoreCandidate)
        ) {
          return folderError(
            'unsafe-path',
            'restoreDbPath and its sidecars cannot alias the project folder catalog or its sidecars.',
          );
        }
      }
      for (const folderPath of folderRoots) {
        if (
          isSameOrInsidePath(restoreCandidate, folderPath) ||
          isSameOrInsidePath(folderPath, restoreCandidate)
        ) {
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
    if (
      sidecarStat.isSymbolicLink() ||
      !sidecarStat.isFile() ||
      sidecarStat.nlink > 1n ||
      matchesProtectedInode(sidecarStat)
    ) {
      return folderError(
        'unsafe-path',
        `Restore destination sidecar "${sidecarPath}" is a symlink, hardlink, or non-regular file; rollback refused without modifying disk or catalog.`,
        recovery('Choose a fresh --restore-db path away from active or linked SQLite sidecars.'),
      );
    }
    return folderError(
      'busy',
      `Restore destination has existing SQLite sidecar "${sidecarPath}" (active or uncheckpointed state); rollback refused rather than deleting or overwriting live data.`,
      recovery(
        'Choose a fresh --restore-db path instead of targeting a database with active or uncheckpointed sidecars.',
      ),
    );
  }

  const existing = lstatSync(input.restoreDbPath, { bigint: true, throwIfNoEntry: false });
  if (existing === undefined) {
    const parentDir = dirname(input.restoreDbPath);
    const parentStat = lstatSync(parentDir, { bigint: true, throwIfNoEntry: false });
    if (parentStat !== undefined) {
      if (parentStat.isSymbolicLink() || !parentStat.isDirectory()) {
        return folderError(
          'unsafe-path',
          `Restore parent directory "${parentDir}" is a symlink or non-directory.`,
          recovery('Choose a fresh --restore-db path inside a new isolated directory.'),
        );
      }
      let existingEntries: string[];
      try {
        existingEntries = readdirSync(parentDir);
      } catch (error) {
        return folderError(
          'busy',
          `Restore parent directory "${parentDir}" cannot be inspected: ${errorMessage(error)}`,
          recovery('Choose a fresh non-existent parent directory for --restore-db.'),
        );
      }
      if (existingEntries.length > 0) {
        return folderError(
          'busy',
          `Restore destination directory "${parentDir}" already contains files owned by another process or state; rollback refused without overwriting.`,
          recovery('Choose a fresh --restore-db path inside a brand-new directory.'),
        );
      }
    }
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
      recovery(
        'Choose a fresh --restore-db path that does not target a JOY folder or catalog database.',
      ),
    );
  }

  return folderError(
    'exists',
    `Restore destination "${input.restoreDbPath}" already exists; replacement is not supported.`,
    recovery('Choose a fresh --restore-db path; existing files are never replaced.'),
  );
}

function verifyCatalogWritableBeforeMutation(catalogPath: string): FolderResult<true> {
  const resolved = resolveRealpathPreservingTail(catalogPath);
  if (resolved.hasSymlinkOrAlias) {
    return folderError(
      'unsafe-path',
      `Catalog path "${catalogPath}" traverses a symbolic link or alias.`,
    );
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
    return folderError(
      'busy',
      `Catalog database "${catalogPath}" is not writable: ${errorMessage(error)}`,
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
  readonly intentSourceIdentity?: string;
  readonly intentBackupDigest?: string;
  readonly intentPhase?: string;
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
    const intent = catalog.getMigrationIntentRecord(projectId);
    const disposition = catalog.projectDisposition(projectId);
    if (disposition.kind === 'pending') {
      return folderError(
        'recovery',
        `Catalog has an incomplete creation reservation for "${projectId}".`,
      );
    }
    if (disposition.kind === 'trashed') {
      return folderError(
        'wrong-project',
        `Migrated project "${projectId}" is currently in trash (${disposition.trashId}); restore it before rolling back migration.`,
      );
    }
    if (disposition.kind === 'unbound') {
      return {
        ok: true,
        value: {
          bound: false,
          ...(intent === undefined
            ? {}
            : {
                intentSourceIdentity: intent.sourceIdentity,
                intentBackupDigest: intent.backupDigest,
                intentPhase: intent.phase,
              }),
        },
      };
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
        ...(disposition.record.binding === undefined
          ? {}
          : { binding: disposition.record.binding }),
        ...(intent === undefined
          ? {}
          : {
              intentSourceIdentity: intent.sourceIdentity,
              intentBackupDigest: intent.backupDigest,
              intentPhase: intent.phase,
            }),
      },
    };
  } catch (error) {
    return folderError(
      'damaged',
      `Cannot inspect catalog "${catalogPath}": ${errorMessage(error)}`,
    );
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
  readonly sessionBaseline: SessionBaseline;
  readonly expectedSourceFormat: LegacyProjectSourceFormat;
  readonly expectedBundle: ProjectDocumentBundle;
  readonly expectedLegacyProjectDocument?: ExtractedLegacyProject['legacyProjectDocument'];
  readonly expectedMediaBindings: readonly ExpectedMediaBinding[];
}): Promise<FolderResult<{ readonly handle: ProjectFolderHandle; readonly revision: string }>> {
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
  let retainHandle = false;
  try {
    const provenanceCheck = await withProjectFolderOperation(
      reopened.value,
      input.projectId,
      false,
      (db) => {
        const tableExists = (name: string): boolean =>
          db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = ?").get(name) !==
          undefined;
        const tableCount = (name: string): number =>
          (
            db.prepare(`SELECT COUNT(*) AS count FROM "${name}"`).get() as {
              readonly count: number;
            }
          ).count;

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
        const expectedPolicyHash = createHash('sha256')
          .update(MIGRATION_POLICY_DIGEST, 'utf8')
          .digest('hex');
        const expectedOperationHash = createHash('sha256')
          .update(expectedMigrationDigest, 'utf8')
          .digest('hex');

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
          .get(input.projectId) as
          { readonly revision: string; readonly bundle_json: string } | undefined;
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
        const actualBundleDigest = createHash('sha256')
          .update(headRow.bundle_json, 'utf8')
          .digest('hex');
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

        if (!verifyFolderSessions(db, input.projectId, input.sessionBaseline)) {
          return folderError(
            'changed',
            'Folder sessions differ from the verified backup. Rollback refused.',
            editRecovery('Session changes detected.'),
          );
        }
        const sessionTables = db
          .prepare(
            "SELECT name FROM sqlite_schema WHERE type = 'table' AND name LIKE 'joy_code_session_%'",
          )
          .all() as Array<{ readonly name: string }>;
        for (const sessionTable of sessionTables) {
          if (
            !SESSION_MIGRATION_TABLES.some((table) => table === sessionTable.name) &&
            tableCount(sessionTable.name) > 0
          ) {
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
          return folderError(
            'damaged',
            `Folder "${input.folderRoot}" is missing joy_folder_assets table.`,
          );
        }
        const folderAssets = db
          .prepare(
            'SELECT asset_id, kind, sha256, bytes, relative_path FROM joy_folder_assets ORDER BY asset_id',
          )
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

        return { ok: true as const, value: receiptRow.resulting_revision };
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
    retainHandle = true;
    return { ok: true, value: { handle: reopened.value, revision: provenanceCheck.value.value } };
  } finally {
    if (scratchDir !== undefined) {
      try {
        rmSync(scratchDir, { recursive: true, force: true });
      } catch {
        // Best-effort temp scratch cleanup.
      }
    }
    if (!retainHandle) {
      try {
        await reopened.value.close();
      } catch {
        // Preserve prior verification result.
      }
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
  const ancestorDir = dirname(parentDir);
  if (ancestorDir !== parentDir) {
    mkdirSync(ancestorDir, { recursive: true });
  }
  const existingParent = lstatSync(parentDir, { bigint: true, throwIfNoEntry: false });
  if (existingParent === undefined) {
    try {
      mkdirSync(parentDir, { mode: 0o700 });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
        return folderError(
          'busy',
          `Restore parent directory "${parentDir}" was created concurrently by another process; rollback refused.`,
        );
      }
      return folderError(
        'io',
        `Cannot create restore directory "${parentDir}": ${errorMessage(error)}`,
      );
    }
  } else {
    if (
      existingParent.isSymbolicLink() ||
      !existingParent.isDirectory() ||
      readdirSync(parentDir).length > 0
    ) {
      return folderError(
        'busy',
        `Restore destination directory "${parentDir}" is not an empty isolated directory.`,
      );
    }
  }
  const parentCheck = resolveRealpathPreservingTail(parentDir);
  if (parentCheck.hasSymlinkOrAlias) {
    return folderError(
      'unsafe-path',
      `Restore parent directory "${parentDir}" traverses a symbolic link or path alias.`,
    );
  }
  const stageDir = mkdtempSync(join(parentDir, '.joy-rollback-stage-'));
  let stageIdentity: BigIntStats | undefined;
  const stagedPath = join(stageDir, 'restored.sqlite');
  try {
    stageIdentity = lstatSync(stageDir, { bigint: true });
    const noFollow = (constants as { readonly O_NOFOLLOW?: number }).O_NOFOLLOW ?? 0;
    const inFd = openSync(input.snapshotDbPath, constants.O_RDONLY | noFollow);
    const outFd = openSync(
      stagedPath,
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL,
      0o600,
    );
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
    unlinkSync(stagedPath);

    const finalStat = lstatSync(input.restoreDbPath, { bigint: true, throwIfNoEntry: false });
    if (
      finalStat === undefined ||
      finalStat.isSymbolicLink() ||
      !finalStat.isFile() ||
      finalStat.nlink !== 1n
    ) {
      return folderError(
        'unsafe-path',
        'Restored database destination failed final link/type verification.',
      );
    }
    if (hashRegularFileReadOnly(input.restoreDbPath) !== input.expectedSnapshotSha256) {
      return folderError('changed', 'Restored database digest verification failed after commit.');
    }
    return { ok: true, value: true };
  } catch (error) {
    return folderError('io', `Failed to restore legacy database: ${errorMessage(error)}`);
  } finally {
    try {
      const current = lstatSync(stageDir, { bigint: true });
      const realStage = realpathSync(stageDir);
      const realParent = realpathSync(parentDir);
      const normalizePath = (path: string) =>
        process.platform === 'win32' ? path.toLowerCase() : path;
      if (
        stageIdentity !== undefined &&
        stageIdentity.dev !== 0n &&
        stageIdentity.ino !== 0n &&
        current.isDirectory() &&
        !current.isSymbolicLink() &&
        current.dev === stageIdentity.dev &&
        current.ino === stageIdentity.ino &&
        normalizePath(dirname(realStage)) === normalizePath(realParent)
      ) {
        rmSync(realStage, { recursive: true, force: true });
      }
    } catch {
      // Best-effort stage cleanup.
    }
  }
}

function unregisterMigratedFolderFromCatalog(
  catalogPath: string,
  projectId: string,
  expectedRoot: string,
  expectedBinding: ProjectFolderBinding,
  expectedBackupDigest?: string,
): FolderResult<{ readonly unregistered: boolean; readonly root?: string }> {
  const catalog = new SqliteProjectFolderCatalog(catalogPath);
  try {
    const result = catalog.unregister(projectId, expectedRoot, expectedBinding, {
      allowPublishedMigration: true,
      ...(expectedBackupDigest === undefined ? {} : { expectedBackupDigest }),
    });
    if (result.kind === 'conflict') {
      return folderError(
        'changed',
        `Catalog pointer or folder binding for "${projectId}" changed before rollback completed (current root: "${result.existingRoot}").`,
      );
    }
    if (result.kind === 'missing') {
      return folderError(
        'changed',
        `Catalog pointer for "${projectId}" disappeared before rollback completed.`,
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
