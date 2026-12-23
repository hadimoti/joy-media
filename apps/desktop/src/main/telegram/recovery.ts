import { createHash } from 'node:crypto';
import type {
  SqliteTelegramStateStore,
  TelegramReconciliationState,
  TelegramSavedOutcomeKind,
  TelegramUpdateJournalEntry,
} from '../../store/telegram-state.js';

import type { TelegramApprovalMode, TelegramRoutePolicy } from './types.js';

export const TRANSIENT_FRESHNESS_WINDOW_MS = 2 * 60 * 1000;

export interface ActiveRemoteRunRef {
  readonly runId: string;
  readonly epoch: number;
  readonly updateId: number;
}

export interface LiveGoalState {
  readonly objective: string;
  readonly criteria: readonly string[];
  readonly paused: boolean;
}

export interface LiveTaskItem {
  readonly id: string;
  readonly title: string;
  readonly status: 'pending' | 'in_progress' | 'done' | 'blocked';
}

export interface LiveTelegramBinding {
  readonly bindingId: string;
  readonly grantId: string;
  readonly pairingId?: string;
  readonly alias: string;
  readonly modelLabel: string;
  readonly routeKind?: 'provider' | 'acp';
  readonly continuationMode?: 'exact' | 'history';
  readonly policy: TelegramRoutePolicy;
  readonly allowAutoSafeAdditions: boolean;
  /** Ephemeral per-attachment approval mode; ALWAYS starts 'off' and resets on detach/switch/revoke/restart. */
  readonly approvalMode: TelegramApprovalMode;
  readonly approvalModeEpoch: number;
  readonly editorGeneration: number;
  readonly grantGeneration: number;
  readonly readyMessageId: number;
  readonly readyMessageDateSec: number;
  readonly readyAfterUpdateId: number;
  readonly batchMaxUpdateIdAtSwitch?: number;
  readonly createdAtMs: number;
  readonly activeRun?: ActiveRemoteRunRef;
  readonly activeGoal?: string;
  readonly goalState?: LiveGoalState;
  readonly tasks?: readonly LiveTaskItem[];
  readonly effort?: string;
  readonly queue?: readonly string[];
  readonly pendingSteer?: readonly string[];
  readonly pendingNextModel?: string;
  readonly pendingNextEffort?: string;
  readonly lastUserPrompt?: string;
  readonly lastRunFailed?: boolean;
  readonly turnCount?: number;
  readonly btwCount?: number;
}

export interface PublishBindingInput {
  readonly bindingId: string;
  readonly grantId: string;
  readonly pairingId?: string;
  readonly alias: string;
  readonly modelLabel: string;
  readonly routeKind?: 'provider' | 'acp';
  readonly continuationMode?: 'exact' | 'history';
  readonly policy?: TelegramRoutePolicy;
  readonly allowAutoSafeAdditions?: boolean;
  readonly editorGeneration: number;
  readonly grantGeneration: number;
  readonly readyMessageId: number;
  readonly readyMessageDateSec: number;
  readonly readyAfterUpdateId: number;
  readonly batchMaxUpdateIdAtSwitch?: number;
}

export type PromptFreshnessCode =
  | 'OFFLINE_BACKLOG_EXPIRED'
  | 'NO_ACTIVE_BINDING'
  | 'PREDATES_READY_MESSAGE'
  | 'STALE_REPLY_TARGET'
  | 'STALE_PROMPT_WINDOW';

export type PromptFreshnessDecision =
  | { readonly allowed: true }
  | {
      readonly allowed: false;
      readonly code: PromptFreshnessCode;
      readonly offerFreshPicker: boolean;
      readonly message: string;
    };

export interface RecoveryCoordinatorOptions {
  readonly now?: () => number;
  readonly freshnessWindowMs?: number;
  readonly onBindingInvalidated?: (reason: string) => void;
}

