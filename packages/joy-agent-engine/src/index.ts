/** Stable package identity used in diagnostics and release checks. */
export const PACKAGE_NAME = '@joy-media/joy-agent-engine' as const;

export {
  MAX_TELEGRAM_PLAN_OPERATIONS,
  MAX_TELEGRAM_SNAPSHOT_BYTES,
  TELEGRAM_EDIT_PLAN_VERSION,
  TELEGRAM_EDIT_PLANNING_SYSTEM_PROMPT,
  buildTelegramCompositionSnapshot,
  buildTelegramEditProposalPresentation,
  classifySingleOperationKind,
  classifyTimelineEdit,
  computeTimelineBundleDiff,
  extractOperationKinds,
  formatTelegramEditPlanningPrompt,
  formatTimecodeUs,
  isDestructiveTimelineOperationRequest,
  parseTelegramEditPlanOutput,
  validateTelegramCompositionSnapshotJson,
  type ParseTelegramEditPlanResult,
  type TelegramCompositionPublicSnapshotV1,
  type TelegramEditProposalPresentation,
  type TelegramParsedEditPlanEnvelope,
  type TelegramTrustedCompositionSnapshot,
  type TimelineBundleDiffMetrics,
  type TimelineEditRiskClassification,
  type TimelineEditRiskLevel,
} from '@joy-media/agent-tools';
export type {
  JoyAgentActivityEvent,
  JoyAgentCapabilityEvent,
  JoyAgentCancelledEvent,
  JoyAgentCompletedEvent,
  JoyAgentErrorCode,
  JoyAgentEventBase,
  JoyAgentFailedEvent,
  JoyAgentPhase,
  JoyAgentProposalEvent,
  JoyAgentRunRequest,
  JoyAgentSafeError,
  JoyAgentSafeEvent,
  JoyAgentSurface,
  JoyAgentTaskKind,
  JoyAgentTextDeltaEvent,
  JoyAgentToolRequestEvent,
  JoyAgentUsageAccuracy,
  JoyAgentUsageEvent,
} from './contracts.js';
export {
  JOY_AGENT_CAPABILITIES,
  JOY_AGENT_ERROR_CODES,
  JOY_AGENT_PHASES,
  JOY_AGENT_PROTOCOL_VERSION,
  JOY_AGENT_SURFACES,
  JOY_AGENT_TASK_KINDS,
  JOY_AGENT_USAGE_ACCURACIES,
  isJoyAgentSafeEvent,
  parseJoyAgentSafeEvent,
} from './contracts.js';
export type { JoyAgentLimits } from './limits.js';
export {
  DEFAULT_JOY_AGENT_LIMITS,
  clampJoyAgentLimits,
  joyAgentLimitsFromPolicy,
} from './limits.js';
export type {
  JoyAgentAdapterKind,
  JoyAgentApprovalClockState,
  JoyAgentApprovalResolution,
  JoyAgentBudgetDelta,
  JoyAgentBudgetLedgerOptions,
  JoyAgentBudgetLedgerSnapshot,
  JoyAgentBudgetPolicy,
  JoyAgentBudgetPolicyInput,
  JoyAgentBudgetUsageInput,
  JoyAgentExecutionMode,
  JoyAgentPermissionClass,
  JoyAgentPermissionDecision,
  JoyAgentPermissionPolicy,
  JoyAgentPolicyErrorCode,
  JoyAgentPublicUsage,
  ResolveJoyAgentPolicyOptions,
} from './policy.js';
export {
  CEILING_JOY_AGENT_POLICY,
  DEFAULT_JOY_AGENT_POLICY,
  DEFAULT_PREVIEW_PERMISSION_POLICY,
  JOY_AGENT_ADAPTER_KINDS,
  JOY_AGENT_ADAPTER_OUTPUT_TOKEN_CEILINGS,
  JOY_AGENT_EXECUTION_MODES,
  JOY_AGENT_PERMISSION_CLASSES,
  JOY_AGENT_POLICY_VERSION,
  STRATA_LOCAL_HARD_MAX_OUTPUT_TOKENS,
  SUGGEST_ONLY_PERMISSION_POLICY,
  JoyAgentApprovalClock,
  JoyAgentBudgetLedger,
  JoyAgentPolicyError,
  adapterOutputTokenCeiling,
  assertJoyAgentPermission,
  clampOutputTokensForAdapter,
  classifyPermissionClassByName,
  createJoyAgentBudgetLedger,
  createJoyAgentPermissionPolicy,
  evaluateJoyAgentPermission,
  resolveJoyAgentPolicy,
} from './policy.js';
export {
  createChatGptResponsesFetch,
  prepareChatGptModels,
  readChatGptModels,
  type ChatGptFetch,
  type ChatGptModelEntry,
  type ChatGptOutcome,
  type ChatGptPreparedCall,
  type ChatGptUsage,
} from './chatgpt-responses.js';
export {
  redactUnknownValue,
  classifyJoyAgentError,
  isJoyAgentErrorCode,
  joyAgentErrorMessage,
  toSafeJoyAgentError,
} from './redaction.js';
export type {
  AcpAgentId,
  AcpHarnessProviderConfig,
  AcpHarnessProviderConfigInput,
  AcpWriteApprovalPolicy,
  ByokBearerTokenAuth,
  ByokSessionConfig,
  ByokSessionConfigInput,
  ByokSessionStatus,
  JoyProviderMode,
  ProviderMode,
} from './provider-config.js';
export {
  ACP_AGENT_IDS,
  OPENROUTER_BASE_URL,
  ProviderConfigError,
  isAcpAgentId,
  normalizeAcpHarnessProviderConfig,
  normalizeByokSessionConfig,
  normalizeCustomBaseUrl,
  safeByokSessionStatus,
} from './provider-config.js';
export type { JoyFetch } from './provider.js';
export {
  DEFAULT_PROVIDER_RESPONSE_BYTES,
  createHardenedFetch,
  createJoyAgentProvider,
} from './provider.js';
export type {
  CreateJoyAgentToolsOptions,
  JoyAgentRunBudgetGuard,
  JoyAgentToolBridge,
  JoyAgentToolMetadata,
  JoyAgentToolName,
  JoyDocumentOperation,
  JoyTimelineOperation,
} from './tools.js';
export {
  JOY_AGENT_TOOL_METADATA,
  JoyAgentBudgetError,
  ReadConcurrencyGate,
  createJoyAgentRunBudgetGuard,
  createJoyAgentTools,
  parseJoyDocumentOperations,
  parseJoyTimelineOperations,
  validateOperationDependencies,
} from './tools.js';
export {
  composeAgentInstructions,
  JOY_AGENT_INSTRUCTIONS,
  JoyAgentEngine,
  probeJoyAgentModel,
  type JoyAgentEngineOptions,
  type JoyAgentProbeResult,
  type JoyAgentRunResult,
  type JoyAgentSlotSettings,
} from './engine.js';

