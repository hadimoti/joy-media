/**
 * Document-agnostic SQLite storage for project-scoped Joy Code session records.
 * Callers validate the session document before passing its serialized payload.
 * This module stores user-visible local data but never logs or projects payloads.
 */
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import {
  isJoyCodeProjectSessionContract,
  JOY_CODE_SESSION_RECEIPT_LIMIT,
  type JoyCodeSessionReceiptCapacity,
} from './joy-code-session-validation.js';
import {
  EXTERNAL_AGENT_SLOT_IDS,
  validateExternalAgentSlotBinding,
  type ExternalAgentSlotBinding,
  type ExternalAgentSlotRoleId,
} from './external-agent-slot-store.js';

export const JOY_CODE_SESSION_RECORD_VERSION = 1 as const;
export const JOY_CODE_SESSION_MAX_PAYLOAD_BYTES = 2 * 1024 * 1024;
export const JOY_CODE_SESSION_MAX_SESSIONS_PER_PROJECT = 20;
export const JOY_CODE_SESSION_MAX_RECEIPTS_PER_PROJECT = JOY_CODE_SESSION_RECEIPT_LIMIT;
export type { JoyCodeSessionReceiptCapacity };

/** True only for the store's fixed, non-content corruption sentinel. */
export function isJoyCodeSessionStoreCorruption(error: unknown): boolean {
  return (
    error instanceof Error &&
    ['JOY_CODE_SESSION_RECORD_CORRUPT', 'JOY_CODE_SESSION_RECEIPT_CORRUPT'].includes(error.message)
  );
}

/** True only when the project has reached its bounded replay-receipt cap. */
export function isJoyCodeSessionReceiptLimit(error: unknown): boolean {
  return error instanceof Error && error.message === 'JOY_CODE_SESSION_PROJECT_RECEIPT_LIMIT';
}

export interface JoyCodeSessionRecord {
  readonly schemaVersion: typeof JOY_CODE_SESSION_RECORD_VERSION;
  readonly projectId: string;
  readonly sessionId: string;
  /** Opaque compare-and-set revision supplied by the caller. */
  readonly revision: string;
  /** Serialized, caller-validated document; never emitted to logs by this store. */
  readonly payload: string;
}

/** A project-wide index and event-page snapshot, versioned independently of editor heads. */
export interface JoyCodeSessionProjectRecord {
  readonly schemaVersion: typeof JOY_CODE_SESSION_RECORD_VERSION;
  readonly projectId: string;
  /** Null only when the v3 contract was discovered in the legacy per-session migration rows. */
  readonly revision: string | null;
  readonly payload: string;
}

export interface JoyCodeSessionProjectCommitRequest {
  readonly projectId: string;
  readonly operationId: string;
  readonly expectedRevision: string | null;
  readonly expectedProjectRevision: string;
  readonly revision: string;
  readonly payload: string;
}

export interface JoyCodeSessionCommitRequest {
  readonly projectId: string;
  readonly sessionId: string;
  /** Stable retry key. Reuse with changed request content is a conflict. */
  readonly operationId: string;
  readonly expectedRevision: string | null;
  readonly revision: string;
  readonly payload: string;
  /** Optional native project-head fence checked in this same SQLite transaction. */
  readonly expectedProjectRevision?: string;
}

export type JoyCodeSessionCommitResult =
  | { readonly status: 'committed' | 'replayed'; readonly revision: string }
  | { readonly status: 'stale'; readonly actualRevision: string | null }
  | { readonly status: 'project-missing' }
  | { readonly status: 'stale-project'; readonly currentProjectRevision: string }
  | { readonly status: 'conflict' };

export type JoyCodeProjectSessionCommitResult =
  JoyCodeSessionCommitResult | { readonly status: 'corrupt' };

export interface JoyCodeProjectSessionRecoveryRequest {
  readonly projectId: string;
  readonly expectedProjectRevision: string;
  readonly fingerprint: string;
  readonly operationId: string;
  readonly revision: string;
  readonly payload: string;
}

export type JoyCodeProjectSessionCorruptionInspection =
  | { readonly status: 'project-missing' | 'not-corrupt' | 'unsupported' }
  | { readonly status: 'stale-project'; readonly currentProjectRevision: string }
  | { readonly status: 'corrupt'; readonly fingerprint: string };

export type JoyCodeProjectSessionRecoveryResult =
  | { readonly status: 'recovered' | 'replayed'; readonly revision: string }
  | { readonly status: 'conflict' | 'stale' | 'project-missing' | 'unsupported' }
  | { readonly status: 'stale-project'; readonly currentProjectRevision: string };

export type JoyCodeSessionScopedReadResult =
  | { readonly status: 'missing' }
  | { readonly status: 'project-missing' }
  | { readonly status: 'stale-project'; readonly currentProjectRevision: string }
  | {
      readonly status: 'ready';
      readonly projectRevision: string;
      readonly record: JoyCodeSessionRecord;
    };

export interface ExternalAgentSlotSaveRequest {
  readonly projectId: string;
  readonly expectedRevision: string | null;
  readonly revision: string;
  readonly binding: ExternalAgentSlotBinding;
}

export type ExternalAgentSlotSaveResult =
  | {
      readonly status: 'committed';
      readonly revision: string;
      readonly binding: ExternalAgentSlotBinding;
    }
  | { readonly status: 'stale'; readonly actualRevision: string | null }
  | {
      readonly status: 'invalid';
      readonly code: 'INVALID_SLOT_BINDING' | 'SECRET_REJECTED';
      readonly reason: string;
    };

export type ExternalAgentSlotReadResult =
  | { readonly status: 'missing' }
  | { readonly status: 'corrupt' }
  | {
      readonly status: 'ready';
      readonly revision: string;
      readonly binding: ExternalAgentSlotBinding;
    };

export type JoyCodeSessionProjectReadResult =
  | { readonly status: 'missing'; readonly receiptCapacity: JoyCodeSessionReceiptCapacity }
  | { readonly status: 'project-missing' }
  | { readonly status: 'corrupt' }
  | { readonly status: 'stale-project'; readonly currentProjectRevision: string }
  | {
      readonly status: 'ready';
      readonly projectRevision: string;
      readonly record: JoyCodeSessionProjectRecord;
      readonly receiptCapacity: JoyCodeSessionReceiptCapacity;
    };

interface SessionRow {
  readonly schema_version: number;
  readonly project_id: string;
  readonly session_id: string;
  readonly revision: string;
  readonly payload: string;
  readonly payload_bytes: Uint8Array;
  readonly payload_sha256: string;
}

interface ReceiptRow {
  readonly schema_version: number;
  readonly request_sha256: string;
  readonly committed_revision: string;
}

interface ProjectRow {
  readonly schema_version: number;
  readonly project_id: string;
  readonly revision: string;
  readonly payload: string;
  readonly payload_bytes: Uint8Array;
  readonly payload_sha256: string;
}

interface ProjectReceiptRow {
  readonly schema_version: number;
  readonly request_sha256: string;
  readonly committed_revision: string;
}

/** One transaction commits the opaque CAS write and its hash-only replay receipt. */
export class SqliteJoyCodeSessionStore {
  private readonly db: DatabaseSync;
  private readonly ownsDatabase: boolean;

