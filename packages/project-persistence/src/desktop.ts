/** Desktop-only filesystem persistence entry point. */

export { createPreparedEditPlan, digestPreparedEditIntent } from './prepared-edit-digest.js';
export {
  compilePreparedTrackColor,
  preparedTrackColorCommand,
  PreparedTrackColorPreviewError,
  validatePreparedTrackColorPlan,
} from './prepared-track-color.js';
export type {
  PreparedTrackColorOperation,
  PreparedTrackColorPlan,
} from './prepared-track-color.js';
export {
  executePreparedEdit,
  PreparedEditError,
  PREPARED_EDIT_POLICY,
} from './prepared-edit-execution.js';
export { compileTitleInsertion, type TextInsertTemplateOperation } from './prepared-title.js';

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
  executeSqliteProjectCommand,
  readSqliteProjectCommandReceipt,
  readExactSqliteProjectCommandReceipt,
  undoSqliteProjectCommand,
  redoSqliteProjectCommand,
} from './command-head-writer.js';
export type { ProjectCommandHistoryRequest } from './command-head-writer.js';
export { validateCommandEnvelope } from '@joy-media/commands';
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
  isJoyCodeSessionReceiptLimit,
  SqliteJoyCodeSessionStore,
} from './joy-code-session-store.js';
export type {
  ExternalAgentSlotReadResult,
  ExternalAgentSlotSaveRequest,
  ExternalAgentSlotSaveResult,
  JoyCodeSessionCommitRequest,
  JoyCodeSessionCommitResult,
  JoyCodeSessionProjectCommitRequest,
  JoyCodeSessionProjectReadResult,
  JoyCodeSessionProjectRecord,
  JoyCodeSessionReceiptCapacity,
  JoyCodeSessionRecord,
  JoyCodeSessionScopedReadResult,
} from './joy-code-session-store.js';

export { resolveNativeProjectOriginal } from './native-project-original.js';
export type { NativeOriginalResolution } from './native-project-original.js';

export * from './profile-settings-store.js';

export {
  createProjectFolder,
  resumeProjectFolder,
  openProjectFolder,
  openProjectFolderDiscover,
  inspectProjectFolder,
  readBoundProjectFolderWalSnapshot,
  projectFolderName,
  withProjectFolderOperation,
  captureProjectFolderBinding,
  projectDirectoryIdentity,
  resolveNonSymlinkRealPath,
  sameCanonicalRealPath,
  sameProjectFolderBinding,
} from './project-folder-store.js';
export type { ProjectFolderCreation, ProjectFolderBinding } from './project-folder-store.js';
export {
  commitWithStockOriginals,
  recoverStockParts,
  STOCK_FOLDER_ID,
  type PendingStockOriginal,
} from './stock-original-transaction.js';
export {
  importProjectFolderAsset,
  materializeProjectFolderAsset,
} from './project-folder-resolver.js';
export type { MaterializedFolderAsset } from './project-folder-resolver.js';
export { MAX_FOLDER_ORIGINAL_BYTES } from './project-folder-contract.js';
export type {
  FolderErrorCode,
  FolderResult,
  FolderRecovery,
  ProjectFolderHandle,
  FolderAsset,
  FolderAssetSource,
  FolderAssetQuery,
} from './project-folder-contract.js';

export { SqliteProjectFolderCatalog } from './project-folder-catalog.js';
export type {
  ProjectFolderCatalogRecord,
  ProjectFolderCatalogRegistration,
  ProjectFolderTrashRecord,
  ProjectLibraryIndexRecord,
} from './project-folder-catalog.js';

export {
  LEGACY_PROJECT_FENCE_METADATA_TABLE,
  readLegacyProjectFenceMetadata,
  verifyLegacyProjectFenceIntegrity,
} from './legacy-migration-fence.js';
export type {
  LegacyFenceMigrationState,
  LegacyProjectFenceMetadata,
} from './legacy-migration-fence.js';
export {
  migrateLegacyProjectToFolder,
  rollbackLegacyProjectMigration,
} from './project-folder-migration.js';
export type {
  LegacyProjectSourceFormat,
  MigrateLegacyProjectOptions,
  MigrateLegacyProjectResult,
  MigratedFolderProject,
  PreservedMigrationGenerations,
  ProjectMigrationErrorCode,
  RollbackLegacyProjectOptions,
  RollbackLegacyProjectResult,
  RolledBackLegacyMigration,
} from './project-folder-migration.js';

export {
  createFolderProject,
  validateFolderProjectInitialOriginals,
} from './project-folder-create.js';
export type {
  CreateFolderProjectOptions,
  CreatedFolderProject,
  CreateFolderProjectResult,
} from './project-folder-create.js';

export {
  assertCanonicalSubtreeSafe,
  duplicateProjectFolder,
  moveProjectFolder,
  renameProjectFolder,
  rewriteStagedProjectDatabaseIdentity,
  selectProjectFoldersDirectory,
  validateProjectFolderBoundaryPath,
  validateProjectFolderSegment,
} from './project-folder-location.js';
export type {
  CanonicalBoundaryResult,
  DuplicateProjectFolderOptions,
  DuplicatedProjectFolder,
  MoveProjectFolderOptions,
  ProjectFolderLocationInput,
  RelocatedProjectFolder,
  RenameProjectFolderOptions,
  ValidateBoundaryOptions,
} from './project-folder-location.js';

export {
  rewriteProjectBundleIdentity,
  rewriteProjectDocumentRowIdentity,
  verifyCanonicalProjectIdPositions,
} from './project-bundle-identity.js';
export type { RewriteBundleIdentityOptions } from './project-bundle-identity.js';

export {
  assertLegacyProjectAdmission,
  hasLegacyProjectIdentity,
  ProjectFolderLegacyAdmissionError,
} from './project-folder-admission.js';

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
export {
  connectPairedEdit,
  isPairedEditHandoff,
  pairedEditFrame,
  readPairedEditFrame,
  readPairedEditHandoff,
  PAIRED_EDIT_DEADLINE_MS,
  PAIRED_EDIT_OFFER_LIFETIME_MS,
  PAIRED_EDIT_REFUSAL,
  PAIRED_EDIT_SESSION_ID,
  PairedEditTransportError,
  type PairedEditHandoff,
} from './paired-edit-wire.js';
