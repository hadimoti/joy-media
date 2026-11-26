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
import type { SpikeProject } from '@joy-media/project-schema';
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
  createAuditTrail,
  createPlan,
  createToolRegistry,
  dryRunPlan,
  buildEditorContext,
  runPlanAtomically,
  RevisionConflictError,
  validateCreativeBrief,
} from '@joy-media/agent-tools';
import type { AgentActor, AtomicRunResult, ProjectRevisionId } from '@joy-media/agent-tools';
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
  activateJoyCodeProjectSession,
  archiveJoyCodeProjectSession,
  createJoyCodeProjectSession,
  createJoyCodeSessionProject,
  deleteJoyCodeProjectSession,
  loadJoyCodeLocalSessionProject,
  joyCodeLocalSessionIndexKey,
  renameJoyCodeProjectSession,
  restoreJoyCodeProjectSession,
  saveJoyCodeLocalSessionProject,
  updateJoyCodeSessionConversation,
  updateJoyCodeSessionDraft,
} from './joy-code-session-project.js';
import type { JoyCodeProjectSessionContract } from './joy-code-session-contract.js';
import { projectJoyCodeSessionSupportReport } from './joy-code-diagnostics.js';
import { joyCodeRunConversationId } from './joy-code-run-scope.js';
import { JoyCodeSessionDiagnostics } from './JoyCodeSessionDiagnostics.js';
import { isJoyCodeProjectSessionContract } from '@joy-media/project-persistence';
import type { JoyCodeProjectSessionNativeHost } from './joy-code-session-native-adapter.js';
import { mapContractProjectId } from './joy-code-session-native-adapter.js';
import { useModalKeys } from './AppDialogs.js';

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
          Restore from the current Browser copy? The damaged native original will be preserved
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

