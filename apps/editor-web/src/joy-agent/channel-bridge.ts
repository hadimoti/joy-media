import {
  compactClosedContextChains,
  type AcpAgentId,
  type JoyAgentBudgetPolicyInput,
  type JoyContextMessage,
} from '@joy-media/joy-agent-engine';
import { canonicalJson } from '@joy-media/workflow-engine';
import type { AgentReasoningEffort } from '@joy-media/provider-sdk';
import { readCompleteEditorSessionBundle } from '../editor-session-hydration.js';
import type { AgentPolicyPreferences } from '../agent-policy-settings.js';
import {
  cancelDesktopTelegramAcpTurn,
  decideDesktopTelegramEditProposal,
  DESKTOP_TELEGRAM_CONTRACT_VERSION,
  executeDesktopTelegramAcpTurn,
  getDesktopTelegramStatus,
  inspectDesktopAcpBinding,
  isDesktopTelegramApprovedAcpRoute,
  isDesktopTelegramApprovedProviderRoute,
  isDesktopTelegramAvailable,
  listDesktopAcpAgentsRaw,
  listDesktopTelegramGrants,
  notifyDesktopTelegramLocalSwitch,
  registerDesktopTelegramEditor,
  revokeDesktopTelegramGrant,
  sendDesktopTelegramChannelOutcome,
  setDesktopTelegramLocalOnly,
  shareDesktopTelegramSession,
  subscribeDesktopTelegramChannelRequests,
  subscribeDesktopTelegramStatus,
  unregisterDesktopTelegramEditor,
  type DesktopAcpAgentOptionSnapshot,
  type DesktopAcpBindingInspectRequest,
  type DesktopAcpBindingInspectionResult,
  type DesktopTelegramApprovedAcpRoute,
  type DesktopTelegramApprovedRoute,
  type DesktopTelegramAuthorizedSessionAlias,
  type DesktopTelegramChannelOutcome,
  type DesktopTelegramChannelRefusalCode,
  type DesktopTelegramChannelRequest,
  type DesktopTelegramIntent,
  type DesktopTelegramProposalDecisionResult,
  type DesktopTelegramRemoteAcpCancelRequest,
  type DesktopTelegramRemoteAcpCancelResult,
  type DesktopTelegramRemoteAcpExecuteRequest,
  type DesktopTelegramRemoteAcpExecuteResult,
  type DesktopTelegramSessionGrant,
  type DesktopTelegramShareGrantInput,
  type DesktopTelegramStatus,
} from '../desktop-client.js';
import type { EditorSession } from '../editor-session.js';
import { createJoyCodeTurnPersistenceIds } from '../joy-code-session-native-adapter.js';
import { acpSelectionStore, formatAcpAgentName } from './acp-selection-store.js';
import {
  resolveConversationUsageRouteInfo,
  runHeadlessJoyCodeTurn,
  validateLiveAcpRouteSelection,
  type AcpTurnSelectionSnapshot,
  type ActiveConversationConnectionRoute,
  type ApprovedAcpConversationRoute,
  type ApprovedConversationRoute,
  type RemoteAcpTurnAuthorization,
  type RemoteAcpTurnBroker,
} from './conversation-turn.js';
import type { JoyAgentEngineClient } from './engine-client.js';
import { containsCredentialLikeSecret } from './resume-context.js';
import type { JoyAgentRunController } from './run-controller.js';
import type { JoyCodeSessionCoordinator } from './session-coordinator.js';
import type { AgentRunUsageLedger } from './transfer-controls.js';
import type { JoyCodeTelegramHeaderState } from './ui/JoyCodeHeader.js';
import type { JoyCodeTelegramSessionShareInfo } from './ui/JoyCodeHistoryPopover.js';
import {
  createTelegramEditExecutor,
  type StagedTelegramProposalPayload,
  type TelegramNativeApprovalBridge,
} from './telegram-edit-executor.js';

const SAFE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const UNSAFE_OUTBOUND_PATH_OR_SECRET_PATTERN =
  /(?:https?:\/\/api\.telegram\.org\/bot[^\s]+|(?:[A-Za-z]:[\\/]|\\\\)[^\s]+|\/(?:Users|home|opt|tmp|var|etc)\/[^\s]*)/i;
const SAFE_DESKTOP_FALLBACK_REPLY = 'View this reply on desktop.';
const MAX_ALIAS_LENGTH = 64;

const FALLBACK_QWEN_ACP_MODELS: readonly { readonly id: string; readonly label: string }[] = [
  { id: 'qwen4-max', label: 'Qwen4-Max' },
  { id: 'qwen3.8-max', label: 'Qwen3.8-Max' },
  { id: 'qwen3.8-flash', label: 'Qwen3.8-Flash' },
];

const SUPPORTED_EFFORT_OPTIONS: readonly {
  readonly id: AgentReasoningEffort;
  readonly label: string;
}[] = [
  { id: 'off', label: 'Off' },
  { id: 'low', label: 'Low' },
  { id: 'medium', label: 'Medium' },
  { id: 'high', label: 'High' },
];

const VALID_CONTROL_ACTIONS: ReadonlySet<string> = new Set([
  'list-models',
  'set-model',
  'list-efforts',
  'set-effort',
  'compact',
  'compact-reset-acp',
  'set-goal',
  'get-goal',
  'clear-goal',
  'btw',
  'history',
  'rename',
  'rename-rollback',
  'branch',
  'context',
  'usage',
  'undo-preview',
  'undo-apply',
]);

export interface JoyCodeTelegramChannelTransport {
  isAvailable(): boolean;
  getStatus(): Promise<DesktopTelegramStatus | null>;
  subscribeStatus(listener: (status: DesktopTelegramStatus) => void): () => void;
  subscribeRequests(listener: (request: DesktopTelegramChannelRequest) => void): () => void;
  registerEditor(): Promise<{ readonly ok: true; readonly editorGeneration: number } | null>;
  unregisterEditor(): Promise<boolean>;
  notifyLocalSwitch(): Promise<boolean>;
  sendOutcome(outcome: DesktopTelegramChannelOutcome): Promise<boolean>;
  listGrants(scope: {
    readonly catalogProjectId: string;
    readonly timelineProjectId: string;
  }): Promise<readonly DesktopTelegramSessionGrant[]>;
  shareSession(input: DesktopTelegramShareGrantInput): Promise<DesktopTelegramSessionGrant | null>;
  revokeGrant(
    grantId: string,
  ): Promise<{ readonly revoked: boolean; readonly status: DesktopTelegramStatus } | null>;
  setLocalOnly(localOnly: boolean): Promise<DesktopTelegramStatus | null>;
  inspectAcpBinding?(
    request: DesktopAcpBindingInspectRequest,
  ): Promise<DesktopAcpBindingInspectionResult | null>;
  executeRemoteAcp?(
    request: DesktopTelegramRemoteAcpExecuteRequest,
  ): Promise<DesktopTelegramRemoteAcpExecuteResult>;
  cancelRemoteAcp?(
    request: DesktopTelegramRemoteAcpCancelRequest,
  ): Promise<DesktopTelegramRemoteAcpCancelResult>;
  decideEditProposal?(input: {
    readonly proposalId: string;
    readonly decision: 'approve' | 'reject';
  }): Promise<DesktopTelegramProposalDecisionResult | null>;
  listAcpAgents?(): Promise<readonly DesktopAcpAgentOptionSnapshot[]>;
}

export function createDefaultDesktopTelegramChannelTransport(): JoyCodeTelegramChannelTransport {
  return {
    isAvailable: isDesktopTelegramAvailable,
    getStatus: getDesktopTelegramStatus,
    subscribeStatus: subscribeDesktopTelegramStatus,
    subscribeRequests: subscribeDesktopTelegramChannelRequests,
    registerEditor: registerDesktopTelegramEditor,
    unregisterEditor: unregisterDesktopTelegramEditor,
    notifyLocalSwitch: notifyDesktopTelegramLocalSwitch,
    sendOutcome: sendDesktopTelegramChannelOutcome,
    listGrants: (scope) => listDesktopTelegramGrants(scope),
    shareSession: shareDesktopTelegramSession,
    revokeGrant: revokeDesktopTelegramGrant,
    setLocalOnly: setDesktopTelegramLocalOnly,
    inspectAcpBinding: inspectDesktopAcpBinding,
    executeRemoteAcp: executeDesktopTelegramAcpTurn,
    cancelRemoteAcp: cancelDesktopTelegramAcpTurn,
    decideEditProposal: decideDesktopTelegramEditProposal,
    listAcpAgents: listDesktopAcpAgentsRaw,
  };
}

export interface JoyCodeTelegramLiveBinding {
  readonly bindingId: string;
  readonly grantId: string;
  readonly catalogProjectId: string;
  readonly timelineProjectId: string;
  readonly sessionId: string;
  readonly alias: string;
  readonly approvedRoute: DesktopTelegramApprovedRoute;
  readonly grantGeneration: number;
  readonly activeRun?: {
    readonly requestId: string;
    readonly runId: string;
    readonly epoch: number;
  };
}

export interface JoyCodeTelegramBridgeSnapshot {
  readonly available: boolean;
  readonly registered: boolean;
  readonly editorGeneration: number;
  readonly grantGeneration: number;
  readonly status: DesktopTelegramStatus | null;
  readonly grants: readonly DesktopTelegramSessionGrant[];
  readonly sharedBySessionId: Readonly<Record<string, JoyCodeTelegramSessionShareInfo>>;
  readonly binding?: JoyCodeTelegramLiveBinding;
  readonly headerState: JoyCodeTelegramHeaderState;
  readonly disposed: boolean;
}

export interface JoyCodeTelegramChannelBridgeOptions {
  readonly coordinator: JoyCodeSessionCoordinator;
  readonly getEditorSession: () => EditorSession;
  readonly getEngineClient: () => JoyAgentEngineClient | undefined;
  readonly getSettings: () => AgentPolicyPreferences;
  readonly getActiveConnectionRoute?: () => ActiveConversationConnectionRoute | undefined;
  readonly getAcpSelection?: () => AcpTurnSelectionSnapshot | null;
  readonly subscribeAcpSelection?: (listener: () => void) => () => void;
  readonly acpBroker?: RemoteAcpTurnBroker;
  readonly getUsageLedger?: () => AgentRunUsageLedger | undefined;
  readonly getRunController?: () => JoyAgentRunController | undefined;
  readonly getBudgetPolicy?: () => JoyAgentBudgetPolicyInput | undefined;
  /** Optional desktop-selected profileId for strict model-route pinning. */
  readonly getConfiguredProfileId?: () => string | undefined;
  /** Optional native approved project-head commit bridge for atomic desktop timeline commits. */
  readonly getNativeApproval?: () => TelegramNativeApprovalBridge | undefined;
  /** True when the open desktop editor has unsaved local modifications. */
  readonly isEditorDirty?: () => boolean;
  /** True when a render/export job is actively running on desktop. */
  readonly isExportActive?: () => boolean;
  /** Desktop React undo hook so timeline /undo repaints UI and flushes native persistence. */
  readonly onUndoTimeline?: () =>
    | void
    | boolean
    | { readonly ok: boolean; readonly savedRevision?: string; readonly error?: string }
    | Promise<
        | void
        | boolean
        | { readonly ok: boolean; readonly savedRevision?: string; readonly error?: string }
      >;
  /** Injectable wall clock for deterministic proposal expiry testing. */
  readonly nowMs?: () => number;
  readonly transport?: JoyCodeTelegramChannelTransport;
  readonly randomId?: (prefix: string) => string;
  /**
   * When false, the constructor stays pure (zero subscriptions or IPC calls) until `start()`
   * runs from an effect. Defaults to true for standalone non-React callers.
   */
  readonly autoStart?: boolean;
}

export interface JoyCodeTelegramShareRequest {
  readonly sessionId: string;
  readonly alias: string;
  readonly approvedRoute: DesktopTelegramApprovedRoute;
}

export interface JoyCodeTelegramInspectAcpBindingRequest {
  readonly sessionId: string;
  readonly conversationId?: string | undefined;
  readonly agentId: AcpAgentId;
  readonly modelId?: string | undefined;
  readonly effort?: string | undefined;
}

export interface JoyCodeTelegramChannelBridge {
  getSnapshot(): JoyCodeTelegramBridgeSnapshot;
  subscribe(listener: () => void): () => void;
  /** Syncs current desktop local-only policy to the main-process Telegram gateway when available. */
  syncLocalOnlyPolicy(localOnly: boolean): Promise<void>;
  /** Refreshes grants for the current verified open project. */
  refreshGrants(): Promise<readonly DesktopTelegramSessionGrant[]>;
  /** Inspects durable local ACP binding and exact/history/unavailable status for one saved session. */
  inspectAcpBinding(
    input: JoyCodeTelegramInspectAcpBindingRequest,
  ): Promise<DesktopAcpBindingInspectionResult | null>;
  /** Explicitly shares one saved non-archived session in the current verified native project. */
  shareSession(input: JoyCodeTelegramShareRequest): Promise<DesktopTelegramSessionGrant | null>;
  /** Revokes one session share grant and immediately detaches/aborts if bound. */
  revokeGrant(grantId: string): Promise<boolean>;
  /** Visible desktop Stop button handler: stops only an active remote Telegram turn. */
  stopActiveRemoteTurn(): boolean;
  /** Authoritative desktop-surface Approve once / Reject for a pending Telegram edit proposal. */
  decideEditProposal(input: {
    readonly proposalId: string;
    readonly decision: 'approve' | 'reject';
  }): Promise<DesktopTelegramProposalDecisionResult | null>;
  /** Processes a validated incoming request (exposed for deterministic testing). */
  handleIncomingRequest(request: unknown): Promise<void>;
  /** Idempotently attaches coordinator and Telegram IPC listeners (no-op if disposed). */
  start(): void;
  /** Disposes subscriptions, aborts active remote turns, and unregisters this editor window. */
  dispose(): void;
}

