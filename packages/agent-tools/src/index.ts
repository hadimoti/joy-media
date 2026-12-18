export const PACKAGE_NAME = '@joy-media/agent-tools' as const;

export {
  JOY_EDITOR_OPERATION_DEFINITIONS,
  JOY_MCP_ONLY_OPERATION_DEFINITIONS,
  JOY_MCP_OPERATION_DEFINITIONS,
  canAdvertiseOperation,
  createModelVisibleJoyCodeProposalParameters,
  getJoyEditorOperationDefinition,
  getJoyMcpOperationDefinition,
  listJoyEditorOperations,
  listModelVisibleJoyCodeOperationKinds,
  listModelVisibleJoyEditorOperationDefinitions,
  listModelVisibleJoyMcpOperationDefinitions,
} from './editor-operation-registry.js';
export type {
  CoverageStatus,
  JoyEditorOperationAccess,
  JoyEditorOperationDefinition,
  JoyEditorOperationDomain,
  JoyEditorOperationModelInputSchema,
  JoyEditorOperationPolicy,
  JoyEditorOperationPreview,
  JoyEditorOperationStatus,
  JoyEditorOperationSurface,
  JoyMcpOperationDefinition,
  OperationAccess,
  OperationEvidence,
} from './editor-operation-registry.js';
export { assertJoyEditorOperationDefinitions } from './editor-operation-definition.js';
export { discoverReadOnlyClipTargets } from './read-only-target-discovery.js';
export {
  createJoyEditorOperationDescriptor,
  listJoyOperationSurfaces,
  listJoyPreparedCliOperations,
} from './editor-operation-descriptor.js';
export {
  SPEED_CURVE_TOOL_CONTRACTS,
  previewSpeedCurveOperation,
  type SpeedCurveAdapterKind,
  type SpeedCurveAdapterPreviewResult,
  type SpeedCurveOperationContract,
} from './speed-curve-tools.js';
export type {
  JoyDesktopPreparedRoute,
  JoyEditorOperationDescriptor,
  JoyEditorOperationDescriptorContract,
  JoyOperationSurfaces,
} from './editor-operation-descriptor.js';

export type {
  CreativeSkillId,
  CreativeSkillCapability,
  CreativeEvidenceRequirement,
  CreativeSkillPrivacyRequirement,
  CreativeSkillProcedureCheckpoint,
  CreativeSkillBudget,
  CreativeSkillManifest,
  CreativeSkillValidationResult,
  CreativeSkillRuntime,
  CreativeSkillAvailability,
} from './creative-skill.js';
export {
  CREATIVE_SKILL_IDS,
  CREATIVE_SKILL_CAPABILITIES,
  CREATIVE_EVIDENCE_REQUIREMENTS,
  validateCreativeSkillManifest,
  resolveCreativeSkillAvailability,
} from './creative-skill.js';
export { CREATIVE_SKILLS, getCreativeSkill } from './creative-skills.js';

export type {
  ToolDefinition,
  ToolScope,
  ToolCapability,
  Precondition,
  CostEstimate,
  ToolResult,
  ToolDiff,
  JsonSchema,
  JsonValue,
} from './types.js';

export type {
  EditorContext,
  EditorContextExtras,
  ProjectSummary,
  SelectionContext,
  TimelineContext,
  CompositionSummary,
  CaptionContext,
  AudioContext,
  ProviderContext,
  ProviderSummary,
  ExportTargetContext,
  ContextOptions,
  CommandDispatcher,
  CommandDispatchResult,
  NormalizedMonitorBox,
  PointedContextRef,
  AgentContextPointedPayload,
  FormatPointedContextOptions,
  PointedContextImageAttachment,
} from './context.js';
export {
  buildEditorContext,
  timeUsToMs,
  msToTimeUs,
  normalizedBoxToStageBox,
  stageBoxToNormalizedBox,
  monitorBoxRefToBoxAt,
  pointedRefToChatPoint,
  pointedRefsToDraftMarks,
  draftBoxesAtTimeUs,
  sanitizePointedContextRefs,
  extractPointedContextImages,
  formatPointedContextPromptSection,
} from './context.js';