export * from './joy-code-stream-contract.js';
export { beginScopedStream } from './scoped-stream-client.js';
export { ProviderSseDecoder, type ProviderSseEvent } from './provider-sse.js';
export {
  PrivateToolAssembly,
  type PrivateProviderPart,
  type AdmittedTool,
} from './private-tool-assembly.js';
export * from './pause-protocol.js';
export type {
  CompactClosedContextInput,
  CompactClosedContextResult,
  ContinuationExpiryRecoveryInput,
  ContinuationExpiryRecoveryResult,
  JoyCompactionBudgetContext,
  JoyCompactionThresholdVerdict,
  JoyContextMessage,
  JoyPreservedApproval,
  JoyPreservedAuthority,
  JoyPreservedReceiptReference,
  OpenToolChainAnalysis,
} from './compaction.js';
export {
  DEFAULT_COMPACTION_MAX_SUMMARY_BYTES,
  DEFAULT_PRESERVE_RECENT_CLOSED_MESSAGES,
  JOY_COMPACTION_TRIGGER_RATIO,
  JOY_COMPACTION_VERSION,
  analyzeOpenToolCallChains,
  compactClosedContextChains,
  evaluateCompactionThreshold,
  extractPreservedAuthorityFromPublicSession,
  normalizePreservedAuthority,
  recoverFromExpiredContinuation,
} from './compaction.js';
export type {
  JoyHostRollbackPlan,
  JoyParityCancellationOutcome,
  JoyParityComparison,
  JoyParityDomain,
  JoyParityEnginePath,
  JoyParityHost,
  JoyParityMismatch,
  JoyParityNormalizedOutcome,
  JoyParityNormalizedProposal,
  JoyParityNormalizedReceipt,
  JoyParityReport,
  JoyParityScriptedStep,
  JoyParitySnapshot,
  JoyParityTraceInput,
  RunParitySuiteOptions,
} from './parity.js';
export {
  CANONICAL_PARITY_TRACES,
  JOY_PARITY_CONTRACT_VERSION,
  JOY_PARITY_DOMAINS,
  SnapshotReadWriteCoordinator,
  compareParityOutcomes,
  computeOperationDigest,
  executeCommonEngineParityTrace,
  runParitySuite,
} from './parity.js';
export type { HostSwitchEligibilityResult, JoyParityManifest } from './parity-manifest.js';
export {
  JOY_PARITY_MANIFEST_SCHEMA_VERSION,
  joyParityManifestSchema,
  parseJoyParityManifest,
  validateHostSwitchEligibility,
} from './parity-manifest.js';
export type {
  DeferredAgentCapability,
  HostPortExecutionContext,
  HostPortRunRequest,
  HostPortRunResult,
  HostPortSwitchVerdict,
  JoyHostEnginePortOptions,
  RetainedHostCapability,
} from './host-port.js';
export {
  DEFERRED_AGENT_CAPABILITIES,
  DeferredCapabilityError,
  JoyHostEnginePort,
  RETAINED_HOST_CAPABILITIES,
  assertNonDeferredCapability,
  isDeferredAgentCapability,
} from './host-port.js';
export type {
  ApprovedChangeBinding,
  CommitArbitrationOutcome,
  CommitAuthorizedActionKind,
  CommitExecutionAuthority,
  DurableCommitReceipt,
  RestrictedNonEditActionKind,
} from './commit-arbitration.js';
export { JoyHostCommitArbitrator } from './commit-arbitration.js';
export type {
  ConditionalReceiptUndoAuthority,
  ConditionalReceiptUndoOutcome,
  LiveHistoryHeadSnapshot,
  ReceiptUndoBinding,
  ReceiptUndoCardStatus,
  ReceiptUndoEligibility,
  ReceiptUndoPersistenceState,
  ReceiptUndoRefusalCode,
} from './receipt-undo.js';
export { JoyReceiptUndoCoordinator, evaluateReceiptUndoEligibility } from './receipt-undo.js';
export type {
  HostRollbackPreservedState,
  HostSwitchAcceptanceEvidence,
  HostSwitchAcceptanceEvidenceInput,
  HostSwitchPausePort,
  LegacyExecutorRetirementGateInput,
  LegacyExecutorRetirementGateVerdict,
  ReversibleHostRollbackResult,
  ReversibleHostSwitchQualification,
} from './host-switch-qualification.js';
export {
  buildHostSwitchAcceptanceEvidence,
  createDormantPauseProtocolPort,
  evaluateLegacyExecutorRetirementGate,
  evaluateReversibleHostSwitchQualification,
  executeReversibleHostRollback,
} from './host-switch-qualification.js';
export type {
  DesktopCliPauseParityReport,
  HostPauseParityTraceSummary,
  JoyCodePauseHostAdapter,
  JoyCodePauseWorkerBarrier,
  PauseDispatchAdmissionResult,
  PauseHostKind,
} from './pause-barrier.js';
export {
  createJoyCodePauseController,
  createJoyCodePauseHostAdapter,
  createJoyCodePauseWorkerBarrier,
  runDesktopCliPauseParityQualification,
} from './pause-barrier.js';
