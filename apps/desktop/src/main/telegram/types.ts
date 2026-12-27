import { redactDiagnosticText, REDACTED_SECRET_MARKER } from '@joy-media/provider-sdk';
import { GENERATED_TELEGRAM_BOT_COMMANDS } from './command-registry.js';

export const CHANNEL_CONTRACT_VERSION = 1 as const;

export const TELEGRAM_API_HOST = 'api.telegram.org';
export const TELEGRAM_DEEP_LINK_HOST = 't.me';
export const TELEGRAM_SECRET_HANDLE_PREFIX = 'joy.telegram.bot.';

/** Standard BotFather token format: numeric bot ID, colon, 20-128 URL-safe secret characters. */
export const TELEGRAM_BOT_TOKEN_PATTERN = /^\d{5,15}:[A-Za-z0-9_-]{20,128}$/;

/** Canonical positive decimal integer ID (Telegram user IDs and private chat IDs). */
export const POSITIVE_TELEGRAM_ID_PATTERN = /^[1-9]\d{0,19}$/;

/** Safe internal identifier (requestId, grantId, bindingId, runId, etc.). */
const SAFE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

export const MAX_PROMPT_TEXT_LENGTH = 8_000;
export const MAX_ALIAS_LENGTH = 64;
export const MAX_MODEL_LABEL_LENGTH = 128;
export const MAX_SESSIONS_LIST_LENGTH = 20;
export const MAX_HOST_SUMMARY_LENGTH = 400;

export type TelegramApiMethod =
  | 'getMe'
  | 'getWebhookInfo'
  | 'getUpdates'
  | 'sendMessage'
  | 'editMessageText'
  | 'sendChatAction'
  | 'answerCallbackQuery'
  | 'setMyCommands'
  | 'sendVideo'
  | 'sendDocument';

export const ALLOWED_TELEGRAM_API_METHODS: ReadonlySet<TelegramApiMethod> = new Set([
  'getMe',
  'getWebhookInfo',
  'getUpdates',
  'sendMessage',
  'editMessageText',
  'sendChatAction',
  'answerCallbackQuery',
  'setMyCommands',
  'sendVideo',
  'sendDocument',
]);

export interface VerifiedExportPathRef {
  readonly canonicalOutputPath: string;
  readonly fileName: string;
}

export interface VerifiedExportDeliverable extends VerifiedExportPathRef {
  readonly exportId: string;
  readonly bytes: number;
  readonly durationSec: number;
  readonly width: number;
  readonly height: number;
  readonly fps: number;
  readonly dev?: number;
  readonly ino?: number;
  readonly mtimeMs?: number;
}

export type TelegramExportPreset = 'encode' | 'draft' | 'master';

export interface TelegramBotCommand {
  readonly command: string;
  readonly description: string;
}

export const JOYCODE_TELEGRAM_BOT_COMMANDS: readonly TelegramBotCommand[] =
  GENERATED_TELEGRAM_BOT_COMMANDS;

export type TelegramApprovalMode = 'off' | 'auto-safe' | 'auto-all';
export type TelegramEditRiskLevel = 'safe-addition' | 'review-required' | 'destructive';
export type TelegramRoutePolicy = 'replies-only' | 'timeline-editing';

export interface TelegramEditProposalPublicSummary {
  readonly proposalId: string;
  readonly bindingId: string;
  readonly grantId: string;
  readonly sessionId: string;
  readonly alias: string;
  readonly compositionId: string;
  readonly planDigest: string;
  readonly riskLevel: TelegramEditRiskLevel;
  readonly destructive: boolean;
  readonly summary: string;
  readonly details: readonly string[];
  readonly approveLabel: string;
  readonly status:
    | 'pending'
    | 'approved'
    | 'rejected'
    | 'expired'
    | 'stale'
    | 'cancelled'
    | 'committed'
    | 'failed';
  readonly expiresAtMs: number;
  readonly createdAt: string;
}

// ===== Main <-> Editor Channel Contract (v1) =====

export type Intent =
  | { readonly kind: 'list' }
  | { readonly kind: 'select'; readonly grantId: string }
  | {
      readonly kind: 'prompt';
      readonly bindingId: string;
      readonly text: string;
      readonly approvalModeAtReceipt?: TelegramApprovalMode;
    }
  | { readonly kind: 'status'; readonly bindingId: string }
  | { readonly kind: 'detach'; readonly bindingId: string }
  | {
      readonly kind: 'stop';
      readonly bindingId: string;
      readonly runId: string;
      readonly epoch: number;
    }
  | {
      readonly kind: 'commit-proposal';
      readonly bindingId: string;
      readonly proposalId: string;
      readonly planDigest: string;
      readonly baseBrowserRevision: string;
      readonly baseNativeRevision: string;
      readonly decisionSurface: 'telegram' | 'desktop';
      readonly autoApplied?: boolean;
    }
  | {
      readonly kind: 'reject-proposal';
      readonly bindingId: string;
      readonly proposalId: string;
      readonly reason: 'rejected' | 'expired' | 'stale' | 'cancelled' | 'stopped' | 'detached';
      readonly decisionSurface: 'telegram' | 'desktop' | 'system';
    }
  | {
      readonly kind: 'control';
      readonly bindingId: string;
      readonly action:
        | 'list-models'
        | 'set-model'
        | 'list-efforts'
        | 'set-effort'
        | 'compact'
        | 'compact-reset-acp'
        | 'set-goal'
        | 'get-goal'
        | 'clear-goal'
        | 'btw'
        | 'history'
        | 'rename'
        | 'branch'
        | 'context'
        | 'usage'
        | 'undo-preview'
        | 'undo-apply';
      readonly value?: string;
      readonly expectedValue?: string;
      readonly previousValue?: string | null;
      readonly rollbackToken?: string;
    }
  | {
      readonly kind: 'control';
      readonly bindingId: string;
      readonly action: 'rename-rollback';
      readonly value?: string;
      readonly expectedValue?: string;
      readonly previousValue?: string | null;
      readonly rollbackToken: string;
    };