  constructor(database: string | DatabaseSync) {
    this.ownsDatabase = typeof database === 'string';
    this.db = typeof database === 'string' ? new DatabaseSync(database) : database;
    this.db.exec('PRAGMA busy_timeout = 5000');
    if (this.ownsDatabase) this.db.exec('PRAGMA journal_mode = WAL');
    this.db.exec('PRAGMA foreign_keys = ON');
    ensureSessionMigrationTables(this.db);
    this.db.exec(
      `CREATE TABLE IF NOT EXISTS joy_code_session_project_quarantine (
         project_id TEXT NOT NULL,
         fingerprint TEXT NOT NULL,
         source_schema_version,
         source_revision,
         source_payload,
         source_payload_sha256,
         archived_at TEXT NOT NULL,
         PRIMARY KEY (project_id, fingerprint)
       )`,
    );
    this.db.exec(
      `CREATE TABLE IF NOT EXISTS joy_code_session_legacy_quarantine (
         project_id TEXT NOT NULL, fingerprint TEXT NOT NULL,
         source_session_id NOT NULL, source_schema_version, source_revision, source_payload, source_payload_sha256,
         archived_at TEXT NOT NULL,
         UNIQUE(project_id, fingerprint, source_session_id)
       )`,
    );
    this.db.exec(
      `CREATE TABLE IF NOT EXISTS joy_code_external_agent_slots (
         project_id TEXT NOT NULL,
         slot_id TEXT NOT NULL,
         schema_version INTEGER NOT NULL,
         revision TEXT NOT NULL,
         payload TEXT NOT NULL,
         payload_sha256 TEXT NOT NULL,
         PRIMARY KEY (project_id, slot_id)
       )`,
    );
  }

  /** Inspect a damaged modern index or bounded legacy-only source set. */
  inspectProjectCorruption(
    projectId: string,
    expectedProjectRevision: string,
  ): JoyCodeProjectSessionCorruptionInspection {
    assertScope(projectId, 'project ID');
    if (!isRevision(expectedProjectRevision))
      throw new Error('JOY_CODE_SESSION_INVALID_PROJECT_REVISION');
    return this.transaction(() => {
      const head = this.db
        .prepare('SELECT revision FROM project_heads WHERE project_id = ?')
        .get(projectId) as { readonly revision: string } | undefined;
      if (head === undefined) return { status: 'project-missing' } as const;
      if (head.revision !== expectedProjectRevision)
        return { status: 'stale-project', currentProjectRevision: head.revision } as const;
      const readable = this.projectRowReadable(projectId);
      if (readable === undefined) {
        const fingerprint = this.corruptLegacyFingerprint(projectId);
        if (fingerprint === undefined) return { status: 'unsupported' } as const;
        if (this.readLegacyProjectContract(projectId).status !== 'corrupt')
          return { status: 'not-corrupt' } as const;
        return { status: 'corrupt', fingerprint } as const;
      }
      if (readable !== true) return { status: 'unsupported' } as const;
      const row = this.db
        .prepare(
          `SELECT schema_version, project_id, revision, payload, payload_sha256, CAST(payload AS BLOB) AS payload_bytes FROM joy_code_session_project_records WHERE project_id = ?`,
        )
        .get(projectId) as ProjectRow | undefined;
      if (row === undefined) return { status: 'unsupported' } as const;
      if (isValidProjectRow(row, projectId)) return { status: 'not-corrupt' } as const;
      const fingerprint = this.corruptProjectFingerprint(projectId);
      return fingerprint === undefined
        ? ({ status: 'unsupported' } as const)
        : ({ status: 'corrupt', fingerprint } as const);
    });
  }