function makeSessionEventId(): string {
  return `event-${globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random().toString(36).slice(2)}`}`;
}
import { JOY_MEDIA_ASSET_DND } from './TimelinePanel.js';
import {
  registerEditorPointerDndRoot,
  type EditorPointerDragPayload,
} from './editor-pointer-dnd.js';
import { PanelShell } from './PanelShell.js';
import joyCodeStateUrl from './brand-assets/joycode-state.gif';
import joyCodeStateStillUrl from './brand-assets/joycode-state-static.png';
import { lookEntityOptions } from './look-entities.js';
import type { AgentPolicyPreferences } from './agent-policy-settings.js';
import { approvalPolicyForAgentPolicy } from './agent-policy-settings.js';
import { openJoyCodeOpfsAssetCache } from './joycode-opfs-assets.js';
import { matchJoyCodeIntentId, type JoyCodeThreadStatus } from './joy-code-history.js';
import {
  addJoyCodeConversationMessage,
  createJoyCodeConversation,
  loadJoyCodeConversation,
  saveJoyCodeConversation,
  setJoyCodeConversationEntityReferences,
  setJoyCodeConversationStatus,
  type JoyCodeConversation,
} from './joy-code-conversation.js';
import {
  CheckIcon,
  CloseIcon,
  ColorAdjustIcon,
  EnhanceIcon,
  ListIcon,
  PlayIcon,
  PlusIcon,
  SaveIcon,
  SettingsGearIcon,
  UndoIcon,
} from './icons.js';
import { CreativeBriefPanel } from './CreativeBriefPanel.js';
import { JoyCodeReadinessSlot } from './joy-code-connect-model-card.js';
import { createRunStartAnnouncer } from './joy-code-run-gate.js';
import { RecipeRunControls, connectOnCardClick } from './joy-code-run-controls.js';
import { JoyCodeCompoundRunner } from './joy-code-compound-runner.js';
import { AgentPreviewBadge } from './AgentPreviewBadge.js';
import {
  AgentObservationConsent,
  type AgentObservationConsentScope,
} from './AgentObservationConsent.js';
import type { JoyAgentEngineClient, JoyAgentRunIterator } from './joy-agent/engine-client.js';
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
import { getDesktopAssetLibraryCatalog } from './desktop-client.js';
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
import type { JoyAgentPhase, JoyAgentSafeEvent } from './joy-agent/protocol.js';
import type { HostRpcHandlerContext } from './joy-agent/host-rpc.js';
import {
  createJoyAgentRunController,
  type JoyAgentRunController,
  type JoyAgentRunEventAcceptance,
} from './joy-agent/run-controller.js';
import {
  JOY_AGENT_SCOPED_RUN_EVENT_VERSION,
  JOY_AGENT_RUN_ERROR_CODES,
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
import { JoyCodeInlineText } from './joy-code-inline-marks.js';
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
import { BUILT_IN_LOOK_PACKS, type LookDefinition } from '@joy-media/motion-core';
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
import {
  deriveJoyAgentConversationEntityReferences,
  resolveJoyAgentConversationEntityReference,
  type JoyAgentConversationEntityReference,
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
import { inferJoyAgentTaskKind, targetForJoyAgentTask } from './agent-ui-targets.js';
import type { JoyCodeJobState, JoyCodeMessagePart } from './joy-code-history.js';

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
  ) => Promise<boolean>;
}
const MAX_COMPOSER_PROMPT_CHARS = 8_000;
const CREDENTIAL_LIKE_PROMPT =
  /(?:bearer\s+[A-Za-z0-9._~-]{16,}|(?:api[_-]?key|secret|token)\s*[:=]\s*\S{12,}|sk-[A-Za-z0-9_-]{20,})/i;
// The Persian alternatives are anchored on non-letter boundaries so a short
// pronoun such as این is not matched inside an ordinary word like اینکه.
const CONVERSATION_REFERENCE_WORD =
  /\b(?:that|this|same|previous|it)\b|(?<![\p{L}\p{M}])(?:همان|همین|این|آن|قبلی|اون|همونو|همینو)(?![\p{L}\p{M}])/iu;
const CONVERSATION_TITLE_WORD =
  /\b(?:title|heading|text)\b|(?<![\p{L}\p{M}])(?:عنوان|تیتر|متن)(?![\p{L}\p{M}])/iu;
const CONVERSATION_REFERENCE_AMBIGUOUS_MESSAGE =
  'JOY cannot safely determine which previous item to use. Select one item before continuing.';
const UNTESTED_MODEL_MESSAGE = 'The model capability is untested. Test a model in Agent Settings.';
type ComposerCapability = 'edit' | 'creative-brief' | 'recipes' | 'looks';

const LEGACY_JOY_AGENT_TOOL_NAMES = Object.freeze([
  'read_project_context',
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
      !isQcHostToolName(name) && name !== 'generate_media' && name !== 'attach_generated_media',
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
  readonly reverted: boolean;
  readonly savedWorkflowId?: string;
  /** The table entry for a failed run. The card shows its sentence, never the engine's errors. */
  readonly failureKey?: JoyCodeMessageKey | undefined;
}

export interface JoyAgentAttachedAsset {
  readonly assetId: string;
  readonly kind: 'image' | 'video' | 'markdown';
  readonly displayName: string;
  /** Present when the file lives under OPFS joy-media-assets/joycode/. */
  readonly source?: 'joycode-folder';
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

function initialJoyCodeConversation(
  storage: ProjectWriterStorage,
  projectId: string,
): JoyCodeConversation {
  try {
    const existing = loadJoyCodeConversation(storage, projectId);
    if (existing !== undefined) return existing;
  } catch {
    // Storage can be disabled by browser policy. The composer still works in memory.
  }
  return createJoyCodeConversation(makeJoyCodeId('conversation'), new Date().toISOString());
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
  attachedAssets = [],
  onDetachAsset,
  onAttachAsset,
  settings,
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
  nativeProjectSessionHostFactory,
  onJoyCodeSessionIdentityChange,
  nativeApprovalRequired,
  nativeApproval,
  onOpenSettings,
  generatedMedia,
  generationAdapter,
  onSeek,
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
  readonly attachedAssets?: readonly JoyAgentAttachedAsset[];
  readonly onDetachAsset?: (assetId: string) => void;
  readonly onAttachAsset?: (asset: JoyAgentAttachedAsset) => void;
  readonly settings: AgentPolicyPreferences;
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
  readonly nativeProjectSessionHostFactory?: () => Promise<
    JoyCodeProjectSessionNativeHost | undefined
  >;
  readonly onJoyCodeSessionIdentityChange?: (sessionId: string) => void;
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
  /** Moves the editor playhead (microseconds). A QC report card's timecodes call it. */
  readonly onSeek?: (timeUs: number) => void;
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
  const joyCodeDropTargetRef = useRef<HTMLDivElement>(null);
  const [pending, setPending] = useState<PendingPlan | undefined>(undefined);
  const [lastRun, setLastRun] = useState<LastRun | undefined>(undefined);
  const [thinkingThreadId, setThinkingThreadId] = useState<string | undefined>(undefined);
  const [agentPhase, setAgentPhase] = useState<JoyAgentPhase | undefined>(undefined);
  const [agentRunId, setAgentRunId] = useState<string | undefined>(undefined);
  const [composerCapability, setComposerCapability] = useState<ComposerCapability>('edit');
  const [looksActivityOpen, setLooksActivityOpen] = useState(false);
  const updateGenerationPartEvent = useEffectEvent(updateGenerationPart);
  useEffect(() => {
    if (composerCapability !== 'looks') setLooksActivityOpen(false);
  }, [composerCapability]);
  const [textMenu, setTextMenu] = useState<TimelineContextMenuState | undefined>(undefined);
  const [attachError, setAttachError] = useState<string | undefined>(undefined);
  const [attaching, setAttaching] = useState(false);
  const engineStatus = joyAgentEngineClient?.getStatus();
  const capability = engineStatus?.capability;
  const privacyMode = settings.privacyMode;
  const isEditReady = capability === 'tool-loop' && privacyMode !== 'local-only';
  const isDisconnected = !isEditReady;
  let readinessText = '';
  if (capability === undefined) {
    readinessText =
      'Connect a model with JOY edit tools in Agent Settings to run natural-language JOY edits.';
  } else if (capability === 'untested') {
    readinessText = 'The model capability is untested. Test a model in Agent Settings.';
  } else if (capability === 'incompatible') {
    readinessText = 'The configured model is incompatible. Test another model in Agent Settings.';
  } else if (capability === 'plan-only') {
    readinessText =
      'This model supports Creative Brief only. Connect a model with JOY edit tools in Agent Settings to run natural-language edits.';
  } else if (capability === 'tool-loop' && privacyMode === 'local-only') {
    readinessText =
      'Local-only privacy mode prevents natural-language edits. Change privacy in Agent Settings.';
  } else {
    readinessText =
      'Edit readiness requires a tool-loop capable model. Configure a model in Agent Settings.';
  }
  const [sessionContract, setSessionContract] = useState<JoyCodeProjectSessionContract>(() => {
    const loaded = loadJoyCodeLocalSessionProject(storage, project.id);
    if (loaded.status === 'ready') return loaded.record;
    if (loaded.status === 'corrupt' && loaded.fallback !== undefined) return loaded.fallback;
    const now = new Date().toISOString();
    const id = globalThis.crypto?.randomUUID?.() ?? `session-${Date.now()}`;
    return createJoyCodeSessionProject(project.id, id, now);
  });
  const sessionContractRef = useRef(sessionContract);
  sessionContractRef.current = sessionContract;
  const [sessionTransition, setSessionTransition] = useState(false);
  const sessionTransitionRef = useRef(false);
  const sessionScopeEpochRef = useRef(0);
  const nativeSessionHostRef = useRef<JoyCodeProjectSessionNativeHost | undefined>(undefined);
  const nativeRecoveryHostRef = useRef<JoyCodeProjectSessionNativeHost | undefined>(undefined);
  const nativeIndexRevisionRef = useRef<string | null | undefined>(undefined);
  const nativeLastCommittedRef = useRef<string | undefined>(undefined);
  const nativeCommitQueueRef = useRef<Promise<void>>(Promise.resolve());
  const nativeWritesBlockedRef = useRef(false);
  const nativeSessionReadCompleteRef = useRef(false);
  const [nativeReadyVersion, setNativeReadyVersion] = useState(0);
  const [sessionPersistenceNotice, setSessionPersistenceNotice] = useState<string | undefined>();
  const sessionPersistenceStatusRef = useRef<HTMLDivElement>(null);
  const [nativeRecoveryAvailable, setNativeRecoveryAvailable] = useState(false);
  const [nativeRecoveryConfirm, setNativeRecoveryConfirm] = useState(false);
  const localSessionIndexRawRef = useRef(readLocalSessionIndexRaw(storage, project.id));
  const [sessionRenameValue, setSessionRenameValue] = useState('');
  const [sessionRenameOpen, setSessionRenameOpen] = useState(false);
  const commitNativeSessionContract = useCallback(
    async (record: JoyCodeProjectSessionContract): Promise<void> => {
      const host = nativeSessionHostRef.current;
      if (host === undefined) {
        if (nativeProjectSessionHostFactory !== undefined && !nativeSessionReadCompleteRef.current)
          throw new Error('native session index is still loading');
        return;
      }
      const serialized = JSON.stringify(record);
      if (serialized === nativeLastCommittedRef.current) return;
      const operation = nativeCommitQueueRef.current
        .catch(() => undefined)
        .then(async () => {
          if (nativeSessionHostRef.current !== host)
            throw new Error('native session scope changed');
          const expectedIndexRevision = nativeIndexRevisionRef.current;
          if (expectedIndexRevision === undefined)
            throw new Error('native session index is not loaded');
          const nextIndexRevision = `joy-code-index-${Date.now()}-${globalThis.crypto?.randomUUID?.() ?? Math.random().toString(36).slice(2)}`;
          const response = await host.commitProject({
            expectedIndexRevision,
            indexRevision: nextIndexRevision,
            operationId: `joy-code-operation-${globalThis.crypto?.randomUUID?.() ?? Math.random().toString(36).slice(2)}`,
            record,
          });
          if (
            !isRecord(response) ||
            (response.status !== 'committed' && response.status !== 'replayed') ||
            response.indexRevision !== nextIndexRevision
          )
            throw new Error('native session compare-and-swap did not commit');
          nativeIndexRevisionRef.current = nextIndexRevision;
          nativeLastCommittedRef.current = serialized;
          setSessionPersistenceNotice(undefined);
        });
      nativeCommitQueueRef.current = operation;
      try {
        await operation;
      } catch (error) {
        nativeWritesBlockedRef.current = true;
        setSessionPersistenceNotice(
          'Native session save conflicted or failed. Your Browser copy is preserved; reload before retrying.',
        );
        throw error;
      }
    },
    [nativeProjectSessionHostFactory],
  );
  const activeSession = sessionContract.sessions.find(
    (candidate) => candidate.id === sessionContract.activeSessionId,
  );
  const [draft, setDraft] = useState(() => activeSession?.draft ?? '');
  const draftRef = useRef(draft);
  draftRef.current = draft;
  const draftEditEpochRef = useRef(0);
  const [conversation, setConversationState] = useState<JoyCodeConversation>(
    () => activeSession?.conversation ?? initialJoyCodeConversation(storage, project.id),
  );
  const persistLocalSessionContract = useCallback(
    (record: JoyCodeProjectSessionContract) => {
      const serialized = JSON.stringify(record);
      saveJoyCodeLocalSessionProject(storage, project.id, record, localSessionIndexRawRef.current);
      localSessionIndexRawRef.current = serialized;
    },
    [project.id, storage],
  );
  const mirrorConfirmedSession = (record: JoyCodeProjectSessionContract) => {
    try {
      persistLocalSessionContract(record);
    } catch (error) {
      if (
        nativeSessionHostRef.current === undefined ||
        nativeLastCommittedRef.current !== JSON.stringify(record)
      )
        throw error;
      setSessionPersistenceNotice(
        'The native session was saved. The Browser copy could not be updated and is preserved.',
      );
    }
  };
  const contractWithCurrentDraft = () => {
    const current = sessionContractRef.current;
    const active = current.sessions.find((entry) => entry.id === current.activeSessionId);
    if (active?.draft === draft) return current;
    const next = updateJoyCodeSessionDraft(current, draft);
    sessionContractRef.current = next;
    setSessionContract(next);
    persistLocalSessionContract(next);
    return next;
  };
  const conversationRef = useRef(conversation);
  conversationRef.current = conversation;
  useEffect(() => {
    sessionTransitionRef.current = false;
    setSessionTransition(false);
    nativeSessionHostRef.current = undefined;
    nativeRecoveryHostRef.current = undefined;
    nativeIndexRevisionRef.current = undefined;
    nativeLastCommittedRef.current = undefined;
    nativeWritesBlockedRef.current = false;
    nativeSessionReadCompleteRef.current = nativeProjectSessionHostFactory === undefined;
    setNativeRecoveryAvailable(false);
    setNativeRecoveryConfirm(false);
    if (nativeProjectSessionHostFactory === undefined) return;
    let current = true;
    let effectHost: JoyCodeProjectSessionNativeHost | undefined;
    const original = JSON.stringify(sessionContractRef.current);
    const originalDraftEpoch = draftEditEpochRef.current;
    void nativeProjectSessionHostFactory()
      .then(async (host) => {
        if (!current) return;
        if (host === undefined) {
          nativeSessionReadCompleteRef.current = true;
          return;
        }
        nativeSessionHostRef.current = host;
        effectHost = host;
        const response = await host.readProject();
        if (!current) return;
        if (!isRecord(response)) throw new Error('invalid native session read');
        if (response.status === 'missing') {
          if (
            response.projectId !== host.catalogProjectId ||
            typeof response.projectRevision !== 'string'
          )
            throw new Error('native missing-session scope could not be verified');
          nativeIndexRevisionRef.current = null;
          nativeSessionReadCompleteRef.current = true;
          setNativeReadyVersion((value) => value + 1);
          setSessionPersistenceNotice('Native session store is ready.');
          return;
        }
        if (response.status === 'corrupt' && response.code === 'INVALID_STORED_RECORD') {
          nativeSessionHostRef.current = undefined;
          nativeRecoveryHostRef.current = host;
          nativeWritesBlockedRef.current = true;
          nativeSessionReadCompleteRef.current = true;
          const local = loadJoyCodeLocalSessionProject(storage, project.id);
          setSessionPersistenceNotice(
            'Native sessions are damaged. Your Browser copy is preserved.',
          );
          if (local.status === 'ready' && local.source === 'local-index') {
            try {
              const inspection = await host.inspectCorruption();
              if (!current || nativeRecoveryHostRef.current !== host) return;
              setNativeRecoveryAvailable(
                isRecord(inspection.result) &&
                  inspection.result.schemaVersion === 1 &&
                  inspection.result.status === 'corrupt' &&
                  typeof inspection.result.fingerprint === 'string' &&
                  /^[a-f0-9]{64}$/.test(inspection.result.fingerprint),
              );
            } catch {
              // Unsupported or inaccessible damage stays protected without offering repair.
            }
          }
          return;
        }
        if (
          response.status !== 'ready' ||
          response.projectId !== host.catalogProjectId ||
          (response.indexRevision !== null && typeof response.indexRevision !== 'string') ||
          !isJoyCodeProjectSessionContract(response.record, host.catalogProjectId)
        )
          throw new Error('native session record could not be verified');
        const browserRecord = mapContractProjectId(response.record, host.browserProjectId);
        if (
          localSessionIndexRawRef.current !== null &&
          JSON.stringify(sessionContractRef.current) !== JSON.stringify(browserRecord)
        ) {
          nativeSessionHostRef.current = undefined;
          nativeSessionReadCompleteRef.current = true;
          setSessionPersistenceNotice(
            'The native and Browser session copies differ. Both are preserved; reload or compare before continuing.',
          );
          return;
        }
        if (
          JSON.stringify(sessionContractRef.current) !== original ||
          draftEditEpochRef.current !== originalDraftEpoch
        ) {
          nativeSessionHostRef.current = undefined;
          nativeSessionReadCompleteRef.current = true;
          setSessionPersistenceNotice(
            'A native session changed while this panel was opening. Local edits are preserved; reload to compare.',
          );
          return;
        }
        nativeIndexRevisionRef.current = response.indexRevision;
        nativeSessionReadCompleteRef.current = true;
        if (response.indexRevision !== null)
          nativeLastCommittedRef.current = JSON.stringify(browserRecord);
        setNativeReadyVersion((value) => value + 1);
        sessionContractRef.current = browserRecord;
        setSessionContract(browserRecord);
        const selected = browserRecord.sessions.find(
          (entry) => entry.id === browserRecord.activeSessionId,
        )!;
        conversationRef.current = selected.conversation;
        setConversationState(selected.conversation);
        setDraft(selected.draft ?? '');
        setSessionPersistenceNotice(undefined);
      })
      .catch(() => {
        if (!current) return;
        nativeSessionReadCompleteRef.current = true;
        nativeSessionHostRef.current = undefined;
        setSessionPersistenceNotice(
          'Native sessions are unavailable. Your Browser copy is preserved.',
        );
      });
    return () => {
      current = false;
      sessionScopeEpochRef.current += 1;
      if (nativeSessionHostRef.current === effectHost) nativeSessionHostRef.current = undefined;
      if (nativeRecoveryHostRef.current === effectHost) nativeRecoveryHostRef.current = undefined;
    };
  }, [nativeProjectSessionHostFactory, project.id, storage]);

  useEffect(() => {
    const expectedIndexRevision = nativeIndexRevisionRef.current;
    if (
      nativeSessionHostRef.current === undefined ||
      expectedIndexRevision === undefined ||
      nativeWritesBlockedRef.current ||
      sessionTransitionRef.current
    )
      return;
    const record = sessionContract;
    if (JSON.stringify(record) === nativeLastCommittedRef.current) return;
    void commitNativeSessionContract(record).catch(() => undefined);
  }, [commitNativeSessionContract, nativeReadyVersion, sessionContract, sessionTransition]);

  useEffect(() => {
    onJoyCodeSessionIdentityChange?.(sessionContract.activeSessionId);
  }, [onJoyCodeSessionIdentityChange, sessionContract.activeSessionId]);
  const setConversation: typeof setConversationState = (action) => {
    const next = typeof action === 'function' ? action(conversationRef.current) : action;
    conversationRef.current = next;
    setConversationState(next);
    try {
      const contract = updateJoyCodeSessionConversation(sessionContractRef.current, next);
      sessionContractRef.current = contract;
      setSessionContract(contract);
      persistLocalSessionContract(contract);
      if (nativeProjectSessionHostFactory === undefined)
        saveJoyCodeConversation(storage, project.id, next);
    } catch {
      setSessionPersistenceNotice(
        'This session changed in another window or storage is unavailable. Your current conversation is still open; reload before continuing.',
      );
    }
  };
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
  const [creativeBriefContext, setCreativeBriefContext] = useState<CreativeBriefV1 | undefined>(
    undefined,
  );
  const proposalTargetsRef = useRef(new Map<string, readonly JoyAgentTarget[]>());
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
  const activeModelRunIdRef = useRef<string | undefined>(undefined);
  /** The request each failure card's "Try again" re-runs, saved when the failure happens. */
  const [retryTargets] = useState(createJoyCodeRetryTargets);
  const activeComposerHostLeaseRef = useRef<JoyAgentComposerHostLease | undefined>(undefined);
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
        message: 'Test image capability in JOY Agent Settings before reviewing local images.',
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
      agentPresenceStore?.clear();
      clearAgentPreviewForSourceRun(invocation.scope.runId);
      setRecipeRunningId(undefined);
      if (activeModelRunIdRef.current === invocation.scope.runId)
        activeModelRunIdRef.current = undefined;
      setAgentPhase('cancelled');
      return true;
    },
    [
      agentPresenceStore,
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
        display: 'JOY preview rendered and ready for review.',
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
      agentPresenceStore?.dispatch(deferred.presence);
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
      preparedChangesRef.current.clear();
    };
  }, [cancelRecipeInvocation, revokeActiveComposerHostLease, settleObservationReviewWaiter]);

  useEffect(() => {
    const previous = sessionScopeRef.current;
    const scopeChanged =
      previous.projectId !== project.id ||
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
    agentPresenceStore?.clear();
    sessionScopeRef.current = {
      projectId: project.id,
      session,
      revision: session.projectRevisionId,
    };
  }, [
    agentPresenceStore,
    agentPreviewStore,
    cancelRecipeInvocation,
    discardObservationReview,
    joyAgentEngineClient,
    preparedChanges,
    project.id,
    revokeActiveComposerHostLease,
    runController,
    session,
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
  // Internal runner records retain a threadId field for compatibility with
  // plans and audit entries. It is now the stable project conversation ID.
  const activeThread = conversation;
  const modelView =
    modelChangeSetId === undefined ? undefined : preparedChanges.getView(modelChangeSetId);
  const modelPreviewReady =
    modelView !== undefined &&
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
      latestSettingsRef.current.privacyMode !== 'local-only' &&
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
          conversationMessages: conversation.messages.slice(-8).map((message) => ({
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
    conversation.messages,
    registerObservationReviewCandidate,
    waitForObservationReview,
    qcImageSupported,
    qcPrivacyAllowed,
  ]);

  const isRecipeRunnerReady = isEditReady && creativeSkillDeps !== undefined;
  // No model is connected: one calm card says so once, on every Joy Code
  // surface. The other disconnected states keep their own wording, because
  // there the user has to know what is wrong with the model they connected.
  const showConnectCard = capability === undefined && creativeSkillDeps !== undefined;
  let recipeReadinessText = '';
  if (creativeSkillDeps === undefined) {
    recipeReadinessText =
      'The JOY recipe runner is unavailable in this editor session. Open JOY Agent Settings to check the connection.';
  } else if (capability === undefined) {
    recipeReadinessText = 'Connect a model with JOY edit tools in Agent Settings to run recipes.';
  } else if (capability === 'untested') {
    recipeReadinessText =
      'The model capability is untested. Test a model in Agent Settings before running recipes.';
  } else if (capability === 'incompatible') {
    recipeReadinessText =
      'The configured model is incompatible. Test another model in Agent Settings.';
  } else if (capability === 'plan-only') {
    recipeReadinessText =
      'This model supports Creative Brief only. Connect a model with JOY edit tools in Agent Settings to run recipes.';
  } else if (capability === 'tool-loop' && privacyMode === 'local-only') {
    recipeReadinessText =
      'Local-only privacy mode prevents recipe model runs. Change privacy in Agent Settings.';
  } else {
    recipeReadinessText =
      'Recipes require a tool-loop capable model. Configure one in Agent Settings.';
  }

  const isAgentLookRunnerReady = isEditReady && creativeSkillDeps !== undefined;
  let lookReadinessText = '';
  if (creativeSkillDeps === undefined) {
    lookReadinessText =
      'The JOY Looks runner is unavailable in this editor session. Open JOY Agent Settings to check the connection.';
  } else if (capability === undefined) {
    lookReadinessText =
      'Ask JOY for Looks needs a model with JOY edit tools. Connect one in Agent Settings.';
  } else if (capability === 'untested') {
    lookReadinessText =
      'The model capability is untested. Test a model in Agent Settings before asking JOY to work with Looks.';
  } else if (capability === 'incompatible') {
    lookReadinessText =
      'The configured model is incompatible. Test another model in Agent Settings.';
  } else if (capability === 'plan-only') {
    lookReadinessText =
      'This model supports Creative Brief only. Ask JOY for Looks needs a model with JOY edit tools.';
  } else if (capability === 'tool-loop' && privacyMode === 'local-only') {
    lookReadinessText =
      'Local-only privacy mode prevents Ask JOY for Looks. Change privacy in Agent Settings.';
  } else {
    lookReadinessText =
      'Ask JOY for Looks requires a tool-loop capable model. Configure one in Agent Settings.';
  }

  useEffect(() => {
    // Do not save the prior project's conversation under a newly selected
    // project key during React's state-transition render. The next render
    // persists only the replacement conversation owned by this project.
    if (conversationProjectIdRef.current !== project.id) {
      sessionScopeEpochRef.current += 1;
      sessionTransitionRef.current = false;
      setSessionTransition(false);
      conversationProjectIdRef.current = project.id;
      localSessionIndexRawRef.current = readLocalSessionIndexRaw(storage, project.id);
      const loaded = loadJoyCodeLocalSessionProject(storage, project.id);
      const nextContract =
        loaded.status === 'ready'
          ? loaded.record
          : loaded.status === 'corrupt' && loaded.fallback !== undefined
            ? loaded.fallback
            : createJoyCodeSessionProject(
                project.id,
                globalThis.crypto?.randomUUID?.() ?? `session-${Date.now()}`,
                new Date().toISOString(),
              );
      sessionContractRef.current = nextContract;
      setSessionContract(nextContract);
      const active = nextContract.sessions.find(
        (entry) => entry.id === nextContract.activeSessionId,
      );
      setDraft(active?.draft ?? '');
      setConversationState(active?.conversation ?? initialJoyCodeConversation(storage, project.id));
      return;
    }
    // Wait for native hydration before persisting the initial local session.
    if (nativeProjectSessionHostFactory !== undefined && !nativeSessionReadCompleteRef.current)
      return;
    // Session transitions coordinate two stores. Timer/render autosaves must
    // not republish the outgoing active ID after native has begun switching.
    if (sessionTransitionRef.current) return;
    try {
      persistLocalSessionContract(sessionContract);
      if (nativeProjectSessionHostFactory === undefined)
        saveJoyCodeConversation(storage, project.id, conversation);
    } catch {
      // Conversation persistence is optional; never block editing when storage is unavailable.
    }
  }, [
    conversation,
    nativeProjectSessionHostFactory,
    nativeReadyVersion,
    persistLocalSessionContract,
    project.id,
    sessionContract,
    sessionTransition,
    storage,
  ]);

  useEffect(() => {
    const timer = window.setTimeout(() => {
      if (sessionTransitionRef.current) return;
      try {
        const current = sessionContractRef.current;
        const active = current.sessions.find((entry) => entry.id === current.activeSessionId);
        if ((active?.draft ?? '') === draft) return;
        const next = updateJoyCodeSessionDraft(current, draft);
        sessionContractRef.current = next;
        setSessionContract(next);
        persistLocalSessionContract(next);
      } catch {
        setSessionPersistenceNotice(
          'This session draft changed in another window or could not be saved.',
        );
      }
    }, 250);
    return () => window.clearTimeout(timer);
  }, [draft, persistLocalSessionContract, project.id, storage]);

  const cancelActiveSessionRun = (reason: string) => {
    const run = runController.getSnapshot().run;
    if (run !== undefined && !['completed', 'failed', 'cancelled'].includes(run.state)) {
      const lease = activeComposerHostLeaseRef.current;
      if (lease !== undefined) {
        interruptJoyAgentComposerHostLease(lease, new Date().toISOString(), reason);
      }
      cancelRunLifecycle(run.scope.runId, reason);
      void joyAgentEngineClient?.cancel(run.scope.runId).catch(() => undefined);
    }
    if (recipeRunScopeRef.current !== undefined)
      cancelRecipeInvocation(recipeRunScopeRef.current.runId, reason);
    recipeRunScopeRef.current = undefined;
  };

  const switchJoyCodeSession = async (sessionId: string) => {
    if (sessionTransitionRef.current || sessionId === sessionContractRef.current.activeSessionId)
      return;
    sessionTransitionRef.current = true;
    const transitionEpoch = ++sessionScopeEpochRef.current;
    invalidatePendingGenerationApprovals();
    const startedDraftEpoch = draftEditEpochRef.current;
    let acknowledged: JoyCodeProjectSessionContract | undefined;
    let outgoingDraftSavedToBrowser = false;
    setSessionTransition(true);
    cancelActiveSessionRun('JOY run cancelled after switching sessions.');
    const now = new Date().toISOString();
    try {
      const current = contractWithCurrentDraft();
      const target = current.sessions.find((entry) => entry.id === sessionId);
      if (target === undefined) throw new Error('JOY_CODE_SESSION_MISSING');
      const restored =
        target.archivedAt === undefined
          ? current
          : restoreJoyCodeProjectSession(current, sessionId, now, makeSessionEventId());
      const next = activateJoyCodeProjectSession(restored, sessionId, now, makeSessionEventId());
      await commitNativeSessionContract(next);
      if (
        generationProjectRef.current !== project.id ||
        sessionScopeEpochRef.current !== transitionEpoch
      )
        return;
      // A queued input event from an already-open composer still belongs to the
      // old session. Carry it forward before publishing the new active session.
      const latestOldSession = sessionContractRef.current.sessions.find(
        (entry) => entry.id === current.activeSessionId,
      );
      const latestDraft =
        draftEditEpochRef.current !== startedDraftEpoch
          ? draftRef.current
          : (latestOldSession?.draft ?? draftRef.current);
      const preservedForOldSession = {
        ...next,
        sessions: next.sessions.map((entry) =>
          entry.id === current.activeSessionId ? { ...entry, draft: latestDraft } : entry,
        ),
      };
      // The native active-session switch is now authoritative. Publish B before
      // the optional outgoing-draft CAS so a competing writer cannot leave the
      // UI showing A while native storage already names B.
      mirrorConfirmedSession(next);
      acknowledged = preservedForOldSession;
      sessionContractRef.current = preservedForOldSession;
      setSessionContract(preservedForOldSession);
      const selected = preservedForOldSession.sessions.find((entry) => entry.id === sessionId)!;
      conversationRef.current = selected.conversation;
      setConversationState(selected.conversation);
      setDraft(selected.draft ?? '');
      setPending(undefined);
      setLastRun(undefined);
      setAgentRunId(undefined);
      try {
        persistLocalSessionContract(preservedForOldSession);
        outgoingDraftSavedToBrowser = true;
      } catch {
        setSessionPersistenceNotice(
          'The new session is active, but the outgoing draft could not be saved in Browser storage. Keep this panel open and copy the draft before continuing.',
        );
      }
      if (JSON.stringify(preservedForOldSession) !== JSON.stringify(next)) {
        await commitNativeSessionContract(preservedForOldSession);
        if (
          generationProjectRef.current !== project.id ||
          sessionScopeEpochRef.current !== transitionEpoch
        )
          return;
        mirrorConfirmedSession(preservedForOldSession);
      }
    } catch {
      if (acknowledged !== undefined) {
        // A lost follow-up CAS cannot undo the already-acknowledged native
        // switch. Keep B active and retain the queued draft in the Browser
        // session record for recovery instead of reverting to stale A.
        sessionContractRef.current = acknowledged;
        setSessionContract(acknowledged);
        const selected = acknowledged.sessions.find(
          (entry) => entry.id === acknowledged!.activeSessionId,
        )!;
        conversationRef.current = selected.conversation;
        setConversationState(selected.conversation);
        setDraft(selected.draft ?? '');
        if (outgoingDraftSavedToBrowser) {
          setSessionPersistenceNotice(
            'The new session is active. The outgoing draft is retained in Browser storage, but its native save conflicted; reload to compare before continuing.',
          );
        } else {
          setSessionPersistenceNotice(
            'The new session is active, but the outgoing draft could not be confirmed in Browser storage or native storage. Keep this panel open and copy it before continuing.',
          );
        }
      } else {
        setAttachError(
          'This session could not be switched because the project session record could not be saved.',
        );
      }
    } finally {
      if (sessionScopeEpochRef.current === transitionEpoch) {
        sessionTransitionRef.current = false;
        setSessionTransition(false);
      }
    }
  };

  const createJoyCodeSession = async () => {
    if (sessionTransitionRef.current) return;
    sessionTransitionRef.current = true;
    const transitionEpoch = ++sessionScopeEpochRef.current;
    invalidatePendingGenerationApprovals();
    setSessionTransition(true);
    cancelActiveSessionRun('JOY run cancelled after starting a new session.');
    const now = new Date().toISOString();
    try {
      const current = contractWithCurrentDraft();
      const next = createJoyCodeProjectSession(
        current,
        globalThis.crypto?.randomUUID?.() ?? `session-${Date.now()}`,
        now,
        makeSessionEventId(),
      );
      await commitNativeSessionContract(next);
      if (
        generationProjectRef.current !== project.id ||
        sessionScopeEpochRef.current !== transitionEpoch
      )
        return;
      mirrorConfirmedSession(next);
      sessionContractRef.current = next;
      setSessionContract(next);
      const selected = next.sessions.find((entry) => entry.id === next.activeSessionId)!;
      conversationRef.current = selected.conversation;
      setConversationState(selected.conversation);
      setDraft('');
      setPending(undefined);
      setLastRun(undefined);
    } catch {
      setAttachError('A new session could not be created.');
    } finally {
      if (sessionScopeEpochRef.current === transitionEpoch) {
        sessionTransitionRef.current = false;
        setSessionTransition(false);
      }
    }
  };

  const manageJoyCodeSession = async (action: 'rename' | 'archive' | 'restore' | 'delete') => {
    if (sessionTransitionRef.current) return;
    if (action === 'rename') {
      setSessionRenameValue(
        sessionContractRef.current.sessions.find(
          (entry) => entry.id === sessionContractRef.current.activeSessionId,
        )?.title ?? '',
      );
      setSessionRenameOpen(true);
      return;
    }
    sessionTransitionRef.current = true;
    const transitionEpoch = ++sessionScopeEpochRef.current;
    invalidatePendingGenerationApprovals();
    setSessionTransition(true);
    const now = new Date().toISOString();
    try {
      const current = contractWithCurrentDraft();
      const activeId = current.activeSessionId;
      const previousActiveId = activeId;
      let next: JoyCodeProjectSessionContract;
      if (action === 'archive') {
        const replacement = current.sessions.find(
          (entry) => entry.id !== activeId && entry.archivedAt === undefined,
        );
        if (replacement === undefined) throw new Error('JOY_CODE_SESSION_LAST_SESSION');
        next = activateJoyCodeProjectSession(current, replacement.id, now, makeSessionEventId());
        next = archiveJoyCodeProjectSession(next, activeId, now, makeSessionEventId());
      } else if (action === 'restore') {
        next = restoreJoyCodeProjectSession(current, activeId, now, makeSessionEventId());
      } else {
        next = deleteJoyCodeProjectSession(current, activeId, makeSessionEventId(), now);
      }
      if (next.activeSessionId !== previousActiveId)
        cancelActiveSessionRun('JOY run cancelled after changing the active session.');
      await commitNativeSessionContract(next);
      if (
        generationProjectRef.current !== project.id ||
        sessionScopeEpochRef.current !== transitionEpoch
      )
        return;
      mirrorConfirmedSession(next);
      if (next.activeSessionId !== previousActiveId) {
        const selected = next.sessions.find((entry) => entry.id === next.activeSessionId)!;
        conversationRef.current = selected.conversation;
        setConversationState(selected.conversation);
        setDraft(selected.draft ?? '');
      }
      sessionContractRef.current = next;
      setSessionContract(next);
    } catch {
      setAttachError('The session change could not be saved.');
    } finally {
      if (sessionScopeEpochRef.current === transitionEpoch) {
        sessionTransitionRef.current = false;
        setSessionTransition(false);
      }
    }
  };

  const saveSessionRename = async () => {
    if (sessionTransitionRef.current) return;
    sessionTransitionRef.current = true;
    const transitionEpoch = ++sessionScopeEpochRef.current;
    invalidatePendingGenerationApprovals();
    setSessionTransition(true);
    const now = new Date().toISOString();
    try {
      const current = contractWithCurrentDraft();
      const next = renameJoyCodeProjectSession(
        current,
        current.activeSessionId,
        sessionRenameValue,
        now,
        makeSessionEventId(),
      );
      await commitNativeSessionContract(next);
      if (
        generationProjectRef.current !== project.id ||
        sessionScopeEpochRef.current !== transitionEpoch
      )
        return;
      mirrorConfirmedSession(next);
      sessionContractRef.current = next;
      setSessionContract(next);
      setSessionRenameOpen(false);
    } catch {
      setAttachError('The session name could not be saved.');
    } finally {
      if (sessionScopeEpochRef.current === transitionEpoch) {
        sessionTransitionRef.current = false;
        setSessionTransition(false);
      }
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

  function appendMessage(_threadId: string, role: 'user' | 'assistant', body: string): void {
    const now = new Date().toISOString();
    setConversation((current) =>
      addJoyCodeConversationMessage(current, {
        id: makeJoyCodeId('message'),
        role,
        body,
        createdAt: now,
      }),
    );
  }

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
    try {
      const jobId = await adapter.start(pendingRequest.request, pendingRequest.context);
      if (!stillCurrent()) {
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
    } catch {
      if (!stillCurrent()) return;
      appendMessage(
        activeThread.id,
        'assistant',
        'JOY could not start generation. Nothing was sent to your provider.',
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
    if (settings.privacyMode !== 'local-only') return;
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
    if (agentPresenceStore?.getState().runId === sourceRunId) agentPresenceStore.clear();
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
    runController,
    runLifecycle.run,
    settings.privacyMode,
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
    if (agentPresenceStore?.getState().runId === sourceRunId) agentPresenceStore.clear();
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
    runController,
    runLifecycle.run,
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
      setAgentRunId(runId);
      setAgentPhase('connecting');
      agentPresenceStore?.beginRun(runId, latestSessionRef.current.historyCursorSequence);
      agentPresenceStore?.dispatch({
        protocolVersion: 1,
        runId,
        seq: 0,
        at: new Date().toISOString(),
        revision: latestSessionRef.current.historyCursorSequence,
        kind: 'activity',
        phase: 'connecting',
        targets: [CREATIVE_BRIEF_TARGET],
      });
    },
    [agentPresenceStore, joyAgentEngineClient],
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
      agentPresenceStore?.dispatch({
        protocolVersion: 1,
        runId,
        seq: event.seq,
        at: event.at,
        revision: latestSessionRef.current.historyCursorSequence,
        kind: event.phase === 'planning' || event.phase === 'previewing' ? 'preview' : 'activity',
        phase: event.phase,
        targets: [CREATIVE_BRIEF_TARGET],
        ...(event.progress === undefined ? {} : { progress: event.progress }),
      });
    },
    [agentPresenceStore],
  );
  const handleCreativeBriefRunTerminal = useCallback(
    (runId: string, status: 'completed' | 'failed' | 'cancelled'): void => {
      if (activeModelRunIdRef.current !== runId) return;
      const current = agentPresenceStore?.getState();
      const phase = status;
      agentPresenceStore?.dispatch({
        protocolVersion: 1,
        runId,
        seq: Math.max(0, current?.runId === runId ? current.seq + 1 : 0),
        at: new Date().toISOString(),
        revision: latestSessionRef.current.historyCursorSequence,
        kind: status,
        phase,
        targets: [CREATIVE_BRIEF_TARGET],
      });
      activeModelRunIdRef.current = undefined;
      setAgentRunId((currentRunId) => (currentRunId === runId ? undefined : currentRunId));
      setAgentPhase(status);
    },
    [agentPresenceStore],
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
    agentPresenceStore?.beginRun(runId, session.historyCursorSequence);
    agentPresenceStore?.dispatch({
      protocolVersion: 1,
      runId,
      seq: 0,
      at: new Date().toISOString(),
      revision: session.historyCursorSequence,
      kind: 'activity',
      phase: 'planning',
      targets: [{ panelId: 'timeline', sectionId: 'timeline' }],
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
      runId,
      seq: 1,
      at: new Date().toISOString(),
      revision: session.historyCursorSequence,
      kind: 'approval-required',
      phase: 'awaiting-approval',
      targets: [{ panelId: 'timeline', sectionId: 'timeline' }],
    });
    setLastRun(undefined);
    updateThreadStatus(threadId, 'planning');
  }

  function submitPrompt(prompt: string) {
    const body = prompt.trim().slice(0, MAX_COMPOSER_PROMPT_CHARS);
    if (
      body.length === 0 ||
      thinkingThreadId !== undefined ||
      !canStartJoyAgentSurfaceRun(activeModelRunIdRef.current)
    )
      return;
    const threadId = activeThread.id;
    if (CREDENTIAL_LIKE_PROMPT.test(body)) {
      appendMessage(
        threadId,
        'assistant',
        'This request looks like it contains a credential. JOY did not save or send it; remove the secret and try again.',
      );
      setDraft('');
      return;
    }
    const legacyRecipesEnabled = legacyRecipeExecutionEnabled();
    // Keep explicit slash commands local while ordinary Edit text uses the reviewed model path.
    const intentId =
      legacyRecipesEnabled || body.startsWith('/') ? matchJoyCodeIntentId(body) : undefined;
    const intent = AGENT_INTENTS.find((candidate) => candidate.id === intentId);
    if (intent === undefined && settings.privacyMode === 'local-only') {
      appendMessage(
        threadId,
        'assistant',
        'Local-only mode is enabled. Turn it off in Joy Code Settings under Safety and limits to use model-assisted edits. Your draft has been kept.',
      );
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
    appendMessage(threadId, 'user', body);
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
      if (connectionStatus === undefined) {
        // No model is connected. The calm card above the composer already says
        // so, so the chat stays quiet instead of repeating it (OB-13c).
        return;
      }
      if (
        connectionStatus.capability === 'incompatible' ||
        connectionStatus.capability === 'untested' ||
        (connectionStatus.capability === 'plan-only' && !planOnlyGenerationRequest)
      ) {
        let message: string;
        if (connectionStatus.capability === 'incompatible') {
          message = 'The configured model is incompatible. Test another model in Agent Settings.';
        } else if (connectionStatus.capability === 'untested') {
          message = UNTESTED_MODEL_MESSAGE;
        } else {
          message =
            'This model supports Creative Brief only. Connect a model with JOY edit tools in Agent Settings to run natural-language edits.';
        }
        appendMessage(threadId, 'assistant', message);
        return;
      }
      const entityReferenceSource = {
        timeline: session.timelineProject,
        visual: session.visualProject,
      };
      const storedEntityReferences = conversation.recentEntityReferences ?? [];
      // A generic request can naturally contain “it” (for example, “start an
      // edit, then stop it”). Treat pronouns as a constrained follow-up only
      // when this project has an actual durable entity reference to resolve.
      const isReferenceFollowUp =
        storedEntityReferences.length > 0 && CONVERSATION_REFERENCE_WORD.test(body);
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
      const taskTarget = targetForJoyAgentTask(taskKind);
      // A prepared preview intentionally keeps its host RPC queue alive until
      // the owner approves or rejects it. A new prompt supersedes that
      // authority, so close the prior queue before changing the active token.
      const supersededRunId = activeModelRunIdRef.current;
      if (supersededRunId !== undefined) {
        cancelRunLifecycle(supersededRunId, 'Superseded by a new JOY request.');
        void joyAgentEngineClient.cancel(supersededRunId);
      }
      discardObservationReview();
      discardPreparedModelChange();
      activeModelRunIdRef.current = runId;
      setAgentRunId(runId);
      proposalTargetsRef.current.delete(runId);
      agentPreviewStore?.clear();
      agentPresenceStore?.beginRun(runId, session.historyCursorSequence);
      setThinkingThreadId(threadId);
      setAgentPhase('connecting');
      void (async () => {
        let revokeStagedChange = (): void => {};
        let lifecycleRun: JoyAgentRunIterator['run'] | undefined;
        let activeObservationRun: JoyAgentRunIterator['run'] | undefined;
        let activeComposerHostLease: JoyAgentComposerHostLease | undefined;
        try {
          const baseRevision = session.projectRevisionId;
          const contextInput: JoyAgentContextSnapshotInput = buildJoyAgentContextInput({
            session,
            selectedClipIds,
            playheadUs,
            conversationMessages: conversation.messages.slice(-8).map((message) => ({
              role: message.role,
              body: message.body,
            })),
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
          let observationBridge: JoyAgentObservationHostBridge | undefined;
          // Free-form edits stay on the ordinary proposal path unless the
          // request is explicitly about source media. Recipe runs have their
          // own scoped bridge and therefore do not use this direct-path gate.
          const directObservationRequired = taskKind === 'asset-edit' || taskKind === 'media-job';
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
                        edits: result.proposedPlan.agentPlan.steps.map((step) => step.description),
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
            agentPresenceStore?.clear();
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
          const host =
            !structured && generationRpcAdapter === undefined
              ? undefined
              : {
                  methods: createJoyAgentHostRpcMethodsForSnapshot(
                    contextInput,
                    createJoyAgentProposalStagingHandler({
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
                      preparedChanges,
                      currentPreparedAuthority,
                      agentPreviewStore,
                      proposalTargetsRef,
                      onStaged: (changeSetId) => {
                        stagedChangeSetId = changeSetId;
                      },
                    }),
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
                  ),
                  ...(structured
                    ? {
                        allowedToolNames: [
                          ...(observationBridge === undefined
                            ? LEGACY_JOY_AGENT_TOOL_NAMES
                            : OBSERVATION_JOY_AGENT_TOOL_NAMES),
                          ...(qcAdapter === undefined ? [] : QC_HOST_TOOL_NAMES),
                          ...(generationRpcAdapter === undefined
                            ? []
                            : (['generate_media', 'attach_generated_media'] as const)),
                        ],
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
          const runIterator = joyAgentEngineClient.startRun(
            {
              runId,
              taskKind,
              prompt: body,
              baseRevision,
              mode,
              ...(contextSnapshot === undefined ? {} : { context: contextSnapshot }),
            },
            host,
            { onConnectionCleared: terminalizeConnectionReset },
          );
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
            if (activeModelRunIdRef.current !== runId) continue;
            const terminal =
              event.phase === 'completed' ||
              event.phase === 'failed' ||
              event.phase === 'cancelled';
            let preparedProposalTargets: readonly JoyAgentTarget[] | undefined;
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
              preparedProposalTargets = proposalTargetsRef.current.get(prepared.planId);
              setPreparedModelChange(prepared.changeSetId);
              appendMessage(
                threadId,
                'assistant',
                `${event.proposal.summary} (${event.proposal.operationCount} bounded operation${event.proposal.operationCount === 1 ? '' : 's'}) is ready for JOY validation.`,
              );
            }
            const proposalTargets = preparedProposalTargets;
            const lifecycleErrorCode = runErrorCodeForAgentError(event.errorCode);
            const expectedPreviewBundleRunId = `${runId}.epoch-${event.runEpoch}`;
            const stagedPreviewBundle = agentPreviewStore?.getBundle();
            const previewRenderRequired = agentPreviewStore !== undefined;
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
            if (event.phase === 'awaiting-approval') {
              if (awaitingPreviewRender) {
                // Preserve the Worker event sequence as lifecycle evidence but
                // do not falsely surface approval before a real renderer ack.
                acceptRunLifecycle(runIterator.run, 'preparing', {
                  at: event.at,
                  seq: event.seq,
                  display: 'JOY is rendering the staged preview.',
                });
              } else {
                acceptRunLifecycle(runIterator.run, 'preview-ready', {
                  at: event.at,
                  seq: event.seq,
                  display: 'JOY preview rendered and ready for review.',
                });
                acceptRunLifecycle(runIterator.run, 'awaiting-approval', {
                  at: event.at,
                  seq: event.seq + 1,
                  display: 'Review the live preview before applying.',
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
            const presenceEvent: JoyAgentPresenceEvent = {
              protocolVersion: 1,
              runId,
              seq: event.seq,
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
                proposalTargets ??
                (event.phase === 'previewing' || event.phase === 'awaiting-approval'
                  ? [
                      { panelId: 'agent', sectionId: 'composer' },
                      taskTarget,
                      { panelId: 'timeline', sectionId: 'timeline' },
                    ]
                  : [{ panelId: 'agent', sectionId: 'composer' }, taskTarget]),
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
                deferredPreviewApprovalRef.current = {
                  run: runIterator.run,
                  threadId,
                  presence: presenceEvent,
                  display: 'Review the live preview before applying.',
                };
                appendMessage(
                  threadId,
                  'assistant',
                  'JOY staged the proposal and is rendering the live preview.',
                );
              } else {
                appendMessage(
                  threadId,
                  'assistant',
                  'JOY prepared a bounded proposal. Review the live preview before applying.',
                );
              }
            }
            // A preview presence event is emitted only after the canonical
            // compiler has accepted the proposal. This keeps the activity
            // rail truthful when provider validation succeeds but a local
            // adapter rejects the draft.
            if (!awaitingPreviewRender) agentPresenceStore?.dispatch(presenceEvent);
            if (event.phase === 'completed') {
              activeModelRunIdRef.current = undefined;
              const generationHandoff = generationHandoffFromResult(event.result);
              const pendingGeneration =
                generationHandoff === undefined
                  ? undefined
                  : pendingGenerationRequestsRef.current.get(generationHandoff.requestId);
              if (
                pendingGeneration !== undefined &&
                pendingGeneration.request.kind === generationHandoff?.mediaKind
              ) {
                setGenerationCostRequest(pendingGeneration);
              }
              const resultText = boundedAgentResultText(event.result);
              if (pendingGeneration === undefined) {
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
          agentPresenceStore?.dispatch({
            protocolVersion: 1,
            runId,
            seq: Math.max(0, (agentPresenceStore?.getState().seq ?? -1) + 1),
            at: new Date().toISOString(),
            revision: session.historyCursorSequence,
            kind: 'failed',
            phase: 'failed',
            targets: proposalTargetsRef.current.get(runId) ?? [
              { panelId: 'agent', sectionId: 'composer' },
            ],
          });
          appendFailure(
            threadId,
            joyCodeKeyForThrown(error),
            joyCodeCodeOfThrown(error),
            failedPrompt,
          );
          setAgentPhase('failed');
        } finally {
          if (activeComposerHostLease !== undefined) {
            revokeJoyAgentComposerHostLease(activeComposerHostLease);
            if (activeComposerHostLeaseRef.current === activeComposerHostLease)
              activeComposerHostLeaseRef.current = undefined;
          }
          activeObservationRun = undefined;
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
    setPending(undefined);
    clearAgentPreviewForSourceRun(pending.runId);
  }

  function stopActiveRun(
    expectedRunId: string,
    source: 'agent-menu-stop' | 'composer-stop' = 'composer-stop',
  ) {
    if (!isExpectedJoyAgentRun(expectedRunId, pending?.runId ?? activeRunId)) return;
    const current = runController.getSnapshot().run;
    if (
      nativeApprovalRequired &&
      current?.scope.runId === expectedRunId &&
      current.state === 'committing'
    ) {
      appendMessage(activeThread.id, 'assistant', 'Waiting for the saved result of this approval.');
      return;
    }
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
      agentPresenceStore?.clear();
      setAgentPhase('cancelled');
      return;
    }
    if (!cancelRecipeInvocation(expectedRunId)) {
      if (joyAgentEngineClient === undefined) return;
      cancelRunLifecycle(expectedRunId);
      void joyAgentEngineClient.cancel(expectedRunId);
    }
    // Revoking the active run prevents its async iterator from also acknowledging Stop.
    appendMessage(activeThread.id, 'assistant', 'JOY run cancelled.');
    activeModelRunIdRef.current = undefined;
    discardPreparedModelChange(expectedRunId);
    setAgentPhase('cancelled');
    clearAgentPreviewForSourceRun(expectedRunId);
    agentPresenceStore?.clear();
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
    const recipeController = new AbortController();
    recipeInvocationRef.current = Object.freeze({
      scope,
      contextProjectId: session.visualProject.id,
      controller: recipeController,
    });
    recipeRunScopeRef.current = scope;
    recipeStagedChangeSetRef.current = undefined;
    activeModelRunIdRef.current = scope.runId;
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
          if (checkpoint.state === 'started') setAgentPhase('planning');
        },
      });
      if (recipeRunScopeRef.current?.runId !== scope.runId) return;
      if (result.kind === 'unavailable') {
        appendFailure(threadId, 'recipe-unavailable');
        cancelRunLifecycle(scope.runId, 'Recipe unavailable.');
        setAgentPhase('cancelled');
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
          if (activeModelRunIdRef.current === scope.runId) activeModelRunIdRef.current = undefined;
          return;
        }
        // Walk the lifecycle through its legal states so the approval UI sees
        // `awaiting-approval` from a `preparing`/`preview-ready` origin.
        acceptRunLifecycle(lifecycleRun, 'preparing', { display: 'Recipe prepared a change.' });
        acceptRunLifecycle(lifecycleRun, 'preview-ready', {
          display: 'Recipe preview rendered and ready for review.',
        });
        acceptRunLifecycle(lifecycleRun, 'awaiting-approval', {
          display: 'Review the live preview before applying.',
        });
        setPreparedModelChange(prepared.changeSetId);
        setAgentPhase('awaiting-approval');
        appendMessage(
          threadId,
          'assistant',
          `“${result.skill.title}” prepared a reversible change. Review the live preview before applying.\n${artifactLines}`,
        );
        return;
      }
      appendMessage(threadId, 'assistant', `“${result.skill.title}” completed.\n${artifactLines}`);
      acceptRunLifecycle(lifecycleRun, 'completed', { display: 'Recipe completed.' });
      setAgentPhase('completed');
      if (activeModelRunIdRef.current === scope.runId) activeModelRunIdRef.current = undefined;
    } catch (error) {
      if (recipeRunScopeRef.current?.runId !== scope.runId) return;
      appendFailure(threadId, joyCodeKeyForThrown(error), joyCodeCodeOfThrown(error), failedRecipe);
      cancelRunLifecycle(scope.runId, 'Recipe run failed.');
      setAgentPhase('failed');
      if (activeModelRunIdRef.current === scope.runId) activeModelRunIdRef.current = undefined;
    } finally {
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

  async function runLook(request: LivingLooksRunInput): Promise<void> {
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
    const failedLook: JoyCodeRetryRequest = { kind: 'look', request };

    const threadId = activeThread.id;
    const scope: CreativeSkillRunScope = {
      projectId: project.id,
      runId: makeJoyCodeId('look'),
      epoch: 1,
      revision: session.projectRevisionId,
    };
    const lookController = new AbortController();
    recipeInvocationRef.current = Object.freeze({
      scope,
      contextProjectId: session.visualProject.id,
      controller: lookController,
    });
    recipeRunScopeRef.current = scope;
    recipeStagedChangeSetRef.current = undefined;
    activeModelRunIdRef.current = scope.runId;
    setLookRunningId(definition.id);
    setAgentPhase('planning');
    appendMessage(threadId, 'user', `${verb} Look — ${definition.title}`);
    const lifecycleRun = { runId: scope.runId, epoch: scope.epoch };

    try {
      beginRunLifecycle(lifecycleRun);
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
          compileInput: lookCompileInput,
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
        if (activeModelRunIdRef.current === scope.runId) activeModelRunIdRef.current = undefined;
        return;
      }

      const prepared = preparedChanges.getView(result.changeSetId);
      if (prepared === undefined) {
        appendFailure(threadId, 'stale-authority', 'stale-authority', failedLook);
        cancelRecipeInvocation(scope.runId, 'Look preview authority lost.');
        setAgentPhase('failed');
        if (activeModelRunIdRef.current === scope.runId) activeModelRunIdRef.current = undefined;
        return;
      }

      acceptRunLifecycle(lifecycleRun, 'preparing', { display: 'Look prepared a change.' });
      acceptRunLifecycle(lifecycleRun, 'preview-ready', {
        display: 'Look preview rendered and ready for review.',
      });
      acceptRunLifecycle(lifecycleRun, 'awaiting-approval', {
        display: 'Review the live preview before applying.',
      });
      setPreparedModelChange(prepared.changeSetId);
      setAgentPhase('awaiting-approval');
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
      if (activeModelRunIdRef.current === scope.runId) activeModelRunIdRef.current = undefined;
    } finally {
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
    if (resolveAudioAssetUrl === undefined || compositionAudioClip === undefined) {
      appendMessage(
        activeThread.id,
        'assistant',
        'This composition has no audio track to bake motion from.',
      );
      return;
    }
    let definition: LookDefinition | undefined;
    let controlValues: Readonly<Record<string, number | string | boolean>>;
    if (request.kind === 'apply') {
      definition = BUILT_IN_LOOK_PACKS.find((pack) => pack.id === request.definitionId);
      controlValues = request.controlValues;
    } else {
      const stored = session.lookInstances.instances[request.instanceId];
      if (stored === undefined) return;
      definition = BUILT_IN_LOOK_PACKS.find((pack) => pack.id === stored.definitionId);
      controlValues = { ...stored.controlValues, ...(request.nextControlValues ?? {}) };
    }
    if (definition === undefined) return;
    const failedBake: JoyCodeRetryRequest = { kind: 'bake', request };

    appendMessage(activeThread.id, 'assistant', 'Decoding the composition audio…');
    const loaded = await loadCompositionAudioForLook({
      visual: session.visualProject,
      resolveAssetUrl: resolveAudioAssetUrl,
      createAudioContext: () => new AudioContext(),
    });
    if (loaded.kind === 'no-audio') {
      appendMessage(activeThread.id, 'assistant', 'No audio track was found to bake from.');
      return;
    }
    if (loaded.kind === 'error') {
      // The loader's text can name a path or a provider detail, so the card
      // carries only the table entry and the log only the fixed code. Try again
      // re-runs this bake request.
      appendFailure(activeThread.id, 'audio-not-prepared', 'AUDIO_PREPARE_FAILED', failedBake);
      return;
    }

    const baked = bakeLookFromAudio({
      definition,
      controlValues,
      audio: loaded.audio,
      clip: loaded.clip,
    });
    if (baked.audioBakes.length === 0) {
      // The bake's diagnostic text stays out of the chat; its codes go to the log.
      for (const code of codesFromDiagnostics(baked.diagnostics)) reportJoyCodeFailure(code);
      appendFailure(activeThread.id, 'look-no-operations', 'NO_AUDIO_BINDING', failedBake);
      return;
    }
    appendMessage(
      activeThread.id,
      'assistant',
      baked.silent
        ? 'The audio reads as silent — baking a flat rest line (no beat invented).'
        : `Baked ${baked.audioBakes.length} audio-reactive track(s) from the composition beat (confidence ${(baked.confidence * 100).toFixed(0)}%).`,
    );
    await runLook({ ...request, audioBakes: baked.audioBakes });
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
    const lookController = new AbortController();
    recipeInvocationRef.current = Object.freeze({
      scope,
      contextProjectId: session.visualProject.id,
      controller: lookController,
    });
    recipeRunScopeRef.current = scope;
    recipeStagedChangeSetRef.current = undefined;
    activeModelRunIdRef.current = scope.runId;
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
              conversationMessages: conversation.messages.slice(-8).map((message) => ({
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
          onRunStart: () => setAgentPhase('planning'),
        },
      );
      if (recipeRunScopeRef.current?.runId !== scope.runId) return;

      if (result.kind === 'failed') {
        appendFailure(threadId, joyCodeKeyForRunError(result.code), result.code, failedAgentLook);
        cancelRecipeInvocation(scope.runId, 'Look request failed.');
        setAgentPhase('failed');
        if (activeModelRunIdRef.current === scope.runId) activeModelRunIdRef.current = undefined;
        return;
      }
      if (result.kind === 'answer') {
        appendMessage(threadId, 'assistant', result.text);
        acceptRunLifecycle(lifecycleRun, 'completed', { display: 'Look request completed.' });
        setAgentPhase('completed');
        if (activeModelRunIdRef.current === scope.runId) activeModelRunIdRef.current = undefined;
        return;
      }

      const prepared = preparedChanges.getView(result.changeSetId);
      if (prepared === undefined) {
        appendFailure(threadId, 'stale-authority', 'stale-authority', failedAgentLook);
        cancelRecipeInvocation(scope.runId, 'Look preview authority lost.');
        setAgentPhase('failed');
        if (activeModelRunIdRef.current === scope.runId) activeModelRunIdRef.current = undefined;
        return;
      }
      acceptRunLifecycle(lifecycleRun, 'preparing', { display: 'JOY prepared a Look change.' });
      acceptRunLifecycle(lifecycleRun, 'preview-ready', {
        display: 'Look preview rendered and ready for review.',
      });
      acceptRunLifecycle(lifecycleRun, 'awaiting-approval', {
        display: 'Review the live preview before applying.',
      });
      setPreparedModelChange(prepared.changeSetId);
      setAgentPhase('awaiting-approval');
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
      if (activeModelRunIdRef.current === scope.runId) activeModelRunIdRef.current = undefined;
    } finally {
      setLookRunningId((current) => (current === AGENT_LOOK_RUN_ID ? undefined : current));
      if (recipeInvocationRef.current?.scope.runId === scope.runId) {
        const lifecycle = runController.getSnapshot().run;
        if (lifecycle?.scope.runId !== scope.runId || lifecycle.state !== 'awaiting-approval')
          finishRecipeInvocation(scope.runId);
      }
    }
  }

  function rejectModelDraft() {
    const prepared = modelView;
    if (prepared === undefined) return;
    const sourceRunId = sourceRunIdForPreparedPlan(prepared.planId);
    const current = runController.getSnapshot().run;
    if (current?.scope.runId === sourceRunId && current.state === 'committing') return;
    const recipeCancelled = cancelRecipeInvocation(
      sourceRunId,
      'JOY preview rejected. No edits were applied.',
    );
    activeModelRunIdRef.current = undefined;
    if (!recipeCancelled) {
      cancelRunLifecycle(sourceRunId, 'JOY preview rejected. No edits were applied.');
      void joyAgentEngineClient?.cancel(sourceRunId);
      discardPreparedModelChange(sourceRunId);
    }
    setAgentPhase('cancelled');
    appendMessage(activeThread.id, 'assistant', 'JOY preview rejected. No edits were applied.');
    agentPresenceStore?.clear();
  }

  async function applyModelDraft() {
    const changeSetId = modelChangeSetIdRef.current;
    const prepared = changeSetId === undefined ? undefined : preparedChanges.getView(changeSetId);
    if (changeSetId === undefined || prepared === undefined || !canApproveModelDraft) return;
    const sourceRunId = sourceRunIdForPreparedPlan(prepared.planId);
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
    setAgentPhase('applying');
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
          isRunCurrent() &&
          session.projectRevisionId === authority.revision &&
          canonicalJson(latestSettingsRef.current) === policy;
        const recordNativeOutcome = (display: string) => {
          if (!isRunCurrent()) return;
          acceptRunLifecycle(lifecycleRun, 'failed', { display });
          discardPreparedModelChange(sourceRunId);
          if (activeModelRunIdRef.current === sourceRunId) activeModelRunIdRef.current = undefined;
          void joyAgentEngineClient?.cancel(sourceRunId);
          finishRecipeInvocation(sourceRunId);
          setAgentPhase('failed');
          appendMessage(activeThread.id, 'assistant', display);
        };
        const { commitApprovedJoyCodeNativeEdit } =
          await import('./joy-code-native-edit-coordinator.js');
        if (!canDispatch()) {
          recordNativeOutcome('The active review changed. Review a fresh preview before applying.');
          return;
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
          submit: (request) => host.submit(request, canDispatch),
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
          );
          if (!accepted || session.projectRevisionId !== committed.browser.revisionId) {
            recordNativeOutcome(
              `The approved edit was saved as revision ${committed.receipt.resultingRevision}. Reopen the project to recover the updated draft.`,
            );
            return;
          }
          if (!isRunCurrent()) return;
          outcome = { result: committed.browser, recoveredFromReceipt: false };
        } else if (committed.kind === 'replayed') {
          if (!isRunCurrent()) return;
          const receipt = getDurableReceiptForPreparedChange(session, prepared);
          if (receipt === undefined)
            throw new Error('JOY_CODE_VERIFICATION_FAILED: missing durable receipt');
          outcome = {
            result: { applied: false, replayed: true, revisionId: committed.revisionId, receipt },
            recoveredFromReceipt: false,
          };
        } else {
          if (committed.kind === 'projection-pending') {
            recordNativeOutcome(
              `The approved edit was saved as revision ${committed.receipt.resultingRevision}. Reopen the project to recover the updated draft.`,
            );
          } else if (committed.kind === 'not-committed' && committed.result.kind === 'stale') {
            recordNativeOutcome(
              'The saved revision changed. Reopen the project to review a fresh preview.',
            );
          } else if (
            committed.kind === 'cancelled' ||
            (committed.kind === 'not-committed' && committed.result.kind === 'cancelled')
          ) {
            recordNativeOutcome(
              'The active review changed. Review a fresh preview before applying.',
            );
          } else {
            recordNativeOutcome(
              'The approved save could not be confirmed. Reopen the project to check the saved receipt.',
            );
          }
          return;
        }
      } else {
        outcome = applyPreparedJoyCodeChange({
          session,
          preparedChanges,
          prepared,
          authority,
          runner: modelRunnerRef.current,
        });
      }
    } catch (error) {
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
      appendFailure(activeThread.id, joyCodeKeyForThrown(error), joyCodeCodeOfThrown(error));
      return;
    } finally {
      if (projectedApprovalRef.current?.changeSetId === changeSetId)
        projectedApprovalRef.current = undefined;
      releaseApprovedWrite?.();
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
    const lifecycleVersion = runController.getSnapshot().run?.changeSetVersion ?? 1;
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
    if (!applied.replayed || outcome.recoveredFromReceipt) onProjectRevision?.();
    const completionTargets = proposalTargetsRef.current.get(prepared.planId) ?? [
      { panelId: 'agent', sectionId: 'composer' },
    ];
    appendMessage(
      activeThread.id,
      'assistant',
      outcome.recoveredFromReceipt
        ? `JOY edit was committed. Its completion response was interrupted, but revision ${applied.revisionId} was confirmed from its saved receipt; no new edit or Undo entry was created.`
        : `${applied.replayed ? 'This JOY edit was already committed.' : 'Approved and applied'} Revision ${applied.revisionId} was ${applied.replayed ? 'confirmed from its saved receipt; no new edit or Undo entry was created.' : 'read back successfully; one Undo restores the prior state.'}`,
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
    agentPresenceStore?.dispatch({
      protocolVersion: 1,
      runId: sourceRunIdForPreparedPlan(prepared.planId),
      seq: Math.max(0, (agentPresenceStore?.getState().seq ?? -1) + 1),
      at: new Date().toISOString(),
      revision: session.historyCursorSequence,
      kind: 'completed',
      phase: 'completed',
      targets: completionTargets,
    });
    window.setTimeout(() => agentPresenceStore?.completeHandoff(), 1200);
  }

  function isTerminalPreparedChangeError(error: unknown): boolean {
    if (!(error instanceof Error)) return false;
    return /(?:JOY_CODE_(?:APPROVAL|PREPARED_CHANGE|POLICY_CHANGED|STALE_REVISION|EXECUTION_CONFLICT|VERIFICATION_FAILED)|PERSISTENCE_(?:RECOVERY_REQUIRED|ATOMIC_ROLLBACK_PENDING))/.test(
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
      runId: pending.runId,
      seq: 2,
      at: new Date().toISOString(),
      revision: session.historyCursorSequence,
      kind: 'activity',
      phase: 'applying',
      targets: [{ panelId: 'timeline', sectionId: 'timeline' }],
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
        commit: (transaction) =>
          agentContext.dispatch?.dispatchTimeline(transaction.commands, transaction.label) ?? {
            success: false,
            error: 'no command bus bound to this panel',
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
        reverted: false,
        failureKey,
      });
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
      reverted: false,
      ...(failureKey === undefined ? {} : { failureKey }),
    });
    clearAgentPreviewForSourceRun(pending.runId);
    agentPresenceStore?.dispatch({
      protocolVersion: 1,
      runId: pending.runId,
      seq: 3,
      at: new Date().toISOString(),
      revision: session.historyCursorSequence,
      kind: executionResult.success ? 'completed' : 'failed',
      phase: executionResult.success ? 'completed' : 'failed',
      targets: [{ panelId: 'timeline', sectionId: 'timeline' }],
      ...(executionResult.success ? {} : { errorCode: 'JOY_AGENT_INVALID_PROPOSAL' as const }),
    });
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

  function undoLastRun() {
    if (lastRun === undefined) return;
    onUndo();
    auditRef.current.record({
      planId: lastRun.executionResult.planId,
      action: 'revert-completed',
      userId: 'local-owner',
      metadata: { transactionLabel: lastRun.executionResult.transactionLabel },
    });
    appendMessage(lastRun.threadId, 'assistant', 'The complete run was reverted with one Undo.');
    updateThreadStatus(lastRun.threadId, 'draft');
    setLastRun({ ...lastRun, reverted: true });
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

  const hasApprovalCards =
    generationCostRequest !== undefined ||
    (pending !== undefined && pending.threadId === activeThread?.id) ||
    (modelView !== undefined && activeThread !== undefined) ||
    qcFrameConsent !== undefined;
  const hasDecisionCards = hasApprovalCards || observationReviewDisplay !== undefined;
  const activityStatus =
    runLifecycle.state === 'cancel-requested'
      ? 'Stopping…'
      : runLifecycle.state === 'verifying'
        ? 'Verifying…'
        : liveAgentPhase === 'awaiting-approval'
          ? 'Awaiting approval'
          : isProcessing
            ? liveAgentPhase === undefined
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
    if (messages !== null) messages.scrollTop = messages.scrollHeight;
  }, []);

  useLayoutEffect(() => {
    scrollMessagesToEnd();
  }, [scrollMessagesToEnd, conversation.messages, composerCapability, lastRun, hasDecisionCards]);

  const recoverNativeSessions = async () => {
    const host = nativeRecoveryHostRef.current;
    if (host === undefined || sessionTransitionRef.current || isThinking || liveAgentBusy) return;
    const sourceRaw = readLocalSessionIndexRaw(storage, project.id);
    let sourceRecord: unknown;
    try {
      sourceRecord = sourceRaw === null ? undefined : JSON.parse(sourceRaw);
    } catch {
      sourceRecord = undefined;
    }
    if (sourceRaw === null || !isJoyCodeProjectSessionContract(sourceRecord, project.id)) {
      setNativeRecoveryConfirm(false);
      setNativeRecoveryAvailable(false);
      setSessionPersistenceNotice('The Browser copy is unavailable. No native data was changed.');
      sessionPersistenceStatusRef.current?.focus();
      return;
    }
    const sourceActive = sourceRecord.sessions.find(
      (entry) => entry.id === sourceRecord.activeSessionId,
    );
    if (
      JSON.stringify(sessionContractRef.current) !== JSON.stringify(sourceRecord) ||
      (sourceActive?.draft ?? '') !== draftRef.current
    ) {
      setNativeRecoveryConfirm(false);
      setNativeRecoveryAvailable(false);
      setSessionPersistenceNotice(
        'The open session differs from the Browser copy. Reload before recovery; your data is preserved.',
      );
      sessionPersistenceStatusRef.current?.focus();
      return;
    }
    sessionTransitionRef.current = true;
    const epoch = ++sessionScopeEpochRef.current;
    setSessionTransition(true);
    setNativeRecoveryConfirm(false);
    setSessionPersistenceNotice('Restoring native sessions.');
    sessionPersistenceStatusRef.current?.focus();
    invalidatePendingGenerationApprovals();
    cancelActiveSessionRun('JOY run cancelled before session recovery.');
    discardPreparedModelChange();
    setPending(undefined);
    setLastRun(undefined);
    setAgentRunId(undefined);
    const assertCurrent = () => {
      if (
        generationProjectRef.current !== project.id ||
        sessionScopeEpochRef.current !== epoch ||
        nativeRecoveryHostRef.current !== host ||
        readLocalSessionIndexRaw(storage, project.id) !== sourceRaw ||
        JSON.stringify(sessionContractRef.current) !== JSON.stringify(sourceRecord) ||
        (sourceActive?.draft ?? '') !== draftRef.current
      )
        throw new Error('Recovery source or project changed.');
    };
    try {
      assertCurrent();
      const inspection = await host.inspectCorruption();
      assertCurrent();
      if (
        !isRecord(inspection.result) ||
        inspection.result.schemaVersion !== 1 ||
        inspection.result.status !== 'corrupt' ||
        typeof inspection.result.fingerprint !== 'string' ||
        !/^[a-f0-9]{64}$/.test(inspection.result.fingerprint)
      )
        throw new Error('Recovery unavailable.');
      const indexRevision = `joy-code-index-${Date.now()}-${globalThis.crypto?.randomUUID?.() ?? Math.random().toString(36).slice(2)}`;
      const result = await host.recoverProject({
        expectedProjectRevision: inspection.projectRevision,
        fingerprint: inspection.result.fingerprint,
        indexRevision,
        operationId: `joy-code-recovery-${globalThis.crypto?.randomUUID?.() ?? Math.random().toString(36).slice(2)}`,
        record: sourceRecord,
        assertSourceCurrent: assertCurrent,
      });
      assertCurrent();
      if (
        !isRecord(result) ||
        result.schemaVersion !== 1 ||
        (result.status !== 'recovered' && result.status !== 'replayed') ||
        result.indexRevision !== indexRevision ||
        result.projectRevision !== inspection.projectRevision
      )
        throw new Error('Recovery receipt could not be verified.');
      const readback = await host.readProject();
      assertCurrent();
      if (
        !isRecord(readback) ||
        readback.schemaVersion !== 1 ||
        readback.status !== 'ready' ||
        readback.projectId !== host.catalogProjectId ||
        readback.projectRevision !== inspection.projectRevision ||
        readback.indexRevision !== indexRevision ||
        !isJoyCodeProjectSessionContract(readback.record, host.catalogProjectId) ||
        JSON.stringify(mapContractProjectId(readback.record, host.browserProjectId)) !==
          JSON.stringify(sourceRecord)
      )
        throw new Error('Recovery readback could not be verified.');
      nativeIndexRevisionRef.current = indexRevision;
      nativeLastCommittedRef.current = JSON.stringify(sourceRecord);
      nativeSessionHostRef.current = host;
      nativeRecoveryHostRef.current = undefined;
      nativeWritesBlockedRef.current = false;
      setNativeRecoveryAvailable(false);
      setNativeReadyVersion((value) => value + 1);
      setSessionPersistenceNotice(
        'Native sessions restored. The damaged original is preserved locally.',
      );
    } catch {
      if (
        sessionScopeEpochRef.current === epoch &&
        nativeRecoveryHostRef.current === host &&
        generationProjectRef.current === project.id
      ) {
        nativeWritesBlockedRef.current = true;
        setSessionPersistenceNotice(
          'Native session recovery could not be verified. Your Browser copy is preserved; reload before retrying.',
        );
        setNativeRecoveryAvailable(false);
      }
    } finally {
      if (
        sessionScopeEpochRef.current === epoch &&
        (nativeRecoveryHostRef.current === host || nativeSessionHostRef.current === host) &&
        generationProjectRef.current === project.id
      ) {
        sessionTransitionRef.current = false;
        setSessionTransition(false);
      }
    }
  };

  const uploadJoyCodeFiles = async (fileList: FileList | null) => {
    if (
      sessionTransitionRef.current ||
      fileList === null ||
      fileList.length === 0 ||
      onAttachAsset === undefined
    )
      return;
    setAttaching(true);
    setAttachError(undefined);
    try {
      const cache = await openJoyCodeOpfsAssetCache();
      for (const file of Array.from(fileList)) {
        const meta = await cache.put(file);
        onAttachAsset({
          assetId: meta.assetId,
          kind: meta.kind,
          displayName: meta.displayName,
          source: 'joycode-folder',
        });
      }
    } catch (error) {
      // The thrown text is never shown: the console gets a plain code, the chat the table sentence.
      reportJoyCodeFailure(joyCodeCodeOfThrown(error));
      setAttachError(joyCodeMessageByKey(joyCodeKeyForThrown(error)).sentence);
    } finally {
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
          payload.kind !== 'media' ||
          onAttachAsset === undefined ||
          (payload.asset.kind !== 'image' && payload.asset.kind !== 'video')
        )
          return;
        onAttachAsset({
          assetId: payload.asset.assetId,
          kind: payload.asset.kind,
          displayName: payload.asset.displayName,
        });
      },
    });
  }, [onAttachAsset]);

  return (
    <PanelShell title="Joy Code" className="joy-code-panel">
      <div
        ref={joyCodeDropTargetRef}
        className="joy-code-drop-target"
        data-editor-pointer-dnd-root=""
        data-editor-pointer-dnd-target="joy-code-attach"
        onDragOver={(event) => {
          if (!event.dataTransfer.types.includes(JOY_MEDIA_ASSET_DND)) return;
          event.preventDefault();
          event.dataTransfer.dropEffect = 'copy';
        }}
        onDrop={(event) => {
          event.preventDefault();
          if (sessionTransitionRef.current || onAttachAsset === undefined) return;
          const raw = event.dataTransfer.getData(JOY_MEDIA_ASSET_DND);
          if (!raw) return;
          try {
            const asset = JSON.parse(raw) as {
              assetId: string;
              kind: string;
              displayName?: string;
            };
            if (asset.kind !== 'image' && asset.kind !== 'video') return;
            onAttachAsset({
              assetId: asset.assetId,
              kind: asset.kind,
              displayName: asset.displayName ?? asset.assetId,
            });
          } catch {
            /* Ignore malformed asset payloads. */
          }
        }}
      >
        <section
          className={`joy-code-composer is-${composerCapability} ${
            liveAgentBusy ? 'is-agent-busy' : ''
          } ${looksActivityOpen ? 'is-activity-open' : ''}`}
          aria-label="Joy Code composer"
          aria-busy={liveAgentBusy}
          data-agent-phase={liveAgentPhase}
          data-agent-processing={isProcessing ? 'true' : undefined}
        >
          <div
            className="joy-code-capabilities joy-code-session-controls"
            role="group"
            aria-label="Joy Code sessions"
          >
            <select
              aria-label="Project session"
              value={sessionContract.activeSessionId}
              disabled={sessionTransition}
              onChange={(event) => switchJoyCodeSession(event.currentTarget.value)}
            >
              {sessionContract.sessions.map((item) => (
                <option key={item.id} value={item.id}>
                  {item.title ?? `Session ${item.id.slice(0, 8)}`}
                </option>
              ))}
            </select>
            <button type="button" disabled={sessionTransition} onClick={createJoyCodeSession}>
              New session
            </button>
            <button
              type="button"
              disabled={sessionTransition}
              onClick={() => manageJoyCodeSession('rename')}
            >
              Rename
            </button>
            {activeSession?.archivedAt === undefined ? (
              <button
                type="button"
                disabled={sessionTransition}
                onClick={() => manageJoyCodeSession('archive')}
              >
                Archive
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
              disabled={sessionTransition}
              onClick={() => manageJoyCodeSession('delete')}
            >
              Delete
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
          {sessionPersistenceNotice !== undefined && (
            <div
              ref={sessionPersistenceStatusRef}
              role="status"
              tabIndex={-1}
              className="joy-code-session-notice"
            >
              {sessionPersistenceNotice}
            </div>
          )}
          {nativeRecoveryAvailable && (
            <button
              type="button"
              disabled={sessionTransition || isThinking || liveAgentBusy}
              onClick={() => setNativeRecoveryConfirm(true)}
            >
              Restore native sessions from Browser copy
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
            <div role="dialog" aria-modal="true" aria-labelledby="joy-code-session-rename-title">
              <form
                onSubmit={(event) => {
                  event.preventDefault();
                  saveSessionRename();
                }}
              >
                <label id="joy-code-session-rename-title" htmlFor="joy-code-session-rename-input">
                  Session name
                </label>
                <input
                  id="joy-code-session-rename-input"
                  autoFocus
                  maxLength={120}
                  value={sessionRenameValue}
                  onChange={(event) => setSessionRenameValue(event.currentTarget.value)}
                />
                <button type="submit">Save name</button>
                <button type="button" onClick={() => setSessionRenameOpen(false)}>
                  Cancel
                </button>
              </form>
            </div>
          )}
          <div className="joy-code-capabilities" role="toolbar" aria-label="Composer capabilities">
            <button
              type="button"
              className={`joy-code-capability ${composerCapability === 'edit' ? 'is-active' : ''}`}
              aria-pressed={composerCapability === 'edit'}
              onClick={() => setComposerCapability('edit')}
            >
              Edit
            </button>
            <button
              type="button"
              className={`joy-code-capability ${
                composerCapability === 'creative-brief' ? 'is-active' : ''
              } ${creativeBriefContext !== undefined ? 'has-artifact' : ''}`}
              aria-pressed={composerCapability === 'creative-brief'}
              onClick={() => setComposerCapability('creative-brief')}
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
              onClick={() => setComposerCapability('recipes')}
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
              onClick={() => setComposerCapability('looks')}
            >
              <span className="joy-code-capability-spark" aria-hidden="true">
                <ColorAdjustIcon />
              </span>
              Looks
            </button>

            {onOpenSettings !== undefined && (
              <button
                type="button"
                className="joy-code-settings-trigger-btn"
                aria-label="Joy Code Settings"
                title="Joy Code Settings"
                onClick={onOpenSettings}
              >
                <SettingsGearIcon />
              </button>
            )}
          </div>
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
            aria-live="polite"
            hidden={composerCapability === 'creative-brief' || composerCapability === 'recipes'}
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
                <h3 className="joy-code-welcome-title">What should we edit?</h3>
              </div>
            )}

            {activeThread?.messages.map((message) => {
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
              return message.failureKey !== undefined ? (
                <JoyCodeFailureCard
                  key={message.id}
                  {...failureCardProps(message.id, message.failureKey)}
                  {...(onOpenSettings === undefined ? {} : { onOpenSettings })}
                />
              ) : (
                <article
                  key={message.id}
                  className={`joy-code-message is-${message.role}`}
                  aria-label={message.role === 'user' ? 'You' : 'Joy Code'}
                >
                  <div>
                    <strong>{message.role === 'user' ? 'You' : 'Joy Code'}</strong>
                    {message.parts !== undefined && message.parts.length > 0 ? (
                      <>
                        {/* A body that no text part repeats is still shown, so no words are lost. */}
                        {message.body.length > 0 &&
                          !message.parts.some((part) => part.kind === 'text') && (
                            <p
                              dir="auto"
                              lang={
                                message.role === 'assistant' && /[؀-ۿ]/u.test(message.body)
                                  ? 'fa'
                                  : undefined
                              }
                            >
                              {message.role === 'assistant' ? (
                                <JoyCodeInlineText text={message.body} />
                              ) : (
                                message.body
                              )}
                            </p>
                          )}
                        <JoyCodeMediaParts
                          {...generatedMedia}
                          {...(generationAdapter?.cancel === undefined
                            ? {}
                            : { onCancel: (jobId: string) => void cancelGeneration(jobId) })}
                          parts={message.parts}
                        />
                      </>
                    ) : (
                      <p
                        dir="auto"
                        lang={
                          message.role === 'assistant' && /[\u0600-\u06ff]/u.test(message.body)
                            ? 'fa'
                            : undefined
                        }
                      >
                        {message.role === 'assistant' ? (
                          <JoyCodeInlineText text={message.body} />
                        ) : (
                          message.body
                        )}
                      </p>
                    )}
                  </div>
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
                <div className="joy-code-run-actions">
                  {lastRun.executionResult.rollbackAvailable && !lastRun.reverted && (
                    <button type="button" onClick={undoLastRun}>
                      <UndoIcon />
                      Undo run
                    </button>
                  )}
                  {lastRun.executionResult.success && lastRun.savedWorkflowId === undefined && (
                    <button type="button" onClick={saveLastRunAsWorkflow}>
                      <SaveIcon />
                      Save workflow
                    </button>
                  )}
                </div>
                {!lastRun.executionResult.success && (
                  <p className="agent-error">{joyCodeMessageByKey(lastRun.failureKey).sentence}</p>
                )}
                {lastRun.reverted && <p>Reverted.</p>}
                {lastRun.savedWorkflowId !== undefined && (
                  <p>
                    Saved with ID <bdi>{lastRun.savedWorkflowId}</bdi>.
                  </p>
                )}
              </section>
            )}
          </div>

          <div
            className="joy-code-footer"
            hidden={composerCapability === 'creative-brief' || composerCapability === 'recipes'}
          >
            {activityStatus !== undefined && (
              <div
                className="joy-code-activity-status"
                role="status"
                aria-label="Joy Code status"
                aria-live="polite"
                aria-atomic="true"
              >
                <picture>
                  <source media="(prefers-reduced-motion: reduce)" srcSet={joyCodeStateStillUrl} />
                  <img
                    className="joy-code-activity-icon"
                    src={joyCodeStateUrl}
                    width={24}
                    height={24}
                    alt=""
                    aria-hidden="true"
                    draggable={false}
                  />
                </picture>
                <span className="joy-code-activity-copy">
                  <strong>Joy Code</strong> {activityStatus}
                </span>
              </div>
            )}
            {hasDecisionCards && (
              <div className="joy-code-decision-cards">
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
                    <AgentPreviewBadge surface="JOY Code" />
                    <div className="joy-code-plan-head">
                      <div>
                        <span>JOY Agent preview</span>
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
                    <p>{modelView.groups.map((group) => group.summary).join(' · ')}</p>
                    <p>
                      Applying this local edit adds no provider cost. BYOK model spend is unknown;
                      the dollar limit cannot cap provider billing. Requests are limited to four
                      steps of 2,048 output tokens.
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
                                : 'Waiting for the live preview and approval state'
                          }
                        >
                          <CheckIcon /> Approve &amp; apply
                        </button>
                      )}
                      <button
                        type="button"
                        onClick={rejectModelDraft}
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
                            providerName:
                              joyAgentEngineClient?.getStatus()?.provider === 'openrouter'
                                ? 'OpenRouter'
                                : 'OpenAI-compatible provider',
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
                      providerName:
                        joyAgentEngineClient?.getStatus()?.provider === 'openrouter'
                          ? 'OpenRouter'
                          : 'OpenAI-compatible provider',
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
                {isDisconnected && (
                  <JoyCodeReadinessSlot
                    showConnectCard={showConnectCard}
                    readinessText={readinessText}
                    ariaLabel="Edit readiness"
                    onOpenSettings={onOpenSettings}
                  />
                )}
                {attachedAssets.length > 0 && (
                  <ul className="joy-code-attachments" aria-label="Attached media">
                    {attachedAssets.map((asset) => (
                      <li key={asset.assetId}>
                        <span>{asset.kind}</span>
                        <strong title={asset.assetId}>{asset.displayName}</strong>
                        {onDetachAsset !== undefined && (
                          <button
                            type="button"
                            aria-label={`Detach ${asset.displayName}`}
                            title={`Detach ${asset.displayName}`}
                            onClick={() => onDetachAsset(asset.assetId)}
                          >
                            <CloseIcon />
                          </button>
                        )}
                      </li>
                    ))}
                  </ul>
                )}
                {attachError !== undefined && (
                  <p className="joy-code-attach-error" role="alert">
                    {attachError}
                  </p>
                )}
                <input
                  ref={attachInputRef}
                  type="file"
                  className="sr-only"
                  accept="image/*,.md,text/markdown,text/plain"
                  multiple
                  aria-hidden="true"
                  tabIndex={-1}
                  onChange={(event) => {
                    void uploadJoyCodeFiles(event.currentTarget.files);
                  }}
                />
                <div className="joy-code-input">
                  <button
                    type="button"
                    className="icon-button joy-code-attach"
                    aria-label="Attach image or Markdown"
                    title="Attach image or Markdown"
                    disabled={sessionTransition || attaching || onAttachAsset === undefined}
                    onClick={() => attachInputRef.current?.click()}
                  >
                    <PlusIcon />
                  </button>
                  <textarea
                    rows={3}
                    value={draft}
                    dir="auto"
                    aria-label="Message Joy Code"
                    placeholder="Describe the timeline edit you want…"
                    readOnly={sessionTransition}
                    onChange={(event) => {
                      // Native UI marks the field read-only during a transition.
                      // Still preserve a queued input event from a browser/test
                      // already in flight so it remains attached to session A.
                      draftEditEpochRef.current += 1;
                      setDraft(event.currentTarget.value);
                    }}
                    onContextMenu={(event) => {
                      event.preventDefault();
                      setTextMenu({
                        x: event.clientX,
                        y: event.clientY,
                        items: buildTextFieldMenuItems(event.currentTarget),
                      });
                    }}
                    onKeyDown={(event) => {
                      if (sessionTransitionRef.current) {
                        event.preventDefault();
                        return;
                      }
                      if (event.key === 'Enter' && !event.shiftKey) {
                        event.preventDefault();
                        submitPrompt(draft);
                      }
                    }}
                  />
                  <button
                    type="button"
                    className="joy-code-send"
                    data-agent-action={
                      liveAgentBusy && activeRunId !== undefined ? 'stop' : 'submit'
                    }
                    aria-label={
                      liveAgentBusy && activeRunId !== undefined
                        ? `Stop Joy Code ${liveAgentPhase ?? 'run'}`
                        : isThinking
                          ? 'Joy Code is processing'
                          : pending === undefined
                            ? 'Send message'
                            : 'Stop current plan'
                    }
                    title={
                      liveAgentBusy && activeRunId !== undefined
                        ? 'Stop'
                        : isThinking
                          ? 'Processing…'
                          : pending === undefined
                            ? 'Send'
                            : 'Stop'
                    }
                    disabled={
                      sessionTransition ||
                      (isThinking && !(liveAgentBusy && activeRunId !== undefined)) ||
                      (!isThinking && liveAgentBusy && activeRunId === undefined) ||
                      (pending === undefined && !liveAgentBusy && draft.trim().length === 0)
                    }
                    onClick={() => {
                      if (liveAgentBusy && activeRunId !== undefined) stopActiveRun(activeRunId);
                      else if (pending !== undefined) reject();
                      else submitPrompt(draft);
                    }}
                  >
                    {liveAgentBusy && activeRunId !== undefined ? (
                      <CloseIcon />
                    ) : pending === undefined ? (
                      <PlayIcon />
                    ) : (
                      <CloseIcon />
                    )}
                    {liveAgentBusy && activeRunId !== undefined && <span>Stop</span>}
                    {liveAgentBusy && activeRunId === undefined && <span>Processing…</span>}
                  </button>
                </div>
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
  return part.kind === 'text' ? undefined : part.jobId;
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

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function readLocalSessionIndexRaw(storage: ProjectWriterStorage, projectId: string): string | null {
  try {
    return storage.getItem(joyCodeLocalSessionIndexKey(projectId));
  } catch {
    return null;
  }
}