export interface ChannelRequest {
  readonly version: typeof CHANNEL_CONTRACT_VERSION;
  readonly requestId: string;
  readonly editorGeneration: number;
  readonly grantGeneration: number;
  readonly intent: Intent;
}

export type ChannelRefusalCode =
  | 'NO_OPEN_PROJECT'
  | 'NOT_REGISTERED'
  | 'STALE_GENERATION'
  | 'GRANT_NOT_FOUND'
  | 'GRANT_REVOKED'
  | 'SESSION_ARCHIVED'
  | 'SESSION_MISSING'
  | 'PROJECT_MISMATCH'
  | 'DESKTOP_BUSY'
  | 'REMOTE_BUSY'
  | 'NO_ACTIVE_BINDING'
  | 'BINDING_MISMATCH'
  | 'RUN_NOT_OWNED'
  | 'NO_ACTIVE_RUN'
  | 'LOCAL_ONLY_POLICY'
  | 'MODEL_UNAVAILABLE'
  | 'CAPACITY_EXHAUSTED'
  | 'UNSAFE_INPUT'
  | 'PROPOSAL_NOT_FOUND'
  | 'PROPOSAL_STALE'
  | 'EDITOR_DIRTY'
  | 'EXPORT_IN_PROGRESS'
  | 'EDIT_NOT_PERMITTED'
  | 'INTERNAL_ERROR';

export const CHANNEL_REFUSAL_CODES: ReadonlySet<ChannelRefusalCode> = new Set([
  'NO_OPEN_PROJECT',
  'NOT_REGISTERED',
  'STALE_GENERATION',
  'GRANT_NOT_FOUND',
  'GRANT_REVOKED',
  'SESSION_ARCHIVED',
  'SESSION_MISSING',
  'PROJECT_MISMATCH',
  'DESKTOP_BUSY',
  'REMOTE_BUSY',
  'NO_ACTIVE_BINDING',
  'BINDING_MISMATCH',
  'RUN_NOT_OWNED',
  'NO_ACTIVE_RUN',
  'LOCAL_ONLY_POLICY',
  'MODEL_UNAVAILABLE',
  'CAPACITY_EXHAUSTED',
  'UNSAFE_INPUT',
  'PROPOSAL_NOT_FOUND',
  'PROPOSAL_STALE',
  'EDITOR_DIRTY',
  'EXPORT_IN_PROGRESS',
  'EDIT_NOT_PERMITTED',
  'INTERNAL_ERROR',
]);

export interface AuthorizedSessionAlias {
  readonly grantId: string;
  readonly alias: string;
  readonly modelLabel: string;
  readonly routeKind?: 'provider' | 'acp';
  readonly continuationMode?: 'exact' | 'history';
  readonly policy?: TelegramRoutePolicy;
  readonly allowAutoSafeAdditions?: boolean;
}

