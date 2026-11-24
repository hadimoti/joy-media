/** @joy-media/project-persistence — local snapshots, logs, recovery, and locks (WP-01.2). */
export type {
  AutosaveState,
  PersistenceAdapter,
  RecoveryResult,
  ProjectStore,
  StoredSnapshot,
  StoredTransaction,
} from './persistence.js';
export {
  PersistenceError,
  InMemoryProjectStore,
  LocalProjectPersistence,
  ProjectLockManager,
} from './persistence.js';
export type { BrowserKeyValueStore } from './browser-store.js';
export { BrowserProjectStore } from './browser-store.js';
export type {
  EmittedProjectPackageV1,
  PortableMediaEntry,
  PortableProjectDocumentBundle,
  PortableProjectPackageV1,
  ProjectDocumentBundle,
} from './project-package.js';
export {
  LEGACY_PROJECT_PACKAGE_APP,
  PROJECT_PACKAGE_APP,
  PROJECT_PACKAGE_FORMAT,
  PROJECT_PACKAGE_SCHEMA_VERSION,
  parseProjectPackage,
  serializeProjectPackage,
} from './project-package.js';
