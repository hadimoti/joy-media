import { randomBytes } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { isAcpAgentId, type AcpAgentId } from '@joy-media/joy-agent-engine';

export const ACP_BINDING_SCHEMA_VERSION = 1;

export type AcpAdapterKind = 'cli-stream-json' | 'acp-stdio';
export type AcpContinuationMode = 'exact' | 'history';
export type AcpBindingStatus = 'verified' | 'quarantined' | 'revoked';
export type AcpBindingTurnState = 'idle' | 'in_flight';

export interface AcpConversationBindingScope {
  readonly profileId: string;
  readonly catalogProjectId: string;
  readonly timelineProjectId: string;
  readonly sessionId: string;
  readonly conversationId: string;
  readonly joyCodeIndexRevision?: string | undefined;
  readonly configGeneration?: number | undefined;
}

/**
 * Full main-process durable ACP conversation binding record.
 * `upstreamSessionId` and `workspaceCwd` are sensitive and MUST NEVER leave the main process.
 */
export interface AcpBindingRecord {
  readonly bindingRefId: string;
  readonly profileId: string;
  readonly catalogProjectId: string;
  readonly timelineProjectId: string;
  readonly sessionId: string;
  readonly conversationId: string;
  readonly agentId: AcpAgentId;
  readonly adapterKind: AcpAdapterKind;
  readonly upstreamSessionId: string;
  readonly modelId: string;
  readonly effort?: string | undefined;
  readonly workspaceCwd: string;
  readonly joyCodeIndexRevision?: string | undefined;
  readonly continuationMode: AcpContinuationMode;
  readonly status: AcpBindingStatus;
  readonly turnState: AcpBindingTurnState;
  readonly quarantineReason?: string | undefined;
  readonly configGeneration: number;
  readonly bindingRevision: number;
  readonly schemaVersion: number;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly lastVerifiedAt?: string | undefined;
  readonly revokedAt?: string | undefined;
}

/**
 * Opaque renderer/Telegram-safe summary of a durable ACP binding.
 * Explicitly omits `upstreamSessionId` and `workspaceCwd`.
 */
export interface AcpBindingPublicSummary {
  readonly bindingRefId: string;
  readonly bindingRevision: number;
  readonly agentId: AcpAgentId;
  readonly adapterKind: AcpAdapterKind;
  readonly modelId: string;
  readonly effort?: string | undefined;
  readonly joyCodeIndexRevision?: string | undefined;
  readonly continuationMode: AcpContinuationMode;
  readonly status: AcpBindingStatus;
  readonly quarantineReason?: string | undefined;
  readonly configGeneration: number;
  readonly updatedAt: string;
  readonly lastVerifiedAt?: string | undefined;
}

export interface UpsertVerifiedAcpBindingInput {
  readonly profileId: string;
  readonly catalogProjectId: string;
  readonly timelineProjectId: string;
  readonly sessionId: string;
  readonly conversationId: string;
  readonly agentId: AcpAgentId;
  readonly adapterKind: AcpAdapterKind;
  readonly upstreamSessionId: string;
  readonly modelId: string;
  readonly effort?: string | undefined;
  readonly workspaceCwd: string;
  readonly joyCodeIndexRevision?: string | undefined;
  readonly continuationMode: AcpContinuationMode;
  readonly configGeneration?: number | undefined;
  /** Optional existing bindingRefId expected to be updated in place. */
  readonly expectedBindingRefId?: string | undefined;
}

export interface VerifyAcpBindingLookupInput {
  readonly bindingRefId: string;
  readonly profileId: string;
  readonly catalogProjectId: string;
  readonly timelineProjectId: string;
  readonly sessionId: string;
  readonly conversationId?: string | undefined;
  readonly agentId: AcpAgentId;
  readonly adapterKind: AcpAdapterKind;
  readonly expectedModelId?: string | undefined;
  readonly expectedEffort?: string | undefined;
  readonly expectedConfigGeneration?: number | undefined;
  readonly expectedBindingRevision?: number | undefined;
  /** Optional alternate transport adapter kinds compatible with this agent's upstream session handles (e.g. Qwen `acp-stdio` <-> `cli-stream-json`). */
  readonly acceptAlternateAdapterKinds?: readonly AcpAdapterKind[] | undefined;
}

export type AcpBindingValidationErrorCode =
  | 'INVALID_INPUT'
  | 'SYNTHETIC_UPSTREAM_ID'
  | 'BINDING_COLLISION'
  | 'BINDING_NOT_FOUND'
  | 'BINDING_QUARANTINED'
  | 'BINDING_REVOKED'
  | 'PROJECT_MISMATCH'
  | 'SESSION_MISMATCH'
  | 'AGENT_MISMATCH'
  | 'ADAPTER_MISMATCH'
  | 'MODEL_MISMATCH'
  | 'EFFORT_MISMATCH'
  | 'STALE_GENERATION'
  | 'STALE_REVISION';