export type ChannelOutcome =
  | {
      readonly version: typeof CHANNEL_CONTRACT_VERSION;
      readonly requestId: string;
      readonly editorGeneration: number;
      readonly kind: 'session-list';
      readonly sessions: readonly AuthorizedSessionAlias[];
    }
  | {
      readonly version: typeof CHANNEL_CONTRACT_VERSION;
      readonly requestId: string;
      readonly editorGeneration: number;
      readonly kind: 'selected';
      readonly bindingId: string;
      readonly grantId: string;
      readonly alias: string;
      readonly modelLabel: string;
      readonly routeKind?: 'provider' | 'acp';
      readonly continuationMode?: 'exact' | 'history';
      readonly policy?: TelegramRoutePolicy;
      readonly allowAutoSafeAdditions?: boolean;
    }
  | {
      readonly version: typeof CHANNEL_CONTRACT_VERSION;
      readonly requestId: string;
      readonly editorGeneration: number;
      readonly kind: 'status';
      readonly state: 'idle' | 'running' | 'paused' | 'detached';
      readonly alias?: string;
      readonly runId?: string;
      readonly epoch?: number;
    }
  | {
      readonly version: typeof CHANNEL_CONTRACT_VERSION;
      readonly requestId: string;
      readonly editorGeneration: number;
      readonly kind: 'detached';
      readonly bindingId: string;
    }
  | {
      readonly version: typeof CHANNEL_CONTRACT_VERSION;
      readonly requestId: string;
      readonly editorGeneration: number;
      readonly kind: 'stopped';
      readonly bindingId: string;
      readonly runId: string;
    }
  | {
      readonly version: typeof CHANNEL_CONTRACT_VERSION;
      readonly requestId: string;
      readonly editorGeneration: number;
      readonly kind: 'prompt-accepted';
      readonly bindingId: string;
      readonly runId: string;
      readonly epoch: number;
      readonly userMessageId: string;
      readonly assistantMessageId: string;
      readonly stage: 'user-saved' | 'dispatch-started' | 'reply-saved';
      readonly savedOutcomeKind?: 'answer' | 'refusal' | 'interruption' | 'committed-edit';
      readonly terminalOperationId?: string;
      readonly commitReceiptId?: string;
      readonly savedReplyHash?: string;
    }
  | {
      readonly version: typeof CHANNEL_CONTRACT_VERSION;
      readonly requestId: string;
      readonly editorGeneration: number;
      readonly kind: 'prompt-completed';
      readonly bindingId: string;
      readonly runId: string;
      readonly messageId: string;
      readonly text: string;
      readonly kindDetail: 'answer' | 'clarification';
    }
  | {
      readonly version: typeof CHANNEL_CONTRACT_VERSION;
      readonly requestId: string;
      readonly editorGeneration: number;
      readonly kind: 'edit-proposed';
      readonly bindingId: string;
      readonly runId: string;
      readonly proposalId: string;
      readonly compositionId: string;
      readonly baseBrowserRevision: string;
      readonly baseNativeRevision: string;
      readonly planDigest: string;
      readonly riskLevel: TelegramEditRiskLevel;
      readonly destructive: boolean;
      readonly summary: string;
      readonly details: readonly string[];
      readonly approveLabel: string;
      readonly expiresAtMs: number;
      readonly userMessageId: string;
    }
  | {
      readonly version: typeof CHANNEL_CONTRACT_VERSION;
      readonly requestId: string;
      readonly editorGeneration: number;
      readonly kind: 'edit-committed';
      readonly bindingId: string;
      readonly runId: string;
      readonly proposalId: string;
      readonly messageId: string;
      readonly commitReceiptId: string;
      readonly resultingRevision: string;
      readonly receiptText: string;
      readonly autoApplied: boolean;
    }
  | {
      readonly version: typeof CHANNEL_CONTRACT_VERSION;
      readonly requestId: string;
      readonly editorGeneration: number;
      readonly kind: 'edit-rejected';
      readonly bindingId: string;
      readonly proposalId: string;
      readonly messageId?: string;
      readonly reason:
        'rejected' | 'expired' | 'stale' | 'cancelled' | 'stopped' | 'detached' | 'conflict';
      readonly text: string;
    }
  | {
      readonly version: typeof CHANNEL_CONTRACT_VERSION;
      readonly requestId: string;
      readonly editorGeneration: number;
      readonly kind: 'control-result';
      readonly bindingId: string;
      readonly action: string;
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
    }
  | {
      readonly version: typeof CHANNEL_CONTRACT_VERSION;
      readonly requestId: string;
      readonly editorGeneration: number;
      readonly kind: 'refused';
      readonly code: ChannelRefusalCode;
      readonly message: string;
      readonly hostSummary?: string;
    };

// ===== Telegram Bot API Types (Minimal Closed Subset) =====

export interface TelegramBotProfile {
  readonly id: string;
  readonly isBot: boolean;
  readonly firstName: string;
  readonly username?: string;
}

export interface TelegramWebhookInfo {
  readonly url: string;
  readonly hasCustomCertificate: boolean;
  readonly pendingUpdateCount: number;
}

export interface TelegramUser {
  readonly id: string;
  readonly is_bot: boolean;
  readonly first_name?: string;
  readonly username?: string;
}

export interface TelegramChat {
  readonly id: string;
  readonly type: 'private' | 'group' | 'supergroup' | 'channel' | string;
  readonly is_forum?: boolean;
}

export interface TelegramMessage {
  readonly message_id: number;
  readonly date: number;
  readonly chat: TelegramChat;
  readonly from?: TelegramUser;
  readonly text?: string;
  readonly caption?: string;
  readonly message_thread_id?: number;
  readonly is_topic_message?: boolean;
  readonly forward_origin?: unknown;
  readonly forward_from?: unknown;
  readonly forward_from_chat?: unknown;
  readonly forward_date?: number;
  readonly forward_sender_name?: string;
  readonly reply_to_message?: { readonly message_id: number };
  readonly photo?: unknown;
  readonly document?: unknown;
  readonly audio?: unknown;
  readonly voice?: unknown;
  readonly video?: unknown;
  readonly video_note?: unknown;
  readonly sticker?: unknown;
  readonly animation?: unknown;
  readonly contact?: unknown;
  readonly location?: unknown;
  readonly venue?: unknown;
  readonly poll?: unknown;
  readonly dice?: unknown;
}

export interface TelegramCallbackQuery {
  readonly id: string;
  readonly from: TelegramUser;
  readonly message?: TelegramMessage;
  readonly inline_message_id?: string;
  readonly data?: string;
}

export interface TelegramUpdate {
  readonly update_id: number;
  readonly message?: TelegramMessage;
  readonly edited_message?: TelegramMessage;
  readonly channel_post?: TelegramMessage;
  readonly callback_query?: TelegramCallbackQuery;
}

