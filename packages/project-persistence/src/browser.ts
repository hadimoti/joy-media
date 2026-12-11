/** Browser-safe persistence entry point. Desktop filesystem adapters are excluded. */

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

export { BROWSER_INVENTORY_LIMITS, inventoryBrowserSources } from './browser-source-inventory.js';
export type {
  BrowserInventoryDirectory,
  BrowserInventoryInput,
  BrowserInventoryLimits,
  BrowserInventoryResult,
  BrowserInventoryStorage,
} from './browser-source-inventory.js';

export { BROWSER_CAPTURE_LIMITS, captureBrowserSources } from './browser-source-capture.js';
export type {
  BrowserCaptureInput,
  BrowserCaptureLimits,
  BrowserCaptureResult,
} from './browser-source-capture.js';

export { compareBrowserCaptures } from './browser-source-comparison.js';
export type { BrowserCaptureComparison } from './browser-source-comparison.js';

export {
  createSyntheticBrowserManifest,
  compareSyntheticBrowserManifest,
} from './synthetic-browser-manifest.js';
export type {
  SyntheticBrowserManifest,
  SyntheticBrowserManifestResult,
  SyntheticBrowserManifestComparison,
} from './synthetic-browser-manifest.js';

export * from './profile-settings-contract.js';