  /** Preserve the damaged index and install a user-selected validated snapshot atomically. */
  recoverProject(
    request: JoyCodeProjectSessionRecoveryRequest,
  ): JoyCodeProjectSessionRecoveryResult {
    validateProjectRequest({ ...request, expectedRevision: null });
    if (!isSha256(request.fingerprint)) throw new Error('JOY_CODE_SESSION_INVALID_FINGERPRINT');
    try {
      if (
        !isJoyCodeProjectSessionContract(JSON.parse(request.payload) as unknown, request.projectId)
      )
        throw new Error('invalid');
    } catch {
      throw new Error('JOY_CODE_SESSION_INVALID_PROJECT_RECORD');
    }
    const requestHash = sha256(
      JSON.stringify({
        kind: 'joy-code-project-recovery-v1',
        projectId: request.projectId,
        expectedProjectRevision: request.expectedProjectRevision,
        fingerprint: request.fingerprint,
        operationId: request.operationId,
        revision: request.revision,
        payload: request.payload,
      }),
    );
    return this.transaction(() => {
      const head = this.db
        .prepare('SELECT revision FROM project_heads WHERE project_id = ?')
        .get(request.projectId) as { readonly revision: string } | undefined;
      if (head === undefined) return { status: 'project-missing' } as const;
      if (head.revision !== request.expectedProjectRevision)
        return { status: 'stale-project', currentProjectRevision: head.revision } as const;
      const receipt = this.db
        .prepare(
          `SELECT schema_version, request_sha256, committed_revision FROM joy_code_session_project_receipts WHERE project_id = ? AND operation_id_sha256 = ?`,
        )
        .get(request.projectId, sha256(request.operationId)) as ProjectReceiptRow | undefined;
      if (receipt !== undefined) {
        if (
          receipt.schema_version !== 1 ||
          !isSha256(receipt.request_sha256) ||
          !isRevision(receipt.committed_revision)
        )
          throw new Error('JOY_CODE_SESSION_RECEIPT_CORRUPT');
        return receipt.request_sha256 === requestHash
          ? ({ status: 'replayed', revision: receipt.committed_revision } as const)
          : ({ status: 'conflict' } as const);
      }
      const readable = this.projectRowReadable(request.projectId);
      const legacy = readable === undefined;
      if (readable === false) return { status: 'unsupported' } as const;
      const fingerprint = legacy
        ? this.corruptLegacyFingerprint(request.projectId)
        : this.corruptProjectFingerprint(request.projectId);
      if (fingerprint === undefined) return { status: 'unsupported' } as const;
      const row = legacy
        ? undefined
        : (this.db
            .prepare(
              `SELECT schema_version, project_id, revision, payload, payload_sha256, CAST(payload AS BLOB) AS payload_bytes FROM joy_code_session_project_records WHERE project_id = ?`,
            )
            .get(request.projectId) as ProjectRow | undefined);
      if (
        (!legacy && (row === undefined || isValidProjectRow(row, request.projectId))) ||
        (legacy && this.readLegacyProjectContract(request.projectId).status !== 'corrupt')
      )
        return { status: 'stale' } as const;
      if (fingerprint !== request.fingerprint) return { status: 'stale' } as const;
      if (request.revision === row?.revision)
        throw new Error('JOY_CODE_SESSION_REVISION_MUST_CHANGE');
      if (
        this.db
          .prepare(
            'SELECT 1 AS present FROM joy_code_session_project_receipts WHERE project_id = ? AND committed_revision = ? LIMIT 1',
          )
          .get(request.projectId, request.revision) !== undefined
      )
        throw new Error('JOY_CODE_SESSION_REVISION_REUSED');
      const receipts = this.db
        .prepare(
          'SELECT COUNT(*) AS count FROM joy_code_session_project_receipts WHERE project_id = ?',
        )
        .get(request.projectId) as { readonly count: number };
      const quarantine = this.db
        .prepare(
          'SELECT COUNT(*) AS count FROM joy_code_session_project_quarantine WHERE project_id = ?',
        )
        .get(request.projectId) as { readonly count: number };
      const legacyQuarantine = this.db
        .prepare(
          'SELECT COUNT(DISTINCT fingerprint) AS count FROM joy_code_session_legacy_quarantine WHERE project_id = ?',
        )
        .get(request.projectId) as { readonly count: number };
      if (receipts.count >= JOY_CODE_SESSION_MAX_RECEIPTS_PER_PROJECT)
        throw new Error('JOY_CODE_SESSION_PROJECT_RECEIPT_LIMIT');
      if (quarantine.count + legacyQuarantine.count >= 16)
        throw new Error('JOY_CODE_SESSION_QUARANTINE_LIMIT');
      if (
        legacy &&
        this.db
          .prepare(
            'SELECT 1 FROM joy_code_session_legacy_quarantine WHERE project_id = ? AND fingerprint = ? LIMIT 1',
          )
          .get(request.projectId, fingerprint) !== undefined
      )
        throw new Error('JOY_CODE_SESSION_QUARANTINE_ALREADY_EXISTS');
      const archived = legacy
        ? this.db
            .prepare(
              `INSERT INTO joy_code_session_legacy_quarantine (project_id, fingerprint, source_session_id, source_schema_version, source_revision, source_payload, source_payload_sha256, archived_at)
         SELECT project_id, ?, session_id, schema_version, revision, payload, payload_sha256, ? FROM joy_code_session_records WHERE project_id = ?`,
            )
            .run(fingerprint, new Date().toISOString(), request.projectId)
        : this.db
            .prepare(
              `INSERT INTO joy_code_session_project_quarantine (project_id,fingerprint,source_schema_version,source_revision,source_payload,source_payload_sha256,archived_at) SELECT project_id,?,schema_version,revision,payload,payload_sha256,? FROM joy_code_session_project_records WHERE project_id = ?`,
            )
            .run(fingerprint, new Date().toISOString(), request.projectId);
      const expectedArchived = legacy
        ? (
            this.db
              .prepare(
                'SELECT COUNT(*) AS count FROM joy_code_session_records WHERE project_id = ?',
              )
              .get(request.projectId) as { count: number }
          ).count
        : 1;
      if (archived.changes !== expectedArchived || expectedArchived === 0)
        throw new Error('JOY_CODE_SESSION_QUARANTINE_WRITE_FAILED');
      if (legacy) {
        const archivedCount = this.db
          .prepare(
            'SELECT COUNT(*) AS count FROM joy_code_session_legacy_quarantine WHERE project_id = ? AND fingerprint = ?',
          )
          .get(request.projectId, fingerprint) as { count: number };
        if (archivedCount.count !== expectedArchived)
          throw new Error('JOY_CODE_SESSION_QUARANTINE_READBACK_FAILED');
        const mismatch = this.db
          .prepare(
            `SELECT 1 FROM (
          SELECT session_id, schema_version, revision, payload, payload_sha256 FROM joy_code_session_records WHERE project_id = ?
          EXCEPT SELECT source_session_id, source_schema_version, source_revision, source_payload, source_payload_sha256 FROM joy_code_session_legacy_quarantine WHERE project_id = ? AND fingerprint = ?
        ) LIMIT 1`,
          )
          .get(request.projectId, request.projectId, fingerprint);
        if (mismatch !== undefined) throw new Error('JOY_CODE_SESSION_QUARANTINE_READBACK_FAILED');
      }
      const updated = legacy
        ? this.db
            .prepare(
              'INSERT INTO joy_code_session_project_records (project_id, schema_version, revision, payload, payload_sha256) VALUES (?, ?, ?, ?, ?)',
            )
            .run(
              request.projectId,
              JOY_CODE_SESSION_RECORD_VERSION,
              request.revision,
              request.payload,
              sha256(request.payload),
            )
        : this.db
            .prepare(
              `UPDATE joy_code_session_project_records SET schema_version = ?, revision = ?, payload = ?, payload_sha256 = ? WHERE project_id = ?`,
            )
            .run(
              JOY_CODE_SESSION_RECORD_VERSION,
              request.revision,
              request.payload,
              sha256(request.payload),
              request.projectId,
            );
      if (updated.changes !== 1) throw new Error('JOY_CODE_SESSION_RECOVERY_WRITE_FAILED');
      const inserted = this.db
        .prepare(
          `INSERT INTO joy_code_session_project_receipts (project_id,operation_id_sha256,schema_version,request_sha256,committed_revision) VALUES (?,?,1,?,?)`,
        )
        .run(request.projectId, sha256(request.operationId), requestHash, request.revision);
      if (inserted.changes !== 1) throw new Error('JOY_CODE_SESSION_RECOVERY_RECEIPT_FAILED');
      const readback = this.db
        .prepare(
          `SELECT schema_version, project_id, revision, payload, payload_sha256, CAST(payload AS BLOB) AS payload_bytes FROM joy_code_session_project_records WHERE project_id = ?`,
        )
        .get(request.projectId) as ProjectRow | undefined;
      if (
        readback === undefined ||
        !isValidProjectRow(readback, request.projectId) ||
        readback.revision !== request.revision ||
        readback.payload !== request.payload
      )
        throw new Error('JOY_CODE_SESSION_READBACK_MISMATCH');
      return { status: 'recovered', revision: request.revision } as const;
    });
  }

  private projectRowReadable(projectId: string): boolean | undefined {
    const row = this.db
      .prepare(
        `SELECT CASE WHEN typeof(schema_version) = 'integer' AND schema_version = 1 AND typeof(revision) = 'text' AND length(CAST(revision AS BLOB)) <= 4096 AND typeof(payload) = 'text' AND length(CAST(payload AS BLOB)) <= ? AND typeof(payload_sha256) = 'text' AND length(CAST(payload_sha256 AS BLOB)) <= 4096 THEN 1 ELSE 0 END AS readable FROM joy_code_session_project_records WHERE project_id = ?`,
      )
      .get(JOY_CODE_SESSION_MAX_PAYLOAD_BYTES, projectId) as
      { readonly readable: number } | undefined;
    return row === undefined ? undefined : row.readable === 1;
  }

  private corruptLegacyFingerprint(projectId: string): string | undefined {
    const count = this.db
      .prepare('SELECT COUNT(*) AS count FROM joy_code_session_records WHERE project_id = ?')
      .get(projectId) as { count: number };
    if (count.count < 1 || count.count > JOY_CODE_SESSION_MAX_SESSIONS_PER_PROJECT)
      return undefined;
    if (!this.legacyRowsReadable(projectId)) return undefined;
    const digest = createHash('sha256');
    digest.update(
      JSON.stringify({ kind: 'joy-code-corrupt-legacy-set-v1', projectId, count: count.count }),
    );
    const rows = this.db
      .prepare(
        `SELECT hex(CAST(session_id AS BLOB)) AS session_hex,
      typeof(schema_version) AS schema_type, hex(CAST(schema_version AS BLOB)) AS schema_hex,
      typeof(revision) AS revision_type, hex(CAST(revision AS BLOB)) AS revision_hex,
      typeof(payload) AS payload_type, hex(CAST(payload AS BLOB)) AS payload_hex,
      typeof(payload_sha256) AS digest_type, hex(CAST(payload_sha256 AS BLOB)) AS digest_hex
      FROM joy_code_session_records WHERE project_id = ? ORDER BY CAST(session_id AS BLOB)`,
      )
      .iterate(projectId);
    for (const row of rows) digest.update(JSON.stringify(row));
    return digest.digest('hex');
  }

