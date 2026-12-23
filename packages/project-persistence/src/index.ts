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
export { projectCommandBundle } from './project-command-projection.js';
export type {
  EmittedProjectPackageV1,
  PortableMediaEntry,
  PortableProjectDocumentBundle,
  PortableProjectPackageV1,
  ProjectDocumentBundle,
} from './project-package.js';
export {
  JOY_CODE_SESSION_CONTRACT_VERSION,
  JOY_CODE_SESSION_RECEIPT_LIMIT,
  JOY_CODE_SESSION_VALIDATION_MAX_BODY_CHARS,
  JOY_CODE_SESSION_VALIDATION_MAX_BYTES,
  JOY_CODE_SESSION_VALIDATION_MAX_EVENTS,
  JOY_CODE_SESSION_VALIDATION_MAX_MESSAGES,
  JOY_CODE_SESSION_VALIDATION_MAX_SESSIONS,
  isJoyCodeProjectSessionContract,
  isJoyCodeSessionEvent,
  isJoyCodeSessionReceiptCapacity,
  recoverJoyCodeSessionMessages,
  validateJoyCodeProjectSessionRecord,
} from './joy-code-session-validation.js';
export type {
  JoyCodeProjectSession,
  JoyCodeProjectSessionContract,
  JoyCodeSessionArtifactReference,
  JoyCodeSessionConversation,
  JoyCodeSessionConversationPart,
  JoyCodeSessionEntityReference,
  JoyCodeSessionEntityKind,
  JoyCodeSessionEvent,
  JoyCodeSessionEventKind,
  JoyCodeSessionMessage,
  JoyCodeSessionReceiptCapacity,
  JoyCodeSessionSummaryCode,
  JoyCodeSessionValidationResult,
} from './joy-code-session-validation.js';
export {
  LEGACY_PROJECT_PACKAGE_APP,
  PROJECT_PACKAGE_APP,
  PROJECT_PACKAGE_FORMAT,
  PROJECT_PACKAGE_SCHEMA_VERSION,
  parseProjectPackage,
  remapPortableProjectDocuments,
  serializeProjectPackage,
} from './project-package.js';

export * from './profile-settings-contract.js';
export * from './folder-duplicate-contract.js';
export {
  JOY_AGENT_POINTER_SCHEME,
  JOY_AGENT_POINTER_VERSION,
  createJoyAgentTimelinePointer,
  createJoyAgentTimelinePointerAtUs,
  encodeJoyAgentPointerUri,
  parseJoyAgentPointerUri,
  resolveJoyAgentTimelinePointer,
} from './joy-agent-pointer.js';
export type {
  CreateJoyAgentTimelinePointerInput,
  JoyAgentFrameRegion,
  JoyAgentPointerResolution,
  JoyAgentTimelinePointer,
} from './joy-agent-pointer.js';
export {
  EXTERNAL_AGENT_SLOT_IDS,
  EXTERNAL_AGENT_SLOT_RECORD_VERSION,
  parseExternalAgentSlotConfig,
  serializeExternalAgentSlotConfig,
  validateExternalAgentSlotBinding,
} from './external-agent-slot-store.js';
export type {
  ExternalAgentCliConfigDocument,
  ExternalAgentSlotBinding,
  ExternalAgentSlotRoleId,
  ExternalAgentSlotValidationResult,
} from './external-agent-slot-store.js';
