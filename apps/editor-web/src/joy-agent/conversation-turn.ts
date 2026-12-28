import {
  CONNECTIONS_HUB_STORAGE_KEY,
  findRegistryRegion,
  loadConnectionsHubSnapshot,
  type ConnectionCategory,
  type ConnectionRouteKind,
  type ConnectionsHubStorage,
} from '@joy-media/provider-sdk';
import type {
  AcpAgentId,
  JoyAgentBudgetPolicyInput,
  JoyAgentPublicUsage,
} from '@joy-media/joy-agent-engine';
import type { JoyCodeProjectSession } from '@joy-media/project-persistence';
import {
  toJoyAgentPermissionPolicy,
  type AgentPolicyPreferences,
} from '../agent-policy-settings.js';
import {
  DESKTOP_TELEGRAM_CONTRACT_VERSION,
  type DesktopAcpAdapterKind,
  type DesktopAcpContinuationMode,
  type DesktopTelegramRemoteAcpCancelRequest,
  type DesktopTelegramRemoteAcpCancelResult,
  type DesktopTelegramRemoteAcpExecuteRequest,
  type DesktopTelegramRemoteAcpExecuteResult,
} from '../desktop-client.js';
import type { EditorSession } from '../editor-session.js';
import type { ProjectWriterStorage } from '../project-writer.js';
import { acpSelectionStore } from './acp-selection-store.js';
import { buildJoyAgentContextInput } from './context-input.js';
import { createJoyAgentContextSnapshot } from './context-snapshot.js';
import type { JoyAgentCancelAcknowledgement, JoyAgentEngineClient } from './engine-client.js';
import type { ByokSessionStatus, JoyAgentErrorCode } from './protocol.js';
import {
  buildJoyCodeResumeContext,
  containsCredentialLikeSecret,
  type JoyCodeResumeContextResult,
} from './resume-context.js';
import type { JoyAgentRunController } from './run-controller.js';
import { isTerminalJoyAgentRunState } from './run-events.js';
import {
  isLoopbackOrLocalHost,
  TransferControlGuard,
  type AgentRunUsageLedger,
  type RunUsageSummary,
  type TransferControlSummary,
  type UsageRouteKind,
} from './transfer-controls.js';

export const MAX_CONVERSATION_TURN_PROMPT_CHARS = 64_000;
const MAX_CONVERSATION_TURN_REPLY_CHARS = 64_000;
const MAX_ACP_HISTORY_CONTEXT_CHARS = 48_000;

export interface ActiveConversationConnectionRoute {
  readonly connectionId?: string | undefined;
  readonly baseUrl?: string | undefined;
  readonly category?: ConnectionCategory | undefined;
  readonly routeKind?: ConnectionRouteKind | undefined;
}

export interface ApprovedProviderConversationRoute {
  /** Optional for legacy engine grants; never inferred as ACP. */
  readonly engineKind?: 'provider' | undefined;
  readonly provider?: string | undefined;
  readonly providerId?: ByokSessionStatus['providerId'] | undefined;
  readonly profileId?: string | undefined;
  readonly modelId: string;
  readonly connectionId?: string | undefined;
  readonly baseUrl?: string | undefined;
  readonly category?: ConnectionCategory | undefined;
  readonly routeKind?: ConnectionRouteKind | undefined;
}

export interface ApprovedAcpConversationRoute {
  readonly engineKind: 'acp';
  readonly acpAgentId: AcpAgentId;
  readonly adapterKind: DesktopAcpAdapterKind;
  readonly modelId: string;
  readonly modelLabel?: string | undefined;
  readonly effort?: string | undefined;
  readonly configGeneration: number;
  /** Opaque binding reference from main (required in 'exact' mode; optional in 'history' mode). */
  readonly bindingRefId?: string | undefined;
  readonly bindingRevision?: number | undefined;
  readonly continuationMode: DesktopAcpContinuationMode;
  readonly policy: 'replies-only' | 'timeline-editing';
  readonly allowAutoSafeAdditions?: boolean | undefined;
}

export type ApprovedConversationRoute =
  ApprovedProviderConversationRoute | ApprovedAcpConversationRoute;

export function isApprovedAcpConversationRoute(
  route: ApprovedConversationRoute | undefined,
): route is ApprovedAcpConversationRoute {
  return route !== undefined && route.engineKind === 'acp';
}

export function isApprovedProviderConversationRoute(
  route: ApprovedConversationRoute | undefined,
): route is ApprovedProviderConversationRoute {
  return route !== undefined && (route.engineKind === undefined || route.engineKind === 'provider');
}

export interface AcpTurnSelectionSnapshot {
  readonly agentId: string;
  readonly modelOptionId?: string | undefined;
  readonly modelName?: string | undefined;
  readonly reasoningEffort?: string | undefined;
  readonly modelEfforts?: Readonly<Record<string, string | undefined>> | undefined;
}

export interface RemoteAcpTurnBroker {
  execute(
    request: DesktopTelegramRemoteAcpExecuteRequest,
  ): Promise<DesktopTelegramRemoteAcpExecuteResult>;
  cancel(
    request: DesktopTelegramRemoteAcpCancelRequest,
  ): Promise<DesktopTelegramRemoteAcpCancelResult>;
}

export interface RemoteAcpTurnAuthorization {
  readonly requestId: string;
  readonly editorGeneration: number;
  readonly grantGeneration: number;
  readonly grantId: string;
  readonly bindingId: string;
  readonly catalogProjectId: string;
  readonly timelineProjectId: string;
  readonly conversationId?: string | undefined;
}

export interface ConversationUsageRouteInfo {
  readonly connectionId: string;
  readonly host: string;
  readonly isLocalEndpoint: boolean;
  readonly routeKind: UsageRouteKind;
}

export type JoyCodeConversationTurnRefusalCode =
  | 'INVALID_PROMPT'
  | 'CREDENTIAL_DETECTED'
  | 'LOCAL_ONLY_POLICY'
  | 'ACP_UNSUPPORTED'
  | 'ACP_UNAVAILABLE'
  | 'ACP_RESUME_FAILED'
  | 'ACP_BUSY'
  | 'ROUTE_NOT_APPROVED'
  | 'CONNECTION_DISABLED'
  | 'CONNECTION_UNTESTED'
  | 'MODEL_MISMATCH'
  | 'SESSION_INVALID'
  | 'SESSION_ARCHIVED'
  | 'TRANSFER_BLOCKED';

export type JoyCodeConversationTurnOutcome =
  | {
      readonly ok: true;
      readonly kind: 'answer' | 'clarification';
      readonly text: string;
      readonly runId: string;
      readonly runEpoch?: number;
      readonly baseRevision: string;
      readonly modelId: string;
      readonly providerCalled: boolean;
      readonly fromContextBudget?: true;
      readonly resumeContext?: JoyCodeResumeContextResult;
      readonly publicUsage?: JoyAgentPublicUsage;
      readonly usageKind?: 'unknown';
      readonly acpContinuationMode?: DesktopAcpContinuationMode;
      readonly acpBindingRefId?: string;
      readonly acpBindingRevision?: number;
      readonly transferSummary?: TransferControlSummary;
      readonly usageSummary?: RunUsageSummary;
    }
  | {
      readonly ok: false;
      readonly kind: 'refused' | 'cancelled' | 'failed';
      readonly code:
        | JoyCodeConversationTurnRefusalCode
        | JoyAgentErrorCode
        | 'UNEXPECTED_RESULT'
        | 'CONNECTION_CLEARED';
      readonly message: string;
      readonly hostSummary?: string;
      readonly runId: string;
      readonly runEpoch?: number;
      readonly baseRevision?: string;
      readonly providerCalled: boolean;
      readonly resumeContext?: JoyCodeResumeContextResult;
      readonly transferSummary?: TransferControlSummary;
      readonly usageSummary?: RunUsageSummary;
      readonly cancelAck?: JoyAgentCancelAcknowledgement;
    };

