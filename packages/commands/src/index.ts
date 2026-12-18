/**
 * @joy-media/commands — command validation, inversion, transactions, undo/redo.
 *
 * WP-00.2 state: spike command set (insert/remove/move/trim/split/join/property)
 * over the spike project model, with atomic transactions and linear history.
 * The shared envelope carries actor, revision and request identity; the SQLite
 * head store provides durable replay. Desktop and CLI integration remain separate.
 */
export const PACKAGE_NAME = '@joy-media/commands' as const;
export {
  prepareSavedSpeedCurve,
  previewSavedSpeedCurve,
  type SavedSpeedCurveMode,
  type SavedSpeedCurvePreview,
  type SavedSpeedCurvePreviewResult,
  type SavedSpeedCurveRefusalCode,
} from './saved-speed-curve.js';
export {
  applyRetimeCompanionReconciliation,
  planRetimeCompanionReconciliation,
  undoRetimeCompanionReconciliation,
  type CompanionKeyframeTimeDomain,
  type RetimeCompanionApplyResult,
  type RetimeCompanionAudioFades,
  type RetimeCompanionBundle,
  type RetimeCompanionInverse,
  type RetimeCompanionKeyframe,
  type RetimeCompanionNestedOccurrence,
  type RetimeCompanionObjectRange,
  type RetimeCompanionPlanRefusal,
  type RetimeCompanionPlanResult,
  type RetimeCompanionPlanSuccess,
  type RetimeCompanionRefusalCode,
  type RetimeCompanionState,
  type RetimeCompanionTranscriptLink,
  type UnsupportedRetimeCompanion,
} from './retime-companion-reconciliation.js';
export { projectSlipClip } from './slip-clip-projection.js';
export {
  createLinkedRetimeExecutor,
  createLinkedRetimePlanner,
  type LinkedRetimeAuthority,
  type LinkedRetimeCommitResult,
  type LinkedRetimeCommitSuccess,
  type LinkedRetimePlanResult,
  type LinkedRetimePlanSuccess,
  type LinkedRetimePlannedMember,
  type LinkedRetimeRefusal,
  type LinkedRetimeRefusalCode,
  type LinkedRetimeReplayResult,
  type LinkedRetimeReplaySuccess,
  type LinkedRetimeRequest,
  type LinkedRetimeScope,
  type LinkedRetimeUndoReceipt,
  type TrustedLinkedRetimeGroup,
  type TrustedLinkedRetimeMember,
} from './linked-retime-plan.js';

export type {
  SpikeCommand,
  SpikeCommandType,
  CommandEnvelope,
  ApplyResult,
  TrackTarget,
  TrimSourceAuthority,
  InsertClipPayload,
  RemoveClipPayload,
  MoveClipPayload,
  MoveElementPayload,
  MoveElementsPayload,
  MoveLinkedGroupPayload,
  ReorderTrackPayload,
  ReorderTracksPayload,
  RenameTrackPayload,
  TrimClipStartPayload,
  TrimClipEndPayload,
  SplitClipPayload,
  JoinClipsPayload,
  DuplicateClipPayload,
  SetClipRatePayload,
  FreezeFramePayload,
  ToggleClipReversePayload,
  SetTimeRemapPayload,
  RetimeClipPayload,
  SlipClipPayload,
  CreateCompoundPayload,
  RestoreCompoundPayload,
  RestoreTrackClipsPayload,
  SetCompositionDimensionsPayload,
  SetTrackEnabledPayload,
  SetTrackFamilyPayload,
  SetTrackLockedPayload,
  SetTrackLabelColorPayload,
} from './commands.js';
export {
  applyCommand,
  applyCommandEnvelope,
  validateCommandEnvelope,
  CommandError,
  COMMAND_REGISTRY,
} from './commands.js';