export interface TelegramRecoveryCoordinator {
  markGatewayStarted(): void;
  invalidateForSystemSleep(): void;
  markSystemResumed(): void;
  invalidateForEditorLoss(): void;
  invalidateForRevocation(): void;
  invalidateForLocalSwitch(): void;
  clearBinding(): void;
  publishBinding(input: PublishBindingInput): LiveTelegramBinding;
  updateLiveBindingContinuationMode(
    grantId: string,
    continuationMode: 'exact' | 'history',
  ): LiveTelegramBinding | undefined;
  updateLiveBindingMetadata(
    grantId: string,
    patch: {
      readonly alias?: string;
      readonly modelLabel?: string;
      readonly effort?: string;
      readonly continuationMode?: 'exact' | 'history';
      readonly activeGoal?: string | null;
      readonly goalState?: LiveGoalState | null;
      readonly tasks?: readonly LiveTaskItem[];
      readonly queue?: readonly string[];
      readonly pendingSteer?: readonly string[];
      readonly pendingNextModel?: string | null;
      readonly pendingNextEffort?: string | null;
      readonly lastUserPrompt?: string;
      readonly lastRunFailed?: boolean;
      readonly turnCount?: number;
      readonly btwCount?: number;
    },
  ): LiveTelegramBinding | undefined;
  setApprovalMode(
    mode: TelegramApprovalMode,
  ):
    | { readonly ok: true; readonly binding: LiveTelegramBinding }
    | { readonly ok: false; readonly reason: 'no-binding' | 'replies-only' | 'desktop-locked' };
  getLiveBinding(): LiveTelegramBinding | undefined;
  setActiveRun(run: ActiveRemoteRunRef | undefined): void;
  isOfflineBacklog(messageDateSec: number): boolean;
  evaluatePromptFreshness(input: {
    readonly updateId: number;
    readonly messageDateSec: number;
    readonly replyToMessageId?: number;
  }): PromptFreshnessDecision;
}

