import type { VerifiedStockAsset } from './joy-agent/desktop-stock-host.js';
import {
  useCallback,
  useEffect,
  useEffectEvent,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import { TimelineContextMenu, type TimelineContextMenuState } from './TimelineContextMenu.js';
import { buildReadOnlyTextMenuItems, buildTextFieldMenuItems } from './text-field-menu.js';
import { sourceTimeAtVideoClipTime, type SpikeProject } from '@joy-media/project-schema';
import type { JoyCodeAttachmentOwner } from './joy-code-attachment-chips.js';
import type {
  AgentEditPlan,
  ApprovalDecision,
  DryRunResult,
  EditorContext,
  ExecutionResult,
} from '@joy-media/agent-tools';
import type { AudioState } from '@joy-media/commands';
import {
  ApprovalEngine,
  buildExactConstrainedTrimMenu,
  CREATIVE_SKILL_DIRECTORY_VERSION,
  CreativeSkillLifecycleCache,
  createAuditTrail,
  createPlan,
  createToolRegistry,
  dryRunPlan,
  buildEditorContext,
  formatPointedContextPromptSection,
  inferModelContextWindowTokens,
  resolveConstrainedChoiceSelection,
  routeCreativeSkillRequest,
  runPlanAtomically,
  RevisionConflictError,
  validateCreativeBrief,
} from '@joy-media/agent-tools';
import type {
  AgentActor,
  AtomicRunResult,
  ConstrainedCreativeChoicePrompt,
  CreativeWorkflowPhase,
  JoyCodeOperationKind,
  ProjectRevisionId,
} from '@joy-media/agent-tools';
import type { CreativeBriefV1 } from '@joy-media/agent-tools';
import {
  AGENT_INTENTS,
  buildShortenIntroRecipe,
  buildSplitTrimRecipe,
  type AgentIntent,
} from './agent-panel-intents.js';
import { AgentTimelineCanvas } from './AgentTimelineCanvas.js';
import { extractPendingChanges } from './agent-plan-visualizer.js';
import { saveWorkflow } from './workflow-recorder.js';
import type { EditorSession } from './editor-session.js';
import type { IsolatedCompositionCapture } from './media-observation/isolated-composition-capture.js';
import type { TimelineQcTextBox } from './media-observation/qc-sampler.js';
import type { ProjectWriterStorage } from './project-writer.js';
import {
  displayJoyCodeSessionMessages,
  getJoyCodePublicHistoryEvictedCount,
} from './joy-code-session-project.js';
import {
  createJoyCodeSessionCoordinator,
  type JoyCodeSessionCoordinator,
} from './joy-agent/session-coordinator.js';
import { useOwnedLifecycleResource } from './joy-agent/ui/use-owned-resource.js';
import type {
  JoyCodeTelegramBridgeSnapshot,
  JoyCodeTelegramChannelBridge,
} from './joy-agent/channel-bridge.js';
import type { JoyCodeTurnLease } from './joy-agent/turn-lease.js';
import {
  createJoyCodePublicRun,
  formatJoyCodePublicUsage,
  readLatestJoyCodePublicUsage,
} from './joy-code-public-run.js';
import { DEFAULT_JOY_AGENT_POLICY, type JoyAgentPublicUsage } from '@joy-media/joy-agent-engine';
import { readJoyCodePublicHistory } from '@joy-media/joy-agent-engine/parts';
import { projectJoyCodeSessionSupportReport } from './joy-code-diagnostics.js';
import { joyCodeRunConversationId } from './joy-code-run-scope.js';
import { JoyCodeSessionDiagnostics } from './JoyCodeSessionDiagnostics.js';
import type { JoyCodeProjectSessionNativeHost } from './joy-code-session-native-adapter.js';
import { useModalKeys } from './AppDialogs.js';
import { acpHarnessLabel, providerLabel } from './provider-labels.js';

function NativeSessionRecoveryDialog({
  onConfirm,
  onCancel,
  disabled,
}: {
  readonly onConfirm: () => void;
  readonly onCancel: () => void;
  readonly disabled: boolean;
}) {
  const dialogRef = useRef<HTMLDivElement>(null);
  const confirmRef = useRef<HTMLButtonElement>(null);
  const cancelRef = useRef<HTMLButtonElement>(null);
  const descriptionId = useId();
  useModalKeys({
    dialogRef,
    primaryRef: confirmRef,
    initialFocusRef: cancelRef,
    onConfirm: () => {
      if (!disabled) onConfirm();
    },
    onCancel,
  });
  return (
    <div className="app-dialog-backdrop">
      <div
        ref={dialogRef}
        className="app-dialog"
        role="dialog"
        aria-modal="true"
        aria-label="Confirm native session recovery"
        aria-describedby={descriptionId}
      >
        <p id={descriptionId} className="app-dialog-message">
          Restore from the current local session copy? The damaged native original will be preserved
          locally.
        </p>
        <div className="app-dialog-actions">
          <button ref={cancelRef} className="app-dialog-button" type="button" onClick={onCancel}>
            Cancel restore
          </button>
          <button
            ref={confirmRef}
            className="app-dialog-button app-dialog-button-primary"
            type="button"
            disabled={disabled}
            onClick={onConfirm}
          >
            Confirm restore
          </button>
        </div>
      </div>
    </div>
  );
}

import { JOY_MEDIA_ASSET_DND } from './TimelinePanel.js';
import {
  registerEditorPointerDndRoot,
  type EditorPointerDragPayload,
} from './editor-pointer-dnd.js';
import { PanelShell } from './PanelShell.js';
import './AgentPanel.css';
import { lookEntityOptions } from './look-entities.js';
import {
  CONNECTIONS_HUB_STORAGE_KEY,
  findRegistryRegion,
  loadConnectionsHubSnapshot,
  type AgentReasoningEffort,
  type ConnectionCategory,
  type ConnectionRouteKind,
  type ConnectionsHubStorage,
} from '@joy-media/provider-sdk';
import type { AgentPolicyPreferences } from './agent-policy-settings.js';
import {
  AgentRunRevocationGuard,
  approvalPolicyForAgentPolicy,
  revokeActiveAgentRunPolicy,
  toJoyAgentPermissionPolicy,
} from './agent-policy-settings.js';
import type {
  RunUsageSummary,
  TransferControlSummary,
  UsageRouteKind,
} from './joy-agent/transfer-controls.js';
import {
  AgentRunUsageLedger,
  TransferControlGuard,
  isLoopbackOrLocalHost,
} from './joy-agent/transfer-controls.js';
import { matchJoyCodeIntentId, type JoyCodeThreadStatus } from './joy-code-history.js';
import {
  addJoyCodeConversationMessage,
  setJoyCodeConversationEntityReferences,
  setJoyCodeConversationStatus,
  type JoyCodeConversation,
} from './joy-code-conversation.js';
import {
  CheckIcon,
  CloseIcon,
  ColorAdjustIcon,
  EnhanceIcon,
  TrashIcon,
  ListIcon,
  PlayIcon,
  SaveIcon,
  SettingsGearIcon,
  ShieldAlertIcon,
} from './icons.js';
import { CreativeBriefPanel } from './CreativeBriefPanel.js';
import { saveCreativeBrief } from './creative-brief-storage.js';
import { JoyCodeReadinessSlot } from './joy-code-connect-model-card.js';
import { createRunStartAnnouncer } from './joy-code-run-gate.js';
import { RecipeRunControls, connectOnCardClick } from './joy-code-run-controls.js';
import { JoyCodeCompoundRunner } from './joy-code-compound-runner.js';
import { AgentPreviewBadge } from './AgentPreviewBadge.js';
import {
  AgentObservationConsent,
  type AgentObservationConsentScope,
} from './AgentObservationConsent.js';
import type {
  JoyAgentCancelAcknowledgement,
  JoyAgentEngineClient,
  JoyAgentRunIterator,
} from './joy-agent/engine-client.js';
import {
  createJoyAgentContextSnapshot,
  type JoyAgentContextSnapshotInput,
} from './joy-agent/context-snapshot.js';
import {
  createJoyAgentHostRpcMethodsForSnapshot,
  type JoyAgentLibraryEntry,
  type JoyAgentGenerateMediaRequest,
  type JoyAgentGenerationToolAdapter,
  type JoyAgentGenerationJobSnapshot,
  type JoyAgentStockToolAdapter,
  type JoyAgentLocalVisualToolAdapter,
} from './joy-agent/tool-bridge.js';
import type { JoyAgentObservationAdapterFactory } from './joy-agent/observation-host-factory.js';
import type {
  JoyAgentObservationHostBridge,
  JoyAgentObservationReviewCandidate,
} from './joy-agent/observation-tool-adapter.js';
import { resolveJoyAgentObservationAuthority } from './joy-agent/observation-run-authority.js';
import {
  createObservationReviewController,
  type ObservationReviewController,
  type ObservationReviewState,
} from './joy-agent/observation-review-controller.js';
import { createWorkerObservationReviewTransfer } from './joy-agent/worker-observation-transfer.js';
import { MAX_PRIVATE_OBSERVATION_FIRST_RELEASE_BYTES } from './joy-agent/observation-transfer-port-protocol.js';
import {
  getDesktopAssetLibraryCatalog,
  hasDesktopAssetLibraryQueryBridge,
  queryDesktopAssetLibrary,
  clearDesktopCodingWorkspace,
  getDesktopCodingWorkspace,
  isDesktopTelegramApprovedAcpRoute,
  selectDesktopCodingWorkspace,
  type DesktopTelegramApprovedAcpRoute,
} from './desktop-client.js';
import { resolveLiveAcpSelectionModelAndEffort } from './joy-agent/conversation-turn.js';
import type { ObservationTransferAuthority } from './joy-agent/observation-transfer-service.js';
import { digestJoyAgentPolicy } from './joy-agent/prepared-change-store.js';
import {
  JOY_AGENT_HOST_TOOL_NAMES,
  type JoyAgentHostToolName,
} from './joy-agent/host-tool-contract.js';
import {
  isQcCheckRequest,
  isQcHostToolName,
  QC_HOST_TOOL_NAMES,
} from './joy-agent/qc-request-intent.js';
import {
  createEditorQcAdapter,
  createQcHostAdapterSharedState,
  runDesktopMediaQc,
  type QcHostAdapter,
  type QcFrameConsentRequest,
} from './joy-agent/qc-host-adapter.js';
import { createQcPrivateFrameTransport } from './joy-agent/qc-private-frame-transport.js';
import {
  createQcRepairHost,
  findingsFromQcReport,
  timelineQcCheckPort,
} from './joy-agent/qc-repair-host.js';
import type { QcRepairPlan } from './joy-agent/qc-repair-plan.js';
import { audioStateFromProject } from './timeline-presentation.js';
import {
  createJoyAgentComposerHostLease,
  interruptJoyAgentComposerHostLease,
  isJoyAgentComposerHostLeaseCurrent,
  revokeJoyAgentComposerHostLease,
  type JoyAgentComposerHostLease,
} from './joy-agent/composer-host-lease.js';
import type { ByokSessionStatus, JoyAgentPhase, JoyAgentSafeEvent } from './joy-agent/protocol.js';
import type { HostRpcHandlerContext } from './joy-agent/host-rpc.js';
import {
  createJoyAgentRunController,
  type JoyAgentRunController,
  type JoyAgentRunEventAcceptance,
} from './joy-agent/run-controller.js';
import {
  JOY_AGENT_SCOPED_RUN_EVENT_VERSION,
  JOY_AGENT_RUN_ERROR_CODES,
  createJoyAgentLiveActivityTracker,
  isTerminalJoyAgentRunState,
  type JoyAgentActiveRunState,
  type JoyAgentRunArtifactReference,
  type JoyAgentRunErrorCode,
  type JoyAgentRunState,
} from './joy-agent/run-events.js';
import {
  codesFromDiagnostics,
  joyCodeCodeOfThrown,
  joyCodeKeyForBlockReason,
  joyCodeKeyForExecutionErrors,
  joyCodeKeyForLookBlockReason,
  joyCodeKeyForRecipeStop,
  joyCodeKeyForRunError,
  joyCodeKeyForThrown,
  joyCodeMessageByKey,
  reportJoyCodeFailure,
  type JoyCodeMessageKey,
} from './joy-code-messages.js';
import { JoyCodeFailureCard } from './joy-code-failure-card.js';
import {
  appendStreamedProseChunk,
  createStreamedProseCodeState,
  JoyCodeInlineText,
  JoyCodeMarkdown,
  type StreamedProseCodeState,
} from './joy-code-inline-marks.js';
import {
  acpLiveTurnStore,
  buildAcpProjectKey,
  type AcpCompletedTurnMeta,
  type AcpDailyFrame,
  type AcpExportReceipt,
  type AcpScoutedAssetChip,
} from './joy-agent/acp-live-turn-store.js';
import { extractScoutedAssetChipsFromTool } from './joy-agent/acp-monitor-stage-model.js';
import {
  deriveCleanConversationTitle,
  formatPermissionRequestSummary,
  formatToolStep,
} from './joy-agent/tool-step-formatter.js';
import { JoyCodeMediaParts, type JoyCodeMediaPartsProps } from './joy-code-media-parts.js';
import { readQcReportView, type QcReportView } from './joy-code-qc-report.js';
import { JoyCodeQcReportCard } from './joy-code-qc-report-card.js';
import {
  createJoyCodeRetryTargets,
  joyCodeMessageWithoutRetry,
  runJoyCodeRetry,
  type JoyCodeRetryRequest,
} from './joy-code-retry.js';
import {
  EMPTY_AGENT_PRESENCE,
  type AgentPresenceState,
  type AgentPresenceStore,
  type JoyAgentTarget,
  type JoyAgentPresenceEvent,
} from './agent-presence.js';
import { numberStockProposalSources, StockProposalFrames } from './StockProposalFrames.js';
import {
  isAgentPreviewBundleReady,
  type AgentPreviewBundle,
  type AgentPreviewStore,
} from './agent-preview-store.js';
import { createJoyAgentProposalStagingHandler } from './joy-agent/edit-proposal-staging.js';
import { buildJoyAgentContextInput } from './joy-agent/context-input.js';
import { createCreativeSkillEditorPrimitiveDeps } from './joy-agent/creative-skill-editor-deps.js';
import type { CreativeSkillEditorPrimitiveDeps } from './joy-agent/creative-skill-editor-primitives.js';
import {
  JoyAgentTaskError,
  listCreativeSkills,
  runEditorCreativeSkill,
} from './joy-agent/entry-points.js';
import type { CreativeBriefRunOptions } from './joy-agent/entry-points.js';
import type { CreativeSkillRunScope } from './joy-agent/skill-runner.js';
import { BUILT_IN_LOOK_PACKS } from '@joy-media/motion-core';
import { CONTENT_FONT_FAMILIES } from '@joy-media/project-schema';
import { catalog as buildLookCatalog } from './joy-agent/look-operations.js';
import { detachLookInstance } from './joy-agent/look-instance-operations.js';
import { stageLookRun } from './joy-agent/look-run-host.js';
import { runScopedLookToolLoop } from './joy-agent/look-scoped-host.js';
import { resolveLivingLookRun } from './joy-agent/living-look-run.js';
import { bakeLookFromAudio } from './living-look-audio.js';
import {
  loadCompositionAudioForLook,
  selectCompositionAudioClip,
} from './living-look-audio-source.js';
import {
  LivingLooksPanel,
  type LivingLooksAppliedView,
  type LivingLooksEntityOption,
  type LivingLooksRunInput,
} from './LivingLooksPanel.js';
import type { BrowserAsset } from './control-plane-client.js';
import { DroppedImportProgress, type DroppedImportProgressState } from './DroppedImportProgress.js';
import {
  desktopAttachmentIntakeAvailable,
  runJoyCodeAttachmentIntake,
  type JoyCodeAttachmentIntakeScope,
} from './joy-code-attachment-intake.js';
import {
  buildJoyCodeEditBeforeAfterDetails,
  findCommittedEditForMessage,
  JoyCodeEditPreviewDetails,
  type JoyCodeCommittedEditSummary,
} from './joy-code-edit-preview-card.js';
import {
  applyJoyAgentMentionSelection,
  buildJoyAgentMentionCandidates,
  deriveJoyAgentConversationEntityReferences,
  filterJoyAgentMentionCandidates,
  findActiveJoyAgentMentionQuery,
  isJoyAgentConversationReferenceFollowUp,
  parseAndResolveJoyAgentPromptMentions,
  resolveJoyAgentConversationEntityReference,
  type JoyAgentConversationEntityReference,
  type JoyAgentMentionCandidate,
} from './joy-agent/conversation-entity-references.js';
import {
  PreparedChangeStore,
  type PreparedChangeAuthority,
} from './joy-agent/prepared-change-store.js';
import {
  applyPreparedJoyCodeChange,
  getDurableReceiptForPreparedChange,
  type PreparedJoyCodeApplyOutcome,
} from './joy-agent/prepared-apply-outcome.js';
import type { ProjectDocumentBundle } from '@joy-media/project-persistence';
import { canonicalJson } from '@joy-media/workflow-engine';
import type { createDesktopJoyCodeNativeApprovalHost } from './desktop-joy-code-native-approval-host.js';
import {
  inferJoyAgentTaskKind,
  semanticSurfaceForTarget,
  semanticSurfaceSpec,
  targetsForUncommittedJoyCodeActivity,
} from './agent-ui-targets.js';
import {
  createJoyAgentPresenceBridge,
  instrumentJoyAgentHostRpcMethods,
  type JoyAgentPresenceBridge,
} from './joy-agent/presence-dispatch-bridge.js';
import type { JoyCodeJobState, JoyCodeMessagePart } from './joy-code-history.js';
import {
  compactClosedContextChains,
  evaluateReceiptUndoEligibility,
  type JoyAgentPolicyErrorCode,
  type JoyContextMessage,
  type JoyPreservedReceiptReference,
  type LiveHistoryHeadSnapshot,
  type ReceiptUndoBinding,
} from '@joy-media/joy-agent-engine';

const POLICY_METER_ERROR_CODES = new Set<JoyAgentPolicyErrorCode>([
  'JOY_AGENT_BUDGET_EXHAUSTED',
  'TOOL_CALL_LIMIT_EXCEEDED',
  'JOY_AGENT_IDLE_TIMEOUT',
  'JOY_AGENT_APPROVAL_EXPIRED',
  'JOY_AGENT_PERMISSION_DENIED',
]);

function isJoyPolicyErrorCode(code: string | undefined): code is JoyAgentPolicyErrorCode {
  return code !== undefined && POLICY_METER_ERROR_CODES.has(code as JoyAgentPolicyErrorCode);
}
import { isAcceptedProjectMediaKind } from './joy-agent/attachment-intake.js';
import {
  formatEmptyAcpReplyFallback,
  InlinePublicAssistantTurn,
  JoyAssistantTurnFooter,
  shouldAutoScrollConversation,
  type PublicTaskStepItem,
  type PublicToolPartItem,
  type PublicTurnTimelineSegment,
} from './joy-agent/public-parts-view.js';
import type {
  PersistedJoySessionRecord,
  SanitizedSessionDiagnostics,
} from './joy-agent/session-history-store.js';
import {
  JoyComposerDraftStore,
  composerDraftScopeKey,
} from './joy-agent/ui/composer-draft-store.js';
import { JoyAttachmentChips } from './joy-agent/ui/JoyAttachmentChips.js';
import { PointedContextPills } from './joy-agent/ui/PointedContextPills.js';
import { pointedContextStore, usePointedContext } from './joy-agent/pointed-context-store.js';
import { acpSelectionStore, useAcpSelection } from './joy-agent/acp-selection-store.js';
import {
  DEFAULT_QWEN_ACP_MODELS,
  getCachedAcpInstalledAgents,
  loadAcpInstalledAgents,
  type AcpInstalledAgentInfo,
} from './joy-agent/ui/AcpHarnessesAccordion.js';
import { JoyCodeEmptyEmblem } from './joy-agent/ui/JoyCodeEmptyEmblem.js';
import { JoyCodeHeader } from './joy-agent/ui/JoyCodeHeader.js';
import {
  JoyCodeHistoryPopover,
  type JoyCodeTelegramSessionShareInfo,
  type JoyCodeTelegramSharePreparation,
  type JoyCodeTelegramShareSubmitOptions,
} from './joy-agent/ui/JoyCodeHistoryPopover.js';
import { JoyComposer } from './joy-agent/ui/JoyComposer.js';
import { JoyContextualPauseIsland } from './joy-agent/ui/JoyContextualPauseIsland.js';
import {
  JoyModelQuickPicker,
  splitEmbeddedEffortLabel,
  type QuickPickerModelOption,
  type QuickPickerSelectionCommit,
} from './joy-agent/ui/JoyModelQuickPicker.js';
import {
  createLivePauseSessionBridge,
  getLivePauseBridgeForStore,
} from './joy-agent/live-pause-session-bridge.js';
import type { AgentPresenceContextualPauseBinding } from './AgentPresenceOverlay.js';
import { JoyReceiptCard } from './joy-agent/ui/JoyReceiptCard.js';
import {
  JoySlashMenu,
  consumeSlashQueryFromDraft,
  matchActiveSlashQuery,
  type JoySlashCommandSpec,
} from './joy-agent/ui/JoySlashMenu.js';
import { JoyUsageMeter } from './joy-agent/ui/JoyUsageMeter.js';
import {
  resolveVerifiedAttachmentDelivery,
  type TurnAttachmentDeliverySummary,
} from './joy-agent/attachment-delivery.js';

/** Every edit this panel commits is attributed to the built-in JOY engine. */
const AGENT_ACTOR: AgentActor = { type: 'agent', id: 'joy-agent' };
const THINKING_REVEAL_MS = 320;

export interface AgentPanelNativeApproval {
  readonly host: ReturnType<typeof createDesktopJoyCodeNativeApprovalHost>;
  readonly catalogProjectId: string;
  readonly observedRevision: string;
  readonly beginApprovedWrite: () => (() => void) | undefined;
  readonly acceptProjectedHead: (
    bundle: ProjectDocumentBundle,
    revision: string,
    isProjectionCurrent: () => boolean,
  ) => Promise<boolean>;
}
const MAX_COMPOSER_PROMPT_CHARS = 64_000;
const CREDENTIAL_LIKE_PROMPT =
  /(?:bearer\s+[A-Za-z0-9._~-]{16,}|(?:api[_-]?key|secret|token)\s*[:=]\s*\S{12,}|sk-[A-Za-z0-9_-]{20,})/i;
const CONVERSATION_TITLE_WORD =
  /\b(?:title|heading|text)\b|(?<![\p{L}\p{M}])(?:عنوان|تیتر|متن)(?![\p{L}\p{M}])/iu;
const CONVERSATION_REFERENCE_AMBIGUOUS_MESSAGE =
  'JOY cannot safely determine which previous item to use. Select one item before continuing.';
const UNTESTED_MODEL_MESSAGE =
  'The model capability is untested. Test a model in Joy Code Settings.';
type ComposerCapability = 'edit' | 'creative-brief' | 'recipes' | 'looks';

const LEGACY_JOY_AGENT_TOOL_NAMES = Object.freeze([
  'read_project_context',
  'update_plan_steps',
  'validate_proposal',
] as const satisfies readonly JoyAgentHostToolName[]);

/**
/**
 * The three QC tools (T-B04) are left out of an observation run for a different reason: they are
 * offered only to a run that asked for a quality check and has a QC adapter (T-B04b).
 */
const OBSERVATION_JOY_AGENT_TOOL_NAMES: readonly JoyAgentHostToolName[] = Object.freeze(
  JOY_AGENT_HOST_TOOL_NAMES.filter(
    (name) =>
      !isQcHostToolName(name) &&
      name !== 'generate_media' &&
      name !== 'attach_generated_media' &&
      name !== 'local_visual_models' &&
      name !== 'local_visual_generate' &&
      name !== 'local_visual_status' &&
      name !== 'stock_search' &&
      name !== 'stock_import',
  ),
);

interface PendingGenerationCostRequest {
  readonly requestId: string;
  readonly request: JoyAgentGenerateMediaRequest;
  readonly context: HostRpcHandlerContext;
  readonly projectId: string;
  readonly sessionId: string;
  readonly scopeEpoch: number;
  readonly conversationId: string;
}

interface GenerationPollScope {
  readonly projectId: string;
  readonly sessionId: string;
  readonly scopeEpoch: number;
  readonly conversationId: string;
}

interface JoyCodePickerScope {
  readonly scope: GenerationPollScope;
  readonly draftEpoch: number;
  readonly owner: JoyCodeAttachmentOwner;
}

/** A Worker approval event held until the staged preview has actually rendered. */
interface DeferredPreviewApproval {
  readonly run: JoyAgentRunIterator['run'];
  readonly threadId: string;
  readonly presence: JoyAgentPresenceEvent;
  readonly display: string;
}

interface PrivateObservationReviewLease {
  readonly bridge: JoyAgentObservationHostBridge;
  readonly candidate: JoyAgentObservationReviewCandidate;
  readonly leaseId: string;
  readonly expiresAtMs: number;
  /** Recipe scope that owns this candidate; direct edits leave it absent. */
  readonly recipeRunId?: string;
}

interface ObservationReviewDisplay {
  readonly evidenceCount: number;
  readonly range: { readonly domain: 'source'; readonly startUs: number; readonly endUs: number };
  readonly modelId: string;
}

interface ObservationReviewUiState {
  readonly status: ObservationReviewState['status'];
  readonly analysis?: string;
  readonly message?: string;
}

interface ObservationReviewWaiter {
  readonly scope: CreativeSkillRunScope;
  readonly resolve: () => void;
  readonly reject: (error: Error) => void;
  unsubscribe?: () => void;
  timer?: number;
}

interface RecipeInvocation {
  readonly scope: CreativeSkillRunScope;
  /** Visual-document identity used by the observation bridge. */
  readonly contextProjectId: string;
  readonly controller: AbortController;
}

const OBSERVATION_REVIEW_PROMPT =
  'Review only the explicitly approved image evidence. Describe observable visual facts and possible edit opportunities without making edits.';
const OBSERVATION_REVIEW_TTL_MS = 2 * 60 * 1_000;
const OBSERVATION_REVIEW_MAX_BYTES = MAX_PRIVATE_OBSERVATION_FIRST_RELEASE_BYTES;
const OPENROUTER_PRIVACY_POLICY_HREF = 'https://openrouter.ai/privacy';

const NOOP_SUBSCRIBE = () => () => {};
const NOOP_PRESENCE_SNAPSHOT = (): AgentPresenceState => EMPTY_AGENT_PRESENCE;
const NOOP_PREVIEW_BUNDLE = (): AgentPreviewBundle | undefined => undefined;
const EMPTY_TELEGRAM_BRIDGE_SNAPSHOT: JoyCodeTelegramBridgeSnapshot = Object.freeze({
  available: false,
  registered: false,
  editorGeneration: 0,
  grantGeneration: 0,
  status: null,
  grants: Object.freeze([]),
  sharedBySessionId: Object.freeze({}),
  headerState: Object.freeze({ linked: false }),
  disposed: false,
});
const NOOP_TELEGRAM_BRIDGE_SNAPSHOT = (): JoyCodeTelegramBridgeSnapshot =>
  EMPTY_TELEGRAM_BRIDGE_SNAPSHOT;
const CREATIVE_BRIEF_TARGET: JoyAgentTarget = {
  panelId: 'agent',
  sectionId: 'composer',
  capability: 'creative-brief',
};

function sameObservationTransferAuthority(
  left: ObservationTransferAuthority | undefined,
  right: ObservationTransferAuthority | undefined,
): boolean {
  return (
    left !== undefined &&
    right !== undefined &&
    left.projectId === right.projectId &&
    left.revision === right.revision &&
    left.run.runId === right.run.runId &&
    left.run.epoch === right.run.epoch &&
    left.modelId === right.modelId &&
    left.promptPolicyDigest === right.promptPolicyDigest
  );
}

function reviewUiState(state: ObservationReviewState): ObservationReviewUiState {
  if (state.status === 'reviewed') return { status: state.status, analysis: state.analysis.text };
  if (state.status === 'failed')
    return { status: state.status, message: 'Image review could not be completed.' };
  if (state.status === 'cancelled')
    return { status: state.status, message: 'Image review was cancelled.' };
  return { status: state.status };
}

function boundedAgentResultText(value: unknown): string | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;
  const result = value as Record<string, unknown>;
  if (result.kind === 'answer' && typeof result.text === 'string')
    return result.text.slice(0, 8_192);
  if (result.kind === 'clarification' && typeof result.question === 'string')
    return result.question.slice(0, 8_192);
  return undefined;
}

/**
 * The older local recipe executor predates durable prepared changes. Keep its
 * UI route hard-disabled until it is migrated through JoyCodeCompoundRunner.
 */
export function legacyRecipeExecutionEnabled(): false {
  return false;
}

export function noEditsAppliedFailureMessage(error: unknown, fallback: string): string {
  const base = error instanceof Error ? error.message : fallback;
  return `${base} No edits were applied.`;
}

export function selectActiveJoyAgentRunId(
  agentRunId: string | undefined,
  presenceState: Pick<AgentPresenceState, 'runId' | 'status'>,
  lifecycleRun:
    { readonly scope: { readonly runId: string }; readonly state: JoyAgentRunState } | undefined,
): string | undefined {
  if (presenceState.status === 'active' && presenceState.runId !== undefined)
    return presenceState.runId;

  const lifecycleIsActive =
    lifecycleRun !== undefined && !isTerminalJoyAgentRunState(lifecycleRun.state);
  if (lifecycleIsActive) return lifecycleRun.scope.runId;

  const lifecycleIsTerminalForAgentRun =
    lifecycleRun?.scope.runId === agentRunId &&
    lifecycleRun !== undefined &&
    isTerminalJoyAgentRunState(lifecycleRun.state);
  if (
    agentRunId !== undefined &&
    presenceState.status === 'idle' &&
    presenceState.runId === agentRunId &&
    !lifecycleIsTerminalForAgentRun
  )
    return agentRunId;
  return undefined;
}

/** True only when a delayed Stop still names the run that currently owns the action. */
export function isExpectedJoyAgentRun(
  expectedRunId: string | undefined,
  currentRunId: string | undefined,
): boolean {
  return expectedRunId !== undefined && expectedRunId === currentRunId;
}

/** All Joy Code launch surfaces share this one active-run admission check. */
export function canStartJoyAgentSurfaceRun(activeRunId: string | undefined): boolean {
  return activeRunId === undefined;
}

interface PendingPlan {
  readonly runId: string;
  readonly threadId: string;
  readonly intent?: AgentIntent;
  readonly plan: AgentEditPlan;
  readonly baseRevision: ProjectRevisionId;
  readonly baseProject: SpikeProject;
  readonly dryRun: DryRunResult;
  readonly approval: ApprovalDecision;
  readonly qcRepair?: {
    readonly round: number;
    readonly notRepairable: QcRepairPlan['notRepairable'];
    readonly resolve: (approved: boolean) => void;
  };
}

interface LastRun {
  readonly threadId: string;
  readonly intent: AgentIntent;
  readonly plan: AgentEditPlan;
  readonly executionResult: ExecutionResult;
  readonly savedWorkflowId?: string;
  /** The table entry for a failed run. The card shows its sentence, never the engine's errors. */
  readonly failureKey?: JoyCodeMessageKey | undefined;
}

/** The runner's transaction ID is not bound to editor history; never call general Undo here unless verified. */
export function RunActions({
  rollbackAvailable,
  canVerifiedUndo,
  onVerifiedUndo,
  canSave,
  onSave,
}: {
  readonly rollbackAvailable: boolean;
  readonly canVerifiedUndo?: boolean;
  readonly onVerifiedUndo?: () => void;
  readonly canSave: boolean;
  readonly onSave: () => void;
}) {
  return (
    <div className="joy-code-run-actions">
      {rollbackAvailable &&
        (canVerifiedUndo === true && onVerifiedUndo !== undefined ? (
          <button type="button" className="joy-code-undo-btn" onClick={onVerifiedUndo}>
            Undo edit
          </button>
        ) : (
          <span>Run Undo is unavailable because its history entry cannot be verified.</span>
        ))}
      {canSave && (
        <button type="button" onClick={onSave}>
          <SaveIcon />
          Save workflow
        </button>
      )}
    </div>
  );
}

export interface JoyAgentAttachedAsset {
  readonly assetId: string;
  readonly kind: 'image' | 'video' | 'audio' | 'markdown';
  readonly displayName: string;
  /** Present when the file lives under OPFS joy-media-assets/joycode/ or project folder storage. */
  readonly source?: 'joycode-folder' | 'project-folder';
  /** Identity verified from a cached read at attachment time, not a transfer receipt. */
  readonly verifiedIdentity?: { readonly sha256: string; readonly bytes: number };
}

export type AgentPanelCommandType = 'stop' | 'select-capability';
export interface AgentPanelCommand {
  readonly serial: number;
  readonly type: AgentPanelCommandType;
  readonly capability?: ComposerCapability;
  /** Stop is honored only while this exact run still owns the panel. */
  readonly runId?: string;
}

/**
 * Maps the atomic runner into the result shape used by the run summary UI.
 */
function toExecutionResult(run: AtomicRunResult): ExecutionResult {
  return {
    planId: run.planId,
    success: run.committed || run.replayed,
    transactionLabel: run.transactionLabel,
    stepResults: run.steps.map((step) => ({
      stepId: step.stepId,
      status: step.status === 'staged' ? ('success' as const) : ('failed' as const),
      ...(step.error !== undefined ? { error: step.error } : {}),
      durationMs: 0,
    })),
    aggregateDiff: {
      clipsCreated: 0,
      clipsModified: run.commands.length,
      clipsDeleted: 0,
      tracksAffected: [],
      timeRangesAffected: [],
      effectsAdded: 0,
      captionsAdded: 0,
      jobsRequired: 0,
      summary: run.replayed
        ? 'already applied; retry was a no-op'
        : `${run.commands.length} command(s) in one transaction`,
    },
    durationMs: 0,
    errors: run.errors,
    warnings: [],
    rollbackAvailable: run.committed,
  };
}

/** Sentinel `runningLookId` while an agent-driven Look tool-loop is in flight. */
const AGENT_LOOK_RUN_ID = '__agent-look__';

function makeJoyCodeId(prefix: string): string {
  const randomPart =
    typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
      ? crypto.randomUUID()
      : Math.random().toString(36).slice(2);
  return `${prefix}-${randomPart}`;
}

/** Prepared preview IDs add an epoch, while Worker cancellation uses the source run ID. */
function sourceRunIdForPreparedPlan(planId: string): string {
  const epochMarker = planId.lastIndexOf('.epoch-');
  return epochMarker > 0 ? planId.slice(0, epochMarker) : planId;
}

function createPreparedChangesForScope(
  _projectId: string,
  _session: EditorSession,
): PreparedChangeStore {
  // The arguments make the scope change explicit at the call site. The store
  // itself intentionally retains no live editor or project objects.
  return new PreparedChangeStore();
}

function lifecycleStateForAgentPhase(phase: JoyAgentPhase): JoyAgentActiveRunState {
  switch (phase) {
    case 'connecting':
    case 'thinking':
    case 'inspecting':
      return 'inspecting';
    case 'planning':
      return 'preparing';
    case 'previewing':
      // A canonical proposal is only staged here. The lifecycle enters
      // preview-ready after every mapped surface acknowledges an actual render.
      return 'preparing';
    case 'awaiting-approval':
      return 'awaiting-approval';
    case 'applying':
      return 'committing';
    case 'completed':
      return 'completed';
    case 'failed':
      return 'failed';
    case 'cancelled':
      return 'cancelled';
  }
}

function agentPhaseForLifecycleState(
  state: ReturnType<JoyAgentRunController['getSnapshot']>['state'],
): JoyAgentPhase | undefined {
  switch (state) {
    case 'inspecting':
      return 'inspecting';
    case 'preparing':
      return 'planning';
    case 'preview-ready':
      return 'previewing';
    case 'awaiting-approval':
      return 'awaiting-approval';
    case 'committing':
    case 'verifying':
      return 'applying';
    case 'completed':
      return 'completed';
    case 'failed':
    case 'interrupted':
      return 'failed';
    case 'cancel-requested':
    case 'cancelled':
      return 'cancelled';
    case 'idle':
      return undefined;
  }
}

function runErrorCodeForAgentError(value: unknown): JoyAgentRunErrorCode | undefined {
  return typeof value === 'string' &&
    JOY_AGENT_RUN_ERROR_CODES.includes(value as JoyAgentRunErrorCode)
    ? (value as JoyAgentRunErrorCode)
    : undefined;
}

export interface ActiveAgentConnectionRoute {
  readonly connectionId?: string | undefined;
  readonly baseUrl?: string | undefined;
  readonly category?: ConnectionCategory | undefined;
  readonly routeKind?: ConnectionRouteKind | undefined;
}

class NativeOutcomeHandledError extends Error {
  constructor() {
    super('JOY_CODE_NATIVE_OUTCOME_HANDLED');
  }
}

function readConnectionsHubSnapshotSafe(storage: ProjectWriterStorage | undefined) {
  const candidates: Array<{
    getItem(key: string): string | null;
    setItem(key: string, value: string): void;
  }> = [];
  if (storage !== undefined) {
    candidates.push({
      getItem: (key) => storage.getItem(key),
      setItem: (key, value) => storage.setItem(key, value),
    });
  }
  try {
    if (typeof window !== 'undefined' && window.localStorage !== undefined) {
      candidates.push(window.localStorage);
    }
  } catch {
    // Ignore storage denial in restricted contexts.
  }
  for (const store of candidates) {
    try {
      if (store.getItem(CONNECTIONS_HUB_STORAGE_KEY) !== null) {
        return loadConnectionsHubSnapshot(store as ConnectionsHubStorage);
      }
    } catch {
      // Ignore malformed/denied candidate and continue failing closed.
    }
  }
  return undefined;
}

function resolveActiveUsageRouteInfo(input: {
  readonly status: ByokSessionStatus | undefined;
  readonly storage: ProjectWriterStorage | undefined;
  readonly activeConnectionRoute?: ActiveAgentConnectionRoute | undefined;
}): {
  readonly connectionId: string;
  readonly host: string;
  readonly isLocalEndpoint: boolean;
  readonly routeKind: UsageRouteKind;
} {
  const statusRecord = input.status as
    | (ByokSessionStatus & {
        readonly baseUrl?: unknown;
        readonly category?: unknown;
        readonly routeKind?: unknown;
        readonly connectionId?: unknown;
        readonly isLanBridge?: unknown;
      })
    | undefined;
  const snapshot = readConnectionsHubSnapshotSafe(input.storage);
  const oauthProfile = input.status?.desktopAuthentication;
  const rawBaseUrl =
    input.activeConnectionRoute?.baseUrl ??
    (typeof statusRecord?.baseUrl === 'string' && statusRecord.baseUrl.trim().length > 0
      ? statusRecord.baseUrl.trim()
      : undefined);
  const rawCategory =
    input.activeConnectionRoute?.category ??
    (statusRecord?.category === 'api-key' ||
    statusRecord?.category === 'subscription-oauth' ||
    statusRecord?.category === 'local-endpoint'
      ? statusRecord.category
      : undefined);
  const rawRouteKind =
    input.activeConnectionRoute?.routeKind ??
    (statusRecord?.routeKind === 'api-key' ||
    statusRecord?.routeKind === 'oauth' ||
    statusRecord?.routeKind === 'cli-session' ||
    statusRecord?.routeKind === 'local-loopback' ||
    statusRecord?.routeKind === 'local-worker'
      ? statusRecord.routeKind
      : undefined);

  let host = input.status?.provider ?? 'provider-generation';
  if (rawBaseUrl !== undefined) {
    if (rawBaseUrl.trim().toLowerCase() === 'local://worker') {
      host = 'local://worker';
    } else {
      try {
        host = new URL(rawBaseUrl).host;
      } catch {
        host = rawBaseUrl;
      }
    }
  }

  const connectionId =
    input.activeConnectionRoute?.connectionId ??
    oauthProfile?.profileId ??
    (typeof statusRecord?.connectionId === 'string' && statusRecord.connectionId.length > 0
      ? statusRecord.connectionId
      : undefined) ??
    snapshot?.selectedConnectionId ??
    input.status?.provider ??
    'provider-generation';

  if (
    input.status === undefined ||
    input.status.capability === 'untested' ||
    input.status.capability === 'incompatible'
  ) {
    return { connectionId, host, isLocalEndpoint: false, routeKind: 'disabled' };
  }

  const oauthRegionMatch =
    rawBaseUrl !== undefined &&
    (['chatgpt', 'kimi', 'xai'] as const).some(
      (oauthProvider) => findRegistryRegion(oauthProvider, rawBaseUrl)?.route === 'oauth',
    );
  // Explicit API-key metadata is authoritative, even for providers that also offer OAuth.
  if (
    rawCategory === 'api-key' ||
    rawRouteKind === 'api-key' ||
    statusRecord?.category === 'api-key' ||
    statusRecord?.routeKind === 'api-key'
  ) {
    return {
      connectionId,
      host,
      isLocalEndpoint: rawBaseUrl !== undefined && isLoopbackOrLocalHost(host),
      routeKind: 'paid',
    };
  }
  if (oauthProfile?.kind === 'chatgpt-oauth') {
    const route = input.activeConnectionRoute;
    const agrees =
      route === undefined ||
      (route.connectionId === oauthProfile.profileId &&
        route.category === 'subscription-oauth' &&
        route.routeKind === 'oauth');
    return {
      connectionId,
      host: rawBaseUrl === undefined ? 'api.openai.com' : host,
      isLocalEndpoint: false,
      routeKind: agrees ? 'subscription' : 'unknown',
    };
  }
  const isSubscriptionRoute =
    rawCategory === 'subscription-oauth' ||
    rawRouteKind === 'oauth' ||
    rawRouteKind === 'cli-session' ||
    (rawCategory === undefined && rawRouteKind === undefined && oauthRegionMatch);
  if (isSubscriptionRoute) {
    return { connectionId, host, isLocalEndpoint: false, routeKind: 'subscription' };
  }

  const declaredLocal =
    rawCategory === 'local-endpoint' ||
    rawRouteKind === 'local-loopback' ||
    rawRouteKind === 'local-worker';
  const isLanBridge = statusRecord?.isLanBridge === true;
  const hostIsLoopback = rawBaseUrl !== undefined && isLoopbackOrLocalHost(host);
  const isLocalEndpoint =
    !isLanBridge &&
    ((declaredLocal && (rawBaseUrl === undefined || hostIsLoopback)) || hostIsLoopback);
  if (isLocalEndpoint) {
    return { connectionId, host, isLocalEndpoint: true, routeKind: 'local' };
  }

  return { connectionId, host, isLocalEndpoint: false, routeKind: 'unknown' };
}

/**
 * Joy Code — a conversational shell over the guarded JOY Agent Engine.
 * Deterministic timeline intents remain available offline; other prompts use
 * the configured built-in JOY Agent Worker and stay behind the same approval
 * and revision boundary.
 */
export function AgentPanel({
  project,
  selectedClipIds,
  playheadUs,
  agentContext,
  onUndo,
  onProjectRevision,
  onQcAudioApplied,
  session,
  attachedAssetsForOwner,
  onDetachAsset,
  onAttachAsset,
  settings,
  activeConnectionRoute,
  onRefreshConnectionRoute,
  command,
  creativeBriefOptedIn = false,
  creativeBriefRunner,
  onCreativeBriefOptIn,
  joyAgentEngineClient,
  joyAgentRunController,
  joyAgentRunProjectId,
  agentPresenceStore,
  agentPreviewStore,
  observationAdapterFactory,
  resolveAudioAssetUrl,
  loadProjectAssetBlob,
  storage,
  sessionCoordinator,
  telegramChannelBridge,
  nativeProjectSessionHostFactory,
  onJoyCodeSessionIdentityChange,
  initialJoyCodeSessionId,
  attachmentProjectId,
  projectTitle,
  onProjectAssetAttached,
  onJoyCodeAttachmentOwnerChange,
  nativeApprovalRequired,
  nativeApproval,
  onOpenSettings,
  generatedMedia,
  generationAdapter,
  createStockAdapter,
  localVisualAdapter,
  onSeek,
  composerDraftStore,
  contextualPause,
}: {
  readonly project: SpikeProject;
  readonly selectedClipIds: readonly string[];
  readonly playheadUs: number;
  readonly agentContext: EditorContext;
  readonly onUndo: () => void;
  /** Notify the app shell after a model draft mutates the shared session. */
  readonly onProjectRevision?: () => void;
  /** Syncs the mixer state after an already-committed QC compound transaction. */
  readonly onQcAudioApplied?: (audio: AudioState) => void;
  readonly session: EditorSession;
  readonly attachedAssetsForOwner?: (
    owner: JoyCodeAttachmentOwner,
  ) => readonly JoyAgentAttachedAsset[];
  readonly onDetachAsset?: (assetId: string, owner: JoyCodeAttachmentOwner) => void;
  readonly onAttachAsset?: (asset: JoyAgentAttachedAsset, owner: JoyCodeAttachmentOwner) => void;
  readonly settings: AgentPolicyPreferences;
  /** Optional active connection metadata used for local vs subscription vs paid usage attribution. */
  readonly activeConnectionRoute?: ActiveAgentConnectionRoute;
  readonly onRefreshConnectionRoute?: () => void;
  readonly command?: AgentPanelCommand;
  readonly creativeBriefOptedIn?: boolean;
  readonly creativeBriefRunner?: (
    requestText: string,
    options?: CreativeBriefRunOptions,
  ) => Promise<CreativeBriefV1>;
  readonly onCreativeBriefOptIn?: () => Promise<void>;
  readonly joyAgentEngineClient?: JoyAgentEngineClient;
  /** App-owned lifecycle evidence; a test-only fallback is used when omitted. */
  readonly joyAgentRunController?: JoyAgentRunController;
  readonly joyAgentRunProjectId?: string;
  readonly agentPresenceStore?: AgentPresenceStore;
  readonly agentPreviewStore?: AgentPreviewStore;
  /**
   * Main-thread-only factory for bounded local evidence. Its output is paired
   * with the exact Worker tool catalog below; the model never receives the
   * resolver, decoder, cache, or evidence store.
   */
  readonly observationAdapterFactory?: JoyAgentObservationAdapterFactory;
  /**
   * Resolve one project audio asset id to a fetchable URL, for the Living Looks
   * "bake motion from audio" path (R2 / GAP 2). Absent → the affordance is
   * hidden.
   */
  readonly resolveAudioAssetUrl?: (assetId: string) => Promise<string>;
  readonly loadProjectAssetBlob?: (assetId: string) => Promise<Blob | undefined>;
  /** Writer-fenced browser persistence owned by the writable editor root. */
  readonly storage: ProjectWriterStorage;
  /** Project-lifetime session coordinator owned by the project writer root. */
  readonly sessionCoordinator?: JoyCodeSessionCoordinator;
  /** Optional project-lifetime desktop Telegram channel bridge (off/omitted in web mode). */
  readonly telegramChannelBridge?: JoyCodeTelegramChannelBridge;
  readonly nativeProjectSessionHostFactory?: () => Promise<
    JoyCodeProjectSessionNativeHost | undefined
  >;
  readonly onJoyCodeSessionIdentityChange?: (sessionId: string) => void;
  readonly initialJoyCodeSessionId?: string;
  /** Catalog identity; the session contract itself uses the timeline project ID. */
  readonly attachmentProjectId?: string;
  readonly projectTitle?: string;
  readonly onProjectAssetAttached?: (asset: BrowserAsset) => void;
  readonly onJoyCodeAttachmentOwnerChange?: (owner: JoyCodeAttachmentOwner | undefined) => void;
  readonly nativeApprovalRequired?: boolean;
  readonly nativeApproval?: AgentPanelNativeApproval;
  readonly onOpenSettings?: () => void;
  /**
   * Picture and video messages: the bytes reader (by job id, never by path) and
   * the handlers for Cancel, Add to library, Place on timeline, Save as and
   * Discard. Absent handlers do nothing (T-C06 wires the real ones).
   */
  readonly generatedMedia?: Omit<JoyCodeMediaPartsProps, 'parts'>;
  /** Present only when this host can safely start, inspect, and attach generated jobs. */
  readonly generationAdapter?: JoyAgentGenerationToolAdapter;
  /** Present on Desktop host when cloud stock tools are supported. */
  readonly createStockAdapter?: (
    assets: Map<string, VerifiedStockAsset>,
  ) => JoyAgentStockToolAdapter;
  /** Present on Desktop host for local WanGP visual bridge tools (0 credits). */
  readonly localVisualAdapter?: JoyAgentLocalVisualToolAdapter;
  /** Moves the editor playhead (microseconds). A QC report card's timecodes call it. */
  readonly onSeek?: (timeUs: number) => void;
  /** Optional shared composer draft/caret/bidi store across dock & floating hosts (`6C-02`). */
  readonly composerDraftStore?: JoyComposerDraftStore;
  /** Optional authoritative host contextual-pause binding for stationary live-turn Pause (`CI-3-01`). */
  readonly contextualPause?: AgentPresenceContextualPauseBinding;
}) {
  const createQcCompositionPorts = () => {
    const captures = new Set<IsolatedCompositionCapture>();
    let latestTextBoxes: readonly TimelineQcTextBox[] = [];
    return {
      getTextBoxes: () => latestTextBoxes,
      ...(loadProjectAssetBlob === undefined
        ? {}
        : {
            getComposition: async () => {
              const { createIsolatedCompositionCapture } =
                await import('./media-observation/isolated-composition-capture.js');
              const savedSession = latestSessionRef.current;
              const capture = createIsolatedCompositionCapture({
                visualProject: savedSession.visualProject,
                timelineProject: savedSession.timelineProject,
                loadProjectAssetBlob,
              });
              captures.add(capture);
              return capture.composition;
            },
            releaseComposition: (
              composition: IsolatedCompositionCapture['composition'] | undefined,
            ) => {
              const capture = [...captures].find((item) => item.composition === composition);
              if (capture === undefined) return;
              captures.delete(capture);
              capture.release();
            },
            collectTextBoxes: async (
              composition: IsolatedCompositionCapture['composition'] | undefined,
              signal: AbortSignal,
            ) => {
              const capture = [...captures].find((item) => item.composition === composition);
              if (capture === undefined) {
                latestTextBoxes = [];
                return { boxes: [], notMeasured: true };
              }
              const measured = await capture.collectTextBoxes(signal);
              latestTextBoxes = measured.boxes;
              return measured;
            },
          }),
    };
  };
  const registry = useMemo(() => createToolRegistry(), []);
  const auditRef = useRef(createAuditTrail());
  const handledCommandRef = useRef<number | undefined>(undefined);
  const thinkingTimerRef = useRef<number | undefined>(undefined);
  const messagesScrollRef = useRef<HTMLDivElement>(null);
  const attachInputRef = useRef<HTMLInputElement>(null);
  const pickerScopeRef = useRef<JoyCodePickerScope | undefined>(undefined);
  const handlePickerCancel = useCallback(() => {
    pickerScopeRef.current = undefined;
  }, []);
  const setAttachInputRef = useCallback(
    (input: HTMLInputElement | null) => {
      attachInputRef.current?.removeEventListener('cancel', handlePickerCancel);
      attachInputRef.current = input;
      if (input === null) pickerScopeRef.current = undefined;
      else input.addEventListener('cancel', handlePickerCancel);
    },
    [handlePickerCancel],
  );
  const joyCodeDropTargetRef = useRef<HTMLDivElement>(null);
  const composerTextareaRef = useRef<HTMLTextAreaElement>(null);
  const dockReparentObserverRef = useRef<MutationObserver | null>(null);
  const recentDockRecordsRef = useRef<MutationRecord[]>([]);
  useEffect(() => {
    const container = joyCodeDropTargetRef.current?.closest('.dv-content-container');
    if (container === null || container === undefined || typeof MutationObserver === 'undefined') {
      return;
    }
    const observer = new MutationObserver((records) => {
      recentDockRecordsRef.current.push(...records);
      queueMicrotask(() => {
        recentDockRecordsRef.current = [];
      });
    });
    observer.observe(container, { childList: true });
    dockReparentObserverRef.current = observer;
    return () => {
      if (dockReparentObserverRef.current === observer) {
        dockReparentObserverRef.current = null;
      }
      recentDockRecordsRef.current = [];
      observer.disconnect();
    };
  }, []);
  const mentionListboxId = useId();
  const [composerCursor, setComposerCursor] = useState(0);
  const [activeMentionIndex, setActiveMentionIndex] = useState(0);
  const [mentionDismissedQuery, setMentionDismissedQuery] = useState<string | undefined>(undefined);
  const [pending, setPending] = useState<PendingPlan | undefined>(undefined);
  const [lastRun, setLastRun] = useState<LastRun | undefined>(undefined);
  const [committedEdits, setCommittedEdits] = useState<readonly JoyCodeCommittedEditSummary[]>([]);
  const committedReceiptBindingsRef = useRef<Map<string, ReceiptUndoBinding>>(new Map());
  const receiptUndoInFlightRef = useRef<Set<string>>(new Set());
  const [attachImportProgress, setAttachImportProgress] = useState<
    DroppedImportProgressState | undefined
  >(undefined);
  const intakeAbortControllerRef = useRef<AbortController | undefined>(undefined);
  const intakeScopeRef = useRef<JoyCodeAttachmentIntakeScope | undefined>(undefined);
  const cancelAttachmentIntake = useCallback((cancellingUi = true) => {
    const controller = intakeAbortControllerRef.current;
    if (controller === undefined) {
      setAttachImportProgress(undefined);
      return;
    }
    if (!controller.signal.aborted) {
      if (cancellingUi) {
        setAttachImportProgress((current) =>
          current === undefined ? undefined : { ...current, cancelling: true },
        );
      } else {
        setAttachImportProgress(undefined);
      }
      controller.abort();
    } else if (!cancellingUi) {
      setAttachImportProgress(undefined);
    }
  }, []);
  const [thinkingThreadId, setThinkingThreadId] = useState<string | undefined>(undefined);
  const acpStoreSnapshot = useSyncExternalStore(
    acpLiveTurnStore.subscribe,
    acpLiveTurnStore.getSnapshot,
    acpLiveTurnStore.getSnapshot,
  );
  const [localActiveAcpThreadId, setActiveAcpThreadId] = useState<string | undefined>(undefined);
  const acpCompletedTurnMeta = acpStoreSnapshot.completedMetaByMessageId;
  const activeAcpRunControlRef = useRef<{
    readonly reqId: string;
    readonly threadId: string;
    readonly stopNow: (opts?: { readonly keepPresenceForPause?: boolean }) => void;
  } | null>(null);
  const [replyPreview, setReplyPreview] = useState<
    | {
        readonly runId: string;
        readonly threadId: string;
        readonly scope: GenerationPollScope;
        readonly text: string;
      }
    | undefined
  >(undefined);
  const [agentPhase, setAgentPhase] = useState<JoyAgentPhase | undefined>(undefined);
  const [agentRunId, setAgentRunId] = useState<string | undefined>(undefined);
  const [composerCapability, setComposerCapability] = useState<ComposerCapability>('edit');
  const [historyPopoverOpen, setHistoryPopoverOpen] = useState(false);
  const [studioToolsOpen, setStudioToolsOpen] = useState(false);
  const [looksActivityOpen, setLooksActivityOpen] = useState(false);
  const [livePublicPartsExpanded, setLivePublicPartsExpanded] = useState<
    Readonly<Record<string, boolean>>
  >({});
  const [liveToolParts, setLiveToolParts] = useState<readonly PublicToolPartItem[]>([]);
  const [livePlanSteps, setLivePlanSteps] = useState<readonly PublicTaskStepItem[]>([]);
  // Elapsed turn timer origin lives in a ref and ticks inside the memoized
  // `<WorkingElapsedLabel />` leaf (`S2-ui`), eliminating 1 Hz `AgentPanel` re-renders.
  const activeTurnTimerOriginRef = useRef<{
    readonly key: string;
    readonly startedAtMs: number;
  } | null>(null);
  const isNearBottomRef = useRef(true);
  const updateGenerationPartEvent = useEffectEvent(updateGenerationPart);
  useEffect(() => {
    if (composerCapability !== 'looks') setLooksActivityOpen(false);
  }, [composerCapability]);
  const [textMenu, setTextMenu] = useState<TimelineContextMenuState | undefined>(undefined);
  const [attachError, setAttachError] = useState<string | undefined>(undefined);
  const [attaching, setAttaching] = useState(false);
  const attachingRef = useRef(false);
  const engineStatus = joyAgentEngineClient?.getStatus();
  const capability = engineStatus?.capability;
  const privacyMode = settings.privacyMode;
  const activeRoutePrivacy = resolveActiveUsageRouteInfo({
    status: engineStatus,
    storage,
    activeConnectionRoute,
  });
  const isStrictlyLoopbackActiveRoute = activeRoutePrivacy.isLocalEndpoint;
  const isStrictlyLoopbackActiveRouteRef = useRef(isStrictlyLoopbackActiveRoute);
  isStrictlyLoopbackActiveRouteRef.current = isStrictlyLoopbackActiveRoute;
  const localOnlyBlocksActiveModel = privacyMode === 'local-only' && !isStrictlyLoopbackActiveRoute;
  const isEditReady = capability === 'tool-loop' && !localOnlyBlocksActiveModel;
  const isDisconnected = !isEditReady;
  let readinessText = '';
  if (capability === undefined) {
    readinessText =
      'Connect a model with JOY edit tools in Joy Code Settings to run natural-language JOY edits.';
  } else if (capability === 'untested') {
    readinessText = 'The model capability is untested. Test a model in Joy Code Settings.';
  } else if (capability === 'incompatible') {
    readinessText =
      'The configured model is incompatible. Test another model in Joy Code Settings.';
  } else if (capability === 'plan-only') {
    readinessText =
      'This model supports Creative Brief only. Connect a model with JOY edit tools in Joy Code Settings to run natural-language edits.';
  } else if (capability === 'tool-loop' && localOnlyBlocksActiveModel) {
    readinessText =
      'Local-only privacy mode blocks remote or LAN models. Switch to a loopback model or change privacy in Joy Code Settings.';
  } else {
    readinessText =
      'Edit readiness requires a tool-loop capable model. Configure a model in Joy Code Settings.';
  }
  // Subscribe to the project-lifetime session coordinator. Standalone component
  // tests without an App-owned coordinator fall back to a local coordinator
  // owned through a StrictMode-safe start/dispose lifecycle (zero side effects in render).
  const createFallbackSessionCoordinator = useCallback(
    () =>
      createJoyCodeSessionCoordinator({
        browserProjectId: project.id,
        ...(attachmentProjectId === undefined ? {} : { catalogProjectId: attachmentProjectId }),
        storage,
        ...(initialJoyCodeSessionId === undefined
          ? {}
          : { initialSessionId: initialJoyCodeSessionId }),
        ...(nativeProjectSessionHostFactory === undefined
          ? {}
          : { nativeProjectSessionHostFactory }),
        autoStart: false,
      }),
    [
      attachmentProjectId,
      initialJoyCodeSessionId,
      nativeProjectSessionHostFactory,
      project.id,
      storage,
    ],
  );
  const ownedSessionCoordinator = useOwnedLifecycleResource(
    sessionCoordinator === undefined,
    createFallbackSessionCoordinator,
  );
  const coordinator = sessionCoordinator ?? ownedSessionCoordinator!;
  const coordinatorSnapshot = useSyncExternalStore(
    coordinator.subscribe,
    coordinator.getSnapshot,
    coordinator.getSnapshot,
  );
  const telegramBridgeSnapshot = useSyncExternalStore(
    telegramChannelBridge?.subscribe ?? NOOP_SUBSCRIBE,
    telegramChannelBridge?.getSnapshot ?? NOOP_TELEGRAM_BRIDGE_SNAPSHOT,
    NOOP_TELEGRAM_BRIDGE_SNAPSHOT,
  );
  useEffect(() => {
    if (telegramChannelBridge !== undefined && telegramBridgeSnapshot.available) {
      void telegramChannelBridge.syncLocalOnlyPolicy(settings.privacyMode === 'local-only');
    }
  }, [settings.privacyMode, telegramBridgeSnapshot.available, telegramChannelBridge]);
  const sessionContract = coordinatorSnapshot.contract;
  const sessionContractRef = useRef(sessionContract);
  sessionContractRef.current = sessionContract;
  const sessionTransition = coordinatorSnapshot.transitioning;
  const sessionTransitionRef = useRef(sessionTransition);
  sessionTransitionRef.current = sessionTransition;
  const panelScopeGenerationRef = useRef(0);
  const lastCoordinatorScopeRef = useRef({
    coordinator,
    scopeEpoch: coordinatorSnapshot.scopeEpoch,
  });
  if (
    lastCoordinatorScopeRef.current.coordinator !== coordinator ||
    lastCoordinatorScopeRef.current.scopeEpoch !== coordinatorSnapshot.scopeEpoch
  ) {
    lastCoordinatorScopeRef.current = {
      coordinator,
      scopeEpoch: coordinatorSnapshot.scopeEpoch,
    };
    panelScopeGenerationRef.current += 1;
  }
  const sessionScopeEpochRef = useRef(panelScopeGenerationRef.current);
  sessionScopeEpochRef.current = panelScopeGenerationRef.current;
  const attachmentProjectRef = useRef(attachmentProjectId ?? project.id);
  useLayoutEffect(() => {
    // A catalog switch can keep the same timeline ID; invalidate in-flight intake either way.
    attachmentProjectRef.current = attachmentProjectId ?? project.id;
    panelScopeGenerationRef.current += 1;
    sessionScopeEpochRef.current = panelScopeGenerationRef.current;
    cancelAttachmentIntake(false);
    committedReceiptBindingsRef.current.clear();
    receiptUndoInFlightRef.current.clear();
    setCommittedEdits([]);
  }, [attachmentProjectId, cancelAttachmentIntake, project.id]);
  useLayoutEffect(
    () => () => {
      // Invalidate copies even when no native session host is configured.
      panelScopeGenerationRef.current += 1;
      sessionScopeEpochRef.current = panelScopeGenerationRef.current;
      pickerScopeRef.current = undefined;
      cancelAttachmentIntake(false);
    },
    [cancelAttachmentIntake],
  );
  const sessionPersistenceNotice = coordinatorSnapshot.persistenceNotice;
  const sessionPersistenceStatusRef = useRef<HTMLDivElement>(null);
  const nativeRecoveryAvailable = coordinatorSnapshot.nativeRecoveryAvailable;
  const [nativeRecoveryConfirm, setNativeRecoveryConfirm] = useState(false);
  const [sessionRenameValue, setSessionRenameValue] = useState('');
  const [sessionRenameOpen, setSessionRenameOpen] = useState(false);
  const activeTurnLeaseRef = useRef<JoyCodeTurnLease | undefined>(undefined);
  const activeSession = coordinatorSnapshot.activeSession;
  const hostCatalogProjectId = joyAgentRunProjectId ?? attachmentProjectId ?? project.id;
  useEffect(() => {
    const unregister = acpLiveTurnStore.setHostCoordinator(
      project.id,
      coordinator,
      hostCatalogProjectId,
    );
    return unregister;
  }, [coordinator, hostCatalogProjectId, project.id]);
  useEffect(() => {
    const activeId = sessionContract.activeSessionId;
    const deliveries = acpLiveTurnStore.takePendingDeliveries(
      project.id,
      activeId,
      hostCatalogProjectId,
    );
    if (deliveries.length === 0) return;
    const scope = coordinator.getVerifiedScope(activeId);
    if (scope === undefined) return;
    for (const delivery of deliveries) {
      const admitted = coordinator.beginTurn(scope, 'desktop', delivery.reqId, {
        runId: delivery.reqId,
      });
      if (!admitted.ok) continue;
      if (delivery.body.trim().length > 0 || delivery.meta !== undefined) {
        const appended = coordinator.append(admitted.lease, {
          role: 'assistant',
          body: delivery.body,
          ...(delivery.parts !== undefined ? { parts: delivery.parts } : {}),
        });
        if (appended.ok && delivery.meta !== undefined) {
          acpLiveTurnStore.saveCompletedTurnMeta(appended.messageId, delivery.meta);
        }
      }
      coordinator.finish(admitted.lease, delivery.outcome);
    }
  }, [coordinator, hostCatalogProjectId, project.id, sessionContract.activeSessionId]);
  const attachmentOwner = useMemo(
    () =>
      sessionContract.projectId === project.id
        ? {
            projectId: attachmentProjectId ?? project.id,
            sessionId: sessionContract.activeSessionId,
          }
        : undefined,
    [attachmentProjectId, project.id, sessionContract.activeSessionId, sessionContract.projectId],
  );
  const attachedAssets = useMemo(
    () => (attachmentOwner === undefined ? [] : (attachedAssetsForOwner?.(attachmentOwner) ?? [])),
    [attachedAssetsForOwner, attachmentOwner],
  );
  useLayoutEffect(() => {
    onJoyCodeAttachmentOwnerChange?.(
      sessionTransition || sessionContract.projectId !== project.id
        ? undefined
        : {
            projectId: attachmentProjectId ?? project.id,
            sessionId: sessionContract.activeSessionId,
          },
    );
  }, [
    onJoyCodeAttachmentOwnerChange,
    attachmentProjectId,
    project.id,
    sessionContract.activeSessionId,
    sessionContract.projectId,
    sessionTransition,
  ]);
  const activeComposerDraftStore = useMemo(
    () => composerDraftStore ?? new JoyComposerDraftStore(),
    [composerDraftStore],
  );
  const activeDraftScopeKey = composerDraftScopeKey(
    sessionContract.projectId,
    sessionContract.activeSessionId,
  );
  const [draft, setDraftState] = useState(() => {
    const sharedText = activeComposerDraftStore.getDraft(activeDraftScopeKey).text;
    return sharedText.length > 0 ? sharedText : coordinator.getLiveDraft().text;
  });
  const draftRef = useRef(draft);
  draftRef.current = draft;
  const draftEditEpochRef = useRef(coordinator.getLiveDraft().epoch);
  const setDraft = useCallback((next: string | ((current: string) => string)) => {
    setDraftState((current) => {
      const resolved = typeof next === 'function' ? next(current) : next;
      draftRef.current = resolved;
      return resolved;
    });
  }, []);
  const lastDraftSyncRef = useRef({
    coordinator,
    browserProjectId: coordinatorSnapshot.browserProjectId,
    activeSessionId: coordinatorSnapshot.activeSessionId,
    nativeMode: coordinatorSnapshot.nativeMode,
  });
  useEffect(() => {
    const prev = lastDraftSyncRef.current;
    const scopeChanged =
      prev.coordinator !== coordinator ||
      prev.browserProjectId !== coordinatorSnapshot.browserProjectId ||
      prev.activeSessionId !== coordinatorSnapshot.activeSessionId;
    const hydratedNative =
      prev.nativeMode === 'loading' && coordinatorSnapshot.nativeMode === 'ready';
    lastDraftSyncRef.current = {
      coordinator,
      browserProjectId: coordinatorSnapshot.browserProjectId,
      activeSessionId: coordinatorSnapshot.activeSessionId,
      nativeMode: coordinatorSnapshot.nativeMode,
    };
    if (scopeChanged || hydratedNative) {
      const nextDraft = coordinator.getLiveDraft().text;
      draftEditEpochRef.current = coordinator.getLiveDraft().epoch;
      setDraft(nextDraft);
    }
  }, [
    coordinator,
    coordinatorSnapshot.activeSessionId,
    coordinatorSnapshot.browserProjectId,
    coordinatorSnapshot.nativeMode,
    setDraft,
  ]);
  const conversation = coordinatorSnapshot.activeConversation;
  const conversationRef = useRef(conversation);
  conversationRef.current = conversation;

  useEffect(() => {
    onJoyCodeSessionIdentityChange?.(sessionContract.activeSessionId);
  }, [onJoyCodeSessionIdentityChange, sessionContract.activeSessionId]);
  const setConversation = (action: React.SetStateAction<JoyCodeConversation>) => {
    const updater = (current: JoyCodeConversation) =>
      typeof action === 'function' ? action(current) : action;
    const activeLease = activeTurnLeaseRef.current;
    if (activeLease !== undefined && coordinator.isLeaseCurrent(activeLease)) {
      coordinator.updateConversationForLease(activeLease, updater);
    } else {
      const scope = coordinator.getVerifiedScope(sessionContractRef.current.activeSessionId);
      if (scope !== undefined) {
        coordinator.updateConversationScoped(scope, updater);
      }
    }
    const latest = coordinator.getSnapshot();
    sessionContractRef.current = latest.contract;
    conversationRef.current = latest.activeConversation;
  };
  const setConversationRef = useRef(setConversation);
  setConversationRef.current = setConversation;
  const generationAdapterRef = useRef(generationAdapter);
  generationAdapterRef.current = generationAdapter;
  const generationProjectRef = useRef(project.id);
  generationProjectRef.current = project.id;
  const pendingGenerationRequestsRef = useRef(new Map<string, PendingGenerationCostRequest>());
  const invalidatePendingGenerationApprovals = () => {
    pendingGenerationRequestsRef.current.clear();
    setGenerationCostRequest(undefined);
  };
  const sessionIdentityRef = useRef(sessionContract.activeSessionId);
  sessionIdentityRef.current = sessionContract.activeSessionId;
  const currentGenerationScope = useCallback(
    (): GenerationPollScope => ({
      projectId: project.id,
      sessionId: sessionIdentityRef.current,
      scopeEpoch: sessionScopeEpochRef.current,
      conversationId: conversationRef.current.id,
    }),
    [project.id],
  );
  const isCurrentGenerationScope = useCallback(
    (scope: GenerationPollScope): boolean =>
      generationProjectRef.current === scope.projectId &&
      sessionIdentityRef.current === scope.sessionId &&
      sessionScopeEpochRef.current === scope.scopeEpoch &&
      conversationRef.current.id === scope.conversationId,
    [],
  );
  const generationPollsRef = useRef(
    new Map<
      string,
      GenerationPollScope & { stopped: boolean; timer: number | undefined; statusErrors: number }
    >(),
  );
  const startGenerationPollingRef = useRef<
    (
      jobId: string,
      mediaKind: 'image' | 'video',
      messageId: string,
      startedAt: string,
      scope: GenerationPollScope,
    ) => void
  >(() => undefined);
  const [generationCostRequest, setGenerationCostRequest] =
    useState<PendingGenerationCostRequest>();
  const [recipeRunningId, setRecipeRunningId] = useState<string | undefined>(undefined);
  const recipeRunScopeRef = useRef<CreativeSkillRunScope | undefined>(undefined);
  // Shared invocation fence for deterministic recipes and Living Looks. Every
  // staged path must register here so Stop/project transitions invalidate the
  // exact run before its preview can be approved.
  const recipeInvocationRef = useRef<RecipeInvocation | undefined>(undefined);
  const recipeStagedChangeSetRef = useRef<string | undefined>(undefined);
  const [lookRunningId, setLookRunningId] = useState<string | undefined>(undefined);
  // Production passes an App-owned controller so panel remounts cannot revive
  // authority or lose lifecycle evidence. Keep an isolated fallback for
  // focused component tests and older embedders that have not adopted F4 yet.
  const runController = useMemo(
    () =>
      joyAgentRunController ??
      createJoyAgentRunController({
        projectId: joyCodeRunConversationId(project.id),
        conversationId: joyCodeRunConversationId(sessionContract.activeSessionId),
        eventVersion: JOY_AGENT_SCOPED_RUN_EVENT_VERSION,
      }),
    [joyAgentRunController, project.id, sessionContract.activeSessionId],
  );
  const conversationProjectIdRef = useRef(project.id);
  const draftScopeSynced =
    sessionContract.projectId === project.id &&
    conversationProjectIdRef.current === project.id &&
    !sessionTransition;
  useEffect(() => {
    if (!draftScopeSynced) return;
    const existing = activeComposerDraftStore.getDraft(activeDraftScopeKey);
    if (existing.text !== draft) {
      activeComposerDraftStore.setText(activeDraftScopeKey, draft);
    }
  }, [activeComposerDraftStore, activeDraftScopeKey, draft, draftScopeSynced]);
  const [creativeBriefContext, setCreativeBriefContext] = useState<CreativeBriefV1 | undefined>(
    undefined,
  );
  const proposalTargetsRef = useRef(new Map<string, readonly JoyAgentTarget[]>());
  const skillLifecycleCacheRef = useRef<CreativeSkillLifecycleCache>(
    new CreativeSkillLifecycleCache(),
  );
  const skillLifecycleSessionIdRef = useRef<string | undefined>(undefined);
  const skillLifecycleLastPhaseRef = useRef<CreativeWorkflowPhase | undefined>(undefined);
  // A store is deliberately scoped to one mounted project/session. Async work
  // from an old session only retains its now-detached store, not authority over
  // the current panel.
  const preparedChanges = useMemo(
    () => createPreparedChangesForScope(project.id, session),
    [project.id, session],
  );
  const preparedChangesRef = useRef(preparedChanges);
  preparedChangesRef.current = preparedChanges;
  const preparedScopeRef = useRef({ projectId: project.id, session, epoch: 1 });
  if (
    preparedScopeRef.current.projectId !== project.id ||
    preparedScopeRef.current.session !== session
  )
    preparedScopeRef.current = {
      projectId: project.id,
      session,
      epoch: preparedScopeRef.current.epoch + 1,
    };
  const preparedSessionEpoch = preparedScopeRef.current.epoch;
  const latestSettingsRef = useRef(settings);
  latestSettingsRef.current = settings;
  const latestSessionRef = useRef(session);
  latestSessionRef.current = session;
  const latestAgentContextRef = useRef(agentContext);
  latestAgentContextRef.current = agentContext;
  const latestProjectIdRef = useRef(project.id);
  latestProjectIdRef.current = project.id;
  const activeModelRunIdRef = useRef<string | undefined>(undefined);
  /** The request each failure card's "Try again" re-runs, saved when the failure happens. */
  const [retryTargets] = useState(createJoyCodeRetryTargets);
  const activeComposerHostLeaseRef = useRef<JoyAgentComposerHostLease | undefined>(undefined);
  const nativeApprovalStopRef = useRef<{ runId: string; controller: AbortController } | undefined>(
    undefined,
  );
  const projectedApprovalRef = useRef<
    | {
        readonly changeSetId: string;
        readonly revision: string;
      }
    | undefined
  >(undefined);
  const sessionScopeRef = useRef({
    projectId: project.id,
    session,
    revision: session.projectRevisionId,
  });
  const modelChangeSetIdRef = useRef<string | undefined>(undefined);
  const deferredPreviewApprovalRef = useRef<DeferredPreviewApproval | undefined>(undefined);
  const presenceBridgeRef = useRef<JoyAgentPresenceBridge | undefined>(undefined);
  const liveActivityTrackerRef = useRef(createJoyAgentLiveActivityTracker(project.id));
  const handoffTimersRef = useRef<Set<number>>(new Set());
  const clearTrackedPresenceTimers = useCallback((): void => {
    for (const timerId of handoffTimersRef.current) {
      window.clearTimeout(timerId);
    }
    handoffTimersRef.current.clear();
  }, []);
  const scheduleTrackedHandoff = useCallback(
    (expectedRunId: string, delayMs: number): void => {
      const timerId = window.setTimeout(() => {
        handoffTimersRef.current.delete(timerId);
        agentPresenceStore?.completeHandoff(expectedRunId);
      }, delayMs);
      handoffTimersRef.current.add(timerId);
    },
    [agentPresenceStore],
  );
  const [modelChangeSetId, setModelChangeSetId] = useState<string | undefined>(undefined);
  const modelRunnerRef = useRef(new JoyCodeCompoundRunner());
  // The lease and candidate remain in private refs. React receives only a
  // redacted count/range/status, never frame IDs, a prompt, bytes, endpoint,
  // or BYOK material.
  // The QC host adapter of the current quality-check run, if any. A new run or an
  // unmount disposes the previous one so its report and frame store do not outlive it.
  const qcAdapterRef = useRef<QcHostAdapter | undefined>(undefined);
  const qcApprovalWaiterRef = useRef<((approved: boolean) => void) | undefined>(undefined);
  const [qcFrameConsent, setQcFrameConsent] = useState<
    Pick<QcFrameConsentRequest, 'frameCount' | 'approximateBytes' | 'range'> | undefined
  >();
  const qcFrameConsentWaiterRef = useRef<
    | {
        readonly request: QcFrameConsentRequest;
        readonly signal: AbortSignal;
        readonly resolve: (approved: boolean) => void;
        readonly onAbort: () => void;
      }
    | undefined
  >(undefined);
  const settleQcFrameConsent = useCallback((approved: boolean): void => {
    const waiter = qcFrameConsentWaiterRef.current;
    if (waiter === undefined) return;
    qcFrameConsentWaiterRef.current = undefined;
    waiter.signal.removeEventListener('abort', waiter.onAbort);
    setQcFrameConsent(undefined);
    waiter.resolve(approved);
  }, []);
  const requestQcFrameConsent = useCallback(
    (request: QcFrameConsentRequest, signal: AbortSignal): Promise<boolean> =>
      new Promise((resolve) => {
        if (
          signal.aborted ||
          qcFrameConsentWaiterRef.current !== undefined ||
          request.approximateBytes < 1 ||
          request.approximateBytes > MAX_PRIVATE_OBSERVATION_FIRST_RELEASE_BYTES
        ) {
          resolve(false);
          return;
        }
        const onAbort = (): void => {
          const waiter = qcFrameConsentWaiterRef.current;
          if (waiter?.request !== request) return;
          qcFrameConsentWaiterRef.current = undefined;
          setQcFrameConsent(undefined);
          resolve(false);
        };
        qcFrameConsentWaiterRef.current = { request, signal, resolve, onAbort };
        setQcFrameConsent({
          frameCount: request.frameCount,
          approximateBytes: request.approximateBytes,
          range: request.range,
        });
        signal.addEventListener('abort', onAbort, { once: true });
      }),
    [],
  );
  // One report card per QC report, kept beside the conversation by message id. The message itself is an
  // ordinary assistant line (the summary), so a reload shows that line and ordinary chat is unchanged.
  const [qcCards, setQcCards] = useState<
    readonly { readonly messageId: string; readonly view: QcReportView }[]
  >([]);
  const qcCardMessageIdsRef = useRef(new Map<string, string>());
  /** The cached image probe of the connected model. It never starts a probe itself. */
  const qcImageSupported = useCallback((): boolean => {
    const media = joyAgentEngineClient?.getMediaCapabilities();
    return (
      media !== undefined &&
      media.modelId === (joyAgentEngineClient?.getStatus()?.modelId ?? '') &&
      media.image === 'supported' &&
      media.modalities.includes('image')
    );
  }, [joyAgentEngineClient]);
  const qcPrivacyAllowed = useCallback(
    (): boolean => latestSettingsRef.current.privacyMode !== 'local-only',
    [],
  );
  useEffect(() => () => settleQcFrameConsent(false), [settleQcFrameConsent]);
  const observationReviewLeaseRef = useRef<PrivateObservationReviewLease | undefined>(undefined);
  const observationReviewControllerRef = useRef<ObservationReviewController | undefined>(undefined);
  const observationReviewRegistrationRef = useRef(0);
  const observationReviewWaiterRef = useRef<ObservationReviewWaiter | undefined>(undefined);
  const [observationReviewDisplay, setObservationReviewDisplay] = useState<
    ObservationReviewDisplay | undefined
  >(undefined);
  const [observationReviewUi, setObservationReviewUi] = useState<ObservationReviewUiState>({
    status: 'idle',
  });
  const presenceState = useSyncExternalStore(
    agentPresenceStore?.subscribe ?? NOOP_SUBSCRIBE,
    agentPresenceStore?.getState ?? NOOP_PRESENCE_SNAPSHOT,
    NOOP_PRESENCE_SNAPSHOT,
  );
  const previewBundle = useSyncExternalStore(
    agentPreviewStore?.subscribe ?? NOOP_SUBSCRIBE,
    agentPreviewStore?.getBundle ?? NOOP_PREVIEW_BUNDLE,
    NOOP_PREVIEW_BUNDLE,
  );
  const runLifecycle = useSyncExternalStore(
    runController.subscribe,
    runController.getSnapshot,
    runController.getSnapshot,
  );

  const settleObservationReviewWaiter = useCallback((error?: Error): void => {
    const waiter = observationReviewWaiterRef.current;
    if (waiter === undefined) return;
    observationReviewWaiterRef.current = undefined;
    waiter.unsubscribe?.();
    if (waiter.timer !== undefined) window.clearTimeout(waiter.timer);
    if (error === undefined) waiter.resolve();
    else waiter.reject(error);
  }, []);

  const settleObservationReviewWaiterFor = useCallback(
    (waiter: ObservationReviewWaiter, error?: Error): void => {
      if (observationReviewWaiterRef.current !== waiter) return;
      settleObservationReviewWaiter(error);
    },
    [settleObservationReviewWaiter],
  );

  const discardObservationReview = useCallback((): void => {
    observationReviewRegistrationRef.current += 1;
    observationReviewControllerRef.current?.dispose();
    observationReviewControllerRef.current = undefined;
    observationReviewLeaseRef.current = undefined;
    settleObservationReviewWaiter(new Error('JOY observation review was dismissed.'));
    setObservationReviewDisplay(undefined);
    setObservationReviewUi({ status: 'idle' });
  }, [settleObservationReviewWaiter]);

  const currentObservationReviewAuthority = useCallback(():
    ObservationTransferAuthority | undefined => {
    const review = observationReviewLeaseRef.current;
    const status = joyAgentEngineClient?.getStatus();
    const liveSession = latestSessionRef.current;
    if (
      review === undefined ||
      review.expiresAtMs <= Date.now() ||
      status === undefined ||
      status.modelId !== review.candidate.authority.modelId ||
      liveSession.visualProject.id !== review.candidate.authority.projectId ||
      liveSession.projectRevisionId !== review.candidate.authority.revision ||
      digestJoyAgentPolicy(latestSettingsRef.current) !==
        review.candidate.authority.promptPolicyDigest
    )
      return undefined;
    return review.candidate.authority;
  }, [joyAgentEngineClient]);

  const registerObservationReviewCandidate = useCallback(
    async (
      recipeScope: CreativeSkillRunScope | undefined,
      bridge: JoyAgentObservationHostBridge,
      observationId: string,
    ): Promise<void> => {
      const client = joyAgentEngineClient;
      if (client === undefined) return;
      if (
        recipeScope !== undefined &&
        recipeInvocationRef.current?.scope.runId !== recipeScope.runId
      )
        return;
      const candidate = bridge.createReviewCandidate(observationId);
      const status = client.getStatus();
      if (
        candidate === undefined ||
        status === undefined ||
        status.modelId !== candidate.authority.modelId ||
        latestSessionRef.current.visualProject.id !== candidate.authority.projectId ||
        latestSessionRef.current.projectRevisionId !== candidate.authority.revision ||
        digestJoyAgentPolicy(latestSettingsRef.current) !== candidate.authority.promptPolicyDigest
      )
        return;
      const registration = ++observationReviewRegistrationRef.current;
      const expiresAtMs = Date.now() + OBSERVATION_REVIEW_TTL_MS;
      const lease = await client.registerObservationReviewLease({
        authority: candidate.authority,
        manifestId: candidate.manifest.manifestId,
        range: candidate.range,
        evidenceIds: candidate.evidenceIds,
        expiresAtMs,
      });
      if (
        lease === undefined ||
        registration !== observationReviewRegistrationRef.current ||
        lease.expiresAtMs < expiresAtMs ||
        latestSessionRef.current.visualProject.id !== candidate.authority.projectId ||
        latestSessionRef.current.projectRevisionId !== candidate.authority.revision ||
        client.getStatus()?.modelId !== candidate.authority.modelId ||
        digestJoyAgentPolicy(latestSettingsRef.current) !== candidate.authority.promptPolicyDigest
      )
        return;
      observationReviewControllerRef.current?.dispose();
      observationReviewControllerRef.current = undefined;
      observationReviewLeaseRef.current = Object.freeze({
        bridge,
        candidate,
        leaseId: lease.leaseId,
        expiresAtMs: lease.expiresAtMs,
        ...(recipeScope === undefined ? {} : { recipeRunId: recipeScope.runId }),
      });
      setObservationReviewDisplay(
        Object.freeze({
          evidenceCount: candidate.evidenceIds.length,
          range: candidate.range,
          modelId: candidate.authority.modelId,
        }),
      );
      setObservationReviewUi({ status: 'idle' });
    },
    [joyAgentEngineClient],
  );

  const bindObservationReviewWaiter = useCallback(
    (controller: ObservationReviewController): void => {
      const waiter = observationReviewWaiterRef.current;
      if (waiter === undefined) return;
      const removePreviousBinding = waiter.unsubscribe;
      removePreviousBinding?.();
      const observe = (state: ObservationReviewState): void => {
        if (state.status === 'reviewed') settleObservationReviewWaiterFor(waiter);
        else if (state.status === 'failed' || state.status === 'cancelled')
          settleObservationReviewWaiterFor(
            waiter,
            new Error(`JOY observation review ${state.status}.`),
          );
      };
      const unsubscribe = controller.subscribe(observe);
      waiter.unsubscribe = () => {
        removePreviousBinding?.();
        unsubscribe();
      };
      observe(controller.getState());
    },
    [settleObservationReviewWaiterFor],
  );

  const waitForObservationReview = useCallback(
    (scope: CreativeSkillRunScope, signal: AbortSignal): Promise<void> => {
      const review = observationReviewLeaseRef.current;
      const invocation = recipeInvocationRef.current;
      if (
        invocation === undefined ||
        invocation.scope.runId !== scope.runId ||
        invocation.controller.signal.aborted ||
        review === undefined ||
        review.recipeRunId !== scope.runId ||
        // The recipe lifecycle scope identifies the durable editor project;
        // observation authority identifies the visual document carried by the
        // captured context. Those IDs are associated, but are not required to
        // be equal.
        review.candidate.authority.projectId !== invocation.contextProjectId ||
        latestSessionRef.current.visualProject.id !== invocation.contextProjectId ||
        review.candidate.authority.revision !== scope.revision ||
        review.candidate.authority.run.epoch !== scope.epoch
      ) {
        return Promise.reject(new Error('JOY observation review is unavailable for this run.'));
      }
      const current = observationReviewControllerRef.current?.getState();
      if (current?.status === 'reviewed') return Promise.resolve();
      if (current?.status === 'failed' || current?.status === 'cancelled')
        return Promise.reject(new Error(`JOY observation review ${current.status}.`));
      if (signal.aborted) return Promise.reject(new Error('JOY observation review was cancelled.'));
      return new Promise<void>((resolve, reject) => {
        settleObservationReviewWaiter(new Error('JOY observation review was superseded.'));
        const waiter: ObservationReviewWaiter = { scope, resolve, reject };
        observationReviewWaiterRef.current = waiter;
        const onAbort = (): void => {
          if (observationReviewWaiterRef.current !== waiter) return;
          observationReviewControllerRef.current?.cancel();
          discardObservationReview();
        };
        signal.addEventListener('abort', onAbort, { once: true });
        const timer = window.setTimeout(() => {
          if (observationReviewWaiterRef.current !== waiter) return;
          observationReviewControllerRef.current?.cancel();
          discardObservationReview();
        }, OBSERVATION_REVIEW_TTL_MS);
        waiter.timer = timer;
        waiter.unsubscribe = () => signal.removeEventListener('abort', onAbort);
        const controller = observationReviewControllerRef.current;
        if (controller !== undefined) bindObservationReviewWaiter(controller);
      });
    },
    [bindObservationReviewWaiter, discardObservationReview, settleObservationReviewWaiter],
  );

  const prepareObservationReview = useCallback((): void => {
    const client = joyAgentEngineClient;
    const review = observationReviewLeaseRef.current;
    const media = client?.getMediaCapabilities();
    const status = client?.getStatus();
    if (
      client === undefined ||
      review === undefined ||
      media?.modelId !== review.candidate.authority.modelId ||
      media.image !== 'supported' ||
      !media.modalities.includes('image') ||
      status === undefined
    ) {
      setObservationReviewUi({
        status: 'failed',
        message: 'Test image capability in Joy Code Settings before reviewing local images.',
      });
      return;
    }
    observationReviewControllerRef.current?.dispose();
    const candidate = review.candidate;
    const controller = createObservationReviewController({
      bridge: review.bridge,
      currentAuthority: currentObservationReviewAuthority,
      createHostTransfer: ({ evidenceResolver, currentAuthority }) =>
        createWorkerObservationReviewTransfer({
          engineClient: client,
          evidenceResolver,
          currentAuthority,
          lease: () => {
            const current = observationReviewLeaseRef.current;
            return current !== undefined && current.candidate === candidate
              ? Object.freeze({ leaseId: current.leaseId, expiresAtMs: current.expiresAtMs })
              : undefined;
          },
          markReviewed: (authority, manifest, evidenceIds) => {
            const current = observationReviewLeaseRef.current;
            if (
              current === undefined ||
              current.candidate !== candidate ||
              !sameObservationTransferAuthority(current.candidate.authority, authority) ||
              current.candidate.manifest.manifestId !== manifest.manifestId ||
              current.candidate.evidenceIds.length !== evidenceIds.length ||
              !current.candidate.evidenceIds.every((id, index) => id === evidenceIds[index])
            )
              return false;
            return current.bridge.markReviewedEvidence({
              authority,
              manifest,
              range: current.candidate.range,
              evidenceIds,
            });
          },
        }),
    });
    observationReviewControllerRef.current = controller;
    controller.subscribe((next) => {
      setObservationReviewUi(reviewUiState(next));
      const waiter = observationReviewWaiterRef.current;
      const lease = observationReviewLeaseRef.current;
      if (waiter === undefined || lease?.recipeRunId !== waiter.scope.runId) return;
      if (next.status === 'reviewed') settleObservationReviewWaiterFor(waiter);
      else if (next.status === 'failed' || next.status === 'cancelled')
        settleObservationReviewWaiterFor(
          waiter,
          new Error(`JOY observation review ${next.status}.`),
        );
    });
    bindObservationReviewWaiter(controller);
    const providerCapability =
      status.capability === 'tool-loop'
        ? ({ state: 'structured-tools', diagnostic: 'structured-tool-proven' } as const)
        : status.capability === 'plan-only'
          ? ({ state: 'plan-only', diagnostic: 'plan-only-proven' } as const)
          : ({ state: 'unavailable', diagnostic: 'provider-probe-missing' } as const);
    const preparedReviewState = controller.prepareReview({
      authority: candidate.authority,
      manifest: candidate.manifest,
      range: candidate.range,
      evidenceIds: candidate.evidenceIds,
      modalities: ['image'],
      prompt: OBSERVATION_REVIEW_PROMPT,
      providerCapability,
      mediaCapability: { modelId: candidate.authority.modelId, modalities: ['image'] },
    });
    setObservationReviewUi(reviewUiState(preparedReviewState));
  }, [
    bindObservationReviewWaiter,
    currentObservationReviewAuthority,
    joyAgentEngineClient,
    settleObservationReviewWaiterFor,
  ]);

  const approveObservationReview = useCallback((): void => {
    const controller = observationReviewControllerRef.current;
    const review = observationReviewLeaseRef.current;
    if (controller === undefined || review === undefined) return;
    const expiresAtMs = Math.min(review.expiresAtMs, Date.now() + OBSERVATION_REVIEW_TTL_MS);
    void controller.grantUserApprovedReview({
      maxRequests: 1,
      maxBytes: OBSERVATION_REVIEW_MAX_BYTES,
      expiresAtMs,
    });
  }, []);

  const acceptRunLifecycle = useCallback(
    (
      run: JoyAgentRunIterator['run'],
      state: JoyAgentActiveRunState,
      options: {
        readonly at?: string;
        readonly seq?: number;
        readonly display?: string;
        readonly errorCode?: JoyAgentRunErrorCode;
        readonly changeSetVersion?: number;
        readonly artifacts?: readonly JoyAgentRunArtifactReference[];
      } = {},
    ): JoyAgentRunEventAcceptance | undefined => {
      const current = runController.getSnapshot().run;
      if (
        current === undefined ||
        current.scope.runId !== run.runId ||
        current.scope.epoch !== run.epoch
      )
        return undefined;
      return runController.acceptHost({
        scope: {
          // The editor's durable project key can differ from the timeline
          // document's ID. The App-owned controller is the scope authority.
          projectId: current.scope.projectId,
          runId: run.runId,
          epoch: run.epoch,
          seq: options.seq ?? current.scope.seq + 1,
        },
        state,
        at: options.at ?? new Date().toISOString(),
        ...(options.display === undefined ? {} : { display: options.display }),
        ...(options.errorCode === undefined ? {} : { errorCode: options.errorCode }),
        ...(options.changeSetVersion === undefined
          ? {}
          : { changeSetVersion: options.changeSetVersion }),
        ...(options.artifacts === undefined ? {} : { artifacts: options.artifacts }),
      });
    },
    [runController],
  );

  const revokeActiveComposerHostLease = useCallback((runId?: string): void => {
    const lease = activeComposerHostLeaseRef.current;
    if (lease === undefined || (runId !== undefined && lease.run.runId !== runId)) return;
    revokeJoyAgentComposerHostLease(lease);
    activeComposerHostLeaseRef.current = undefined;
  }, []);

  const beginRunLifecycle = useCallback(
    (run: JoyAgentRunIterator['run']): void => {
      runController.start({
        runId: run.runId,
        epoch: run.epoch,
        at: new Date().toISOString(),
        state: 'inspecting',
        display: 'JOY is inspecting the project.',
      });
    },
    [runController],
  );

  const cancelRunLifecycle = useCallback(
    (runId: string, display = 'JOY run cancelled.'): void => {
      const current = runController.getSnapshot().run;
      if (current === undefined || current.scope.runId !== runId) return;
      revokeActiveComposerHostLease(runId);
      runController.requestCancel(new Date().toISOString(), display);
      const pending = runController.getSnapshot().run;
      if (pending === undefined || pending.scope.runId !== runId) return;
      acceptRunLifecycle({ runId: pending.scope.runId, epoch: pending.scope.epoch }, 'cancelled', {
        display,
      });
    },
    [acceptRunLifecycle, revokeActiveComposerHostLease, runController],
  );

  /**
   * Preview bundles are keyed by the prepared, epoch-qualified plan ID. Never
   * pass a bare Worker run ID to the store: it would leave the matching staged
   * overlay behind after cancellation while still protecting a newer run.
   */
  const clearAgentPreviewForSourceRun = useCallback(
    (sourceRunId?: string): void => {
      const bundle = agentPreviewStore?.getBundle();
      if (bundle === undefined) return;
      if (sourceRunId === undefined || sourceRunIdForPreparedPlan(bundle.runId) === sourceRunId)
        agentPreviewStore?.clear(bundle.runId);
    },
    [agentPreviewStore],
  );

  const cancelRecipeInvocation = useCallback(
    (runId?: string, display = 'JOY recipe run cancelled.'): boolean => {
      const invocation = recipeInvocationRef.current;
      if (invocation === undefined || (runId !== undefined && invocation.scope.runId !== runId))
        return false;
      recipeInvocationRef.current = undefined;
      if (recipeRunScopeRef.current?.runId === invocation.scope.runId)
        recipeRunScopeRef.current = undefined;
      invocation.controller.abort();
      discardObservationReview();
      const changeSetId = recipeStagedChangeSetRef.current;
      recipeStagedChangeSetRef.current = undefined;
      if (changeSetId !== undefined) {
        const prepared = preparedChanges.getView(changeSetId);
        preparedChanges.revoke(changeSetId);
        if (prepared !== undefined) {
          agentPreviewStore?.clear(prepared.planId);
          proposalTargetsRef.current.delete(prepared.planId);
        }
      }
      cancelRunLifecycle(invocation.scope.runId, display);
      clearAgentPreviewForSourceRun(invocation.scope.runId);
      setRecipeRunningId(undefined);
      if (activeModelRunIdRef.current === invocation.scope.runId)
        activeModelRunIdRef.current = undefined;
      setAgentPhase('cancelled');
      return true;
    },
    [
      agentPreviewStore,
      cancelRunLifecycle,
      clearAgentPreviewForSourceRun,
      discardObservationReview,
      preparedChanges,
    ],
  );

  const finishRecipeInvocation = useCallback((runId: string): void => {
    const invocation = recipeInvocationRef.current;
    if (invocation === undefined || invocation.scope.runId !== runId) return;
    recipeInvocationRef.current = undefined;
    if (recipeRunScopeRef.current?.runId === runId) recipeRunScopeRef.current = undefined;
  }, []);

  useEffect(() => {
    const deferred = deferredPreviewApprovalRef.current;
    if (deferred === undefined) return;
    const expectedBundleRunId = `${deferred.run.runId}.epoch-${deferred.run.epoch}`;
    const current = runController.getSnapshot().run;
    if (
      current === undefined ||
      current.scope.runId !== deferred.run.runId ||
      current.scope.epoch !== deferred.run.epoch ||
      activeModelRunIdRef.current !== deferred.run.runId
    ) {
      deferredPreviewApprovalRef.current = undefined;
      return;
    }
    if (previewBundle?.runId !== expectedBundleRunId || !isAgentPreviewBundleReady(previewBundle))
      return;

    // The Worker already created the prepared change, but its review state is
    // not truthfully ready until every mapped editor surface has acknowledged
    // the one immutable preview bundle it actually rendered.
    if (current.state === 'preparing') {
      runController.acceptHost({
        scope: {
          projectId: current.scope.projectId,
          runId: current.scope.runId,
          epoch: current.scope.epoch,
          seq: current.scope.seq + 1,
        },
        state: 'preview-ready',
        at: new Date().toISOString(),
        display:
          previewBundle.stockPending !== undefined
            ? 'Stock thumbnails and placement details are ready.'
            : 'JOY preview rendered and ready for review.',
      });
    }
    const ready = runController.getSnapshot().run;
    if (
      ready !== undefined &&
      ready.scope.runId === deferred.run.runId &&
      ready.scope.epoch === deferred.run.epoch &&
      ready.state === 'preview-ready'
    ) {
      runController.acceptHost({
        scope: {
          projectId: ready.scope.projectId,
          runId: ready.scope.runId,
          epoch: ready.scope.epoch,
          seq: ready.scope.seq + 1,
        },
        state: 'awaiting-approval',
        at: new Date().toISOString(),
        display: deferred.display,
      });
      agentPresenceStore?.dispatch({
        ...deferred.presence,
        seq: Math.max(deferred.presence.seq, (agentPresenceStore?.getState().seq ?? -1) + 1),
      });
      setAgentPhase('awaiting-approval');
    }
    deferredPreviewApprovalRef.current = undefined;
  }, [agentPresenceStore, previewBundle, runController]);

  useEffect(() => {
    setCreativeBriefContext(undefined);
    setComposerCapability('edit');
  }, [project.id]);

  useEffect(() => {
    // A Dockview relocation may unmount this view while the App-owned Worker
    // and run controller remain alive. Revoke only this React closure's host
    // lease: the old host cannot inspect media or prepare a write after the
    // panel leaves, while the controller remains the durable lifecycle record.
    return () => {
      revokeActiveComposerHostLease();
      deferredPreviewApprovalRef.current = undefined;
      const recipeInvocation = recipeInvocationRef.current;
      if (recipeInvocation !== undefined)
        cancelRecipeInvocation(recipeInvocation.scope.runId, 'JOY recipe run interrupted.');
      observationReviewRegistrationRef.current += 1;
      observationReviewControllerRef.current?.dispose();
      observationReviewControllerRef.current = undefined;
      observationReviewLeaseRef.current = undefined;
      qcAdapterRef.current?.dispose();
      qcAdapterRef.current = undefined;
      settleObservationReviewWaiter(new Error('JOY observation review was interrupted.'));
      clearTrackedPresenceTimers();
      preparedChangesRef.current.clear();
    };
  }, [
    cancelRecipeInvocation,
    clearTrackedPresenceTimers,
    revokeActiveComposerHostLease,
    settleObservationReviewWaiter,
  ]);

  useEffect(() => {
    const previous = sessionScopeRef.current;
    const projectChanged = previous.projectId !== project.id;
    const scopeChanged =
      projectChanged ||
      previous.session !== session ||
      previous.revision !== session.projectRevisionId;
    if (!scopeChanged) return;

    // A genuine editor project/session transition is not a panel relocation.
    // Terminate only the exact lease this panel minted; a stale cleanup can
    // never interrupt a later App-owned run.
    const runId = activeModelRunIdRef.current;
    const lease = activeComposerHostLeaseRef.current;
    const ownsCurrentRun =
      lease !== undefined &&
      isJoyAgentComposerHostLeaseCurrent(lease) &&
      (runId === undefined || lease.run.runId === runId);
    const current = runController.getSnapshot().run;
    // If Dockview remounted before a genuine project transition, this panel
    // may no longer own the old closure's lease. The controller is still the
    // project authority, so cancel its one nonterminal run rather than leave a
    // detached Worker alive against a changed revision.
    const runIdToCancel =
      ownsCurrentRun && lease !== undefined
        ? lease.run.runId
        : current !== undefined && !isTerminalJoyAgentRunState(current.state)
          ? current.scope.runId
          : undefined;
    const interruptedByExactLease =
      ownsCurrentRun && lease !== undefined
        ? interruptJoyAgentComposerHostLease(
            lease,
            new Date().toISOString(),
            'JOY run interrupted because the editor project changed. Reconnect before continuing.',
          )
        : false;
    if (lease !== undefined) revokeActiveComposerHostLease(lease.run.runId);
    const recipeInvocation = recipeInvocationRef.current;
    if (recipeInvocation !== undefined)
      cancelRecipeInvocation(
        recipeInvocation.scope.runId,
        'JOY recipe run interrupted because the editor project changed.',
      );
    if (runIdToCancel !== undefined) {
      if (
        !interruptedByExactLease &&
        current !== undefined &&
        current.scope.runId === runIdToCancel &&
        !isTerminalJoyAgentRunState(current.state)
      )
        runController.interrupt(
          new Date().toISOString(),
          'JOY run interrupted because the editor project changed. Reconnect before continuing.',
        );
      void joyAgentEngineClient?.cancel(runIdToCancel);
    }
    activeModelRunIdRef.current = undefined;
    discardObservationReview();
    deferredPreviewApprovalRef.current = undefined;
    modelChangeSetIdRef.current = undefined;
    preparedChanges.clear();
    agentPreviewStore?.clear();
    setModelChangeSetId(undefined);
    if (projectChanged) {
      clearTrackedPresenceTimers();
      liveActivityTrackerRef.current.resetForProjectSwitch(project.id);
      agentPresenceStore?.resetForProjectSwitch(project.id);
      presenceBridgeRef.current = undefined;
    } else {
      const interruptedRunId = runIdToCancel ?? recipeInvocation?.scope.runId;
      if (interruptedRunId !== undefined) {
        if (presenceBridgeRef.current?.runId === interruptedRunId) {
          presenceBridgeRef.current.emitTerminal({
            status: 'cancelled',
            revision: session.historyCursorSequence,
            stepLabel: 'Run interrupted by workspace change — returning to Joy Code',
          });
        } else if (agentPresenceStore?.getState().runId === interruptedRunId) {
          agentPresenceStore.dispatch({
            protocolVersion: 1,
            projectId: project.id,
            runId: interruptedRunId,
            seq: Math.max(0, (agentPresenceStore.getState().seq ?? -1) + 1),
            at: new Date().toISOString(),
            revision: session.historyCursorSequence,
            kind: 'cancelled',
            phase: 'cancelled',
            targets: [],
            stepLabel: 'Run interrupted by workspace change — returning to Joy Code',
            operationKind: 'run.cancel',
            targetSurface: 'composer',
            autoOpenTarget: false,
            canStop: false,
          });
        }
        scheduleTrackedHandoff(interruptedRunId, 800);
      }
    }
    sessionScopeRef.current = {
      projectId: project.id,
      session,
      revision: session.projectRevisionId,
    };
  }, [
    agentPresenceStore,
    agentPreviewStore,
    cancelRecipeInvocation,
    clearTrackedPresenceTimers,
    discardObservationReview,
    joyAgentEngineClient,
    preparedChanges,
    project.id,
    revokeActiveComposerHostLease,
    runController,
    scheduleTrackedHandoff,
    session,
    session.historyCursorSequence,
    session.projectRevisionId,
  ]);

  useEffect(() => {
    const preview = agentPreviewStore?.getState();
    if (
      preview?.timeline?.baseRevision !== undefined &&
      preview.timeline.baseRevision !== session.projectRevisionId
    )
      agentPreviewStore?.clear();
    if (
      preview?.document?.baseRevision !== undefined &&
      preview.document.baseRevision !== session.projectRevisionId
    )
      agentPreviewStore?.clear();
    const changeSetId = modelChangeSetIdRef.current;
    const prepared = changeSetId === undefined ? undefined : preparedChanges.getView(changeSetId);
    if (
      projectedApprovalRef.current !== undefined &&
      changeSetId === projectedApprovalRef.current.changeSetId &&
      session.projectRevisionId === projectedApprovalRef.current.revision
    )
      return;
    if (
      changeSetId !== undefined &&
      prepared !== undefined &&
      (prepared.projectId !== session.timelineProject.id ||
        prepared.sessionEpoch !== preparedSessionEpoch ||
        prepared.baseRevision !== session.projectRevisionId)
    ) {
      // `run-finished` intentionally retains this host endpoint while the
      // owner can approve its preview. A human revision invalidates that
      // authority, so close the retained endpoint before revoking the card.
      const invalidatedRunId = sourceRunIdForPreparedPlan(prepared.planId);
      cancelRunLifecycle(invalidatedRunId, 'JOY preview expired because the project changed.');
      void joyAgentEngineClient?.cancel(invalidatedRunId);
      if (activeModelRunIdRef.current === invalidatedRunId) activeModelRunIdRef.current = undefined;
      preparedChanges.revoke(changeSetId);
      modelChangeSetIdRef.current = undefined;
      setModelChangeSetId(undefined);
      agentPreviewStore?.clear(prepared.planId);
      proposalTargetsRef.current.delete(prepared.planId);
    }
  }, [
    agentPreviewStore,
    cancelRunLifecycle,
    joyAgentEngineClient,
    preparedChanges,
    preparedSessionEpoch,
    session.projectRevisionId,
    session.timelineProject.id,
  ]);

  // A trusted Creative Brief target can arrive from an older deep link or a
  // live run before this panel has rendered. Keep Composer selected and open
  // the matching first-party capability without allowing provider routing to
  // choose a UI surface.
  useEffect(() => {
    if (
      presenceState.targets.some(
        (target) => target.panelId === 'agent' && target.capability === 'creative-brief',
      ) ||
      (presenceState.terminalTarget?.panelId === 'agent' &&
        presenceState.terminalTarget.capability === 'creative-brief')
    )
      setComposerCapability('creative-brief');
  }, [presenceState.targets, presenceState.terminalTarget]);

  const approvalEngine = useMemo(
    () => new ApprovalEngine(approvalPolicyForAgentPolicy(settings)),
    [settings],
  );
  const activeRevocationGuardRef = useRef<AgentRunRevocationGuard | undefined>(undefined);
  const activeTransferGuardRef = useRef<TransferControlGuard | undefined>(undefined);
  const usageLedgerRef = useRef<AgentRunUsageLedger | undefined>(undefined);
  if (usageLedgerRef.current === undefined)
    usageLedgerRef.current = new AgentRunUsageLedger(storage);
  const [runTransferSummary, setRunTransferSummary] = useState<TransferControlSummary | undefined>(
    undefined,
  );
  const [runUsageSummary, setRunUsageSummary] = useState<RunUsageSummary | undefined>(undefined);
  const [lastRunPublicUsage, setLastRunPublicUsage] = useState<JoyAgentPublicUsage | undefined>(
    undefined,
  );
  const [lastPolicyErrorCode, setLastPolicyErrorCode] = useState<
    JoyAgentPolicyErrorCode | undefined
  >(undefined);
  const [compactionState, setCompactionState] = useState<{
    readonly count: number;
    readonly preservedReceipts: number;
    readonly preservedApprovals: number;
    readonly openChainProtected: boolean;
  }>({
    count: 0,
    preservedReceipts: 0,
    preservedApprovals: 0,
    openChainProtected: false,
  });
  const [lastCancelAck, setLastCancelAck] = useState<JoyAgentCancelAcknowledgement | undefined>(
    undefined,
  );
  const modelRunUsage = useRef<{ runId: string; routeKind: UsageRouteKind } | undefined>(undefined);
  const autoAppliedChangeSetRef = useRef<string | undefined>(undefined);
  useEffect(() => {
    const guard = activeRevocationGuardRef.current;
    if (guard !== undefined) {
      const nextState = guard.updatePolicy(settings);
      if (nextState.revoked && activeTransferGuardRef.current?.runId === guard.runId) {
        activeTransferGuardRef.current.revokeConsent(nextState.reason ?? 'policy-updated');
        setRunTransferSummary(activeTransferGuardRef.current.getSummary());
      }
    }
  }, [settings]);
  // Internal runner records retain a threadId field for compatibility with
  // plans and audit entries. It is now the stable project conversation ID.
  const activePublicHistory = activeSession?.publicHistory;
  const activePublicSessionId = activeSession?.id;
  const restoredPublicSession = useMemo(
    () =>
      activePublicSessionId === undefined
        ? undefined
        : readJoyCodePublicHistory(
            activePublicHistory,
            sessionContract.projectId,
            activePublicSessionId,
          ),
    [activePublicHistory, activePublicSessionId, sessionContract.projectId],
  );
  const evictedPublicMessageCount =
    restoredPublicSession === undefined
      ? 0
      : getJoyCodePublicHistoryEvictedCount(activePublicHistory);
  const activeThread = useMemo(
    () => ({
      ...conversation,
      messages: displayJoyCodeSessionMessages(restoredPublicSession, conversation),
    }),
    [conversation, restoredPublicSession],
  );
  const lastPublicAttempt = restoredPublicSession?.messages.at(-1)?.attempt;
  const showInterruptedPublicRun =
    lastPublicAttempt?.status === 'interrupted' ||
    (lastPublicAttempt?.status === 'running' &&
      lastPublicAttempt.runId !== activeModelRunIdRef.current);
  const modelView =
    modelChangeSetId === undefined ? undefined : preparedChanges.getView(modelChangeSetId);
  const stockSourcesOnly =
    previewBundle?.runId === modelView?.planId && previewBundle?.stockPending !== undefined;
  const modelPreviewReady =
    modelView !== undefined &&
    (modelView.expiresAt === undefined || Date.now() < modelView.expiresAt) &&
    (agentPreviewStore === undefined ||
      (previewBundle?.runId === modelView.planId && isAgentPreviewBundleReady(previewBundle)));
  const modelAwaitingApproval =
    modelPreviewReady &&
    modelView !== undefined &&
    runLifecycle.run?.scope.runId === sourceRunIdForPreparedPlan(modelView.planId) &&
    runLifecycle.run.state === 'awaiting-approval';
  const modelCommitting =
    modelView !== undefined &&
    runLifecycle.run?.scope.runId === sourceRunIdForPreparedPlan(modelView.planId) &&
    runLifecycle.run.state === 'committing';
  const activeMentionQuery = useMemo(
    () => findActiveJoyAgentMentionQuery(draft, Math.min(composerCursor, draft.length)),
    [draft, composerCursor],
  );
  const mentionCandidates = useMemo(
    () =>
      buildJoyAgentMentionCandidates({
        source: {
          timeline: session.timelineProject,
          visual: session.visualProject,
        },
        attachedAssets,
        selectedClipIds,
        playheadUs,
        ...(activeMentionQuery?.kindFilter === 'range' && activeMentionQuery.searchQuery.length > 0
          ? { customRangeQuery: activeMentionQuery.searchQuery }
          : {}),
      }),
    [
      session.timelineProject,
      session.visualProject,
      attachedAssets,
      selectedClipIds,
      playheadUs,
      activeMentionQuery,
    ],
  );
  const filteredMentionCandidates = useMemo(
    () => filterJoyAgentMentionCandidates(mentionCandidates, activeMentionQuery),
    [mentionCandidates, activeMentionQuery],
  );
  const mentionMenuOpen =
    composerCapability === 'edit' &&
    !sessionTransition &&
    activeMentionQuery !== undefined &&
    mentionDismissedQuery !== activeMentionQuery.rawQuery &&
    filteredMentionCandidates.length > 0;
  const clampedMentionIndex = mentionMenuOpen
    ? Math.min(activeMentionIndex, filteredMentionCandidates.length - 1)
    : 0;
  const activeMentionCandidate = mentionMenuOpen
    ? filteredMentionCandidates[clampedMentionIndex]
    : undefined;
  const selectMentionCandidate = useCallback(
    (candidate: JoyAgentMentionCandidate) => {
      if (activeMentionQuery === undefined) return;
      const applied = applyJoyAgentMentionSelection(draft, activeMentionQuery, candidate);
      draftEditEpochRef.current = coordinator.noteDraftInput(applied.nextText);
      if (
        intakeScopeRef.current !== undefined &&
        intakeScopeRef.current.draftEpoch !== draftEditEpochRef.current
      ) {
        cancelAttachmentIntake(false);
      }
      setDraft(applied.nextText);
      setComposerCursor(applied.nextCursorIndex);
      setActiveMentionIndex(0);
      setMentionDismissedQuery(undefined);
      window.requestAnimationFrame(() => {
        const element = composerTextareaRef.current;
        if (element !== null) {
          element.focus();
          element.setSelectionRange(applied.nextCursorIndex, applied.nextCursorIndex);
        }
      });
    },
    [activeMentionQuery, cancelAttachmentIntake, coordinator, draft, setDraft],
  );
  const slashListboxId = useId();
  const [activeSlashIndex, setActiveSlashIndex] = useState(0);
  const [slashDismissedQuery, setSlashDismissedQuery] = useState<string | undefined>(undefined);
  const [modelPickerOpen, setModelPickerOpen] = useState(false);
  const pointedContext = usePointedContext();
  const activeAcpSelection = useAcpSelection();
  const lastSyncedAcpAutoApproveRef = useRef<{
    readonly conversationId: string;
    readonly enabled: boolean;
  } | null>(null);
  const prevAcpAutoApproveRef = useRef<boolean | undefined>(undefined);
  const syncAcpAutoApproveToDesktop = useCallback(
    (conversationId: string | undefined, enabled: boolean) => {
      if (conversationId === undefined || conversationId.length === 0) return;
      const last = lastSyncedAcpAutoApproveRef.current;
      if (last !== null && last.conversationId === conversationId && last.enabled === enabled) {
        return;
      }
      lastSyncedAcpAutoApproveRef.current = { conversationId, enabled };
      void window.joyDesktop?.invoke?.('desktop.acp.set-auto-approve', {
        conversationId,
        enabled,
      });
    },
    [],
  );
  useEffect(() => {
    if (activeAcpSelection === null) {
      prevAcpAutoApproveRef.current = undefined;
      return;
    }
    const currentEnabled = activeAcpSelection.autoApprove === true;
    prevAcpAutoApproveRef.current = currentEnabled;
    // BUG-P14-JC-02: Unconditionally sync active autoApprove state (both true and false)
    // so liveMcpBridge never retains a stale policy across conversation/project switches;
    // lastSyncedAcpAutoApproveRef deduplicates identical (conversationId, enabled) calls.
    syncAcpAutoApproveToDesktop(activeThread?.id, currentEnabled);
  }, [activeAcpSelection, activeThread?.id, syncAcpAutoApproveToDesktop]);
  const [acpCatalogAgents, setAcpCatalogAgents] = useState<readonly AcpInstalledAgentInfo[]>(
    () => getCachedAcpInstalledAgents() ?? [],
  );
  const [refreshingAcpModels, setRefreshingAcpModels] = useState(false);
  const refreshAcpQuickPickerModels = useCallback(async (force = false) => {
    setRefreshingAcpModels(true);
    try {
      const outcome = await loadAcpInstalledAgents(force);
      if (outcome.agents !== undefined) {
        setAcpCatalogAgents(outcome.agents);
      }
    } finally {
      setRefreshingAcpModels(false);
    }
  }, []);
  useEffect(() => {
    if (!modelPickerOpen || activeAcpSelection === null) return;
    const cached = getCachedAcpInstalledAgents();
    if (cached !== null) {
      setAcpCatalogAgents(cached);
      return;
    }
    void refreshAcpQuickPickerModels(false);
  }, [modelPickerOpen, activeAcpSelection, refreshAcpQuickPickerModels]);
  const acpPromptChannelAvailable =
    typeof window !== 'undefined' &&
    Array.isArray(
      (window as unknown as { readonly joyDesktop?: { readonly channels?: readonly string[] } })
        .joyDesktop?.channels,
    ) &&
    (
      window as unknown as { readonly joyDesktop: { readonly channels: readonly string[] } }
    ).joyDesktop.channels.includes('desktop.acp.prompt');
  const activeAcpEditReady =
    activeAcpSelection !== null && privacyMode !== 'local-only' && acpPromptChannelAvailable;
  const acpPausedByLocalOnly = activeAcpSelection !== null && privacyMode === 'local-only';
  const editReadinessText = acpPausedByLocalOnly
    ? 'Local-only mode is on (ACP paused). Turn off Local-only mode in Joy Code Settings under Safety and limits to resume edits.'
    : readinessText;
  const [pendingNextRunModel, setPendingNextRunModel] = useState<
    (QuickPickerSelectionCommit & { readonly displayLabel?: string | undefined }) | undefined
  >(undefined);
  const [lastAttachmentDelivery, setLastAttachmentDelivery] = useState<
    TurnAttachmentDeliverySummary | undefined
  >(undefined);
  const activeSlashMatch = useMemo(
    () => matchActiveSlashQuery(draft, Math.min(composerCursor, draft.length)),
    [draft, composerCursor],
  );
  const slashMenuOpen =
    composerCapability === 'edit' &&
    !sessionTransition &&
    !mentionMenuOpen &&
    activeSlashMatch !== undefined &&
    slashDismissedQuery !== activeSlashMatch.rawQuery &&
    activeSlashMatch.matches.length > 0;
  const clampedSlashIndex = slashMenuOpen
    ? Math.min(activeSlashIndex, activeSlashMatch.matches.length - 1)
    : 0;
  const activeSlashCommand = slashMenuOpen
    ? activeSlashMatch.matches[clampedSlashIndex]
    : undefined;
  const appendMessage = useCallback(
    (_threadId: string, role: 'user' | 'assistant', body: string): string => {
      const id = makeJoyCodeId('message');
      const now = new Date().toISOString();
      setConversationRef.current((current) =>
        addJoyCodeConversationMessage(current, {
          id,
          role,
          body,
          createdAt: now,
        }),
      );
      return id;
    },
    [],
  );
  const runJoyCodeCompaction = useCallback(
    (targetThreadId: string) => {
      const openRunId = activeModelRunIdRef.current;
      const messages: JoyContextMessage[] = activeThread.messages.map((msg) => ({
        id: msg.id,
        role: msg.role,
        content: msg.body,
      }));
      if (openRunId !== undefined) {
        messages.push({
          id: `open-call-${openRunId}`,
          role: 'assistant',
          content: 'In-flight tool chain',
          toolCallIds: [`call-${openRunId}`],
        });
      }
      const receiptReferences: JoyPreservedReceiptReference[] = Array.from(
        committedReceiptBindingsRef.current.values(),
      ).map((binding) => ({
        receiptId: binding.executionId,
        operationCount: 1,
        changes: [binding.resultRevision],
        baseRevision: binding.baseRevision,
      }));
      const unresolvedApprovals =
        pending !== undefined
          ? [
              {
                approvalId: pending.runId,
                callId: pending.runId,
                status: 'pending' as const,
                changeSetId: pending.runId,
              },
            ]
          : [];
      const constraints = [
        `privacy:${settings.privacyMode}`,
        `execution:${settings.executionMode}`,
      ];
      void compactClosedContextChains({
        messages,
        authority: {
          constraints,
          activeEntities: [...selectedClipIds],
          unresolvedApprovals,
          receiptReferences,
        },
        budgetContext: {
          knownContextTokens: 8_192,
          reservedResponseTokens: 1_024,
          currentUsedTokens: 6_400,
        },
        preserveRecentClosedMessages: 1,
      }).then((result) => {
        setCompactionState((prev) => ({
          count: prev.count,
          preservedReceipts: result.preservedAuthority.receiptReferences.length,
          preservedApprovals: result.preservedAuthority.unresolvedApprovals.length,
          openChainProtected: result.unresolvedCallIds.length > 0,
        }));
      });
      setCompactionState((prev) => ({
        count: prev.count + 1,
        preservedReceipts: receiptReferences.length,
        preservedApprovals: unresolvedApprovals.length,
        openChainProtected: openRunId !== undefined,
      }));
      appendMessage(
        targetThreadId,
        'assistant',
        'Compacted conversation context; committed receipts and project constraints are preserved.',
      );
    },
    [
      activeThread.messages,
      appendMessage,
      pending,
      selectedClipIds,
      settings.executionMode,
      settings.privacyMode,
    ],
  );
  type TelegramRcCardState =
    | {
        readonly kind: 'active';
        readonly sessionId: string;
        readonly grantId: string;
        readonly alias: string;
        readonly modelLabel: string;
        readonly continuationMode?: 'exact' | 'history' | undefined;
      }
    | {
        readonly kind: 'confirm-history';
        readonly sessionId: string;
        readonly alias: string;
        readonly routeLabel: string;
        readonly detail: string;
        readonly submitting?: boolean | undefined;
      }
    | {
        readonly kind: 'unavailable';
        readonly sessionId: string;
        readonly message: string;
      };

  const [rcCard, setRcCard] = useState<TelegramRcCardState | undefined>(undefined);
  const rcCommandEpochRef = useRef(0);
  const [decidingProposalId, setDecidingProposalId] = useState<string | undefined>(undefined);
  const [proposalDecisionError, setProposalDecisionError] = useState<string | undefined>(undefined);

  const enrichedTelegramSharedBySessionId = useMemo<
    Readonly<Record<string, JoyCodeTelegramSessionShareInfo>>
  >(() => {
    const map: Record<string, JoyCodeTelegramSessionShareInfo> = {
      ...telegramBridgeSnapshot.sharedBySessionId,
    };
    for (const grant of telegramBridgeSnapshot.grants) {
      if (grant.status !== 'active') continue;
      const existing = map[grant.sessionId];
      if (existing === undefined) continue;
      const grantPolicy = grant.approvedRoute.policy ?? 'timeline-editing';
      const grantAllowAutoSafe =
        grantPolicy === 'timeline-editing' && grant.approvedRoute.allowAutoSafeAdditions !== false;
      if (isDesktopTelegramApprovedAcpRoute(grant.approvedRoute)) {
        map[grant.sessionId] = {
          ...existing,
          engineKind: 'acp',
          continuationMode: grant.approvedRoute.continuationMode,
          policy: grantPolicy,
          ...(grantAllowAutoSafe ? { allowAutoSafeAdditions: true } : {}),
        };
      } else {
        map[grant.sessionId] = {
          ...existing,
          engineKind: 'provider',
          policy: grantPolicy,
          ...(grantAllowAutoSafe ? { allowAutoSafeAdditions: true } : {}),
        };
      }
    }
    return map;
  }, [telegramBridgeSnapshot.grants, telegramBridgeSnapshot.sharedBySessionId]);

  const formatTelegramAcpDisplay = useCallback(
    (sel: NonNullable<typeof activeAcpSelection>, inspectedModelId?: string): string => {
      const agentLabel = sel.agentName?.trim() || acpHarnessLabel(sel.agentId);
      const live = resolveLiveAcpSelectionModelAndEffort(sel);
      const modelDisplay = sel.modelName?.trim() || live.modelId || inspectedModelId;
      return modelDisplay ? `${agentLabel} · ${modelDisplay}` : agentLabel;
    },
    [],
  );

  const inspectTelegramSessionShare = useCallback(
    async (sessionId: string): Promise<JoyCodeTelegramSharePreparation> => {
      const liveAcp = acpSelectionStore.getSnapshot();
      const routeLabel =
        liveAcp !== null ? formatTelegramAcpDisplay(liveAcp) : engineStatus?.modelId;
      if (telegramChannelBridge === undefined) {
        return {
          status: 'unavailable',
          routeKind: liveAcp !== null ? 'acp' : 'provider',
          ...(routeLabel === undefined ? {} : { routeLabel }),
          continuationMode: 'unavailable',
          reason: 'Telegram remote control is only available in JOY Media Desktop.',
        };
      }
      if (
        settings.privacyMode === 'local-only' ||
        telegramBridgeSnapshot.status?.localOnly === true
      ) {
        return {
          status: 'unavailable',
          routeKind: liveAcp !== null ? 'acp' : 'provider',
          ...(routeLabel === undefined ? {} : { routeLabel }),
          continuationMode: 'unavailable',
          reason:
            'Local-only privacy mode is active. Turn off Local-only mode in Joy Code Settings before sharing this conversation to Telegram.',
        };
      }
      if (telegramBridgeSnapshot.status?.connected !== true) {
        return {
          status: 'unavailable',
          routeKind: liveAcp !== null ? 'acp' : 'provider',
          ...(routeLabel === undefined ? {} : { routeLabel }),
          continuationMode: 'unavailable',
          reason:
            'Telegram continuation is paused or disconnected. Resume Telegram in Joy Code Settings first.',
        };
      }

      if (liveAcp !== null) {
        const live = resolveLiveAcpSelectionModelAndEffort(liveAcp);
        const inspection = await telegramChannelBridge.inspectAcpBinding({
          sessionId,
          conversationId: sessionId,
          agentId: liveAcp.agentId,
          ...(live.modelId === undefined ? {} : { modelId: live.modelId }),
          ...(live.effort === undefined ? {} : { effort: live.effort }),
        });
        if (inspection === null) {
          return {
            status: 'unavailable',
            routeKind: 'acp',
            routeLabel: formatTelegramAcpDisplay(liveAcp),
            continuationMode: 'unavailable',
            reason:
              'Could not verify the local ACP binding for this conversation. Confirm the project is saved on desktop and try again.',
          };
        }
        const resolvedLabel = formatTelegramAcpDisplay(liveAcp, inspection.modelId);
        const liveModelId =
          live.modelId !== undefined && live.modelId !== 'default' ? live.modelId : undefined;
        const inspectedModelId = inspection.modelId?.trim();
        const concreteInspectedModelId =
          inspectedModelId !== undefined &&
          inspectedModelId.length > 0 &&
          inspectedModelId !== 'default'
            ? inspectedModelId
            : undefined;
        const pinnedModelId = liveModelId ?? concreteInspectedModelId;
        if (
          (inspection.continuationMode === 'exact' || inspection.continuationMode === 'history') &&
          inspection.supportsRemotePlanOnly &&
          pinnedModelId === undefined
        ) {
          return {
            status: 'unavailable',
            routeKind: 'acp',
            routeLabel: resolvedLabel,
            continuationMode: 'unavailable',
            reason:
              'Select an explicit model for this local coding harness in Joy Code Settings before sharing to Telegram.',
          };
        }
        if (
          inspection.continuationMode === 'exact' &&
          inspection.supportsRemotePlanOnly &&
          inspection.adapterKind !== undefined &&
          typeof inspection.bindingRefId === 'string' &&
          inspection.bindingRefId.trim().length > 0 &&
          typeof inspection.bindingRevision === 'number' &&
          inspection.bindingRevision >= 1
        ) {
          return {
            status: 'ready',
            routeKind: 'acp',
            routeLabel: resolvedLabel,
            continuationMode: 'exact',
            ...(inspection.reason ? { detail: inspection.reason } : {}),
          };
        }
        if (
          inspection.continuationMode === 'history' &&
          inspection.supportsRemotePlanOnly &&
          inspection.historyContinuationSupported &&
          inspection.adapterKind !== undefined
        ) {
          return {
            status: 'ready',
            routeKind: 'acp',
            routeLabel: resolvedLabel,
            continuationMode: 'history',
            requiresHistoryOptIn: true,
            ...(inspection.reason ? { detail: inspection.reason } : {}),
          };
        }
        return {
          status: 'unavailable',
          routeKind: 'acp',
          routeLabel: resolvedLabel,
          continuationMode: 'unavailable',
          reason:
            inspection.reason ??
            `${resolvedLabel} cannot continue this conversation in Telegram right now. Check sign-in, model selection, or adapter support in Joy Code Settings.`,
        };
      }

      const statusNow = joyAgentEngineClient?.getStatus();
      const configuredProfileId = joyAgentEngineClient?.getConfiguredProfileId?.()?.trim();
      if (
        statusNow === undefined ||
        (statusNow.capability !== 'tool-loop' && statusNow.capability !== 'plan-only') ||
        configuredProfileId === undefined ||
        configuredProfileId.length === 0
      ) {
        return {
          status: 'unavailable',
          routeKind: 'provider',
          ...(statusNow?.modelId === undefined ? {} : { routeLabel: statusNow.modelId }),
          continuationMode: 'unavailable',
          reason:
            'Connect and test a model in Joy Code Settings, or select an eligible local coding harness (ACP), before sharing this conversation.',
        };
      }
      if (
        activeConnectionRoute?.connectionId !== undefined &&
        activeConnectionRoute.connectionId !== configuredProfileId
      ) {
        return {
          status: 'unavailable',
          routeKind: 'provider',
          routeLabel: statusNow.modelId,
          continuationMode: 'unavailable',
          reason:
            'Active connection profile does not match the tested model. Reconnect the model in Joy Code Settings.',
        };
      }
      const routeInfo = resolveActiveUsageRouteInfo({
        status: statusNow,
        storage,
        activeConnectionRoute,
      });
      if (routeInfo.routeKind === 'disabled' || routeInfo.connectionId !== configuredProfileId) {
        return {
          status: 'unavailable',
          routeKind: 'provider',
          routeLabel: statusNow.modelId,
          continuationMode: 'unavailable',
          reason:
            'This model connection is currently disabled for remote turns. Check connection settings in Joy Code Settings.',
        };
      }
      return {
        status: 'ready',
        routeKind: 'provider',
        routeLabel: statusNow.modelId,
      };
    },
    [
      activeConnectionRoute,
      engineStatus?.modelId,
      formatTelegramAcpDisplay,
      joyAgentEngineClient,
      settings.privacyMode,
      storage,
      telegramBridgeSnapshot.status?.connected,
      telegramBridgeSnapshot.status?.localOnly,
      telegramChannelBridge,
    ],
  );

  const shareTelegramSession = useCallback(
    async (
      sessionId: string,
      alias: string,
      shareOptions?: JoyCodeTelegramShareSubmitOptions,
    ): Promise<{ readonly ok: true } | { readonly ok: false; readonly error: string }> => {
      if (telegramChannelBridge === undefined) {
        return {
          ok: false as const,
          error: 'Telegram remote control is only available in JOY Media Desktop.',
        };
      }
      if (
        settings.privacyMode === 'local-only' ||
        telegramBridgeSnapshot.status?.localOnly === true
      ) {
        return {
          ok: false as const,
          error:
            'Local-only privacy mode is active. Turn off Local-only mode in Joy Code Settings before sharing.',
        };
      }
      if (telegramBridgeSnapshot.status?.connected !== true) {
        return {
          ok: false as const,
          error:
            'Telegram continuation is paused or disconnected. Resume Telegram in Joy Code Settings first.',
        };
      }

      const liveAcp = acpSelectionStore.getSnapshot();
      if (liveAcp !== null) {
        const live = resolveLiveAcpSelectionModelAndEffort(liveAcp);
        const inspection = await telegramChannelBridge.inspectAcpBinding({
          sessionId,
          conversationId: sessionId,
          agentId: liveAcp.agentId,
          ...(live.modelId === undefined ? {} : { modelId: live.modelId }),
          ...(live.effort === undefined ? {} : { effort: live.effort }),
        });
        if (
          inspection === null ||
          !inspection.supportsRemotePlanOnly ||
          inspection.adapterKind === undefined ||
          inspection.continuationMode === 'unavailable'
        ) {
          return {
            ok: false as const,
            error:
              inspection?.reason ??
              'This local coding harness cannot share this conversation to Telegram right now.',
          };
        }
        if (
          shareOptions?.continuationMode !== undefined &&
          shareOptions.continuationMode !== inspection.continuationMode
        ) {
          return {
            ok: false as const,
            error:
              'The continuation mode changed while this panel was open. Reopen Continue in Telegram to confirm the updated mode.',
          };
        }
        if (
          inspection.continuationMode === 'history' &&
          shareOptions?.historyOptInConfirmed !== true
        ) {
          return {
            ok: false as const,
            error:
              'Confirm the saved-history continuation checkbox before sharing this conversation.',
          };
        }
        if (
          inspection.continuationMode === 'exact' &&
          (typeof inspection.bindingRefId !== 'string' ||
            inspection.bindingRefId.trim().length === 0 ||
            typeof inspection.bindingRevision !== 'number' ||
            inspection.bindingRevision < 1)
        ) {
          return {
            ok: false as const,
            error:
              'No verified native agent binding is available for exact resume. Send a desktop turn first or reopen to check saved-history continuation.',
          };
        }
        const liveModelId =
          live.modelId !== undefined && live.modelId !== 'default' ? live.modelId : undefined;
        const inspectedModelId = inspection.modelId?.trim();
        const concreteInspectedModelId =
          inspectedModelId !== undefined &&
          inspectedModelId.length > 0 &&
          inspectedModelId !== 'default'
            ? inspectedModelId
            : undefined;
        const pinnedModelId = liveModelId ?? concreteInspectedModelId;
        if (pinnedModelId === undefined) {
          return {
            ok: false as const,
            error:
              'Select an explicit model for this local coding harness in Joy Code Settings before sharing to Telegram.',
          };
        }
        if (liveModelId === undefined) {
          acpSelectionStore.select({
            ...liveAcp,
            modelOptionId: pinnedModelId,
            ...(liveAcp.modelName?.trim() ? {} : { modelName: pinnedModelId }),
          });
        }
        const requestedPolicy =
          shareOptions?.policy === 'replies-only' ? 'replies-only' : 'timeline-editing';
        const allowAutoSafe =
          requestedPolicy === 'timeline-editing' && shareOptions?.allowAutoSafeAdditions !== false;
        const resolvedLabel = formatTelegramAcpDisplay(liveAcp, pinnedModelId);
        const approvedRoute: DesktopTelegramApprovedAcpRoute = {
          engineKind: 'acp',
          acpAgentId: liveAcp.agentId,
          adapterKind: inspection.adapterKind,
          modelId: pinnedModelId,
          modelLabel: resolvedLabel,
          ...(live.effort === undefined ? {} : { effort: live.effort }),
          configGeneration: inspection.configGeneration,
          ...(inspection.bindingRefId === undefined
            ? {}
            : { bindingRefId: inspection.bindingRefId }),
          ...(inspection.bindingRevision === undefined
            ? {}
            : { bindingRevision: inspection.bindingRevision }),
          continuationMode: inspection.continuationMode,
          policy: requestedPolicy,
          ...(allowAutoSafe ? { allowAutoSafeAdditions: true } : {}),
        };
        const grant = await telegramChannelBridge.shareSession({
          sessionId,
          alias,
          approvedRoute,
        });
        if (grant === null) {
          return {
            ok: false as const,
            error:
              'Unable to share this ACP conversation in Telegram. Verify the active harness and project state, then try again.',
          };
        }
        return { ok: true as const };
      }

      const statusNow = joyAgentEngineClient?.getStatus();
      const configuredProfileId = joyAgentEngineClient?.getConfiguredProfileId?.()?.trim();
      if (
        statusNow === undefined ||
        (statusNow.capability !== 'tool-loop' && statusNow.capability !== 'plan-only') ||
        configuredProfileId === undefined ||
        configuredProfileId.length === 0
      ) {
        return {
          ok: false as const,
          error: 'Connect and test a model in Joy Code Settings before sharing this conversation.',
        };
      }
      if (
        activeConnectionRoute?.connectionId !== undefined &&
        activeConnectionRoute.connectionId !== configuredProfileId
      ) {
        return {
          ok: false as const,
          error:
            'Active connection profile changed. Reconnect your model in Joy Code Settings before sharing.',
        };
      }
      const routeInfo = resolveActiveUsageRouteInfo({
        status: statusNow,
        storage,
        activeConnectionRoute,
      });
      if (routeInfo.routeKind === 'disabled' || routeInfo.connectionId !== configuredProfileId) {
        return {
          ok: false as const,
          error: 'This model route is disabled for remote continuation. Check Joy Code Settings.',
        };
      }
      const grant = await telegramChannelBridge.shareSession({
        sessionId,
        alias,
        approvedRoute: {
          engineKind: 'provider',
          connectionId: routeInfo.connectionId,
          profileId: configuredProfileId,
          provider: statusNow.providerId ?? statusNow.provider,
          modelId: statusNow.modelId,
          modelLabel: statusNow.modelId,
          policy: 'timeline-editing',
          allowAutoSafeAdditions: true,
        },
      });
      if (grant === null) {
        return {
          ok: false as const,
          error:
            'Unable to save this Telegram share grant. Verify your tested model connection and try again.',
        };
      }
      return { ok: true as const };
    },
    [
      activeConnectionRoute,
      formatTelegramAcpDisplay,
      joyAgentEngineClient,
      settings.privacyMode,
      storage,
      telegramBridgeSnapshot.status?.connected,
      telegramBridgeSnapshot.status?.localOnly,
      telegramChannelBridge,
    ],
  );

  const revokeTelegramSessionShare = useCallback(
    async (_sessionId: string, grantId: string): Promise<void> => {
      if (telegramChannelBridge === undefined) return;
      await telegramChannelBridge.revokeGrant(grantId);
    },
    [telegramChannelBridge],
  );

  const runTelegramRcCommand = useCallback(
    async (rawArgs: string): Promise<void> => {
      const epoch = ++rcCommandEpochRef.current;
      const sanitizeAlias = (raw: string): string =>
        raw
          .replace(/[\r\n\t]+/gu, ' ')
          .replace(/\s+/gu, ' ')
          .trim()
          .slice(0, 64);
      const contractNow = sessionContractRef.current;
      const targetSessionId = contractNow.activeSessionId;
      const targetSession = contractNow.sessions.find((entry) => entry.id === targetSessionId);
      const deriveDefaultAlias = (): string => {
        if (targetSession?.title !== undefined && targetSession.title.trim().length > 0) {
          return sanitizeAlias(targetSession.title) || 'Session';
        }
        const firstUser = targetSession?.conversation.messages.find(
          (msg) => msg.role === 'user' && msg.body.trim().length > 0,
        );
        if (firstUser !== undefined) {
          const singleLine = firstUser.body.replace(/\s+/gu, ' ').trim();
          const clipped = singleLine.length > 52 ? `${singleLine.slice(0, 51)}…` : singleLine;
          return sanitizeAlias(clipped) || 'Session';
        }
        return 'Session';
      };

      const trimmedArgs = rawArgs.trim();
      const firstToken = trimmedArgs.split(/\s+/u)[0]?.toLowerCase() ?? '';
      const isOffCommand = firstToken === 'off' || firstToken === 'stop';
      const isConfirmCommand = firstToken === 'confirm';

      if (telegramChannelBridge === undefined || !telegramBridgeSnapshot.available) {
        setRcCard({
          kind: 'unavailable',
          sessionId: targetSessionId,
          message: 'Telegram remote control is only available in JOY Media Desktop.',
        });
        return;
      }
      if (
        telegramBridgeSnapshot.status?.enabled !== true ||
        telegramBridgeSnapshot.status.pairing.confirmed !== true
      ) {
        setRcCard({
          kind: 'unavailable',
          sessionId: targetSessionId,
          message: 'Connect and pair your Telegram bot in Joy Code Settings before activating /rc.',
        });
        return;
      }
      if (coordinatorSnapshot.nativeMode !== 'ready' || coordinatorSnapshot.nativeWritesBlocked) {
        setRcCard({
          kind: 'unavailable',
          sessionId: targetSessionId,
          message: 'Open a saved desktop project before activating Telegram remote control.',
        });
        return;
      }
      if (targetSession?.archivedAt !== undefined) {
        setRcCard({
          kind: 'unavailable',
          sessionId: targetSessionId,
          message:
            'Archived conversations cannot use Telegram remote control. Restore this conversation first.',
        });
        return;
      }

      const existingShare = enrichedTelegramSharedBySessionId[targetSessionId];
      if (isOffCommand) {
        if (existingShare !== undefined) {
          await revokeTelegramSessionShare(targetSessionId, existingShare.grantId);
          if (rcCommandEpochRef.current !== epoch) return;
        }
        setRcCard(undefined);
        return;
      }

      if (!isConfirmCommand && existingShare !== undefined && trimmedArgs.length === 0) {
        setRcCard({
          kind: 'active',
          sessionId: targetSessionId,
          grantId: existingShare.grantId,
          alias: existingShare.alias,
          modelLabel: existingShare.modelLabel,
          ...(existingShare.continuationMode === undefined
            ? {}
            : { continuationMode: existingShare.continuationMode }),
        });
        return;
      }

      const explicitAliasRaw = isConfirmCommand
        ? trimmedArgs.slice(firstToken.length).trim()
        : trimmedArgs;
      const pendingConfirmAlias =
        isConfirmCommand &&
        rcCard?.kind === 'confirm-history' &&
        rcCard.sessionId === targetSessionId
          ? rcCard.alias
          : undefined;
      const alias = sanitizeAlias(explicitAliasRaw) || pendingConfirmAlias || deriveDefaultAlias();

      const prep = await inspectTelegramSessionShare(targetSessionId);
      if (rcCommandEpochRef.current !== epoch) return;

      if (prep.status === 'unavailable' || prep.continuationMode === 'unavailable') {
        setRcCard({
          kind: 'unavailable',
          sessionId: targetSessionId,
          message:
            prep.reason ??
            prep.detail ??
            'Telegram remote control is unavailable for this conversation right now.',
        });
        return;
      }

      const needsHistoryOptIn =
        prep.requiresHistoryOptIn === true ||
        prep.continuationMode === 'history' ||
        (prep.routeKind === 'acp' && prep.continuationMode !== 'exact');
      if (needsHistoryOptIn && !isConfirmCommand) {
        setRcCard({
          kind: 'confirm-history',
          sessionId: targetSessionId,
          alias,
          routeLabel: prep.routeLabel ?? 'Active local coding harness',
          detail:
            prep.detail ??
            'No verified native agent binding exists for this conversation. Continuing starts a new agent context using saved user and assistant text from this conversation only (excluding drafts, attachments, tool traces, reasoning, and other conversations). Earlier hidden agent state may be missing.',
        });
        return;
      }

      const shareResult = await shareTelegramSession(
        targetSessionId,
        alias,
        prep.routeKind === 'acp'
          ? {
              continuationMode: needsHistoryOptIn ? 'history' : 'exact',
              ...(needsHistoryOptIn ? { historyOptInConfirmed: true } : {}),
            }
          : undefined,
      );
      if (rcCommandEpochRef.current !== epoch) return;

      if (!shareResult.ok) {
        setRcCard({
          kind: 'unavailable',
          sessionId: targetSessionId,
          message: shareResult.error,
        });
        return;
      }

      // Remote control is now active; keep the card closed by default while the yellow Remote pill appears beside the model selector.
      setRcCard(undefined);
    },
    [
      coordinatorSnapshot.nativeMode,
      coordinatorSnapshot.nativeWritesBlocked,
      enrichedTelegramSharedBySessionId,
      inspectTelegramSessionShare,
      rcCard,
      revokeTelegramSessionShare,
      shareTelegramSession,
      telegramBridgeSnapshot.available,
      telegramBridgeSnapshot.status?.enabled,
      telegramBridgeSnapshot.status?.pairing.confirmed,
      telegramChannelBridge,
    ],
  );
  const runTelegramRcCommandRef = useRef(runTelegramRcCommand);
  runTelegramRcCommandRef.current = runTelegramRcCommand;

  const selectSlashCommand = useCallback(
    (command: JoySlashCommandSpec) => {
      const remainder =
        activeSlashMatch !== undefined ? consumeSlashQueryFromDraft(draft, activeSlashMatch) : '';
      setActiveSlashIndex(0);
      setSlashDismissedQuery(undefined);
      setStudioToolsOpen(false);
      if (command.id === 'brief') {
        setDraft(remainder);
        setComposerCapability('creative-brief');
        return;
      }
      if (command.id === 'recipe') {
        setDraft(remainder);
        setComposerCapability('recipes');
        return;
      }
      if (command.id === 'look') {
        setDraft(remainder);
        setComposerCapability('looks');
        return;
      }
      if (command.id === 'compact') {
        setDraft('');
        runJoyCodeCompaction(activeThread.id);
        return;
      }
      if (command.id === 'rc') {
        setDraft('');
        coordinator.noteDraftInput('');
        void runTelegramRcCommandRef.current(remainder);
        return;
      }
      if (command.id === 'qc') {
        setComposerCapability('edit');
        submitPromptRef.current(
          remainder.length > 0 ? remainder : 'Run a quality check on the active composition.',
        );
      }
    },
    [activeSlashMatch, activeThread.id, coordinator, draft, runJoyCodeCompaction, setDraft],
  );
  const activeModelPreview = useMemo(() => {
    if (modelView === undefined) return undefined;
    const previewDraft = preparedChanges.getPreviewDraft(modelView.changeSetId);
    if (previewDraft === undefined) return undefined;
    const stockFrames =
      previewBundle?.runId === modelView.planId
        ? agentPreviewStore?.stockFrames?.(previewBundle.version)
        : undefined;
    const numbered =
      stockFrames === undefined
        ? undefined
        : numberStockProposalSources(stockFrames, previewDraft.timeline);
    const details = buildJoyCodeEditBeforeAfterDetails({
      beforeTimeline: session.timelineProject,
      beforeVisual: session.visualProject,
      ...(previewDraft.timeline === undefined
        ? {}
        : { afterTimelineTransaction: previewDraft.timeline }),
      afterVisual: previewDraft.document,
      groups: modelView.groups,
      ...(numbered === undefined ? {} : { stockSourceNumbers: numbered }),
    });
    return { details, sourceNumbers: numbered };
  }, [
    agentPreviewStore,
    modelView,
    preparedChanges,
    previewBundle,
    session.timelineProject,
    session.visualProject,
  ]);
  const candidateId = modelView?.changeSetId;
  const candidateBrowserRevision = modelView?.baseRevision;
  const nativeHost = nativeApproval?.host;
  const observedNativeRevision = nativeApproval?.observedRevision;
  const mountedForNativeApproval = useRef(true);
  const [nativeApprovalBase, setNativeApprovalBase] = useState<{
    readonly changeSetId: string;
    readonly browserRevision: string;
    readonly nativeRevision: string;
    readonly observedRevision: string;
  }>();
  useEffect(() => {
    mountedForNativeApproval.current = true;
    return () => {
      mountedForNativeApproval.current = false;
      nativeApprovalStopRef.current?.controller.abort();
    };
  }, []);
  useEffect(() => {
    if (
      nativeHost === undefined ||
      candidateId === undefined ||
      candidateBrowserRevision === undefined ||
      observedNativeRevision === undefined
    )
      return;
    let active = true;
    const isCurrent = () =>
      active &&
      mountedForNativeApproval.current &&
      modelChangeSetIdRef.current === candidateId &&
      session.projectRevisionId === candidateBrowserRevision;
    void nativeHost
      .captureBase(candidateBrowserRevision, isCurrent)
      .then((resolved) => {
        if (
          resolved.kind === 'captured' &&
          resolved.capture.nativeRevision === observedNativeRevision &&
          isCurrent()
        ) {
          setNativeApprovalBase({
            changeSetId: candidateId,
            browserRevision: resolved.capture.browserRevision,
            nativeRevision: resolved.capture.nativeRevision,
            observedRevision: observedNativeRevision,
          });
        }
      })
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, [candidateBrowserRevision, candidateId, nativeHost, observedNativeRevision, session]);
  const canApproveModelDraft =
    modelAwaitingApproval &&
    modelView !== undefined &&
    preparedChanges.matchesPolicy(modelView.changeSetId, settings) &&
    (!nativeApprovalRequired ||
      (nativeApproval !== undefined &&
        nativeApprovalBase?.changeSetId === candidateId &&
        nativeApprovalBase?.browserRevision === candidateBrowserRevision &&
        nativeApprovalBase?.observedRevision === observedNativeRevision));

  function currentPreparedAuthority(hostRunId: string): PreparedChangeAuthority {
    return {
      projectId: session.timelineProject.id,
      hostRunId,
      sessionIdentity: session,
      sessionEpoch: preparedSessionEpoch,
      revision: session.projectRevisionId,
      policy: latestSettingsRef.current,
    };
  }

  function setPreparedModelChange(changeSetId: string | undefined): void {
    modelChangeSetIdRef.current = changeSetId;
    setModelChangeSetId(changeSetId);
  }

  const discardPreparedModelChange = useCallback(
    (runId?: string): void => {
      const changeSetId = modelChangeSetIdRef.current;
      if (changeSetId === undefined) return;
      const prepared = preparedChanges.getView(changeSetId);
      // An old async closure must never erase a newer session's change card.
      if (
        prepared === undefined ||
        (runId !== undefined && sourceRunIdForPreparedPlan(prepared.planId) !== runId)
      )
        return;
      preparedChanges.revoke(changeSetId);
      modelChangeSetIdRef.current = undefined;
      setModelChangeSetId(undefined);
      agentPreviewStore?.clear(prepared.planId);
      proposalTargetsRef.current.delete(prepared.planId);
    },
    [agentPreviewStore, preparedChanges],
  );

  const creativeSkills = useMemo(() => listCreativeSkills(), []);
  const lookCatalog = useMemo(
    () =>
      buildLookCatalog(BUILT_IN_LOOK_PACKS, {
        availableFonts: CONTENT_FONT_FAMILIES as readonly string[],
      }),
    [],
  );
  const lookEntities = useMemo<readonly LivingLooksEntityOption[]>(
    () => lookEntityOptions(session.visualProject),
    [session.visualProject],
  );
  const compositionAudioClip = useMemo(
    () => selectCompositionAudioClip(session.visualProject),
    [session.visualProject],
  );
  const currentTextByObjectId = useMemo<Readonly<Record<string, string>>>(() => {
    const map: Record<string, string> = {};
    for (const object of Object.values(session.visualProject.visualObjects ?? {})) {
      if (object.kind === 'text' && typeof object.text === 'string') map[object.id] = object.text;
    }
    return map;
  }, [session.visualProject]);
  const appliedLooks = useMemo<readonly LivingLooksAppliedView[]>(() => {
    const orphaned = new Set(session.orphanedLookInstanceIds);
    return Object.values(session.lookInstances.instances)
      .filter((instance) => instance.compositionId === session.visualProject.rootCompositionId)
      .map((instance) => ({
        instanceId: instance.id,
        definitionId: instance.definitionId,
        title:
          BUILT_IN_LOOK_PACKS.find((pack) => pack.id === instance.definitionId)?.title ??
          instance.definitionId,
        controlValues: instance.controlValues,
        overriddenBindingIds: instance.overriddenBindingIds,
        orphaned: orphaned.has(instance.id),
      }));
  }, [
    session.lookInstances,
    session.orphanedLookInstanceIds,
    session.visualProject.rootCompositionId,
  ]);
  const isRecipeAuthorityCurrent = useCallback(
    (scope: CreativeSkillRunScope): boolean =>
      scope.runId === recipeRunScopeRef.current?.runId &&
      scope.runId === recipeInvocationRef.current?.scope.runId &&
      recipeInvocationRef.current.controller.signal.aborted === false &&
      (latestSettingsRef.current.privacyMode !== 'local-only' ||
        isStrictlyLoopbackActiveRouteRef.current) &&
      scope.projectId === project.id &&
      scope.revision === latestSessionRef.current.projectRevisionId &&
      (activeModelRunIdRef.current === undefined || activeModelRunIdRef.current === scope.runId),
    [project.id],
  );
  const creativeSkillDeps: CreativeSkillEditorPrimitiveDeps | undefined = useMemo(() => {
    if (joyAgentEngineClient === undefined) return undefined;
    return createCreativeSkillEditorPrimitiveDeps({
      client: joyAgentEngineClient,
      getSession: () => latestSessionRef.current,
      latestSessionRef,
      preparedChanges,
      agentPreviewStore,
      proposalTargetsRef,
      buildContextInput: () =>
        buildJoyAgentContextInput({
          session: latestSessionRef.current,
          selectedClipIds,
          playheadUs,
          conversationMessages: activeThread.messages.slice(-8).map((message) => ({
            role: message.role,
            body: message.body,
          })),
        }),
      currentPreparedAuthority,
      isAuthorityCurrent: isRecipeAuthorityCurrent,
      ...(observationAdapterFactory === undefined ? {} : { observationAdapterFactory }),
      getModelId: () => joyAgentEngineClient.getStatus()?.modelId,
      getPromptPolicyDigest: () => digestJoyAgentPolicy(latestSettingsRef.current),
      getObservationAuthority: currentObservationReviewAuthority,
      onObservationCompleted: (scope, bridge, observationId) =>
        registerObservationReviewCandidate(scope, bridge, observationId),
      waitForObservationReview,
      onStaged: (scope, changeSetId) => {
        if (recipeRunScopeRef.current?.runId === scope.runId)
          recipeStagedChangeSetRef.current = changeSetId;
      },
      createQcAdapter: (scope) =>
        createEditorQcAdapter({
          ...createQcCompositionPorts(),
          runId: scope.runId,
          projectId: latestSessionRef.current.visualProject.id,
          revision: scope.revision,
          modelId: joyAgentEngineClient.getStatus()?.modelId ?? '',
          promptPolicyDigest: digestJoyAgentPolicy(latestSettingsRef.current),
          isCurrent: () => isRecipeAuthorityCurrent(scope),
          getTimeline: () => latestSessionRef.current.timelineProject,
          isCachedImageSupported: qcImageSupported,
          isPrivacyModeAllowed: qcPrivacyAllowed,
        }),
    });
    // currentPreparedAuthority closes over live session; the recipe deps read it
    // through the accessors above, so it is intentionally not a dependency.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    joyAgentEngineClient,
    preparedChanges,
    agentPreviewStore,
    observationAdapterFactory,
    isRecipeAuthorityCurrent,
    selectedClipIds,
    playheadUs,
    activeThread.messages,
    registerObservationReviewCandidate,
    waitForObservationReview,
    qcImageSupported,
    qcPrivacyAllowed,
  ]);

  const isRecipeRunnerReady = isEditReady && creativeSkillDeps !== undefined;
  // No model is connected: one calm card says so once, on every Joy Code
  // surface. The other disconnected states keep their own wording, because
  // there the user has to know what is wrong with the model they connected.
  const showConnectCard =
    capability === undefined && !acpPausedByLocalOnly && creativeSkillDeps !== undefined;
  let recipeReadinessText = '';
  if (creativeSkillDeps === undefined) {
    recipeReadinessText =
      'The JOY recipe runner is unavailable in this editor session. Open Joy Code Settings to check the connection.';
  } else if (acpPausedByLocalOnly) {
    recipeReadinessText =
      'Local-only mode is on (ACP paused). Turn off Local-only mode in Joy Code Settings under Safety and limits to run recipes.';
  } else if (capability === undefined) {
    recipeReadinessText =
      'Connect a model with JOY edit tools in Joy Code Settings to run recipes.';
  } else if (capability === 'untested') {
    recipeReadinessText =
      'The model capability is untested. Test a model in Joy Code Settings before running recipes.';
  } else if (capability === 'incompatible') {
    recipeReadinessText =
      'The configured model is incompatible. Test another model in Joy Code Settings.';
  } else if (capability === 'plan-only') {
    recipeReadinessText =
      'This model supports Creative Brief only. Connect a model with JOY edit tools in Joy Code Settings to run recipes.';
  } else if (capability === 'tool-loop' && localOnlyBlocksActiveModel) {
    recipeReadinessText =
      'Local-only privacy mode blocks remote or LAN recipe model runs. Switch to a loopback model or change privacy in Joy Code Settings.';
  } else {
    recipeReadinessText =
      'Recipes require a tool-loop capable model. Configure one in Joy Code Settings.';
  }

  const isAgentLookRunnerReady = isEditReady && creativeSkillDeps !== undefined;
  let lookReadinessText = '';
  if (creativeSkillDeps === undefined) {
    lookReadinessText =
      'The JOY Looks runner is unavailable in this editor session. Open Joy Code Settings to check the connection.';
  } else if (acpPausedByLocalOnly) {
    lookReadinessText =
      'Local-only mode is on (ACP paused). Turn off Local-only mode in Joy Code Settings under Safety and limits to use Looks.';
  } else if (capability === undefined) {
    lookReadinessText =
      'Ask JOY for Looks needs a model with JOY edit tools. Connect one in Joy Code Settings.';
  } else if (capability === 'untested') {
    lookReadinessText =
      'The model capability is untested. Test a model in Joy Code Settings before asking JOY to work with Looks.';
  } else if (capability === 'incompatible') {
    lookReadinessText =
      'The configured model is incompatible. Test another model in Joy Code Settings.';
  } else if (capability === 'plan-only') {
    lookReadinessText =
      'This model supports Creative Brief only. Ask JOY for Looks needs a model with JOY edit tools.';
  } else if (capability === 'tool-loop' && localOnlyBlocksActiveModel) {
    lookReadinessText =
      'Local-only privacy mode blocks remote or LAN Ask JOY for Looks. Switch to a loopback model or change privacy in Joy Code Settings.';
  } else {
    lookReadinessText =
      'Ask JOY for Looks requires a tool-loop capable model. Configure one in Joy Code Settings.';
  }

  useEffect(() => {
    conversationProjectIdRef.current = project.id;
  }, [project.id]);

  const hasAcpPendingPermission =
    acpStoreSnapshot.pendingPermissionByThread[sessionContract.activeSessionId] !== undefined;
  useEffect(() => {
    coordinator.setDesktopAttentionState({
      hasPendingApproval:
        pending !== undefined ||
        modelAwaitingApproval ||
        generationCostRequest !== undefined ||
        hasAcpPendingPermission,
      hasPendingPreview: modelView !== undefined,
      hasActiveAttachmentIntake: attaching || attachImportProgress !== undefined,
    });
  }, [
    hasAcpPendingPermission,
    attachImportProgress,
    attaching,
    coordinator,
    generationCostRequest,
    modelAwaitingApproval,
    modelView,
    pending,
  ]);

  useEffect(() => {
    const timer = window.setTimeout(() => {
      if (sessionTransitionRef.current) return;
      coordinator.flushDraft(draft);
    }, 250);
    return () => window.clearTimeout(timer);
  }, [coordinator, draft]);

  const cancelActiveSessionRun = (reason: string) => {
    const run = runController.getSnapshot().run;
    if (run !== undefined && !['completed', 'failed', 'cancelled'].includes(run.state)) {
      const lease = activeComposerHostLeaseRef.current;
      if (lease !== undefined) {
        interruptJoyAgentComposerHostLease(lease, new Date().toISOString(), reason);
      }
      const nativeStop = nativeApprovalStopRef.current;
      if (nativeStop?.runId === run.scope.runId) {
        runController.interrupt(
          new Date().toISOString(),
          'Session changed while awaiting the saved approval.',
        );
        if (activeModelRunIdRef.current === run.scope.runId)
          activeModelRunIdRef.current = undefined;
        nativeStop.controller.abort();
      } else {
        cancelRunLifecycle(run.scope.runId, reason);
      }
      void joyAgentEngineClient?.cancel(run.scope.runId).catch(() => undefined);
    }
    if (recipeRunScopeRef.current !== undefined)
      cancelRecipeInvocation(recipeRunScopeRef.current.runId, reason);
    recipeRunScopeRef.current = undefined;
  };

  const switchJoyCodeSession = async (sessionId: string) => {
    if (sessionTransitionRef.current || sessionId === sessionContractRef.current.activeSessionId)
      return;
    const scope = coordinator.getVerifiedScope();
    if (scope === undefined) return;
    cancelAttachmentIntake(false);
    invalidatePendingGenerationApprovals();
    const result = await coordinator.select(scope, sessionId, 'desktop', {
      onBeforeLocalSwitch: (reason) => cancelActiveSessionRun(reason),
    });
    if (result.ok) {
      setDraft(coordinator.getLiveDraft().text);
      draftEditEpochRef.current = coordinator.getLiveDraft().epoch;
      setPending(undefined);
      setLastRun(undefined);
      setCommittedEdits([]);
      setAgentRunId(undefined);
    } else if (result.message !== undefined) {
      setAttachError(result.message);
    }
  };

  const createJoyCodeSession = async () => {
    if (sessionTransitionRef.current) return;
    const scope = coordinator.getVerifiedScope();
    if (scope === undefined) return;
    cancelAttachmentIntake(false);
    invalidatePendingGenerationApprovals();
    const result = await coordinator.createSession(scope, 'desktop', {
      onBeforeLocalSwitch: (reason) => cancelActiveSessionRun(reason),
    });
    if (result.ok) {
      setDraft(coordinator.getLiveDraft().text);
      draftEditEpochRef.current = coordinator.getLiveDraft().epoch;
      setPending(undefined);
      setLastRun(undefined);
      setCommittedEdits([]);
    } else {
      setAttachError(
        result.message ??
          (result.reason === 'native-writes-blocked'
            ? 'Session save conflicted or is blocked. Use Retry save or Reload session in the banner above.'
            : 'A new session could not be created right now.'),
      );
      sessionPersistenceStatusRef.current?.focus();
    }
  };

  const branchJoyCodeSessionFromMessage = async (upToMessageId: string) => {
    if (sessionTransitionRef.current) return;
    const scope = coordinator.getVerifiedScope();
    if (scope === undefined) return;
    cancelAttachmentIntake(false);
    invalidatePendingGenerationApprovals();
    const result = await coordinator.branchSession(scope, upToMessageId, 'desktop', {
      onBeforeLocalSwitch: (reason) => cancelActiveSessionRun(reason),
    });
    if (result.ok) {
      setDraft(coordinator.getLiveDraft().text);
      draftEditEpochRef.current = coordinator.getLiveDraft().epoch;
      setPending(undefined);
      setLastRun(undefined);
      setCommittedEdits([]);
    } else {
      setAttachError(
        result.message ??
          (result.reason === 'native-writes-blocked'
            ? 'Session save conflicted or is blocked. Use Retry save or Reload session in the banner above.'
            : 'A new session could not be created right now.'),
      );
      sessionPersistenceStatusRef.current?.focus();
    }
  };

  const manageJoyCodeSession = async (
    action: 'rename' | 'archive' | 'restore' | 'delete',
    targetSessionId?: string,
  ) => {
    if (sessionTransitionRef.current) return;
    if (action === 'rename') {
      const targetId = targetSessionId ?? sessionContractRef.current.activeSessionId;
      setSessionRenameValue(
        sessionContractRef.current.sessions.find((entry) => entry.id === targetId)?.title ?? '',
      );
      setSessionRenameOpen(true);
      return;
    }
    const scope = coordinator.getVerifiedScope();
    if (scope === undefined) return;
    cancelAttachmentIntake(false);
    invalidatePendingGenerationApprovals();
    const targetId = targetSessionId ?? sessionContractRef.current.activeSessionId;
    const result =
      action === 'archive'
        ? await coordinator.archiveSession(scope, targetId, 'desktop', {
            onBeforeLocalSwitch: (reason) => cancelActiveSessionRun(reason),
          })
        : action === 'restore'
          ? await coordinator.restoreSession(scope, targetId, 'desktop')
          : await coordinator.deleteSession(scope, targetId, 'desktop', {
              onBeforeLocalSwitch: (reason) => cancelActiveSessionRun(reason),
            });
    if (result.ok) {
      setDraft(coordinator.getLiveDraft().text);
      draftEditEpochRef.current = coordinator.getLiveDraft().epoch;
    } else if (result.message !== undefined) {
      setAttachError(result.message);
    }
  };

  const saveSessionRename = async (overrideTitle?: string, targetSessionId?: string) => {
    if (sessionTransitionRef.current) return;
    const scope = coordinator.getVerifiedScope();
    if (scope === undefined) return;
    invalidatePendingGenerationApprovals();
    const result = await coordinator.renameSession(
      scope,
      targetSessionId ?? sessionContractRef.current.activeSessionId,
      overrideTitle ?? sessionRenameValue,
      'desktop',
    );
    if (result.ok) {
      setSessionRenameOpen(false);
    } else if (result.message !== undefined) {
      setAttachError(result.message);
    }
  };

  useEffect(() => {
    const pendingRequests = pendingGenerationRequestsRef.current;
    const polls = generationPollsRef.current;
    pendingRequests.clear();
    setGenerationCostRequest(undefined);
    const adapter = generationAdapterRef.current;
    if (sessionTransition || adapter?.list === undefined || adapter.status === undefined)
      return undefined;
    let disposed = false;
    const scope = currentGenerationScope();
    void adapter
      .list()
      .then((jobs) => {
        if (disposed || !isCurrentGenerationScope(scope)) return;
        const jobsById = new Map(jobs.map((job) => [job.id, job]));
        const ownedMessages = conversationRef.current.messages;
        for (const message of ownedMessages) {
          for (const part of message.parts ?? []) {
            if (part.kind !== 'job' || !isActiveGenerationState(part.state)) continue;
            const job = jobsById.get(part.jobId);
            if (job === undefined) continue;
            if (job.state === 'completed') {
              updateGenerationPartEvent(message.id, { kind: job.kind, jobId: job.id });
            } else if (isTerminalGenerationState(job.state)) {
              updateGenerationPartEvent(message.id, {
                ...part,
                state: job.state,
                endedAt: new Date().toISOString(),
                reason: job.error ?? generationFailureReason(job.state),
              });
            } else if (part.state !== job.state) {
              updateGenerationPartEvent(message.id, { ...part, state: job.state });
            }
          }
        }
        // Adapter.list is project-wide. Only resume work whose job card is
        // already durable in this exact session's conversation; unknown jobs
        // may belong to a different session and must never be imported here.
        const activeJobs = jobs.filter(
          (job) =>
            isActiveGenerationState(job.state) &&
            ownedMessages.some((message) =>
              message.parts?.some(
                (part) =>
                  part.kind === 'job' &&
                  part.jobId === job.id &&
                  isActiveGenerationState(part.state),
              ),
            ),
        );
        for (const job of activeJobs) {
          const existing = ownedMessages.find((message) =>
            message.parts?.some((part) => part.kind === 'job' && part.jobId === job.id),
          );
          const existingPart = existing?.parts?.find(
            (part): part is Extract<JoyCodeMessagePart, { kind: 'job' }> =>
              part.kind === 'job' && part.jobId === job.id,
          );
          if (existing === undefined || existingPart === undefined) continue;
          startGenerationPollingRef.current(
            job.id,
            job.kind,
            existing.id,
            existingPart.startedAt,
            scope,
          );
        }
      })
      .catch(() => undefined);
    return () => {
      disposed = true;
      pendingRequests.clear();
      for (const poll of polls.values()) {
        poll.stopped = true;
        if (poll.timer !== undefined) window.clearTimeout(poll.timer);
      }
      polls.clear();
    };
  }, [
    conversation.id,
    currentGenerationScope,
    isCurrentGenerationScope,
    project.id,
    session,
    sessionContract.activeSessionId,
    sessionTransition,
  ]);

  useEffect(
    () => () => {
      if (thinkingTimerRef.current !== undefined) {
        window.clearTimeout(thinkingTimerRef.current);
      }
      qcApprovalWaiterRef.current?.(false);
    },
    [],
  );

  const stopFromMenu = useEffectEvent((runId: string) => stopActiveRun(runId, 'agent-menu-stop'));

  useEffect(() => {
    if (command === undefined || handledCommandRef.current === command.serial) return;
    handledCommandRef.current = command.serial;
    if (command.type === 'select-capability') {
      if (command.capability !== undefined) setComposerCapability(command.capability);
      return;
    }
    if (command.type === 'stop' && command.runId !== undefined) stopFromMenu(command.runId);
  }, [command]);

  function appendMessageWithParts(body: string, parts: readonly JoyCodeMessagePart[]): string {
    const id = makeJoyCodeId('message');
    const createdAt = new Date().toISOString();
    setConversation((current) =>
      addJoyCodeConversationMessage(current, { id, role: 'assistant', body, createdAt, parts }),
    );
    return id;
  }

  function updateGenerationPart(messageId: string, part: JoyCodeMessagePart): void {
    setConversation((current) => ({
      ...current,
      updatedAt: new Date().toISOString(),
      messages: current.messages.map((message) =>
        message.id !== messageId
          ? message
          : {
              ...message,
              parts: (message.parts ?? []).map((currentPart) =>
                currentPart.kind === 'job' && currentPart.jobId === partJobId(part)
                  ? part
                  : currentPart,
              ),
            },
      ),
    }));
  }

  function startGenerationPolling(
    jobId: string,
    mediaKind: 'image' | 'video',
    messageId: string,
    startedAt: string,
    scope: GenerationPollScope,
  ): void {
    if (generationPollsRef.current.has(jobId)) return;
    const hasOwnedCard = () =>
      conversationRef.current.id === scope.conversationId &&
      conversationRef.current.messages.some(
        (message) =>
          message.id === messageId &&
          message.parts?.some(
            (part) =>
              part.kind === 'job' && part.jobId === jobId && isActiveGenerationState(part.state),
          ),
      );
    if (sessionTransitionRef.current || !isCurrentGenerationScope(scope) || !hasOwnedCard()) return;
    const poll = {
      ...scope,
      stopped: false,
      timer: undefined as number | undefined,
      statusErrors: 0,
    };
    generationPollsRef.current.set(jobId, poll);
    const tick = async (): Promise<void> => {
      if (
        poll.stopped ||
        !isCurrentGenerationScope(scope) ||
        !hasOwnedCard() ||
        generationPollsRef.current.get(jobId) !== poll
      )
        return;
      const adapter = generationAdapterRef.current;
      if (adapter?.status === undefined) return;
      let job: JoyAgentGenerationJobSnapshot | undefined;
      let statusFailed = false;
      try {
        job = await adapter.status(jobId);
        if (job === undefined) {
          statusFailed = true;
          poll.statusErrors += 1;
        } else {
          poll.statusErrors = 0;
        }
      } catch {
        statusFailed = true;
        poll.statusErrors += 1;
      }
      if (
        poll.stopped ||
        generationPollsRef.current.get(jobId) !== poll ||
        !isCurrentGenerationScope(scope) ||
        !hasOwnedCard()
      )
        return;
      if (statusFailed && poll.statusErrors <= 3) {
        poll.timer = window.setTimeout(() => void tick(), 500);
        return;
      }
      const endedAt = new Date().toISOString();
      if (job?.state === 'completed' && job.kind === mediaKind) {
        updateGenerationPart(messageId, { kind: mediaKind, jobId });
        generationPollsRef.current.delete(jobId);
        return;
      }
      if (job === undefined || isTerminalGenerationState(job.state)) {
        const state: JoyCodeJobState =
          job?.state === 'cancelled'
            ? 'cancelled'
            : job?.state === 'abandoned-locally'
              ? 'abandoned-locally'
              : job?.state === 'timed-out'
                ? 'timed-out'
                : 'failed';
        updateGenerationPart(messageId, {
          kind: 'job',
          jobId,
          mediaKind,
          state,
          startedAt,
          endedAt,
          reason: generationFailureReason(state),
        });
        generationPollsRef.current.delete(jobId);
        return;
      }
      updateGenerationPart(messageId, {
        kind: 'job',
        jobId,
        mediaKind,
        state: job.state,
        startedAt,
      });
      poll.timer = window.setTimeout(() => void tick(), 500);
    };
    void tick();
  }
  startGenerationPollingRef.current = startGenerationPolling;

  async function allowGeneration(requestId: string): Promise<void> {
    const pendingRequest = pendingGenerationRequestsRef.current.get(requestId);
    pendingGenerationRequestsRef.current.delete(requestId);
    setGenerationCostRequest(undefined);
    const adapter = generationAdapterRef.current;
    if (pendingRequest === undefined || adapter === undefined) return;
    const scope = {
      projectId: pendingRequest.projectId,
      sessionId: pendingRequest.sessionId,
      scopeEpoch: pendingRequest.scopeEpoch,
      conversationId: pendingRequest.conversationId,
    };
    const stillCurrent = () => isCurrentGenerationScope(scope);
    if (!stillCurrent() || sessionTransitionRef.current) return;
    if (latestSettingsRef.current.privacyMode === 'local-only') {
      appendMessage(
        activeThread.id,
        'assistant',
        'Local-only mode blocked this generation request. No generation job was started.',
      );
      return;
    }
    const routeInfo = resolveActiveUsageRouteInfo({
      status: joyAgentEngineClient?.getStatus(),
      storage,
      activeConnectionRoute,
    });
    const genTransfer = activeTransferGuardRef.current;
    if (genTransfer !== undefined) {
      const verdict = genTransfer.authorizeAndRecordTransfer({
        runId: genTransfer.runId,
        host: routeInfo.host,
        modality: 'text',
        payloadKind: 'excerpt',
        bytes: pendingRequest.request.prompt.length,
        assetIds: [],
        isLocalEndpoint: routeInfo.isLocalEndpoint,
      });
      setRunTransferSummary(genTransfer.getSummary());
      if (!verdict.allowed) {
        appendMessage(
          activeThread.id,
          'assistant',
          'Transfer consent or privacy policy blocked this generation request.',
        );
        return;
      }
    }
    const activeGenRevocationGuard = activeRevocationGuardRef.current;
    if (
      activeGenRevocationGuard?.isRevoked() === true ||
      activeGenRevocationGuard?.isRevoked(['provider.spend']) === true
    ) {
      appendMessage(
        activeThread.id,
        'assistant',
        'Current safety policy or run revocation blocked this generation request.',
      );
      return;
    }
    if (routeInfo.routeKind === 'disabled' && joyAgentEngineClient?.getStatus() !== undefined) {
      appendMessage(
        activeThread.id,
        'assistant',
        'The configured model route is disabled. No generation job was started.',
      );
      return;
    }
    const ledgerRunId = activeModelRunIdRef.current ?? requestId;
    try {
      const jobId = await adapter.start(pendingRequest.request, pendingRequest.context);
      const cancelledAfterStart =
        !stillCurrent() || activeRevocationGuardRef.current?.isRevoked() === true;
      const genEntry = usageLedgerRef.current?.recordJobDispatch({
        runId: ledgerRunId,
        requestId,
        idempotencyKey: requestId,
        connectionId: routeInfo.connectionId,
        routeKind: routeInfo.routeKind,
        capability: pendingRequest.request.kind,
        modelId: joyAgentEngineClient?.getStatus()?.modelId ?? 'unknown',
        estimatedCostUsd: 0,
        outcome: cancelledAfterStart ? 'cancelled' : 'succeeded',
      });
      if (genEntry !== undefined) {
        setRunUsageSummary(usageLedgerRef.current?.getRunSummary(genEntry.runId));
      }
      if (cancelledAfterStart) {
        if (adapter.cancel !== undefined) void adapter.cancel(jobId).catch(() => undefined);
        return;
      }
      const startedAt = new Date().toISOString();
      const messageId = appendMessageWithParts(
        `Generating ${pendingRequest.request.kind === 'image' ? 'picture' : 'video'}…`,
        [
          {
            kind: 'job',
            jobId,
            mediaKind: pendingRequest.request.kind,
            state: 'queued',
            startedAt,
          },
        ],
      );
      startGenerationPolling(jobId, pendingRequest.request.kind, messageId, startedAt, scope);
    } catch (error) {
      const failedEntry = usageLedgerRef.current?.recordJobDispatch({
        runId: ledgerRunId,
        requestId,
        idempotencyKey: requestId,
        connectionId: routeInfo.connectionId,
        routeKind: routeInfo.routeKind,
        capability: pendingRequest.request.kind,
        modelId: joyAgentEngineClient?.getStatus()?.modelId ?? 'unknown',
        estimatedCostUsd: 0,
        outcome: activeRevocationGuardRef.current?.isRevoked() === true ? 'cancelled' : 'failed',
      });
      if (failedEntry !== undefined) {
        setRunUsageSummary(usageLedgerRef.current?.getRunSummary(failedEntry.runId));
      }
      if (!stillCurrent()) return;
      appendMessage(
        activeThread.id,
        'assistant',
        error instanceof Error && error.name === 'GENERATION_APPROVAL_UNAVAILABLE'
          ? error.message
          : 'JOY could not start generation. Nothing was sent to your provider.',
      );
    }
  }

  function declineGeneration(requestId: string): void {
    const pendingRequest = pendingGenerationRequestsRef.current.get(requestId);
    pendingGenerationRequestsRef.current.delete(requestId);
    setGenerationCostRequest(undefined);
    if (
      pendingRequest !== undefined &&
      pendingRequest.projectId === generationProjectRef.current &&
      pendingRequest.sessionId === sessionIdentityRef.current &&
      pendingRequest.scopeEpoch === sessionScopeEpochRef.current &&
      pendingRequest.conversationId === conversationRef.current.id
    )
      appendMessage(
        activeThread.id,
        'assistant',
        'Generation declined. Nothing was sent to your provider.',
      );
  }

  async function cancelGeneration(jobId: string): Promise<void> {
    if (sessionTransitionRef.current) return;
    const adapter = generationAdapterRef.current;
    if (adapter?.cancel === undefined) return;
    const scope = currentGenerationScope();
    const poll = generationPollsRef.current.get(jobId);
    if (poll !== undefined) {
      poll.stopped = true;
      if (poll.timer !== undefined) window.clearTimeout(poll.timer);
      poll.timer = undefined;
      generationPollsRef.current.delete(jobId);
    }
    try {
      const cancelled = await adapter.cancel(jobId);
      const job = cancelled ?? (await adapter.status?.(jobId));
      if (!isCurrentGenerationScope(scope)) return;
      const message = conversationRef.current.messages.find((candidate) =>
        candidate.parts?.some((part) => part.kind === 'job' && part.jobId === jobId),
      );
      const current = message?.parts?.find(
        (part): part is Extract<JoyCodeMessagePart, { kind: 'job' }> =>
          part.kind === 'job' && part.jobId === jobId,
      );
      if (message !== undefined && current !== undefined && job !== undefined) {
        if (job.state === 'completed' && job.kind === current.mediaKind) {
          updateGenerationPart(message.id, { kind: job.kind, jobId: job.id });
        } else if (isTerminalGenerationState(job.state)) {
          updateGenerationPart(message.id, {
            ...current,
            state: job.state,
            endedAt: new Date().toISOString(),
            reason: job.error ?? generationFailureReason(job.state),
          });
        } else if (poll !== undefined) {
          updateGenerationPart(message.id, { ...current, state: job.state });
          startGenerationPolling(jobId, current.mediaKind, message.id, current.startedAt, scope);
        }
      } else if (poll !== undefined && message !== undefined && current !== undefined) {
        startGenerationPolling(jobId, current.mediaKind, message.id, current.startedAt, scope);
      }
    } catch {
      if (!isCurrentGenerationScope(scope)) return;
      // Keep polling after a transient cancel error; the job may still be active.
      const message = conversationRef.current.messages.find((candidate) =>
        candidate.parts?.some((part) => part.kind === 'job' && part.jobId === jobId),
      );
      const current = message?.parts?.find(
        (part): part is Extract<JoyCodeMessagePart, { kind: 'job' }> =>
          part.kind === 'job' && part.jobId === jobId,
      );
      if (poll !== undefined && message !== undefined && current !== undefined) {
        startGenerationPolling(jobId, current.mediaKind, message.id, current.startedAt, scope);
      }
    }
  }

  /**
   * A QC report arrived (or changed because frames were sent for it): show it as one card in the
   * conversation. The first time a report id is seen it adds the summary message the card replaces;
   * later calls with the same id update that card in place.
   */
  function onQcReport(report: Readonly<Record<string, unknown>>): void {
    const view = readQcReportView(report);
    if (view === undefined) return;
    const known = qcCardMessageIdsRef.current.get(view.reportId);
    if (known !== undefined) {
      setQcCards((current) =>
        current.map((card) => (card.messageId === known ? { messageId: known, view } : card)),
      );
      return;
    }
    const messageId = makeJoyCodeId('message');
    qcCardMessageIdsRef.current.set(view.reportId, messageId);
    setQcCards((current) => [...current, { messageId, view }]);
    setConversation((current) =>
      addJoyCodeConversationMessage(current, {
        id: messageId,
        role: 'assistant',
        body: view.summary,
        createdAt: new Date().toISOString(),
      }),
    );
  }

  /**
   * One failure is one calm card (joy-code-failure-card.tsx) built from its
   * table entry. The code is logged here, and only the code: never the text.
   * `retry` is the exact request that failed; a failure with none gets no
   * retry button.
   */
  function appendFailure(
    threadId: string,
    key: JoyCodeMessageKey,
    code: unknown = key,
    retry?: JoyCodeRetryRequest,
  ): void {
    reportJoyCodeFailure(code);
    const now = new Date().toISOString();
    const id = makeJoyCodeId('message');
    if (retry !== undefined) retryTargets.save(id, retry);
    setConversation((current) =>
      addJoyCodeConversationMessage(current, {
        id,
        role: 'assistant',
        body: joyCodeMessageByKey(key).sentence,
        createdAt: now,
        failureKey: key,
      }),
    );
  }

  const appendMessageRef = useRef(appendMessage);
  appendMessageRef.current = appendMessage;
  const appendFailureRef = useRef(appendFailure);
  appendFailureRef.current = appendFailure;

  useEffect(() => {
    if (settings.privacyMode !== 'local-only' || isStrictlyLoopbackActiveRoute) return;
    const sourceRunId = activeModelRunIdRef.current;
    const current = runController.getSnapshot().run;
    if (
      sourceRunId === undefined ||
      current?.scope.runId !== sourceRunId ||
      isTerminalJoyAgentRunState(current.state) ||
      current.state === 'cancel-requested' ||
      current.state === 'committing' ||
      current.state === 'verifying'
    )
      return;

    // Stop future model turns. A native write already dispatched retains its
    // commit/receipt reconciliation; a transmitted request cannot be retracted.
    const changeSetId = modelChangeSetIdRef.current;
    const prepared = changeSetId === undefined ? undefined : preparedChanges.getView(changeSetId);
    const hadPreparedPreview =
      prepared !== undefined && sourceRunIdForPreparedPlan(prepared.planId) === sourceRunId;
    const display = hadPreparedPreview
      ? joyCodeMessageByKey('policy-changed').sentence
      : 'Local-only mode is enabled. Joy Code stopped the active model run. No edits were applied.';
    const deferred = deferredPreviewApprovalRef.current;
    if (deferred?.run.runId === sourceRunId && deferred.run.epoch === current.scope.epoch)
      deferredPreviewApprovalRef.current = undefined;
    if (hadPreparedPreview)
      setNativeApprovalBase((captured) =>
        captured?.changeSetId === changeSetId ? undefined : captured,
      );
    discardPreparedModelChange(sourceRunId);
    // A recipe owns an outer scope; aborting it cancels its actual inner Worker run.
    if (!cancelRecipeInvocation(sourceRunId, display)) {
      cancelRunLifecycle(sourceRunId, display);
      void joyAgentEngineClient?.cancel(sourceRunId);
    }
    if (activeModelRunIdRef.current === sourceRunId) activeModelRunIdRef.current = undefined;
    if (presenceBridgeRef.current?.runId === sourceRunId) {
      presenceBridgeRef.current.emitTerminal({
        status: 'cancelled',
        revision: latestSessionRef.current.historyCursorSequence,
        stepLabel: 'Stopped by local-only policy — returning to Joy Code',
      });
      scheduleTrackedHandoff(sourceRunId, 800);
    } else if (agentPresenceStore?.getState().runId === sourceRunId) {
      agentPresenceStore.dispatch({
        protocolVersion: 1,
        projectId: project.id,
        runId: sourceRunId,
        seq: Math.max(0, (agentPresenceStore.getState().seq ?? -1) + 1),
        at: new Date().toISOString(),
        revision: latestSessionRef.current.historyCursorSequence,
        kind: 'cancelled',
        phase: 'cancelled',
        targets: [],
        stepLabel: 'Stopped by local-only policy — returning to Joy Code',
        operationKind: 'run.cancel',
        targetSurface: 'composer',
        autoOpenTarget: false,
        canStop: false,
      });
      scheduleTrackedHandoff(sourceRunId, 800);
    }
    setAgentPhase('cancelled');
    if (hadPreparedPreview)
      appendFailureRef.current(
        conversationRef.current.id,
        'policy-changed',
        'JOY_CODE_POLICY_CHANGED',
      );
    else appendMessageRef.current(conversationRef.current.id, 'assistant', display);
  }, [
    agentPresenceStore,
    cancelRecipeInvocation,
    cancelRunLifecycle,
    discardPreparedModelChange,
    joyAgentEngineClient,
    preparedChanges,
    project.id,
    runController,
    runLifecycle.run,
    scheduleTrackedHandoff,
    settings.privacyMode,
    isStrictlyLoopbackActiveRoute,
  ]);

  useEffect(() => {
    const changeSetId = modelChangeSetId;
    if (
      changeSetId === undefined ||
      modelChangeSetIdRef.current !== changeSetId ||
      preparedChangesRef.current !== preparedChanges
    )
      return;
    const prepared = preparedChanges.getView(changeSetId);
    if (
      prepared === undefined ||
      prepared.sessionEpoch !== preparedScopeRef.current.epoch ||
      preparedChanges.matchesPolicy(changeSetId, latestSettingsRef.current)
    )
      return;
    const sourceRunId = sourceRunIdForPreparedPlan(prepared.planId);
    const current = runController.getSnapshot().run;
    if (
      current === undefined ||
      current.scope.runId !== sourceRunId ||
      prepared.hostRunId !== current.scope.runId + '.epoch-' + current.scope.epoch ||
      (current.state !== 'preparing' &&
        current.state !== 'preview-ready' &&
        current.state !== 'awaiting-approval')
    )
      return;

    // Revoke only the exact pending edit. An already committing/verifying edit
    // keeps its native dispatch/receipt reconciliation, and a direct optional
    // image review keeps its separate consent controller and policy checks.
    const display = joyCodeMessageByKey('policy-changed').sentence;
    const deferred = deferredPreviewApprovalRef.current;
    if (deferred?.run.runId === sourceRunId && deferred.run.epoch === current.scope.epoch)
      deferredPreviewApprovalRef.current = undefined;
    discardPreparedModelChange(sourceRunId);
    setNativeApprovalBase((captured) =>
      captured?.changeSetId === changeSetId ? undefined : captured,
    );
    if (!cancelRecipeInvocation(sourceRunId, display)) cancelRunLifecycle(sourceRunId, display);
    void joyAgentEngineClient?.cancel(sourceRunId);
    if (activeModelRunIdRef.current === sourceRunId) activeModelRunIdRef.current = undefined;
    if (presenceBridgeRef.current?.runId === sourceRunId) {
      presenceBridgeRef.current.emitTerminal({
        status: 'cancelled',
        revision: latestSessionRef.current.historyCursorSequence,
        stepLabel: 'Stopped by policy change — returning to Joy Code',
      });
      scheduleTrackedHandoff(sourceRunId, 800);
    } else if (agentPresenceStore?.getState().runId === sourceRunId) {
      agentPresenceStore.dispatch({
        protocolVersion: 1,
        projectId: project.id,
        runId: sourceRunId,
        seq: Math.max(0, (agentPresenceStore.getState().seq ?? -1) + 1),
        at: new Date().toISOString(),
        revision: latestSessionRef.current.historyCursorSequence,
        kind: 'cancelled',
        phase: 'cancelled',
        targets: [],
        stepLabel: 'Stopped by policy change — returning to Joy Code',
        operationKind: 'run.cancel',
        targetSurface: 'composer',
        autoOpenTarget: false,
        canStop: false,
      });
      scheduleTrackedHandoff(sourceRunId, 800);
    }
    setAgentPhase('cancelled');
    appendFailureRef.current(
      conversationRef.current.id,
      'policy-changed',
      'JOY_CODE_POLICY_CHANGED',
    );
  }, [
    agentPresenceStore,
    cancelRecipeInvocation,
    cancelRunLifecycle,
    discardPreparedModelChange,
    joyAgentEngineClient,
    modelChangeSetId,
    preparedChanges,
    project.id,
    runController,
    runLifecycle.run,
    scheduleTrackedHandoff,
    settings,
  ]);

  /** The props of a failure card: its retry re-runs the request saved for this message. */
  function failureCardProps(messageId: string, failureKey: string) {
    const retry = retryTargets.get(messageId);
    const entry = joyCodeMessageByKey(failureKey);
    return retry === undefined
      ? { message: joyCodeMessageWithoutRetry(entry), onRetry: undefined }
      : { message: entry, onRetry: () => runFailureRetry(retry) };
  }

  /** "Try again": re-run the saved request of one failure, with this render's state. */
  function runFailureRetry(request: JoyCodeRetryRequest): void {
    runJoyCodeRetry(request, {
      prompt: (prompt) => submitPrompt(prompt),
      recipe: (skillId) => void runRecipe(skillId),
      agentLook: (prompt) => void runAgentLook(prompt),
      look: (look) => void runLook(look),
      bake: (bake) => void bakeLookFromCompositionAudio(bake),
      plan: (intent, threadId) => plan(intent, threadId),
    });
  }

  const handleCreativeBriefRunStart = useCallback(
    (runId: string): void => {
      if (!canStartJoyAgentSurfaceRun(activeModelRunIdRef.current)) {
        void joyAgentEngineClient?.cancel(runId);
        throw new JoyAgentTaskError('cancelled', 'Another JOY run already owns the workspace.');
      }
      activeModelRunIdRef.current = runId;
      activeRevocationGuardRef.current = new AgentRunRevocationGuard({
        runId,
        policy: latestSettingsRef.current,
        context: latestAgentContextRef.current,
      });
      const activeTransferGuard = new TransferControlGuard({
        runId,
        projectId: latestProjectIdRef.current,
        allowRemoteTransfer: latestSettingsRef.current.privacyMode !== 'local-only',
        neverSendFramesToRemoteModel:
          latestSettingsRef.current.qualityCheck.neverSendFramesToRemoteModel,
      });
      activeTransferGuardRef.current = activeTransferGuard;
      setAgentRunId(runId);
      setAgentPhase('connecting');
      clearTrackedPresenceTimers();
      const briefBridge = createJoyAgentPresenceBridge({
        projectId: latestProjectIdRef.current,
        runId,
        store: agentPresenceStore,
        tracker: liveActivityTrackerRef.current,
      });
      presenceBridgeRef.current = briefBridge;
      briefBridge.begin(
        latestSessionRef.current.historyCursorSequence,
        new Date().toISOString(),
        'Preparing Creative Brief',
      );
      briefBridge.emitActivity({
        revision: latestSessionRef.current.historyCursorSequence,
        phase: 'connecting',
        stepLabel: 'Connecting Creative Brief',
        operationKind: 'brief.start',
        targetSurface: 'composer',
        targets: [CREATIVE_BRIEF_TARGET],
        autoOpenTarget: false,
        canStop: true,
      });
    },
    [agentPresenceStore, clearTrackedPresenceTimers, joyAgentEngineClient],
  );
  const handleCreativeBriefRunEvent = useCallback(
    (runId: string, event: JoyAgentSafeEvent): void => {
      if (
        activeModelRunIdRef.current !== runId ||
        event.runId !== runId ||
        event.phase === 'completed' ||
        event.phase === 'failed' ||
        event.phase === 'cancelled' ||
        event.phase === 'awaiting-approval'
      )
        return;
      setAgentPhase(event.phase);
      const bridge = presenceBridgeRef.current;
      if (bridge?.runId === runId) {
        bridge.emitActivity({
          seqHint: event.seq,
          revision: latestSessionRef.current.historyCursorSequence,
          phase: event.phase,
          kind: event.phase === 'planning' || event.phase === 'previewing' ? 'preview' : 'activity',
          at: event.at,
          stepLabel: 'Drafting Creative Brief',
          operationKind: 'brief.progress',
          targetSurface: 'composer',
          targets: [CREATIVE_BRIEF_TARGET],
          autoOpenTarget: false,
          canStop: true,
          ...(event.progress === undefined ? {} : { progress: event.progress }),
        });
      } else {
        agentPresenceStore?.dispatch({
          protocolVersion: 1,
          projectId: latestProjectIdRef.current,
          runId,
          seq: Math.max(event.seq, (agentPresenceStore?.getState().seq ?? -1) + 1),
          at: event.at,
          revision: latestSessionRef.current.historyCursorSequence,
          kind: event.phase === 'planning' || event.phase === 'previewing' ? 'preview' : 'activity',
          phase: event.phase,
          targets: [CREATIVE_BRIEF_TARGET],
          stepLabel: 'Drafting Creative Brief',
          operationKind: 'brief.progress',
          targetSurface: 'composer',
          canStop: true,
          ...(event.progress === undefined ? {} : { progress: event.progress }),
        });
      }
    },
    [agentPresenceStore],
  );
  const handleCreativeBriefRunTerminal = useCallback(
    (runId: string, status: 'completed' | 'failed' | 'cancelled'): void => {
      if (activeModelRunIdRef.current !== runId) return;
      const bridge = presenceBridgeRef.current;
      if (bridge?.runId === runId) {
        bridge.emitTerminal({
          status,
          revision: latestSessionRef.current.historyCursorSequence,
          stepLabel:
            status === 'completed'
              ? 'Creative Brief completed'
              : status === 'cancelled'
                ? 'Creative Brief stopped'
                : 'Creative Brief failed',
          operationKind: `brief.${status}`,
          targets: [CREATIVE_BRIEF_TARGET],
        });
      } else {
        const current = agentPresenceStore?.getState();
        agentPresenceStore?.dispatch({
          protocolVersion: 1,
          projectId: latestProjectIdRef.current,
          runId,
          seq: Math.max(0, current?.runId === runId ? current.seq + 1 : 0),
          at: new Date().toISOString(),
          revision: latestSessionRef.current.historyCursorSequence,
          kind: status,
          phase: status,
          targets: [CREATIVE_BRIEF_TARGET],
          targetSurface: 'composer',
          canStop: false,
        });
      }
      scheduleTrackedHandoff(runId, 800);
      activeModelRunIdRef.current = undefined;
      setAgentRunId((currentRunId) => (currentRunId === runId ? undefined : currentRunId));
      setAgentPhase(status);
    },
    [agentPresenceStore, scheduleTrackedHandoff],
  );
  const runCreativeBriefForPanel = useCallback(
    (requestText: string, options?: CreativeBriefRunOptions): Promise<CreativeBriefV1> => {
      if (creativeBriefRunner === undefined)
        return Promise.reject(
          new JoyAgentTaskError('failed', 'No Creative Brief runner is configured.'),
        );
      if (pending !== undefined || !canStartJoyAgentSurfaceRun(activeModelRunIdRef.current))
        return Promise.reject(
          new JoyAgentTaskError('cancelled', 'Another JOY run already owns the workspace.'),
        );
      let runId: string | undefined;
      return creativeBriefRunner(requestText, {
        ...(options?.signal === undefined ? {} : { signal: options.signal }),
        isCancelled: () =>
          options?.isCancelled?.() === true ||
          (runId !== undefined && activeModelRunIdRef.current !== runId),
        onRunStart: (startedRunId) => {
          runId = startedRunId;
          options?.onRunStart?.(startedRunId);
        },
        onEvent: (event) => {
          if (runId === undefined) return;
          handleCreativeBriefRunEvent(runId, event);
          options?.onEvent?.(event);
        },
      });
    },
    [creativeBriefRunner, handleCreativeBriefRunEvent, pending],
  );

  function handOffCreativeBrief(brief: CreativeBriefV1): void {
    const threadId = conversation.id;
    if (!validateCreativeBrief(brief).valid) {
      appendMessage(
        threadId,
        'assistant',
        'Creative Brief hand-off was rejected because the brief failed validation. No planner context was queued.',
      );
      return;
    }
    setCreativeBriefContext(brief);
    appendMessage(
      threadId,
      'user',
      `Creative Brief artifact attached (review only): ${brief.request}\n\nValidated brief context is available to the next guarded Joy Code edit. No recommendation was executed.`,
    );
    setComposerCapability('creative-brief');
  }

  function updateThreadStatus(_threadId: string, status: JoyCodeThreadStatus): void {
    setConversation((current) =>
      setJoyCodeConversationStatus(current, status, new Date().toISOString()),
    );
  }

  function buildIntent(intent: AgentIntent) {
    return intent.id === 'recipe-split-trim'
      ? (() => {
          const recipe = buildSplitTrimRecipe(project, selectedClipIds, playheadUs);
          if (!recipe.ok) return recipe;
          return { ok: true as const, steps: recipe.steps, goal: recipe.goal };
        })()
      : intent.id === 'shorten-intro'
        ? (() => {
            const recipe = buildShortenIntroRecipe(project);
            if (!recipe.ok) return recipe;
            return { ok: true as const, steps: recipe.steps, goal: recipe.goal };
          })()
        : (() => {
            const single = intent.buildStep(project, selectedClipIds, playheadUs);
            if (!single.ok) return single;
            return { ok: true as const, steps: [single.step], goal: intent.label };
          })();
  }

  function plan(intent: AgentIntent, threadId: string) {
    const runId = makeJoyCodeId('run');
    agentPresenceStore?.beginRun(runId, session.historyCursorSequence, project.id);
    agentPresenceStore?.dispatch({
      protocolVersion: 1,
      projectId: project.id,
      runId,
      seq: 0,
      at: new Date().toISOString(),
      revision: session.historyCursorSequence,
      kind: 'activity',
      phase: 'planning',
      targets: targetsForUncommittedJoyCodeActivity(),
      stepLabel: 'Planning edit in Joy Code',
      operationKind: 'plan.draft',
      targetSurface: 'composer',
      autoOpenTarget: false,
      canStop: true,
    });
    const baseRevision = session.projectRevisionId;
    const baseProject = project;
    const built = buildIntent(intent);
    // The retry re-plans this same intent on the thread it came from.
    const failedPlan: JoyCodeRetryRequest = { kind: 'plan', intent, threadId };
    if (!built.ok) {
      // The builder's reason text never reaches the chat: only its table entry does.
      const key = joyCodeKeyForBlockReason(built.reason);
      appendFailure(threadId, key, key, failedPlan);
      return;
    }
    const agentPlan = createPlan(built.goal, [...built.steps]);
    const dryRun = dryRunPlan(agentPlan, registry, buildEditorContext(baseProject));
    if (dryRun.errors.length > 0) reportJoyCodeFailure('JOY_AGENT_INVALID_PROPOSAL');
    const decisions = approvalEngine.evaluatePlan(
      agentPlan,
      agentContext,
      (toolName) => registry.tools.get(toolName)?.scope,
    );
    const approval =
      decisions.find((decision) => decision.decision === 'blocked') ??
      decisions.find((decision) => decision.decision === 'requires-manual') ??
      decisions[0];
    if (approval === undefined) {
      appendFailure(threadId, 'unexpected-failure', 'PLAN_NO_APPROVAL', failedPlan);
      return;
    }
    auditRef.current.record({
      planId: agentPlan.planId,
      action: 'plan-created',
      ...(built.steps[0]?.tool !== undefined ? { tool: built.steps[0].tool } : {}),
      ...(built.steps[0]?.arguments !== undefined ? { arguments: built.steps[0].arguments } : {}),
      userId: 'local-owner',
    });
    auditRef.current.record({
      planId: agentPlan.planId,
      action: 'dry-run-completed',
      userId: 'local-owner',
      metadata: { summary: dryRun.aggregateDiff.summary, decision: approval.decision },
    });
    if (approval.decision === 'blocked') {
      // The policy reason is engine text, so the chat says only that it was blocked.
      reportJoyCodeFailure('PLAN_POLICY_BLOCKED');
      appendMessage(
        threadId,
        'assistant',
        'The plan is ready, but execution policy blocked it. Review the plan below.',
      );
    } else {
      appendMessage(
        threadId,
        'assistant',
        `The “${intent.label}” plan is ready. Preview: ${dryRun.aggregateDiff.summary}. Review the proposed change below.`,
      );
    }
    // The engine's reason is free text: the card shows only its table entry, and the console gets a plain code.
    if (approval.decision !== 'auto-approved') reportJoyCodeFailure(approval.reason);
    setPending({
      runId,
      threadId,
      intent,
      plan: agentPlan,
      baseRevision,
      baseProject,
      dryRun,
      approval,
    });
    agentPresenceStore?.dispatch({
      protocolVersion: 1,
      projectId: project.id,
      runId,
      seq: 1,
      at: new Date().toISOString(),
      revision: session.historyCursorSequence,
      kind: 'approval-required',
      phase: 'awaiting-approval',
      targets: [{ panelId: 'timeline', sectionId: 'timeline' }],
      stepLabel: 'Awaiting approval in Joy Code',
      operationKind: 'proposal.awaiting_approval',
      targetSurface: 'composer',
      autoOpenTarget: false,
      canStop: true,
    });
    setLastRun(undefined);
    updateThreadStatus(threadId, 'planning');
  }

  function submitPrompt(prompt: string, options?: { readonly skipUserMessage?: boolean }) {
    isNearBottomRef.current = true;
    const rawTrimmedInput = prompt.trim();
    if (rawTrimmedInput.length > MAX_COMPOSER_PROMPT_CHARS) {
      appendMessage(
        activeThread.id,
        'assistant',
        `Prompt is ${rawTrimmedInput.length.toLocaleString()} characters (limit is ${MAX_COMPOSER_PROMPT_CHARS.toLocaleString()}). Shorten it or reference a file path instead.`,
      );
      return;
    }
    const trimmedInput = rawTrimmedInput;
    const rcMatch = /^\/rc(?:\s+(.*))?$/iu.exec(trimmedInput);
    if (rcMatch !== null) {
      setActiveSlashIndex(0);
      setSlashDismissedQuery(undefined);
      setStudioToolsOpen(false);
      setDraft('');
      coordinator.noteDraftInput('');
      void runTelegramRcCommandRef.current((rcMatch[1] ?? '').trim());
      return;
    }
    const wsMatch = /^\/workspace(?:\s+(.*))?$/iu.exec(trimmedInput);
    if (wsMatch !== null) {
      setActiveSlashIndex(0);
      setSlashDismissedQuery(undefined);
      setStudioToolsOpen(false);
      setDraft('');
      coordinator.noteDraftInput('');
      const wsArg = (wsMatch[1] ?? '').trim().toLowerCase();
      const wsScope = coordinator.getVerifiedScope();
      const threadIdForWs = activeThread.id;
      if (wsScope === undefined) {
        appendMessage(
          threadIdForWs,
          'assistant',
          'Open a saved desktop project before selecting a coding workspace folder.',
        );
        return;
      }
      const scopeIds = {
        catalogProjectId: wsScope.catalogProjectId,
        timelineProjectId: wsScope.browserProjectId,
      };
      if (wsArg === 'clear' || wsArg === 'off') {
        void clearDesktopCodingWorkspace(scopeIds).then((cleared) => {
          appendMessage(
            threadIdForWs,
            'assistant',
            cleared
              ? 'Cleared the authorized coding workspace for this project.'
              : 'No coding workspace was configured for this project.',
          );
        });
        return;
      }
      if (wsArg === 'status') {
        void getDesktopCodingWorkspace(scopeIds).then((ws) => {
          appendMessage(
            threadIdForWs,
            'assistant',
            ws
              ? `Authorized coding workspace: ${ws.displayName}. Both JoyCode desktop and Telegram /rc operate inside this folder.`
              : 'No coding workspace folder is selected yet. Run /workspace to pick a source folder.',
          );
        });
        return;
      }
      void selectDesktopCodingWorkspace(scopeIds).then((picked) => {
        if (picked === null) {
          appendMessage(
            threadIdForWs,
            'assistant',
            'Workspace folder selection is only available in JOY Media Desktop.',
          );
          return;
        }
        if (picked.canceled) return;
        appendMessage(
          threadIdForWs,
          'assistant',
          `Authorized coding workspace: ${picked.displayName}. Both JoyCode desktop and Telegram /rc now operate inside this folder.`,
        );
      });
      return;
    }
    const snap = coordinator.getSnapshot();
    if (
      snap.disposed ||
      snap.transitioning ||
      snap.activeTurn !== undefined ||
      (snap.nativeMode === 'ready' && snap.nativeWritesBlocked)
    )
      return;
    let body = trimmedInput;
    const activePointedRefs = pointedContextStore.getSnapshot().refs;
    if (activePointedRefs.length > 0 && body.length > 0) {
      const pointedSection = formatPointedContextPromptSection(activePointedRefs, {
        includeImages: false,
      });
      if (pointedSection.length > 0) {
        body = `${pointedSection}\n\n${body}`.slice(0, MAX_COMPOSER_PROMPT_CHARS);
      }
      pointedContextStore.clear();
    }
    if (
      body.length === 0 ||
      thinkingThreadId !== undefined ||
      !canStartJoyAgentSurfaceRun(activeModelRunIdRef.current)
    )
      return;
    lastSubmittedPromptRef.current = body;
    const threadId = activeThread.id;
    // Direct slash-command execution (6C-06 / 6D-03) routes Studio Tools & local actions cleanly.
    const slashMatch = /^\/(brief|recipe|look|qc|compact)(?:\s+(.*))?$/iu.exec(body);
    if (slashMatch !== null) {
      const cmd = slashMatch[1]!.toLowerCase();
      const remainder = (slashMatch[2] ?? '').trim();
      setActiveSlashIndex(0);
      setSlashDismissedQuery(undefined);
      setStudioToolsOpen(false);
      if (cmd === 'brief') {
        setDraft(remainder);
        setComposerCapability('creative-brief');
        return;
      }
      if (cmd === 'recipe') {
        setDraft(remainder);
        setComposerCapability('recipes');
        return;
      }
      if (cmd === 'look') {
        setDraft(remainder);
        setComposerCapability('looks');
        return;
      }
      if (cmd === 'compact') {
        setDraft('');
        runJoyCodeCompaction(threadId);
        return;
      }
      if (cmd === 'qc') {
        body = remainder.length > 0 ? remainder : 'Run a quality check on the active composition.';
      }
    }
    if (CREDENTIAL_LIKE_PROMPT.test(body)) {
      appendMessage(
        threadId,
        'assistant',
        'This request looks like it contains a credential. JOY did not save or send it; remove the secret and try again.',
      );
      setDraft('');
      return;
    }
    if (attachedAssets.length > 0) {
      const activeOwner = {
        projectId: attachmentProjectRef.current,
        sessionId: sessionContract.activeSessionId,
      };
      const status = joyAgentEngineClient?.getStatus();
      const providerId = status?.providerId ?? status?.provider ?? 'local';
      const remoteProvider = settings.privacyMode !== 'local-only' && providerId !== 'local';
      const delivery = resolveVerifiedAttachmentDelivery({
        items: attachedAssets.map((asset) => ({
          id: `${sessionContract.activeSessionId}:${asset.assetId}`,
          assetId: asset.assetId,
          kind: asset.kind,
          source: asset.source === 'project-folder' ? 'project-media' : 'disk',
          displayName: asset.displayName,
          originalName: asset.displayName,
          mimeType:
            asset.kind === 'audio'
              ? 'audio/mpeg'
              : asset.kind === 'video'
                ? 'video/mp4'
                : asset.kind === 'markdown'
                  ? 'text/markdown'
                  : 'image/png',
          bytes: asset.verifiedIdentity?.bytes ?? 0,
          ...(asset.verifiedIdentity?.sha256 === undefined
            ? {}
            : { sha256: asset.verifiedIdentity.sha256 }),
          trustLevel: asset.kind === 'markdown' ? 'untrusted-content' : 'media-reference',
          owner: activeOwner,
          remoteDeliveryApproved: false,
        })),
        activeOwner,
        providerId,
        remoteProvider,
        supportedModalities:
          joyAgentEngineClient?.getMediaCapabilities()?.image !== undefined
            ? ['image', 'markdown']
            : ['markdown'],
        consentDecision: 'not-requested',
        verifiedAssetIds: new Set(attachedAssets.map((asset) => asset.assetId)),
      });
      setLastAttachmentDelivery(delivery);
    } else {
      setLastAttachmentDelivery(undefined);
    }
    const legacyRecipesEnabled = legacyRecipeExecutionEnabled();
    // Keep explicit slash commands local while ordinary Edit text uses the reviewed model path.
    const intentId =
      legacyRecipesEnabled || body.startsWith('/') ? matchJoyCodeIntentId(body) : undefined;
    const intent = AGENT_INTENTS.find((candidate) => candidate.id === intentId);
    if (
      intent === undefined &&
      settings.privacyMode === 'local-only' &&
      !isStrictlyLoopbackActiveRouteRef.current
    ) {
      appendMessage(
        threadId,
        'assistant',
        'Local-only mode is enabled. Remote and LAN models are blocked; use a loopback model or turn off Local-only mode in Joy Code Settings under Safety and limits. Your draft has been kept.',
      );
      return;
    }
    // Route directly to active local ACP coding harness when selected in Connections Hub (WP-1.2).
    const activeAcp = acpSelectionStore.getSnapshot();
    const acpDesktop =
      typeof window === 'undefined'
        ? undefined
        : (
            window as unknown as {
              readonly joyDesktop?: {
                readonly channels?: readonly string[];
                readonly invoke?: (channel: string, payload?: unknown) => Promise<unknown>;
                readonly onAgentStreamV1?: (
                  listener: (event: Record<string, unknown>) => void,
                ) => () => void;
                readonly onAcpStreamEvent?: (
                  listener: (event: Record<string, unknown>) => void,
                ) => () => void;
              };
            }
          ).joyDesktop;
    if (
      intent === undefined &&
      activeAcp !== null &&
      acpDesktop !== undefined &&
      typeof acpDesktop.invoke === 'function' &&
      Array.isArray(acpDesktop.channels) &&
      acpDesktop.channels.includes('desktop.acp.prompt')
    ) {
      const reqId = `acp-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      const acpScope = coordinator.getVerifiedScope(threadId);
      const acpAdmitted =
        acpScope === undefined
          ? undefined
          : coordinator.beginTurn(acpScope, 'desktop', reqId, { runId: reqId });
      if (acpAdmitted === undefined || !acpAdmitted.ok) {
        const reason = acpAdmitted?.reason ?? 'scope-mismatch';
        setAttachError(
          reason === 'native-writes-blocked'
            ? 'Session save conflicted or is blocked. Use Retry save or Reload session in the banner above before sending.'
            : `Message could not be sent (${reason}).`,
        );
        sessionPersistenceStatusRef.current?.focus();
        return;
      }
      const acpLease = acpAdmitted.lease;
      activeTurnLeaseRef.current = acpLease;
      setDraft('');
      coordinator.noteDraftInput('');
      lastSubmittedPromptRef.current = body;
      if (options?.skipUserMessage !== true) {
        coordinator.append(acpLease, { role: 'user', body });
      }
      const acpLabel = activeAcp.agentName ?? activeAcp.agentId;
      clearTrackedPresenceTimers();
      const acpPresenceBridge = createJoyAgentPresenceBridge({
        projectId: project.id,
        runId: reqId,
        store: agentPresenceStore,
        tracker: liveActivityTrackerRef.current,
      });
      presenceBridgeRef.current = acpPresenceBridge;
      acpPresenceBridge.begin(
        latestSessionRef.current.historyCursorSequence,
        new Date().toISOString(),
        `Running ${acpLabel}`,
      );
      acpPresenceBridge.emitActivity({
        revision: latestSessionRef.current.historyCursorSequence,
        phase: 'planning',
        stepLabel: `Working in ${acpLabel}`,
        operationKind: 'acp.start',
        targetSurface: 'composer',
        canStop: true,
      });
      setAgentRunId(reqId);
      setThinkingThreadId(threadId);
      setActiveAcpThreadId(threadId);
      acpLiveTurnStore.clearPermissionsForThread(threadId);
      const effectiveCatalogProjectId =
        joyAgentRunProjectId ?? acpLease.scope.catalogProjectId ?? project.id;
      const acpProjectKey = buildAcpProjectKey(project.id, effectiveCatalogProjectId);
      acpLiveTurnStore.dismissRetainedDailies(acpProjectKey);

      const startedAtMs = Date.now();
      let collectedText = '';
      let collectedThought = '';
      const collectedTextCodeState: StreamedProseCodeState = createStreamedProseCodeState();
      let lastProseSegmentCodeState: StreamedProseCodeState = createStreamedProseCodeState();
      let currentActiveTool: PublicToolPartItem | undefined;
      const activeToolsInFlight = new Map<string, PublicToolPartItem>();
      let autoToolCallSeq = 0;
      let currentCompletedTools: PublicToolPartItem[] = [];
      let currentSteps: PublicTaskStepItem[] = [];
      let currentTimeline: PublicTurnTimelineSegment[] = [];
      let currentDailies: AcpDailyFrame[] = [];
      let currentScoutedAssets: AcpScoutedAssetChip[] = [];
      let currentExports: AcpExportReceipt[] = [];
      let timelineSeq = 0;
      let syncRafId: number | undefined;
      let syncDirty = false;
      let finalized = false;

      const appendTimelineProse = (chunk: string) => {
        if (chunk.length === 0) return;
        const last = currentTimeline[currentTimeline.length - 1];
        if (last !== undefined && last.kind === 'prose') {
          currentTimeline = [
            ...currentTimeline.slice(0, -1),
            {
              ...last,
              text: appendStreamedProseChunk(last.text, chunk, {
                codeState: lastProseSegmentCodeState,
              }),
            },
          ];
        } else {
          lastProseSegmentCodeState = createStreamedProseCodeState();
          const initialText = appendStreamedProseChunk('', chunk, {
            codeState: lastProseSegmentCodeState,
          });
          currentTimeline = [
            ...currentTimeline.slice(-511),
            { kind: 'prose', id: `prose-${++timelineSeq}`, text: initialText },
          ];
        }
      };

      const upsertTimelineTool = (toolItem: PublicToolPartItem) => {
        const existingIdx = currentTimeline.findIndex(
          (seg) => seg.kind === 'tool' && seg.id === toolItem.id,
        );
        if (existingIdx >= 0) {
          currentTimeline = currentTimeline.map((seg, i) =>
            i === existingIdx ? { kind: 'tool', id: toolItem.id, tool: toolItem } : seg,
          );
        } else {
          currentTimeline = [
            ...currentTimeline.slice(-511),
            { kind: 'tool', id: toolItem.id, tool: toolItem },
          ];
        }
      };

      const buildTurnMeta = (): AcpCompletedTurnMeta | undefined => {
        const thoughtTrimmed = collectedThought.trim();
        if (
          thoughtTrimmed.length === 0 &&
          currentCompletedTools.length === 0 &&
          currentSteps.length < 2 &&
          currentTimeline.length === 0 &&
          currentExports.length === 0
        ) {
          return undefined;
        }
        return {
          ...(thoughtTrimmed.length > 0 ? { reasoning: thoughtTrimmed } : {}),
          ...(currentCompletedTools.length > 0 ? { completedTools: currentCompletedTools } : {}),
          ...(currentSteps.length >= 2 ? { steps: currentSteps } : {}),
          ...(currentTimeline.length > 0 ? { timeline: currentTimeline } : {}),
          ...(currentExports.length > 0 ? { exports: currentExports } : {}),
        };
      };

      const cancelPendingSyncRaf = () => {
        if (syncRafId !== undefined && typeof cancelAnimationFrame === 'function') {
          cancelAnimationFrame(syncRafId);
        }
        syncRafId = undefined;
        syncDirty = false;
      };

      const flushLiveState = () => {
        if (finalized) return;
        syncDirty = false;
        acpLiveTurnStore.setActiveTurn(
          {
            reqId,
            threadId,
            projectId: project.id,
            catalogProjectId: effectiveCatalogProjectId,
            agentLabel: acpLabel,
            text: collectedText,
            thought: collectedThought,
            ...(currentActiveTool !== undefined ? { activeTool: currentActiveTool } : {}),
            completedTools: currentCompletedTools,
            steps: currentSteps,
            ...(currentTimeline.length > 0 ? { timeline: currentTimeline } : {}),
            ...(currentDailies.length > 0 ? { dailies: currentDailies } : {}),
            ...(currentScoutedAssets.length > 0 ? { scoutedAssets: currentScoutedAssets } : {}),
            ...(currentExports.length > 0 ? { exports: currentExports } : {}),
            startedAtMs,
          },
          stopNow,
        );
      };

      // Coalesce high-frequency text/thought deltas to at most one store commit per animation frame
      // while flushing the leading delta immediately for zero first-token latency (`S2-ui`).
      const scheduleLiveState = () => {
        if (finalized) return;
        if (typeof requestAnimationFrame !== 'function') {
          flushLiveState();
          return;
        }
        if (syncRafId === undefined) {
          flushLiveState();
          syncRafId = requestAnimationFrame(() => {
            syncRafId = undefined;
            if (!finalized && syncDirty) {
              flushLiveState();
            }
          });
        } else {
          syncDirty = true;
        }
      };

      const syncLiveState = () => {
        cancelPendingSyncRaf();
        flushLiveState();
      };

      const serializePayload = (val: unknown): string | undefined => {
        if (val === undefined || val === null) return undefined;
        if (typeof val === 'string') return val.trim().length > 0 ? val : undefined;
        try {
          const json = JSON.stringify(val);
          return json && json !== '{}' && json !== '[]' ? json : undefined;
        } catch {
          return String(val);
        }
      };

      const emitActiveToolPresence = (tool: PublicToolPartItem) => {
        const formattedTool = formatToolStep({
          label: tool.label,
          status: 'running',
          argsSummary: tool.argsSummary,
        });
        // BUG-DESKTOP-v123-07: Classify targetSurface strictly from the tool name,
        // never from filenames or words like "render"/".glb" inside Bash/Read args,
        // so the floating activity pill stays docked outside Program Monitor.
        let surface: NonNullable<
          Parameters<JoyAgentPresenceBridge['emitActivity']>[0]['targetSurface']
        > = 'composer';
        let phase: JoyAgentPhase = 'inspecting';
        if (/^joy_edit\b|^joy_undo\b/i.test(tool.label)) {
          surface = 'timeline';
          phase = 'applying';
        } else if (/^joy_project_inspect\b|^joy_targets_discover\b/i.test(tool.label)) {
          surface = 'timeline';
          phase = 'inspecting';
        } else if (/^joy_scene_|^joy_render\b/i.test(tool.label)) {
          surface = 'monitor';
          phase = 'previewing';
        } else if (formattedTool.kind === 'render') {
          phase = 'previewing';
        } else if (formattedTool.kind === 'run' || formattedTool.kind === 'write') {
          phase = 'applying';
        } else if (formattedTool.kind === 'wait' || formattedTool.kind === 'task') {
          phase = 'planning';
        }
        acpPresenceBridge.emitActivity({
          revision: latestSessionRef.current.historyCursorSequence,
          phase,
          stepLabel: formattedTool.fullTitle.slice(0, 72),
          operationKind: `acp.tool.${tool.label.replace(/[^a-zA-Z0-9_.-]/g, '_').slice(0, 32)}`,
          targetSurface: surface,
          autoOpenTarget: false,
          canStop: true,
        });
      };

      const upsertToolRecord = (tc: Record<string, unknown>) => {
        const statusRaw = String(tc['status'] ?? 'in_progress').toLowerCase();
        const rawTitle = typeof tc['title'] === 'string' ? tc['title'].trim() : '';
        const rawCallId = tc['callId'];
        let callId: string;
        if (rawCallId !== undefined && rawCallId !== null && String(rawCallId).trim().length > 0) {
          callId = String(rawCallId);
        } else if (statusRaw === 'completed' || statusRaw === 'failed') {
          const inFlightValues = Array.from(activeToolsInFlight.values());
          const matchedByTitle =
            rawTitle.length > 0
              ? [...inFlightValues].reverse().find((item) => item.label === rawTitle)
              : undefined;
          const fallbackMatch = matchedByTitle ?? inFlightValues.at(-1);
          callId = fallbackMatch?.id ?? `acp-tc-${++autoToolCallSeq}`;
        } else {
          callId = `acp-tc-${++autoToolCallSeq}`;
        }
        const prevActive = activeToolsInFlight.get(callId);
        const title =
          rawTitle.length > 0 && rawTitle.toLowerCase() !== 'tool'
            ? rawTitle
            : (prevActive?.label ?? (rawTitle || 'tool'));
        const incomingArgs = serializePayload(tc['input']);
        const argsSummary = incomingArgs ?? prevActive?.argsSummary;
        const outSummary = serializePayload(tc['output']);
        if (statusRaw === 'completed' || statusRaw === 'failed') {
          activeToolsInFlight.delete(callId);
          currentActiveTool = Array.from(activeToolsInFlight.values()).at(-1);
          const settled: PublicToolPartItem = {
            id: callId,
            label: title,
            status: statusRaw === 'failed' ? 'failed' : 'completed',
            ...(argsSummary !== undefined ? { argsSummary } : {}),
            ...(statusRaw === 'failed'
              ? outSummary !== undefined
                ? { errorDetail: outSummary }
                : {}
              : outSummary !== undefined
                ? { resultSummary: outSummary }
                : {}),
          };
          const idx = currentCompletedTools.findIndex((item) => item.id === callId);
          currentCompletedTools =
            idx >= 0
              ? currentCompletedTools.map((item, i) => (i === idx ? settled : item))
              : [...currentCompletedTools.slice(-255), settled];
          upsertTimelineTool(settled);
          if (currentActiveTool === undefined) {
            acpPresenceBridge.emitActivity({
              revision: latestSessionRef.current.historyCursorSequence,
              phase: 'planning',
              stepLabel: `Working in ${acpLabel}`,
              operationKind: 'acp.working',
              targetSurface: 'composer',
              autoOpenTarget: false,
              canStop: true,
            });
          } else {
            emitActiveToolPresence(currentActiveTool);
          }
        } else {
          const runningItem: PublicToolPartItem = {
            id: callId,
            label: title,
            status: 'running',
            ...(argsSummary !== undefined ? { argsSummary } : {}),
          };
          activeToolsInFlight.delete(callId);
          activeToolsInFlight.set(callId, runningItem);
          currentActiveTool = runningItem;
          upsertTimelineTool(runningItem);
          emitActiveToolPresence(runningItem);
        }
        const extractedChips = extractScoutedAssetChipsFromTool({
          label: title,
          argsSummary,
          resultSummary: outSummary,
        });
        if (extractedChips.length > 0) {
          const nextChips = [...currentScoutedAssets];
          for (const chip of extractedChips) {
            const key = `${chip.department}:${chip.label.toLowerCase()}`;
            const existingIdx = nextChips.findIndex(
              (item) => `${item.department}:${item.label.toLowerCase()}` === key,
            );
            if (existingIdx >= 0) nextChips[existingIdx] = chip;
            else nextChips.push(chip);
          }
          currentScoutedAssets = nextChips.slice(-6);
        }
        syncLiveState();
      };

      const unsubStream =
        typeof acpDesktop.onAgentStreamV1 === 'function'
          ? acpDesktop.onAgentStreamV1((ev) => {
              if (finalized || ev['requestId'] !== reqId) return;
              if (ev['type'] === 'part' && typeof ev['text'] === 'string') {
                if (ev['kind'] === 'text') {
                  const separatedByTool =
                    currentTimeline.length > 0 &&
                    currentTimeline[currentTimeline.length - 1]?.kind === 'tool';
                  collectedText = appendStreamedProseChunk(collectedText, ev['text'], {
                    separatedByTool,
                    codeState: collectedTextCodeState,
                  });
                  appendTimelineProse(ev['text']);
                  scheduleLiveState();
                } else if (ev['kind'] === 'summary') {
                  collectedThought += ev['text'];
                  scheduleLiveState();
                }
              }
            })
          : undefined;

      const unsubUi =
        typeof acpDesktop.onAcpStreamEvent === 'function'
          ? acpDesktop.onAcpStreamEvent((uiEv) => {
              if (finalized) return;
              const matchesReq = uiEv['requestId'] === reqId;
              const matchesConv = uiEv['conversationId'] === threadId;
              if (!matchesReq && !matchesConv) return;
              const kind = String(uiEv['kind'] ?? '');
              if (kind === 'update_plan_steps' && Array.isArray(uiEv['steps'])) {
                currentSteps = (uiEv['steps'] as Array<Record<string, unknown>>)
                  .map((s, idx): PublicTaskStepItem => {
                    const st = String(s['status'] ?? 'pending');
                    return {
                      id: String(s['id'] ?? `acp-step-${idx + 1}`),
                      title: String(s['title'] ?? ''),
                      status:
                        st === 'done' || st === 'in_progress' || st === 'failed' ? st : 'pending',
                    };
                  })
                  .filter((s) => s.title.trim().length > 0);
                syncLiveState();
              } else if (
                (kind === 'tool-call' || kind === 'tool-call-update') &&
                uiEv['toolCall'] !== null &&
                typeof uiEv['toolCall'] === 'object'
              ) {
                upsertToolRecord(uiEv['toolCall'] as Record<string, unknown>);
              } else if (kind === 'permission-request') {
                const permId = String(uiEv['permissionId'] ?? '');
                // Auto Approve mode: immediately allow & resume without pausing the agent.
                if (acpSelectionStore.getSnapshot()?.autoApprove === true && permId.length > 0) {
                  void window.joyDesktop?.invoke?.('desktop.acp.permission', {
                    permissionId: permId,
                    outcome: 'allow_always',
                  });
                  return;
                }
                acpLiveTurnStore.setPendingPermission({
                  permissionId: permId,
                  conversationId: threadId,
                  requestId: reqId,
                  title: String(uiEv['title'] ?? 'Tool permission request'),
                  toolKind: String(uiEv['toolKind'] ?? 'other'),
                  ...(typeof uiEv['toolName'] === 'string' ? { toolName: uiEv['toolName'] } : {}),
                  ...(typeof uiEv['summary'] === 'string' ? { summary: uiEv['summary'] } : {}),
                  ...(typeof uiEv['destructive'] === 'boolean'
                    ? { destructive: uiEv['destructive'] }
                    : {}),
                  ...(uiEv['arguments'] !== undefined ? { arguments: uiEv['arguments'] } : {}),
                });
              } else if (kind === 'permissions-cleared') {
                acpLiveTurnStore.clearPermissionsForThread(threadId);
              } else if (kind === 'protected-file-rejected') {
                upsertToolRecord({
                  callId: `guard-${currentCompletedTools.length + 1}`,
                  title: 'Protected project storage guard',
                  status: 'failed',
                  output: String(uiEv['reason'] ?? 'Direct project storage write blocked.'),
                });
              } else if (kind === 'dailies-frame') {
                const frameId = typeof uiEv['frameId'] === 'string' ? uiEv['frameId'].trim() : '';
                const previewUrl =
                  typeof uiEv['previewUrl'] === 'string' ? uiEv['previewUrl'].trim() : '';
                const displayName =
                  typeof uiEv['displayName'] === 'string' ? uiEv['displayName'].trim() : '';
                const sourceKindRaw = uiEv['sourceKind'];
                const sourceKind =
                  sourceKindRaw === 'library' || sourceKindRaw === 'render'
                    ? sourceKindRaw
                    : 'proof';
                if (frameId.length > 0 && previewUrl.length > 0 && displayName.length > 0) {
                  const frame: AcpDailyFrame = {
                    frameId,
                    revision:
                      typeof uiEv['revision'] === 'number' &&
                      Number.isFinite(uiEv['revision']) &&
                      uiEv['revision'] >= 1
                        ? Math.floor(uiEv['revision'])
                        : 1,
                    previewUrl,
                    displayName,
                    ...(typeof uiEv['folderLabel'] === 'string' &&
                    uiEv['folderLabel'].trim().length > 0
                      ? { folderLabel: uiEv['folderLabel'].trim() }
                      : {}),
                    sourceKind,
                    ...(typeof uiEv['width'] === 'number' &&
                    Number.isFinite(uiEv['width']) &&
                    uiEv['width'] > 0
                      ? { width: Math.floor(uiEv['width']) }
                      : {}),
                    ...(typeof uiEv['height'] === 'number' &&
                    Number.isFinite(uiEv['height']) &&
                    uiEv['height'] > 0
                      ? { height: Math.floor(uiEv['height']) }
                      : {}),
                    capturedAtMs:
                      typeof uiEv['capturedAtMs'] === 'number' &&
                      Number.isFinite(uiEv['capturedAtMs'])
                        ? uiEv['capturedAtMs']
                        : Date.now(),
                  };
                  const existingIdx = currentDailies.findIndex((item) => item.frameId === frameId);
                  currentDailies =
                    existingIdx >= 0
                      ? currentDailies.map((item, i) => (i === existingIdx ? frame : item))
                      : [...currentDailies, frame].slice(-12);
                  acpLiveTurnStore.appendDailyFrame(threadId, reqId, frame);
                }
              } else if (
                kind === 'export-completed' &&
                uiEv['exportReceipt'] !== null &&
                typeof uiEv['exportReceipt'] === 'object'
              ) {
                const raw = uiEv['exportReceipt'] as Record<string, unknown>;
                const exportId = typeof raw['exportId'] === 'string' ? raw['exportId'].trim() : '';
                const rawName = typeof raw['fileName'] === 'string' ? raw['fileName'].trim() : '';
                const safeFileName = rawName.split(/[\\/]/u).pop()?.trim() ?? '';
                const bytes =
                  typeof raw['bytes'] === 'number' &&
                  Number.isFinite(raw['bytes']) &&
                  raw['bytes'] >= 0
                    ? Math.round(raw['bytes'])
                    : -1;
                const durationSec =
                  typeof raw['durationSec'] === 'number' &&
                  Number.isFinite(raw['durationSec']) &&
                  raw['durationSec'] >= 0
                    ? raw['durationSec']
                    : -1;
                const width =
                  typeof raw['width'] === 'number' &&
                  Number.isFinite(raw['width']) &&
                  raw['width'] >= 0
                    ? Math.round(raw['width'])
                    : -1;
                const height =
                  typeof raw['height'] === 'number' &&
                  Number.isFinite(raw['height']) &&
                  raw['height'] >= 0
                    ? Math.round(raw['height'])
                    : -1;
                const fps =
                  typeof raw['fps'] === 'number' && Number.isFinite(raw['fps']) && raw['fps'] >= 0
                    ? raw['fps']
                    : -1;
                if (
                  exportId.length > 0 &&
                  safeFileName.length > 0 &&
                  bytes >= 0 &&
                  durationSec >= 0 &&
                  width >= 0 &&
                  height >= 0 &&
                  fps >= 0
                ) {
                  const receipt: AcpExportReceipt = {
                    exportId: exportId.slice(0, 128),
                    fileName: safeFileName.slice(0, 200),
                    bytes,
                    durationSec,
                    width,
                    height,
                    fps,
                    ...(typeof raw['createdAtMs'] === 'number' &&
                    Number.isSafeInteger(raw['createdAtMs']) &&
                    raw['createdAtMs'] >= 0
                      ? { createdAtMs: raw['createdAtMs'] }
                      : {}),
                  };
                  const existingIdx = currentExports.findIndex(
                    (item) => item.exportId === receipt.exportId,
                  );
                  currentExports =
                    existingIdx >= 0
                      ? currentExports.map((item, i) => (i === existingIdx ? receipt : item))
                      : [...currentExports, receipt].slice(-8);
                  acpLiveTurnStore.appendExportReceipt(threadId, reqId, receipt);
                }
              }
            })
          : undefined;

      const saveTurnMeta = (msgId: string) => {
        const meta = buildTurnMeta();
        if (meta !== undefined) {
          acpLiveTurnStore.saveCompletedTurnMeta(msgId, meta);
        }
      };

      const buildPersistedAcpActivityParts = (
        outcome: 'completed' | 'failed' | 'cancelled',
        meta: ReturnType<typeof buildTurnMeta>,
      ): readonly JoyCodeMessagePart[] | undefined => {
        if (meta === undefined) return undefined;
        const rawTools = meta.completedTools ?? [];
        const compactTools = rawTools.slice(-32).map((tool) => ({
          label: tool.label.replace(/\s+/gu, ' ').trim().slice(0, 160) || 'Tool action',
          status: (tool.status === 'failed' ? 'failed' : 'completed') as 'completed' | 'failed',
        }));
        const compactReasoning =
          meta.reasoning !== undefined && meta.reasoning.trim().length > 0
            ? meta.reasoning.trim().slice(0, 2_000)
            : undefined;
        const compactExports = (meta.exports ?? []).slice(-8).map((exp) => ({
          exportId: exp.exportId.slice(0, 128),
          fileName: (exp.fileName.split(/[\\/]/u).pop()?.trim() || 'export.mp4').slice(0, 200),
          bytes: Math.max(0, Math.round(exp.bytes)),
          durationSec: Math.max(0, exp.durationSec),
          width: Math.max(0, Math.round(exp.width)),
          height: Math.max(0, Math.round(exp.height)),
          fps: Math.max(0, exp.fps),
          ...(exp.createdAtMs !== undefined &&
          Number.isSafeInteger(exp.createdAtMs) &&
          exp.createdAtMs >= 0
            ? { createdAtMs: exp.createdAtMs }
            : {}),
        }));
        if (
          compactTools.length === 0 &&
          compactReasoning === undefined &&
          compactExports.length === 0
        ) {
          return undefined;
        }
        return [
          {
            kind: 'acp-activity',
            version: 1,
            outcome,
            toolCount: Math.min(2000, rawTools.length),
            tools: compactTools,
            ...(compactReasoning !== undefined ? { reasoning: compactReasoning } : {}),
            ...(compactExports.length > 0 ? { exports: compactExports } : {}),
          },
        ];
      };

      const appendCompletedSafely = (
        bodyText: string,
        outcome: 'completed' | 'failed' | 'cancelled',
      ) => {
        const meta = buildTurnMeta();
        const shouldAppend =
          outcome !== 'cancelled' ||
          bodyText.trim().length > 0 ||
          currentCompletedTools.length > 0 ||
          currentTimeline.length > 0 ||
          currentExports.length > 0;
        if (!shouldAppend) return;
        const persistedParts = buildPersistedAcpActivityParts(outcome, meta);
        const safeBody =
          bodyText.length > MAX_COMPOSER_PROMPT_CHARS
            ? `${bodyText.slice(0, MAX_COMPOSER_PROMPT_CHARS - 1)}…`
            : bodyText;
        const messagePayload = {
          role: 'assistant' as const,
          body: safeBody,
          ...(persistedParts !== undefined ? { parts: persistedParts } : {}),
        };

        if (coordinator.isLeaseCurrent(acpLease)) {
          const appended = coordinator.append(acpLease, messagePayload);
          if (appended.ok) {
            if (meta !== undefined)
              acpLiveTurnStore.saveCompletedTurnMeta(appended.messageId, meta);
            coordinator.finish(acpLease, outcome);
            if (activeTurnLeaseRef.current === acpLease) activeTurnLeaseRef.current = undefined;
            return;
          }
        }
        // BUG-DESKTOP-v123-12: If the coordinator was replaced during a live-head reopen(),
        // deliver onto the current host coordinator or buffer for the remounting panel.
        const liveCoord = acpLiveTurnStore.getHostCoordinator(
          project.id,
          effectiveCatalogProjectId,
        );
        if (liveCoord !== undefined) {
          const liveScope = liveCoord.getVerifiedScope(threadId);
          if (liveScope !== undefined) {
            const reAdmitted = liveCoord.beginTurn(liveScope, 'desktop', reqId, { runId: reqId });
            if (reAdmitted.ok) {
              const appended = liveCoord.append(reAdmitted.lease, messagePayload);
              if (appended.ok && meta !== undefined) {
                acpLiveTurnStore.saveCompletedTurnMeta(appended.messageId, meta);
              }
              liveCoord.finish(reAdmitted.lease, outcome);
              if (activeTurnLeaseRef.current === acpLease) activeTurnLeaseRef.current = undefined;
              return;
            }
          }
        }
        acpLiveTurnStore.queueCompletedDelivery({
          reqId,
          threadId,
          projectId: project.id,
          catalogProjectId: effectiveCatalogProjectId,
          body: safeBody,
          outcome,
          ...(persistedParts !== undefined ? { parts: persistedParts } : {}),
          ...(meta !== undefined ? { meta } : {}),
        });
      };

      const cleanupLiveUi = (retainOutcome?: 'completed' | 'cancelled' | 'failed') => {
        cancelPendingSyncRaf();
        unsubStream?.();
        unsubUi?.();
        if (activeAcpRunControlRef.current?.reqId === reqId) {
          activeAcpRunControlRef.current = null;
        }
        setAgentRunId((cur) => (cur === reqId ? undefined : cur));
        if (retainOutcome !== undefined && currentDailies.length > 0) {
          acpLiveTurnStore.retainDailiesForProject({
            projectKey: acpProjectKey,
            projectId: project.id,
            catalogProjectId: effectiveCatalogProjectId,
            dailies: currentDailies,
            outcome: retainOutcome,
            finishedAtMs: Date.now(),
            agentLabel: acpLabel,
          });
        }
        acpLiveTurnStore.clearActiveTurn(threadId, reqId);
        setThinkingThreadId((current) => (current === threadId ? undefined : current));
        setActiveAcpThreadId((current) => (current === threadId ? undefined : current));
      };

      const stopNow = (opts?: { readonly keepPresenceForPause?: boolean }) => {
        if (finalized) return;
        finalized = true;
        if (activeToolsInFlight.size > 0) {
          for (const inFlightTool of activeToolsInFlight.values()) {
            const interruptedTool: PublicToolPartItem = {
              ...inFlightTool,
              status: 'failed',
              errorDetail: 'Interrupted',
            };
            upsertTimelineTool(interruptedTool);
          }
          activeToolsInFlight.clear();
          currentActiveTool = undefined;
        } else if (currentActiveTool !== undefined) {
          const interruptedTool: PublicToolPartItem = {
            ...currentActiveTool,
            status: 'failed',
            errorDetail: 'Interrupted',
          };
          upsertTimelineTool(interruptedTool);
          currentActiveTool = undefined;
        }
        cleanupLiveUi('cancelled');
        if (!opts?.keepPresenceForPause) {
          acpPresenceBridge.emitTerminal({
            status: 'cancelled',
            revision: latestSessionRef.current.historyCursorSequence,
            stepLabel: `Stopped ${acpLabel}`,
          });
          scheduleTrackedHandoff(reqId, 800);
        }
        if (
          collectedText.trim().length > 0 ||
          currentCompletedTools.length > 0 ||
          currentTimeline.length > 0 ||
          currentExports.length > 0
        ) {
          appendCompletedSafely(collectedText.trim(), 'cancelled');
        } else {
          coordinator.finish(acpLease, 'cancelled');
        }
        if (activeTurnLeaseRef.current === acpLease) activeTurnLeaseRef.current = undefined;
      };

      syncLiveState();
      // BUG-DESKTOP-v123-12: Ignore coordinator.dispose() triggered by live-head reopen()
      // so approving joy_edit never cancels or wipes an active Joy Code ACP turn.
      const unregisterAcpCancel = coordinator.registerTurnCancelHandler(acpLease, (reason) => {
        if (/coordinator disposed/i.test(reason)) return;
        stopNow();
      });
      activeAcpRunControlRef.current = { reqId, threadId, stopNow };

      let effectiveAcp = activeAcp;
      if (
        pendingNextRunModel !== undefined &&
        pendingNextRunModel.profileId === `acp:${activeAcp.agentId}`
      ) {
        const nextModelEfforts =
          pendingNextRunModel.reasoningEffort !== undefined
            ? {
                ...(activeAcp.modelEfforts ?? {}),
                [pendingNextRunModel.modelId]: pendingNextRunModel.reasoningEffort,
              }
            : activeAcp.modelEfforts;
        const nextModelName = pendingNextRunModel.displayLabel ?? pendingNextRunModel.modelId;
        effectiveAcp = {
          ...activeAcp,
          modelOptionId: pendingNextRunModel.modelId,
          modelName: nextModelName,
          ...(pendingNextRunModel.reasoningEffort !== undefined
            ? {
                reasoningEffort: pendingNextRunModel.reasoningEffort,
                ...(nextModelEfforts !== undefined ? { modelEfforts: nextModelEfforts } : {}),
              }
            : {}),
        };
        acpSelectionStore.select(effectiveAcp);
        setPendingNextRunModel(undefined);
      }
      const activeModelHasEmbeddedEffort =
        splitEmbeddedEffortLabel(effectiveAcp.modelName ?? effectiveAcp.modelOptionId ?? '')
          .embeddedEffortLabel !== undefined;
      const explicitAcpEffort: AgentReasoningEffort | undefined = activeModelHasEmbeddedEffort
        ? undefined
        : ((effectiveAcp.modelOptionId !== undefined
            ? effectiveAcp.modelEfforts?.[effectiveAcp.modelOptionId]
            : undefined) ?? effectiveAcp.reasoningEffort);

      const acpAutoApproveEnabled = effectiveAcp.autoApprove === true;
      const writePolicyAutoReversible =
        acpAutoApproveEnabled || effectiveAcp.writeApprovalPolicy === 'auto-apply-reversible';
      const acpConfigOverrides: Record<string, string> = {
        ...(effectiveAcp.modelOptionId !== undefined ? { model: effectiveAcp.modelOptionId } : {}),
        ...(explicitAcpEffort !== undefined ? { reasoningEffort: explicitAcpEffort } : {}),
        ...(writePolicyAutoReversible ? { writeApprovalPolicy: 'auto-apply-reversible' } : {}),
      };
      const acpBindingScope = {
        catalogProjectId: acpLease.scope.catalogProjectId,
        timelineProjectId: acpLease.scope.browserProjectId,
        sessionId: acpLease.scope.sessionId,
      };
      lastSyncedAcpAutoApproveRef.current = {
        conversationId: threadId,
        enabled: acpAutoApproveEnabled,
      };
      void acpDesktop
        .invoke('desktop.acp.prompt', {
          requestId: reqId,
          conversationId: threadId,
          agentId: effectiveAcp.agentId,
          promptText: body,
          autoApprove: acpAutoApproveEnabled,
          ...(activePointedRefs.length > 0 ? { pointedRefs: activePointedRefs } : {}),
          ...(Object.keys(acpConfigOverrides).length > 0
            ? { configOverrides: acpConfigOverrides }
            : {}),
          bindingScope: acpBindingScope,
        })
        .then((res) => {
          if (finalized) return;
          finalized = true;
          unregisterAcpCancel();
          const out = res as
            | { readonly accepted?: boolean; readonly stopReason?: string; readonly error?: string }
            | undefined;
          if (out?.stopReason === 'cancelled') {
            cleanupLiveUi('cancelled');
            acpPresenceBridge.emitTerminal({
              status: 'cancelled',
              revision: latestSessionRef.current.historyCursorSequence,
              stepLabel: `Stopped ${acpLabel}`,
            });
            scheduleTrackedHandoff(reqId, 800);
            if (
              collectedText.trim().length > 0 ||
              currentCompletedTools.length > 0 ||
              currentExports.length > 0
            ) {
              appendCompletedSafely(collectedText.trim(), 'cancelled');
            } else {
              coordinator.finish(acpLease, 'cancelled');
              if (activeTurnLeaseRef.current === acpLease) activeTurnLeaseRef.current = undefined;
            }
            return;
          }
          const hasErrorOnly = Boolean(out?.error && collectedText.trim().length === 0);
          cleanupLiveUi(hasErrorOnly ? 'failed' : 'completed');
          acpPresenceBridge.emitTerminal({
            status: hasErrorOnly ? 'failed' : 'completed',
            revision: latestSessionRef.current.historyCursorSequence,
            stepLabel: hasErrorOnly ? `${acpLabel} finished with error` : `${acpLabel} finished`,
          });
          scheduleTrackedHandoff(reqId, 800);
          const reply =
            collectedText.trim().length > 0
              ? collectedText.trim()
              : out?.error
                ? `${activeAcp.agentId} error: ${out.error}`
                : currentCompletedTools.length > 0 || currentExports.length > 0
                  ? formatEmptyAcpReplyFallback(currentCompletedTools.length, currentExports)
                  : `${activeAcp.agentId} completed.`;
          appendCompletedSafely(reply, hasErrorOnly ? 'failed' : 'completed');
          void saveTurnMeta;
        })
        .catch((err: unknown) => {
          if (finalized) return;
          finalized = true;
          unregisterAcpCancel();
          cleanupLiveUi('failed');
          acpPresenceBridge.emitTerminal({
            status: 'failed',
            revision: latestSessionRef.current.historyCursorSequence,
            stepLabel: `${acpLabel} failed`,
          });
          scheduleTrackedHandoff(reqId, 800);
          appendCompletedSafely(
            `${activeAcp.agentId} failed: ${err instanceof Error ? err.message : String(err)}`,
            'failed',
          );
        });
      return;
    }
    // An untested model refuses the request. Refuse before the draft is cleared
    // and before the user bubble is added, so the typed text stays in the box
    // for the user to send again once a model is tested (defect 164).
    if (intent === undefined && joyAgentEngineClient?.getStatus()?.capability === 'untested') {
      appendMessage(threadId, 'assistant', UNTESTED_MODEL_MESSAGE);
      return;
    }
    setDraft('');
    coordinator.noteDraftInput('');
    const submittedUserMessageId =
      options?.skipUserMessage === true ? undefined : appendMessage(threadId, 'user', body);
    if (pending !== undefined) {
      appendMessage(
        threadId,
        'assistant',
        'Review, run, or reject the current plan before starting a new edit.',
      );
      return;
    }
    if (modelView !== undefined) {
      appendMessage(
        threadId,
        'assistant',
        'Review, apply, or reject the current JOY preview before starting a new edit.',
      );
      return;
    }
    if (
      creativeBriefContext !== undefined &&
      creativeBriefContext.snapshotRevisionId !== session.projectRevisionId
    ) {
      appendMessage(
        threadId,
        'assistant',
        'The attached Creative Brief is stale because the project changed. Regenerate it before starting this edit.',
      );
      setCreativeBriefContext(undefined);
      setComposerCapability('creative-brief');
      return;
    }
    if (intent === undefined && joyAgentEngineClient !== undefined) {
      const failedPrompt: JoyCodeRetryRequest = { kind: 'prompt', prompt: body };
      const connectionStatus = joyAgentEngineClient.getStatus();
      const planOnlyGenerationRequest =
        generationAdapter?.enqueue !== undefined && isExplicitGenerationPrompt(body);
      const inferContextWindowTokens = (modelId: string | undefined, isLocal: boolean): number => {
        const statusNow = joyAgentEngineClient.getStatus();
        if (statusNow?.contextLength !== undefined && statusNow.contextLength > 0) {
          return statusNow.contextLength;
        }
        return (
          inferModelContextWindowTokens(modelId, { isLocalEndpoint: isLocal }) ??
          (statusNow?.providerId === 'strata' ? 32_768 : isLocal ? 8_192 : 128_000)
        );
      };
      const buildPlanOnlyConstrainedMenu = (
        allowedKinds: readonly JoyCodeOperationKind[],
      ):
        | { readonly menu: ConstrainedCreativeChoicePrompt; readonly clarification?: undefined }
        | { readonly menu?: undefined; readonly clarification: string } => {
        const rootComp =
          session.timelineProject.compositions[session.timelineProject.rootCompositionId];
        if (rootComp === undefined) {
          return { clarification: 'No active timeline composition is open to trim.' };
        }
        const clips = rootComp.tracks.flatMap((track) =>
          track.clips.map((clip) => ({
            compositionId: rootComp.id,
            trackId: track.id,
            clipId: clip.id,
            startUs: clip.startUs,
            durationUs: clip.durationUs,
          })),
        );
        const exact = buildExactConstrainedTrimMenu({
          prompt: body,
          allowedOperationKinds: allowedKinds,
          clips,
          selectedClipIds,
        });
        return exact.ok ? { menu: exact.menu } : { clarification: exact.clarification };
      };
      const planOnlyRoutePreview =
        connectionStatus?.capability === 'plan-only' && !planOnlyGenerationRequest
          ? routeCreativeSkillRequest({
              prompt: body,
              selectedClipIds,
              hasTimelineClips: Object.values(session.timelineProject.compositions).some((comp) =>
                comp.tracks.some((track) => track.clips.length > 0),
              ),
              has3dScenes: Object.keys(session.visualProject.sceneDocuments ?? {}).length > 0,
              contextWindowTokens: inferContextWindowTokens(connectionStatus.modelId, true),
            })
          : undefined;
      const planOnlyConstrainedResult =
        planOnlyRoutePreview === undefined ||
        planOnlyRoutePreview.taskCategory !== 'direct-edit' ||
        planOnlyRoutePreview.requiresSourceObservation
          ? undefined
          : buildPlanOnlyConstrainedMenu(planOnlyRoutePreview.allowedOperationKinds);
      const planOnlyConstrainedMenu = planOnlyConstrainedResult?.menu;
      const planOnlyConstrainedClarification = planOnlyConstrainedResult?.clarification;
      if (connectionStatus === undefined) {
        // No model is connected. The calm card above the composer already says
        // so, so the chat stays quiet instead of repeating it (OB-13c).
        return;
      }
      if (
        connectionStatus.capability === 'incompatible' ||
        connectionStatus.capability === 'untested' ||
        (connectionStatus.capability === 'plan-only' &&
          !planOnlyGenerationRequest &&
          planOnlyConstrainedMenu === undefined)
      ) {
        let message: string;
        if (connectionStatus.capability === 'incompatible') {
          message =
            'The configured model is incompatible. Test another model in Joy Code Settings.';
        } else if (connectionStatus.capability === 'untested') {
          message = UNTESTED_MODEL_MESSAGE;
        } else {
          message =
            planOnlyConstrainedClarification ??
            'This model supports Creative Brief only. Connect a model with JOY edit tools in Joy Code Settings to run natural-language edits.';
        }
        appendMessage(threadId, 'assistant', message);
        return;
      }
      const entityReferenceSource = {
        timeline: session.timelineProject,
        visual: session.visualProject,
      };
      const mentionResolution = parseAndResolveJoyAgentPromptMentions(
        body,
        entityReferenceSource,
        attachedAssets,
      );
      if (mentionResolution.ambiguous.length > 0 || mentionResolution.unresolved.length > 0) {
        const lines: string[] = [];
        for (const item of mentionResolution.ambiguous) {
          const choices = item.candidates
            .map((candidate) => `${candidate.label} (${candidate.disambiguator})`)
            .join(', ');
          lines.push(`Multiple ${item.kind}s match ${item.rawToken}: ${choices}.`);
        }
        for (const item of mentionResolution.unresolved) {
          lines.push(`Could not find ${item.kind} ${item.rawToken} in the current project.`);
        }
        appendMessage(threadId, 'assistant', lines.join(' '));
        return;
      }
      const mentionedClipIds = mentionResolution.mentions
        .filter((mention) => mention.kind === 'clip')
        .map((mention) => mention.id);
      const effectiveSelectedClipIds = [...new Set([...selectedClipIds, ...mentionedClipIds])];
      const storedEntityReferences = conversation.recentEntityReferences ?? [];
      // A generic request can naturally contain “it” (for example, “start an
      // edit, then stop it”). Treat pronouns as a constrained follow-up only
      // when this project has an actual durable entity reference to resolve.
      const isReferenceFollowUp =
        storedEntityReferences.length > 0 && isJoyAgentConversationReferenceFollowUp(body);
      const referenceCandidates = CONVERSATION_TITLE_WORD.test(body)
        ? storedEntityReferences.filter((reference) => reference.entityKind === 'visual-text')
        : storedEntityReferences;
      let selectedEntityReference: JoyAgentConversationEntityReference | undefined;
      if (isReferenceFollowUp) {
        if (referenceCandidates.length !== 1) {
          appendMessage(threadId, 'assistant', CONVERSATION_REFERENCE_AMBIGUOUS_MESSAGE);
          return;
        }
        const resolved = resolveJoyAgentConversationEntityReference(
          referenceCandidates[0],
          entityReferenceSource,
        );
        if (resolved.kind === 'clarification') {
          appendMessage(threadId, 'assistant', resolved.clarification.message);
          return;
        }
        selectedEntityReference = resolved.reference;
      }
      // The reference is re-resolved at the last possible host boundary. A
      // deleted or cross-project record is never passed to the model, and a
      // pronoun-style follow-up above must name exactly one surviving target.
      const currentEntityReferences = storedEntityReferences.flatMap((reference) => {
        const resolved = resolveJoyAgentConversationEntityReference(
          reference,
          entityReferenceSource,
        );
        return resolved.kind === 'resolved' ? [resolved.reference] : [];
      });
      const contextualEntityReferences =
        selectedEntityReference === undefined ? currentEntityReferences : [selectedEntityReference];
      const runId = makeJoyCodeId('run');
      const taskKind = inferJoyAgentTaskKind(body);
      // A prepared preview intentionally keeps its host RPC queue alive until
      // the owner approves or rejects it. A new prompt supersedes that
      // authority, so close the prior queue before changing the active token.
      const supersededRunId = activeModelRunIdRef.current;
      if (supersededRunId !== undefined) {
        if (
          activeTurnLeaseRef.current?.runId === supersededRunId &&
          activeTurnLeaseRef.current.origin === 'desktop'
        ) {
          coordinator.cancel(activeTurnLeaseRef.current, {
            origin: 'desktop',
            reason: 'Superseded by a new JOY request.',
          });
          activeTurnLeaseRef.current = undefined;
        }
        cancelRunLifecycle(supersededRunId, 'Superseded by a new JOY request.');
        void joyAgentEngineClient.cancel(supersededRunId);
      }
      const turnScope = coordinator.getVerifiedScope(threadId);
      const turnAdmitted =
        turnScope === undefined
          ? undefined
          : coordinator.beginTurn(turnScope, 'desktop', runId, { runId });
      if (turnAdmitted === undefined || !turnAdmitted.ok) return;
      const turnLease = turnAdmitted.lease;
      activeTurnLeaseRef.current = turnLease;
      discardObservationReview();
      discardPreparedModelChange();
      activeModelRunIdRef.current = runId;
      activeRevocationGuardRef.current = new AgentRunRevocationGuard({
        runId,
        policy: latestSettingsRef.current,
        context: latestAgentContextRef.current,
      });
      const activeTransferGuard = new TransferControlGuard({
        runId,
        projectId: latestProjectIdRef.current,
        allowRemoteTransfer: latestSettingsRef.current.privacyMode !== 'local-only',
        neverSendFramesToRemoteModel:
          latestSettingsRef.current.qualityCheck.neverSendFramesToRemoteModel,
      });
      activeTransferGuardRef.current = activeTransferGuard;
      setAgentRunId(runId);
      proposalTargetsRef.current.delete(runId);
      agentPreviewStore?.clear();
      clearTrackedPresenceTimers();
      const presenceBridge = createJoyAgentPresenceBridge({
        projectId: project.id,
        runId,
        store: agentPresenceStore,
        tracker: liveActivityTrackerRef.current,
      });
      presenceBridgeRef.current = presenceBridge;
      presenceBridge.begin(
        session.historyCursorSequence,
        new Date().toISOString(),
        'Connecting to Joy Code',
      );
      setThinkingThreadId(threadId);
      setAgentPhase('connecting');
      void (async () => {
        let revokeStagedChange = (): void => {};
        let lifecycleRun: JoyAgentRunIterator['run'] | undefined;
        let activeObservationRun: JoyAgentRunIterator['run'] | undefined;
        let activeComposerHostLease: JoyAgentComposerHostLease | undefined;
        let runDispatched = false;
        let runOutcome: 'succeeded' | 'failed' | 'cancelled' = 'succeeded';
        let publicRun: ReturnType<typeof createJoyCodePublicRun> | undefined;
        let cancelByokStreamRaf: (() => void) | undefined;
        setLastRunPublicUsage(undefined);
        setLastPolicyErrorCode(undefined);
        setLastCancelAck(undefined);
        const routeInfo = resolveActiveUsageRouteInfo({
          status: connectionStatus,
          storage,
          activeConnectionRoute,
        });
        modelRunUsage.current = { runId, routeKind: routeInfo.routeKind };
        try {
          const baseRevision = session.projectRevisionId;
          const activeProjectSession = coordinator.getSnapshot().activeSession;
          const contextInput: JoyAgentContextSnapshotInput = buildJoyAgentContextInput({
            session,
            selectedClipIds: effectiveSelectedClipIds,
            playheadUs,
            joyCodeSession: {
              projectId: sessionContractRef.current.projectId,
              session: activeProjectSession,
              currentPrompt: body,
              ...(submittedUserMessageId === undefined
                ? {}
                : { excludeMessageIds: [submittedUserMessageId] }),
            },
            recentEntityReferences: contextualEntityReferences,
            ...(selectedEntityReference === undefined ? {} : { selectedEntityReference }),
            ...(creativeBriefContext === undefined ? {} : { creativeBrief: creativeBriefContext }),
          });
          const mode =
            taskKind === 'creative-brief' ||
            joyAgentEngineClient.getStatus()?.capability === 'plan-only'
              ? ('plan-only' as const)
              : ('tool-loop' as const);
          const structured = mode === 'tool-loop' && taskKind !== 'creative-brief';
          const capturedModelId = joyAgentEngineClient.getStatus()?.modelId;
          const capturedPolicyDigest = digestJoyAgentPolicy(latestSettingsRef.current);
          const inferredContextWindowTokens = inferContextWindowTokens(
            capturedModelId,
            routeInfo.isLocalEndpoint,
          );
          if (skillLifecycleSessionIdRef.current !== sessionIdentityRef.current) {
            skillLifecycleCacheRef.current = new CreativeSkillLifecycleCache();
            skillLifecycleSessionIdRef.current = sessionIdentityRef.current;
            skillLifecycleLastPhaseRef.current = undefined;
          }
          const preRoutedSkill =
            taskKind !== 'workflow' && taskKind !== 'creative-brief'
              ? routeCreativeSkillRequest({
                  prompt: body,
                  selectedClipIds: effectiveSelectedClipIds,
                  hasTimelineClips: (contextInput.clips?.length ?? 0) > 0,
                  has3dScenes: (contextInput.scenes?.length ?? 0) > 0,
                  contextWindowTokens: inferredContextWindowTokens,
                })
              : undefined;
          const preRoutedReadOnly =
            preRoutedSkill !== undefined &&
            (preRoutedSkill.isReadOnlyBrief ||
              preRoutedSkill.taskCategory === 'conversation' ||
              preRoutedSkill.allowedOperationKinds.length === 0);
          let observationBridge: JoyAgentObservationHostBridge | undefined;
          // Free-form edits stay on the ordinary proposal path unless the
          // request is explicitly about source media. Read-only briefs/inspects
          // and ordinary direct trims stay lightweight without observation tools,
          // while explicit source observation combined with a trim enables
          // bounded source observation with `timeline.trimClip` scope intact.
          const directObservationRequired =
            !preRoutedReadOnly &&
            (preRoutedSkill?.requiresSourceObservation === true ||
              ((taskKind === 'asset-edit' || taskKind === 'media-job') &&
                preRoutedSkill?.taskCategory !== 'direct-edit'));
          if (
            structured &&
            directObservationRequired &&
            capturedModelId !== undefined &&
            capturedModelId.trim().length > 0 &&
            observationAdapterFactory !== undefined
          ) {
            try {
              observationBridge = observationAdapterFactory.create({
                projectId: contextInput.projectId,
                revision: baseRevision,
                currentAuthority: () => {
                  const liveSession = latestSessionRef.current;
                  const liveRun = runController.getSnapshot().run;
                  const lifecycleMatches =
                    activeObservationRun !== undefined &&
                    activeComposerHostLease !== undefined &&
                    isJoyAgentComposerHostLeaseCurrent(activeComposerHostLease) &&
                    liveRun !== undefined &&
                    liveRun.scope.projectId === contextInput.projectId &&
                    liveRun.scope.runId === activeObservationRun.runId &&
                    liveRun.scope.epoch === activeObservationRun.epoch &&
                    !isTerminalJoyAgentRunState(liveRun.state);
                  const retainedReview = observationReviewLeaseRef.current;
                  const retainedReviewMatches =
                    retainedReview !== undefined &&
                    retainedReview.expiresAtMs > Date.now() &&
                    retainedReview.candidate.authority.projectId === contextInput.projectId &&
                    retainedReview.candidate.authority.revision === baseRevision &&
                    retainedReview.candidate.authority.modelId === capturedModelId &&
                    retainedReview.candidate.authority.promptPolicyDigest ===
                      capturedPolicyDigest &&
                    liveSession.visualProject.id === contextInput.projectId &&
                    liveSession.projectRevisionId === baseRevision &&
                    (joyAgentEngineClient.getStatus()?.modelId ?? '') === capturedModelId &&
                    digestJoyAgentPolicy(latestSettingsRef.current) === capturedPolicyDigest;
                  if (retainedReviewMatches) return retainedReview.candidate.authority;
                  const observedRun = lifecycleMatches ? activeObservationRun : undefined;
                  return resolveJoyAgentObservationAuthority(
                    {
                      projectId: contextInput.projectId,
                      revision: baseRevision,
                      modelId: capturedModelId,
                      promptPolicyDigest: capturedPolicyDigest,
                    },
                    {
                      projectId: liveSession.visualProject.id,
                      revision: liveSession.projectRevisionId,
                      modelId: joyAgentEngineClient.getStatus()?.modelId ?? '',
                      promptPolicyDigest: digestJoyAgentPolicy(latestSettingsRef.current),
                      run: observedRun,
                      terminal: observedRun === undefined || activeModelRunIdRef.current !== runId,
                    },
                  );
                },
              });
            } catch {
              // Observation is an optional, locally bounded enhancement. A
              // browser that cannot construct its isolated decoder keeps the
              // safe legacy catalog instead of falling back to a URL/path.
              observationBridge = undefined;
            }
          }
          // Only a run that asked for a quality check gets the QC tools. The
          // adapter keeps every gate (image probe, privacy, consent, frame cap);
          // frames are loaded on demand so ordinary edits never pull in the sampler.
          qcAdapterRef.current?.dispose();
          qcAdapterRef.current = undefined;
          let qcAdapter: QcHostAdapter | undefined;
          if (structured && isQcCheckRequest(body)) {
            const desktopBridge = typeof window !== 'undefined' ? window.joyDesktop : undefined;
            const qcAdapterInput = {
              runId,
              projectId: contextInput.projectId,
              revision: baseRevision,
              modelId: capturedModelId ?? '',
              promptPolicyDigest: capturedPolicyDigest,
              getTimeline: () => latestSessionRef.current.timelineProject,
              isCachedImageSupported: qcImageSupported,
              isPrivacyModeAllowed: qcPrivacyAllowed,
              requestConsent: requestQcFrameConsent,
              ...(desktopBridge === undefined
                ? {}
                : {
                    checkAsset: (assetId: string, qcSignal: AbortSignal) =>
                      runDesktopMediaQc(desktopBridge, {
                        refId: assetId,
                        signal: qcSignal,
                        pollMs: 100,
                      }),
                  }),
              getMasterGain: () => {
                const audio = audioStateFromProject(latestSessionRef.current.visualProject);
                const master = audio.buses.find((bus) => bus.id === 'master') ?? audio.buses[0];
                return master?.gain ?? 1;
              },
              transport: createQcPrivateFrameTransport({
                engineClient: joyAgentEngineClient,
                currentAuthority: () => {
                  if (
                    activeObservationRun === undefined ||
                    activeObservationRun.runId !== runId ||
                    capturedModelId === undefined
                  )
                    return undefined;
                  return {
                    projectId: contextInput.projectId,
                    revision: latestSessionRef.current.projectRevisionId,
                    run: activeObservationRun,
                    modelId: capturedModelId,
                    promptPolicyDigest: capturedPolicyDigest,
                  };
                },
              }),
              onReport: onQcReport,
              sharedState: createQcHostAdapterSharedState(),
            };
            // This adapter belongs to the active model run, so approved QC repairs may advance
            // the project revision without invalidating later tool calls in that same run.
            // Both adapters share the composition ports so cached text boxes from the first check
            // feed the repair planner when `initialFindings` are reused; checks queue sequentially.
            const qcCompositionPorts = createQcCompositionPorts();
            qcAdapter = createEditorQcAdapter({
              ...qcAdapterInput,
              ...qcCompositionPorts,
              getRevision: () => latestSessionRef.current.projectRevisionId,
              isCurrent: () =>
                activeModelRunIdRef.current === runId &&
                latestSessionRef.current.visualProject.id === contextInput.projectId,
            });
            // The repair loop commits its own approved plans, so its re-checks follow the live revision.
            // It has its own adapter: the QC tools above never see this relaxed identity.
            // The timeline check only ever runs through this adapter (the repair loop's check), so it is the one
            // that needs the frame capture; each check releases its own capture.
            const repairQcAdapter = createEditorQcAdapter({
              ...qcAdapterInput,
              ...qcCompositionPorts,
              getRevision: () => latestSessionRef.current.projectRevisionId,
              isCurrent: () =>
                activeModelRunIdRef.current === runId &&
                latestSessionRef.current.visualProject.id === contextInput.projectId,
            });
            const toolAdapter = qcAdapter;
            qcAdapter = {
              ...toolAdapter,
              dispose() {
                toolAdapter.dispose();
                repairQcAdapter.dispose();
              },
            };
            const repairHost = createQcRepairHost({
              session,
              checks: [timelineQcCheckPort(repairQcAdapter)],
              getAudio: () => audioStateFromProject(latestSessionRef.current.visualProject),
              onAudioApplied: (audio) => onQcAudioApplied?.(audio),
              textBoxes: qcCompositionPorts.getTextBoxes,
              maxRounds: latestSettingsRef.current.qualityCheck.fixRounds,
              onApplied: () => {
                // Keep sessionScopeRef aligned with this run's own approved repair commit so
                // the project-transition guard does not abort the re-check and final reply.
                sessionScopeRef.current = {
                  ...sessionScopeRef.current,
                  revision: latestSessionRef.current.projectRevisionId,
                };
                onProjectRevision?.();
              },
              approve: (plan, round, signal) =>
                new Promise<boolean>((resolve) => {
                  let settled = false;
                  const settle = (approved: boolean): void => {
                    if (settled) return;
                    settled = true;
                    signal.removeEventListener('abort', onAbort);
                    if (qcApprovalWaiterRef.current === settle)
                      qcApprovalWaiterRef.current = undefined;
                    resolve(approved);
                  };
                  const onAbort = (): void => {
                    setPending((current) =>
                      current?.qcRepair?.resolve === settle ? undefined : current,
                    );
                    settle(false);
                  };
                  if (signal.aborted) {
                    settle(false);
                    return;
                  }
                  qcApprovalWaiterRef.current = settle;
                  signal.addEventListener('abort', onAbort, { once: true });

                  const decisions = approvalEngine.evaluatePlan(
                    plan.agentPlan,
                    agentContext,
                    (toolName) => registry.tools.get(toolName)?.scope,
                  );
                  const selected =
                    decisions.find((decision) => decision.decision === 'blocked') ??
                    decisions.find((decision) => decision.decision === 'requires-manual') ??
                    decisions[0];
                  if (selected === undefined) {
                    settle(false);
                    return;
                  }
                  const approval: ApprovalDecision =
                    selected.decision === 'blocked'
                      ? selected
                      : { ...selected, decision: 'requires-manual' };
                  const repairCount = plan.edits.length;
                  const notRepairableCount = plan.notRepairable.length;
                  const dryRun: DryRunResult = {
                    planId: plan.agentPlan.planId,
                    success: true,
                    stepResults: plan.agentPlan.steps.map((step) => ({
                      stepId: step.id,
                      success: true,
                      preconditionsMet: true,
                      warnings: [],
                    })),
                    aggregateDiff: {
                      clipsCreated: 0,
                      clipsModified: plan.edits.filter((edit) => edit.kind === 'cut').length,
                      clipsDeleted: 0,
                      tracksAffected: [
                        ...new Set(
                          plan.edits.flatMap((edit) => (edit.kind === 'cut' ? [edit.trackId] : [])),
                        ),
                      ],
                      timeRangesAffected: plan.changedRanges,
                      effectsAdded: 0,
                      captionsAdded: 0,
                      jobsRequired: 0,
                      summary: `${repairCount} repair${repairCount === 1 ? '' : 's'} proposed; ${notRepairableCount} finding${notRepairableCount === 1 ? '' : 's'} cannot be repaired automatically.`,
                    },
                    warnings: [],
                    errors: [],
                    privacyImpacts: [],
                  };
                  auditRef.current.record({
                    planId: plan.agentPlan.planId,
                    action: 'plan-created',
                    userId: 'local-owner',
                  });
                  auditRef.current.record({
                    planId: plan.agentPlan.planId,
                    action: 'dry-run-completed',
                    userId: 'local-owner',
                    metadata: {
                      summary: dryRun.aggregateDiff.summary,
                      decision: approval.decision,
                    },
                  });
                  appendMessage(
                    threadId,
                    'assistant',
                    'The quality check has a repair plan ready. Review it below.',
                  );
                  updateThreadStatus(threadId, 'planning');
                  setPending({
                    runId,
                    threadId,
                    plan: plan.agentPlan,
                    baseRevision: latestSessionRef.current.projectRevisionId,
                    baseProject: latestSessionRef.current.timelineProject,
                    dryRun,
                    approval,
                    qcRepair: { round, notRepairable: plan.notRepairable, resolve: settle },
                  });
                  if (signal.aborted) onAbort();
                }),
            });
            if (!preRoutedReadOnly) {
              qcAdapter.runRepair = async ({ signal }) => {
                const priorReport = toolAdapter.storedReport('latest');
                const initialFindings =
                  priorReport === undefined ? undefined : findingsFromQcReport(priorReport);
                const result = await repairHost.run(signal, initialFindings);
                if (result.stop === 'check-failed')
                  return {
                    ok: false,
                    code: 'JOY_AGENT_QC_REPAIR_CHECK_FAILED',
                    message: result.message ?? 'No quality check could run in this JOY session.',
                  };
                return {
                  ok: true,
                  stop: result.stop,
                  rounds: result.rounds.map((round) => ({
                    round: round.round,
                    approved: round.approved,
                    applied: round.applied,
                    repairCount: round.plan.edits.length,
                    notRepairable: round.plan.notRepairable.map(({ type, reason }) => ({
                      type,
                      reason,
                    })),
                  })),
                  ...(result.proposedPlan === undefined
                    ? {}
                    : {
                        proposedPlan: {
                          repairCount: result.proposedPlan.edits.length,
                          edits: result.proposedPlan.agentPlan.steps.map(
                            (step) => step.description,
                          ),
                          notRepairable: result.proposedPlan.notRepairable.map(
                            ({ type, reason }) => ({ type, reason }),
                          ),
                        },
                      }),
                  remainingFindings: result.remainingFindings.map(({ type, startUs, endUs }) => ({
                    type,
                    startUs,
                    endUs,
                  })),
                  ...(result.message === undefined ? {} : { message: result.message }),
                };
              };
            }
            qcAdapterRef.current = qcAdapter;
          }
          let stagedChangeSetId: string | undefined;
          revokeStagedChange = (): void => {
            if (stagedChangeSetId === undefined) return;
            const staged = preparedChanges.getView(stagedChangeSetId);
            preparedChanges.revoke(stagedChangeSetId);
            if (staged !== undefined) {
              agentPreviewStore?.clear(staged.planId);
              proposalTargetsRef.current.delete(staged.planId);
            }
            if (modelChangeSetIdRef.current === stagedChangeSetId)
              setPreparedModelChange(undefined);
            stagedChangeSetId = undefined;
          };
          const terminalizeConnectionReset = (): void => {
            // This callback is fired by the main-thread client when it tears
            // down a run before the Worker can deliver a terminal event (for
            // example after Clear connection or provider reconfiguration).
            // Keep it scoped to this exact run so an old Worker cannot erase
            // a newer preview or lifecycle record.
            revokeStagedChange();
            revokeActiveComposerHostLease(runId);
            if (activeModelRunIdRef.current !== runId) return;
            publicRun?.finish('cancelled', new Date().toISOString());

            const current = runController.getSnapshot().run;
            const receiptExists = current?.artifacts.some(
              (artifact) => artifact.kind === 'execution-receipt',
            );
            const display = receiptExists
              ? 'JOY’s connection changed while verification was pending. Reconnect before continuing.'
              : 'JOY run was cancelled because its model connection changed. No staged edit was applied.';
            if (
              current !== undefined &&
              current.scope.runId === runId &&
              !isTerminalJoyAgentRunState(current.state)
            ) {
              if (receiptExists) runController.interrupt(new Date().toISOString(), display);
              else cancelRunLifecycle(runId, display);
            }

            deferredPreviewApprovalRef.current = undefined;
            discardPreparedModelChange(runId);
            clearAgentPreviewForSourceRun(runId);
            proposalTargetsRef.current.delete(runId);
            activeModelRunIdRef.current = undefined;
            presenceBridge.emitTerminal({
              status: receiptExists ? 'failed' : 'cancelled',
              revision: latestSessionRef.current.historyCursorSequence,
              stepLabel: receiptExists
                ? 'Connection changed while verifying'
                : 'Run cancelled on connection change',
            });
            window.setTimeout(() => agentPresenceStore?.completeHandoff(runId), 800);
            setAgentPhase(receiptExists ? 'failed' : 'cancelled');
            appendMessage(threadId, 'assistant', display);
          };
          const generationRpcAdapter =
            generationAdapter?.enqueue === undefined
              ? undefined
              : {
                  ...generationAdapter,
                  enqueue: (
                    request: JoyAgentGenerateMediaRequest,
                    rpcContext: HostRpcHandlerContext,
                  ) => {
                    const requestId = generationAdapter.enqueue!(request, rpcContext);
                    pendingGenerationRequestsRef.current.set(requestId, {
                      requestId,
                      request,
                      context: rpcContext,
                      projectId: generationProjectRef.current,
                      sessionId: sessionIdentityRef.current,
                      scopeEpoch: sessionScopeEpochRef.current,
                      conversationId: conversationRef.current.id,
                    });
                    return requestId;
                  },
                };
          const stockAssets = new Map<string, VerifiedStockAsset>();
          const stockAdapter = createStockAdapter?.(stockAssets);
          // Unify composer skill routing across ALL eligible task kinds (including
          // read-only QC inspection!) so explicit read-only intent survives the
          // final tool list, host RPC methods, and worker staging identically.
          const skillRoute = preRoutedSkill;
          const resolvedActiveSkillBody = skillRoute?.activeSkillBodyText;
          const isReadOnlyRouted =
            skillRoute !== undefined &&
            (skillRoute.isReadOnlyBrief ||
              skillRoute.taskCategory === 'conversation' ||
              skillRoute.allowedOperationKinds.length === 0);
          const wantsStockWorkflow =
            stockAdapter !== undefined &&
            !isReadOnlyRouted &&
            skillRoute?.taskCategory !== 'direct-edit' &&
            /\b(?:stock|pexels|pixabay|unsplash|coverr|(?:find|search|add|import|fetch|insert)\s+(?:a\s+|some\s+)?(?:stock|b-?roll|footage|photo|image|video))\b/iu.test(
              body,
            );
          const scopedOperationKinds =
            skillRoute === undefined
              ? undefined
              : isReadOnlyRouted
                ? ([] as const)
                : wantsStockWorkflow &&
                    !skillRoute.allowedOperationKinds.includes('timeline.insertExistingAsset')
                  ? ([...skillRoute.allowedOperationKinds, 'timeline.insertExistingAsset'] as const)
                  : skillRoute.allowedOperationKinds;
          const allowStockTools =
            stockAdapter !== undefined &&
            !isReadOnlyRouted &&
            (skillRoute === undefined ||
              wantsStockWorkflow ||
              (skillRoute.taskCategory !== 'direct-edit' &&
                skillRoute.allowedOperationKinds.includes('timeline.insertExistingAsset')));
          const allowGenerationTools =
            generationRpcAdapter !== undefined &&
            !isReadOnlyRouted &&
            (skillRoute === undefined ||
              (skillRoute.taskCategory !== 'direct-edit' &&
                skillRoute.allowedOperationKinds.includes('timeline.insertExistingAsset')));
          if (skillRoute !== undefined) {
            const currentSkillPhase: CreativeWorkflowPhase =
              skillRoute.isReadOnlyBrief || skillRoute.taskCategory === 'creative-brief'
                ? 'plan'
                : skillRoute.taskCategory === 'typography' ||
                    skillRoute.taskCategory === 'motion' ||
                    skillRoute.taskCategory === 'sound'
                  ? 'polish'
                  : 'edit';
            if (
              skillRoute.taskCategory === 'conversation' ||
              skillRoute.taskCategory === 'direct-edit'
            ) {
              skillLifecycleCacheRef.current.evictAllSkillBodies();
              skillLifecycleLastPhaseRef.current = undefined;
            } else {
              if (
                skillLifecycleLastPhaseRef.current !== undefined &&
                skillLifecycleLastPhaseRef.current !== currentSkillPhase
              ) {
                skillLifecycleCacheRef.current.evictCompletedPhase(
                  skillLifecycleLastPhaseRef.current,
                  skillRoute.activeSkillIds,
                );
              }
              for (const skillId of skillRoute.activeSkillIds) {
                skillLifecycleCacheRef.current.loadBody(
                  skillId,
                  skillRoute.budgetTier,
                  currentSkillPhase,
                );
              }
              skillLifecycleLastPhaseRef.current = currentSkillPhase;
            }
          }
          const proposalStagingHandler = createJoyAgentProposalStagingHandler({
            runId,
            baseRevision,
            contextProjectId: contextInput.projectId,
            capturedSession: session,
            latestSessionRef,
            hasHostAuthority: (rpcRun) =>
              activeComposerHostLease !== undefined &&
              activeComposerHostLease.run.runId === rpcRun.runId &&
              activeComposerHostLease.run.epoch === rpcRun.epoch &&
              isJoyAgentComposerHostLeaseCurrent(activeComposerHostLease),
            isRunCurrent: () => activeModelRunIdRef.current === runId,
            selectedEntityReference,
            ...(scopedOperationKinds === undefined
              ? {}
              : { allowedOperationKinds: scopedOperationKinds }),
            preparedChanges,
            currentPreparedAuthority,
            agentPreviewStore,
            proposalTargetsRef,
            stockAssets,
            onStaged: (changeSetId) => {
              stagedChangeSetId = changeSetId;
            },
          });
          const rawHostMethods = createJoyAgentHostRpcMethodsForSnapshot(
            contextInput,
            proposalStagingHandler,
            observationBridge?.tools,
            observationBridge === undefined
              ? undefined
              : async (result) => {
                  await registerObservationReviewCandidate(
                    undefined,
                    observationBridge!,
                    result.observationId,
                  );
                },
            async () => {
              const catalog = await getDesktopAssetLibraryCatalog();
              return catalog.assets.map((asset) => asset as JoyAgentLibraryEntry);
            },
            qcAdapter,
            generationRpcAdapter,
            stockAdapter,
            (steps) => {
              if (activeModelRunIdRef.current !== runId) return;
              setLivePlanSteps(steps);
            },
            localVisualAdapter,
            hasDesktopAssetLibraryQueryBridge()
              ? async (queryInput) => {
                  const queried = await queryDesktopAssetLibrary({
                    ...(queryInput.query === undefined ? {} : { query: queryInput.query }),
                    cursor: queryInput.cursor,
                    pageSize: queryInput.pageSize,
                    mode: 'agent',
                  });
                  return {
                    items: queried.items.map((asset) => asset as JoyAgentLibraryEntry),
                    ...(queried.nextCursor === undefined ? {} : { nextCursor: queried.nextCursor }),
                  };
                }
              : undefined,
          );
          const allowLocalVisualTools = localVisualAdapter !== undefined && !isReadOnlyRouted;
          const host =
            !structured &&
            generationRpcAdapter === undefined &&
            stockAdapter === undefined &&
            localVisualAdapter === undefined
              ? undefined
              : {
                  methods: instrumentJoyAgentHostRpcMethods(rawHostMethods, {
                    bridge: presenceBridge,
                    getRevision: () => latestSessionRef.current.historyCursorSequence,
                    isRunCurrent: () => activeModelRunIdRef.current === runId,
                    onToolSettled: (entry) => {
                      if (entry.methodName === 'update_plan_steps') return;
                      setLiveToolParts((prev) => [
                        ...prev.slice(-31),
                        {
                          id: `rpc-${entry.methodName}-${prev.length + 1}`,
                          label: entry.label,
                          status: entry.status,
                          ...(entry.argsSummary === undefined
                            ? {}
                            : { argsSummary: entry.argsSummary }),
                          ...(entry.resultSummary === undefined
                            ? {}
                            : { resultSummary: entry.resultSummary }),
                          ...(entry.errorDetail === undefined
                            ? {}
                            : { errorDetail: entry.errorDetail }),
                        },
                      ]);
                    },
                  }),
                  ...(structured
                    ? {
                        allowedToolNames: [
                          ...(observationBridge === undefined
                            ? LEGACY_JOY_AGENT_TOOL_NAMES
                            : OBSERVATION_JOY_AGENT_TOOL_NAMES
                          ).filter(
                            (name) =>
                              name !== 'validate_proposal' ||
                              scopedOperationKinds === undefined ||
                              scopedOperationKinds.length > 0,
                          ),
                          ...(qcAdapter === undefined
                            ? []
                            : isReadOnlyRouted
                              ? QC_HOST_TOOL_NAMES.filter((name) => name !== 'qc_repair_run')
                              : QC_HOST_TOOL_NAMES),
                          ...(!allowGenerationTools
                            ? []
                            : (['generate_media', 'attach_generated_media'] as const)),
                          ...(!allowLocalVisualTools
                            ? []
                            : ([
                                'local_visual_models',
                                'local_visual_generate',
                                'local_visual_status',
                              ] as const)),
                          ...(!allowStockTools ? [] : (['stock_search', 'stock_import'] as const)),
                        ],
                        ...(scopedOperationKinds === undefined
                          ? {}
                          : { allowedOperationKinds: scopedOperationKinds }),
                      }
                    : {}),
                  onCancelled: () => {
                    revokeStagedChange();
                    qcAdapter?.dispose();
                  },
                };
          if (qcAdapter !== undefined) {
            // Start Layer 1 immediately so FFmpeg/composition sampling runs in parallel with the model's first turn.
            void qcAdapter.runTimelineCheck(new AbortController().signal).catch(() => undefined);
          }
          const contextSnapshot = structured
            ? undefined
            : createJoyAgentContextSnapshot(contextInput);
          const egressCheck = activeTransferGuard.authorizeAndRecordTransfer({
            runId,
            host: routeInfo.host,
            modality: 'text',
            payloadKind: 'excerpt',
            bytes: JSON.stringify(contextSnapshot ?? body).length,
            assetIds: [],
            isLocalEndpoint: routeInfo.isLocalEndpoint,
          });
          setRunTransferSummary(activeTransferGuard.getSummary());
          if (!egressCheck.allowed) {
            throw new Error(
              'Transfer controls blocked outbound request under current privacy policy.',
            );
          }
          if (routeInfo.routeKind === 'disabled') {
            throw new Error('Configured connection route is disabled before run dispatch.');
          }
          const runScope = currentGenerationScope();
          setLiveToolParts([]);
          setLivePlanSteps([]);
          if (mode === 'tool-loop') {
            publicRun = createJoyCodePublicRun({
              projectId: runScope.projectId,
              sessionId: runScope.sessionId,
              runId,
              makeMessageId: () => makeJoyCodeId('message'),
              read: () => {
                const active = sessionContractRef.current.sessions.find(
                  (entry) => entry.id === runScope.sessionId,
                );
                return readJoyCodePublicHistory(
                  active?.publicHistory,
                  runScope.projectId,
                  runScope.sessionId,
                );
              },
              append: (events, at) => {
                if (!isCurrentGenerationScope(runScope) || !coordinator.isLeaseCurrent(turnLease))
                  return false;
                return coordinator.appendPublicEvents(turnLease, events, at);
              },
            });
          }
          const effectiveRunPrompt =
            mode === 'plan-only' && planOnlyConstrainedMenu !== undefined
              ? `${body}\n\n${planOnlyConstrainedMenu.promptBlock}`
              : body;
          const localVisualTarget =
            allowLocalVisualTools && localVisualAdapter?.getLocalVisualTarget !== undefined
              ? await localVisualAdapter.getLocalVisualTarget()
              : undefined;
          let byokStreamRafId: number | undefined;
          let pendingByokUsage: JoyAgentPublicUsage | undefined;
          let pendingByokReset = false;
          let pendingByokText = '';
          const flushByokStream = () => {
            byokStreamRafId = undefined;
            if (
              activeModelRunIdRef.current !== runId ||
              !isCurrentGenerationScope(runScope) ||
              activeRevocationGuardRef.current?.isRevoked() === true
            ) {
              pendingByokUsage = undefined;
              pendingByokReset = false;
              pendingByokText = '';
              return;
            }
            const nextUsage = pendingByokUsage;
            const nextReset = pendingByokReset;
            const nextText = pendingByokText;
            pendingByokUsage = undefined;
            pendingByokReset = false;
            pendingByokText = '';
            if (nextUsage !== undefined) setLastRunPublicUsage(nextUsage);
            if (!nextReset && nextText === '') return;
            setReplyPreview((current) => ({
              runId,
              threadId,
              scope: runScope,
              text: ((nextReset || current?.runId !== runId ? '' : current.text) + nextText).slice(
                0,
                4096,
              ),
            }));
          };
          cancelByokStreamRaf = () => {
            if (byokStreamRafId !== undefined && typeof cancelAnimationFrame === 'function') {
              cancelAnimationFrame(byokStreamRafId);
            }
            byokStreamRafId = undefined;
            if (pendingByokUsage !== undefined) {
              setLastRunPublicUsage(pendingByokUsage);
            }
            pendingByokUsage = undefined;
            pendingByokReset = false;
            pendingByokText = '';
          };
          const runIterator = joyAgentEngineClient.startRun(
            {
              runId,
              taskKind,
              prompt: effectiveRunPrompt,
              baseRevision,
              mode,
              contextWindowTokens: inferredContextWindowTokens,
              permissionPolicy: toJoyAgentPermissionPolicy(settings),
              ...(localVisualTarget === undefined ? {} : { localVisualTarget }),
              ...(skillRoute === undefined
                ? {}
                : {
                    skillScopeVersion: CREATIVE_SKILL_DIRECTORY_VERSION,
                    ...(skillRoute.compactDirectoryText === undefined
                      ? {}
                      : { compactSkillDirectory: skillRoute.compactDirectoryText }),
                    ...(resolvedActiveSkillBody === undefined
                      ? {}
                      : { activeSkillBody: resolvedActiveSkillBody }),
                  }),
              ...(contextSnapshot === undefined ? {} : { context: contextSnapshot }),
            },
            host,
            {
              onConnectionCleared: terminalizeConnectionReset,
              onCancelAck: (ack) => setLastCancelAck(ack),
              ...(mode === 'tool-loop'
                ? {
                    stream: {
                      projectId: runScope.projectId,
                      sessionId: runScope.sessionId,
                      onBatch(events) {
                        if (
                          activeModelRunIdRef.current !== runId ||
                          !isCurrentGenerationScope(runScope) ||
                          activeRevocationGuardRef.current?.isRevoked() === true
                        )
                          return;
                        publicRun?.receive(events);
                        const streamUsage = publicRun?.getUsage();
                        if (streamUsage !== undefined) pendingByokUsage = streamUsage;
                        const reset = events.some((event) => event.type === 'accepted');
                        const text = events
                          .flatMap((event) => (event.type === 'part' ? [event.text] : []))
                          .join('');
                        if (reset) {
                          pendingByokReset = true;
                          pendingByokText = text;
                        } else if (text !== '') {
                          pendingByokText += text;
                        }
                        if (
                          pendingByokUsage === undefined &&
                          !pendingByokReset &&
                          pendingByokText === ''
                        )
                          return;
                        if (typeof requestAnimationFrame !== 'function') {
                          flushByokStream();
                        } else if (byokStreamRafId === undefined) {
                          byokStreamRafId = requestAnimationFrame(flushByokStream);
                        }
                      },
                    },
                  }
                : {}),
            },
          );
          runDispatched = true;
          lifecycleRun = runIterator.run;
          activeObservationRun = runIterator.run;
          try {
            beginRunLifecycle(runIterator.run);
            activeComposerHostLease = createJoyAgentComposerHostLease(
              runController,
              runIterator.run,
            );
            activeComposerHostLeaseRef.current = activeComposerHostLease;
          } catch (error) {
            void joyAgentEngineClient.cancel(runId);
            throw error;
          }
          for await (const event of runIterator) {
            // Cancellation, a project switch, or a subsequent prompt revokes
            // this run synchronously. Late worker events are display-only at
            // best and must not create a new prepared change or clear a newer
            // preview.
            if (activeModelRunIdRef.current !== runId || !coordinator.isLeaseCurrent(turnLease)) {
              if (activeRevocationGuardRef.current?.isRevoked() === true) {
                runOutcome = 'cancelled';
              }
              continue;
            }
            if (event.usage !== undefined) {
              const recordedUsage = publicRun?.recordUsage(event.usage) ?? event.usage;
              setLastRunPublicUsage(recordedUsage);
            }
            if (event.proposal !== undefined) {
              const proposalSummary = event.proposal.summary;
              const proposalOpCount = event.proposal.operationCount;
              setLiveToolParts((prev) => {
                const nextId = `proposal-${event.seq}`;
                if (prev.some((item) => item.id === nextId)) return prev;
                return [
                  ...prev.slice(-31),
                  {
                    id: nextId,
                    label: proposalSummary,
                    status: 'completed' as const,
                    resultSummary: `${proposalOpCount} bounded operation${proposalOpCount === 1 ? '' : 's'}`,
                  },
                ];
              });
            } else if (event.phase === 'failed' && event.errorCode !== undefined) {
              const errCode = event.errorCode;
              if (isJoyPolicyErrorCode(errCode)) {
                setLastPolicyErrorCode(errCode);
              }
              setLiveToolParts((prev) => [
                ...prev.slice(-31),
                {
                  id: `tool-fail-${event.seq}`,
                  label: 'Action failed',
                  status: 'failed' as const,
                  errorDetail: errCode,
                },
              ]);
            }
            const terminal =
              event.phase === 'completed' ||
              event.phase === 'failed' ||
              event.phase === 'cancelled';
            let preparedChangeArtifact: JoyAgentRunArtifactReference | undefined;
            if (event.proposal !== undefined) {
              const prepared = preparedChanges.getView(event.proposal.changeSetId);
              const expectedHostRunId = `${runId}.epoch-${event.runEpoch}`;
              if (
                prepared === undefined ||
                prepared.hostRunId !== expectedHostRunId ||
                prepared.baseRevision !== event.proposal.baseRevision ||
                prepared.operationDigest !== event.proposal.operationDigest ||
                prepared.bindingDigest !== event.proposal.bindingDigest ||
                prepared.baseRevision !== session.projectRevisionId ||
                preparedChanges.getPreviewDraft(event.proposal.changeSetId) === undefined
              ) {
                revokeStagedChange();
                throw new Error('JOY preview authority was invalidated. Request a new edit.');
              }
              stagedChangeSetId = prepared.changeSetId;
              preparedChangeArtifact = {
                kind: 'prepared-change',
                id: prepared.changeSetId,
                version: event.seq,
              };
              setPreparedModelChange(prepared.changeSetId);
              appendMessage(
                threadId,
                'assistant',
                `${event.proposal.summary} (${event.proposal.operationCount} bounded operation${event.proposal.operationCount === 1 ? '' : 's'}) is ready for JOY validation.`,
              );
            }
            const lifecycleErrorCode = runErrorCodeForAgentError(event.errorCode);
            const expectedPreviewBundleRunId = `${runId}.epoch-${event.runEpoch}`;
            const stagedPreviewBundle = agentPreviewStore?.getBundle();
            const previewRenderRequired = agentPreviewStore !== undefined;
            const sourceReview = stagedPreviewBundle?.stockPending !== undefined;
            const reviewMessage = sourceReview
              ? 'Review the stock thumbnails and proposed placement. Program does not render these clips before approval.'
              : 'Review the live preview before applying.';
            if (
              event.phase === 'awaiting-approval' &&
              previewRenderRequired &&
              stagedPreviewBundle?.runId !== expectedPreviewBundleRunId
            ) {
              revokeStagedChange();
              throw new Error('JOY preview was not rendered. Request a new edit.');
            }
            const awaitingPreviewRender =
              event.phase === 'awaiting-approval' &&
              previewRenderRequired &&
              !isAgentPreviewBundleReady(stagedPreviewBundle);
            setAgentPhase(awaitingPreviewRender ? 'planning' : event.phase);
            let constrainedStagedChoiceLabel: string | undefined;
            let constrainedStagedOpCount = 0;
            if (
              event.phase === 'completed' &&
              mode === 'plan-only' &&
              planOnlyConstrainedMenu !== undefined &&
              stagedChangeSetId === undefined
            ) {
              const rawConstrainedReply =
                boundedAgentResultText(event.result) ??
                (typeof event.result === 'string'
                  ? event.result
                  : event.result !== null &&
                      typeof event.result === 'object' &&
                      typeof (event.result as { text?: unknown }).text === 'string'
                    ? (event.result as { text: string }).text
                    : undefined);
              if (rawConstrainedReply !== undefined) {
                const selection = resolveConstrainedChoiceSelection(
                  rawConstrainedReply,
                  planOnlyConstrainedMenu.choices,
                );
                if (selection.ok) {
                  try {
                    const stagedConstrained = await proposalStagingHandler(
                      {
                        summary: selection.choice.summary,
                        operations: selection.choice.operations,
                      },
                      {
                        requestId: `${runId}-constrained`,
                        deadlineAt: Date.now() + 15_000,
                        run: { runId, epoch: event.runEpoch },
                        signal: new AbortController().signal,
                      },
                    );
                    stagedChangeSetId = stagedConstrained.changeSetId;
                    constrainedStagedChoiceLabel = selection.choice.label;
                    constrainedStagedOpCount = selection.choice.operations.length;
                    setPreparedModelChange(stagedConstrained.changeSetId);
                    setAgentPhase('awaiting-approval');
                    acceptRunLifecycle(runIterator.run, 'preparing', {
                      at: event.at,
                      seq: event.seq,
                      display: `Preparing host-validated option “${selection.choice.label}”.`,
                      changeSetVersion: 1,
                      artifacts: [
                        {
                          kind: 'prepared-change',
                          id: stagedConstrained.changeSetId,
                          version: 1,
                        },
                      ],
                    });
                    acceptRunLifecycle(runIterator.run, 'preview-ready', {
                      at: event.at,
                      seq: event.seq + 1,
                      display: 'JOY preview rendered and ready for review.',
                    });
                    acceptRunLifecycle(runIterator.run, 'awaiting-approval', {
                      at: event.at,
                      seq: event.seq + 2,
                      display: 'Review the live preview before applying.',
                    });
                    appendMessage(
                      threadId,
                      'assistant',
                      `Prepared host-validated option “${selection.choice.label}” (${constrainedStagedOpCount} bounded operation${constrainedStagedOpCount === 1 ? '' : 's'}). Review the live preview before applying.`,
                    );
                  } catch {
                    // Fail closed to read-only text reply if constrained staging is rejected.
                  }
                }
              }
            }
            if (constrainedStagedChoiceLabel !== undefined) {
              runOutcome = 'succeeded';
              activeModelRunIdRef.current = undefined;
              continue;
            }
            if (event.phase === 'awaiting-approval') {
              if (awaitingPreviewRender) {
                // Preserve the Worker event sequence as lifecycle evidence but
                // do not falsely surface approval before a real renderer ack.
                acceptRunLifecycle(runIterator.run, 'preparing', {
                  at: event.at,
                  seq: event.seq,
                  display: sourceReview
                    ? 'JOY is loading stock thumbnails.'
                    : 'JOY is rendering the staged preview.',
                });
              } else {
                acceptRunLifecycle(runIterator.run, 'preview-ready', {
                  at: event.at,
                  seq: event.seq,
                  display: sourceReview
                    ? 'Stock thumbnails and placement details are ready.'
                    : 'JOY preview rendered and ready for review.',
                });
                acceptRunLifecycle(runIterator.run, 'awaiting-approval', {
                  at: event.at,
                  seq: event.seq + 1,
                  display: reviewMessage,
                });
              }
            } else {
              acceptRunLifecycle(runIterator.run, lifecycleStateForAgentPhase(event.phase), {
                at: event.at,
                seq: event.seq,
                ...(event.phase === 'previewing' && preparedChangeArtifact !== undefined
                  ? {
                      changeSetVersion: preparedChangeArtifact.version,
                      artifacts: [preparedChangeArtifact],
                    }
                  : {}),
                ...(lifecycleErrorCode === undefined ? {} : { errorCode: lifecycleErrorCode }),
              });
            }
            const stagedPlanTargets = proposalTargetsRef.current.get(expectedPreviewBundleRunId);
            const approvalTargets = stagedPlanTargets ?? targetsForUncommittedJoyCodeActivity();
            const presenceSeq = presenceBridge.nextSeq(event.seq);
            const presenceEvent: JoyAgentPresenceEvent = {
              protocolVersion: 1,
              projectId: project.id,
              runId,
              seq: presenceSeq,
              at: event.at,
              revision: session.historyCursorSequence,
              kind: terminal
                ? event.phase
                : event.phase === 'awaiting-approval'
                  ? 'approval-required'
                  : event.phase === 'previewing'
                    ? 'preview'
                    : 'activity',
              phase: event.phase,
              ...(event.errorCode === undefined ? {} : { errorCode: event.errorCode }),
              targets:
                event.phase === 'awaiting-approval'
                  ? approvalTargets
                  : targetsForUncommittedJoyCodeActivity(),
              stepLabel:
                event.phase === 'awaiting-approval'
                  ? 'Awaiting approval in Joy Code'
                  : event.phase === 'completed'
                    ? 'Completed edits — returning to Joy Code'
                    : event.phase === 'cancelled'
                      ? 'Stopped run — returning to Joy Code'
                      : event.phase === 'failed'
                        ? 'Run failed — returning to Joy Code'
                        : 'Thinking in Joy Code',
              operationKind:
                event.phase === 'awaiting-approval'
                  ? 'proposal.awaiting_approval'
                  : terminal
                    ? `run.${event.phase}`
                    : `run.${event.phase}`,
              targetSurface: 'composer',
              autoOpenTarget: false,
              canStop: !terminal && event.phase !== 'awaiting-approval',
              ...(event.proposal === undefined
                ? {}
                : {
                    preview: {
                      revision: session.historyCursorSequence,
                      summaryCode: 'joy-agent-proposal',
                      targetCount: event.proposal.operationCount,
                    },
                  }),
            };
            if (event.phase === 'awaiting-approval') {
              if (awaitingPreviewRender) {
                presenceBridge.emitPreviewRender({
                  revision: session.historyCursorSequence,
                  at: event.at,
                  preview: {
                    revision: session.historyCursorSequence,
                    summaryCode: 'joy-agent-proposal',
                    targetCount: event.proposal?.operationCount ?? 1,
                  },
                });
                deferredPreviewApprovalRef.current = {
                  run: runIterator.run,
                  threadId,
                  presence: presenceEvent,
                  display: reviewMessage,
                };
                appendMessage(
                  threadId,
                  'assistant',
                  sourceReview
                    ? 'JOY is loading stock thumbnails. Program does not render the proposed clip placement.'
                    : 'JOY staged the proposal and is rendering the live preview.',
                );
              } else {
                appendMessage(
                  threadId,
                  'assistant',
                  sourceReview
                    ? reviewMessage
                    : 'JOY prepared a bounded proposal. Review the live preview before applying.',
                );
              }
            }
            // A preview presence event is emitted only after the canonical
            // compiler has accepted the proposal. This keeps the activity
            // rail truthful when provider validation succeeds but a local
            // adapter rejects the draft.
            if (!awaitingPreviewRender) {
              agentPresenceStore?.dispatch(presenceEvent);
              if (terminal) {
                window.setTimeout(() => agentPresenceStore?.completeHandoff(runId), 800);
              }
            }
            if (event.phase === 'completed') {
              runOutcome = 'succeeded';
              const generationHandoff = generationHandoffFromResult(event.result);
              const pendingGeneration =
                generationHandoff === undefined
                  ? undefined
                  : pendingGenerationRequestsRef.current.get(generationHandoff.requestId);
              if (
                pendingGeneration !== undefined &&
                pendingGeneration.request.kind === generationHandoff?.mediaKind
              ) {
                const unavailableReason = generationAdapterRef.current?.unavailableReason;
                if (unavailableReason === undefined) {
                  setGenerationCostRequest(pendingGeneration);
                } else {
                  pendingGenerationRequestsRef.current.delete(pendingGeneration.requestId);
                  appendMessage(threadId, 'assistant', unavailableReason);
                }
              }
              const resultText = boundedAgentResultText(event.result);
              activeModelRunIdRef.current = undefined;
              const storedPublicReply = publicRun?.finish(
                'completed',
                event.at,
                pendingGeneration === undefined ? resultText : undefined,
              );
              if (pendingGeneration === undefined && !storedPublicReply) {
                appendMessage(
                  threadId,
                  'assistant',
                  resultText ??
                    (event.proposal === undefined
                      ? 'The model response was received safely.'
                      : 'The model response was received. JOY keeps edits in preview until you approve them.'),
                );
              }
            }
            if (event.phase === 'failed') {
              runOutcome = 'failed';
              publicRun?.finish('failed', event.at);
              // The run error code picks the entry; an unknown or missing code gets the generic one.
              // The engine's own text is never shown: it can carry paths or provider payloads.
              const failureCode = runErrorCodeForAgentError(event.errorCode);
              appendFailure(
                threadId,
                joyCodeKeyForRunError(failureCode),
                failureCode ?? event.errorCode,
                failedPrompt,
              );
            }
            if (event.phase === 'cancelled') {
              runOutcome = 'cancelled';
              publicRun?.finish('cancelled', event.at);
            }
            if (event.phase === 'cancelled')
              appendMessage(threadId, 'assistant', 'JOY run cancelled. No edits were applied.');
            if (event.phase === 'failed' || event.phase === 'cancelled') {
              revokeActiveComposerHostLease(runId);
              deferredPreviewApprovalRef.current = undefined;
              revokeStagedChange();
              discardPreparedModelChange(runId);
              clearAgentPreviewForSourceRun(runId);
              proposalTargetsRef.current.delete(runId);
              activeModelRunIdRef.current = undefined;
            }
          }
        } catch (error) {
          runOutcome =
            activeRevocationGuardRef.current?.isRevoked() === true ||
            activeModelRunIdRef.current !== runId
              ? 'cancelled'
              : 'failed';
          if (activeModelRunIdRef.current !== runId) return;
          revokeActiveComposerHostLease(runId);
          revokeStagedChange();
          discardPreparedModelChange(runId);
          // A local consistency failure can happen after a prepared preview.
          // Do not retain its host RPC endpoint after its UI authority is gone.
          void joyAgentEngineClient.cancel(runId);
          if (lifecycleRun !== undefined)
            acceptRunLifecycle(lifecycleRun, 'failed', {
              display: 'JOY run failed safely.',
            });
          activeModelRunIdRef.current = undefined;
          presenceBridge.emitTerminal({
            status: 'failed',
            revision: session.historyCursorSequence,
            at: new Date().toISOString(),
            stepLabel: 'Run failed — returning to Joy Code',
            targets: proposalTargetsRef.current.get(runId) ?? [
              { panelId: 'agent', sectionId: 'composer' },
            ],
          });
          scheduleTrackedHandoff(runId, 800);
          appendFailure(
            threadId,
            joyCodeKeyForThrown(error),
            joyCodeCodeOfThrown(error),
            failedPrompt,
          );
          setAgentPhase('failed');
        } finally {
          cancelByokStreamRaf?.();
          publicRun?.finish(
            runOutcome === 'succeeded' ? 'interrupted' : runOutcome,
            new Date().toISOString(),
          );
          setReplyPreview((current) => (current?.runId === runId ? undefined : current));
          if (runDispatched) {
            const finalOutcome =
              activeRevocationGuardRef.current?.isRevoked() === true ? 'cancelled' : runOutcome;
            usageLedgerRef.current?.recordJobDispatch({
              runId,
              requestId: `${runId}-run`,
              idempotencyKey: runId,
              connectionId: routeInfo.connectionId,
              routeKind: routeInfo.routeKind,
              capability: taskKind,
              modelId: connectionStatus.modelId,
              estimatedCostUsd: 0,
              outcome: finalOutcome,
            });
            setRunUsageSummary(usageLedgerRef.current?.getRunSummary(runId));
          }
          if (activeComposerHostLease !== undefined) {
            revokeJoyAgentComposerHostLease(activeComposerHostLease);
            if (activeComposerHostLeaseRef.current === activeComposerHostLease)
              activeComposerHostLeaseRef.current = undefined;
          }
          activeObservationRun = undefined;
          const finalLeaseOutcome =
            runOutcome === 'succeeded'
              ? 'completed'
              : runOutcome === 'cancelled'
                ? 'cancelled'
                : 'failed';
          coordinator.finish(turnLease, finalLeaseOutcome);
          if (activeTurnLeaseRef.current === turnLease) activeTurnLeaseRef.current = undefined;
          setThinkingThreadId((current) => (current === threadId ? undefined : current));
          setAgentRunId((current) => (current === runId ? undefined : current));
        }
      })();
      return;
    }
    if (intent === undefined) {
      appendFailure(threadId, 'no-model');
      return;
    }
    if (!legacyRecipesEnabled) {
      // This legacy deterministic recipe runner commits through an older
      // timeline-only idempotency route. It remains deliberately unavailable
      // until it is migrated to the same prepared-change + receipt authority
      // as the production Worker path above.
      appendFailure(threadId, 'recipe-temporarily-unavailable');
      return;
    }
    setThinkingThreadId(threadId);
    thinkingTimerRef.current = window.setTimeout(() => {
      thinkingTimerRef.current = undefined;
      try {
        plan(intent, threadId);
      } finally {
        setThinkingThreadId((current) => (current === threadId ? undefined : current));
      }
    }, THINKING_REVEAL_MS);
  }

  function reject() {
    if (pending === undefined) return;
    pending.qcRepair?.resolve(false);
    auditRef.current.record({
      planId: pending.plan.planId,
      action: 'plan-rejected',
      userId: 'local-owner',
    });
    appendMessage(pending.threadId, 'assistant', 'Rejected. No timeline changes were applied.');
    updateThreadStatus(pending.threadId, 'draft');
    const rejectedRunId = pending.runId;
    setPending(undefined);
    clearAgentPreviewForSourceRun(rejectedRunId);
    dispatchTerminalPresence(
      rejectedRunId,
      'cancelled',
      'Rejected proposal — returning to Joy Code',
    );
  }

  function dispatchTerminalPresence(
    targetRunId: string,
    status: 'cancelled' | 'failed' | 'completed',
    stepLabel: string,
  ) {
    if (presenceBridgeRef.current?.runId === targetRunId) {
      presenceBridgeRef.current.emitTerminal({
        status,
        revision: session.historyCursorSequence,
        stepLabel,
      });
    } else if (agentPresenceStore?.getState().runId === targetRunId) {
      agentPresenceStore.dispatch({
        protocolVersion: 1,
        projectId: project.id,
        runId: targetRunId,
        seq: Math.max(0, (agentPresenceStore.getState().seq ?? -1) + 1),
        at: new Date().toISOString(),
        revision: session.historyCursorSequence,
        kind: status,
        phase: status,
        targets: [],
        stepLabel,
        operationKind:
          status === 'completed'
            ? 'run.complete'
            : status === 'cancelled'
              ? 'run.cancel'
              : 'run.fail',
        targetSurface: 'composer',
        autoOpenTarget: false,
        canStop: false,
      });
    } else {
      agentPresenceStore?.clear();
    }
    scheduleTrackedHandoff(targetRunId, 800);
  }

  function dispatchStopPresence(stoppedRunId: string) {
    dispatchTerminalPresence(
      stoppedRunId,
      'cancelled',
      'Stopped Joy Code run — returning to composer',
    );
  }

  function stopActiveRun(
    expectedRunId: string,
    source: 'agent-menu-stop' | 'composer-stop' = 'composer-stop',
  ) {
    if (!isExpectedJoyAgentRun(expectedRunId, pending?.runId ?? activeRunId)) return;
    if (activeAcpRunControlRef.current?.reqId === expectedRunId) {
      const acpControl = activeAcpRunControlRef.current;
      acpControl.stopNow();
      void window.joyDesktop?.invoke?.('desktop.acp.cancel', {
        conversationId: acpControl.threadId,
        forceStop: true,
      });
      return;
    }
    if (activeRevocationGuardRef.current?.runId === expectedRunId) {
      revokeActiveAgentRunPolicy(activeRevocationGuardRef.current, 'stop-pressed');
    }
    if (activeTransferGuardRef.current?.runId === expectedRunId) {
      activeTransferGuardRef.current.revokeConsent('User pressed Stop');
      setRunTransferSummary(activeTransferGuardRef.current.getSummary());
    }
    const current = runController.getSnapshot().run;
    const nativeStop = nativeApprovalStopRef.current;
    if (
      nativeStop?.runId === expectedRunId &&
      current?.scope.runId === expectedRunId &&
      (current.state === 'committing' || current.state === 'cancel-requested')
    ) {
      if (nativeStop.controller.signal.aborted) return;
      runController.requestCancel(
        new Date().toISOString(),
        'Checking the saved result of this approval.',
      );
      revokeActiveComposerHostLease(expectedRunId);
      if (activeModelRunIdRef.current === expectedRunId) activeModelRunIdRef.current = undefined;
      nativeStop.controller.abort();
      void joyAgentEngineClient?.cancel(expectedRunId).catch(() => undefined);
      return;
    }
    if (current?.scope.runId === expectedRunId && isTerminalJoyAgentRunState(current.state)) return;
    if (pending !== undefined) {
      pending.qcRepair?.resolve(false);
      auditRef.current.record({
        planId: pending.plan.planId,
        action: 'plan-rejected',
        userId: 'local-owner',
        metadata: { source },
      });
      appendMessage(pending.threadId, 'assistant', 'Stopped. The proposed edit was not applied.');
      updateThreadStatus(pending.threadId, 'draft');
      setPending(undefined);
      clearAgentPreviewForSourceRun(pending.runId);
      dispatchStopPresence(pending.runId);
      setAgentPhase('cancelled');
      return;
    }
    if (!cancelRecipeInvocation(expectedRunId)) {
      if (joyAgentEngineClient === undefined) return;
      cancelRunLifecycle(expectedRunId);
      if (joyAgentEngineClient.cancelWithAck !== undefined) {
        void joyAgentEngineClient
          .cancelWithAck(expectedRunId)
          .then((ack) => setLastCancelAck(ack))
          .catch(() => undefined);
      } else {
        void joyAgentEngineClient.cancel(expectedRunId);
      }
    }
    // Revoking the active run prevents its async iterator from also acknowledging Stop.
    appendMessage(activeThread.id, 'assistant', 'JOY run cancelled.');
    const activeTurn = coordinator.getSnapshot().activeTurn;
    if (activeTurn?.runId === expectedRunId) {
      coordinator.cancel(activeTurn, { origin: 'desktop', reason: 'JOY run cancelled.' });
      if (activeTurnLeaseRef.current?.leaseId === activeTurn.leaseId)
        activeTurnLeaseRef.current = undefined;
    }
    activeModelRunIdRef.current = undefined;
    discardPreparedModelChange(expectedRunId);
    setAgentPhase('cancelled');
    clearAgentPreviewForSourceRun(expectedRunId);
    dispatchStopPresence(expectedRunId);
  }

  async function runRecipe(skillId: string): Promise<void> {
    if (
      recipeRunningId !== undefined ||
      recipeInvocationRef.current !== undefined ||
      !canStartJoyAgentSurfaceRun(activeModelRunIdRef.current) ||
      thinkingThreadId !== undefined ||
      modelView !== undefined ||
      pending !== undefined ||
      !isRecipeRunnerReady
    )
      return;
    const entry = creativeSkills.find((candidate) => candidate.skill.id === skillId);
    if (entry === undefined || !entry.available) return;
    const failedRecipe: JoyCodeRetryRequest = { kind: 'recipe', skillId };
    // Recipe progress, observation consent, and approval controls are rendered
    // in the Edit stream. Move there before starting so a recipe can never wait
    // for input behind the Recipes catalog.
    setComposerCapability('edit');
    const threadId = activeThread.id;
    const scope: CreativeSkillRunScope = {
      projectId: project.id,
      runId: makeJoyCodeId('recipe'),
      epoch: 1,
      revision: session.projectRevisionId,
    };
    const verifiedScope = coordinator.getVerifiedScope(threadId);
    const admitted =
      verifiedScope === undefined
        ? undefined
        : coordinator.beginTurn(verifiedScope, 'desktop', scope.runId, { runId: scope.runId });
    if (admitted === undefined || !admitted.ok) return;
    const turnLease = admitted.lease;
    activeTurnLeaseRef.current = turnLease;
    const recipeController = new AbortController();
    recipeInvocationRef.current = Object.freeze({
      scope,
      contextProjectId: session.visualProject.id,
      controller: recipeController,
    });
    recipeRunScopeRef.current = scope;
    recipeStagedChangeSetRef.current = undefined;
    activeModelRunIdRef.current = scope.runId;
    clearTrackedPresenceTimers();
    const recipeBridge = createJoyAgentPresenceBridge({
      projectId: project.id,
      runId: scope.runId,
      store: agentPresenceStore,
      tracker: liveActivityTrackerRef.current,
    });
    presenceBridgeRef.current = recipeBridge;
    recipeBridge.begin(
      session.historyCursorSequence,
      new Date().toISOString(),
      `Running recipe — ${entry.skill.title}`,
    );
    setRecipeRunningId(skillId);
    setAgentPhase('connecting');
    // The "Run recipe" message is added only when the run really starts (its
    // first checkpoint). A run refused before that adds no user message.
    const runAnnouncer = createRunStartAnnouncer(() =>
      appendMessage(threadId, 'user', `Run recipe — ${entry.skill.title}`),
    );
    const lifecycleRun = { runId: scope.runId, epoch: scope.epoch };
    try {
      beginRunLifecycle(lifecycleRun);
      const result = await runEditorCreativeSkill({
        skillId,
        scope,
        deps: creativeSkillDeps,
        isAuthorityCurrent: isRecipeAuthorityCurrent,
        signal: recipeController.signal,
        onEvent: (checkpoint) => {
          if (recipeRunScopeRef.current?.runId !== scope.runId) return;
          runAnnouncer.observe(checkpoint);
          if (checkpoint.state === 'started') {
            setAgentPhase('planning');
            recipeBridge.emitActivity({
              revision: latestSessionRef.current.historyCursorSequence,
              phase: 'planning',
              stepLabel: `Preparing recipe — ${entry.skill.title}`,
              operationKind: 'recipe.plan',
              targetSurface: 'composer',
              targets: targetsForUncommittedJoyCodeActivity(),
              autoOpenTarget: false,
              canStop: true,
            });
          }
        },
      });
      if (recipeRunScopeRef.current?.runId !== scope.runId) return;
      if (result.kind === 'unavailable') {
        appendFailure(threadId, 'recipe-unavailable');
        cancelRunLifecycle(scope.runId, 'Recipe unavailable.');
        setAgentPhase('cancelled');
        dispatchTerminalPresence(
          scope.runId,
          'cancelled',
          'Recipe unavailable — returning to Joy Code',
        );
        if (activeModelRunIdRef.current === scope.runId) activeModelRunIdRef.current = undefined;
        return;
      }
      if (result.kind === 'blocked') {
        appendFailure(
          threadId,
          joyCodeKeyForRecipeStop(result.reason, result.failureCode),
          result.failureCode ?? result.reason,
          failedRecipe,
        );
        cancelRunLifecycle(scope.runId, 'Recipe blocked.');
        setAgentPhase('failed');
        dispatchTerminalPresence(scope.runId, 'failed', 'Recipe blocked — returning to Joy Code');
        if (activeModelRunIdRef.current === scope.runId) activeModelRunIdRef.current = undefined;
        return;
      }
      const artifactLines = result.artifacts
        .map(
          (item) =>
            `• ${item.summary}${item.uncertainty === undefined ? '' : ` (uncertainty: ${item.uncertainty})`}`,
        )
        .join('\n');
      const staged = recipeStagedChangeSetRef.current;
      if (result.kind === 'ready-for-approval') {
        const prepared = staged === undefined ? undefined : preparedChanges.getView(staged);
        if (prepared === undefined) {
          appendFailure(threadId, 'stale-authority', 'stale-authority', failedRecipe);
          cancelRunLifecycle(scope.runId, 'Recipe preview authority lost.');
          setAgentPhase('failed');
          dispatchTerminalPresence(
            scope.runId,
            'failed',
            'Recipe preview lost — returning to Joy Code',
          );
          if (activeModelRunIdRef.current === scope.runId) activeModelRunIdRef.current = undefined;
          return;
        }
        // Walk the lifecycle through its legal states so the approval UI sees
        // `awaiting-approval` from a `preparing`/`preview-ready` origin.
        acceptRunLifecycle(lifecycleRun, 'preparing', {
          display: 'Recipe prepared a change.',
          changeSetVersion: 1,
          artifacts: [
            {
              kind: 'prepared-change',
              id: prepared.changeSetId,
              version: 1,
            },
          ],
        });
        acceptRunLifecycle(lifecycleRun, 'preview-ready', {
          display: 'Recipe preview rendered and ready for review.',
        });
        acceptRunLifecycle(lifecycleRun, 'awaiting-approval', {
          display: 'Review the live preview before applying.',
        });
        setPreparedModelChange(prepared.changeSetId);
        setAgentPhase('awaiting-approval');
        recipeBridge.emitActivity({
          revision: latestSessionRef.current.historyCursorSequence,
          phase: 'awaiting-approval',
          kind: 'approval-required',
          stepLabel: 'Awaiting approval in Joy Code',
          operationKind: 'proposal.awaiting_approval',
          targetSurface: 'composer',
          targets:
            proposalTargetsRef.current.get(prepared.planId) ??
            targetsForUncommittedJoyCodeActivity(),
          autoOpenTarget: false,
          canStop: false,
        });
        appendMessage(
          threadId,
          'assistant',
          `“${result.skill.title}” prepared a reversible change. Review the live preview before applying.\n${artifactLines}`,
        );
        return;
      }
      const validatedBriefArtifact = result.artifacts.find(
        (item) => item.kind === 'brief' && item.brief !== undefined,
      );
      if (validatedBriefArtifact?.brief !== undefined) {
        if (storage !== undefined) {
          saveCreativeBrief(storage, project.id, validatedBriefArtifact.brief);
        }
        setCreativeBriefContext(validatedBriefArtifact.brief);
      }
      appendMessage(threadId, 'assistant', `“${result.skill.title}” completed.\n${artifactLines}`);
      acceptRunLifecycle(lifecycleRun, 'completed', { display: 'Recipe completed.' });
      setAgentPhase('completed');
      recipeBridge.emitTerminal({
        status: 'completed',
        revision: latestSessionRef.current.historyCursorSequence,
        stepLabel: `Recipe “${result.skill.title}” completed`,
        operationKind: 'recipe.complete',
      });
      scheduleTrackedHandoff(scope.runId, 800);
      if (activeModelRunIdRef.current === scope.runId) activeModelRunIdRef.current = undefined;
    } catch (error) {
      if (recipeRunScopeRef.current?.runId !== scope.runId) return;
      appendFailure(threadId, joyCodeKeyForThrown(error), joyCodeCodeOfThrown(error), failedRecipe);
      cancelRunLifecycle(scope.runId, 'Recipe run failed.');
      setAgentPhase('failed');
      dispatchTerminalPresence(scope.runId, 'failed', 'Recipe run failed — returning to Joy Code');
      if (activeModelRunIdRef.current === scope.runId) activeModelRunIdRef.current = undefined;
    } finally {
      coordinator.finish(turnLease, 'completed');
      if (activeTurnLeaseRef.current === turnLease) activeTurnLeaseRef.current = undefined;
      if (recipeInvocationRef.current?.scope.runId === scope.runId) {
        setRecipeRunningId((current) => (current === skillId ? undefined : current));
        const lifecycle = runController.getSnapshot().run;
        if (lifecycle?.scope.runId !== scope.runId || lifecycle.state !== 'awaiting-approval') {
          recipeInvocationRef.current = undefined;
          if (recipeRunScopeRef.current?.runId === scope.runId)
            recipeRunScopeRef.current = undefined;
        }
      }
    }
  }

  /** Detach drops the instance record and leaves the authored keyframes. It
   * touches one document, so it commits directly (one Undo) with no preview. */
  function detachLook(instanceId: string): void {
    const instance = session.lookInstances.instances[instanceId];
    if (instance === undefined) return;
    const definition = BUILT_IN_LOOK_PACKS.find((pack) => pack.id === instance.definitionId);
    session.dispatchCompound(`Detach Look — ${definition?.title ?? instance.definitionId}`, {
      lookInstances: detachLookInstance(session.lookInstances, instanceId),
    });
    appendMessage(
      activeThread.id,
      'assistant',
      `Detached “${definition?.title ?? instance.definitionId}”. Its styling stays as ordinary editable keyframes; one Undo restores the Look.`,
    );
  }

  async function runLook(request: LivingLooksRunInput, bakeFromAudio = false): Promise<void> {
    if (!canStartJoyAgentSurfaceRun(activeModelRunIdRef.current)) return;
    if (request.kind === 'detach') {
      detachLook(request.instanceId);
      return;
    }
    if (
      lookRunningId !== undefined ||
      recipeRunningId !== undefined ||
      !canStartJoyAgentSurfaceRun(activeModelRunIdRef.current) ||
      thinkingThreadId !== undefined ||
      modelView !== undefined ||
      pending !== undefined
    )
      return;

    const resolvedFonts = Object.fromEntries(
      (CONTENT_FONT_FAMILIES as readonly string[]).map((family) => [family, family]),
    );
    // One shared resolution: the panel (here) and an agent `look_*` tool call
    // both feed the identical `LivingLooksRunInput` into `resolveLivingLookRun`
    // and get the identical definition / compile input / next Look Instances
    // document, so a manual and an agent adjustment produce a byte-identical
    // staged change (GAP 5 parity).
    const resolution = resolveLivingLookRun(session, request, {
      resolvedFonts,
      availableFonts: CONTENT_FONT_FAMILIES as readonly string[],
      makeInstanceId: () => makeJoyCodeId('look'),
      currentTextByObjectId,
    });
    if (resolution.kind !== 'run') return;
    const { definition, compileInput: lookCompileInput, verb } = resolution;
    const failedLook: JoyCodeRetryRequest =
      bakeFromAudio && (request.kind === 'apply' || request.kind === 'update')
        ? { kind: 'bake', request }
        : { kind: 'look', request };

    const threadId = activeThread.id;
    const scope: CreativeSkillRunScope = {
      projectId: project.id,
      runId: makeJoyCodeId('look'),
      epoch: 1,
      revision: session.projectRevisionId,
    };
    const verifiedScope = coordinator.getVerifiedScope(threadId);
    const admitted =
      verifiedScope === undefined
        ? undefined
        : coordinator.beginTurn(verifiedScope, 'desktop', scope.runId, { runId: scope.runId });
    if (admitted === undefined || !admitted.ok) return;
    const turnLease = admitted.lease;
    activeTurnLeaseRef.current = turnLease;
    const lookController = new AbortController();
    recipeInvocationRef.current = Object.freeze({
      scope,
      contextProjectId: session.visualProject.id,
      controller: lookController,
    });
    recipeRunScopeRef.current = scope;
    recipeStagedChangeSetRef.current = undefined;
    activeModelRunIdRef.current = scope.runId;
    clearTrackedPresenceTimers();
    const lookBridge = createJoyAgentPresenceBridge({
      projectId: project.id,
      runId: scope.runId,
      store: agentPresenceStore,
      tracker: liveActivityTrackerRef.current,
    });
    presenceBridgeRef.current = lookBridge;
    lookBridge.begin(
      session.historyCursorSequence,
      new Date().toISOString(),
      `Preparing Look — ${definition.title}`,
    );
    lookBridge.emitActivity({
      revision: session.historyCursorSequence,
      phase: 'planning',
      stepLabel: `Staging Look — ${definition.title}`,
      operationKind: 'look.prepare',
      targetSurface: 'composer',
      targets: targetsForUncommittedJoyCodeActivity(),
      autoOpenTarget: false,
      canStop: true,
    });
    setLookRunningId(definition.id);
    setAgentPhase('planning');
    appendMessage(threadId, 'user', `${verb} Look — ${definition.title}`);
    const lifecycleRun = { runId: scope.runId, epoch: scope.epoch };

    try {
      beginRunLifecycle(lifecycleRun);
      let preparedCompileInput = lookCompileInput;
      if (bakeFromAudio) {
        if (resolveAudioAssetUrl === undefined || compositionAudioClip === undefined)
          throw new Error('AUDIO_PREPARE_FAILED');
        appendMessage(threadId, 'assistant', 'Decoding the composition audio…');
        const loaded = await loadCompositionAudioForLook({
          visual: session.visualProject,
          resolveAssetUrl: resolveAudioAssetUrl,
          signal: lookController.signal,
        });
        lookController.signal.throwIfAborted();
        if (!isRecipeAuthorityCurrent(scope)) {
          cancelRecipeInvocation(scope.runId, 'Look audio authority changed.');
          dispatchTerminalPresence(
            scope.runId,
            'cancelled',
            'Look authority changed — returning to Joy Code',
          );
          return;
        }
        if (loaded.kind !== 'ready') {
          appendFailure(threadId, 'audio-not-prepared', 'AUDIO_PREPARE_FAILED', failedLook);
          cancelRecipeInvocation(scope.runId, 'Look audio was not prepared.');
          setAgentPhase('failed');
          dispatchTerminalPresence(
            scope.runId,
            'failed',
            'Look audio failed — returning to Joy Code',
          );
          return;
        }
        const baked = bakeLookFromAudio({
          definition,
          controlValues: lookCompileInput.controlValues,
          audio: loaded.audio,
          clip: loaded.clip,
        });
        lookController.signal.throwIfAborted();
        if (baked.audioBakes.length === 0) {
          for (const code of codesFromDiagnostics(baked.diagnostics)) reportJoyCodeFailure(code);
          appendFailure(threadId, 'look-no-operations', 'NO_AUDIO_BINDING', failedLook);
          cancelRecipeInvocation(scope.runId, 'Look audio has no driven binding.');
          setAgentPhase('failed');
          dispatchTerminalPresence(
            scope.runId,
            'failed',
            'Look binding failed — returning to Joy Code',
          );
          return;
        }
        preparedCompileInput = { ...lookCompileInput, audioBakes: baked.audioBakes };
        appendMessage(
          threadId,
          'assistant',
          baked.silent
            ? 'The audio reads as silent — baking a flat rest line (no beat invented).'
            : 'Prepared audio-reactive Look motion for preview.',
        );
      }
      lookController.signal.throwIfAborted();
      // The reopenable Look Instance is persisted atomically with the keyframes
      // (R2 / GAP 1b) — instance record and keyframes commit + undo together via
      // the approval compound.
      const lookInstancesWrite = resolution.lookInstancesWrite;
      const result = await stageLookRun(
        {
          getSession: () => latestSessionRef.current,
          latestSessionRef,
          preparedChanges,
          agentPreviewStore,
          proposalTargetsRef,
          currentPreparedAuthority,
          isAuthorityCurrent: isRecipeAuthorityCurrent,
          onStaged: (staged, changeSetId) => {
            if (recipeRunScopeRef.current?.runId === staged.runId)
              recipeStagedChangeSetRef.current = changeSetId;
          },
        },
        {
          scope,
          goal: `${verb} the "${definition.title}" Look`,
          currentTextByObjectId,
          compileInput: preparedCompileInput,
          lookInstancesWrite,
          signal: lookController.signal,
        },
      );
      if (recipeRunScopeRef.current?.runId !== scope.runId) return;

      if (result.kind === 'blocked') {
        // The diagnostic lines stay out of the chat; their codes go to the log.
        for (const code of codesFromDiagnostics(result.diagnostics)) reportJoyCodeFailure(code);
        appendFailure(
          threadId,
          joyCodeKeyForLookBlockReason(result.reason),
          result.reason,
          failedLook,
        );
        cancelRecipeInvocation(scope.runId, 'Look blocked.');
        setAgentPhase('failed');
        dispatchTerminalPresence(scope.runId, 'failed', 'Look blocked — returning to Joy Code');
        if (activeModelRunIdRef.current === scope.runId) activeModelRunIdRef.current = undefined;
        return;
      }

      const prepared = preparedChanges.getView(result.changeSetId);
      if (prepared === undefined) {
        appendFailure(threadId, 'stale-authority', 'stale-authority', failedLook);
        cancelRecipeInvocation(scope.runId, 'Look preview authority lost.');
        setAgentPhase('failed');
        dispatchTerminalPresence(
          scope.runId,
          'failed',
          'Look preview lost — returning to Joy Code',
        );
        if (activeModelRunIdRef.current === scope.runId) activeModelRunIdRef.current = undefined;
        return;
      }

      acceptRunLifecycle(lifecycleRun, 'preparing', {
        display: 'Look prepared a change.',
        changeSetVersion: 1,
        artifacts: [
          {
            kind: 'prepared-change',
            id: prepared.changeSetId,
            version: 1,
          },
        ],
      });
      acceptRunLifecycle(lifecycleRun, 'preview-ready', {
        display: 'Look preview rendered and ready for review.',
      });
      acceptRunLifecycle(lifecycleRun, 'awaiting-approval', {
        display: 'Review the live preview before applying.',
      });
      setPreparedModelChange(prepared.changeSetId);
      setAgentPhase('awaiting-approval');
      lookBridge.emitActivity({
        revision: latestSessionRef.current.historyCursorSequence,
        phase: 'awaiting-approval',
        kind: 'approval-required',
        stepLabel: 'Awaiting approval in Joy Code',
        operationKind: 'proposal.awaiting_approval',
        targetSurface: 'composer',
        targets:
          proposalTargetsRef.current.get(prepared.planId) ?? targetsForUncommittedJoyCodeActivity(),
        autoOpenTarget: false,
        canStop: false,
      });
      appendMessage(
        threadId,
        'assistant',
        `“${definition.title}” prepared a reversible change (${result.operationCount} operation(s), ${result.changedBindingIds.length} binding(s)). Review the live preview before applying.`,
      );
    } catch (error) {
      if (recipeRunScopeRef.current?.runId !== scope.runId) return;
      appendFailure(threadId, joyCodeKeyForThrown(error), joyCodeCodeOfThrown(error), failedLook);
      cancelRecipeInvocation(scope.runId, 'Look run failed.');
      setAgentPhase('failed');
      dispatchTerminalPresence(scope.runId, 'failed', 'Look run failed — returning to Joy Code');
      if (activeModelRunIdRef.current === scope.runId) activeModelRunIdRef.current = undefined;
    } finally {
      coordinator.finish(turnLease, 'completed');
      if (activeTurnLeaseRef.current === turnLease) activeTurnLeaseRef.current = undefined;
      setLookRunningId((current) => (current === definition.id ? undefined : current));
      if (recipeInvocationRef.current?.scope.runId === scope.runId) {
        const lifecycle = runController.getSnapshot().run;
        if (lifecycle?.scope.runId !== scope.runId || lifecycle.state !== 'awaiting-approval')
          finishRecipeInvocation(scope.runId);
      }
    }
  }

  /**
   * Decode the active composition's audio and bake its beat envelope onto the
   * Look's keyframe bindings (R2 / GAP 2), then run the Look with those baked
   * tracks. The bake supersedes the slider drive on those bindings; the run
   * itself is the same staged-preview + approval + Undo path.
   */
  async function bakeLookFromCompositionAudio(
    request: Extract<LivingLooksRunInput, { kind: 'apply' | 'update' }>,
  ): Promise<void> {
    await runLook(request, true);
  }

  /**
   * Ask the JOY agent to work with a Look in words (GAP 5). The model drives the
   * `look_*` intent tools through a scoped tool-loop; the host resolves +
   * compiles the Look and stages a reversible change. The terminal result flows
   * into the SAME approval card and Undo as a manual Look run — an agent Look
   * (detach included) is never auto-applied.
   */
  async function runAgentLook(prompt: string): Promise<void> {
    if (
      joyAgentEngineClient === undefined ||
      !isAgentLookRunnerReady ||
      lookRunningId !== undefined ||
      recipeRunningId !== undefined ||
      !canStartJoyAgentSurfaceRun(activeModelRunIdRef.current) ||
      thinkingThreadId !== undefined ||
      modelView !== undefined ||
      pending !== undefined
    )
      return;
    const trimmed = prompt.trim().slice(0, 2_000);
    if (trimmed.length === 0) return;
    const failedAgentLook: JoyCodeRetryRequest = { kind: 'agent-look', prompt: trimmed };

    const threadId = activeThread.id;
    const resolvedFonts = Object.fromEntries(
      (CONTENT_FONT_FAMILIES as readonly string[]).map((family) => [family, family]),
    );
    const scope: CreativeSkillRunScope = {
      projectId: project.id,
      runId: makeJoyCodeId('look'),
      epoch: 1,
      revision: session.projectRevisionId,
    };
    const verifiedScope = coordinator.getVerifiedScope(threadId);
    const admitted =
      verifiedScope === undefined
        ? undefined
        : coordinator.beginTurn(verifiedScope, 'desktop', scope.runId, { runId: scope.runId });
    if (admitted === undefined || !admitted.ok) return;
    const turnLease = admitted.lease;
    activeTurnLeaseRef.current = turnLease;
    const lookController = new AbortController();
    recipeInvocationRef.current = Object.freeze({
      scope,
      contextProjectId: session.visualProject.id,
      controller: lookController,
    });
    recipeRunScopeRef.current = scope;
    recipeStagedChangeSetRef.current = undefined;
    activeModelRunIdRef.current = scope.runId;
    clearTrackedPresenceTimers();
    const agentLookBridge = createJoyAgentPresenceBridge({
      projectId: project.id,
      runId: scope.runId,
      store: agentPresenceStore,
      tracker: liveActivityTrackerRef.current,
    });
    presenceBridgeRef.current = agentLookBridge;
    agentLookBridge.begin(
      session.historyCursorSequence,
      new Date().toISOString(),
      'Connecting Look assistant',
    );
    setLookRunningId(AGENT_LOOK_RUN_ID);
    setAgentPhase('connecting');
    appendMessage(threadId, 'user', `Look — ${trimmed}`);
    const lifecycleRun = { runId: scope.runId, epoch: scope.epoch };

    try {
      beginRunLifecycle(lifecycleRun);
      const result = await runScopedLookToolLoop(
        {
          client: joyAgentEngineClient,
          getSession: () => latestSessionRef.current,
          latestSessionRef,
          preparedChanges,
          agentPreviewStore,
          proposalTargetsRef,
          currentPreparedAuthority,
          isAuthorityCurrent: isRecipeAuthorityCurrent,
          buildContextInput: () =>
            buildJoyAgentContextInput({
              session: latestSessionRef.current,
              selectedClipIds,
              playheadUs,
              conversationMessages: activeThread.messages.slice(-8).map((message) => ({
                role: message.role,
                body: message.body,
              })),
            }),
          lookRunContext: {
            resolvedFonts,
            availableFonts: CONTENT_FONT_FAMILIES as readonly string[],
            makeInstanceId: () => makeJoyCodeId('look'),
            currentTextByObjectId,
          },
          onStaged: (staged, changeSetId) => {
            if (recipeRunScopeRef.current?.runId === staged.runId)
              recipeStagedChangeSetRef.current = changeSetId;
          },
        },
        {
          scope,
          prompt: trimmed,
          signal: lookController.signal,
          onRunStart: () => {
            setAgentPhase('planning');
            agentLookBridge.emitActivity({
              revision: latestSessionRef.current.historyCursorSequence,
              phase: 'planning',
              stepLabel: 'Planning Look adjustments',
              operationKind: 'look.plan',
              targetSurface: 'composer',
              targets: targetsForUncommittedJoyCodeActivity(),
              autoOpenTarget: false,
              canStop: true,
            });
          },
        },
      );
      if (recipeRunScopeRef.current?.runId !== scope.runId) return;

      if (result.kind === 'failed') {
        appendFailure(threadId, joyCodeKeyForRunError(result.code), result.code, failedAgentLook);
        cancelRecipeInvocation(scope.runId, 'Look request failed.');
        setAgentPhase('failed');
        dispatchTerminalPresence(
          scope.runId,
          'failed',
          'Look request failed — returning to Joy Code',
        );
        if (activeModelRunIdRef.current === scope.runId) activeModelRunIdRef.current = undefined;
        return;
      }
      if (result.kind === 'answer') {
        appendMessage(threadId, 'assistant', result.text);
        acceptRunLifecycle(lifecycleRun, 'completed', { display: 'Look request completed.' });
        setAgentPhase('completed');
        agentLookBridge.emitTerminal({
          status: 'completed',
          revision: latestSessionRef.current.historyCursorSequence,
          stepLabel: 'Look request completed',
          operationKind: 'look.answer',
        });
        scheduleTrackedHandoff(scope.runId, 800);
        if (activeModelRunIdRef.current === scope.runId) activeModelRunIdRef.current = undefined;
        return;
      }

      const prepared = preparedChanges.getView(result.changeSetId);
      if (prepared === undefined) {
        appendFailure(threadId, 'stale-authority', 'stale-authority', failedAgentLook);
        cancelRecipeInvocation(scope.runId, 'Look preview authority lost.');
        setAgentPhase('failed');
        dispatchTerminalPresence(
          scope.runId,
          'failed',
          'Look preview lost — returning to Joy Code',
        );
        if (activeModelRunIdRef.current === scope.runId) activeModelRunIdRef.current = undefined;
        return;
      }
      acceptRunLifecycle(lifecycleRun, 'preparing', {
        display: 'JOY prepared a Look change.',
        changeSetVersion: 1,
        artifacts: [
          {
            kind: 'prepared-change',
            id: prepared.changeSetId,
            version: 1,
          },
        ],
      });
      acceptRunLifecycle(lifecycleRun, 'preview-ready', {
        display: 'Look preview rendered and ready for review.',
      });
      acceptRunLifecycle(lifecycleRun, 'awaiting-approval', {
        display: 'Review the live preview before applying.',
      });
      setPreparedModelChange(prepared.changeSetId);
      setAgentPhase('awaiting-approval');
      agentLookBridge.emitActivity({
        revision: latestSessionRef.current.historyCursorSequence,
        phase: 'awaiting-approval',
        kind: 'approval-required',
        stepLabel: 'Awaiting approval in Joy Code',
        operationKind: 'proposal.awaiting_approval',
        targetSurface: 'composer',
        targets:
          proposalTargetsRef.current.get(prepared.planId) ?? targetsForUncommittedJoyCodeActivity(),
        autoOpenTarget: false,
        canStop: false,
      });
      // Name the affected Look instance id(s) in the thread so a follow-up agent
      // turn ("now soften the entrance") can target them via conversation
      // context without the raw ids being exposed through the Worker boundary.
      const stagedLookIds = Object.keys(
        preparedChanges.getPreviewDraft(prepared.changeSetId)?.lookInstances?.instances ?? {},
      );
      appendMessage(
        threadId,
        'assistant',
        `JOY prepared a reversible Look change (${result.operationCount} operation(s)). Review the live preview before applying.${
          stagedLookIds.length > 0 ? ` Look instance(s): ${stagedLookIds.join(', ')}.` : ''
        }`,
      );
    } catch (error) {
      if (recipeRunScopeRef.current?.runId !== scope.runId) return;
      appendFailure(
        threadId,
        joyCodeKeyForThrown(error),
        joyCodeCodeOfThrown(error),
        failedAgentLook,
      );
      cancelRecipeInvocation(scope.runId, 'Look run failed.');
      setAgentPhase('failed');
      dispatchTerminalPresence(scope.runId, 'failed', 'Look run failed — returning to Joy Code');
      if (activeModelRunIdRef.current === scope.runId) activeModelRunIdRef.current = undefined;
    } finally {
      coordinator.finish(turnLease, 'completed');
      if (activeTurnLeaseRef.current === turnLease) activeTurnLeaseRef.current = undefined;
      setLookRunningId((current) => (current === AGENT_LOOK_RUN_ID ? undefined : current));
      if (recipeInvocationRef.current?.scope.runId === scope.runId) {
        const lifecycle = runController.getSnapshot().run;
        if (lifecycle?.scope.runId !== scope.runId || lifecycle.state !== 'awaiting-approval')
          finishRecipeInvocation(scope.runId);
      }
    }
  }

  useEffect(() => {
    if (modelCommitting || modelView?.expiresAt === undefined) return;
    const timeout = setTimeout(
      () => {
        if (preparedChanges.getView(modelView.changeSetId))
          rejectModelDraft(
            'The stock preview expired. Request a new preview to apply these clips.',
          );
      },
      Math.max(0, modelView.expiresAt - Date.now()),
    );
    return () => clearTimeout(timeout);
  });

  function rejectModelDraft(message = 'JOY preview rejected. No edits were applied.') {
    const prepared = modelView;
    if (prepared === undefined) return;
    const sourceRunId = sourceRunIdForPreparedPlan(prepared.planId);
    const current = runController.getSnapshot().run;
    if (current?.scope.runId === sourceRunId && current.state === 'committing') return;
    const recipeCancelled = cancelRecipeInvocation(sourceRunId, message);
    activeModelRunIdRef.current = undefined;
    if (!recipeCancelled) {
      cancelRunLifecycle(sourceRunId, message);
      void joyAgentEngineClient?.cancel(sourceRunId);
      discardPreparedModelChange(sourceRunId);
    }
    setAgentPhase('cancelled');
    appendMessage(activeThread.id, 'assistant', message);
    dispatchStopPresence(sourceRunId);
  }

  useEffect(() => {
    if (
      !canApproveModelDraft ||
      modelView === undefined ||
      latestSettingsRef.current.executionMode !== 'full-auto-limited'
    ) {
      return;
    }
    if (autoAppliedChangeSetRef.current === modelView.changeSetId) return;
    const isReversibleLocal =
      modelView.externalEffects.length === 0 &&
      modelView.consentScopes.every((scope) => scope === 'local-project-write');
    const decision = approvalEngine.evaluateStep(
      {
        id: modelView.changeSetId,
        description: 'Auto-apply eligible reversible project edit',
        mode: 'command',
        tool: 'apply_prepared_edit',
        arguments: { changeSetId: modelView.changeSetId, planId: modelView.planId },
        dependsOn: [],
        expectedChange: modelView.groups.map((group) => group.summary).join('; '),
        preconditions: [],
        requiresConfirmation: !isReversibleLocal,
      },
      agentContext,
      {
        capabilities:
          modelView.externalEffects.length > 0
            ? ['timeline.write', 'provider.spend']
            : ['timeline.write'],
        isReversible: isReversibleLocal,
      },
    );
    if (decision.decision !== 'auto-approved') return;
    const sourceRunId = sourceRunIdForPreparedPlan(modelView.planId);
    if (
      activeRevocationGuardRef.current?.runId === sourceRunId &&
      activeRevocationGuardRef.current.isRevoked(['timeline.write'])
    ) {
      return;
    }
    autoAppliedChangeSetRef.current = modelView.changeSetId;
    void applyModelDraft({ autoApprovedByPolicy: true });
  });

  async function applyModelDraft(options?: { readonly autoApprovedByPolicy?: boolean }) {
    const changeSetId = modelChangeSetIdRef.current;
    const prepared = changeSetId === undefined ? undefined : preparedChanges.getView(changeSetId);
    if (changeSetId === undefined || prepared === undefined || !canApproveModelDraft) return;
    const previewDraftForCard = preparedChanges.getPreviewDraft(changeSetId);
    const beforeTimelineForCard = session.timelineProject;
    const beforeVisualForCard = session.visualProject;
    const beforeRevisionForCard = String(session.projectRevisionId);
    const sourceRunId = sourceRunIdForPreparedPlan(prepared.planId);
    const activeGuard =
      activeRevocationGuardRef.current?.runId === sourceRunId
        ? activeRevocationGuardRef.current
        : undefined;
    if (activeGuard !== undefined && activeGuard.isRevoked(['timeline.write'])) {
      cancelRunLifecycle(sourceRunId, 'JOY run was revoked before applying edits.');
      setAgentPhase('cancelled');
      return;
    }
    const isReversibleLocal =
      prepared.externalEffects.length === 0 &&
      prepared.consentScopes.every((scope) => scope === 'local-project-write');
    const draftStep = {
      id: prepared.changeSetId,
      description: 'Apply prepared project edit',
      mode: 'command' as const,
      tool: 'apply_prepared_edit',
      arguments: { changeSetId: prepared.changeSetId, planId: prepared.planId },
      dependsOn: [],
      expectedChange: prepared.groups.map((group) => group.summary).join('; '),
      preconditions: [],
      requiresConfirmation: !isReversibleLocal,
    };
    const draftScope = {
      capabilities:
        prepared.externalEffects.length > 0
          ? (['timeline.write', 'provider.spend'] as const)
          : (['timeline.write'] as const),
      isReversible: isReversibleLocal,
    };
    const approvalDecision = approvalEngine.evaluateStep(draftStep, agentContext, draftScope);
    if (approvalDecision.decision === 'blocked') {
      appendMessage(
        activeThread.id,
        'assistant',
        'Current safety policy blocks applying this edit.',
      );
      return;
    }
    if (options?.autoApprovedByPolicy === true && approvalDecision.decision !== 'auto-approved') {
      return;
    }
    const lifecycleRecord = runController.getSnapshot().run;
    const lifecycleRun =
      lifecycleRecord?.scope.runId === sourceRunId && lifecycleRecord.state === 'awaiting-approval'
        ? { runId: lifecycleRecord.scope.runId, epoch: lifecycleRecord.scope.epoch }
        : undefined;
    if (lifecycleRun === undefined) return;
    const releaseApprovedWrite = nativeApprovalRequired
      ? nativeApproval?.beginApprovedWrite()
      : undefined;
    if (nativeApprovalRequired && releaseApprovedWrite === undefined) {
      appendMessage(
        activeThread.id,
        'assistant',
        'The saved project is busy. Wait for it to finish saving, then apply the preview again.',
      );
      return;
    }
    const commitAccepted = acceptRunLifecycle(lifecycleRun, 'committing', {
      display: 'JOY is applying the approved edit.',
    });
    if (commitAccepted?.accepted !== true) {
      releaseApprovedWrite?.();
      return;
    }
    const nativeStop = nativeApprovalRequired ? new AbortController() : undefined;
    if (nativeStop !== undefined)
      nativeApprovalStopRef.current = { runId: sourceRunId, controller: nativeStop };
    const finishApprovedWrite = () => {
      if (nativeStop !== undefined && nativeApprovalStopRef.current?.controller === nativeStop)
        nativeApprovalStopRef.current = undefined;
      releaseApprovedWrite?.();
    };
    const recordNativeOutcome = (
      state: 'cancelled' | 'completed' | 'failed' | 'interrupted',
      display: string,
    ) => {
      const current = runController.getSnapshot().run;
      if (
        !mountedForNativeApproval.current ||
        latestProjectIdRef.current !== project.id ||
        preparedScopeRef.current.session !== session ||
        preparedScopeRef.current.epoch !== prepared.sessionEpoch ||
        current?.scope.runId !== lifecycleRun.runId ||
        current.scope.epoch !== lifecycleRun.epoch
      )
        return;
      const version = Math.max(1, current.changeSetVersion);
      const accepted = acceptRunLifecycle(lifecycleRun, state, {
        display,
        ...(state === 'completed'
          ? {
              changeSetVersion: version,
              artifacts: [{ kind: 'execution-receipt', id: prepared.executionId, version }],
            }
          : {}),
      });
      if (accepted?.accepted !== true) return;
      discardPreparedModelChange(sourceRunId);
      if (activeModelRunIdRef.current === sourceRunId) activeModelRunIdRef.current = undefined;
      if (!nativeStop?.signal.aborted) void joyAgentEngineClient?.cancel(sourceRunId);
      finishRecipeInvocation(sourceRunId);
      const phase = state === 'interrupted' ? 'failed' : state;
      setAgentPhase(phase);
      appendMessage(activeThread.id, 'assistant', display);
      dispatchTerminalPresence(sourceRunId, phase, display);
    };
    const recordStoppedBeforeSave = () =>
      recordNativeOutcome('cancelled', 'JOY run cancelled before the edit was saved.');
    const recordSavedWithoutProjection = () =>
      recordNativeOutcome(
        'completed',
        'The approved edit was saved. Reopen the project to recover the updated draft.',
      );
    const recordUnconfirmedSave = () =>
      recordNativeOutcome(
        'interrupted',
        'The approved save could not be confirmed. Reopen the project to check the saved receipt.',
      );
    setAgentPhase('applying');
    const approvedTargets = (proposalTargetsRef.current.get(prepared.planId) ?? []).filter(
      (target) => target.panelId !== 'agent',
    );
    const reducedMotion =
      typeof window !== 'undefined' &&
      typeof window.matchMedia === 'function' &&
      window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    const stepDelayMs = reducedMotion ? 0 : 180;
    const waitCancelableStep = (ms: number): Promise<boolean> =>
      new Promise((resolve) => {
        const timerId = window.setTimeout(() => {
          handoffTimersRef.current.delete(timerId);
          resolve(
            latestProjectIdRef.current === project.id &&
              !nativeStop?.signal.aborted &&
              activeGuard?.isRevoked(['timeline.write']) !== true,
          );
        }, ms);
        handoffTimersRef.current.add(timerId);
      });
    for (let index = 0; index < approvedTargets.length; index += 1) {
      if (
        latestProjectIdRef.current !== project.id ||
        nativeStop?.signal.aborted ||
        activeGuard?.isRevoked(['timeline.write']) === true
      ) {
        finishApprovedWrite();
        if (nativeStop?.signal.aborted) {
          recordStoppedBeforeSave();
          return;
        }
        cancelRunLifecycle(sourceRunId, 'JOY run was revoked before applying edits.');
        setAgentPhase('cancelled');
        dispatchTerminalPresence(sourceRunId, 'cancelled', 'Run revoked — returning to Joy Code');
        return;
      }
      const target = approvedTargets[index]!;
      const surface = semanticSurfaceForTarget(target);
      const stepLabel = `Applying approved edits in ${semanticSurfaceSpec(surface).label}`;
      if (presenceBridgeRef.current?.runId === sourceRunId) {
        presenceBridgeRef.current.emitActivity({
          revision: session.historyCursorSequence,
          phase: 'applying',
          stepLabel,
          operationKind: 'prepared.apply',
          targetSurface: surface,
          targets: [target],
          autoOpenTarget: true,
          canStop: true,
        });
      } else {
        agentPresenceStore?.dispatch({
          protocolVersion: 1,
          projectId: project.id,
          runId: sourceRunId,
          seq: Math.max(0, (agentPresenceStore?.getState().seq ?? -1) + 1),
          at: new Date().toISOString(),
          revision: session.historyCursorSequence,
          kind: 'activity',
          phase: 'applying',
          targets: [target],
          stepLabel,
          operationKind: 'prepared.apply',
          targetSurface: surface,
          autoOpenTarget: true,
          canStop: true,
        });
      }
      const stillActive = await waitCancelableStep(stepDelayMs);
      if (!stillActive) {
        finishApprovedWrite();
        if (nativeStop?.signal.aborted) {
          recordStoppedBeforeSave();
          return;
        }
        cancelRunLifecycle(sourceRunId, 'JOY run was cancelled while stepping targets.');
        setAgentPhase('cancelled');
        dispatchTerminalPresence(sourceRunId, 'cancelled', 'Run cancelled — returning to Joy Code');
        return;
      }
    }
    let outcome: PreparedJoyCodeApplyOutcome;
    try {
      const authority = currentPreparedAuthority(prepared.hostRunId);
      if (nativeApprovalRequired) {
        if (nativeApproval === undefined || nativeApprovalBase === undefined) return;
        const { host } = nativeApproval;
        const policy = canonicalJson(authority.policy);
        const isRunCurrent = () => {
          const live = runController.getSnapshot().run;
          return (
            mountedForNativeApproval.current &&
            modelChangeSetIdRef.current === changeSetId &&
            preparedScopeRef.current.session === session &&
            preparedScopeRef.current.epoch === authority.sessionEpoch &&
            live?.scope.runId === lifecycleRun.runId &&
            live.scope.epoch === lifecycleRun.epoch &&
            live.state === 'committing'
          );
        };
        const canDispatch = () =>
          !nativeStop?.signal.aborted &&
          isRunCurrent() &&
          session.projectRevisionId === authority.revision &&
          canonicalJson(latestSettingsRef.current) === policy &&
          !(activeGuard?.isRevoked(['timeline.write']) === true);
        const executeNativeStep = async (
          commitIfActive?: <R>(
            fn: () => R,
          ) => { readonly committed: true; readonly value: R } | { readonly committed: false },
        ): Promise<PreparedJoyCodeApplyOutcome> => {
          const { commitApprovedJoyCodeNativeEdit } =
            await import('./joy-code-native-edit-coordinator.js');
          if (!canDispatch()) {
            if (nativeStop?.signal.aborted) {
              recordStoppedBeforeSave();
              throw new NativeOutcomeHandledError();
            }
            if (activeGuard?.isRevoked(['timeline.write']) === true) {
              throw new Error('JOY_CODE_CANCELLED_BEFORE_COMMIT');
            }
            recordNativeOutcome(
              'failed',
              'The active review changed. Review a fresh preview before applying.',
            );
            throw new NativeOutcomeHandledError();
          }
          const approval = preparedChanges.approve(prepared.changeSetId, authority);
          const committed = await commitApprovedJoyCodeNativeEdit({
            runner: modelRunnerRef.current,
            session,
            preparedChanges,
            approval,
            authority,
            nativeProjectId: nativeApproval.catalogProjectId,
            nativeBaseRevision: nativeApprovalBase.nativeRevision,
            isCurrent: canDispatch,
            assertNativeBinding: (source, native, bundle) =>
              host.assertNativeBinding(source, native, bundle),
            submit: (request) => {
              if (commitIfActive === undefined)
                return host.submit(request, canDispatch, nativeStop?.signal);
              const gate = commitIfActive(() =>
                host.submit(request, canDispatch, nativeStop?.signal),
              );
              if (!gate.committed) {
                return Promise.resolve({ kind: 'cancelled' as const });
              }
              return gate.value;
            },
            confirmCurrentNativeHead: (receipt) => host.confirmCurrentNativeHead(receipt),
            onBrowserProjected: (revision) => {
              if (!isRunCurrent() || session.projectRevisionId !== revision) return;
              projectedApprovalRef.current = { changeSetId, revision };
              sessionScopeRef.current = { projectId: project.id, session, revision };
            },
          });
          if (committed.kind === 'applied') {
            const accepted = await nativeApproval.acceptProjectedHead(
              committed.request.bundle,
              committed.receipt.resultingRevision,
              () => {
                const live = runController.getSnapshot().run;
                return (
                  mountedForNativeApproval.current &&
                  preparedScopeRef.current.session === session &&
                  preparedScopeRef.current.epoch === authority.sessionEpoch &&
                  live?.scope.runId === lifecycleRun.runId &&
                  live.scope.epoch === lifecycleRun.epoch &&
                  (live.state === 'committing' || live.state === 'cancel-requested') &&
                  session.projectRevisionId === committed.browser.revisionId
                );
              },
            );
            if (!accepted || session.projectRevisionId !== committed.browser.revisionId) {
              recordSavedWithoutProjection();
              throw new NativeOutcomeHandledError();
            }
            if (nativeStop?.signal.aborted) {
              recordNativeOutcome(
                'completed',
                'The approved edit was saved and verified before Stop took effect.',
              );
              throw new NativeOutcomeHandledError();
            }
            if (!isRunCurrent()) {
              throw new NativeOutcomeHandledError();
            }
            return { result: committed.browser, recoveredFromReceipt: false };
          }
          if (committed.kind === 'replayed') {
            if (nativeStop?.signal.aborted) {
              recordNativeOutcome(
                'completed',
                'This approved edit was already committed and verified.',
              );
              throw new NativeOutcomeHandledError();
            }
            if (!isRunCurrent()) {
              throw new NativeOutcomeHandledError();
            }
            const receipt = getDurableReceiptForPreparedChange(session, prepared);
            if (receipt === undefined)
              throw new Error('JOY_CODE_VERIFICATION_FAILED: missing durable receipt');
            return {
              result: { applied: false, replayed: true, revisionId: committed.revisionId, receipt },
              recoveredFromReceipt: false,
            };
          }
          if (committed.kind === 'projection-pending') {
            recordSavedWithoutProjection();
          } else if (committed.kind === 'not-committed' && committed.result.kind === 'stale') {
            recordNativeOutcome(
              'failed',
              'The saved revision changed. Reopen the project to review a fresh preview.',
            );
          } else if (
            committed.kind === 'cancelled' ||
            (committed.kind === 'not-committed' && committed.result.kind === 'cancelled')
          ) {
            if (nativeStop?.signal.aborted) recordStoppedBeforeSave();
            else if (activeGuard?.isRevoked(['timeline.write']) === true)
              throw new Error('JOY_CODE_CANCELLED_BEFORE_COMMIT');
            else
              recordNativeOutcome(
                'failed',
                'The active review changed. Review a fresh preview before applying.',
              );
          } else {
            recordUnconfirmedSave();
          }
          throw new NativeOutcomeHandledError();
        };

        if (activeGuard !== undefined) {
          try {
            const guarded = await activeGuard.dispatchStep({
              step: draftStep,
              scope: draftScope,
              idempotencyKey: prepared.changeSetId,
              confirmed: options?.autoApprovedByPolicy !== true,
              undo: {
                undoEntryId: `policy-step-${prepared.executionId}`,
                inverseOperation: 'restore-prior-revision',
                revisionBefore: session.historyCursorSequence,
                get revisionAfter() {
                  return latestSessionRef.current.historyCursorSequence;
                },
              },
              execute: ({ commitIfActive }) => executeNativeStep(commitIfActive),
            });
            if (!guarded.applied) {
              if (nativeStop?.signal.aborted) recordStoppedBeforeSave();
              else if (guarded.status === 'aborted-revoked') {
                cancelRunLifecycle(sourceRunId, 'JOY run was revoked before applying edits.');
                setAgentPhase('cancelled');
                dispatchTerminalPresence(
                  sourceRunId,
                  'cancelled',
                  'Run revoked — returning to Joy Code',
                );
              }
              return;
            }
            outcome = guarded.result;
          } catch (nativeErr) {
            if (nativeErr instanceof NativeOutcomeHandledError) return;
            throw nativeErr;
          }
        } else {
          try {
            outcome = await executeNativeStep();
          } catch (nativeErr) {
            if (nativeErr instanceof NativeOutcomeHandledError) return;
            throw nativeErr;
          }
        }
      } else {
        if (activeGuard !== undefined && activeGuard.isRevoked(['timeline.write'])) {
          cancelRunLifecycle(sourceRunId, 'JOY run was revoked before applying edits.');
          setAgentPhase('cancelled');
          dispatchTerminalPresence(sourceRunId, 'cancelled', 'Run revoked — returning to Joy Code');
          return;
        }
        if (activeGuard !== undefined) {
          const guarded = await activeGuard.dispatchStep({
            step: draftStep,
            scope: draftScope,
            idempotencyKey: prepared.changeSetId,
            confirmed: options?.autoApprovedByPolicy !== true,
            undo: {
              undoEntryId: `policy-step-${prepared.executionId}`,
              inverseOperation: 'restore-prior-revision',
              revisionBefore: session.historyCursorSequence,
              get revisionAfter() {
                return latestSessionRef.current.historyCursorSequence;
              },
            },
            execute: ({ commitIfActive }) => {
              const gate = commitIfActive(() =>
                applyPreparedJoyCodeChange({
                  session,
                  preparedChanges,
                  prepared,
                  authority,
                  runner: modelRunnerRef.current,
                }),
              );
              if (!gate.committed) {
                throw new Error('JOY_CODE_CANCELLED_BEFORE_COMMIT');
              }
              return gate.value;
            },
          });
          if (!guarded.applied) {
            if (guarded.status === 'aborted-revoked') {
              cancelRunLifecycle(sourceRunId, 'JOY run was revoked before applying edits.');
              setAgentPhase('cancelled');
              dispatchTerminalPresence(
                sourceRunId,
                'cancelled',
                'Run revoked — returning to Joy Code',
              );
            }
            return;
          }
          outcome = guarded.result;
        } else {
          outcome = applyPreparedJoyCodeChange({
            session,
            preparedChanges,
            prepared,
            authority,
            runner: modelRunnerRef.current,
          });
        }
      }
    } catch (error) {
      if (nativeStop?.signal.aborted) {
        recordUnconfirmedSave();
        return;
      }
      if (
        nativeApprovalRequired &&
        (!mountedForNativeApproval.current || modelChangeSetIdRef.current !== changeSetId)
      )
        return;
      if (isTerminalPreparedChangeError(error)) {
        discardPreparedModelChange(sourceRunId);
        if (activeModelRunIdRef.current === sourceRunId) activeModelRunIdRef.current = undefined;
        void joyAgentEngineClient?.cancel(sourceRunId);
      }
      finishRecipeInvocation(sourceRunId);
      if (lifecycleRun !== undefined)
        acceptRunLifecycle(lifecycleRun, 'failed', { display: 'JOY apply failed safely.' });
      setAgentPhase('failed');
      dispatchTerminalPresence(sourceRunId, 'failed', 'Apply failed — returning to Joy Code');
      appendFailure(activeThread.id, joyCodeKeyForThrown(error), joyCodeCodeOfThrown(error));
      return;
    } finally {
      if (projectedApprovalRef.current?.changeSetId === changeSetId)
        projectedApprovalRef.current = undefined;
      finishApprovedWrite();
    }
    const applied = outcome.result;
    // Derive the next-turn targets from the host's verified receipt and the
    // just-read-back canonical documents. This never preserves prompt/model
    // text or guessed identifiers in the durable project conversation.
    const entityReferenceDerivation = deriveJoyAgentConversationEntityReferences(applied.receipt, {
      timeline: session.timelineProject,
      visual: session.visualProject,
    });
    setConversation((current) =>
      setJoyCodeConversationEntityReferences(
        current,
        entityReferenceDerivation.references,
        new Date().toISOString(),
      ),
    );
    const rawChangeSetVersion = runController.getSnapshot().run?.changeSetVersion ?? 0;
    const lifecycleVersion = rawChangeSetVersion > 0 ? rawChangeSetVersion : 1;
    if (lifecycleRun !== undefined)
      acceptRunLifecycle(lifecycleRun, 'verifying', {
        display: 'JOY is verifying the durable edit receipt.',
        changeSetVersion: lifecycleVersion,
        artifacts: [
          {
            kind: 'execution-receipt',
            id: applied.receipt.executionId,
            version: lifecycleVersion,
          },
        ],
      });
    sessionScopeRef.current = {
      ...sessionScopeRef.current,
      revision: latestSessionRef.current.projectRevisionId,
    };
    if (!applied.replayed || outcome.recoveredFromReceipt) {
      if (session.visualProject.audio !== undefined) {
        onQcAudioApplied?.(audioStateFromProject(session.visualProject));
      }
      onProjectRevision?.();
    }
    const completionMessageId = makeJoyCodeId('message');
    if (!applied.replayed) {
      const committedDetails = buildJoyCodeEditBeforeAfterDetails({
        beforeTimeline: beforeTimelineForCard,
        beforeVisual: beforeVisualForCard,
        afterTimeline: session.timelineProject,
        ...(previewDraftForCard?.timeline === undefined
          ? {}
          : { afterTimelineTransaction: previewDraftForCard.timeline }),
        afterVisual: previewDraftForCard?.document ?? session.visualProject,
        groups: prepared.groups,
      });
      const committedHistorySequence = latestSessionRef.current.historyCursorSequence;
      const receiptHistoryMatch =
        typeof applied.receipt.undoEntryId === 'string'
          ? /^history-(\d+)$/u.exec(applied.receipt.undoEntryId)
          : null;
      const committedHistoryEntryId =
        committedHistorySequence > 0
          ? receiptHistoryMatch !== null &&
            Number(receiptHistoryMatch[1]) === committedHistorySequence
            ? applied.receipt.undoEntryId!
            : `history-${committedHistorySequence}`
          : '';
      const policyStepId =
        typeof applied.receipt.undoEntryId === 'string' &&
        receiptHistoryMatch === null &&
        applied.receipt.undoEntryId.length > 0
          ? applied.receipt.undoEntryId
          : draftStep.id;
      committedReceiptBindingsRef.current.set(
        applied.receipt.executionId,
        Object.freeze({
          policyStepId,
          executionId: applied.receipt.executionId,
          projectId: project.id,
          writerOwnerId: latestSessionRef.current.timelineProject.id,
          operationDigest: applied.receipt.operationDigest,
          baseRevision: beforeRevisionForCard,
          resultRevision: String(applied.receipt.resultRevision),
          committedHistoryEntryId,
          committedHistorySequence,
          persistenceState: 'durable' as const,
        }),
      );
      setCommittedEdits((current) => [
        ...current,
        {
          threadId: activeThread.id,
          executionId: applied.receipt.executionId,
          messageId: completionMessageId,
          title: prepared.groups.map((group) => group.summary).join(' · ') || 'Approved JOY edit',
          beforeRevision: beforeRevisionForCard,
          resultRevision: String(applied.receipt.resultRevision),
          details: committedDetails,
        },
      ]);
    }
    const completionTargets = proposalTargetsRef.current.get(prepared.planId) ?? [
      { panelId: 'agent', sectionId: 'composer' },
    ];
    setConversation((current) =>
      addJoyCodeConversationMessage(current, {
        id: completionMessageId,
        role: 'assistant',
        ...(!applied.replayed && prepared.groups.length > 0 && prepared.groups.length <= 16
          ? {
              parts: [
                {
                  kind: 'edit-receipt' as const,
                  version: 1 as const,
                  changes: prepared.groups.map((group) => group.kind),
                },
              ],
            }
          : {}),
        body: outcome.recoveredFromReceipt
          ? 'JOY edit was committed. Its completion response was interrupted, but the saved receipt was confirmed; no new edit or Undo entry was created.'
          : applied.replayed
            ? 'This JOY edit was already committed and confirmed from its saved receipt; no new edit or Undo entry was created.'
            : 'Approved and applied. The edit was read back successfully.',
        createdAt: new Date().toISOString(),
      }),
    );
    activeModelRunIdRef.current = undefined;
    discardPreparedModelChange(sourceRunIdForPreparedPlan(prepared.planId));
    finishRecipeInvocation(sourceRunId);
    setAgentPhase('completed');
    if (lifecycleRun !== undefined)
      acceptRunLifecycle(lifecycleRun, 'completed', {
        display: 'JOY edit committed and verified.',
        changeSetVersion: lifecycleVersion,
        artifacts: [
          {
            kind: 'verification',
            id: applied.receipt.resultRevision,
            version: lifecycleVersion,
          },
        ],
      });
    void joyAgentEngineClient?.cancel(sourceRunIdForPreparedPlan(prepared.planId));
    const completedRunId = sourceRunIdForPreparedPlan(prepared.planId);
    if (presenceBridgeRef.current?.runId === completedRunId) {
      presenceBridgeRef.current.emitTerminal({
        status: 'completed',
        revision: session.historyCursorSequence,
        stepLabel: 'Approved edits applied — returning to Joy Code',
        operationKind: 'run.complete',
        targets: completionTargets,
      });
    } else {
      agentPresenceStore?.dispatch({
        protocolVersion: 1,
        projectId: project.id,
        runId: completedRunId,
        seq: Math.max(0, (agentPresenceStore?.getState().seq ?? -1) + 1),
        at: new Date().toISOString(),
        revision: session.historyCursorSequence,
        kind: 'completed',
        phase: 'completed',
        targets: completionTargets,
        stepLabel: 'Approved edits applied — returning to Joy Code',
        operationKind: 'run.complete',
        targetSurface: 'composer',
        autoOpenTarget: false,
        canStop: false,
      });
    }
    const completedTimer = window.setTimeout(
      () => agentPresenceStore?.completeHandoff(completedRunId),
      1200,
    );
    handoffTimersRef.current.add(completedTimer);
  }

  function isTerminalPreparedChangeError(error: unknown): boolean {
    if (!(error instanceof Error)) return false;
    return /(?:JOY_AGENT_(?:APPROVAL_EXPIRED|PERMISSION_DENIED)|JOY_CODE_(?:APPROVAL|PREPARED_CHANGE|POLICY_CHANGED|STALE_REVISION|EXECUTION_CONFLICT|VERIFICATION_FAILED)|PERSISTENCE_(?:RECOVERY_REQUIRED|ATOMIC_ROLLBACK_PENDING))/.test(
      error.message,
    );
  }

  async function executePending(manualApprovalGranted: boolean) {
    if (pending === undefined) return;
    if (pending.qcRepair !== undefined) {
      const approved = manualApprovalGranted && pending.approval.decision === 'requires-manual';
      auditRef.current.record({
        planId: pending.plan.planId,
        action: approved ? 'plan-approved' : 'plan-rejected',
        userId: 'local-owner',
        metadata: { round: pending.qcRepair.round, source: 'qc-repair-card' },
      });
      setPending(undefined);
      clearAgentPreviewForSourceRun(pending.runId);
      pending.qcRepair.resolve(approved);
      return;
    }
    const { threadId, intent, plan: agentPlan, baseRevision, baseProject } = pending;
    if (intent === undefined) return;
    agentPresenceStore?.dispatch({
      protocolVersion: 1,
      projectId: project.id,
      runId: pending.runId,
      seq: Math.max(2, (agentPresenceStore?.getState().seq ?? -1) + 1),
      at: new Date().toISOString(),
      revision: session.historyCursorSequence,
      kind: 'activity',
      phase: 'applying',
      targets: [{ panelId: 'timeline', sectionId: 'timeline' }],
      stepLabel: 'Applying edit in Timeline',
      operationKind: 'plan.apply',
      targetSurface: 'timeline',
      autoOpenTarget: true,
      canStop: true,
    });
    auditRef.current.record({
      planId: agentPlan.planId,
      action: 'execution-started',
      userId: 'local-owner',
    });
    let atomic: AtomicRunResult;
    try {
      atomic = runPlanAtomically(agentPlan, {
        registry,
        approvalEngine,
        actor: AGENT_ACTOR,
        projectId: baseProject.id,
        baseRevision,
        baseProject,
        contextFor: (staged) => buildEditorContext(staged),
        currentRevision: () => session.projectRevisionId,
        idempotency: session.agentIdempotency,
        ...(manualApprovalGranted
          ? {
              manualApproval: {
                planId: agentPlan.planId,
                approvedAt: new Date().toISOString(),
              },
            }
          : {}),
        commit: (transaction) => {
          const result = agentContext.dispatch?.dispatchTimeline(
            transaction.commands,
            transaction.label,
          ) ?? {
            success: false,
            error: 'no command bus bound to this panel',
          };
          if (result.success) {
            sessionScopeRef.current = {
              ...sessionScopeRef.current,
              revision: latestSessionRef.current.projectRevisionId,
            };
          }
          return result;
        },
      });
    } catch (error) {
      if (!(error instanceof RevisionConflictError)) throw error;
      auditRef.current.record({
        planId: agentPlan.planId,
        action: 'execution-failed',
        userId: 'local-owner',
        error: error.message,
      });
      // The thrown text is never shown: its run code (or the generic entry) picks the card.
      // A failed execution is not retried: the plan already ran, so Dismiss only.
      const failureKey = joyCodeKeyForThrown(error);
      const failedResult: ExecutionResult = {
        planId: agentPlan.planId,
        success: false,
        transactionLabel: '',
        stepResults: [],
        aggregateDiff: {
          clipsCreated: 0,
          clipsModified: 0,
          clipsDeleted: 0,
          tracksAffected: [],
          timeRangesAffected: [],
          effectsAdded: 0,
          captionsAdded: 0,
          jobsRequired: 0,
          summary: 'not applied',
        },
        durationMs: 0,
        errors: [failureKey],
        warnings: [],
        rollbackAvailable: false,
      };
      appendFailure(threadId, failureKey, joyCodeCodeOfThrown(error));
      updateThreadStatus(threadId, 'failed');
      setPending(undefined);
      setLastRun({
        threadId,
        intent,
        plan: agentPlan,
        executionResult: failedResult,
        failureKey,
      });
      dispatchTerminalPresence(
        pending.runId,
        'failed',
        'Plan execution conflict — returning to Joy Code',
      );
      return;
    }
    const executionResult = toExecutionResult(atomic);
    auditRef.current.record({
      planId: agentPlan.planId,
      action: executionResult.success ? 'execution-completed' : 'execution-failed',
      userId: 'local-owner',
      ...(executionResult.errors[0] !== undefined && { error: executionResult.errors[0] }),
      metadata: { transactionLabel: executionResult.transactionLabel },
    });
    // Each engine error maps to a table key; the chat and the last-run card show that entry only.
    const failureKey = executionResult.success
      ? undefined
      : joyCodeKeyForExecutionErrors(executionResult.errors);
    if (failureKey === undefined) {
      appendMessage(
        threadId,
        'assistant',
        `“${intent.label}” was applied to the timeline as one atomic transaction.`,
      );
    } else {
      appendFailure(threadId, failureKey);
    }
    updateThreadStatus(threadId, executionResult.success ? 'completed' : 'failed');
    setPending(undefined);
    setLastRun({
      threadId,
      intent,
      plan: agentPlan,
      executionResult,
      ...(failureKey === undefined ? {} : { failureKey }),
    });
    clearAgentPreviewForSourceRun(pending.runId);
    agentPresenceStore?.dispatch({
      protocolVersion: 1,
      projectId: project.id,
      runId: pending.runId,
      seq: Math.max(3, (agentPresenceStore?.getState().seq ?? -1) + 1),
      at: new Date().toISOString(),
      revision: session.historyCursorSequence,
      kind: executionResult.success ? 'completed' : 'failed',
      phase: executionResult.success ? 'completed' : 'failed',
      targets: [{ panelId: 'timeline', sectionId: 'timeline' }],
      stepLabel: executionResult.success
        ? 'Applied edit — returning to Joy Code'
        : 'Plan execution failed',
      operationKind: executionResult.success ? 'run.complete' : 'run.fail',
      targetSurface: 'composer',
      autoOpenTarget: false,
      canStop: false,
      ...(executionResult.success ? {} : { errorCode: 'JOY_AGENT_INVALID_PROPOSAL' as const }),
    });
    const completedPendingRunId = pending.runId;
    scheduleTrackedHandoff(completedPendingRunId, 800);
  }

  function saveLastRunAsWorkflow() {
    if (lastRun === undefined || !lastRun.executionResult.success) return;
    const recorded = saveWorkflow(session, lastRun.plan, storage);
    auditRef.current.record({
      planId: lastRun.plan.planId,
      action: 'workflow-saved',
      userId: 'local-owner',
      metadata: { workflowId: recorded.workflow.id },
    });
    appendMessage(lastRun.threadId, 'assistant', `Saved as workflow ${recorded.workflow.id}.`);
    setLastRun({ ...lastRun, savedWorkflowId: recorded.workflow.id });
  }

  const pendingChanges = useMemo(() => {
    if (pending === undefined || pending.qcRepair !== undefined) return [];
    return extractPendingChanges(pending.plan, project);
  }, [pending, project]);
  const isThinking = thinkingThreadId !== undefined && thinkingThreadId === activeThread?.id;
  const composerPresenceActive = presenceState.targets.some(
    (target) => target.panelId === 'agent' && target.sectionId === 'composer',
  );
  const liveAgentPhase =
    agentPhaseForLifecycleState(runLifecycle.state) ??
    agentPhase ??
    (composerPresenceActive || presenceState.terminalTarget?.panelId === 'agent'
      ? presenceState.phase === 'idle'
        ? undefined
        : presenceState.phase
      : agentPhaseForLifecycleState(runLifecycle.state));
  const liveAgentBusy =
    liveAgentPhase !== undefined &&
    liveAgentPhase !== 'completed' &&
    liveAgentPhase !== 'failed' &&
    liveAgentPhase !== 'cancelled';
  const isProcessing =
    runLifecycle.state === 'cancel-requested' ||
    ((isThinking || liveAgentBusy) &&
      liveAgentPhase !== 'awaiting-approval' &&
      liveAgentPhase !== 'completed' &&
      liveAgentPhase !== 'failed' &&
      liveAgentPhase !== 'cancelled');
  const activeRunId = selectActiveJoyAgentRunId(agentRunId, presenceState, runLifecycle.run);

  const rawAcpLiveForThread =
    activeThread?.id !== undefined ? acpStoreSnapshot.activeByThread[activeThread.id] : undefined;
  const acpLiveTurn =
    rawAcpLiveForThread !== undefined && rawAcpLiveForThread.projectId === project.id
      ? rawAcpLiveForThread
      : undefined;
  const activeAcpThreadId = localActiveAcpThreadId ?? acpLiveTurn?.threadId;
  const acpPendingForActiveThread =
    activeThread?.id !== undefined
      ? acpStoreSnapshot.pendingPermissionByThread[activeThread.id]
      : undefined;
  const acpPendingQueueCount =
    activeThread?.id !== undefined
      ? (acpStoreSnapshot.pendingPermissionCountByThread[activeThread.id] ?? 0)
      : 0;
  const hasApprovalCards =
    generationCostRequest !== undefined ||
    acpPendingForActiveThread !== undefined ||
    (pending !== undefined && pending.threadId === activeThread?.id) ||
    (modelView !== undefined && activeThread !== undefined) ||
    qcFrameConsent !== undefined;
  const hasDecisionCards = hasApprovalCards || observationReviewDisplay !== undefined;
  const activeStepLabel =
    presenceState.runId !== undefined &&
    presenceState.runId === (activeRunId ?? presenceState.runId) &&
    presenceState.status === 'active'
      ? presenceState.stepLabel
      : undefined;
  const activityStatus =
    runLifecycle.state === 'cancel-requested'
      ? 'Stopping…'
      : runLifecycle.state === 'verifying'
        ? 'Verifying…'
        : liveAgentPhase === 'awaiting-approval'
          ? 'Awaiting approval'
          : isProcessing
            ? activeStepLabel !== undefined
              ? activeStepLabel
              : liveAgentPhase === undefined
                ? 'Thinking…'
                : `${liveAgentPhase[0]!.toUpperCase()}${liveAgentPhase.slice(1).replaceAll('-', ' ')}…`
            : observationReviewDisplay !== undefined &&
                observationReviewUi.status === 'transferring'
              ? 'Reviewing images…'
              : hasApprovalCards ||
                  (observationReviewDisplay !== undefined &&
                    (observationReviewUi.status === 'idle' ||
                      observationReviewUi.status === 'consent-required'))
                ? 'Ready for review'
                : undefined;
  const scrollMessagesToEnd = useCallback(() => {
    const messages = messagesScrollRef.current;
    if (messages !== null && isNearBottomRef.current) {
      messages.scrollTop = messages.scrollHeight;
    }
  }, []);

  const acpTurnStartedAtMs = acpLiveTurn?.startedAtMs;
  const acpTurnKey = acpLiveTurn?.reqId;
  const isTurnTimerActive = isProcessing || acpLiveTurn !== undefined;
  const timerRunKey = acpTurnKey ?? activeRunId ?? (isTurnTimerActive ? 'active-turn' : undefined);

  let activeTurnStartedAtMs: number | undefined;
  if (!isTurnTimerActive) {
    if (!hasApprovalCards) {
      activeTurnTimerOriginRef.current = null;
    } else {
      activeTurnStartedAtMs = activeTurnTimerOriginRef.current?.startedAtMs;
    }
  } else if (acpTurnStartedAtMs !== undefined) {
    activeTurnStartedAtMs = acpTurnStartedAtMs;
    activeTurnTimerOriginRef.current = {
      key: acpTurnKey ?? 'acp-turn',
      startedAtMs: acpTurnStartedAtMs,
    };
  } else if (
    activeTurnTimerOriginRef.current !== null &&
    (timerRunKey === undefined ||
      activeTurnTimerOriginRef.current.key === timerRunKey ||
      activeTurnTimerOriginRef.current.key === 'active-turn')
  ) {
    activeTurnStartedAtMs = activeTurnTimerOriginRef.current.startedAtMs;
    if (timerRunKey !== undefined && activeTurnTimerOriginRef.current.key === 'active-turn') {
      activeTurnTimerOriginRef.current = { key: timerRunKey, startedAtMs: activeTurnStartedAtMs };
    }
  } else {
    activeTurnStartedAtMs = Date.now();
    activeTurnTimerOriginRef.current = {
      key: timerRunKey ?? 'active-turn',
      startedAtMs: activeTurnStartedAtMs,
    };
  }

  const livePauseBridge = useMemo(
    () =>
      agentPresenceStore !== undefined
        ? getLivePauseBridgeForStore(agentPresenceStore)
        : createLivePauseSessionBridge(),
    [agentPresenceStore],
  );
  const livePauseBinding = useSyncExternalStore(
    livePauseBridge.subscribe,
    livePauseBridge.getBinding,
    livePauseBridge.getBinding,
  );
  const effectiveContextualPause = contextualPause ?? livePauseBinding;
  const playheadUsRef = useRef(playheadUs);
  playheadUsRef.current = playheadUs;
  const selectedClipIdsRef = useRef(selectedClipIds);
  selectedClipIdsRef.current = selectedClipIds;
  const lastSubmittedPromptRef = useRef<string | undefined>(undefined);
  const hasApprovalCardsRef = useRef(hasApprovalCards);
  hasApprovalCardsRef.current = hasApprovalCards;
  const submitPromptRef = useRef(submitPrompt);
  submitPromptRef.current = submitPrompt;

  useEffect(() => {
    const activeStatus = joyAgentEngineClient?.getStatus();
    const activeAcpForPause =
      activeAcpRunControlRef.current !== null ? acpSelectionStore.getSnapshot() : null;
    const pauseRunId = activeRunId ?? agentRunId ?? activeAcpRunControlRef.current?.reqId;
    if ((isProcessing || hasApprovalCards) && pauseRunId !== undefined) {
      livePauseBridge.syncActiveRun({
        projectId: project.id,
        sessionId: sessionContract.activeSessionId,
        runId: pauseRunId,
        revisionId: session.projectRevisionId,
        workPhase: hasApprovalCards
          ? 'awaitingApproval'
          : liveAgentPhase === 'applying'
            ? 'applying'
            : liveAgentPhase === 'inspecting'
              ? 'reading'
              : 'streaming',
        hasPendingApproval: hasApprovalCards,
        playheadUs: playheadUsRef.current,
        selectedClipIds: selectedClipIdsRef.current,
        activeSurface: presenceState.targetSurface ?? 'composer',
        taskSummary: activityStatus ?? 'Running Joy Code',
        draftStore: activeComposerDraftStore,
        draftScopeKey: activeDraftScopeKey,
        storage,
        providerId:
          activeAcpForPause?.agentId ?? activeStatus?.providerId ?? activeStatus?.provider ?? null,
        modelLabel:
          activeAcpForPause?.modelName ??
          activeAcpForPause?.modelOptionId ??
          activeStatus?.modelId ??
          null,
        reasoningEffort: activeStatus?.reasoningEffort,
        getLatestRevisionId: () => latestSessionRef.current.projectRevisionId,
        getLatestPlayheadUs: () => playheadUsRef.current,
        getLatestSelectedClipIds: () => selectedClipIdsRef.current,
        getLatestCompositionId: () => latestSessionRef.current.timelineProject.rootCompositionId,
        getLatestFps: () => {
          const tl = latestSessionRef.current.timelineProject;
          return tl.compositions[tl.rootCompositionId]?.frameRate;
        },
        getLatestUserSelectionTargets: () => {
          const tl = latestSessionRef.current.timelineProject;
          const comp = tl.compositions[tl.rootCompositionId];
          const compId = comp?.id ?? tl.rootCompositionId;
          return selectedClipIdsRef.current.slice(0, 16).map((clipId) => {
            const ownerTrack = comp?.tracks.find((tr) => tr.clips.some((c) => c.id === clipId));
            return {
              objectId: clipId,
              kind: 'clip' as const,
              occurrencePath: ownerTrack ? [compId, ownerTrack.id, clipId] : [compId, clipId],
            };
          });
        },
        getLatestSourceTimeSample: () => {
          const tl = latestSessionRef.current.timelineProject;
          const comp = tl.compositions[tl.rootCompositionId];
          const primaryId = selectedClipIdsRef.current[0];
          if (!comp || !primaryId) {
            return { available: false as const, reason: 'no-selected-clip' as const };
          }
          const clip = comp.tracks.flatMap((tr) => tr.clips).find((c) => c.id === primaryId);
          if (!clip || clip.kind !== 'video') {
            return { available: false as const, reason: 'unmapped-generator' as const };
          }
          const mappedUs = sourceTimeAtVideoClipTime(clip, playheadUsRef.current);
          if (!Number.isFinite(mappedUs) || mappedUs < 0) {
            return { available: false as const, reason: 'unverified-mapping' as const };
          }
          const retimed =
            clip.timeRemap !== undefined ||
            clip.reversed === true ||
            (clip.playbackRate !== undefined && clip.playbackRate !== 1);
          return {
            available: true as const,
            sourceTimeUs: Math.max(0, Math.trunc(mappedUs)),
            mappingConfidence: retimed
              ? ('verified-retimed' as const)
              : ('verified-exact' as const),
            mediaAssetId: clip.assetId,
          };
        },
        getLatestAgentTargetIds: () => {
          const targets = presenceState.targets ?? [];
          const ids = targets
            .map((t) => t.entity?.id ?? t.sectionId ?? t.panelId)
            .filter((v): v is string => typeof v === 'string' && v.length > 0);
          return ids.length > 0 ? ids : selectedClipIdsRef.current;
        },
        getLatestAgentTargetOccurrencePath: () => {
          const first = presenceState.targets?.[0];
          if (!first) return undefined;
          const tl = latestSessionRef.current.timelineProject;
          const segs = [
            tl.rootCompositionId,
            first.panelId,
            first.sectionId,
            first.entity?.id,
          ].filter((v): v is string => typeof v === 'string' && v.length > 0);
          return segs.length > 0 ? segs : undefined;
        },
        getLatestKnownReceiptIds: () => Array.from(committedReceiptBindingsRef.current.keys()),
        getLatestTargetStatuses: () => {
          const tl = latestSessionRef.current.timelineProject;
          const comp = tl.compositions[tl.rootCompositionId];
          const clipTrackMap = new Map<string, boolean>();
          for (const track of comp?.tracks ?? []) {
            for (const clip of track.clips) {
              clipTrackMap.set(clip.id, track.locked === true);
            }
          }
          const initialTl = session.timelineProject;
          const initialClipIds = new Set(
            (initialTl.compositions[initialTl.rootCompositionId]?.tracks ?? []).flatMap((tr) =>
              tr.clips.map((c) => c.id),
            ),
          );
          return selectedClipIdsRef.current.slice(0, 16).map((clipId) => {
            const existsNow = clipTrackMap.has(clipId);
            const existedBefore = initialClipIds.has(clipId);
            return {
              targetId: clipId,
              exists: existsNow || !existedBefore,
              locked: clipTrackMap.get(clipId) === true,
            };
          });
        },
        onCooperativeAbort: (runId) => {
          const acpControl = activeAcpRunControlRef.current;
          if (acpControl !== null && acpControl.reqId === runId) {
            acpControl.stopNow({ keepPresenceForPause: true });
            void window.joyDesktop?.invoke?.('desktop.acp.cancel', {
              conversationId: acpControl.threadId,
              forceStop: true,
            });
            return;
          }
          const activeTurn = coordinator.getSnapshot().activeTurn;
          if (activeTurn?.runId === runId) {
            coordinator.cancel(activeTurn, { origin: 'desktop', reason: 'Paused by user' });
            if (activeTurnLeaseRef.current?.leaseId === activeTurn.leaseId)
              activeTurnLeaseRef.current = undefined;
          }
          if (activeModelRunIdRef.current === runId) activeModelRunIdRef.current = undefined;
          setThinkingThreadId(undefined);
          setAgentPhase(undefined);
          cancelRunLifecycle(runId, 'Paused by user');
          void joyAgentEngineClient?.cancel(runId).catch(() => undefined);
        },
        onResumeContinuation: (steering) => {
          const resumeSnap = coordinator.getSnapshot();
          if (
            resumeSnap.disposed ||
            resumeSnap.transitioning ||
            coordinator.getVerifiedScope(sessionContractRef.current.activeSessionId) === undefined
          ) {
            return;
          }
          if (steering.trim().length > 0) {
            queueMicrotask(() => submitPromptRef.current(steering));
            return;
          }
          const pausedPrompt = lastSubmittedPromptRef.current;
          if (
            !hasApprovalCardsRef.current &&
            pausedPrompt !== undefined &&
            pausedPrompt.length > 0
          ) {
            queueMicrotask(() => submitPromptRef.current(pausedPrompt, { skipUserMessage: true }));
            return;
          }
          agentPresenceStore?.clear();
        },
        onOpenModelPicker: () => setModelPickerOpen((open) => !open),
      });
    } else {
      livePauseBridge.clearIfNotPaused();
    }
  }, [
    activeComposerDraftStore,
    activeDraftScopeKey,
    activeRunId,
    activityStatus,
    agentPresenceStore,
    agentRunId,
    cancelRunLifecycle,
    coordinator,
    hasApprovalCards,
    isProcessing,
    joyAgentEngineClient,
    liveAgentPhase,
    livePauseBridge,
    presenceState.targetSurface,
    presenceState.targets,
    project.id,
    session.projectRevisionId,
    session.timelineProject,
    sessionContract.activeSessionId,
    storage,
  ]);

  useEffect(() => {
    isNearBottomRef.current = true;
    setLiveToolParts([]);
    setLivePlanSteps([]);
    setLivePublicPartsExpanded({});
    setLastAttachmentDelivery(undefined);
    setActiveSlashIndex(0);
    setSlashDismissedQuery(undefined);
    setModelPickerOpen(false);
    livePauseBridge.terminateRun('cancelled');
  }, [project.id, sessionContract.activeSessionId, livePauseBridge]);

  useLayoutEffect(() => {
    if (
      activeThread.messages.length === 0 &&
      lastRun === undefined &&
      !hasDecisionCards &&
      activityStatus === undefined &&
      acpLiveTurn === undefined
    )
      return;
    scrollMessagesToEnd();
  }, [
    scrollMessagesToEnd,
    activeThread.messages,
    composerCapability,
    lastRun,
    hasDecisionCards,
    activityStatus,
    replyPreview,
    acpLiveTurn,
  ]);

  const recoverNativeSessions = async () => {
    const scope = coordinator.getVerifiedScope();
    if (scope === undefined || sessionTransitionRef.current || isThinking || liveAgentBusy) return;
    setNativeRecoveryConfirm(false);
    sessionPersistenceStatusRef.current?.focus();
    await coordinator.recoverNativeSessions(scope, {
      currentDraft: draftRef.current,
      isBusy: isThinking || liveAgentBusy,
      onBeforeRecover: () => {
        invalidatePendingGenerationApprovals();
        cancelActiveSessionRun('JOY run cancelled before session recovery.');
        discardPreparedModelChange();
        setPending(undefined);
        setLastRun(undefined);
        setAgentRunId(undefined);
      },
    });
    sessionPersistenceStatusRef.current?.focus();
  };

  const uploadJoyCodeFiles = async (files: readonly File[], picker: JoyCodePickerScope) => {
    if (
      sessionTransitionRef.current ||
      attachingRef.current ||
      files.length === 0 ||
      onAttachAsset === undefined
    ) {
      if (attachInputRef.current !== null) attachInputRef.current.value = '';
      return;
    }
    const isCurrent = () =>
      !sessionTransitionRef.current &&
      attachmentProjectRef.current === picker.owner.projectId &&
      sessionContractRef.current.projectId === picker.scope.projectId &&
      isCurrentGenerationScope(picker.scope) &&
      draftEditEpochRef.current === picker.draftEpoch &&
      intakeScopeRef.current !== undefined &&
      intakeScopeRef.current.conversationId === conversationRef.current.id &&
      intakeScopeRef.current.draftEpoch === draftEditEpochRef.current;
    if (
      sessionTransitionRef.current ||
      attachmentProjectRef.current !== picker.owner.projectId ||
      sessionContractRef.current.projectId !== picker.scope.projectId ||
      !isCurrentGenerationScope(picker.scope) ||
      draftEditEpochRef.current !== picker.draftEpoch
    ) {
      if (attachInputRef.current !== null) attachInputRef.current.value = '';
      return;
    }
    intakeAbortControllerRef.current?.abort();
    const controller = new AbortController();
    intakeAbortControllerRef.current = controller;
    const intakeScope: JoyCodeAttachmentIntakeScope = {
      projectId: picker.scope.projectId,
      catalogProjectId: picker.owner.projectId,
      sessionId: picker.owner.sessionId,
      conversationId: picker.scope.conversationId,
      draftEpoch: picker.draftEpoch,
      scopeEpoch: picker.scope.scopeEpoch,
    };
    intakeScopeRef.current = intakeScope;
    attachingRef.current = true;
    setAttaching(true);
    setAttachError(undefined);
    try {
      const result = await runJoyCodeAttachmentIntake({
        files,
        scope: intakeScope,
        owner: picker.owner,
        isScopeCurrent: isCurrent,
        signal: controller.signal,
        projectTitle: projectTitle ?? 'JOY Project',
        nativeApprovalRequired: nativeApprovalRequired === true,
        onProgress: (progress) => {
          if (!isCurrent() || intakeAbortControllerRef.current !== controller) return;
          setAttachImportProgress(progress);
        },
        onAttachAsset,
        ...(onProjectAssetAttached === undefined
          ? {}
          : { onProjectAssetImported: onProjectAssetAttached }),
      });
      if (!isCurrent() || intakeAbortControllerRef.current !== controller) return;
      if (!result.cancelled && result.diagnostic !== undefined) {
        setAttachError(result.diagnostic);
      }
    } catch (error) {
      if (!isCurrent()) return;
      // The thrown text is never shown: the console gets a plain code, the chat the table sentence.
      reportJoyCodeFailure(joyCodeCodeOfThrown(error));
      setAttachError(joyCodeMessageByKey(joyCodeKeyForThrown(error)).sentence);
    } finally {
      if (intakeAbortControllerRef.current === controller) {
        intakeAbortControllerRef.current = undefined;
        intakeScopeRef.current = undefined;
        setAttachImportProgress(undefined);
      }
      attachingRef.current = false;
      setAttaching(false);
      if (attachInputRef.current !== null) attachInputRef.current.value = '';
    }
  };

  useEffect(() => {
    const root = joyCodeDropTargetRef.current;
    if (root === null) return;
    return registerEditorPointerDndRoot(root, {
      onMove: () => undefined,
      onDrop: (payload: EditorPointerDragPayload) => {
        if (
          sessionTransitionRef.current ||
          sessionContractRef.current.projectId !== generationProjectRef.current ||
          payload.kind !== 'media' ||
          onAttachAsset === undefined ||
          !isAcceptedProjectMediaKind(payload.asset.kind)
        )
          return;
        onAttachAsset(
          {
            assetId: payload.asset.assetId,
            kind: payload.asset.kind,
            displayName: payload.asset.displayName,
          },
          {
            projectId: attachmentProjectRef.current,
            sessionId: sessionContractRef.current.activeSessionId,
          },
        );
      },
    });
  }, [onAttachAsset]);

  const activeUsageRoute = resolveActiveUsageRouteInfo({
    status: joyAgentEngineClient?.getStatus(),
    storage,
    activeConnectionRoute,
  }).routeKind;
  const modelUsage = modelRunUsage.current;
  const preparedUsageRoute =
    modelView !== undefined && modelUsage?.runId === sourceRunIdForPreparedPlan(modelView.planId)
      ? modelUsage.routeKind
      : activeUsageRoute;
  const displayedPublicUsage =
    lastRunPublicUsage ?? readLatestJoyCodePublicUsage(restoredPublicSession);
  return (
    <PanelShell title="Joy Code" className="joy-code-panel">
      <div
        ref={joyCodeDropTargetRef}
        className="joy-code-drop-target"
        dir="ltr"
        data-editor-pointer-dnd-root=""
        data-editor-pointer-dnd-target="joy-code-attach"
        onDragOver={(event) => {
          if (
            !event.dataTransfer.types.includes(JOY_MEDIA_ASSET_DND) &&
            !event.dataTransfer.types.includes('Files')
          )
            return;
          event.preventDefault();
          event.dataTransfer.dropEffect = 'copy';
        }}
        onDrop={(event) => {
          event.preventDefault();
          if (
            sessionTransitionRef.current ||
            sessionContractRef.current.projectId !== project.id ||
            onAttachAsset === undefined
          )
            return;
          const files = Array.from(event.dataTransfer.files ?? []);
          if (files.length > 0) {
            void uploadJoyCodeFiles(files, {
              scope: currentGenerationScope(),
              draftEpoch: draftEditEpochRef.current,
              owner: {
                projectId: attachmentProjectRef.current,
                sessionId: sessionContractRef.current.activeSessionId,
              },
            });
            return;
          }
          const raw = event.dataTransfer.getData(JOY_MEDIA_ASSET_DND);
          if (!raw) return;
          try {
            const asset = JSON.parse(raw) as {
              assetId: string;
              kind: string;
              displayName?: string;
            };
            if (
              !isAcceptedProjectMediaKind(asset.kind) ||
              typeof asset.assetId !== 'string' ||
              asset.assetId.length === 0 ||
              (asset.displayName !== undefined && typeof asset.displayName !== 'string')
            )
              return;
            onAttachAsset(
              {
                assetId: asset.assetId,
                kind: asset.kind,
                displayName: asset.displayName ?? asset.assetId,
              },
              {
                projectId: attachmentProjectRef.current,
                sessionId: sessionContractRef.current.activeSessionId,
              },
            );
          } catch {
            /* Ignore malformed asset payloads. */
          }
        }}
      >
        <section
          dir="ltr"
          className={`joy-code-composer is-${composerCapability} ${
            liveAgentBusy ? 'is-agent-busy' : ''
          } ${looksActivityOpen ? 'is-activity-open' : ''}`}
          aria-label="Joy Code composer"
          aria-busy={liveAgentBusy}
          data-agent-phase={liveAgentPhase}
          data-agent-execution-mode={settings.executionMode}
          data-project-revision={session.projectRevisionId}
          data-editor-playhead-us={String(playheadUs)}
          data-editor-selected-clips={selectedClipIds.join(',')}
          data-active-agent-id={
            activeConnectionRoute?.connectionId ??
            joyAgentEngineClient?.getStatus()?.providerId ??
            joyAgentEngineClient?.getStatus()?.provider ??
            ''
          }
          data-active-provider-id={
            joyAgentEngineClient?.getStatus()?.providerId ??
            joyAgentEngineClient?.getStatus()?.provider ??
            ''
          }
          data-active-model-id={joyAgentEngineClient?.getStatus()?.modelId ?? ''}
          data-active-reasoning-effort={joyAgentEngineClient?.getStatus()?.reasoningEffort ?? ''}
          data-next-run-model-id={pendingNextRunModel?.modelId ?? ''}
          data-next-run-reasoning-effort={pendingNextRunModel?.reasoningEffort ?? ''}
          data-last-cancel-match={lastCancelAck?.match ?? ''}
          data-last-cancel-abort-dispatched={
            lastCancelAck === undefined ? '' : String(lastCancelAck.abortDispatched)
          }
          data-usage-billable-jobs={runUsageSummary?.billableJobs ?? 0}
          data-usage-unknown-jobs={runUsageSummary?.unknownJobs ?? 0}
          data-transfer-remote-bytes={runTransferSummary?.totalRemoteBytesSent ?? 0}
          data-compacted-count={compactionState.count}
          data-preserved-receipts={compactionState.preservedReceipts}
          data-preserved-approvals={compactionState.preservedApprovals}
          data-open-chain-protected={String(compactionState.openChainProtected)}
          data-agent-processing={isProcessing ? 'true' : undefined}
        >
          {(() => {
            const activeStatus = joyAgentEngineClient?.getStatus();
            const headerTitle = deriveCleanConversationTitle(
              activeSession?.title,
              activeSession?.conversation.messages ?? [],
            );
            return (
              <JoyCodeHeader
                title={headerTitle}
                projectId={project.id}
                providerId={activeStatus?.providerId ?? activeStatus?.provider ?? null}
                modelId={activeStatus?.modelId ?? null}
                onRenameTitle={(nextTitle) => {
                  setSessionRenameValue(nextTitle);
                  void saveSessionRename(nextTitle);
                }}
                onNewConversation={() => {
                  setHistoryPopoverOpen(false);
                  setStudioToolsOpen(false);
                  void createJoyCodeSession();
                }}
                onToggleHistory={() => {
                  setStudioToolsOpen(false);
                  setHistoryPopoverOpen((open) => !open);
                }}
                onToggleStudioTools={() => {
                  setHistoryPopoverOpen(false);
                  setStudioToolsOpen((open) => !open);
                }}
                onOpenSettings={onOpenSettings}
                historyOpen={historyPopoverOpen}
                studioToolsOpen={studioToolsOpen}
                newConversationAriaLabel="New session"
                newConversationDisabled={sessionTransition}
                telegramState={telegramBridgeSnapshot.headerState}
                settingsSlot={
                  onOpenSettings !== undefined ? (
                    <button
                      type="button"
                      className="joy-code-settings-trigger-btn"
                      data-header-action="settings"
                      aria-label="Joy Code Settings"
                      title="Joy Code Settings"
                      onClick={onOpenSettings}
                    >
                      <SettingsGearIcon />
                    </button>
                  ) : undefined
                }
              />
            );
          })()}
          <div
            className="joy-code-header-popover"
            data-header-popover="history"
            role="group"
            aria-label="Joy Code sessions"
            hidden={!historyPopoverOpen}
          >
            {activeUsageRoute === 'unknown' && (
              <div className="joy-code-billing-notice" role="status">
                Billing route unavailable; provider charges may apply.{' '}
                {onRefreshConnectionRoute && (
                  <button type="button" onClick={onRefreshConnectionRoute}>
                    Retry billing route
                  </button>
                )}
              </div>
            )}
            {(() => {
              const historyRecords: readonly PersistedJoySessionRecord[] =
                sessionContract.sessions.map((item) => ({
                  id: item.id,
                  projectId: project.id,
                  title: deriveCleanConversationTitle(item.title, item.conversation.messages),
                  createdAt: item.createdAt,
                  updatedAt: item.updatedAt,
                  archived: item.archivedAt !== undefined,
                  ...(item.archivedAt === undefined ? {} : { archivedAt: item.archivedAt }),
                  status:
                    item.id === sessionContract.activeSessionId && liveAgentBusy
                      ? 'draft'
                      : item.conversation.status,
                  messages: item.conversation.messages,
                }));
              return (
                <JoyCodeHistoryPopover
                  open={historyPopoverOpen}
                  sessions={historyRecords}
                  activeSessionId={sessionContract.activeSessionId}
                  hasActiveRun={liveAgentBusy}
                  onSelectSession={(sessionId) => {
                    if (liveAgentBusy || sessionTransition) return;
                    void switchJoyCodeSession(sessionId);
                    setHistoryPopoverOpen(false);
                  }}
                  onRenameSession={(sessionId, nextTitle) => {
                    void saveSessionRename(nextTitle, sessionId);
                  }}
                  onArchiveSession={(sessionId) => {
                    void manageJoyCodeSession('archive', sessionId);
                  }}
                  onRestoreSession={(sessionId) => {
                    void manageJoyCodeSession('restore', sessionId);
                  }}
                  onDeleteSession={(sessionId) => {
                    void manageJoyCodeSession('delete', sessionId);
                  }}
                  onInspectDiagnostics={(sessionId): SanitizedSessionDiagnostics | undefined => {
                    const target = historyRecords.find((entry) => entry.id === sessionId);
                    if (target === undefined) return undefined;
                    return Object.freeze({
                      projectId: project.id,
                      sessionId: target.id,
                      title: target.title,
                      status: target.status,
                      archived: target.archived,
                      messageCount: target.messages.length,
                      updatedAt: target.updatedAt,
                      containsProviderPrivateState: false as const,
                    });
                  }}
                  {...(telegramChannelBridge === undefined
                    ? {}
                    : {
                        telegramSharing: {
                          available:
                            telegramBridgeSnapshot.available &&
                            telegramBridgeSnapshot.status?.enabled === true &&
                            telegramBridgeSnapshot.status.pairing.confirmed === true &&
                            coordinatorSnapshot.nativeMode === 'ready' &&
                            !coordinatorSnapshot.nativeWritesBlocked,
                          ...(activeAcpSelection !== null
                            ? { currentModelLabel: formatTelegramAcpDisplay(activeAcpSelection) }
                            : engineStatus?.modelId === undefined
                              ? {}
                              : { currentModelLabel: engineStatus.modelId }),
                          sharedBySessionId: enrichedTelegramSharedBySessionId,
                          inspectSessionShare: inspectTelegramSessionShare,
                          onShareSession: shareTelegramSession,
                          onRevokeSessionShare: revokeTelegramSessionShare,
                        },
                      })}
                />
              );
            })()}
            <div className="joy-code-header-popover-row" hidden>
              {displayedPublicUsage !== undefined && (
                <span
                  className="joy-code-usage-pill"
                  data-testid="joy-code-usage-summary"
                  data-usage-accuracy={displayedPublicUsage.accuracy}
                  {...(displayedPublicUsage.accuracy === 'unknown'
                    ? {}
                    : { 'data-usage-total-tokens': String(displayedPublicUsage.totalTokens) })}
                  role="status"
                >
                  {formatJoyCodePublicUsage(displayedPublicUsage)}
                </span>
              )}
              <select
                aria-label="Project session"
                value={sessionContract.activeSessionId}
                disabled={sessionTransition}
                onChange={(event) => {
                  void switchJoyCodeSession(event.currentTarget.value);
                  setHistoryPopoverOpen(false);
                }}
              >
                {sessionContract.sessions.map((item) => (
                  <option key={item.id} value={item.id}>
                    {item.title ?? `Session ${item.id.slice(0, 8)}`}
                  </option>
                ))}
              </select>
              <button
                type="button"
                className="joy-code-session-icon"
                aria-label="Rename"
                title="Rename"
                disabled={sessionTransition}
                onClick={() => manageJoyCodeSession('rename')}
              >
                <svg
                  aria-hidden="true"
                  viewBox="0 0 16 16"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="1.5"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                >
                  <path d="m3 11.5-.5 2 2-.5 8-8-1.5-1.5-8 8ZM9.5 5.5 11 7" />
                </svg>
              </button>
              {activeSession?.archivedAt === undefined ? (
                <button
                  type="button"
                  className="joy-code-session-icon"
                  aria-label="Archive"
                  title="Archive"
                  disabled={sessionTransition}
                  onClick={() => manageJoyCodeSession('archive')}
                >
                  <svg
                    aria-hidden="true"
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="2"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                  >
                    <path d="M3 4h18v5H3zM5 9v11h14V9M10 13h4" />
                  </svg>
                </button>
              ) : (
                <button
                  type="button"
                  disabled={sessionTransition}
                  onClick={() => manageJoyCodeSession('restore')}
                >
                  Restore
                </button>
              )}
              <button
                type="button"
                className="joy-code-session-icon"
                aria-label="Delete"
                title="Delete"
                disabled={sessionTransition}
                onClick={() => manageJoyCodeSession('delete')}
              >
                <TrashIcon />
              </button>
              <JoyCodeSessionDiagnostics
                report={projectJoyCodeSessionSupportReport(
                  sessionContract,
                  sessionContract.activeSessionId,
                  runLifecycle,
                  joyAgentRunProjectId ?? joyCodeRunConversationId(project.id),
                  {
                    runId: presenceState.runId,
                    phase: presenceState.phase,
                    phaseStartedAt: presenceState.phaseStartedAt,
                  },
                )}
              />
            </div>
            {(displayedPublicUsage !== undefined ||
              lastPolicyErrorCode !== undefined ||
              compactionState.count > 0) && (
              <JoyUsageMeter
                snapshot={{
                  accuracy: displayedPublicUsage?.accuracy ?? 'unknown',
                  ...(displayedPublicUsage === undefined ||
                  displayedPublicUsage.accuracy === 'unknown'
                    ? {}
                    : { totalTokens: displayedPublicUsage.totalTokens }),
                  ...(compactionState.count > 0 ? { compactedCount: compactionState.count } : {}),
                  ...(lastPolicyErrorCode !== undefined
                    ? { policyErrorCode: lastPolicyErrorCode }
                    : {}),
                  timerMode:
                    lastPolicyErrorCode === 'JOY_AGENT_BUDGET_EXHAUSTED' ||
                    lastPolicyErrorCode === 'TOOL_CALL_LIMIT_EXCEEDED'
                      ? 'exhausted'
                      : liveAgentBusy
                        ? 'active'
                        : pending !== undefined
                          ? 'approval-paused'
                          : 'idle',
                }}
                onOpenSettings={onOpenSettings}
              />
            )}
          </div>
          {sessionPersistenceNotice !== undefined && (
            <div
              ref={sessionPersistenceStatusRef}
              role="status"
              tabIndex={-1}
              className="joy-code-session-notice"
            >
              <span className="joy-code-session-notice-text">{sessionPersistenceNotice}</span>
              {(coordinatorSnapshot.nativeWritesBlocked ||
                coordinatorSnapshot.nativeMode === 'conflict' ||
                /conflict|failed|unavailable/i.test(sessionPersistenceNotice)) &&
                !/256-receipt project limit/i.test(sessionPersistenceNotice) && (
                  <div className="joy-code-session-notice-actions">
                    <button
                      type="button"
                      className="joy-code-session-notice-btn is-primary"
                      aria-label="Retry session save"
                      disabled={sessionTransition}
                      onClick={() => {
                        setAttachError(undefined);
                        void coordinator.retryNativeSync();
                      }}
                    >
                      Retry save
                    </button>
                    <button
                      type="button"
                      className="joy-code-session-notice-btn"
                      aria-label="Reload session"
                      disabled={sessionTransition}
                      onClick={() => {
                        setAttachError(undefined);
                        void coordinator.reloadNativeSessions();
                      }}
                    >
                      Reload session
                    </button>
                  </div>
                )}
            </div>
          )}
          {nativeRecoveryAvailable && (
            <button
              type="button"
              disabled={sessionTransition || isThinking || liveAgentBusy}
              onClick={() => setNativeRecoveryConfirm(true)}
            >
              Restore native sessions from local session copy
            </button>
          )}
          {nativeRecoveryAvailable && nativeRecoveryConfirm && (
            <NativeSessionRecoveryDialog
              disabled={sessionTransition || isThinking || liveAgentBusy}
              onConfirm={() => void recoverNativeSessions()}
              onCancel={() => setNativeRecoveryConfirm(false)}
            />
          )}
          {sessionRenameOpen && (
            <div
              className="joy-code-session-rename"
              role="dialog"
              aria-modal="true"
              aria-labelledby="joy-code-session-rename-title"
            >
              <form
                onSubmit={(event) => {
                  event.preventDefault();
                  void saveSessionRename();
                }}
              >
                <label id="joy-code-session-rename-title" htmlFor="joy-code-session-rename-input">
                  Session name
                </label>
                <input
                  id="joy-code-session-rename-input"
                  className="app-dialog-input"
                  autoFocus
                  maxLength={120}
                  value={sessionRenameValue}
                  onChange={(event) => setSessionRenameValue(event.currentTarget.value)}
                />
                <div className="app-dialog-actions">
                  <button type="submit" className="app-dialog-button app-dialog-button-primary">
                    Save name
                  </button>
                  <button
                    className="app-dialog-button"
                    type="button"
                    onClick={() => setSessionRenameOpen(false)}
                  >
                    Cancel
                  </button>
                </div>
              </form>
            </div>
          )}
          <div
            className="joy-code-header-popover"
            data-header-popover="studio-tools"
            role="toolbar"
            aria-label="Composer capabilities"
            hidden={!studioToolsOpen}
          >
            <div className="joy-code-header-popover-row">
              <button
                type="button"
                className={`joy-code-capability ${composerCapability === 'edit' ? 'is-active' : ''}`}
                aria-pressed={composerCapability === 'edit'}
                onClick={() => {
                  setComposerCapability('edit');
                  setStudioToolsOpen(false);
                }}
              >
                Edit
              </button>
              <button
                type="button"
                className={`joy-code-capability ${
                  composerCapability === 'creative-brief' ? 'is-active' : ''
                } ${creativeBriefContext !== undefined ? 'has-artifact' : ''}`}
                aria-pressed={composerCapability === 'creative-brief'}
                onClick={() => {
                  setComposerCapability('creative-brief');
                  setStudioToolsOpen(false);
                }}
              >
                <span className="joy-code-capability-spark" aria-hidden="true">
                  <EnhanceIcon />
                </span>
                Creative Brief
                {creativeBriefContext !== undefined && (
                  <span className="joy-code-capability-dot" aria-label="Brief attached" />
                )}
              </button>
              <button
                type="button"
                className={`joy-code-capability ${composerCapability === 'recipes' ? 'is-active' : ''}`}
                aria-pressed={composerCapability === 'recipes'}
                onClick={() => {
                  setComposerCapability('recipes');
                  setStudioToolsOpen(false);
                }}
              >
                <span className="joy-code-capability-spark" aria-hidden="true">
                  <ListIcon />
                </span>
                Recipes
              </button>
              <button
                type="button"
                className={`joy-code-capability ${composerCapability === 'looks' ? 'is-active' : ''}`}
                aria-pressed={composerCapability === 'looks'}
                onClick={() => {
                  setComposerCapability('looks');
                  setStudioToolsOpen(false);
                }}
              >
                <span className="joy-code-capability-spark" aria-hidden="true">
                  <ColorAdjustIcon />
                </span>
                Looks
              </button>
            </div>
          </div>
          {composerCapability !== 'edit' && (
            <div
              className="joy-studio-tool-bar"
              data-testid="joy-studio-tool-bar"
              role="region"
              aria-label="Active Studio Tool"
            >
              <span className="joy-studio-tool-bar-label">
                {composerCapability === 'creative-brief'
                  ? 'Creative Brief'
                  : composerCapability === 'recipes'
                    ? 'Recipes'
                    : 'Looks'}
              </span>
              <button
                type="button"
                className="joy-studio-tool-back-btn"
                data-testid="joy-studio-tool-back"
                onClick={() => setComposerCapability('edit')}
              >
                Back to chat
              </button>
            </div>
          )}
          {creativeBriefContext !== undefined && (
            <section className="joy-code-brief-artifact" aria-label="Attached Creative Brief">
              <div className="joy-code-brief-artifact-copy">
                <span className="joy-code-brief-artifact-kicker">
                  <span aria-hidden="true">
                    <EnhanceIcon />
                  </span>{' '}
                  Creative Brief attached
                </span>
                <strong>{creativeBriefContext.request}</strong>
                <span>
                  {creativeBriefContext.recommendations.length}{' '}
                  {creativeBriefContext.recommendations.length === 1
                    ? 'recommendation'
                    : 'recommendations'}{' '}
                  · revision {creativeBriefContext.snapshotRevisionId}
                </span>
              </div>
              <div className="joy-code-brief-artifact-actions">
                <button type="button" onClick={() => setComposerCapability('creative-brief')}>
                  Open brief
                </button>
                <button
                  type="button"
                  className="is-subtle"
                  onClick={() => setCreativeBriefContext(undefined)}
                >
                  Detach
                </button>
              </div>
            </section>
          )}
          <div
            className="joy-code-recipes"
            aria-label="Creative recipes"
            hidden={composerCapability !== 'recipes'}
          >
            <p className="joy-code-recipes-intro">
              Guided multi-step edits. Each runs through the same single JOY engine, staged preview,
              and approval as a direct edit.
            </p>
            {!isRecipeRunnerReady && (
              <JoyCodeReadinessSlot
                showConnectCard={showConnectCard}
                readinessText={recipeReadinessText}
                ariaLabel="Recipes readiness"
                onOpenSettings={onOpenSettings}
              />
            )}
            <ul className="joy-code-recipes-list">
              {creativeSkills.map((entry) => {
                const missing = [...entry.missingCapabilities, ...entry.missingOperations];
                const running = recipeRunningId === entry.skill.id;
                return (
                  <li
                    key={entry.skill.id}
                    className={`joy-code-recipe ${entry.available ? '' : 'is-unavailable'}`}
                    onClick={
                      capability === undefined && onOpenSettings !== undefined
                        ? connectOnCardClick(onOpenSettings)
                        : undefined
                    }
                  >
                    <div className="joy-code-recipe-copy">
                      <strong>{entry.skill.title}</strong>
                      <span>{entry.skill.description}</span>
                      {!entry.available && missing.length > 0 && (
                        <span className="joy-code-recipe-missing">Needs: {missing.join(', ')}</span>
                      )}
                    </div>
                    <RecipeRunControls
                      title={entry.skill.title}
                      ready={isRecipeRunnerReady}
                      noModel={capability === undefined}
                      readinessText={recipeReadinessText}
                      blocked={!entry.available || recipeRunningId !== undefined || liveAgentBusy}
                      running={running}
                      onRun={() => void runRecipe(entry.skill.id)}
                      {...(onOpenSettings === undefined ? {} : { onConnect: onOpenSettings })}
                    />
                  </li>
                );
              })}
            </ul>
          </div>
          {composerCapability === 'looks' && !isAgentLookRunnerReady && (
            <JoyCodeReadinessSlot
              showConnectCard={showConnectCard}
              readinessText={lookReadinessText}
              ariaLabel="Looks readiness"
              onOpenSettings={onOpenSettings}
            />
          )}
          <LivingLooksPanel
            hidden={composerCapability !== 'looks'}
            catalog={lookCatalog}
            entities={lookEntities}
            applied={appliedLooks}
            runningLookId={lookRunningId}
            busy={liveAgentBusy || recipeRunningId !== undefined}
            onRun={(request) => void runLook(request)}
            {...(isAgentLookRunnerReady
              ? {
                  onAgentRun: (prompt: string) => void runAgentLook(prompt),
                  agentBusy: lookRunningId === AGENT_LOOK_RUN_ID,
                }
              : {})}
            {...(resolveAudioAssetUrl === undefined || compositionAudioClip === undefined
              ? {}
              : {
                  onBakeFromAudio: (request) => void bakeLookFromCompositionAudio(request),
                })}
            activityOpen={looksActivityOpen}
            onToggleActivity={() => setLooksActivityOpen((open) => !open)}
          />
          <div
            className="joy-code-creative-brief"
            aria-label="Creative Brief capability"
            hidden={composerCapability !== 'creative-brief'}
          >
            <CreativeBriefPanel
              revisionId={session.projectRevisionId}
              projectId={project.id}
              storage={storage}
              {...(creativeBriefContext === undefined
                ? {}
                : { externalBrief: creativeBriefContext })}
              optedIn={creativeBriefOptedIn}
              onBriefReady={handOffCreativeBrief}
              onBriefHydrated={setCreativeBriefContext}
              onBriefCleared={() => setCreativeBriefContext(undefined)}
              noModelConnected={capability === undefined}
              {...(onOpenSettings === undefined ? {} : { onConnectModel: onOpenSettings })}
              {...(onCreativeBriefOptIn === undefined ? {} : { onOptIn: onCreativeBriefOptIn })}
              {...(creativeBriefRunner === undefined ? {} : { runBrief: runCreativeBriefForPanel })}
              onRunStart={handleCreativeBriefRunStart}
              onRunTerminal={handleCreativeBriefRunTerminal}
              {...(activeRunId !== undefined &&
              presenceState.runId === activeRunId &&
              presenceState.targets.some((target) => target.capability === 'creative-brief')
                ? { onStop: (runId: string) => stopActiveRun(runId) }
                : {})}
              embedded
            />
          </div>
          <div
            ref={messagesScrollRef}
            onLoadCapture={scrollMessagesToEnd}
            className={`joy-code-messages${activeThread?.messages.length === 0 ? ' is-empty' : ''}`}
            role="log"
            aria-label="Joy Code conversation"
            aria-live="polite"
            hidden={composerCapability === 'creative-brief' || composerCapability === 'recipes'}
            onScroll={(event) => {
              const el = event.currentTarget;
              isNearBottomRef.current = shouldAutoScrollConversation({
                scrollTop: el.scrollTop,
                scrollHeight: el.scrollHeight,
                clientHeight: el.clientHeight,
              });
            }}
            onContextMenu={(event) => {
              event.preventDefault();
              setTextMenu({
                x: event.clientX,
                y: event.clientY,
                items: buildReadOnlyTextMenuItems(event.currentTarget),
              });
            }}
          >
            {activeThread?.messages.length === 0 && (
              <div className="joy-code-welcome">
                <JoyCodeEmptyEmblem />
                <h3 className="joy-code-welcome-title">What should we edit?</h3>
              </div>
            )}

            {evictedPublicMessageCount > 0 && (
              <p role="status" className="joy-code-session-retention-notice">
                {evictedPublicMessageCount === 1
                  ? '1 older message was trimmed from saved history to stay within the storage limit.'
                  : `${evictedPublicMessageCount} older messages were trimmed from saved history to stay within the storage limit.`}
              </p>
            )}
            {showInterruptedPublicRun && (
              <p role="status">JOY run interrupted. Send a new message to continue.</p>
            )}
            {activeThread?.messages.map((message) => {
              const committedEdit = findCommittedEditForMessage(
                committedEdits,
                activeThread.id,
                message.id,
              );
              const displayedBody = message.parts?.some((part) => part.kind === 'edit-receipt')
                ? message.body.replace(
                    'The edit was read back successfully; one Undo restores the prior state.',
                    'The edit was read back successfully.',
                  )
                : message.body;
              const qcIndex = qcCards.findIndex((card) => card.messageId === message.id);
              const qcCard = qcIndex === -1 ? undefined : qcCards[qcIndex];
              if (message.failureKey === undefined && qcCard !== undefined) {
                const earlier =
                  qcIndex > 0 && qcCard.view.reportLineageId !== undefined
                    ? qcCards
                        .slice(0, qcIndex)
                        .reverse()
                        .find((card) => card.view.reportLineageId === qcCard.view.reportLineageId)
                    : undefined;
                return (
                  <JoyCodeQcReportCard
                    key={message.id}
                    view={qcCard.view}
                    before={
                      earlier === undefined
                        ? undefined
                        : { findingCount: earlier.view.findingCount }
                    }
                    onSeek={onSeek}
                  />
                );
              }
              const persistedAcpActivity =
                message.role === 'assistant'
                  ? message.parts?.find(
                      (
                        part,
                      ): part is Extract<JoyCodeMessagePart, { readonly kind: 'acp-activity' }> =>
                        part.kind === 'acp-activity',
                    )
                  : undefined;
              const nonActivityParts = message.parts?.filter(
                (part) => part.kind !== 'acp-activity',
              );
              const hydratedAcpMeta: AcpCompletedTurnMeta | undefined =
                persistedAcpActivity === undefined
                  ? undefined
                  : {
                      ...(persistedAcpActivity.reasoning !== undefined
                        ? { reasoning: persistedAcpActivity.reasoning }
                        : {}),
                      ...(persistedAcpActivity.tools.length > 0
                        ? {
                            completedTools: persistedAcpActivity.tools.map((tool, toolIdx) => ({
                              id: `${message.id}-persisted-tool-${toolIdx}`,
                              label: tool.label,
                              status: tool.status,
                            })),
                          }
                        : {}),
                      ...(persistedAcpActivity.exports !== undefined &&
                      persistedAcpActivity.exports.length > 0
                        ? { exports: persistedAcpActivity.exports }
                        : {}),
                    };
              const acpMeta =
                message.role === 'assistant' &&
                committedEdit === undefined &&
                (nonActivityParts === undefined || nonActivityParts.length === 0)
                  ? (acpCompletedTurnMeta[message.id] ?? hydratedAcpMeta)
                  : undefined;
              return message.failureKey !== undefined ? (
                <JoyCodeFailureCard
                  key={message.id}
                  {...failureCardProps(message.id, message.failureKey)}
                  {...(onOpenSettings === undefined ? {} : { onOpenSettings })}
                />
              ) : acpMeta !== undefined ? (
                <InlinePublicAssistantTurn
                  key={message.id}
                  turn={{
                    id: message.id,
                    role: 'assistant',
                    ...(displayedBody.trim().length > 0 ? { text: displayedBody } : {}),
                    ...(acpMeta.reasoning !== undefined
                      ? { reasoning: { id: `${message.id}-thought`, summary: acpMeta.reasoning } }
                      : {}),
                    ...(acpMeta.steps !== undefined && acpMeta.steps.length >= 2
                      ? { steps: acpMeta.steps }
                      : {}),
                    ...(acpMeta.completedTools !== undefined && acpMeta.completedTools.length > 0
                      ? { completedTools: acpMeta.completedTools }
                      : {}),
                    ...(acpMeta.timeline !== undefined && acpMeta.timeline.length > 0
                      ? { timeline: acpMeta.timeline }
                      : {}),
                    ...(acpMeta.exports !== undefined && acpMeta.exports.length > 0
                      ? { exports: acpMeta.exports }
                      : {}),
                    createdAt: message.createdAt,
                    onBranch: () => void branchJoyCodeSessionFromMessage(message.id),
                    branchDisabled: sessionTransition,
                  }}
                  expandedKeys={livePublicPartsExpanded}
                  onToggleKey={(key) =>
                    setLivePublicPartsExpanded((prev) => ({ ...prev, [key]: !prev[key] }))
                  }
                  statusAttributes={{
                    className:
                      'joy-code-message is-assistant joy-public-turn joy-public-turn--assistant',
                    'aria-label': 'Joy Code',
                  }}
                />
              ) : (
                <article
                  key={message.id}
                  className={`joy-code-message is-${message.role} joy-public-turn joy-public-turn--${message.role}`}
                  data-testid="joy-public-turn"
                  data-turn-role={message.role}
                  aria-label={message.role === 'user' ? 'You' : 'Joy Code'}
                >
                  <div
                    className={
                      message.role === 'user'
                        ? 'joy-public-user-bubble'
                        : 'joy-public-assistant-prose'
                    }
                  >
                    {message.parts !== undefined && message.parts.length > 0 ? (
                      <>
                        {/* A body that no text part repeats is still shown, so no words are lost. */}
                        {displayedBody.length > 0 &&
                          !message.parts.some((part) => part.kind === 'text') &&
                          (message.role === 'assistant' ? (
                            <JoyCodeMarkdown
                              text={displayedBody}
                              lang={/[؀-ۿ]/u.test(displayedBody) ? 'fa' : undefined}
                            />
                          ) : (
                            <p dir="auto">
                              <JoyCodeInlineText text={displayedBody} />
                            </p>
                          ))}
                        <JoyCodeMediaParts
                          {...generatedMedia}
                          {...(generationAdapter?.cancel === undefined
                            ? {}
                            : { onCancel: (jobId: string) => void cancelGeneration(jobId) })}
                          parts={message.parts}
                        />
                      </>
                    ) : message.role === 'assistant' ? (
                      displayedBody.trim().length > 0 ? (
                        <JoyCodeMarkdown
                          text={displayedBody}
                          lang={/[\u0600-\u06ff]/u.test(displayedBody) ? 'fa' : undefined}
                        />
                      ) : (
                        <p className="joy-code-empty-turn-note">
                          Turn stopped without a text reply.
                        </p>
                      )
                    ) : (
                      <p dir="auto">
                        <JoyCodeInlineText text={displayedBody} />
                      </p>
                    )}
                  </div>
                  {committedEdit === undefined &&
                    message.parts?.map((part, index) =>
                      part.kind === 'edit-receipt' ? (
                        <JoyReceiptCard
                          key={index}
                          state="unavailable"
                          statusLabelOverride="Previously applied edit"
                          title={`${part.changes
                            .map((kind) => (kind === 'scene' ? '3D scene' : kind))
                            .join(' · ')} change${part.changes.length === 1 ? '' : 's'}`}
                          canUndo={false}
                        />
                      ) : null,
                    )}
                  {committedEdit !== undefined &&
                    committedEdit.threadId === activeThread?.id &&
                    committedEdit.messageId === message.id &&
                    (() => {
                      const receiptBinding = committedReceiptBindingsRef.current.get(
                        committedEdit.executionId,
                      );
                      const liveHead: LiveHistoryHeadSnapshot = {
                        projectId: project.id,
                        writerOwnerId: session.timelineProject.id,
                        canUndo: session.canUndo,
                        currentRevision: session.projectRevisionId,
                        topHistoryEntryId:
                          session.historyCursorSequence > 0
                            ? `history-${session.historyCursorSequence}`
                            : undefined,
                        topHistorySequence: session.historyCursorSequence,
                        persistenceState: 'durable',
                      };
                      const eligibility =
                        receiptBinding !== undefined
                          ? evaluateReceiptUndoEligibility(receiptBinding, liveHead, {
                              alreadyReverted: committedEdit.undone === true,
                            })
                          : {
                              eligible: false as const,
                              code: 'HISTORY_AUTHORITY_UNAVAILABLE' as const,
                            };
                      const rollbackReady = eligibility.eligible;
                      const inFlight = receiptUndoInFlightRef.current.has(
                        committedEdit.executionId,
                      );
                      const canVerifiedUndo = rollbackReady && !sessionTransition && !inFlight;
                      const receiptState = committedEdit.undone
                        ? 'reverted'
                        : inFlight
                          ? 'pending'
                          : rollbackReady
                            ? 'applied'
                            : 'unavailable';
                      return (
                        <JoyReceiptCard
                          state={receiptState}
                          title={committedEdit.title}
                          canUndo={canVerifiedUndo}
                          onUndo={
                            committedEdit.undone
                              ? undefined
                              : () => {
                                  if (
                                    sessionTransitionRef.current ||
                                    receiptBinding === undefined ||
                                    receiptUndoInFlightRef.current.has(committedEdit.executionId)
                                  ) {
                                    return;
                                  }
                                  const currentHead: LiveHistoryHeadSnapshot = {
                                    projectId: project.id,
                                    writerOwnerId: latestSessionRef.current.timelineProject.id,
                                    canUndo: latestSessionRef.current.canUndo,
                                    currentRevision: latestSessionRef.current.projectRevisionId,
                                    topHistoryEntryId:
                                      latestSessionRef.current.historyCursorSequence > 0
                                        ? `history-${latestSessionRef.current.historyCursorSequence}`
                                        : undefined,
                                    topHistorySequence:
                                      latestSessionRef.current.historyCursorSequence,
                                    persistenceState: 'durable',
                                  };
                                  const recheck = evaluateReceiptUndoEligibility(
                                    receiptBinding,
                                    currentHead,
                                    { alreadyReverted: committedEdit.undone === true },
                                  );
                                  if (!recheck.eligible) {
                                    return;
                                  }
                                  receiptUndoInFlightRef.current.add(committedEdit.executionId);
                                  try {
                                    onUndo();
                                    // Read back resulting durable history/revision state before showing Reverted (`6B.2-03`).
                                    const readBackRevision =
                                      latestSessionRef.current.projectRevisionId;
                                    const readBackSequence =
                                      latestSessionRef.current.historyCursorSequence;
                                    const revertedVerified =
                                      readBackRevision === committedEdit.beforeRevision ||
                                      (readBackRevision !== committedEdit.resultRevision &&
                                        readBackSequence < receiptBinding.committedHistorySequence);
                                    if (revertedVerified) {
                                      setCommittedEdits((current) =>
                                        current.map((edit) =>
                                          edit.executionId === committedEdit.executionId
                                            ? { ...edit, undone: true }
                                            : edit,
                                        ),
                                      );
                                    }
                                  } finally {
                                    receiptUndoInFlightRef.current.delete(
                                      committedEdit.executionId,
                                    );
                                  }
                                }
                          }
                          detailsSlot={
                            <JoyCodeEditPreviewDetails
                              details={committedEdit.details}
                              beforeRevision={committedEdit.beforeRevision}
                              afterLabel={
                                committedEdit.undone ? 'Reverted' : committedEdit.resultRevision
                              }
                            />
                          }
                        />
                      );
                    })()}
                  {message.role === 'assistant' && displayedBody.trim().length > 0 && (
                    <JoyAssistantTurnFooter
                      turnId={message.id}
                      text={displayedBody}
                      createdAt={message.createdAt}
                      onBranch={() => void branchJoyCodeSessionFromMessage(message.id)}
                      branchDisabled={sessionTransition}
                    />
                  )}
                </article>
              );
            })}

            {lastRun !== undefined && lastRun.threadId === activeThread?.id && (
              <section
                className={`joy-code-run-card ${
                  lastRun.executionResult.success ? 'is-success' : 'is-failed'
                }`}
                aria-label="Last Joy Code run"
              >
                <div>
                  <strong>
                    {lastRun.executionResult.success ? 'Edit applied' : 'Edit failed'}
                  </strong>
                  <span>{lastRun.intent.label}</span>
                </div>
                <RunActions
                  rollbackAvailable={lastRun.executionResult.rollbackAvailable}
                  canSave={lastRun.executionResult.success && lastRun.savedWorkflowId === undefined}
                  onSave={saveLastRunAsWorkflow}
                />
                {!lastRun.executionResult.success && (
                  <p className="agent-error">{joyCodeMessageByKey(lastRun.failureKey).sentence}</p>
                )}
                {lastRun.savedWorkflowId !== undefined && (
                  <p>
                    Saved with ID <bdi>{lastRun.savedWorkflowId}</bdi>.
                  </p>
                )}
              </section>
            )}
            {(() => {
              const liveAcp =
                acpLiveTurn !== undefined && acpLiveTurn.threadId === activeThread?.id
                  ? acpLiveTurn
                  : undefined;
              if (liveAcp !== undefined) {
                return (
                  <InlinePublicAssistantTurn
                    turn={{
                      id: `live-${liveAcp.reqId}`,
                      role: 'assistant',
                      isLive: true,
                      ...(activeTurnStartedAtMs !== undefined
                        ? { workingStartedAtMs: activeTurnStartedAtMs }
                        : {}),
                      ...(liveAcp.thought.trim().length > 0
                        ? {
                            reasoning: {
                              id: `${liveAcp.reqId}-thought`,
                              summary: liveAcp.thought.trim(),
                            },
                          }
                        : {}),
                      ...(liveAcp.steps.length >= 2 ? { steps: liveAcp.steps } : {}),
                      ...(liveAcp.completedTools.length > 0
                        ? { completedTools: liveAcp.completedTools }
                        : {}),
                      ...(liveAcp.activeTool !== undefined
                        ? { activeTool: liveAcp.activeTool }
                        : {}),
                      ...(liveAcp.timeline !== undefined && liveAcp.timeline.length > 0
                        ? { timeline: liveAcp.timeline }
                        : {}),
                      ...(liveAcp.exports !== undefined && liveAcp.exports.length > 0
                        ? { exports: liveAcp.exports }
                        : {}),
                      ...(liveAcp.text.trim().length > 0 ? { text: liveAcp.text } : {}),
                    }}
                    isLast
                    expandedKeys={livePublicPartsExpanded}
                    onToggleKey={(key) =>
                      setLivePublicPartsExpanded((prev) => ({ ...prev, [key]: !prev[key] }))
                    }
                    statusAttributes={{
                      'data-project-id': project.id,
                      'data-run-id': liveAcp.reqId,
                      'data-target-surface': 'composer',
                      'data-can-stop': 'true',
                    }}
                  />
                );
              }
              const livePreviewText =
                isProcessing &&
                runLifecycle.state !== 'cancel-requested' &&
                replyPreview !== undefined &&
                replyPreview.runId === activeRunId &&
                replyPreview.threadId === activeThread?.id &&
                isCurrentGenerationScope(replyPreview.scope) &&
                replyPreview.text !== ''
                  ? replyPreview.text
                  : undefined;
              const showLiveTurn =
                activityStatus !== undefined ||
                livePreviewText !== undefined ||
                liveToolParts.length > 0 ||
                livePlanSteps.length >= 2;
              const showStationaryPause = effectiveContextualPause !== undefined;
              if (!showLiveTurn && !showStationaryPause) return null;
              const activeToolLabel =
                activityStatus !== undefined &&
                activityStatus !== 'Thinking…' &&
                activityStatus !== 'Working'
                  ? activityStatus
                  : undefined;
              const stationaryPauseElement =
                effectiveContextualPause !== undefined ? (
                  <JoyContextualPauseIsland
                    pauseStatus={effectiveContextualPause.pauseStatus}
                    contextSummary={effectiveContextualPause.contextSummary}
                    pauseContextJson={effectiveContextualPause.pauseContextJson}
                    recoveryNotice={effectiveContextualPause.recoveryNotice}
                    hasPendingApproval={
                      effectiveContextualPause.hasPendingApproval ?? hasApprovalCards
                    }
                    dismissed={effectiveContextualPause.dismissed}
                    onDismissChange={effectiveContextualPause.onDismissChange}
                    presentation="stationary-turn"
                    renderFloatingComposer={effectiveContextualPause.badgeOverlayMounted !== true}
                    draftStore={effectiveContextualPause.draftStore}
                    draftScopeKey={effectiveContextualPause.draftScopeKey}
                    providerId={effectiveContextualPause.providerId}
                    modelLabel={effectiveContextualPause.modelLabel}
                    reasoningEffort={effectiveContextualPause.reasoningEffort}
                    onRequestPause={effectiveContextualPause.onRequestPause}
                    onResume={effectiveContextualPause.onResume}
                    onReconcileUnknown={effectiveContextualPause.onReconcileUnknown}
                    onOpenModelPicker={effectiveContextualPause.onOpenModelPicker}
                    onOpenAttach={effectiveContextualPause.onOpenAttach}
                  />
                ) : undefined;
              return (
                <>
                  {showLiveTurn ? (
                    <InlinePublicAssistantTurn
                      turn={{
                        id: `live-${activeRunId ?? 'turn'}`,
                        role: 'assistant',
                        isLive: isProcessing,
                        ...(activeTurnStartedAtMs !== undefined
                          ? { workingStartedAtMs: activeTurnStartedAtMs }
                          : {}),
                        ...(livePlanSteps.length >= 2 ? { steps: livePlanSteps } : {}),
                        ...(liveToolParts.length > 0 ? { completedTools: liveToolParts } : {}),
                        ...(activeToolLabel !== undefined
                          ? {
                              activeTool: {
                                id: `active-${activeRunId ?? 'step'}`,
                                label: activeToolLabel,
                                status: 'running' as const,
                              },
                            }
                          : {}),
                        ...(livePreviewText !== undefined ? { text: livePreviewText } : {}),
                      }}
                      isLast
                      expandedKeys={livePublicPartsExpanded}
                      onToggleKey={(key) =>
                        setLivePublicPartsExpanded((prev) => ({ ...prev, [key]: !prev[key] }))
                      }
                      statusAttributes={{
                        'data-project-id': project.id,
                        'data-run-id': presenceState.runId ?? activeRunId ?? '',
                        'data-seq': String(presenceState.seq),
                        'data-target-surface': presenceState.targetSurface ?? 'composer',
                        'data-operation-kind': presenceState.operationKind ?? '',
                        'data-can-stop': String(liveAgentBusy && activeRunId !== undefined),
                      }}
                      liveAction={stationaryPauseElement}
                    />
                  ) : (
                    stationaryPauseElement
                  )}
                </>
              );
            })()}
          </div>

          <div
            className="joy-code-footer"
            hidden={composerCapability === 'creative-brief' || composerCapability === 'recipes'}
          >
            {hasDecisionCards && (
              <div className="joy-code-decision-cards">
                {acpPendingForActiveThread !== undefined &&
                  (() => {
                    const permSummary = formatPermissionRequestSummary(acpPendingForActiveThread);
                    return (
                      <section
                        className={`joy-code-plan-card joy-code-approval-card${permSummary.isDestructive ? ' is-destructive' : ''}`}
                        role="region"
                        data-testid="joy-acp-permission-card"
                        aria-label="ACP tool permission request"
                      >
                        <div className="joy-code-plan-head joy-code-approval-head">
                          <div className="joy-code-approval-title-group">
                            <span className="joy-code-approval-kicker">
                              Tool permission request
                              {acpPendingQueueCount > 1
                                ? ` (+${acpPendingQueueCount - 1} queued)`
                                : ''}
                            </span>
                            <strong className="joy-code-approval-heading" dir="auto">
                              {permSummary.heading}
                            </strong>
                          </div>
                          <span
                            className={`joy-code-approval-risk${permSummary.isDestructive ? ' is-destructive' : ''}`}
                          >
                            {permSummary.riskLabel}
                          </span>
                        </div>
                        {permSummary.rows.length > 0 && (
                          <dl className="joy-code-approval-meta">
                            {permSummary.rows.map((row) => (
                              <div key={row.label} className="joy-code-approval-meta-row">
                                <dt>{row.label}</dt>
                                <dd className={row.mono ? 'is-mono' : undefined} dir="ltr">
                                  {row.value}
                                </dd>
                              </div>
                            ))}
                          </dl>
                        )}
                        {permSummary.jsonPreview !== undefined && (
                          <details className="joy-code-approval-payload">
                            <summary>View payload</summary>
                            <pre dir="ltr">
                              <code>{permSummary.jsonPreview}</code>
                            </pre>
                          </details>
                        )}
                        <div className="joy-code-plan-actions joy-code-approval-actions">
                          <button
                            type="button"
                            className="is-auto-approve"
                            aria-label="Auto approve tool actions"
                            onClick={() => {
                              const permId = acpPendingForActiveThread.permissionId;
                              acpSelectionStore.setAutoApprove(true);
                              syncAcpAutoApproveToDesktop(activeThread?.id, true);
                              if (activeThread?.id !== undefined) {
                                acpLiveTurnStore.clearPermissionsForThread(activeThread.id);
                              } else {
                                acpLiveTurnStore.clearPermissionById(permId);
                              }
                              void window.joyDesktop?.invoke?.('desktop.acp.permission', {
                                permissionId: permId,
                                outcome: 'allow_always',
                              });
                            }}
                          >
                            Auto Approve
                          </button>
                          <button
                            type="button"
                            className="is-subtle"
                            aria-label="Reject tool action"
                            onClick={() => {
                              const permId = acpPendingForActiveThread.permissionId;
                              acpLiveTurnStore.clearPermissionById(permId);
                              void window.joyDesktop?.invoke?.('desktop.acp.permission', {
                                permissionId: permId,
                                outcome: 'reject_once',
                              });
                            }}
                          >
                            Reject
                          </button>
                          <button
                            type="button"
                            className="is-primary"
                            aria-label="Allow tool action"
                            onClick={() => {
                              const permId = acpPendingForActiveThread.permissionId;
                              acpLiveTurnStore.clearPermissionById(permId);
                              void window.joyDesktop?.invoke?.('desktop.acp.permission', {
                                permissionId: permId,
                                outcome: 'allow_once',
                              });
                            }}
                          >
                            Allow
                          </button>
                        </div>
                      </section>
                    );
                  })()}
                {generationCostRequest !== undefined && (
                  <section
                    className="joy-code-plan-card joy-code-generation-cost-card"
                    aria-label="Generation Cost Card"
                  >
                    <div className="joy-code-plan-head">
                      <div>
                        <span>Generation Cost Card</span>
                        <strong>
                          {generationCostRequest.request.kind === 'image' ? 'Picture' : 'Video'}
                        </strong>
                      </div>
                    </div>
                    <p>{generationCostRequest.request.prompt}</p>
                    <p>Provider pricing applies; JOY Media does not estimate the charge.</p>
                    <div className="joy-code-plan-actions">
                      <button
                        type="button"
                        aria-label="Allow generation"
                        onClick={() => void allowGeneration(generationCostRequest.requestId)}
                      >
                        Allow
                      </button>
                      <button
                        type="button"
                        className="is-subtle"
                        aria-label="Decline generation"
                        onClick={() => declineGeneration(generationCostRequest.requestId)}
                      >
                        Decline
                      </button>
                    </div>
                  </section>
                )}

                {pending !== undefined && pending.threadId === activeThread?.id && (
                  <section className="joy-code-plan-card" aria-label="Proposed timeline plan">
                    <div className="joy-code-plan-head">
                      <div>
                        <span>Proposed edit</span>
                        <strong>{pending.intent?.label ?? 'QC repair plan'}</strong>
                      </div>
                      <span
                        className={`agent-decision agent-decision-${pending.approval.decision}`}
                      >
                        {pending.approval.decision.replaceAll('-', ' ')}
                      </span>
                    </div>
                    <p>{pending.dryRun.aggregateDiff.summary}</p>
                    {pending.qcRepair === undefined ? (
                      <AgentTimelineCanvas
                        project={project}
                        playheadUs={playheadUs}
                        highlightedClipIds={selectedClipIds}
                        pendingChanges={pendingChanges}
                        width={400}
                        height={120}
                      />
                    ) : (
                      <>
                        <ol className="joy-code-plan-steps">
                          {pending.plan.steps.map((step) => (
                            <li key={step.id}>{step.description}</li>
                          ))}
                        </ol>
                        {pending.qcRepair.notRepairable.length > 0 && (
                          <div className="joy-code-plan-reason">
                            <strong>Not repairable automatically</strong>
                            <ul>
                              {pending.qcRepair.notRepairable.map((finding) => (
                                <li key={finding.findingId}>
                                  {finding.type}: {finding.reason}
                                </li>
                              ))}
                            </ul>
                          </div>
                        )}
                      </>
                    )}
                    {pending.dryRun.errors.length > 0 && (
                      <p className="agent-error">
                        {joyCodeMessageByKey('JOY_AGENT_INVALID_PROPOSAL').sentence}
                      </p>
                    )}
                    {pending.approval.decision === 'blocked' && (
                      <span className="joy-code-plan-reason">
                        {
                          joyCodeMessageByKey(joyCodeKeyForRunError(pending.approval.reason))
                            .sentence
                        }
                      </span>
                    )}
                    <div className="joy-code-plan-actions">
                      {pending.approval.decision === 'blocked' && (
                        <button type="button" onClick={reject}>
                          Dismiss
                        </button>
                      )}
                      {pending.approval.decision === 'requires-manual' && (
                        <>
                          <button
                            type="button"
                            className="is-primary"
                            onClick={() => void executePending(true)}
                          >
                            <CheckIcon />
                            Approve &amp; apply
                          </button>
                          <button type="button" onClick={reject}>
                            <CloseIcon />
                            Reject
                          </button>
                        </>
                      )}
                      {pending.approval.decision === 'auto-approved' && (
                        <button
                          type="button"
                          className="is-primary"
                          onClick={() => void executePending(false)}
                        >
                          <PlayIcon />
                          Apply edit
                        </button>
                      )}
                    </div>
                  </section>
                )}

                {modelView !== undefined && activeThread !== undefined && (
                  <section
                    className="joy-code-plan-card joy-code-model-plan"
                    aria-label="JOY Agent live proposal"
                    data-agent-preview-ready={modelAwaitingApproval ? 'true' : 'false'}
                    data-agent-lifecycle-state={runLifecycle.state}
                  >
                    <AgentPreviewBadge surface="JOY Code" stockSourcesOnly={stockSourcesOnly} />
                    <div className="joy-code-plan-head">
                      <div>
                        <span>
                          {stockSourcesOnly ? 'Stock sources and placement' : 'JOY Agent preview'}
                        </span>
                        <strong>Not applied</strong>
                      </div>
                      <span className="agent-decision agent-decision-requires-manual">
                        {modelCommitting
                          ? 'applying approved edit'
                          : modelAwaitingApproval
                            ? 'needs approval'
                            : modelPreviewReady
                              ? 'awaiting review state'
                              : 'rendering preview'}
                      </span>
                    </div>
                    {activeModelPreview?.sourceNumbers === undefined && (
                      <p>{modelView.groups.map((group) => group.summary).join(' · ')}</p>
                    )}
                    {previewBundle?.runId === modelView.planId &&
                      previewBundle.failure === 'scene-render-failed' && (
                        <p className="agent-error" role="alert">
                          3D scene preview failed. The edit cannot be approved until the Program
                          Monitor renders the preview successfully.
                        </p>
                      )}
                    {agentPreviewStore && previewBundle?.runId === modelView.planId && (
                      <StockProposalFrames
                        key={previewBundle.version}
                        store={agentPreviewStore}
                        version={previewBundle.version}
                        {...(activeModelPreview?.sourceNumbers === undefined
                          ? {}
                          : { sourceNumbers: activeModelPreview.sourceNumbers })}
                      />
                    )}
                    <JoyCodeEditPreviewDetails
                      details={activeModelPreview?.details ?? []}
                      beforeRevision={modelView.baseRevision}
                      afterLabel={stockSourcesOnly ? 'Proposed placement' : 'Preview (staged)'}
                    />
                    <p>
                      Applying this local edit adds no provider cost.{' '}
                      {preparedUsageRoute === 'paid' &&
                        'BYOK model spend is unknown; the dollar limit cannot cap provider billing. '}
                      {preparedUsageRoute === 'unknown' &&
                        'Billing route is unavailable; provider charges may apply and limits cannot cap provider billing. '}
                      Up to {DEFAULT_JOY_AGENT_POLICY.maxExchanges} exchanges and{' '}
                      {DEFAULT_JOY_AGENT_POLICY.maxToolCalls} tool calls (
                      {DEFAULT_JOY_AGENT_POLICY.maxOutputTokensPerResponse.toLocaleString('en-US')}{' '}
                      output-token ceiling per response).
                    </p>
                    {modelView.warnings.length > 0 && (
                      <p className="agent-error">{modelView.warnings.join(', ')}</p>
                    )}
                    <div className="joy-code-plan-actions">
                      {/* Suggest only never applies an edit (the apply step refuses it), so it offers no Approve. */}
                      {settings.executionMode !== 'suggest-only' && (
                        <button
                          type="button"
                          className="is-primary"
                          onClick={() => {
                            void applyModelDraft();
                          }}
                          disabled={!canApproveModelDraft}
                          title={
                            canApproveModelDraft || modelCommitting
                              ? undefined
                              : modelAwaitingApproval
                                ? 'Waiting to verify the saved project revision'
                                : stockSourcesOnly
                                  ? 'Waiting for stock thumbnails and approval state'
                                  : 'Waiting for the live preview and approval state'
                          }
                        >
                          <CheckIcon /> Approve &amp; apply
                        </button>
                      )}
                      <button
                        type="button"
                        onClick={() => rejectModelDraft()}
                        disabled={runLifecycle.run?.state === 'committing'}
                      >
                        <CloseIcon /> Reject
                      </button>
                    </div>
                  </section>
                )}

                {observationReviewDisplay !== undefined && (
                  <section
                    className="joy-code-plan-card joy-code-observation-review"
                    aria-label="Optional image evidence review"
                    data-observation-review-status={observationReviewUi.status}
                  >
                    <div className="joy-code-plan-head">
                      <div>
                        <span>Optional image review</span>
                        <strong>Sampled local evidence is ready</strong>
                      </div>
                      <span className="agent-decision agent-decision-requires-manual">
                        your choice
                      </span>
                    </div>
                    <p>
                      JOY can send {observationReviewDisplay.evidenceCount} small local image sample
                      {observationReviewDisplay.evidenceCount === 1 ? '' : 's'} to your configured
                      model only after you review and allow the exact scope. No video or audio is
                      sent.
                    </p>
                    <p>
                      This Joy Code request already sent project ids, asset names, counts and media
                      observation details to your configured provider. Allow adds only the listed
                      image samples.
                    </p>
                    {(observationReviewUi.status === 'idle' ||
                      observationReviewUi.status === 'failed') && (
                      <div className="joy-code-plan-actions">
                        {observationReviewUi.status === 'idle' && (
                          <button
                            type="button"
                            className="is-primary"
                            onClick={prepareObservationReview}
                          >
                            Review image scope
                          </button>
                        )}
                        <button type="button" onClick={discardObservationReview}>
                          Dismiss
                        </button>
                      </div>
                    )}
                    {observationReviewUi.status === 'consent-required' && (
                      <AgentObservationConsent
                        scope={
                          {
                            providerName: providerLabel(
                              joyAgentEngineClient?.getStatus()?.providerId ??
                                joyAgentEngineClient?.getStatus()?.provider ??
                                'openai-compatible',
                            ),
                            modelName: observationReviewDisplay.modelId,
                            availability: 'ready',
                            selectedEvidenceCount: observationReviewDisplay.evidenceCount,
                            modalities: ['image'],
                            range: observationReviewDisplay.range,
                            maxRequests: 1,
                            maxBytes: OBSERVATION_REVIEW_MAX_BYTES,
                            estimatedCost: 'unknown',
                            ...(joyAgentEngineClient?.getStatus()?.provider === 'openrouter'
                              ? { policyHref: OPENROUTER_PRIVACY_POLICY_HREF }
                              : {}),
                          } satisfies AgentObservationConsentScope
                        }
                        onApprove={approveObservationReview}
                        onNarrow={discardObservationReview}
                        onCancel={() => {
                          observationReviewControllerRef.current?.cancel();
                          discardObservationReview();
                        }}
                        narrow
                      />
                    )}
                    {observationReviewUi.status === 'transferring' && (
                      <p role="status">
                        JOY is sending the approved image scope through its private session.
                      </p>
                    )}
                    {observationReviewUi.status === 'reviewed' &&
                      observationReviewUi.analysis !== undefined && (
                        <p className="joy-code-observation-review__analysis">
                          {observationReviewUi.analysis}
                        </p>
                      )}
                    {observationReviewUi.status === 'failed' && (
                      <p className="agent-error" role="status">
                        {observationReviewUi.message ??
                          'Image review could not be completed. Nothing else was shared.'}
                      </p>
                    )}
                    {observationReviewUi.status === 'cancelled' && (
                      <p role="status">
                        {observationReviewUi.message ?? 'Image review was cancelled.'}
                      </p>
                    )}
                  </section>
                )}
                {qcFrameConsent !== undefined && (
                  <AgentObservationConsent
                    scope={{
                      providerName: providerLabel(
                        joyAgentEngineClient?.getStatus()?.providerId ??
                          joyAgentEngineClient?.getStatus()?.provider ??
                          'openai-compatible',
                      ),
                      modelName: 'Connected model',
                      availability: 'ready',
                      selectedEvidenceCount: qcFrameConsent.frameCount,
                      modalities: ['image'],
                      range: {
                        domain: 'composition',
                        startUs: qcFrameConsent.range.startUs,
                        endUs: qcFrameConsent.range.endUs,
                      },
                      maxRequests: 1,
                      maxBytes: Math.max(1, qcFrameConsent.approximateBytes),
                      estimatedCost: 'unknown',
                      ...(joyAgentEngineClient?.getStatus()?.provider === 'openrouter'
                        ? { policyHref: OPENROUTER_PRIVACY_POLICY_HREF }
                        : {}),
                    }}
                    onApprove={() => settleQcFrameConsent(true)}
                    onNarrow={() => settleQcFrameConsent(false)}
                    onCancel={() => settleQcFrameConsent(false)}
                    narrow
                  />
                )}
              </div>
            )}

            {composerCapability === 'edit' && (
              <div className="joy-code-compose-dock">
                {isDisconnected && !activeAcpEditReady && (
                  <JoyCodeReadinessSlot
                    showConnectCard={showConnectCard}
                    readinessText={editReadinessText}
                    ariaLabel="Edit readiness"
                    onOpenSettings={onOpenSettings}
                  />
                )}
                {attachImportProgress !== undefined && (
                  <DroppedImportProgress
                    progress={attachImportProgress}
                    onCancel={() => cancelAttachmentIntake(true)}
                  />
                )}
                {attachedAssets.length > 0 && (
                  <JoyAttachmentChips
                    items={attachedAssets.map((asset) => ({
                      id: `${sessionContract.activeSessionId}:${asset.assetId}`,
                      assetId: asset.assetId,
                      kind: asset.kind,
                      source: asset.source === 'project-folder' ? 'project-media' : 'disk',
                      displayName: asset.displayName,
                      originalName: asset.displayName,
                      mimeType:
                        asset.kind === 'audio'
                          ? 'audio/mpeg'
                          : asset.kind === 'video'
                            ? 'video/mp4'
                            : asset.kind === 'markdown'
                              ? 'text/markdown'
                              : 'image/png',
                      bytes: asset.verifiedIdentity?.bytes ?? 0,
                      ...(asset.verifiedIdentity?.sha256 === undefined
                        ? {}
                        : { sha256: asset.verifiedIdentity.sha256 }),
                      trustLevel:
                        asset.kind === 'markdown' ? 'untrusted-content' : 'media-reference',
                      owner: {
                        projectId: attachmentProjectRef.current,
                        sessionId: sessionContract.activeSessionId,
                      },
                      remoteDeliveryApproved: false,
                    }))}
                    disabled={sessionTransition}
                    onRemove={
                      onDetachAsset === undefined
                        ? undefined
                        : (assetId) => {
                            if (attachmentOwner !== undefined && !sessionTransitionRef.current)
                              onDetachAsset(assetId, attachmentOwner);
                          }
                    }
                  />
                )}
                {attachedAssets.length > 0 && (
                  <p
                    className="empty-hint"
                    data-testid="joy-attachment-delivery-status"
                    data-unauthorized-bytes={lastAttachmentDelivery?.unauthorizedTransferBytes ?? 0}
                    data-delivered-count={
                      lastAttachmentDelivery === undefined
                        ? 0
                        : lastAttachmentDelivery.items.filter((item) => item.delivered).length
                    }
                    data-unavailable-count={lastAttachmentDelivery?.unavailableItems.length ?? 0}
                  >
                    {lastAttachmentDelivery !== undefined &&
                    lastAttachmentDelivery.unavailableItems.length > 0
                      ? `Local references only (${lastAttachmentDelivery.unavailableItems.length} item${lastAttachmentDelivery.unavailableItems.length === 1 ? '' : 's'} kept on device; no unauthorized remote upload).`
                      : 'These chips stay local for this session until delivery consent is granted.'}
                  </p>
                )}
                {attachError !== undefined && (
                  <p className="joy-code-attach-error" role="alert">
                    {attachError}
                  </p>
                )}
                <input
                  ref={setAttachInputRef}
                  type="file"
                  className="sr-only"
                  accept={
                    desktopAttachmentIntakeAvailable()
                      ? 'image/*,video/*,audio/*,.mp4,.mov,.webm,.mkv,.avi,.m4v,.mp3,.wav,.aac,.flac,.m4a,.ogg,.md,text/markdown,text/plain'
                      : 'image/*,.md,text/markdown,text/plain'
                  }
                  multiple
                  aria-hidden="true"
                  tabIndex={-1}
                  onChange={(event) => {
                    const picker = pickerScopeRef.current;
                    pickerScopeRef.current = undefined;
                    if (picker === undefined) {
                      event.currentTarget.value = '';
                      return;
                    }
                    void uploadJoyCodeFiles(Array.from(event.currentTarget.files ?? []), picker);
                  }}
                />
                {mentionMenuOpen && (
                  <ul
                    id={mentionListboxId}
                    className="joy-code-mention-listbox"
                    role="listbox"
                    aria-label="Project entity mentions"
                  >
                    {filteredMentionCandidates.map((candidate, index) => {
                      const selected = index === clampedMentionIndex;
                      return (
                        <li
                          key={candidate.id}
                          id={`${mentionListboxId}-${candidate.id}`}
                          role="option"
                          aria-selected={selected}
                          className={selected ? 'is-active' : undefined}
                          onMouseDown={(event) => {
                            event.preventDefault();
                            selectMentionCandidate(candidate);
                          }}
                        >
                          <span className="joy-code-mention-kind">@{candidate.mentionKind}</span>
                          <span className="joy-code-mention-label" dir="auto">
                            {candidate.label}
                          </span>
                          <span className="joy-code-mention-meta" dir="auto">
                            {candidate.disambiguator}
                          </span>
                        </li>
                      );
                    })}
                  </ul>
                )}
                {(() => {
                  const activeSessionShare =
                    activeThread !== undefined
                      ? enrichedTelegramSharedBySessionId[activeThread.id]
                      : undefined;
                  const visibleRcCard =
                    rcCard !== undefined &&
                    rcCard.sessionId === activeThread?.id &&
                    (rcCard.kind !== 'active' || activeSessionShare !== undefined)
                      ? rcCard
                      : undefined;
                  const activeCardShare =
                    visibleRcCard?.kind === 'active'
                      ? (activeSessionShare ?? visibleRcCard)
                      : undefined;
                  const telegramSessionConnected =
                    activeThread !== undefined &&
                    telegramBridgeSnapshot.binding?.sessionId === activeThread.id;
                  const telegramRemoteReplying =
                    telegramBridgeSnapshot.headerState.running === true &&
                    telegramBridgeSnapshot.headerState.onStopRemoteTurn !== undefined &&
                    (telegramBridgeSnapshot.binding === undefined || telegramSessionConnected);
                  const activeBindingStatus = telegramBridgeSnapshot.status?.activeBinding;
                  const activeCardApprovalMode = activeBindingStatus?.approvalMode ?? 'off';
                  const pendingTelegramProposals = (
                    telegramBridgeSnapshot.status?.pendingProposals ?? []
                  ).filter(
                    (proposal) =>
                      telegramBridgeSnapshot.binding === undefined ||
                      proposal.bindingId === telegramBridgeSnapshot.binding.bindingId,
                  );
                  return (
                    <>
                      {pendingTelegramProposals.map((proposal) => {
                        const isDeciding = decidingProposalId === proposal.proposalId;
                        return (
                          <div
                            key={proposal.proposalId}
                            className={`joy-composer-remote-card joy-telegram-proposal-card${proposal.destructive ? ' is-destructive' : ''}`}
                            role="dialog"
                            aria-label={
                              proposal.destructive
                                ? 'Review Destructive Edit'
                                : 'Review Proposed Edit'
                            }
                            data-testid="joy-telegram-proposal-card"
                            data-proposal-id={proposal.proposalId}
                            data-risk-level={proposal.riskLevel}
                          >
                            <div className="joy-composer-remote-card-head">
                              <span className="joy-composer-remote-card-title">
                                {proposal.destructive
                                  ? 'Review Destructive Edit'
                                  : 'Review Proposed Edit'}
                                {' · '}
                                {proposal.alias}
                              </span>
                              <span
                                className={`joy-history-telegram-mode-badge ${proposal.destructive ? 'is-unavailable' : 'is-history'}`}
                              >
                                {proposal.destructive ? 'Destructive' : 'Safe edit'}
                              </span>
                            </div>
                            <p className="joy-history-telegram-meta">
                              <strong>{proposal.summary}</strong>
                            </p>
                            {proposal.details.length > 0 && (
                              <ul className="joy-telegram-proposal-details">
                                {proposal.details.map((line, idx) => (
                                  <li key={`${proposal.proposalId}-d-${idx}`}>{line}</li>
                                ))}
                              </ul>
                            )}
                            {proposalDecisionError !== undefined && (
                              <p className="joy-history-telegram-error" role="alert">
                                {proposalDecisionError}
                              </p>
                            )}
                            <div className="joy-history-telegram-actions">
                              <button
                                type="button"
                                className={`joy-history-toggle-btn joy-telegram-proposal-approve-btn${proposal.destructive ? ' is-destructive' : ''}`}
                                data-testid="joy-telegram-proposal-approve"
                                disabled={isDeciding || decidingProposalId !== undefined}
                                onClick={() => {
                                  if (telegramChannelBridge === undefined) return;
                                  setProposalDecisionError(undefined);
                                  setDecidingProposalId(proposal.proposalId);
                                  void telegramChannelBridge
                                    .decideEditProposal({
                                      proposalId: proposal.proposalId,
                                      decision: 'approve',
                                    })
                                    .then((result) => {
                                      if (result !== null && !result.ok) {
                                        const fallbackText =
                                          result.code === 'STALE'
                                            ? 'The project changed before approval could apply. Request the edit again.'
                                            : result.code === 'EXPIRED'
                                              ? 'This edit proposal expired before it could apply. Request it again.'
                                              : result.code === 'ALREADY_DECIDED'
                                                ? 'This edit proposal has already been resolved.'
                                                : result.code === 'UNAUTHORIZED'
                                                  ? 'Timeline editing is no longer authorized for this session.'
                                                  : 'Could not apply this edit proposal.';
                                        setProposalDecisionError(fallbackText);
                                      }
                                    })
                                    .finally(() => {
                                      setDecidingProposalId((cur) =>
                                        cur === proposal.proposalId ? undefined : cur,
                                      );
                                    });
                                }}
                              >
                                {isDeciding ? 'Applying…' : proposal.approveLabel}
                              </button>
                              <button
                                type="button"
                                className="joy-history-toggle-btn"
                                data-testid="joy-telegram-proposal-reject"
                                disabled={isDeciding || decidingProposalId !== undefined}
                                onClick={() => {
                                  if (telegramChannelBridge === undefined) return;
                                  setProposalDecisionError(undefined);
                                  setDecidingProposalId(proposal.proposalId);
                                  void telegramChannelBridge
                                    .decideEditProposal({
                                      proposalId: proposal.proposalId,
                                      decision: 'reject',
                                    })
                                    .then((result) => {
                                      if (result !== null && !result.ok) {
                                        setProposalDecisionError(
                                          result.code === 'ALREADY_DECIDED' ||
                                            result.code === 'EXPIRED'
                                            ? 'This edit proposal has already been resolved or expired.'
                                            : 'Could not reject this edit proposal.',
                                        );
                                      }
                                    })
                                    .finally(() => {
                                      setDecidingProposalId((cur) =>
                                        cur === proposal.proposalId ? undefined : cur,
                                      );
                                    });
                                }}
                              >
                                Reject
                              </button>
                            </div>
                          </div>
                        );
                      })}
                      {visibleRcCard !== undefined && (
                        <div
                          className="joy-composer-remote-card"
                          role={visibleRcCard.kind === 'unavailable' ? 'alert' : 'dialog'}
                          aria-label="Remote Control"
                          data-testid="joy-telegram-remote-card"
                          data-rc-state={visibleRcCard.kind}
                        >
                          <div className="joy-composer-remote-card-head">
                            <span className="joy-composer-remote-card-title">Remote Control</span>
                            <button
                              type="button"
                              className="joy-composer-remote-close-btn"
                              aria-label="Close remote control card"
                              data-rc-action="close"
                              onClick={() => setRcCard(undefined)}
                            >
                              ×
                            </button>
                          </div>
                          {visibleRcCard.kind === 'active' && activeCardShare !== undefined && (
                            <>
                              <div className="joy-composer-remote-card-status-row">
                                <p
                                  className="joy-history-telegram-meta"
                                  data-testid="joy-rc-connection-status"
                                >
                                  <strong>
                                    {telegramRemoteReplying
                                      ? 'Connected · Replying…'
                                      : telegramSessionConnected
                                        ? 'Connected'
                                        : 'Shared · Waiting for /sessions'}
                                  </strong>
                                </p>
                                <div className="joy-composer-remote-card-actions">
                                  {telegramRemoteReplying && (
                                    <button
                                      type="button"
                                      className="joy-history-toggle-btn"
                                      data-rc-action="stop-reply"
                                      data-testid="joy-rc-stop-reply"
                                      onClick={() =>
                                        telegramBridgeSnapshot.headerState.onStopRemoteTurn?.()
                                      }
                                    >
                                      Stop reply
                                    </button>
                                  )}
                                  <button
                                    type="button"
                                    className="joy-history-toggle-btn"
                                    data-rc-action="stop"
                                    onClick={() => void runTelegramRcCommand('off')}
                                  >
                                    Stop
                                  </button>
                                </div>
                              </div>
                              <p className="joy-history-telegram-meta">
                                <strong>{activeCardShare.alias}</strong>
                                {activeCardShare.modelLabel ? (
                                  <>
                                    {' '}
                                    · <strong>{activeCardShare.modelLabel}</strong>
                                  </>
                                ) : null}
                                {activeCardShare.continuationMode === 'exact'
                                  ? ' · Exact resume'
                                  : activeCardShare.continuationMode === 'history'
                                    ? ' · Saved history'
                                    : ''}
                              </p>
                              <p
                                className="joy-history-telegram-meta"
                                data-testid="joy-rc-approval-policy"
                              >
                                {activeCardApprovalMode === 'auto-all'
                                  ? 'Approval: Auto all (/approve all)'
                                  : activeCardApprovalMode === 'auto-safe'
                                    ? 'Approval: Auto safe (/approve auto)'
                                    : 'Approval: Review every edit (/approve off)'}
                              </p>
                            </>
                          )}
                          {visibleRcCard.kind === 'confirm-history' && (
                            <>
                              <div className="joy-history-telegram-mode-row">
                                <span
                                  className="joy-history-telegram-mode-badge is-history"
                                  data-testid="joy-rc-mode-badge"
                                >
                                  Saved history
                                </span>
                                <span className="joy-history-telegram-meta">
                                  <strong>{visibleRcCard.alias}</strong> ·{' '}
                                  {visibleRcCard.routeLabel}
                                </span>
                              </div>
                              <div className="joy-history-telegram-actions">
                                <button
                                  type="button"
                                  className="joy-history-toggle-btn is-primary"
                                  data-rc-action="confirm-history"
                                  disabled={visibleRcCard.submitting === true}
                                  onClick={() => {
                                    setRcCard((cur) =>
                                      cur?.kind === 'confirm-history'
                                        ? { ...cur, submitting: true }
                                        : cur,
                                    );
                                    void runTelegramRcCommand(`confirm ${visibleRcCard.alias}`);
                                  }}
                                >
                                  Confirm &amp; share
                                </button>
                              </div>
                            </>
                          )}
                          {visibleRcCard.kind === 'unavailable' && (
                            <p className="joy-history-telegram-error">{visibleRcCard.message}</p>
                          )}
                        </div>
                      )}
                      {(() => {
                        const activeStatus = joyAgentEngineClient?.getStatus();
                        const attachLabel = desktopAttachmentIntakeAvailable()
                          ? 'Attach media or Markdown'
                          : 'Attach image or Markdown';
                        const acpBusyOnThread =
                          activeAcpThreadId !== undefined && activeAcpThreadId === activeThread?.id;
                        const composerRunning = liveAgentBusy || acpBusyOnThread;
                        const stopActionActive =
                          (liveAgentBusy && activeRunId !== undefined) || acpBusyOnThread;
                        const sendActionDisabled =
                          sessionTransition ||
                          (isThinking && !stopActionActive) ||
                          (!isThinking && liveAgentBusy && activeRunId === undefined) ||
                          (pending === undefined && !composerRunning && draft.trim().length === 0);
                        const activeProviderId =
                          activeAcpSelection?.agentId ??
                          activeStatus?.providerId ??
                          activeStatus?.provider ??
                          null;
                        const activeAcpHumanName =
                          activeAcpSelection !== null
                            ? (activeAcpSelection.agentName ??
                              acpHarnessLabel(activeAcpSelection.agentId))
                            : undefined;
                        const defaultAcpModelEffort = (
                          agentId: string,
                          modelValue: string | undefined,
                        ): AgentReasoningEffort => {
                          if (agentId === 'qwen') {
                            if (/flash/iu.test(modelValue ?? '')) return 'low';
                            if (/3\.8/iu.test(modelValue ?? '')) return 'medium';
                            return 'high';
                          }
                          return 'high';
                        };
                        const matchedAcpAgent =
                          activeAcpSelection !== null
                            ? acpCatalogAgents.find(
                                (entry) => entry.id === activeAcpSelection.agentId,
                              )
                            : undefined;
                        const discoveredAcpModelChoices =
                          matchedAcpAgent?.configOptions?.find(
                            (opt) => opt.id === 'model' || opt.category === 'model',
                          )?.options ??
                          (activeAcpSelection?.agentId === 'qwen' ? DEFAULT_QWEN_ACP_MODELS : []);
                        const acpModelChoices: ReadonlyArray<{
                          readonly value: string;
                          readonly name: string;
                        }> =
                          activeAcpSelection !== null
                            ? (() => {
                                const list = [...discoveredAcpModelChoices];
                                const selVal = activeAcpSelection.modelOptionId?.trim();
                                if (
                                  selVal &&
                                  !list.some(
                                    (item) => item.value.toLowerCase() === selVal.toLowerCase(),
                                  )
                                ) {
                                  list.unshift({
                                    value: selVal,
                                    name: activeAcpSelection.modelName?.trim() || selVal,
                                  });
                                }
                                return list;
                              })()
                            : [];
                        const activeAcpChoice =
                          activeAcpSelection !== null
                            ? acpModelChoices.find(
                                (item) =>
                                  item.value.toLowerCase() ===
                                  (activeAcpSelection.modelOptionId ?? '').toLowerCase(),
                              )
                            : undefined;
                        const activeModelId =
                          activeAcpSelection !== null
                            ? (activeAcpChoice?.value ??
                              activeAcpSelection.modelOptionId ??
                              activeAcpSelection.modelName ??
                              `${activeAcpHumanName} (ACP)`)
                            : (activeStatus?.modelId ?? null);
                        const activeModelDisplayLabel =
                          activeAcpSelection !== null
                            ? (activeAcpChoice?.name ??
                              activeAcpSelection.modelName ??
                              activeAcpSelection.modelOptionId ??
                              `${activeAcpHumanName} (ACP)`)
                            : (activeStatus?.modelId ?? null);
                        const acpHasSeparateEffortOption = Boolean(
                          matchedAcpAgent?.configOptions?.some(
                            (opt) =>
                              opt.id === 'reasoningEffort' ||
                              opt.id === 'reasoning_effort' ||
                              opt.id === 'effort' ||
                              opt.category === 'reasoning' ||
                              opt.category === 'effort',
                          ),
                        );
                        const activeModelEmbeddedEffort =
                          activeModelDisplayLabel !== null &&
                          splitEmbeddedEffortLabel(activeModelDisplayLabel).embeddedEffortLabel !==
                            undefined;
                        const activeAcpEffort: AgentReasoningEffort | undefined =
                          activeAcpSelection !== null
                            ? activeModelEmbeddedEffort && !acpHasSeparateEffortOption
                              ? undefined
                              : ((activeModelId !== null
                                  ? activeAcpSelection.modelEfforts?.[activeModelId]
                                  : undefined) ??
                                activeAcpSelection.reasoningEffort ??
                                defaultAcpModelEffort(
                                  activeAcpSelection.agentId,
                                  activeModelId ?? undefined,
                                ))
                            : undefined;
                        const activeProfileId =
                          activeAcpSelection !== null
                            ? `acp:${activeAcpSelection.agentId}`
                            : (activeConnectionRoute?.connectionId ?? activeProviderId ?? 'active');
                        const quickPickerOptions: QuickPickerModelOption[] =
                          activeAcpSelection !== null && activeProviderId !== null
                            ? acpModelChoices.length > 0
                              ? acpModelChoices.map((choice) => {
                                  const hasEmbeddedEffort =
                                    splitEmbeddedEffortLabel(choice.name).embeddedEffortLabel !==
                                      undefined && !acpHasSeparateEffortOption;
                                  return {
                                    profileId: activeProfileId,
                                    profileName: `${activeAcpHumanName} (ACP)`,
                                    providerId: activeProviderId,
                                    ...(activeAcpHumanName === undefined
                                      ? {}
                                      : { providerLabel: activeAcpHumanName }),
                                    modelId: choice.value,
                                    displayLabel: choice.name,
                                    ...(hasEmbeddedEffort
                                      ? {}
                                      : {
                                          currentEffort:
                                            activeAcpSelection.modelEfforts?.[choice.value] ??
                                            defaultAcpModelEffort(
                                              activeAcpSelection.agentId,
                                              choice.value,
                                            ),
                                        }),
                                    supportedEfforts: hasEmbeddedEffort
                                      ? []
                                      : ['off', 'low', 'medium', 'high'],
                                  };
                                })
                              : activeModelId !== null
                                ? [
                                    {
                                      profileId: activeProfileId,
                                      profileName: `${activeAcpHumanName} (ACP)`,
                                      providerId: activeProviderId,
                                      ...(activeAcpHumanName === undefined
                                        ? {}
                                        : { providerLabel: activeAcpHumanName }),
                                      modelId: activeModelId,
                                      ...(activeModelDisplayLabel !== null
                                        ? { displayLabel: activeModelDisplayLabel }
                                        : {}),
                                      ...(activeAcpEffort === undefined
                                        ? {}
                                        : { currentEffort: activeAcpEffort }),
                                      supportedEfforts:
                                        activeModelEmbeddedEffort && !acpHasSeparateEffortOption
                                          ? []
                                          : ['off', 'low', 'medium', 'high'],
                                    },
                                  ]
                                : []
                            : activeModelId !== null && activeProviderId !== null
                              ? [
                                  {
                                    profileId: activeProfileId,
                                    profileName: activeConnectionRoute?.connectionId ?? 'Connected',
                                    providerId: activeProviderId,
                                    modelId: activeModelId,
                                    supportedEfforts: ['off', 'low', 'medium', 'high'],
                                  },
                                ]
                              : [];
                        return (
                          <JoyComposer
                            value={draft}
                            onChange={setDraft}
                            onSubmit={() => submitPrompt(draft)}
                            onStop={() => {
                              if (acpBusyOnThread && activeAcpThreadId !== undefined) {
                                const targetConv = activeAcpThreadId;
                                if (activeAcpRunControlRef.current?.threadId === targetConv) {
                                  activeAcpRunControlRef.current.stopNow();
                                } else {
                                  acpLiveTurnStore.stopActiveTurnForThread(targetConv);
                                  setActiveAcpThreadId(undefined);
                                  setThinkingThreadId((current) =>
                                    current === targetConv ? undefined : current,
                                  );
                                  acpLiveTurnStore.clearPermissionsForThread(targetConv);
                                }
                                void window.joyDesktop?.invoke?.('desktop.acp.cancel', {
                                  conversationId: targetConv,
                                  forceStop: true,
                                });
                                return;
                              }
                              livePauseBridge.terminateRun('cancelled');
                              if (activeRunId !== undefined) stopActiveRun(activeRunId);
                            }}
                            onSecondaryAction={pending !== undefined ? reject : undefined}
                            isRunning={composerRunning}
                            data-agent-action={stopActionActive ? 'stop' : 'submit'}
                            showSecondaryStopIcon={pending !== undefined}
                            readOnly={sessionTransition}
                            sendDisabled={sendActionDisabled}
                            placeholder="Describe the timeline edit you want…"
                            textareaAriaLabel="Message Joy Code"
                            sendAriaLabel={
                              isThinking
                                ? 'Joy Code is processing'
                                : pending === undefined
                                  ? 'Send message'
                                  : 'Stop current plan'
                            }
                            sendTitle={
                              isThinking ? 'Processing…' : pending === undefined ? 'Send' : 'Stop'
                            }
                            stopAriaLabel={(() => {
                              if (acpLiveTurn !== undefined) {
                                if (acpLiveTurn.activeTool !== undefined) {
                                  const activeStep = formatToolStep({
                                    label: acpLiveTurn.activeTool.label,
                                    status: acpLiveTurn.activeTool.status,
                                    argsSummary: acpLiveTurn.activeTool.argsSummary,
                                  });
                                  if (activeStep.kind === 'render') {
                                    return 'Stop Joy Code rendering';
                                  }
                                  if (activeStep.kind === 'run') {
                                    return 'Stop Joy Code running command';
                                  }
                                  if (activeStep.kind === 'write') {
                                    return 'Stop Joy Code editing files';
                                  }
                                  if (activeStep.kind === 'timeline') {
                                    return 'Stop Joy Code applying edit';
                                  }
                                  if (activeStep.kind === 'wait') {
                                    return 'Stop Joy Code waiting on task';
                                  }
                                  if (activeStep.kind === 'search') {
                                    return 'Stop Joy Code searching';
                                  }
                                  if (activeStep.kind === 'read') {
                                    return 'Stop Joy Code inspecting';
                                  }
                                }
                                return 'Stop Joy Code working';
                              }
                              return `Stop Joy Code ${liveAgentPhase ?? 'run'}`;
                            })()}
                            stopTitle="Stop"
                            attachAriaLabel={attachLabel}
                            attachTitle={attachLabel}
                            attachDisabled={
                              sessionTransition || attaching || onAttachAsset === undefined
                            }
                            inputRowClassName="joy-code-input"
                            submitButtonClassName="joy-code-send"
                            textDirection={
                              draftScopeSynced
                                ? activeComposerDraftStore.getDraft(activeDraftScopeKey)
                                    .textDirection
                                : 'auto'
                            }
                            draftStore={draftScopeSynced ? activeComposerDraftStore : undefined}
                            draftScopeKey={draftScopeSynced ? activeDraftScopeKey : undefined}
                            providerId={activeProviderId}
                            harnessLabel={activeAcpHumanName}
                            modelLabel={activeModelDisplayLabel}
                            reasoningEffort={
                              activeAcpSelection !== null
                                ? composerRunning
                                  ? activeAcpEffort
                                  : (pendingNextRunModel?.reasoningEffort ?? activeAcpEffort)
                                : liveAgentBusy
                                  ? activeStatus?.reasoningEffort
                                  : (pendingNextRunModel?.reasoningEffort ??
                                    activeStatus?.reasoningEffort)
                            }
                            modelPickerOpen={modelPickerOpen}
                            onOpenModelPicker={() => {
                              setHistoryPopoverOpen(false);
                              setStudioToolsOpen(false);
                              setRcCard(undefined);
                              setModelPickerOpen((open) => !open);
                            }}
                            footerAccessorySlot={
                              activeAcpSelection !== null ||
                              (activeSessionShare !== undefined && activeThread !== undefined) ? (
                                <>
                                  {activeAcpSelection !== null && (
                                    <button
                                      type="button"
                                      className={`joy-composer-auto-approve-pill${activeAcpSelection.autoApprove === true ? ' is-active' : ' is-off'}`}
                                      data-testid="joy-auto-approve-pill"
                                      data-tooltip={
                                        activeAcpSelection.autoApprove === true
                                          ? 'Auto Approve (On)'
                                          : 'Auto Approve (Off)'
                                      }
                                      aria-pressed={activeAcpSelection.autoApprove === true}
                                      aria-label={
                                        activeAcpSelection.autoApprove === true
                                          ? 'Auto Approve active — click to disable'
                                          : 'Enable Auto Approve'
                                      }
                                      title={
                                        activeAcpSelection.autoApprove === true
                                          ? 'Auto Approve (On) — click to require manual approval'
                                          : 'Auto Approve (Off) — click to auto-approve tool calls'
                                      }
                                      onClick={() => {
                                        const nextEnabled = activeAcpSelection.autoApprove !== true;
                                        acpSelectionStore.setAutoApprove(nextEnabled);
                                        syncAcpAutoApproveToDesktop(activeThread?.id, nextEnabled);
                                        if (nextEnabled && activeThread?.id !== undefined) {
                                          acpLiveTurnStore.clearPermissionsForThread(
                                            activeThread.id,
                                          );
                                        }
                                      }}
                                    >
                                      <ShieldAlertIcon size={15} />
                                    </button>
                                  )}
                                  {activeSessionShare !== undefined &&
                                    activeThread !== undefined && (
                                      <button
                                        type="button"
                                        className="joy-composer-remote-pill"
                                        data-testid="joy-telegram-remote-pill"
                                        aria-expanded={visibleRcCard?.kind === 'active'}
                                        title={`Remote Control active as "${activeSessionShare.alias}" — click to manage`}
                                        onClick={() => {
                                          setHistoryPopoverOpen(false);
                                          setModelPickerOpen(false);
                                          setRcCard((current) =>
                                            current?.kind === 'active' &&
                                            current.sessionId === activeThread.id
                                              ? undefined
                                              : {
                                                  kind: 'active',
                                                  sessionId: activeThread.id,
                                                  grantId: activeSessionShare.grantId,
                                                  alias: activeSessionShare.alias,
                                                  modelLabel: activeSessionShare.modelLabel,
                                                  ...(activeSessionShare.continuationMode ===
                                                  undefined
                                                    ? {}
                                                    : {
                                                        continuationMode:
                                                          activeSessionShare.continuationMode,
                                                      }),
                                                },
                                          );
                                        }}
                                      >
                                        <img
                                          src="/assets/ai-icons/telegram.svg"
                                          width={12}
                                          height={12}
                                          alt=""
                                          aria-hidden="true"
                                          draggable={false}
                                          className="joy-composer-remote-icon"
                                        />
                                        <span>Remote</span>
                                      </button>
                                    )}
                                </>
                              ) : undefined
                            }
                            onOpenAttach={() => {
                              if (
                                sessionTransitionRef.current ||
                                pickerScopeRef.current !== undefined
                              )
                                return;
                              pickerScopeRef.current = {
                                scope: currentGenerationScope(),
                                draftEpoch: draftEditEpochRef.current,
                                owner: {
                                  projectId: attachmentProjectRef.current,
                                  sessionId: sessionContractRef.current.activeSessionId,
                                },
                              };
                              attachInputRef.current?.click();
                            }}
                            attachmentsSlot={
                              pointedContext.refs.length > 0 ? (
                                <PointedContextPills
                                  refs={pointedContext.refs}
                                  hoveredOrdinal={pointedContext.hoveredOrdinal}
                                  disabled={sessionTransition}
                                  onHoverOrdinal={(ordinal) =>
                                    pointedContextStore.setHoveredOrdinal(ordinal)
                                  }
                                  onRemoveOrdinal={(ordinal) =>
                                    pointedContextStore.removeOrdinal(ordinal)
                                  }
                                />
                              ) : undefined
                            }
                            popoverSlot={
                              slashMenuOpen && activeSlashMatch !== undefined ? (
                                <JoySlashMenu
                                  id={slashListboxId}
                                  matches={activeSlashMatch.matches}
                                  activeIndex={clampedSlashIndex}
                                  onSelect={selectSlashCommand}
                                />
                              ) : modelPickerOpen ? (
                                <JoyModelQuickPicker
                                  open={modelPickerOpen}
                                  options={quickPickerOptions}
                                  activeHarnessLabel={activeAcpHumanName}
                                  activeProfileId={
                                    composerRunning
                                      ? activeProfileId
                                      : (pendingNextRunModel?.profileId ?? activeProfileId)
                                  }
                                  activeModelId={
                                    composerRunning
                                      ? activeModelId
                                      : (pendingNextRunModel?.modelId ?? activeModelId)
                                  }
                                  activeEffort={
                                    activeAcpSelection !== null
                                      ? composerRunning
                                        ? activeAcpEffort
                                        : (pendingNextRunModel?.reasoningEffort ?? activeAcpEffort)
                                      : liveAgentBusy
                                        ? activeStatus?.reasoningEffort
                                        : (pendingNextRunModel?.reasoningEffort ??
                                          activeStatus?.reasoningEffort)
                                  }
                                  activeRunInFlight={composerRunning}
                                  refreshingModels={refreshingAcpModels}
                                  onRefreshModels={() => void refreshAcpQuickPickerModels(true)}
                                  onSelectForNextRun={(selection) => {
                                    const chosenOpt = quickPickerOptions.find(
                                      (opt) => opt.modelId === selection.modelId,
                                    );
                                    setPendingNextRunModel({
                                      ...selection,
                                      ...(chosenOpt?.displayLabel === undefined
                                        ? {}
                                        : { displayLabel: chosenOpt.displayLabel }),
                                    });
                                    if (
                                      activeAcpSelection !== null &&
                                      selection.profileId === `acp:${activeAcpSelection.agentId}` &&
                                      !composerRunning
                                    ) {
                                      const nextModelEfforts =
                                        selection.reasoningEffort !== undefined
                                          ? {
                                              ...(activeAcpSelection.modelEfforts ?? {}),
                                              [selection.modelId]: selection.reasoningEffort,
                                            }
                                          : activeAcpSelection.modelEfforts;
                                      acpSelectionStore.select({
                                        ...activeAcpSelection,
                                        modelOptionId: selection.modelId,
                                        modelName: chosenOpt?.displayLabel ?? selection.modelId,
                                        ...(selection.reasoningEffort !== undefined
                                          ? {
                                              reasoningEffort: selection.reasoningEffort,
                                              ...(nextModelEfforts !== undefined
                                                ? { modelEfforts: nextModelEfforts }
                                                : {}),
                                            }
                                          : {}),
                                      });
                                    }
                                    setModelPickerOpen(false);
                                  }}
                                  onManageProviders={() => {
                                    setModelPickerOpen(false);
                                    onOpenSettings?.();
                                  }}
                                  onClose={() => setModelPickerOpen(false)}
                                />
                              ) : undefined
                            }
                            textareaRef={composerTextareaRef}
                            textareaRole="combobox"
                            textareaAriaAutocomplete="list"
                            textareaAriaHaspopup="listbox"
                            textareaAriaExpanded={mentionMenuOpen || slashMenuOpen}
                            textareaAriaControls={
                              mentionMenuOpen
                                ? mentionListboxId
                                : slashMenuOpen
                                  ? slashListboxId
                                  : undefined
                            }
                            textareaAriaActivedescendant={
                              activeMentionCandidate !== undefined
                                ? `${mentionListboxId}-${activeMentionCandidate.id}`
                                : activeSlashCommand !== undefined
                                  ? `${slashListboxId}-${activeSlashCommand.id}`
                                  : undefined
                            }
                            onTextareaChangeMeta={(nextVal, nextCursor) => {
                              draftEditEpochRef.current = coordinator.noteDraftInput(nextVal);
                              if (
                                intakeScopeRef.current !== undefined &&
                                intakeScopeRef.current.draftEpoch !== draftEditEpochRef.current
                              ) {
                                cancelAttachmentIntake(false);
                              }
                              setComposerCursor(nextCursor);
                              setActiveMentionIndex(0);
                              setMentionDismissedQuery(undefined);
                              setActiveSlashIndex(0);
                              setSlashDismissedQuery(undefined);
                            }}
                            onTextareaClick={(event) => {
                              setComposerCursor(
                                event.currentTarget.selectionStart ??
                                  event.currentTarget.value.length,
                              );
                            }}
                            onTextareaSelect={(event) => {
                              setComposerCursor(
                                event.currentTarget.selectionStart ??
                                  event.currentTarget.value.length,
                              );
                            }}
                            onTextareaFocus={() => {
                              recentDockRecordsRef.current = [];
                              dockReparentObserverRef.current?.takeRecords();
                            }}
                            onTextareaBlur={(event) => {
                              if (event.relatedTarget !== null) return;
                              const observer = dockReparentObserverRef.current;
                              if (observer === null) return;
                              const target = event.currentTarget;
                              const selectionStart = target.selectionStart;
                              const selectionEnd = target.selectionEnd;
                              const selectionDirection = target.selectionDirection;
                              queueMicrotask(() => {
                                const records = [
                                  ...recentDockRecordsRef.current,
                                  ...observer.takeRecords(),
                                ];
                                recentDockRecordsRef.current = [];
                                const wasRemoved = records.some((record) =>
                                  Array.from(record.removedNodes).some((node) =>
                                    node.contains(target),
                                  ),
                                );
                                const wasAdded = records.some((record) =>
                                  Array.from(record.addedNodes).some((node) =>
                                    node.contains(target),
                                  ),
                                );
                                if (
                                  wasRemoved &&
                                  wasAdded &&
                                  target.isConnected &&
                                  !target.disabled &&
                                  document.activeElement === document.body
                                ) {
                                  target.focus({ preventScroll: true });
                                  if (selectionStart !== null && selectionEnd !== null) {
                                    try {
                                      target.setSelectionRange(
                                        selectionStart,
                                        selectionEnd,
                                        selectionDirection ?? undefined,
                                      );
                                    } catch {
                                      /* Value may have cleared between submit and reparent. */
                                    }
                                  }
                                }
                              });
                            }}
                            onTextareaContextMenu={(event) => {
                              event.preventDefault();
                              setTextMenu({
                                x: event.clientX,
                                y: event.clientY,
                                items: buildTextFieldMenuItems(event.currentTarget),
                              });
                            }}
                            onBeforeKeyDown={(event) => {
                              if (sessionTransitionRef.current) {
                                event.preventDefault();
                                return true;
                              }
                              if (mentionMenuOpen) {
                                if (event.key === 'ArrowDown') {
                                  event.preventDefault();
                                  setActiveMentionIndex(
                                    (current) => (current + 1) % filteredMentionCandidates.length,
                                  );
                                  return true;
                                }
                                if (event.key === 'ArrowUp') {
                                  event.preventDefault();
                                  setActiveMentionIndex(
                                    (current) =>
                                      (current - 1 + filteredMentionCandidates.length) %
                                      filteredMentionCandidates.length,
                                  );
                                  return true;
                                }
                                if (
                                  (event.key === 'Enter' && !event.shiftKey) ||
                                  event.key === 'Tab'
                                ) {
                                  if (activeMentionCandidate !== undefined) {
                                    event.preventDefault();
                                    selectMentionCandidate(activeMentionCandidate);
                                    return true;
                                  }
                                }
                                if (event.key === 'Escape') {
                                  event.preventDefault();
                                  setMentionDismissedQuery(activeMentionQuery?.rawQuery);
                                  return true;
                                }
                              }
                              if (slashMenuOpen && activeSlashMatch !== undefined) {
                                if (event.key === 'ArrowDown') {
                                  event.preventDefault();
                                  setActiveSlashIndex(
                                    (current) => (current + 1) % activeSlashMatch.matches.length,
                                  );
                                  return true;
                                }
                                if (event.key === 'ArrowUp') {
                                  event.preventDefault();
                                  setActiveSlashIndex(
                                    (current) =>
                                      (current - 1 + activeSlashMatch.matches.length) %
                                      activeSlashMatch.matches.length,
                                  );
                                  return true;
                                }
                                if (
                                  (event.key === 'Enter' && !event.shiftKey) ||
                                  event.key === 'Tab'
                                ) {
                                  if (activeSlashCommand !== undefined) {
                                    event.preventDefault();
                                    selectSlashCommand(activeSlashCommand);
                                    return true;
                                  }
                                }
                                if (event.key === 'Escape') {
                                  event.preventDefault();
                                  setSlashDismissedQuery(activeSlashMatch.rawQuery);
                                  return true;
                                }
                              }
                              if (event.key === 'Escape' && rcCard !== undefined) {
                                event.preventDefault();
                                setRcCard(undefined);
                                return true;
                              }
                              if (event.key === 'Escape' && modelPickerOpen) {
                                event.preventDefault();
                                setModelPickerOpen(false);
                                return true;
                              }
                              if (event.key === 'Escape' && attachImportProgress !== undefined) {
                                event.preventDefault();
                                cancelAttachmentIntake(true);
                                return true;
                              }
                              return false;
                            }}
                          />
                        );
                      })()}
                    </>
                  );
                })()}
              </div>
            )}
          </div>
        </section>
      </div>
      {textMenu !== undefined && (
        <TimelineContextMenu menu={textMenu} onClose={() => setTextMenu(undefined)} />
      )}
    </PanelShell>
  );
}

function generationHandoffFromResult(
  value: unknown,
): { readonly requestId: string; readonly mediaKind: 'image' | 'video' } | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;
  const result = value as Record<string, unknown>;
  if (
    result.kind !== 'generation' ||
    typeof result.requestId !== 'string' ||
    (result.mediaKind !== 'image' && result.mediaKind !== 'video')
  )
    return undefined;
  return { requestId: result.requestId, mediaKind: result.mediaKind };
}

function partJobId(part: JoyCodeMessagePart): string | undefined {
  return part.kind === 'text' || part.kind === 'edit-receipt' || part.kind === 'acp-activity'
    ? undefined
    : part.jobId;
}

function isActiveGenerationState(state: JoyAgentGenerationJobSnapshot['state']): boolean {
  return state === 'queued' || state === 'running' || state === 'downloading';
}

function isTerminalGenerationState(state: JoyAgentGenerationJobSnapshot['state']): boolean {
  return !isActiveGenerationState(state);
}

function generationFailureReason(state: JoyCodeJobState): string {
  switch (state) {
    case 'cancelled':
      return 'Generation was cancelled.';
    case 'abandoned-locally':
      return 'Generation stopped on this computer.';
    case 'timed-out':
      return 'Generation took too long. Nothing was attached.';
    default:
      return 'Generation failed. Nothing was attached.';
  }
}

function isExplicitGenerationPrompt(prompt: string): boolean {
  return (
    /\b(?:generate|create|make|draw|produce)\b/i.test(prompt) &&
    /\b(?:image|picture|illustration|video)\b/i.test(prompt)
  );
}