export class AcpBindingError extends Error {
  readonly code: AcpBindingValidationErrorCode;

  constructor(code: AcpBindingValidationErrorCode, message: string) {
    super(message);
    this.name = 'AcpBindingError';
    this.code = code;
  }
}

export type VerifyAcpBindingResult =
  | { readonly ok: true; readonly binding: AcpBindingRecord }
  | {
      readonly ok: false;
      readonly code: AcpBindingValidationErrorCode;
      readonly reason: string;
      readonly binding?: AcpBindingPublicSummary | undefined;
    };

export interface FindAcpBindingScopeInput {
  readonly profileId: string;
  readonly catalogProjectId: string;
  readonly timelineProjectId: string;
  readonly sessionId: string;
  readonly conversationId: string;
  readonly agentId: AcpAgentId;
  readonly adapterKind?: AcpAdapterKind | undefined;
}

export interface AcpBindingStore {
  upsertVerifiedBinding(input: UpsertVerifiedAcpBindingInput): AcpBindingRecord;
  getByRefId(bindingRefId: string): AcpBindingRecord | undefined;
  findLatestForScope(input: FindAcpBindingScopeInput): AcpBindingRecord | undefined;
  findLatestVerifiedForConversation(
    profileId: string,
    conversationId: string,
    agentId: AcpAgentId,
    adapterKind?: AcpAdapterKind,
  ): AcpBindingRecord | undefined;
  verifyBindingForRemote(input: VerifyAcpBindingLookupInput): VerifyAcpBindingResult;
  markTurnInFlight(bindingRefId: string): AcpBindingRecord | undefined;
  markTurnIdle(bindingRefId: string): AcpBindingRecord | undefined;
  quarantineBinding(bindingRefId: string, reason: string): AcpBindingRecord | undefined;
  revokeBinding(bindingRefId: string): AcpBindingRecord | undefined;
  revokeForScope(
    profileId: string,
    catalogProjectId: string,
    timelineProjectId: string,
    sessionId?: string,
  ): number;
  recoverInterruptedBindings(profileId?: string): readonly AcpBindingPublicSummary[];
  listForScope(
    profileId: string,
    catalogProjectId: string,
    timelineProjectId: string,
  ): readonly AcpBindingPublicSummary[];
}

export interface SqliteAcpBindingStoreOptions {
  readonly now?: (() => string) | undefined;
  readonly idFactory?: (() => string) | undefined;
}

interface AcpBindingRow {
  readonly binding_ref_id: string;
  readonly profile_id: string;
  readonly catalog_project_id: string;
  readonly timeline_project_id: string;
  readonly session_id: string;
  readonly conversation_id: string;
  readonly agent_id: string;
  readonly adapter_kind: string;
  readonly upstream_session_id: string;
  readonly model_id: string;
  readonly effort: string | null;
  readonly workspace_cwd: string;
  readonly joy_code_index_revision: string | null;
  readonly continuation_mode: string;
  readonly status: string;
  readonly turn_state: string;
  readonly quarantine_reason: string | null;
  readonly config_generation: number;
  readonly binding_revision: number;
  readonly schema_version: number;
  readonly created_at: string;
  readonly updated_at: string;
  readonly last_verified_at: string | null;
  readonly revoked_at: string | null;
}

const MAX_ID_LENGTH = 200;
const MAX_MODEL_LENGTH = 160;
const MAX_EFFORT_LENGTH = 48;
const MAX_CWD_LENGTH = 4096;
const MAX_REASON_LENGTH = 400;

const SAFE_UPSTREAM_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,199}$/;
const SAFE_MODEL_RE = /^[A-Za-z0-9][A-Za-z0-9_.:/@~+-]{0,159}$/;
const SAFE_EFFORT_RE = /^[A-Za-z0-9_-]{1,48}$/;
const SYNTHETIC_PLACEHOLDER_PREFIX_RE =
  /^(?:synthetic|placeholder|pending|temp|draft|mock-pending|unverified|local-temp)-/i;

export function isValidAcpAdapterKind(value: unknown): value is AcpAdapterKind {
  return value === 'cli-stream-json' || value === 'acp-stdio';
}

export function isValidAcpContinuationMode(value: unknown): value is AcpContinuationMode {
  return value === 'exact' || value === 'history';
}

export function isValidAcpBindingStatus(value: unknown): value is AcpBindingStatus {
  return value === 'verified' || value === 'quarantined' || value === 'revoked';
}

/**
 * Returns true if `upstreamSessionId` is a synthetic startup placeholder (such as `CliStreamSession`'s
 * initial `qwen-<uuid>` placeholder) or otherwise unacceptable as a durable native resume handle.
 */