  private corruptProjectFingerprint(projectId: string): string | undefined {
    const sizes = this.db
      .prepare(
        `SELECT length(CAST(schema_version AS BLOB)) AS schema_size, length(CAST(revision AS BLOB)) AS revision_size, length(CAST(payload AS BLOB)) AS payload_size, length(CAST(payload_sha256 AS BLOB)) AS digest_size FROM joy_code_session_project_records WHERE project_id = ?`,
      )
      .get(projectId) as
      | {
          schema_size: number | null;
          revision_size: number | null;
          payload_size: number | null;
          digest_size: number | null;
        }
      | undefined;
    if (
      sizes === undefined ||
      [sizes.schema_size, sizes.revision_size, sizes.payload_size, sizes.digest_size].some(
        (size) => size === null || size < 0,
      ) ||
      (sizes.schema_size ?? 0) > 4096 ||
      (sizes.revision_size ?? 0) > 4096 ||
      (sizes.payload_size ?? 0) > JOY_CODE_SESSION_MAX_PAYLOAD_BYTES ||
      (sizes.digest_size ?? 0) > 4096
    )
      return undefined;
    const raw = this.db
      .prepare(
        `SELECT typeof(schema_version) AS schema_type, hex(CAST(schema_version AS BLOB)) AS schema_hex, typeof(revision) AS revision_type, hex(CAST(revision AS BLOB)) AS revision_hex, typeof(payload) AS payload_type, hex(CAST(payload AS BLOB)) AS payload_hex, typeof(payload_sha256) AS digest_type, hex(CAST(payload_sha256 AS BLOB)) AS digest_hex FROM joy_code_session_project_records WHERE project_id = ?`,
      )
      .get(projectId);
    return sha256(JSON.stringify({ kind: 'joy-code-corrupt-project-row-v1', projectId, raw }));
  }

  /** Read the durable project contract under the current project-head snapshot. */
  readProjectInProjectScope(
    projectId: string,
    expectedProjectRevision: string,
  ): JoyCodeSessionProjectReadResult {
    assertScope(projectId, 'project ID');
    if (!isRevision(expectedProjectRevision))
      throw new Error('JOY_CODE_SESSION_INVALID_PROJECT_REVISION');
    return this.transaction(() => {
      const head = this.db
        .prepare('SELECT revision FROM project_heads WHERE project_id = ?')
        .get(projectId) as { readonly revision: string } | undefined;
      if (head === undefined) return { status: 'project-missing' } as const;
      if (head.revision !== expectedProjectRevision)
        return { status: 'stale-project', currentProjectRevision: head.revision } as const;

      const readable = this.projectRowReadable(projectId);
      if (readable === false) return { status: 'corrupt' } as const;
      const row = this.db
        .prepare(
          `SELECT schema_version, project_id, revision, payload, payload_sha256, CAST(payload AS BLOB) AS payload_bytes
           FROM joy_code_session_project_records WHERE project_id = ?`,
        )
        .get(projectId) as ProjectRow | undefined;
      if (row !== undefined) {
        if (!isValidProjectRow(row, projectId)) return { status: 'corrupt' } as const;
        return {
          status: 'ready',
          projectRevision: head.revision,
          record: {
            schemaVersion: JOY_CODE_SESSION_RECORD_VERSION,
            projectId,
            revision: row.revision,
            payload: row.payload,
          },
          receiptCapacity: this.readProjectReceiptCapacity(projectId),
        } as const;
      }

      const legacy = this.readLegacyProjectContract(projectId);
      if (legacy.status === 'corrupt') return { status: 'corrupt' } as const;
      const receiptCapacity = this.readProjectReceiptCapacity(projectId);
      return legacy.record === undefined
        ? ({ status: 'missing', receiptCapacity } as const)
        : ({
            status: 'ready',
            projectRevision: head.revision,
            record: {
              schemaVersion: JOY_CODE_SESSION_RECORD_VERSION,
              projectId,
              revision: null,
              payload: legacy.record,
            },
            receiptCapacity,
          } as const);
    });
  }

  private readProjectReceiptCapacity(projectId: string): JoyCodeSessionReceiptCapacity {
    const row = this.db
      .prepare(
        'SELECT COUNT(*) AS count FROM joy_code_session_project_receipts WHERE project_id = ?',
      )
      .get(projectId) as { readonly count: number };
    const used = row.count;
    const limit = JOY_CODE_SESSION_MAX_RECEIPTS_PER_PROJECT;
    return {
      used,
      limit,
      remaining: Math.max(0, limit - used),
    };
  }

  /** Atomic project-wide CAS for session headers, active ID, and bounded event pages. */
  commitProject(request: JoyCodeSessionProjectCommitRequest): JoyCodeProjectSessionCommitResult {
    validateProjectRequest(request);
    try {
      if (
        !isJoyCodeProjectSessionContract(JSON.parse(request.payload) as unknown, request.projectId)
      )
        throw new Error('JOY_CODE_SESSION_INVALID_PROJECT_RECORD');
    } catch (error) {
      if (error instanceof Error && error.message === 'JOY_CODE_SESSION_INVALID_PROJECT_RECORD')
        throw error;
      throw new Error('JOY_CODE_SESSION_INVALID_PROJECT_RECORD');
    }
    const requestHash = sha256(
      JSON.stringify({
        projectId: request.projectId,
        operationId: request.operationId,
        expectedRevision: request.expectedRevision,
        expectedProjectRevision: request.expectedProjectRevision,
        revision: request.revision,
        payload: request.payload,
      }),
    );
    return this.transaction(() => {
      const head = this.db
        .prepare('SELECT revision FROM project_heads WHERE project_id = ?')
        .get(request.projectId) as { readonly revision: string } | undefined;
      if (head === undefined) return { status: 'project-missing' } as const;
      if (head.revision !== request.expectedProjectRevision)
        return { status: 'stale-project', currentProjectRevision: head.revision } as const;

      const receipt = this.db
        .prepare(
          `SELECT schema_version, request_sha256, committed_revision
           FROM joy_code_session_project_receipts WHERE project_id = ? AND operation_id_sha256 = ?`,
        )
        .get(request.projectId, sha256(request.operationId)) as ProjectReceiptRow | undefined;
      if (receipt !== undefined) {
        if (
          receipt.schema_version !== 1 ||
          !isSha256(receipt.request_sha256) ||
          !isRevision(receipt.committed_revision)
        )
          throw new Error('JOY_CODE_SESSION_RECEIPT_CORRUPT');
        if (receipt.request_sha256 !== requestHash) return { status: 'conflict' } as const;
        return { status: 'replayed', revision: receipt.committed_revision } as const;
      }

      const readable = this.projectRowReadable(request.projectId);
      if (readable === false) return { status: 'corrupt' } as const;
      const current = this.db
        .prepare(
          `SELECT schema_version, project_id, revision, payload, payload_sha256, CAST(payload AS BLOB) AS payload_bytes
           FROM joy_code_session_project_records WHERE project_id = ?`,
        )
        .get(request.projectId) as ProjectRow | undefined;
      if (current !== undefined && !isValidProjectRow(current, request.projectId))
        return { status: 'corrupt' } as const;
      if (
        current === undefined &&
        this.readLegacyProjectContract(request.projectId).status === 'corrupt'
      )
        return { status: 'corrupt' } as const;
      const actualRevision = current?.revision ?? null;
      if (actualRevision !== request.expectedRevision)
        return { status: 'stale', actualRevision } as const;
      if (actualRevision === request.revision)
        throw new Error('JOY_CODE_SESSION_REVISION_MUST_CHANGE');
      const reused = this.db
        .prepare(
          `SELECT 1 AS present FROM joy_code_session_project_receipts
           WHERE project_id = ? AND committed_revision = ? LIMIT 1`,
        )
        .get(request.projectId, request.revision);
      if (reused !== undefined) throw new Error('JOY_CODE_SESSION_REVISION_REUSED');
      const receiptCount = this.db
        .prepare(
          'SELECT COUNT(*) AS count FROM joy_code_session_project_receipts WHERE project_id = ?',
        )
        .get(request.projectId) as { readonly count: number };
      if (receiptCount.count >= JOY_CODE_SESSION_MAX_RECEIPTS_PER_PROJECT)
        throw new Error('JOY_CODE_SESSION_PROJECT_RECEIPT_LIMIT');

      this.db
        .prepare(
          `INSERT INTO joy_code_session_project_records
           (project_id, schema_version, revision, payload, payload_sha256)
           VALUES (?, ?, ?, ?, ?)
           ON CONFLICT(project_id) DO UPDATE SET schema_version = excluded.schema_version,
             revision = excluded.revision, payload = excluded.payload,
             payload_sha256 = excluded.payload_sha256`,
        )
        .run(
          request.projectId,
          JOY_CODE_SESSION_RECORD_VERSION,
          request.revision,
          request.payload,
          sha256(request.payload),
        );
      this.db
        .prepare(
          `INSERT INTO joy_code_session_project_receipts
           (project_id, operation_id_sha256, schema_version, request_sha256, committed_revision)
           VALUES (?, ?, 1, ?, ?)`,
        )
        .run(request.projectId, sha256(request.operationId), requestHash, request.revision);
      if (this.projectRowReadable(request.projectId) !== true)
        throw new Error('JOY_CODE_SESSION_READBACK_MISMATCH');
      const readback = this.db
        .prepare(
          `SELECT schema_version, project_id, revision, payload, payload_sha256, CAST(payload AS BLOB) AS payload_bytes FROM joy_code_session_project_records WHERE project_id = ?`,
        )
        .get(request.projectId) as ProjectRow | undefined;
      if (
        readback === undefined ||
        !isValidProjectRow(readback, request.projectId) ||
        readback.revision !== request.revision ||
        readback.payload !== request.payload
      )
        throw new Error('JOY_CODE_SESSION_READBACK_MISMATCH');
      return { status: 'committed', revision: request.revision } as const;
    });
  }

