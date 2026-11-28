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
  readSavedProjectHead,
  readSavedProjectOperationReceipt,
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