export function isSyntheticOrInvalidUpstreamSessionId(
  upstreamSessionId: unknown,
  agentId?: AcpAgentId,
): boolean {
  if (typeof upstreamSessionId !== 'string') return true;
  const trimmed = upstreamSessionId.trim();
  if (trimmed.length === 0 || trimmed !== upstreamSessionId || trimmed.length > MAX_ID_LENGTH) {
    return true;
  }
  if (!SAFE_UPSTREAM_ID_RE.test(trimmed)) return true;
  if (SYNTHETIC_PLACEHOLDER_PREFIX_RE.test(trimmed)) return true;
  if (agentId && trimmed.toLowerCase().startsWith(`${agentId.toLowerCase()}-`)) {
    return true;
  }
  return false;
}

export function toAcpBindingPublicSummary(record: AcpBindingRecord): AcpBindingPublicSummary {
  return {
    bindingRefId: record.bindingRefId,
    bindingRevision: record.bindingRevision,
    agentId: record.agentId,
    adapterKind: record.adapterKind,
    modelId: record.modelId,
    ...(record.effort !== undefined ? { effort: record.effort } : {}),
    ...(record.joyCodeIndexRevision !== undefined
      ? { joyCodeIndexRevision: record.joyCodeIndexRevision }
      : {}),
    continuationMode: record.continuationMode,
    status: record.status,
    ...(record.quarantineReason !== undefined ? { quarantineReason: record.quarantineReason } : {}),
    configGeneration: record.configGeneration,
    updatedAt: record.updatedAt,
    ...(record.lastVerifiedAt !== undefined ? { lastVerifiedAt: record.lastVerifiedAt } : {}),
  };
}

function assertNonEmptyBounded(value: unknown, field: string, maxLen = MAX_ID_LENGTH): string {
  if (typeof value !== 'string') {
    throw new AcpBindingError('INVALID_INPUT', `${field} must be a string.`);
  }
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > maxLen || trimmed.includes('\0')) {
    throw new AcpBindingError('INVALID_INPUT', `${field} is empty or out of bounds.`);
  }
  return trimmed;
}

/**
 * Canonicalizes an ACP model ID for consistent persistence and comparison.
 * Strips Qwen CLI's `qwen-subscription/` prefix so `qwen-subscription/qwen4-max` and `qwen4-max`
 * resolve to the same canonical model slug.
 */
export function canonicalizeAcpModelId(agentId: AcpAgentId, modelId: string): string {
  const trimmed = modelId.trim();
  if (agentId === 'qwen') {
    return trimmed.replace(/^qwen-subscription\//i, '').trim();
  }
  return trimmed;
}

function assertValidModelId(agentId: AcpAgentId, value: unknown): string {
  const raw = assertNonEmptyBounded(value, 'modelId', MAX_MODEL_LENGTH);
  const canonical = canonicalizeAcpModelId(agentId, raw);
  if (canonical.length === 0 || !SAFE_MODEL_RE.test(canonical)) {
    throw new AcpBindingError('INVALID_INPUT', 'modelId contains unsupported characters.');
  }
  return canonical;
}

function assertOptionalEffort(value: unknown): string | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  const trimmed = assertNonEmptyBounded(value, 'effort', MAX_EFFORT_LENGTH);
  if (!SAFE_EFFORT_RE.test(trimmed)) {
    throw new AcpBindingError('INVALID_INPUT', 'effort contains unsupported characters.');
  }
  return trimmed;
}

function assertValidGeneration(value: unknown): number {
  const num = value === undefined ? 1 : Number(value);
  if (!Number.isInteger(num) || num < 1 || num > 1_000_000_000) {
    throw new AcpBindingError('INVALID_INPUT', 'configGeneration must be a positive integer.');
  }
  return num;
}

function bindingFromRow(row: AcpBindingRow): AcpBindingRecord {
  if (
    !isAcpAgentId(row.agent_id) ||
    !isValidAcpAdapterKind(row.adapter_kind) ||
    !isValidAcpContinuationMode(row.continuation_mode) ||
    !isValidAcpBindingStatus(row.status)
  ) {
    throw new AcpBindingError('INVALID_INPUT', 'Corrupt ACP binding row in local database.');
  }
  const turnState: AcpBindingTurnState = row.turn_state === 'in_flight' ? 'in_flight' : 'idle';
  return {
    bindingRefId: row.binding_ref_id,
    profileId: row.profile_id,
    catalogProjectId: row.catalog_project_id,
    timelineProjectId: row.timeline_project_id,
    sessionId: row.session_id,
    conversationId: row.conversation_id,
    agentId: row.agent_id,
    adapterKind: row.adapter_kind,
    upstreamSessionId: row.upstream_session_id,
    modelId: row.model_id,
    ...(row.effort !== null ? { effort: row.effort } : {}),
    workspaceCwd: row.workspace_cwd,
    ...(row.joy_code_index_revision !== null
      ? { joyCodeIndexRevision: row.joy_code_index_revision }
      : {}),
    continuationMode: row.continuation_mode,
    status: row.status,
    turnState,
    ...(row.quarantine_reason !== null ? { quarantineReason: row.quarantine_reason } : {}),
    configGeneration: row.config_generation,
    bindingRevision: row.binding_revision,
    schemaVersion: row.schema_version,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    ...(row.last_verified_at !== null ? { lastVerifiedAt: row.last_verified_at } : {}),
    ...(row.revoked_at !== null ? { revokedAt: row.revoked_at } : {}),
  };
}

