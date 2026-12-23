import { randomBytes } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { isAcpAgentId, type AcpAgentId } from '@joy-media/joy-agent-engine';
import type { AcpAdapterKind, AcpContinuationMode } from './acp-bindings.js';

export type { AcpAdapterKind, AcpContinuationMode };

export const TELEGRAM_JOURNAL_RETENTION_MS = 48 * 60 * 60 * 1000;
export const TELEGRAM_OWNER_LOCK_TTL_MS = 60_000;

export type TelegramJournalStage =
  | 'claimed'
  | 'user-saved'
  | 'dispatch-started'
  | 'reply-saved'
  | 'delivery-uncertain'
  | 'delivered'
  | 'expired'
  | 'rejected'
  | 'interrupted';

export const RESOLVED_JOURNAL_STAGES: ReadonlySet<TelegramJournalStage> = new Set([
  'delivered',
  'expired',
  'rejected',
  'interrupted',
]);

const JOURNAL_STAGE_RANK: Readonly<Record<TelegramJournalStage, number>> = {
  claimed: 1,
  'user-saved': 2,
  'dispatch-started': 3,
  'reply-saved': 4,
  'delivery-uncertain': 5,
  delivered: 6,
  expired: 6,
  rejected: 6,
  interrupted: 6,
};

function resolveMonotonicStage(
  existing: TelegramJournalStage,
  candidate: TelegramJournalStage,
): { readonly stage: TelegramJournalStage; readonly regressed: boolean } {
  if (RESOLVED_JOURNAL_STAGES.has(existing)) {
    return { stage: existing, regressed: existing !== candidate };
  }
  if (JOURNAL_STAGE_RANK[candidate] < JOURNAL_STAGE_RANK[existing]) {
    return { stage: existing, regressed: true };
  }
  return { stage: candidate, regressed: false };
}

export interface TelegramBotConfigRecord {
  readonly profileId: string;
  readonly enabled: boolean;
  readonly paused: boolean;
  readonly pauseReason?: 'manual' | 'local-only';
  readonly localOnly: boolean;
  readonly botId?: string;
  readonly botUsername?: string;
  readonly botFirstName?: string;
  readonly secretHandleId?: string;
  readonly tokenFingerprint?: string;
  readonly grantGeneration: number;
  readonly nextOffset?: number;
  readonly lastPollAt?: string;
  readonly lastUpdateAt?: string;
  readonly ownerLockId?: string;
  readonly ownerLockExpiresAt?: string;
  readonly updatedAt: string;
}

export interface SaveTelegramBotConfigInput {
  readonly profileId: string;
  readonly enabled: boolean;
  readonly paused: boolean;
  readonly pauseReason?: 'manual' | 'local-only';
  readonly botId?: string;
  readonly botUsername?: string;
  readonly botFirstName?: string;
  readonly secretHandleId?: string;
  readonly tokenFingerprint?: string;
}

export interface TelegramPairingRecord {
  readonly profileId: string;
  readonly botId: string;
  readonly pairingId: string;
  readonly chatId: string;
  readonly senderId: string;
  readonly senderLabel: string;
  readonly status: 'confirmed' | 'revoked';
  readonly pairedAt: string;
  readonly revokedAt?: string;
}

export type ApprovedRoutePolicy = 'replies-only' | 'timeline-editing';

export interface ApprovedProviderModelRoute {
  /** Optional for legacy persisted engine grants; never inferred as ACP. */
  readonly engineKind?: 'provider';
  readonly connectionId: string;
  readonly profileId?: string;
  readonly provider: string;
  readonly modelId: string;
  readonly modelLabel: string;
  readonly policy?: ApprovedRoutePolicy;
  /** Desktop ceiling: true only when the desktop owner explicitly allows `/approve auto` for safe additions. */
  readonly allowAutoSafeAdditions?: boolean;
}

export interface ApprovedAcpModelRoute {
  readonly engineKind: 'acp';
  readonly acpAgentId: AcpAgentId;
  readonly adapterKind: AcpAdapterKind;
  readonly modelId: string;
  readonly modelLabel: string;
  readonly effort?: string;
  readonly configGeneration: number;
  /** Opaque binding reference from main (required in 'exact' mode; optional in 'history' mode). */
  readonly bindingRefId?: string;
  readonly bindingRevision?: number;
  readonly continuationMode: AcpContinuationMode;
  readonly policy: ApprovedRoutePolicy;
  /** Desktop ceiling: true only when the desktop owner explicitly allows `/approve auto` for safe additions. */
  readonly allowAutoSafeAdditions?: boolean;
}

export type ApprovedModelRoute = ApprovedProviderModelRoute | ApprovedAcpModelRoute;

const SAFE_ROUTE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const PROVIDER_ROUTE_KEYS: ReadonlySet<string> = new Set([
  'engineKind',
  'connectionId',
  'profileId',
  'provider',
  'modelId',
  'modelLabel',
  'policy',
  'allowAutoSafeAdditions',
]);
const ACP_ROUTE_KEYS: ReadonlySet<string> = new Set([
  'engineKind',
  'acpAgentId',
  'adapterKind',
  'modelId',
  'modelLabel',
  'effort',
  'configGeneration',
  'bindingRefId',
  'bindingRevision',
  'continuationMode',
  'policy',
  'allowAutoSafeAdditions',
]);

function isSafeRouteText(value: unknown, maxLen: number): value is string {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > maxLen) return false;
  if (/[\r\n\t\0]/.test(trimmed)) return false;
  return true;
}

export function isApprovedAcpModelRoute(
  route: ApprovedModelRoute | undefined,
): route is ApprovedAcpModelRoute {
  return route !== undefined && route.engineKind === 'acp';
}

export function isApprovedProviderModelRoute(
  route: ApprovedModelRoute | undefined,
): route is ApprovedProviderModelRoute {
  return route !== undefined && route.engineKind !== 'acp';
}

/**
 * Strictly validates and normalizes an `ApprovedModelRoute` on both read and write.
 * - Parses legacy engine-provider grants without `engineKind` compatibly.
 * - Never infers ACP from a missing `provider` or unknown keys.
 * - Rejects unknown keys, control characters, or cross-field mismatches
 *   (e.g. `continuationMode: 'exact'` without an opaque `bindingRefId` and `bindingRevision`).
 */
export function parseApprovedModelRoute(value: unknown): ApprovedModelRoute | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;
  const rec = value as Record<string, unknown>;
  const keys = Object.keys(rec);

  if (rec['engineKind'] === 'acp') {
    if (!keys.every((k) => ACP_ROUTE_KEYS.has(k))) return undefined;
    if (!isAcpAgentId(rec['acpAgentId'])) return undefined;
    const adapterKind = rec['adapterKind'];
    if (adapterKind !== 'cli-stream-json' && adapterKind !== 'acp-stdio') return undefined;
    if (!isSafeRouteText(rec['modelId'], 128) || !isSafeRouteText(rec['modelLabel'], 128)) {
      return undefined;
    }
    const effort = rec['effort'];
    if (effort !== undefined && !isSafeRouteText(effort, 32)) return undefined;
    const configGeneration = rec['configGeneration'];
    if (
      typeof configGeneration !== 'number' ||
      !Number.isSafeInteger(configGeneration) ||
      configGeneration < 0
    ) {
      return undefined;
    }
    const continuationMode = rec['continuationMode'];
    if (continuationMode !== 'exact' && continuationMode !== 'history') return undefined;
    const acpPolicy = rec['policy'];
    if (acpPolicy !== 'replies-only' && acpPolicy !== 'timeline-editing') return undefined;
    const allowAuto = rec['allowAutoSafeAdditions'];
    if (allowAuto !== undefined && typeof allowAuto !== 'boolean') return undefined;
    if (allowAuto === true && acpPolicy !== 'timeline-editing') return undefined;

    const bindingRefId = rec['bindingRefId'];
    const bindingRevision = rec['bindingRevision'];
    if (
      bindingRefId !== undefined &&
      (typeof bindingRefId !== 'string' || !SAFE_ROUTE_ID_RE.test(bindingRefId))
    ) {
      return undefined;
    }
    if (
      bindingRevision !== undefined &&
      (typeof bindingRevision !== 'number' ||
        !Number.isSafeInteger(bindingRevision) ||
        bindingRevision < 1)
    ) {
      return undefined;
    }
    if (
      continuationMode === 'exact' &&
      (bindingRefId === undefined || bindingRevision === undefined)
    ) {
      return undefined;
    }

    return {
      engineKind: 'acp',
      acpAgentId: rec['acpAgentId'],
      adapterKind,
      modelId: rec['modelId'].trim(),
      modelLabel: rec['modelLabel'].trim(),
      ...(effort !== undefined ? { effort: effort.trim() } : {}),
      configGeneration,
      ...(bindingRefId !== undefined ? { bindingRefId } : {}),
      ...(bindingRevision !== undefined ? { bindingRevision } : {}),
      continuationMode,
      policy: acpPolicy,
      ...(allowAuto === true ? { allowAutoSafeAdditions: true } : {}),
    };
  }

  if (rec['engineKind'] !== undefined && rec['engineKind'] !== 'provider') {
    return undefined;
  }
  if (!keys.every((k) => PROVIDER_ROUTE_KEYS.has(k))) return undefined;
  if (
    !isSafeRouteText(rec['connectionId'], 128) ||
    !isSafeRouteText(rec['provider'], 64) ||
    !isSafeRouteText(rec['modelId'], 128) ||
    !isSafeRouteText(rec['modelLabel'], 128)
  ) {
    return undefined;
  }
  const profileId = rec['profileId'];
  if (profileId !== undefined && !isSafeRouteText(profileId, 128)) return undefined;
  const policy = rec['policy'];
  if (policy !== undefined && policy !== 'replies-only' && policy !== 'timeline-editing') {
    return undefined;
  }
  const allowAuto = rec['allowAutoSafeAdditions'];
  if (allowAuto !== undefined && typeof allowAuto !== 'boolean') return undefined;
  if (allowAuto === true && policy !== 'timeline-editing') return undefined;

  return {
    ...(rec['engineKind'] === 'provider' ? { engineKind: 'provider' as const } : {}),
    connectionId: rec['connectionId'].trim(),
    ...(profileId !== undefined ? { profileId: profileId.trim() } : {}),
    provider: rec['provider'].trim(),
    modelId: rec['modelId'].trim(),
    modelLabel: rec['modelLabel'].trim(),
    ...(policy !== undefined ? { policy } : {}),
    ...(allowAuto === true ? { allowAutoSafeAdditions: true } : {}),
  };
}

export interface TelegramSessionGrantRecord {
  readonly grantId: string;
  readonly profileId: string;
  readonly botId?: string;
  readonly pairingId?: string;
  readonly catalogProjectId: string;
  readonly timelineProjectId: string;
  readonly sessionId: string;
  readonly alias: string;
  readonly approvedRoute: ApprovedModelRoute;
  readonly grantGeneration: number;
  readonly status: 'active' | 'revoked';
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly revokedAt?: string;
}