function defaultRandomId(prefix: string): string {
  const rand =
    typeof globalThis.crypto?.randomUUID === 'function'
      ? globalThis.crypto.randomUUID().replace(/-/g, '').slice(0, 16)
      : `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`;
  return `${prefix}-${rand}`;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isSafeId(value: unknown): value is string {
  return typeof value === 'string' && SAFE_ID_PATTERN.test(value);
}

function isValidIncomingIntent(value: unknown): value is DesktopTelegramIntent {
  if (!isPlainRecord(value) || typeof value['kind'] !== 'string') return false;
  switch (value['kind']) {
    case 'list':
      return Object.keys(value).length === 1;
    case 'select':
      return Object.keys(value).length === 2 && isSafeId(value['grantId']);
    case 'prompt': {
      const keys = Object.keys(value);
      if (
        !keys.every(
          (k) => k === 'kind' || k === 'bindingId' || k === 'text' || k === 'approvalModeAtReceipt',
        )
      ) {
        return false;
      }
      return (
        isSafeId(value['bindingId']) &&
        typeof value['text'] === 'string' &&
        value['text'].trim().length > 0 &&
        value['text'].length <= 8_000 &&
        (value['approvalModeAtReceipt'] === undefined ||
          value['approvalModeAtReceipt'] === 'off' ||
          value['approvalModeAtReceipt'] === 'auto-safe' ||
          value['approvalModeAtReceipt'] === 'auto-all')
      );
    }
    case 'status':
    case 'detach':
      return Object.keys(value).length === 2 && isSafeId(value['bindingId']);
    case 'stop':
      return (
        Object.keys(value).length === 4 &&
        isSafeId(value['bindingId']) &&
        isSafeId(value['runId']) &&
        typeof value['epoch'] === 'number' &&
        Number.isSafeInteger(value['epoch']) &&
        value['epoch'] >= 1
      );
    case 'commit-proposal': {
      const keys = Object.keys(value);
      if (
        !keys.every(
          (k) =>
            k === 'kind' ||
            k === 'bindingId' ||
            k === 'proposalId' ||
            k === 'planDigest' ||
            k === 'baseBrowserRevision' ||
            k === 'baseNativeRevision' ||
            k === 'decisionSurface' ||
            k === 'autoApplied',
        )
      ) {
        return false;
      }
      return (
        isSafeId(value['bindingId']) &&
        isSafeId(value['proposalId']) &&
        typeof value['planDigest'] === 'string' &&
        value['planDigest'].length > 0 &&
        typeof value['baseBrowserRevision'] === 'string' &&
        value['baseBrowserRevision'].length > 0 &&
        typeof value['baseNativeRevision'] === 'string' &&
        value['baseNativeRevision'].length > 0 &&
        (value['decisionSurface'] === 'telegram' || value['decisionSurface'] === 'desktop') &&
        (value['autoApplied'] === undefined || typeof value['autoApplied'] === 'boolean')
      );
    }
    case 'reject-proposal':
      return (
        Object.keys(value).length === 5 &&
        isSafeId(value['bindingId']) &&
        isSafeId(value['proposalId']) &&
        (value['reason'] === 'rejected' ||
          value['reason'] === 'expired' ||
          value['reason'] === 'stale' ||
          value['reason'] === 'cancelled' ||
          value['reason'] === 'stopped' ||
          value['reason'] === 'detached') &&
        (value['decisionSurface'] === 'telegram' ||
          value['decisionSurface'] === 'desktop' ||
          value['decisionSurface'] === 'system')
      );
    case 'control': {
      const keys = Object.keys(value);
      if (
        !keys.every(
          (k) =>
            k === 'kind' ||
            k === 'bindingId' ||
            k === 'action' ||
            k === 'value' ||
            k === 'expectedValue' ||
            k === 'previousValue' ||
            k === 'rollbackToken',
        )
      ) {
        return false;
      }
      const hasValidRollbackToken =
        typeof value['rollbackToken'] === 'string' &&
        value['rollbackToken'].length > 0 &&
        value['rollbackToken'].length <= 128;
      return (
        isSafeId(value['bindingId']) &&
        typeof value['action'] === 'string' &&
        VALID_CONTROL_ACTIONS.has(value['action']) &&
        (value['value'] === undefined ||
          (typeof value['value'] === 'string' && value['value'].length <= 8_000)) &&
        (value['expectedValue'] === undefined ||
          (typeof value['expectedValue'] === 'string' && value['expectedValue'].length <= 120)) &&
        (value['previousValue'] === undefined ||
          value['previousValue'] === null ||
          (typeof value['previousValue'] === 'string' && value['previousValue'].length <= 120)) &&
        (value['action'] === 'rename-rollback'
          ? hasValidRollbackToken
          : value['rollbackToken'] === undefined || hasValidRollbackToken)
      );
    }
    default:
      return false;
  }
}

export function isValidTelegramChannelRequest(
  value: unknown,
): value is DesktopTelegramChannelRequest {
  if (!isPlainRecord(value)) return false;
  const keys = Object.keys(value);
  if (
    keys.length !== 5 ||
    value['version'] !== DESKTOP_TELEGRAM_CONTRACT_VERSION ||
    !isSafeId(value['requestId']) ||
    typeof value['editorGeneration'] !== 'number' ||
    !Number.isSafeInteger(value['editorGeneration']) ||
    value['editorGeneration'] < 1 ||
    typeof value['grantGeneration'] !== 'number' ||
    !Number.isSafeInteger(value['grantGeneration']) ||
    value['grantGeneration'] < 0
  ) {
    return false;
  }
  return isValidIncomingIntent(value['intent']);
}

function screenOutboundChannelText(text: string): string {
  const trimmed = text.trim();
  if (trimmed.length === 0) return SAFE_DESKTOP_FALLBACK_REPLY;
  if (
    containsCredentialLikeSecret(trimmed) ||
    UNSAFE_OUTBOUND_PATH_OR_SECRET_PATTERN.test(trimmed)
  ) {
    return SAFE_DESKTOP_FALLBACK_REPLY;
  }
  return trimmed;
}

function sanitizeAlias(raw: string): string {
  return raw
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, MAX_ALIAS_LENGTH);
}

function mapCoordinatorDenialToRefusal(
  reason: string,
  code?: string,
): { readonly code: DesktopTelegramChannelRefusalCode; readonly message: string } {
  if (
    code === 'CREDENTIAL_DETECTED' ||
    reason === 'credential-detected' ||
    reason === 'invalid-prompt'
  ) {
    return {
      code: 'UNSAFE_INPUT',
      message: 'This message looks unsafe or contains a credential and was not saved or sent.',
    };
  }
  if (code === 'LOCAL_ONLY_POLICY' || code === 'TRANSFER_BLOCKED') {
    return {
      code: 'LOCAL_ONLY_POLICY',
      message: 'Local-only privacy mode is active on desktop. Remote turns are paused.',
    };
  }
  if (
    code === 'ACP_UNSUPPORTED' ||
    code === 'ACP_UNAVAILABLE' ||
    code === 'MODEL_MISMATCH' ||
    code === 'CONNECTION_DISABLED' ||
    code === 'CONNECTION_UNTESTED' ||
    code === 'ROUTE_NOT_APPROVED'
  ) {
    return {
      code: 'MODEL_UNAVAILABLE',
      message:
        'The approved desktop model route is unavailable or changed. Check Joy Code on desktop.',
    };
  }
  if (code === 'ACP_RESUME_FAILED') {
    return {
      code: 'MODEL_UNAVAILABLE',
      message:
        'Exact ACP session resume failed. Open Joy Code on desktop to inspect or re-share this conversation.',
    };
  }
  if (reason === 'insufficient-receipt-capacity') {
    return {
      code: 'CAPACITY_EXHAUSTED',
      message: 'This project reached its session save capacity limit. Continue on desktop.',
    };
  }
  if (reason === 'archived') {
    return {
      code: 'SESSION_ARCHIVED',
      message: 'This conversation is archived and cannot be resumed from Telegram.',
    };
  }
  if (reason === 'missing-session' || reason === 'session-mismatch') {
    return {
      code: 'SESSION_MISSING',
      message: 'The shared conversation is no longer available in the open project.',
    };
  }
  if (reason === 'scope-mismatch' || reason === 'writer-inactive' || reason === 'disposed') {
    return {
      code: 'PROJECT_MISMATCH',
      message: 'The open project changed. Choose a shared conversation again.',
    };
  }
  if (reason === 'busy' || reason === 'switching' || code === 'ACP_BUSY') {
    return {
      code: 'DESKTOP_BUSY',
      message: 'Finish this on desktop first.',
    };
  }
  return {
    code: 'INTERNAL_ERROR',
    message: 'Unable to complete this turn right now. Check Joy Code on desktop.',
  };
}

/**
 * Project-lifetime renderer channel bridge connecting Electron main's validated
 * Telegram gateway intents to the project's single `JoyCodeSessionCoordinator`.
 *
 * - Strictly dormant when desktop Telegram is unavailable or disabled.
 * - Never handles Telegram tokens, chat IDs, or arbitrary send-to-recipient IPC.
 * - Enforces verified `(catalogProjectId, timelineProjectId)`, `editorGeneration`,
 *   `grantGeneration`, idle-only selection, two-phase async turn delivery, and
 *   immediate detach on local session switch, archive, delete, or grant revocation.
 */