export interface TelegramInlineKeyboardButton {
  readonly text: string;
  readonly callback_data: string;
}

export interface TelegramInlineKeyboardMarkup {
  readonly inline_keyboard: readonly (readonly TelegramInlineKeyboardButton[])[];
}

export interface TelegramSentMessage {
  readonly messageId: number;
  readonly date: number;
  readonly chatId: string;
}

// ===== Runtime Validators =====

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isPositiveSafeInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 1;
}

function isNonNegativeSafeInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

export function isSafeIdentifier(value: unknown): value is string {
  return typeof value === 'string' && SAFE_ID_PATTERN.test(value);
}

/**
 * Validates that a Telegram user or private chat ID is a canonical positive decimal string.
 * Rejects numbers with leading zeros, whitespace, negative group IDs, scientific notation, or non-strings.
 */
export function isPositiveTelegramId(value: unknown): value is string {
  return typeof value === 'string' && POSITIVE_TELEGRAM_ID_PATTERN.test(value);
}

/**
 * Normalizes a raw JSON numeric or string ID from Telegram API responses into a canonical
 * decimal string. Returns undefined if the value is not a valid finite integer ID.
 */
export function normalizeTelegramNumericId(value: unknown): string | undefined {
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value)) return undefined;
    return String(value);
  }
  if (typeof value === 'string' && /^-?[1-9]\d{0,19}$/.test(value)) {
    return value;
  }
  return undefined;
}

export function isValidBotTokenFormat(token: unknown): token is string {
  return typeof token === 'string' && TELEGRAM_BOT_TOKEN_PATTERN.test(token);
}

export function isValidIntent(value: unknown): value is Intent {
  if (!isPlainObject(value) || typeof value.kind !== 'string') return false;
  const keys = Object.keys(value);
  switch (value.kind) {
    case 'list':
      return keys.length === 1;
    case 'select':
      return keys.length === 2 && isSafeIdentifier(value.grantId);
    case 'prompt': {
      for (const k of keys) {
        if (k !== 'kind' && k !== 'bindingId' && k !== 'text' && k !== 'approvalModeAtReceipt') {
          return false;
        }
      }
      return (
        isSafeIdentifier(value.bindingId) &&
        typeof value.text === 'string' &&
        value.text.trim().length > 0 &&
        value.text.length <= MAX_PROMPT_TEXT_LENGTH &&
        (value.approvalModeAtReceipt === undefined ||
          value.approvalModeAtReceipt === 'off' ||
          value.approvalModeAtReceipt === 'auto-safe' ||
          value.approvalModeAtReceipt === 'auto-all')
      );
    }
    case 'status':
    case 'detach':
      return keys.length === 2 && isSafeIdentifier(value.bindingId);
    case 'stop':
      return (
        keys.length === 4 &&
        isSafeIdentifier(value.bindingId) &&
        isSafeIdentifier(value.runId) &&
        isNonNegativeSafeInt(value.epoch)
      );
    case 'commit-proposal': {
      for (const k of keys) {
        if (
          k !== 'kind' &&
          k !== 'bindingId' &&
          k !== 'proposalId' &&
          k !== 'planDigest' &&
          k !== 'baseBrowserRevision' &&
          k !== 'baseNativeRevision' &&
          k !== 'decisionSurface' &&
          k !== 'autoApplied'
        ) {
          return false;
        }
      }
      return (
        isSafeIdentifier(value.bindingId) &&
        isSafeIdentifier(value.proposalId) &&
        typeof value.planDigest === 'string' &&
        value.planDigest.length > 0 &&
        value.planDigest.length <= 256 &&
        typeof value.baseBrowserRevision === 'string' &&
        value.baseBrowserRevision.length > 0 &&
        value.baseBrowserRevision.length <= 256 &&
        typeof value.baseNativeRevision === 'string' &&
        value.baseNativeRevision.length > 0 &&
        value.baseNativeRevision.length <= 256 &&
        (value.decisionSurface === 'telegram' || value.decisionSurface === 'desktop') &&
        (value.autoApplied === undefined || typeof value.autoApplied === 'boolean')
      );
    }
    case 'reject-proposal':
      return (
        keys.length === 5 &&
        isSafeIdentifier(value.bindingId) &&
        isSafeIdentifier(value.proposalId) &&
        (value.reason === 'rejected' ||
          value.reason === 'expired' ||
          value.reason === 'stale' ||
          value.reason === 'cancelled' ||
          value.reason === 'stopped' ||
          value.reason === 'detached') &&
        (value.decisionSurface === 'telegram' ||
          value.decisionSurface === 'desktop' ||
          value.decisionSurface === 'system')
      );
    case 'control': {
      for (const k of keys) {
        if (
          k !== 'kind' &&
          k !== 'bindingId' &&
          k !== 'action' &&
          k !== 'value' &&
          k !== 'expectedValue' &&
          k !== 'previousValue' &&
          k !== 'rollbackToken'
        ) {
          return false;
        }
      }
      const validAction =
        value.action === 'list-models' ||
        value.action === 'set-model' ||
        value.action === 'list-efforts' ||
        value.action === 'set-effort' ||
        value.action === 'compact' ||
        value.action === 'compact-reset-acp' ||
        value.action === 'set-goal' ||
        value.action === 'get-goal' ||
        value.action === 'clear-goal' ||
        value.action === 'btw' ||
        value.action === 'history' ||
        value.action === 'rename' ||
        value.action === 'rename-rollback' ||
        value.action === 'branch' ||
        value.action === 'context' ||
        value.action === 'usage' ||
        value.action === 'undo-preview' ||
        value.action === 'undo-apply';
      const hasValidRollbackToken =
        typeof value.rollbackToken === 'string' &&
        value.rollbackToken.length > 0 &&
        value.rollbackToken.length <= 128;
      return (
        isSafeIdentifier(value.bindingId) &&
        validAction &&
        (value.value === undefined ||
          (typeof value.value === 'string' && value.value.length <= MAX_PROMPT_TEXT_LENGTH)) &&
        (value.expectedValue === undefined ||
          (typeof value.expectedValue === 'string' && value.expectedValue.length <= 120)) &&
        (value.previousValue === undefined ||
          value.previousValue === null ||
          (typeof value.previousValue === 'string' && value.previousValue.length <= 120)) &&
        (value.action === 'rename-rollback'
          ? hasValidRollbackToken
          : value.rollbackToken === undefined || hasValidRollbackToken)
      );
    }
    default:
      return false;
  }
}