  read(projectId: string, sessionId: string): JoyCodeSessionRecord | undefined {
    assertScope(projectId, 'project ID');
    assertScope(sessionId, 'session ID');
    const validShape = `typeof(schema_version) = 'integer' AND schema_version = 1 AND typeof(session_id) = 'text' AND length(CAST(session_id AS BLOB)) <= 4096 AND typeof(revision) = 'text' AND length(CAST(revision AS BLOB)) <= 4096 AND typeof(payload) = 'text' AND length(CAST(payload AS BLOB)) <= ${JOY_CODE_SESSION_MAX_PAYLOAD_BYTES} AND typeof(payload_sha256) = 'text' AND length(CAST(payload_sha256 AS BLOB)) <= 4096`;
    const row = this.db
      .prepare(
        `SELECT CASE WHEN ${validShape} THEN 1 ELSE 0 END AS readable,
         CASE WHEN ${validShape} THEN schema_version END AS schema_version,
         project_id, session_id,
         CASE WHEN ${validShape} THEN revision END AS revision,
         CASE WHEN ${validShape} THEN payload END AS payload,
         CASE WHEN ${validShape} THEN payload_sha256 END AS payload_sha256,
         CASE WHEN ${validShape} THEN CAST(payload AS BLOB) END AS payload_bytes
         FROM joy_code_session_records WHERE project_id = ? AND session_id = ?`,
      )
      .get(projectId, sessionId) as unknown as
      (SessionRow & { readonly readable: number }) | undefined;
    if (row === undefined) return undefined;
    if (row.readable !== 1) throw new Error('JOY_CODE_SESSION_RECORD_CORRUPT');
    if (
      row.schema_version !== JOY_CODE_SESSION_RECORD_VERSION ||
      row.project_id !== projectId ||
      row.session_id !== sessionId ||
      !isRevision(row.revision) ||
      typeof row.payload !== 'string' ||
      byteLength(row.payload) > JOY_CODE_SESSION_MAX_PAYLOAD_BYTES ||
      !isSha256(row.payload_sha256) ||
      !isValidUtf8Payload(row.payload, row.payload_bytes, row.payload_sha256)
    )
      throw new Error('JOY_CODE_SESSION_RECORD_CORRUPT');
    return {
      schemaVersion: JOY_CODE_SESSION_RECORD_VERSION,
      projectId: row.project_id,
      sessionId: row.session_id,
      revision: row.revision,
      payload: row.payload,
    };
  }

