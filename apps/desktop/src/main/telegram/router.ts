import { randomBytes } from 'node:crypto';
import { findLeakedCredentials, type SecretStore } from '@joy-media/provider-sdk';
import type { TelegramBotClient } from './bot-client.js';
import { renderTelegramHelp, resolveCanonicalTelegramCommand } from './command-registry.js';
import {
  createTelegramDeliveryService,
  FALLBACK_DESKTOP_REPLY,
  screenOutboundTelegramText,
  type TelegramDeliveryService,
} from './delivery.js';
import { escapeTelegramHtml } from './format.js';
import { paginateTelegramText, renderPagedBlock } from './paging.js';
import { validatePrivateHumanMessage, type TelegramPairingManager } from './pairing.js';
import type { PollerUpdateDisposition } from './poller.js';
import type {
  LiveGoalState,
  LiveTaskItem,
  LiveTelegramBinding,
  TelegramRecoveryCoordinator,
} from './recovery.js';
import type {
  CheckpointRestorePreview,
  CheckpointRestoreResult,
  OwnedCodingJobSummary,
  PendingCodingApprovalRequest,
} from '../coding/index.js';
import {
  CHANNEL_CONTRACT_VERSION,
  isPositiveTelegramId,
  isTrustedHostCodingSummary,
  isValidChannelOutcome,
  MAX_PROMPT_TEXT_LENGTH,
  stripTelegramSecrets,
  type ChannelOutcome,
  type ChannelRequest,
  type Intent,
  type TelegramApprovalMode,
  type TelegramCallbackQuery,
  type TelegramExportPreset,
  type TelegramInlineKeyboardButton,
  type TelegramMessage,
  type TelegramUpdate,
  type VerifiedExportPathRef,
} from './types.js';

/** Telegram Bot API callback_data hard limit is 64 UTF-8 bytes. */
export const MAX_CALLBACK_DATA_BYTES = 64;
export const CALLBACK_TTL_MS = 5 * 60 * 1000;
const SAVED_REPLY_TTL_MS = 30 * 60 * 1000;
const MAX_SAVED_REPLIES = 20;

const RAW_BOT_TOKEN_INPUT_PATTERN = /\b\d{5,15}(?::|%3a)[A-Za-z0-9_-]{20,128}\b/i;
const PRIVATE_KEY_INPUT_PATTERN = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/;

export interface RouterActivePairingScope {
  readonly profileId: string;
  readonly botId: string;
  readonly pairingId?: string;
  readonly chatId: string;
  readonly senderId: string;
}

export interface RouterScope {
  readonly profileId: string;
  readonly botId: string;
  readonly botUsername?: string;
  readonly grantGeneration: number;
  readonly editorGeneration: number;
  readonly pairing?: RouterActivePairingScope;
  readonly isTransferAllowed: () => boolean;
  readonly isPaused?: boolean;
}

export type EditProposalDecisionResult =
  | {
      readonly ok: true;
      readonly outcome: 'committed' | 'rejected';
      readonly sourceUpdateId?: number;
      readonly messageId?: string;
      readonly commitReceiptId?: string;
      readonly resultingRevision?: string;
      readonly text: string;
    }
  | {
      readonly ok: false;
      readonly code: 'ALREADY_DECIDED' | 'EXPIRED' | 'STALE' | 'UNAUTHORIZED' | 'FAILED';
      readonly sourceUpdateId?: number;
      readonly message: string;
    };

export interface RouterPendingProposalSummary {
  readonly proposalId: string;
  readonly summary: string;
  readonly approveLabel: string;
  readonly destructive: boolean;
  readonly planDigest: string;
  readonly expiresAtMs: number;
}

export interface PromptDispatchTicketInfo {
  readonly requestId: string;
  readonly bindingId: string;
  readonly grantId: string;
  readonly promptText: string;
  readonly editorGeneration: number;
  readonly grantGeneration: number;
  readonly pairingId?: string;
}

export interface TelegramCodingHostBridge {
  getWorkspaceSummary(
    grantId: string,
  ): { readonly displayName: string; readonly isGitRepo: boolean } | undefined;
  getDiff(
    grantId: string,
    path?: string,
  ): Promise<{
    readonly ok: boolean;
    readonly diff: string;
    readonly changedFiles: readonly string[];
  }>;
  listJobs(grantId: string): readonly OwnedCodingJobSummary[];
  stopJob(grantId: string, jobId: string): boolean;
  stopAllJobs(grantId: string): number;
  previewCodeUndo(grantId: string): CheckpointRestorePreview | undefined;
  applyCodeUndo(grantId: string, checkpointId: string): CheckpointRestoreResult;
  pushSteer(bindingId: string, text: string): boolean;
  getPendingCodingAction(
    bindingId: string,
  ): { readonly actionId: string; readonly summary: string } | undefined;
  decideCodingAction(actionId: string, approved: boolean, reason?: string): boolean;
}

export interface TelegramRouterOptions {
  readonly botClient: TelegramBotClient;
  readonly pairing: TelegramPairingManager;
  readonly recovery: TelegramRecoveryCoordinator;
  readonly delivery?: TelegramDeliveryService;
  readonly secretStore?: SecretStore;
  readonly getExtraSecrets?: () => readonly string[];
  /** Returns verified export path refs from the current turn for safe basename replacement during outbound screening. */
  readonly getVerifiedExports?: (bindingId?: string) => readonly VerifiedExportPathRef[];
  /** Optional handler for `/export [encode|draft|master]` on an active bound `/rc` session. */
  readonly onExportCommand?: (input: {
    readonly bindingId: string;
    readonly grantId: string;
    readonly preset: TelegramExportPreset;
    readonly chatId: string;
  }) => Promise<{
    readonly ok: boolean;
    readonly delivered?: boolean;
    readonly message?: string;
    readonly disposition?: string;
  }>;
  readonly getScope: () => RouterScope;
  readonly dispatchChannel: (request: ChannelRequest) => Promise<ChannelOutcome>;
  /** Notifies the gateway of a real main-originated prompt dispatch so remote ACP execution can be single-use authorized. */
  readonly onPromptDispatched?: (ticket: PromptDispatchTicketInfo) => void;
  /** Invoked when a Telegram control updates the session's model, effort, alias, or goal. */
  readonly onControlUpdated?: (
    grantId: string,
    patch: {
      readonly modelId?: string;
      readonly modelLabel?: string;
      readonly effort?: string;
      readonly continuationMode?: 'exact' | 'history';
      readonly alias?: string;
      readonly activeGoal?: string | null;
      readonly goalState?: LiveGoalState | null;
      readonly tasks?: readonly LiveTaskItem[];
    },
  ) => boolean | void;
  /** Optional host coding bridge for workspace diff, owned jobs, selective code undo, and live steering. */
  readonly codingHost?: TelegramCodingHostBridge;
  /** Invoked when `/detach` detaches an active conversation so main revokes the grant and desktop removes the Remote badge. */
  readonly onDetachGrant?: (grantId: string) => void;
  /** Persists a newly staged edit proposal durably in main's SQLite store. */
  readonly onEditProposed?: (input: {
    readonly updateId: number;
    readonly requestId: string;
    readonly bindingId: string;
    readonly grantId: string;
    readonly pairingId?: string;
    readonly grantGeneration: number;
    readonly editorGeneration: number;
    readonly alias: string;
    readonly outcome: Extract<ChannelOutcome, { readonly kind: 'edit-proposed' }>;
  }) => { readonly proposalId: string; readonly expiresAtMs: number } | undefined;
  /** Runs the single atomic pending -> decided transition and dispatches commit/reject to the editor. */
  readonly onDecideProposal?: (input: {
    readonly proposalId: string;
    readonly decision: 'approve' | 'reject';
    readonly decisionSurface: 'telegram' | 'desktop';
    readonly autoApplied?: boolean;
  }) => Promise<EditProposalDecisionResult>;
  /** Lists active pending proposals for the current binding. */
  readonly getPendingProposalsForBinding?: (
    bindingId: string,
  ) => readonly RouterPendingProposalSummary[];
  /** Cancels any pending proposals for a binding (e.g. on /stop or /detach). */
  readonly onCancelPendingProposals?: (
    bindingId: string,
    reason: 'stopped' | 'detached' | 'cancelled',
  ) => Promise<number>;
  /** Waits for any in-flight auto-safe proposal commits to settle before confirming `/approve off`. */
  readonly waitForInFlightAutoApplies?: () => Promise<void>;
  /** Notifies gateway when approval mode or proposal UI state changes. */
  readonly onStateChanged?: () => void;
  /** Optional lookup for an authorized persisted reply pending Telegram delivery after recovery. */
  readonly getPendingSavedReply?: (grantId: string) => Promise<
    | {
        readonly updateId: number;
        readonly messageId: string;
        readonly text: string;
      }
    | undefined
  >;
  readonly onJournalProgress?: (updateId: number, patch: Partial<PollerUpdateDisposition>) => void;
  readonly now?: () => number;
}

export interface TelegramRouter {
  handleUpdate(
    update: TelegramUpdate,
    context?: { readonly batchMaxUpdateId?: number },
  ): Promise<PollerUpdateDisposition>;
  /**
   * Handles a deferred terminal outcome (`prompt-completed` or `refused`) for a turn that
   * previously returned `prompt-accepted`, so polling stayed responsive for `/status` and `/stop`.
   */
  handleAsyncTurnOutcome(outcome: ChannelOutcome): Promise<PollerUpdateDisposition | undefined>;
  /** Records a late durable `reply-saved` signal for a detached/revoked turn WITHOUT delivering to Telegram. */
  recordDetachedReplySaved(
    requestId: string,
    outcome: Extract<ChannelOutcome, { readonly kind: 'prompt-accepted' }>,
  ): void;
  /** Marks active in-flight turns interrupted (e.g. on `/detach` or revocation) while retaining brief save correlation. */
  markInFlightTurnsInterrupted(reason: string): void;
  /** Invalidates all inline callback buttons bound to a specific proposal ID (e.g., when decided on desktop). */
  invalidateProposalCallbacks(proposalId: string): void;
  /** Sends a safe notice to the paired chat after a desktop-surface approval or rejection. */
  sendNoticeToChat(input: {
    readonly chatId: string;
    readonly text: string;
    readonly html?: string;
  }): Promise<boolean>;
  /** Updates (or sends) the single live progress message for an active turn with an inline Stop button. */
  updateTurnProgress(input: {
    readonly chatId: string;
    readonly bindingId: string;
    readonly messageId?: number;
    readonly text: string;
    readonly html?: string;
    readonly includeStopButton?: boolean;
  }): Promise<number | undefined>;
  /** Sends a scoped coding action approval card bound by single-use opaque callbacks. */
  sendCodingApprovalCard(input: {
    readonly chatId: string;
    readonly senderId: string;
    readonly bindingId: string;
    readonly grantId: string;
    readonly request: PendingCodingApprovalRequest;
  }): Promise<boolean>;
  invalidateAllCallbacks(): void;
  clearSavedReplies(): void;
  clearInFlightTurns(): void;
  /** Returns active async update IDs currently owned by live turns (excluded from project-read crash sweeps). */
  getActiveUpdateIds(): ReadonlySet<number>;
}

interface OpaqueCallbackEntry {
  readonly kind:
    | 'select-session'
    | 'show-saved-reply'
    | 'approve-proposal'
    | 'reject-proposal'
    | 'set-approval-auto'
    | 'set-approval-all'
    | 'set-approval-off'
    | 'set-model'
    | 'set-effort'
    | 'compact-reset-acp'
    | 'stop-job'
    | 'page-nav'
    | 'confirm-undo'
    | 'cancel-undo'
    | 'approve-coding-action'
    | 'deny-coding-action'
    | 'stop-active-turn';
  readonly groupId: string;
  readonly profileId: string;
  readonly botId: string;
  readonly pairingId?: string;
  readonly chatId: string;
  readonly senderId: string;
  readonly sourceMessageId: number;
  readonly grantId: string;
  readonly grantGeneration: number;
  readonly editorGeneration: number;
  readonly bindingId?: string;
  readonly proposalId?: string;
  readonly planDigest?: string;
  readonly savedReplyId?: string;
  readonly controlValue?: string;
  readonly undoKind?: 'checkpoint' | 'timeline';
  readonly undoId?: string;
  readonly pageSessionId?: string;
  readonly targetPageIndex?: number;
  readonly expiresAtMs: number;
  consumed: boolean;
}

interface PagedOutputEntry {
  readonly id: string;
  readonly title: string;
  readonly pages: readonly string[];
  readonly codeBlock: boolean;
  readonly expiresAtMs: number;
}

interface SavedReplyEntry {
  readonly savedReplyId: string;
  readonly profileId: string;
  readonly botId: string;
  readonly pairingId?: string;
  readonly chatId: string;
  readonly senderId: string;
  readonly bindingId: string;
  readonly grantId: string;
  readonly grantGeneration: number;
  readonly sourceUpdateId?: number;
  readonly messageId: string;
  readonly screenedText: string;
  readonly expiresAtMs: number;
}

interface InFlightTurnEntry {
  readonly updateId: number;
  readonly requestId: string;
  readonly operationId: string;
  readonly pairingId?: string;
  readonly chatId: string;
  readonly senderId: string;
  readonly bindingId: string;
  readonly grantId: string;
  readonly grantGeneration: number;
  readonly editorGeneration: number;
  readonly approvalModeAtReceipt: TelegramApprovalMode;
  runId?: string;
  epoch?: number;
  userMessageId?: string;
  assistantMessageId?: string;
  settledAsync?: boolean;
  latestStage?: PollerUpdateDisposition['stage'];
}

function randomId(prefix: string): string {
  return `${prefix}_${randomBytes(12).toString('base64url')}`;
}

function hasUnsupportedMedia(message: TelegramMessage): boolean {
  return (
    message.photo !== undefined ||
    message.document !== undefined ||
    message.audio !== undefined ||
    message.voice !== undefined ||
    message.video !== undefined ||
    message.video_note !== undefined ||
    message.sticker !== undefined ||
    message.animation !== undefined ||
    message.contact !== undefined ||
    message.location !== undefined ||
    message.venue !== undefined ||
    message.poll !== undefined ||
    message.dice !== undefined
  );
}

function isSecretLikeInput(
  text: string,
  secretStore?: SecretStore,
  extraSecrets: readonly string[] = [],
): boolean {
  if (findLeakedCredentials(text, secretStore, extraSecrets).length > 0) return true;
  if (RAW_BOT_TOKEN_INPUT_PATTERN.test(text)) return true;
  if (PRIVATE_KEY_INPUT_PATTERN.test(text)) return true;
  return false;
}