/**
 * Additive schema for durable desktop-local ACP conversation bindings.
 * Strictly local to the desktop profile SQLite database (never stored in portable `.joyproj`).
 */
export function ensureAcpBindingsSchema(db: DatabaseSync): void {
  db.exec(
    `CREATE TABLE IF NOT EXISTS acp_conversation_bindings (
       binding_ref_id TEXT PRIMARY KEY,
       profile_id TEXT NOT NULL,
       catalog_project_id TEXT NOT NULL,
       timeline_project_id TEXT NOT NULL,
       session_id TEXT NOT NULL,
       conversation_id TEXT NOT NULL,
       agent_id TEXT NOT NULL,
       adapter_kind TEXT NOT NULL,
       upstream_session_id TEXT NOT NULL,
       model_id TEXT NOT NULL,
       effort TEXT,
       workspace_cwd TEXT NOT NULL,
       joy_code_index_revision TEXT,
       continuation_mode TEXT NOT NULL,
       status TEXT NOT NULL,
       turn_state TEXT NOT NULL DEFAULT 'idle',
       quarantine_reason TEXT,
       config_generation INTEGER NOT NULL DEFAULT 1,
       binding_revision INTEGER NOT NULL DEFAULT 1,
       schema_version INTEGER NOT NULL DEFAULT 1,
       created_at TEXT NOT NULL,
       updated_at TEXT NOT NULL,
       last_verified_at TEXT,
       revoked_at TEXT
     )`,
  );
  for (const ddl of [
    "ALTER TABLE acp_conversation_bindings ADD COLUMN turn_state TEXT NOT NULL DEFAULT 'idle';",
    'ALTER TABLE acp_conversation_bindings ADD COLUMN quarantine_reason TEXT;',
    'ALTER TABLE acp_conversation_bindings ADD COLUMN binding_revision INTEGER NOT NULL DEFAULT 1;',
    'ALTER TABLE acp_conversation_bindings ADD COLUMN schema_version INTEGER NOT NULL DEFAULT 1;',
  ]) {
    try {
      db.exec(ddl);
    } catch {
      // Column already exists
    }
  }
  db.exec(
    `CREATE INDEX IF NOT EXISTS idx_acp_bindings_scope
       ON acp_conversation_bindings (
         profile_id,
         catalog_project_id,
         timeline_project_id,
         session_id,
         conversation_id,
         agent_id,
         adapter_kind
       )`,
  );
  db.exec(
    `CREATE INDEX IF NOT EXISTS idx_acp_bindings_upstream_owner
       ON acp_conversation_bindings (
         profile_id,
         agent_id,
         adapter_kind,
         upstream_session_id,
         status
       )`,
  );
  db.exec(
    `CREATE INDEX IF NOT EXISTS idx_acp_bindings_conversation
       ON acp_conversation_bindings (profile_id, conversation_id, agent_id, status)`,
  );
}

export class SqliteAcpBindingStore implements AcpBindingStore {
  private readonly db: DatabaseSync;
  private readonly now: () => string;
  private readonly idFactory: () => string;

  constructor(db: DatabaseSync, options: SqliteAcpBindingStoreOptions = {}) {
    this.db = db;
    this.now = options.now ?? (() => new Date().toISOString());
    this.idFactory = options.idFactory ?? (() => `acpb_${randomBytes(16).toString('hex')}`);
    ensureAcpBindingsSchema(this.db);
  }