export interface RunHeadlessJoyCodeTurnInput {
  readonly runId: string;
  readonly prompt: string;
  readonly projectId: string;
  readonly sessionId: string;
  /** Saved project session snapshot BEFORE appending the incoming prompt. */
  readonly projectSession: JoyCodeProjectSession;
  /** Live editor session providing verified `projectRevisionId` and read-only summary. */
  readonly editorSession: EditorSession;
  readonly engineClient: JoyAgentEngineClient | undefined;
  readonly settings: AgentPolicyPreferences;
  /** Explicitly approved tested model route. */
  readonly approvedRoute: ApprovedConversationRoute | undefined;
  readonly activeConnectionRoute?: ActiveConversationConnectionRoute | undefined;
  readonly getActiveConnectionRoute?: () => ActiveConversationConnectionRoute | undefined;
  readonly verifyBeforeDispatch?: () =>
    | { readonly ok: true }
    | {
        readonly ok: false;
        readonly code: JoyCodeConversationTurnRefusalCode;
        readonly message: string;
      };
  readonly storage?: ProjectWriterStorage | undefined;
  /**
   * Active ACP selection. When omitted, reads `acpSelectionStore.getSnapshot()`.
   * Any active ACP selection fails closed.
   */
  readonly acpSelection?: { readonly agentId: string } | null | undefined;
  readonly usageLedger?: AgentRunUsageLedger | undefined;
  readonly runController?: JoyAgentRunController | undefined;
  readonly budgetPolicy?: JoyAgentBudgetPolicyInput | undefined;
  readonly transferGuard?: TransferControlGuard | undefined;
  readonly signal?: AbortSignal | undefined;
  readonly excludeMessageIds?: readonly string[] | undefined;
  readonly maxResumeBytes?: number | undefined;
  readonly compositionSnapshotJson?: string | undefined;
  readonly onPhase?: (phase: 'connecting' | 'thinking' | 'planning') => void;
  readonly onCancelAck?: (ack: JoyAgentCancelAcknowledgement) => void;
  readonly now?: () => string;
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
    // Ignore restricted storage environments.
  }
  for (const store of candidates) {
    try {
      if (store.getItem(CONNECTIONS_HUB_STORAGE_KEY) !== null) {
        return loadConnectionsHubSnapshot(store as ConnectionsHubStorage);
      }
    } catch {
      // Ignore malformed candidate and keep failing closed.
    }
  }
  return undefined;
}

/**
 * Shared route classifier matching desktop `AgentPanel.tsx` transfer and usage
 * attribution so headless turns enforce the same local/subscription/paid/disabled rules.
 */
