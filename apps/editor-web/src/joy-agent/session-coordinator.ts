import {
  isJoyCodeProjectSessionContract,
  type JoyCodeProjectSession,
  type JoyCodeProjectSessionContract,
} from '@joy-media/project-persistence';
import type { JoyCodePublicEvent } from '@joy-media/joy-agent-engine/parts';
import type { ProjectWriterHandle, ProjectWriterStorage } from '../project-writer.js';
import type { JoyCodeMessage, JoyCodeMessagePart } from '../joy-code-history.js';
import {
  createJoyCodeConversation,
  loadJoyCodeConversation,
  saveJoyCodeConversation,
  type JoyCodeConversation,
} from '../joy-code-conversation.js';
import {
  activateJoyCodeProjectSession,
  appendJoyCodeSessionMessage,
  appendJoyCodeSessionPublicEvents,
  archiveJoyCodeProjectSession,
  branchJoyCodeProjectSession,
  createJoyCodeProjectSession,
  createJoyCodeSessionProject,
  deleteJoyCodeProjectSession,
  joyCodeLocalSessionIndexKey,
  loadJoyCodeLocalSessionProject,
  renameJoyCodeProjectSession,
  restoreJoyCodeProjectSession,
  restoreJoyCodeProjectSessionTitle,
  saveJoyCodeLocalSessionProject,
  updateJoyCodeSessionConversation,
  updateJoyCodeSessionDraftForSession,
} from '../joy-code-session-project.js';
import {
  JOY_CODE_TURN_REQUIRED_RECEIPTS,
  checkJoyCodeProjectTurnCapacity,
  commitJoyCodeProjectWithExactRetry,
  createJoyCodeTurnPersistenceIds,
  hasSufficientReceiptCapacity,
  mapContractProjectId,
  type JoyCodeProjectExactCommitResult,
  type JoyCodeProjectSessionNativeHost,
  type JoyCodeSessionReceiptCapacity,
  type JoyCodeTurnPersistenceIds,
} from '../joy-code-session-native-adapter.js';
import type { JoyAgentBudgetPolicyInput } from '@joy-media/joy-agent-engine';
import type { AgentPolicyPreferences } from '../agent-policy-settings.js';
import type { EditorSession } from '../editor-session.js';
import {
  isApprovedAcpConversationRoute,
  MAX_CONVERSATION_TURN_PROMPT_CHARS,
  resolveConversationUsageRouteInfo,
  runHeadlessAcpTurn,
  runHeadlessJoyCodeTurn,
  validateLiveAcpRouteSelection,
  type AcpTurnSelectionSnapshot,
  type ActiveConversationConnectionRoute,
  type ApprovedConversationRoute,
  type JoyCodeConversationTurnOutcome,
  type JoyCodeConversationTurnRefusalCode,
  type RemoteAcpTurnAuthorization,
  type RemoteAcpTurnBroker,
} from './conversation-turn.js';
import type { JoyAgentCancelAcknowledgement, JoyAgentEngineClient } from './engine-client.js';
import { containsCredentialLikeSecret } from './resume-context.js';
import type { JoyAgentRunController } from './run-controller.js';
import type { AgentRunUsageLedger, TransferControlGuard } from './transfer-controls.js';
import {
  createJoyCodeTurnLeaseRegistry,
  isValidJoyCodeSessionScope,
  sameJoyCodeSessionScope,
  type JoyCodeSessionScope,
  type JoyCodeTurnLease,
  type JoyCodeTurnLeaseReleaseResult,
  type JoyCodeTurnOrigin,
  type JoyCodeTurnOutcome,
} from './turn-lease.js';

export type JoyCodeReceiptCapacity = JoyCodeSessionReceiptCapacity;

export interface JoyCodeRemoteTextTurnInput {
  readonly scope: JoyCodeSessionScope;
  readonly requestId: string;
  readonly prompt: string;
  readonly editorSession: EditorSession;
  readonly engineClient: JoyAgentEngineClient | undefined;
  readonly settings: AgentPolicyPreferences;
  readonly approvedRoute: ApprovedConversationRoute | undefined;
  readonly activeConnectionRoute?: ActiveConversationConnectionRoute | undefined;
  readonly getActiveConnectionRoute?: () => ActiveConversationConnectionRoute | undefined;
  readonly verifyBeforeDispatch?: () =>
    { readonly ok: true } | { readonly ok: false; readonly code: string; readonly message: string };
  readonly acpSelection?: AcpTurnSelectionSnapshot | null | undefined;
  readonly getAcpSelection?: () => AcpTurnSelectionSnapshot | null;
  readonly acpBroker?: RemoteAcpTurnBroker | undefined;
  readonly acpAuthorization?: RemoteAcpTurnAuthorization | undefined;
  readonly usageLedger?: AgentRunUsageLedger | undefined;
  readonly runController?: JoyAgentRunController | undefined;
  readonly budgetPolicy?: JoyAgentBudgetPolicyInput | undefined;
  readonly transferGuard?: TransferControlGuard | undefined;
  readonly signal?: AbortSignal | undefined;
  readonly persistenceIds?: JoyCodeTurnPersistenceIds | undefined;
  /** Minimal read-only composition snapshot JSON passed ONLY for timeline-editing ACP shares. */
  readonly compositionSnapshotJson?: string | undefined;
  /**
   * Optional post-model hook for timeline-editing shares. May convert a structured edit_plan into a
   * staged proposal (deferring Stage 2 terminal assistant save until approval/rejection) or return
   * a normal answer/clarification text for immediate Stage 2 persistence.
   */
  readonly resolveEditTurnOutput?: (input: {
    readonly rawText: string;
    readonly runId: string;
    readonly epoch: number;
    readonly userMessageId: string;
    readonly terminalMessageId: string;
    readonly terminalOperationId: string;
  }) =>
    | Promise<
        | {
            readonly kind: 'text';
            readonly detail: 'answer' | 'clarification';
            readonly text: string;
          }
        | { readonly kind: 'proposal-staged'; readonly proposalId: string }
      >
    | { readonly kind: 'text'; readonly detail: 'answer' | 'clarification'; readonly text: string }
    | { readonly kind: 'proposal-staged'; readonly proposalId: string };
  readonly onStage?: (stage: {
    readonly stage: 'user-saved' | 'dispatch-started' | 'reply-saved';
    readonly runId: string;
    readonly epoch: number;
    readonly userMessageId: string;
    readonly terminalMessageId?: string;
    readonly terminalOperationId?: string;
    readonly indexRevision?: string;
    readonly savedOutcomeKind?: 'answer' | 'refusal' | 'interruption' | 'committed-edit';
  }) => void;
  readonly onPhase?: (phase: 'connecting' | 'thinking' | 'planning') => void;
  readonly onCancelAck?: (ack: JoyAgentCancelAcknowledgement) => void;
}

export type JoyCodeRemoteTextTurnOutcome =
  | {
      readonly ok: true;
      readonly kind: 'answer' | 'clarification';
      readonly text: string;
      readonly runId: string;
      readonly epoch: number;
      readonly projectId: string;
      readonly sessionId: string;
      readonly userMessageId: string;
      readonly terminalMessageId: string;
      readonly indexRevision?: string;
      readonly providerCalled: boolean;
      readonly fromContextBudget?: true;
      readonly acpContinuationMode?: 'exact' | 'history';
      readonly acpBindingRefId?: string;
      readonly acpBindingRevision?: number;
      readonly turnOutcome: Extract<JoyCodeConversationTurnOutcome, { readonly ok: true }>;
    }
  | {
      readonly ok: true;
      readonly kind: 'edit-proposed';
      readonly text: string;
      readonly proposalId: string;
      readonly runId: string;
      readonly epoch: number;
      readonly projectId: string;
      readonly sessionId: string;
      readonly userMessageId: string;
      readonly terminalMessageId: string;
      readonly terminalOperationId: string;
      readonly providerCalled: boolean;
      readonly acpContinuationMode?: 'exact' | 'history';
      readonly acpBindingRefId?: string;
      readonly acpBindingRevision?: number;
      readonly turnOutcome: Extract<JoyCodeConversationTurnOutcome, { readonly ok: true }>;
    }
  | {
      readonly ok: false;
      readonly reason:
        | JoyCodeAdmissionDeniedReason
        | 'credential-detected'
        | 'invalid-prompt'
        | 'turn-refused'
        | 'turn-failed'
        | 'turn-cancelled'
        | 'user-save-failed'
        | 'terminal-save-failed';
      readonly code?: string;
      readonly message: string;
      readonly hostSummary?: string;
      readonly runId?: string;
      readonly epoch?: number;
      readonly userSaved: boolean;
      readonly userMessageId?: string;
      readonly terminalSaved: boolean;
      readonly terminalMessageId?: string;
      readonly providerCalled: boolean;
      readonly autoResubmitBlocked: boolean;
      readonly receiptCapacity?: JoyCodeReceiptCapacity;
      readonly turnOutcome?: JoyCodeConversationTurnOutcome;
    };

export interface JoyCodeDesktopAttentionState {
  readonly hasPendingApproval: boolean;
  readonly hasPendingPreview: boolean;
  readonly hasActiveAttachmentIntake: boolean;
}

export type JoyCodeNativeSessionMode =
  'browser-only' | 'loading' | 'ready' | 'corrupt' | 'unavailable' | 'conflict';

export type JoyCodeAdmissionDeniedReason =
  | 'disposed'
  | 'writer-inactive'
  | 'scope-mismatch'
  | 'session-mismatch'
  | 'switching'
  | 'busy'
  | 'archived'
  | 'missing-session'
  | 'origin-forbidden'
  | 'native-loading'
  | 'native-unavailable'
  | 'native-writes-blocked'
  | 'insufficient-receipt-capacity'
  | 'invalid-request'
  | 'commit-failed'
  | 'stale-lease';

export interface JoyCodeCommitResult {
  readonly ok: boolean;
  readonly indexRevision?: string;
  readonly code?: string;
}

export type JoyCodeBeginTurnResult =
  | { readonly ok: true; readonly lease: JoyCodeTurnLease }
  | {
      readonly ok: false;
      readonly reason: JoyCodeAdmissionDeniedReason;
      readonly activeLease?: JoyCodeTurnLease;
    };

export type JoyCodeAppendResult =
  | {
      readonly ok: true;
      readonly messageId: string;
      readonly committed: Promise<JoyCodeCommitResult>;
    }
  | { readonly ok: false; readonly reason: JoyCodeAdmissionDeniedReason };

export type JoyCodeSessionSelectResult =
  | {
      readonly ok: true;
      readonly activeSessionId: string;
      readonly contract: JoyCodeProjectSessionContract;
    }
  | {
      readonly ok: false;
      readonly reason: JoyCodeAdmissionDeniedReason;
      readonly message?: string;
    };

export type JoyCodeNativeRecoveryResult =
  { readonly ok: true } | { readonly ok: false; readonly notice?: string };

export interface JoyCodeScopedMessageInput {
  readonly id?: string;
  readonly role: 'user' | 'assistant';
  readonly body: string;
  readonly createdAt?: string;
  readonly failureKey?: string;
  readonly parts?: readonly JoyCodeMessagePart[];
}

export interface JoyCodeSessionCoordinatorSnapshot {
  readonly version: 1;
  readonly browserProjectId: string;
  readonly catalogProjectId: string;
  readonly scopeEpoch: number;
  readonly disposed: boolean;
  readonly contract: JoyCodeProjectSessionContract;
  readonly activeSessionId: string;
  readonly activeSession: JoyCodeProjectSession;
  readonly activeConversation: JoyCodeConversation;
  readonly activeDraft: string;
  readonly transitioning: boolean;
  readonly nativeMode: JoyCodeNativeSessionMode;
  readonly nativeReady: boolean;
  readonly nativeWritesBlocked: boolean;
  readonly nativeRecoveryAvailable: boolean;
  readonly persistenceNotice?: string;
  readonly recoveryNotice?: string;
  readonly autoResubmitBlocked: boolean;
  readonly activeTurn?: JoyCodeTurnLease;
  readonly lastTurnOutcome?: {
    readonly leaseId: string;
    readonly runId: string;
    readonly epoch: number;
    readonly outcome: JoyCodeTurnOutcome;
    readonly at: string;
  };
  readonly receiptCapacity?: JoyCodeReceiptCapacity;
}

export interface JoyCodeSessionCoordinatorOptions {
  readonly browserProjectId: string;
  readonly catalogProjectId?: string;
  readonly storage: ProjectWriterStorage;
  readonly writer?: Pick<ProjectWriterHandle, 'fence' | 'assertActive'>;
  readonly initialSessionId?: string;
  readonly nativeProjectSessionHostFactory?: () => Promise<
    JoyCodeProjectSessionNativeHost | undefined
  >;
  readonly makeSessionId?: () => string;
  readonly makeEventId?: () => string;
  readonly makeMessageId?: () => string;
  readonly makeOperationId?: () => string;
  readonly makeIndexRevision?: () => string;
  readonly now?: () => string;
  /**
   * When false, the constructor stays pure (no storage writes or native hydration) until
   * `start()` is invoked from an effect. Defaults to true for non-React callers.
   */
  readonly autoStart?: boolean;
}

export interface JoyCodeSessionSelectOptions {
  readonly onBeforeLocalSwitch?: (reason: string) => void;
}

export interface JoyCodeBeginTurnOptions {
  readonly runId?: string;
  readonly requiredReceiptCapacity?: number;
}

export interface JoyCodeSessionCoordinator {
  getSnapshot(): JoyCodeSessionCoordinatorSnapshot;
  subscribe(listener: () => void): () => void;
  getVerifiedScope(sessionId?: string): JoyCodeSessionScope | undefined;
  waitForNativeReady(): Promise<void>;
  flushNativeCommits(): Promise<void>;
  setDesktopAttentionState(state: JoyCodeDesktopAttentionState): void;
  registerTurnCancelHandler(
    lease: JoyCodeTurnLease,
    onCancel: (reason: string) => void,
  ): () => void;

  select(
    scope: JoyCodeSessionScope,
    targetId: string,
    origin: JoyCodeTurnOrigin,
    options?: JoyCodeSessionSelectOptions,
  ): Promise<JoyCodeSessionSelectResult>;
  beginTurn(
    scope: JoyCodeSessionScope,
    origin: JoyCodeTurnOrigin,
    requestId: string,
    options?: JoyCodeBeginTurnOptions,
  ): JoyCodeBeginTurnResult;
  append(lease: JoyCodeTurnLease, message: JoyCodeScopedMessageInput): JoyCodeAppendResult;
  finish(lease: JoyCodeTurnLease, outcome: JoyCodeTurnOutcome): JoyCodeTurnLeaseReleaseResult;
  cancel(
    lease: JoyCodeTurnLease,
    options?: { readonly origin?: JoyCodeTurnOrigin; readonly reason?: string },
  ): JoyCodeTurnLeaseReleaseResult;
  runRemoteTextTurn(input: JoyCodeRemoteTextTurnInput): Promise<JoyCodeRemoteTextTurnOutcome>;
  /**
   * Persists the single terminal assistant outcome row for a deferred remote edit proposal
   * once it is committed, rejected, expired, or stale — guaranteeing 1 user row + 1 terminal
   * assistant row with zero duplicate writes or second model call.
   */
  recordDeferredRemoteTerminalOutcome(input: {
    readonly scope: JoyCodeSessionScope;
    readonly messageId: string;
    readonly operationId: string;
    readonly body: string;
  }): Promise<{ readonly ok: boolean; readonly indexRevision?: string }>;

  isLeaseCurrent(lease: JoyCodeTurnLease): boolean;
  appendPublicEvents(
    lease: JoyCodeTurnLease,
    events: readonly JoyCodePublicEvent[],
    at: string,
  ): boolean;
  updateConversationForLease(
    lease: JoyCodeTurnLease,
    updater: (conversation: JoyCodeConversation) => JoyCodeConversation,
  ): boolean;

  noteDraftInput(text: string): number;
  getLiveDraft(): { readonly text: string; readonly epoch: number };
  flushDraft(text?: string): boolean;
  updateConversationScoped(
    scope: JoyCodeSessionScope,
    updater: (conversation: JoyCodeConversation) => JoyCodeConversation,
  ): boolean;

