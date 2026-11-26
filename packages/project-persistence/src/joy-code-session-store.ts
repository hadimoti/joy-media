/**
 * Document-agnostic SQLite storage for project-scoped Joy Code session records.
 * Callers validate the session document before passing its serialized payload.
 * This module stores user-visible local data but never logs or projects payloads.
 */
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { isJoyCodeProjectSessionContract } from './joy-code-session-validation.js';

export const JOY_CODE_SESSION_RECORD_VERSION = 1 as const;
export const JOY_CODE_SESSION_MAX_PAYLOAD_BYTES = 512 * 1024;
export const JOY_CODE_SESSION_MAX_SESSIONS_PER_PROJECT = 20;
export const JOY_CODE_SESSION_MAX_RECEIPTS_PER_PROJECT = 256;

/** True only for the store's fixed, non-content corruption sentinel. */
export function isJoyCodeSessionStoreCorruption(error: unknown): boolean {
  return (
    error instanceof Error &&
    ['JOY_CODE_SESSION_RECORD_CORRUPT', 'JOY_CODE_SESSION_RECEIPT_CORRUPT'].includes(error.message)
  );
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

export type JoyCodeSessionScopedReadResult =
  | { readonly status: 'missing' }
  | { readonly status: 'project-missing' }
  | { readonly status: 'stale-project'; readonly currentProjectRevision: string }
  | {
      readonly status: 'ready';
      readonly projectRevision: string;
      readonly record: JoyCodeSessionRecord;
    };

export type JoyCodeSessionProjectReadResult =
  | { readonly status: 'missing' }
  | { readonly status: 'project-missing' }
  | { readonly status: 'corrupt' }
  | { readonly status: 'stale-project'; readonly currentProjectRevision: string }
  | {
      readonly status: 'ready';
      readonly projectRevision: string;
      readonly record: JoyCodeSessionProjectRecord;
    };

interface SessionRow {
  readonly schema_version: number;
  readonly project_id: string;
  readonly session_id: string;
  readonly revision: string;
  readonly payload: string;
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
    this.db.exec(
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
    this.db.exec(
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
    this.db.exec(
      'CREATE INDEX IF NOT EXISTS joy_code_session_receipts_project ON joy_code_session_receipts(project_id)',
    );
    this.db.exec(
      `CREATE TABLE IF NOT EXISTS joy_code_session_project_records (
         project_id TEXT PRIMARY KEY NOT NULL,
         schema_version INTEGER NOT NULL,
         revision TEXT NOT NULL,
         payload TEXT NOT NULL,
         payload_sha256 TEXT NOT NULL
       )`,
    );
    this.db.exec(
      `CREATE TABLE IF NOT EXISTS joy_code_session_project_receipts (
         project_id TEXT NOT NULL,
         operation_id_sha256 TEXT NOT NULL,
         schema_version INTEGER NOT NULL,
         request_sha256 TEXT NOT NULL,
         committed_revision TEXT NOT NULL,
         PRIMARY KEY (project_id, operation_id_sha256)
       )`,
    );
    this.db.exec(
      'CREATE INDEX IF NOT EXISTS joy_code_session_project_receipts_project ON joy_code_session_project_receipts(project_id)',
    );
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

      const row = this.db
        .prepare(
          `SELECT schema_version, project_id, revision, payload, payload_sha256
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
        } as const;
      }

      const legacy = this.readLegacyProjectContract(projectId);
      if (legacy.status === 'corrupt') return { status: 'corrupt' } as const;
      return legacy.record === undefined
        ? ({ status: 'missing' } as const)
        : ({
            status: 'ready',
            projectRevision: head.revision,
            record: {
              schemaVersion: JOY_CODE_SESSION_RECORD_VERSION,
              projectId,
              revision: null,
              payload: legacy.record,
            },
          } as const);
    });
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

      const current = this.db
        .prepare(
          `SELECT schema_version, project_id, revision, payload, payload_sha256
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
      return { status: 'committed', revision: request.revision } as const;
    });
  }

  read(projectId: string, sessionId: string): JoyCodeSessionRecord | undefined {
    assertScope(projectId, 'project ID');
    assertScope(sessionId, 'session ID');
    const row = this.db
      .prepare(
        `SELECT schema_version, project_id, session_id, revision, payload, payload_sha256
         FROM joy_code_session_records WHERE project_id = ? AND session_id = ?`,
      )
      .get(projectId, sessionId) as unknown as SessionRow | undefined;
    if (row === undefined) return undefined;
    if (
      row.schema_version !== JOY_CODE_SESSION_RECORD_VERSION ||
      row.project_id !== projectId ||
      row.session_id !== sessionId ||
      !isRevision(row.revision) ||
      typeof row.payload !== 'string' ||
      byteLength(row.payload) > JOY_CODE_SESSION_MAX_PAYLOAD_BYTES ||
      !isSha256(row.payload_sha256) ||
      sha256(row.payload) !== row.payload_sha256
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
    const rows = this.db
      .prepare(
        `SELECT schema_version, project_id, session_id, revision, payload, payload_sha256
         FROM joy_code_session_records WHERE project_id = ?`,
      )
      .all(projectId) as unknown as SessionRow[];
    if (rows.length === 0) return { status: 'none' };
    const candidates: Array<{ readonly revision: number; readonly payload: string }> = [];
    for (const row of rows) {
      if (
        row.schema_version !== JOY_CODE_SESSION_RECORD_VERSION ||
        row.project_id !== projectId ||
        typeof row.session_id !== 'string' ||
        !isRevision(row.revision) ||
        typeof row.payload !== 'string' ||
        byteLength(row.payload) > JOY_CODE_SESSION_MAX_PAYLOAD_BYTES ||
        !isSha256(row.payload_sha256) ||
        sha256(row.payload) !== row.payload_sha256
      )
        return { status: 'corrupt' };
      try {
        const value: unknown = JSON.parse(row.payload);
        if (
          isJoyCodeProjectSessionContract(value, projectId) &&
          value.sessions.some((session) => session.id === row.session_id)
        )
          candidates.push({ revision: value.revision, payload: row.payload });
      } catch {
        // Other rows can still contain a valid committed migration candidate.
      }
    }
    if (candidates.length === 0) return { status: 'corrupt' };
    const highestRevision = Math.max(...candidates.map((item) => item.revision));
    const newest = candidates.filter((item) => item.revision === highestRevision);
    if (new Set(newest.map((item) => item.payload)).size !== 1) return { status: 'corrupt' };
    return { status: 'found', record: newest[0]!.payload };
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
    sha256(row.payload) !== row.payload_sha256
  )
    return false;
  try {
    return isJoyCodeProjectSessionContract(JSON.parse(row.payload) as unknown, projectId);
  } catch {
    return false;
  }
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