export type {
  CommandTransaction,
  HistoryMutation,
  TransactionRecord,
  TransactionResult,
} from './history.js';
export {
  applyRecordedTransaction,
  applyTransaction,
  assertAuthoredTimingCompanionSupport,
  ProjectHistory,
} from './history.js';
export {
  clampMediaTrimBoundary,
  clampPairedMediaTrimBoundary,
  evaluateTransitionHandleBounds,
  findSavedMediaOverrun,
  fitsUnknownRateWindow,
  hasUnknownTimedMediaDuration,
  type TransitionHandleEvaluation,
  type TrimMediaAssets,
} from './media-trim.js';
export {
  qualifyRetimeAuthoringLifecycle,
  type RetimeAuthoringRouteKind,
  type RetimeLifecycleQualificationReport,
  type RetimeRouteLifecycleOutcome,
  type RetimeRouteSubmission,
} from './retime-lifecycle-qualification.js';
export {
  evaluateSpeedCurveDowngrade,
  roundTripSpeedCurveBundle,
  verifySpeedCurveHistoricalRestore,
  type HistoricalRestoreVerification,
  type SpeedCurveDowngradeDecision,
  type SpeedCurveRoundTripResult,
} from './speed-curve-persistence.js';
export {
  assessAuthoredCurveCoherence,
  planCurveAssetReplacement,
  planCurveDirectionChange,
  planCurveRateChange,
  type AuthoredCurveCoherenceAssessment,
  type AuthoredCurveCoherenceStatus,
  type AuthoredCurveLifecyclePlan,
  type CurveClipTarget,
} from './speed-curve-lifecycle.js';
export {
  classicCaptionBinding,
  recordString,
  savedTrimSourceAuthority,
} from './saved-trim-source-authority.js';

export type { AudioState, AudioCommand, AudioApplyResult } from './audio-commands.js';
export { applyAudioCommand, AudioCommandError } from './audio-commands.js';

export type { VoiceState, VoiceCommand, VoiceApplyResult } from './voice-commands.js';
export { applyVoiceCommand, VoiceCommandError, createInitialVoiceState } from './voice-commands.js';

export type {
  WorkflowGraphCommand,
  WorkflowGraphCommandType,
  GraphApplyResult,
  NodeUiStateV2,
} from './graph-commands.js';
export { applyGraphCommand, GraphCommandError, GRAPH_COMMAND_REGISTRY } from './graph-commands.js';

export type {
  GraphTransaction,
  GraphTransactionRecord,
  GraphTransactionResult,
  GraphChangeSummary,
  GraphDryRun,
} from './graph-history.js';
export {
  applyGraphTransaction,
  revertGraphTransaction,
  dryRunGraphTransaction,
  diffGraphs,
} from './graph-history.js';

export type {
  ArtifactStore,
  ArtifactCommand,
  ArtifactCommandType,
  ArtifactApplyResult,
  ArtifactTransaction,
  ArtifactTransactionRecord,
  ArtifactTransactionResult,
} from './artifact-commands.js';
export {
  EMPTY_ARTIFACT_STORE,
  applyArtifactCommand,
  applyArtifactTransaction,
  revertArtifactTransaction,
  ArtifactCommandError,
  ARTIFACT_COMMAND_REGISTRY,
} from './artifact-commands.js';

export type { InvalidationOptions, StalenessReport } from './graph-cache.js';
export {
  computeNodeCacheKey,
  downstreamNodeIds,
  invalidateDownstream,
  reportStaleness,
} from './graph-cache.js';

export {
  repointClipsTransaction,
  repointVisualDocument,
  repointableUseLabels,
  unsupportedUseLabels,
} from './media-replacement.js';

export type {
  ScenePresetId,
  SceneCameraFramingPreset,
  ScenePlacementCameraSpec,
  ScenePlacementLightingSpec,
  ScenePlacementErrorCode,
  ScenePlacementStagingOptions,
  CompileScenePlacementInput,
  CompiledScenePlacement,
  SceneImportAndPlaceInput,
  ScenePlaceExistingInput,
  ScenePlacePresetInput,
} from './scene-placement.js';
export {
  SCENE_CLIP_OBJECTS_PLUGIN_KEY,
  SCENE_ELEMENT_KINDS_PLUGIN_KEY,
  SCENE_CAMERA_FRAMING_PRESETS,
  SCENE_PRESET_IDS,
  ScenePlacementError,
  nextUniqueSceneId,
  applyScenePlacementStaging,
  buildPresetSceneDocument,
  compileScenePlacementTransaction,
  applyScenePlacementToBundle,
  compileSceneImportAndPlace,
  compileScenePlaceExisting,
  compileScenePlacePreset,
  syncSceneClipsForTransaction,
} from './scene-placement.js';
