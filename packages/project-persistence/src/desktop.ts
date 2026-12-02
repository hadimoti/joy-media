/** Desktop-only filesystem persistence entry point. */

export {
  acquireAssetCatalogLock,
  createAssetCatalogLockToken,
  isLocalProcessAlive,
  ASSET_CATALOG_LOCK_POLL_MS,
  ASSET_CATALOG_LOCK_WAIT_MS,
  ASSET_CATALOG_STALE_LOCK_MS,
} from './asset-catalog-lock.js';
export type { AcquireAssetCatalogLockOptions } from './asset-catalog-lock.js';
export { JsonFileProjectStore } from './desktop-store.js';
export { SqliteProjectStore } from './sqlite-store.js';
export {
  PRE_MIGRATION_BACKUP_DB_FILENAME,
  PRE_MIGRATION_BACKUP_FORMAT,
  PRE_MIGRATION_BACKUP_MANIFEST_FILENAME,
  PRE_MIGRATION_BACKUP_MANIFEST_VERSION,
  SqliteBackupError,
  createPreMigrationSqliteBackup,
  verifyPreMigrationSqliteBackup,
} from './sqlite-backup.js';
export type {
  CreatePreMigrationSqliteBackupOptions,
  PreMigrationSqliteBackupResult,
  SqliteBackupArtifactRecord,
  SqliteBackupErrorCode,
  SqliteBackupManifest,
  VerifiedPreMigrationSqliteBackup,
  VerifyPreMigrationSqliteBackupOptions,
} from './sqlite-backup.js';
export {
  assertValidProjectHeadCommitRequest,
  InvalidProjectHeadInputError,
  MAX_PROJECT_HEAD_RESPONSE_BYTES,
  ProjectPackageImportAssetConflictError,
  ProjectHeadTrashedError,
  ProjectHeadPublicationInProgressError,
  ProjectHeadDuplicateTargetConflictError,
  ProjectHeadRequestConflictError,
  ProjectHeadRequestRetiredError,
  ProjectLifecycleConflictError,
  ProjectLifecycleUnsupportedError,
  readSavedProjectLifecycle,
  readSavedProjectLifecycleFromDatabase,
  readSavedProjectHead,
  readSavedProjectHeadFromDatabase,
  readSavedProjectOperationReceipt,
  readSavedProjectOperationReceiptFromDatabase,
  readProjectHeadRequestFromDatabase,
  readSavedProjectPackageImportPreflight,
  listSavedProjectHeads,
  SqliteProjectHeadStore,
  StaleProjectHeadError,
} from './project-head-store.js';
export type {
  ProjectHead,
  ProjectHeadCommitRequest,
  ProjectPackageImportRequest,
  ProjectPackageImportReceipt,
  ProjectHeadDuplicateRequest,
  ProjectHeadDuplicateResult,
  ProjectHeadReceipt,
  ProjectHeadStatus,
  ProjectLifecycleReceipt,
  ProjectLifecycleRequest,
  ProjectLifecycleState,
  SavedProjectLifecycle,
  ProjectHeadRequestLookup,
  SavedProjectPackageImportPreflight,
  ProjectHeadRetirementResult,
  SavedProjectHeadSummary,
} from './project-head-store.js';
export {
  deleteJoyCodeSessionProjectRowsInTransaction,
  SqliteJoyCodeSessionStore,
} from './joy-code-session-store.js';
export type {
  JoyCodeSessionCommitRequest,
  JoyCodeSessionCommitResult,
  JoyCodeSessionProjectCommitRequest,
  JoyCodeSessionProjectReadResult,
  JoyCodeSessionProjectRecord,
  JoyCodeSessionRecord,
  JoyCodeSessionScopedReadResult,
} from './joy-code-session-store.js';

export { resolveNativeProjectOriginal } from './native-project-original.js';
export type { NativeOriginalResolution } from './native-project-original.js';

export * from './profile-settings-store.js';

export { createProjectFolder, resumeProjectFolder, openProjectFolder, openProjectFolderDiscover, inspectProjectFolder, projectFolderName, withProjectFolderOperation, captureProjectFolderBinding, sameProjectFolderBinding } from './project-folder-store.js';
export type { ProjectFolderCreation, ProjectFolderBinding } from './project-folder-store.js';
export { importProjectFolderAsset, materializeProjectFolderAsset } from './project-folder-resolver.js';
export type { MaterializedFolderAsset } from './project-folder-resolver.js';
export { MAX_FOLDER_ORIGINAL_BYTES } from './project-folder-contract.js';
export type { FolderErrorCode, FolderResult, FolderRecovery, ProjectFolderHandle, FolderAsset,
  FolderAssetSource, FolderAssetQuery } from './project-folder-contract.js';

export { SqliteProjectFolderCatalog } from './project-folder-catalog.js';
export type { ProjectFolderCatalogRecord, ProjectFolderCatalogRegistration } from './project-folder-catalog.js';

export {
  migrateLegacyProjectToFolder,
  rollbackLegacyProjectMigration,
} from './project-folder-migration.js';
export type {
  LegacyProjectSourceFormat,
  MigrateLegacyProjectOptions,
  MigrateLegacyProjectResult,
  MigratedFolderProject,
  ProjectMigrationErrorCode,
  RollbackLegacyProjectOptions,
  RollbackLegacyProjectResult,
  RolledBackLegacyMigration,
} from './project-folder-migration.js';

export { createFolderProject, validateFolderProjectInitialOriginals } from './project-folder-create.js';
export type { CreateFolderProjectOptions, CreatedFolderProject, CreateFolderProjectResult } from './project-folder-create.js';

export { selectProjectFoldersDirectory } from './project-folder-location.js';
export type { ProjectFolderLocationInput } from './project-folder-location.js';

export { assertLegacyProjectAdmission, ProjectFolderLegacyAdmissionError } from './project-folder-admission.js';

export {
  MAX_PROJECT_PACKAGE_FILE_BYTES,
  MAX_PROJECT_PACKAGE_MEDIA_BYTES,
  ProjectPackageInspectionError,
  inspectProjectPackageFile,
  readVerifiedProjectPackageFile,
  readVerifiedSelectedProjectPackageFile,
} from './native-package-inspection.js';
export type {
  ProjectPackageInspection,
  VerifiedProjectPackageMedia,
  VerifiedProjectPackageFile,
  NativePackageSelectionStamp,
} from './native-package-inspection.js';

export {
  ProjectPackageUnpackError,
  validatePackageImportOptions,
  prepareImportPlan,
  deterministicAssetId,
  packageImportOperationDigest,
  prepareFolderProjectPackage,
} from './native-package-import-plan.js';
export type { PackageImportIdentityOptions } from './native-package-import-plan.js';