export function createRecoveryCoordinator(
  options: RecoveryCoordinatorOptions = {},
): TelegramRecoveryCoordinator {
  const now = options.now ?? (() => Date.now());
  const freshnessWindowMs = options.freshnessWindowMs ?? TRANSIENT_FRESHNESS_WINDOW_MS;

  let liveBinding: LiveTelegramBinding | undefined;
  let onlineFenceMs = now();

  function dropBinding(reason: string): void {
    const hadBinding = liveBinding !== undefined;
    liveBinding = undefined;
    if (hadBinding) {
      options.onBindingInvalidated?.(reason);
    }
  }

  return {
    markGatewayStarted(): void {
      onlineFenceMs = now();
      dropBinding('cold-start');
    },

    invalidateForSystemSleep(): void {
      dropBinding('system-sleep');
    },

    markSystemResumed(): void {
      onlineFenceMs = now();
      dropBinding('system-resume');
    },

    invalidateForEditorLoss(): void {
      dropBinding('editor-loss');
    },

    invalidateForRevocation(): void {
      dropBinding('revocation');
    },

    invalidateForLocalSwitch(): void {
      dropBinding('local-switch');
    },

    clearBinding(): void {
      dropBinding('detached');
    },

    publishBinding(input: PublishBindingInput): LiveTelegramBinding {
      const policy: TelegramRoutePolicy = input.policy ?? 'timeline-editing';
      const allowAutoSafeAdditions =
        policy === 'timeline-editing' && input.allowAutoSafeAdditions !== false;
      liveBinding = {
        bindingId: input.bindingId,
        grantId: input.grantId,
        ...(input.pairingId !== undefined ? { pairingId: input.pairingId } : {}),
        alias: input.alias,
        modelLabel: input.modelLabel,
        ...(input.routeKind !== undefined ? { routeKind: input.routeKind } : {}),
        ...(input.continuationMode !== undefined
          ? { continuationMode: input.continuationMode }
          : {}),
        policy,
        allowAutoSafeAdditions,
        approvalMode: 'off',
        approvalModeEpoch: 1,
        editorGeneration: input.editorGeneration,
        grantGeneration: input.grantGeneration,
        readyMessageId: input.readyMessageId,
        readyMessageDateSec: input.readyMessageDateSec,
        readyAfterUpdateId: input.readyAfterUpdateId,
        ...(input.batchMaxUpdateIdAtSwitch !== undefined
          ? { batchMaxUpdateIdAtSwitch: input.batchMaxUpdateIdAtSwitch }
          : {}),
        createdAtMs: now(),
      };
      return liveBinding;
    },

    updateLiveBindingContinuationMode(
      grantId: string,
      continuationMode: 'exact' | 'history',
    ): LiveTelegramBinding | undefined {
      if (liveBinding === undefined || liveBinding.grantId !== grantId) {
        return undefined;
      }
      liveBinding = {
        ...liveBinding,
        continuationMode,
      };
      return liveBinding;
    },

    updateLiveBindingMetadata(
      grantId: string,
      patch: {
        readonly alias?: string;
        readonly modelLabel?: string;
        readonly effort?: string;
        readonly continuationMode?: 'exact' | 'history';
        readonly activeGoal?: string | null;
        readonly goalState?: LiveGoalState | null;
        readonly tasks?: readonly LiveTaskItem[];
        readonly queue?: readonly string[];
        readonly pendingSteer?: readonly string[];
        readonly pendingNextModel?: string | null;
        readonly pendingNextEffort?: string | null;
        readonly lastUserPrompt?: string;
        readonly lastRunFailed?: boolean;
        readonly turnCount?: number;
        readonly btwCount?: number;
      },
    ): LiveTelegramBinding | undefined {
      if (liveBinding === undefined || liveBinding.grantId !== grantId) {
        return undefined;
      }
      const next: Record<string, unknown> = { ...liveBinding };
      if (patch.alias !== undefined) next['alias'] = patch.alias;
      if (patch.modelLabel !== undefined) next['modelLabel'] = patch.modelLabel;
      if (patch.effort !== undefined) next['effort'] = patch.effort;
      if (patch.continuationMode !== undefined) next['continuationMode'] = patch.continuationMode;
      if (patch.activeGoal !== undefined) {
        if (patch.activeGoal === null) delete next['activeGoal'];
        else next['activeGoal'] = patch.activeGoal;
      }
      if (patch.goalState !== undefined) {
        if (patch.goalState === null) {
          delete next['goalState'];
          delete next['activeGoal'];
        } else {
          next['goalState'] = patch.goalState;
          next['activeGoal'] = patch.goalState.paused ? undefined : patch.goalState.objective;
          if (patch.goalState.paused) delete next['activeGoal'];
        }
      }
      if (patch.tasks !== undefined) next['tasks'] = patch.tasks;
      if (patch.queue !== undefined) next['queue'] = patch.queue;
      if (patch.pendingSteer !== undefined) next['pendingSteer'] = patch.pendingSteer;
      if (patch.pendingNextModel !== undefined) {
        if (patch.pendingNextModel === null) delete next['pendingNextModel'];
        else next['pendingNextModel'] = patch.pendingNextModel;
      }
      if (patch.pendingNextEffort !== undefined) {
        if (patch.pendingNextEffort === null) delete next['pendingNextEffort'];
        else next['pendingNextEffort'] = patch.pendingNextEffort;
      }
      if (patch.lastUserPrompt !== undefined) next['lastUserPrompt'] = patch.lastUserPrompt;
      if (patch.lastRunFailed !== undefined) next['lastRunFailed'] = patch.lastRunFailed;
      if (patch.turnCount !== undefined) next['turnCount'] = patch.turnCount;
      if (patch.btwCount !== undefined) next['btwCount'] = patch.btwCount;
      liveBinding = next as unknown as LiveTelegramBinding;
      return liveBinding;
    },

    setApprovalMode(mode: TelegramApprovalMode) {
      if (liveBinding === undefined) {
        return { ok: false as const, reason: 'no-binding' as const };
      }
      if (mode === 'auto-safe' || mode === 'auto-all') {
        if (liveBinding.policy !== 'timeline-editing') {
          return { ok: false as const, reason: 'replies-only' as const };
        }
        if (mode === 'auto-safe' && !liveBinding.allowAutoSafeAdditions) {
          return { ok: false as const, reason: 'desktop-locked' as const };
        }
      }
      liveBinding = {
        ...liveBinding,
        approvalMode: mode,
        approvalModeEpoch: liveBinding.approvalModeEpoch + 1,
      };
      return { ok: true as const, binding: liveBinding };
    },

    getLiveBinding(): LiveTelegramBinding | undefined {
      return liveBinding;
    },

    setActiveRun(run: ActiveRemoteRunRef | undefined): void {
      if (liveBinding === undefined) return;
      liveBinding = {
        ...liveBinding,
        ...(run !== undefined ? { activeRun: run } : {}),
      };
      if (run === undefined && 'activeRun' in liveBinding) {
        const { activeRun: _removed, ...rest } = liveBinding;
        liveBinding = rest;
      }
    },

    isOfflineBacklog(messageDateSec: number): boolean {
      // Allow 1-second clock skew between Telegram integer seconds and local ms floor.
      const onlineFenceSec = Math.floor(onlineFenceMs / 1000);
      return messageDateSec < onlineFenceSec;
    },

    evaluatePromptFreshness(input): PromptFreshnessDecision {
      const currentMs = now();
      const onlineFenceSec = Math.floor(onlineFenceMs / 1000);
      if (input.messageDateSec < onlineFenceSec) {
        return {
          allowed: false,
          code: 'OFFLINE_BACKLOG_EXPIRED',
          offerFreshPicker: true,
          message:
            'Messages sent while JOY Media was offline or asleep are not run automatically. Use /sessions to choose a conversation.',
        };
      }

      if (liveBinding === undefined) {
        return {
          allowed: false,
          code: 'NO_ACTIVE_BINDING',
          offerFreshPicker: true,
          message: 'No conversation is selected. Use /sessions to choose a shared conversation.',
        };
      }

      // Same-batch switch + prompt fence: any update from the switch batch or earlier cannot run against the new binding.
      const minAllowedUpdateId = Math.max(
        liveBinding.readyAfterUpdateId,
        liveBinding.batchMaxUpdateIdAtSwitch ?? liveBinding.readyAfterUpdateId,
      );
      if (input.updateId <= minAllowedUpdateId) {
        return {
          allowed: false,
          code: 'PREDATES_READY_MESSAGE',
          offerFreshPicker: false,
          message:
            'That message arrived before the new conversation was ready. Please resend it now if you want it here.',
        };
      }

      if (input.messageDateSec < liveBinding.readyMessageDateSec) {
        return {
          allowed: false,
          code: 'PREDATES_READY_MESSAGE',
          offerFreshPicker: false,
          message:
            'That message was sent before this conversation became ready. Please resend it now if you want it here.',
        };
      }

      if (
        input.replyToMessageId !== undefined &&
        input.replyToMessageId < liveBinding.readyMessageId
      ) {
        return {
          allowed: false,
          code: 'STALE_REPLY_TARGET',
          offerFreshPicker: false,
          message:
            'Replies to messages from an earlier conversation are not routed here. Send a fresh message instead.',
        };
      }

      const ageMs = currentMs - input.messageDateSec * 1000;
      if (ageMs > freshnessWindowMs) {
        return {
          allowed: false,
          code: 'STALE_PROMPT_WINDOW',
          offerFreshPicker: false,
          message:
            'That message is older than the 2-minute freshness window after reconnect. Please send it again.',
        };
      }

      return { allowed: true };
    },
  };
}