  createSession(
    scope: JoyCodeSessionScope,
    origin: JoyCodeTurnOrigin,
    options?: JoyCodeSessionSelectOptions,
  ): Promise<JoyCodeSessionSelectResult>;
  branchSession(
    scope: JoyCodeSessionScope,
    upToMessageId: string,
    origin: JoyCodeTurnOrigin,
    options?: JoyCodeSessionSelectOptions,
  ): Promise<JoyCodeSessionSelectResult>;
  renameSession(
    scope: JoyCodeSessionScope,
    targetSessionId: string,
    title: string,
    origin: JoyCodeTurnOrigin,
  ): Promise<JoyCodeSessionSelectResult>;
  restoreSessionTitle(
    scope: JoyCodeSessionScope,
    targetSessionId: string,
    previousTitle: string | undefined,
    origin: JoyCodeTurnOrigin,
  ): Promise<JoyCodeSessionSelectResult>;
  archiveSession(
    scope: JoyCodeSessionScope,
    targetSessionId: string,
    origin: JoyCodeTurnOrigin,
    options?: JoyCodeSessionSelectOptions,
  ): Promise<JoyCodeSessionSelectResult>;
  restoreSession(
    scope: JoyCodeSessionScope,
    targetSessionId: string,
    origin: JoyCodeTurnOrigin,
  ): Promise<JoyCodeSessionSelectResult>;
  deleteSession(
    scope: JoyCodeSessionScope,
    targetSessionId: string,
    origin: JoyCodeTurnOrigin,
    options?: JoyCodeSessionSelectOptions,
  ): Promise<JoyCodeSessionSelectResult>;
  recoverNativeSessions(
    scope: JoyCodeSessionScope,
    options?: {
      readonly currentDraft?: string;
      readonly isBusy?: boolean;
      readonly onBeforeRecover?: () => void;
    },
  ): Promise<JoyCodeNativeRecoveryResult>;
  /**
   * Re-reads the latest native session head, merges any unsaved local messages
   * preserved in memory/storage, rebases `nativeIndexRevision`, commits cleanly,
   * and clears save-conflict deadlocks (`BUG-DESKTOP-v123-10`).
   */
  retryNativeSync(): Promise<JoyCodeNativeRecoveryResult>;
  /**
   * Reloads the native session record while preserving any unsaved local
   * messages not yet present on the server (`BUG-DESKTOP-v123-10`).
   */
  reloadNativeSessions(): Promise<JoyCodeNativeRecoveryResult>;

  /** Idempotently activates initial storage persistence and native hydration (no-op if disposed). */
  start(): void;
  dispose(): void;
}

let nextNativeHostSerial = 0;

/**
 * Project-lifetime session authority shared by the desktop JoyCode panel and
 * remote channel bridges (such as Telegram in Phase B).
 *
 * Owns load, reconciliation, confirmed local mirror, serialized project-wide
 * native CAS commit queue, turn lease admission, scoped appends, and draft-
 * preserving session transitions.
 */