  upsertVerifiedBinding(input: UpsertVerifiedAcpBindingInput): AcpBindingRecord {
    const profileId = assertNonEmptyBounded(input.profileId, 'profileId');
    const catalogProjectId = assertNonEmptyBounded(input.catalogProjectId, 'catalogProjectId');
    const timelineProjectId = assertNonEmptyBounded(input.timelineProjectId, 'timelineProjectId');
    const sessionId = assertNonEmptyBounded(input.sessionId, 'sessionId');
    const conversationId = assertNonEmptyBounded(input.conversationId, 'conversationId');
    if (!isAcpAgentId(input.agentId)) {
      throw new AcpBindingError('INVALID_INPUT', 'Invalid ACP agent id.');
    }
    if (!isValidAcpAdapterKind(input.adapterKind)) {
      throw new AcpBindingError('INVALID_INPUT', 'Invalid ACP adapter kind.');
    }
    if (!isValidAcpContinuationMode(input.continuationMode)) {
      throw new AcpBindingError('INVALID_INPUT', 'Invalid ACP continuation mode.');
    }
    if (isSyntheticOrInvalidUpstreamSessionId(input.upstreamSessionId, input.agentId)) {
      throw new AcpBindingError(
        'SYNTHETIC_UPSTREAM_ID',
        'Refusing to persist a synthetic, placeholder, or malformed upstream ACP session ID.',
      );
    }
    const modelId = assertValidModelId(input.agentId, input.modelId);
    const effort = assertOptionalEffort(input.effort);
    const workspaceCwd = assertNonEmptyBounded(input.workspaceCwd, 'workspaceCwd', MAX_CWD_LENGTH);
    const joyCodeIndexRevision =
      input.joyCodeIndexRevision !== undefined && input.joyCodeIndexRevision.trim().length > 0
        ? assertNonEmptyBounded(input.joyCodeIndexRevision, 'joyCodeIndexRevision')
        : undefined;
    const configGeneration = assertValidGeneration(input.configGeneration);
    const timestamp = this.now();

    this.db.exec('BEGIN IMMEDIATE');
    try {
      // 1. Collision check: reject if ANY non-revoked binding for another project/session/conversation
      //    already claims this exact upstreamSessionId (protects against copied projects / hijacks).
      const collisions = this.db
        .prepare(
          `SELECT * FROM acp_conversation_bindings
            WHERE profile_id = ?
              AND agent_id = ?
              AND adapter_kind = ?
              AND upstream_session_id = ?
              AND status != 'revoked'`,
        )
        .all(
          profileId,
          input.agentId,
          input.adapterKind,
          input.upstreamSessionId,
        ) as unknown as readonly AcpBindingRow[];

      for (const row of collisions) {
        const sameScope =
          row.catalog_project_id === catalogProjectId &&
          row.timeline_project_id === timelineProjectId &&
          row.session_id === sessionId &&
          row.conversation_id === conversationId;
        if (!sameScope) {
          throw new AcpBindingError(
            'BINDING_COLLISION',
            'Upstream ACP session ID already belongs to a different project or conversation.',
          );
        }
      }

      // 2. Find existing non-revoked binding for the exact scope (or expectedBindingRefId).
      let existingRow: AcpBindingRow | undefined;
      if (input.expectedBindingRefId) {
        existingRow = this.db
          .prepare('SELECT * FROM acp_conversation_bindings WHERE binding_ref_id = ?')
          .get(input.expectedBindingRefId) as AcpBindingRow | undefined;
        if (existingRow) {
          const sameScope =
            existingRow.profile_id === profileId &&
            existingRow.catalog_project_id === catalogProjectId &&
            existingRow.timeline_project_id === timelineProjectId &&
            existingRow.session_id === sessionId &&
            existingRow.conversation_id === conversationId &&
            existingRow.agent_id === input.agentId &&
            existingRow.adapter_kind === input.adapterKind;
          if (!sameScope) {
            throw new AcpBindingError(
              'PROJECT_MISMATCH',
              'Expected ACP binding reference does not match the target conversation scope.',
            );
          }
          if (existingRow.status === 'revoked') {
            throw new AcpBindingError(
              'BINDING_REVOKED',
              'Cannot update a revoked ACP conversation binding in place.',
            );
          }
        }
      }

      if (!existingRow) {
        existingRow = this.db
          .prepare(
            `SELECT * FROM acp_conversation_bindings
              WHERE profile_id = ?
                AND catalog_project_id = ?
                AND timeline_project_id = ?
                AND session_id = ?
                AND conversation_id = ?
                AND agent_id = ?
                AND adapter_kind = ?
                AND status != 'revoked'
              ORDER BY binding_revision DESC, updated_at DESC
              LIMIT 1`,
          )
          .get(
            profileId,
            catalogProjectId,
            timelineProjectId,
            sessionId,
            conversationId,
            input.agentId,
            input.adapterKind,
          ) as AcpBindingRow | undefined;
      }

      let targetRefId: string;
      if (existingRow && existingRow.upstream_session_id === input.upstreamSessionId) {
        // Same upstream handle: advance revision and mark verified + idle.
        if (configGeneration < existingRow.config_generation) {
          throw new AcpBindingError(
            'STALE_GENERATION',
            'Refusing to overwrite ACP binding with a stale configuration generation.',
          );
        }
        targetRefId = existingRow.binding_ref_id;
        const nextRevision = existingRow.binding_revision + 1;
        this.db
          .prepare(
            `UPDATE acp_conversation_bindings
                SET model_id = ?,
                    effort = ?,
                    workspace_cwd = ?,
                    joy_code_index_revision = COALESCE(?, joy_code_index_revision),
                    continuation_mode = ?,
                    status = 'verified',
                    turn_state = 'idle',
                    quarantine_reason = NULL,
                    config_generation = ?,
                    binding_revision = ?,
                    schema_version = ?,
                    updated_at = ?,
                    last_verified_at = ?
              WHERE binding_ref_id = ?`,
          )
          .run(
            modelId,
            effort ?? null,
            workspaceCwd,
            joyCodeIndexRevision ?? null,
            input.continuationMode,
            configGeneration,
            nextRevision,
            ACP_BINDING_SCHEMA_VERSION,
            timestamp,
            timestamp,
            targetRefId,
          );
      } else {
        // New upstream handle for this scope: revoke any older active bindings for this exact scope
        // so there is never an ambiguous pair of active handles for one conversation+agent.
        if (existingRow) {
          this.db
            .prepare(
              `UPDATE acp_conversation_bindings
                  SET status = 'revoked',
                      turn_state = 'idle',
                      revoked_at = COALESCE(revoked_at, ?),
                      updated_at = ?
                WHERE profile_id = ?
                  AND catalog_project_id = ?
                  AND timeline_project_id = ?
                  AND session_id = ?
                  AND conversation_id = ?
                  AND agent_id = ?
                  AND adapter_kind = ?
                  AND status != 'revoked'`,
            )
            .run(
              timestamp,
              timestamp,
              profileId,
              catalogProjectId,
              timelineProjectId,
              sessionId,
              conversationId,
              input.agentId,
              input.adapterKind,
            );
        }

        targetRefId = this.idFactory();
        this.db
          .prepare(
            `INSERT INTO acp_conversation_bindings (
               binding_ref_id,
               profile_id,
               catalog_project_id,
               timeline_project_id,
               session_id,
               conversation_id,
               agent_id,
               adapter_kind,
               upstream_session_id,
               model_id,
               effort,
               workspace_cwd,
               joy_code_index_revision,
               continuation_mode,
               status,
               turn_state,
               quarantine_reason,
               config_generation,
               binding_revision,
               schema_version,
               created_at,
               updated_at,
               last_verified_at,
               revoked_at
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'verified', 'idle', NULL, ?, 1, ?, ?, ?, ?, NULL)`,
          )
          .run(
            targetRefId,
            profileId,
            catalogProjectId,
            timelineProjectId,
            sessionId,
            conversationId,
            input.agentId,
            input.adapterKind,
            input.upstreamSessionId,
            modelId,
            effort ?? null,
            workspaceCwd,
            joyCodeIndexRevision ?? null,
            input.continuationMode,
            configGeneration,
            ACP_BINDING_SCHEMA_VERSION,
            timestamp,
            timestamp,
            timestamp,
          );
      }

      const saved = this.getByRefId(targetRefId);
      if (!saved) {
        throw new AcpBindingError('INVALID_INPUT', 'Failed to read back persisted ACP binding.');
      }
      this.db.exec('COMMIT');
      return saved;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  getByRefId(bindingRefId: string): AcpBindingRecord | undefined {
    if (typeof bindingRefId !== 'string' || bindingRefId.trim().length === 0) return undefined;
    const row = this.db
      .prepare('SELECT * FROM acp_conversation_bindings WHERE binding_ref_id = ?')
      .get(bindingRefId.trim()) as AcpBindingRow | undefined;
    return row ? bindingFromRow(row) : undefined;
  }

  findLatestForScope(input: FindAcpBindingScopeInput): AcpBindingRecord | undefined {
    const sql = input.adapterKind
      ? `SELECT * FROM acp_conversation_bindings
          WHERE profile_id = ?
            AND catalog_project_id = ?
            AND timeline_project_id = ?
            AND session_id = ?
            AND conversation_id = ?
            AND agent_id = ?
            AND adapter_kind = ?
            AND status != 'revoked'
          ORDER BY CASE status WHEN 'verified' THEN 0 ELSE 1 END, binding_revision DESC, updated_at DESC
          LIMIT 1`
      : `SELECT * FROM acp_conversation_bindings
          WHERE profile_id = ?
            AND catalog_project_id = ?
            AND timeline_project_id = ?
            AND session_id = ?
            AND conversation_id = ?
            AND agent_id = ?
            AND status != 'revoked'
          ORDER BY CASE status WHEN 'verified' THEN 0 ELSE 1 END, binding_revision DESC, updated_at DESC
          LIMIT 1`;
    const row = (
      input.adapterKind
        ? this.db
            .prepare(sql)
            .get(
              input.profileId,
              input.catalogProjectId,
              input.timelineProjectId,
              input.sessionId,
              input.conversationId,
              input.agentId,
              input.adapterKind,
            )
        : this.db
            .prepare(sql)
            .get(
              input.profileId,
              input.catalogProjectId,
              input.timelineProjectId,
              input.sessionId,
              input.conversationId,
              input.agentId,
            )
    ) as AcpBindingRow | undefined;
    return row ? bindingFromRow(row) : undefined;
  }

  findLatestVerifiedForConversation(
    profileId: string,
    conversationId: string,
    agentId: AcpAgentId,
    adapterKind?: AcpAdapterKind,
  ): AcpBindingRecord | undefined {
    const sql = adapterKind
      ? `SELECT * FROM acp_conversation_bindings
          WHERE profile_id = ?
            AND conversation_id = ?
            AND agent_id = ?
            AND adapter_kind = ?
            AND status = 'verified'
          ORDER BY binding_revision DESC, updated_at DESC
          LIMIT 1`
      : `SELECT * FROM acp_conversation_bindings
          WHERE profile_id = ?
            AND conversation_id = ?
            AND agent_id = ?
            AND status = 'verified'
          ORDER BY binding_revision DESC, updated_at DESC
          LIMIT 1`;
    const row = (
      adapterKind
        ? this.db.prepare(sql).get(profileId, conversationId, agentId, adapterKind)
        : this.db.prepare(sql).get(profileId, conversationId, agentId)
    ) as AcpBindingRow | undefined;
    return row ? bindingFromRow(row) : undefined;
  }

  verifyBindingForRemote(input: VerifyAcpBindingLookupInput): VerifyAcpBindingResult {
    const binding = this.getByRefId(input.bindingRefId);
    if (!binding) {
      return {
        ok: false,
        code: 'BINDING_NOT_FOUND',
        reason: 'No durable ACP conversation binding exists for the requested handle.',
      };
    }
    const summary = toAcpBindingPublicSummary(binding);
    if (binding.status === 'revoked') {
      return {
        ok: false,
        code: 'BINDING_REVOKED',
        reason: 'This ACP conversation binding has been revoked and must be re-shared.',
        binding: summary,
      };
    }
    if (binding.status === 'quarantined') {
      return {
        ok: false,
        code: 'BINDING_QUARANTINED',
        reason:
          binding.quarantineReason ??
          'This ACP conversation binding was quarantined after an interrupted turn and requires desktop reconciliation.',
        binding: summary,
      };
    }
    if (
      binding.profileId !== input.profileId ||
      binding.catalogProjectId !== input.catalogProjectId ||
      binding.timelineProjectId !== input.timelineProjectId
    ) {
      return {
        ok: false,
        code: 'PROJECT_MISMATCH',
        reason:
          'ACP conversation binding belongs to a different project identity (copied or switched project).',
        binding: summary,
      };
    }
    if (
      binding.sessionId !== input.sessionId ||
      (input.conversationId !== undefined && binding.conversationId !== input.conversationId)
    ) {
      return {
        ok: false,
        code: 'SESSION_MISMATCH',
        reason: 'ACP conversation binding does not match this JoyCode session.',
        binding: summary,
      };
    }
    if (binding.agentId !== input.agentId) {
      return {
        ok: false,
        code: 'AGENT_MISMATCH',
        reason: 'ACP conversation binding belongs to a different ACP agent.',
        binding: summary,
      };
    }
    const adaptersCompatible =
      binding.adapterKind === input.adapterKind ||
      (input.acceptAlternateAdapterKinds?.includes(binding.adapterKind) ?? false);
    if (!adaptersCompatible) {
      return {
        ok: false,
        code: 'ADAPTER_MISMATCH',
        reason: 'ACP conversation binding transport adapter does not match.',
        binding: summary,
      };
    }
    if (
      input.expectedModelId !== undefined &&
      canonicalizeAcpModelId(binding.agentId, binding.modelId).toLowerCase() !==
        canonicalizeAcpModelId(input.agentId, input.expectedModelId).toLowerCase()
    ) {
      return {
        ok: false,
        code: 'MODEL_MISMATCH',
        reason: 'Pinned ACP model no longer matches the recorded conversation binding.',
        binding: summary,
      };
    }
    if (
      input.expectedEffort !== undefined &&
      (binding.effort ?? '') !== input.expectedEffort.trim()
    ) {
      return {
        ok: false,
        code: 'EFFORT_MISMATCH',
        reason: 'Pinned reasoning effort no longer matches the recorded conversation binding.',
        binding: summary,
      };
    }
    if (
      input.expectedConfigGeneration !== undefined &&
      binding.configGeneration !== input.expectedConfigGeneration
    ) {
      return {
        ok: false,
        code: 'STALE_GENERATION',
        reason: 'ACP binding configuration generation is stale.',
        binding: summary,
      };
    }
    if (
      input.expectedBindingRevision !== undefined &&
      binding.bindingRevision < input.expectedBindingRevision
    ) {
      return {
        ok: false,
        code: 'STALE_REVISION',
        reason: 'ACP binding revision regressed unexpectedly.',
        binding: summary,
      };
    }
    if (isSyntheticOrInvalidUpstreamSessionId(binding.upstreamSessionId, binding.agentId)) {
      return {
        ok: false,
        code: 'SYNTHETIC_UPSTREAM_ID',
        reason: 'Stored ACP upstream handle failed integrity validation.',
        binding: summary,
      };
    }
    return { ok: true, binding };
  }

  markTurnInFlight(bindingRefId: string): AcpBindingRecord | undefined {
    const timestamp = this.now();
    this.db
      .prepare(
        `UPDATE acp_conversation_bindings
            SET turn_state = 'in_flight',
                updated_at = ?
          WHERE binding_ref_id = ? AND status = 'verified'`,
      )
      .run(timestamp, bindingRefId);
    return this.getByRefId(bindingRefId);
  }

  markTurnIdle(bindingRefId: string): AcpBindingRecord | undefined {
    const timestamp = this.now();
    this.db
      .prepare(
        `UPDATE acp_conversation_bindings
            SET turn_state = 'idle',
                updated_at = ?
          WHERE binding_ref_id = ?`,
      )
      .run(timestamp, bindingRefId);
    return this.getByRefId(bindingRefId);
  }

  quarantineBinding(bindingRefId: string, reason: string): AcpBindingRecord | undefined {
    const safeReason =
      reason.trim().slice(0, MAX_REASON_LENGTH) || 'Interrupted or unverified turn';
    const timestamp = this.now();
    this.db
      .prepare(
        `UPDATE acp_conversation_bindings
            SET status = 'quarantined',
                turn_state = 'idle',
                quarantine_reason = ?,
                updated_at = ?
          WHERE binding_ref_id = ? AND status != 'revoked'`,
      )
      .run(safeReason, timestamp, bindingRefId);
    return this.getByRefId(bindingRefId);
  }

  revokeBinding(bindingRefId: string): AcpBindingRecord | undefined {
    const timestamp = this.now();
    this.db
      .prepare(
        `UPDATE acp_conversation_bindings
            SET status = 'revoked',
                turn_state = 'idle',
                revoked_at = COALESCE(revoked_at, ?),
                updated_at = ?
          WHERE binding_ref_id = ?`,
      )
      .run(timestamp, timestamp, bindingRefId);
    return this.getByRefId(bindingRefId);
  }

  revokeForScope(
    profileId: string,
    catalogProjectId: string,
    timelineProjectId: string,
    sessionId?: string,
  ): number {
    const timestamp = this.now();
    const res = sessionId
      ? this.db
          .prepare(
            `UPDATE acp_conversation_bindings
                SET status = 'revoked',
                    turn_state = 'idle',
                    revoked_at = COALESCE(revoked_at, ?),
                    updated_at = ?
              WHERE profile_id = ?
                AND catalog_project_id = ?
                AND timeline_project_id = ?
                AND session_id = ?
                AND status != 'revoked'`,
          )
          .run(timestamp, timestamp, profileId, catalogProjectId, timelineProjectId, sessionId)
      : this.db
          .prepare(
            `UPDATE acp_conversation_bindings
                SET status = 'revoked',
                    turn_state = 'idle',
                    revoked_at = COALESCE(revoked_at, ?),
                    updated_at = ?
              WHERE profile_id = ?
                AND catalog_project_id = ?
                AND timeline_project_id = ?
                AND status != 'revoked'`,
          )
          .run(timestamp, timestamp, profileId, catalogProjectId, timelineProjectId);
    return Number(res.changes ?? 0);
  }

  /**
   * Call on startup to quarantine any ACP conversation bindings that were left `in_flight`
   * across an unclean crash before their upstream state could be verified.
   */
  recoverInterruptedBindings(profileId?: string): readonly AcpBindingPublicSummary[] {
    const rows = (profileId
      ? this.db
          .prepare(
            `SELECT * FROM acp_conversation_bindings
                WHERE profile_id = ? AND turn_state = 'in_flight' AND status = 'verified'`,
          )
          .all(profileId)
      : this.db
          .prepare(
            `SELECT * FROM acp_conversation_bindings
                WHERE turn_state = 'in_flight' AND status = 'verified'`,
          )
          .all()) as unknown as readonly AcpBindingRow[];
    if (rows.length === 0) return [];
    const timestamp = this.now();
    const quarantineReason = 'Interrupted before turn completion; desktop reconciliation required.';
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const updateStmt = this.db.prepare(
        `UPDATE acp_conversation_bindings
            SET status = 'quarantined',
                turn_state = 'idle',
                quarantine_reason = ?,
                updated_at = ?
          WHERE binding_ref_id = ?`,
      );
      const quarantined: AcpBindingPublicSummary[] = [];
      for (const row of rows) {
        updateStmt.run(quarantineReason, timestamp, row.binding_ref_id);
        const updated = this.getByRefId(row.binding_ref_id);
        if (updated) quarantined.push(toAcpBindingPublicSummary(updated));
      }
      this.db.exec('COMMIT');
      return quarantined;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  listForScope(
    profileId: string,
    catalogProjectId: string,
    timelineProjectId: string,
  ): readonly AcpBindingPublicSummary[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM acp_conversation_bindings
          WHERE profile_id = ?
            AND catalog_project_id = ?
            AND timeline_project_id = ?
            AND status != 'revoked'
          ORDER BY updated_at DESC`,
      )
      .all(profileId, catalogProjectId, timelineProjectId) as unknown as readonly AcpBindingRow[];
    return rows.map((row) => toAcpBindingPublicSummary(bindingFromRow(row)));
  }
}