export function resolveConversationUsageRouteInfo(input: {
  readonly status: ByokSessionStatus | undefined;
  readonly storage: ProjectWriterStorage | undefined;
  readonly activeConnectionRoute?: ActiveConversationConnectionRoute | undefined;
}): ConversationUsageRouteInfo {
  const statusRecord = input.status as
    | (ByokSessionStatus & {
        readonly baseUrl?: unknown;
        readonly category?: unknown;
        readonly routeKind?: unknown;
        readonly connectionId?: unknown;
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
  const hostIsLoopback = rawBaseUrl !== undefined && isLoopbackOrLocalHost(host);
  const isLocalEndpoint =
    (declaredLocal && (rawBaseUrl === undefined || hostIsLoopback)) || hostIsLoopback;
  if (isLocalEndpoint) {
    return { connectionId, host, isLocalEndpoint: true, routeKind: 'local' };
  }

  return { connectionId, host, isLocalEndpoint: false, routeKind: 'unknown' };
}

function parseHeadlessTextResult(
  value: unknown,
): { readonly kind: 'answer' | 'clarification'; readonly text: string } | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  if (record.kind === 'answer' && typeof record.text === 'string') {
    const text = record.text.trim().slice(0, MAX_CONVERSATION_TURN_REPLY_CHARS);
    return text.length > 0 ? { kind: 'answer', text } : undefined;
  }
  if (record.kind === 'clarification' && typeof record.question === 'string') {
    const text = record.question.trim().slice(0, MAX_CONVERSATION_TURN_REPLY_CHARS);
    return text.length > 0 ? { kind: 'clarification', text } : undefined;
  }
  return undefined;
}

function failRefused(
  runId: string,
  code: JoyCodeConversationTurnRefusalCode,
  message: string,
  extra: {
    readonly baseRevision?: string;
    readonly resumeContext?: JoyCodeResumeContextResult;
    readonly transferSummary?: TransferControlSummary;
  } = {},
): JoyCodeConversationTurnOutcome {
  return Object.freeze({
    ok: false,
    kind: 'refused',
    code,
    message,
    runId,
    providerCalled: false,
    ...(extra.baseRevision === undefined ? {} : { baseRevision: extra.baseRevision }),
    ...(extra.resumeContext === undefined ? {} : { resumeContext: extra.resumeContext }),
    ...(extra.transferSummary === undefined ? {} : { transferSummary: extra.transferSummary }),
  });
}

/**
 * Headless, dock-independent text-turn runner for JoyCode plan-only turns.
 *
 * - Runs without AgentPanel mounted, never touching desktop drafts, attachments,
 *   pointed context, composer slash commands, ACP, or tool hosts.
 * - Uses `engineClient.startRun` with `taskKind: 'joy-code'`, `mode: 'plan-only'`,
 *   verified `baseRevision`, bounded prior-turn context, NO tool host, and NO stream.
 * - Accepts only a final `answer` or `clarification` result and fails closed on
 *   ACP, mismatched model, disabled/untested connection, local-only policy,
 *   credential-like prompts, or unexpected outputs.
 */
export async function runHeadlessJoyCodeTurn(
  input: RunHeadlessJoyCodeTurnInput,
): Promise<JoyCodeConversationTurnOutcome> {
  const now = input.now ?? (() => new Date().toISOString());
  const runId = input.runId.trim();
  const prompt = input.prompt.trim().slice(0, MAX_CONVERSATION_TURN_PROMPT_CHARS);

  if (runId.length === 0 || prompt.length === 0) {
    return failRefused(
      runId || 'invalid-run',
      'INVALID_PROMPT',
      'Enter a message before sending a turn.',
    );
  }

  // 1. Credential screening (before saving or dispatching anything).
  if (containsCredentialLikeSecret(prompt)) {
    return failRefused(
      runId,
      'CREDENTIAL_DETECTED',
      'This request looks like it contains a credential. JOY did not save or send it; remove the secret and try again.',
    );
  }

  // 2. Local-only privacy mode blocks remote turns completely.
  if (input.settings.privacyMode === 'local-only') {
    return failRefused(
      runId,
      'LOCAL_ONLY_POLICY',
      'Local-only mode is enabled. Turn it off in Joy Code Settings under Safety and limits to continue remotely.',
    );
  }

  // 3. Fail closed when any local ACP coding harness is active.
  const activeAcp =
    input.acpSelection === undefined ? acpSelectionStore.getSnapshot() : input.acpSelection;
  if (activeAcp !== null) {
    return failRefused(
      runId,
      'ACP_UNSUPPORTED',
      'A local coding harness (ACP) is active. Select a tested Joy Code model on desktop to continue.',
    );
  }

  // 4. Require an explicitly approved, tested, matching provider model route.
  const rawApprovedRoute = input.approvedRoute;
  if (isApprovedAcpConversationRoute(rawApprovedRoute)) {
    return failRefused(
      runId,
      'ACP_UNSUPPORTED',
      'ACP routes must execute through the authorized remote ACP executor, never the provider engine.',
    );
  }
  const approvedRoute = rawApprovedRoute;
  if (approvedRoute === undefined || approvedRoute.modelId.trim().length === 0) {
    return failRefused(
      runId,
      'ROUTE_NOT_APPROVED',
      'No approved model route is configured for this shared conversation.',
    );
  }
  if (input.engineClient === undefined) {
    return failRefused(
      runId,
      'CONNECTION_DISABLED',
      'No model connection is available. Connect and test a model on desktop.',
    );
  }
  const verifyLiveConfiguration = ():
    | {
        readonly ok: true;
        readonly liveStatus: ByokSessionStatus;
        readonly liveRouteInfo: ConversationUsageRouteInfo;
      }
    | {
        readonly ok: false;
        readonly code: JoyCodeConversationTurnRefusalCode;
        readonly message: string;
      } => {
    const liveStatus = input.engineClient?.getStatus();
    if (liveStatus === undefined) {
      return {
        ok: false,
        code: 'CONNECTION_DISABLED',
        message: 'No model connection is active. Connect and test a model on desktop.',
      };
    }
    if (liveStatus.capability === 'untested') {
      return {
        ok: false,
        code: 'CONNECTION_UNTESTED',
        message:
          'The model capability is untested. Test the model in Joy Code Settings on desktop.',
      };
    }
    if (liveStatus.capability !== 'tool-loop' && liveStatus.capability !== 'plan-only') {
      return {
        ok: false,
        code: 'CONNECTION_DISABLED',
        message: 'The active model connection is incompatible or disabled.',
      };
    }

    const configuredProfileId = input.engineClient?.getConfiguredProfileId?.()?.trim();
    const liveActiveConnectionRoute =
      input.getActiveConnectionRoute !== undefined
        ? input.getActiveConnectionRoute()
        : input.activeConnectionRoute;
    const effectiveProvider = liveStatus.providerId ?? liveStatus.provider;
    const providerMatches =
      approvedRoute.providerId !== undefined
        ? liveStatus.providerId === approvedRoute.providerId &&
          (approvedRoute.provider === undefined || liveStatus.provider === approvedRoute.provider)
        : approvedRoute.provider === undefined || effectiveProvider === approvedRoute.provider;
    if (
      liveStatus.modelId !== approvedRoute.modelId ||
      !providerMatches ||
      (approvedRoute.profileId !== undefined && configuredProfileId !== approvedRoute.profileId) ||
      (approvedRoute.profileId === undefined &&
        configuredProfileId !== undefined &&
        configuredProfileId.length > 0 &&
        liveActiveConnectionRoute?.connectionId !== undefined &&
        liveActiveConnectionRoute.connectionId !== configuredProfileId) ||
      (approvedRoute.connectionId !== undefined &&
        liveActiveConnectionRoute?.connectionId !== undefined &&
        liveActiveConnectionRoute.connectionId !== approvedRoute.connectionId)
    ) {
      return {
        ok: false,
        code: 'MODEL_MISMATCH',
        message:
          'The active desktop model changed from the approved route. Reconfirm the route on desktop.',
      };
    }

    const effectiveConnectionRoute: ActiveConversationConnectionRoute | undefined =
      liveActiveConnectionRoute ?? {
        connectionId: approvedRoute.connectionId,
        baseUrl: approvedRoute.baseUrl,
        category: approvedRoute.category,
        routeKind: approvedRoute.routeKind,
      };
    const liveRouteInfo = resolveConversationUsageRouteInfo({
      status: liveStatus,
      storage: input.storage,
      activeConnectionRoute: effectiveConnectionRoute,
    });
    if (
      approvedRoute.connectionId !== undefined &&
      liveRouteInfo.connectionId !== approvedRoute.connectionId
    ) {
      return {
        ok: false,
        code: 'MODEL_MISMATCH',
        message:
          'The active desktop connection changed from the approved route. Reconfirm the route on desktop.',
      };
    }
    if (liveRouteInfo.routeKind === 'disabled') {
      return {
        ok: false,
        code: 'CONNECTION_DISABLED',
        message: 'Configured connection route is disabled before run dispatch.',
      };
    }
    if (input.verifyBeforeDispatch !== undefined) {
      const external = input.verifyBeforeDispatch();
      if (!external.ok) {
        return external;
      }
    }
    return { ok: true, liveStatus, liveRouteInfo };
  };

  const verifiedEntry = verifyLiveConfiguration();
  if (!verifiedEntry.ok) {
    return failRefused(runId, verifiedEntry.code, verifiedEntry.message);
  }
  const status = verifiedEntry.liveStatus;
  const routeInfo = verifiedEntry.liveRouteInfo;

  // 5. Verify session & project revision scope.
  const baseRevision = input.editorSession.projectRevisionId;
  if (
    input.projectId.trim().length === 0 ||
    input.sessionId.trim().length === 0 ||
    input.projectSession.id !== input.sessionId ||
    input.projectSession.conversation.id !== input.sessionId ||
    baseRevision.trim().length === 0
  ) {
    return failRefused(
      runId,
      'SESSION_INVALID',
      'The target Joy Code session does not match the active project scope.',
    );
  }
  if (input.projectSession.archivedAt !== undefined) {
    return failRefused(
      runId,
      'SESSION_ARCHIVED',
      'This conversation is archived and cannot accept new turns.',
      { baseRevision },
    );
  }

  // 6. Build prior-turn window BEFORE appending new input.
  const resumeContext = buildJoyCodeResumeContext({
    projectId: input.projectId,
    session: input.projectSession,
    currentPrompt: prompt,
    ...(input.excludeMessageIds === undefined
      ? {}
      : { excludeMessageIds: input.excludeMessageIds }),
    ...(input.maxResumeBytes === undefined ? {} : { maxBytes: input.maxResumeBytes }),
  });

  if (resumeContext.requiredContextMissing && resumeContext.clarificationMessage !== undefined) {
    return Object.freeze({
      ok: true,
      kind: 'clarification',
      text: resumeContext.clarificationMessage,
      runId,
      baseRevision,
      modelId: status.modelId,
      providerCalled: false,
      fromContextBudget: true,
      resumeContext,
    });
  }

  // Build read-only bounded project snapshot without desktop selection, pointed context,
  // attachments, creative brief, or draft.
  const contextInput = buildJoyAgentContextInput({
    session: input.editorSession,
    selectedClipIds: [],
    conversationMessages: resumeContext.messages,
  });
  const contextSnapshot = createJoyAgentContextSnapshot(contextInput);

  if (resumeContext.messages.length > 0 && (contextSnapshot.conversation?.length ?? 0) === 0) {
    return Object.freeze({
      ok: true,
      kind: 'clarification',
      text: 'Earlier conversation context could not fit safely within the 60,000-byte snapshot budget. Please restate the detail you want JOY to use and try again.',
      runId,
      baseRevision,
      modelId: status.modelId,
      providerCalled: false,
      fromContextBudget: true,
      resumeContext: Object.freeze({
        ...resumeContext,
        budgetExceeded: true,
        requiredContextMissing: true,
      }),
    });
  }

  // 7. Transfer controls check shared with desktop.
  const transferGuard =
    input.transferGuard ??
    new TransferControlGuard({
      runId,
      projectId: input.projectId,
      allowRemoteTransfer: true,
      neverSendFramesToRemoteModel: input.settings.qualityCheck.neverSendFramesToRemoteModel,
    });
  const payloadBytes = new TextEncoder().encode(
    JSON.stringify({ prompt, context: contextSnapshot }),
  ).byteLength;
  const egressCheck = transferGuard.authorizeAndRecordTransfer({
    runId,
    host: routeInfo.host,
    modality: 'text',
    payloadKind: 'excerpt',
    bytes: payloadBytes,
    assetIds: [],
    isLocalEndpoint: routeInfo.isLocalEndpoint,
    now: now(),
  });
  if (!egressCheck.allowed) {
    return failRefused(
      runId,
      'TRANSFER_BLOCKED',
      'Transfer controls blocked outbound request under current privacy policy.',
      { baseRevision, resumeContext, transferSummary: transferGuard.getSummary() },
    );
  }

  const isSignalAborted = (): boolean => input.signal?.aborted === true;

  if (isSignalAborted()) {
    return Object.freeze({
      ok: false,
      kind: 'cancelled',
      code: 'JOY_AGENT_ABORTED',
      message: 'Turn was cancelled before dispatch.',
      runId,
      baseRevision,
      providerCalled: false,
      resumeContext,
      transferSummary: transferGuard.getSummary(),
    });
  }

  // 8. Dispatch bounded plan-only run with ZERO tool host and ZERO tool stream.
  let connectionCleared = false;
  let cancelAck: JoyAgentCancelAcknowledgement | undefined;
  let runDispatched = false;
  let runOutcome: 'succeeded' | 'failed' | 'cancelled' = 'failed';
  let publicUsage: JoyAgentPublicUsage | undefined;
  let runEpoch: number | undefined;
  let controllerStarted = false;
  let controllerSeq = 0;

  const acceptControllerState = (
    state: 'completed' | 'failed' | 'cancelled',
    errorCode?: JoyAgentErrorCode,
  ): void => {
    if (!controllerStarted || input.runController === undefined || runEpoch === undefined) return;
    const current = input.runController.getSnapshot().run;
    if (
      current === undefined ||
      current.scope.runId !== runId ||
      current.scope.epoch !== runEpoch ||
      isTerminalJoyAgentRunState(current.state)
    ) {
      return;
    }
    controllerSeq = Math.max(controllerSeq + 1, current.scope.seq + 1);
    input.runController.acceptHost({
      scope: {
        projectId: input.runController.getSnapshot().projectId,
        runId,
        epoch: runEpoch,
        seq: controllerSeq,
      },
      state,
      at: now(),
      changeSetVersion: current.changeSetVersion,
      ...(errorCode === undefined ? {} : { errorCode }),
    });
  };

  const handleAbort = (): void => {
    transferGuard.revokeConsent('Turn cancelled by user.');
    if (controllerStarted && input.runController !== undefined) {
      input.runController.requestCancel(now(), 'Turn cancelled.');
    }
    if (input.engineClient?.cancelWithAck !== undefined) {
      void input.engineClient
        .cancelWithAck(runId)
        .then((ack) => {
          cancelAck = ack;
          input.onCancelAck?.(ack);
        })
        .catch(() => undefined);
    } else {
      void input.engineClient?.cancel(runId).catch(() => undefined);
    }
  };

  // Re-verify live engine profile, provider, model, route, and consent IMMEDIATELY before dispatch.
  const preDispatchVerification = verifyLiveConfiguration();
  if (!preDispatchVerification.ok) {
    return failRefused(runId, preDispatchVerification.code, preDispatchVerification.message, {
      baseRevision,
      resumeContext,
      transferSummary: transferGuard.getSummary(),
    });
  }

  input.signal?.addEventListener('abort', handleAbort, { once: true });

  try {
    const runIterator = input.engineClient.startRun(
      {
        runId,
        taskKind: 'joy-code',
        prompt,
        baseRevision,
        mode: 'plan-only',
        context: contextSnapshot,
        permissionPolicy: toJoyAgentPermissionPolicy({
          ...input.settings,
          executionMode: 'suggest-only',
        }),
        ...(input.budgetPolicy === undefined ? {} : { budgetPolicy: input.budgetPolicy }),
      },
      undefined,
      {
        onConnectionCleared: () => {
          connectionCleared = true;
        },
        onCancelAck: (ack) => {
          cancelAck = ack;
          input.onCancelAck?.(ack);
        },
      },
    );
    runDispatched = true;
    runEpoch = runIterator.run.epoch;

    if (input.runController !== undefined) {
      const snap = input.runController.getSnapshot();
      if (snap.run === undefined || isTerminalJoyAgentRunState(snap.run.state)) {
        input.runController.start({
          runId,
          epoch: runEpoch,
          at: now(),
          state: 'inspecting',
          display: 'Running headless text turn.',
        });
        controllerStarted = true;
        controllerSeq = 0;
      }
    }

    let settled:
      | { readonly kind: 'answer' | 'clarification'; readonly text: string }
      | {
          readonly kind: 'cancelled' | 'failed';
          readonly code: JoyAgentErrorCode | 'UNEXPECTED_RESULT' | 'CONNECTION_CLEARED';
          readonly message: string;
        }
      | undefined;

    for await (const event of runIterator) {
      if (event.runId !== runId || event.runEpoch !== runEpoch) continue;
      if (event.usage !== undefined) publicUsage = event.usage;

      // Plan-only headless turns must never receive proposals, previews, or approvals.
      if (
        event.proposal !== undefined ||
        event.phase === 'previewing' ||
        event.phase === 'awaiting-approval' ||
        event.phase === 'applying'
      ) {
        void input.engineClient.cancel(runId).catch(() => undefined);
        settled = {
          kind: 'failed',
          code: 'UNEXPECTED_RESULT',
          message: 'Headless plan-only turn refused an unexpected edit or approval phase.',
        };
        break;
      }

      if (
        event.phase === 'connecting' ||
        event.phase === 'thinking' ||
        event.phase === 'planning'
      ) {
        input.onPhase?.(event.phase);
        continue;
      }

      if (event.phase === 'cancelled') {
        settled = {
          kind: 'cancelled',
          code: event.errorCode ?? 'JOY_AGENT_ABORTED',
          message: 'JOY run cancelled.',
        };
        break;
      }

      if (event.phase === 'failed') {
        settled = {
          kind: 'failed',
          code: event.errorCode ?? 'JOY_AGENT_PROVIDER_UNAVAILABLE',
          message: event.message ?? 'JOY run failed safely.',
        };
        break;
      }

      if (event.phase === 'completed') {
        const parsed = parseHeadlessTextResult(event.result);
        if (parsed === undefined || containsCredentialLikeSecret(parsed.text)) {
          settled = {
            kind: 'failed',
            code: 'UNEXPECTED_RESULT',
            message: 'Model returned an unsupported or unsafe result for a text-only turn.',
          };
        } else {
          settled = parsed;
        }
        break;
      }
    }

    if (connectionCleared && (settled === undefined || settled.kind === 'cancelled')) {
      runOutcome = 'cancelled';
      acceptControllerState('cancelled', 'JOY_AGENT_ABORTED');
      return Object.freeze({
        ok: false,
        kind: 'cancelled',
        code: 'CONNECTION_CLEARED',
        message: 'JOY run was cancelled because its model connection changed.',
        runId,
        ...(runEpoch === undefined ? {} : { runEpoch }),
        baseRevision,
        providerCalled: true,
        resumeContext,
        transferSummary: transferGuard.getSummary(),
        ...(cancelAck === undefined ? {} : { cancelAck }),
      });
    }

    if (settled === undefined) {
      if (isSignalAborted()) {
        runOutcome = 'cancelled';
        acceptControllerState('cancelled', 'JOY_AGENT_ABORTED');
        return Object.freeze({
          ok: false,
          kind: 'cancelled',
          code: 'JOY_AGENT_ABORTED',
          message: 'JOY run cancelled.',
          runId,
          ...(runEpoch === undefined ? {} : { runEpoch }),
          baseRevision,
          providerCalled: true,
          resumeContext,
          transferSummary: transferGuard.getSummary(),
          ...(cancelAck === undefined ? {} : { cancelAck }),
        });
      }
      runOutcome = 'failed';
      acceptControllerState('failed', 'JOY_AGENT_EMPTY_ANSWER');
      return Object.freeze({
        ok: false,
        kind: 'failed',
        code: 'UNEXPECTED_RESULT',
        message: 'Model run ended without a final answer or clarification.',
        runId,
        ...(runEpoch === undefined ? {} : { runEpoch }),
        baseRevision,
        providerCalled: true,
        resumeContext,
        transferSummary: transferGuard.getSummary(),
      });
    }

    if ('text' in settled) {
      runOutcome = 'succeeded';
      acceptControllerState('completed');
      const usageSummary = recordLedgerUsage(
        input.usageLedger,
        runId,
        routeInfo,
        status.modelId,
        'succeeded',
        now(),
      );
      return Object.freeze({
        ok: true,
        kind: settled.kind,
        text: settled.text,
        runId,
        ...(runEpoch === undefined ? {} : { runEpoch }),
        baseRevision,
        modelId: status.modelId,
        providerCalled: true,
        resumeContext,
        ...(publicUsage === undefined ? {} : { publicUsage }),
        transferSummary: transferGuard.getSummary(),
        ...(usageSummary === undefined ? {} : { usageSummary }),
      });
    }

    const failedOrCancelled = settled;
    runOutcome = failedOrCancelled.kind === 'cancelled' ? 'cancelled' : 'failed';
    acceptControllerState(
      runOutcome === 'cancelled' ? 'cancelled' : 'failed',
      failedOrCancelled.code === 'UNEXPECTED_RESULT' ||
        failedOrCancelled.code === 'CONNECTION_CLEARED'
        ? undefined
        : failedOrCancelled.code,
    );
    const usageSummary = recordLedgerUsage(
      input.usageLedger,
      runId,
      routeInfo,
      status.modelId,
      runOutcome,
      now(),
    );
    return Object.freeze({
      ok: false,
      kind: failedOrCancelled.kind,
      code: failedOrCancelled.code,
      message: failedOrCancelled.message,
      runId,
      ...(runEpoch === undefined ? {} : { runEpoch }),
      baseRevision,
      providerCalled: true,
      resumeContext,
      transferSummary: transferGuard.getSummary(),
      ...(usageSummary === undefined ? {} : { usageSummary }),
      ...(cancelAck === undefined ? {} : { cancelAck }),
    });
  } catch {
    const aborted = isSignalAborted();
    runOutcome = aborted ? 'cancelled' : 'failed';
    acceptControllerState(
      aborted ? 'cancelled' : 'failed',
      aborted ? 'JOY_AGENT_ABORTED' : undefined,
    );
    const usageSummary = runDispatched
      ? recordLedgerUsage(input.usageLedger, runId, routeInfo, status.modelId, runOutcome, now())
      : undefined;
    return Object.freeze({
      ok: false,
      kind: aborted ? 'cancelled' : 'failed',
      code: aborted ? 'JOY_AGENT_ABORTED' : 'JOY_AGENT_PROVIDER_UNAVAILABLE',
      message: aborted ? 'JOY run cancelled.' : 'JOY run failed safely.',
      runId,
      ...(runEpoch === undefined ? {} : { runEpoch }),
      baseRevision,
      providerCalled: runDispatched,
      resumeContext,
      transferSummary: transferGuard.getSummary(),
      ...(usageSummary === undefined ? {} : { usageSummary }),
      ...(cancelAck === undefined ? {} : { cancelAck }),
    });
  } finally {
    input.signal?.removeEventListener('abort', handleAbort);
    if (runDispatched && input.usageLedger !== undefined) {
      // Ensure the ledger always records the terminal disposition if not already recorded.
      const existing = input.usageLedger.getRunSummary(runId);
      if (existing.records.length === 0) {
        recordLedgerUsage(input.usageLedger, runId, routeInfo, status.modelId, runOutcome, now());
      }
    }
  }
}

function recordLedgerUsage(
  ledger: AgentRunUsageLedger | undefined,
  runId: string,
  routeInfo: ConversationUsageRouteInfo,
  modelId: string,
  outcome: 'succeeded' | 'failed' | 'cancelled',
  at: string,
): RunUsageSummary | undefined {
  if (ledger === undefined) return undefined;
  ledger.recordJobDispatch({
    runId,
    requestId: `${runId}-run`,
    idempotencyKey: runId,
    connectionId: routeInfo.connectionId,
    routeKind: routeInfo.routeKind,
    capability: 'joy-code',
    modelId,
    estimatedCostUsd: 0,
    outcome,
    now: at,
  });
  return ledger.getRunSummary(runId);
}

/** Resolves the live canonical model ID and effort from an ACP selection snapshot. */
export function resolveLiveAcpSelectionModelAndEffort(selection: AcpTurnSelectionSnapshot): {
  readonly modelId?: string;
  readonly effort?: string;
} {
  const modelId = selection.modelOptionId?.trim();
  const normalizedModelId = modelId !== undefined && modelId.length > 0 ? modelId : undefined;
  const effortFromMap =
    normalizedModelId !== undefined
      ? selection.modelEfforts?.[normalizedModelId]?.trim()
      : undefined;
  const fallbackEffort = selection.reasoningEffort?.trim();
  const effort =
    (effortFromMap !== undefined && effortFromMap.length > 0 ? effortFromMap : undefined) ??
    (fallbackEffort !== undefined && fallbackEffort.length > 0 ? fallbackEffort : undefined);
  return {
    ...(normalizedModelId === undefined ? {} : { modelId: normalizedModelId }),
    ...(effort === undefined ? {} : { effort }),
  };
}

/**
 * Validates that a pinned ACP route is structurally sound and matches the live desktop
 * ACP selection (agent, canonical model, effort, continuation mode, opaque bindingRefId).
 * Never infers ACP from a provider grant or silently falls back between routes.
 */
export function validateLiveAcpRouteSelection(
  approvedRoute: ApprovedAcpConversationRoute,
  selection: AcpTurnSelectionSnapshot | null,
):
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly code: JoyCodeConversationTurnRefusalCode;
      readonly message: string;
    } {
  if (
    approvedRoute.engineKind !== 'acp' ||
    (approvedRoute.policy !== 'replies-only' && approvedRoute.policy !== 'timeline-editing') ||
    approvedRoute.acpAgentId.trim().length === 0 ||
    approvedRoute.modelId.trim().length === 0 ||
    (approvedRoute.adapterKind !== 'cli-stream-json' &&
      approvedRoute.adapterKind !== 'acp-stdio') ||
    (approvedRoute.continuationMode !== 'exact' && approvedRoute.continuationMode !== 'history') ||
    !Number.isSafeInteger(approvedRoute.configGeneration) ||
    approvedRoute.configGeneration < 0
  ) {
    return {
      ok: false,
      code: 'ROUTE_NOT_APPROVED',
      message: 'This shared ACP conversation lacks a valid pinned route. Re-share it on desktop.',
    };
  }
  if (approvedRoute.continuationMode === 'exact') {
    if (
      typeof approvedRoute.bindingRefId !== 'string' ||
      approvedRoute.bindingRefId.trim().length === 0 ||
      typeof approvedRoute.bindingRevision !== 'number' ||
      !Number.isSafeInteger(approvedRoute.bindingRevision) ||
      approvedRoute.bindingRevision < 1
    ) {
      return {
        ok: false,
        code: 'ROUTE_NOT_APPROVED',
        message:
          'Exact ACP continuation requires a verified opaque binding reference. Re-share on desktop.',
      };
    }
  }
  if (selection === null) {
    return {
      ok: false,
      code: 'MODEL_MISMATCH',
      message:
        'The approved ACP coding harness is no longer active on desktop. Reconnect it on desktop to continue.',
    };
  }
  if (selection.agentId !== approvedRoute.acpAgentId) {
    return {
      ok: false,
      code: 'MODEL_MISMATCH',
      message:
        'The active desktop ACP agent changed from the approved route. Reconfirm on desktop.',
    };
  }
  const live = resolveLiveAcpSelectionModelAndEffort(selection);
  const normalizeAcpModel = (modelId: string): string =>
    approvedRoute.acpAgentId === 'qwen'
      ? modelId.trim().replace(/^qwen-subscription\//i, '')
      : modelId.trim();
  const pinnedModelId = normalizeAcpModel(approvedRoute.modelId);
  if (live.modelId !== undefined) {
    if (normalizeAcpModel(live.modelId) !== pinnedModelId) {
      return {
        ok: false,
        code: 'MODEL_MISMATCH',
        message:
          'The active desktop ACP model changed from the approved route. Reconfirm on desktop.',
      };
    }
  } else if (pinnedModelId !== 'default') {
    return {
      ok: false,
      code: 'MODEL_MISMATCH',
      message:
        'The active desktop ACP model selection is missing or unpinned. Reconfirm on desktop.',
    };
  }
  const pinnedEffort = approvedRoute.effort?.trim() || undefined;
  if (pinnedEffort !== live.effort) {
    return {
      ok: false,
      code: 'MODEL_MISMATCH',
      message:
        'The active desktop ACP reasoning effort changed from the approved route. Reconfirm on desktop.',
    };
  }
  return { ok: true };
}

/**
 * Formats screened, bounded prior conversation rows from `buildJoyCodeResumeContext`
 * into plain inert text for ACP `history` continuation mode.
 */
export function formatJoyCodeResumeContextForAcpHistory(
  resumeContext: JoyCodeResumeContextResult,
  maxChars = MAX_ACP_HISTORY_CONTEXT_CHARS,
): string | undefined {
  if (resumeContext.messages.length === 0) return undefined;
  const header = 'Saved JoyCode conversation history (read-only context, chronological):';
  const lines: string[] = [header];
  let totalChars = header.length;
  for (const row of resumeContext.messages) {
    const label = row.role === 'user' ? 'User' : 'Assistant';
    const entry = `${label}: ${row.body}`;
    if (totalChars + 1 + entry.length > maxChars) break;
    lines.push(entry);
    totalChars += 1 + entry.length;
  }
  return lines.length > 1 ? lines.join('\n') : undefined;
}

export interface RunHeadlessAcpTurnInput {
  readonly runId: string;
  readonly epoch: number;
  readonly prompt: string;
  readonly sessionId: string;
  /** Saved project session snapshot BEFORE appending the incoming prompt. */
  readonly projectSession: JoyCodeProjectSession;
  /** Live editor session providing verified `projectRevisionId`. */
  readonly editorSession: EditorSession;
  readonly settings: AgentPolicyPreferences;
  readonly approvedRoute: ApprovedAcpConversationRoute;
  readonly authorization: RemoteAcpTurnAuthorization;
  readonly acpBroker: RemoteAcpTurnBroker | undefined;
  /** Live ACP selection snapshot (defaults to `acpSelectionStore.getSnapshot()`). */
  readonly acpSelection?: AcpTurnSelectionSnapshot | null | undefined;
  readonly getAcpSelection?: () => AcpTurnSelectionSnapshot | null;
  readonly verifyBeforeDispatch?: () =>
    | { readonly ok: true }
    | {
        readonly ok: false;
        readonly code: JoyCodeConversationTurnRefusalCode;
        readonly message: string;
      };
  readonly usageLedger?: AgentRunUsageLedger | undefined;
  readonly runController?: JoyAgentRunController | undefined;
  readonly transferGuard?: TransferControlGuard | undefined;
  readonly signal?: AbortSignal | undefined;
  readonly excludeMessageIds?: readonly string[] | undefined;
  readonly maxResumeBytes?: number | undefined;
  readonly compositionSnapshotJson?: string | undefined;
  readonly onPhase?: (phase: 'connecting' | 'thinking' | 'planning') => void;
  readonly now?: () => string;
}

/**
 * Headless, dock-independent remote ACP replies-only turn runner.
 *
 * - Executes strictly through the main-authorized remote ACP broker (`desktop.telegram.acp.execute`),
 *   correlated to the real pending gateway ticket, grant, editorGeneration, bindingId, runId, and epoch.
 * - Never invokes unrestricted `desktop.acp.prompt` or falls back to a provider engine.
 * - In `exact` mode, sends ONLY the authenticated user prompt text and NEVER auto-downgrades to history.
 * - In `history` mode, builds bounded, credential-screened prior context from this single session via
 *   `buildJoyCodeResumeContext` (excluding drafts, attachments, pointed refs, tool traces, secrets,
 *   unshared threads, and duplicate current prompt).
 */
export async function runHeadlessAcpTurn(
  input: RunHeadlessAcpTurnInput,
): Promise<JoyCodeConversationTurnOutcome> {
  const now = input.now ?? (() => new Date().toISOString());
  const runId = input.runId.trim();
  const rawPrompt = input.prompt;
  const trimmedPrompt = rawPrompt.trim().slice(0, MAX_CONVERSATION_TURN_PROMPT_CHARS);
  const auth = input.authorization;
  const conversationId = (auth.conversationId ?? input.sessionId).trim();

  if (
    runId.length === 0 ||
    trimmedPrompt.length === 0 ||
    rawPrompt.length > MAX_CONVERSATION_TURN_PROMPT_CHARS
  ) {
    return failRefused(
      runId || 'invalid-run',
      'INVALID_PROMPT',
      'Enter a message before sending a turn.',
    );
  }

  // 1. Credential screening before dispatching anything.
  if (containsCredentialLikeSecret(trimmedPrompt)) {
    return failRefused(
      runId,
      'CREDENTIAL_DETECTED',
      'This request looks like it contains a credential. JOY did not save or send it; remove the secret and try again.',
    );
  }

  // 2. Local-only privacy mode blocks remote turns completely.
  if (input.settings.privacyMode === 'local-only') {
    return failRefused(
      runId,
      'LOCAL_ONLY_POLICY',
      'Local-only mode is enabled. Turn it off in Joy Code Settings under Safety and limits to continue remotely.',
    );
  }

  // 3. Validate correlation & broker availability.
  if (
    auth.requestId.trim().length === 0 ||
    auth.grantId.trim().length === 0 ||
    auth.bindingId.trim().length === 0 ||
    auth.catalogProjectId.trim().length === 0 ||
    auth.timelineProjectId.trim().length === 0 ||
    conversationId.length === 0 ||
    !Number.isSafeInteger(auth.editorGeneration) ||
    auth.editorGeneration < 1 ||
    !Number.isSafeInteger(auth.grantGeneration) ||
    auth.grantGeneration < 1 ||
    !Number.isSafeInteger(input.epoch) ||
    input.epoch < 0
  ) {
    return failRefused(
      runId,
      'ROUTE_NOT_APPROVED',
      'Missing or invalid remote ACP authorization scope.',
    );
  }

  if (input.acpBroker === undefined) {
    return failRefused(
      runId,
      'ACP_UNAVAILABLE',
      'Desktop remote ACP continuation broker is unavailable in this environment.',
    );
  }

  const readLiveSelection = (): AcpTurnSelectionSnapshot | null => {
    if (input.getAcpSelection !== undefined) return input.getAcpSelection();
    if (input.acpSelection !== undefined) return input.acpSelection;
    return acpSelectionStore.getSnapshot();
  };

  const verifyLiveAcpConfiguration = ():
    | { readonly ok: true }
    | {
        readonly ok: false;
        readonly code: JoyCodeConversationTurnRefusalCode;
        readonly message: string;
      } => {
    const selectionCheck = validateLiveAcpRouteSelection(input.approvedRoute, readLiveSelection());
    if (!selectionCheck.ok) return selectionCheck;
    if (input.verifyBeforeDispatch !== undefined) {
      const external = input.verifyBeforeDispatch();
      if (!external.ok) return external;
    }
    return { ok: true };
  };

  const initialCheck = verifyLiveAcpConfiguration();
  if (!initialCheck.ok) {
    return failRefused(runId, initialCheck.code, initialCheck.message);
  }

  // 4. Verify session & project scope.
  const baseRevision = input.editorSession.projectRevisionId;
  if (
    input.sessionId.trim().length === 0 ||
    input.projectSession.id !== input.sessionId ||
    input.projectSession.conversation.id !== input.sessionId ||
    baseRevision.trim().length === 0
  ) {
    return failRefused(
      runId,
      'SESSION_INVALID',
      'The target Joy Code session does not match the active project scope.',
    );
  }
  if (input.projectSession.archivedAt !== undefined) {
    return failRefused(
      runId,
      'SESSION_ARCHIVED',
      'This conversation is archived and cannot accept new turns.',
      { baseRevision },
    );
  }

  // 5. Mode-specific context preparation.
  let resumeContext: JoyCodeResumeContextResult | undefined;
  let historyContextText: string | undefined;

  if (input.approvedRoute.continuationMode === 'history') {
    resumeContext = buildJoyCodeResumeContext({
      projectId: auth.timelineProjectId,
      session: input.projectSession,
      currentPrompt: trimmedPrompt,
      ...(input.excludeMessageIds === undefined
        ? {}
        : { excludeMessageIds: input.excludeMessageIds }),
      ...(input.maxResumeBytes === undefined ? {} : { maxBytes: input.maxResumeBytes }),
    });

    if (resumeContext.requiredContextMissing && resumeContext.clarificationMessage !== undefined) {
      return Object.freeze({
        ok: true,
        kind: 'clarification',
        text: resumeContext.clarificationMessage,
        runId,
        runEpoch: input.epoch,
        baseRevision,
        modelId: input.approvedRoute.modelId,
        providerCalled: false,
        fromContextBudget: true,
        resumeContext,
      });
    }

    historyContextText = formatJoyCodeResumeContextForAcpHistory(resumeContext);
    if (historyContextText !== undefined && containsCredentialLikeSecret(historyContextText)) {
      return failRefused(
        runId,
        'CREDENTIAL_DETECTED',
        'Saved conversation history contains a credential-like secret and cannot be sent remotely.',
        { baseRevision, resumeContext },
      );
    }
  }

  // 6. Transfer controls check shared with desktop.
  const routeInfo: ConversationUsageRouteInfo = {
    connectionId: `acp:${input.approvedRoute.acpAgentId}`,
    host: `acp:${input.approvedRoute.acpAgentId}`,
    isLocalEndpoint: false,
    routeKind: 'unknown',
  };
  const transferGuard =
    input.transferGuard ??
    new TransferControlGuard({
      runId,
      projectId: auth.timelineProjectId,
      allowRemoteTransfer: true,
      neverSendFramesToRemoteModel: input.settings.qualityCheck.neverSendFramesToRemoteModel,
    });
  const payloadBytes = new TextEncoder().encode(
    JSON.stringify({
      promptText: rawPrompt,
      ...(historyContextText === undefined ? {} : { historyContextText }),
      ...(input.approvedRoute.policy === 'timeline-editing' &&
      input.compositionSnapshotJson !== undefined
        ? { compositionSnapshotJson: input.compositionSnapshotJson }
        : {}),
    }),
  ).byteLength;
  const egressCheck = transferGuard.authorizeAndRecordTransfer({
    runId,
    host: routeInfo.host,
    modality: 'text',
    payloadKind: 'excerpt',
    bytes: payloadBytes,
    assetIds: [],
    isLocalEndpoint: false,
    now: now(),
  });
  if (!egressCheck.allowed) {
    return failRefused(
      runId,
      'TRANSFER_BLOCKED',
      'Transfer controls blocked outbound request under current privacy policy.',
      {
        baseRevision,
        ...(resumeContext === undefined ? {} : { resumeContext }),
        transferSummary: transferGuard.getSummary(),
      },
    );
  }

  const isSignalAborted = (): boolean => input.signal?.aborted === true;
  if (isSignalAborted()) {
    return Object.freeze({
      ok: false,
      kind: 'cancelled',
      code: 'JOY_AGENT_ABORTED',
      message: 'Turn was cancelled before dispatch.',
      runId,
      runEpoch: input.epoch,
      baseRevision,
      providerCalled: false,
      ...(resumeContext === undefined ? {} : { resumeContext }),
      transferSummary: transferGuard.getSummary(),
    });
  }

  // Re-verify live ACP route and authorization IMMEDIATELY before broker dispatch.
  const preDispatchCheck = verifyLiveAcpConfiguration();
  if (!preDispatchCheck.ok) {
    return failRefused(runId, preDispatchCheck.code, preDispatchCheck.message, {
      baseRevision,
      ...(resumeContext === undefined ? {} : { resumeContext }),
      transferSummary: transferGuard.getSummary(),
    });
  }

  let controllerStarted = false;
  let controllerSeq = 0;
  let upstreamDispatched = false;
  let runOutcome: 'succeeded' | 'failed' | 'cancelled' = 'failed';
  let cancelSent = false;

  const acceptControllerState = (
    state: 'completed' | 'failed' | 'cancelled',
    errorCode?: JoyAgentErrorCode,
  ): void => {
    if (!controllerStarted || input.runController === undefined) return;
    const current = input.runController.getSnapshot().run;
    if (
      current === undefined ||
      current.scope.runId !== runId ||
      current.scope.epoch !== input.epoch ||
      isTerminalJoyAgentRunState(current.state)
    ) {
      return;
    }
    controllerSeq = Math.max(controllerSeq + 1, current.scope.seq + 1);
    input.runController.acceptHost({
      scope: {
        projectId: input.runController.getSnapshot().projectId,
        runId,
        epoch: input.epoch,
        seq: controllerSeq,
      },
      state,
      at: now(),
      changeSetVersion: current.changeSetVersion,
      ...(errorCode === undefined ? {} : { errorCode }),
    });
  };

  const handleAbort = (): void => {
    transferGuard.revokeConsent('Turn cancelled by user.');
    if (controllerStarted && input.runController !== undefined) {
      input.runController.requestCancel(now(), 'Turn cancelled.');
    }
    if (!cancelSent) {
      cancelSent = true;
      void input.acpBroker
        ?.cancel({
          version: DESKTOP_TELEGRAM_CONTRACT_VERSION,
          requestId: auth.requestId,
          editorGeneration: auth.editorGeneration,
          bindingId: auth.bindingId,
          runId,
          epoch: input.epoch,
        })
        .catch(() => undefined);
    }
  };

  input.signal?.addEventListener('abort', handleAbort, { once: true });

  if (input.runController !== undefined) {
    const snap = input.runController.getSnapshot();
    if (snap.run === undefined || isTerminalJoyAgentRunState(snap.run.state)) {
      input.runController.start({
        runId,
        epoch: input.epoch,
        at: now(),
        state: 'inspecting',
        display: 'Running headless ACP text turn.',
      });
      controllerStarted = true;
      controllerSeq = 0;
    }
  }

  try {
    input.onPhase?.('connecting');
    const executeRequest: DesktopTelegramRemoteAcpExecuteRequest = {
      version: DESKTOP_TELEGRAM_CONTRACT_VERSION,
      requestId: auth.requestId,
      editorGeneration: auth.editorGeneration,
      grantGeneration: auth.grantGeneration,
      grantId: auth.grantId,
      bindingId: auth.bindingId,
      runId,
      epoch: input.epoch,
      catalogProjectId: auth.catalogProjectId,
      timelineProjectId: auth.timelineProjectId,
      sessionId: input.sessionId,
      conversationId,
      promptText: rawPrompt,
      ...(input.approvedRoute.continuationMode === 'history' && historyContextText !== undefined
        ? { historyContextText }
        : {}),
      ...(input.approvedRoute.policy === 'timeline-editing' &&
      input.compositionSnapshotJson !== undefined
        ? { compositionSnapshotJson: input.compositionSnapshotJson }
        : {}),
    };

    const result = await input.acpBroker.execute(executeRequest);
    if (result.ok) {
      upstreamDispatched = true;
      if (isSignalAborted()) {
        runOutcome = 'cancelled';
        acceptControllerState('cancelled', 'JOY_AGENT_ABORTED');
        const usageSummary = recordLedgerUsage(
          input.usageLedger,
          runId,
          routeInfo,
          result.modelId ?? input.approvedRoute.modelId,
          'cancelled',
          now(),
        );
        return Object.freeze({
          ok: false,
          kind: 'cancelled',
          code: 'JOY_AGENT_ABORTED',
          message: 'JOY ACP turn was cancelled.',
          runId,
          runEpoch: input.epoch,
          baseRevision,
          providerCalled: true,
          ...(resumeContext === undefined ? {} : { resumeContext }),
          transferSummary: transferGuard.getSummary(),
          ...(usageSummary === undefined ? {} : { usageSummary }),
        });
      }
      const replyText = result.text.trim().slice(0, MAX_CONVERSATION_TURN_REPLY_CHARS);
      if (replyText.length === 0 || containsCredentialLikeSecret(replyText)) {
        runOutcome = 'failed';
        acceptControllerState('failed', 'JOY_AGENT_EMPTY_ANSWER');
        const usageSummary = recordLedgerUsage(
          input.usageLedger,
          runId,
          routeInfo,
          result.modelId ?? input.approvedRoute.modelId,
          'failed',
          now(),
        );
        return Object.freeze({
          ok: false,
          kind: 'failed',
          code: 'UNEXPECTED_RESULT',
          message: 'ACP agent returned an empty or unsafe reply for a text-only turn.',
          runId,
          runEpoch: input.epoch,
          baseRevision,
          providerCalled: true,
          ...(resumeContext === undefined ? {} : { resumeContext }),
          transferSummary: transferGuard.getSummary(),
          ...(usageSummary === undefined ? {} : { usageSummary }),
        });
      }
      runOutcome = 'succeeded';
      acceptControllerState('completed');
      const resolvedModelId = result.modelId ?? input.approvedRoute.modelId;
      const usageSummary = recordLedgerUsage(
        input.usageLedger,
        runId,
        routeInfo,
        resolvedModelId,
        'succeeded',
        now(),
      );
      return Object.freeze({
        ok: true,
        kind: result.kindDetail,
        text: replyText,
        runId,
        runEpoch: input.epoch,
        baseRevision,
        modelId: resolvedModelId,
        providerCalled: true,
        usageKind: result.usageKind,
        acpContinuationMode: result.continuationMode,
        ...(result.bindingRefId === undefined ? {} : { acpBindingRefId: result.bindingRefId }),
        ...(result.bindingRevision === undefined
          ? {}
          : { acpBindingRevision: result.bindingRevision }),
        ...(resumeContext === undefined ? {} : { resumeContext }),
        transferSummary: transferGuard.getSummary(),
        ...(usageSummary === undefined ? {} : { usageSummary }),
      });
    }

    upstreamDispatched = result.dispatchStarted;
    const mapped = mapRemoteAcpErrorToTurnFailure(result.code, result.message);
    runOutcome = mapped.kind === 'cancelled' ? 'cancelled' : 'failed';
    acceptControllerState(
      runOutcome === 'cancelled' ? 'cancelled' : 'failed',
      mapped.kind === 'cancelled' ? 'JOY_AGENT_ABORTED' : undefined,
    );
    const usageSummary = upstreamDispatched
      ? recordLedgerUsage(
          input.usageLedger,
          runId,
          routeInfo,
          input.approvedRoute.modelId,
          runOutcome,
          now(),
        )
      : undefined;
    return Object.freeze({
      ok: false,
      kind: mapped.kind,
      code: mapped.code,
      message: mapped.message,
      ...(typeof result.hostSummary === 'string' ? { hostSummary: result.hostSummary } : {}),
      runId,
      runEpoch: input.epoch,
      baseRevision,
      providerCalled: upstreamDispatched,
      ...(resumeContext === undefined ? {} : { resumeContext }),
      transferSummary: transferGuard.getSummary(),
      ...(usageSummary === undefined ? {} : { usageSummary }),
    });
  } catch {
    // Ambiguous IPC/process failure after calling execute: mark providerCalled true so
    // coordinator blocks automatic resubmission.
    upstreamDispatched = true;
    const aborted = isSignalAborted();
    runOutcome = aborted ? 'cancelled' : 'failed';
    acceptControllerState(
      aborted ? 'cancelled' : 'failed',
      aborted ? 'JOY_AGENT_ABORTED' : undefined,
    );
    const usageSummary = recordLedgerUsage(
      input.usageLedger,
      runId,
      routeInfo,
      input.approvedRoute.modelId,
      runOutcome,
      now(),
    );
    return Object.freeze({
      ok: false,
      kind: aborted ? 'cancelled' : 'failed',
      code: aborted ? 'JOY_AGENT_ABORTED' : 'JOY_AGENT_PROVIDER_UNAVAILABLE',
      message: aborted ? 'JOY ACP run cancelled.' : 'JOY ACP run failed safely.',
      runId,
      runEpoch: input.epoch,
      baseRevision,
      providerCalled: true,
      ...(resumeContext === undefined ? {} : { resumeContext }),
      transferSummary: transferGuard.getSummary(),
      ...(usageSummary === undefined ? {} : { usageSummary }),
    });
  } finally {
    input.signal?.removeEventListener('abort', handleAbort);
    if (upstreamDispatched && input.usageLedger !== undefined) {
      const existing = input.usageLedger.getRunSummary(runId);
      if (existing.records.length === 0) {
        recordLedgerUsage(
          input.usageLedger,
          runId,
          routeInfo,
          input.approvedRoute.modelId,
          runOutcome,
          now(),
        );
      }
    }
  }
}

function mapRemoteAcpErrorToTurnFailure(
  code: Extract<DesktopTelegramRemoteAcpExecuteResult, { readonly ok: false }>['code'],
  message: string,
): {
  readonly kind: 'refused' | 'cancelled' | 'failed';
  readonly code: JoyCodeConversationTurnRefusalCode | JoyAgentErrorCode | 'UNEXPECTED_RESULT';
  readonly message: string;
} {
  const safeMessage =
    message.trim().length > 0 ? message.trim() : 'Remote ACP continuation failed safely.';
  switch (code) {
    case 'CANCELLED':
      return { kind: 'cancelled', code: 'JOY_AGENT_ABORTED', message: safeMessage };
    case 'LOCAL_ONLY_POLICY':
      return { kind: 'refused', code: 'LOCAL_ONLY_POLICY', message: safeMessage };
    case 'MODEL_UNAVAILABLE':
      return { kind: 'refused', code: 'MODEL_MISMATCH', message: safeMessage };
    case 'GRANT_REVOKED':
    case 'STALE_GENERATION':
    case 'UNAUTHORIZED':
      return { kind: 'refused', code: 'ROUTE_NOT_APPROVED', message: safeMessage };
    case 'RESUME_FAILED':
      return { kind: 'failed', code: 'ACP_RESUME_FAILED', message: safeMessage };
    case 'BUSY':
      return { kind: 'refused', code: 'ACP_BUSY', message: safeMessage };
    case 'EMPTY_RESPONSE':
      return { kind: 'failed', code: 'UNEXPECTED_RESULT', message: safeMessage };
    case 'TIMED_OUT':
    case 'TIMEOUT':
    case 'INTERNAL_ERROR':
    default:
      return { kind: 'failed', code: 'JOY_AGENT_PROVIDER_UNAVAILABLE', message: safeMessage };
  }
}