export function isValidChannelRequest(value: unknown): value is ChannelRequest {
  if (!isPlainObject(value)) return false;
  const keys = Object.keys(value);
  if (keys.length !== 5) return false;
  return (
    value.version === CHANNEL_CONTRACT_VERSION &&
    isSafeIdentifier(value.requestId) &&
    isPositiveSafeInt(value.editorGeneration) &&
    isPositiveSafeInt(value.grantGeneration) &&
    isValidIntent(value.intent)
  );
}

function isValidRouteKind(value: unknown): value is 'provider' | 'acp' {
  return value === 'provider' || value === 'acp';
}

function isValidContinuationMode(value: unknown): value is 'exact' | 'history' {
  return value === 'exact' || value === 'history';
}

function isValidRoutePolicy(value: unknown): value is TelegramRoutePolicy {
  return value === 'replies-only' || value === 'timeline-editing';
}

function isValidAuthorizedSessionAlias(value: unknown): value is AuthorizedSessionAlias {
  if (!isPlainObject(value)) return false;
  const keys = Object.keys(value);
  for (const key of keys) {
    if (
      key !== 'grantId' &&
      key !== 'alias' &&
      key !== 'modelLabel' &&
      key !== 'routeKind' &&
      key !== 'continuationMode' &&
      key !== 'policy' &&
      key !== 'allowAutoSafeAdditions'
    ) {
      return false;
    }
  }
  return (
    isSafeIdentifier(value.grantId) &&
    typeof value.alias === 'string' &&
    value.alias.trim().length > 0 &&
    value.alias.length <= MAX_ALIAS_LENGTH &&
    typeof value.modelLabel === 'string' &&
    value.modelLabel.trim().length > 0 &&
    value.modelLabel.length <= MAX_MODEL_LABEL_LENGTH &&
    (value.routeKind === undefined || isValidRouteKind(value.routeKind)) &&
    (value.continuationMode === undefined || isValidContinuationMode(value.continuationMode)) &&
    (value.policy === undefined || isValidRoutePolicy(value.policy)) &&
    (value.allowAutoSafeAdditions === undefined ||
      typeof value.allowAutoSafeAdditions === 'boolean')
  );
}