export interface CrashRecoveryReport {
  readonly interruptedCount: number;
  readonly deliveryUncertainCount: number;
  readonly savedReplyPendingCount: number;
  readonly deferredUnavailableCount: number;
  readonly reconciledCount: number;
}

export interface PersistedSessionMessageSnapshot {
  readonly id: string;
  readonly role: 'user' | 'assistant';
  readonly body: string;
}

export type ProjectSessionInspectionResult =
  | {
      readonly status: 'found';
      readonly messages: readonly PersistedSessionMessageSnapshot[];
      readonly committedReceiptIds?: readonly string[];
    }
  | { readonly status: 'session-missing' }
  | { readonly status: 'unavailable' };

export type InspectProjectSessionFn = (scope: {
  readonly catalogProjectId: string;
  readonly timelineProjectId: string;
  readonly sessionId: string;
}) => Promise<ProjectSessionInspectionResult> | ProjectSessionInspectionResult;

export interface ReconcileProjectJournalOptions {
  readonly profileId?: string;
  readonly inspectProjectSession?: InspectProjectSessionFn;
  readonly projectScope?: {
    readonly catalogProjectId?: string;
    readonly timelineProjectId?: string;
  };
  /**
   * When true (cold-start recovery before polling starts), runs `reconcileInterruptedUpdates` across
   * raw in-flight rows. Defaults to `true` only when `projectScope` is omitted (unscoped startup),
   * and `false` for scoped runtime project reads so active live turns are never misclassified as crashes.
   */
  readonly includeStartupCrashSweep?: boolean;
  /** Active in-flight update IDs owned by the live running gateway/poller; always excluded from crash sweeps. */
  readonly excludeUpdateIds?: ReadonlySet<number>;
}

function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