export function createJoyCodeTelegramChannelBridge(
  options: JoyCodeTelegramChannelBridgeOptions,
): JoyCodeTelegramChannelBridge {
  const transport = options.transport ?? createDefaultDesktopTelegramChannelTransport();
  const makeId = options.randomId ?? defaultRandomId;
  const listeners = new Set<() => void>();
  const editExecutor = createTelegramEditExecutor({
    ...(options.nowMs !== undefined ? { now: options.nowMs } : {}),
  });

  const available = transport.isAvailable();
  let disposed = false;
  let started = false;
  let registered = false;
  let editorGeneration = 0;
  let grantGeneration = 0;
  let currentPairingId: string | undefined;
  let status: DesktopTelegramStatus | null = null;
  let statusSeq = 0;
  let grants: readonly DesktopTelegramSessionGrant[] = [];
  let binding: JoyCodeTelegramLiveBinding | undefined;
  let activeRemoteAbort: AbortController | undefined;
  let selectingRemotely = false;
  let applyingRemoteControl = false;
  let registrationInFlight: Promise<void> | undefined;
  const activeGoalBySessionId = new Map<string, string>();
  const compactedContextBySessionId = new Map<
    string,
    {
      readonly summaryText: string;
      readonly beforeMessages: number;
      readonly afterMessages: number;
      readonly beforeTokens: number;
      readonly afterTokens: number;
      readonly compactedAt: string;
    }
  >();
  interface StagedTimelineUndoPreview {
    readonly undoToken: string;
    readonly bindingId: string;
    readonly grantId: string;
    readonly editorGeneration: number;
    readonly grantGeneration: number;
    readonly entryId: string;
    readonly sequence: number;
    readonly label: string;
    readonly browserRevision: string;
    readonly nativeRevision: string | undefined;
    readonly beforeBundleJson: string;
  }
  const pendingTimelineUndoByBindingId = new Map<string, StagedTimelineUndoPreview>();
  interface StagedRenameRollback {
    readonly rollbackToken: string;
    readonly bindingId: string;
    readonly grantId: string;
    readonly sessionId: string;
    readonly previousDesktopTitle: string | null;
    readonly appliedDesktopTitle: string;
    readonly appliedRenameEventId: string | undefined;
    readonly previousGrantAlias: string;
  }
  const pendingRenameRollbackByBindingId = new Map<string, StagedRenameRollback>();

  let snapshot = buildSnapshot();

  function buildSharedMap(
    list: readonly DesktopTelegramSessionGrant[],
  ): Readonly<Record<string, JoyCodeTelegramSessionShareInfo>> {
    const map: Record<string, JoyCodeTelegramSessionShareInfo> = {};
    for (const grant of list) {
      if (grant.status !== 'active') continue;
      const isAcp = isDesktopTelegramApprovedAcpRoute(grant.approvedRoute);
      map[grant.sessionId] = Object.freeze({
        grantId: grant.grantId,
        alias: grant.alias,
        modelLabel: grant.approvedRoute.modelLabel,
        engineKind: isAcp ? ('acp' as const) : ('provider' as const),
        ...(isAcp ? { continuationMode: grant.approvedRoute.continuationMode } : {}),
        policy: grant.approvedRoute.policy ?? 'replies-only',
        allowAutoSafeAdditions: grant.approvedRoute.allowAutoSafeAdditions === true,
      });
    }
    return Object.freeze(map);
  }

  function buildSnapshot(): JoyCodeTelegramBridgeSnapshot {
    const headerState: JoyCodeTelegramHeaderState =
      binding === undefined
        ? Object.freeze({ linked: false })
        : Object.freeze({
            linked: true,
            alias: binding.alias,
            running: binding.activeRun !== undefined,
            ...(binding.activeRun !== undefined
              ? { onStopRemoteTurn: () => void stopActiveRemoteTurn() }
              : {}),
          });

    return Object.freeze({
      available,
      registered,
      editorGeneration,
      grantGeneration,
      status,
      grants: Object.freeze([...grants]),
      sharedBySessionId: buildSharedMap(grants),
      ...(binding === undefined ? {} : { binding: Object.freeze({ ...binding }) }),
      headerState,
      disposed,
    });
  }

  function publish(): void {
    snapshot = buildSnapshot();
    for (const listener of listeners) listener();
  }

  function currentVerifiedNativeProject():
    | {
        readonly catalogProjectId: string;
        readonly timelineProjectId: string;
      }
    | undefined {
    if (disposed) return undefined;
    const coordSnap = options.coordinator.getSnapshot();
    if (coordSnap.disposed || coordSnap.nativeMode === 'browser-only' || !coordSnap.nativeReady) {
      return undefined;
    }
    const scope = options.coordinator.getVerifiedScope();
    if (scope === undefined) return undefined;
    return {
      catalogProjectId: scope.catalogProjectId,
      timelineProjectId: scope.browserProjectId,
    };
  }

  function abortActiveRemoteRun(reason: string): boolean {
    const activeRun = binding?.activeRun;
    const controller = activeRemoteAbort;
    let stopped = false;
    if (controller !== undefined && !controller.signal.aborted) {
      controller.abort(reason);
      stopped = true;
    }
    const coordTurn = options.coordinator.getSnapshot().activeTurn;
    if (
      coordTurn !== undefined &&
      coordTurn.origin === 'remote' &&
      (activeRun === undefined ||
        (coordTurn.runId === activeRun.runId && coordTurn.epoch === activeRun.epoch))
    ) {
      const res = options.coordinator.cancel(coordTurn, { origin: 'desktop', reason });
      if (res.ok) stopped = true;
    }
    return stopped;
  }

  function clearBinding(notifyMain: boolean, reason: string): void {
    const hadBinding = binding !== undefined;
    abortActiveRemoteRun(reason);
    editExecutor.clearAll();
    pendingTimelineUndoByBindingId.clear();
    pendingRenameRollbackByBindingId.clear();
    binding = undefined;
    if (hadBinding) {
      publish();
      if (notifyMain && available && !disposed) {
        void transport.notifyLocalSwitch();
      }
    }
  }

  function grantMatchesCurrentPairing(grant: DesktopTelegramSessionGrant): boolean {
    if (status === null || !status.enabled || !status.pairing.confirmed) return false;
    const expectedPairingId = status.pairing.pairingId;
    if (expectedPairingId !== undefined) {
      if (grant.pairingId === undefined || grant.pairingId !== expectedPairingId) {
        return false;
      }
    }
    const expectedBotId = status.bot?.id;
    if (expectedBotId !== undefined && grant.botId !== undefined && grant.botId !== expectedBotId) {
      return false;
    }
    return true;
  }

  function activeProjectGrants(): readonly DesktopTelegramSessionGrant[] {
    const project = currentVerifiedNativeProject();
    if (project === undefined) return [];
    const coordSnap = options.coordinator.getSnapshot();
    const sessionById = new Map(
      coordSnap.contract.sessions.map((session) => [session.id, session] as const),
    );
    return grants.filter((grant) => {
      if (grant.status !== 'active') return false;
      if (!grantMatchesCurrentPairing(grant)) return false;
      if (
        grant.catalogProjectId !== project.catalogProjectId ||
        grant.timelineProjectId !== project.timelineProjectId
      ) {
        return false;
      }
      const session = sessionById.get(grant.sessionId);
      return session !== undefined && session.archivedAt === undefined;
    });
  }

  async function refreshGrants(): Promise<readonly DesktopTelegramSessionGrant[]> {
    if (!available || disposed) {
      grants = [];
      publish();
      return grants;
    }
    const project = currentVerifiedNativeProject();
    if (project === undefined || status === null || !status.enabled || !status.pairing.confirmed) {
      grants = [];
      if (binding !== undefined) {
        clearBinding(false, 'Telegram pairing inactive.');
      }
      publish();
      return grants;
    }
    try {
      const fetched = await transport.listGrants(project);
      if (disposed) return [];
      grants = fetched.filter(
        (grant) =>
          grant.status === 'active' &&
          grantMatchesCurrentPairing(grant) &&
          grant.catalogProjectId === project.catalogProjectId &&
          grant.timelineProjectId === project.timelineProjectId,
      );
      if (binding !== undefined) {
        const stillValid = grants.some(
          (grant) =>
            grant.grantId === binding!.grantId &&
            grant.sessionId === binding!.sessionId &&
            grant.status === 'active',
        );
        if (!stillValid) {
          clearBinding(true, 'Telegram grant revoked.');
        }
      }
      publish();
      return grants;
    } catch {
      return grants;
    }
  }

  async function ensureRegisteredIfActive(): Promise<void> {
    if (!available || disposed || registered) return;
    if (status === null || !status.enabled || !status.pairing.confirmed) return;
    if (currentVerifiedNativeProject() === undefined) return;
    if (registrationInFlight !== undefined) return registrationInFlight;

    registrationInFlight = (async () => {
      try {
        const res = await transport.registerEditor();
        if (disposed || res === null || !res.ok) return;
        registered = true;
        editorGeneration = res.editorGeneration;
        publish();
        await refreshGrants();
      } finally {
        registrationInFlight = undefined;
      }
    })();
    return registrationInFlight;
  }

  async function sendRefusal(
    requestId: string,
    generation: number,
    code: DesktopTelegramChannelRefusalCode,
    message: string,
    hostSummary?: string,
  ): Promise<void> {
    if (!available || disposed) return;
    await transport.sendOutcome({
      version: DESKTOP_TELEGRAM_CONTRACT_VERSION,
      requestId,
      editorGeneration: Math.max(1, generation),
      kind: 'refused',
      code,
      message,
      ...(hostSummary !== undefined ? { hostSummary } : {}),
    });
  }

  function readLiveEngineProfileId(
    engineClient: JoyAgentEngineClient | undefined,
  ): string | undefined {
    const direct = engineClient?.getConfiguredProfileId?.()?.trim();
    if (direct !== undefined && direct.length > 0) return direct;
    const fromOpt = options.getConfiguredProfileId?.()?.trim();
    if (fromOpt !== undefined && fromOpt.length > 0) return fromOpt;
    return undefined;
  }

  function resolveAcpBroker(): RemoteAcpTurnBroker | undefined {
    if (options.acpBroker !== undefined) return options.acpBroker;
    if (transport.executeRemoteAcp !== undefined && transport.cancelRemoteAcp !== undefined) {
      const execute = transport.executeRemoteAcp.bind(transport);
      const cancel = transport.cancelRemoteAcp.bind(transport);
      return { execute, cancel };
    }
    return undefined;
  }

  function validateLiveApprovedRoute(approvedRoute: DesktopTelegramApprovedRoute):
    | {
        readonly ok: true;
        readonly routeKind: 'provider';
        readonly engineClient: JoyAgentEngineClient;
        readonly liveProfileId: string;
        readonly activeConnectionRoute: ActiveConversationConnectionRoute | undefined;
      }
    | {
        readonly ok: true;
        readonly routeKind: 'acp';
        readonly acpRoute: DesktopTelegramApprovedAcpRoute;
        readonly acpBroker: RemoteAcpTurnBroker;
      }
    | {
        readonly ok: false;
        readonly code: 'LOCAL_ONLY_POLICY' | 'MODEL_UNAVAILABLE';
        readonly message: string;
      } {
    const settings = options.getSettings();
    if (settings.privacyMode === 'local-only') {
      return {
        ok: false,
        code: 'LOCAL_ONLY_POLICY',
        message: 'Local-only mode is enabled on desktop. Remote turns are paused.',
      };
    }

    const acpSelection = options.getAcpSelection?.() ?? null;

    if (isDesktopTelegramApprovedAcpRoute(approvedRoute)) {
      const acpBroker = resolveAcpBroker();
      if (acpBroker === undefined) {
        return {
          ok: false,
          code: 'MODEL_UNAVAILABLE',
          message: 'Desktop remote ACP continuation is unavailable in this environment.',
        };
      }
      const acpCheck = validateLiveAcpRouteSelection(approvedRoute, acpSelection);
      if (!acpCheck.ok) {
        return {
          ok: false,
          code: 'MODEL_UNAVAILABLE',
          message: acpCheck.message,
        };
      }
      return {
        ok: true,
        routeKind: 'acp',
        acpRoute: approvedRoute,
        acpBroker,
      };
    }

    if (!isDesktopTelegramApprovedProviderRoute(approvedRoute)) {
      return {
        ok: false,
        code: 'MODEL_UNAVAILABLE',
        message: 'This shared conversation lacks a valid route binding. Re-share it on desktop.',
      };
    }

    if (acpSelection !== null) {
      return {
        ok: false,
        code: 'MODEL_UNAVAILABLE',
        message:
          'A local coding harness (ACP) is active on desktop. Select a tested model to continue.',
      };
    }
    const expectedProfileId = approvedRoute.profileId?.trim();
    if (
      expectedProfileId === undefined ||
      expectedProfileId.length === 0 ||
      approvedRoute.connectionId.trim().length === 0 ||
      approvedRoute.provider.trim().length === 0 ||
      approvedRoute.modelId.trim().length === 0
    ) {
      return {
        ok: false,
        code: 'MODEL_UNAVAILABLE',
        message:
          'This shared conversation lacks a verified model profile binding. Re-share it on desktop.',
      };
    }

    const engineClient = options.getEngineClient();
    const engineStatus = engineClient?.getStatus();
    const liveProfileId = readLiveEngineProfileId(engineClient);
    const activeConnectionRoute = options.getActiveConnectionRoute?.();
    const resolvedRouteInfo = resolveConversationUsageRouteInfo({
      status: engineStatus,
      storage: undefined,
      activeConnectionRoute,
    });
    const currentProvider = engineStatus?.providerId ?? engineStatus?.provider;
    if (
      engineClient === undefined ||
      engineStatus === undefined ||
      (engineStatus.capability !== 'tool-loop' && engineStatus.capability !== 'plan-only') ||
      liveProfileId === undefined ||
      liveProfileId !== expectedProfileId ||
      (activeConnectionRoute?.connectionId !== undefined &&
        activeConnectionRoute.connectionId !== liveProfileId) ||
      engineStatus.modelId !== approvedRoute.modelId ||
      currentProvider !== approvedRoute.provider ||
      resolvedRouteInfo.connectionId !== approvedRoute.connectionId ||
      resolvedRouteInfo.routeKind === 'disabled'
    ) {
      return {
        ok: false,
        code: 'MODEL_UNAVAILABLE',
        message:
          'The approved desktop model route is unavailable or changed. Reconfirm on desktop.',
      };
    }

    return {
      ok: true,
      routeKind: 'provider',
      engineClient,
      liveProfileId,
      activeConnectionRoute,
    };
  }

  async function handleIncomingRequest(rawRequest: unknown): Promise<void> {
    if (!available || disposed) return;
    if (!isValidTelegramChannelRequest(rawRequest)) return;
    const request = rawRequest;

    if (!registered || editorGeneration < 1) {
      await sendRefusal(
        request.requestId,
        request.editorGeneration,
        'NOT_REGISTERED',
        'Desktop editor is not registered.',
      );
      return;
    }
    if (request.editorGeneration !== editorGeneration) {
      await sendRefusal(
        request.requestId,
        editorGeneration,
        'STALE_GENERATION',
        'Editor window session changed. Choose a conversation again.',
      );
      return;
    }
    if (request.grantGeneration < grantGeneration) {
      await sendRefusal(
        request.requestId,
        editorGeneration,
        'GRANT_REVOKED',
        'Session sharing changed. Choose a conversation again.',
      );
      return;
    }
    grantGeneration = Math.max(grantGeneration, request.grantGeneration);

    const project = currentVerifiedNativeProject();
    if (project === undefined) {
      await sendRefusal(
        request.requestId,
        editorGeneration,
        'NO_OPEN_PROJECT',
        'Open a saved desktop project to continue in Telegram.',
      );
      return;
    }

    const intent = request.intent;

    // 1. LIST: return only explicitly granted, non-archived sessions for THIS verified project.
    if (intent.kind === 'list') {
      await refreshGrants();
      if (disposed || request.editorGeneration !== editorGeneration) return;
      const sessions: DesktopTelegramAuthorizedSessionAlias[] = activeProjectGrants().map(
        (grant) => {
          const isAcp = isDesktopTelegramApprovedAcpRoute(grant.approvedRoute);
          const policy = grant.approvedRoute.policy ?? 'timeline-editing';
          return {
            grantId: grant.grantId,
            alias: grant.alias,
            modelLabel: grant.approvedRoute.modelLabel,
            ...(isAcp
              ? {
                  routeKind: 'acp' as const,
                  continuationMode: grant.approvedRoute.continuationMode,
                }
              : {}),
            ...(policy === 'timeline-editing' ? { policy } : {}),
            ...(policy === 'timeline-editing' &&
            grant.approvedRoute.allowAutoSafeAdditions !== false
              ? { allowAutoSafeAdditions: true }
              : {}),
          };
        },
      );
      await transport.sendOutcome({
        version: DESKTOP_TELEGRAM_CONTRACT_VERSION,
        requestId: request.requestId,
        editorGeneration,
        kind: 'session-list',
        sessions,
      });
      return;
    }

    // 2. SELECT: recheck grant & scope, idle-only native activation before publishing binding.
    if (intent.kind === 'select') {
      await refreshGrants();
      if (disposed || request.editorGeneration !== editorGeneration) return;
      const grant = grants.find((candidate) => candidate.grantId === intent.grantId);
      if (grant === undefined || grant.status !== 'active') {
        await sendRefusal(
          request.requestId,
          editorGeneration,
          'GRANT_NOT_FOUND',
          'That shared conversation is no longer available.',
        );
        return;
      }
      if (
        grant.catalogProjectId !== project.catalogProjectId ||
        grant.timelineProjectId !== project.timelineProjectId
      ) {
        await sendRefusal(
          request.requestId,
          editorGeneration,
          'PROJECT_MISMATCH',
          'That shared conversation belongs to another project.',
        );
        return;
      }
      const coordSnap = options.coordinator.getSnapshot();
      const targetSession = coordSnap.contract.sessions.find((s) => s.id === grant.sessionId);
      if (targetSession === undefined) {
        await sendRefusal(
          request.requestId,
          editorGeneration,
          'SESSION_MISSING',
          'The shared conversation no longer exists in this project.',
        );
        return;
      }
      if (targetSession.archivedAt !== undefined) {
        await sendRefusal(
          request.requestId,
          editorGeneration,
          'SESSION_ARCHIVED',
          'Archived conversations cannot be resumed from Telegram.',
        );
        return;
      }
      const routeOnSelect = validateLiveApprovedRoute(grant.approvedRoute);
      if (!routeOnSelect.ok) {
        await sendRefusal(
          request.requestId,
          editorGeneration,
          routeOnSelect.code,
          routeOnSelect.message,
        );
        return;
      }

      const scope = options.coordinator.getVerifiedScope();
      if (scope === undefined) {
        await sendRefusal(
          request.requestId,
          editorGeneration,
          'PROJECT_MISMATCH',
          'The open project is no longer writable.',
        );
        return;
      }

      const generationBeforeSelect = editorGeneration;
      const grantGenBeforeSelect = grantGeneration;
      selectingRemotely = true;
      let selectResult;
      try {
        selectResult = await options.coordinator.select(scope, grant.sessionId, 'remote');
      } finally {
        selectingRemotely = false;
      }

      if (
        disposed ||
        editorGeneration !== generationBeforeSelect ||
        grantGeneration !== grantGenBeforeSelect
      ) {
        await sendRefusal(
          request.requestId,
          editorGeneration,
          'STALE_GENERATION',
          'Selection expired while switching conversations.',
        );
        return;
      }

      if (!selectResult.ok) {
        const mapped = mapCoordinatorDenialToRefusal(selectResult.reason);
        await sendRefusal(request.requestId, editorGeneration, mapped.code, mapped.message);
        return;
      }

      // Recheck grant & project scope AFTER awaiting native commit.
      const postProject = currentVerifiedNativeProject();
      const stillGranted = activeProjectGrants().some(
        (candidate) =>
          candidate.grantId === grant.grantId && candidate.sessionId === grant.sessionId,
      );
      if (
        postProject === undefined ||
        postProject.catalogProjectId !== grant.catalogProjectId ||
        postProject.timelineProjectId !== grant.timelineProjectId ||
        !stillGranted
      ) {
        await sendRefusal(
          request.requestId,
          editorGeneration,
          'GRANT_REVOKED',
          'Session sharing changed before selection completed.',
        );
        return;
      }

      pendingTimelineUndoByBindingId.clear();
      pendingRenameRollbackByBindingId.clear();
      const bindingId = makeId('bind');
      binding = {
        bindingId,
        grantId: grant.grantId,
        catalogProjectId: grant.catalogProjectId,
        timelineProjectId: grant.timelineProjectId,
        sessionId: grant.sessionId,
        alias: grant.alias,
        approvedRoute: grant.approvedRoute,
        grantGeneration,
      };
      publish();

      const isAcpGrant = isDesktopTelegramApprovedAcpRoute(grant.approvedRoute);
      const selectedPolicy = grant.approvedRoute.policy ?? 'timeline-editing';
      await transport.sendOutcome({
        version: DESKTOP_TELEGRAM_CONTRACT_VERSION,
        requestId: request.requestId,
        editorGeneration,
        kind: 'selected',
        bindingId,
        grantId: grant.grantId,
        alias: grant.alias,
        modelLabel: grant.approvedRoute.modelLabel,
        ...(isAcpGrant
          ? { routeKind: 'acp' as const, continuationMode: grant.approvedRoute.continuationMode }
          : {}),
        ...(selectedPolicy === 'timeline-editing' ? { policy: selectedPolicy } : {}),
        ...(selectedPolicy === 'timeline-editing' &&
        grant.approvedRoute.allowAutoSafeAdditions !== false
          ? { allowAutoSafeAdditions: true }
          : {}),
      });
      return;
    }

    // 3. STATUS: fixed non-sensitive state, ZERO model calls.
    if (intent.kind === 'status') {
      if (binding === undefined || binding.bindingId !== intent.bindingId) {
        await transport.sendOutcome({
          version: DESKTOP_TELEGRAM_CONTRACT_VERSION,
          requestId: request.requestId,
          editorGeneration,
          kind: 'status',
          state: 'detached',
        });
        return;
      }
      if (status?.paused === true) {
        await transport.sendOutcome({
          version: DESKTOP_TELEGRAM_CONTRACT_VERSION,
          requestId: request.requestId,
          editorGeneration,
          kind: 'status',
          state: 'paused',
          alias: binding.alias,
        });
        return;
      }
      await transport.sendOutcome({
        version: DESKTOP_TELEGRAM_CONTRACT_VERSION,
        requestId: request.requestId,
        editorGeneration,
        kind: 'status',
        state: binding.activeRun !== undefined ? 'running' : 'idle',
        alias: binding.alias,
        ...(binding.activeRun === undefined
          ? {}
          : { runId: binding.activeRun.runId, epoch: binding.activeRun.epoch }),
      });
      return;
    }

    // 4. DETACH: clear live binding without cancelling desktop work.
    if (intent.kind === 'detach') {
      if (binding !== undefined && binding.bindingId === intent.bindingId) {
        clearBinding(false, 'Detached from Telegram.');
      }
      await transport.sendOutcome({
        version: DESKTOP_TELEGRAM_CONTRACT_VERSION,
        requestId: request.requestId,
        editorGeneration,
        kind: 'detached',
        bindingId: intent.bindingId,
      });
      return;
    }

    // 5. STOP: cancel ONLY this binding's own active remote run; refuse desktop-origin runs.
    if (intent.kind === 'stop') {
      const coordTurn = options.coordinator.getSnapshot().activeTurn;
      if (coordTurn !== undefined && coordTurn.origin === 'desktop') {
        await sendRefusal(
          request.requestId,
          editorGeneration,
          'RUN_NOT_OWNED',
          'Cannot stop a desktop run from Telegram.',
        );
        return;
      }
      if (binding === undefined || binding.bindingId !== intent.bindingId) {
        await sendRefusal(
          request.requestId,
          editorGeneration,
          'BINDING_MISMATCH',
          'No matching active Telegram session binding.',
        );
        return;
      }
      const activeRun = binding.activeRun;
      if (
        activeRun === undefined ||
        activeRun.runId !== intent.runId ||
        activeRun.epoch !== intent.epoch
      ) {
        await sendRefusal(
          request.requestId,
          editorGeneration,
          'NO_ACTIVE_RUN',
          'No matching Telegram turn is currently running.',
        );
        return;
      }

      if (activeRemoteAbort !== undefined && !activeRemoteAbort.signal.aborted) {
        activeRemoteAbort.abort('Stopped from Telegram.');
      }
      if (coordTurn !== undefined && coordTurn.origin === 'remote') {
        options.coordinator.cancel(coordTurn, {
          origin: 'remote',
          reason: 'Stopped from Telegram.',
        });
      }

      await transport.sendOutcome({
        version: DESKTOP_TELEGRAM_CONTRACT_VERSION,
        requestId: request.requestId,
        editorGeneration,
        kind: 'stopped',
        bindingId: intent.bindingId,
        runId: intent.runId,
      });
      return;
    }

    // 5b. COMMIT-PROPOSAL: re-verify authority & exact head, commit frozen PreparedChange atomically (ZERO second model call).
    if (intent.kind === 'commit-proposal') {
      if (binding === undefined || binding.bindingId !== intent.bindingId) {
        await sendRefusal(
          request.requestId,
          editorGeneration,
          'BINDING_MISMATCH',
          'The active Telegram conversation changed before approval could apply.',
        );
        return;
      }
      const activeGrant = activeProjectGrants().find(
        (candidate) =>
          candidate.grantId === binding!.grantId &&
          candidate.sessionId === binding!.sessionId &&
          candidate.catalogProjectId === project.catalogProjectId &&
          candidate.timelineProjectId === project.timelineProjectId,
      );
      if (
        activeGrant === undefined ||
        (activeGrant.approvedRoute.policy ?? 'replies-only') !== 'timeline-editing'
      ) {
        editExecutor.discardStaged(intent.proposalId);
        await sendRefusal(
          request.requestId,
          editorGeneration,
          'EDIT_NOT_PERMITTED',
          'Timeline editing is no longer authorized for this conversation.',
        );
        return;
      }
      const capturedBinding = binding;
      const capturedEditorGen = editorGeneration;
      const capturedGrantGen = grantGeneration;
      const isAuthorityStillValid = (): boolean =>
        !disposed &&
        registered &&
        editorGeneration === capturedEditorGen &&
        grantGeneration === capturedGrantGen &&
        binding !== undefined &&
        binding.bindingId === capturedBinding.bindingId &&
        activeProjectGrants().some(
          (candidate) =>
            candidate.grantId === capturedBinding.grantId &&
            candidate.sessionId === capturedBinding.sessionId &&
            (candidate.approvedRoute.policy ?? 'replies-only') === 'timeline-editing',
        );

      const commitRes = await editExecutor.commitStaged({
        proposalId: intent.proposalId,
        bindingId: intent.bindingId,
        planDigest: intent.planDigest,
        baseBrowserRevision: intent.baseBrowserRevision,
        baseNativeRevision: intent.baseNativeRevision,
        decisionSurface: intent.decisionSurface,
        autoApplied: intent.autoApplied === true,
        editorSession: options.getEditorSession(),
        settings: options.getSettings(),
        ...(options.getNativeApproval?.() !== undefined
          ? { nativeApproval: options.getNativeApproval()! }
          : {}),
        ...(options.isEditorDirty !== undefined ? { isEditorDirty: options.isEditorDirty } : {}),
        ...(options.isExportActive !== undefined ? { isExportActive: options.isExportActive } : {}),
        isAuthorityValid: isAuthorityStillValid,
      });

      const verifiedScope = options.coordinator.getVerifiedScope(capturedBinding.sessionId);

      if (commitRes.ok) {
        if (verifiedScope !== undefined) {
          await options.coordinator.recordDeferredRemoteTerminalOutcome({
            scope: verifiedScope,
            messageId: commitRes.terminalMessageId,
            operationId: commitRes.terminalOperationId,
            body: commitRes.receiptText,
          });
        }
        await transport.sendOutcome({
          version: DESKTOP_TELEGRAM_CONTRACT_VERSION,
          requestId: request.requestId,
          editorGeneration: capturedEditorGen,
          kind: 'edit-committed',
          bindingId: capturedBinding.bindingId,
          runId: commitRes.runId,
          proposalId: commitRes.proposalId,
          messageId: commitRes.terminalMessageId,
          commitReceiptId: commitRes.commitReceiptId,
          resultingRevision: commitRes.resultingRevision,
          receiptText: screenOutboundChannelText(commitRes.receiptText),
          autoApplied: commitRes.autoApplied,
        });
        return;
      }

      if (
        verifiedScope !== undefined &&
        commitRes.terminalMessageId !== undefined &&
        commitRes.terminalOperationId !== undefined
      ) {
        await options.coordinator.recordDeferredRemoteTerminalOutcome({
          scope: verifiedScope,
          messageId: commitRes.terminalMessageId,
          operationId: commitRes.terminalOperationId,
          body: commitRes.message,
        });
      }

      if (commitRes.reason === 'editor-dirty') {
        await sendRefusal(request.requestId, capturedEditorGen, 'EDITOR_DIRTY', commitRes.message);
        return;
      }
      if (commitRes.reason === 'export-active') {
        await sendRefusal(
          request.requestId,
          capturedEditorGen,
          'EXPORT_IN_PROGRESS',
          commitRes.message,
        );
        return;
      }
      if (commitRes.reason === 'not-found') {
        await sendRefusal(
          request.requestId,
          capturedEditorGen,
          'PROPOSAL_NOT_FOUND',
          commitRes.message,
        );
        return;
      }
      await transport.sendOutcome({
        version: DESKTOP_TELEGRAM_CONTRACT_VERSION,
        requestId: request.requestId,
        editorGeneration: capturedEditorGen,
        kind: 'edit-rejected',
        bindingId: capturedBinding.bindingId,
        proposalId: intent.proposalId,
        ...(commitRes.terminalMessageId !== undefined
          ? { messageId: commitRes.terminalMessageId }
          : {}),
        reason:
          commitRes.reason === 'stale'
            ? 'stale'
            : commitRes.reason === 'expired'
              ? 'expired'
              : 'conflict',
        text: commitRes.message,
      });
      return;
    }

    // 5c. REJECT-PROPOSAL: discard staged change cleanly and record single terminal outcome.
    if (intent.kind === 'reject-proposal') {
      const discarded = editExecutor.discardStaged(intent.proposalId);
      const text =
        intent.reason === 'rejected'
          ? intent.decisionSurface === 'desktop'
            ? 'Edit declined on desktop. No timeline changes were made.'
            : 'Edit declined. No timeline changes were made.'
          : intent.reason === 'stopped'
            ? 'Pending edit canceled with /stop. No timeline changes were made.'
            : intent.reason === 'detached'
              ? 'Pending edit canceled on /detach. No timeline changes were made.'
              : 'Pending edit expired or was canceled. No timeline changes were made.';
      const targetSessionId = binding?.sessionId;
      const verifiedScope =
        targetSessionId !== undefined
          ? options.coordinator.getVerifiedScope(targetSessionId)
          : undefined;
      if (
        verifiedScope !== undefined &&
        discarded.terminalMessageId !== undefined &&
        discarded.terminalOperationId !== undefined
      ) {
        await options.coordinator.recordDeferredRemoteTerminalOutcome({
          scope: verifiedScope,
          messageId: discarded.terminalMessageId,
          operationId: discarded.terminalOperationId,
          body: text,
        });
      }
      await transport.sendOutcome({
        version: DESKTOP_TELEGRAM_CONTRACT_VERSION,
        requestId: request.requestId,
        editorGeneration,
        kind: 'edit-rejected',
        bindingId: intent.bindingId,
        proposalId: intent.proposalId,
        ...(discarded.terminalMessageId !== undefined
          ? { messageId: discarded.terminalMessageId }
          : {}),
        reason: intent.reason,
        text,
      });
      return;
    }

    // 5d. CONTROL: direct session controls (model, effort, compact, goal, btw, history, rename, branch, context, usage, undo).
    if (intent.kind === 'control') {
      if (binding === undefined || binding.bindingId !== intent.bindingId) {
        await sendRefusal(
          request.requestId,
          editorGeneration,
          'BINDING_MISMATCH',
          'No matching active Telegram conversation. Use /sessions to choose one.',
        );
        return;
      }

      const sendControlResult = async (payload: {
        readonly text: string;
        readonly updatedModelId?: string;
        readonly updatedModelLabel?: string;
        readonly updatedEffort?: string;
        readonly updatedContinuationMode?: 'exact' | 'history';
        readonly updatedAlias?: string;
        readonly previousDesktopTitle?: string | null;
        readonly renameRollbackToken?: string;
        readonly rollbackStatus?: 'reverted' | 'skipped-newer-rename';
        readonly activeGoal?: string | null;
        readonly canCompactResetAcp?: boolean;
        readonly undoAvailable?: boolean;
        readonly undoSummary?: string;
        readonly undoToken?: string;
        readonly options?: readonly {
          readonly id: string;
          readonly label: string;
          readonly active?: boolean;
        }[];
      }): Promise<void> => {
        await transport.sendOutcome({
          version: DESKTOP_TELEGRAM_CONTRACT_VERSION,
          requestId: request.requestId,
          editorGeneration,
          kind: 'control-result',
          bindingId: binding!.bindingId,
          action: intent.action,
          text: screenOutboundChannelText(payload.text),
          ...(payload.updatedModelId !== undefined
            ? { updatedModelId: payload.updatedModelId }
            : {}),
          ...(payload.updatedModelLabel !== undefined
            ? { updatedModelLabel: payload.updatedModelLabel }
            : {}),
          ...(payload.updatedEffort !== undefined ? { updatedEffort: payload.updatedEffort } : {}),
          ...(payload.updatedContinuationMode !== undefined
            ? { updatedContinuationMode: payload.updatedContinuationMode }
            : {}),
          ...(payload.updatedAlias !== undefined ? { updatedAlias: payload.updatedAlias } : {}),
          ...(payload.previousDesktopTitle !== undefined
            ? { previousDesktopTitle: payload.previousDesktopTitle }
            : {}),
          ...(payload.renameRollbackToken !== undefined
            ? { renameRollbackToken: payload.renameRollbackToken }
            : {}),
          ...(payload.rollbackStatus !== undefined
            ? { rollbackStatus: payload.rollbackStatus }
            : {}),
          ...(payload.activeGoal !== undefined ? { activeGoal: payload.activeGoal } : {}),
          ...(payload.canCompactResetAcp !== undefined
            ? { canCompactResetAcp: payload.canCompactResetAcp }
            : {}),
          ...(payload.undoAvailable !== undefined ? { undoAvailable: payload.undoAvailable } : {}),
          ...(payload.undoSummary !== undefined ? { undoSummary: payload.undoSummary } : {}),
          ...(payload.undoToken !== undefined ? { undoToken: payload.undoToken } : {}),
          ...(payload.options !== undefined ? { options: payload.options } : {}),
        });
      };

      const resolveAvailableModelsForCurrentRoute = async (): Promise<
        readonly { readonly id: string; readonly label: string }[]
      > => {
        const route = binding!.approvedRoute;
        if (isDesktopTelegramApprovedAcpRoute(route)) {
          const agents = (await transport.listAcpAgents?.().catch(() => [])) ?? [];
          const agentInfo = agents.find((a) => a.id === route.acpAgentId);
          const modelOpt = agentInfo?.configOptions?.find(
            (o) => o.id === 'model' || o.category === 'model',
          );
          if (modelOpt?.options && modelOpt.options.length > 0) {
            return modelOpt.options.map((o) => ({ id: o.value, label: o.name || o.value }));
          }
          if (route.acpAgentId === 'qwen') {
            return FALLBACK_QWEN_ACP_MODELS;
          }
          return [{ id: route.modelId, label: route.modelLabel }];
        }
        return [{ id: route.modelId, label: route.modelLabel }];
      };

      if (intent.action === 'list-models') {
        const models = await resolveAvailableModelsForCurrentRoute();
        const currentModelId = binding.approvedRoute.modelId.toLowerCase();
        const opts = models.map((m) => ({
          id: m.id,
          label: m.label,
          active: m.id.toLowerCase() === currentModelId,
        }));
        const scopeNote = isDesktopTelegramApprovedAcpRoute(binding.approvedRoute)
          ? `Models available for ${binding.approvedRoute.acpAgentId} (same agent only):`
          : `Pinned provider model (${binding.approvedRoute.provider} only):`;
        await sendControlResult({
          text: `${scopeNote}\nCurrent: ${binding.approvedRoute.modelLabel}`,
          options: opts,
        });
        return;
      }

      if (intent.action === 'set-model') {
        const requested = (intent.value ?? '').trim();
        if (requested.length === 0) {
          await sendRefusal(
            request.requestId,
            editorGeneration,
            'UNSAFE_INPUT',
            'Missing model ID.',
          );
          return;
        }
        const models = await resolveAvailableModelsForCurrentRoute();
        const match = models.find(
          (m) =>
            m.id.toLowerCase() === requested.toLowerCase() ||
            m.label.toLowerCase() === requested.toLowerCase(),
        );
        if (match === undefined) {
          await sendRefusal(
            request.requestId,
            editorGeneration,
            'MODEL_UNAVAILABLE',
            `Model "${requested}" is not available on the current provider/agent. Switching providers from Telegram is blocked.`,
          );
          return;
        }
        if (isDesktopTelegramApprovedAcpRoute(binding.approvedRoute)) {
          const liveSelection = acpSelectionStore.getSnapshot();
          if (
            liveSelection === null ||
            liveSelection.agentId !== binding.approvedRoute.acpAgentId
          ) {
            await sendRefusal(
              request.requestId,
              editorGeneration,
              'MODEL_UNAVAILABLE',
              'The pinned local coding harness is no longer active on desktop.',
            );
            return;
          }
          const sameModel = binding.approvedRoute.modelId.toLowerCase() === match.id.toLowerCase();
          const agentLabel = formatAcpAgentName(liveSelection);
          const nextModelLabel = `${agentLabel} · ${match.label}`;
          const nextRoute: DesktopTelegramApprovedAcpRoute = sameModel
            ? binding.approvedRoute
            : (() => {
                const {
                  bindingRefId: _oldRef,
                  bindingRevision: _oldRev,
                  ...rest
                } = binding.approvedRoute;
                return {
                  ...rest,
                  modelId: match.id,
                  modelLabel: nextModelLabel,
                  continuationMode: 'history' as const,
                };
              })();

          // Update desktop ACP selection atomically with rollback on validation failure!
          const prevSelection = liveSelection;
          applyingRemoteControl = true;
          try {
            acpSelectionStore.select({
              ...liveSelection,
              modelOptionId: match.id,
              modelName: match.label,
            });
            const verified = validateLiveAcpRouteSelection(
              nextRoute,
              acpSelectionStore.getSnapshot(),
            );
            if (!verified.ok) {
              acpSelectionStore.select(prevSelection);
              await sendRefusal(
                request.requestId,
                editorGeneration,
                'MODEL_UNAVAILABLE',
                verified.message,
              );
              return;
            }
          } finally {
            applyingRemoteControl = false;
          }

          binding = { ...binding, approvedRoute: nextRoute };
          grants = grants.map((g) =>
            g.grantId === binding!.grantId ? { ...g, approvedRoute: nextRoute } : g,
          );
          publish();
          await sendControlResult({
            text: sameModel
              ? `Already using ${nextModelLabel}.`
              : `Switched this session to ${nextModelLabel}. Next turn continues cleanly from saved JoyCode history without re-sharing.`,
            updatedModelId: match.id,
            updatedModelLabel: nextModelLabel,
            updatedContinuationMode: nextRoute.continuationMode,
          });
          return;
        }
        await sendControlResult({
          text: `Session remains pinned to ${binding.approvedRoute.modelLabel} (${binding.approvedRoute.provider}).`,
          updatedModelId: binding.approvedRoute.modelId,
          updatedModelLabel: binding.approvedRoute.modelLabel,
        });
        return;
      }

      if (intent.action === 'list-efforts') {
        const currentEffort =
          (isDesktopTelegramApprovedAcpRoute(binding.approvedRoute)
            ? binding.approvedRoute.effort
            : undefined) ??
          acpSelectionStore.getSnapshot()?.reasoningEffort ??
          'medium';
        await sendControlResult({
          text: `Supported reasoning effort levels (current: ${currentEffort}):`,
          options: SUPPORTED_EFFORT_OPTIONS.map((opt) => ({
            id: opt.id,
            label: opt.label,
            active: opt.id === currentEffort,
          })),
        });
        return;
      }

      if (intent.action === 'set-effort') {
        const requested = (intent.value ?? '').trim().toLowerCase();
        const valid = SUPPORTED_EFFORT_OPTIONS.find((opt) => opt.id === requested);
        if (valid === undefined) {
          await sendRefusal(
            request.requestId,
            editorGeneration,
            'UNSAFE_INPUT',
            'Supported effort levels: off, low, medium, high.',
          );
          return;
        }
        if (isDesktopTelegramApprovedAcpRoute(binding.approvedRoute)) {
          const liveSelection = acpSelectionStore.getSnapshot();
          if (
            liveSelection === null ||
            liveSelection.agentId !== binding.approvedRoute.acpAgentId
          ) {
            await sendRefusal(
              request.requestId,
              editorGeneration,
              'MODEL_UNAVAILABLE',
              'The pinned local coding harness is no longer active on desktop.',
            );
            return;
          }
          const prevSelection = liveSelection;
          const nextRoute: DesktopTelegramApprovedAcpRoute = {
            ...binding.approvedRoute,
            effort: valid.id,
          };
          const modelKey = liveSelection.modelOptionId?.trim() || binding.approvedRoute.modelId;
          applyingRemoteControl = true;
          try {
            acpSelectionStore.select({
              ...liveSelection,
              reasoningEffort: valid.id,
              modelEfforts: {
                ...(liveSelection.modelEfforts ?? {}),
                ...(modelKey ? { [modelKey]: valid.id } : {}),
              },
            });
            const verified = validateLiveAcpRouteSelection(
              nextRoute,
              acpSelectionStore.getSnapshot(),
            );
            if (!verified.ok) {
              acpSelectionStore.select(prevSelection);
              await sendRefusal(
                request.requestId,
                editorGeneration,
                'MODEL_UNAVAILABLE',
                verified.message,
              );
              return;
            }
          } finally {
            applyingRemoteControl = false;
          }
          binding = { ...binding, approvedRoute: nextRoute };
          grants = grants.map((g) =>
            g.grantId === binding!.grantId ? { ...g, approvedRoute: nextRoute } : g,
          );
          publish();
          await sendControlResult({
            text: `Reasoning effort set to ${valid.label} for ${binding.approvedRoute.modelLabel}.`,
            updatedEffort: valid.id,
          });
          return;
        }
        await sendControlResult({
          text: `Reasoning effort preference recorded as ${valid.label} for this session.`,
          updatedEffort: valid.id,
        });
        return;
      }

      if (intent.action === 'compact') {
        const coordSnap = options.coordinator.getSnapshot();
        const session = coordSnap.contract.sessions.find((s) => s.id === binding!.sessionId);
        const messages = session?.conversation.messages ?? [];
        const beforeMessages = messages.length;
        const beforeChars = messages.reduce((sum, m) => sum + m.body.length, 0);
        const beforeTokens = Math.max(1, Math.ceil(beforeChars / 4));
        if (beforeMessages <= 2) {
          await sendControlResult({
            text: `No-op: conversation only has ${beforeMessages} message(s) (~${beforeTokens} est. tokens), nothing to compact yet.`,
          });
          return;
        }

        const extraConstraints: string[] = [];
        try {
          if (intent.value) {
            const parsed = JSON.parse(intent.value) as {
              goal?: { objective?: string };
              tasks?: readonly { title: string; status: string }[];
            };
            if (parsed.goal?.objective) extraConstraints.push(`goal:${parsed.goal.objective}`);
            if (Array.isArray(parsed.tasks) && parsed.tasks.length > 0) {
              extraConstraints.push(
                `tasks:${parsed.tasks.map((t) => `[${t.status}] ${t.title}`).join('; ')}`,
              );
            }
          }
        } catch {
          // Ignore non-JSON value.
        }
        const activeGoal = activeGoalBySessionId.get(binding.sessionId);
        if (activeGoal && !extraConstraints.some((c) => c.startsWith('goal:'))) {
          extraConstraints.push(`goal:${activeGoal}`);
        }

        const ctxMessages: JoyContextMessage[] = messages.map((m) => ({
          id: m.id,
          role: m.role,
          content: m.body,
        }));
        const compacted = await compactClosedContextChains({
          messages: ctxMessages,
          authority: {
            constraints: [`privacy:${options.getSettings().privacyMode}`, ...extraConstraints],
            activeEntities: [],
            unresolvedApprovals: [],
            receiptReferences: [],
          },
          budgetContext: {
            knownContextTokens: Math.max(128, Math.ceil(beforeTokens * 1.15)),
            reservedResponseTokens: 32,
            currentUsedTokens: beforeTokens,
          },
          preserveRecentClosedMessages: 2,
        });

        if (!compacted.compacted) {
          await sendControlResult({
            text: `No-op: saved conversation (${beforeMessages} messages, ~${beforeTokens} est. tokens) is already compact.`,
          });
          return;
        }

        const keptRecent = messages.slice(-2);
        const summaryText = compacted.summaryMessage.content;
        const afterChars =
          summaryText.length + keptRecent.reduce((sum, m) => sum + m.body.length, 0);
        const afterTokens = Math.max(1, Math.ceil(afterChars / 4));
        const afterMessages = keptRecent.length + 1;
        if (afterTokens >= beforeTokens) {
          await sendControlResult({
            text: `No-op: saved conversation (${beforeMessages} messages, ~${beforeTokens} est. tokens) is already smaller than a compacted summary.`,
          });
          return;
        }
        compactedContextBySessionId.set(binding.sessionId, {
          summaryText,
          beforeMessages,
          afterMessages,
          beforeTokens,
          afterTokens,
          compactedAt: new Date().toISOString(),
        });

        const isAcpExact =
          isDesktopTelegramApprovedAcpRoute(binding.approvedRoute) &&
          binding.approvedRoute.continuationMode === 'exact';
        const reductionLine = `Compacted JOY history: ${beforeMessages} -> ${afterMessages} messages (~${beforeTokens} -> ~${afterTokens} est. tokens). Preserved goal, tasks, recent turns, and receipts.`;
        const acpNote = isAcpExact
          ? '\n\nNote: This session uses exact native ACP resume (upstream Qwen thread context is unchanged). Tap "Continue from compact summary" below if you want to start a fresh Qwen context from this compact summary.'
          : '';
        await sendControlResult({
          text: `${reductionLine}${acpNote}`,
          canCompactResetAcp: isAcpExact,
        });
        return;
      }

      if (intent.action === 'compact-reset-acp') {
        if (!isDesktopTelegramApprovedAcpRoute(binding.approvedRoute)) {
          await sendControlResult({ text: 'Already using JOY compacted history context.' });
          return;
        }
        const { bindingRefId: _oldRef, bindingRevision: _oldRev, ...rest } = binding.approvedRoute;
        const nextRoute: DesktopTelegramApprovedAcpRoute = {
          ...rest,
          continuationMode: 'history',
        };
        binding = { ...binding, approvedRoute: nextRoute };
        grants = grants.map((g) =>
          g.grantId === binding!.grantId ? { ...g, approvedRoute: nextRoute } : g,
        );
        publish();
        await sendControlResult({
          text: 'Next turn will start a fresh Qwen context seeded from your compacted JOY summary and recent messages.',
          updatedContinuationMode: 'history',
        });
        return;
      }

      if (intent.action === 'set-goal') {
        const goalText = (intent.value ?? '').trim();
        if (goalText.length === 0) {
          activeGoalBySessionId.delete(binding.sessionId);
          await sendControlResult({
            text: 'Goal cleared.',
            activeGoal: null,
          });
          return;
        }
        activeGoalBySessionId.set(binding.sessionId, goalText);
        await sendControlResult({
          text: `Goal saved: ${goalText}`,
          activeGoal: goalText,
        });
        return;
      }

      if (intent.action === 'get-goal') {
        const current = activeGoalBySessionId.get(binding.sessionId) ?? null;
        await sendControlResult({
          text: current ?? 'No active goal.',
          activeGoal: current,
        });
        return;
      }

      if (intent.action === 'clear-goal') {
        activeGoalBySessionId.delete(binding.sessionId);
        await sendControlResult({
          text: 'Goal cleared.',
          activeGoal: null,
        });
        return;
      }

      if (intent.action === 'btw') {
        const questionText = (intent.value ?? '').trim();
        if (questionText.length === 0) {
          await sendRefusal(
            request.requestId,
            editorGeneration,
            'UNSAFE_INPUT',
            'Empty side question.',
          );
          return;
        }
        const routeCheck = validateLiveApprovedRoute(binding.approvedRoute);
        if (!routeCheck.ok) {
          await sendRefusal(
            request.requestId,
            editorGeneration,
            routeCheck.code,
            routeCheck.message,
          );
          return;
        }

        // Build read-only snapshot without touching coordinator messages, draft, or active run!
        let snapshotJson: string | undefined;
        try {
          snapshotJson = editExecutor.buildSnapshot(options.getEditorSession()).publicJson;
        } catch {
          snapshotJson = undefined;
        }
        const coordSnap = options.coordinator.getSnapshot();
        const session = coordSnap.contract.sessions.find((s) => s.id === binding!.sessionId);
        const recentHistory = (session?.conversation.messages ?? [])
          .slice(-6)
          .map((m) => `${m.role === 'user' ? 'User' : 'Assistant'}: ${m.body.slice(0, 400)}`)
          .join('\n');

        if (routeCheck.routeKind === 'acp') {
          const acpRes = await routeCheck.acpBroker.execute({
            version: DESKTOP_TELEGRAM_CONTRACT_VERSION,
            requestId: request.requestId,
            editorGeneration,
            grantGeneration,
            grantId: binding.grantId,
            bindingId: binding.bindingId,
            runId: makeId('btw'),
            epoch: 1,
            catalogProjectId: binding.catalogProjectId,
            timelineProjectId: binding.timelineProjectId,
            sessionId: binding.sessionId,
            conversationId: `${binding.sessionId}::btw::${makeId('q')}`,
            promptText: questionText,
            ...(recentHistory.length > 0
              ? { historyContextText: `Recent session snapshot:\n${recentHistory}` }
              : {}),
            ...(snapshotJson !== undefined ? { compositionSnapshotJson: snapshotJson } : {}),
          });
          if (!acpRes.ok) {
            await sendRefusal(
              request.requestId,
              editorGeneration,
              'MODEL_UNAVAILABLE',
              acpRes.message,
            );
            return;
          }
          await sendControlResult({ text: acpRes.text });
          return;
        }

        // Provider route read-only isolated side question (zero coordinator persistence, zero tools).
        if (
          session === undefined ||
          !isDesktopTelegramApprovedProviderRoute(binding.approvedRoute)
        ) {
          await sendRefusal(
            request.requestId,
            editorGeneration,
            'SESSION_MISSING',
            'Session unavailable.',
          );
          return;
        }
        const btwOutcome = await runHeadlessJoyCodeTurn({
          runId: makeId('btw'),
          prompt: questionText,
          projectId: binding.timelineProjectId,
          sessionId: binding.sessionId,
          projectSession: session,
          editorSession: options.getEditorSession(),
          engineClient: routeCheck.engineClient,
          settings: options.getSettings(),
          approvedRoute: {
            engineKind: 'provider',
            provider: binding.approvedRoute.provider,
            profileId: binding.approvedRoute.profileId,
            modelId: binding.approvedRoute.modelId,
            connectionId: binding.approvedRoute.connectionId,
          },
          ...(routeCheck.activeConnectionRoute !== undefined
            ? { activeConnectionRoute: routeCheck.activeConnectionRoute }
            : {}),
          acpSelection: null,
          ...(options.getUsageLedger?.() !== undefined
            ? { usageLedger: options.getUsageLedger()! }
            : {}),
        });
        if (!btwOutcome.ok) {
          await sendRefusal(
            request.requestId,
            editorGeneration,
            'INTERNAL_ERROR',
            btwOutcome.message,
          );
          return;
        }
        await sendControlResult({ text: btwOutcome.text });
        return;
      }

      if (intent.action === 'history') {
        const limit = Math.min(Math.max(1, Number.parseInt(intent.value ?? '10', 10) || 10), 25);
        const coordSnap = options.coordinator.getSnapshot();
        const session = coordSnap.contract.sessions.find((s) => s.id === binding!.sessionId);
        const msgs = (session?.conversation.messages ?? []).slice(-limit);
        if (msgs.length === 0) {
          await sendControlResult({ text: 'No saved messages in this conversation yet.' });
          return;
        }
        const formatted = msgs
          .map((m, idx) => {
            const who = m.role === 'user' ? 'You' : 'JoyCode';
            const cleanBody = screenOutboundChannelText(m.body).slice(0, 600);
            return `${idx + 1}. [${who}]\n${cleanBody}`;
          })
          .join('\n\n');
        await sendControlResult({ text: formatted });
        return;
      }

      if (intent.action === 'rename') {
        const nextAlias = sanitizeAlias(intent.value ?? '');
        if (nextAlias.length === 0) {
          await sendRefusal(
            request.requestId,
            editorGeneration,
            'UNSAFE_INPUT',
            'Title cannot be empty.',
          );
          return;
        }
        const verifiedScope = options.coordinator.getVerifiedScope(binding.sessionId);
        if (verifiedScope === undefined) {
          await sendRefusal(
            request.requestId,
            editorGeneration,
            'PROJECT_MISMATCH',
            'Open project scope unavailable.',
          );
          return;
        }
        const sessionBefore = options.coordinator
          .getSnapshot()
          .contract.sessions.find((s) => s.id === binding!.sessionId);
        if (sessionBefore === undefined) {
          await sendRefusal(
            request.requestId,
            editorGeneration,
            'SESSION_MISSING',
            'Shared conversation not found.',
          );
          return;
        }
        const previousDesktopTitle: string | null = sessionBefore.title ?? null;
        const previousGrantAlias = binding.alias;
        const res = await options.coordinator.renameSession(
          verifiedScope,
          binding.sessionId,
          nextAlias,
          'desktop',
        );
        if (!res.ok) {
          await sendRefusal(
            request.requestId,
            editorGeneration,
            'DESKTOP_BUSY',
            res.message ?? 'Could not rename session.',
          );
          return;
        }
        const appliedRenameEventId = res.contract.events
          .filter((e) => e.sessionId === binding!.sessionId && e.kind === 'session.renamed')
          .at(-1)?.id;
        const rollbackToken = makeId('ren');
        pendingRenameRollbackByBindingId.set(binding.bindingId, {
          rollbackToken,
          bindingId: binding.bindingId,
          grantId: binding.grantId,
          sessionId: binding.sessionId,
          previousDesktopTitle,
          appliedDesktopTitle: nextAlias,
          appliedRenameEventId,
          previousGrantAlias,
        });
        binding = { ...binding, alias: nextAlias };
        grants = grants.map((g) =>
          g.grantId === binding!.grantId ? { ...g, alias: nextAlias } : g,
        );
        publish();
        await sendControlResult({
          text: `Renamed conversation to "${nextAlias}".`,
          updatedAlias: nextAlias,
          previousDesktopTitle,
          renameRollbackToken: rollbackToken,
        });
        return;
      }

      if (intent.action === 'rename-rollback') {
        const staged = pendingRenameRollbackByBindingId.get(binding.bindingId);
        if (
          staged === undefined ||
          staged.grantId !== binding.grantId ||
          staged.sessionId !== binding.sessionId ||
          typeof intent.rollbackToken !== 'string' ||
          intent.rollbackToken.length === 0 ||
          intent.rollbackToken !== staged.rollbackToken
        ) {
          await sendRefusal(
            request.requestId,
            editorGeneration,
            'STALE_GENERATION',
            'No active rename rollback matches this request.',
          );
          return;
        }
        pendingRenameRollbackByBindingId.delete(binding.bindingId);
        const restoreLocalGrantAlias = (): void => {
          if (binding !== undefined && binding.bindingId === staged.bindingId) {
            binding = { ...binding, alias: staged.previousGrantAlias };
          }
          grants = grants.map((g) =>
            g.grantId === staged.grantId ? { ...g, alias: staged.previousGrantAlias } : g,
          );
          publish();
        };

        const coordSnap = options.coordinator.getSnapshot();
        const sessionNow = coordSnap.contract.sessions.find((s) => s.id === staged.sessionId);
        if (sessionNow === undefined) {
          restoreLocalGrantAlias();
          await sendRefusal(
            request.requestId,
            editorGeneration,
            'SESSION_MISSING',
            'Shared conversation not found during title rollback.',
          );
          return;
        }
        const latestRenameEventId = coordSnap.contract.events
          .filter((e) => e.sessionId === staged.sessionId && e.kind === 'session.renamed')
          .at(-1)?.id;
        const expectedTitle = intent.expectedValue ?? staged.appliedDesktopTitle;
        const stillCurrent =
          sessionNow.title === expectedTitle &&
          sessionNow.title === staged.appliedDesktopTitle &&
          latestRenameEventId === staged.appliedRenameEventId;
        if (!stillCurrent) {
          // A newer desktop rename occurred — never overwrite it; only restore the Telegram grant alias cache.
          restoreLocalGrantAlias();
          await sendControlResult({
            text: 'Kept newer desktop conversation title.',
            rollbackStatus: 'skipped-newer-rename',
          });
          return;
        }

        const verifiedScope = options.coordinator.getVerifiedScope(staged.sessionId);
        if (verifiedScope === undefined) {
          restoreLocalGrantAlias();
          await sendRefusal(
            request.requestId,
            editorGeneration,
            'PROJECT_MISMATCH',
            'Open project scope unavailable during title rollback.',
          );
          return;
        }
        const rollbackRes =
          staged.previousDesktopTitle !== null
            ? await options.coordinator.renameSession(
                verifiedScope,
                staged.sessionId,
                staged.previousDesktopTitle,
                'desktop',
              )
            : await options.coordinator.restoreSessionTitle(
                verifiedScope,
                staged.sessionId,
                undefined,
                'desktop',
              );
        restoreLocalGrantAlias();
        if (!rollbackRes.ok) {
          await sendRefusal(
            request.requestId,
            editorGeneration,
            'DESKTOP_BUSY',
            rollbackRes.message ?? 'Could not revert desktop conversation title.',
          );
          return;
        }
        await sendControlResult({
          text: 'Reverted desktop conversation title.',
          rollbackStatus: 'reverted',
        });
        return;
      }

      if (intent.action === 'branch') {
        const coordSnap = options.coordinator.getSnapshot();
        const session = coordSnap.contract.sessions.find((s) => s.id === binding!.sessionId);
        const lastMsg = session?.conversation.messages[session.conversation.messages.length - 1];
        const verifiedScope = options.coordinator.getVerifiedScope(binding.sessionId);
        if (verifiedScope === undefined || lastMsg === undefined) {
          await sendControlResult({
            text: 'Need at least one saved message before branching this conversation.',
          });
          return;
        }
        selectingRemotely = true;
        let branchRes;
        try {
          branchRes = await options.coordinator.branchSession(verifiedScope, lastMsg.id, 'desktop');
          if (branchRes.ok) {
            const branchTitle = sanitizeAlias(intent.value ?? '');
            if (branchTitle.length > 0) {
              const branchScope = options.coordinator.getVerifiedScope(branchRes.activeSessionId);
              if (branchScope !== undefined) {
                await options.coordinator.renameSession(
                  branchScope,
                  branchRes.activeSessionId,
                  branchTitle,
                  'desktop',
                );
              }
            }
            // Keep the current Telegram binding cleanly attached to the original shared session!
            const origScope = options.coordinator.getVerifiedScope(binding.sessionId);
            if (origScope !== undefined) {
              await options.coordinator.select(origScope, binding.sessionId, 'remote');
            }
          }
        } finally {
          selectingRemotely = false;
        }
        if (!branchRes.ok) {
          await sendRefusal(
            request.requestId,
            editorGeneration,
            'DESKTOP_BUSY',
            branchRes.message ?? 'Could not branch session while busy.',
          );
          return;
        }
        await sendControlResult({
          text: `Created a new branched conversation on desktop from "${binding.alias}". Current Telegram session remains attached.`,
        });
        return;
      }

      if (intent.action === 'context') {
        const coordSnap = options.coordinator.getSnapshot();
        const session = coordSnap.contract.sessions.find((s) => s.id === binding!.sessionId);
        const msgs = session?.conversation.messages ?? [];
        const chars = msgs.reduce((sum, m) => sum + m.body.length, 0);
        const estTokens = Math.ceil(chars / 4);
        const compacted = compactedContextBySessionId.get(binding.sessionId);
        const editorSnap = options.getEditorSession().timelineProject;
        const activeComp = editorSnap.compositions[editorSnap.rootCompositionId];
        const clipCount = activeComp
          ? activeComp.tracks.reduce((sum: number, t) => sum + t.clips.length, 0)
          : 0;
        const markerCount = options.getEditorSession().visualProject.markers.length;
        const lines = [
          `• Saved messages: ${msgs.length} (~${estTokens} est. tokens)`,
          ...(compacted
            ? [
                `• Compacted projection: ${compacted.beforeMessages} -> ${compacted.afterMessages} msgs (~${compacted.beforeTokens} -> ~${compacted.afterTokens} est. tokens)`,
              ]
            : ['• Compaction: none yet']),
          `• Active timeline: ${clipCount} clip(s), ${markerCount} marker(s)`,
          `• Desktop draft preserved: ${coordSnap.activeDraft.trim().length > 0 ? 'yes' : 'empty'}`,
        ];
        await sendControlResult({ text: lines.join('\n') });
        return;
      }

      if (intent.action === 'usage') {
        if (isDesktopTelegramApprovedAcpRoute(binding.approvedRoute)) {
          await sendControlResult({
            text: `• Engine: ${binding.approvedRoute.modelLabel}\n• Token / cost accounting: unknown (reported as unknown for local ACP CLI harness)`,
          });
          return;
        }
        const ledger = options.getUsageLedger?.();
        const activeRunId = binding.activeRun?.runId;
        const summary = activeRunId ? ledger?.getRunSummary(activeRunId) : undefined;
        if (summary !== undefined) {
          const costStr =
            summary.estimatedCostUsd === null
              ? 'unknown'
              : `$${summary.estimatedCostUsd.toFixed(4)}`;
          await sendControlResult({
            text: `• Engine: ${binding.approvedRoute.modelLabel}\n• Billable jobs: ${summary.billableJobs}\n• Attempts: ${summary.totalAttempts}\n• Est. cost: ${costStr}`,
          });
          return;
        }
        await sendControlResult({
          text: `• Engine: ${binding.approvedRoute.modelLabel}\n• Token / cost accounting: unknown (no provider usage ledger active)`,
        });
        return;
      }

      if (intent.action === 'undo-preview') {
        const editorSession = options.getEditorSession();
        const entries = editorSession.historyEntries;
        const currentEntry = entries.find((e) => e.direction === 'current');
        const liveBundle = readCompleteEditorSessionBundle(editorSession);
        if (!editorSession.canUndo || currentEntry === undefined || liveBundle === undefined) {
          pendingTimelineUndoByBindingId.delete(binding.bindingId);
          await sendControlResult({
            text: 'No code checkpoint or timeline edit is available to undo.',
            undoAvailable: false,
          });
          return;
        }
        const label = currentEntry.label || 'Latest timeline edit';
        const undoToken = makeId('undo');
        const nativeRevision = options.getNativeApproval?.()?.observedRevision;
        pendingTimelineUndoByBindingId.set(binding.bindingId, {
          undoToken,
          bindingId: binding.bindingId,
          grantId: binding.grantId,
          editorGeneration,
          grantGeneration,
          entryId: currentEntry.id,
          sequence: currentEntry.sequence,
          label,
          browserRevision: editorSession.projectRevisionId,
          nativeRevision,
          beforeBundleJson: canonicalJson(liveBundle),
        });
        await sendControlResult({
          text: `Undo would revert timeline step #${currentEntry.sequence}: "${label}".\nTap Confirm Undo to apply on desktop.`,
          undoAvailable: true,
          undoSummary: label,
          undoToken,
        });
        return;
      }

      if (intent.action === 'undo-apply') {
        const staged = pendingTimelineUndoByBindingId.get(binding.bindingId);
        // Consume preview immediately so each confirmation is strictly single-use.
        pendingTimelineUndoByBindingId.delete(binding.bindingId);
        if (staged === undefined) {
          await sendRefusal(
            request.requestId,
            editorGeneration,
            'STALE_GENERATION',
            'No active timeline undo preview exists. Run /undo again for a fresh preview.',
          );
          return;
        }
        const providedToken = intent.value?.trim();
        if (
          providedToken !== undefined &&
          providedToken.length > 0 &&
          providedToken !== staged.undoToken
        ) {
          await sendRefusal(
            request.requestId,
            editorGeneration,
            'STALE_GENERATION',
            'That undo confirmation is stale. No changes were reverted; run /undo again for a fresh preview.',
          );
          return;
        }
        const editorSession = options.getEditorSession();
        const liveEntry = editorSession.historyEntries.find((e) => e.direction === 'current');
        const liveBundle = readCompleteEditorSessionBundle(editorSession);
        const liveNativeRevision = options.getNativeApproval?.()?.observedRevision;
        const headMatches =
          staged.grantId === binding.grantId &&
          staged.editorGeneration === editorGeneration &&
          staged.grantGeneration === grantGeneration &&
          editorSession.canUndo &&
          liveEntry !== undefined &&
          liveEntry.id === staged.entryId &&
          liveEntry.sequence === staged.sequence &&
          liveEntry.label === staged.label &&
          editorSession.projectRevisionId === staged.browserRevision &&
          liveNativeRevision === staged.nativeRevision &&
          liveBundle !== undefined &&
          canonicalJson(liveBundle) === staged.beforeBundleJson;
        if (!headMatches) {
          await sendRefusal(
            request.requestId,
            editorGeneration,
            'STALE_GENERATION',
            'The desktop timeline changed after this undo preview was created. No changes were reverted; run /undo again for a fresh preview.',
          );
          return;
        }
        let undoOutcome:
          | void
          | boolean
          | { readonly ok: boolean; readonly savedRevision?: string; readonly error?: string } =
          undefined;
        try {
          if (options.onUndoTimeline !== undefined) {
            undoOutcome = await options.onUndoTimeline();
          } else {
            editorSession.undo();
          }
        } catch (err) {
          await sendRefusal(
            request.requestId,
            editorGeneration,
            'INTERNAL_ERROR',
            err instanceof Error
              ? `Could not undo timeline edit: ${err.message}`
              : 'Could not undo timeline edit on desktop.',
          );
          return;
        }
        if (
          undoOutcome === false ||
          (typeof undoOutcome === 'object' && undoOutcome !== null && undoOutcome.ok === false)
        ) {
          const errMsg =
            typeof undoOutcome === 'object' &&
            undoOutcome !== null &&
            typeof undoOutcome.error === 'string' &&
            undoOutcome.error.trim().length > 0
              ? undoOutcome.error.trim()
              : 'Could not save the timeline undo on desktop. Check the project on desktop.';
          await sendRefusal(request.requestId, editorGeneration, 'INTERNAL_ERROR', errMsg);
          return;
        }
        const afterEntry = editorSession.historyEntries.find((e) => e.direction === 'current');
        const afterBundle = readCompleteEditorSessionBundle(editorSession);
        const unchanged =
          editorSession.projectRevisionId === staged.browserRevision &&
          afterEntry?.id === staged.entryId &&
          afterBundle !== undefined &&
          canonicalJson(afterBundle) === staged.beforeBundleJson;
        if (unchanged) {
          await sendRefusal(
            request.requestId,
            editorGeneration,
            'INTERNAL_ERROR',
            'Undo made no change to the desktop timeline.',
          );
          return;
        }
        await sendControlResult({
          text: `Undid timeline edit: "${staged.label}".`,
        });
        return;
      }

      await sendRefusal(
        request.requestId,
        editorGeneration,
        'INTERNAL_ERROR',
        'Unsupported control action.',
      );
      return;
    }

    // 6. PROMPT: two-phase async turn (plan-only replies OR edit-planning with trusted JOY staging).
    if (intent.kind === 'prompt') {
      if (binding === undefined) {
        await sendRefusal(
          request.requestId,
          editorGeneration,
          'NO_ACTIVE_BINDING',
          'Choose a shared conversation with /sessions before sending a message.',
        );
        return;
      }
      if (binding.bindingId !== intent.bindingId) {
        await sendRefusal(
          request.requestId,
          editorGeneration,
          'BINDING_MISMATCH',
          'Your active conversation changed. Choose a shared conversation again.',
        );
        return;
      }
      if (binding.activeRun !== undefined || activeRemoteAbort !== undefined) {
        await sendRefusal(
          request.requestId,
          editorGeneration,
          'REMOTE_BUSY',
          'Wait for your current Telegram reply to finish or send /stop.',
        );
        return;
      }
      const activeGrant = activeProjectGrants().find(
        (candidate) =>
          candidate.grantId === binding!.grantId &&
          candidate.sessionId === binding!.sessionId &&
          candidate.catalogProjectId === project.catalogProjectId &&
          candidate.timelineProjectId === project.timelineProjectId,
      );
      if (activeGrant === undefined) {
        await sendRefusal(
          request.requestId,
          editorGeneration,
          'GRANT_REVOKED',
          'Sharing for this conversation was revoked on desktop.',
        );
        clearBinding(true, 'Telegram grant revoked before prompt.');
        return;
      }

      const scope = options.coordinator.getVerifiedScope(binding.sessionId);
      if (scope === undefined) {
        await sendRefusal(
          request.requestId,
          editorGeneration,
          'PROJECT_MISMATCH',
          'The open project changed. Choose a shared conversation again.',
        );
        clearBinding(true, 'Project scope unavailable.');
        return;
      }

      const settings = options.getSettings();
      const routeCheck = validateLiveApprovedRoute(binding.approvedRoute);
      if (!routeCheck.ok) {
        await sendRefusal(request.requestId, editorGeneration, routeCheck.code, routeCheck.message);
        if (routeCheck.code === 'MODEL_UNAVAILABLE') {
          clearBinding(true, 'Approved desktop model route changed before prompt.');
        }
        return;
      }

      const capturedBinding = binding;
      const capturedEditorGen = editorGeneration;
      const capturedGrantGen = grantGeneration;
      const persistenceIds = createJoyCodeTurnPersistenceIds();
      const abortController = new AbortController();
      activeRemoteAbort = abortController;

      let approvedRoute: ApprovedConversationRoute;
      let acpBroker: RemoteAcpTurnBroker | undefined;
      let acpAuthorization: RemoteAcpTurnAuthorization | undefined;
      let engineClient: JoyAgentEngineClient | undefined;
      let activeConnectionRoute: ActiveConversationConnectionRoute | undefined;

      if (routeCheck.routeKind === 'acp') {
        const pinnedAcp = routeCheck.acpRoute;
        const acpConvRoute: ApprovedAcpConversationRoute = {
          engineKind: 'acp',
          acpAgentId: pinnedAcp.acpAgentId,
          adapterKind: pinnedAcp.adapterKind,
          modelId: pinnedAcp.modelId,
          modelLabel: pinnedAcp.modelLabel,
          ...(pinnedAcp.effort === undefined ? {} : { effort: pinnedAcp.effort }),
          configGeneration: pinnedAcp.configGeneration,
          ...(pinnedAcp.bindingRefId === undefined ? {} : { bindingRefId: pinnedAcp.bindingRefId }),
          ...(pinnedAcp.bindingRevision === undefined
            ? {}
            : { bindingRevision: pinnedAcp.bindingRevision }),
          continuationMode: pinnedAcp.continuationMode,
          policy: pinnedAcp.policy,
          ...(pinnedAcp.allowAutoSafeAdditions === true ? { allowAutoSafeAdditions: true } : {}),
        };
        approvedRoute = acpConvRoute;
        acpBroker = routeCheck.acpBroker;
        acpAuthorization = {
          requestId: request.requestId,
          editorGeneration: capturedEditorGen,
          grantGeneration: capturedGrantGen,
          grantId: capturedBinding.grantId,
          bindingId: capturedBinding.bindingId,
          catalogProjectId: capturedBinding.catalogProjectId,
          timelineProjectId: capturedBinding.timelineProjectId,
          conversationId: capturedBinding.sessionId,
        };
      } else {
        engineClient = routeCheck.engineClient;
        activeConnectionRoute = routeCheck.activeConnectionRoute;
        const pinnedProvider = capturedBinding.approvedRoute;
        if (!isDesktopTelegramApprovedProviderRoute(pinnedProvider)) {
          activeRemoteAbort = undefined;
          await sendRefusal(
            request.requestId,
            editorGeneration,
            'MODEL_UNAVAILABLE',
            'The approved desktop model route is unavailable or changed. Reconfirm on desktop.',
          );
          return;
        }
        approvedRoute = {
          engineKind: 'provider',
          provider: pinnedProvider.provider,
          profileId: pinnedProvider.profileId,
          modelId: pinnedProvider.modelId,
          connectionId: pinnedProvider.connectionId,
          ...(activeConnectionRoute?.baseUrl === undefined
            ? {}
            : { baseUrl: activeConnectionRoute.baseUrl }),
          ...(activeConnectionRoute?.category === undefined
            ? {}
            : { category: activeConnectionRoute.category }),
          ...(activeConnectionRoute?.routeKind === undefined
            ? {}
            : { routeKind: activeConnectionRoute.routeKind }),
        };
      }

      const isAuthorityStillValid = (): boolean =>
        !disposed &&
        registered &&
        editorGeneration === capturedEditorGen &&
        grantGeneration === capturedGrantGen &&
        binding !== undefined &&
        binding.bindingId === capturedBinding.bindingId &&
        activeProjectGrants().some(
          (candidate) =>
            candidate.grantId === capturedBinding.grantId &&
            candidate.sessionId === capturedBinding.sessionId,
        );

      const verifyBeforeDispatch = ():
        | { readonly ok: true }
        | { readonly ok: false; readonly code: string; readonly message: string } => {
        if (!isAuthorityStillValid()) {
          return {
            ok: false,
            code: 'ROUTE_NOT_APPROVED',
            message: 'Sharing or binding authority changed before model dispatch.',
          };
        }
        const liveCheck = validateLiveApprovedRoute(capturedBinding.approvedRoute);
        if (!liveCheck.ok) {
          return {
            ok: false,
            code: liveCheck.code === 'LOCAL_ONLY_POLICY' ? 'LOCAL_ONLY_POLICY' : 'MODEL_MISMATCH',
            message: liveCheck.message,
          };
        }
        return { ok: true };
      };

      const isTimelineEditingShare =
        (capturedBinding.approvedRoute.policy ?? 'timeline-editing') === 'timeline-editing';
      let compositionSnapshot: ReturnType<typeof editExecutor.buildSnapshot> | undefined;
      if (isTimelineEditingShare) {
        try {
          compositionSnapshot = editExecutor.buildSnapshot(options.getEditorSession());
        } catch (err) {
          console.error('[joy-telegram] buildSnapshot failed before remote turn:', err);
          activeRemoteAbort = undefined;
          await sendRefusal(
            request.requestId,
            capturedEditorGen,
            'NO_OPEN_PROJECT',
            'No active composition is open on desktop for timeline editing.',
          );
          return;
        }
      }
      let stagedProposalPayload: StagedTelegramProposalPayload | undefined;

      const compactedSummary = compactedContextBySessionId.get(capturedBinding.sessionId);
      const effectivePromptForTurn =
        compactedSummary !== undefined &&
        (!isDesktopTelegramApprovedAcpRoute(capturedBinding.approvedRoute) ||
          capturedBinding.approvedRoute.continuationMode === 'history')
          ? `[Compacted prior context]\n${compactedSummary.summaryText}\n\n[Current message]\n${intent.text}`
          : intent.text;

      let outcome;
      try {
        outcome = await options.coordinator.runRemoteTextTurn({
          scope,
          requestId: request.requestId,
          prompt: effectivePromptForTurn,
          editorSession: options.getEditorSession(),
          engineClient,
          settings,
          approvedRoute,
          ...(activeConnectionRoute === undefined ? {} : { activeConnectionRoute }),
          getActiveConnectionRoute: () => options.getActiveConnectionRoute?.(),
          verifyBeforeDispatch,
          getAcpSelection: () => options.getAcpSelection?.() ?? null,
          ...(acpBroker === undefined ? {} : { acpBroker }),
          ...(acpAuthorization === undefined ? {} : { acpAuthorization }),
          usageLedger: options.getUsageLedger?.(),
          runController: options.getRunController?.(),
          budgetPolicy: options.getBudgetPolicy?.(),
          signal: abortController.signal,
          persistenceIds,
          ...(compositionSnapshot !== undefined
            ? {
                compositionSnapshotJson: compositionSnapshot.publicJson,
                resolveEditTurnOutput: async ({
                  rawText,
                  runId,
                  userMessageId,
                  terminalMessageId,
                  terminalOperationId,
                }) => {
                  const stagedRes = await editExecutor.stageFromModelOutput({
                    proposalId: makeId('prop'),
                    bindingId: capturedBinding.bindingId,
                    grantId: capturedBinding.grantId,
                    runId,
                    sessionAlias:
                      screenOutboundChannelText(capturedBinding.alias) ===
                      SAFE_DESKTOP_FALLBACK_REPLY
                        ? 'Shared conversation'
                        : capturedBinding.alias,
                    userMessageId,
                    terminalMessageId,
                    terminalOperationId,
                    rawModelText: rawText,
                    snapshot: compositionSnapshot!,
                    editorSession: options.getEditorSession(),
                    settings: options.getSettings(),
                    ...(options.getNativeApproval?.() !== undefined
                      ? { nativeApproval: options.getNativeApproval()! }
                      : {}),
                    ...(options.isEditorDirty !== undefined
                      ? { isEditorDirty: options.isEditorDirty }
                      : {}),
                    ...(options.isExportActive !== undefined
                      ? { isExportActive: options.isExportActive }
                      : {}),
                    isAuthorityValid: isAuthorityStillValid,
                  });
                  if (stagedRes.kind === 'proposal-staged') {
                    stagedProposalPayload = stagedRes.staged;
                    return {
                      kind: 'proposal-staged' as const,
                      proposalId: stagedRes.staged.proposalId,
                    };
                  }
                  return stagedRes;
                },
              }
            : {}),
          onStage: (stageInfo) => {
            if (stageInfo.stage === 'reply-saved') {
              // Always report Stage 2 durability to main (if the editor frame is still registered)
              // even if Telegram sharing was detached/revoked mid-turn, so main's journal records
              // the exact saved terminal message & outcome kind without delivering to a revoked chat.
              if (!disposed && registered && editorGeneration === capturedEditorGen) {
                void transport.sendOutcome({
                  version: DESKTOP_TELEGRAM_CONTRACT_VERSION,
                  requestId: request.requestId,
                  editorGeneration: capturedEditorGen,
                  kind: 'prompt-accepted',
                  bindingId: capturedBinding.bindingId,
                  runId: stageInfo.runId,
                  epoch: stageInfo.epoch,
                  userMessageId: stageInfo.userMessageId,
                  assistantMessageId:
                    stageInfo.terminalMessageId ?? persistenceIds.terminalMessageId,
                  stage: 'reply-saved',
                  ...(stageInfo.savedOutcomeKind !== undefined
                    ? { savedOutcomeKind: stageInfo.savedOutcomeKind }
                    : {}),
                  ...(stageInfo.terminalOperationId !== undefined
                    ? { terminalOperationId: stageInfo.terminalOperationId }
                    : {}),
                });
              }
              return;
            }
            if (stageInfo.stage !== 'user-saved' && stageInfo.stage !== 'dispatch-started') return;
            if (!isAuthorityStillValid()) {
              abortController.abort('Authority revoked during turn startup.');
              return;
            }
            if (binding !== undefined && binding.bindingId === capturedBinding.bindingId) {
              binding = {
                ...binding,
                activeRun: {
                  requestId: request.requestId,
                  runId: stageInfo.runId,
                  epoch: stageInfo.epoch,
                },
              };
              publish();
            }
            void transport.sendOutcome({
              version: DESKTOP_TELEGRAM_CONTRACT_VERSION,
              requestId: request.requestId,
              editorGeneration: capturedEditorGen,
              kind: 'prompt-accepted',
              bindingId: capturedBinding.bindingId,
              runId: stageInfo.runId,
              epoch: stageInfo.epoch,
              userMessageId: stageInfo.userMessageId,
              assistantMessageId: stageInfo.terminalMessageId ?? persistenceIds.terminalMessageId,
              stage: stageInfo.stage,
            });
          },
        });
      } finally {
        if (activeRemoteAbort === abortController) {
          activeRemoteAbort = undefined;
        }
        const postTurnBinding: JoyCodeTelegramLiveBinding | undefined = binding;
        if (
          postTurnBinding !== undefined &&
          postTurnBinding.bindingId === capturedBinding.bindingId &&
          postTurnBinding.activeRun?.requestId === request.requestId
        ) {
          const { activeRun: _done, ...rest } = postTurnBinding;
          binding = rest;
          publish();
        }
      }

      // Recheck authority BEFORE sending any reply outcome!
      if (!isAuthorityStillValid()) {
        // Saved user/terminal rows stay preserved locally; suppress delivery on revocation.
        if (!disposed && registered && editorGeneration === capturedEditorGen) {
          await sendRefusal(
            request.requestId,
            capturedEditorGen,
            'GRANT_REVOKED',
            'Access changed during this turn. View the saved conversation on desktop.',
          );
        }
        return;
      }

      if (outcome.ok) {
        // P2-1: When a history-mode ACP turn completes with a newly bound verified upstream
        // session (or an exact turn advances bindingRevision), update the live binding and
        // local grant mirror in place WITHOUT detaching so the next phone turn uses exact mode.
        const promotedMode = outcome.acpContinuationMode ?? outcome.turnOutcome.acpContinuationMode;
        const promotedRefId = outcome.acpBindingRefId ?? outcome.turnOutcome.acpBindingRefId;
        const promotedRev = outcome.acpBindingRevision ?? outcome.turnOutcome.acpBindingRevision;
        if (
          isDesktopTelegramApprovedAcpRoute(capturedBinding.approvedRoute) &&
          promotedMode === 'exact' &&
          typeof promotedRefId === 'string' &&
          promotedRefId.trim().length > 0 &&
          typeof promotedRev === 'number' &&
          Number.isSafeInteger(promotedRev) &&
          promotedRev >= 1
        ) {
          const promotedRoute: DesktopTelegramApprovedAcpRoute = {
            ...capturedBinding.approvedRoute,
            continuationMode: 'exact',
            bindingRefId: promotedRefId,
            bindingRevision: promotedRev,
          };
          if (binding !== undefined && binding.bindingId === capturedBinding.bindingId) {
            binding = {
              ...binding,
              approvedRoute: promotedRoute,
            };
          }
          grants = grants.map((grant) =>
            grant.grantId === capturedBinding.grantId
              ? { ...grant, approvedRoute: promotedRoute }
              : grant,
          );
          publish();
        }
        if (outcome.kind === 'edit-proposed' && stagedProposalPayload !== undefined) {
          await transport.sendOutcome({
            version: DESKTOP_TELEGRAM_CONTRACT_VERSION,
            requestId: request.requestId,
            editorGeneration: capturedEditorGen,
            kind: 'edit-proposed',
            bindingId: stagedProposalPayload.bindingId,
            runId: stagedProposalPayload.runId,
            proposalId: stagedProposalPayload.proposalId,
            compositionId: stagedProposalPayload.compositionId,
            baseBrowserRevision: stagedProposalPayload.baseBrowserRevision,
            baseNativeRevision: stagedProposalPayload.baseNativeRevision,
            planDigest: stagedProposalPayload.planDigest,
            riskLevel: stagedProposalPayload.riskLevel,
            destructive: stagedProposalPayload.destructive,
            summary: stagedProposalPayload.summary,
            details: stagedProposalPayload.details,
            approveLabel: stagedProposalPayload.approveLabel,
            expiresAtMs: stagedProposalPayload.expiresAtMs,
            userMessageId: stagedProposalPayload.userMessageId,
          });
          return;
        }
        if (outcome.kind === 'edit-proposed') {
          await sendRefusal(
            request.requestId,
            capturedEditorGen,
            'INTERNAL_ERROR',
            'Staged edit proposal payload was missing.',
          );
          return;
        }
        const screenedText = screenOutboundChannelText(outcome.text);
        await transport.sendOutcome({
          version: DESKTOP_TELEGRAM_CONTRACT_VERSION,
          requestId: request.requestId,
          editorGeneration: capturedEditorGen,
          kind: 'prompt-completed',
          bindingId: capturedBinding.bindingId,
          runId: outcome.runId,
          messageId: outcome.terminalMessageId,
          text: screenedText,
          kindDetail: outcome.kind,
        });
        return;
      }

      const mapped = mapCoordinatorDenialToRefusal(outcome.reason, outcome.code);
      let trustedHostSummary: string | undefined;
      if (
        outcome.reason === 'turn-failed' &&
        mapped.code === 'INTERNAL_ERROR' &&
        typeof outcome.hostSummary === 'string'
      ) {
        const firstLine = (outcome.hostSummary.trim().split(/\r?\n/)[0] ?? '').trim();
        const screened = screenOutboundChannelText(firstLine);
        let hasControlChar = false;
        for (let i = 0; i < screened.length; i += 1) {
          const chCode = screened.charCodeAt(i);
          if (chCode <= 0x1f || chCode === 0x7f) {
            hasControlChar = true;
            break;
          }
        }
        const safeShape =
          firstLine.length > 0 &&
          firstLine.length <= 400 &&
          screened.length > 0 &&
          screened.length <= 400 &&
          !hasControlChar &&
          screened !== SAFE_DESKTOP_FALLBACK_REPLY &&
          /^(?:Partial edit: |Modified |Updated |No workspace files were modified|Unverified: |Verification failed|Verification passed with skips|Targeted verification passed|Verified \(full\))/.test(
            screened,
          ) &&
          !/\bat\s+\S+\s*\(/.test(screened) &&
          !/\b\d{5,15}(?::|%3a)[A-Za-z0-9_-]{20,128}\b/i.test(screened) &&
          !/\bapi\.telegram\.org\b/i.test(screened) &&
          !/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/.test(screened) &&
          !/<(?:thinking|system|tool_call|tool_result|internal_prompt|hidden_instruction)\b/i.test(
            screened,
          ) &&
          !/(?:^|[\s"'`(])[A-Za-z]:[\\/][^\s"'`<>|]+|(?:^|[\s"'`(])(?:\/Users\/|\/home\/|\/var\/|\/etc\/|\/tmp\/|\/private\/|\/root\/|\/opt\/|file:\/\/|\\\\)/i.test(
            screened,
          );
        if (safeShape) {
          trustedHostSummary = screened;
        }
      }
      await sendRefusal(
        request.requestId,
        capturedEditorGen,
        mapped.code,
        mapped.message,
        trustedHostSummary,
      );
      if (
        mapped.code === 'MODEL_UNAVAILABLE' &&
        binding !== undefined &&
        binding.bindingId === capturedBinding.bindingId
      ) {
        clearBinding(true, 'Approved desktop model route changed during turn.');
      }
    }
  }

  function stopActiveRemoteTurn(): boolean {
    return abortActiveRemoteRun('Stopped on desktop.');
  }

  let unsubscribeCoordinator = (): void => {};
  let unsubscribeStatus = (): void => {};
  let unsubscribeRequests = (): void => {};
  let unsubscribeAcpSelection = (): void => {};

  function runInitialStatusCheck(): void {
    if (disposed || !available) return;
    // Pure local IPC status check (zero network calls; stays dormant if disabled).
    void transport.getStatus().then((initial) => {
      if (disposed || initial === null) return;
      status = initial;
      currentPairingId = initial.pairing.confirmed ? initial.pairing.pairingId : undefined;
      grantGeneration = Math.max(grantGeneration, initial.grantGeneration);
      publish();
      if (initial.enabled && initial.pairing.confirmed) {
        void ensureRegisteredIfActive();
      }
    });
  }

  function start(): void {
    if (disposed || started || options.coordinator.getSnapshot().disposed) return;
    started = true;

    // Watch coordinator snapshots: detach on local session switch, archive, delete, or disposal.
    unsubscribeCoordinator = options.coordinator.subscribe(() => {
      if (disposed) return;
      const coordSnap = options.coordinator.getSnapshot();
      if (coordSnap.disposed) {
        dispose();
        return;
      }
      if (!registered && available && status?.enabled === true && status.pairing.confirmed) {
        void ensureRegisteredIfActive();
      }
      if (binding !== undefined && !selectingRemotely) {
        const boundSession = coordSnap.contract.sessions.find((s) => s.id === binding!.sessionId);
        const localSwitched = coordSnap.activeSessionId !== binding.sessionId;
        const archivedOrRemoved =
          boundSession === undefined || boundSession.archivedAt !== undefined;
        if (localSwitched || archivedOrRemoved) {
          clearBinding(true, 'Desktop switched or archived the bound conversation.');
        }
      }
    });

    if (available) {
      unsubscribeStatus = transport.subscribeStatus((nextStatus) => {
        if (disposed) return;
        const prevGrantGen = grantGeneration;
        const prevPairingId = currentPairingId;
        statusSeq += 1;
        status = nextStatus;
        currentPairingId = nextStatus.pairing.confirmed ? nextStatus.pairing.pairingId : undefined;
        grantGeneration = Math.max(grantGeneration, nextStatus.grantGeneration);
        const pairingIdentityChanged = prevPairingId !== currentPairingId;

        if (
          !nextStatus.enabled ||
          !nextStatus.pairing.confirmed ||
          nextStatus.localOnly ||
          pairingIdentityChanged ||
          nextStatus.grantGeneration > prevGrantGen
        ) {
          if (
            !nextStatus.enabled ||
            !nextStatus.pairing.confirmed ||
            nextStatus.localOnly ||
            pairingIdentityChanged
          ) {
            clearBinding(false, 'Telegram gateway paused, revoked, or pairing changed.');
            if (!nextStatus.enabled || !nextStatus.pairing.confirmed || pairingIdentityChanged) {
              grants = [];
              if (!nextStatus.enabled || !nextStatus.pairing.confirmed) {
                registered = false;
                editorGeneration = 0;
              }
            }
          }
          if (nextStatus.enabled && nextStatus.pairing.confirmed) {
            void refreshGrants();
          }
        }

        if (nextStatus.enabled && nextStatus.pairing.confirmed && !registered) {
          void ensureRegisteredIfActive();
        }
        publish();
      });

      unsubscribeRequests = transport.subscribeRequests((request) => {
        void handleIncomingRequest(request);
      });

      if (options.subscribeAcpSelection !== undefined) {
        unsubscribeAcpSelection = options.subscribeAcpSelection(() => {
          if (disposed || binding === undefined || applyingRemoteControl) return;
          const liveSelection = options.getAcpSelection?.() ?? null;
          if (isDesktopTelegramApprovedAcpRoute(binding.approvedRoute)) {
            const check = validateLiveAcpRouteSelection(binding.approvedRoute, liveSelection);
            if (!check.ok) {
              clearBinding(true, 'Desktop ACP agent or model changed.');
            }
          } else if (liveSelection !== null) {
            clearBinding(true, 'Desktop switched to a local ACP coding harness.');
          }
        });
      }

      if (options.autoStart === false) {
        // Defer initial IPC lookup by one microtask so React StrictMode's synchronous
        // setup -> cleanup cycle disposes the probe instance without duplicate registrations.
        void Promise.resolve().then(() => {
          runInitialStatusCheck();
        });
      } else {
        runInitialStatusCheck();
      }
    }
  }

  if (options.autoStart !== false) {
    start();
  }

  function dispose(): void {
    if (disposed) return;
    disposed = true;
    abortActiveRemoteRun('Project closed or editor disposed.');
    editExecutor.clearAll();
    pendingTimelineUndoByBindingId.clear();
    pendingRenameRollbackByBindingId.clear();
    binding = undefined;
    unsubscribeCoordinator();
    unsubscribeStatus();
    unsubscribeRequests();
    unsubscribeAcpSelection();
    unsubscribeCoordinator = () => {};
    unsubscribeStatus = () => {};
    unsubscribeRequests = () => {};
    unsubscribeAcpSelection = () => {};
    const wasRegistered = registered;
    registered = false;
    editorGeneration = 0;
    grants = [];
    publish();
    if (wasRegistered && available) {
      void transport.unregisterEditor();
    }
  }

  return {
    getSnapshot: () => snapshot,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    syncLocalOnlyPolicy: async (localOnly) => {
      if (!available || disposed) return;
      const seqBefore = statusSeq;
      const next = await transport.setLocalOnly(localOnly);
      if (disposed) return;
      if (next !== null && statusSeq === seqBefore) {
        statusSeq += 1;
        status = next;
        if (localOnly) {
          clearBinding(false, 'Local-only privacy mode enabled.');
        }
        publish();
      } else if (localOnly) {
        clearBinding(false, 'Local-only privacy mode enabled.');
        publish();
      }
    },
    refreshGrants,
    inspectAcpBinding: async (input) => {
      if (!available || disposed || transport.inspectAcpBinding === undefined) return null;
      const project = currentVerifiedNativeProject();
      if (project === undefined) return null;
      const coordSnap = options.coordinator.getSnapshot();
      const target = coordSnap.contract.sessions.find((s) => s.id === input.sessionId);
      if (target === undefined || target.archivedAt !== undefined) return null;
      return transport.inspectAcpBinding({
        catalogProjectId: project.catalogProjectId,
        timelineProjectId: project.timelineProjectId,
        sessionId: input.sessionId,
        conversationId: input.conversationId ?? input.sessionId,
        agentId: input.agentId,
        ...(input.modelId === undefined ? {} : { modelId: input.modelId }),
        ...(input.effort === undefined ? {} : { effort: input.effort }),
      });
    },
    shareSession: async (input) => {
      if (!available || disposed) return null;
      const project = currentVerifiedNativeProject();
      if (project === undefined) return null;
      const coordSnap = options.coordinator.getSnapshot();
      const target = coordSnap.contract.sessions.find((s) => s.id === input.sessionId);
      if (target === undefined || target.archivedAt !== undefined) return null;
      const safeAlias = sanitizeAlias(input.alias);
      if (safeAlias.length === 0) return null;

      let candidateRoute: DesktopTelegramApprovedRoute;
      if (isDesktopTelegramApprovedAcpRoute(input.approvedRoute)) {
        candidateRoute = input.approvedRoute;
      } else if (isDesktopTelegramApprovedProviderRoute(input.approvedRoute)) {
        const engineClient = options.getEngineClient();
        const liveProfileId = readLiveEngineProfileId(engineClient);
        const requestedProfileId = input.approvedRoute.profileId?.trim();
        const boundProfileId =
          requestedProfileId !== undefined && requestedProfileId.length > 0
            ? requestedProfileId
            : liveProfileId !== undefined &&
                liveProfileId === input.approvedRoute.connectionId.trim()
              ? liveProfileId
              : undefined;
        if (boundProfileId === undefined) return null;
        candidateRoute = {
          ...input.approvedRoute,
          profileId: boundProfileId,
        };
      } else {
        return null;
      }

      const verifiedRoute = validateLiveApprovedRoute(candidateRoute);
      if (!verifiedRoute.ok) return null;

      const grant = await transport.shareSession({
        grantId: makeId('grant'),
        catalogProjectId: project.catalogProjectId,
        timelineProjectId: project.timelineProjectId,
        sessionId: input.sessionId,
        alias: safeAlias,
        approvedRoute: candidateRoute,
      });
      if (grant !== null && !disposed) {
        await ensureRegisteredIfActive();
        await refreshGrants();
      }
      return grant;
    },
    revokeGrant: async (grantId) => {
      if (!available || disposed) return false;
      const res = await transport.revokeGrant(grantId);
      if (res === null || disposed) return false;
      status = res.status;
      grantGeneration = Math.max(grantGeneration, res.status.grantGeneration);
      if (binding?.grantId === grantId) {
        clearBinding(false, 'Session share revoked.');
      }
      await refreshGrants();
      return res.revoked;
    },
    stopActiveRemoteTurn,
    decideEditProposal: async (input) => {
      if (!available || disposed || transport.decideEditProposal === undefined) return null;
      return transport.decideEditProposal(input);
    },
    handleIncomingRequest,
    start,
    dispose,
  };
}