export interface SaveTelegramSessionGrantInput {
  readonly grantId: string;
  readonly profileId: string;
  readonly catalogProjectId: string;
  readonly timelineProjectId: string;
  readonly sessionId: string;
  readonly alias: string;
  readonly approvedRoute: ApprovedModelRoute;
}

export type TelegramSavedOutcomeKind = 'answer' | 'refusal' | 'interruption' | 'committed-edit';

export type TelegramReconciliationState =
  | 'never-started'
  | 'attempted-unknown'
  | 'saved-answer'
  | 'saved-refusal'
  | 'saved-interruption'
  | 'committed-edit'
  | 'pending-delivery'
  | 'delivery-uncertain'
  | 'delivered'
  | 'deferred-project-unavailable';

export interface TelegramUpdateJournalEntry {
  readonly botId: string;
  readonly updateId: number;
  readonly requestId: string;
  readonly operationId: string;
  readonly catalogProjectId?: string;
  readonly timelineProjectId?: string;
  readonly sessionId?: string;
  readonly userMessageId?: string;
  readonly assistantMessageId?: string;
  readonly terminalOperationId?: string;
  readonly commitReceiptId?: string;
  readonly savedOutcomeKind?: TelegramSavedOutcomeKind;
  readonly reconciliationState?: TelegramReconciliationState;
  readonly autoResubmitBlocked: boolean;
  readonly bindingId?: string;
  readonly grantId?: string;
  readonly stage: TelegramJournalStage;
  readonly disposition?: string;
  readonly acknowledgedParts: number;
  readonly totalParts: number;
  readonly savedReplyHash?: string;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface ClaimUpdateInput {
  readonly botId: string;
  readonly updateId: number;
  readonly requestId: string;
  readonly operationId: string;
  readonly catalogProjectId?: string;
  readonly timelineProjectId?: string;
  readonly sessionId?: string;
  readonly bindingId?: string;
  readonly grantId?: string;
}

export interface UpdateJournalStagePatch {
  readonly stage: TelegramJournalStage;
  readonly disposition?: string;
  readonly catalogProjectId?: string;
  readonly timelineProjectId?: string;
  readonly sessionId?: string;
  readonly userMessageId?: string;
  readonly assistantMessageId?: string;
  readonly terminalOperationId?: string;
  readonly commitReceiptId?: string;
  readonly savedOutcomeKind?: TelegramSavedOutcomeKind;
  readonly reconciliationState?: TelegramReconciliationState;
  readonly autoResubmitBlocked?: boolean;
  readonly bindingId?: string;
  readonly grantId?: string;
  readonly acknowledgedParts?: number;
  readonly totalParts?: number;
  readonly savedReplyHash?: string;
}

export interface ReconcileJournalEntryPatch {
  readonly stage?: TelegramJournalStage;
  readonly disposition?: string;
  readonly userMessageId?: string;
  readonly assistantMessageId?: string;
  readonly terminalOperationId?: string;
  readonly commitReceiptId?: string;
  readonly savedOutcomeKind?: TelegramSavedOutcomeKind;
  readonly reconciliationState: TelegramReconciliationState;
  readonly autoResubmitBlocked?: boolean;
  readonly savedReplyHash?: string;
}

export interface RecordUpdateAndAdvanceOffsetInput {
  readonly profileId: string;
  readonly botId: string;
  readonly updateId: number;
  readonly requestId: string;
  readonly operationId: string;
  readonly catalogProjectId?: string;
  readonly timelineProjectId?: string;
  readonly sessionId?: string;
  readonly stage: TelegramJournalStage;
  readonly disposition?: string;
  readonly userMessageId?: string;
  readonly assistantMessageId?: string;
  readonly terminalOperationId?: string;
  readonly commitReceiptId?: string;
  readonly savedOutcomeKind?: TelegramSavedOutcomeKind;
  readonly reconciliationState?: TelegramReconciliationState;
  readonly autoResubmitBlocked?: boolean;
  readonly bindingId?: string;
  readonly grantId?: string;
  readonly acknowledgedParts?: number;
  readonly totalParts?: number;
  readonly savedReplyHash?: string;
}

export type TelegramEditProposalStatus =
  'pending' | 'approved' | 'rejected' | 'expired' | 'stale' | 'cancelled' | 'committed' | 'failed';

export type TelegramEditProposalDecisionSurface = 'telegram' | 'desktop' | 'system';

export interface TelegramEditProposalRecord {
  readonly proposalId: string;
  readonly profileId: string;
  readonly botId: string;
  readonly updateId: number;
  readonly requestId: string;
  readonly bindingId: string;
  readonly grantId: string;
  readonly pairingId: string;
  readonly grantGeneration: number;
  readonly editorGeneration: number;
  readonly catalogProjectId: string;
  readonly timelineProjectId: string;
  readonly sessionId: string;
  readonly alias: string;
  readonly compositionId: string;
  readonly baseBrowserRevision: string;
  readonly baseNativeRevision: string;
  readonly planDigest: string;
  readonly riskLevel: 'safe-addition' | 'review-required' | 'destructive';
  readonly destructive: boolean;
  readonly summary: string;
  readonly details: readonly string[];
  readonly approveLabel: string;
  readonly status: TelegramEditProposalStatus;
  readonly decisionSurface?: TelegramEditProposalDecisionSurface;
  readonly commitReceiptId?: string;
  readonly resultingRevision?: string;
  readonly terminalMessageId?: string;
  readonly createdAt: string;
  readonly expiresAtMs: number;
  readonly decidedAt?: string;
  readonly updatedAt: string;
}

export interface CreateTelegramEditProposalInput {
  readonly proposalId: string;
  readonly profileId: string;
  readonly botId: string;
  readonly updateId: number;
  readonly requestId: string;
  readonly bindingId: string;
  readonly grantId: string;
  readonly pairingId: string;
  readonly grantGeneration: number;
  readonly editorGeneration: number;
  readonly catalogProjectId: string;
  readonly timelineProjectId: string;
  readonly sessionId: string;
  readonly alias: string;
  readonly compositionId: string;
  readonly baseBrowserRevision: string;
  readonly baseNativeRevision: string;
  readonly planDigest: string;
  readonly riskLevel: 'safe-addition' | 'review-required' | 'destructive';
  readonly destructive: boolean;
  readonly summary: string;
  readonly details: readonly string[];
  readonly approveLabel: string;
  readonly expiresAtMs: number;
}

export interface SqliteTelegramStateStoreOptions {
  readonly now?: () => string;
  readonly nowMs?: () => number;
}

interface BotConfigRow {
  readonly profile_id: string;
  readonly enabled: number;
  readonly paused: number;
  readonly pause_reason?: string | null;
  readonly local_only?: number | null;
  readonly bot_id: string | null;
  readonly bot_username: string | null;
  readonly bot_first_name: string | null;
  readonly secret_handle_id: string | null;
  readonly token_fingerprint: string | null;
  readonly grant_generation: number;
  readonly next_offset: number | null;
  readonly last_poll_at: string | null;
  readonly last_update_at?: string | null;
  readonly owner_lock_id: string | null;
  readonly owner_lock_expires_at: string | null;
  readonly updated_at: string;
}

interface PairingRow {
  readonly profile_id: string;
  readonly bot_id: string;
  readonly pairing_id?: string | null;
  readonly chat_id: string;
  readonly sender_id: string;
  readonly sender_label: string;
  readonly status: 'confirmed' | 'revoked';
  readonly paired_at: string;
  readonly revoked_at: string | null;
}

interface SessionGrantRow {
  readonly grant_id: string;
  readonly profile_id: string;
  readonly bot_id?: string | null;
  readonly pairing_id?: string | null;
  readonly catalog_project_id: string;
  readonly timeline_project_id: string;
  readonly session_id: string;
  readonly alias: string;
  readonly approved_route_json: string;
  readonly grant_generation: number;
  readonly status: 'active' | 'revoked';
  readonly created_at: string;
  readonly updated_at: string;
  readonly revoked_at: string | null;
}

interface JournalRow {
  readonly bot_id: string;
  readonly update_id: number;
  readonly request_id: string;
  readonly operation_id: string;
  readonly catalog_project_id?: string | null;
  readonly timeline_project_id?: string | null;
  readonly session_id?: string | null;
  readonly user_message_id: string | null;
  readonly assistant_message_id: string | null;
  readonly terminal_operation_id?: string | null;
  readonly commit_receipt_id?: string | null;
  readonly saved_outcome_kind?: TelegramSavedOutcomeKind | null;
  readonly reconciliation_state?: TelegramReconciliationState | null;
  readonly auto_resubmit_blocked?: number | null;
  readonly binding_id: string | null;
  readonly grant_id: string | null;
  readonly stage: TelegramJournalStage;
  readonly disposition: string | null;
  readonly acknowledged_parts: number;
  readonly total_parts: number;
  readonly saved_reply_hash: string | null;
  readonly created_at: string;
  readonly updated_at: string;
}

interface EditProposalRow {
  readonly proposal_id: string;
  readonly profile_id: string;
  readonly bot_id: string;
  readonly update_id: number;
  readonly request_id: string;
  readonly binding_id: string;
  readonly grant_id: string;
  readonly pairing_id: string;
  readonly grant_generation: number;
  readonly editor_generation: number;
  readonly catalog_project_id: string;
  readonly timeline_project_id: string;
  readonly session_id: string;
  readonly alias: string;
  readonly composition_id: string;
  readonly base_browser_revision: string;
  readonly base_native_revision: string;
  readonly plan_digest: string;
  readonly risk_level: 'safe-addition' | 'review-required' | 'destructive';
  readonly destructive: number;
  readonly summary: string;
  readonly details_json: string;
  readonly approve_label: string;
  readonly status: TelegramEditProposalStatus;
  readonly decision_surface: TelegramEditProposalDecisionSurface | null;
  readonly commit_receipt_id: string | null;
  readonly resulting_revision: string | null;
  readonly terminal_message_id: string | null;
  readonly created_at: string;
  readonly expires_at_ms: number;
  readonly decided_at: string | null;
  readonly updated_at: string;
}

/**
 * Creates the additive desktop-local Telegram gateway tables inside the profile SQLite database
 * (strictly outside portable projects). Never stores bot tokens or raw Telegram payloads.
 */
export function ensureTelegramStateSchema(db: DatabaseSync): void {
  db.exec(
    `CREATE TABLE IF NOT EXISTS telegram_bot_config (
       profile_id TEXT PRIMARY KEY,
       enabled INTEGER NOT NULL DEFAULT 0,
       paused INTEGER NOT NULL DEFAULT 0,
       pause_reason TEXT,
       local_only INTEGER NOT NULL DEFAULT 0,
       bot_id TEXT,
       bot_username TEXT,
       bot_first_name TEXT,
       secret_handle_id TEXT,
       token_fingerprint TEXT,
       grant_generation INTEGER NOT NULL DEFAULT 1,
       next_offset INTEGER,
       last_poll_at TEXT,
       last_update_at TEXT,
       owner_lock_id TEXT,
       owner_lock_expires_at TEXT,
       updated_at TEXT NOT NULL
     )`,
  );
  for (const ddl of [
    'ALTER TABLE telegram_bot_config ADD COLUMN owner_lock_expires_at TEXT;',
    'ALTER TABLE telegram_bot_config ADD COLUMN local_only INTEGER NOT NULL DEFAULT 0;',
    'ALTER TABLE telegram_bot_config ADD COLUMN pause_reason TEXT;',
    'ALTER TABLE telegram_bot_config ADD COLUMN last_update_at TEXT;',
  ]) {
    try {
      db.exec(ddl);
    } catch {
      // Column already exists
    }
  }
  db.exec(
    `CREATE TABLE IF NOT EXISTS telegram_pairing (
       profile_id TEXT PRIMARY KEY,
       bot_id TEXT NOT NULL,
       pairing_id TEXT,
       chat_id TEXT NOT NULL,
       sender_id TEXT NOT NULL,
       sender_label TEXT NOT NULL,
       status TEXT NOT NULL,
       paired_at TEXT NOT NULL,
       revoked_at TEXT
     )`,
  );
  try {
    db.exec('ALTER TABLE telegram_pairing ADD COLUMN pairing_id TEXT;');
  } catch {
    // Column already exists
  }
  db.exec(
    `CREATE TABLE IF NOT EXISTS telegram_session_grants (
       grant_id TEXT PRIMARY KEY,
       profile_id TEXT NOT NULL,
       bot_id TEXT,
       pairing_id TEXT,
       catalog_project_id TEXT NOT NULL,
       timeline_project_id TEXT NOT NULL,
       session_id TEXT NOT NULL,
       alias TEXT NOT NULL,
       approved_route_json TEXT NOT NULL,
       grant_generation INTEGER NOT NULL,
       status TEXT NOT NULL,
       created_at TEXT NOT NULL,
       updated_at TEXT NOT NULL,
       revoked_at TEXT
     )`,
  );
  for (const ddl of [
    'ALTER TABLE telegram_session_grants ADD COLUMN bot_id TEXT;',
    'ALTER TABLE telegram_session_grants ADD COLUMN pairing_id TEXT;',
  ]) {
    try {
      db.exec(ddl);
    } catch {
      // Column already exists
    }
  }
  // Invalidate any legacy active grants whose owner (bot_id + pairing_id) cannot be proved.
  db.exec(
    `UPDATE telegram_session_grants
        SET status = 'revoked',
            revoked_at = COALESCE(revoked_at, updated_at)
      WHERE status = 'active'
        AND (pairing_id IS NULL OR pairing_id = '' OR bot_id IS NULL OR bot_id = '')`,
  );
  db.exec(
    `CREATE INDEX IF NOT EXISTS idx_telegram_grants_profile_project
       ON telegram_session_grants (profile_id, catalog_project_id, timeline_project_id, status)`,
  );
  db.exec(
    `CREATE INDEX IF NOT EXISTS idx_telegram_grants_owner
       ON telegram_session_grants (profile_id, bot_id, pairing_id, status)`,
  );
  db.exec(
    `CREATE TABLE IF NOT EXISTS telegram_update_journal (
       bot_id TEXT NOT NULL,
       update_id INTEGER NOT NULL,
       request_id TEXT NOT NULL,
       operation_id TEXT NOT NULL,
       catalog_project_id TEXT,
       timeline_project_id TEXT,
       session_id TEXT,
       user_message_id TEXT,
       assistant_message_id TEXT,
       terminal_operation_id TEXT,
       commit_receipt_id TEXT,
       saved_outcome_kind TEXT,
       reconciliation_state TEXT,
       auto_resubmit_blocked INTEGER NOT NULL DEFAULT 0,
       binding_id TEXT,
       grant_id TEXT,
       stage TEXT NOT NULL,
       disposition TEXT,
       acknowledged_parts INTEGER NOT NULL DEFAULT 0,
       total_parts INTEGER NOT NULL DEFAULT 0,
       saved_reply_hash TEXT,
       created_at TEXT NOT NULL,
       updated_at TEXT NOT NULL,
       PRIMARY KEY (bot_id, update_id)
     )`,
  );
  for (const ddl of [
    'ALTER TABLE telegram_update_journal ADD COLUMN catalog_project_id TEXT;',
    'ALTER TABLE telegram_update_journal ADD COLUMN timeline_project_id TEXT;',
    'ALTER TABLE telegram_update_journal ADD COLUMN session_id TEXT;',
    'ALTER TABLE telegram_update_journal ADD COLUMN terminal_operation_id TEXT;',
    'ALTER TABLE telegram_update_journal ADD COLUMN commit_receipt_id TEXT;',
    'ALTER TABLE telegram_update_journal ADD COLUMN saved_outcome_kind TEXT;',
    'ALTER TABLE telegram_update_journal ADD COLUMN reconciliation_state TEXT;',
    'ALTER TABLE telegram_update_journal ADD COLUMN auto_resubmit_blocked INTEGER NOT NULL DEFAULT 0;',
  ]) {
    try {
      db.exec(ddl);
    } catch {
      // Column already exists
    }
  }
  db.exec(
    `CREATE INDEX IF NOT EXISTS idx_telegram_journal_stage_updated
       ON telegram_update_journal (stage, updated_at)`,
  );
  db.exec(
    `CREATE INDEX IF NOT EXISTS idx_telegram_journal_reconcile
       ON telegram_update_journal (bot_id, reconciliation_state, catalog_project_id)`,
  );
  db.exec(
    `CREATE TABLE IF NOT EXISTS telegram_edit_proposals (
       proposal_id TEXT PRIMARY KEY,
       profile_id TEXT NOT NULL,
       bot_id TEXT NOT NULL,
       update_id INTEGER NOT NULL,
       request_id TEXT NOT NULL,
       binding_id TEXT NOT NULL,
       grant_id TEXT NOT NULL,
       pairing_id TEXT NOT NULL,
       grant_generation INTEGER NOT NULL,
       editor_generation INTEGER NOT NULL,
       catalog_project_id TEXT NOT NULL,
       timeline_project_id TEXT NOT NULL,
       session_id TEXT NOT NULL,
       alias TEXT NOT NULL,
       composition_id TEXT NOT NULL,
       base_browser_revision TEXT NOT NULL,
       base_native_revision TEXT NOT NULL,
       plan_digest TEXT NOT NULL,
       risk_level TEXT NOT NULL,
       destructive INTEGER NOT NULL,
       summary TEXT NOT NULL,
       details_json TEXT NOT NULL,
       approve_label TEXT NOT NULL,
       status TEXT NOT NULL,
       decision_surface TEXT,
       commit_receipt_id TEXT,
       resulting_revision TEXT,
       terminal_message_id TEXT,
       created_at TEXT NOT NULL,
       expires_at_ms INTEGER NOT NULL,
       decided_at TEXT,
       updated_at TEXT NOT NULL
     )`,
  );
  db.exec(
    `CREATE INDEX IF NOT EXISTS idx_telegram_proposals_profile_status
       ON telegram_edit_proposals (profile_id, status, grant_id, binding_id)`,
  );
}

function botConfigFromRow(row: BotConfigRow): TelegramBotConfigRecord {
  const pauseReason =
    row.pause_reason === 'manual' || row.pause_reason === 'local-only'
      ? row.pause_reason
      : undefined;
  return {
    profileId: row.profile_id,
    enabled: row.enabled === 1,
    paused: row.paused === 1,
    ...(pauseReason !== undefined ? { pauseReason } : {}),
    localOnly: row.local_only === 1,
    ...(row.bot_id !== null ? { botId: row.bot_id } : {}),
    ...(row.bot_username !== null ? { botUsername: row.bot_username } : {}),
    ...(row.bot_first_name !== null ? { botFirstName: row.bot_first_name } : {}),
    ...(row.secret_handle_id !== null ? { secretHandleId: row.secret_handle_id } : {}),
    ...(row.token_fingerprint !== null ? { tokenFingerprint: row.token_fingerprint } : {}),
    grantGeneration: row.grant_generation,
    ...(row.next_offset !== null ? { nextOffset: row.next_offset } : {}),
    ...(row.last_poll_at !== null ? { lastPollAt: row.last_poll_at } : {}),
    ...(row.last_update_at !== undefined && row.last_update_at !== null
      ? { lastUpdateAt: row.last_update_at }
      : {}),
    ...(row.owner_lock_id !== null ? { ownerLockId: row.owner_lock_id } : {}),
    ...(row.owner_lock_expires_at !== null
      ? { ownerLockExpiresAt: row.owner_lock_expires_at }
      : {}),
    updatedAt: row.updated_at,
  };
}

function pairingFromRow(row: PairingRow): TelegramPairingRecord {
  return {
    profileId: row.profile_id,
    botId: row.bot_id,
    pairingId: row.pairing_id ?? '',
    chatId: row.chat_id,
    senderId: row.sender_id,
    senderLabel: row.sender_label,
    status: row.status,
    pairedAt: row.paired_at,
    ...(row.revoked_at !== null ? { revokedAt: row.revoked_at } : {}),
  };
}

function grantFromRow(row: SessionGrantRow): TelegramSessionGrantRecord | undefined {
  let raw: unknown;
  try {
    raw = JSON.parse(row.approved_route_json);
  } catch {
    return undefined;
  }
  const parsed = parseApprovedModelRoute(raw);
  if (parsed === undefined) return undefined;
  return {
    grantId: row.grant_id,
    profileId: row.profile_id,
    ...(row.bot_id !== undefined && row.bot_id !== null && row.bot_id.length > 0
      ? { botId: row.bot_id }
      : {}),
    ...(row.pairing_id !== undefined && row.pairing_id !== null && row.pairing_id.length > 0
      ? { pairingId: row.pairing_id }
      : {}),
    catalogProjectId: row.catalog_project_id,
    timelineProjectId: row.timeline_project_id,
    sessionId: row.session_id,
    alias: row.alias,
    approvedRoute: parsed,
    grantGeneration: row.grant_generation,
    status: row.status,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    ...(row.revoked_at !== null ? { revokedAt: row.revoked_at } : {}),
  };
}

function journalFromRow(row: JournalRow): TelegramUpdateJournalEntry {
  return {
    botId: row.bot_id,
    updateId: row.update_id,
    requestId: row.request_id,
    operationId: row.operation_id,
    ...(row.catalog_project_id !== undefined && row.catalog_project_id !== null
      ? { catalogProjectId: row.catalog_project_id }
      : {}),
    ...(row.timeline_project_id !== undefined && row.timeline_project_id !== null
      ? { timelineProjectId: row.timeline_project_id }
      : {}),
    ...(row.session_id !== undefined && row.session_id !== null
      ? { sessionId: row.session_id }
      : {}),
    ...(row.user_message_id !== null ? { userMessageId: row.user_message_id } : {}),
    ...(row.assistant_message_id !== null ? { assistantMessageId: row.assistant_message_id } : {}),
    ...(row.terminal_operation_id !== undefined && row.terminal_operation_id !== null
      ? { terminalOperationId: row.terminal_operation_id }
      : {}),
    ...(row.commit_receipt_id !== undefined && row.commit_receipt_id !== null
      ? { commitReceiptId: row.commit_receipt_id }
      : {}),
    ...(row.saved_outcome_kind !== undefined && row.saved_outcome_kind !== null
      ? { savedOutcomeKind: row.saved_outcome_kind }
      : {}),
    ...(row.reconciliation_state !== undefined && row.reconciliation_state !== null
      ? { reconciliationState: row.reconciliation_state }
      : {}),
    autoResubmitBlocked: row.auto_resubmit_blocked === 1,
    ...(row.binding_id !== null ? { bindingId: row.binding_id } : {}),
    ...(row.grant_id !== null ? { grantId: row.grant_id } : {}),
    stage: row.stage,
    ...(row.disposition !== null ? { disposition: row.disposition } : {}),
    acknowledgedParts: row.acknowledged_parts,
    totalParts: row.total_parts,
    ...(row.saved_reply_hash !== null ? { savedReplyHash: row.saved_reply_hash } : {}),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function editProposalFromRow(row: EditProposalRow): TelegramEditProposalRecord {
  let details: readonly string[] = [];
  try {
    const parsed = JSON.parse(row.details_json);
    if (Array.isArray(parsed)) {
      details = parsed.filter((item): item is string => typeof item === 'string');
    }
  } catch {
    details = [];
  }
  return {
    proposalId: row.proposal_id,
    profileId: row.profile_id,
    botId: row.bot_id,
    updateId: row.update_id,
    requestId: row.request_id,
    bindingId: row.binding_id,
    grantId: row.grant_id,
    pairingId: row.pairing_id,
    grantGeneration: row.grant_generation,
    editorGeneration: row.editor_generation,
    catalogProjectId: row.catalog_project_id,
    timelineProjectId: row.timeline_project_id,
    sessionId: row.session_id,
    alias: row.alias,
    compositionId: row.composition_id,
    baseBrowserRevision: row.base_browser_revision,
    baseNativeRevision: row.base_native_revision,
    planDigest: row.plan_digest,
    riskLevel: row.risk_level,
    destructive: row.destructive === 1,
    summary: row.summary,
    details,
    approveLabel: row.approve_label,
    status: row.status,
    ...(row.decision_surface !== null ? { decisionSurface: row.decision_surface } : {}),
    ...(row.commit_receipt_id !== null ? { commitReceiptId: row.commit_receipt_id } : {}),
    ...(row.resulting_revision !== null ? { resultingRevision: row.resulting_revision } : {}),
    ...(row.terminal_message_id !== null ? { terminalMessageId: row.terminal_message_id } : {}),
    createdAt: row.created_at,
    expiresAtMs: row.expires_at_ms,
    ...(row.decided_at !== null ? { decidedAt: row.decided_at } : {}),
    updatedAt: row.updated_at,
  };
}

export class SqliteTelegramStateStore {
  private readonly db: DatabaseSync;
  private readonly now: () => string;
  private readonly nowMs: () => number;

  constructor(db: DatabaseSync, options: SqliteTelegramStateStoreOptions = {}) {
    this.db = db;
    this.nowMs = options.nowMs ?? (() => Date.now());
    this.now = options.now ?? (() => new Date(this.nowMs()).toISOString());
    ensureTelegramStateSchema(this.db);
  }

  private runInTransaction<T>(fn: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = fn();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  // ===== Bot Config Metadata =====

  getBotConfig(profileId: string): TelegramBotConfigRecord | undefined {
    const row = this.db
      .prepare('SELECT * FROM telegram_bot_config WHERE profile_id = ?')
      .get(profileId) as BotConfigRow | undefined;
    return row === undefined ? undefined : botConfigFromRow(row);
  }

  saveBotConfig(input: SaveTelegramBotConfigInput): TelegramBotConfigRecord {
    const ts = this.now();
    return this.runInTransaction(() => {
      const existing = this.getBotConfig(input.profileId);
      const localOnly = existing?.localOnly === true ? 1 : 0;
      const pauseReason = input.paused
        ? (input.pauseReason ?? existing?.pauseReason ?? 'manual')
        : null;
      const grantGeneration = existing?.grantGeneration ?? 1;
      const nextOffset = existing?.nextOffset ?? null;
      const lastPollAt = existing?.lastPollAt ?? null;
      const lastUpdateAt = existing?.lastUpdateAt ?? null;
      const ownerLockId = existing?.ownerLockId ?? null;
      const ownerLockExpiresAt = existing?.ownerLockExpiresAt ?? null;
      this.db
        .prepare(
          `INSERT OR REPLACE INTO telegram_bot_config
             (profile_id, enabled, paused, pause_reason, local_only, bot_id, bot_username, bot_first_name,
              secret_handle_id, token_fingerprint, grant_generation, next_offset,
              last_poll_at, last_update_at, owner_lock_id, owner_lock_expires_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          input.profileId,
          input.enabled ? 1 : 0,
          input.paused ? 1 : 0,
          pauseReason,
          localOnly,
          input.botId ?? null,
          input.botUsername ?? null,
          input.botFirstName ?? null,
          input.secretHandleId ?? null,
          input.tokenFingerprint ?? null,
          grantGeneration,
          nextOffset,
          lastPollAt,
          lastUpdateAt,
          ownerLockId,
          ownerLockExpiresAt,
          ts,
        );
      return this.getBotConfig(input.profileId)!;
    });
  }

  setLocalOnly(profileId: string, localOnly: boolean): TelegramBotConfigRecord {
    const ts = this.now();
    return this.runInTransaction(() => {
      const existing = this.getBotConfig(profileId);
      if (existing === undefined) {
        this.db
          .prepare(
            `INSERT INTO telegram_bot_config
               (profile_id, enabled, paused, pause_reason, local_only, grant_generation, updated_at)
             VALUES (?, 0, 0, NULL, ?, 1, ?)`,
          )
          .run(profileId, localOnly ? 1 : 0, ts);
        return this.getBotConfig(profileId)!;
      }
      if (localOnly) {
        // When blocking an active enabled bot for local-only policy, mark it policy-suspended
        // (`paused = 1, pause_reason = 'local-only'`) while preserving an existing manual pause
        // and never implicitly enabling a disconnected bot.
        const nextPaused = existing.enabled ? 1 : existing.paused ? 1 : 0;
        const nextPauseReason = existing.paused
          ? (existing.pauseReason ?? 'manual')
          : existing.enabled
            ? 'local-only'
            : null;
        this.db
          .prepare(
            `UPDATE telegram_bot_config
                SET local_only = 1, paused = ?, pause_reason = ?, updated_at = ?
              WHERE profile_id = ?`,
          )
          .run(nextPaused, nextPauseReason, ts, profileId);
      } else {
        // Leaving local-only clears the policy flag while keeping paused/pause_reason intact so
        // an enabled bot is explicitly resumable and a manual pause is never auto-reactivated.
        this.db
          .prepare(
            `UPDATE telegram_bot_config
                SET local_only = 0, updated_at = ?
              WHERE profile_id = ?`,
          )
          .run(ts, profileId);
      }
      return this.getBotConfig(profileId)!;
    });
  }

  setPaused(
    profileId: string,
    paused: boolean,
    reason: 'manual' | 'local-only' = 'manual',
  ): TelegramBotConfigRecord | undefined {
    const ts = this.now();
    this.db
      .prepare(
        'UPDATE telegram_bot_config SET paused = ?, pause_reason = ?, updated_at = ? WHERE profile_id = ?',
      )
      .run(paused ? 1 : 0, paused ? reason : null, ts, profileId);
    return this.getBotConfig(profileId);
  }

  setEnabled(profileId: string, enabled: boolean): TelegramBotConfigRecord | undefined {
    const ts = this.now();
    this.db
      .prepare('UPDATE telegram_bot_config SET enabled = ?, updated_at = ? WHERE profile_id = ?')
      .run(enabled ? 1 : 0, ts, profileId);
    return this.getBotConfig(profileId);
  }

  setNextOffset(profileId: string, nextOffset: number | undefined): void {
    const ts = this.now();
    if (nextOffset === undefined) {
      this.db
        .prepare(
          'UPDATE telegram_bot_config SET next_offset = NULL, last_update_at = NULL, updated_at = ? WHERE profile_id = ?',
        )
        .run(ts, profileId);
      return;
    }
    this.db
      .prepare(
        'UPDATE telegram_bot_config SET next_offset = ?, last_poll_at = ?, last_update_at = ?, updated_at = ? WHERE profile_id = ?',
      )
      .run(nextOffset, ts, ts, ts, profileId);
  }

  touchPollTimestamp(profileId: string): void {
    const ts = this.now();
    this.db
      .prepare(
        'UPDATE telegram_bot_config SET last_poll_at = ?, updated_at = ? WHERE profile_id = ?',
      )
      .run(ts, ts, profileId);
  }

  /**
   * Replaces bot token/identity: revokes existing pairing and all active session grants,
   * clears poll offset, and increments grant_generation atomically.
   */
  rotateBotConfig(input: {
    readonly profileId: string;
    readonly botId: string;
    readonly botUsername?: string;
    readonly botFirstName: string;
    readonly secretHandleId: string;
    readonly tokenFingerprint: string;
    readonly enabled?: boolean;
  }): TelegramBotConfigRecord {
    const ts = this.now();
    return this.runInTransaction(() => {
      const existing = this.getBotConfig(input.profileId);
      const localOnly = existing?.localOnly === true ? 1 : 0;
      const nextGen = (existing?.grantGeneration ?? 0) + 1;
      this.db
        .prepare(
          `INSERT OR REPLACE INTO telegram_bot_config
             (profile_id, enabled, paused, pause_reason, local_only, bot_id, bot_username, bot_first_name,
              secret_handle_id, token_fingerprint, grant_generation, next_offset,
              last_poll_at, last_update_at, owner_lock_id, owner_lock_expires_at, updated_at)
           VALUES (?, ?, 0, NULL, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, ?, ?, ?)`,
        )
        .run(
          input.profileId,
          input.enabled === true ? 1 : 0,
          localOnly,
          input.botId,
          input.botUsername ?? null,
          input.botFirstName,
          input.secretHandleId,
          input.tokenFingerprint,
          nextGen,
          existing?.ownerLockId ?? null,
          existing?.ownerLockExpiresAt ?? null,
          ts,
        );
      this.db
        .prepare(
          `UPDATE telegram_pairing SET status = 'revoked', revoked_at = ?
            WHERE profile_id = ? AND status = 'confirmed'`,
        )
        .run(ts, input.profileId);
      this.db
        .prepare(
          `UPDATE telegram_session_grants SET status = 'revoked', revoked_at = ?, updated_at = ?
            WHERE profile_id = ? AND status = 'active'`,
        )
        .run(ts, ts, input.profileId);
      return this.getBotConfig(input.profileId)!;
    });
  }

  /**
   * Full local disconnect: disables bot, revokes pairing & grants, bumps grant_generation,
   * clears secret handle reference, poll offset, and owner lock. Project conversations untouched.
   */
  disconnectBot(profileId: string): TelegramBotConfigRecord {
    const ts = this.now();
    return this.runInTransaction(() => {
      const existing = this.getBotConfig(profileId);
      const localOnly = existing?.localOnly === true ? 1 : 0;
      const nextGen = (existing?.grantGeneration ?? 0) + 1;
      this.db
        .prepare(
          `INSERT OR REPLACE INTO telegram_bot_config
             (profile_id, enabled, paused, pause_reason, local_only, bot_id, bot_username, bot_first_name,
              secret_handle_id, token_fingerprint, grant_generation, next_offset,
              last_poll_at, last_update_at, owner_lock_id, owner_lock_expires_at, updated_at)
           VALUES (?, 0, 0, NULL, ?, NULL, NULL, NULL, NULL, NULL, ?, NULL, NULL, NULL, NULL, NULL, ?)`,
        )
        .run(profileId, localOnly, nextGen, ts);
      this.db
        .prepare(
          `UPDATE telegram_pairing SET status = 'revoked', revoked_at = ?
            WHERE profile_id = ? AND status = 'confirmed'`,
        )
        .run(ts, profileId);
      this.db
        .prepare(
          `UPDATE telegram_session_grants SET status = 'revoked', revoked_at = ?, updated_at = ?
            WHERE profile_id = ? AND status = 'active'`,
        )
        .run(ts, ts, profileId);
      return this.getBotConfig(profileId)!;
    });
  }

  isOwnerLockHeldByOther(profileId: string, ownerLockId: string): boolean {
    const existing = this.getBotConfig(profileId);
    if (existing?.ownerLockId === undefined || existing.ownerLockId === ownerLockId) {
      return false;
    }
    if (existing.ownerLockExpiresAt === undefined) {
      return false;
    }
    const expiresMs = Date.parse(existing.ownerLockExpiresAt);
    return Number.isFinite(expiresMs) && expiresMs > this.nowMs();
  }

  acquireOwnerLock(
    profileId: string,
    ownerLockId: string,
    ttlMs = TELEGRAM_OWNER_LOCK_TTL_MS,
  ): boolean {
    const ts = this.now();
    const expiresIso = new Date(this.nowMs() + ttlMs).toISOString();
    return this.runInTransaction(() => {
      const existing = this.getBotConfig(profileId);
      if (existing === undefined) return false;
      if (existing.ownerLockId !== undefined && existing.ownerLockId !== ownerLockId) {
        const existingExpires =
          existing.ownerLockExpiresAt !== undefined
            ? Date.parse(existing.ownerLockExpiresAt)
            : Number.NaN;
        if (Number.isFinite(existingExpires) && existingExpires > this.nowMs()) {
          return false;
        }
      }
      this.db
        .prepare(
          'UPDATE telegram_bot_config SET owner_lock_id = ?, owner_lock_expires_at = ?, updated_at = ? WHERE profile_id = ?',
        )
        .run(ownerLockId, expiresIso, ts, profileId);
      return true;
    });
  }

  renewOwnerLock(
    profileId: string,
    ownerLockId: string,
    ttlMs = TELEGRAM_OWNER_LOCK_TTL_MS,
  ): boolean {
    const ts = this.now();
    const expiresIso = new Date(this.nowMs() + ttlMs).toISOString();
    return this.runInTransaction(() => {
      const existing = this.getBotConfig(profileId);
      if (existing === undefined || existing.ownerLockId !== ownerLockId) return false;
      this.db
        .prepare(
          'UPDATE telegram_bot_config SET owner_lock_expires_at = ?, updated_at = ? WHERE profile_id = ?',
        )
        .run(expiresIso, ts, profileId);
      return true;
    });
  }

  releaseOwnerLock(profileId: string, ownerLockId: string): boolean {
    const ts = this.now();
    return this.runInTransaction(() => {
      const existing = this.getBotConfig(profileId);
      if (existing === undefined || existing.ownerLockId !== ownerLockId) return false;
      this.db
        .prepare(
          'UPDATE telegram_bot_config SET owner_lock_id = NULL, owner_lock_expires_at = NULL, updated_at = ? WHERE profile_id = ?',
        )
        .run(ts, profileId);
      return true;
    });
  }

  // ===== Pairing =====

  savePairing(input: {
    readonly profileId: string;
    readonly botId: string;
    readonly chatId: string;
    readonly senderId: string;
    readonly senderLabel: string;
    readonly pairingId?: string;
  }): TelegramPairingRecord {
    const ts = this.now();
    const pairingId =
      input.pairingId !== undefined && input.pairingId.trim().length > 0
        ? input.pairingId.trim()
        : `pair_${randomBytes(12).toString('base64url')}`;
    return this.runInTransaction(() => {
      // Atomically revoke all prior active session grants and bump grant_generation on every
      // new or replaced pairing so a newly confirmed account (or re-paired account) never
      // inherits previously shared conversations.
      this.db
        .prepare(
          `UPDATE telegram_session_grants
              SET status = 'revoked', revoked_at = ?, updated_at = ?
            WHERE profile_id = ? AND status = 'active'`,
        )
        .run(ts, ts, input.profileId);
      this.db
        .prepare(
          `UPDATE telegram_bot_config
              SET grant_generation = grant_generation + 1, updated_at = ?
            WHERE profile_id = ?`,
        )
        .run(ts, input.profileId);
      this.db
        .prepare(
          `INSERT OR REPLACE INTO telegram_pairing
             (profile_id, bot_id, pairing_id, chat_id, sender_id, sender_label, status, paired_at, revoked_at)
           VALUES (?, ?, ?, ?, ?, ?, 'confirmed', ?, NULL)`,
        )
        .run(
          input.profileId,
          input.botId,
          pairingId,
          input.chatId,
          input.senderId,
          input.senderLabel,
          ts,
        );
      return this.getActivePairing(input.profileId, input.botId)!;
    });
  }

  getActivePairing(profileId: string, botId: string): TelegramPairingRecord | undefined {
    const row = this.db
      .prepare(
        `SELECT * FROM telegram_pairing
          WHERE profile_id = ?
            AND bot_id = ?
            AND status = 'confirmed'
            AND pairing_id IS NOT NULL
            AND pairing_id != ''`,
      )
      .get(profileId, botId) as PairingRow | undefined;
    return row === undefined ? undefined : pairingFromRow(row);
  }

  revokePairing(profileId: string): boolean {
    const ts = this.now();
    return this.runInTransaction(() => {
      const res = this.db
        .prepare(
          `UPDATE telegram_pairing SET status = 'revoked', revoked_at = ?
            WHERE profile_id = ? AND status = 'confirmed'`,
        )
        .run(ts, profileId);
      this.db
        .prepare(
          `UPDATE telegram_session_grants
              SET status = 'revoked', revoked_at = ?, updated_at = ?
            WHERE profile_id = ? AND status = 'active'`,
        )
        .run(ts, ts, profileId);
      this.db
        .prepare(
          'UPDATE telegram_bot_config SET grant_generation = grant_generation + 1, updated_at = ? WHERE profile_id = ?',
        )
        .run(ts, profileId);
      return Number(res.changes) > 0;
    });
  }

  // ===== Session Grants =====

  saveSessionGrant(input: SaveTelegramSessionGrantInput): TelegramSessionGrantRecord {
    const validatedRoute = parseApprovedModelRoute(input.approvedRoute);
    if (validatedRoute === undefined) {
      throw new Error('Invalid or ambiguous approved model route for Telegram session grant.');
    }
    const ts = this.now();
    return this.runInTransaction(() => {
      const config = this.getBotConfig(input.profileId);
      const botId = config?.botId;
      const activePairing =
        botId !== undefined ? this.getActivePairing(input.profileId, botId) : undefined;
      if (
        botId === undefined ||
        activePairing === undefined ||
        activePairing.pairingId.length === 0
      ) {
        throw new Error('Cannot share a session without a confirmed Telegram pairing.');
      }
      let grantGeneration = config?.grantGeneration ?? 1;
      const existingSameId = this.getSessionGrant(input.grantId);
      if (existingSameId !== undefined) {
        if (existingSameId.status !== 'active') {
          throw new Error(
            'Cannot reuse a revoked Telegram grant ID; issue an explicit fresh grant ID.',
          );
        }
        const oldPolicy = existingSameId.approvedRoute.policy ?? 'replies-only';
        const newPolicy = validatedRoute.policy ?? 'replies-only';
        const oldAuto = existingSameId.approvedRoute.allowAutoSafeAdditions === true;
        const newAuto = validatedRoute.allowAutoSafeAdditions === true;
        if (oldPolicy !== newPolicy || oldAuto !== newAuto) {
          throw new Error(
            'Changing Telegram share permissions requires an explicit fresh grant ID.',
          );
        }
      }
      // Revoke any prior active grant for the same (profile, catalogProject, timelineProject, session)
      // so duplicate active grants cannot accumulate for one conversation. When replacing/upgrading
      // an existing active grant, bump grant_generation so a fresh selection is required on Telegram.
      const replacedRes = this.db
        .prepare(
          `UPDATE telegram_session_grants
              SET status = 'revoked', revoked_at = ?, updated_at = ?
            WHERE profile_id = ?
              AND catalog_project_id = ?
              AND timeline_project_id = ?
              AND session_id = ?
              AND grant_id != ?
              AND status = 'active'`,
        )
        .run(
          ts,
          ts,
          input.profileId,
          input.catalogProjectId,
          input.timelineProjectId,
          input.sessionId,
          input.grantId,
        );
      if (Number(replacedRes.changes) > 0) {
        this.db
          .prepare(
            'UPDATE telegram_bot_config SET grant_generation = grant_generation + 1, updated_at = ? WHERE profile_id = ?',
          )
          .run(ts, input.profileId);
        grantGeneration += 1;
      }
      this.db
        .prepare(
          `INSERT OR REPLACE INTO telegram_session_grants
             (grant_id, profile_id, bot_id, pairing_id, catalog_project_id, timeline_project_id, session_id,
              alias, approved_route_json, grant_generation, status, created_at, updated_at, revoked_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, NULL)`,
        )
        .run(
          input.grantId,
          input.profileId,
          botId,
          activePairing.pairingId,
          input.catalogProjectId,
          input.timelineProjectId,
          input.sessionId,
          input.alias,
          JSON.stringify(validatedRoute),
          grantGeneration,
          ts,
          ts,
        );
      return this.getSessionGrant(input.grantId)!;
    });
  }

  /**
   * Promotes an active `history`-mode ACP session grant in place to `exact` mode once a real
   * verified upstream binding (`bindingRefId` + `bindingRevision >= 1`) is persisted in SQLite.
   * Deliberately preserves `grant_generation` so the live Telegram binding is NOT detached.
   */
  promoteAcpGrantToExact(
    profileId: string,
    grantId: string,
    promotion: {
      readonly bindingRefId: string;
      readonly bindingRevision: number;
      readonly modelId?: string | undefined;
    },
  ): TelegramSessionGrantRecord | undefined {
    if (
      typeof promotion.bindingRefId !== 'string' ||
      !SAFE_ROUTE_ID_RE.test(promotion.bindingRefId) ||
      !Number.isSafeInteger(promotion.bindingRevision) ||
      promotion.bindingRevision < 1
    ) {
      return undefined;
    }
    return this.runInTransaction(() => {
      const existing = this.getActiveGrantForCurrentPairing(profileId, grantId);
      if (existing === undefined || !isApprovedAcpModelRoute(existing.approvedRoute)) {
        return undefined;
      }
      const nextModelId =
        promotion.modelId !== undefined && isSafeRouteText(promotion.modelId, 128)
          ? promotion.modelId.trim()
          : existing.approvedRoute.modelId;
      const candidateRoute: ApprovedAcpModelRoute = {
        ...existing.approvedRoute,
        modelId: nextModelId,
        continuationMode: 'exact',
        bindingRefId: promotion.bindingRefId,
        bindingRevision: promotion.bindingRevision,
      };
      const validated = parseApprovedModelRoute(candidateRoute);
      if (validated === undefined || !isApprovedAcpModelRoute(validated)) {
        return undefined;
      }
      const ts = this.now();
      this.db
        .prepare(
          `UPDATE telegram_session_grants
             SET approved_route_json = ?, updated_at = ?
           WHERE grant_id = ?
             AND profile_id = ?
             AND status = 'active'`,
        )
        .run(JSON.stringify(validated), ts, grantId, profileId);
      return this.getActiveGrantForCurrentPairing(profileId, grantId);
    });
  }

  /**
   * Persists an explicit `/title` rename onto the exact active session grant for the current pairing.
   * Leaves all unrelated grants untouched and returns `undefined` if the grant is missing/revoked.
   */
  updateGrantAlias(
    profileId: string,
    grantId: string,
    alias: string,
  ): TelegramSessionGrantRecord | undefined {
    const trimmed = alias
      .replace(/[\r\n\t]+/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 64);
    if (trimmed.length === 0) return undefined;
    return this.runInTransaction(() => {
      const existing = this.getActiveGrantForCurrentPairing(profileId, grantId);
      if (existing === undefined) return undefined;
      const ts = this.now();
      const res = this.db
        .prepare(
          `UPDATE telegram_session_grants
              SET alias = ?, updated_at = ?
            WHERE grant_id = ?
              AND profile_id = ?
              AND status = 'active'`,
        )
        .run(trimmed, ts, grantId, profileId);
      if (res.changes !== 1) return undefined;
      return this.getActiveGrantForCurrentPairing(profileId, grantId);
    });
  }

  /**
   * Updates modelId, modelLabel, or effort on an active grant strictly within the SAME provider or
   * ACP harness (never changes engineKind, acpAgentId, provider, profileId, or connectionId).
   */
  updateGrantModelOrEffort(
    profileId: string,
    grantId: string,
    patch: {
      readonly modelId?: string;
      readonly modelLabel?: string;
      readonly effort?: string;
      readonly continuationMode?: 'exact' | 'history';
    },
  ): TelegramSessionGrantRecord | undefined {
    return this.runInTransaction(() => {
      const existing = this.getActiveGrantForCurrentPairing(profileId, grantId);
      if (existing === undefined) return undefined;
      const nextModelId =
        patch.modelId !== undefined && isSafeRouteText(patch.modelId, 128)
          ? patch.modelId.trim()
          : existing.approvedRoute.modelId;
      const nextModelLabel =
        patch.modelLabel !== undefined && isSafeRouteText(patch.modelLabel, 128)
          ? patch.modelLabel.trim()
          : existing.approvedRoute.modelLabel;
      let candidateRoute: ApprovedModelRoute;
      if (isApprovedAcpModelRoute(existing.approvedRoute)) {
        const modelChanged =
          nextModelId.toLowerCase() !== existing.approvedRoute.modelId.toLowerCase();
        const nextMode =
          patch.continuationMode ??
          (modelChanged ? 'history' : existing.approvedRoute.continuationMode);
        const nextEffort =
          patch.effort !== undefined && isSafeRouteText(patch.effort, 32)
            ? patch.effort.trim()
            : existing.approvedRoute.effort;
        candidateRoute = {
          engineKind: 'acp',
          acpAgentId: existing.approvedRoute.acpAgentId,
          adapterKind: existing.approvedRoute.adapterKind,
          modelId: nextModelId,
          modelLabel: nextModelLabel,
          ...(nextEffort !== undefined ? { effort: nextEffort } : {}),
          configGeneration: existing.approvedRoute.configGeneration,
          ...(!modelChanged && existing.approvedRoute.bindingRefId !== undefined
            ? { bindingRefId: existing.approvedRoute.bindingRefId }
            : {}),
          ...(!modelChanged && existing.approvedRoute.bindingRevision !== undefined
            ? { bindingRevision: existing.approvedRoute.bindingRevision }
            : {}),
          continuationMode: nextMode,
          policy: existing.approvedRoute.policy,
          ...(existing.approvedRoute.allowAutoSafeAdditions === true
            ? { allowAutoSafeAdditions: true }
            : {}),
        };
      } else {
        candidateRoute = {
          ...existing.approvedRoute,
          modelId: nextModelId,
          modelLabel: nextModelLabel,
        };
      }
      const validated = parseApprovedModelRoute(candidateRoute);
      if (validated === undefined) return undefined;
      const ts = this.now();
      this.db
        .prepare(
          `UPDATE telegram_session_grants
             SET approved_route_json = ?, updated_at = ?
           WHERE grant_id = ?
             AND profile_id = ?
             AND status = 'active'`,
        )
        .run(JSON.stringify(validated), ts, grantId, profileId);
      return this.getActiveGrantForCurrentPairing(profileId, grantId);
    });
  }

  getSessionGrant(grantId: string): TelegramSessionGrantRecord | undefined {
    const row = this.db
      .prepare('SELECT * FROM telegram_session_grants WHERE grant_id = ?')
      .get(grantId) as SessionGrantRow | undefined;
    return row === undefined ? undefined : grantFromRow(row);
  }

  getActiveGrantForCurrentPairing(
    profileId: string,
    grantId: string,
  ): TelegramSessionGrantRecord | undefined {
    const config = this.getBotConfig(profileId);
    if (config?.botId === undefined) return undefined;
    const activePairing = this.getActivePairing(profileId, config.botId);
    if (activePairing === undefined) return undefined;
    const row = this.db
      .prepare(
        `SELECT * FROM telegram_session_grants
          WHERE grant_id = ?
            AND profile_id = ?
            AND bot_id = ?
            AND pairing_id = ?
            AND status = 'active'`,
      )
      .get(grantId, profileId, config.botId, activePairing.pairingId) as
      SessionGrantRow | undefined;
    return row === undefined ? undefined : grantFromRow(row);
  }

  listActiveGrants(profileId: string): readonly TelegramSessionGrantRecord[] {
    const config = this.getBotConfig(profileId);
    if (config?.botId === undefined) return [];
    const activePairing = this.getActivePairing(profileId, config.botId);
    if (activePairing === undefined) return [];
    const rows = this.db
      .prepare(
        `SELECT * FROM telegram_session_grants
          WHERE profile_id = ?
            AND bot_id = ?
            AND pairing_id = ?
            AND status = 'active'
          ORDER BY created_at ASC`,
      )
      .all(
        profileId,
        config.botId,
        activePairing.pairingId,
      ) as unknown as readonly SessionGrantRow[];
    return rows.map(grantFromRow).filter((g): g is TelegramSessionGrantRecord => g !== undefined);
  }

  listActiveGrantsForProject(
    profileId: string,
    catalogProjectId: string,
    timelineProjectId: string,
  ): readonly TelegramSessionGrantRecord[] {
    const config = this.getBotConfig(profileId);
    if (config?.botId === undefined) return [];
    const activePairing = this.getActivePairing(profileId, config.botId);
    if (activePairing === undefined) return [];
    const rows = this.db
      .prepare(
        `SELECT * FROM telegram_session_grants
          WHERE profile_id = ?
            AND bot_id = ?
            AND pairing_id = ?
            AND catalog_project_id = ?
            AND timeline_project_id = ?
            AND status = 'active'
          ORDER BY created_at ASC`,
      )
      .all(
        profileId,
        config.botId,
        activePairing.pairingId,
        catalogProjectId,
        timelineProjectId,
      ) as unknown as readonly SessionGrantRow[];
    return rows.map(grantFromRow).filter((g): g is TelegramSessionGrantRecord => g !== undefined);
  }

  revokeSessionGrant(profileId: string, grantId: string): boolean {
    const ts = this.now();
    return this.runInTransaction(() => {
      const res = this.db
        .prepare(
          `UPDATE telegram_session_grants
              SET status = 'revoked', revoked_at = ?, updated_at = ?
            WHERE profile_id = ? AND grant_id = ? AND status = 'active'`,
        )
        .run(ts, ts, profileId, grantId);
      if (Number(res.changes) > 0) {
        this.db
          .prepare(
            'UPDATE telegram_bot_config SET grant_generation = grant_generation + 1, updated_at = ? WHERE profile_id = ?',
          )
          .run(ts, profileId);
        return true;
      }
      return false;
    });
  }

  // ===== Update Journal & Transactional Offset =====

  getJournalEntry(botId: string, updateId: number): TelegramUpdateJournalEntry | undefined {
    const row = this.db
      .prepare('SELECT * FROM telegram_update_journal WHERE bot_id = ? AND update_id = ?')
      .get(botId, updateId) as JournalRow | undefined;
    return row === undefined ? undefined : journalFromRow(row);
  }

  listUnresolvedJournalEntries(botId: string): readonly TelegramUpdateJournalEntry[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM telegram_update_journal
          WHERE bot_id = ?
            AND stage NOT IN ('delivered', 'expired', 'rejected', 'interrupted')
          ORDER BY update_id ASC`,
      )
      .all(botId) as unknown as readonly JournalRow[];
    return rows.map(journalFromRow);
  }

  /**
   * Lists journal rows eligible for exact project-store reconciliation:
   * - any non-terminal row, OR
   * - any interrupted / delivery-uncertain row whose project-store reconciliation has not yet
   *   confirmed a final state (e.g., `deferred-project-unavailable`, `attempted-unknown`, or legacy null).
   */
  listReconcilableJournalEntries(
    botId: string,
    projectScope?: { readonly catalogProjectId?: string; readonly timelineProjectId?: string },
  ): readonly TelegramUpdateJournalEntry[] {
    const baseSql = `SELECT * FROM telegram_update_journal
      WHERE bot_id = ?
        AND (
          stage NOT IN ('delivered', 'expired', 'rejected', 'interrupted')
          OR (
            stage IN ('interrupted', 'delivery-uncertain')
            AND (
              reconciliation_state IS NULL
              OR reconciliation_state IN ('deferred-project-unavailable', 'attempted-unknown', 'pending-delivery', 'delivery-uncertain')
            )
          )
        )`;
    if (projectScope?.catalogProjectId) {
      const rows = this.db
        .prepare(
          `${baseSql} AND (catalog_project_id = ? OR catalog_project_id IS NULL) ORDER BY update_id ASC`,
        )
        .all(botId, projectScope.catalogProjectId) as unknown as readonly JournalRow[];
      return rows.map(journalFromRow);
    }
    const rows = this.db
      .prepare(`${baseSql} ORDER BY update_id ASC`)
      .all(botId) as unknown as readonly JournalRow[];
    return rows.map(journalFromRow);
  }

  listPendingDeliveryJournalEntries(
    botId: string,
    grantId?: string,
  ): readonly TelegramUpdateJournalEntry[] {
    if (grantId !== undefined) {
      const rows = this.db
        .prepare(
          `SELECT * FROM telegram_update_journal
            WHERE bot_id = ?
              AND grant_id = ?
              AND reconciliation_state IN ('pending-delivery', 'delivery-uncertain')
              AND assistant_message_id IS NOT NULL
            ORDER BY update_id DESC`,
        )
        .all(botId, grantId) as unknown as readonly JournalRow[];
      return rows.map(journalFromRow);
    }
    const rows = this.db
      .prepare(
        `SELECT * FROM telegram_update_journal
          WHERE bot_id = ?
            AND reconciliation_state IN ('pending-delivery', 'delivery-uncertain')
            AND assistant_message_id IS NOT NULL
          ORDER BY update_id DESC`,
      )
      .all(botId) as unknown as readonly JournalRow[];
    return rows.map(journalFromRow);
  }

  claimUpdate(input: ClaimUpdateInput): {
    readonly inserted: boolean;
    readonly entry: TelegramUpdateJournalEntry;
  } {
    const ts = this.now();
    return this.runInTransaction(() => {
      const existing = this.getJournalEntry(input.botId, input.updateId);
      if (existing !== undefined) {
        return { inserted: false, entry: existing };
      }
      this.db
        .prepare(
          `INSERT INTO telegram_update_journal
             (bot_id, update_id, request_id, operation_id,
              catalog_project_id, timeline_project_id, session_id,
              user_message_id, assistant_message_id, terminal_operation_id, commit_receipt_id,
              saved_outcome_kind, reconciliation_state, auto_resubmit_blocked,
              binding_id, grant_id, stage, disposition, acknowledged_parts, total_parts,
              saved_reply_hash, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, NULL, NULL, NULL, 0, ?, ?, 'claimed', NULL, 0, 0, NULL, ?, ?)`,
        )
        .run(
          input.botId,
          input.updateId,
          input.requestId,
          input.operationId,
          input.catalogProjectId ?? null,
          input.timelineProjectId ?? null,
          input.sessionId ?? null,
          input.bindingId ?? null,
          input.grantId ?? null,
          ts,
          ts,
        );
      return { inserted: true, entry: this.getJournalEntry(input.botId, input.updateId)! };
    });
  }

  updateJournalStage(
    botId: string,
    updateId: number,
    patch: UpdateJournalStagePatch,
  ): TelegramUpdateJournalEntry | undefined {
    const ts = this.now();
    return this.runInTransaction(() => {
      const existing = this.getJournalEntry(botId, updateId);
      if (existing === undefined) return undefined;
      const { stage: nextStage, regressed } = resolveMonotonicStage(existing.stage, patch.stage);
      const nextDisposition = regressed
        ? (existing.disposition ?? null)
        : (patch.disposition ?? existing.disposition ?? null);
      const nextReconciliationState = regressed
        ? (existing.reconciliationState ?? null)
        : (patch.reconciliationState ?? existing.reconciliationState ?? null);
      const nextAckParts = regressed
        ? existing.acknowledgedParts
        : Math.max(
            existing.acknowledgedParts,
            patch.acknowledgedParts ?? existing.acknowledgedParts,
          );
      const nextTotalParts = regressed
        ? existing.totalParts
        : Math.max(existing.totalParts, patch.totalParts ?? existing.totalParts);
      const nextAutoBlocked =
        existing.autoResubmitBlocked || (!regressed && patch.autoResubmitBlocked === true) ? 1 : 0;
      this.db
        .prepare(
          `UPDATE telegram_update_journal
              SET stage = ?,
                  disposition = ?,
                  catalog_project_id = ?,
                  timeline_project_id = ?,
                  session_id = ?,
                  user_message_id = ?,
                  assistant_message_id = ?,
                  terminal_operation_id = ?,
                  commit_receipt_id = ?,
                  saved_outcome_kind = ?,
                  reconciliation_state = ?,
                  auto_resubmit_blocked = ?,
                  binding_id = ?,
                  grant_id = ?,
                  acknowledged_parts = ?,
                  total_parts = ?,
                  saved_reply_hash = ?,
                  updated_at = ?
            WHERE bot_id = ? AND update_id = ?`,
        )
        .run(
          nextStage,
          nextDisposition,
          patch.catalogProjectId ?? existing.catalogProjectId ?? null,
          patch.timelineProjectId ?? existing.timelineProjectId ?? null,
          patch.sessionId ?? existing.sessionId ?? null,
          patch.userMessageId ?? existing.userMessageId ?? null,
          patch.assistantMessageId ?? existing.assistantMessageId ?? null,
          patch.terminalOperationId ?? existing.terminalOperationId ?? null,
          patch.commitReceiptId ?? existing.commitReceiptId ?? null,
          patch.savedOutcomeKind ?? existing.savedOutcomeKind ?? null,
          nextReconciliationState,
          nextAutoBlocked,
          patch.bindingId ?? existing.bindingId ?? null,
          patch.grantId ?? existing.grantId ?? null,
          nextAckParts,
          nextTotalParts,
          patch.savedReplyHash ?? existing.savedReplyHash ?? null,
          ts,
          botId,
          updateId,
        );
      return this.getJournalEntry(botId, updateId);
    });
  }

  /**
   * Explicitly records verified project-store reconciliation facts on a journal entry.
   * Never regresses a `delivered` entry and never removes previously recorded message IDs or hashes.
   */
  reconcileJournalEntry(
    botId: string,
    updateId: number,
    patch: ReconcileJournalEntryPatch,
  ): TelegramUpdateJournalEntry | undefined {
    const ts = this.now();
    return this.runInTransaction(() => {
      const existing = this.getJournalEntry(botId, updateId);
      if (existing === undefined) return undefined;
      if (existing.stage === 'delivered') {
        if (existing.reconciliationState === 'delivered') return existing;
        this.db
          .prepare(
            `UPDATE telegram_update_journal
                SET reconciliation_state = 'delivered',
                    saved_outcome_kind = COALESCE(saved_outcome_kind, ?),
                    saved_reply_hash = COALESCE(saved_reply_hash, ?),
                    updated_at = ?
              WHERE bot_id = ? AND update_id = ?`,
          )
          .run(patch.savedOutcomeKind ?? null, patch.savedReplyHash ?? null, ts, botId, updateId);
        return this.getJournalEntry(botId, updateId);
      }
      const nextStage = patch.stage ?? existing.stage;
      const nextAutoBlocked =
        existing.autoResubmitBlocked || patch.autoResubmitBlocked === true ? 1 : 0;
      this.db
        .prepare(
          `UPDATE telegram_update_journal
              SET stage = ?,
                  disposition = ?,
                  user_message_id = ?,
                  assistant_message_id = ?,
                  terminal_operation_id = ?,
                  commit_receipt_id = ?,
                  saved_outcome_kind = ?,
                  reconciliation_state = ?,
                  auto_resubmit_blocked = ?,
                  saved_reply_hash = ?,
                  updated_at = ?
            WHERE bot_id = ? AND update_id = ?`,
        )
        .run(
          nextStage,
          patch.disposition ?? existing.disposition ?? null,
          patch.userMessageId ?? existing.userMessageId ?? null,
          patch.assistantMessageId ?? existing.assistantMessageId ?? null,
          patch.terminalOperationId ?? existing.terminalOperationId ?? null,
          patch.commitReceiptId ?? existing.commitReceiptId ?? null,
          patch.savedOutcomeKind ?? existing.savedOutcomeKind ?? null,
          patch.reconciliationState,
          nextAutoBlocked,
          patch.savedReplyHash ?? existing.savedReplyHash ?? null,
          ts,
          botId,
          updateId,
        );
      return this.getJournalEntry(botId, updateId);
    });
  }

  /**
   * Atomically persists a confirmed update disposition AND advances `next_offset` to
   * `updateId + 1` in one SQLite transaction so crashes cannot lose dispositions or skip updates.
   * Enforces monotonic stage progression so later/terminal stages never regress to earlier stages.
   */
  recordUpdateAndAdvanceOffset(
    input: RecordUpdateAndAdvanceOffsetInput,
  ): TelegramUpdateJournalEntry {
    const ts = this.now();
    return this.runInTransaction(() => {
      const existing = this.getJournalEntry(input.botId, input.updateId);
      if (existing === undefined) {
        this.db
          .prepare(
            `INSERT INTO telegram_update_journal
               (bot_id, update_id, request_id, operation_id,
                catalog_project_id, timeline_project_id, session_id,
                user_message_id, assistant_message_id, terminal_operation_id, commit_receipt_id,
                saved_outcome_kind, reconciliation_state, auto_resubmit_blocked,
                binding_id, grant_id, stage, disposition, acknowledged_parts, total_parts,
                saved_reply_hash, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            input.botId,
            input.updateId,
            input.requestId,
            input.operationId,
            input.catalogProjectId ?? null,
            input.timelineProjectId ?? null,
            input.sessionId ?? null,
            input.userMessageId ?? null,
            input.assistantMessageId ?? null,
            input.terminalOperationId ?? null,
            input.commitReceiptId ?? null,
            input.savedOutcomeKind ?? null,
            input.reconciliationState ?? null,
            input.autoResubmitBlocked === true ? 1 : 0,
            input.bindingId ?? null,
            input.grantId ?? null,
            input.stage,
            input.disposition ?? null,
            input.acknowledgedParts ?? 0,
            input.totalParts ?? 0,
            input.savedReplyHash ?? null,
            ts,
            ts,
          );
      } else {
        const { stage: nextStage, regressed } = resolveMonotonicStage(existing.stage, input.stage);
        const nextDisposition = regressed
          ? (existing.disposition ?? null)
          : (input.disposition ?? existing.disposition ?? null);
        const nextAckParts = Math.max(
          existing.acknowledgedParts,
          input.acknowledgedParts ?? existing.acknowledgedParts,
        );
        const nextTotalParts = Math.max(
          existing.totalParts,
          input.totalParts ?? existing.totalParts,
        );
        const nextAutoBlocked =
          existing.autoResubmitBlocked || input.autoResubmitBlocked === true ? 1 : 0;
        this.db
          .prepare(
            `UPDATE telegram_update_journal
                SET stage = ?,
                    disposition = ?,
                    catalog_project_id = ?,
                    timeline_project_id = ?,
                    session_id = ?,
                    user_message_id = ?,
                    assistant_message_id = ?,
                    terminal_operation_id = ?,
                    commit_receipt_id = ?,
                    saved_outcome_kind = ?,
                    reconciliation_state = ?,
                    auto_resubmit_blocked = ?,
                    binding_id = ?,
                    grant_id = ?,
                    acknowledged_parts = ?,
                    total_parts = ?,
                    saved_reply_hash = ?,
                    updated_at = ?
              WHERE bot_id = ? AND update_id = ?`,
          )
          .run(
            nextStage,
            nextDisposition,
            input.catalogProjectId ?? existing.catalogProjectId ?? null,
            input.timelineProjectId ?? existing.timelineProjectId ?? null,
            input.sessionId ?? existing.sessionId ?? null,
            input.userMessageId ?? existing.userMessageId ?? null,
            input.assistantMessageId ?? existing.assistantMessageId ?? null,
            input.terminalOperationId ?? existing.terminalOperationId ?? null,
            input.commitReceiptId ?? existing.commitReceiptId ?? null,
            input.savedOutcomeKind ?? existing.savedOutcomeKind ?? null,
            input.reconciliationState ?? existing.reconciliationState ?? null,
            nextAutoBlocked,
            input.bindingId ?? existing.bindingId ?? null,
            input.grantId ?? existing.grantId ?? null,
            nextAckParts,
            nextTotalParts,
            input.savedReplyHash ?? existing.savedReplyHash ?? null,
            ts,
            input.botId,
            input.updateId,
          );
      }

      this.db
        .prepare(
          `UPDATE telegram_bot_config
              SET next_offset = CASE
                    WHEN next_offset IS NULL OR next_offset < ? THEN ?
                    ELSE next_offset
                  END,
                  last_poll_at = ?,
                  last_update_at = ?,
                  updated_at = ?
            WHERE profile_id = ?`,
        )
        .run(input.updateId + 1, input.updateId + 1, ts, ts, ts, input.profileId);

      return this.getJournalEntry(input.botId, input.updateId)!;
    });
  }

  /**
   * Prunes resolved deduplication entries older than `retentionMs` (default 48h)
   * while strictly retaining unresolved entries until reconciled.
   */
  pruneExpiredJournal(retentionMs = TELEGRAM_JOURNAL_RETENTION_MS): number {
    const cutoffIso = new Date(this.nowMs() - retentionMs).toISOString();
    const res = this.db
      .prepare(
        `DELETE FROM telegram_update_journal
          WHERE stage IN ('delivered', 'expired', 'rejected', 'interrupted')
            AND updated_at < ?`,
      )
      .run(cutoffIso);
    return Number(res.changes);
  }

  // ===== Durable Edit Proposals (Atomic Dual-Surface Decision Lock) =====

  createEditProposal(input: CreateTelegramEditProposalInput): TelegramEditProposalRecord {
    const ts = this.now();
    return this.runInTransaction(() => {
      this.db
        .prepare(
          `INSERT INTO telegram_edit_proposals
             (proposal_id, profile_id, bot_id, update_id, request_id, binding_id, grant_id,
              pairing_id, grant_generation, editor_generation, catalog_project_id,
              timeline_project_id, session_id, alias, composition_id, base_browser_revision,
              base_native_revision, plan_digest, risk_level, destructive, summary, details_json,
              approve_label, status, decision_surface, commit_receipt_id, resulting_revision,
              terminal_message_id, created_at, expires_at_ms, decided_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', NULL, NULL, NULL, NULL, ?, ?, NULL, ?)`,
        )
        .run(
          input.proposalId,
          input.profileId,
          input.botId,
          input.updateId,
          input.requestId,
          input.bindingId,
          input.grantId,
          input.pairingId,
          input.grantGeneration,
          input.editorGeneration,
          input.catalogProjectId,
          input.timelineProjectId,
          input.sessionId,
          input.alias,
          input.compositionId,
          input.baseBrowserRevision,
          input.baseNativeRevision,
          input.planDigest,
          input.riskLevel,
          input.destructive ? 1 : 0,
          input.summary,
          JSON.stringify(input.details),
          input.approveLabel,
          ts,
          input.expiresAtMs,
          ts,
        );
      return this.getEditProposal(input.proposalId)!;
    });
  }

  getEditProposal(proposalId: string): TelegramEditProposalRecord | undefined {
    const row = this.db
      .prepare('SELECT * FROM telegram_edit_proposals WHERE proposal_id = ?')
      .get(proposalId) as EditProposalRow | undefined;
    return row === undefined ? undefined : editProposalFromRow(row);
  }

  listPendingEditProposals(
    profileId: string,
    filter?: { readonly grantId?: string; readonly bindingId?: string; readonly botId?: string },
  ): readonly TelegramEditProposalRecord[] {
    const clauses = ['profile_id = ?', "status = 'pending'"];
    const params: (string | number)[] = [profileId];
    if (filter?.grantId !== undefined) {
      clauses.push('grant_id = ?');
      params.push(filter.grantId);
    }
    if (filter?.bindingId !== undefined) {
      clauses.push('binding_id = ?');
      params.push(filter.bindingId);
    }
    if (filter?.botId !== undefined) {
      clauses.push('bot_id = ?');
      params.push(filter.botId);
    }
    const rows = this.db
      .prepare(
        `SELECT * FROM telegram_edit_proposals WHERE ${clauses.join(' AND ')} ORDER BY created_at DESC`,
      )
      .all(...params) as unknown as readonly EditProposalRow[];
    return rows.map(editProposalFromRow);
  }

  /**
   * Single atomic `pending -> decided` transition shared by Telegram callbacks and desktop UI.
   * Guarantees at most ONE surface can win a race on a proposal.
   */
  decideEditProposal(
    proposalId: string,
    nextStatus: 'approved' | 'rejected' | 'expired' | 'stale' | 'cancelled',
    decisionSurface: TelegramEditProposalDecisionSurface,
  ):
    | { readonly ok: true; readonly proposal: TelegramEditProposalRecord }
    | { readonly ok: false; readonly current?: TelegramEditProposalRecord } {
    const ts = this.now();
    return this.runInTransaction(() => {
      const existing = this.getEditProposal(proposalId);
      if (existing === undefined || existing.status !== 'pending') {
        return { ok: false, ...(existing !== undefined ? { current: existing } : {}) };
      }
      if (nextStatus === 'approved' && this.nowMs() > existing.expiresAtMs) {
        this.db
          .prepare(
            `UPDATE telegram_edit_proposals
                SET status = 'expired', decision_surface = 'system', decided_at = ?, updated_at = ?
              WHERE proposal_id = ? AND status = 'pending'`,
          )
          .run(ts, ts, proposalId);
        const expired = this.getEditProposal(proposalId);
        return { ok: false, ...(expired !== undefined ? { current: expired } : {}) };
      }
      const res = this.db
        .prepare(
          `UPDATE telegram_edit_proposals
              SET status = ?, decision_surface = ?, decided_at = ?, updated_at = ?
            WHERE proposal_id = ? AND status = 'pending'`,
        )
        .run(nextStatus, decisionSurface, ts, ts, proposalId);
      if (Number(res.changes) !== 1) {
        const current = this.getEditProposal(proposalId);
        return { ok: false, ...(current !== undefined ? { current } : {}) };
      }
      return { ok: true, proposal: this.getEditProposal(proposalId)! };
    });
  }

  completeEditProposal(
    proposalId: string,
    patch: {
      readonly status: 'committed' | 'failed' | 'stale' | 'rejected';
      readonly commitReceiptId?: string;
      readonly resultingRevision?: string;
      readonly terminalMessageId?: string;
    },
  ): TelegramEditProposalRecord | undefined {
    const ts = this.now();
    return this.runInTransaction(() => {
      const existing = this.getEditProposal(proposalId);
      if (existing === undefined) return undefined;
      if (existing.status === 'committed') return existing;
      this.db
        .prepare(
          `UPDATE telegram_edit_proposals
              SET status = ?,
                  commit_receipt_id = COALESCE(?, commit_receipt_id),
                  resulting_revision = COALESCE(?, resulting_revision),
                  terminal_message_id = COALESCE(?, terminal_message_id),
                  updated_at = ?
            WHERE proposal_id = ?`,
        )
        .run(
          patch.status,
          patch.commitReceiptId ?? null,
          patch.resultingRevision ?? null,
          patch.terminalMessageId ?? null,
          ts,
          proposalId,
        );
      return this.getEditProposal(proposalId);
    });
  }

  invalidatePendingEditProposals(
    profileId: string,
    reason: 'expired' | 'cancelled' | 'stale',
    filter?: { readonly grantId?: string; readonly bindingId?: string; readonly botId?: string },
  ): number {
    const ts = this.now();
    const clauses = ['profile_id = ?', "status = 'pending'"];
    const whereParams: (string | number)[] = [profileId];
    if (filter?.grantId !== undefined) {
      clauses.push('grant_id = ?');
      whereParams.push(filter.grantId);
    }
    if (filter?.bindingId !== undefined) {
      clauses.push('binding_id = ?');
      whereParams.push(filter.bindingId);
    }
    if (filter?.botId !== undefined) {
      clauses.push('bot_id = ?');
      whereParams.push(filter.botId);
    }
    const whereSql = clauses.join(' AND ');
    return this.runInTransaction(() => {
      const affected = this.db
        .prepare(
          `SELECT bot_id, update_id
             FROM telegram_edit_proposals
            WHERE ${whereSql}`,
        )
        .all(...whereParams) as Array<{ bot_id: string; update_id: number }>;
      const res = this.db
        .prepare(
          `UPDATE telegram_edit_proposals
              SET status = ?, decision_surface = 'system', decided_at = ?, updated_at = ?
            WHERE ${whereSql}`,
        )
        .run(reason, ts, ts, ...whereParams);
      const journalStmt = this.db.prepare(
        `UPDATE telegram_update_journal
            SET stage = 'interrupted',
                disposition = ?,
                saved_outcome_kind = 'interruption',
                reconciliation_state = 'delivered',
                updated_at = ?
          WHERE bot_id = ?
            AND update_id = ?
            AND stage != 'delivered'`,
      );
      for (const row of affected) {
        journalStmt.run(`proposal-${reason}`, ts, row.bot_id, row.update_id);
      }
      return Number(res.changes);
    });
  }
}