function classifySavedOutcomeKind(
  entry: TelegramUpdateJournalEntry,
  assistantBody: string,
): TelegramSavedOutcomeKind {
  if (entry.savedOutcomeKind !== undefined) return entry.savedOutcomeKind;
  if (entry.commitReceiptId !== undefined) return 'committed-edit';
  const trimmed = assistantBody.trim();
  if (/^JOY run was interrupted\b/i.test(trimmed)) return 'interruption';
  if (/^Edit (?:declined|cancelled|expired)\b/i.test(trimmed)) return 'refusal';
  if (
    entry.disposition !== undefined &&
    /refus|blocked|reject|declin|cancel|stale|expir/i.test(entry.disposition)
  ) {
    return 'refusal';
  }
  return 'answer';
}

function toReconciliationStateForOutcome(
  kind: TelegramSavedOutcomeKind,
): TelegramReconciliationState {
  switch (kind) {
    case 'committed-edit':
      return 'committed-edit';
    case 'refusal':
      return 'saved-refusal';
    case 'interruption':
      return 'saved-interruption';
    default:
      return 'saved-answer';
  }
}

function resolveGrantScope(
  store: SqliteTelegramStateStore,
  entry: TelegramUpdateJournalEntry,
):
  | {
      readonly catalogProjectId: string;
      readonly timelineProjectId: string;
      readonly sessionId: string;
    }
  | undefined {
  if (
    entry.catalogProjectId !== undefined &&
    entry.timelineProjectId !== undefined &&
    entry.sessionId !== undefined
  ) {
    return {
      catalogProjectId: entry.catalogProjectId,
      timelineProjectId: entry.timelineProjectId,
      sessionId: entry.sessionId,
    };
  }
  if (entry.grantId !== undefined) {
    const grant = store.getSessionGrant(entry.grantId);
    if (grant !== undefined) {
      return {
        catalogProjectId: grant.catalogProjectId,
        timelineProjectId: grant.timelineProjectId,
        sessionId: grant.sessionId,
      };
    }
  }
  return undefined;
}

/**
 * Reconciles unresolved durable update-journal rows synchronously on startup after a crash or unclean exit.
 * Never automatically re-dispatches a model call or regenerates a saved reply.
 */
export function reconcileInterruptedUpdates(
  store: SqliteTelegramStateStore,
  botId: string,
  excludeUpdateIds?: ReadonlySet<number>,
): CrashRecoveryReport {
  const unresolved = store.listUnresolvedJournalEntries(botId);
  let interruptedCount = 0;
  let deliveryUncertainCount = 0;
  let savedReplyPendingCount = 0;

  for (const entry of unresolved) {
    if (excludeUpdateIds?.has(entry.updateId)) continue;
    if (entry.stage === 'claimed') {
      store.reconcileJournalEntry(botId, entry.updateId, {
        stage: 'interrupted',
        disposition: 'crash-before-save',
        reconciliationState: 'never-started',
      });
      interruptedCount += 1;
    } else if (entry.stage === 'user-saved') {
      // User row preserved locally; never auto-dispatch model on restart.
      store.reconcileJournalEntry(botId, entry.updateId, {
        stage: 'interrupted',
        disposition: 'crash-after-user-save',
        reconciliationState: 'never-started',
      });
      interruptedCount += 1;
    } else if (entry.stage === 'dispatch-started') {
      // Ambiguous model dispatch until exact project-store inspection confirms whether Stage 2 saved.
      store.reconcileJournalEntry(botId, entry.updateId, {
        stage: 'interrupted',
        disposition: 'crash-during-dispatch',
        reconciliationState: 'attempted-unknown',
        autoResubmitBlocked: true,
      });
      interruptedCount += 1;
    } else if (entry.stage === 'reply-saved') {
      // Reply is already persisted in the project; mark pending-delivery / delivery-uncertain so it is never regenerated.
      const nextReconcile: TelegramReconciliationState =
        entry.acknowledgedParts > 0 ? 'delivery-uncertain' : 'pending-delivery';
      store.reconcileJournalEntry(botId, entry.updateId, {
        stage: 'delivery-uncertain',
        disposition: entry.acknowledgedParts > 0 ? 'crash-mid-delivery' : 'crash-before-delivery',
        reconciliationState: nextReconcile,
        ...(entry.savedOutcomeKind !== undefined
          ? { savedOutcomeKind: entry.savedOutcomeKind }
          : {}),
      });
      deliveryUncertainCount += 1;
      if (nextReconcile === 'pending-delivery') savedReplyPendingCount += 1;
    } else if (entry.stage === 'delivery-uncertain') {
      deliveryUncertainCount += 1;
      if (entry.reconciliationState === 'pending-delivery') {
        savedReplyPendingCount += 1;
      }
    }
  }

  return {
    interruptedCount,
    deliveryUncertainCount,
    savedReplyPendingCount,
    deferredUnavailableCount: 0,
    reconciledCount: interruptedCount + deliveryUncertainCount,
  };
}