export type {
  PromptTextSegment,
  PromptReferenceImageCrop,
  PromptReferenceImageStage,
  PromptReferenceImage,
  PromptReference,
  PromptDisplay,
  PromptValidationResult,
} from './vendor/openfilm/prompt-reference.js';
export {
  PROMPT_REFERENCE_MARK,
  PROMPT_DISPLAY_MAX_CHARS,
  PROMPT_DISPLAY_MAX_REFERENCES,
  promptReferenceToken,
  splitPromptReferenceText,
  stripPromptReferenceTokens,
  validatePromptReference,
  isPromptReference,
  validatePromptDisplay,
  isPromptDisplay,
  buildPromptDisplay,
} from './vendor/openfilm/prompt-reference.js';

export type {
  StageBox,
  FilmRange,
  FilmRef,
  StudioRef,
  ClipKey,
  BoxAt,
  ChatPoint,
  DraftMarks,
  PictureMarks,
} from './vendor/openfilm/chat-marks.js';
export {
  BOX_AT_MS,
  NO_DRAFT,
  sameClip,
  chatPointOf,
  boxNow,
  draftMarksOf,
  draftNumbersOf,
  draftBoxesAt,
  samePictureMarks,
} from './vendor/openfilm/chat-marks.js';

export type { QueryTool } from './queries.js';
export {
  createFindClipTool,
  createFindActiveClipsTool,
  createSearchTranscriptTool,
  createGetAudioRegionsTool,
  createInspectPropertiesTool,
  createFindMissingAssetsTool,
  createEstimateImpactTool,
  createGetTimelineSummaryTool,
  createGetProviderCapabilitiesTool,
  createGetBrandConstraintsTool,
} from './queries.js';

export type { EditTool } from './edit-tools.js';
export {
  createInsertClipTool,
  createRemoveClipTool,
  createMoveClipTool,
  createTrimClipTool,
  createSplitClipTool,
  createJoinClipsTool,
  createSetGainTool,
  createSetPanTool,
  createSetMuteTool,
  createSetFadeTool,
  createAddEffectTool,
} from './edit-tools.js';

export type { ToolRegistry } from './registry.js';
export { createToolRegistry } from './registry.js';

export type {
  AgentEditPlan,
  AgentPlanStep,
  PlanEstimate,
  MoneyRange,
  DurationRange,
  Money,
  PlanStatus,
  ApprovalRequest,
  ApprovalReason,
  PrivacyImpact,
  PlanOptions,
} from './plan.js';
export { createPlan, validatePlan, addStepToPlan, updatePlanStatus } from './plan.js';

export type { AgentExecutionMode, ApprovalPolicy, ApprovalDecision } from './approval.js';
export {
  ALL_TOOL_CAPABILITIES,
  ApprovalEngine,
  createSuggestOnlyApprovalPolicy,
  createPreviewAndApprovePolicy,
  createAutoApplyLowRiskPolicy,
  createFullAutoWithinLimitsPolicy,
  createDefaultApprovalPolicy,
  createPermissiveApprovalPolicy,
  createStrictApprovalPolicy,
} from './approval.js';

export type { PlanEstimation } from './estimation.js';
export { estimatePlan, estimateStep, isPlanLocalOnly } from './estimation.js';

export type { PlanValidationResult, PlanError } from './plan-validation.js';
export {
  validatePlanStructure,
  validatePlanAgainstContext,
  validateStepDependencies,
} from './plan-validation.js';

export type { DryRunResult, DryRunStepResult, AggregateDiff } from './dry-run.js';
export { dryRunPlan } from './dry-run.js';

export type { ExecutionResult, ExecutionStepResult, ExecutionOptions } from './execution.js';
export { PlanExecutor, createDefaultExecutionOptions } from './execution.js';

export type { IdempotencyRecord, IdempotencyTracker } from './idempotency.js';
export { IdempotencyStore, createIdempotencyStore } from './idempotency.js';