  /** Reads the project head and session row from one SQLite snapshot. */
  readInProjectScope(
    projectId: string,
    sessionId: string,
    expectedProjectRevision: string,
  ): JoyCodeSessionScopedReadResult {
    assertScope(projectId, 'project ID');
    assertScope(sessionId, 'session ID');
    if (!isRevision(expectedProjectRevision))
      throw new Error('JOY_CODE_SESSION_INVALID_PROJECT_REVISION');
    this.db.exec('BEGIN');
    try {
      const head = this.db
        .prepare('SELECT revision FROM project_heads WHERE project_id = ?')
        .get(projectId) as { readonly revision: string } | undefined;
      if (head === undefined) {
        this.db.exec('COMMIT');
        return { status: 'project-missing' };
      }
      if (head.revision !== expectedProjectRevision) {
        this.db.exec('COMMIT');
        return { status: 'stale-project', currentProjectRevision: head.revision };
      }
      const record = this.read(projectId, sessionId);
      this.db.exec('COMMIT');
      return record === undefined
        ? { status: 'missing' }
        : { status: 'ready', projectRevision: head.revision, record };
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  commit(request: JoyCodeSessionCommitRequest): JoyCodeSessionCommitResult {
    validateRequest(request);
    const requestHash = sha256(
      JSON.stringify({
        projectId: request.projectId,
        sessionId: request.sessionId,
        operationId: request.operationId,
        expectedRevision: request.expectedRevision,
        expectedProjectRevision: request.expectedProjectRevision ?? null,
        revision: request.revision,
        payload: request.payload,
      }),
    );
    const payloadHash = sha256(request.payload);

    return this.transaction(() => {
      if (request.expectedProjectRevision !== undefined) {
        const head = this.db
          .prepare('SELECT revision FROM project_heads WHERE project_id = ?')
          .get(request.projectId) as { readonly revision: string } | undefined;
        if (head === undefined) return { status: 'project-missing' } as const;
        if (head.revision !== request.expectedProjectRevision)
          return { status: 'stale-project', currentProjectRevision: head.revision } as const;
      }
      const receipt = this.db
        .prepare(
          `SELECT schema_version, request_sha256, committed_revision FROM joy_code_session_receipts
           WHERE project_id = ? AND session_id = ? AND operation_id_sha256 = ?`,
        )
        .get(request.projectId, request.sessionId, sha256(request.operationId)) as
        ReceiptRow | undefined;
      if (receipt !== undefined) {
        if (
          receipt.schema_version !== 1 ||
          !isSha256(receipt.request_sha256) ||
          !isRevision(receipt.committed_revision)
        )
          throw new Error('JOY_CODE_SESSION_RECEIPT_CORRUPT');
        if (receipt.request_sha256 !== requestHash) return { status: 'conflict' } as const;
        return { status: 'replayed', revision: receipt.committed_revision } as const;
      }

      const current = this.read(request.projectId, request.sessionId);
      const actualRevision = current?.revision ?? null;
      if (actualRevision !== request.expectedRevision)
        return { status: 'stale', actualRevision } as const;
      if (actualRevision === request.revision)
        throw new Error('JOY_CODE_SESSION_REVISION_MUST_CHANGE');
      const priorRevision = this.db
        .prepare(
          `SELECT 1 AS present FROM joy_code_session_receipts
           WHERE project_id = ? AND session_id = ? AND committed_revision = ? LIMIT 1`,
        )
        .get(request.projectId, request.sessionId, request.revision);
      if (priorRevision !== undefined) throw new Error('JOY_CODE_SESSION_REVISION_REUSED');

      if (current === undefined) {
        const sessionCount = this.db
          .prepare('SELECT COUNT(*) AS count FROM joy_code_session_records WHERE project_id = ?')
          .get(request.projectId) as { readonly count: number };
        if (sessionCount.count >= JOY_CODE_SESSION_MAX_SESSIONS_PER_PROJECT)
          throw new Error('JOY_CODE_SESSION_PROJECT_SESSION_LIMIT');
      }
      const receiptCount = this.db
        .prepare('SELECT COUNT(*) AS count FROM joy_code_session_receipts WHERE project_id = ?')
        .get(request.projectId) as { readonly count: number };
      if (receiptCount.count >= JOY_CODE_SESSION_MAX_RECEIPTS_PER_PROJECT)
        throw new Error('JOY_CODE_SESSION_PROJECT_RECEIPT_LIMIT');

      this.db
        .prepare(
          `INSERT INTO joy_code_session_records
           (project_id, session_id, schema_version, revision, payload, payload_sha256)
           VALUES (?, ?, ?, ?, ?, ?)
           ON CONFLICT(project_id, session_id) DO UPDATE SET
             schema_version = excluded.schema_version,
             revision = excluded.revision,
             payload = excluded.payload,
             payload_sha256 = excluded.payload_sha256`,
        )
        .run(
          request.projectId,
          request.sessionId,
          JOY_CODE_SESSION_RECORD_VERSION,
          request.revision,
          request.payload,
          payloadHash,
        );
      this.db
        .prepare(
          `INSERT INTO joy_code_session_receipts
           (project_id, session_id, operation_id_sha256, schema_version, request_sha256, committed_revision)
           VALUES (?, ?, ?, ?, ?, ?)`,
        )
        .run(
          request.projectId,
          request.sessionId,
          sha256(request.operationId),
          1,
          requestHash,
          request.revision,
        );

      const readback = this.read(request.projectId, request.sessionId);
      if (
        readback === undefined ||
        readback.revision !== request.revision ||
        readback.payload !== request.payload
      )
        throw new Error('JOY_CODE_SESSION_READBACK_MISMATCH');
      return { status: 'committed', revision: request.revision } as const;
    });
  }

  private readLegacyProjectContract(projectId: string):
    | { readonly status: 'none' | 'corrupt'; readonly record?: never }
    | {
        readonly status: 'found';
        readonly record: string;
      } {
    if (!this.legacyRowsReadable(projectId)) return { status: 'corrupt' };
    const rows = this.db
      .prepare(
        `SELECT schema_version, project_id, session_id, revision, payload, payload_sha256, CAST(payload AS BLOB) AS payload_bytes
         FROM joy_code_session_records WHERE project_id = ?`,
      )
      .iterate(projectId) as Iterable<SessionRow>;
    let sawRow = false;
    let highestRevision = -1;
    let newestPayload: string | undefined;
    let ambiguous = false;
    for (const row of rows) {
      sawRow = true;
      if (
        row.schema_version !== JOY_CODE_SESSION_RECORD_VERSION ||
        row.project_id !== projectId ||
        typeof row.session_id !== 'string' ||
        !isRevision(row.revision) ||
        typeof row.payload !== 'string' ||
        byteLength(row.payload) > JOY_CODE_SESSION_MAX_PAYLOAD_BYTES ||
        !isSha256(row.payload_sha256) ||
        !isValidUtf8Payload(row.payload, row.payload_bytes, row.payload_sha256)
      )
        return { status: 'corrupt' };
      try {
        const value: unknown = JSON.parse(row.payload);
        if (
          isJoyCodeProjectSessionContract(value, projectId) &&
          value.sessions.some((session) => session.id === row.session_id)
        )
          if (value.revision > highestRevision) {
            highestRevision = value.revision;
            newestPayload = row.payload;
            ambiguous = false;
          } else if (value.revision === highestRevision && newestPayload !== row.payload) {
            ambiguous = true;
          }
      } catch {
        // Other rows can still contain a valid committed migration candidate.
      }
    }
    if (!sawRow) return { status: 'none' };
    if (newestPayload === undefined || ambiguous) return { status: 'corrupt' };
    return { status: 'found', record: newestPayload };
  }

  private legacyRowsReadable(projectId: string, sessionId?: string): boolean {
    const filter = sessionId === undefined ? '' : ' AND session_id = ?';
    const statement = this.db.prepare(
      `SELECT 1 AS invalid FROM joy_code_session_records WHERE project_id = ?${filter} AND NOT (typeof(schema_version) = 'integer' AND schema_version = 1 AND typeof(session_id) = 'text' AND length(CAST(session_id AS BLOB)) <= 4096 AND typeof(revision) = 'text' AND length(CAST(revision AS BLOB)) <= 4096 AND typeof(payload) = 'text' AND length(CAST(payload AS BLOB)) <= ? AND typeof(payload_sha256) = 'text' AND length(CAST(payload_sha256 AS BLOB)) <= 4096) LIMIT 1`,
    );
    return (
      (sessionId === undefined
        ? statement.get(projectId, JOY_CODE_SESSION_MAX_PAYLOAD_BYTES)
        : statement.get(projectId, sessionId, JOY_CODE_SESSION_MAX_PAYLOAD_BYTES)) === undefined
    );
  }

  /** Persist an external-agent slot binding under project-scoped CAS + SHA-256 verification. */
  saveExternalAgentSlot(request: ExternalAgentSlotSaveRequest): ExternalAgentSlotSaveResult {
    assertScope(request.projectId, 'project ID');
    if (
      request.expectedRevision !== null &&
      (!isRevision(request.expectedRevision) || request.expectedRevision.length > 256)
    ) {
      throw new Error('JOY_CODE_SESSION_INVALID_EXPECTED_REVISION');
    }
    if (!isRevision(request.revision) || request.revision.length > 256) {
      throw new Error('JOY_CODE_SESSION_INVALID_REVISION');
    }
    const validation = validateExternalAgentSlotBinding(request.binding);
    if (!validation.ok) {
      return { status: 'invalid', code: validation.code, reason: validation.reason };
    }
    const binding = validation.binding;
    const payload = JSON.stringify(binding);
    if (byteLength(payload) > JOY_CODE_SESSION_MAX_PAYLOAD_BYTES) {
      throw new Error('JOY_CODE_SESSION_PAYLOAD_EXCEEDS_BOUND');
    }
    const payloadHash = sha256(payload);

    return this.transaction(() => {
      const existing = this.readExternalAgentSlot(request.projectId, binding.slotId);
      if (existing.status === 'corrupt') {
        throw new Error('JOY_CODE_EXTERNAL_SLOT_CORRUPT');
      }
      const actualRevision = existing.status === 'ready' ? existing.revision : null;
      if (actualRevision !== request.expectedRevision) {
        return { status: 'stale', actualRevision } as const;
      }
      if (actualRevision === request.revision) {
        throw new Error('JOY_CODE_SESSION_REVISION_MUST_CHANGE');
      }
      this.db
        .prepare(
          `INSERT INTO joy_code_external_agent_slots
           (project_id, slot_id, schema_version, revision, payload, payload_sha256)
           VALUES (?, ?, 1, ?, ?, ?)
           ON CONFLICT(project_id, slot_id) DO UPDATE SET
             schema_version = excluded.schema_version,
             revision = excluded.revision,
             payload = excluded.payload,
             payload_sha256 = excluded.payload_sha256`,
        )
        .run(request.projectId, binding.slotId, request.revision, payload, payloadHash);

      const readback = this.readExternalAgentSlot(request.projectId, binding.slotId);
      if (
        readback.status !== 'ready' ||
        readback.revision !== request.revision ||
        JSON.stringify(readback.binding) !== payload
      ) {
        throw new Error('JOY_CODE_SESSION_READBACK_MISMATCH');
      }
      return {
        status: 'committed',
        revision: request.revision,
        binding: readback.binding,
      } as const;
    });
  }

  /** Read and integrity-verify one external-agent slot binding for a project. */
  readExternalAgentSlot(
    projectId: string,
    slotId: ExternalAgentSlotRoleId,
  ): ExternalAgentSlotReadResult {
    assertScope(projectId, 'project ID');
    if (!(EXTERNAL_AGENT_SLOT_IDS as readonly string[]).includes(slotId)) {
      throw new Error('JOY_CODE_EXTERNAL_SLOT_INVALID');
    }
    const row = this.db
      .prepare(
        `SELECT schema_version, project_id, slot_id, revision, payload, payload_sha256, CAST(payload AS BLOB) AS payload_bytes
         FROM joy_code_external_agent_slots WHERE project_id = ? AND slot_id = ?`,
      )
      .get(projectId, slotId) as
      | {
          readonly schema_version: unknown;
          readonly project_id: unknown;
          readonly slot_id: unknown;
          readonly revision: unknown;
          readonly payload: unknown;
          readonly payload_sha256: unknown;
          readonly payload_bytes: unknown;
        }
      | undefined;
    if (row === undefined) return { status: 'missing' };
    if (
      row.schema_version !== 1 ||
      row.project_id !== projectId ||
      row.slot_id !== slotId ||
      !isRevision(row.revision) ||
      typeof row.payload !== 'string' ||
      byteLength(row.payload) > JOY_CODE_SESSION_MAX_PAYLOAD_BYTES ||
      !isSha256(row.payload_sha256) ||
      !(row.payload_bytes instanceof Uint8Array) ||
      !isValidUtf8Payload(row.payload, row.payload_bytes, row.payload_sha256)
    ) {
      return { status: 'corrupt' };
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(row.payload);
    } catch {
      return { status: 'corrupt' };
    }
    const verdict = validateExternalAgentSlotBinding(parsed);
    if (!verdict.ok || verdict.binding.slotId !== slotId) {
      return { status: 'corrupt' };
    }
    return { status: 'ready', revision: row.revision, binding: verdict.binding };
  }

  /** Lists every persisted external-agent slot binding for a project. */
  listExternalAgentSlots(
    projectId: string,
  ): readonly { readonly revision: string; readonly binding: ExternalAgentSlotBinding }[] {
    assertScope(projectId, 'project ID');
    const results: { readonly revision: string; readonly binding: ExternalAgentSlotBinding }[] = [];
    for (const slotId of EXTERNAL_AGENT_SLOT_IDS) {
      const entry = this.readExternalAgentSlot(projectId, slotId);
      if (entry.status === 'corrupt') throw new Error('JOY_CODE_EXTERNAL_SLOT_CORRUPT');
      if (entry.status === 'ready') {
        results.push({ revision: entry.revision, binding: entry.binding });
      }
    }
    return results;
  }

  close(): void {
    if (this.ownsDatabase) this.db.close();
  }

  private transaction<T>(run: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = run();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }
}

function validateRequest(request: JoyCodeSessionCommitRequest): void {
  assertScope(request.projectId, 'project ID');
  assertScope(request.sessionId, 'session ID');
  assertScope(request.operationId, 'operation ID');
  if (
    request.expectedRevision !== null &&
    (!isRevision(request.expectedRevision) || request.expectedRevision.length > 256)
  )
    throw new Error('JOY_CODE_SESSION_INVALID_EXPECTED_REVISION');
  if (!isRevision(request.revision) || request.revision.length > 256)
    throw new Error('JOY_CODE_SESSION_INVALID_REVISION');
  if (
    typeof request.payload !== 'string' ||
    byteLength(request.payload) > JOY_CODE_SESSION_MAX_PAYLOAD_BYTES
  )
    throw new Error('JOY_CODE_SESSION_PAYLOAD_EXCEEDS_BOUND');
  if (request.expectedProjectRevision !== undefined && !isRevision(request.expectedProjectRevision))
    throw new Error('JOY_CODE_SESSION_INVALID_PROJECT_REVISION');
}

/** Delete the validated native project's session data inside its head transaction. */
export function deleteJoyCodeSessionProjectRowsInTransaction(
  db: DatabaseSync,
  projectId: string,
): void {
  const table = db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = ?");
  if (table.get('joy_code_session_receipts') !== undefined) {
    db.prepare('DELETE FROM joy_code_session_receipts WHERE project_id = ?').run(projectId);
  }
  if (table.get('joy_code_session_records') !== undefined) {
    db.prepare('DELETE FROM joy_code_session_records WHERE project_id = ?').run(projectId);
  }
  if (table.get('joy_code_session_project_receipts') !== undefined) {
    db.prepare('DELETE FROM joy_code_session_project_receipts WHERE project_id = ?').run(projectId);
  }
  if (table.get('joy_code_session_project_records') !== undefined) {
    db.prepare('DELETE FROM joy_code_session_project_records WHERE project_id = ?').run(projectId);
  }
  if (table.get('joy_code_session_project_quarantine') !== undefined) {
    db.prepare('DELETE FROM joy_code_session_project_quarantine WHERE project_id = ?').run(
      projectId,
    );
  }
  if (table.get('joy_code_session_legacy_quarantine') !== undefined) {
    db.prepare('DELETE FROM joy_code_session_legacy_quarantine WHERE project_id = ?').run(
      projectId,
    );
  }
  if (table.get('joy_code_external_agent_slots') !== undefined) {
    db.prepare('DELETE FROM joy_code_external_agent_slots WHERE project_id = ?').run(projectId);
  }
}

function validateProjectRequest(request: JoyCodeSessionProjectCommitRequest): void {
  assertScope(request.projectId, 'project ID');
  assertScope(request.operationId, 'operation ID');
  if (
    request.expectedRevision !== null &&
    (!isRevision(request.expectedRevision) || request.expectedRevision.length > 256)
  )
    throw new Error('JOY_CODE_SESSION_INVALID_EXPECTED_REVISION');
  if (!isRevision(request.revision) || request.revision.length > 256)
    throw new Error('JOY_CODE_SESSION_INVALID_REVISION');
  if (!isRevision(request.expectedProjectRevision))
    throw new Error('JOY_CODE_SESSION_INVALID_PROJECT_REVISION');
  if (
    typeof request.payload !== 'string' ||
    byteLength(request.payload) > JOY_CODE_SESSION_MAX_PAYLOAD_BYTES
  )
    throw new Error('JOY_CODE_SESSION_PAYLOAD_EXCEEDS_BOUND');
}

function isValidProjectRow(row: ProjectRow, projectId: string): boolean {
  if (
    row.schema_version !== JOY_CODE_SESSION_RECORD_VERSION ||
    row.project_id !== projectId ||
    !isRevision(row.revision) ||
    typeof row.payload !== 'string' ||
    byteLength(row.payload) > JOY_CODE_SESSION_MAX_PAYLOAD_BYTES ||
    !isSha256(row.payload_sha256) ||
    !isValidUtf8Payload(row.payload, row.payload_bytes, row.payload_sha256)
  )
    return false;
  try {
    return isJoyCodeProjectSessionContract(JSON.parse(row.payload) as unknown, projectId);
  } catch {
    return false;
  }
}

function isValidUtf8Payload(payload: string, bytes: Uint8Array, digest: string): boolean {
  return (
    bytes instanceof Uint8Array &&
    Buffer.from(payload, 'utf8').equals(Buffer.from(bytes)) &&
    createHash('sha256').update(bytes).digest('hex') === digest
  );
}

function assertScope(value: string, label: string): void {
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    value.length > 128 ||
    !/^[A-Za-z0-9][A-Za-z0-9._:-]*$/.test(value)
  )
    throw new Error(`JOY_CODE_SESSION_INVALID_${label.toUpperCase().replaceAll(' ', '_')}`);
}

function isRevision(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    /^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/.test(value) &&
    !/(?:api[_-]?key|secret|token|password|credential|private[_-]?key|bearer|sk-|AIza)/i.test(value)
  );
}