export function isValidChannelOutcome(value: unknown): value is ChannelOutcome {
  if (!isPlainObject(value)) return false;
  if (
    value.version !== CHANNEL_CONTRACT_VERSION ||
    !isSafeIdentifier(value.requestId) ||
    !isPositiveSafeInt(value.editorGeneration) ||
    typeof value.kind !== 'string'
  ) {
    return false;
  }
  const keys = Object.keys(value);
  switch (value.kind) {
    case 'session-list':
      return (
        keys.length === 5 &&
        Array.isArray(value.sessions) &&
        value.sessions.length <= MAX_SESSIONS_LIST_LENGTH &&
        value.sessions.every(isValidAuthorizedSessionAlias)
      );
    case 'selected': {
      for (const key of keys) {
        if (
          key !== 'version' &&
          key !== 'requestId' &&
          key !== 'editorGeneration' &&
          key !== 'kind' &&
          key !== 'bindingId' &&
          key !== 'grantId' &&
          key !== 'alias' &&
          key !== 'modelLabel' &&
          key !== 'routeKind' &&
          key !== 'continuationMode' &&
          key !== 'policy' &&
          key !== 'allowAutoSafeAdditions'
        ) {
          return false;
        }
      }
      return (
        isSafeIdentifier(value.bindingId) &&
        isSafeIdentifier(value.grantId) &&
        typeof value.alias === 'string' &&
        value.alias.trim().length > 0 &&
        value.alias.length <= MAX_ALIAS_LENGTH &&
        typeof value.modelLabel === 'string' &&
        value.modelLabel.trim().length > 0 &&
        value.modelLabel.length <= MAX_MODEL_LABEL_LENGTH &&
        (value.routeKind === undefined || isValidRouteKind(value.routeKind)) &&
        (value.continuationMode === undefined || isValidContinuationMode(value.continuationMode)) &&
        (value.policy === undefined || isValidRoutePolicy(value.policy)) &&
        (value.allowAutoSafeAdditions === undefined ||
          typeof value.allowAutoSafeAdditions === 'boolean')
      );
    }
    case 'status': {
      const validState =
        value.state === 'idle' ||
        value.state === 'running' ||
        value.state === 'paused' ||
        value.state === 'detached';
      if (!validState) return false;
      for (const key of keys) {
        if (
          key !== 'version' &&
          key !== 'requestId' &&
          key !== 'editorGeneration' &&
          key !== 'kind' &&
          key !== 'state' &&
          key !== 'alias' &&
          key !== 'runId' &&
          key !== 'epoch'
        ) {
          return false;
        }
      }
      if (
        value.alias !== undefined &&
        (typeof value.alias !== 'string' || value.alias.length > MAX_ALIAS_LENGTH)
      ) {
        return false;
      }
      if (value.runId !== undefined && !isSafeIdentifier(value.runId)) return false;
      if (value.epoch !== undefined && !isNonNegativeSafeInt(value.epoch)) return false;
      return true;
    }
    case 'detached':
      return keys.length === 5 && isSafeIdentifier(value.bindingId);
    case 'stopped':
      return (
        keys.length === 6 && isSafeIdentifier(value.bindingId) && isSafeIdentifier(value.runId)
      );
    case 'prompt-accepted': {
      for (const key of keys) {
        if (
          key !== 'version' &&
          key !== 'requestId' &&
          key !== 'editorGeneration' &&
          key !== 'kind' &&
          key !== 'bindingId' &&
          key !== 'runId' &&
          key !== 'epoch' &&
          key !== 'userMessageId' &&
          key !== 'assistantMessageId' &&
          key !== 'stage' &&
          key !== 'savedOutcomeKind' &&
          key !== 'terminalOperationId' &&
          key !== 'commitReceiptId' &&
          key !== 'savedReplyHash'
        ) {
          return false;
        }
      }
      const validOutcomeKind =
        value.savedOutcomeKind === undefined ||
        value.savedOutcomeKind === 'answer' ||
        value.savedOutcomeKind === 'refusal' ||
        value.savedOutcomeKind === 'interruption' ||
        value.savedOutcomeKind === 'committed-edit';
      return (
        isSafeIdentifier(value.bindingId) &&
        isSafeIdentifier(value.runId) &&
        isNonNegativeSafeInt(value.epoch) &&
        isSafeIdentifier(value.userMessageId) &&
        isSafeIdentifier(value.assistantMessageId) &&
        (value.stage === 'user-saved' ||
          value.stage === 'dispatch-started' ||
          value.stage === 'reply-saved') &&
        validOutcomeKind &&
        (value.terminalOperationId === undefined || isSafeIdentifier(value.terminalOperationId)) &&
        (value.commitReceiptId === undefined || isSafeIdentifier(value.commitReceiptId)) &&
        (value.savedReplyHash === undefined ||
          (typeof value.savedReplyHash === 'string' &&
            /^[0-9a-f]{16,128}$/i.test(value.savedReplyHash)))
      );
    }
    case 'prompt-completed':
      return (
        keys.length === 9 &&
        isSafeIdentifier(value.bindingId) &&
        isSafeIdentifier(value.runId) &&
        isSafeIdentifier(value.messageId) &&
        typeof value.text === 'string' &&
        value.text.length <= 64_000 &&
        (value.kindDetail === 'answer' || value.kindDetail === 'clarification')
      );
    case 'edit-proposed': {
      const allowed = new Set([
        'version',
        'requestId',
        'editorGeneration',
        'kind',
        'bindingId',
        'runId',
        'proposalId',
        'compositionId',
        'baseBrowserRevision',
        'baseNativeRevision',
        'planDigest',
        'riskLevel',
        'destructive',
        'summary',
        'details',
        'approveLabel',
        'expiresAtMs',
        'userMessageId',
      ]);
      if (!keys.every((k) => allowed.has(k))) return false;
      return (
        isSafeIdentifier(value.bindingId) &&
        isSafeIdentifier(value.runId) &&
        isSafeIdentifier(value.proposalId) &&
        isSafeIdentifier(value.compositionId) &&
        typeof value.baseBrowserRevision === 'string' &&
        value.baseBrowserRevision.length > 0 &&
        value.baseBrowserRevision.length <= 256 &&
        typeof value.baseNativeRevision === 'string' &&
        value.baseNativeRevision.length > 0 &&
        value.baseNativeRevision.length <= 256 &&
        typeof value.planDigest === 'string' &&
        value.planDigest.length > 0 &&
        value.planDigest.length <= 256 &&
        (value.riskLevel === 'safe-addition' ||
          value.riskLevel === 'review-required' ||
          value.riskLevel === 'destructive') &&
        typeof value.destructive === 'boolean' &&
        typeof value.summary === 'string' &&
        value.summary.length > 0 &&
        value.summary.length <= 512 &&
        Array.isArray(value.details) &&
        value.details.length <= 24 &&
        value.details.every((d) => typeof d === 'string' && d.length <= 512) &&
        typeof value.approveLabel === 'string' &&
        value.approveLabel.length > 0 &&
        value.approveLabel.length <= 64 &&
        isPositiveSafeInt(value.expiresAtMs) &&
        isSafeIdentifier(value.userMessageId)
      );
    }
    case 'edit-committed': {
      const allowed = new Set([
        'version',
        'requestId',
        'editorGeneration',
        'kind',
        'bindingId',
        'runId',
        'proposalId',
        'messageId',
        'commitReceiptId',
        'resultingRevision',
        'receiptText',
        'autoApplied',
      ]);
      if (!keys.every((k) => allowed.has(k))) return false;
      return (
        isSafeIdentifier(value.bindingId) &&
        isSafeIdentifier(value.runId) &&
        isSafeIdentifier(value.proposalId) &&
        isSafeIdentifier(value.messageId) &&
        typeof value.commitReceiptId === 'string' &&
        value.commitReceiptId.length > 0 &&
        value.commitReceiptId.length <= 256 &&
        typeof value.resultingRevision === 'string' &&
        value.resultingRevision.length > 0 &&
        value.resultingRevision.length <= 256 &&
        typeof value.receiptText === 'string' &&
        value.receiptText.length > 0 &&
        value.receiptText.length <= 8_000 &&
        typeof value.autoApplied === 'boolean'
      );
    }
    case 'edit-rejected': {
      const allowed = new Set([
        'version',
        'requestId',
        'editorGeneration',
        'kind',
        'bindingId',
        'proposalId',
        'messageId',
        'reason',
        'text',
      ]);
      if (!keys.every((k) => allowed.has(k))) return false;
      return (
        isSafeIdentifier(value.bindingId) &&
        isSafeIdentifier(value.proposalId) &&
        (value.messageId === undefined || isSafeIdentifier(value.messageId)) &&
        (value.reason === 'rejected' ||
          value.reason === 'expired' ||
          value.reason === 'stale' ||
          value.reason === 'cancelled' ||
          value.reason === 'stopped' ||
          value.reason === 'detached' ||
          value.reason === 'conflict') &&
        typeof value.text === 'string' &&
        value.text.length > 0 &&
        value.text.length <= 2_048
      );
    }
    case 'control-result': {
      const allowed = new Set([
        'version',
        'requestId',
        'editorGeneration',
        'kind',
        'bindingId',
        'action',
        'text',
        'updatedModelId',
        'updatedModelLabel',
        'updatedEffort',
        'updatedContinuationMode',
        'updatedAlias',
        'previousDesktopTitle',
        'renameRollbackToken',
        'rollbackStatus',
        'activeGoal',
        'canCompactResetAcp',
        'undoAvailable',
        'undoSummary',
        'undoToken',
        'options',
      ]);
      if (!keys.every((k) => allowed.has(k))) return false;
      const optionsOk =
        value.options === undefined ||
        (Array.isArray(value.options) &&
          value.options.length <= 24 &&
          value.options.every(
            (opt) =>
              isPlainObject(opt) &&
              typeof opt.id === 'string' &&
              opt.id.length > 0 &&
              opt.id.length <= 128 &&
              typeof opt.label === 'string' &&
              opt.label.length > 0 &&
              opt.label.length <= 128 &&
              (opt.active === undefined || typeof opt.active === 'boolean'),
          ));
      return (
        isSafeIdentifier(value.bindingId) &&
        typeof value.action === 'string' &&
        value.action.length > 0 &&
        value.action.length <= 64 &&
        typeof value.text === 'string' &&
        value.text.length <= 32_000 &&
        (value.updatedModelId === undefined ||
          (typeof value.updatedModelId === 'string' && value.updatedModelId.length <= 128)) &&
        (value.updatedModelLabel === undefined ||
          (typeof value.updatedModelLabel === 'string' && value.updatedModelLabel.length <= 128)) &&
        (value.updatedEffort === undefined ||
          (typeof value.updatedEffort === 'string' && value.updatedEffort.length <= 32)) &&
        (value.updatedContinuationMode === undefined ||
          isValidContinuationMode(value.updatedContinuationMode)) &&
        (value.updatedAlias === undefined ||
          (typeof value.updatedAlias === 'string' &&
            value.updatedAlias.length <= MAX_ALIAS_LENGTH)) &&
        (value.previousDesktopTitle === undefined ||
          value.previousDesktopTitle === null ||
          (typeof value.previousDesktopTitle === 'string' &&
            value.previousDesktopTitle.length > 0 &&
            value.previousDesktopTitle.length <= 120)) &&
        (value.renameRollbackToken === undefined ||
          (typeof value.renameRollbackToken === 'string' &&
            value.renameRollbackToken.length > 0 &&
            value.renameRollbackToken.length <= 128)) &&
        (value.rollbackStatus === undefined ||
          value.rollbackStatus === 'reverted' ||
          value.rollbackStatus === 'skipped-newer-rename') &&
        (value.activeGoal === undefined ||
          value.activeGoal === null ||
          (typeof value.activeGoal === 'string' && value.activeGoal.length <= 1_024)) &&
        (value.canCompactResetAcp === undefined || typeof value.canCompactResetAcp === 'boolean') &&
        (value.undoAvailable === undefined || typeof value.undoAvailable === 'boolean') &&
        (value.undoSummary === undefined ||
          (typeof value.undoSummary === 'string' && value.undoSummary.length <= 512)) &&
        (value.undoToken === undefined ||
          (typeof value.undoToken === 'string' &&
            value.undoToken.length > 0 &&
            value.undoToken.length <= 128)) &&
        optionsOk
      );
    }
    case 'refused': {
      const allowed = new Set([
        'version',
        'requestId',
        'editorGeneration',
        'kind',
        'code',
        'message',
        'hostSummary',
      ]);
      if (!keys.every((k) => allowed.has(k))) return false;
      const hostSummaryOk =
        value.hostSummary === undefined ||
        (value.code === 'INTERNAL_ERROR' && isTrustedHostCodingSummary(value.hostSummary));
      return (
        typeof value.code === 'string' &&
        CHANNEL_REFUSAL_CODES.has(value.code as ChannelRefusalCode) &&
        typeof value.message === 'string' &&
        value.message.length <= 512 &&
        hostSummaryOk
      );
    }
    default:
      return false;
  }
}