export {
  generateTransactionLabel,
  generateStepLabel,
  formatTransactionLabel,
} from './transaction-naming.js';

export type { ExecutionOrder } from './execution-order.js';
export { resolveExecutionOrder, canStepExecute, getReadySteps } from './execution-order.js';

export type { VerificationResult, VerificationCheck } from './verification.js';
export {
  verifyAgentRun,
  verifyEntitiesExist,
  verifyNoInvalidOverlaps,
  verifyGeneratedAssetsDecode,
  verifyCaptionsWithinBounds,
  verifyAudioNotClipped,
  verifyNoMissingAssets,
  verifyUserIntentChecks,
} from './verification.js';

export type {
  AgentActor,
  AgentCommandEnvelope,
  EnvelopeOptions,
  EnvelopeValidation,
  ProjectRevisionId,
} from './envelope.js';
export {
  AGENT_COMMAND_SCHEMA_VERSION,
  createEnvelope,
  validateEnvelope,
  checkBaseRevision,
  RevisionConflictError,
} from './envelope.js';

export type {
  ShortenIntroRequest,
  ShortenIntroResult,
  ShortenIntroAnalysis,
} from './shorten-intro.js';
export { analyseShortenIntro } from './shorten-intro.js';

export type {
  AgentPropertyAnimationOperation,
  PropertyAnimationOperationValidation,
} from './property-animation-operations.js';
export { validatePropertyAnimationOperation } from './property-animation-operations.js';

export type {
  SpecialistScope,
  SpecialistContext,
  SpecialistDefinition,
  SpecialistBudget,
  SpecialistRunOptions,
  SpecialistRunResult,
  ChangeSetProposal,
  ProposedEdit,
  ProposalDomain,
  ProposalConflict,
  CombinedChangeSet,
  CombinedApprovalGrant,
  CommitCombinedOptions,
  CommitCombinedResult,
  DeniedSpecialist,
  FailedSpecialist,
} from './specialists.js';
export {
  runSpecialists,
  combineProposals,
  commitCombinedChangeSet,
  DEFAULT_SPECIALIST_BUDGET,
} from './specialists.js';
export {
  BUILT_IN_SPECIALISTS,
  CAPTION_AGENT,
  AUDIO_CLEANUP_AGENT,
  COLOR_REVIEW_AGENT,
  PACING_AGENT,
} from './specialists-builtin.js';

export type {
  AtomicApprovalGrant,
  AtomicRunOptions,
  AtomicRunResult,
  AtomicStepOutcome,
} from './atomic.js';
export { runPlanAtomically } from './atomic.js';

export type {
  AgentJobRequestTemplate,
  AsyncAgentRunOptions,
  AsyncAgentJobOutcome,
  AsyncAgentRunResult,
} from './async-jobs.js';
export { runPlanWithAsyncJobs } from './async-jobs.js';
export type { MaskAgentJobInput } from './masking-jobs.js';
export { createMaskAgentJobRequest } from './masking-jobs.js';

export type { AgentBranch, BranchComparison } from './branch.js';
export { BranchManager, createBranchManager } from './branch.js';

export type { RevertResult } from './revert.js';
export { revertAgentRun, findAgentTransactions, canRevertAgentRun } from './revert.js';