function formatSimpleHtmlNotice(plainText: string): string {
  return escapeTelegramHtml(plainText).replace(
    /(^|[\s(])(\/(?:sessions|resume|status|approve|deny|model|effort|compact|compress|goal|plan|tasks|btw|queue|q|steer|s|context|usage|diff|jobs|history|title|branch|retry|undo|stop|detach|export|help|rc))\b/g,
    '$1<code>$2</code>',
  );
}

export function createTelegramRouter(options: TelegramRouterOptions): TelegramRouter {
  const now = options.now ?? (() => Date.now());
  const delivery =
    options.delivery ??
    createTelegramDeliveryService({
      botClient: options.botClient,
      isTransferAllowed: () => options.getScope().isTransferAllowed(),
      ...(options.secretStore !== undefined ? { secretStore: options.secretStore } : {}),
      ...(options.getExtraSecrets !== undefined
        ? { getExtraSecrets: options.getExtraSecrets }
        : {}),
      ...(options.getVerifiedExports !== undefined
        ? {
            getVerifiedExports: () =>
              options.getVerifiedExports!(options.recovery.getLiveBinding()?.bindingId),
          }
        : {}),
    });

  const callbacks = new Map<string, OpaqueCallbackEntry>();
  const savedReplies = new Map<string, SavedReplyEntry>();
  const pagedOutputs = new Map<string, PagedOutputEntry>();
  const inFlightTurns = new Map<string, InFlightTurnEntry>();
  const detachedTurnHistory = new Map<
    string,
    { readonly turn: InFlightTurnEntry; readonly expiresAtMs: number }
  >();

  /**
   * Sanitizes a conversation display alias independently before embedding it into outbound cards,
   * so a synthetic sensitive-looking session title never causes the action details to be redacted.
   */
  function safeDisplayAlias(rawAlias: string | undefined): string {
    const trimmed = (rawAlias ?? '').trim();
    if (trimmed.length === 0) return 'Shared conversation';
    const screened = screenOutboundTelegramText(trimmed, {
      ...(options.secretStore !== undefined ? { secretStore: options.secretStore } : {}),
      extraSecrets: options.getExtraSecrets?.() ?? [],
    });
    return screened.safe ? screened.text : 'Shared conversation';
  }

  function pruneExpiredCaches(): void {
    const currentMs = now();
    for (const [key, entry] of callbacks) {
      if (entry.consumed || currentMs > entry.expiresAtMs) {
        callbacks.delete(key);
      }
    }
    for (const [key, entry] of savedReplies) {
      if (currentMs > entry.expiresAtMs) {
        savedReplies.delete(key);
      }
    }
    for (const [key, entry] of pagedOutputs) {
      if (currentMs > entry.expiresAtMs) {
        pagedOutputs.delete(key);
      }
    }
    for (const [key, entry] of detachedTurnHistory) {
      if (currentMs > entry.expiresAtMs) {
        detachedTurnHistory.delete(key);
      }
    }
  }

  function invalidateGroup(groupId: string): void {
    for (const [key, entry] of callbacks) {
      if (entry.groupId === groupId) {
        entry.consumed = true;
        callbacks.delete(key);
      }
    }
  }

  function invalidateProposalCallbacks(proposalId: string): void {
    for (const [key, entry] of callbacks) {
      if (entry.proposalId === proposalId) {
        entry.consumed = true;
        callbacks.delete(key);
      }
    }
  }

  function invalidateApprovalModeCallbacks(): void {
    for (const [key, entry] of callbacks) {
      if (
        entry.kind === 'set-approval-auto' ||
        entry.kind === 'set-approval-all' ||
        entry.kind === 'set-approval-off'
      ) {
        entry.consumed = true;
        callbacks.delete(key);
      }
    }
  }

  function invalidateAllCallbacks(): void {
    for (const entry of callbacks.values()) {
      entry.consumed = true;
    }
    callbacks.clear();
  }

  function clearSavedReplies(): void {
    savedReplies.clear();
  }

  function clearInFlightTurns(): void {
    inFlightTurns.clear();
  }

  function samePairingId(
    scopePairingId: string | undefined,
    expectedPairingId: string | undefined,
  ): boolean {
    if (scopePairingId === undefined && expectedPairingId === undefined) return true;
    return scopePairingId !== undefined && scopePairingId === expectedPairingId;
  }

  function isPairedSender(scope: RouterScope, chatId: string, senderId: string): boolean {
    const p = scope.pairing;
    if (p === undefined) return false;
    return (
      p.profileId === scope.profileId &&
      p.botId === scope.botId &&
      p.chatId === chatId &&
      p.senderId === senderId
    );
  }

  function buildChannelRequest(
    scope: RouterScope,
    requestId: string,
    intent: Intent,
  ): ChannelRequest {
    return {
      version: CHANNEL_CONTRACT_VERSION,
      requestId,
      editorGeneration: scope.editorGeneration,
      grantGeneration: scope.grantGeneration,
      intent,
    };
  }

  async function dispatchValidated(
    scope: RouterScope,
    requestId: string,
    intent: Intent,
  ): Promise<ChannelOutcome> {
    if (scope.editorGeneration <= 0) {
      return {
        version: CHANNEL_CONTRACT_VERSION,
        requestId,
        editorGeneration: 1,
        kind: 'refused',
        code: 'NOT_REGISTERED',
        message: 'Desktop editor is not ready.',
      };
    }
    const req = buildChannelRequest(scope, requestId, intent);
    const outcome = await options.dispatchChannel(req);
    if (
      !isValidChannelOutcome(outcome) ||
      outcome.requestId !== requestId ||
      outcome.editorGeneration !== scope.editorGeneration
    ) {
      return {
        version: CHANNEL_CONTRACT_VERSION,
        requestId,
        editorGeneration: scope.editorGeneration,
        kind: 'refused',
        code: 'STALE_GENERATION',
        message: 'Desktop session state changed. Please retry.',
      };
    }
    return outcome;
  }

  function getValidLiveBinding(scope: RouterScope): LiveTelegramBinding | undefined {
    const binding = options.recovery.getLiveBinding();
    if (
      binding === undefined ||
      !samePairingId(scope.pairing?.pairingId, binding.pairingId) ||
      binding.editorGeneration !== scope.editorGeneration ||
      binding.grantGeneration !== scope.grantGeneration
    ) {
      return undefined;
    }
    return binding;
  }

  function applyControlOutcomeMetadata(
    grantId: string,
    outcome: Extract<ChannelOutcome, { readonly kind: 'control-result' }>,
  ): boolean {
    const patch: {
      modelId?: string;
      modelLabel?: string;
      effort?: string;
      continuationMode?: 'exact' | 'history';
      alias?: string;
      activeGoal?: string | null;
    } = {};
    if (outcome.updatedModelId !== undefined) patch.modelId = outcome.updatedModelId;
    if (outcome.updatedModelLabel !== undefined) patch.modelLabel = outcome.updatedModelLabel;
    if (outcome.updatedEffort !== undefined) patch.effort = outcome.updatedEffort;
    if (outcome.updatedContinuationMode !== undefined) {
      patch.continuationMode = outcome.updatedContinuationMode;
    }
    if (outcome.updatedAlias !== undefined) patch.alias = outcome.updatedAlias;
    if (outcome.activeGoal !== undefined) patch.activeGoal = outcome.activeGoal;
    if (Object.keys(patch).length > 0) {
      const persisted = options.onControlUpdated?.(grantId, patch);
      if (persisted === false) {
        return false;
      }
      options.recovery.updateLiveBindingMetadata(grantId, patch);
    }
    return true;
  }

  async function sendPagedOutput(input: {
    readonly chatId: string;
    readonly senderId: string;
    readonly scope: RouterScope;
    readonly bindingId?: string | undefined;
    readonly grantId: string;
    readonly title: string;
    readonly pages: readonly string[];
    readonly pageIndex: number;
    readonly codeBlock?: boolean | undefined;
    readonly existingId?: string | undefined;
    readonly editMessageId?: number | undefined;
  }): Promise<boolean> {
    const rendered = renderPagedBlock({
      title: input.title,
      pages: input.pages,
      pageIndex: input.pageIndex,
      codeBlock: input.codeBlock,
    });
    const pageId = input.existingId ?? randomId('pg');
    const navRow: TelegramInlineKeyboardButton[] = [];
    let prevToken: string | undefined;
    let nextToken: string | undefined;
    if (input.pages.length > 1) {
      if (input.pageIndex > 0) {
        prevToken = `pg:${randomBytes(16).toString('base64url')}`;
        navRow.push({ text: '◀ Prev', callback_data: prevToken });
      }
      if (input.pageIndex < input.pages.length - 1) {
        nextToken = `pg:${randomBytes(16).toString('base64url')}`;
        navRow.push({ text: 'Next ▶', callback_data: nextToken });
      }
    }
    const buttons = navRow.length > 0 ? [navRow] : undefined;
    const sent =
      input.editMessageId !== undefined && delivery.editOrSendNotice !== undefined
        ? await delivery.editOrSendNotice({
            chatId: input.chatId,
            messageId: input.editMessageId,
            text: rendered.plain,
            html: rendered.html,
            ...(buttons !== undefined ? { buttons } : {}),
          })
        : await delivery.sendNotice({
            chatId: input.chatId,
            text: rendered.plain,
            html: rendered.html,
            ...(buttons !== undefined ? { buttons } : {}),
          });
    if (!sent.ok) return false;
    if (buttons !== undefined) {
      pruneExpiredCaches();
      const expiresAtMs = now() + CALLBACK_TTL_MS;
      pagedOutputs.set(pageId, {
        id: pageId,
        title: input.title,
        pages: input.pages,
        codeBlock: input.codeBlock === true,
        expiresAtMs,
      });
      const groupId = randomId('grp');
      const common = {
        groupId,
        profileId: input.scope.profileId,
        botId: input.scope.botId,
        ...(input.scope.pairing?.pairingId !== undefined
          ? { pairingId: input.scope.pairing.pairingId }
          : {}),
        chatId: input.chatId,
        senderId: input.senderId,
        sourceMessageId: sent.messageId,
        grantId: input.grantId,
        grantGeneration: input.scope.grantGeneration,
        editorGeneration: input.scope.editorGeneration,
        ...(input.bindingId !== undefined ? { bindingId: input.bindingId } : {}),
        pageSessionId: pageId,
        expiresAtMs,
        consumed: false,
      };
      if (prevToken !== undefined) {
        callbacks.set(prevToken, {
          ...common,
          kind: 'page-nav',
          targetPageIndex: input.pageIndex - 1,
        });
      }
      if (nextToken !== undefined) {
        callbacks.set(nextToken, {
          ...common,
          kind: 'page-nav',
          targetPageIndex: input.pageIndex + 1,
        });
      }
    }
    return true;
  }

  async function applyPendingSettingsAndDrainQueue(input: {
    readonly chatId: string;
    readonly senderId: string;
    readonly updateId: number;
  }): Promise<void> {
    const scope = options.getScope();
    if (!scope.isTransferAllowed() || scope.isPaused === true) return;
    const binding = getValidLiveBinding(scope);
    if (binding === undefined || binding.activeRun !== undefined) return;

    // 1. Apply any model or effort switch queued while the previous turn was running.
    if (binding.pendingNextModel !== undefined) {
      const targetModel = binding.pendingNextModel;
      options.recovery.updateLiveBindingMetadata(binding.grantId, { pendingNextModel: null });
      const res = await dispatchValidated(scope, randomId('req'), {
        kind: 'control',
        bindingId: binding.bindingId,
        action: 'set-model',
        value: targetModel,
      });
      if (res.kind === 'control-result') {
        applyControlOutcomeMetadata(binding.grantId, res);
        await delivery.sendNotice({
          chatId: input.chatId,
          text: `Applied queued model switch: ${res.text}`,
          html: `<b>Model Updated</b>\n${escapeTelegramHtml(res.text)}`,
        });
      }
    }

    const afterModel = getValidLiveBinding(options.getScope());
    if (afterModel !== undefined && afterModel.pendingNextEffort !== undefined) {
      const targetEffort = afterModel.pendingNextEffort;
      options.recovery.updateLiveBindingMetadata(afterModel.grantId, { pendingNextEffort: null });
      const res = await dispatchValidated(options.getScope(), randomId('req'), {
        kind: 'control',
        bindingId: afterModel.bindingId,
        action: 'set-effort',
        value: targetEffort,
      });
      if (res.kind === 'control-result') {
        applyControlOutcomeMetadata(afterModel.grantId, res);
        await delivery.sendNotice({
          chatId: input.chatId,
          text: `Applied queued effort switch: ${res.text}`,
          html: `<b>Effort Updated</b>\n${escapeTelegramHtml(res.text)}`,
        });
      }
    }

    // 2. Drain next queued follow-up automatically if idle & still authorized.
    const readyBinding = getValidLiveBinding(options.getScope());
    if (
      readyBinding === undefined ||
      readyBinding.activeRun !== undefined ||
      !readyBinding.queue ||
      readyBinding.queue.length === 0
    ) {
      return;
    }
    const [nextPrompt, ...restQueue] = readyBinding.queue;
    if (!nextPrompt) return;
    options.recovery.updateLiveBindingMetadata(readyBinding.grantId, { queue: restQueue });
    await delivery.sendNotice({
      chatId: input.chatId,
      text: `Running queued follow-up (${restQueue.length} remaining): ${nextPrompt.slice(0, 120)}`,
      html: `<i>Running queued follow-up (${restQueue.length} remaining):</i> ${escapeTelegramHtml(nextPrompt.slice(0, 120))}`,
    });
    void dispatchBoundPrompt({
      updateId: input.updateId,
      scope: options.getScope(),
      binding: readyBinding,
      chatId: input.chatId,
      senderId: input.senderId,
      promptText: nextPrompt,
    });
  }

  async function dispatchBoundPrompt(input: {
    readonly updateId: number;
    readonly scope: RouterScope;
    readonly binding: LiveTelegramBinding;
    readonly chatId: string;
    readonly senderId: string;
    readonly promptText: string;
    readonly requestId?: string;
    readonly operationId?: string;
  }): Promise<PollerUpdateDisposition> {
    const requestId = input.requestId ?? randomId('req');
    const operationId = input.operationId ?? randomId('op');
    const { scope, binding, chatId, senderId, updateId } = input;
    const activeGoal =
      binding.goalState && !binding.goalState.paused
        ? binding.goalState.objective
        : binding.activeGoal;
    const effectivePromptText =
      activeGoal && activeGoal.trim().length > 0 && !input.promptText.startsWith('[Goal:')
        ? `[Goal: ${activeGoal.trim()}]\n\n${input.promptText}`
        : input.promptText;

    options.recovery.updateLiveBindingMetadata(binding.grantId, {
      lastUserPrompt: input.promptText,
      lastRunFailed: false,
      turnCount: (binding.turnCount ?? 0) + 1,
    });
    void delivery.sendTyping?.(chatId);

    options.onJournalProgress?.(updateId, {
      requestId,
      operationId,
      bindingId: binding.bindingId,
      grantId: binding.grantId,
      stage: 'claimed',
    });

    const approvalModeAtReceipt: TelegramApprovalMode = binding.approvalMode;
    const pendingTurn: InFlightTurnEntry = {
      updateId,
      requestId,
      operationId,
      ...(binding.pairingId !== undefined ? { pairingId: binding.pairingId } : {}),
      chatId,
      senderId,
      bindingId: binding.bindingId,
      grantId: binding.grantId,
      grantGeneration: binding.grantGeneration,
      editorGeneration: binding.editorGeneration,
      approvalModeAtReceipt,
    };
    inFlightTurns.set(requestId, pendingTurn);
    options.onPromptDispatched?.({
      requestId,
      bindingId: binding.bindingId,
      grantId: binding.grantId,
      promptText: effectivePromptText,
      editorGeneration: scope.editorGeneration,
      grantGeneration: scope.grantGeneration,
      ...(scope.pairing?.pairingId !== undefined ? { pairingId: scope.pairing.pairingId } : {}),
    });

    const outcome = await dispatchValidated(scope, requestId, {
      kind: 'prompt',
      bindingId: binding.bindingId,
      text: effectivePromptText,
      ...(approvalModeAtReceipt !== 'off' ? { approvalModeAtReceipt } : {}),
    });

    if (outcome.kind === 'refused') {
      inFlightTurns.delete(requestId);
      options.recovery.updateLiveBindingMetadata(binding.grantId, { lastRunFailed: true });
      const refusalText = resolveRefusalUserMessage(outcome);
      await delivery.sendNotice({
        chatId,
        text: refusalText,
        html: formatSimpleHtmlNotice(refusalText),
      });
      return {
        requestId,
        operationId,
        stage: 'rejected',
        disposition: `prompt-refused:${outcome.code}`,
        bindingId: binding.bindingId,
        grantId: binding.grantId,
      };
    }

    if (outcome.kind === 'prompt-accepted') {
      pendingTurn.runId = outcome.runId;
      pendingTurn.epoch = outcome.epoch;
      pendingTurn.userMessageId = outcome.userMessageId;
      pendingTurn.assistantMessageId = outcome.assistantMessageId;

      if (pendingTurn.settledAsync === true) {
        return {
          requestId,
          operationId,
          stage: pendingTurn.latestStage ?? outcome.stage,
          disposition: 'prompt-settled-async',
          userMessageId: outcome.userMessageId,
          assistantMessageId: outcome.assistantMessageId,
          bindingId: binding.bindingId,
          grantId: binding.grantId,
        };
      }

      options.recovery.setActiveRun({
        runId: outcome.runId,
        epoch: outcome.epoch,
        updateId,
      });
      options.onJournalProgress?.(updateId, {
        stage: outcome.stage,
        userMessageId: outcome.userMessageId,
        assistantMessageId: outcome.assistantMessageId,
        bindingId: binding.bindingId,
        grantId: binding.grantId,
      });
      return {
        requestId,
        operationId,
        stage: pendingTurn.latestStage ?? outcome.stage,
        disposition: 'prompt-in-flight',
        userMessageId: outcome.userMessageId,
        assistantMessageId: outcome.assistantMessageId,
        bindingId: binding.bindingId,
        grantId: binding.grantId,
      };
    }

    inFlightTurns.delete(requestId);

    if (outcome.kind !== 'prompt-completed') {
      options.recovery.updateLiveBindingMetadata(binding.grantId, { lastRunFailed: true });
      return {
        requestId,
        operationId,
        stage: 'interrupted',
        disposition: 'unexpected-prompt-outcome',
        bindingId: binding.bindingId,
        grantId: binding.grantId,
      };
    }

    return deliverCompletedPromptOutcome({
      updateId,
      requestId,
      operationId,
      ...(binding.pairingId !== undefined ? { pairingId: binding.pairingId } : {}),
      chatId,
      senderId,
      bindingId: binding.bindingId,
      grantId: binding.grantId,
      grantGeneration: binding.grantGeneration,
      editorGeneration: binding.editorGeneration,
      messageId: outcome.messageId,
      text: outcome.text,
    });
  }

  async function sendSessionPicker(
    chatId: string,
    senderId: string,
    scope: RouterScope,
    requestId: string,
  ): Promise<{ readonly ok: boolean; readonly count: number }> {
    const outcome = await dispatchValidated(scope, requestId, { kind: 'list' });
    if (outcome.kind === 'refused') {
      const refusalText = mapRefusalToUserMessage(outcome.code);
      await delivery.sendNotice({
        chatId,
        text: refusalText,
        html: formatSimpleHtmlNotice(refusalText),
      });
      return { ok: false, count: 0 };
    }
    if (outcome.kind !== 'session-list' || outcome.sessions.length === 0) {
      const emptyPlain =
        'No Shared Conversations\nShare a conversation from JoyCode History or run /rc in the composer on desktop.';
      const emptyHtml =
        '<b>No Shared Conversations</b>\nShare a conversation from JoyCode History or run <code>/rc</code> in the composer on desktop.';
      const emptyNotice = await delivery.sendNotice({
        chatId,
        text: emptyPlain,
        html: emptyHtml,
      });
      return { ok: emptyNotice.ok, count: 0 };
    }

    pruneExpiredCaches();
    const groupId = randomId('grp');
    const pendingEntries: Array<{ token: string; grantId: string }> = [];
    const rows: TelegramInlineKeyboardButton[][] = [];

    for (const session of outcome.sessions) {
      // 18 random bytes -> 24 base64url chars + "s:" = 26 UTF-8 bytes (<= 64-byte limit).
      const token = `s:${randomBytes(18).toString('base64url')}`;
      pendingEntries.push({ token, grantId: session.grantId });
      const modeTag =
        session.continuationMode === 'exact'
          ? ' · Exact'
          : session.continuationMode === 'history'
            ? ' · History'
            : '';
      rows.push([
        {
          text: `${safeDisplayAlias(session.alias)} · ${session.modelLabel}${modeTag}`.slice(0, 60),
          callback_data: token,
        },
      ]);
    }

    const pickerSubline = 'Select a conversation to continue:';
    const notice = await delivery.sendNotice({
      chatId,
      text: `Shared Conversations\n${pickerSubline}`,
      html: `<b>Shared Conversations</b>\n${escapeTelegramHtml(pickerSubline)}`,
      buttons: rows,
    });
    if (!notice.ok) {
      return { ok: false, count: 0 };
    }

    const expiresAtMs = now() + CALLBACK_TTL_MS;
    for (const item of pendingEntries) {
      callbacks.set(item.token, {
        kind: 'select-session',
        groupId,
        profileId: scope.profileId,
        botId: scope.botId,
        ...(scope.pairing?.pairingId !== undefined ? { pairingId: scope.pairing.pairingId } : {}),
        chatId,
        senderId,
        sourceMessageId: notice.messageId,
        grantId: item.grantId,
        grantGeneration: scope.grantGeneration,
        editorGeneration: scope.editorGeneration,
        expiresAtMs,
        consumed: false,
      });
    }
    return { ok: true, count: outcome.sessions.length };
  }

  async function handleCallbackQuery(
    updateId: number,
    query: TelegramCallbackQuery,
    batchMaxUpdateId: number,
  ): Promise<PollerUpdateDisposition> {
    const requestId = randomId('req');
    const operationId = randomId('op');

    const safeAnswer = async (text: string): Promise<void> => {
      try {
        await options.botClient.answerCallbackQuery({
          callbackQueryId: query.id,
          text,
        });
      } catch {
        // Best-effort callback acknowledgement.
      }
    };

    // Reject inline-only callbacks, bots, non-private chats, or missing data.
    if (
      query.inline_message_id !== undefined ||
      query.message === undefined ||
      query.from.is_bot ||
      query.message.chat.type !== 'private' ||
      query.message.message_thread_id !== undefined ||
      query.message.is_topic_message === true ||
      !isPositiveTelegramId(query.from.id) ||
      !isPositiveTelegramId(query.message.chat.id) ||
      query.from.id !== query.message.chat.id ||
      typeof query.data !== 'string' ||
      query.data.length === 0 ||
      Buffer.byteLength(query.data, 'utf8') > MAX_CALLBACK_DATA_BYTES
    ) {
      await safeAnswer('This action is not valid here.');
      return { requestId, operationId, stage: 'rejected', disposition: 'invalid-callback' };
    }

    const scope = options.getScope();
    const chatId = query.message.chat.id;
    const senderId = query.from.id;

    if (!isPairedSender(scope, chatId, senderId)) {
      await safeAnswer('Not authorized.');
      return { requestId, operationId, stage: 'rejected', disposition: 'unpaired-callback' };
    }

    if (scope.isPaused === true || !scope.isTransferAllowed()) {
      await safeAnswer('Telegram continuation is paused on desktop.');
      return { requestId, operationId, stage: 'rejected', disposition: 'paused-or-local-only' };
    }

    pruneExpiredCaches();
    const entry = callbacks.get(query.data);
    if (
      entry === undefined ||
      entry.consumed ||
      now() > entry.expiresAtMs ||
      entry.profileId !== scope.profileId ||
      entry.botId !== scope.botId ||
      !samePairingId(scope.pairing?.pairingId, entry.pairingId) ||
      entry.chatId !== chatId ||
      entry.senderId !== senderId ||
      entry.sourceMessageId !== query.message.message_id ||
      entry.grantGeneration !== scope.grantGeneration ||
      entry.editorGeneration !== scope.editorGeneration
    ) {
      await safeAnswer('This button has expired. Use /sessions to refresh.');
      return {
        requestId,
        operationId,
        stage: 'rejected',
        disposition: 'stale-or-replayed-callback',
      };
    }

    // Consume this button and invalidate sibling buttons from the same message immediately (single-use!).
    entry.consumed = true;
    invalidateGroup(entry.groupId);

    if (entry.kind === 'show-saved-reply' && entry.savedReplyId !== undefined) {
      const saved = savedReplies.get(entry.savedReplyId);
      const currentBinding = options.recovery.getLiveBinding();
      if (
        saved === undefined ||
        now() > saved.expiresAtMs ||
        saved.profileId !== scope.profileId ||
        saved.botId !== scope.botId ||
        !samePairingId(scope.pairing?.pairingId, saved.pairingId) ||
        saved.chatId !== chatId ||
        saved.senderId !== senderId ||
        saved.grantGeneration !== scope.grantGeneration ||
        currentBinding === undefined ||
        currentBinding.bindingId !== saved.bindingId ||
        currentBinding.grantId !== saved.grantId ||
        !samePairingId(scope.pairing?.pairingId, currentBinding.pairingId)
      ) {
        await safeAnswer('Saved reply is no longer available here. View it on desktop.');
        return {
          requestId,
          operationId,
          stage: 'rejected',
          disposition: 'saved-reply-unavailable',
        };
      }

      await safeAnswer('Sending saved reply...');
      const redelivery = await delivery.deliverReply({
        chatId,
        text: saved.screenedText,
        isStillAuthorized: () => {
          const latest = options.getScope();
          const b = options.recovery.getLiveBinding();
          return (
            isPairedSender(latest, chatId, senderId) &&
            samePairingId(latest.pairing?.pairingId, saved.pairingId) &&
            latest.grantGeneration === saved.grantGeneration &&
            b?.bindingId === saved.bindingId &&
            b?.grantId === saved.grantId
          );
        },
      });
      if (redelivery.status === 'delivered') {
        savedReplies.delete(entry.savedReplyId);
        if (saved.sourceUpdateId !== undefined) {
          options.onJournalProgress?.(saved.sourceUpdateId, {
            stage: 'delivered',
            disposition: 'saved-reply-delivered',
            reconciliationState: 'delivered',
            assistantMessageId: saved.messageId,
            acknowledgedParts: redelivery.acknowledgedParts,
            totalParts: redelivery.totalParts,
            savedReplyHash: redelivery.replyHash,
          });
        }
        return {
          requestId,
          operationId,
          stage: 'delivered',
          disposition: 'saved-reply-delivered',
          reconciliationState: 'delivered',
          assistantMessageId: saved.messageId,
          bindingId: saved.bindingId,
          grantId: saved.grantId,
          acknowledgedParts: redelivery.acknowledgedParts,
          totalParts: redelivery.totalParts,
          savedReplyHash: redelivery.replyHash,
        };
      }
      return {
        requestId,
        operationId,
        stage: 'delivery-uncertain',
        disposition: redelivery.status,
        assistantMessageId: saved.messageId,
        bindingId: saved.bindingId,
        grantId: saved.grantId,
      };
    }

    if (
      entry.kind === 'set-approval-auto' ||
      entry.kind === 'set-approval-all' ||
      entry.kind === 'set-approval-off'
    ) {
      const currentBinding = options.recovery.getLiveBinding();
      if (
        currentBinding === undefined ||
        currentBinding.bindingId !== entry.bindingId ||
        currentBinding.grantId !== entry.grantId ||
        !samePairingId(scope.pairing?.pairingId, currentBinding.pairingId)
      ) {
        await safeAnswer('This control expired. Use /approve to refresh.');
        return { requestId, operationId, stage: 'rejected', disposition: 'stale-approval-control' };
      }
      invalidateApprovalModeCallbacks();
      if (entry.kind === 'set-approval-auto') {
        const res = options.recovery.setApprovalMode('auto-safe');
        if (!res.ok) {
          const msg =
            res.reason === 'replies-only'
              ? 'Timeline editing is not enabled on this legacy share. Re-share on desktop.'
              : 'Auto-apply is not available for this share.';
          await safeAnswer('Not available for this share.');
          await delivery.sendNotice({ chatId, text: msg, html: escapeTelegramHtml(msg) });
          return {
            requestId,
            operationId,
            stage: 'rejected',
            disposition: `approve-auto-refused:${res.reason}`,
            bindingId: currentBinding.bindingId,
            grantId: currentBinding.grantId,
          };
        }
        options.onStateChanged?.();
        const autoText =
          'Safe additions (markers & titles) apply automatically. Destructive edits still ask Approve once.';
        await safeAnswer('Auto-apply enabled for safe additions.');
        await delivery.sendNotice({
          chatId,
          text: autoText,
          html: `<b>Approval Mode · Auto (safe additions)</b>\n${escapeTelegramHtml(autoText)}`,
        });
        return {
          requestId,
          operationId,
          stage: 'delivered',
          disposition: 'approve-mode-auto',
          bindingId: currentBinding.bindingId,
          grantId: currentBinding.grantId,
        };
      }
      if (entry.kind === 'set-approval-all') {
        const res = options.recovery.setApprovalMode('auto-all');
        if (!res.ok) {
          const msg = 'Timeline editing is not enabled on this legacy share. Re-share on desktop.';
          await safeAnswer('Not available for this share.');
          await delivery.sendNotice({ chatId, text: msg, html: escapeTelegramHtml(msg) });
          return {
            requestId,
            operationId,
            stage: 'rejected',
            disposition: `approve-all-refused:${res.reason}`,
            bindingId: currentBinding.bindingId,
            grantId: currentBinding.grantId,
          };
        }
        options.onStateChanged?.();
        const allText =
          'Session-scoped timeline edits (including destructive timeline edits) and non-destructive coding actions apply automatically until /approve off, session switch, detach, or restart. Use /undo to roll back. Destructive coding actions still require Approve once.';
        await safeAnswer(
          'Auto-apply enabled for timeline edits (incl. destructive) in this session.',
        );
        await delivery.sendNotice({
          chatId,
          text: allText,
          html: `<b>Approval Mode · Auto All</b>\n${formatSimpleHtmlNotice(allText)}`,
        });
        return {
          requestId,
          operationId,
          stage: 'delivered',
          disposition: 'approve-mode-all',
          bindingId: currentBinding.bindingId,
          grantId: currentBinding.grantId,
        };
      }
      options.recovery.setApprovalMode('off');
      options.onStateChanged?.();
      await options.waitForInFlightAutoApplies?.();
      const offText = 'Auto-apply is off. Every edit asks Approve once.';
      await safeAnswer('Auto-apply is off.');
      await delivery.sendNotice({
        chatId,
        text: offText,
        html: `<b>Approval Mode · Off</b>\n${escapeTelegramHtml(offText)}`,
      });
      return {
        requestId,
        operationId,
        stage: 'delivered',
        disposition: 'approve-mode-off',
        bindingId: currentBinding.bindingId,
        grantId: currentBinding.grantId,
      };
    }

    if (
      (entry.kind === 'approve-proposal' || entry.kind === 'reject-proposal') &&
      entry.proposalId !== undefined
    ) {
      const currentBinding = options.recovery.getLiveBinding();
      if (
        currentBinding === undefined ||
        currentBinding.bindingId !== entry.bindingId ||
        currentBinding.grantId !== entry.grantId ||
        !samePairingId(scope.pairing?.pairingId, currentBinding.pairingId) ||
        options.onDecideProposal === undefined
      ) {
        await safeAnswer('This approval card is no longer active.');
        return { requestId, operationId, stage: 'rejected', disposition: 'proposal-binding-stale' };
      }
      const decision = entry.kind === 'approve-proposal' ? 'approve' : 'reject';
      await safeAnswer(decision === 'approve' ? 'Applying approved edit...' : 'Declining edit...');
      const result = await options.onDecideProposal({
        proposalId: entry.proposalId,
        decision,
        decisionSurface: 'telegram',
      });
      if (!result.ok) {
        await delivery.sendNotice({
          chatId,
          text: result.message,
          html: formatSimpleHtmlNotice(result.message),
        });
        return {
          requestId,
          operationId,
          stage: 'rejected',
          disposition: `proposal-${decision}-refused:${result.code}`,
          bindingId: currentBinding.bindingId,
          grantId: currentBinding.grantId,
        };
      }
      if (result.outcome === 'committed') {
        const delivered = await deliverCompletedPromptOutcome({
          updateId,
          ...(result.sourceUpdateId !== undefined ? { sourceUpdateId: result.sourceUpdateId } : {}),
          requestId,
          operationId,
          ...(currentBinding.pairingId !== undefined
            ? { pairingId: currentBinding.pairingId }
            : {}),
          chatId,
          senderId,
          bindingId: currentBinding.bindingId,
          grantId: currentBinding.grantId,
          grantGeneration: currentBinding.grantGeneration,
          editorGeneration: currentBinding.editorGeneration,
          messageId: result.messageId ?? randomId('msg'),
          text: result.text,
          savedOutcomeKind: 'committed-edit',
          ...(result.commitReceiptId !== undefined
            ? { commitReceiptId: result.commitReceiptId }
            : {}),
        });
        return delivered;
      }
      await delivery.sendNotice({
        chatId,
        text: result.text,
        html: `<b>Edit Declined</b>\n${escapeTelegramHtml(result.text)}`,
      });
      return {
        requestId,
        operationId,
        stage: 'delivered',
        disposition: 'proposal-rejected',
        bindingId: currentBinding.bindingId,
        grantId: currentBinding.grantId,
      };
    }

    if (
      entry.kind === 'set-model' ||
      entry.kind === 'set-effort' ||
      entry.kind === 'compact-reset-acp'
    ) {
      const currentBinding = options.recovery.getLiveBinding();
      if (
        currentBinding === undefined ||
        currentBinding.bindingId !== entry.bindingId ||
        currentBinding.grantId !== entry.grantId ||
        !samePairingId(scope.pairing?.pairingId, currentBinding.pairingId)
      ) {
        await safeAnswer('This control expired. Re-run the command.');
        return { requestId, operationId, stage: 'rejected', disposition: 'stale-control-callback' };
      }

      if (entry.kind === 'set-model' && entry.controlValue) {
        if (currentBinding.activeRun !== undefined) {
          options.recovery.updateLiveBindingMetadata(currentBinding.grantId, {
            pendingNextModel: entry.controlValue,
          });
          await safeAnswer(`Queued model ${entry.controlValue} for next turn.`);
          const queuedMsg = `Current turn keeps its original model. Next turn will switch to ${entry.controlValue}.`;
          await delivery.sendNotice({
            chatId,
            text: queuedMsg,
            html: escapeTelegramHtml(queuedMsg),
          });
          return {
            requestId,
            operationId,
            stage: 'delivered',
            disposition: 'model-queued-next-turn',
            bindingId: currentBinding.bindingId,
            grantId: currentBinding.grantId,
          };
        }
        await safeAnswer('Switching model...');
        const outcome = await dispatchValidated(scope, requestId, {
          kind: 'control',
          bindingId: currentBinding.bindingId,
          action: 'set-model',
          value: entry.controlValue,
        });
        if (outcome.kind === 'control-result') {
          applyControlOutcomeMetadata(currentBinding.grantId, outcome);
          await delivery.sendNotice({
            chatId,
            text: outcome.text,
            html: `<b>Model Updated</b>\n${escapeTelegramHtml(outcome.text)}`,
          });
          return {
            requestId,
            operationId,
            stage: 'delivered',
            disposition: 'model-switched',
            bindingId: currentBinding.bindingId,
            grantId: currentBinding.grantId,
          };
        }
        const errText =
          outcome.kind === 'refused' ? outcome.message : 'Unable to switch model right now.';
        await delivery.sendNotice({ chatId, text: errText, html: escapeTelegramHtml(errText) });
        return { requestId, operationId, stage: 'rejected', disposition: 'model-switch-failed' };
      }

      if (entry.kind === 'set-effort' && entry.controlValue) {
        if (currentBinding.activeRun !== undefined) {
          options.recovery.updateLiveBindingMetadata(currentBinding.grantId, {
            pendingNextEffort: entry.controlValue,
          });
          await safeAnswer(`Queued effort ${entry.controlValue} for next turn.`);
          const queuedMsg = `Current turn keeps its original effort. Next turn will use ${entry.controlValue}.`;
          await delivery.sendNotice({
            chatId,
            text: queuedMsg,
            html: escapeTelegramHtml(queuedMsg),
          });
          return {
            requestId,
            operationId,
            stage: 'delivered',
            disposition: 'effort-queued-next-turn',
            bindingId: currentBinding.bindingId,
            grantId: currentBinding.grantId,
          };
        }
        await safeAnswer('Updating effort...');
        const outcome = await dispatchValidated(scope, requestId, {
          kind: 'control',
          bindingId: currentBinding.bindingId,
          action: 'set-effort',
          value: entry.controlValue,
        });
        if (outcome.kind === 'control-result') {
          applyControlOutcomeMetadata(currentBinding.grantId, outcome);
          await delivery.sendNotice({
            chatId,
            text: outcome.text,
            html: `<b>Effort Updated</b>\n${escapeTelegramHtml(outcome.text)}`,
          });
          return {
            requestId,
            operationId,
            stage: 'delivered',
            disposition: 'effort-switched',
            bindingId: currentBinding.bindingId,
            grantId: currentBinding.grantId,
          };
        }
        const errText =
          outcome.kind === 'refused' ? outcome.message : 'Unable to update effort right now.';
        await delivery.sendNotice({ chatId, text: errText, html: escapeTelegramHtml(errText) });
        return { requestId, operationId, stage: 'rejected', disposition: 'effort-switch-failed' };
      }

      if (entry.kind === 'compact-reset-acp') {
        await safeAnswer('Switching to compacted history context...');
        const outcome = await dispatchValidated(scope, requestId, {
          kind: 'control',
          bindingId: currentBinding.bindingId,
          action: 'compact-reset-acp',
        });
        if (outcome.kind === 'control-result') {
          applyControlOutcomeMetadata(currentBinding.grantId, outcome);
          await delivery.sendNotice({
            chatId,
            text: outcome.text,
            html: `<b>Compacted Continuation Ready</b>\n${escapeTelegramHtml(outcome.text)}`,
          });
          return {
            requestId,
            operationId,
            stage: 'delivered',
            disposition: 'compact-reset-acp',
            bindingId: currentBinding.bindingId,
            grantId: currentBinding.grantId,
          };
        }
        const errText =
          outcome.kind === 'refused' ? outcome.message : 'Unable to reset context right now.';
        await delivery.sendNotice({ chatId, text: errText, html: escapeTelegramHtml(errText) });
        return { requestId, operationId, stage: 'rejected', disposition: 'compact-reset-failed' };
      }
    }

    if (
      entry.kind === 'page-nav' &&
      entry.pageSessionId !== undefined &&
      entry.targetPageIndex !== undefined
    ) {
      const paged = pagedOutputs.get(entry.pageSessionId);
      if (paged === undefined || now() > paged.expiresAtMs) {
        await safeAnswer('This page expired. Re-run the command.');
        return { requestId, operationId, stage: 'rejected', disposition: 'paged-output-expired' };
      }
      await safeAnswer(`Page ${entry.targetPageIndex + 1}/${paged.pages.length}`);
      await sendPagedOutput({
        chatId,
        senderId,
        scope,
        bindingId: entry.bindingId,
        grantId: entry.grantId,
        title: paged.title,
        pages: paged.pages,
        pageIndex: entry.targetPageIndex,
        codeBlock: paged.codeBlock,
        existingId: paged.id,
        editMessageId: query.message.message_id,
      });
      return {
        requestId,
        operationId,
        stage: 'delivered',
        disposition: 'page-navigated',
        ...(entry.bindingId !== undefined ? { bindingId: entry.bindingId } : {}),
        grantId: entry.grantId,
      };
    }

    if (entry.kind === 'stop-job' && entry.controlValue) {
      const stopped = options.codingHost?.stopJob(entry.grantId, entry.controlValue) === true;
      await safeAnswer(stopped ? 'Stopped job.' : 'Job is no longer running.');
      const msg = stopped
        ? `Stopped owned job ${entry.controlValue}.`
        : `Job ${entry.controlValue} is already finished or unavailable.`;
      await delivery.sendNotice({ chatId, text: msg, html: escapeTelegramHtml(msg) });
      return {
        requestId,
        operationId,
        stage: 'delivered',
        disposition: stopped ? 'job-stopped' : 'job-stop-noop',
        ...(entry.bindingId !== undefined ? { bindingId: entry.bindingId } : {}),
        grantId: entry.grantId,
      };
    }

    if (entry.kind === 'stop-active-turn') {
      const currentBinding = options.recovery.getLiveBinding();
      if (currentBinding !== undefined && currentBinding.bindingId === entry.bindingId) {
        await safeAnswer('Stopping active turn...');
        options.codingHost?.stopAllJobs(currentBinding.grantId);
        const pendingCode = options.codingHost?.getPendingCodingAction(currentBinding.bindingId);
        if (pendingCode) {
          options.codingHost?.decideCodingAction(pendingCode.actionId, false, 'Stopped by user.');
        }
        await options
          .onCancelPendingProposals?.(currentBinding.bindingId, 'stopped')
          .catch(() => 0);
        if (currentBinding.goalState && !currentBinding.goalState.paused) {
          options.recovery.updateLiveBindingMetadata(currentBinding.grantId, {
            goalState: { ...currentBinding.goalState, paused: true },
          });
        }
        if (currentBinding.activeRun !== undefined) {
          await dispatchValidated(scope, requestId, {
            kind: 'stop',
            bindingId: currentBinding.bindingId,
            runId: currentBinding.activeRun.runId,
            epoch: currentBinding.activeRun.epoch,
          });
          options.recovery.setActiveRun(undefined);
        }
        const safeStopInlineAlias = safeDisplayAlias(currentBinding.alias);
        await delivery.sendNotice({
          chatId,
          text: `Stopped active work in ${safeStopInlineAlias}.`,
          html: `<b>Stopped</b>\nStopped active work in <b>${escapeTelegramHtml(safeStopInlineAlias)}</b>.`,
        });
        return {
          requestId,
          operationId,
          stage: 'delivered',
          disposition: 'stopped-inline',
          bindingId: currentBinding.bindingId,
          grantId: currentBinding.grantId,
        };
      }
      await safeAnswer('Nothing active to stop.');
      return { requestId, operationId, stage: 'delivered', disposition: 'stop-inline-noop' };
    }

    if (entry.kind === 'approve-coding-action' || entry.kind === 'deny-coding-action') {
      const currentBinding = options.recovery.getLiveBinding();
      if (
        currentBinding === undefined ||
        currentBinding.bindingId !== entry.bindingId ||
        currentBinding.grantId !== entry.grantId ||
        !samePairingId(scope.pairing?.pairingId, currentBinding.pairingId) ||
        entry.proposalId === undefined ||
        options.codingHost === undefined
      ) {
        await safeAnswer('This action approval expired.');
        return { requestId, operationId, stage: 'rejected', disposition: 'coding-action-stale' };
      }
      const approved = entry.kind === 'approve-coding-action';
      const decided = options.codingHost.decideCodingAction(
        entry.proposalId,
        approved,
        approved ? 'Approved in Telegram.' : 'Declined in Telegram.',
      );
      await safeAnswer(
        decided
          ? approved
            ? 'Approved action.'
            : 'Declined action.'
          : 'This action was already decided.',
      );
      if (decided) {
        const msg = approved
          ? 'Approved — running action and continuing...'
          : 'Action declined. No files were changed and no command ran.';
        await delivery.sendNotice({ chatId, text: msg, html: escapeTelegramHtml(msg) });
      }
      return {
        requestId,
        operationId,
        stage: decided ? 'delivered' : 'rejected',
        disposition: decided
          ? approved
            ? 'coding-action-approved'
            : 'coding-action-denied'
          : 'coding-action-already-decided',
        bindingId: currentBinding.bindingId,
        grantId: currentBinding.grantId,
      };
    }

    if (entry.kind === 'cancel-undo') {
      await safeAnswer('Undo canceled.');
      await delivery.sendNotice({
        chatId,
        text: 'Undo canceled. No files or timeline entries were changed.',
        html: 'Undo canceled. No files or timeline entries were changed.',
      });
      return { requestId, operationId, stage: 'delivered', disposition: 'undo-cancelled' };
    }

    if (entry.kind === 'confirm-undo' && entry.undoKind !== undefined) {
      const currentBinding = options.recovery.getLiveBinding();
      if (
        currentBinding === undefined ||
        currentBinding.bindingId !== entry.bindingId ||
        currentBinding.grantId !== entry.grantId ||
        !samePairingId(scope.pairing?.pairingId, currentBinding.pairingId)
      ) {
        await safeAnswer('Undo preview expired. Run /undo again.');
        return { requestId, operationId, stage: 'rejected', disposition: 'undo-stale' };
      }
      if (entry.undoKind === 'checkpoint' && entry.undoId && options.codingHost) {
        await safeAnswer('Restoring checkpoint...');
        const restored = options.codingHost.applyCodeUndo(currentBinding.grantId, entry.undoId);
        if (restored.ok) {
          const filesList = [...restored.restoredFiles, ...restored.deletedFiles].join(', ');
          const text = `Restored checkpoint ${restored.checkpointId} (${restored.summary}): ${filesList || 'done'}.`;
          await delivery.sendNotice({
            chatId,
            text,
            html: `<b>Checkpoint Restored</b>\n${escapeTelegramHtml(text)}`,
          });
          return {
            requestId,
            operationId,
            stage: 'delivered',
            disposition: 'undo-checkpoint-restored',
            bindingId: currentBinding.bindingId,
            grantId: currentBinding.grantId,
          };
        }
        await delivery.sendNotice({
          chatId,
          text: restored.message,
          html: `<b>Undo Refused</b>\n${escapeTelegramHtml(restored.message)}`,
        });
        return {
          requestId,
          operationId,
          stage: 'rejected',
          disposition: `undo-checkpoint-refused:${restored.code}`,
          bindingId: currentBinding.bindingId,
          grantId: currentBinding.grantId,
        };
      }
      await safeAnswer('Undoing timeline receipt...');
      const undoRes = await dispatchValidated(scope, requestId, {
        kind: 'control',
        bindingId: currentBinding.bindingId,
        action: 'undo-apply',
        ...(entry.undoId !== undefined ? { value: entry.undoId } : {}),
      });
      if (undoRes.kind === 'control-result') {
        await delivery.sendNotice({
          chatId,
          text: undoRes.text,
          html: escapeTelegramHtml(undoRes.text),
        });
        return {
          requestId,
          operationId,
          stage: 'delivered',
          disposition: 'undo-timeline-applied',
          bindingId: currentBinding.bindingId,
          grantId: currentBinding.grantId,
        };
      }
      const refusedMsg = undoRes.kind === 'refused' ? undoRes.message : 'Unable to apply undo.';
      const stale = undoRes.kind === 'refused' && undoRes.code === 'STALE_GENERATION';
      await delivery.sendNotice({
        chatId,
        text: refusedMsg,
        html: `<b>${stale ? 'Undo Stale' : 'Undo Refused'}</b>\n${escapeTelegramHtml(refusedMsg)}`,
      });
      return {
        requestId,
        operationId,
        stage: 'rejected',
        disposition: stale ? 'undo-stale' : 'undo-failed',
        bindingId: currentBinding.bindingId,
        grantId: currentBinding.grantId,
      };
    }

    // Session selection callback
    await safeAnswer('Selecting conversation...');
    const outcome = await dispatchValidated(scope, requestId, {
      kind: 'select',
      grantId: entry.grantId,
    });

    if (outcome.kind === 'refused') {
      const refusalText = mapRefusalToUserMessage(outcome.code);
      await delivery.sendNotice({
        chatId,
        text: refusalText,
        html: formatSimpleHtmlNotice(refusalText),
      });
      return {
        requestId,
        operationId,
        stage: 'rejected',
        disposition: `select-refused:${outcome.code}`,
        grantId: entry.grantId,
      };
    }

    if (outcome.kind !== 'selected') {
      const retryText = 'Could not open that conversation. Try /sessions again.';
      await delivery.sendNotice({
        chatId,
        text: retryText,
        html: formatSimpleHtmlNotice(retryText),
      });
      return {
        requestId,
        operationId,
        stage: 'rejected',
        disposition: 'unexpected-select-outcome',
      };
    }

    // Recheck scope before publishing ready message!
    const afterScope = options.getScope();
    if (
      !isPairedSender(afterScope, chatId, senderId) ||
      !samePairingId(afterScope.pairing?.pairingId, scope.pairing?.pairingId) ||
      afterScope.grantGeneration !== scope.grantGeneration ||
      afterScope.editorGeneration !== scope.editorGeneration
    ) {
      return { requestId, operationId, stage: 'rejected', disposition: 'revoked-before-ready' };
    }

    // Publish the new binding ONLY AFTER the ready message succeeds!
    const modeValue =
      outcome.continuationMode === 'exact'
        ? 'Exact agent resume'
        : outcome.continuationMode === 'history'
          ? 'Saved JoyCode history'
          : undefined;
    const effectivePolicy = outcome.policy ?? 'timeline-editing';
    const allowAuto =
      effectivePolicy === 'timeline-editing' && outcome.allowAutoSafeAdditions !== false;
    const approvalPlainLine =
      effectivePolicy === 'timeline-editing'
        ? '• Approval: Review every edit (/approve off · /approve auto · /approve all)'
        : '• Approval: Review on desktop';
    const approvalHtmlLine =
      effectivePolicy === 'timeline-editing'
        ? '• <b>Approval:</b> Review every edit (<code>/approve off</code> · <code>/approve auto</code> · <code>/approve all</code>)'
        : '• <b>Approval:</b> Review on desktop';
    const safeConnectedAlias = safeDisplayAlias(outcome.alias);
    const readyPlainLines = [
      `Connected · ${safeConnectedAlias}`,
      `• Engine: ${outcome.modelLabel}`,
      ...(modeValue !== undefined ? [`• Mode: ${modeValue}`] : []),
      approvalPlainLine,
      '',
      'Send a message to continue.',
    ];
    const readyHtmlLines = [
      `<b>Connected · ${escapeTelegramHtml(safeConnectedAlias)}</b>`,
      `• <b>Engine:</b> ${escapeTelegramHtml(outcome.modelLabel)}`,
      ...(modeValue !== undefined ? [`• <b>Mode:</b> ${escapeTelegramHtml(modeValue)}`] : []),
      approvalHtmlLine,
      '',
      'Send a message to continue.',
    ];
    const readySent = await delivery.sendNotice({
      chatId,
      text: readyPlainLines.join('\n'),
      html: readyHtmlLines.join('\n'),
    });
    if (!readySent.ok) {
      return {
        requestId,
        operationId,
        stage: 'rejected',
        disposition: 'ready-message-failed',
        grantId: outcome.grantId,
      };
    }

    invalidateAllCallbacks();
    options.recovery.publishBinding({
      bindingId: outcome.bindingId,
      grantId: outcome.grantId,
      ...(afterScope.pairing?.pairingId !== undefined
        ? { pairingId: afterScope.pairing.pairingId }
        : {}),
      alias: outcome.alias,
      modelLabel: outcome.modelLabel,
      ...(outcome.routeKind !== undefined ? { routeKind: outcome.routeKind } : {}),
      ...(outcome.continuationMode !== undefined
        ? { continuationMode: outcome.continuationMode }
        : {}),
      policy: effectivePolicy,
      allowAutoSafeAdditions: allowAuto,
      editorGeneration: afterScope.editorGeneration,
      grantGeneration: afterScope.grantGeneration,
      readyMessageId: readySent.messageId,
      readyMessageDateSec: readySent.date,
      readyAfterUpdateId: updateId,
      batchMaxUpdateIdAtSwitch: batchMaxUpdateId,
    });
    options.onStateChanged?.();

    return {
      requestId,
      operationId,
      stage: 'delivered',
      disposition: 'session-selected',
      bindingId: outcome.bindingId,
      grantId: outcome.grantId,
    };
  }

  async function handleMessage(
    updateId: number,
    message: TelegramMessage,
  ): Promise<PollerUpdateDisposition> {
    const requestId = randomId('req');
    const operationId = randomId('op');

    const human = validatePrivateHumanMessage(message);
    if (!human.ok) {
      return { requestId, operationId, stage: 'rejected', disposition: human.code };
    }

    const scope = options.getScope();
    const { chatId, senderId } = human;
    const rawText = (message.text ?? '').trim();

    // Handle /start <challenge> for pairing (never discloses sessions before desktop confirm!)
    if (/^\/start\s+\S+/.test(rawText)) {
      if (!scope.isTransferAllowed()) {
        return { requestId, operationId, stage: 'rejected', disposition: 'local-only-policy' };
      }
      const claim = options.pairing.handleStartMessage(message);
      if (!claim.ok) {
        const invalidPairText =
          'Pairing link is invalid or expired. Start a fresh pairing link in JOY Media on desktop.';
        await delivery.sendNotice({
          chatId,
          text: invalidPairText,
          html: `<b>Pairing Link Expired</b>\n${escapeTelegramHtml(invalidPairText)}`,
        });
        return { requestId, operationId, stage: 'rejected', disposition: `pairing:${claim.code}` };
      }
      await delivery.sendNotice({
        chatId,
        text: `Confirm Pairing on Desktop\nEnter this code in JOY Media on your desktop: ${claim.confirmationCode}\nNo conversations are accessible until you confirm on desktop.`,
        html: [
          '<b>Confirm Pairing on Desktop</b>',
          'Enter this code in JOY Media on your desktop:',
          `<code>${escapeTelegramHtml(claim.confirmationCode)}</code>`,
          '',
          '<i>No conversations are accessible until you confirm on desktop.</i>',
        ].join('\n'),
      });
      return {
        requestId,
        operationId,
        stage: 'delivered',
        disposition: 'pairing-awaiting-confirm',
      };
    }

    // All other inputs require a confirmed pairing for this exact profile + bot + chat + sender!
    if (!isPairedSender(scope, chatId, senderId)) {
      if (scope.isTransferAllowed()) {
        const unpairedText =
          'This chat is not paired with JOY Media. Start pairing from JoyCode settings on desktop.';
        await delivery.sendNotice({
          chatId,
          text: unpairedText,
          html: `<b>Not Paired</b>\n${escapeTelegramHtml(unpairedText)}`,
        });
      }
      return { requestId, operationId, stage: 'rejected', disposition: 'unpaired-sender' };
    }

    if (scope.isPaused === true || !scope.isTransferAllowed()) {
      return { requestId, operationId, stage: 'rejected', disposition: 'paused-or-local-only' };
    }

    // Drain offline backlog without executing!
    if (options.recovery.isOfflineBacklog(message.date)) {
      const offlineText =
        'Messages sent while JOY Media was offline or asleep were skipped. Use /sessions to choose a conversation.';
      await delivery.sendNotice({
        chatId,
        text: offlineText,
        html: formatSimpleHtmlNotice(offlineText),
      });
      return { requestId, operationId, stage: 'expired', disposition: 'offline-backlog' };
    }

    // Reject unsupported media (even if it includes a caption) — NEVER fall through to prompt!
    if (hasUnsupportedMedia(message)) {
      const mediaText =
        'Only plain text messages are supported in Telegram. Media and files stay on desktop.';
      await delivery.sendNotice({
        chatId,
        text: mediaText,
        html: `<i>${escapeTelegramHtml(mediaText)}</i>`,
      });
      return { requestId, operationId, stage: 'rejected', disposition: 'unsupported-media' };
    }

    if (rawText.length === 0) {
      return { requestId, operationId, stage: 'rejected', disposition: 'empty-message' };
    }

    // Slash commands
    if (rawText.startsWith('/')) {
      const [rawCmd, ...restParts] = rawText.split(/\s+/);
      const atIdx = rawCmd!.indexOf('@');
      if (atIdx !== -1) {
        const mentionedBot = rawCmd!.slice(atIdx + 1).trim();
        if (
          mentionedBot.length === 0 ||
          scope.botUsername === undefined ||
          mentionedBot.toLowerCase() !== scope.botUsername.toLowerCase()
        ) {
          return {
            requestId,
            operationId,
            stage: 'rejected',
            disposition: 'wrong-bot-command',
          };
        }
      }
      const rawCommandToken = (atIdx === -1 ? rawCmd! : rawCmd!.slice(0, atIdx)).toLowerCase();
      const canonicalName = resolveCanonicalTelegramCommand(rawCommandToken);
      const command = canonicalName !== undefined ? `/${canonicalName}` : rawCommandToken;
      const hasArgs = restParts.length > 0;
      const argText = restParts.join(' ').trim();

      if (command === '/start') {
        const startText =
          'This Telegram account is paired with JOY Media. Use /sessions to pick a shared conversation or /help for commands.';
        await delivery.sendNotice({
          chatId,
          text: startText,
          html: `<b>JOY Code · Paired</b>\n${formatSimpleHtmlNotice(startText)}`,
        });
        return { requestId, operationId, stage: 'delivered', disposition: 'start-paired' };
      }

      if (command === '/help') {
        const rendered = renderTelegramHelp(restParts[0]);
        const sent = await delivery.sendNotice({
          chatId,
          text: rendered.plain,
          html: rendered.html,
        });
        return {
          requestId,
          operationId,
          stage: sent.ok ? 'delivered' : 'rejected',
          disposition: sent.ok ? 'help' : 'help-send-failed',
        };
      }

      if (command === '/sessions' || command === '/resume') {
        if (hasArgs) {
          const argRefuseText =
            'Choose a conversation using the buttons below. Direct IDs or titles are not accepted.';
          await delivery.sendNotice({
            chatId,
            text: argRefuseText,
            html: escapeTelegramHtml(argRefuseText),
          });
        }
        const picked = await sendSessionPicker(chatId, senderId, scope, requestId);
        return {
          requestId,
          operationId,
          stage: picked.ok ? 'delivered' : 'rejected',
          disposition: hasArgs ? 'sessions-refused-args' : 'sessions-listed',
        };
      }

      if (command === '/approve') {
        const sub =
          restParts.length === 0
            ? 'status'
            : restParts.length === 1
              ? restParts[0]!.toLowerCase()
              : '__invalid__';
        if (sub !== 'status' && sub !== 'auto' && sub !== 'all' && sub !== 'off') {
          const usageText =
            'Invalid /approve option. Use /approve, /approve status, /approve off, /approve auto, or /approve all.';
          await delivery.sendNotice({
            chatId,
            text: usageText,
            html: formatSimpleHtmlNotice(usageText),
          });
          return {
            requestId,
            operationId,
            stage: 'rejected',
            disposition: 'approve-invalid-args',
          };
        }

        const binding = options.recovery.getLiveBinding();
        const bindingValid =
          binding !== undefined &&
          samePairingId(scope.pairing?.pairingId, binding.pairingId) &&
          binding.editorGeneration === scope.editorGeneration &&
          binding.grantGeneration === scope.grantGeneration;

        if (sub === 'off') {
          if (bindingValid) {
            options.recovery.setApprovalMode('off');
            invalidateApprovalModeCallbacks();
            options.onStateChanged?.();
          }
          await options.waitForInFlightAutoApplies?.();
          const offText = 'Auto-apply is off. Every edit asks Approve once.';
          const sent = await delivery.sendNotice({
            chatId,
            text: offText,
            html: `<b>Approval Mode · Off</b>\n${escapeTelegramHtml(offText)}`,
          });
          return {
            requestId,
            operationId,
            stage: sent.ok ? 'delivered' : 'rejected',
            disposition: sent.ok ? 'approve-mode-off' : 'approve-send-failed',
            ...(bindingValid ? { bindingId: binding.bindingId, grantId: binding.grantId } : {}),
          };
        }

        if (!bindingValid) {
          const noBindText =
            'No conversation is selected. Use /sessions to choose a shared conversation first.';
          const sent = await delivery.sendNotice({
            chatId,
            text: noBindText,
            html: formatSimpleHtmlNotice(noBindText),
          });
          return {
            requestId,
            operationId,
            stage: sent.ok ? 'delivered' : 'rejected',
            disposition: 'approve-no-binding',
          };
        }

        if (sub === 'auto') {
          const setRes = options.recovery.setApprovalMode('auto-safe');
          if (!setRes.ok) {
            const denyText =
              setRes.reason === 'replies-only'
                ? 'Timeline editing is not enabled on this legacy share. Re-share on desktop.'
                : 'Auto-apply is not permitted for this share.';
            await delivery.sendNotice({
              chatId,
              text: denyText,
              html: escapeTelegramHtml(denyText),
            });
            return {
              requestId,
              operationId,
              stage: 'rejected',
              disposition: `approve-auto-refused:${setRes.reason}`,
              bindingId: binding.bindingId,
              grantId: binding.grantId,
            };
          }
          invalidateApprovalModeCallbacks();
          options.onStateChanged?.();
          const autoText =
            'Safe additions (markers & titles) apply automatically. Destructive edits still ask Approve once.';
          const sent = await delivery.sendNotice({
            chatId,
            text: autoText,
            html: `<b>Approval Mode · Auto (safe additions)</b>\n${escapeTelegramHtml(autoText)}`,
          });
          return {
            requestId,
            operationId,
            stage: sent.ok ? 'delivered' : 'rejected',
            disposition: sent.ok ? 'approve-mode-auto' : 'approve-send-failed',
            bindingId: binding.bindingId,
            grantId: binding.grantId,
          };
        }

        if (sub === 'all') {
          const setRes = options.recovery.setApprovalMode('auto-all');
          if (!setRes.ok) {
            const denyText =
              'Timeline editing is not enabled on this legacy share. Re-share on desktop.';
            await delivery.sendNotice({
              chatId,
              text: denyText,
              html: escapeTelegramHtml(denyText),
            });
            return {
              requestId,
              operationId,
              stage: 'rejected',
              disposition: `approve-all-refused:${setRes.reason}`,
              bindingId: binding.bindingId,
              grantId: binding.grantId,
            };
          }
          invalidateApprovalModeCallbacks();
          options.onStateChanged?.();
          const allText =
            'Session-scoped timeline edits (including destructive timeline edits) and non-destructive coding actions apply automatically until /approve off, session switch, detach, or restart. Use /undo to roll back. Destructive coding actions still require Approve once.';
          const sent = await delivery.sendNotice({
            chatId,
            text: allText,
            html: `<b>Approval Mode · Auto All</b>\n${formatSimpleHtmlNotice(allText)}`,
          });
          return {
            requestId,
            operationId,
            stage: sent.ok ? 'delivered' : 'rejected',
            disposition: sent.ok ? 'approve-mode-all' : 'approve-send-failed',
            bindingId: binding.bindingId,
            grantId: binding.grantId,
          };
        }

        // `/approve` or `/approve status` (read-only; NEVER changes mode or decides proposals)
        const pendingProposals = options.getPendingProposalsForBinding?.(binding.bindingId) ?? [];
        const modeLabel =
          binding.approvalMode === 'auto-all'
            ? 'All (auto-apply session timeline edits including destructive ones; destructive coding actions still ask Approve once; use /undo or /approve off)'
            : binding.approvalMode === 'auto-safe'
              ? 'Auto (safe timeline additions only; destructive timeline edits & coding actions ask Approve once)'
              : 'Off (review every edit)';
        const safeApproveAlias = safeDisplayAlias(binding.alias);
        const approveStatusPlain = [
          `Approval Mode · ${safeApproveAlias}`,
          `• Mode: ${modeLabel}`,
          '• Commands: /approve off · /approve auto · /approve all',
          ...(pendingProposals.length > 0
            ? [`• Pending review: ${pendingProposals[0]!.summary}`]
            : []),
        ].join('\n');
        const approveStatusHtml = [
          `<b>Approval Mode · ${escapeTelegramHtml(safeApproveAlias)}</b>`,
          `• <b>Mode:</b> ${escapeTelegramHtml(modeLabel)}`,
          '• <b>Commands:</b> <code>/approve off</code> · <code>/approve auto</code> · <code>/approve all</code>',
          ...(pendingProposals.length > 0
            ? [`• <b>Pending review:</b> ${escapeTelegramHtml(pendingProposals[0]!.summary)}`]
            : []),
        ].join('\n');

        let modeButtons: readonly (readonly TelegramInlineKeyboardButton[])[] | undefined;
        let autoToken: string | undefined;
        let allToken: string | undefined;
        let offToken: string | undefined;
        if (binding.policy === 'timeline-editing') {
          offToken = `mo:${randomBytes(18).toString('base64url')}`;
          autoToken = `ma:${randomBytes(18).toString('base64url')}`;
          allToken = `ml:${randomBytes(18).toString('base64url')}`;
          modeButtons = [
            [
              { text: 'Review every edit', callback_data: offToken },
              ...(binding.allowAutoSafeAdditions
                ? [{ text: 'Auto safe', callback_data: autoToken }]
                : []),
              { text: 'Auto all', callback_data: allToken },
            ],
          ];
        }
        const sent = await delivery.sendNotice({
          chatId,
          text: approveStatusPlain,
          html: approveStatusHtml,
          ...(modeButtons !== undefined ? { buttons: modeButtons } : {}),
        });
        if (sent.ok && offToken !== undefined) {
          pruneExpiredCaches();
          invalidateApprovalModeCallbacks();
          const groupId = randomId('grp');
          const expiresAtMs = now() + CALLBACK_TTL_MS;
          const common = {
            groupId,
            profileId: scope.profileId,
            botId: scope.botId,
            ...(binding.pairingId !== undefined ? { pairingId: binding.pairingId } : {}),
            chatId,
            senderId,
            sourceMessageId: sent.messageId,
            grantId: binding.grantId,
            grantGeneration: binding.grantGeneration,
            editorGeneration: binding.editorGeneration,
            bindingId: binding.bindingId,
            expiresAtMs,
            consumed: false,
          };
          callbacks.set(offToken, { ...common, kind: 'set-approval-off' });
          if (autoToken !== undefined && binding.allowAutoSafeAdditions) {
            callbacks.set(autoToken, { ...common, kind: 'set-approval-auto' });
          }
          if (allToken !== undefined) {
            callbacks.set(allToken, { ...common, kind: 'set-approval-all' });
          }
        }
        return {
          requestId,
          operationId,
          stage: sent.ok ? 'delivered' : 'rejected',
          disposition: sent.ok ? 'approve-status' : 'approve-send-failed',
          bindingId: binding.bindingId,
          grantId: binding.grantId,
        };
      }

      if (command === '/status') {
        const binding = options.recovery.getLiveBinding();
        if (
          binding === undefined ||
          !samePairingId(scope.pairing?.pairingId, binding.pairingId) ||
          binding.editorGeneration !== scope.editorGeneration ||
          binding.grantGeneration !== scope.grantGeneration
        ) {
          const sent = await delivery.sendNotice({
            chatId,
            text: 'Status · Paired\n• Session: None selected\n• Use /sessions to choose a shared conversation.',
            html: [
              '<b>Status · Paired</b>',
              '• <b>Session:</b> None selected',
              '• Use <code>/sessions</code> to choose a shared conversation.',
            ].join('\n'),
          });
          return {
            requestId,
            operationId,
            stage: sent.ok ? 'delivered' : 'rejected',
            disposition: sent.ok ? 'status-detached' : 'status-send-failed',
          };
        }
        const modeValue =
          binding.continuationMode === 'exact'
            ? 'Exact agent resume'
            : binding.continuationMode === 'history'
              ? 'Saved JoyCode history'
              : undefined;
        const pendingSaved =
          !binding.activeRun && options.getPendingSavedReply !== undefined
            ? await options.getPendingSavedReply(binding.grantId).catch(() => undefined)
            : undefined;
        let pendingButtons: readonly (readonly TelegramInlineKeyboardButton[])[] | undefined;
        let pendingSavedId: string | undefined;
        let pendingToken: string | undefined;
        if (pendingSaved !== undefined && pendingSaved.text.trim().length > 0) {
          pendingSavedId = randomId('sr');
          pendingToken = `r:${randomBytes(18).toString('base64url')}`;
          pendingButtons = [[{ text: 'Show saved reply', callback_data: pendingToken }]];
        }
        const pendingProposals = options.getPendingProposalsForBinding?.(binding.bindingId) ?? [];
        const pendingCoding = options.codingHost?.getPendingCodingAction(binding.bindingId);
        const workspaceInfo = options.codingHost?.getWorkspaceSummary(binding.grantId);
        const approvalLabel =
          binding.approvalMode === 'auto-all'
            ? 'All (auto-apply session timeline edits including destructive ones; destructive coding actions still ask Approve once; use /undo or /approve off)'
            : binding.approvalMode === 'auto-safe'
              ? 'Auto (safe timeline additions; coding & destructive actions ask Approve once)'
              : 'Off (review every edit)';
        const stateText =
          binding.activeRun !== undefined
            ? 'Running a task'
            : pendingProposals.length > 0 || pendingCoding !== undefined
              ? 'Waiting for approval'
              : 'Ready';
        const effortLine =
          binding.effort !== undefined
            ? binding.pendingNextEffort
              ? `${binding.effort} (next: ${binding.pendingNextEffort})`
              : binding.effort
            : binding.pendingNextEffort
              ? `default (next: ${binding.pendingNextEffort})`
              : undefined;
        const engineLine = binding.pendingNextModel
          ? `${binding.modelLabel} (next: ${binding.pendingNextModel})`
          : binding.modelLabel;
        const goalLine = binding.goalState
          ? `${binding.goalState.paused ? '[Paused] ' : ''}${binding.goalState.objective}`
          : binding.activeGoal;
        const doneTasks = (binding.tasks ?? []).filter((t) => t.status === 'done').length;
        const totalTasks = (binding.tasks ?? []).length;
        const queueLen = (binding.queue ?? []).length;
        const safeStatusAlias = safeDisplayAlias(binding.alias);
        const statusPlain = [
          `Status · ${safeStatusAlias}`,
          `• State: ${stateText}`,
          `• Engine: ${engineLine}`,
          ...(effortLine !== undefined ? [`• Effort: ${effortLine}`] : []),
          ...(modeValue !== undefined ? [`• Mode: ${modeValue}`] : []),
          ...(workspaceInfo !== undefined ? [`• Workspace: ${workspaceInfo.displayName}`] : []),
          `• Approval: ${approvalLabel}`,
          ...(goalLine !== undefined ? [`• Goal: ${goalLine}`] : []),
          ...(totalTasks > 0 ? [`• Tasks: ${doneTasks}/${totalTasks} done`] : []),
          ...(queueLen > 0 ? [`• Queue: ${queueLen} follow-up(s)`] : []),
          ...(pendingProposals.length > 0
            ? [`• Pending edit: ${pendingProposals[0]!.summary}`]
            : []),
          ...(pendingCoding !== undefined ? [`• Pending action: ${pendingCoding.summary}`] : []),
          ...(pendingSaved !== undefined
            ? ['', 'A saved reply from an interrupted turn is available for this conversation.']
            : []),
        ].join('\n');
        const statusHtml = [
          `<b>Status · ${escapeTelegramHtml(safeStatusAlias)}</b>`,
          `• <b>State:</b> ${escapeTelegramHtml(stateText)}`,
          `• <b>Engine:</b> ${escapeTelegramHtml(engineLine)}`,
          ...(effortLine !== undefined
            ? [`• <b>Effort:</b> ${escapeTelegramHtml(effortLine)}`]
            : []),
          ...(modeValue !== undefined ? [`• <b>Mode:</b> ${escapeTelegramHtml(modeValue)}`] : []),
          ...(workspaceInfo !== undefined
            ? [`• <b>Workspace:</b> <code>${escapeTelegramHtml(workspaceInfo.displayName)}</code>`]
            : []),
          `• <b>Approval:</b> ${escapeTelegramHtml(approvalLabel)}`,
          ...(goalLine !== undefined ? [`• <b>Goal:</b> ${escapeTelegramHtml(goalLine)}`] : []),
          ...(totalTasks > 0 ? [`• <b>Tasks:</b> ${doneTasks}/${totalTasks} done`] : []),
          ...(queueLen > 0 ? [`• <b>Queue:</b> ${queueLen} follow-up(s)`] : []),
          ...(pendingProposals.length > 0
            ? [`• <b>Pending edit:</b> ${escapeTelegramHtml(pendingProposals[0]!.summary)}`]
            : []),
          ...(pendingCoding !== undefined
            ? [`• <b>Pending action:</b> ${escapeTelegramHtml(pendingCoding.summary)}`]
            : []),
          ...(pendingSaved !== undefined
            ? [
                '',
                '<i>A saved reply from an interrupted turn is available for this conversation.</i>',
              ]
            : []),
        ].join('\n');
        const sent = await delivery.sendNotice({
          chatId,
          text: statusPlain,
          html: statusHtml,
          ...(pendingButtons !== undefined ? { buttons: pendingButtons } : {}),
        });
        if (
          sent.ok &&
          pendingSaved !== undefined &&
          pendingSavedId !== undefined &&
          pendingToken !== undefined
        ) {
          pruneExpiredCaches();
          savedReplies.set(pendingSavedId, {
            savedReplyId: pendingSavedId,
            profileId: scope.profileId,
            botId: scope.botId,
            ...(binding.pairingId !== undefined ? { pairingId: binding.pairingId } : {}),
            chatId,
            senderId,
            bindingId: binding.bindingId,
            grantId: binding.grantId,
            grantGeneration: binding.grantGeneration,
            sourceUpdateId: pendingSaved.updateId,
            messageId: pendingSaved.messageId,
            screenedText: pendingSaved.text,
            expiresAtMs: now() + SAVED_REPLY_TTL_MS,
          });
          callbacks.set(pendingToken, {
            kind: 'show-saved-reply',
            groupId: randomId('grp'),
            profileId: scope.profileId,
            botId: scope.botId,
            ...(binding.pairingId !== undefined ? { pairingId: binding.pairingId } : {}),
            chatId,
            senderId,
            sourceMessageId: sent.messageId,
            grantId: binding.grantId,
            grantGeneration: binding.grantGeneration,
            editorGeneration: binding.editorGeneration,
            savedReplyId: pendingSavedId,
            expiresAtMs: now() + SAVED_REPLY_TTL_MS,
            consumed: false,
          });
        }
        return {
          requestId,
          operationId,
          stage: sent.ok ? 'delivered' : 'rejected',
          disposition: sent.ok ? 'status-bound' : 'status-send-failed',
          bindingId: binding.bindingId,
          grantId: binding.grantId,
        };
      }

      if (command === '/detach') {
        const binding = options.recovery.getLiveBinding();
        invalidateAllCallbacks();
        if (binding !== undefined) {
          await options.onCancelPendingProposals?.(binding.bindingId, 'detached').catch(() => 0);
        }
        options.recovery.clearBinding();
        if (binding !== undefined && scope.editorGeneration === binding.editorGeneration) {
          await dispatchValidated(scope, requestId, {
            kind: 'detach',
            bindingId: binding.bindingId,
          });
        }
        if (binding !== undefined) {
          options.onDetachGrant?.(binding.grantId);
        }
        const safeDetachAlias = binding !== undefined ? safeDisplayAlias(binding.alias) : '';
        const detachPlain =
          binding !== undefined
            ? `Detached and stopped Remote Control for ${safeDetachAlias}. Use /rc on desktop to share it again, or /sessions for other shared conversations.`
            : 'No conversation is currently attached. Use /sessions to choose a shared conversation, or click Remote -> Stop on desktop.';
        const detachHtml =
          binding !== undefined
            ? `<b>Detached</b>\nStopped Remote Control for <b>${escapeTelegramHtml(safeDetachAlias)}</b>.\nUse <code>/rc</code> on desktop to share it again, or <code>/sessions</code> for other shared conversations.`
            : '<b>Detached</b>\nNo conversation is currently attached. Use <code>/sessions</code> to choose one, or click <b>Remote → Stop</b> on desktop.';
        const sent = await delivery.sendNotice({
          chatId,
          text: detachPlain,
          html: detachHtml,
        });
        return {
          requestId,
          operationId,
          stage: sent.ok ? 'delivered' : 'rejected',
          disposition: sent.ok ? 'detached' : 'detach-send-failed',
          ...(binding !== undefined
            ? { bindingId: binding.bindingId, grantId: binding.grantId }
            : {}),
        };
      }

      if (command === '/stop') {
        const binding = options.recovery.getLiveBinding();
        if (
          binding === undefined ||
          !samePairingId(scope.pairing?.pairingId, binding.pairingId) ||
          binding.editorGeneration !== scope.editorGeneration ||
          binding.grantGeneration !== scope.grantGeneration
        ) {
          const noRunText =
            'No active Telegram turn to stop. Desktop runs can only be stopped on desktop.';
          const sent = await delivery.sendNotice({
            chatId,
            text: noRunText,
            html: escapeTelegramHtml(noRunText),
          });
          return {
            requestId,
            operationId,
            stage: sent.ok ? 'delivered' : 'rejected',
            disposition: sent.ok ? 'stop-no-owned-run' : 'stop-send-failed',
          };
        }
        const cancelledProposals =
          (await options.onCancelPendingProposals?.(binding.bindingId, 'stopped').catch(() => 0)) ??
          0;
        const stoppedJobs = options.codingHost?.stopAllJobs(binding.grantId) ?? 0;
        const pendingCode = options.codingHost?.getPendingCodingAction(binding.bindingId);
        let cancelledCodeAction = false;
        if (pendingCode) {
          cancelledCodeAction =
            options.codingHost?.decideCodingAction(
              pendingCode.actionId,
              false,
              'Stopped with /stop.',
            ) === true;
        }
        let pausedGoal = false;
        if (binding.goalState && !binding.goalState.paused) {
          options.recovery.updateLiveBindingMetadata(binding.grantId, {
            goalState: { ...binding.goalState, paused: true },
          });
          pausedGoal = true;
        }
        if (binding.activeRun === undefined) {
          if (cancelledProposals > 0 || stoppedJobs > 0 || cancelledCodeAction || pausedGoal) {
            const parts: string[] = [];
            if (cancelledProposals > 0) parts.push('canceled the pending edit');
            if (cancelledCodeAction) parts.push('canceled the pending coding action');
            if (stoppedJobs > 0) parts.push(`stopped ${stoppedJobs} job(s)`);
            if (pausedGoal) parts.push('paused active goal continuation');
            const safeStopAlias = safeDisplayAlias(binding.alias);
            const stoppedPendingText = `Stopped in ${safeStopAlias}: ${parts.join(', ')}.`;
            await delivery.sendNotice({
              chatId,
              text: stoppedPendingText,
              html: `<b>Stopped</b>\n${escapeTelegramHtml(stoppedPendingText)}`,
            });
            return {
              requestId,
              operationId,
              stage: 'delivered',
              disposition: 'stopped-pending-proposal',
              bindingId: binding.bindingId,
              grantId: binding.grantId,
            };
          }
          const noRunText =
            'No active Telegram turn to stop. Desktop runs can only be stopped on desktop.';
          const sent = await delivery.sendNotice({
            chatId,
            text: noRunText,
            html: escapeTelegramHtml(noRunText),
          });
          return {
            requestId,
            operationId,
            stage: sent.ok ? 'delivered' : 'rejected',
            disposition: sent.ok ? 'stop-no-owned-run' : 'stop-send-failed',
          };
        }
        const outcome = await dispatchValidated(scope, requestId, {
          kind: 'stop',
          bindingId: binding.bindingId,
          runId: binding.activeRun.runId,
          epoch: binding.activeRun.epoch,
        });
        if (outcome.kind === 'stopped') {
          options.recovery.setActiveRun(undefined);
          const safeStopRunAlias = safeDisplayAlias(binding.alias);
          await delivery.sendNotice({
            chatId,
            text: `Stopped the current reply in ${safeStopRunAlias}.`,
            html: `<b>Stopped</b>\nStopped the current reply in <b>${escapeTelegramHtml(safeStopRunAlias)}</b>.`,
          });
          return {
            requestId,
            operationId,
            stage: 'delivered',
            disposition: 'stopped',
            bindingId: binding.bindingId,
            grantId: binding.grantId,
          };
        }
        const stopRefuseText =
          outcome.kind === 'refused'
            ? mapRefusalToUserMessage(outcome.code)
            : 'Could not stop the active turn.';
        await delivery.sendNotice({
          chatId,
          text: stopRefuseText,
          html: formatSimpleHtmlNotice(stopRefuseText),
        });
        return {
          requestId,
          operationId,
          stage: 'rejected',
          disposition: 'stop-refused',
          bindingId: binding.bindingId,
          grantId: binding.grantId,
        };
      }

      if (command === '/deny') {
        const binding = getValidLiveBinding(scope);
        if (binding === undefined) {
          const msg = 'No conversation is selected. Use /sessions first.';
          await delivery.sendNotice({ chatId, text: msg, html: formatSimpleHtmlNotice(msg) });
          return { requestId, operationId, stage: 'delivered', disposition: 'deny-no-binding' };
        }
        const pendingCode = options.codingHost?.getPendingCodingAction(binding.bindingId);
        if (pendingCode !== undefined) {
          options.codingHost?.decideCodingAction(
            pendingCode.actionId,
            false,
            'Declined with /deny.',
          );
          const msg = `Declined pending action: ${pendingCode.summary}.`;
          await delivery.sendNotice({
            chatId,
            text: msg,
            html: `<b>Declined</b>\n${escapeTelegramHtml(msg)}`,
          });
          return {
            requestId,
            operationId,
            stage: 'delivered',
            disposition: 'coding-action-denied-cmd',
            bindingId: binding.bindingId,
            grantId: binding.grantId,
          };
        }
        const pendingProposals = options.getPendingProposalsForBinding?.(binding.bindingId) ?? [];
        if (pendingProposals.length > 0 && options.onDecideProposal !== undefined) {
          const res = await options.onDecideProposal({
            proposalId: pendingProposals[0]!.proposalId,
            decision: 'reject',
            decisionSurface: 'telegram',
          });
          const msg = res.ok ? res.text : res.message;
          await delivery.sendNotice({
            chatId,
            text: msg,
            html: `<b>Edit Declined</b>\n${escapeTelegramHtml(msg)}`,
          });
          return {
            requestId,
            operationId,
            stage: res.ok ? 'delivered' : 'rejected',
            disposition: res.ok ? 'proposal-rejected-cmd' : 'proposal-deny-failed',
            bindingId: binding.bindingId,
            grantId: binding.grantId,
          };
        }
        const noneMsg = 'No pending edit or action to decline.';
        await delivery.sendNotice({ chatId, text: noneMsg, html: escapeTelegramHtml(noneMsg) });
        return { requestId, operationId, stage: 'delivered', disposition: 'deny-none-pending' };
      }

      if (command === '/model') {
        const binding = getValidLiveBinding(scope);
        if (binding === undefined) {
          const msg = 'No conversation is selected. Use /sessions first.';
          await delivery.sendNotice({ chatId, text: msg, html: formatSimpleHtmlNotice(msg) });
          return { requestId, operationId, stage: 'delivered', disposition: 'model-no-binding' };
        }
        if (argText.length === 0) {
          const outcome = await dispatchValidated(scope, requestId, {
            kind: 'control',
            bindingId: binding.bindingId,
            action: 'list-models',
          });
          if (outcome.kind !== 'control-result') {
            const errMsg =
              outcome.kind === 'refused' ? outcome.message : 'Unable to list models right now.';
            await delivery.sendNotice({ chatId, text: errMsg, html: escapeTelegramHtml(errMsg) });
            return { requestId, operationId, stage: 'rejected', disposition: 'model-list-failed' };
          }
          const opts = outcome.options ?? [];
          const rows: TelegramInlineKeyboardButton[][] = [];
          const pendingTokens: Array<{ token: string; value: string }> = [];
          for (const opt of opts.slice(0, 12)) {
            const token = `md:${randomBytes(16).toString('base64url')}`;
            pendingTokens.push({ token, value: opt.id });
            rows.push([
              {
                text: `${opt.active ? '✓ ' : ''}${opt.label}`.slice(0, 60),
                callback_data: token,
              },
            ]);
          }
          const sent = await delivery.sendNotice({
            chatId,
            text: outcome.text,
            html: `<b>Models · ${escapeTelegramHtml(safeDisplayAlias(binding.alias))}</b>\n${escapeTelegramHtml(outcome.text)}`,
            ...(rows.length > 0 ? { buttons: rows } : {}),
          });
          if (sent.ok && pendingTokens.length > 0) {
            pruneExpiredCaches();
            const groupId = randomId('grp');
            const expiresAtMs = now() + CALLBACK_TTL_MS;
            for (const item of pendingTokens) {
              callbacks.set(item.token, {
                kind: 'set-model',
                groupId,
                profileId: scope.profileId,
                botId: scope.botId,
                ...(binding.pairingId !== undefined ? { pairingId: binding.pairingId } : {}),
                chatId,
                senderId,
                sourceMessageId: sent.messageId,
                grantId: binding.grantId,
                grantGeneration: binding.grantGeneration,
                editorGeneration: binding.editorGeneration,
                bindingId: binding.bindingId,
                controlValue: item.value,
                expiresAtMs,
                consumed: false,
              });
            }
          }
          return {
            requestId,
            operationId,
            stage: sent.ok ? 'delivered' : 'rejected',
            disposition: 'model-listed',
            bindingId: binding.bindingId,
            grantId: binding.grantId,
          };
        }

        if (binding.activeRun !== undefined) {
          options.recovery.updateLiveBindingMetadata(binding.grantId, {
            pendingNextModel: argText,
          });
          const msg = `Current turn keeps its original model. Next turn will switch to ${argText}.`;
          await delivery.sendNotice({ chatId, text: msg, html: escapeTelegramHtml(msg) });
          return {
            requestId,
            operationId,
            stage: 'delivered',
            disposition: 'model-queued-next-turn',
            bindingId: binding.bindingId,
            grantId: binding.grantId,
          };
        }

        const outcome = await dispatchValidated(scope, requestId, {
          kind: 'control',
          bindingId: binding.bindingId,
          action: 'set-model',
          value: argText,
        });
        if (outcome.kind === 'control-result') {
          applyControlOutcomeMetadata(binding.grantId, outcome);
          await delivery.sendNotice({
            chatId,
            text: outcome.text,
            html: `<b>Model Updated</b>\n${escapeTelegramHtml(outcome.text)}`,
          });
          return {
            requestId,
            operationId,
            stage: 'delivered',
            disposition: 'model-switched',
            bindingId: binding.bindingId,
            grantId: binding.grantId,
          };
        }
        const errMsg = outcome.kind === 'refused' ? outcome.message : 'Unable to switch model.';
        await delivery.sendNotice({ chatId, text: errMsg, html: escapeTelegramHtml(errMsg) });
        return { requestId, operationId, stage: 'rejected', disposition: 'model-switch-failed' };
      }

      if (command === '/effort') {
        const binding = getValidLiveBinding(scope);
        if (binding === undefined) {
          const msg = 'No conversation is selected. Use /sessions first.';
          await delivery.sendNotice({ chatId, text: msg, html: formatSimpleHtmlNotice(msg) });
          return { requestId, operationId, stage: 'delivered', disposition: 'effort-no-binding' };
        }
        if (argText.length === 0) {
          const outcome = await dispatchValidated(scope, requestId, {
            kind: 'control',
            bindingId: binding.bindingId,
            action: 'list-efforts',
          });
          if (outcome.kind !== 'control-result') {
            const errMsg =
              outcome.kind === 'refused' ? outcome.message : 'Unable to list effort levels.';
            await delivery.sendNotice({ chatId, text: errMsg, html: escapeTelegramHtml(errMsg) });
            return { requestId, operationId, stage: 'rejected', disposition: 'effort-list-failed' };
          }
          const opts = outcome.options ?? [];
          const row: TelegramInlineKeyboardButton[] = [];
          const pendingTokens: Array<{ token: string; value: string }> = [];
          for (const opt of opts.slice(0, 6)) {
            const token = `ef:${randomBytes(16).toString('base64url')}`;
            pendingTokens.push({ token, value: opt.id });
            row.push({ text: `${opt.active ? '✓ ' : ''}${opt.label}`, callback_data: token });
          }
          const sent = await delivery.sendNotice({
            chatId,
            text: outcome.text,
            html: `<b>Reasoning Effort · ${escapeTelegramHtml(safeDisplayAlias(binding.alias))}</b>\n${escapeTelegramHtml(outcome.text)}`,
            ...(row.length > 0 ? { buttons: [row] } : {}),
          });
          if (sent.ok && pendingTokens.length > 0) {
            pruneExpiredCaches();
            const groupId = randomId('grp');
            const expiresAtMs = now() + CALLBACK_TTL_MS;
            for (const item of pendingTokens) {
              callbacks.set(item.token, {
                kind: 'set-effort',
                groupId,
                profileId: scope.profileId,
                botId: scope.botId,
                ...(binding.pairingId !== undefined ? { pairingId: binding.pairingId } : {}),
                chatId,
                senderId,
                sourceMessageId: sent.messageId,
                grantId: binding.grantId,
                grantGeneration: binding.grantGeneration,
                editorGeneration: binding.editorGeneration,
                bindingId: binding.bindingId,
                controlValue: item.value,
                expiresAtMs,
                consumed: false,
              });
            }
          }
          return {
            requestId,
            operationId,
            stage: sent.ok ? 'delivered' : 'rejected',
            disposition: 'effort-listed',
            bindingId: binding.bindingId,
            grantId: binding.grantId,
          };
        }

        if (binding.activeRun !== undefined) {
          options.recovery.updateLiveBindingMetadata(binding.grantId, {
            pendingNextEffort: argText.toLowerCase(),
          });
          const msg = `Current turn keeps its original effort. Next turn will use ${argText.toLowerCase()}.`;
          await delivery.sendNotice({ chatId, text: msg, html: escapeTelegramHtml(msg) });
          return {
            requestId,
            operationId,
            stage: 'delivered',
            disposition: 'effort-queued-next-turn',
            bindingId: binding.bindingId,
            grantId: binding.grantId,
          };
        }

        const outcome = await dispatchValidated(scope, requestId, {
          kind: 'control',
          bindingId: binding.bindingId,
          action: 'set-effort',
          value: argText.toLowerCase(),
        });
        if (outcome.kind === 'control-result') {
          applyControlOutcomeMetadata(binding.grantId, outcome);
          await delivery.sendNotice({
            chatId,
            text: outcome.text,
            html: `<b>Effort Updated</b>\n${escapeTelegramHtml(outcome.text)}`,
          });
          return {
            requestId,
            operationId,
            stage: 'delivered',
            disposition: 'effort-switched',
            bindingId: binding.bindingId,
            grantId: binding.grantId,
          };
        }
        const errMsg = outcome.kind === 'refused' ? outcome.message : 'Unable to update effort.';
        await delivery.sendNotice({ chatId, text: errMsg, html: escapeTelegramHtml(errMsg) });
        return { requestId, operationId, stage: 'rejected', disposition: 'effort-switch-failed' };
      }

      if (command === '/compact') {
        const binding = getValidLiveBinding(scope);
        if (binding === undefined) {
          const msg = 'No conversation is selected. Use /sessions first.';
          await delivery.sendNotice({ chatId, text: msg, html: formatSimpleHtmlNotice(msg) });
          return { requestId, operationId, stage: 'delivered', disposition: 'compact-no-binding' };
        }
        const compactContextPayload = JSON.stringify({
          ...(binding.goalState ? { goal: binding.goalState } : {}),
          ...(binding.tasks && binding.tasks.length > 0 ? { tasks: binding.tasks } : {}),
        });
        const outcome = await dispatchValidated(scope, requestId, {
          kind: 'control',
          bindingId: binding.bindingId,
          action: 'compact',
          value: compactContextPayload,
        });
        if (outcome.kind !== 'control-result') {
          const errMsg =
            outcome.kind === 'refused'
              ? outcome.message
              : 'Unable to compact conversation context.';
          await delivery.sendNotice({ chatId, text: errMsg, html: escapeTelegramHtml(errMsg) });
          return { requestId, operationId, stage: 'rejected', disposition: 'compact-failed' };
        }
        applyControlOutcomeMetadata(binding.grantId, outcome);
        let resetToken: string | undefined;
        let buttons: readonly (readonly TelegramInlineKeyboardButton[])[] | undefined;
        if (outcome.canCompactResetAcp === true) {
          resetToken = `cr:${randomBytes(16).toString('base64url')}`;
          buttons = [[{ text: 'Continue from compact summary', callback_data: resetToken }]];
        }
        const sent = await delivery.sendNotice({
          chatId,
          text: outcome.text,
          html: `<b>Context Compaction</b>\n${escapeTelegramHtml(outcome.text)}`,
          ...(buttons !== undefined ? { buttons } : {}),
        });
        if (sent.ok && resetToken !== undefined) {
          pruneExpiredCaches();
          callbacks.set(resetToken, {
            kind: 'compact-reset-acp',
            groupId: randomId('grp'),
            profileId: scope.profileId,
            botId: scope.botId,
            ...(binding.pairingId !== undefined ? { pairingId: binding.pairingId } : {}),
            chatId,
            senderId,
            sourceMessageId: sent.messageId,
            grantId: binding.grantId,
            grantGeneration: binding.grantGeneration,
            editorGeneration: binding.editorGeneration,
            bindingId: binding.bindingId,
            expiresAtMs: now() + CALLBACK_TTL_MS,
            consumed: false,
          });
        }
        return {
          requestId,
          operationId,
          stage: sent.ok ? 'delivered' : 'rejected',
          disposition: 'compacted',
          bindingId: binding.bindingId,
          grantId: binding.grantId,
        };
      }

      if (command === '/goal') {
        const binding = getValidLiveBinding(scope);
        if (binding === undefined) {
          const msg = 'No conversation is selected. Use /sessions first.';
          await delivery.sendNotice({ chatId, text: msg, html: formatSimpleHtmlNotice(msg) });
          return { requestId, operationId, stage: 'delivered', disposition: 'goal-no-binding' };
        }
        const sub = (restParts[0] ?? '').toLowerCase();
        const subArg = restParts.slice(1).join(' ').trim();

        if (argText.length === 0 || sub === 'status') {
          const g = binding.goalState;
          if (!g) {
            const msg = 'No active session goal. Use /goal <objective> to set one.';
            await delivery.sendNotice({ chatId, text: msg, html: formatSimpleHtmlNotice(msg) });
            return { requestId, operationId, stage: 'delivered', disposition: 'goal-empty' };
          }
          const safeGoalAlias = safeDisplayAlias(binding.alias);
          const lines = [
            `Goal · ${safeGoalAlias}${g.paused ? ' (Paused)' : ''}`,
            `• Objective: ${g.objective}`,
            ...(g.criteria.length > 0
              ? ['• Criteria:', ...g.criteria.map((c, i) => `  ${i + 1}. ${c}`)]
              : []),
          ];
          await delivery.sendNotice({
            chatId,
            text: lines.join('\n'),
            html: `<b>Goal · ${escapeTelegramHtml(safeGoalAlias)}${g.paused ? ' (Paused)' : ''}</b>\n${escapeTelegramHtml(lines.slice(1).join('\n'))}`,
          });
          return { requestId, operationId, stage: 'delivered', disposition: 'goal-status' };
        }

        if (sub === 'clear' || sub === 'off') {
          options.recovery.updateLiveBindingMetadata(binding.grantId, { goalState: null });
          options.onControlUpdated?.(binding.grantId, { activeGoal: null, goalState: null });
          await dispatchValidated(scope, requestId, {
            kind: 'control',
            bindingId: binding.bindingId,
            action: 'clear-goal',
          }).catch(() => undefined);
          const msg = 'Cleared the active session goal.';
          await delivery.sendNotice({
            chatId,
            text: msg,
            html: `<b>Goal Cleared</b>\n${escapeTelegramHtml(msg)}`,
          });
          return { requestId, operationId, stage: 'delivered', disposition: 'goal-cleared' };
        }

        if (sub === 'pause') {
          if (!binding.goalState) {
            await delivery.sendNotice({ chatId, text: 'No active goal to pause.' });
            return { requestId, operationId, stage: 'delivered', disposition: 'goal-pause-none' };
          }
          const next: LiveGoalState = { ...binding.goalState, paused: true };
          options.recovery.updateLiveBindingMetadata(binding.grantId, { goalState: next });
          const msg = `Paused goal: ${next.objective}. Use /goal resume to continue.`;
          await delivery.sendNotice({ chatId, text: msg, html: formatSimpleHtmlNotice(msg) });
          return { requestId, operationId, stage: 'delivered', disposition: 'goal-paused' };
        }

        if (sub === 'resume') {
          if (!binding.goalState) {
            await delivery.sendNotice({
              chatId,
              text: 'No goal to resume. Set one with /goal <objective>.',
            });
            return { requestId, operationId, stage: 'delivered', disposition: 'goal-resume-none' };
          }
          const next: LiveGoalState = { ...binding.goalState, paused: false };
          options.recovery.updateLiveBindingMetadata(binding.grantId, { goalState: next });
          const msg = `Resumed goal: ${next.objective}`;
          await delivery.sendNotice({
            chatId,
            text: msg,
            html: `<b>Goal Resumed</b>\n${escapeTelegramHtml(msg)}`,
          });
          return { requestId, operationId, stage: 'delivered', disposition: 'goal-resumed' };
        }

        if (sub === 'add' && subArg.length > 0) {
          if (!binding.goalState) {
            await delivery.sendNotice({ chatId, text: 'Set a goal first with /goal <objective>.' });
            return { requestId, operationId, stage: 'rejected', disposition: 'goal-add-no-goal' };
          }
          const next: LiveGoalState = {
            ...binding.goalState,
            criteria: [...binding.goalState.criteria, subArg.slice(0, 200)],
          };
          options.recovery.updateLiveBindingMetadata(binding.grantId, { goalState: next });
          const msg = `Added criterion #${next.criteria.length}: ${subArg.slice(0, 200)}`;
          await delivery.sendNotice({ chatId, text: msg, html: escapeTelegramHtml(msg) });
          return {
            requestId,
            operationId,
            stage: 'delivered',
            disposition: 'goal-criterion-added',
          };
        }

        if (sub === 'remove' && subArg.length > 0) {
          const idx = Number.parseInt(subArg, 10) - 1;
          if (
            !binding.goalState ||
            !Number.isInteger(idx) ||
            idx < 0 ||
            idx >= binding.goalState.criteria.length
          ) {
            await delivery.sendNotice({
              chatId,
              text: 'Invalid criterion number. Use /goal status to see indices.',
            });
            return {
              requestId,
              operationId,
              stage: 'rejected',
              disposition: 'goal-remove-invalid',
            };
          }
          const nextCriteria = binding.goalState.criteria.filter((_, i) => i !== idx);
          const next: LiveGoalState = { ...binding.goalState, criteria: nextCriteria };
          options.recovery.updateLiveBindingMetadata(binding.grantId, { goalState: next });
          const msg = `Removed criterion #${idx + 1}.`;
          await delivery.sendNotice({ chatId, text: msg, html: escapeTelegramHtml(msg) });
          return {
            requestId,
            operationId,
            stage: 'delivered',
            disposition: 'goal-criterion-removed',
          };
        }

        if (isSecretLikeInput(argText, options.secretStore, options.getExtraSecrets?.() ?? [])) {
          const secretText = 'Goal text was blocked because it looks like a secret or credential.';
          await delivery.sendNotice({
            chatId,
            text: secretText,
            html: escapeTelegramHtml(secretText),
          });
          return { requestId, operationId, stage: 'rejected', disposition: 'goal-secret-blocked' };
        }

        const nextGoal: LiveGoalState = {
          objective: argText.slice(0, 500),
          criteria: binding.goalState?.criteria ?? [],
          paused: false,
        };
        options.recovery.updateLiveBindingMetadata(binding.grantId, { goalState: nextGoal });
        options.onControlUpdated?.(binding.grantId, {
          activeGoal: nextGoal.objective,
          goalState: nextGoal,
        });
        await dispatchValidated(scope, randomId('req'), {
          kind: 'control',
          bindingId: binding.bindingId,
          action: 'set-goal',
          value: nextGoal.objective,
        }).catch(() => undefined);
        const msg = `Active goal set: ${nextGoal.objective}\nSend a message or /tasks to track progress, or /goal clear to remove.`;
        await delivery.sendNotice({
          chatId,
          text: msg,
          html: `<b>Goal Active</b>\n${formatSimpleHtmlNotice(msg)}`,
        });
        return {
          requestId,
          operationId,
          stage: 'delivered',
          disposition: 'goal-set',
          bindingId: binding.bindingId,
          grantId: binding.grantId,
        };
      }

      if (command === '/tasks') {
        const binding = getValidLiveBinding(scope);
        if (binding === undefined) {
          const msg = 'No conversation is selected. Use /sessions first.';
          await delivery.sendNotice({ chatId, text: msg, html: formatSimpleHtmlNotice(msg) });
          return { requestId, operationId, stage: 'delivered', disposition: 'tasks-no-binding' };
        }
        const sub = (restParts[0] ?? '').toLowerCase();
        const subArg = restParts.slice(1).join(' ').trim();
        const currentTasks = [...(binding.tasks ?? [])];

        if (sub === 'add' && subArg.length > 0) {
          const nextTasks: LiveTaskItem[] = [
            ...currentTasks,
            { id: `t${currentTasks.length + 1}`, title: subArg.slice(0, 140), status: 'pending' },
          ];
          options.recovery.updateLiveBindingMetadata(binding.grantId, { tasks: nextTasks });
          const msg = `Added task #${nextTasks.length}: ${subArg.slice(0, 140)}`;
          await delivery.sendNotice({ chatId, text: msg, html: escapeTelegramHtml(msg) });
          return { requestId, operationId, stage: 'delivered', disposition: 'task-added' };
        }
        if (sub === 'done' && subArg.length > 0) {
          const idx = Number.parseInt(subArg, 10) - 1;
          if (!Number.isInteger(idx) || idx < 0 || idx >= currentTasks.length) {
            await delivery.sendNotice({
              chatId,
              text: 'Invalid task number. Use /tasks to view indices.',
            });
            return { requestId, operationId, stage: 'rejected', disposition: 'task-done-invalid' };
          }
          const nextTasks = currentTasks.map((t, i) =>
            i === idx ? { ...t, status: 'done' as const } : t,
          );
          options.recovery.updateLiveBindingMetadata(binding.grantId, { tasks: nextTasks });
          const msg = `Marked task #${idx + 1} done: ${currentTasks[idx]!.title}`;
          await delivery.sendNotice({ chatId, text: msg, html: escapeTelegramHtml(msg) });
          return { requestId, operationId, stage: 'delivered', disposition: 'task-done' };
        }
        if (sub === 'clear') {
          options.recovery.updateLiveBindingMetadata(binding.grantId, { tasks: [] });
          await delivery.sendNotice({ chatId, text: 'Cleared task checklist.' });
          return { requestId, operationId, stage: 'delivered', disposition: 'tasks-cleared' };
        }

        if (currentTasks.length === 0) {
          const msg = 'No tasks in this session yet. Use /tasks add <item> or start a coding task.';
          await delivery.sendNotice({ chatId, text: msg, html: formatSimpleHtmlNotice(msg) });
          return { requestId, operationId, stage: 'delivered', disposition: 'tasks-empty' };
        }
        const icon = (s: LiveTaskItem['status']) =>
          s === 'done' ? '✓' : s === 'in_progress' ? '▶' : s === 'blocked' ? '!' : '○';
        const lines = currentTasks.map((t, i) => `${i + 1}. ${icon(t.status)} ${t.title}`);
        const safeTasksAlias = safeDisplayAlias(binding.alias);
        await delivery.sendNotice({
          chatId,
          text: `Tasks · ${safeTasksAlias}\n${lines.join('\n')}`,
          html: `<b>Tasks · ${escapeTelegramHtml(safeTasksAlias)}</b>\n${escapeTelegramHtml(lines.join('\n'))}`,
        });
        return { requestId, operationId, stage: 'delivered', disposition: 'tasks-listed' };
      }

      if (command === '/plan') {
        const binding = getValidLiveBinding(scope);
        if (binding === undefined) {
          const msg = 'No conversation is selected. Use /sessions first.';
          await delivery.sendNotice({ chatId, text: msg, html: formatSimpleHtmlNotice(msg) });
          return { requestId, operationId, stage: 'delivered', disposition: 'plan-no-binding' };
        }
        if (argText.length === 0) {
          const msg =
            'Usage: /plan <request>. Runs a read-only planning turn without modifying files or timeline.';
          await delivery.sendNotice({ chatId, text: msg, html: formatSimpleHtmlNotice(msg) });
          return { requestId, operationId, stage: 'rejected', disposition: 'plan-missing-args' };
        }
        if (isSecretLikeInput(argText, options.secretStore, options.getExtraSecrets?.() ?? [])) {
          await delivery.sendNotice({
            chatId,
            text: 'Message blocked because it looks like a secret or credential.',
          });
          return { requestId, operationId, stage: 'rejected', disposition: 'secret-like-input' };
        }
        const planPrompt = `[PLAN ONLY — inspect and produce a concise step-by-step plan. Do NOT modify files, run mutating commands, or propose timeline edits.]\n\n${argText}`;
        return dispatchBoundPrompt({
          updateId,
          scope,
          binding,
          chatId,
          senderId,
          promptText: planPrompt,
          requestId,
          operationId,
        });
      }

      if (command === '/btw') {
        const binding = getValidLiveBinding(scope);
        if (binding === undefined) {
          const msg = 'No conversation is selected. Use /sessions first.';
          await delivery.sendNotice({ chatId, text: msg, html: formatSimpleHtmlNotice(msg) });
          return { requestId, operationId, stage: 'delivered', disposition: 'btw-no-binding' };
        }
        if (argText.length === 0) {
          const msg =
            'Usage: /btw <question>. Answers from a read-only snapshot without changing history or canceling active work.';
          await delivery.sendNotice({ chatId, text: msg, html: formatSimpleHtmlNotice(msg) });
          return { requestId, operationId, stage: 'rejected', disposition: 'btw-missing-args' };
        }
        if (argText.length > MAX_PROMPT_TEXT_LENGTH) {
          await delivery.sendNotice({
            chatId,
            text: `Question is too long (max ${MAX_PROMPT_TEXT_LENGTH} chars).`,
          });
          return { requestId, operationId, stage: 'rejected', disposition: 'btw-too-long' };
        }
        if (isSecretLikeInput(argText, options.secretStore, options.getExtraSecrets?.() ?? [])) {
          const secretText =
            'Message was blocked because it looks like a secret or credential. Keep keys on desktop.';
          await delivery.sendNotice({
            chatId,
            text: secretText,
            html: `<b>Message Blocked</b>\n${escapeTelegramHtml(secretText)}`,
          });
          return { requestId, operationId, stage: 'rejected', disposition: 'secret-like-input' };
        }
        const btwPrompt = `[BTW side question — answer concisely from the snapshot in plain text. Do not propose timeline edits, do not modify files, and do not use tools.]\n\n${argText}`;
        void delivery.sendTyping?.(chatId);
        // Issue a single-use remote ACP authorization ticket dedicated ONLY to this /btw requestId
        // without touching `inFlightTurns` or canceling any running main turn!
        options.onPromptDispatched?.({
          requestId,
          bindingId: binding.bindingId,
          grantId: binding.grantId,
          promptText: btwPrompt,
          editorGeneration: scope.editorGeneration,
          grantGeneration: scope.grantGeneration,
          ...(scope.pairing?.pairingId !== undefined ? { pairingId: scope.pairing.pairingId } : {}),
        });
        const outcome = await dispatchValidated(scope, requestId, {
          kind: 'control',
          bindingId: binding.bindingId,
          action: 'btw',
          value: btwPrompt,
        });
        if (outcome.kind !== 'control-result') {
          const errMsg =
            outcome.kind === 'refused'
              ? outcome.message
              : 'Unable to answer side question right now.';
          await delivery.sendNotice({ chatId, text: errMsg, html: escapeTelegramHtml(errMsg) });
          return {
            requestId,
            operationId,
            stage: 'rejected',
            disposition: 'btw-failed',
            bindingId: binding.bindingId,
            grantId: binding.grantId,
          };
        }
        options.recovery.updateLiveBindingMetadata(binding.grantId, {
          btwCount: (binding.btwCount ?? 0) + 1,
        });
        const sent = await delivery.sendNotice({
          chatId,
          text: `BTW · ${outcome.text}`,
          html: `<b>BTW</b>\n${escapeTelegramHtml(outcome.text)}`,
        });
        return {
          requestId,
          operationId,
          stage: sent.ok ? 'delivered' : 'rejected',
          disposition: sent.ok ? 'btw-answered' : 'btw-send-failed',
          bindingId: binding.bindingId,
          grantId: binding.grantId,
        };
      }

      if (command === '/queue') {
        const binding = getValidLiveBinding(scope);
        if (binding === undefined) {
          const msg = 'No conversation is selected. Use /sessions first.';
          await delivery.sendNotice({ chatId, text: msg, html: formatSimpleHtmlNotice(msg) });
          return { requestId, operationId, stage: 'delivered', disposition: 'queue-no-binding' };
        }
        const sub = (restParts[0] ?? '').toLowerCase();
        const queue = [...(binding.queue ?? [])];

        if (argText.length === 0 || sub === 'list') {
          if (queue.length === 0) {
            const msg = 'Follow-up queue is empty. Use /queue <message> to queue a follow-up.';
            await delivery.sendNotice({ chatId, text: msg, html: formatSimpleHtmlNotice(msg) });
            return { requestId, operationId, stage: 'delivered', disposition: 'queue-empty' };
          }
          const lines = queue.map((item, i) => `${i + 1}. ${item.slice(0, 140)}`);
          await delivery.sendNotice({
            chatId,
            text: `Queued Follow-ups (${queue.length})\n${lines.join('\n')}`,
            html: `<b>Queued Follow-ups (${queue.length})</b>\n${escapeTelegramHtml(lines.join('\n'))}`,
          });
          return { requestId, operationId, stage: 'delivered', disposition: 'queue-listed' };
        }

        if (sub === 'clear') {
          options.recovery.updateLiveBindingMetadata(binding.grantId, { queue: [] });
          await delivery.sendNotice({
            chatId,
            text: `Cleared ${queue.length} queued follow-up(s).`,
          });
          return { requestId, operationId, stage: 'delivered', disposition: 'queue-cleared' };
        }

        if (sub === 'remove' && restParts.length >= 2) {
          const idx = Number.parseInt(restParts[1]!, 10) - 1;
          if (!Number.isInteger(idx) || idx < 0 || idx >= queue.length) {
            await delivery.sendNotice({
              chatId,
              text: 'Invalid queue index. Use /queue list first.',
            });
            return {
              requestId,
              operationId,
              stage: 'rejected',
              disposition: 'queue-remove-invalid',
            };
          }
          const removed = queue.splice(idx, 1)[0]!;
          options.recovery.updateLiveBindingMetadata(binding.grantId, { queue });
          const msg = `Removed queued item #${idx + 1}: ${removed.slice(0, 80)}`;
          await delivery.sendNotice({ chatId, text: msg, html: escapeTelegramHtml(msg) });
          return { requestId, operationId, stage: 'delivered', disposition: 'queue-removed' };
        }

        if (sub === 'edit' && restParts.length >= 3) {
          const idx = Number.parseInt(restParts[1]!, 10) - 1;
          const nextText = restParts.slice(2).join(' ').trim();
          if (!Number.isInteger(idx) || idx < 0 || idx >= queue.length || nextText.length === 0) {
            await delivery.sendNotice({ chatId, text: 'Usage: /queue edit <n> <new text>' });
            return { requestId, operationId, stage: 'rejected', disposition: 'queue-edit-invalid' };
          }
          if (isSecretLikeInput(nextText, options.secretStore, options.getExtraSecrets?.() ?? [])) {
            await delivery.sendNotice({
              chatId,
              text: 'Blocked: text looks like a secret or credential.',
            });
            return { requestId, operationId, stage: 'rejected', disposition: 'secret-like-input' };
          }
          queue[idx] = nextText;
          options.recovery.updateLiveBindingMetadata(binding.grantId, { queue });
          await delivery.sendNotice({ chatId, text: `Updated queued item #${idx + 1}.` });
          return { requestId, operationId, stage: 'delivered', disposition: 'queue-edited' };
        }

        if (sub === 'move' && restParts.length >= 3) {
          const fromIdx = Number.parseInt(restParts[1]!, 10) - 1;
          const toIdx = Number.parseInt(restParts[2]!, 10) - 1;
          if (
            !Number.isInteger(fromIdx) ||
            !Number.isInteger(toIdx) ||
            fromIdx < 0 ||
            fromIdx >= queue.length ||
            toIdx < 0 ||
            toIdx >= queue.length
          ) {
            await delivery.sendNotice({ chatId, text: 'Usage: /queue move <from> <to>' });
            return { requestId, operationId, stage: 'rejected', disposition: 'queue-move-invalid' };
          }
          const [moved] = queue.splice(fromIdx, 1);
          queue.splice(toIdx, 0, moved!);
          options.recovery.updateLiveBindingMetadata(binding.grantId, { queue });
          await delivery.sendNotice({
            chatId,
            text: `Moved queued item #${fromIdx + 1} to #${toIdx + 1}.`,
          });
          return { requestId, operationId, stage: 'delivered', disposition: 'queue-moved' };
        }

        if (isSecretLikeInput(argText, options.secretStore, options.getExtraSecrets?.() ?? [])) {
          await delivery.sendNotice({
            chatId,
            text: 'Blocked: text looks like a secret or credential.',
          });
          return { requestId, operationId, stage: 'rejected', disposition: 'secret-like-input' };
        }
        queue.push(argText.slice(0, MAX_PROMPT_TEXT_LENGTH));
        options.recovery.updateLiveBindingMetadata(binding.grantId, { queue });
        const msg =
          binding.activeRun !== undefined
            ? `Queued follow-up #${queue.length}. It will run automatically after the active turn finishes.`
            : `Queued follow-up #${queue.length}.`;
        await delivery.sendNotice({ chatId, text: msg, html: escapeTelegramHtml(msg) });
        if (binding.activeRun === undefined) {
          void applyPendingSettingsAndDrainQueue({ chatId, senderId, updateId });
        }
        return { requestId, operationId, stage: 'delivered', disposition: 'queue-added' };
      }

      if (command === '/steer') {
        const binding = getValidLiveBinding(scope);
        if (binding === undefined) {
          const msg = 'No conversation is selected. Use /sessions first.';
          await delivery.sendNotice({ chatId, text: msg, html: formatSimpleHtmlNotice(msg) });
          return { requestId, operationId, stage: 'delivered', disposition: 'steer-no-binding' };
        }
        if (argText.length === 0) {
          const msg =
            'Usage: /steer <instruction>. Delivers steering at the next safe step (or queues it if single-turn).';
          await delivery.sendNotice({ chatId, text: msg, html: formatSimpleHtmlNotice(msg) });
          return { requestId, operationId, stage: 'rejected', disposition: 'steer-missing-args' };
        }
        if (isSecretLikeInput(argText, options.secretStore, options.getExtraSecrets?.() ?? [])) {
          await delivery.sendNotice({
            chatId,
            text: 'Blocked: text looks like a secret or credential.',
          });
          return { requestId, operationId, stage: 'rejected', disposition: 'secret-like-input' };
        }
        const deliveredLive = options.codingHost?.pushSteer(binding.bindingId, argText) === true;
        if (deliveredLive) {
          const msg = `Steering queued for the next safe step: ${argText.slice(0, 140)}`;
          await delivery.sendNotice({
            chatId,
            text: msg,
            html: `<b>Steer Delivered</b>\n${escapeTelegramHtml(msg)}`,
          });
          return { requestId, operationId, stage: 'delivered', disposition: 'steer-live' };
        }
        // Adapter cannot steer mid-generation: visibly queue at the front of the follow-up queue!
        const nextQueue = [`[Steer] ${argText}`, ...(binding.queue ?? [])];
        options.recovery.updateLiveBindingMetadata(binding.grantId, { queue: nextQueue });
        const msg =
          binding.activeRun !== undefined
            ? `This turn cannot be steered mid-generation; queued your steering at position #1 for immediately after it finishes.`
            : `No active turn; running your steering instruction now.`;
        await delivery.sendNotice({
          chatId,
          text: msg,
          html: `<b>Steer Queued</b>\n${escapeTelegramHtml(msg)}`,
        });
        if (binding.activeRun === undefined) {
          void applyPendingSettingsAndDrainQueue({ chatId, senderId, updateId });
        }
        return { requestId, operationId, stage: 'delivered', disposition: 'steer-queued' };
      }

      if (command === '/diff') {
        const binding = getValidLiveBinding(scope);
        if (binding === undefined) {
          const msg = 'No conversation is selected. Use /sessions first.';
          await delivery.sendNotice({ chatId, text: msg, html: formatSimpleHtmlNotice(msg) });
          return { requestId, operationId, stage: 'delivered', disposition: 'diff-no-binding' };
        }
        if (options.codingHost === undefined) {
          const msg =
            'No workspace folder is attached to this session. Select a source folder in JoyCode on desktop.';
          await delivery.sendNotice({ chatId, text: msg, html: escapeTelegramHtml(msg) });
          return { requestId, operationId, stage: 'delivered', disposition: 'diff-no-workspace' };
        }
        const diffRes = await options.codingHost.getDiff(
          binding.grantId,
          argText.length > 0 ? argText : undefined,
        );
        if (!diffRes.ok) {
          await delivery.sendNotice({
            chatId,
            text: diffRes.diff,
            html: escapeTelegramHtml(diffRes.diff),
          });
          return { requestId, operationId, stage: 'delivered', disposition: 'diff-unavailable' };
        }
        const body =
          diffRes.diff.trim().length > 0
            ? diffRes.diff
            : 'No uncommitted changes in the authorized workspace.';
        const pages = paginateTelegramText(body);
        await sendPagedOutput({
          chatId,
          senderId,
          scope,
          bindingId: binding.bindingId,
          grantId: binding.grantId,
          title: `Diff · ${safeDisplayAlias(binding.alias)}`,
          pages,
          pageIndex: 0,
          codeBlock: diffRes.diff.trim().length > 0,
        });
        return { requestId, operationId, stage: 'delivered', disposition: 'diff-shown' };
      }

      if (command === '/jobs') {
        const binding = getValidLiveBinding(scope);
        if (binding === undefined) {
          const msg = 'No conversation is selected. Use /sessions first.';
          await delivery.sendNotice({ chatId, text: msg, html: formatSimpleHtmlNotice(msg) });
          return { requestId, operationId, stage: 'delivered', disposition: 'jobs-no-binding' };
        }
        const jobs = options.codingHost?.listJobs(binding.grantId) ?? [];
        if (jobs.length === 0) {
          await delivery.sendNotice({
            chatId,
            text: 'No coding jobs have run in this session yet.',
          });
          return { requestId, operationId, stage: 'delivered', disposition: 'jobs-empty' };
        }
        const target = argText.length > 0 ? jobs.find((j) => j.jobId === argText) : undefined;
        const list = target ? [target] : jobs.slice(-8);
        const lines = list.map((j) => {
          const sec = (j.durationMs / 1000).toFixed(1);
          const tail = target && j.outputTail ? `\n${j.outputTail.slice(-1500)}` : '';
          return `• ${j.jobId} [${j.status}] exit=${j.exitCode ?? '-'} (${sec}s) — ${j.commandDisplay}${tail}`;
        });
        const stopRow: TelegramInlineKeyboardButton[] = [];
        const stopTokens: Array<{ token: string; jobId: string }> = [];
        for (const j of list) {
          if (j.status === 'running') {
            const token = `js:${randomBytes(16).toString('base64url')}`;
            stopTokens.push({ token, jobId: j.jobId });
            stopRow.push({ text: `Stop ${j.jobId}`, callback_data: token });
          }
        }
        const safeJobsAlias = safeDisplayAlias(binding.alias);
        const sent = await delivery.sendNotice({
          chatId,
          text: `Jobs · ${safeJobsAlias}\n${lines.join('\n')}`,
          html: `<b>Jobs · ${escapeTelegramHtml(safeJobsAlias)}</b>\n${escapeTelegramHtml(lines.join('\n'))}`,
          ...(stopRow.length > 0 ? { buttons: [stopRow] } : {}),
        });
        if (sent.ok && stopTokens.length > 0) {
          pruneExpiredCaches();
          const groupId = randomId('grp');
          const expiresAtMs = now() + CALLBACK_TTL_MS;
          for (const st of stopTokens) {
            callbacks.set(st.token, {
              kind: 'stop-job',
              groupId,
              profileId: scope.profileId,
              botId: scope.botId,
              ...(binding.pairingId !== undefined ? { pairingId: binding.pairingId } : {}),
              chatId,
              senderId,
              sourceMessageId: sent.messageId,
              grantId: binding.grantId,
              grantGeneration: binding.grantGeneration,
              editorGeneration: binding.editorGeneration,
              bindingId: binding.bindingId,
              controlValue: st.jobId,
              expiresAtMs,
              consumed: false,
            });
          }
        }
        return { requestId, operationId, stage: 'delivered', disposition: 'jobs-listed' };
      }

      if (command === '/context' || command === '/usage') {
        const binding = getValidLiveBinding(scope);
        if (binding === undefined) {
          const msg = 'No conversation is selected. Use /sessions first.';
          await delivery.sendNotice({ chatId, text: msg, html: formatSimpleHtmlNotice(msg) });
          return {
            requestId,
            operationId,
            stage: 'delivered',
            disposition: `${command.slice(1)}-no-binding`,
          };
        }
        const action = command === '/context' ? 'context' : 'usage';
        const outcome = await dispatchValidated(scope, requestId, {
          kind: 'control',
          bindingId: binding.bindingId,
          action,
        });
        const ws = options.codingHost?.getWorkspaceSummary(binding.grantId);
        const extraLines =
          command === '/context'
            ? [
                ...(ws ? [`• Workspace: ${ws.displayName}`] : []),
                ...(binding.goalState ? [`• Goal: ${binding.goalState.objective}`] : []),
                ...((binding.tasks?.length ?? 0) > 0 ? [`• Tasks: ${binding.tasks!.length}`] : []),
                ...((binding.queue?.length ?? 0) > 0
                  ? [`• Queued follow-ups: ${binding.queue!.length}`]
                  : []),
              ]
            : [
                `• Telegram turns: ${binding.turnCount ?? 0}`,
                `• /btw side questions: ${binding.btwCount ?? 0}`,
              ];
        const baseText =
          outcome.kind === 'control-result'
            ? outcome.text
            : outcome.kind === 'refused'
              ? outcome.message
              : 'Unavailable.';
        const full = [baseText, ...extraLines].join('\n');
        const heading = command === '/context' ? 'Context' : 'Usage';
        const safeHeadingAlias = safeDisplayAlias(binding.alias);
        await delivery.sendNotice({
          chatId,
          text: `${heading} · ${safeHeadingAlias}\n${full}`,
          html: `<b>${heading} · ${escapeTelegramHtml(safeHeadingAlias)}</b>\n${escapeTelegramHtml(full)}`,
        });
        return { requestId, operationId, stage: 'delivered', disposition: `${action}-shown` };
      }

      if (command === '/history') {
        const binding = getValidLiveBinding(scope);
        if (binding === undefined) {
          const msg = 'No conversation is selected. Use /sessions first.';
          await delivery.sendNotice({ chatId, text: msg, html: formatSimpleHtmlNotice(msg) });
          return { requestId, operationId, stage: 'delivered', disposition: 'history-no-binding' };
        }
        const outcome = await dispatchValidated(scope, requestId, {
          kind: 'control',
          bindingId: binding.bindingId,
          action: 'history',
          ...(argText.length > 0 ? { value: argText } : {}),
        });
        if (outcome.kind !== 'control-result') {
          const errMsg = outcome.kind === 'refused' ? outcome.message : 'Unable to load history.';
          await delivery.sendNotice({ chatId, text: errMsg, html: escapeTelegramHtml(errMsg) });
          return { requestId, operationId, stage: 'rejected', disposition: 'history-failed' };
        }
        const pages = paginateTelegramText(outcome.text);
        await sendPagedOutput({
          chatId,
          senderId,
          scope,
          bindingId: binding.bindingId,
          grantId: binding.grantId,
          title: `History · ${safeDisplayAlias(binding.alias)}`,
          pages,
          pageIndex: 0,
        });
        return { requestId, operationId, stage: 'delivered', disposition: 'history-shown' };
      }

      if (command === '/title') {
        const binding = getValidLiveBinding(scope);
        if (binding === undefined) {
          const msg = 'No conversation is selected. Use /sessions first.';
          await delivery.sendNotice({ chatId, text: msg, html: formatSimpleHtmlNotice(msg) });
          return { requestId, operationId, stage: 'delivered', disposition: 'title-no-binding' };
        }
        if (argText.length === 0) {
          await delivery.sendNotice({ chatId, text: 'Usage: /title <new title>' });
          return { requestId, operationId, stage: 'rejected', disposition: 'title-missing-args' };
        }
        const requestedTitle = argText.slice(0, 64);
        const outcome = await dispatchValidated(scope, requestId, {
          kind: 'control',
          bindingId: binding.bindingId,
          action: 'rename',
          value: requestedTitle,
        });
        if (outcome.kind === 'control-result') {
          const persisted = applyControlOutcomeMetadata(binding.grantId, outcome);
          if (!persisted) {
            // Never overwrite desktop with the Telegram grant alias; only restore the actual prior
            // desktop title via CAS rollback when the failed rename is still current and carries a
            // valid staged rollback token.
            const rollbackToken =
              typeof outcome.renameRollbackToken === 'string' &&
              outcome.renameRollbackToken.length > 0 &&
              outcome.renameRollbackToken.length <= 128
                ? outcome.renameRollbackToken
                : undefined;
            if (rollbackToken === undefined) {
              const unavailableMsg =
                'Unable to persist the renamed title on the shared session grant. The prior desktop title was unavailable, so desktop was not automatically reverted; check the title on desktop.';
              await delivery.sendNotice({
                chatId,
                text: unavailableMsg,
                html: escapeTelegramHtml(unavailableMsg),
              });
              return {
                requestId,
                operationId,
                stage: 'rejected',
                disposition: 'title-persist-failed-rollback-unavailable',
              };
            }
            let rollbackOutcome: ChannelOutcome | undefined;
            try {
              rollbackOutcome = await dispatchValidated(scope, randomId('req'), {
                kind: 'control',
                bindingId: binding.bindingId,
                action: 'rename-rollback',
                ...(outcome.previousDesktopTitle !== undefined
                  ? { previousValue: outcome.previousDesktopTitle }
                  : {}),
                expectedValue: outcome.updatedAlias ?? requestedTitle,
                rollbackToken,
              });
            } catch {
              rollbackOutcome = undefined;
            }
            if (
              rollbackOutcome?.kind === 'control-result' &&
              rollbackOutcome.rollbackStatus === 'skipped-newer-rename'
            ) {
              const keptMsg =
                'Unable to persist the renamed title on the shared session grant. Kept the newer desktop conversation title instead of overwriting it.';
              await delivery.sendNotice({
                chatId,
                text: keptMsg,
                html: escapeTelegramHtml(keptMsg),
              });
              return {
                requestId,
                operationId,
                stage: 'rejected',
                disposition: 'title-persist-failed-newer-desktop-title-kept',
              };
            }
            if (
              rollbackOutcome?.kind === 'control-result' &&
              rollbackOutcome.rollbackStatus === 'reverted'
            ) {
              const revertedMsg =
                'Unable to persist the renamed title on the shared session grant. Reverted the desktop conversation title.';
              await delivery.sendNotice({
                chatId,
                text: revertedMsg,
                html: escapeTelegramHtml(revertedMsg),
              });
              return {
                requestId,
                operationId,
                stage: 'rejected',
                disposition: 'title-persist-failed',
              };
            }
            const rollbackFailMsg =
              'Unable to persist the renamed title on the shared session grant, and reverting the desktop conversation title failed. Check the conversation title on desktop.';
            await delivery.sendNotice({
              chatId,
              text: rollbackFailMsg,
              html: escapeTelegramHtml(rollbackFailMsg),
            });
            return {
              requestId,
              operationId,
              stage: 'rejected',
              disposition: 'title-persist-and-rollback-failed',
            };
          }
          await delivery.sendNotice({
            chatId,
            text: outcome.text,
            html: `<b>Renamed</b>\n${escapeTelegramHtml(outcome.text)}`,
          });
          return { requestId, operationId, stage: 'delivered', disposition: 'session-renamed' };
        }
        const errMsg = outcome.kind === 'refused' ? outcome.message : 'Unable to rename session.';
        await delivery.sendNotice({ chatId, text: errMsg, html: escapeTelegramHtml(errMsg) });
        return { requestId, operationId, stage: 'rejected', disposition: 'title-failed' };
      }

      if (command === '/branch') {
        const binding = getValidLiveBinding(scope);
        if (binding === undefined) {
          const msg = 'No conversation is selected. Use /sessions first.';
          await delivery.sendNotice({ chatId, text: msg, html: formatSimpleHtmlNotice(msg) });
          return { requestId, operationId, stage: 'delivered', disposition: 'branch-no-binding' };
        }
        const outcome = await dispatchValidated(scope, requestId, {
          kind: 'control',
          bindingId: binding.bindingId,
          action: 'branch',
          ...(argText.length > 0 ? { value: argText.slice(0, 64) } : {}),
        });
        const msg =
          outcome.kind === 'control-result'
            ? outcome.text
            : outcome.kind === 'refused'
              ? outcome.message
              : 'Unable to branch session.';
        await delivery.sendNotice({ chatId, text: msg, html: escapeTelegramHtml(msg) });
        return {
          requestId,
          operationId,
          stage: outcome.kind === 'control-result' ? 'delivered' : 'rejected',
          disposition: outcome.kind === 'control-result' ? 'session-branched' : 'branch-failed',
        };
      }

      if (command === '/retry') {
        const binding = getValidLiveBinding(scope);
        if (binding === undefined) {
          const msg = 'No conversation is selected. Use /sessions first.';
          await delivery.sendNotice({ chatId, text: msg, html: formatSimpleHtmlNotice(msg) });
          return { requestId, operationId, stage: 'delivered', disposition: 'retry-no-binding' };
        }
        if (binding.activeRun !== undefined) {
          await delivery.sendNotice({
            chatId,
            text: 'A turn is already running. Use /stop first if you want to cancel it.',
          });
          return { requestId, operationId, stage: 'rejected', disposition: 'retry-busy' };
        }
        if (binding.lastRunFailed !== true || !binding.lastUserPrompt) {
          const msg =
            'No failed or interrupted turn to retry. Committed work is never repeated automatically.';
          await delivery.sendNotice({ chatId, text: msg, html: escapeTelegramHtml(msg) });
          return { requestId, operationId, stage: 'rejected', disposition: 'retry-not-failed' };
        }
        return dispatchBoundPrompt({
          updateId,
          scope,
          binding,
          chatId,
          senderId,
          promptText: binding.lastUserPrompt,
          requestId,
          operationId,
        });
      }

      if (command === '/undo') {
        const binding = getValidLiveBinding(scope);
        if (binding === undefined) {
          const msg = 'No conversation is selected. Use /sessions first.';
          await delivery.sendNotice({ chatId, text: msg, html: formatSimpleHtmlNotice(msg) });
          return { requestId, operationId, stage: 'delivered', disposition: 'undo-no-binding' };
        }
        // Check workspace code checkpoint first, then desktop timeline receipt!
        const codePreview = options.codingHost?.previewCodeUndo(binding.grantId);
        if (codePreview !== undefined) {
          const fileLines = codePreview.files.map(
            (f) =>
              `• ${f.relativePath} (${f.action}${f.conflict ? ` — CONFLICT: ${f.conflictReason}` : ''})`,
          );
          const diffSnippet = codePreview.diffPreview.slice(0, 1_800);
          const plain = [
            `Undo Preview · Code Checkpoint ${codePreview.checkpointId}`,
            codePreview.summary,
            ...fileLines,
            ...(diffSnippet ? ['', diffSnippet] : []),
            '',
            codePreview.hasConflicts
              ? 'Conflict detected: files changed externally after this checkpoint. Restore is blocked to preserve unrelated work.'
              : 'Tap Confirm Undo to selectively restore only these files.',
          ].join('\n');
          const html = [
            `<b>Undo Preview · Checkpoint ${escapeTelegramHtml(codePreview.checkpointId)}</b>`,
            escapeTelegramHtml(codePreview.summary),
            ...fileLines.map((l) => escapeTelegramHtml(l)),
            ...(diffSnippet ? ['', `<pre>${escapeTelegramHtml(diffSnippet)}</pre>`] : []),
            '',
            codePreview.hasConflicts
              ? '<i>Conflict detected: files changed externally after this checkpoint. Restore is blocked to preserve unrelated work.</i>'
              : '<i>Tap Confirm Undo to selectively restore only these files.</i>',
          ].join('\n');
          if (codePreview.hasConflicts) {
            await delivery.sendNotice({ chatId, text: plain, html });
            return {
              requestId,
              operationId,
              stage: 'delivered',
              disposition: 'undo-preview-conflict',
            };
          }
          const confirmTok = `ua:${randomBytes(16).toString('base64url')}`;
          const cancelTok = `uc:${randomBytes(16).toString('base64url')}`;
          const sent = await delivery.sendNotice({
            chatId,
            text: plain,
            html,
            buttons: [
              [
                { text: 'Confirm Undo', callback_data: confirmTok },
                { text: 'Cancel', callback_data: cancelTok },
              ],
            ],
          });
          if (sent.ok) {
            pruneExpiredCaches();
            const groupId = randomId('grp');
            const common = {
              groupId,
              profileId: scope.profileId,
              botId: scope.botId,
              ...(binding.pairingId !== undefined ? { pairingId: binding.pairingId } : {}),
              chatId,
              senderId,
              sourceMessageId: sent.messageId,
              grantId: binding.grantId,
              grantGeneration: binding.grantGeneration,
              editorGeneration: binding.editorGeneration,
              bindingId: binding.bindingId,
              undoKind: 'checkpoint' as const,
              undoId: codePreview.checkpointId,
              expiresAtMs: now() + CALLBACK_TTL_MS,
              consumed: false,
            };
            callbacks.set(confirmTok, { ...common, kind: 'confirm-undo' });
            callbacks.set(cancelTok, { ...common, kind: 'cancel-undo' });
          }
          return {
            requestId,
            operationId,
            stage: 'delivered',
            disposition: 'undo-preview-checkpoint',
          };
        }

        const timelinePreview = await dispatchValidated(scope, requestId, {
          kind: 'control',
          bindingId: binding.bindingId,
          action: 'undo-preview',
        });
        if (timelinePreview.kind !== 'control-result') {
          const msg =
            timelinePreview.kind === 'refused'
              ? timelinePreview.message
              : 'Nothing available to undo in this session.';
          await delivery.sendNotice({ chatId, text: msg, html: escapeTelegramHtml(msg) });
          return { requestId, operationId, stage: 'delivered', disposition: 'undo-none' };
        }
        if (timelinePreview.undoAvailable !== true) {
          await delivery.sendNotice({
            chatId,
            text: timelinePreview.text,
            html: escapeTelegramHtml(timelinePreview.text),
          });
          return { requestId, operationId, stage: 'delivered', disposition: 'undo-none' };
        }
        const confirmTok = `ua:${randomBytes(16).toString('base64url')}`;
        const cancelTok = `uc:${randomBytes(16).toString('base64url')}`;
        const sent = await delivery.sendNotice({
          chatId,
          text: timelinePreview.text,
          html: `<b>Undo Preview · Timeline</b>\n${escapeTelegramHtml(timelinePreview.text)}`,
          buttons: [
            [
              { text: 'Confirm Undo', callback_data: confirmTok },
              { text: 'Cancel', callback_data: cancelTok },
            ],
          ],
        });
        if (sent.ok) {
          pruneExpiredCaches();
          // Supersede any earlier pending timeline undo confirmation buttons for this binding.
          for (const [tok, cb] of callbacks) {
            if (
              cb.bindingId === binding.bindingId &&
              (cb.kind === 'confirm-undo' || cb.kind === 'cancel-undo')
            ) {
              callbacks.delete(tok);
            }
          }
          const groupId = randomId('grp');
          const common = {
            groupId,
            profileId: scope.profileId,
            botId: scope.botId,
            ...(binding.pairingId !== undefined ? { pairingId: binding.pairingId } : {}),
            chatId,
            senderId,
            sourceMessageId: sent.messageId,
            grantId: binding.grantId,
            grantGeneration: binding.grantGeneration,
            editorGeneration: binding.editorGeneration,
            bindingId: binding.bindingId,
            undoKind: 'timeline' as const,
            ...(timelinePreview.undoToken !== undefined
              ? { undoId: timelinePreview.undoToken }
              : {}),
            expiresAtMs: now() + CALLBACK_TTL_MS,
            consumed: false,
          };
          callbacks.set(confirmTok, { ...common, kind: 'confirm-undo' });
          callbacks.set(cancelTok, { ...common, kind: 'cancel-undo' });
        }
        return { requestId, operationId, stage: 'delivered', disposition: 'undo-preview-timeline' };
      }

      if (command === '/export') {
        const rawPreset = restParts.length === 0 ? 'encode' : restParts[0]!.toLowerCase();
        if (
          restParts.length > 1 ||
          (rawPreset !== 'encode' && rawPreset !== 'draft' && rawPreset !== 'master')
        ) {
          const usageText = 'Usage: /export [encode|draft|master]';
          await delivery.sendNotice({
            chatId,
            text: usageText,
            html: formatSimpleHtmlNotice(usageText),
          });
          return {
            requestId,
            operationId,
            stage: 'rejected',
            disposition: 'export-invalid-args',
          };
        }
        const preset: TelegramExportPreset = rawPreset;
        const binding = getValidLiveBinding(scope);
        if (binding === undefined) {
          const msg =
            'No conversation is selected. Use /sessions to choose a shared conversation first.';
          await delivery.sendNotice({ chatId, text: msg, html: formatSimpleHtmlNotice(msg) });
          return {
            requestId,
            operationId,
            stage: 'delivered',
            disposition: 'export-no-binding',
          };
        }
        if (options.onExportCommand === undefined) {
          const msg =
            'Remote export is not available for this desktop session. Export from JOY Media on desktop.';
          await delivery.sendNotice({ chatId, text: msg, html: escapeTelegramHtml(msg) });
          return {
            requestId,
            operationId,
            stage: 'delivered',
            disposition: 'export-runner-unavailable',
            bindingId: binding.bindingId,
            grantId: binding.grantId,
          };
        }
        void delivery.sendTyping?.(chatId);
        const exportOutcome = await options.onExportCommand({
          bindingId: binding.bindingId,
          grantId: binding.grantId,
          preset,
          chatId,
        });
        if (exportOutcome.message && exportOutcome.message.trim().length > 0) {
          await delivery.sendNotice({
            chatId,
            text: exportOutcome.message,
            html: formatSimpleHtmlNotice(exportOutcome.message),
          });
        }
        return {
          requestId,
          operationId,
          stage: exportOutcome.ok ? 'delivered' : 'rejected',
          disposition:
            exportOutcome.disposition ??
            (exportOutcome.ok
              ? exportOutcome.delivered
                ? 'export-delivered'
                : 'export-completed'
              : 'export-failed'),
          bindingId: binding.bindingId,
          grantId: binding.grantId,
        };
      }

      // Unknown slash command: NEVER fall through to the prompt composer!
      const unknownText = 'Unknown command. Send /help to see all available JoyCode commands.';
      await delivery.sendNotice({
        chatId,
        text: unknownText,
        html: formatSimpleHtmlNotice(unknownText),
      });
      return { requestId, operationId, stage: 'rejected', disposition: 'unknown-command' };
    }

    // Ordinary plain text prompt
    const freshness = options.recovery.evaluatePromptFreshness({
      updateId,
      messageDateSec: message.date,
      ...(message.reply_to_message !== undefined
        ? { replyToMessageId: message.reply_to_message.message_id }
        : {}),
    });
    if (!freshness.allowed) {
      await delivery.sendNotice({
        chatId,
        text: freshness.message,
        html: formatSimpleHtmlNotice(freshness.message),
      });
      return {
        requestId,
        operationId,
        stage: freshness.code === 'OFFLINE_BACKLOG_EXPIRED' ? 'expired' : 'rejected',
        disposition: freshness.code,
      };
    }

    const binding = options.recovery.getLiveBinding()!;
    if (
      !samePairingId(scope.pairing?.pairingId, binding.pairingId) ||
      binding.editorGeneration !== scope.editorGeneration ||
      binding.grantGeneration !== scope.grantGeneration
    ) {
      options.recovery.clearBinding();
      const staleText =
        'Session selection expired because desktop state changed. Use /sessions to select again.';
      await delivery.sendNotice({
        chatId,
        text: staleText,
        html: formatSimpleHtmlNotice(staleText),
      });
      return { requestId, operationId, stage: 'rejected', disposition: 'stale-binding-generation' };
    }

    if (rawText.length > MAX_PROMPT_TEXT_LENGTH) {
      const tooLongText = `Message is too long (maximum ${MAX_PROMPT_TEXT_LENGTH} characters).`;
      await delivery.sendNotice({
        chatId,
        text: tooLongText,
        html: escapeTelegramHtml(tooLongText),
      });
      return {
        requestId,
        operationId,
        stage: 'rejected',
        disposition: 'prompt-too-long',
        bindingId: binding.bindingId,
        grantId: binding.grantId,
      };
    }

    // Screen secret-like input BEFORE saving or dispatching!
    if (isSecretLikeInput(rawText, options.secretStore, options.getExtraSecrets?.() ?? [])) {
      const secretText =
        'Message was blocked because it looks like a secret or credential. Keep keys on desktop.';
      await delivery.sendNotice({
        chatId,
        text: secretText,
        html: `<b>Message Blocked</b>\n${escapeTelegramHtml(secretText)}`,
      });
      return {
        requestId,
        operationId,
        stage: 'rejected',
        disposition: 'secret-like-input',
        bindingId: binding.bindingId,
        grantId: binding.grantId,
      };
    }

    return dispatchBoundPrompt({
      updateId,
      scope,
      binding,
      chatId,
      senderId,
      promptText: rawText,
      requestId,
      operationId,
    });
  }

  async function deliverCompletedPromptOutcome(input: {
    readonly updateId: number;
    readonly sourceUpdateId?: number;
    readonly requestId: string;
    readonly operationId: string;
    readonly pairingId?: string;
    readonly chatId: string;
    readonly senderId: string;
    readonly bindingId: string;
    readonly grantId: string;
    readonly grantGeneration: number;
    readonly editorGeneration: number;
    readonly messageId: string;
    readonly text: string;
    readonly savedOutcomeKind?: 'answer' | 'committed-edit';
    readonly commitReceiptId?: string;
  }): Promise<PollerUpdateDisposition> {
    options.recovery.setActiveRun(undefined);
    const scope = options.getScope();
    const outcomeKind = input.savedOutcomeKind ?? 'answer';

    // Prepare an authorized "Show saved reply" fallback button in case delivery is uncertain.
    const savedReplyId = randomId('sr');
    const retrieveCallbackToken = `r:${randomBytes(18).toString('base64url')}`;

    const isStillAuthorized = (): boolean => {
      const latest = options.getScope();
      const currentBinding = options.recovery.getLiveBinding();
      return (
        latest.isPaused !== true &&
        isPairedSender(latest, input.chatId, input.senderId) &&
        samePairingId(latest.pairing?.pairingId, input.pairingId) &&
        latest.grantGeneration === input.grantGeneration &&
        latest.editorGeneration === input.editorGeneration &&
        currentBinding?.bindingId === input.bindingId &&
        currentBinding?.grantId === input.grantId
      );
    };

    options.onJournalProgress?.(input.updateId, {
      stage: 'reply-saved',
      assistantMessageId: input.messageId,
      savedOutcomeKind: outcomeKind,
      ...(input.commitReceiptId !== undefined ? { commitReceiptId: input.commitReceiptId } : {}),
      reconciliationState: 'pending-delivery',
      bindingId: input.bindingId,
      grantId: input.grantId,
    });

    const verifiedExports = options.getVerifiedExports?.(input.bindingId);
    const delivered = await delivery.deliverReply({
      chatId: input.chatId,
      text: input.text,
      isStillAuthorized,
      ...(verifiedExports !== undefined && verifiedExports.length > 0 ? { verifiedExports } : {}),
      onPartAck: (acked, total) => {
        options.onJournalProgress?.(input.updateId, {
          stage: 'reply-saved',
          assistantMessageId: input.messageId,
          savedOutcomeKind: outcomeKind,
          ...(input.commitReceiptId !== undefined
            ? { commitReceiptId: input.commitReceiptId }
            : {}),
          reconciliationState: acked >= total && total > 0 ? 'delivered' : 'delivery-uncertain',
          acknowledgedParts: acked,
          totalParts: total,
        });
      },
      savedReplyButton: {
        text: 'Show saved reply',
        callbackData: retrieveCallbackToken,
      },
    });

    if (delivered.status === 'delivery-uncertain') {
      pruneExpiredCaches();
      if (savedReplies.size >= MAX_SAVED_REPLIES) {
        const oldestKey = savedReplies.keys().next().value;
        if (oldestKey !== undefined) savedReplies.delete(oldestKey);
      }
      savedReplies.set(savedReplyId, {
        savedReplyId,
        profileId: scope.profileId,
        botId: scope.botId,
        ...(input.pairingId !== undefined ? { pairingId: input.pairingId } : {}),
        chatId: input.chatId,
        senderId: input.senderId,
        bindingId: input.bindingId,
        grantId: input.grantId,
        grantGeneration: input.grantGeneration,
        sourceUpdateId: input.updateId,
        messageId: input.messageId,
        screenedText: delivered.screenedText || FALLBACK_DESKTOP_REPLY,
        expiresAtMs: now() + SAVED_REPLY_TTL_MS,
      });
      if (delivered.noticeMessageId !== undefined) {
        callbacks.set(retrieveCallbackToken, {
          kind: 'show-saved-reply',
          groupId: randomId('grp'),
          profileId: scope.profileId,
          botId: scope.botId,
          ...(input.pairingId !== undefined ? { pairingId: input.pairingId } : {}),
          chatId: input.chatId,
          senderId: input.senderId,
          sourceMessageId: delivered.noticeMessageId,
          grantId: input.grantId,
          grantGeneration: input.grantGeneration,
          editorGeneration: input.editorGeneration,
          savedReplyId,
          expiresAtMs: now() + SAVED_REPLY_TTL_MS,
          consumed: false,
        });
      }
    }

    const finalStage =
      delivered.status === 'delivered'
        ? 'delivered'
        : delivered.status === 'delivery-uncertain'
          ? 'delivery-uncertain'
          : 'interrupted';

    const finalDisposition: PollerUpdateDisposition = {
      requestId: input.requestId,
      operationId: input.operationId,
      stage: finalStage,
      disposition: delivered.status,
      savedOutcomeKind: outcomeKind,
      ...(input.commitReceiptId !== undefined ? { commitReceiptId: input.commitReceiptId } : {}),
      reconciliationState:
        delivered.status === 'delivered'
          ? 'delivered'
          : delivered.status === 'delivery-uncertain'
            ? 'delivery-uncertain'
            : outcomeKind === 'committed-edit'
              ? 'committed-edit'
              : 'saved-answer',
      assistantMessageId: input.messageId,
      bindingId: input.bindingId,
      grantId: input.grantId,
      acknowledgedParts: delivered.acknowledgedParts,
      totalParts: delivered.totalParts,
      savedReplyHash: delivered.replyHash,
    };
    options.onJournalProgress?.(input.updateId, finalDisposition);
    if (input.sourceUpdateId !== undefined && input.sourceUpdateId !== input.updateId) {
      options.onJournalProgress?.(input.sourceUpdateId, finalDisposition);
    }
    // Apply any model/effort change queued while busy and drain next queued follow-up!
    void applyPendingSettingsAndDrainQueue({
      chatId: input.chatId,
      senderId: input.senderId,
      updateId: input.updateId,
    });
    return finalDisposition;
  }

  return {
    async handleUpdate(
      update: TelegramUpdate,
      context: { readonly batchMaxUpdateId?: number } = {},
    ): Promise<PollerUpdateDisposition> {
      const batchMax = context.batchMaxUpdateId ?? update.update_id;
      if (update.callback_query !== undefined) {
        return handleCallbackQuery(update.update_id, update.callback_query, batchMax);
      }
      if (update.message !== undefined) {
        return handleMessage(update.update_id, update.message);
      }
      return {
        requestId: randomId('req'),
        operationId: randomId('op'),
        stage: 'rejected',
        disposition: 'unsupported-update-kind',
      };
    },

    async handleAsyncTurnOutcome(
      outcome: ChannelOutcome,
    ): Promise<PollerUpdateDisposition | undefined> {
      const turn = inFlightTurns.get(outcome.requestId);
      if (turn === undefined) return undefined;

      const scope = options.getScope();
      if (
        outcome.editorGeneration !== turn.editorGeneration ||
        scope.editorGeneration !== turn.editorGeneration ||
        scope.grantGeneration !== turn.grantGeneration ||
        !isPairedSender(scope, turn.chatId, turn.senderId) ||
        !samePairingId(scope.pairing?.pairingId, turn.pairingId)
      ) {
        inFlightTurns.delete(outcome.requestId);
        options.recovery.setActiveRun(undefined);
        const savedAfterRevoke =
          outcome.kind === 'prompt-accepted' && outcome.stage === 'reply-saved';
        const outcomeKind = savedAfterRevoke ? outcome.savedOutcomeKind : undefined;
        const interrupted: PollerUpdateDisposition = {
          requestId: turn.requestId,
          operationId: turn.operationId,
          stage: 'interrupted',
          disposition: savedAfterRevoke ? 'saved-after-revoke' : 'revoked-before-completion',
          ...(savedAfterRevoke
            ? {
                userMessageId: outcome.userMessageId,
                assistantMessageId: outcome.assistantMessageId,
                ...(outcome.terminalOperationId !== undefined
                  ? { terminalOperationId: outcome.terminalOperationId }
                  : {}),
                ...(outcome.commitReceiptId !== undefined
                  ? { commitReceiptId: outcome.commitReceiptId }
                  : {}),
                ...(outcome.savedReplyHash !== undefined
                  ? { savedReplyHash: outcome.savedReplyHash }
                  : {}),
                ...(outcomeKind !== undefined ? { savedOutcomeKind: outcomeKind } : {}),
                reconciliationState:
                  outcomeKind === 'committed-edit'
                    ? 'committed-edit'
                    : outcomeKind === 'refusal'
                      ? 'saved-refusal'
                      : outcomeKind === 'interruption'
                        ? 'saved-interruption'
                        : 'saved-answer',
                autoResubmitBlocked: true,
              }
            : {}),
          bindingId: turn.bindingId,
          grantId: turn.grantId,
        };
        options.onJournalProgress?.(turn.updateId, interrupted);
        return interrupted;
      }

      if (outcome.kind === 'prompt-accepted') {
        turn.runId = outcome.runId;
        turn.epoch = outcome.epoch;
        turn.userMessageId = outcome.userMessageId;
        turn.assistantMessageId = outcome.assistantMessageId;
        turn.latestStage = outcome.stage;
        if (outcome.stage !== 'reply-saved') {
          options.recovery.setActiveRun({
            runId: outcome.runId,
            epoch: outcome.epoch,
            updateId: turn.updateId,
          });
        }
        options.onJournalProgress?.(turn.updateId, {
          stage: outcome.stage,
          userMessageId: outcome.userMessageId,
          assistantMessageId: outcome.assistantMessageId,
          ...(outcome.terminalOperationId !== undefined
            ? { terminalOperationId: outcome.terminalOperationId }
            : {}),
          ...(outcome.commitReceiptId !== undefined
            ? { commitReceiptId: outcome.commitReceiptId }
            : {}),
          ...(outcome.savedReplyHash !== undefined
            ? { savedReplyHash: outcome.savedReplyHash }
            : {}),
          ...(outcome.savedOutcomeKind !== undefined
            ? { savedOutcomeKind: outcome.savedOutcomeKind }
            : {}),
          ...(outcome.stage === 'reply-saved'
            ? {
                reconciliationState:
                  outcome.savedOutcomeKind === 'refusal'
                    ? 'saved-refusal'
                    : outcome.savedOutcomeKind === 'interruption'
                      ? 'saved-interruption'
                      : outcome.savedOutcomeKind === 'committed-edit'
                        ? 'committed-edit'
                        : 'pending-delivery',
              }
            : {}),
          bindingId: turn.bindingId,
          grantId: turn.grantId,
        });
        return undefined;
      }

      turn.settledAsync = true;
      inFlightTurns.delete(outcome.requestId);
      options.recovery.setActiveRun(undefined);

      if (outcome.kind === 'refused') {
        turn.latestStage = 'interrupted';
        if (scope.isTransferAllowed()) {
          const refusalText = resolveRefusalUserMessage(outcome);
          await delivery.sendNotice({
            chatId: turn.chatId,
            text: refusalText,
            html: formatSimpleHtmlNotice(refusalText),
          });
        }
        const refused: PollerUpdateDisposition = {
          requestId: turn.requestId,
          operationId: turn.operationId,
          stage: 'interrupted',
          disposition: `async-refused:${outcome.code}`,
          bindingId: turn.bindingId,
          grantId: turn.grantId,
        };
        options.onJournalProgress?.(turn.updateId, refused);
        return refused;
      }

      if (outcome.kind === 'edit-proposed') {
        if (
          outcome.bindingId !== turn.bindingId ||
          (turn.runId !== undefined && outcome.runId !== turn.runId)
        ) {
          turn.latestStage = 'interrupted';
          return {
            requestId: turn.requestId,
            operationId: turn.operationId,
            stage: 'interrupted',
            disposition: 'edit-proposed-mismatch',
            bindingId: turn.bindingId,
            grantId: turn.grantId,
          };
        }
        const liveBinding = options.recovery.getLiveBinding();
        if (
          liveBinding === undefined ||
          liveBinding.bindingId !== turn.bindingId ||
          liveBinding.grantId !== turn.grantId ||
          liveBinding.policy !== 'timeline-editing'
        ) {
          turn.latestStage = 'interrupted';
          return {
            requestId: turn.requestId,
            operationId: turn.operationId,
            stage: 'interrupted',
            disposition: 'edit-not-permitted-for-binding',
            bindingId: turn.bindingId,
            grantId: turn.grantId,
          };
        }

        const stored = options.onEditProposed?.({
          updateId: turn.updateId,
          requestId: turn.requestId,
          bindingId: turn.bindingId,
          grantId: turn.grantId,
          ...(turn.pairingId !== undefined ? { pairingId: turn.pairingId } : {}),
          grantGeneration: turn.grantGeneration,
          editorGeneration: turn.editorGeneration,
          alias: liveBinding.alias,
          outcome,
        });
        if (stored === undefined) {
          turn.latestStage = 'interrupted';
          await delivery.sendNotice({
            chatId: turn.chatId,
            text: 'Could not register this edit proposal safely. No timeline changes were made.',
            html: 'Could not register this edit proposal safely. No timeline changes were made.',
          });
          return {
            requestId: turn.requestId,
            operationId: turn.operationId,
            stage: 'interrupted',
            disposition: 'proposal-register-failed',
            bindingId: turn.bindingId,
            grantId: turn.grantId,
          };
        }

        // Serialized auto-apply fence: apply stricter of receipt policy and current live policy.
        const canAutoApplySafe =
          outcome.riskLevel === 'safe-addition' &&
          !outcome.destructive &&
          turn.approvalModeAtReceipt === 'auto-safe' &&
          liveBinding.approvalMode === 'auto-safe' &&
          liveBinding.allowAutoSafeAdditions === true;
        const canAutoApplyAll =
          turn.approvalModeAtReceipt === 'auto-all' && liveBinding.approvalMode === 'auto-all';
        const canAutoApply =
          (canAutoApplySafe || canAutoApplyAll) && options.onDecideProposal !== undefined;

        if (canAutoApply) {
          const autoRes = await options.onDecideProposal!({
            proposalId: outcome.proposalId,
            decision: 'approve',
            decisionSurface: 'telegram',
            autoApplied: true,
          });
          if (autoRes.ok && autoRes.outcome === 'committed') {
            const delivered = await deliverCompletedPromptOutcome({
              updateId: turn.updateId,
              requestId: turn.requestId,
              operationId: turn.operationId,
              ...(turn.pairingId !== undefined ? { pairingId: turn.pairingId } : {}),
              chatId: turn.chatId,
              senderId: turn.senderId,
              bindingId: turn.bindingId,
              grantId: turn.grantId,
              grantGeneration: turn.grantGeneration,
              editorGeneration: turn.editorGeneration,
              messageId: autoRes.messageId ?? randomId('msg'),
              text: autoRes.text,
              savedOutcomeKind: 'committed-edit',
              ...(autoRes.commitReceiptId !== undefined
                ? { commitReceiptId: autoRes.commitReceiptId }
                : {}),
            });
            turn.latestStage = delivered.stage;
            return delivered;
          }
          const errText = autoRes.ok ? autoRes.text : autoRes.message;
          await delivery.sendNotice({
            chatId: turn.chatId,
            text: errText,
            html: formatSimpleHtmlNotice(errText),
          });
          turn.latestStage = 'interrupted';
          return {
            requestId: turn.requestId,
            operationId: turn.operationId,
            stage: 'interrupted',
            disposition: 'auto-apply-blocked',
            bindingId: turn.bindingId,
            grantId: turn.grantId,
          };
        }

        // Present unmistakable review card with opaque <=64B single-use buttons.
        const approveToken = `pa:${randomBytes(18).toString('base64url')}`;
        const rejectToken = `pr:${randomBytes(18).toString('base64url')}`;
        const headerTitle = outcome.destructive
          ? 'Review Destructive Edit'
          : 'Review Proposed Edit';
        const safeProposalAlias = safeDisplayAlias(liveBinding.alias);
        const plainCard = [
          `${headerTitle} · ${safeProposalAlias}`,
          outcome.summary,
          '',
          ...outcome.details.map((line) => `• ${line}`),
          '',
          'No changes have been applied yet. Tap Approve once or Reject.',
        ].join('\n');
        const htmlCard = [
          `<b>${escapeTelegramHtml(headerTitle)} · ${escapeTelegramHtml(safeProposalAlias)}</b>`,
          escapeTelegramHtml(outcome.summary),
          '',
          ...outcome.details.map((line) => `• ${escapeTelegramHtml(line)}`),
          '',
          '<i>No changes have been applied yet. Tap Approve once or Reject.</i>',
        ].join('\n');

        const sent = await delivery.sendNotice({
          chatId: turn.chatId,
          text: plainCard,
          html: htmlCard,
          buttons: [
            [
              { text: outcome.approveLabel.slice(0, 60), callback_data: approveToken },
              { text: 'Reject', callback_data: rejectToken },
            ],
          ],
        });
        if (!sent.ok) {
          if (sent.redacted === true) {
            turn.latestStage = 'delivered';
            return {
              requestId: turn.requestId,
              operationId: turn.operationId,
              stage: 'delivered',
              disposition: 'proposal-details-redacted-desktop-only',
              bindingId: turn.bindingId,
              grantId: turn.grantId,
            };
          }
          turn.latestStage = 'delivery-uncertain';
          return {
            requestId: turn.requestId,
            operationId: turn.operationId,
            stage: 'delivery-uncertain',
            disposition: 'proposal-card-send-failed',
            bindingId: turn.bindingId,
            grantId: turn.grantId,
          };
        }

        pruneExpiredCaches();
        const groupId = randomId('grp');
        const common = {
          groupId,
          profileId: scope.profileId,
          botId: scope.botId,
          ...(turn.pairingId !== undefined ? { pairingId: turn.pairingId } : {}),
          chatId: turn.chatId,
          senderId: turn.senderId,
          sourceMessageId: sent.messageId,
          grantId: turn.grantId,
          grantGeneration: turn.grantGeneration,
          editorGeneration: turn.editorGeneration,
          bindingId: turn.bindingId,
          proposalId: outcome.proposalId,
          planDigest: outcome.planDigest,
          expiresAtMs: stored.expiresAtMs,
          consumed: false,
        };
        callbacks.set(approveToken, { ...common, kind: 'approve-proposal' });
        callbacks.set(rejectToken, { ...common, kind: 'reject-proposal' });
        options.onStateChanged?.();
        turn.latestStage = 'delivered';
        return {
          requestId: turn.requestId,
          operationId: turn.operationId,
          stage: 'delivered',
          disposition: 'edit-proposed-awaiting-approval',
          bindingId: turn.bindingId,
          grantId: turn.grantId,
        };
      }

      if (
        outcome.kind !== 'prompt-completed' ||
        outcome.bindingId !== turn.bindingId ||
        (turn.runId !== undefined && outcome.runId !== turn.runId)
      ) {
        turn.latestStage = 'interrupted';
        const mismatch: PollerUpdateDisposition = {
          requestId: turn.requestId,
          operationId: turn.operationId,
          stage: 'interrupted',
          disposition: 'async-outcome-mismatch',
          bindingId: turn.bindingId,
          grantId: turn.grantId,
        };
        options.onJournalProgress?.(turn.updateId, mismatch);
        return mismatch;
      }

      const delivered = await deliverCompletedPromptOutcome({
        updateId: turn.updateId,
        requestId: turn.requestId,
        operationId: turn.operationId,
        ...(turn.pairingId !== undefined ? { pairingId: turn.pairingId } : {}),
        chatId: turn.chatId,
        senderId: turn.senderId,
        bindingId: turn.bindingId,
        grantId: turn.grantId,
        grantGeneration: turn.grantGeneration,
        editorGeneration: turn.editorGeneration,
        messageId: outcome.messageId,
        text: outcome.text,
      });
      turn.latestStage = delivered.stage;
      return delivered;
    },

    recordDetachedReplySaved(
      requestId: string,
      outcome: Extract<ChannelOutcome, { readonly kind: 'prompt-accepted' }>,
    ): void {
      pruneExpiredCaches();
      const record = detachedTurnHistory.get(requestId);
      if (record === undefined) return;
      detachedTurnHistory.delete(requestId);
      const outcomeKind = outcome.savedOutcomeKind ?? 'answer';
      options.onJournalProgress?.(record.turn.updateId, {
        stage: 'interrupted',
        disposition: 'saved-after-detach',
        userMessageId: outcome.userMessageId,
        assistantMessageId: outcome.assistantMessageId,
        ...(outcome.terminalOperationId !== undefined
          ? { terminalOperationId: outcome.terminalOperationId }
          : {}),
        ...(outcome.commitReceiptId !== undefined
          ? { commitReceiptId: outcome.commitReceiptId }
          : {}),
        ...(outcome.savedReplyHash !== undefined ? { savedReplyHash: outcome.savedReplyHash } : {}),
        savedOutcomeKind: outcomeKind,
        reconciliationState:
          outcomeKind === 'committed-edit'
            ? 'committed-edit'
            : outcomeKind === 'refusal'
              ? 'saved-refusal'
              : outcomeKind === 'interruption'
                ? 'saved-interruption'
                : 'saved-answer',
        autoResubmitBlocked: true,
        bindingId: record.turn.bindingId,
        grantId: record.turn.grantId,
      });
    },

    markInFlightTurnsInterrupted(reason: string): void {
      pruneExpiredCaches();
      const expiresAtMs = now() + CALLBACK_TTL_MS;
      for (const [reqId, turn] of inFlightTurns) {
        detachedTurnHistory.set(reqId, { turn, expiresAtMs });
        options.onJournalProgress?.(turn.updateId, {
          stage: 'interrupted',
          disposition: `${reason}-during-dispatch`,
          ...(turn.userMessageId !== undefined ? { userMessageId: turn.userMessageId } : {}),
          ...(turn.assistantMessageId !== undefined
            ? { assistantMessageId: turn.assistantMessageId }
            : {}),
          reconciliationState:
            turn.latestStage === 'dispatch-started' ? 'attempted-unknown' : 'never-started',
          autoResubmitBlocked: turn.latestStage === 'dispatch-started',
          bindingId: turn.bindingId,
          grantId: turn.grantId,
        });
      }
      inFlightTurns.clear();
    },

    invalidateProposalCallbacks,
    async sendNoticeToChat(input: {
      readonly chatId: string;
      readonly text: string;
      readonly html?: string;
    }): Promise<boolean> {
      const res = await delivery.sendNotice(input);
      return res.ok;
    },
    async updateTurnProgress(input): Promise<number | undefined> {
      const scope = options.getScope();
      const binding = getValidLiveBinding(scope);
      void delivery.sendTyping?.(input.chatId);
      let stopToken: string | undefined;
      let buttons: readonly (readonly TelegramInlineKeyboardButton[])[] | undefined;
      if (
        input.includeStopButton &&
        binding !== undefined &&
        binding.bindingId === input.bindingId
      ) {
        stopToken = `st:${randomBytes(16).toString('base64url')}`;
        buttons = [[{ text: 'Stop', callback_data: stopToken }]];
      }
      const res =
        delivery.editOrSendNotice !== undefined
          ? await delivery.editOrSendNotice({
              chatId: input.chatId,
              ...(input.messageId !== undefined ? { messageId: input.messageId } : {}),
              text: input.text,
              ...(input.html !== undefined ? { html: input.html } : {}),
              ...(buttons !== undefined ? { buttons } : {}),
            })
          : await delivery.sendNotice({
              chatId: input.chatId,
              text: input.text,
              ...(input.html !== undefined ? { html: input.html } : {}),
              ...(buttons !== undefined ? { buttons } : {}),
            });
      if (!res.ok) return input.messageId;
      if (stopToken !== undefined && binding !== undefined && scope.pairing !== undefined) {
        pruneExpiredCaches();
        callbacks.set(stopToken, {
          kind: 'stop-active-turn',
          groupId: randomId('grp'),
          profileId: scope.profileId,
          botId: scope.botId,
          ...(binding.pairingId !== undefined ? { pairingId: binding.pairingId } : {}),
          chatId: input.chatId,
          senderId: scope.pairing.senderId,
          sourceMessageId: res.messageId,
          grantId: binding.grantId,
          grantGeneration: binding.grantGeneration,
          editorGeneration: binding.editorGeneration,
          bindingId: binding.bindingId,
          expiresAtMs: now() + CALLBACK_TTL_MS,
          consumed: false,
        });
      }
      return res.messageId;
    },
    async sendCodingApprovalCard(input): Promise<boolean> {
      const scope = options.getScope();
      const binding = getValidLiveBinding(scope);
      if (binding === undefined || binding.bindingId !== input.bindingId) return false;
      const req = input.request;
      const approveTok = `ca:${randomBytes(16).toString('base64url')}`;
      const denyTok = `cd:${randomBytes(16).toString('base64url')}`;
      const title = req.destructive ? 'Review Destructive Action' : 'Review Coding Action';
      const detailLines: string[] = [
        `• Workspace: ${req.workspaceDisplayName}`,
        ...(req.commandDisplay !== undefined ? [`• Command: ${req.commandDisplay}`] : []),
        ...(req.cwdRelative !== undefined ? [`• Working dir: ${req.cwdRelative}`] : []),
        ...(req.affectedFiles.length > 0 ? [`• Files: ${req.affectedFiles.join(', ')}`] : []),
        `• Scope: ${req.reason}`,
      ];
      const diffPart = req.diffPreview ? req.diffPreview.slice(0, 1_500) : undefined;
      const safeCodingAlias = safeDisplayAlias(binding.alias);
      const plain = [
        `${title} · ${safeCodingAlias}`,
        req.summary,
        '',
        ...detailLines,
        ...(diffPart ? ['', diffPart] : []),
        '',
        'Tap Approve once or Deny.',
      ].join('\n');
      const html = [
        `<b>${escapeTelegramHtml(title)} · ${escapeTelegramHtml(safeCodingAlias)}</b>`,
        escapeTelegramHtml(req.summary),
        '',
        ...detailLines.map((l) => escapeTelegramHtml(l)),
        ...(diffPart ? ['', `<pre>${escapeTelegramHtml(diffPart)}</pre>`] : []),
        '',
        '<i>Tap Approve once or Deny.</i>',
      ].join('\n');
      const sent = await delivery.sendNotice({
        chatId: input.chatId,
        text: plain,
        html,
        buttons: [
          [
            { text: 'Approve once', callback_data: approveTok },
            { text: 'Deny', callback_data: denyTok },
          ],
        ],
      });
      if (!sent.ok) return false;
      pruneExpiredCaches();
      const groupId = randomId('grp');
      const common = {
        groupId,
        profileId: scope.profileId,
        botId: scope.botId,
        ...(binding.pairingId !== undefined ? { pairingId: binding.pairingId } : {}),
        chatId: input.chatId,
        senderId: input.senderId,
        sourceMessageId: sent.messageId,
        grantId: input.grantId,
        grantGeneration: binding.grantGeneration,
        editorGeneration: binding.editorGeneration,
        bindingId: input.bindingId,
        proposalId: req.actionId,
        planDigest: req.actionDigest,
        expiresAtMs: now() + CALLBACK_TTL_MS,
        consumed: false,
      };
      callbacks.set(approveTok, { ...common, kind: 'approve-coding-action' });
      callbacks.set(denyTok, { ...common, kind: 'deny-coding-action' });
      return true;
    },
    invalidateAllCallbacks,
    clearSavedReplies,
    clearInFlightTurns,
    getActiveUpdateIds(): ReadonlySet<number> {
      const ids = new Set<number>();
      for (const turn of inFlightTurns.values()) {
        ids.add(turn.updateId);
      }
      return ids;
    },
  };
}

function resolveRefusalUserMessage(
  outcome: Extract<ChannelOutcome, { readonly kind: 'refused' }>,
): string {
  if (
    outcome.code === 'INTERNAL_ERROR' &&
    typeof outcome.hostSummary === 'string' &&
    isTrustedHostCodingSummary(outcome.hostSummary)
  ) {
    return stripTelegramSecrets(outcome.hostSummary.trim());
  }
  return mapRefusalToUserMessage(outcome.code);
}

function mapRefusalToUserMessage(code: string): string {
  switch (code) {
    case 'DESKTOP_BUSY':
      return 'Finish this on desktop first.';
    case 'REMOTE_BUSY':
      return 'A reply is already running in this conversation. Wait for it to finish or send /stop.';
    case 'NO_OPEN_PROJECT':
    case 'NOT_REGISTERED':
      return 'Open the project in JOY Media on desktop first.';
    case 'SESSION_ARCHIVED':
    case 'SESSION_MISSING':
    case 'GRANT_REVOKED':
    case 'GRANT_NOT_FOUND':
    case 'PROJECT_MISMATCH':
      return 'That conversation is no longer shared here. Use /sessions to choose another.';
    case 'LOCAL_ONLY_POLICY':
      return 'Local-only privacy mode is active on desktop. Remote replies are paused.';
    case 'MODEL_UNAVAILABLE':
      return 'The approved model for this conversation is unavailable or changed. Choose a model on desktop.';
    case 'CAPACITY_EXHAUSTED':
      return 'This project has reached its saved-turn limit. Continue on desktop.';
    case 'RUN_NOT_OWNED':
      return 'Only turns started from Telegram can be stopped here.';
    case 'UNSAFE_INPUT':
      return 'Message blocked by desktop safety screening.';
    case 'PROPOSAL_STALE':
      return 'Project state changed since this edit was previewed. Request the edit again for a fresh preview.';
    case 'PROPOSAL_NOT_FOUND':
      return 'This edit proposal is no longer available. Request the edit again if needed.';
    case 'EDITOR_DIRTY':
      return 'Unsaved local edits are open on desktop. Save on desktop before applying a remote timeline edit.';
    case 'EXPORT_IN_PROGRESS':
      return 'An export is in progress on desktop. Wait for it to finish before applying timeline edits.';
    case 'EDIT_NOT_PERMITTED':
      return 'Timeline editing is not enabled for this shared conversation.';
    default:
      return 'Could not complete that request right now. Check JOY Media on desktop.';
  }
}