function byteLength(value: string): number {
  return Buffer.byteLength(value, 'utf8');
}

function sha256(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

function isSha256(value: unknown): value is string {
  return typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
}

// Only portable validated records and their replay receipts belong in a
// migrated project. Raw repair quarantine and agent slots stay in the backup.
export const SESSION_MIGRATION_TABLES = [
  'joy_code_session_records',
  'joy_code_session_receipts',
  'joy_code_session_project_records',
  'joy_code_session_project_receipts',
] as const;

export function ensureSessionMigrationTables(db: DatabaseSync): void {
  db.exec(
    `CREATE TABLE IF NOT EXISTS joy_code_session_records (
         project_id TEXT NOT NULL,
         session_id TEXT NOT NULL,
         schema_version INTEGER NOT NULL,
         revision TEXT NOT NULL,
         payload TEXT NOT NULL,
         payload_sha256 TEXT NOT NULL,
         PRIMARY KEY (project_id, session_id)
       )`,
  );
  db.exec(
    `CREATE TABLE IF NOT EXISTS joy_code_session_receipts (
         project_id TEXT NOT NULL,
         session_id TEXT NOT NULL,
         operation_id_sha256 TEXT NOT NULL,
         schema_version INTEGER NOT NULL,
         request_sha256 TEXT NOT NULL,
         committed_revision TEXT NOT NULL,
         PRIMARY KEY (project_id, session_id, operation_id_sha256)
       )`,
  );
  db.exec(
    'CREATE INDEX IF NOT EXISTS joy_code_session_receipts_project ON joy_code_session_receipts(project_id)',
  );
  db.exec(
    `CREATE TABLE IF NOT EXISTS joy_code_session_project_records (
         project_id TEXT PRIMARY KEY NOT NULL,
         schema_version INTEGER NOT NULL,
         revision TEXT NOT NULL,
         payload TEXT NOT NULL,
         payload_sha256 TEXT NOT NULL
       )`,
  );
  db.exec(
    `CREATE TABLE IF NOT EXISTS joy_code_session_project_receipts (
         project_id TEXT NOT NULL,
         operation_id_sha256 TEXT NOT NULL,
         schema_version INTEGER NOT NULL,
         request_sha256 TEXT NOT NULL,
         committed_revision TEXT NOT NULL,
         PRIMARY KEY (project_id, operation_id_sha256)
       )`,
  );
  db.exec(
    'CREATE INDEX IF NOT EXISTS joy_code_session_project_receipts_project ON joy_code_session_project_receipts(project_id)',
  );
}

export function readMigrationSessions(db: DatabaseSync, projectId: string, folder = false) {
  const fail = (): never => {
    throw new Error('JOY_CODE_SESSION_MIGRATION_UNVERIFIED');
  };
  return SESSION_MIGRATION_TABLES.map((table) => {
    const legacy = !table.startsWith('joy_code_session_project_');
    const receipt = table.endsWith('_receipts');
    const limit = receipt
      ? JOY_CODE_SESSION_MAX_RECEIPTS_PER_PROJECT
      : legacy
        ? JOY_CODE_SESSION_MAX_SESSIONS_PER_PROJECT
        : 1;
    const columns = [
      'project_id',
      ...(legacy ? ['session_id'] : []),
      ...(receipt
        ? ['operation_id_sha256', 'schema_version', 'request_sha256', 'committed_revision']
        : ['schema_version', 'revision', 'payload', 'payload_sha256']),
    ];
    const rows: Record<string, string | number>[] = [];
    const schema = db
      .prepare('SELECT type FROM sqlite_schema WHERE name=? COLLATE NOCASE')
      .get(table);
    if (!schema) return { table, columns, rows };
    if (
      schema.type !== 'table' ||
      db
        .prepare(`PRAGMA table_xinfo(${table})`)
        .all()
        .map((row) => row.name)
        .join(',') !== columns.join(',')
    )
      fail();
    // Bound SQLite values before crossing into JS. Refuse extra project rows
    // in the destination even when the expected project has no sessions.
    if (
      folder &&
      db.prepare(`SELECT 1 FROM ${table} WHERE project_id IS NOT ? LIMIT 1`).get(projectId)
    )
      fail();
    const guards = columns.map((column) =>
      column === 'schema_version'
        ? "typeof(schema_version)='integer' AND schema_version=1"
        : `typeof(${column})='text' AND length(CAST(${column} AS BLOB)) <= ${column === 'payload' ? JOY_CODE_SESSION_MAX_PAYLOAD_BYTES : 256} AND instr(${column},char(0))=0`,
    );
    if (
      db
        .prepare(
          `SELECT 1 FROM ${table} WHERE project_id=? AND NOT (${guards.join(' AND ')}) LIMIT 1`,
        )
        .get(projectId)
    )
      fail();
    const result = db
      .prepare(
        `SELECT ${columns.join(',')}${receipt ? '' : ', CAST(payload AS BLOB) AS payload_bytes'} FROM ${table} WHERE project_id=? ORDER BY rowid LIMIT ?`,
      )
      .all(projectId, limit + 1);
    if (result.length > limit) fail();
    for (const row of result) {
      if (
        row.project_id !== projectId ||
        (legacy && (typeof row.session_id !== 'string' || !isRevision(row.session_id)))
      )
        fail();
      if (receipt) {
        if (
          !isSha256(row.operation_id_sha256) ||
          !isSha256(row.request_sha256) ||
          !isRevision(row.committed_revision)
        )
          fail();
      } else {
        if (
          !isRevision(row.revision) ||
          typeof row.payload !== 'string' ||
          !(row.payload_bytes instanceof Uint8Array) ||
          !isSha256(row.payload_sha256) ||
          !isValidUtf8Payload(row.payload, row.payload_bytes, row.payload_sha256)
        )
          fail();
        try {
          const contract: unknown = JSON.parse(String(row.payload));
          if (
            !isJoyCodeProjectSessionContract(contract, projectId) ||
            (legacy && !contract.sessions.some((session) => session.id === row.session_id))
          )
            fail();
        } catch {
          fail();
        }
      }
      delete row.payload_bytes;
      rows.push(row as Record<string, string | number>);
    }
    return { table, columns, rows };
  });
}