export type {
  JoyCodeOperationKind,
  JoyCodePlacementPreset,
  JoyCodePlanValidationError,
  JoyCodePlanValidationResult,
  JoyCodeValidationOptions,
  JoyCodePlanOperationV1,
  JoyStockImportAndPlaceOperationV1,
  JoyMcpOperation,
  JoyCodeTrimClipOperationV1,
  JoyCodeSplitClipOperationV1,
  JoyCodeMoveClipOperationV1,
  JoyCodeRemoveClipOperationV1,
  JoyCodeInsertExistingAssetOperationV1,
  JoyCodeInsertTemplateOperationV1,
  JoyCodeVisualObjectOutputRefV1,
  JoyCodeVisualObjectBindingRefV1,
  JoyCodeSetKeyframeOperationV1,
  JoyCodeRemoveKeyframeOperationV1,
  JoyCodeSetTextContentOperationV1,
  JoyCodeSetTextTemplateOperationV1,
  JoyCodeSetCaptionTextOperationV1,
  JoyCodeSetCaptionTimingOperationV1,
  JoyCodeSetCaptionTemplateOperationV1,
  JoyCodeSetCaptionBurnInOperationV1,
  JoyCodeAddTransitionOperationV1,
  JoyCodeRemoveTransitionOperationV1,
  JoyCodeModelPlanV1,
  JoyCodePlanProvenanceV1,
  JoyCodePlanProposalV1,
} from './joy-code-plan.js';
export {
  compileJoyCodeTransitionOperation,
  type JoyCodeTransitionOperationInput,
  type JoyCodeTransitionOperationResult,
} from './joy-code-transition-operations.js';
export type {
  AsyncJoyCodePlannerAdapter,
  JoyCodePlannerInputV1 as AsyncJoyCodePlannerInputV1,
} from './async-joy-code-adapter.js';
export type { JoyCodePlannerInputV1, JoyCodePlanFinalizerMetadata } from './async-joy-code-plan.js';
export { finalizeJoyCodePlan } from './async-joy-code-plan.js';
export {
  JOY_CODE_PLAN_SCHEMA_VERSION,
  JOY_CODE_OPERATION_KINDS,
  JOY_MCP_ONLY_OPERATION_KINDS,
  JOY_MCP_OPERATION_KINDS,
  JOY_CODE_PLACEMENT_PRESETS,
  JOY_CODE_PLAN_LIMITS,
  validateJoyCodeModelPlan,
  validateJoyCodePlanProposal,
  containsJoyCodeForbiddenData,
} from './joy-code-plan.js';
export type { JoyMcpOnlyOperationKind, JoyMcpOperationKind } from './joy-code-plan.js';

export type { AuditEntry, AuditAction } from './audit.js';
export { AuditTrail, createAuditTrail } from './audit.js';

export type { AgentMemory, AgentPreference } from './memory.js';
export { AgentMemoryManager, createAgentMemoryManager } from './memory.js';

export type {
  BenchmarkIntent,
  ValidationCheck,
  BenchmarkProject,
  BenchmarkMetrics,
  BenchmarkSuiteResult,
  PolicyLeakTestResult,
  PolicyViolation,
  EvaluationReport,
} from './benchmarks/index.js';

export {
  BENCHMARK_INTENTS,
  BENCHMARK_PROJECTS,
  BenchmarkRunner,
  createBenchmarkRunner,
  runLocalOnlyPolicyLeakTest,
  generateEvaluationReport,
  meetsBaseline,
  BASELINE_THRESHOLDS,
} from './benchmarks/index.js';

export type {
  CreativeBriefScope,
  DestinationPreset,
  InferenceConfidence,
  RecommendationRisk,
  RecommendationKind,
  RecommendationId,
  CreativeEvidenceRefV1,
  AssumptionV1,
  CapabilityGapV1,
  HumanDecisionV1,
  CreativeRecommendationV1,
  CreativeBriefRequestV1,
  InterpretedGoalV1,
  FactInferenceDistinctionV1,
  CreativeBriefV1,
  CreativeBriefInputV1,
  CreativeBriefOptions,
  BriefRequestValidationResult,
  BriefValidationResult,
} from './creative-brief.js';
export {
  DEFAULT_DETERMINISTIC_CLOCK,
  FORBIDDEN_PATTERNS,
  MAX_LENGTHS,
  RECOMMENDATION_KINDS,
  CREATIVE_BRIEF_SCOPES,
  DESTINATION_PRESETS,
  validateCreativeBriefRequest,
  validateCreativeBrief,
  containsForbiddenPattern,
  deepCheckForbiddenPatterns,
  createCreativeBrief,
  createCreativeBriefInput,
  verifyPersianPreservation,
  containsPersian,
} from './creative-brief.js';