/**
 * Reconciles durable journal rows against the authoritative catalog or `.joyproj` project store
 * using strict exact IDs (`catalogProjectId`, `timelineProjectId`, `sessionId`, `userMessageId`,
 * `assistantMessageId`, `commitReceiptId`). Never guesses by timestamp, title, or text, never
 * replays a prompt, and never authorizes delivery for revoked grants or pairings.
 * Safe and idempotent across repeated restarts and deferred `.joyproj` folder opens.
 */
export async function reconcileJournalWithProjectStore(
  store: SqliteTelegramStateStore,
  botId: string,
  options: ReconcileProjectJournalOptions,
): Promise<CrashRecoveryReport> {
  // Cold-start crash sweep runs ONLY on startup (unscoped or explicitly requested), never on ordinary
  // project-scoped runtime reads where active live turns may currently be in `claimed` / in-flight stages.
  const runStartupSweep = options.includeStartupCrashSweep ?? options.projectScope === undefined;
  const baseNeverStartedCount = runStartupSweep
    ? store
        .listUnresolvedJournalEntries(botId)
        .filter(
          (e) =>
            !options.excludeUpdateIds?.has(e.updateId) &&
            (e.stage === 'claimed' || e.stage === 'user-saved'),
        ).length
    : 0;
  const base: CrashRecoveryReport = runStartupSweep
    ? reconcileInterruptedUpdates(store, botId, options.excludeUpdateIds)
    : {
        interruptedCount: 0,
        deliveryUncertainCount: 0,
        savedReplyPendingCount: 0,
        deferredUnavailableCount: 0,
        reconciledCount: 0,
      };
  if (options.inspectProjectSession === undefined) {
    return base;
  }

  const candidates = store.listReconcilableJournalEntries(botId, options.projectScope);
  let interruptedCount = 0;
  let deliveryUncertainCount = 0;
  let savedReplyPendingCount = 0;
  let deferredUnavailableCount = 0;
  let reconciledCount = 0;

  for (const entry of candidates) {
    if (options.excludeUpdateIds?.has(entry.updateId)) {
      continue;
    }
    const isAlreadyFenced = entry.stage === 'interrupted' || entry.stage === 'delivery-uncertain';
    // During an ordinary runtime project read (not cold-start recovery), a raw `claimed` row has no
    // persisted turn IDs yet and represents an active live claim — never classify it as a crash.
    if (!runStartupSweep && entry.stage === 'claimed') {
      continue;
    }
    const scope = resolveGrantScope(store, entry);
    if (scope === undefined) {
      // Cannot verify project store without exact project + session correlation.
      continue;
    }
    // Enforce projectScope strictly even when catalogProjectId/timelineProjectId were resolved via grant.
    if (
      options.projectScope?.catalogProjectId !== undefined &&
      scope.catalogProjectId !== options.projectScope.catalogProjectId
    ) {
      continue;
    }
    if (
      options.projectScope?.timelineProjectId !== undefined &&
      scope.timelineProjectId !== options.projectScope.timelineProjectId
    ) {
      continue;
    }
    const inspection = await options.inspectProjectSession(scope);
    if (inspection.status === 'unavailable') {
      if (!runStartupSweep && !isAlreadyFenced) {
        continue;
      }
      store.reconcileJournalEntry(botId, entry.updateId, {
        reconciliationState: 'deferred-project-unavailable',
      });
      deferredUnavailableCount += 1;
      continue;
    }

    const userRow =
      entry.userMessageId !== undefined && inspection.status === 'found'
        ? inspection.messages.find((m) => m.id === entry.userMessageId && m.role === 'user')
        : undefined;
    const assistantRow =
      entry.assistantMessageId !== undefined && inspection.status === 'found'
        ? inspection.messages.find(
            (m) => m.id === entry.assistantMessageId && m.role === 'assistant',
          )
        : undefined;
    const commitConfirmed =
      entry.commitReceiptId !== undefined &&
      inspection.status === 'found' &&
      Array.isArray(inspection.committedReceiptIds) &&
      inspection.committedReceiptIds.includes(entry.commitReceiptId);

    if (assistantRow !== undefined) {
      const savedReplyHash = entry.savedReplyHash ?? sha256Hex(assistantRow.body);
      const outcomeKind = commitConfirmed
        ? 'committed-edit'
        : classifySavedOutcomeKind(entry, assistantRow.body);
      const grantStillActive =
        options.profileId !== undefined && entry.grantId !== undefined
          ? store.getActiveGrantForCurrentPairing(options.profileId, entry.grantId) !== undefined
          : false;

      if (entry.totalParts > 0 && entry.acknowledgedParts >= entry.totalParts) {
        store.reconcileJournalEntry(botId, entry.updateId, {
          stage: 'delivered',
          disposition: 'reconciled-delivered',
          savedOutcomeKind: outcomeKind,
          reconciliationState: 'delivered',
          savedReplyHash,
        });
        reconciledCount += 1;
      } else if (entry.acknowledgedParts > 0) {
        store.reconcileJournalEntry(botId, entry.updateId, {
          stage: 'delivery-uncertain',
          disposition: 'reconciled-partial-delivery',
          savedOutcomeKind: outcomeKind,
          reconciliationState: 'delivery-uncertain',
          savedReplyHash,
        });
        deliveryUncertainCount += 1;
        reconciledCount += 1;
      } else if (
        grantStillActive &&
        (outcomeKind === 'answer' || outcomeKind === 'committed-edit')
      ) {
        store.reconcileJournalEntry(botId, entry.updateId, {
          stage: 'delivery-uncertain',
          disposition: 'saved-reply-pending-delivery',
          savedOutcomeKind: outcomeKind,
          reconciliationState: 'pending-delivery',
          savedReplyHash,
        });
        deliveryUncertainCount += 1;
        savedReplyPendingCount += 1;
        reconciledCount += 1;
      } else {
        // Saved durably on desktop, but grant/pairing is revoked or outcome was refusal/interruption.
        const finalState = toReconciliationStateForOutcome(outcomeKind);
        store.reconcileJournalEntry(botId, entry.updateId, {
          stage: 'interrupted',
          disposition: grantStillActive
            ? `reconciled-${finalState}`
            : `reconciled-${finalState}-revoked`,
          savedOutcomeKind: outcomeKind,
          reconciliationState: finalState,
          savedReplyHash,
          autoResubmitBlocked: true,
        });
        interruptedCount += 1;
        reconciledCount += 1;
      }
      continue;
    }

    // No exact assistant row exists in the project store.
    // During an ordinary runtime project read (not cold-start recovery), never mark a non-fenced
    // active in-flight row (`user-saved` / `dispatch-started` / `reply-saved`) as a crash.
    if (!runStartupSweep && !isAlreadyFenced) {
      continue;
    }
    if (userRow === undefined) {
      store.reconcileJournalEntry(botId, entry.updateId, {
        stage: 'interrupted',
        disposition: entry.disposition ?? 'reconciled-never-started',
        reconciliationState: 'never-started',
      });
      interruptedCount += 1;
      reconciledCount += 1;
    } else if (entry.stage === 'user-saved' || entry.disposition === 'crash-after-user-save') {
      store.reconcileJournalEntry(botId, entry.updateId, {
        stage: 'interrupted',
        disposition: 'crash-after-user-save',
        reconciliationState: 'never-started',
      });
      interruptedCount += 1;
      reconciledCount += 1;
    } else {
      store.reconcileJournalEntry(botId, entry.updateId, {
        stage: 'interrupted',
        disposition: 'crash-during-dispatch',
        reconciliationState: 'attempted-unknown',
        autoResubmitBlocked: true,
      });
      interruptedCount += 1;
      reconciledCount += 1;
    }
  }

  return {
    interruptedCount: interruptedCount + baseNeverStartedCount,
    deliveryUncertainCount,
    savedReplyPendingCount,
    deferredUnavailableCount,
    reconciledCount: reconciledCount + baseNeverStartedCount,
  };
}