// ===== Secret & Bot URL Stripping =====

const BOT_TOKEN_PATH_PATTERN = /\/bot\d{5,15}(?::|%3a)[A-Za-z0-9_%-]{10,200}/gi;
const RAW_BOT_TOKEN_PATTERN = /\b\d{5,15}(?::|%3a)[A-Za-z0-9_-]{20,128}\b/gi;
const TELEGRAM_URL_PATTERN = /[a-z][a-z0-9+.-]*:\/\/api\.telegram\.org[^\s"'<>]*/gi;

/**
 * Strips Bot API URLs, Telegram bot tokens (raw and URL-encoded), and any explicitly known
 * secrets or provider credentials before text ever reaches errors, logs, or diagnostics.
 */
export function stripTelegramSecrets(text: string, extraSecrets: readonly string[] = []): string {
  if (text.length === 0) return text;
  let cleaned = redactDiagnosticText(text, extraSecrets);
  cleaned = cleaned.replace(TELEGRAM_URL_PATTERN, REDACTED_SECRET_MARKER);
  cleaned = cleaned.replace(BOT_TOKEN_PATH_PATTERN, `/bot${REDACTED_SECRET_MARKER}`);
  cleaned = cleaned.replace(RAW_BOT_TOKEN_PATTERN, REDACTED_SECRET_MARKER);
  return cleaned;
}

const TRUSTED_HOST_SUMMARY_PREFIX_RE =
  /^(?:Partial edit: |Modified |Updated |No workspace files were modified|Unverified: |Verification failed|Verification passed with skips|Targeted verification passed|Verified \(full\))/;
const UNSAFE_HOST_SUMMARY_PATH_RE =
  /(?:^|[\s"'`(])[A-Za-z]:[\\/][^\s"'`<>|]+|(?:^|[\s"'`(])\\\\[A-Za-z0-9._-]+\\[^\s"'`<>|]+|(?:^|[\s"'`(])(?:\/Users\/|\/home\/|\/var\/|\/etc\/|\/tmp\/|\/private\/|\/root\/|\/opt\/|file:\/\/)/i;
const UNSAFE_HOST_SUMMARY_STACK_RE = /\bat\s+\S+\s*\(/;
const UNSAFE_HOST_SUMMARY_PRIVATE_KEY_RE = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/;
const UNSAFE_HOST_SUMMARY_HIDDEN_TAG_RE =
  /<(?:thinking|system|tool_call|tool_result|internal_prompt|hidden_instruction)\b/i;

/**
 * Validates that a bounded, single-line string conforms to JOY's host-generated coding outcome
 * summary format and contains no control characters, raw secrets, private keys, hidden reasoning
 * tags, absolute host paths, or stack frames.
 */
export function isTrustedHostCodingSummary(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  if (value.length === 0 || value.length > MAX_HOST_SUMMARY_LENGTH) return false;
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return false;
  }
  const trimmed = value.trim();
  if (trimmed.length === 0) return false;
  if (!TRUSTED_HOST_SUMMARY_PREFIX_RE.test(trimmed)) return false;
  if (UNSAFE_HOST_SUMMARY_PATH_RE.test(trimmed)) return false;
  if (UNSAFE_HOST_SUMMARY_STACK_RE.test(trimmed)) return false;
  if (UNSAFE_HOST_SUMMARY_PRIVATE_KEY_RE.test(trimmed)) return false;
  if (UNSAFE_HOST_SUMMARY_HIDDEN_TAG_RE.test(trimmed)) return false;
  if (/\bapi\.telegram\.org\b/i.test(trimmed)) return false;
  if (stripTelegramSecrets(trimmed) !== trimmed) return false;
  return true;
}

/** Validates a Telegram secret handle belongs to the isolated Telegram namespace. */
export function telegramSecretHandleForProfile(profileId: string): string {
  if (!isSafeIdentifier(profileId)) {
    throw new Error('Invalid profile ID for Telegram secret handle.');
  }
  return `${TELEGRAM_SECRET_HANDLE_PREFIX}${profileId}`;
}