export function createJoyCodeSessionCoordinator(
  options: JoyCodeSessionCoordinatorOptions,
): JoyCodeSessionCoordinator {
  const { browserProjectId, storage, writer, nativeProjectSessionHostFactory } = options;
  const now = options.now ?? (() => new Date().toISOString());
  const makeSessionId =
    options.makeSessionId ??
    (() =>
      globalThis.crypto?.randomUUID?.() ??
      `session-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
  const makeEventId =
    options.makeEventId ??
    (() =>
      `event-${globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random().toString(36).slice(2)}`}`);
  const makeMessageId =
    options.makeMessageId ??
    (() =>
      `message-${globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random().toString(36).slice(2)}`}`);
  const makeOperationId =
    options.makeOperationId ??
    (() =>
      `joy-code-operation-${globalThis.crypto?.randomUUID?.() ?? Math.random().toString(36).slice(2)}`);
  const makeIndexRevision =
    options.makeIndexRevision ??
    (() =>
      `joy-code-index-${Date.now()}-${globalThis.crypto?.randomUUID?.() ?? Math.random().toString(36).slice(2)}`);

  const turnLeases = createJoyCodeTurnLeaseRegistry();
  const listeners = new Set<() => void>();
  const cancelHandlers = new Map<string, (reason: string) => void>();
  const drainingCancelHandlers = new Map<string, (reason: string) => void>();
  const cancellingLeaseIds = new Set<string>();

  let verifiedCatalogProjectId = options.catalogProjectId ?? browserProjectId;
  let disposed = false;
  let started = false;
  let scopeEpoch = 1;
  let transitioning = false;

  let contract: JoyCodeProjectSessionContract = loadInitialContract(
    storage,
    browserProjectId,
    options.initialSessionId,
    makeSessionId,
    now,
  );
  let localSessionIndexRaw = readLocalSessionIndexRaw(storage, browserProjectId);
  let liveDraft = getActiveSession(contract, storage, browserProjectId, now).draft ?? '';
  let draftEditEpoch = 0;

  let nativeSessionHost: JoyCodeProjectSessionNativeHost | undefined;
  let nativeRecoveryHost: JoyCodeProjectSessionNativeHost | undefined;
  let nativeHostId: string | undefined;
  let nativeIndexRevision: string | null | undefined;
  let nativeLastCommitted: string | undefined;
  let nativeCommitQueue: Promise<void> = Promise.resolve();
  let nativeWritesBlocked = false;
  let nativeReady = nativeProjectSessionHostFactory === undefined;
  let nativeMode: JoyCodeNativeSessionMode =
    nativeProjectSessionHostFactory === undefined ? 'browser-only' : 'loading';
  let nativeRecoveryAvailable = false;
  let persistenceNotice: string | undefined;
  let recoveryNotice: string | undefined;
  let autoResubmitBlocked = false;
  let receiptCapacity: JoyCodeReceiptCapacity | undefined;
  let lastTurnOutcome: JoyCodeSessionCoordinatorSnapshot['lastTurnOutcome'];

  let desktopAttention: JoyCodeDesktopAttentionState = {
    hasPendingApproval: false,
    hasPendingPreview: false,
    hasActiveAttachmentIntake: false,
  };

  let resolveNativeReady!: () => void;
  const nativeReadyPromise = new Promise<void>((resolve) => {
    resolveNativeReady = resolve;
  });
  if (nativeReady) resolveNativeReady();

  const isWriterActive = (): boolean => {
    if (writer === undefined) return true;
    try {
      writer.assertActive();
      return true;
    } catch {
      return false;
    }
  };

  const buildSnapshot = (): JoyCodeSessionCoordinatorSnapshot => {
    const activeSession = getActiveSession(contract, storage, browserProjectId, now);
    const activeTurn = turnLeases.getActiveForProject(verifiedCatalogProjectId, browserProjectId);
    return Object.freeze({
      version: 1 as const,
      browserProjectId,
      catalogProjectId: verifiedCatalogProjectId,
      scopeEpoch,
      disposed,
      contract,
      activeSessionId: contract.activeSessionId,
      activeSession,
      activeConversation: activeSession.conversation,
      activeDraft: activeSession.draft ?? '',
      transitioning,
      nativeMode,
      nativeReady,
      nativeWritesBlocked,
      nativeRecoveryAvailable,
      autoResubmitBlocked,
      ...(persistenceNotice === undefined ? {} : { persistenceNotice }),
      ...(recoveryNotice === undefined ? {} : { recoveryNotice }),
      ...(activeTurn === undefined ? {} : { activeTurn }),
      ...(lastTurnOutcome === undefined ? {} : { lastTurnOutcome }),
      ...(receiptCapacity === undefined ? {} : { receiptCapacity }),
    });
  };

  let snapshot = buildSnapshot();

  const publish = (): void => {
    snapshot = buildSnapshot();
    for (const listener of listeners) listener();
  };

  const persistLocalSessionContract = (
    record: JoyCodeProjectSessionContract,
    nativeMirror = false,
  ): void => {
    if (!isWriterActive()) throw new Error('project writer is no longer active');
    localSessionIndexRaw = saveJoyCodeLocalSessionProject(
      storage,
      browserProjectId,
      record,
      localSessionIndexRaw,
      nativeMirror,
    );
  };

  const persistSessionAutosaveLocally = (record: JoyCodeProjectSessionContract): void => {
    if (!isWriterActive()) return;
    if (
      nativeSessionHost === undefined &&
      (nativeProjectSessionHostFactory === undefined || nativeReady)
    ) {
      persistLocalSessionContract(record, false);
    }
  };

  const mirrorConfirmedSession = (record: JoyCodeProjectSessionContract): void => {
    const confirmed =
      nativeSessionHost !== undefined && nativeLastCommitted === JSON.stringify(record);
    try {
      persistLocalSessionContract(record, confirmed);
    } catch (error) {
      if (!confirmed) throw error;
      persistenceNotice =
        'The native session was saved. The local session copy could not be updated and is preserved.';
      publish();
    }
  };

  const commitNativeSessionContract = (
    record: JoyCodeProjectSessionContract,
    commitOptions?: { readonly mirrorIfCurrent?: boolean; readonly operationId?: string },
  ): Promise<JoyCodeCommitResult> => {
    const host = nativeSessionHost;
    if (host === undefined) {
      if (nativeProjectSessionHostFactory !== undefined && !nativeReady) {
        return Promise.resolve({ ok: false, code: 'NATIVE_LOADING' });
      }
      return Promise.resolve({ ok: true });
    }
    const serialized = JSON.stringify(record);
    let result: JoyCodeCommitResult = { ok: false, code: 'COMMIT_FAILED' };
    const operation = nativeCommitQueue
      .catch(() => undefined)
      .then(async () => {
        if (disposed) {
          result = { ok: false, code: 'DISPOSED' };
          throw new Error('coordinator disposed');
        }
        if (!isWriterActive()) {
          result = { ok: false, code: 'WRITER_INACTIVE' };
          throw new Error('project writer is no longer active');
        }
        if (nativeWritesBlocked) {
          result = { ok: false, code: 'NATIVE_WRITES_BLOCKED' };
          throw new Error('native session writes are blocked');
        }
        if (nativeSessionHost !== host) {
          result = { ok: false, code: 'SCOPE_CHANGED' };
          throw new Error('native session scope changed');
        }
        if (serialized === nativeLastCommitted) {
          result = {
            ok: true,
            ...(typeof nativeIndexRevision === 'string'
              ? { indexRevision: nativeIndexRevision }
              : {}),
          };
          if (
            commitOptions?.mirrorIfCurrent === true &&
            !transitioning &&
            record === contract &&
            serialized !== localSessionIndexRaw
          ) {
            try {
              persistLocalSessionContract(record, true);
            } catch {
              persistenceNotice =
                'The native session was saved. The local session copy could not be updated and is preserved.';
              publish();
            }
          }
          return;
        }
        const expectedIndexRevision = nativeIndexRevision;
        if (expectedIndexRevision === undefined) {
          result = { ok: false, code: 'NATIVE_NOT_LOADED' };
          throw new Error('native session index is not loaded');
        }
        const nextIndexRevision = makeIndexRevision();
        const opId = commitOptions?.operationId ?? makeOperationId();
        let response: unknown;
        // BUG-DESKTOP-v123-10 / BUG-P11-JC-14: A live joy_edit burst or autosave can advance
        // projectRevision (stale-project) or briefly hold SQLite write locks (STORAGE_UNAVAILABLE)
        // without changing indexRevision; retry boundedly against the fresh head while keeping
        // genuine competing-writer `stale` / `conflict` / `RECEIPT_LIMIT_REACHED` fail-closed.
        for (let attempt = 0; attempt < 5; attempt += 1) {
          response = await host.commitProject({
            expectedIndexRevision,
            indexRevision: nextIndexRevision,
            operationId: opId,
            record,
          });
          if (disposed || !isWriterActive() || nativeSessionHost !== host) {
            result = { ok: false, code: 'SCOPE_CHANGED' };
            throw new Error('native session scope changed');
          }
          if (isRecord(response) && response.status === 'stale-project' && attempt < 4) {
            continue;
          }
          if (
            isRecord(response) &&
            response.status === 'unavailable' &&
            response.code === 'STORAGE_UNAVAILABLE' &&
            attempt < 3
          ) {
            await new Promise<void>((resolveDelay) => setTimeout(resolveDelay, 20 * (attempt + 1)));
            if (disposed || !isWriterActive() || nativeSessionHost !== host) {
              result = { ok: false, code: 'SCOPE_CHANGED' };
              throw new Error('native session scope changed');
            }
            continue;
          }
          break;
        }
        const nextCapacity = extractReceiptCapacity(response);
        if (nextCapacity !== undefined) receiptCapacity = nextCapacity;
        if (
          isRecord(response) &&
          response.status === 'unavailable' &&
          response.code === 'RECEIPT_LIMIT_REACHED'
        ) {
          result = { ok: false, code: 'RECEIPT_LIMIT_REACHED' };
          throw new Error('JOY_CODE_SESSION_RECEIPT_LIMIT_REACHED');
        }
        if (isRecord(response) && response.status === 'invalid-record') {
          result = { ok: false, code: 'INVALID_RECORD' };
          throw new Error('JOY_CODE_SESSION_INVALID_RECORD');
        }
        if (
          !isRecord(response) ||
          (response.status !== 'committed' && response.status !== 'replayed') ||
          response.indexRevision !== nextIndexRevision
        ) {
          result = { ok: false, code: 'CAS_FAILED' };
          throw new Error('native session compare-and-swap did not commit');
        }
        nativeIndexRevision = nextIndexRevision;
        nativeLastCommitted = serialized;
        persistenceNotice = undefined;
        if (nextCapacity !== undefined) {
          receiptCapacity = nextCapacity;
        } else if (receiptCapacity !== undefined && response.status === 'committed') {
          receiptCapacity = Object.freeze({
            used: Math.min(receiptCapacity.limit, receiptCapacity.used + 1),
            limit: receiptCapacity.limit,
            remaining: Math.max(0, receiptCapacity.remaining - 1),
          });
        }
        result = { ok: true, indexRevision: nextIndexRevision };
        if (
          commitOptions?.mirrorIfCurrent === true &&
          !transitioning &&
          record === contract &&
          serialized !== localSessionIndexRaw
        ) {
          try {
            persistLocalSessionContract(record, true);
          } catch {
            persistenceNotice =
              'The native session was saved. The local session copy could not be updated and is preserved.';
          }
        }
        publish();
      });
    nativeCommitQueue = operation;
    return operation.then(
      () => result,
      (error: unknown) => {
        if (!disposed && nativeSessionHost === host && isWriterActive()) {
          // BUG-DESKTOP-v123-10: Persist the active in-memory contract (which includes
          // already-appended unsaved assistant replies, without committing aborted
          // speculative session switches/creations) locally with nativeMirror=false.
          try {
            localSessionIndexRaw = saveJoyCodeLocalSessionProject(
              storage,
              browserProjectId,
              contract,
              undefined,
              false,
            );
          } catch {
            // Keep preserved in memory if browser storage is unavailable.
          }
          nativeWritesBlocked = true;
          persistenceNotice =
            error instanceof Error && error.message === 'JOY_CODE_SESSION_RECEIPT_LIMIT_REACHED'
              ? 'Native session save reached the 256-receipt project limit. Prior receipts and your local session copy are preserved; further native writes are blocked.'
              : error instanceof Error && error.message === 'JOY_CODE_SESSION_INVALID_RECORD'
                ? 'Native session save rejected an oversized or invalid record. Your current session stays open in memory.'
                : 'Native session save conflicted or failed. Your local session copy is preserved; reload before retrying.';
          publish();
        }
        return result;
      },
    );
  };

  const getVerifiedScope = (sessionId?: string): JoyCodeSessionScope | undefined => {
    if (disposed || !isWriterActive()) return undefined;
    const resolvedSessionId = sessionId ?? contract.activeSessionId;
    if (!contract.sessions.some((entry) => entry.id === resolvedSessionId)) return undefined;
    return Object.freeze({
      catalogProjectId: verifiedCatalogProjectId,
      browserProjectId,
      sessionId: resolvedSessionId,
      scopeEpoch,
      ...(writer === undefined ? {} : { writerFence: writer.fence }),
      ...(nativeHostId === undefined ? {} : { nativeHostId }),
    });
  };

  const verifyScope = (
    scope: JoyCodeSessionScope,
    options?: { readonly requireActiveSession?: boolean },
  ): JoyCodeAdmissionDeniedReason | undefined => {
    if (disposed) return 'disposed';
    if (!isWriterActive()) return 'writer-inactive';
    if (!isValidJoyCodeSessionScope(scope)) return 'scope-mismatch';
    const expected = getVerifiedScope(scope.sessionId);
    if (expected === undefined) return 'session-mismatch';
    if (!sameJoyCodeSessionScope(scope, expected)) return 'scope-mismatch';
    if (options?.requireActiveSession !== false && scope.sessionId !== contract.activeSessionId)
      return 'session-mismatch';
    return undefined;
  };

  const isDesktopAttentionBusy = (): boolean =>
    desktopAttention.hasPendingApproval ||
    desktopAttention.hasPendingPreview ||
    desktopAttention.hasActiveAttachmentIntake;

  const checkWriteReadiness = (
    origin: JoyCodeTurnOrigin,
  ): JoyCodeAdmissionDeniedReason | undefined => {
    if (nativeProjectSessionHostFactory !== undefined && !nativeReady) return 'native-loading';
    if (origin === 'remote') {
      if (nativeWritesBlocked) return 'native-writes-blocked';
      if (nativeProjectSessionHostFactory !== undefined && nativeSessionHost === undefined)
        return 'native-unavailable';
      if (nativeSessionHost === undefined && nativeMode !== 'browser-only')
        return 'native-unavailable';
      return undefined;
    }
    if (nativeSessionHost !== undefined && nativeWritesBlocked) return 'native-writes-blocked';
    return undefined;
  };

  const isLeaseCurrent = (lease: JoyCodeTurnLease): boolean => {
    if (disposed || transitioning || !isWriterActive()) return false;
    if (!turnLeases.isCurrent(lease)) return false;
    const currentScope = getVerifiedScope(contract.activeSessionId);
    if (currentScope === undefined) return false;
    return sameJoyCodeSessionScope(lease.scope, currentScope);
  };

  const scheduleAutoCommit = (
    record: JoyCodeProjectSessionContract,
    operationId?: string,
  ): Promise<JoyCodeCommitResult> => {
    if (
      nativeSessionHost !== undefined &&
      nativeIndexRevision !== undefined &&
      !nativeWritesBlocked
    ) {
      return commitNativeSessionContract(record, {
        mirrorIfCurrent: true,
        ...(operationId === undefined ? {} : { operationId }),
      });
    }
    return Promise.resolve({ ok: true });
  };

  const contractWithCurrentDraft = (): JoyCodeProjectSessionContract => {
    const active = contract.sessions.find((entry) => entry.id === contract.activeSessionId);
    if ((active?.draft ?? '') === liveDraft) return contract;
    const next = updateJoyCodeSessionDraftForSession(contract, contract.activeSessionId, liveDraft);
    contract = next;
    try {
      persistSessionAutosaveLocally(next);
    } catch {
      // Preserved in memory for the transition commit.
    }
    return next;
  };

  const cancelActiveDesktopTurnForSwitch = (
    reason: string,
    onBeforeLocalSwitch?: (reason: string) => void,
  ): void => {
    const active = turnLeases.getActiveForProject(verifiedCatalogProjectId, browserProjectId);
    if (active !== undefined) {
      const drainingHandler = drainingCancelHandlers.get(active.leaseId);
      const handler = drainingHandler ?? cancelHandlers.get(active.leaseId);
      cancelHandlers.delete(active.leaseId);
      drainingCancelHandlers.delete(active.leaseId);
      cancellingLeaseIds.delete(active.leaseId);
      turnLeases.cancel(active, { origin: 'desktop' });
      lastTurnOutcome = Object.freeze({
        leaseId: active.leaseId,
        runId: active.runId,
        epoch: active.epoch,
        outcome: 'cancelled' as const,
        at: now(),
      });
      handler?.(reason);
    }
    onBeforeLocalSwitch?.(reason);
  };

  const persistBrowserOnlyFallback = (record: JoyCodeProjectSessionContract): void => {
    if (!isWriterActive()) return;
    persistSessionAutosaveLocally(record);
    if (nativeProjectSessionHostFactory === undefined) {
      const active = getActiveSession(record, storage, browserProjectId, now);
      saveJoyCodeConversation(storage, browserProjectId, active.conversation);
    }
  };

  const runNativeHydration = (): void => {
    if (nativeProjectSessionHostFactory === undefined || disposed || !isWriterActive()) return;
    const original = JSON.stringify(contract);
    const originalDraftEpoch = draftEditEpoch;
    let effectHost: JoyCodeProjectSessionNativeHost | undefined;
    void nativeProjectSessionHostFactory()
      .then(async (host) => {
        if (disposed || !isWriterActive()) return;
        if (host === undefined) {
          nativeMode = 'browser-only';
          nativeReady = true;
          resolveNativeReady();
          publish();
          return;
        }
        if (host.browserProjectId !== browserProjectId) {
          throw new Error('native session host browserProjectId mismatch');
        }
        if (
          options.catalogProjectId !== undefined &&
          host.catalogProjectId !== options.catalogProjectId
        ) {
          throw new Error('native session host catalogProjectId mismatch');
        }
        verifiedCatalogProjectId = host.catalogProjectId;
        nativeSessionHost = host;
        effectHost = host;
        nextNativeHostSerial += 1;
        nativeHostId = `native-host-${nextNativeHostSerial}`;

        const response = await host.readProject();
        if (disposed || !isWriterActive() || nativeSessionHost !== effectHost) return;
        if (!isRecord(response)) throw new Error('invalid native session read');

        const readCapacity = extractReceiptCapacity(response);
        if (readCapacity !== undefined) receiptCapacity = readCapacity;

        if (response.status === 'missing') {
          if (
            response.projectId !== host.catalogProjectId ||
            typeof response.projectRevision !== 'string'
          ) {
            throw new Error('native missing-session scope could not be verified');
          }
          nativeIndexRevision = null;
          nativeMode = 'ready';
          nativeReady = true;
          persistenceNotice = 'Native session store is ready.';
          resolveNativeReady();
          publish();
          // Adopt the initial project session into the empty native store once.
          void commitNativeSessionContract(contract, { mirrorIfCurrent: true });
          return;
        }

        if (response.status === 'corrupt' && response.code === 'INVALID_STORED_RECORD') {
          nativeSessionHost = undefined;
          nativeHostId = undefined;
          nativeRecoveryHost = host;
          nativeWritesBlocked = true;
          nativeMode = 'corrupt';
          nativeReady = true;
          persistenceNotice = 'Native sessions are damaged. Your local session copy is preserved.';
          resolveNativeReady();
          publish();
          const local = loadJoyCodeLocalSessionProject(storage, browserProjectId);
          if (local.status === 'ready' && local.source === 'local-index') {
            try {
              const inspection = await host.inspectCorruption();
              if (disposed || !isWriterActive() || nativeRecoveryHost !== host) return;
              nativeRecoveryAvailable =
                isRecord(inspection.result) &&
                inspection.result.schemaVersion === 1 &&
                inspection.result.status === 'corrupt' &&
                typeof inspection.result.fingerprint === 'string' &&
                /^[a-f0-9]{64}$/.test(inspection.result.fingerprint);
              publish();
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
        ) {
          throw new Error('native session record could not be verified');
        }

        const browserRecord = mapContractProjectId(response.record, host.browserProjectId);
        let hydratedRecord = browserRecord;
        let hydratedHasUnsavedLocal = false;
        if (
          localSessionIndexRaw !== null &&
          JSON.stringify(contract) !== JSON.stringify(browserRecord)
        ) {
          const local = loadJoyCodeLocalSessionProject(storage, browserProjectId);
          const acknowledgedMirror =
            response.indexRevision !== null &&
            local.status === 'ready' &&
            local.nativeMirror === true &&
            readLocalSessionIndexRaw(storage, browserProjectId) === localSessionIndexRaw;
          const additiveMerged =
            !acknowledgedMirror && local.status === 'ready' && local.nativeMirror !== true
              ? mergeAdditiveSessions(browserRecord, contract)
              : undefined;
          if (additiveMerged !== undefined) {
            hydratedRecord = additiveMerged;
            hydratedHasUnsavedLocal = true;
          } else if (!acknowledgedMirror) {
            nativeSessionHost = undefined;
            nativeHostId = undefined;
            nativeMode = 'conflict';
            nativeReady = true;
            persistenceNotice =
              'The native and local session copies differ. Both are preserved; reload or compare before continuing.';
            resolveNativeReady();
            publish();
            return;
          }
        }

        if (JSON.stringify(contract) !== original || draftEditEpoch !== originalDraftEpoch) {
          nativeSessionHost = undefined;
          nativeHostId = undefined;
          nativeMode = 'conflict';
          nativeReady = true;
          persistenceNotice =
            'A native session changed while this panel was opening. Local edits are preserved; reload to compare.';
          resolveNativeReady();
          publish();
          return;
        }

        nativeIndexRevision = response.indexRevision;
        nativeMode = 'ready';
        nativeReady = true;
        contract = hydratedRecord;
        const selected = getActiveSession(hydratedRecord, storage, browserProjectId, now);
        liveDraft = selected.draft ?? '';
        persistenceNotice = undefined;
        if (response.indexRevision !== null && !hydratedHasUnsavedLocal) {
          const serialized = JSON.stringify(browserRecord);
          nativeLastCommitted = serialized;
          if (serialized !== localSessionIndexRaw) {
            try {
              persistLocalSessionContract(browserRecord, true);
            } catch {
              persistenceNotice =
                'The native session was saved. The local session copy could not be updated and is preserved.';
            }
          }
        } else if (response.indexRevision !== null && hydratedHasUnsavedLocal) {
          nativeLastCommitted = JSON.stringify(browserRecord);
        }
        resolveNativeReady();
        publish();
        if (response.indexRevision === null || hydratedHasUnsavedLocal) {
          // Adopt an unindexed previously-native conversation or flush preserved unsaved local messages.
          void commitNativeSessionContract(hydratedRecord, { mirrorIfCurrent: true });
        }
      })
      .catch(() => {
        if (disposed) return;
        if (nativeSessionHost === effectHost) nativeSessionHost = undefined;
        nativeHostId = undefined;
        nativeMode = 'unavailable';
        nativeReady = true;
        persistenceNotice =
          'Native sessions are unavailable. Your local session copy is preserved.';
        resolveNativeReady();
        publish();
      });
  };

  const start = (): void => {
    if (disposed || started) return;
    started = true;
    // In browser-only mode, persist a newly created session index once activated so
    // panel unmount/remount preserves the exact activeSessionId (and shared draft
    // store scope key) without overwriting any corrupt or existing local index.
    if (nativeProjectSessionHostFactory === undefined && localSessionIndexRaw === null) {
      try {
        if (isWriterActive()) {
          localSessionIndexRaw = saveJoyCodeLocalSessionProject(
            storage,
            browserProjectId,
            contract,
            null,
            false,
          );
        }
      } catch {
        // Browser storage can be disabled; keep working in memory.
      }
    }
    if (nativeProjectSessionHostFactory !== undefined) {
      if (options.autoStart === false) {
        // Defer native host invocation by a microtask when activated from React effects so
        // StrictMode's synchronous setup -> cleanup cycle disposes the probe instance cleanly
        // without double-calling the native host factory.
        void Promise.resolve().then(() => {
          if (disposed || !isWriterActive()) return;
          runNativeHydration();
        });
      } else {
        runNativeHydration();
      }
    }
  };

  if (options.autoStart !== false) {
    start();
  }

  return {
    getSnapshot: () => snapshot,

    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },

    getVerifiedScope,

    waitForNativeReady: () => nativeReadyPromise,

    flushNativeCommits: async () => {
      await nativeCommitQueue.catch(() => undefined);
    },

    setDesktopAttentionState(state) {
      desktopAttention = Object.freeze({
        hasPendingApproval: state.hasPendingApproval,
        hasPendingPreview: state.hasPendingPreview,
        hasActiveAttachmentIntake: state.hasActiveAttachmentIntake,
      });
    },

    registerTurnCancelHandler(lease, onCancel) {
      if (!isLeaseCurrent(lease)) return () => undefined;
      cancelHandlers.set(lease.leaseId, onCancel);
      return () => {
        if (cancelHandlers.get(lease.leaseId) === onCancel) {
          cancelHandlers.delete(lease.leaseId);
        }
      };
    },

    async select(scope, targetId, origin, selectOptions) {
      const scopeError = verifyScope(scope, { requireActiveSession: false });
      if (scopeError !== undefined) return Object.freeze({ ok: false, reason: scopeError });
      const writeError = checkWriteReadiness(origin);
      if (writeError !== undefined) return Object.freeze({ ok: false, reason: writeError });
      if (transitioning) return Object.freeze({ ok: false, reason: 'switching' as const });

      const activeTurn = turnLeases.getActiveForProject(verifiedCatalogProjectId, browserProjectId);
      if (origin === 'remote') {
        if (activeTurn !== undefined || isDesktopAttentionBusy()) {
          return Object.freeze({ ok: false, reason: 'busy' as const });
        }
      }

      const target = contract.sessions.find((entry) => entry.id === targetId);
      if (target === undefined)
        return Object.freeze({ ok: false, reason: 'missing-session' as const });
      if (origin === 'remote' && target.archivedAt !== undefined) {
        return Object.freeze({ ok: false, reason: 'archived' as const });
      }
      if (targetId === contract.activeSessionId) {
        return Object.freeze({ ok: true, activeSessionId: targetId, contract });
      }

      transitioning = true;
      turnLeases.setSwitching(verifiedCatalogProjectId, browserProjectId, true);
      scopeEpoch += 1;
      const transitionEpoch = scopeEpoch;
      const startedDraftEpoch = draftEditEpoch;
      const outgoingSessionId = contract.activeSessionId;
      let acknowledged: JoyCodeProjectSessionContract | undefined;
      let outgoingDraftSavedToBrowser = false;
      publish();

      if (origin === 'desktop') {
        cancelActiveDesktopTurnForSwitch(
          'JOY run cancelled after switching sessions.',
          selectOptions?.onBeforeLocalSwitch,
        );
      }

      const timestamp = now();
      try {
        const current = contractWithCurrentDraft();
        const currentTarget = current.sessions.find((entry) => entry.id === targetId);
        if (currentTarget === undefined) throw new Error('JOY_CODE_SESSION_MISSING');
        if (origin === 'remote' && currentTarget.archivedAt !== undefined) {
          return Object.freeze({ ok: false, reason: 'archived' as const });
        }
        const restored =
          currentTarget.archivedAt === undefined
            ? current
            : restoreJoyCodeProjectSession(current, targetId, timestamp, makeEventId());
        const next = activateJoyCodeProjectSession(restored, targetId, timestamp, makeEventId());

        const commitResult = await commitNativeSessionContract(next);
        if (!commitResult.ok) throw new Error(commitResult.code ?? 'COMMIT_FAILED');
        if (disposed || !isWriterActive() || scopeEpoch !== transitionEpoch) {
          return Object.freeze({
            ok: false,
            reason: disposed ? ('disposed' as const) : ('scope-mismatch' as const),
          });
        }

        const latestOldSession = contract.sessions.find((entry) => entry.id === outgoingSessionId);
        const latestDraft =
          draftEditEpoch !== startedDraftEpoch ? liveDraft : (latestOldSession?.draft ?? liveDraft);
        const preservedForOldSession = updateJoyCodeSessionDraftForSession(
          next,
          outgoingSessionId,
          latestDraft,
        );

        // Publish B as authoritative before the optional follow-up outgoing-draft CAS.
        mirrorConfirmedSession(next);
        acknowledged = preservedForOldSession;
        contract = preservedForOldSession;
        const selected = getActiveSession(preservedForOldSession, storage, browserProjectId, now);
        liveDraft = selected.draft ?? '';
        publish();

        try {
          persistLocalSessionContract(preservedForOldSession, false);
          outgoingDraftSavedToBrowser = true;
          if (nativeProjectSessionHostFactory === undefined) {
            saveJoyCodeConversation(storage, browserProjectId, selected.conversation);
          }
        } catch {
          persistenceNotice =
            'The new session is active, but the outgoing draft could not be saved in local session storage. Keep this panel open and copy the draft before continuing.';
          publish();
        }

        if (JSON.stringify(preservedForOldSession) !== JSON.stringify(next)) {
          const followUp = await commitNativeSessionContract(preservedForOldSession);
          if (!followUp.ok) throw new Error(followUp.code ?? 'COMMIT_FAILED');
          if (disposed || !isWriterActive() || scopeEpoch !== transitionEpoch) {
            return Object.freeze({
              ok: false,
              reason: disposed ? ('disposed' as const) : ('scope-mismatch' as const),
            });
          }
          mirrorConfirmedSession(preservedForOldSession);
          publish();
        }
        return Object.freeze({ ok: true, activeSessionId: targetId, contract });
      } catch {
        if (acknowledged !== undefined && !disposed && scopeEpoch === transitionEpoch) {
          contract = acknowledged;
          const selected = getActiveSession(acknowledged, storage, browserProjectId, now);
          liveDraft = selected.draft ?? '';
          persistenceNotice = outgoingDraftSavedToBrowser
            ? 'The new session is active. The outgoing draft is retained in local session storage, but its native save conflicted; reload to compare before continuing.'
            : 'The new session is active, but the outgoing draft could not be confirmed in local session storage or native storage. Keep this panel open and copy it before continuing.';
          publish();
          return Object.freeze({
            ok: true,
            activeSessionId: acknowledged.activeSessionId,
            contract,
          });
        }
        return Object.freeze({
          ok: false,
          reason: nativeWritesBlocked
            ? ('native-writes-blocked' as const)
            : ('commit-failed' as const),
          message:
            'This session could not be switched because the project session record could not be saved.',
        });
      } finally {
        if (!disposed && scopeEpoch === transitionEpoch) {
          transitioning = false;
          turnLeases.setSwitching(verifiedCatalogProjectId, browserProjectId, false);
          publish();
        }
      }
    },

    beginTurn(scope, origin, requestId, turnOptions) {
      const scopeError = verifyScope(scope, { requireActiveSession: false });
      if (scopeError !== undefined) return Object.freeze({ ok: false, reason: scopeError });
      if (transitioning) return Object.freeze({ ok: false, reason: 'switching' as const });
      if (scope.sessionId !== contract.activeSessionId)
        return Object.freeze({ ok: false, reason: 'session-mismatch' as const });
      const writeError = checkWriteReadiness(origin);
      if (writeError !== undefined) return Object.freeze({ ok: false, reason: writeError });
      if (origin === 'remote' && isDesktopAttentionBusy()) {
        return Object.freeze({ ok: false, reason: 'busy' as const });
      }
      if (
        turnOptions?.requiredReceiptCapacity !== undefined &&
        receiptCapacity !== undefined &&
        receiptCapacity.remaining < turnOptions.requiredReceiptCapacity
      ) {
        return Object.freeze({ ok: false, reason: 'insufficient-receipt-capacity' as const });
      }

      const acquired = turnLeases.acquire({
        scope,
        origin,
        requestId,
        ...(turnOptions?.runId === undefined ? {} : { runId: turnOptions.runId }),
        now: now(),
      });
      if (!acquired.ok) {
        return Object.freeze({
          ok: false,
          reason: acquired.reason === 'invalid-scope' ? 'scope-mismatch' : acquired.reason,
          ...(acquired.activeLease === undefined ? {} : { activeLease: acquired.activeLease }),
        });
      }
      publish();
      return Object.freeze({ ok: true, lease: acquired.lease });
    },

    append(lease, message) {
      if (disposed) return Object.freeze({ ok: false, reason: 'disposed' as const });
      if (!isWriterActive())
        return Object.freeze({ ok: false, reason: 'writer-inactive' as const });
      if (transitioning) return Object.freeze({ ok: false, reason: 'switching' as const });
      const writeError = checkWriteReadiness(lease.origin);
      if (writeError !== undefined) return Object.freeze({ ok: false, reason: writeError });
      if (!isLeaseCurrent(lease)) {
        return Object.freeze({ ok: false, reason: 'stale-lease' as const });
      }

      const messageId = message.id ?? makeMessageId();
      const createdAt = message.createdAt ?? now();
      const fullMessage: JoyCodeMessage = {
        id: messageId,
        role: message.role,
        body: message.body,
        createdAt,
        ...(message.failureKey === undefined ? {} : { failureKey: message.failureKey }),
        ...(message.parts === undefined ? {} : { parts: message.parts }),
      };

      try {
        const next = appendJoyCodeSessionMessage(
          contract,
          { projectId: lease.scope.browserProjectId, sessionId: lease.scope.sessionId },
          fullMessage,
        );
        contract = next;
        try {
          persistBrowserOnlyFallback(next);
        } catch {
          persistenceNotice =
            'This session changed in another window or storage is unavailable. Your current conversation is still open; reload before continuing.';
        }
        publish();
        const committed = scheduleAutoCommit(next);
        return Object.freeze({ ok: true, messageId, committed });
      } catch {
        return Object.freeze({ ok: false, reason: 'scope-mismatch' as const });
      }
    },

    finish(lease, outcome) {
      const released = turnLeases.finish(lease, outcome);
      if (!released.ok) return released;
      cancelHandlers.delete(lease.leaseId);
      lastTurnOutcome = Object.freeze({
        leaseId: lease.leaseId,
        runId: lease.runId,
        epoch: lease.epoch,
        outcome,
        at: now(),
      });
      publish();
      return released;
    },

    cancel(lease, cancelOptions) {
      const active = turnLeases.getActiveForProject(verifiedCatalogProjectId, browserProjectId);
      if (
        disposed ||
        active === undefined ||
        active.leaseId !== lease.leaseId ||
        active.runId !== lease.runId ||
        active.epoch !== lease.epoch ||
        !sameJoyCodeSessionScope(active.scope, lease.scope)
      ) {
        return Object.freeze({ ok: false as const, reason: 'stale-lease' as const });
      }
      if (cancelOptions?.origin === 'remote' && lease.origin !== 'remote') {
        return Object.freeze({ ok: false as const, reason: 'origin-mismatch' as const });
      }
      const drainingHandler = drainingCancelHandlers.get(lease.leaseId);
      if (drainingHandler !== undefined) {
        // Keep the turn lease held until runRemoteTextTurn's guarded finally
        // completes Stage 2 unwinding so no second turn can interleave with CAS.
        const firstCancel = !cancellingLeaseIds.has(lease.leaseId);
        cancellingLeaseIds.add(lease.leaseId);
        if (firstCancel) {
          drainingHandler(cancelOptions?.reason ?? 'JOY run cancelled.');
        }
        return Object.freeze({ ok: true as const, lease, outcome: 'cancelled' as const });
      }
      const released = turnLeases.cancel(lease, cancelOptions);
      if (!released.ok) return released;
      const handler = cancelHandlers.get(lease.leaseId);
      cancelHandlers.delete(lease.leaseId);
      lastTurnOutcome = Object.freeze({
        leaseId: lease.leaseId,
        runId: lease.runId,
        epoch: lease.epoch,
        outcome: 'cancelled' as const,
        at: now(),
      });
      publish();
      handler?.(cancelOptions?.reason ?? 'JOY run cancelled.');
      return released;
    },

    async runRemoteTextTurn(input) {
      const denyPreTurn = (
        reason: Extract<JoyCodeRemoteTextTurnOutcome, { readonly ok: false }>['reason'],
        message: string,
        extra?: {
          readonly code?: string;
          readonly receiptCapacity?: JoyCodeReceiptCapacity;
          readonly autoResubmitBlocked?: boolean;
        },
      ): JoyCodeRemoteTextTurnOutcome =>
        Object.freeze({
          ok: false as const,
          reason,
          message,
          userSaved: false,
          terminalSaved: false,
          providerCalled: false,
          autoResubmitBlocked: extra?.autoResubmitBlocked ?? autoResubmitBlocked,
          ...(extra?.code === undefined ? {} : { code: extra.code }),
          ...(extra?.receiptCapacity === undefined
            ? {}
            : { receiptCapacity: extra.receiptCapacity }),
        });

      const trimmedPrompt = input.prompt.trim();
      if (trimmedPrompt.length === 0 || trimmedPrompt.length > MAX_CONVERSATION_TURN_PROMPT_CHARS) {
        return denyPreTurn('invalid-prompt', 'Prompt is empty or exceeds the length limit.');
      }
      if (containsCredentialLikeSecret(trimmedPrompt)) {
        return denyPreTurn(
          'credential-detected',
          'This request looks like it contains a credential. JOY did not save or send it.',
        );
      }

      const scopeError = verifyScope(input.scope, { requireActiveSession: false });
      if (scopeError !== undefined) {
        return denyPreTurn(scopeError, 'Session scope is no longer valid.');
      }
      if (transitioning) {
        return denyPreTurn('switching', 'A session switch is already in progress.');
      }
      if (input.scope.sessionId !== contract.activeSessionId) {
        return denyPreTurn('session-mismatch', 'Target session is not the active session.');
      }
      const writeError = checkWriteReadiness('remote');
      if (writeError !== undefined) {
        return denyPreTurn(
          writeError,
          recoveryNotice ?? persistenceNotice ?? 'Native session writes are currently unavailable.',
        );
      }
      if (isDesktopAttentionBusy()) {
        return denyPreTurn('busy', 'Finish this on desktop first.');
      }
      const targetSession = contract.sessions.find((entry) => entry.id === input.scope.sessionId);
      if (targetSession === undefined) {
        return denyPreTurn('missing-session', 'Target session could not be found.');
      }
      if (targetSession.archivedAt !== undefined) {
        return denyPreTurn('archived', 'Archived sessions cannot be continued remotely.');
      }

      // Fast pre-flight policy checks before consuming a receipt on Stage 1.
      if (input.settings.privacyMode === 'local-only') {
        return denyPreTurn('turn-refused', 'Local-only mode is enabled on desktop.', {
          code: 'LOCAL_ONLY_POLICY',
        });
      }
      const isAcpRoute = isApprovedAcpConversationRoute(input.approvedRoute);
      const readLiveAcpSelection = (): AcpTurnSelectionSnapshot | null => {
        if (input.getAcpSelection !== undefined) return input.getAcpSelection();
        return input.acpSelection ?? null;
      };
      if (!isAcpRoute) {
        const activeAcp = readLiveAcpSelection();
        if (activeAcp !== null) {
          return denyPreTurn(
            'turn-refused',
            'Remote continuation is unavailable while an ACP harness is active.',
            { code: 'ACP_UNSUPPORTED' },
          );
        }
      }
      const validateLiveAcpRoute = ():
        | { readonly ok: true }
        | { readonly ok: false; readonly code: string; readonly message: string } => {
        if (!isApprovedAcpConversationRoute(input.approvedRoute)) {
          return {
            ok: false,
            code: 'ROUTE_NOT_APPROVED',
            message: 'An explicitly approved ACP route is required.',
          };
        }
        if (input.acpBroker === undefined || input.acpAuthorization === undefined) {
          return {
            ok: false,
            code: 'ACP_UNAVAILABLE',
            message: 'Desktop remote ACP continuation broker is unavailable.',
          };
        }
        const selectionCheck = validateLiveAcpRouteSelection(
          input.approvedRoute,
          readLiveAcpSelection(),
        );
        if (!selectionCheck.ok) {
          return selectionCheck;
        }
        if (input.verifyBeforeDispatch !== undefined) {
          const externalCheck = input.verifyBeforeDispatch();
          if (!externalCheck.ok) {
            return externalCheck;
          }
        }
        return { ok: true };
      };
      const validateLiveEngineRoute = ():
        | {
            readonly ok: true;
            readonly liveActiveRoute: ActiveConversationConnectionRoute | undefined;
          }
        | { readonly ok: false; readonly code: string; readonly message: string } => {
        if (
          input.approvedRoute === undefined ||
          isApprovedAcpConversationRoute(input.approvedRoute) ||
          input.engineClient === undefined
        ) {
          return {
            ok: false,
            code: 'ROUTE_NOT_APPROVED',
            message: 'An explicitly approved tested model route is required.',
          };
        }
        const activeAcp = readLiveAcpSelection();
        if (activeAcp !== null) {
          return {
            ok: false,
            code: 'ACP_UNSUPPORTED',
            message: 'Remote continuation is unavailable while an ACP harness is active.',
          };
        }
        const engineStatus = input.engineClient.getStatus();
        if (engineStatus === undefined) {
          return {
            ok: false,
            code: 'CONNECTION_DISABLED',
            message: 'No tested model connection is active on desktop.',
          };
        }
        if (engineStatus.capability !== 'tool-loop' && engineStatus.capability !== 'plan-only') {
          return {
            ok: false,
            code: 'CONNECTION_UNTESTED',
            message: 'The configured model connection is untested or incompatible.',
          };
        }
        if (engineStatus.modelId !== input.approvedRoute.modelId) {
          return {
            ok: false,
            code: 'MODEL_MISMATCH',
            message:
              'The active desktop model changed. Re-share or re-select this session on desktop.',
          };
        }
        const liveProvider = engineStatus.providerId ?? engineStatus.provider;
        if (
          input.approvedRoute.provider !== undefined &&
          liveProvider !== input.approvedRoute.provider
        ) {
          return {
            ok: false,
            code: 'MODEL_MISMATCH',
            message:
              'The active desktop model provider changed. Re-share or re-select this session on desktop.',
          };
        }
        if (
          input.approvedRoute.providerId !== undefined &&
          liveProvider !== input.approvedRoute.providerId
        ) {
          return {
            ok: false,
            code: 'MODEL_MISMATCH',
            message:
              'The active desktop model provider changed. Re-share or re-select this session on desktop.',
          };
        }
        const configuredProfileId = input.engineClient.getConfiguredProfileId?.()?.trim();
        if (input.approvedRoute.profileId !== undefined) {
          if (configuredProfileId !== input.approvedRoute.profileId) {
            return {
              ok: false,
              code: 'MODEL_MISMATCH',
              message:
                'The active desktop model profile changed. Re-share or re-select this session on desktop.',
            };
          }
        }
        const liveActiveRoute =
          input.getActiveConnectionRoute !== undefined
            ? input.getActiveConnectionRoute()
            : input.activeConnectionRoute;
        if (
          input.approvedRoute.profileId === undefined &&
          configuredProfileId !== undefined &&
          configuredProfileId.length > 0 &&
          liveActiveRoute?.connectionId !== undefined &&
          liveActiveRoute.connectionId !== configuredProfileId
        ) {
          return {
            ok: false,
            code: 'MODEL_MISMATCH',
            message:
              'The active desktop model profile no longer matches the visible route. Re-share on desktop.',
          };
        }
        const preflightRouteInfo = resolveConversationUsageRouteInfo({
          status: engineStatus,
          storage,
          ...(liveActiveRoute === undefined ? {} : { activeConnectionRoute: liveActiveRoute }),
        });
        if (preflightRouteInfo.routeKind === 'disabled') {
          return {
            ok: false,
            code: 'CONNECTION_DISABLED',
            message: 'The configured model connection is disabled.',
          };
        }
        if (
          input.approvedRoute.connectionId !== undefined &&
          preflightRouteInfo.connectionId !== input.approvedRoute.connectionId
        ) {
          return {
            ok: false,
            code: 'MODEL_MISMATCH',
            message:
              'The active desktop connection changed. Re-share or re-select this session on desktop.',
          };
        }
        if (input.verifyBeforeDispatch !== undefined) {
          const externalCheck = input.verifyBeforeDispatch();
          if (!externalCheck.ok) {
            return externalCheck;
          }
        }
        return { ok: true, liveActiveRoute };
      };

      const initialRouteCheck = isAcpRoute ? validateLiveAcpRoute() : validateLiveEngineRoute();
      if (!initialRouteCheck.ok) {
        return denyPreTurn('turn-refused', initialRouteCheck.message, {
          code: initialRouteCheck.code,
        });
      }

      const ids = input.persistenceIds ?? createJoyCodeTurnPersistenceIds();
      const acquired = turnLeases.acquire({
        scope: input.scope,
        origin: 'remote',
        requestId: input.requestId,
        runId: ids.turnId,
        now: now(),
      });
      if (!acquired.ok) {
        return denyPreTurn(
          acquired.reason === 'invalid-scope' ? 'scope-mismatch' : acquired.reason,
          'Another turn is already active for this project.',
        );
      }
      const lease = acquired.lease;
      publish();

      const turnAbort = new AbortController();
      const onExternalAbort = (): void => {
        turnAbort.abort();
      };
      if (input.signal?.aborted) {
        turnAbort.abort();
      } else {
        input.signal?.addEventListener('abort', onExternalAbort, { once: true });
      }
      drainingCancelHandlers.set(lease.leaseId, () => {
        turnAbort.abort();
      });

      const isSameSessionStillValid = (): boolean => {
        if (
          disposed ||
          !isWriterActive() ||
          transitioning ||
          scopeEpoch !== lease.scope.scopeEpoch ||
          contract.activeSessionId !== lease.scope.sessionId
        ) {
          return false;
        }
        const active = turnLeases.getActiveForProject(verifiedCatalogProjectId, browserProjectId);
        return active !== undefined && active.leaseId === lease.leaseId;
      };

      const runExactNativeStage = async (stageOptions: {
        readonly host: JoyCodeProjectSessionNativeHost;
        readonly expectedProjectRevision?: string;
        readonly expectedIndexRevision: string | null;
        readonly indexRevision: string;
        readonly operationId: string;
        readonly record: JoyCodeProjectSessionContract;
        readonly isCurrent: () => boolean;
      }): Promise<JoyCodeProjectExactCommitResult> => {
        let stageResult: JoyCodeProjectExactCommitResult = {
          status: 'uncertain',
          reason: 'retry-failed',
        };
        const queued = nativeCommitQueue
          .catch(() => undefined)
          .then(async () => {
            if (!stageOptions.isCurrent() || nativeSessionHost !== stageOptions.host) {
              stageResult = { status: 'uncertain', reason: 'scope-changed' };
              return;
            }
            if (nativeWritesBlocked) {
              stageResult = { status: 'conflict' };
              return;
            }
            stageResult = await commitJoyCodeProjectWithExactRetry({
              host: stageOptions.host,
              ...(stageOptions.expectedProjectRevision === undefined
                ? {}
                : { expectedProjectRevision: stageOptions.expectedProjectRevision }),
              expectedIndexRevision: stageOptions.expectedIndexRevision,
              indexRevision: stageOptions.indexRevision,
              operationId: stageOptions.operationId,
              record: stageOptions.record,
              isCurrent: () => stageOptions.isCurrent() && nativeSessionHost === stageOptions.host,
            });
          });
        nativeCommitQueue = queued;
        await queued;
        return stageResult;
      };

      let finalLeaseOutcome: JoyCodeTurnOutcome = 'failed';
      let providerCalled = false;

      try {
        // Flush any queued writes before reading remaining receipt capacity.
        await nativeCommitQueue.catch(() => undefined);
        if (!isLeaseCurrent(lease) || turnAbort.signal.aborted) {
          finalLeaseOutcome = 'cancelled';
          return Object.freeze({
            ok: false as const,
            reason: turnAbort.signal.aborted
              ? ('turn-cancelled' as const)
              : ('stale-lease' as const),
            message: 'Turn was cancelled before admission.',
            runId: lease.runId,
            epoch: lease.epoch,
            userSaved: false,
            terminalSaved: false,
            providerCalled: false,
            autoResubmitBlocked: false,
          });
        }

        const host = nativeSessionHost;
        let expectedProjectRevisionForUser: string | undefined;
        if (host !== undefined) {
          if (nativeWritesBlocked) {
            return denyPreTurn(
              'native-writes-blocked',
              recoveryNotice ?? persistenceNotice ?? 'Native session writes are blocked.',
            );
          }
          let capacityCheck = await checkJoyCodeProjectTurnCapacity(
            host,
            JOY_CODE_TURN_REQUIRED_RECEIPTS,
          );
          for (
            let capAttempt = 0;
            !capacityCheck.ok &&
            capacityCheck.reason === 'stale-project' &&
            capAttempt < 2 &&
            isLeaseCurrent(lease) &&
            nativeSessionHost === host &&
            !turnAbort.signal.aborted;
            capAttempt += 1
          ) {
            capacityCheck = await checkJoyCodeProjectTurnCapacity(
              host,
              JOY_CODE_TURN_REQUIRED_RECEIPTS,
            );
          }
          if (!isLeaseCurrent(lease) || nativeSessionHost !== host || turnAbort.signal.aborted) {
            finalLeaseOutcome = 'cancelled';
            return Object.freeze({
              ok: false as const,
              reason: turnAbort.signal.aborted
                ? ('turn-cancelled' as const)
                : ('stale-lease' as const),
              message: 'Turn scope changed during capacity check.',
              runId: lease.runId,
              epoch: lease.epoch,
              userSaved: false,
              terminalSaved: false,
              providerCalled: false,
              autoResubmitBlocked: false,
            });
          }
          if (capacityCheck.receiptCapacity !== undefined) {
            receiptCapacity = Object.freeze({ ...capacityCheck.receiptCapacity });
            publish();
          }
          if (!capacityCheck.ok) {
            if (
              capacityCheck.reason === 'insufficient-capacity' ||
              !hasSufficientReceiptCapacity(
                capacityCheck.receiptCapacity,
                JOY_CODE_TURN_REQUIRED_RECEIPTS,
              )
            ) {
              return denyPreTurn(
                'insufficient-receipt-capacity',
                'This project does not have enough remaining receipt capacity (requires 2) for a saved turn.',
                {
                  code: 'RECEIPT_LIMIT_REACHED',
                  ...(capacityCheck.receiptCapacity === undefined
                    ? {}
                    : { receiptCapacity: capacityCheck.receiptCapacity }),
                },
              );
            }
            if (capacityCheck.reason === 'corrupt' || capacityCheck.reason === 'stale-project') {
              nativeWritesBlocked = true;
              recoveryNotice =
                'Native session storage changed or is damaged. Reload before retrying.';
              persistenceNotice = recoveryNotice;
              publish();
              return denyPreTurn('native-writes-blocked', recoveryNotice, {
                code: capacityCheck.reason,
              });
            }
            return denyPreTurn(
              'native-unavailable',
              'Native session storage could not verify capacity before dispatch.',
              { code: capacityCheck.reason },
            );
          }
          if (
            nativeIndexRevision !== undefined &&
            capacityCheck.indexRevision !== nativeIndexRevision
          ) {
            nativeWritesBlocked = true;
            autoResubmitBlocked = true;
            recoveryNotice =
              'Another writer updated this project’s sessions. Reload before retrying; automatic resubmission is blocked.';
            persistenceNotice = recoveryNotice;
            publish();
            return denyPreTurn('native-writes-blocked', recoveryNotice, {
              code: 'STALE_INDEX_REVISION',
              autoResubmitBlocked: true,
            });
          }
          expectedProjectRevisionForUser = capacityCheck.projectRevision;
        }

        // Capture prior saved session BEFORE appending the incoming user row.
        const priorProjectSession = getActiveSession(contract, storage, browserProjectId, now);

        // Stage 1: durably save user row BEFORE model dispatch.
        const nextWithUser = appendJoyCodeSessionMessage(
          contract,
          { projectId: browserProjectId, sessionId: lease.scope.sessionId },
          {
            id: ids.userMessageId,
            role: 'user',
            body: trimmedPrompt,
            createdAt: now(),
          },
        );
        if (host !== undefined) {
          const userStage = await runExactNativeStage({
            host,
            ...(expectedProjectRevisionForUser === undefined
              ? {}
              : { expectedProjectRevision: expectedProjectRevisionForUser }),
            expectedIndexRevision: nativeIndexRevision ?? null,
            indexRevision: ids.userIndexRevision,
            operationId: ids.userOperationId,
            record: nextWithUser,
            isCurrent: () => isLeaseCurrent(lease) && !turnAbort.signal.aborted,
          });
          if (userStage.status !== 'committed' && userStage.status !== 'replayed') {
            if (!disposed && isWriterActive() && nativeSessionHost === host) {
              nativeWritesBlocked = true;
              autoResubmitBlocked = true;
              recoveryNotice =
                userStage.status === 'receipt-limit-reached'
                  ? 'Native session save reached the 256-receipt project limit. Prior receipts and your local session copy are preserved; further native writes are blocked.'
                  : 'The incoming message could not be confirmed in native storage before dispatch. Automatic resubmission is blocked; reload before retrying.';
              persistenceNotice = recoveryNotice;
              publish();
            }
            return Object.freeze({
              ok: false as const,
              reason:
                userStage.status === 'receipt-limit-reached'
                  ? ('insufficient-receipt-capacity' as const)
                  : ('user-save-failed' as const),
              code: userStage.status,
              message:
                recoveryNotice ?? 'The incoming message could not be confirmed in native storage.',
              runId: lease.runId,
              epoch: lease.epoch,
              userSaved: false,
              userMessageId: ids.userMessageId,
              terminalSaved: false,
              providerCalled: false,
              autoResubmitBlocked: true,
            });
          }
          if (!isLeaseCurrent(lease)) {
            finalLeaseOutcome = 'cancelled';
            return Object.freeze({
              ok: false as const,
              reason: 'stale-lease' as const,
              message: 'Turn scope changed after saving user message.',
              runId: lease.runId,
              epoch: lease.epoch,
              userSaved: true,
              userMessageId: ids.userMessageId,
              terminalSaved: false,
              providerCalled: false,
              autoResubmitBlocked: true,
            });
          }
          nativeIndexRevision = ids.userIndexRevision;
          nativeLastCommitted = JSON.stringify(nextWithUser);
          contract = nextWithUser;
          if (userStage.receiptCapacity !== undefined) {
            receiptCapacity = Object.freeze({ ...userStage.receiptCapacity });
          } else if (receiptCapacity !== undefined) {
            receiptCapacity = Object.freeze({
              used: Math.min(receiptCapacity.limit, receiptCapacity.used + 1),
              limit: receiptCapacity.limit,
              remaining: Math.max(0, receiptCapacity.remaining - 1),
            });
          }
          mirrorConfirmedSession(nextWithUser);
          publish();
        } else {
          contract = nextWithUser;
          persistBrowserOnlyFallback(nextWithUser);
          publish();
        }
        input.onStage?.({
          stage: 'user-saved',
          runId: lease.runId,
          epoch: lease.epoch,
          userMessageId: ids.userMessageId,
        });

        if (!isLeaseCurrent(lease) || turnAbort.signal.aborted) {
          finalLeaseOutcome = 'cancelled';
          return Object.freeze({
            ok: false as const,
            reason: 'turn-cancelled' as const,
            message: 'Turn cancelled before model dispatch.',
            runId: lease.runId,
            epoch: lease.epoch,
            userSaved: true,
            userMessageId: ids.userMessageId,
            terminalSaved: false,
            providerCalled: false,
            autoResubmitBlocked: false,
          });
        }

        // Re-read the live route, consent, and grant AFTER awaited Stage 1 persistence
        // and immediately before dispatch.
        let turnOutcome: JoyCodeConversationTurnOutcome;
        if (isApprovedAcpConversationRoute(input.approvedRoute)) {
          const postSaveAcpCheck = validateLiveAcpRoute();
          if (!postSaveAcpCheck.ok) {
            providerCalled = false;
            autoResubmitBlocked = true;
            recoveryNotice =
              'Turn interrupted before ACP dispatch because the active desktop ACP route or authorization changed. Automatic replay is blocked.';
            turnOutcome = Object.freeze({
              ok: false as const,
              kind: 'refused' as const,
              code: postSaveAcpCheck.code as Exclude<
                Extract<JoyCodeConversationTurnOutcome, { readonly ok: false }>['code'],
                'UNEXPECTED_RESULT'
              >,
              message: `Turn interrupted before dispatch: ${postSaveAcpCheck.message}`,
              runId: lease.runId,
              runEpoch: lease.epoch,
              providerCalled: false,
            });
          } else {
            input.onStage?.({
              stage: 'dispatch-started',
              runId: lease.runId,
              epoch: lease.epoch,
              userMessageId: ids.userMessageId,
            });
            turnOutcome = await runHeadlessAcpTurn({
              runId: lease.runId,
              epoch: lease.epoch,
              prompt: input.prompt,
              sessionId: lease.scope.sessionId,
              projectSession: priorProjectSession,
              editorSession: input.editorSession,
              settings: input.settings,
              approvedRoute: input.approvedRoute,
              authorization: input.acpAuthorization!,
              acpBroker: input.acpBroker,
              ...(input.acpSelection === undefined ? {} : { acpSelection: input.acpSelection }),
              ...(input.getAcpSelection === undefined
                ? {}
                : { getAcpSelection: input.getAcpSelection }),
              verifyBeforeDispatch: () => {
                const check = validateLiveAcpRoute();
                return check.ok
                  ? { ok: true as const }
                  : {
                      ok: false as const,
                      code: check.code as JoyCodeConversationTurnRefusalCode,
                      message: check.message,
                    };
              },
              ...(input.usageLedger === undefined ? {} : { usageLedger: input.usageLedger }),
              ...(input.runController === undefined ? {} : { runController: input.runController }),
              ...(input.transferGuard === undefined ? {} : { transferGuard: input.transferGuard }),
              signal: turnAbort.signal,
              excludeMessageIds: [ids.userMessageId],
              ...(input.compositionSnapshotJson === undefined
                ? {}
                : { compositionSnapshotJson: input.compositionSnapshotJson }),
              ...(input.onPhase === undefined ? {} : { onPhase: input.onPhase }),
              now,
            });
            providerCalled = turnOutcome.providerCalled;
          }
        } else {
          const postSaveRouteCheck = validateLiveEngineRoute();
          if (!postSaveRouteCheck.ok) {
            providerCalled = false;
            autoResubmitBlocked = true;
            recoveryNotice =
              'Turn interrupted before model dispatch because the active desktop model route or authorization changed. Automatic replay is blocked.';
            turnOutcome = Object.freeze({
              ok: false as const,
              kind: 'refused' as const,
              code: postSaveRouteCheck.code as Exclude<
                Extract<JoyCodeConversationTurnOutcome, { readonly ok: false }>['code'],
                'UNEXPECTED_RESULT'
              >,
              message: `Turn interrupted before dispatch: ${postSaveRouteCheck.message}`,
              runId: lease.runId,
              providerCalled: false,
            });
          } else {
            // Dispatch headless plan-only turn with bounded resume context.
            input.onStage?.({
              stage: 'dispatch-started',
              runId: lease.runId,
              epoch: lease.epoch,
              userMessageId: ids.userMessageId,
            });
            turnOutcome = await runHeadlessJoyCodeTurn({
              runId: lease.runId,
              prompt: trimmedPrompt,
              projectId: browserProjectId,
              sessionId: lease.scope.sessionId,
              projectSession: priorProjectSession,
              editorSession: input.editorSession,
              engineClient: input.engineClient,
              settings: input.settings,
              approvedRoute: input.approvedRoute,
              ...(postSaveRouteCheck.liveActiveRoute === undefined
                ? {}
                : { activeConnectionRoute: postSaveRouteCheck.liveActiveRoute }),
              ...(input.getActiveConnectionRoute === undefined
                ? {}
                : { getActiveConnectionRoute: input.getActiveConnectionRoute }),
              ...(input.verifyBeforeDispatch === undefined
                ? {}
                : {
                    verifyBeforeDispatch: () => {
                      const check = validateLiveEngineRoute();
                      return check.ok
                        ? { ok: true as const }
                        : {
                            ok: false as const,
                            code: check.code as
                              | 'LOCAL_ONLY_POLICY'
                              | 'ROUTE_NOT_APPROVED'
                              | 'CONNECTION_DISABLED'
                              | 'CONNECTION_UNTESTED'
                              | 'MODEL_MISMATCH',
                            message: check.message,
                          };
                    },
                  }),
              storage,
              ...(input.acpSelection === undefined ? {} : { acpSelection: input.acpSelection }),
              ...(input.usageLedger === undefined ? {} : { usageLedger: input.usageLedger }),
              ...(input.runController === undefined ? {} : { runController: input.runController }),
              ...(input.budgetPolicy === undefined ? {} : { budgetPolicy: input.budgetPolicy }),
              ...(input.transferGuard === undefined ? {} : { transferGuard: input.transferGuard }),
              signal: turnAbort.signal,
              excludeMessageIds: [ids.userMessageId],
              ...(input.onPhase === undefined ? {} : { onPhase: input.onPhase }),
              ...(input.onCancelAck === undefined ? {} : { onCancelAck: input.onCancelAck }),
              now,
            });
            providerCalled = turnOutcome.providerCalled;
          }
        }

        // Recheck scope/writer authority after provider await.
        const stillSameSession = isSameSessionStillValid();
        const leaseStillOwned = isLeaseCurrent(lease);
        if (!stillSameSession || (!leaseStillOwned && !turnAbort.signal.aborted)) {
          if (!disposed && isWriterActive() && providerCalled) {
            autoResubmitBlocked = true;
            recoveryNotice =
              'Remote turn was interrupted after model dispatch started. Automatic resubmission is blocked; inspect the conversation before retrying.';
            publish();
          }
          finalLeaseOutcome = 'interrupted';
          return Object.freeze({
            ok: false as const,
            reason: disposed ? ('disposed' as const) : ('stale-lease' as const),
            message: 'Session or writer changed before reply could be saved.',
            runId: lease.runId,
            epoch: lease.epoch,
            userSaved: true,
            userMessageId: ids.userMessageId,
            terminalSaved: false,
            providerCalled,
            autoResubmitBlocked: true,
            turnOutcome,
          });
        }

        // Stage 2: save exactly one terminal row (final answer or interruption) BEFORE delivery,
        // OR defer Stage 2 cleanly when a timeline edit proposal is staged for human approval.
        let resolvedTurnKind: 'answer' | 'clarification' = turnOutcome.ok
          ? turnOutcome.kind
          : 'answer';
        let resolvedTurnText: string | undefined = turnOutcome.ok ? turnOutcome.text : undefined;
        if (turnOutcome.ok && input.resolveEditTurnOutput !== undefined) {
          const resolvedEdit = await input.resolveEditTurnOutput({
            rawText: turnOutcome.text,
            runId: lease.runId,
            epoch: lease.epoch,
            userMessageId: ids.userMessageId,
            terminalMessageId: ids.terminalMessageId,
            terminalOperationId: ids.terminalOperationId,
          });
          if (resolvedEdit.kind === 'proposal-staged') {
            finalLeaseOutcome = 'completed';
            return Object.freeze({
              ok: true as const,
              kind: 'edit-proposed' as const,
              text: '',
              proposalId: resolvedEdit.proposalId,
              runId: lease.runId,
              epoch: lease.epoch,
              projectId: browserProjectId,
              sessionId: lease.scope.sessionId,
              userMessageId: ids.userMessageId,
              terminalMessageId: ids.terminalMessageId,
              terminalOperationId: ids.terminalOperationId,
              providerCalled: turnOutcome.providerCalled,
              ...(turnOutcome.acpContinuationMode === undefined
                ? {}
                : { acpContinuationMode: turnOutcome.acpContinuationMode }),
              ...(turnOutcome.acpBindingRefId === undefined
                ? {}
                : { acpBindingRefId: turnOutcome.acpBindingRefId }),
              ...(turnOutcome.acpBindingRevision === undefined
                ? {}
                : { acpBindingRevision: turnOutcome.acpBindingRevision }),
              turnOutcome,
            });
          }
          resolvedTurnKind = resolvedEdit.detail;
          resolvedTurnText = resolvedEdit.text;
        }

        const terminalBody = turnOutcome.ok
          ? (resolvedTurnText ?? turnOutcome.text)
          : turnOutcome.kind === 'cancelled'
            ? 'JOY run was interrupted before completion.'
            : turnOutcome.message;
        const nextWithTerminal = appendJoyCodeSessionMessage(
          contract,
          { projectId: browserProjectId, sessionId: lease.scope.sessionId },
          {
            id: ids.terminalMessageId,
            role: 'assistant',
            body: terminalBody,
            createdAt: now(),
          },
        );

        let committedIndexRevision: string | undefined;
        if (host !== undefined) {
          const terminalStage = await runExactNativeStage({
            host,
            expectedIndexRevision: nativeIndexRevision ?? null,
            indexRevision: ids.terminalIndexRevision,
            operationId: ids.terminalOperationId,
            record: nextWithTerminal,
            isCurrent: () => isSameSessionStillValid(),
          });
          if (terminalStage.status !== 'committed' && terminalStage.status !== 'replayed') {
            if (!disposed && isWriterActive() && nativeSessionHost === host) {
              nativeWritesBlocked = true;
              autoResubmitBlocked = true;
              recoveryNotice =
                'The reply could not be saved because the session writer changed or storage failed. Automatic resubmission is blocked; reload and inspect the conversation before retrying.';
              persistenceNotice = recoveryNotice;
              publish();
            }
            finalLeaseOutcome = 'interrupted';
            return Object.freeze({
              ok: false as const,
              reason: 'terminal-save-failed' as const,
              code: terminalStage.status,
              message:
                recoveryNotice ??
                'The reply could not be saved. Automatic resubmission is blocked.',
              runId: lease.runId,
              epoch: lease.epoch,
              userSaved: true,
              userMessageId: ids.userMessageId,
              terminalSaved: false,
              terminalMessageId: ids.terminalMessageId,
              providerCalled,
              autoResubmitBlocked: true,
              turnOutcome,
            });
          }
          if (!isSameSessionStillValid()) {
            finalLeaseOutcome = 'interrupted';
            return Object.freeze({
              ok: false as const,
              reason: 'stale-lease' as const,
              message: 'Session scope changed after terminal commit.',
              runId: lease.runId,
              epoch: lease.epoch,
              userSaved: true,
              userMessageId: ids.userMessageId,
              terminalSaved: true,
              terminalMessageId: ids.terminalMessageId,
              providerCalled,
              autoResubmitBlocked: true,
              turnOutcome,
            });
          }
          committedIndexRevision = ids.terminalIndexRevision;
          nativeIndexRevision = ids.terminalIndexRevision;
          nativeLastCommitted = JSON.stringify(nextWithTerminal);
          contract = nextWithTerminal;
          if (terminalStage.receiptCapacity !== undefined) {
            receiptCapacity = Object.freeze({ ...terminalStage.receiptCapacity });
          } else if (receiptCapacity !== undefined) {
            receiptCapacity = Object.freeze({
              used: Math.min(receiptCapacity.limit, receiptCapacity.used + 1),
              limit: receiptCapacity.limit,
              remaining: Math.max(0, receiptCapacity.remaining - 1),
            });
          }
          mirrorConfirmedSession(nextWithTerminal);
          publish();
        } else {
          contract = nextWithTerminal;
          persistBrowserOnlyFallback(nextWithTerminal);
          publish();
        }

        const savedOutcomeKind: 'answer' | 'refusal' | 'interruption' = turnOutcome.ok
          ? 'answer'
          : turnOutcome.kind === 'refused'
            ? 'refusal'
            : 'interruption';

        if (!turnOutcome.ok && providerCalled && !disposed && isWriterActive()) {
          autoResubmitBlocked = true;
          recoveryNotice =
            recoveryNotice ??
            'The remote turn was interrupted after dispatch. Inspect the saved conversation before retrying; automatic resubmission is blocked.';
          publish();
        }

        input.onStage?.({
          stage: 'reply-saved',
          runId: lease.runId,
          epoch: lease.epoch,
          userMessageId: ids.userMessageId,
          terminalMessageId: ids.terminalMessageId,
          terminalOperationId: ids.terminalOperationId,
          ...(committedIndexRevision !== undefined
            ? { indexRevision: committedIndexRevision }
            : {}),
          savedOutcomeKind,
        });

        if (turnOutcome.ok) {
          finalLeaseOutcome = 'completed';
          return Object.freeze({
            ok: true as const,
            kind: resolvedTurnKind,
            text: resolvedTurnText ?? turnOutcome.text,
            runId: lease.runId,
            epoch: lease.epoch,
            projectId: browserProjectId,
            sessionId: lease.scope.sessionId,
            userMessageId: ids.userMessageId,
            terminalMessageId: ids.terminalMessageId,
            ...(committedIndexRevision === undefined
              ? {}
              : { indexRevision: committedIndexRevision }),
            providerCalled: turnOutcome.providerCalled,
            ...(turnOutcome.fromContextBudget === true ? { fromContextBudget: true as const } : {}),
            ...(turnOutcome.acpContinuationMode === undefined
              ? {}
              : { acpContinuationMode: turnOutcome.acpContinuationMode }),
            ...(turnOutcome.acpBindingRefId === undefined
              ? {}
              : { acpBindingRefId: turnOutcome.acpBindingRefId }),
            ...(turnOutcome.acpBindingRevision === undefined
              ? {}
              : { acpBindingRevision: turnOutcome.acpBindingRevision }),
            turnOutcome,
          });
        }

        finalLeaseOutcome = turnOutcome.kind === 'cancelled' ? 'cancelled' : 'failed';
        return Object.freeze({
          ok: false as const,
          reason:
            turnOutcome.kind === 'cancelled'
              ? ('turn-cancelled' as const)
              : turnOutcome.kind === 'refused'
                ? ('turn-refused' as const)
                : ('turn-failed' as const),
          code: turnOutcome.code,
          message: turnOutcome.message,
          ...(turnOutcome.hostSummary !== undefined
            ? { hostSummary: turnOutcome.hostSummary }
            : {}),
          runId: lease.runId,
          epoch: lease.epoch,
          userSaved: true,
          userMessageId: ids.userMessageId,
          terminalSaved: true,
          terminalMessageId: ids.terminalMessageId,
          providerCalled,
          autoResubmitBlocked: providerCalled,
          turnOutcome,
        });
      } finally {
        input.signal?.removeEventListener('abort', onExternalAbort);
        cancelHandlers.delete(lease.leaseId);
        drainingCancelHandlers.delete(lease.leaseId);
        cancellingLeaseIds.delete(lease.leaseId);
        const released = turnLeases.finish(lease, finalLeaseOutcome);
        if (released.ok) {
          lastTurnOutcome = Object.freeze({
            leaseId: lease.leaseId,
            runId: lease.runId,
            epoch: lease.epoch,
            outcome: finalLeaseOutcome,
            at: now(),
          });
          publish();
        }
      }
    },

    async recordDeferredRemoteTerminalOutcome(input) {
      const scopeError = verifyScope(input.scope, { requireActiveSession: false });
      if (scopeError !== undefined || disposed || !isWriterActive()) {
        return { ok: false };
      }
      const targetSession = contract.sessions.find((s) => s.id === input.scope.sessionId);
      if (targetSession === undefined) return { ok: false };
      // Idempotent guard: never append duplicate terminal message ID.
      if (targetSession.conversation.messages.some((m) => m.id === input.messageId)) {
        return { ok: true, ...(nativeIndexRevision ? { indexRevision: nativeIndexRevision } : {}) };
      }
      const nextRecord = appendJoyCodeSessionMessage(
        contract,
        { projectId: browserProjectId, sessionId: input.scope.sessionId },
        {
          id: input.messageId,
          role: 'assistant',
          body: input.body,
          createdAt: now(),
        },
      );
      const host = nativeSessionHost;
      if (host !== undefined && !nativeWritesBlocked) {
        const indexRev = makeIndexRevision();
        const queued: Promise<JoyCodeProjectExactCommitResult> = nativeCommitQueue
          .catch(() => undefined)
          .then(async (): Promise<JoyCodeProjectExactCommitResult> => {
            if (disposed || !isWriterActive() || nativeSessionHost !== host) {
              return { status: 'uncertain', reason: 'scope-changed' };
            }
            return commitJoyCodeProjectWithExactRetry({
              host,
              expectedIndexRevision: nativeIndexRevision ?? null,
              indexRevision: indexRev,
              operationId: input.operationId,
              record: nextRecord,
              isCurrent: () => !disposed && isWriterActive() && nativeSessionHost === host,
            });
          });
        nativeCommitQueue = queued.then(() => undefined);
        const stageResult = await queued;
        if (stageResult.status !== 'committed' && stageResult.status !== 'replayed') {
          return { ok: false };
        }
        nativeIndexRevision = indexRev;
        nativeLastCommitted = JSON.stringify(nextRecord);
        contract = nextRecord;
        mirrorConfirmedSession(nextRecord);
        publish();
        return { ok: true, indexRevision: indexRev };
      }
      contract = nextRecord;
      persistBrowserOnlyFallback(nextRecord);
      publish();
      return { ok: true };
    },

    isLeaseCurrent,

    appendPublicEvents(lease, events, at) {
      if (!isLeaseCurrent(lease)) return false;
      const writeError = checkWriteReadiness(lease.origin);
      if (writeError !== undefined) return false;
      const next = appendJoyCodeSessionPublicEvents(contract, events, at);
      if (next === undefined) return false;
      if (next !== contract) {
        contract = next;
        try {
          persistSessionAutosaveLocally(next);
        } catch {
          // Local mirror catches up after native commit.
        }
        publish();
        void scheduleAutoCommit(next);
      }
      return true;
    },

    updateConversationForLease(lease, updater) {
      if (!isLeaseCurrent(lease)) return false;
      const active = getActiveSession(contract, storage, browserProjectId, now);
      if (active.id !== lease.scope.sessionId) return false;
      try {
        const nextConversation = updater(active.conversation);
        const next = updateJoyCodeSessionConversation(contract, nextConversation);
        contract = next;
        try {
          persistBrowserOnlyFallback(next);
        } catch {
          persistenceNotice =
            'This session changed in another window or storage is unavailable. Your current conversation is still open; reload before continuing.';
        }
        publish();
        void scheduleAutoCommit(next);
        return true;
      } catch {
        return false;
      }
    },

    noteDraftInput(text) {
      liveDraft = text;
      draftEditEpoch += 1;
      return draftEditEpoch;
    },

    getLiveDraft() {
      return Object.freeze({ text: liveDraft, epoch: draftEditEpoch });
    },

    flushDraft(text) {
      if (disposed || transitioning || !isWriterActive()) return false;
      const targetDraft = text ?? liveDraft;
      liveDraft = targetDraft;
      const active = contract.sessions.find((entry) => entry.id === contract.activeSessionId);
      if ((active?.draft ?? '') === targetDraft) return true;
      try {
        const next = updateJoyCodeSessionDraftForSession(
          contract,
          contract.activeSessionId,
          targetDraft,
        );
        contract = next;
        persistSessionAutosaveLocally(next);
        publish();
        void scheduleAutoCommit(next);
        return true;
      } catch (error) {
        persistenceNotice =
          error instanceof Error && /draft is too long/i.test(error.message)
            ? 'Draft exceeds the 64,000-character limit and was not saved.'
            : 'This session draft changed in another window or could not be saved.';
        publish();
        return false;
      }
    },

    updateConversationScoped(scope, updater) {
      if (transitioning) return false;
      const scopeError = verifyScope(scope, { requireActiveSession: true });
      if (scopeError !== undefined) return false;
      const active = getActiveSession(contract, storage, browserProjectId, now);
      try {
        const nextConversation = updater(active.conversation);
        const next = updateJoyCodeSessionConversation(contract, nextConversation);
        contract = next;
        try {
          persistBrowserOnlyFallback(next);
        } catch {
          persistenceNotice =
            'This session changed in another window or storage is unavailable. Your current conversation is still open; reload before continuing.';
        }
        publish();
        void scheduleAutoCommit(next);
        return true;
      } catch {
        persistenceNotice =
          'This session changed in another window or storage is unavailable. Your current conversation is still open; reload before continuing.';
        publish();
        return false;
      }
    },

    async createSession(scope, origin, mutationOptions) {
      if (origin !== 'desktop')
        return Object.freeze({ ok: false, reason: 'origin-forbidden' as const });
      const scopeError = verifyScope(scope, { requireActiveSession: false });
      if (scopeError !== undefined) return Object.freeze({ ok: false, reason: scopeError });
      const writeError = checkWriteReadiness(origin);
      if (writeError !== undefined) return Object.freeze({ ok: false, reason: writeError });
      if (transitioning) return Object.freeze({ ok: false, reason: 'switching' as const });

      transitioning = true;
      turnLeases.setSwitching(verifiedCatalogProjectId, browserProjectId, true);
      scopeEpoch += 1;
      const transitionEpoch = scopeEpoch;
      const startedDraftEpoch = draftEditEpoch;
      const outgoingSessionId = contract.activeSessionId;
      publish();

      cancelActiveDesktopTurnForSwitch(
        'JOY run cancelled after starting a new session.',
        mutationOptions?.onBeforeLocalSwitch,
      );

      const timestamp = now();
      try {
        const current = contractWithCurrentDraft();
        const next = createJoyCodeProjectSession(
          current,
          makeSessionId(),
          timestamp,
          makeEventId(),
        );
        const commitResult = await commitNativeSessionContract(next);
        if (!commitResult.ok) throw new Error(commitResult.code ?? 'COMMIT_FAILED');
        if (disposed || !isWriterActive() || scopeEpoch !== transitionEpoch) {
          return Object.freeze({
            ok: false,
            reason: disposed ? ('disposed' as const) : ('scope-mismatch' as const),
          });
        }
        mirrorConfirmedSession(next);
        const preserved =
          draftEditEpoch === startedDraftEpoch
            ? next
            : updateJoyCodeSessionDraftForSession(next, outgoingSessionId, liveDraft);
        contract = preserved;
        liveDraft = '';
        if (nativeProjectSessionHostFactory === undefined) {
          const selected = getActiveSession(preserved, storage, browserProjectId, now);
          saveJoyCodeConversation(storage, browserProjectId, selected.conversation);
        }
        publish();
        if (preserved !== next) {
          try {
            persistLocalSessionContract(preserved, false);
            const followUp = await commitNativeSessionContract(preserved);
            if (!followUp.ok) throw new Error(followUp.code ?? 'COMMIT_FAILED');
            if (!disposed && isWriterActive() && scopeEpoch === transitionEpoch) {
              mirrorConfirmedSession(preserved);
              publish();
            }
          } catch {
            if (!disposed && scopeEpoch === transitionEpoch) {
              persistenceNotice =
                'The new session is active, but the outgoing draft could not be fully saved. Keep this panel open and copy the draft before continuing.';
              publish();
            }
          }
        }
        return Object.freeze({ ok: true, activeSessionId: preserved.activeSessionId, contract });
      } catch {
        return Object.freeze({
          ok: false,
          reason: nativeWritesBlocked
            ? ('native-writes-blocked' as const)
            : ('commit-failed' as const),
          message: 'A new session could not be created.',
        });
      } finally {
        if (!disposed && scopeEpoch === transitionEpoch) {
          transitioning = false;
          turnLeases.setSwitching(verifiedCatalogProjectId, browserProjectId, false);
          publish();
        }
      }
    },

    async branchSession(scope, upToMessageId, origin, mutationOptions) {
      if (origin !== 'desktop')
        return Object.freeze({ ok: false, reason: 'origin-forbidden' as const });
      const scopeError = verifyScope(scope, { requireActiveSession: false });
      if (scopeError !== undefined) return Object.freeze({ ok: false, reason: scopeError });
      const writeError = checkWriteReadiness(origin);
      if (writeError !== undefined) return Object.freeze({ ok: false, reason: writeError });
      if (transitioning) return Object.freeze({ ok: false, reason: 'switching' as const });

      transitioning = true;
      turnLeases.setSwitching(verifiedCatalogProjectId, browserProjectId, true);
      scopeEpoch += 1;
      const transitionEpoch = scopeEpoch;
      const startedDraftEpoch = draftEditEpoch;
      const outgoingSessionId = contract.activeSessionId;
      publish();

      cancelActiveDesktopTurnForSwitch(
        'JOY run cancelled after branching the session.',
        mutationOptions?.onBeforeLocalSwitch,
      );

      const timestamp = now();
      try {
        const current = contractWithCurrentDraft();
        const next = branchJoyCodeProjectSession(
          current,
          makeSessionId(),
          upToMessageId,
          timestamp,
          makeEventId(),
        );
        const commitResult = await commitNativeSessionContract(next);
        if (!commitResult.ok) throw new Error(commitResult.code ?? 'COMMIT_FAILED');
        if (disposed || !isWriterActive() || scopeEpoch !== transitionEpoch) {
          return Object.freeze({
            ok: false,
            reason: disposed ? ('disposed' as const) : ('scope-mismatch' as const),
          });
        }
        mirrorConfirmedSession(next);
        const preserved =
          draftEditEpoch === startedDraftEpoch
            ? next
            : updateJoyCodeSessionDraftForSession(next, outgoingSessionId, liveDraft);
        contract = preserved;
        liveDraft = '';
        if (nativeProjectSessionHostFactory === undefined) {
          const selected = getActiveSession(preserved, storage, browserProjectId, now);
          saveJoyCodeConversation(storage, browserProjectId, selected.conversation);
        }
        publish();
        if (preserved !== next) {
          try {
            persistLocalSessionContract(preserved, false);
            const followUp = await commitNativeSessionContract(preserved);
            if (!followUp.ok) throw new Error(followUp.code ?? 'COMMIT_FAILED');
            if (!disposed && isWriterActive() && scopeEpoch === transitionEpoch) {
              mirrorConfirmedSession(preserved);
              publish();
            }
          } catch {
            if (!disposed && scopeEpoch === transitionEpoch) {
              persistenceNotice =
                'The branched session is active, but the outgoing draft could not be fully saved. Keep this panel open and copy the draft before continuing.';
              publish();
            }
          }
        }
        return Object.freeze({ ok: true, activeSessionId: preserved.activeSessionId, contract });
      } catch {
        return Object.freeze({
          ok: false,
          reason: nativeWritesBlocked
            ? ('native-writes-blocked' as const)
            : ('commit-failed' as const),
          message: 'A branched session could not be created from this message.',
        });
      } finally {
        if (!disposed && scopeEpoch === transitionEpoch) {
          transitioning = false;
          turnLeases.setSwitching(verifiedCatalogProjectId, browserProjectId, false);
          publish();
        }
      }
    },

    async renameSession(scope, targetSessionId, title, origin) {
      if (origin !== 'desktop')
        return Object.freeze({ ok: false, reason: 'origin-forbidden' as const });
      const scopeError = verifyScope(scope, { requireActiveSession: false });
      if (scopeError !== undefined) return Object.freeze({ ok: false, reason: scopeError });
      const writeError = checkWriteReadiness(origin);
      if (writeError !== undefined) return Object.freeze({ ok: false, reason: writeError });
      if (transitioning) return Object.freeze({ ok: false, reason: 'switching' as const });

      transitioning = true;
      turnLeases.setSwitching(verifiedCatalogProjectId, browserProjectId, true);
      scopeEpoch += 1;
      const transitionEpoch = scopeEpoch;
      publish();

      const timestamp = now();
      try {
        const current = contractWithCurrentDraft();
        const next = renameJoyCodeProjectSession(
          current,
          targetSessionId,
          title,
          timestamp,
          makeEventId(),
        );
        const commitResult = await commitNativeSessionContract(next);
        if (!commitResult.ok) throw new Error(commitResult.code ?? 'COMMIT_FAILED');
        if (disposed || !isWriterActive() || scopeEpoch !== transitionEpoch) {
          return Object.freeze({
            ok: false,
            reason: disposed ? ('disposed' as const) : ('scope-mismatch' as const),
          });
        }
        mirrorConfirmedSession(next);
        contract = next;
        publish();
        return Object.freeze({ ok: true, activeSessionId: next.activeSessionId, contract });
      } catch {
        return Object.freeze({
          ok: false,
          reason: nativeWritesBlocked
            ? ('native-writes-blocked' as const)
            : ('commit-failed' as const),
          message: 'The session name could not be saved.',
        });
      } finally {
        if (!disposed && scopeEpoch === transitionEpoch) {
          transitioning = false;
          turnLeases.setSwitching(verifiedCatalogProjectId, browserProjectId, false);
          publish();
        }
      }
    },

    async restoreSessionTitle(scope, targetSessionId, previousTitle, origin) {
      if (origin !== 'desktop')
        return Object.freeze({ ok: false, reason: 'origin-forbidden' as const });
      const scopeError = verifyScope(scope, { requireActiveSession: false });
      if (scopeError !== undefined) return Object.freeze({ ok: false, reason: scopeError });
      const writeError = checkWriteReadiness(origin);
      if (writeError !== undefined) return Object.freeze({ ok: false, reason: writeError });
      if (transitioning) return Object.freeze({ ok: false, reason: 'switching' as const });

      transitioning = true;
      turnLeases.setSwitching(verifiedCatalogProjectId, browserProjectId, true);
      scopeEpoch += 1;
      const transitionEpoch = scopeEpoch;
      publish();

      const timestamp = now();
      try {
        const current = contractWithCurrentDraft();
        const next = restoreJoyCodeProjectSessionTitle(
          current,
          targetSessionId,
          previousTitle,
          timestamp,
          makeEventId(),
        );
        const commitResult = await commitNativeSessionContract(next);
        if (!commitResult.ok) throw new Error(commitResult.code ?? 'COMMIT_FAILED');
        if (disposed || !isWriterActive() || scopeEpoch !== transitionEpoch) {
          return Object.freeze({
            ok: false,
            reason: disposed ? ('disposed' as const) : ('scope-mismatch' as const),
          });
        }
        mirrorConfirmedSession(next);
        contract = next;
        publish();
        return Object.freeze({ ok: true, activeSessionId: next.activeSessionId, contract });
      } catch {
        return Object.freeze({
          ok: false,
          reason: nativeWritesBlocked
            ? ('native-writes-blocked' as const)
            : ('commit-failed' as const),
          message: 'The prior session name could not be restored.',
        });
      } finally {
        if (!disposed && scopeEpoch === transitionEpoch) {
          transitioning = false;
          turnLeases.setSwitching(verifiedCatalogProjectId, browserProjectId, false);
          publish();
        }
      }
    },

    async archiveSession(scope, targetSessionId, origin, mutationOptions) {
      return runManageMutation('archive', scope, targetSessionId, origin, mutationOptions);
    },

    async restoreSession(scope, targetSessionId, origin) {
      return runManageMutation('restore', scope, targetSessionId, origin);
    },

    async deleteSession(scope, targetSessionId, origin, mutationOptions) {
      return runManageMutation('delete', scope, targetSessionId, origin, mutationOptions);
    },

    async recoverNativeSessions(scope, recoveryOptions) {
      const host = nativeRecoveryHost;
      if (
        host === undefined ||
        disposed ||
        !isWriterActive() ||
        transitioning ||
        recoveryOptions?.isBusy === true ||
        verifyScope(scope, { requireActiveSession: false }) !== undefined
      ) {
        return Object.freeze({ ok: false });
      }

      const sourceRaw = readLocalSessionIndexRaw(storage, browserProjectId);
      let sourceRecord: unknown;
      try {
        sourceRecord = sourceRaw === null ? undefined : JSON.parse(sourceRaw);
      } catch {
        sourceRecord = undefined;
      }
      if (sourceRaw === null || !isJoyCodeProjectSessionContract(sourceRecord, browserProjectId)) {
        nativeRecoveryAvailable = false;
        persistenceNotice = 'The local session copy is unavailable. No native data was changed.';
        publish();
        return Object.freeze({ ok: false, notice: persistenceNotice });
      }
      const sourceActive = sourceRecord.sessions.find(
        (entry) => entry.id === sourceRecord.activeSessionId,
      );
      const effectiveDraft = recoveryOptions?.currentDraft ?? liveDraft;
      if (
        JSON.stringify(contract) !== JSON.stringify(sourceRecord) ||
        (sourceActive?.draft ?? '') !== effectiveDraft
      ) {
        nativeRecoveryAvailable = false;
        persistenceNotice =
          'The open session differs from the local session copy. Reload before recovery; your data is preserved.';
        publish();
        return Object.freeze({ ok: false, notice: persistenceNotice });
      }

      transitioning = true;
      turnLeases.setSwitching(verifiedCatalogProjectId, browserProjectId, true);
      scopeEpoch += 1;
      const epoch = scopeEpoch;
      persistenceNotice = 'Restoring native sessions.';
      publish();

      cancelActiveDesktopTurnForSwitch(
        'JOY run cancelled before session recovery.',
        recoveryOptions?.onBeforeRecover,
      );

      const assertCurrent = () => {
        if (
          disposed ||
          !isWriterActive() ||
          scopeEpoch !== epoch ||
          nativeRecoveryHost !== host ||
          readLocalSessionIndexRaw(storage, browserProjectId) !== sourceRaw ||
          JSON.stringify(contract) !== JSON.stringify(sourceRecord) ||
          (sourceActive?.draft ?? '') !== liveDraft
        ) {
          throw new Error('Recovery source or project changed.');
        }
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
        ) {
          throw new Error('Recovery unavailable.');
        }
        const indexRevision = makeIndexRevision();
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
        ) {
          throw new Error('Recovery receipt could not be verified.');
        }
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
        ) {
          throw new Error('Recovery readback could not be verified.');
        }
        nativeIndexRevision = indexRevision;
        nativeLastCommitted = JSON.stringify(sourceRecord);
        nativeSessionHost = host;
        nextNativeHostSerial += 1;
        nativeHostId = `native-host-${nextNativeHostSerial}`;
        nativeRecoveryHost = undefined;
        nativeWritesBlocked = false;
        nativeMode = 'ready';
        nativeRecoveryAvailable = false;
        persistenceNotice = 'Native sessions restored. The damaged original is preserved locally.';
        publish();
        return Object.freeze({ ok: true });
      } catch {
        if (!disposed && scopeEpoch === epoch && nativeRecoveryHost === host) {
          nativeWritesBlocked = true;
          nativeRecoveryAvailable = false;
          persistenceNotice =
            'Native session recovery could not be verified. Your local session copy is preserved; reload before retrying.';
          publish();
        }
        return Object.freeze({ ok: false, notice: persistenceNotice });
      } finally {
        if (
          !disposed &&
          scopeEpoch === epoch &&
          (nativeRecoveryHost === host || nativeSessionHost === host)
        ) {
          transitioning = false;
          turnLeases.setSwitching(verifiedCatalogProjectId, browserProjectId, false);
          publish();
        }
      }
    },

    async retryNativeSync() {
      return reconcileNativeSessions('retry');
    },

    async reloadNativeSessions() {
      return reconcileNativeSessions('reload');
    },

    start,

    dispose() {
      if (disposed) return;
      disposed = true;
      scopeEpoch += 1;
      transitioning = false;
      const active = turnLeases.getActiveForProject(verifiedCatalogProjectId, browserProjectId);
      if (active !== undefined) {
        const handler =
          drainingCancelHandlers.get(active.leaseId) ?? cancelHandlers.get(active.leaseId);
        cancelHandlers.delete(active.leaseId);
        drainingCancelHandlers.delete(active.leaseId);
        cancellingLeaseIds.delete(active.leaseId);
        handler?.('Joy Code session coordinator disposed.');
      }
      cancelHandlers.clear();
      drainingCancelHandlers.clear();
      cancellingLeaseIds.clear();
      turnLeases.dispose();
      nativeSessionHost = undefined;
      nativeRecoveryHost = undefined;
      nativeHostId = undefined;
      resolveNativeReady();
      publish();
    },
  };

  async function reconcileNativeSessions(
    mode: 'retry' | 'reload',
  ): Promise<JoyCodeNativeRecoveryResult> {
    if (disposed || !isWriterActive() || transitioning) return Object.freeze({ ok: false });
    if (nativeProjectSessionHostFactory === undefined) {
      nativeWritesBlocked = false;
      autoResubmitBlocked = false;
      persistenceNotice = undefined;
      recoveryNotice = undefined;
      publish();
      return Object.freeze({ ok: true });
    }
    let host = nativeSessionHost ?? nativeRecoveryHost;
    if (host === undefined) {
      try {
        host = await nativeProjectSessionHostFactory();
      } catch {
        host = undefined;
      }
    }
    if (host === undefined || disposed || !isWriterActive()) {
      persistenceNotice = 'Native sessions are unavailable. Your local session copy is preserved.';
      publish();
      return Object.freeze({ ok: false, notice: persistenceNotice });
    }
    if (
      host.browserProjectId !== browserProjectId ||
      (options.catalogProjectId !== undefined && host.catalogProjectId !== options.catalogProjectId)
    ) {
      return Object.freeze({ ok: false, notice: 'Native session scope mismatch.' });
    }
    try {
      let response = await host.readProject();
      if (isRecord(response) && response.status === 'stale-project') {
        response = await host.readProject();
      }
      if (disposed || !isWriterActive()) return Object.freeze({ ok: false });
      if (!isRecord(response)) throw new Error('Invalid native session read');
      const readCapacity = extractReceiptCapacity(response);
      if (readCapacity !== undefined) receiptCapacity = readCapacity;

      verifiedCatalogProjectId = host.catalogProjectId;
      nativeSessionHost = host;
      if (nativeHostId === undefined) {
        nextNativeHostSerial += 1;
        nativeHostId = `native-host-${nextNativeHostSerial}`;
      }

      if (response.status === 'missing') {
        nativeIndexRevision = null;
        nativeWritesBlocked = false;
        autoResubmitBlocked = false;
        nativeMode = 'ready';
        persistenceNotice = undefined;
        recoveryNotice = undefined;
        publish();
        if (mode === 'retry') {
          const saved = await commitNativeSessionContract(contract, { mirrorIfCurrent: true });
          return saved.ok
            ? Object.freeze({ ok: true })
            : Object.freeze({
                ok: false,
                ...(persistenceNotice ? { notice: persistenceNotice } : {}),
              });
        }
        return Object.freeze({ ok: true });
      }

      if (
        response.status !== 'ready' ||
        response.projectId !== host.catalogProjectId ||
        (response.indexRevision !== null && typeof response.indexRevision !== 'string') ||
        !isJoyCodeProjectSessionContract(response.record, host.catalogProjectId)
      ) {
        persistenceNotice =
          'Native session reload could not verify the stored record. Your local session copy is preserved.';
        publish();
        return Object.freeze({ ok: false, notice: persistenceNotice });
      }

      const browserRecord = mapContractProjectId(response.record, host.browserProjectId);

      // BUG-P11-JC-17: Explicit `Reload session` accepts the authoritative native snapshot and
      // clears the conflict/write-block deadlock immediately without forcing a re-commit that
      // could fail and re-lock New session / Send message.
      if (mode === 'reload') {
        nativeIndexRevision = response.indexRevision;
        nativeLastCommitted = JSON.stringify(browserRecord);
        nativeWritesBlocked = false;
        autoResubmitBlocked = false;
        nativeMode = 'ready';
        nativeRecoveryAvailable = false;
        contract = browserRecord;
        const selected = getActiveSession(browserRecord, storage, browserProjectId, now);
        liveDraft = selected.draft ?? '';
        persistenceNotice = undefined;
        recoveryNotice = undefined;
        try {
          localSessionIndexRaw = saveJoyCodeLocalSessionProject(
            storage,
            browserProjectId,
            browserRecord,
            undefined,
            true,
          );
        } catch {
          // Keep reloaded record in memory.
        }
        publish();
        return Object.freeze({ ok: true });
      }

      const localRecord = contractWithCurrentDraft();
      const merged =
        mergeSessionsPreservingLocalMessages(browserRecord, localRecord) ?? browserRecord;

      nativeIndexRevision = response.indexRevision;
      nativeLastCommitted = JSON.stringify(browserRecord);
      nativeWritesBlocked = false;
      autoResubmitBlocked = false;
      nativeMode = 'ready';
      nativeRecoveryAvailable = false;
      contract = merged;
      const selected = getActiveSession(merged, storage, browserProjectId, now);
      liveDraft = selected.draft ?? '';
      persistenceNotice = undefined;
      recoveryNotice = undefined;

      const needsCommit = JSON.stringify(merged) !== JSON.stringify(browserRecord);
      if (needsCommit) {
        try {
          localSessionIndexRaw = saveJoyCodeLocalSessionProject(
            storage,
            browserProjectId,
            merged,
            undefined,
            false,
          );
        } catch {
          // Keep merged record in memory.
        }
        publish();
        let saved = await commitNativeSessionContract(merged, { mirrorIfCurrent: true });
        if (!saved.ok && saved.code === 'CAS_FAILED' && !disposed && isWriterActive()) {
          // One clean re-read + re-merge pass if another write raced right during Retry save.
          const fresh = await host.readProject();
          if (
            !disposed &&
            isWriterActive() &&
            isRecord(fresh) &&
            fresh.status === 'ready' &&
            fresh.projectId === host.catalogProjectId &&
            (fresh.indexRevision === null || typeof fresh.indexRevision === 'string') &&
            isJoyCodeProjectSessionContract(fresh.record, host.catalogProjectId)
          ) {
            const freshBrowser = mapContractProjectId(fresh.record, host.browserProjectId);
            const remerged =
              mergeSessionsPreservingLocalMessages(freshBrowser, merged) ?? freshBrowser;
            nativeIndexRevision = fresh.indexRevision;
            nativeLastCommitted = JSON.stringify(freshBrowser);
            nativeWritesBlocked = false;
            autoResubmitBlocked = false;
            contract = remerged;
            persistenceNotice = undefined;
            recoveryNotice = undefined;
            publish();
            saved = await commitNativeSessionContract(remerged, { mirrorIfCurrent: true });
          }
        }
        return saved.ok
          ? Object.freeze({ ok: true })
          : Object.freeze({
              ok: false,
              ...(persistenceNotice ? { notice: persistenceNotice } : {}),
            });
      }

      try {
        localSessionIndexRaw = saveJoyCodeLocalSessionProject(
          storage,
          browserProjectId,
          browserRecord,
          undefined,
          true,
        );
      } catch {
        // Keep reloaded record in memory.
      }
      publish();
      return Object.freeze({ ok: true });
    } catch {
      persistenceNotice =
        'Native session reload failed. Your local session copy is preserved; retry when ready.';
      publish();
      return Object.freeze({ ok: false, notice: persistenceNotice });
    }
  }

  async function runManageMutation(
    action: 'archive' | 'restore' | 'delete',
    scope: JoyCodeSessionScope,
    targetSessionId: string,
    origin: JoyCodeTurnOrigin,
    mutationOptions?: JoyCodeSessionSelectOptions,
  ): Promise<JoyCodeSessionSelectResult> {
    if (origin !== 'desktop')
      return Object.freeze({ ok: false, reason: 'origin-forbidden' as const });
    const scopeError = verifyScope(scope, { requireActiveSession: false });
    if (scopeError !== undefined) return Object.freeze({ ok: false, reason: scopeError });
    const writeError = checkWriteReadiness(origin);
    if (writeError !== undefined) return Object.freeze({ ok: false, reason: writeError });
    if (transitioning) return Object.freeze({ ok: false, reason: 'switching' as const });

    transitioning = true;
    turnLeases.setSwitching(verifiedCatalogProjectId, browserProjectId, true);
    scopeEpoch += 1;
    const transitionEpoch = scopeEpoch;
    publish();

    const timestamp = now();
    try {
      const current = contractWithCurrentDraft();
      const previousActiveId = current.activeSessionId;
      let next: JoyCodeProjectSessionContract;
      if (action === 'archive') {
        if (targetSessionId === current.activeSessionId) {
          const replacement = current.sessions.find(
            (entry) => entry.id !== targetSessionId && entry.archivedAt === undefined,
          );
          if (replacement === undefined) throw new Error('JOY_CODE_SESSION_LAST_SESSION');
          next = activateJoyCodeProjectSession(current, replacement.id, timestamp, makeEventId());
          next = archiveJoyCodeProjectSession(next, targetSessionId, timestamp, makeEventId());
        } else {
          next = archiveJoyCodeProjectSession(current, targetSessionId, timestamp, makeEventId());
        }
      } else if (action === 'restore') {
        next = restoreJoyCodeProjectSession(current, targetSessionId, timestamp, makeEventId());
      } else {
        next = deleteJoyCodeProjectSession(current, targetSessionId, makeEventId(), timestamp);
      }

      if (next.activeSessionId !== previousActiveId) {
        cancelActiveDesktopTurnForSwitch(
          'JOY run cancelled after changing the active session.',
          mutationOptions?.onBeforeLocalSwitch,
        );
      }
      const commitResult = await commitNativeSessionContract(next);
      if (!commitResult.ok) throw new Error(commitResult.code ?? 'COMMIT_FAILED');
      if (disposed || !isWriterActive() || scopeEpoch !== transitionEpoch) {
        return Object.freeze({
          ok: false,
          reason: disposed ? ('disposed' as const) : ('scope-mismatch' as const),
        });
      }
      mirrorConfirmedSession(next);
      contract = next;
      if (next.activeSessionId !== previousActiveId) {
        const selected = getActiveSession(next, storage, browserProjectId, now);
        liveDraft = selected.draft ?? '';
        if (nativeProjectSessionHostFactory === undefined) {
          saveJoyCodeConversation(storage, browserProjectId, selected.conversation);
        }
      }
      publish();
      return Object.freeze({ ok: true, activeSessionId: next.activeSessionId, contract });
    } catch {
      return Object.freeze({
        ok: false,
        reason: nativeWritesBlocked
          ? ('native-writes-blocked' as const)
          : ('commit-failed' as const),
        message: 'The session change could not be saved.',
      });
    } finally {
      if (!disposed && scopeEpoch === transitionEpoch) {
        transitioning = false;
        turnLeases.setSwitching(verifiedCatalogProjectId, browserProjectId, false);
        publish();
      }
    }
  }
}

function mergeAdditiveSessions(
  nativeRecord: JoyCodeProjectSessionContract,
  localRecord: JoyCodeProjectSessionContract,
): JoyCodeProjectSessionContract | undefined {
  if (nativeRecord.projectId !== localRecord.projectId) return undefined;
  let sawAddition = false;
  const nativeById = new Map(nativeRecord.sessions.map((s) => [s.id, s]));
  const mergedSessions: JoyCodeProjectSession[] = [];
  for (const localSession of localRecord.sessions) {
    const nativeSession = nativeById.get(localSession.id);
    if (nativeSession === undefined) {
      sawAddition = true;
      mergedSessions.push(localSession);
      continue;
    }
    nativeById.delete(localSession.id);
    const nativeMessages = nativeSession.conversation.messages;
    const localMessages = localSession.conversation.messages;
    if (localMessages.length < nativeMessages.length) return undefined;
    for (let i = 0; i < nativeMessages.length; i += 1) {
      if (
        localMessages[i]?.id !== nativeMessages[i]?.id ||
        localMessages[i]?.body !== nativeMessages[i]?.body ||
        localMessages[i]?.role !== nativeMessages[i]?.role
      ) {
        return undefined;
      }
    }
    if (localMessages.length > nativeMessages.length) {
      sawAddition = true;
      const nextDraft = localSession.draft ?? nativeSession.draft;
      mergedSessions.push({
        ...nativeSession,
        updatedAt:
          localSession.updatedAt > nativeSession.updatedAt
            ? localSession.updatedAt
            : nativeSession.updatedAt,
        ...(nextDraft === undefined ? {} : { draft: nextDraft }),
        conversation: {
          ...nativeSession.conversation,
          messages: localMessages,
          updatedAt: localSession.conversation.updatedAt,
        },
      });
    } else {
      mergedSessions.push(nativeSession);
    }
  }
  if (!sawAddition) return undefined;
  // Append any native sessions missing from local so nothing from the server is dropped.
  for (const remaining of nativeById.values()) {
    mergedSessions.push(remaining);
  }
  return {
    ...nativeRecord,
    activeSessionId: mergedSessions.some((s) => s.id === localRecord.activeSessionId)
      ? localRecord.activeSessionId
      : nativeRecord.activeSessionId,
    sessions: mergedSessions,
  };
}

function mergeSessionsPreservingLocalMessages(
  nativeRecord: JoyCodeProjectSessionContract,
  localRecord: JoyCodeProjectSessionContract,
): JoyCodeProjectSessionContract | undefined {
  if (nativeRecord.projectId !== localRecord.projectId) return undefined;
  const localById = new Map(localRecord.sessions.map((s) => [s.id, s]));
  const mergedSessions: JoyCodeProjectSession[] = nativeRecord.sessions.map((nativeSession) => {
    const localSession = localById.get(nativeSession.id);
    if (localSession === undefined) return nativeSession;
    localById.delete(nativeSession.id);
    const seenIds = new Set(nativeSession.conversation.messages.map((m) => m.id));
    const extraLocalMessages = localSession.conversation.messages.filter((m) => !seenIds.has(m.id));
    if (extraLocalMessages.length === 0) return nativeSession;
    return {
      ...nativeSession,
      updatedAt:
        localSession.updatedAt > nativeSession.updatedAt
          ? localSession.updatedAt
          : nativeSession.updatedAt,
      conversation: {
        ...nativeSession.conversation,
        messages: [...nativeSession.conversation.messages, ...extraLocalMessages],
        updatedAt:
          localSession.conversation.updatedAt > nativeSession.conversation.updatedAt
            ? localSession.conversation.updatedAt
            : nativeSession.conversation.updatedAt,
      },
    };
  });
  for (const extraSession of localById.values()) {
    mergedSessions.unshift(extraSession);
  }
  const activeSessionId = mergedSessions.some((s) => s.id === localRecord.activeSessionId)
    ? localRecord.activeSessionId
    : nativeRecord.activeSessionId;
  return {
    ...nativeRecord,
    activeSessionId,
    sessions: mergedSessions,
  };
}

function loadInitialContract(
  storage: ProjectWriterStorage,
  browserProjectId: string,
  initialSessionId: string | undefined,
  makeSessionId: () => string,
  now: () => string,
): JoyCodeProjectSessionContract {
  const loaded = loadJoyCodeLocalSessionProject(storage, browserProjectId);
  if (loaded.status === 'ready') return loaded.record;
  if (loaded.status === 'corrupt' && loaded.fallback !== undefined) return loaded.fallback;
  return createJoyCodeSessionProject(browserProjectId, initialSessionId ?? makeSessionId(), now());
}

function getActiveSession(
  record: JoyCodeProjectSessionContract,
  storage: ProjectWriterStorage,
  browserProjectId: string,
  now: () => string,
): JoyCodeProjectSession {
  const found = record.sessions.find((entry) => entry.id === record.activeSessionId);
  if (found !== undefined) return found;
  const timestamp = now();
  const fallbackConversation =
    loadJoyCodeConversation(storage, browserProjectId) ??
    createJoyCodeConversation(record.activeSessionId, timestamp);
  return {
    id: record.activeSessionId,
    createdAt: timestamp,
    updatedAt: timestamp,
    draft: '',
    conversation: fallbackConversation,
  };
}

function readLocalSessionIndexRaw(storage: ProjectWriterStorage, projectId: string): string | null {
  try {
    return storage.getItem(joyCodeLocalSessionIndexKey(projectId));
  } catch {
    return null;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function extractReceiptCapacity(response: unknown): JoyCodeReceiptCapacity | undefined {
  if (!isRecord(response) || !isRecord(response.receiptCapacity)) return undefined;
  const { used, limit, remaining } = response.receiptCapacity;
  if (
    typeof used === 'number' &&
    Number.isSafeInteger(used) &&
    used >= 0 &&
    typeof limit === 'number' &&
    Number.isSafeInteger(limit) &&
    limit >= 0 &&
    typeof remaining === 'number' &&
    Number.isSafeInteger(remaining) &&
    remaining >= 0
  ) {
    return Object.freeze({ used, limit, remaining });
  }
  return undefined;
}