export type {
  CreativeModelAdapter,
  ModelAdapterInputV1,
  ModelAdapterOutputV1,
} from './model-adapter.js';
export { isModelAdapterInputV1, isModelAdapterOutputV1 } from './model-adapter.js';

export type {
  CreativeBriefModelBindingV1,
  CreativeBriefModelContractV1,
  CreativeBriefCompletionInput,
  CreativeBriefContractErrorCode,
} from './creative-brief-contract.js';
export {
  CREATIVE_BRIEF_MODEL_CONTRACT_VERSION,
  CREATIVE_BRIEF_MODEL_PROMPT_MAX_CHARS,
  CREATIVE_BRIEF_MODEL_REQUEST_MAX_CHARS,
  CREATIVE_BRIEF_MODEL_ADAPTER_LABEL,
  CreativeBriefContractError,
  CREATIVE_BRIEF_REQUEST_TRUNCATED_CODE,
  buildCreativeBriefModelContract,
  buildCreativeBriefModelPrompt,
  completeCreativeBriefFromModelOutput,
} from './creative-brief-contract.js';

// ==========================================================================
// Async Runtime Contract - WP-37 S4-F6
// Production-facing exports only. Fake adapters are NOT exported.
// ==========================================================================

export type {
  AsyncCreativeModelAdapter,
  AsyncOutcomeCategory,
  AsyncOutcome,
  AsyncAdapterOptions,
  AuditEventSink,
} from './async-model-adapter.js';

// ==========================================================================
// Async Creative Brief Finalization - WP-37 S4-F7
// Production-facing async creative brief API.
// ==========================================================================

export type {
  AsyncCreativeBriefOptions,
  AsyncCreativeBriefOutcome,
  AsyncCreativeBriefInputOptions,
} from './async-creative-brief.js';
export {
  createAsyncCreativeBrief,
  createAsyncCreativeBriefWithOptions,
} from './async-creative-brief.js';
export {
  compileTextContentEdit,
  compileTextTemplateEdit,
  compileTextStyleEdit,
  type TextContentEditResult,
  type TextStyleEditOperation,
} from './editor-text-content.js';
export {
  JOY_MCP_DEFAULT_PROTOCOL_VERSION,
  JOY_MCP_ERROR_CODES,
  JOY_MCP_HOST_VERSION,
  JOY_MCP_MAX_MESSAGE_BYTES,
  JOY_MCP_SUPPORTED_PROTOCOL_VERSIONS,
  JOY_MCP_SCENE_TOOL_DEFINITIONS,
  JOY_MCP_SCENE_TOOL_NAMES,
  JOY_MCP_TOOL_NAMES,
  JoyMcpError,
  createJoyMcpServer,
  scrubMcpSecrets,
  utf8ByteLength,
  validateConfinedPathSyntax,
  validateJoyMcpOperation,
  type JoyMcpEditReceipt,
  type JoyMcpErrorCode,
  type JoyMcpGeometrySidecarCapability,
  type JoyMcpHostAdapter,
  type JoyMcpJobCancelReceipt,
  type JoyMcpProjectInspection,
  type JoyMcpProjectQuery,
  type JoyMcpProjectSnapshot,
  type JoyMcpProjectTargetsDiscoveryResult,
  type JoyMcpProtocolVersion,
  type JoyMcpRenderFormat,
  type JoyMcpRenderPreset,
  type JoyMcpRenderReceipt,
  type JoyMcpSceneInspectFrameInput,
  type JoyMcpSceneInspectFrameResult,
  type JoyMcpSceneToolHandlers,
  type JoyMcpSceneWriteHtmlInput,
  type JoyMcpSceneWriteHtmlResult,
  type JoyMcpServer,
  type JoyMcpServerOptions,
  type JoyMcpStockAssetItem,
  type JoyMcpStockProviderId,
  type JoyMcpStockProviderStatus,
  type JoyMcpStockTargetsDiscoveryResult,
  type JoyMcpTargetKind,
  type JoyMcpTargetsDiscoveryResult,
  type JoyMcpToolDefinition,
  type JoyMcpUndoReceipt,
} from './mcp-server.js';
