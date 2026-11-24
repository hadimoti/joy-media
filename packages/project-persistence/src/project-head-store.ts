/** Atomic SQLite head and idempotency-receipt storage for the desktop host. */
import { Buffer } from 'node:buffer';
import { createHash, randomUUID } from 'node:crypto';
import { statSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import {
  validateArtifactContentRef,
  validateArtifactProvenance,
  validateCreativeArtifact,
  validateJoyProjectV1,
  validateLookInstancesDocument,
  validateSpikeProject,
  validateWorkflowGraph,
} from '@joy-media/project-schema';
import type { ProjectDocumentBundle } from './project-package.js';
import { isLocalProcessAlive } from './asset-catalog-lock.js';
import { deleteJoyCodeSessionProjectRowsInTransaction } from './joy-code-session-store.js';

export const MAX_PROJECT_HEAD_RESPONSE_BYTES = 32 * 1024 * 1024;

export interface ProjectHeadCommitRequest {
  readonly projectId: string;
  readonly requestKey: string;
  /** Explicitly null for the first project head. */
  readonly expectedRevision: string | null;
  readonly bundle: ProjectDocumentBundle;
  readonly policyDigest: string;
  readonly operationDigest: string;
}

export interface ProjectHeadDuplicateRequest {
  readonly sourceProjectId: string;
  readonly expectedSourceRevision: string;
  readonly projectId: string;
  readonly requestKey: string;
  readonly title: string;
}

export interface ProjectHeadDuplicateResult {
  readonly receipt: ProjectHeadReceipt;
  readonly replayed: boolean;
}

/** The receipt contains identities and revisions only, never project content. */
export interface ProjectHeadReceipt {
  readonly projectId: string;
  readonly baseRevision: string | null;
  readonly resultingRevision: string;
}

export interface ProjectHead {
  readonly projectId: string;
  readonly revision: string;
  readonly bundle: ProjectDocumentBundle;
}

export type ProjectHeadStatus =
  { readonly kind: 'found'; readonly revision: string } | { readonly kind: 'missing' | 'purged' };

export interface ProjectLifecycleRequest {
  readonly action: 'trash' | 'restore';
  readonly projectId: string;
  readonly requestKey: string;
  readonly expectedRevision: string;
  /** Lifecycle-only CAS token; ordinary content saves do not use it. */
  readonly expectedGeneration: number;
  readonly policyDigest: string;
  readonly operationDigest: string;
}

export interface ProjectLifecycleReceipt {
  readonly projectId: string;
  readonly action: 'trash' | 'restore';
  readonly state: 'trashed' | 'active';
  readonly baseRevision: string;
  readonly resultingRevision: string;
  readonly replayed: boolean;
}

export type ProjectLifecycleState =
  | { readonly kind: 'missing' | 'purged' }
  | {
      readonly kind: 'found';
      readonly state: 'active' | 'trashed' | 'trashed-changed' | 'unsupported';
      readonly generation: number;
      readonly headRevision: string;
      readonly lifecycleRevision: string | null;
    };

export type SavedProjectLifecycle =
  | { readonly kind: 'missing' | 'purged'; readonly projectId: string }
  | {
      readonly kind: 'found';
      readonly projectId: string;
      readonly head: ProjectHead;
      readonly state: 'active' | 'trashed' | 'trashed-changed' | 'unsupported';
      readonly generation: number;
      readonly lifecycleRevision: string | null;
    };

export class InvalidProjectHeadInputError extends Error {
  readonly code = 'PROJECT_HEAD_INVALID_INPUT';
  constructor(message: string) {
    super(message);
    this.name = 'InvalidProjectHeadInputError';
  }
}

export class ProjectHeadRequestConflictError extends Error {
  readonly code = 'PROJECT_HEAD_REQUEST_CONFLICT';
  constructor() {
    super('The request key is already bound to different project input.');
    this.name = 'ProjectHeadRequestConflictError';
  }
}

export class ProjectHeadRequestRetiredError extends Error {
  readonly code = 'PROJECT_HEAD_REQUEST_RETIRED';
  constructor() {
    super('The approved project head request was retired.');
    this.name = 'ProjectHeadRequestRetiredError';
  }
}

export class ProjectHeadTrashedError extends Error {
  readonly code = 'PROJECT_TRASHED';
  constructor() {
    super('The saved project is in Trash. Restore it before editing.');
    this.name = 'ProjectHeadTrashedError';
  }
}

export class ProjectLifecycleConflictError extends Error {
  readonly code = 'PROJECT_LIFECYCLE_CONFLICT';
  constructor() {
    super('The project lifecycle state no longer matches the approved operation.');
    this.name = 'ProjectLifecycleConflictError';
  }
}

export class ProjectLifecycleUnsupportedError extends Error {
  readonly code = 'PROJECT_LIFECYCLE_UNSUPPORTED';
  constructor() {
    super('The saved project lifecycle metadata uses an unsupported schema version.');
    this.name = 'ProjectLifecycleUnsupportedError';
  }
}

export class StaleProjectHeadError extends Error {
  readonly code = 'PROJECT_HEAD_STALE';
  constructor(readonly currentRevision: string | null) {
    super('The expected project head is stale.');
    this.name = 'StaleProjectHeadError';
  }
}

export class ProjectHeadPublicationInProgressError extends Error {
  readonly code = 'PROJECT_HEAD_PUBLICATION_IN_PROGRESS';
  constructor() {
    super('An active render is publishing its output. Try again when it finishes.');
    this.name = 'ProjectHeadPublicationInProgressError';
  }
}

export class ProjectHeadDuplicateTargetConflictError extends Error {
  readonly code = 'PROJECT_DUPLICATE_ID_CONFLICT';
  constructor() {
    super('The deterministic duplicate identity is already occupied.');
    this.name = 'ProjectHeadDuplicateTargetConflictError';
  }
}

interface ReceiptRow {
  readonly project_id: string;
  readonly request_key_digest: string;
  readonly base_revision: string | null;
  readonly input_digest: string;
  readonly policy_digest_hash: string;
  readonly operation_digest_hash: string;
  readonly resulting_revision: string;
}

interface RetiredRequestRow {
  readonly project_id: string;
  readonly request_key_digest: string;
  readonly base_revision: string;
  readonly input_digest: string;
  readonly policy_digest_hash: string;
  readonly operation_digest_hash: string;
}

export type ProjectHeadRequestLookup =
  | { readonly kind: 'found'; readonly receipt: ProjectHeadReceipt }
  | { readonly kind: 'missing' | 'retired' };

export type ProjectHeadRetirementResult =
  { readonly kind: 'retired' } | { readonly kind: 'saved'; readonly receipt: ProjectHeadReceipt };

interface HeadRow {
  readonly project_id: string;
  readonly revision: string;
  readonly bundle_json: string;
}

interface LifecycleRow {
  readonly project_id: string;
  readonly schema_version: number;
  readonly state: string;
  readonly generation: number;
  readonly lifecycle_revision: string;
}

/**
 * Desktop-only atomic project head primitive. Request content identity is the
 * SHA-256 of the exact UTF-8 bytes emitted by JSON.stringify(bundle); replay
 * also compares the base revision and both supplied policy/operation digests.
 */
export class SqliteProjectHeadStore {
  private readonly db: DatabaseSync;

  constructor(filePath: string) {
    this.db = new DatabaseSync(filePath);
    this.db.exec('PRAGMA busy_timeout = 5000');
    this.db.exec('PRAGMA journal_mode = WAL');
    this.db.exec('PRAGMA foreign_keys = ON');
    this.db.exec(`CREATE TABLE IF NOT EXISTS project_heads (
      project_id TEXT PRIMARY KEY NOT NULL,
      revision TEXT NOT NULL,
      bundle_json TEXT NOT NULL
    )`);
    this.db.exec(`CREATE TABLE IF NOT EXISTS project_head_receipts (
      project_id TEXT NOT NULL,
      request_key_digest TEXT NOT NULL,
      base_revision TEXT,
      input_digest TEXT NOT NULL,
      policy_digest_hash TEXT NOT NULL,
      operation_digest_hash TEXT NOT NULL,
      resulting_revision TEXT NOT NULL,
      PRIMARY KEY (project_id, request_key_digest)
    )`);
    this.db.exec(`CREATE TABLE IF NOT EXISTS project_head_retired_requests (
      project_id TEXT NOT NULL,
      request_key_digest TEXT NOT NULL,
      base_revision TEXT NOT NULL,
      input_digest TEXT NOT NULL,
      policy_digest_hash TEXT NOT NULL,
      operation_digest_hash TEXT NOT NULL,
      PRIMARY KEY (project_id, request_key_digest)
    )`);
    this.db.exec(`CREATE TABLE IF NOT EXISTS project_head_tombstones (
      project_id TEXT PRIMARY KEY NOT NULL
    )`);
    this.db.exec(`CREATE TABLE IF NOT EXISTS project_head_undo (
      project_id TEXT PRIMARY KEY NOT NULL,
      applied_revision TEXT NOT NULL,
      base_revision TEXT NOT NULL,
      bundle_json TEXT NOT NULL
    )`);
    this.db.exec(`CREATE TABLE IF NOT EXISTS project_lifecycle_v1 (
      project_id TEXT PRIMARY KEY NOT NULL,
      schema_version INTEGER NOT NULL,
      state TEXT NOT NULL,
      generation INTEGER NOT NULL,
      lifecycle_revision TEXT NOT NULL
    )`);
    // These durable triggers also fence older SQLite writers that do not know
    // about project lifecycle metadata.
    this.db.exec(`CREATE TRIGGER IF NOT EXISTS project_heads_block_trashed_update
      BEFORE UPDATE ON project_heads
      WHEN EXISTS (
        SELECT 1 FROM project_lifecycle_v1
        WHERE project_id = OLD.project_id AND state = 'trashed'
      )
      OR EXISTS (SELECT 1 FROM project_head_tombstones WHERE project_id = OLD.project_id)
      BEGIN SELECT RAISE(ABORT, 'PROJECT_TRASHED'); END`);
    this.db.exec(`CREATE TRIGGER IF NOT EXISTS project_heads_block_trashed_insert
      BEFORE INSERT ON project_heads
      WHEN EXISTS (
        SELECT 1 FROM project_lifecycle_v1
        WHERE project_id = NEW.project_id AND state = 'trashed'
      )
      OR EXISTS (SELECT 1 FROM project_head_tombstones WHERE project_id = NEW.project_id)
      BEGIN SELECT RAISE(ABORT, 'PROJECT_TRASHED'); END`);
    this.db.exec(`CREATE TRIGGER IF NOT EXISTS project_heads_block_unapproved_delete
      BEFORE DELETE ON project_heads
      WHEN NOT EXISTS (
        SELECT 1 FROM project_head_tombstones WHERE project_id = OLD.project_id
      )
      BEGIN SELECT RAISE(ABORT, 'PROJECT_PURGE_REQUIRED'); END`);
  }

  commit(request: ProjectHeadCommitRequest): ProjectHeadReceipt {
    return this.#commit(request, false);
  }

  /** Record an exact inverse snapshot for the latest reviewed edit in the receipt transaction. */
  commitWithUndo(request: ProjectHeadCommitRequest): ProjectHeadReceipt {
    return this.#commit(request, true);
  }

  /** Atomically change reversible lifecycle metadata and record its replay receipt. */
  transitionProjectLifecycle(request: ProjectLifecycleRequest): ProjectLifecycleReceipt {
    validateProjectLifecycleRequest(request);
    const inputDigest = hash(
      JSON.stringify({
        version: 1,
        action: request.action,
        projectId: request.projectId,
        expectedRevision: request.expectedRevision,
        expectedGeneration: request.expectedGeneration,
      }),
    );
    this.db.exec('BEGIN IMMEDIATE');
    try {
      if (this.#isPurged(request.projectId)) throw new StaleProjectHeadError(null);
      const retired = this.#readRetiredRequest(request.projectId, request.requestKey);
      if (retired !== undefined) throw new ProjectHeadRequestRetiredError();
      const prior = this.db
        .prepare(
          `SELECT project_id, request_key_digest, base_revision, input_digest, policy_digest_hash,
                  operation_digest_hash, resulting_revision
           FROM project_head_receipts WHERE project_id = ? AND request_key_digest = ?`,
        )
        .get(request.projectId, hash(request.requestKey)) as unknown as ReceiptRow | undefined;
      if (prior !== undefined) {
        if (
          prior.project_id !== request.projectId ||
          prior.request_key_digest !== hash(request.requestKey) ||
          prior.base_revision !== request.expectedRevision ||
          prior.input_digest !== inputDigest ||
          prior.policy_digest_hash !== hash(request.policyDigest) ||
          prior.operation_digest_hash !== hash(request.operationDigest) ||
          !isStoredRevision(prior.resulting_revision)
        )
          throw new ProjectHeadRequestConflictError();
        this.db.exec('COMMIT');
        return makeLifecycleReceipt(request, prior.resulting_revision, true);
      }

      const head = this.db
        .prepare('SELECT project_id, revision FROM project_heads WHERE project_id = ?')
        .get(request.projectId);
      const currentRevision = (head?.['revision'] as string | undefined) ?? null;
      if (currentRevision !== request.expectedRevision)
        throw new StaleProjectHeadError(currentRevision);
      const existing = this.#readProjectLifecycleRow(request.projectId);
      if (existing !== undefined && existing.schema_version !== 1)
        throw new ProjectLifecycleUnsupportedError();
      const currentState = existing?.state ?? 'active';
      if ((existing?.generation ?? 0) !== request.expectedGeneration)
        throw new ProjectLifecycleConflictError();
      if (currentState !== (request.action === 'trash' ? 'active' : 'trashed'))
        throw new ProjectLifecycleConflictError();
      const generation = (existing?.generation ?? 0) + 1;
      if (!Number.isSafeInteger(generation)) throw new ProjectLifecycleUnsupportedError();

      this.db
        .prepare(
          `INSERT INTO project_lifecycle_v1
             (project_id, schema_version, state, generation, lifecycle_revision)
           VALUES (?, 1, ?, ?, ?)
           ON CONFLICT(project_id) DO UPDATE SET schema_version = 1, state = excluded.state,
             generation = excluded.generation, lifecycle_revision = excluded.lifecycle_revision`,
        )
        .run(
          request.projectId,
          request.action === 'trash' ? 'trashed' : 'active',
          generation,
          request.expectedRevision,
        );
      this.db
        .prepare(
          `INSERT INTO project_head_receipts
             (project_id, request_key_digest, base_revision, input_digest, policy_digest_hash,
              operation_digest_hash, resulting_revision)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          request.projectId,
          hash(request.requestKey),
          request.expectedRevision,
          inputDigest,
          hash(request.policyDigest),
          hash(request.operationDigest),
          request.expectedRevision,
        );
      this.db.exec('COMMIT');
      return makeLifecycleReceipt(request, request.expectedRevision, false);
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  projectLifecycle(projectId: string): ProjectLifecycleState {
    validateProjectId(projectId);
    this.db.exec('BEGIN');
    try {
      const result = this.#projectLifecycleInTransaction(projectId);
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  #projectLifecycleInTransaction(projectId: string): ProjectLifecycleState {
    const head = this.db
      .prepare('SELECT revision FROM project_heads WHERE project_id = ?')
      .get(projectId);
    const revision = head?.['revision'];
    if (revision === undefined)
      return this.#isPurged(projectId) ? { kind: 'purged' } : { kind: 'missing' };
    if (!isStoredRevision(revision)) throw new Error('Stored project head identity is invalid.');
    const row = this.#readProjectLifecycleRow(projectId);
    if (row === undefined)
      return {
        kind: 'found',
        state: 'active',
        generation: 0,
        headRevision: revision,
        lifecycleRevision: null,
      };
    if (
      !Number.isSafeInteger(row.generation) ||
      row.generation < 1 ||
      !isStoredRevision(row.lifecycle_revision)
    )
      throw new Error('Stored project lifecycle identity is invalid.');
    if (row.schema_version !== 1)
      return {
        kind: 'found',
        state: 'unsupported',
        generation: row.generation,
        headRevision: revision,
        lifecycleRevision: row.lifecycle_revision,
      };
    if (row.state !== 'active' && row.state !== 'trashed')
      throw new Error('Stored project lifecycle state is invalid.');
    return {
      kind: 'found',
      state:
        row.state === 'trashed' && row.lifecycle_revision !== revision
          ? 'trashed-changed'
          : row.state,
      generation: row.generation,
      headRevision: revision,
      lifecycleRevision: row.lifecycle_revision,
    };
  }

  /** Atomically replay, compare the source revision, and create a first duplicate head. */
  duplicateProjectFromSource(request: ProjectHeadDuplicateRequest): ProjectHeadDuplicateResult {
    validateProjectId(request.sourceProjectId);
    validateProjectId(request.projectId);
    validateBoundedString(request.expectedSourceRevision, 'expectedSourceRevision', 256);
    validateBoundedString(request.requestKey, 'requestKey', 256);
    validateBoundedString(request.title, 'title', 255);
    if (
      [...request.title].some((character) => {
        const code = character.codePointAt(0)!;
        return code < 0x20 || code === 0x7f;
      }) ||
      request.sourceProjectId === request.projectId
    )
      throw new InvalidProjectHeadInputError('The duplicate target or title is invalid.');

    const policyDigest = 'native-project-duplicate-v1';
    const operationDigest = createHash('sha256')
      .update(
        JSON.stringify({
          operation: 'project.duplicate.native',
          sourceProjectId: request.sourceProjectId,
          expectedSourceRevision: request.expectedSourceRevision,
          title: request.title,
        }),
        'utf8',
      )
      .digest('hex');
    const keyDigest = hash(request.requestKey);
    this.db.exec('BEGIN IMMEDIATE');
    try {
      if (this.#isPurged(request.projectId)) throw new StaleProjectHeadError(null);
      const retired = this.#readRetiredRequest(request.projectId, request.requestKey);
      if (retired !== undefined) {
        if (
          retired.base_revision !== null ||
          retired.policy_digest_hash !== hash(policyDigest) ||
          retired.operation_digest_hash !== hash(operationDigest)
        )
          throw new ProjectHeadRequestConflictError();
        throw new ProjectHeadRequestRetiredError();
      }

      const prior = this.db
        .prepare(
          `SELECT project_id, request_key_digest, base_revision, input_digest, policy_digest_hash,
                operation_digest_hash, resulting_revision
         FROM project_head_receipts WHERE project_id = ? AND request_key_digest = ?`,
        )
        .get(request.projectId, keyDigest) as unknown as ReceiptRow | undefined;
      if (prior !== undefined) {
        if (
          prior.base_revision !== null ||
          prior.policy_digest_hash !== hash(policyDigest) ||
          prior.operation_digest_hash !== hash(operationDigest)
        )
          throw new ProjectHeadRequestConflictError();
        this.db.exec('COMMIT');
        return { receipt: receiptFromRow(prior), replayed: true };
      }

      const sourceRow = this.db
        .prepare('SELECT project_id, revision, bundle_json FROM project_heads WHERE project_id = ?')
        .get(request.sourceProjectId) as unknown as HeadRow | undefined;
      const source = decodeProjectHeadRow(sourceRow, request.sourceProjectId);
      const sourceLifecycle = this.#readProjectLifecycleRow(request.sourceProjectId);
      if (sourceLifecycle !== undefined && sourceLifecycle.schema_version !== 1)
        throw new ProjectLifecycleUnsupportedError();
      if (sourceLifecycle?.state === 'trashed') throw new ProjectHeadTrashedError();
      if (source === undefined || source.revision !== request.expectedSourceRevision)
        throw new StaleProjectHeadError(source?.revision ?? null);

      const target = this.db
        .prepare('SELECT project_id, revision, bundle_json FROM project_heads WHERE project_id = ?')
        .get(request.projectId) as unknown as HeadRow | undefined;
      if (target !== undefined) throw new ProjectHeadDuplicateTargetConflictError();

      const updatedAtMs = Date.parse(source.bundle.visual.updatedAt);
      if (!Number.isFinite(updatedAtMs))
        throw new InvalidProjectHeadInputError('The source update timestamp is invalid.');
      const updatedAt = new Date(updatedAtMs + 1).toISOString();
      const bundle: ProjectDocumentBundle = {
        ...source.bundle,
        timeline: { ...source.bundle.timeline, id: request.projectId },
        visual: {
          ...source.bundle.visual,
          id: request.projectId,
          title: request.title,
          createdAt: updatedAt,
          updatedAt,
        },
        lookInstances: { ...source.bundle.lookInstances, id: request.projectId },
      };
      const commitRequest: ProjectHeadCommitRequest = {
        projectId: request.projectId,
        requestKey: request.requestKey,
        expectedRevision: null,
        bundle,
        policyDigest,
        operationDigest,
      };
      const { serializedBundle, inputDigest } = validateRequest(commitRequest);
      const resultingRevision = `revision-${randomUUID()}`;
      this.db
        .prepare('INSERT INTO project_heads (project_id, revision, bundle_json) VALUES (?, ?, ?)')
        .run(request.projectId, resultingRevision, serializedBundle);
      this.db
        .prepare(
          `INSERT INTO project_head_receipts
           (project_id, request_key_digest, base_revision, input_digest, policy_digest_hash,
            operation_digest_hash, resulting_revision)
         VALUES (?, ?, NULL, ?, ?, ?, ?)`,
        )
        .run(
          request.projectId,
          keyDigest,
          inputDigest,
          hash(policyDigest),
          hash(operationDigest),
          resultingRevision,
        );
      this.db.exec('COMMIT');
      return {
        receipt: { projectId: request.projectId, baseRevision: null, resultingRevision },
        replayed: false,
      };
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  #commit(request: ProjectHeadCommitRequest, keepUndo: boolean): ProjectHeadReceipt {
    const { serializedBundle, inputDigest } = validateRequest(request);
    this.db.exec('BEGIN IMMEDIATE');
    try {
      if (this.#isPurged(request.projectId)) throw new StaleProjectHeadError(null);
      const retired = this.#readRetiredRequest(request.projectId, request.requestKey);
      if (retired !== undefined) {
        assertRetiredRequestMatches(retired, request, inputDigest);
        throw new ProjectHeadRequestRetiredError();
      }
      const previous = this.db
        .prepare(
          `SELECT project_id, request_key_digest, base_revision, input_digest, policy_digest_hash,
                  operation_digest_hash, resulting_revision
           FROM project_head_receipts WHERE project_id = ? AND request_key_digest = ?`,
        )
        .get(request.projectId, hash(request.requestKey)) as unknown as ReceiptRow | undefined;
      if (previous !== undefined) {
        if (
          previous.base_revision !== request.expectedRevision ||
          previous.input_digest !== inputDigest ||
          previous.policy_digest_hash !== hash(request.policyDigest) ||
          previous.operation_digest_hash !== hash(request.operationDigest)
        ) {
          throw new ProjectHeadRequestConflictError();
        }
        this.db.exec('COMMIT');
        return receiptFromRow(previous);
      }

      const head = this.db
        .prepare('SELECT project_id, revision, bundle_json FROM project_heads WHERE project_id = ?')
        .get(request.projectId) as unknown as HeadRow | undefined;
      const lifecycle = this.#readProjectLifecycleRow(request.projectId);
      if (lifecycle !== undefined && lifecycle.schema_version !== 1)
        throw new ProjectLifecycleUnsupportedError();
      if (lifecycle?.state === 'trashed') throw new ProjectHeadTrashedError();
      const currentRevision = head?.revision ?? null;
      if (currentRevision !== request.expectedRevision) {
        throw new StaleProjectHeadError(currentRevision);
      }
      if (keepUndo && head === undefined) {
        throw new InvalidProjectHeadInputError(
          'An existing project revision is required for undo.',
        );
      }

      const resultingRevision = `revision-${randomUUID()}`;
      if (head === undefined) {
        this.db
          .prepare('INSERT INTO project_heads (project_id, revision, bundle_json) VALUES (?, ?, ?)')
          .run(request.projectId, resultingRevision, serializedBundle);
      } else {
        this.db
          .prepare('UPDATE project_heads SET revision = ?, bundle_json = ? WHERE project_id = ?')
          .run(resultingRevision, serializedBundle, request.projectId);
      }
      if (keepUndo && head !== undefined) {
        this.db
          .prepare(
            `INSERT INTO project_head_undo (project_id, applied_revision, base_revision, bundle_json)
          VALUES (?, ?, ?, ?) ON CONFLICT(project_id) DO UPDATE SET
            applied_revision = excluded.applied_revision,
            base_revision = excluded.base_revision,
            bundle_json = excluded.bundle_json
        `,
          )
          .run(request.projectId, resultingRevision, head.revision, head.bundle_json);
      } else if (head !== undefined) {
        this.db
          .prepare('DELETE FROM project_head_undo WHERE project_id = ?')
          .run(request.projectId);
      }
      this.db
        .prepare(
          `INSERT INTO project_head_receipts
             (project_id, request_key_digest, base_revision, input_digest, policy_digest_hash,
              operation_digest_hash, resulting_revision)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          request.projectId,
          hash(request.requestKey),
          request.expectedRevision,
          inputDigest,
          hash(request.policyDigest),
          hash(request.operationDigest),
          resultingRevision,
        );
      this.db.exec('COMMIT');
      return {
        projectId: request.projectId,
        baseRevision: request.expectedRevision,
        resultingRevision,
      };
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  /** Make an unresolved approved request terminal without storing its content. */
  retireApproved(request: ProjectHeadCommitRequest): ProjectHeadRetirementResult {
    if (request.expectedRevision === null) {
      throw new InvalidProjectHeadInputError(
        'A non-null base revision is required for retirement.',
      );
    }
    const { inputDigest } = validateRequest(request);
    this.db.exec('BEGIN IMMEDIATE');
    try {
      if (this.#isPurged(request.projectId)) throw new StaleProjectHeadError(null);
      const previous = this.db
        .prepare(
          `SELECT project_id, request_key_digest, base_revision, input_digest, policy_digest_hash,
                  operation_digest_hash, resulting_revision
           FROM project_head_receipts WHERE project_id = ? AND request_key_digest = ?`,
        )
        .get(request.projectId, hash(request.requestKey)) as unknown as ReceiptRow | undefined;
      if (previous !== undefined) {
        assertReceiptMatches(previous, request, inputDigest);
        this.db.exec('COMMIT');
        return { kind: 'saved', receipt: receiptFromRow(previous) };
      }

      const retired = this.#readRetiredRequest(request.projectId, request.requestKey);
      if (retired !== undefined) {
        assertRetiredRequestMatches(retired, request, inputDigest);
        this.db.exec('COMMIT');
        return { kind: 'retired' };
      }
      this.db
        .prepare(
          `INSERT INTO project_head_retired_requests
             (project_id, request_key_digest, base_revision, input_digest, policy_digest_hash,
              operation_digest_hash)
           VALUES (?, ?, ?, ?, ?, ?)`,
        )
        .run(
          request.projectId,
          hash(request.requestKey),
          request.expectedRevision,
          inputDigest,
          hash(request.policyDigest),
          hash(request.operationDigest),
        );
      this.db.exec('COMMIT');
      return { kind: 'retired' };
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  readHead(projectId: string): ProjectHead | undefined {
    validateProjectId(projectId);
    return readProjectHeadRow(this.db, projectId);
  }

  readUndoHead(projectId: string, appliedRevision: string): ProjectHead | undefined {
    validateProjectId(projectId);
    validateBoundedString(appliedRevision, 'appliedRevision', 256);
    const row = this.db
      .prepare(
        `SELECT project_id, base_revision AS revision, bundle_json
      FROM project_head_undo WHERE project_id = ? AND applied_revision = ?`,
      )
      .get(projectId, appliedRevision) as unknown as HeadRow | undefined;
    return decodeProjectHeadRow(row, projectId);
  }

  inspectHead(projectId: string): ProjectHeadStatus {
    validateProjectId(projectId);
    const row = this.db
      .prepare(
        `SELECT
      (SELECT revision FROM project_heads WHERE project_id = ?) AS revision,
      EXISTS (SELECT 1 FROM project_head_tombstones WHERE project_id = ?) AS purged
    `,
      )
      .get(projectId, projectId);
    if (row?.['purged'] === 1) return { kind: 'purged' };
    const revision = row?.['revision'];
    if (revision === null) return { kind: 'missing' };
    if (!isStoredRevision(revision)) throw new Error('Stored project head identity is invalid.');
    return { kind: 'found', revision };
  }

  /** Permanently remove one project and block replays, including a late initial save. */
  purgeHead(
    projectId: string,
    expectedRevision: string | null,
    expectedLifecycleGeneration?: number,
  ): void {
    validateProjectId(projectId);
    if (expectedRevision !== null) validateBoundedString(expectedRevision, 'expectedRevision', 256);
    this.db.exec('BEGIN IMMEDIATE');
    try {
      if (!this.#isPurged(projectId)) {
        const row = this.db
          .prepare('SELECT revision FROM project_heads WHERE project_id = ?')
          .get(projectId);
        const currentRevision = (row?.['revision'] as string | undefined) ?? null;
        if (currentRevision !== expectedRevision) throw new StaleProjectHeadError(currentRevision);
        const lifecycle = this.#readProjectLifecycleRow(projectId);
        if (lifecycle !== undefined && lifecycle.schema_version !== 1)
          throw new ProjectLifecycleUnsupportedError();
        if (lifecycle !== undefined && lifecycle.state === 'trashed') {
          if (
            expectedLifecycleGeneration === undefined ||
            expectedLifecycleGeneration !== lifecycle.generation
          )
            throw new ProjectLifecycleConflictError();
        } else if (lifecycle !== undefined || expectedLifecycleGeneration !== undefined) {
          throw new ProjectLifecycleConflictError();
        }
        this.db
          .prepare('INSERT INTO project_head_tombstones (project_id) VALUES (?)')
          .run(projectId);
        this.db.prepare('DELETE FROM project_head_receipts WHERE project_id = ?').run(projectId);
        this.db
          .prepare('DELETE FROM project_head_retired_requests WHERE project_id = ?')
          .run(projectId);
        this.db.prepare('DELETE FROM project_head_undo WHERE project_id = ?').run(projectId);
        this.db.prepare('DELETE FROM project_lifecycle_v1 WHERE project_id = ?').run(projectId);
        deleteJoyCodeSessionProjectRowsInTransaction(this.db, projectId);
        const renderJobs = this.db
          .prepare(
            "SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'local_render_jobs'",
          )
          .get();
        if (renderJobs !== undefined) {
          const columns = this.db.prepare('PRAGMA table_info(local_render_jobs)').all();
          if (columns.some((column) => column['name'] === 'publication_claimed')) {
            const ownerColumn = columns.some((column) => column['name'] === 'worker_pid')
              ? 'worker_pid'
              : 'NULL';
            const publications = this.db
              .prepare(
                `SELECT ${ownerColumn} AS owner FROM local_render_jobs
                WHERE project_id = ? AND state = 'running' AND publication_claimed = 1`,
              )
              .all(projectId);
            if (
              publications.some(
                ({ owner }) => typeof owner !== 'number' || isLocalProcessAlive(owner),
              )
            )
              throw new ProjectHeadPublicationInProgressError();
          }
          this.db.prepare('DELETE FROM local_render_jobs WHERE project_id = ?').run(projectId);
        }
        this.db.prepare('DELETE FROM project_heads WHERE project_id = ?').run(projectId);
      }
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  readReceipt(
    projectId: string,
    requestKey: string,
    expectedPolicyDigest?: string,
  ): ProjectHeadReceipt | undefined {
    validateProjectId(projectId);
    validateBoundedString(requestKey, 'requestKey', 256);
    const row = this.db
      .prepare(
        `SELECT project_id, request_key_digest, base_revision, input_digest, policy_digest_hash,
                operation_digest_hash, resulting_revision
         FROM project_head_receipts WHERE project_id = ? AND request_key_digest = ?`,
      )
      .get(projectId, hash(requestKey)) as unknown as ReceiptRow | undefined;
    if (
      row === undefined ||
      (expectedPolicyDigest !== undefined && row.policy_digest_hash !== hash(expectedPolicyDigest))
    )
      return undefined;
    return receiptFromRow(row);
  }

  /** Read-only confirmation of one frozen request, including the normalized bundle digest. */
  readReceiptForRequest(request: ProjectHeadCommitRequest): ProjectHeadRequestLookup {
    const { inputDigest } = validateRequest(request);
    this.db.exec('BEGIN');
    try {
      const row = this.db
        .prepare(
          `SELECT project_id, request_key_digest, base_revision, input_digest, policy_digest_hash,
                  operation_digest_hash, resulting_revision
           FROM project_head_receipts WHERE project_id = ? AND request_key_digest = ?`,
        )
        .get(request.projectId, hash(request.requestKey)) as unknown as ReceiptRow | undefined;
      if (row !== undefined) {
        assertReceiptMatches(row, request, inputDigest);
        this.db.exec('COMMIT');
        return { kind: 'found', receipt: receiptFromRow(row) };
      }
      const retired = this.#readRetiredRequest(request.projectId, request.requestKey);
      if (retired === undefined) {
        this.db.exec('COMMIT');
        return { kind: 'missing' };
      }
      assertRetiredRequestMatches(retired, request, inputDigest);
      this.db.exec('COMMIT');
      return { kind: 'retired' };
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  /** Reconcile a trusted deterministic operation even when its starting head has advanced. */
  readOperationReceipt(
    request: Omit<ProjectHeadCommitRequest, 'bundle'>,
  ): ProjectHeadReceipt | undefined {
    validateRequestIdentity(request);
    const retired = this.#readRetiredRequest(request.projectId, request.requestKey);
    if (retired !== undefined) {
      assertRetiredIdentityMatches(retired, request);
      throw new ProjectHeadRequestRetiredError();
    }
    const row = this.db
      .prepare(
        `SELECT project_id, request_key_digest, base_revision, input_digest, policy_digest_hash,
              operation_digest_hash, resulting_revision
       FROM project_head_receipts WHERE project_id = ? AND request_key_digest = ?`,
      )
      .get(request.projectId, hash(request.requestKey)) as unknown as ReceiptRow | undefined;
    if (row === undefined) return undefined;
    if (
      row.base_revision !== request.expectedRevision ||
      row.policy_digest_hash !== hash(request.policyDigest) ||
      row.operation_digest_hash !== hash(request.operationDigest)
    )
      throw new ProjectHeadRequestConflictError();
    return receiptFromRow(row);
  }

  close(): void {
    this.db.close();
  }

  #isPurged(projectId: string): boolean {
    return (
      this.db
        .prepare('SELECT 1 FROM project_head_tombstones WHERE project_id = ?')
        .get(projectId) !== undefined
    );
  }

  #readProjectLifecycleRow(projectId: string): LifecycleRow | undefined {
    return this.db
      .prepare(
        `SELECT project_id, schema_version, state, generation, lifecycle_revision
         FROM project_lifecycle_v1 WHERE project_id = ?`,
      )
      .get(projectId) as unknown as LifecycleRow | undefined;
  }

  #readRetiredRequest(projectId: string, requestKey: string): RetiredRequestRow | undefined {
    return this.db
      .prepare(
        `SELECT project_id, request_key_digest, base_revision, input_digest, policy_digest_hash,
                operation_digest_hash
         FROM project_head_retired_requests WHERE project_id = ? AND request_key_digest = ?`,
      )
      .get(projectId, hash(requestKey)) as unknown as RetiredRequestRow | undefined;
  }
}

/** Read an existing database without provisioning a native store in a legacy profile. */
export function readSavedProjectHead(filePath: string, projectId: string): ProjectHead | undefined {
  validateProjectId(projectId);
  if (statSync(filePath, { throwIfNoEntry: false }) === undefined) return undefined;
  const db = new DatabaseSync(filePath, { readOnly: true });
  let transactionStarted = false;
  try {
    db.exec('PRAGMA busy_timeout = 5000');
    db.exec('BEGIN');
    transactionStarted = true;
    const table = db
      .prepare("SELECT name FROM sqlite_schema WHERE name = 'project_heads' AND type = 'table'")
      .get();
    return table === undefined ? undefined : readProjectHeadRow(db, projectId);
  } finally {
    if (transactionStarted) db.exec('ROLLBACK');
    db.close();
  }
}

/**
 * Read a deterministic operation receipt without opening a writable store or creating tables.
 * SQLite may create transient WAL/SHM locking sidecars for a cold existing database; this reader
 * never provisions tables or changes the database's main-file bytes.
 */
export function readSavedProjectOperationReceipt(
  filePath: string,
  request: Omit<ProjectHeadCommitRequest, 'bundle'>,
): ProjectHeadReceipt | undefined {
  validateRequestIdentity(request);
  if (statSync(filePath, { throwIfNoEntry: false }) === undefined) return undefined;
  const db = new DatabaseSync(filePath, { readOnly: true });
  try {
    db.exec('PRAGMA busy_timeout = 5000');
    const table = (name: string): boolean =>
      db.prepare("SELECT 1 FROM sqlite_schema WHERE name = ? AND type = 'table'").get(name) !==
      undefined;
    const retired = table('project_head_retired_requests')
      ? (db
          .prepare(
            `SELECT project_id, request_key_digest, base_revision, input_digest,
                    policy_digest_hash, operation_digest_hash
             FROM project_head_retired_requests WHERE project_id = ? AND request_key_digest = ?`,
          )
          .get(request.projectId, hash(request.requestKey)) as unknown as
          RetiredRequestRow | undefined)
      : undefined;
    if (retired !== undefined) {
      assertRetiredIdentityMatches(retired, request);
      throw new ProjectHeadRequestRetiredError();
    }
    if (!table('project_head_receipts')) return undefined;
    const row = db
      .prepare(
        `SELECT project_id, request_key_digest, base_revision, input_digest, policy_digest_hash,
                operation_digest_hash, resulting_revision
         FROM project_head_receipts WHERE project_id = ? AND request_key_digest = ?`,
      )
      .get(request.projectId, hash(request.requestKey)) as unknown as ReceiptRow | undefined;
    if (row === undefined) return undefined;
    if (
      row.project_id !== request.projectId ||
      row.request_key_digest !== hash(request.requestKey) ||
      row.base_revision !== request.expectedRevision ||
      row.policy_digest_hash !== hash(request.policyDigest) ||
      row.operation_digest_hash !== hash(request.operationDigest) ||
      !isStoredRevision(row.resulting_revision)
    )
      throw new ProjectHeadRequestConflictError();
    return receiptFromRow(row);
  } finally {
    db.close();
  }
}

export interface SavedProjectHeadSummary {
  readonly projectId: string;
  readonly title: string;
  readonly revision: string;
  readonly lifecycleState: 'active' | 'trashed' | 'trashed-changed' | 'unsupported';
  readonly lifecycleGeneration: number;
}

/** Keyset page of native project heads. The read never creates a database or catalog. */
export function listSavedProjectHeads(
  filePath: string,
  afterId: string | undefined,
  limit: number,
): readonly SavedProjectHeadSummary[] {
  if (afterId !== undefined) validateProjectId(afterId);
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 201)
    throw new RangeError('The project page limit is invalid.');
  if (statSync(filePath, { throwIfNoEntry: false }) === undefined) return [];
  const db = new DatabaseSync(filePath, { readOnly: true });
  try {
    db.exec('PRAGMA busy_timeout = 5000');
    const table = db
      .prepare("SELECT 1 FROM sqlite_schema WHERE name = 'project_heads' AND type = 'table'")
      .get();
    if (!table) return [];
    const lifecycleTable = db
      .prepare("SELECT 1 FROM sqlite_schema WHERE name = 'project_lifecycle_v1' AND type = 'table'")
      .get();
    const rows = db
      .prepare(
        lifecycleTable === undefined
          ? `SELECT project_id, revision,
                    CASE WHEN json_valid(bundle_json) THEN json_extract(bundle_json, '$.visual.title') ELSE NULL END AS title,
                    'active' AS lifecycle_state, 0 AS lifecycle_generation
             FROM project_heads WHERE project_id > ? ORDER BY project_id LIMIT ?`
          : `SELECT h.project_id, h.revision,
                    CASE WHEN json_valid(h.bundle_json) THEN json_extract(h.bundle_json, '$.visual.title') ELSE NULL END AS title,
                    CASE WHEN l.schema_version <> 1 THEN 'unsupported'
                         WHEN l.state = 'trashed' AND l.lifecycle_revision <> h.revision THEN 'trashed-changed'
                         ELSE COALESCE(l.state, 'active') END AS lifecycle_state,
                    COALESCE(l.generation, 0) AS lifecycle_generation
             FROM project_heads h LEFT JOIN project_lifecycle_v1 l ON l.project_id = h.project_id
             WHERE h.project_id > ? ORDER BY h.project_id LIMIT ?`,
      )
      .all(afterId ?? '', limit);
    return rows.map((row) => {
      const id = row['project_id'];
      const revision = row['revision'];
      if (typeof id !== 'string' || !isStoredRevision(revision))
        throw new Error('Invalid saved project metadata.');
      const title = row['title'];
      const lifecycleState = row['lifecycle_state'];
      const lifecycleGeneration = row['lifecycle_generation'];
      if (
        lifecycleState !== 'active' &&
        lifecycleState !== 'trashed' &&
        lifecycleState !== 'trashed-changed' &&
        lifecycleState !== 'unsupported'
      )
        throw new Error('Invalid saved project lifecycle metadata.');
      if (typeof lifecycleGeneration !== 'number' || !Number.isSafeInteger(lifecycleGeneration))
        throw new Error('Invalid saved project lifecycle metadata.');
      return {
        projectId: id,
        revision,
        title: typeof title === 'string' ? title.slice(0, 1024) : id,
        lifecycleState,
        lifecycleGeneration,
      };
    });
  } finally {
    db.close();
  }
}

/** Read one head and its versioned lifecycle marker without provisioning storage. */
export function readSavedProjectLifecycle(
  filePath: string,
  projectId: string,
): SavedProjectLifecycle {
  validateProjectId(projectId);
  if (statSync(filePath, { throwIfNoEntry: false }) === undefined)
    return { kind: 'missing', projectId };
  const db = new DatabaseSync(filePath, { readOnly: true });
  let transactionStarted = false;
  try {
    db.exec('PRAGMA busy_timeout = 5000');
    db.exec('BEGIN');
    transactionStarted = true;
    const headTable = db
      .prepare("SELECT 1 FROM sqlite_schema WHERE name = 'project_heads' AND type = 'table'")
      .get();
    if (headTable === undefined) return { kind: 'missing', projectId };
    const tombstoneTable = db
      .prepare(
        "SELECT 1 FROM sqlite_schema WHERE name = 'project_head_tombstones' AND type = 'table'",
      )
      .get();
    const headRow = db
      .prepare('SELECT project_id, revision, bundle_json FROM project_heads WHERE project_id = ?')
      .get(projectId) as unknown as HeadRow | undefined;
    if (headRow === undefined) {
      const purged =
        tombstoneTable !== undefined &&
        db.prepare('SELECT 1 FROM project_head_tombstones WHERE project_id = ?').get(projectId) !==
          undefined;
      return { kind: purged ? 'purged' : 'missing', projectId };
    }
    const head = decodeProjectHeadRow(headRow, projectId);
    if (head === undefined) return { kind: 'missing', projectId };
    const lifecycleTable = db
      .prepare("SELECT 1 FROM sqlite_schema WHERE name = 'project_lifecycle_v1' AND type = 'table'")
      .get();
    const row =
      lifecycleTable === undefined
        ? undefined
        : (db
            .prepare(
              `SELECT project_id, schema_version, state, generation, lifecycle_revision
               FROM project_lifecycle_v1 WHERE project_id = ?`,
            )
            .get(projectId) as unknown as LifecycleRow | undefined);
    if (row === undefined)
      return {
        kind: 'found',
        projectId,
        head,
        state: 'active',
        generation: 0,
        lifecycleRevision: null,
      };
    if (
      row.project_id !== projectId ||
      !Number.isSafeInteger(row.generation) ||
      row.generation < 1 ||
      !isStoredRevision(row.lifecycle_revision)
    )
      throw new Error('Stored project lifecycle identity is invalid.');
    if (row.schema_version !== 1)
      return {
        kind: 'found',
        projectId,
        head,
        state: 'unsupported',
        generation: row.generation,
        lifecycleRevision: row.lifecycle_revision,
      };
    if (row.state !== 'active' && row.state !== 'trashed')
      throw new Error('Stored project lifecycle state is invalid.');
    return {
      kind: 'found',
      projectId,
      head,
      state:
        row.state === 'trashed' && row.lifecycle_revision !== head.revision
          ? 'trashed-changed'
          : row.state,
      generation: row.generation,
      lifecycleRevision: row.lifecycle_revision,
    };
  } finally {
    if (transactionStarted) db.exec('ROLLBACK');
    db.close();
  }
}

function readProjectHeadRow(db: DatabaseSync, projectId: string): ProjectHead | undefined {
  const row = db
    .prepare('SELECT project_id, revision, bundle_json FROM project_heads WHERE project_id = ?')
    .get(projectId) as unknown as HeadRow | undefined;
  return decodeProjectHeadRow(row, projectId);
}

function decodeProjectHeadRow(
  row: HeadRow | undefined,
  projectId: string,
): ProjectHead | undefined {
  if (row === undefined) return undefined;
  const bundle: unknown = JSON.parse(row.bundle_json);
  if (validateBundle(bundle).length !== 0) throw new Error('Stored project bundle is invalid.');
  if (row.project_id !== projectId || !isStoredRevision(row.revision)) {
    throw new Error('Stored project head identity is invalid.');
  }
  return {
    projectId: row.project_id,
    revision: row.revision,
    bundle: bundle as ProjectDocumentBundle,
  };
}

function isStoredRevision(revision: unknown): revision is string {
  return (
    typeof revision === 'string' &&
    revision.length > 0 &&
    revision.length <= 256 &&
    isWellFormedUnicode(revision)
  );
}

function validateRequest(request: ProjectHeadCommitRequest): {
  readonly serializedBundle: string;
  readonly inputDigest: string;
} {
  validateRequestIdentity(request);

  let serializedBundle: string;
  try {
    serializedBundle = JSON.stringify(request.bundle);
  } catch {
    throw new InvalidProjectHeadInputError('Project bundle must be JSON serializable.');
  }
  if (serializedBundle === undefined) {
    throw new InvalidProjectHeadInputError('Project bundle must be a JSON object.');
  }
  const responseWithoutBundle = JSON.stringify({
    version: 1,
    kind: 'found',
    projectId: request.projectId,
    revision: 'revision-00000000-0000-0000-0000-000000000000',
    bundle: null,
  });
  const responseBytes =
    Buffer.byteLength(responseWithoutBundle, 'utf8') -
    'null'.length +
    Buffer.byteLength(serializedBundle, 'utf8');
  if (responseBytes > MAX_PROJECT_HEAD_RESPONSE_BYTES) {
    throw new InvalidProjectHeadInputError(
      'Project bundle exceeds the Desktop project-head size limit.',
    );
  }
  let diagnostics: readonly string[];
  try {
    diagnostics = validateBundle(JSON.parse(serializedBundle) as unknown);
  } catch {
    throw new InvalidProjectHeadInputError('Project bundle could not be validated.');
  }
  if (diagnostics.length > 0) {
    throw new InvalidProjectHeadInputError(`Invalid project bundle: ${diagnostics[0]}`);
  }
  const inputDigest = createHash('sha256').update(serializedBundle, 'utf8').digest('hex');
  return { serializedBundle, inputDigest };
}

function validateRequestIdentity(request: Omit<ProjectHeadCommitRequest, 'bundle'>): void {
  if (typeof request !== 'object' || request === null) {
    throw new InvalidProjectHeadInputError('Project head request must be an object.');
  }
  validateProjectId(request.projectId);
  validateBoundedString(request.requestKey, 'requestKey', 256);
  if (request.expectedRevision !== null) {
    validateBoundedString(request.expectedRevision, 'expectedRevision', 256);
  }
  validateBoundedString(request.policyDigest, 'policyDigest', 256);
  validateBoundedString(request.operationDigest, 'operationDigest', 256);
}

function validateProjectLifecycleRequest(request: ProjectLifecycleRequest): void {
  if (typeof request !== 'object' || request === null || typeof request.action !== 'string')
    throw new InvalidProjectHeadInputError('Project lifecycle request must be an object.');
  if (request.action !== 'trash' && request.action !== 'restore')
    throw new InvalidProjectHeadInputError('Project lifecycle action is unsupported.');
  validateProjectId(request.projectId);
  validateBoundedString(request.requestKey, 'requestKey', 256);
  validateBoundedString(request.expectedRevision, 'expectedRevision', 256);
  if (!Number.isSafeInteger(request.expectedGeneration) || request.expectedGeneration < 0)
    throw new InvalidProjectHeadInputError('Project lifecycle generation is invalid.');
  validateBoundedString(request.policyDigest, 'policyDigest', 256);
  validateBoundedString(request.operationDigest, 'operationDigest', 256);
}

function makeLifecycleReceipt(
  request: ProjectLifecycleRequest,
  resultingRevision: string,
  replayed: boolean,
): ProjectLifecycleReceipt {
  return {
    projectId: request.projectId,
    action: request.action,
    state: request.action === 'trash' ? 'trashed' : 'active',
    baseRevision: request.expectedRevision,
    resultingRevision,
    replayed,
  };
}

function validateBundle(value: unknown): readonly string[] {
  if (!isRecord(value)) return ['bundle must be an object'];
  const diagnostics: string[] = [];
  const timeline = value.timeline;
  const visual = value.visual;
  const lookInstances = value.lookInstances;
  if (!isRecord(timeline)) {
    diagnostics.push('timeline document is missing');
  } else {
    const compositions = timeline.compositions;
    const rootCompositionId = timeline.rootCompositionId;
    const validContainers =
      timeline.schemaVersion === 0 &&
      typeof timeline.id === 'string' &&
      timeline.id.length > 0 &&
      typeof rootCompositionId === 'string' &&
      rootCompositionId.length > 0 &&
      isRecord(compositions) &&
      Object.prototype.hasOwnProperty.call(compositions, rootCompositionId) &&
      Object.values(compositions).every(
        (composition) => isRecord(composition) && Array.isArray(composition.tracks),
      );
    if (!validContainers) {
      diagnostics.push('timeline document has an unsupported version or malformed containers');
    } else {
      diagnostics.push(...validateSpikeProject(timeline as never).map((item) => item.message));
    }
  }
  diagnostics.push(...validateJoyProjectV1(visual).map((item) => item.message));
  diagnostics.push(...validateLookInstancesDocument(lookInstances).map((item) => item.message));
  if (value.graph !== undefined) {
    diagnostics.push(...validateWorkflowGraph(value.graph, 'graph').map((item) => item.message));
  }
  if (value.artifacts !== undefined) diagnostics.push(...validateArtifactStore(value.artifacts));
  return diagnostics;
}

function validateArtifactStore(value: unknown): readonly string[] {
  if (!isRecord(value) || !isRecord(value.artifacts) || !isRecord(value.versions)) {
    return ['artifacts document must contain artifacts and versions maps'];
  }
  const diagnostics: string[] = [];
  for (const [id, artifact] of Object.entries(value.artifacts)) {
    if (!isRecord(artifact) || artifact.id !== id) {
      diagnostics.push(`artifact ${id} must be keyed by its id`);
      continue;
    }
    diagnostics.push(
      ...validateCreativeArtifact(artifact, `artifacts.${id}`).map((item) => item.message),
    );
  }
  for (const [artifactId, versions] of Object.entries(value.versions)) {
    if (!Array.isArray(versions)) {
      diagnostics.push(`versions.${artifactId} must be an array`);
      continue;
    }
    for (const version of versions) {
      if (
        !isRecord(version) ||
        version.artifactId !== artifactId ||
        typeof version.id !== 'string' ||
        version.id.length === 0 ||
        !Number.isInteger(version.revision) ||
        (version.revision as number) < 0 ||
        typeof version.createdAt !== 'string'
      ) {
        diagnostics.push(`versions.${artifactId} contains an invalid version`);
        continue;
      }
      diagnostics.push(
        ...validateArtifactContentRef(version.contentRef, `versions.${artifactId}.contentRef`).map(
          (item) => item.message,
        ),
        ...validateArtifactProvenance(version.provenance, `versions.${artifactId}.provenance`).map(
          (item) => item.message,
        ),
      );
    }
  }
  return diagnostics;
}

function receiptFromRow(row: ReceiptRow): ProjectHeadReceipt {
  return {
    projectId: row.project_id,
    baseRevision: row.base_revision,
    resultingRevision: row.resulting_revision,
  };
}

function assertReceiptMatches(
  row: ReceiptRow,
  request: ProjectHeadCommitRequest,
  inputDigest: string,
): void {
  if (
    row.base_revision !== request.expectedRevision ||
    row.input_digest !== inputDigest ||
    row.policy_digest_hash !== hash(request.policyDigest) ||
    row.operation_digest_hash !== hash(request.operationDigest)
  )
    throw new ProjectHeadRequestConflictError();
}

function assertRetiredRequestMatches(
  row: RetiredRequestRow,
  request: ProjectHeadCommitRequest,
  inputDigest: string,
): void {
  assertRetiredIdentityMatches(row, request);
  if (row.input_digest !== inputDigest) throw new ProjectHeadRequestConflictError();
}

function assertRetiredIdentityMatches(
  row: RetiredRequestRow,
  request: Omit<ProjectHeadCommitRequest, 'bundle'>,
): void {
  if (
    row.base_revision !== request.expectedRevision ||
    row.policy_digest_hash !== hash(request.policyDigest) ||
    row.operation_digest_hash !== hash(request.operationDigest)
  )
    throw new ProjectHeadRequestConflictError();
}

function hash(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

function validateProjectId(projectId: unknown): asserts projectId is string {
  validateBoundedString(projectId, 'projectId', 256);
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,255}$/.test(projectId)) {
    throw new InvalidProjectHeadInputError('projectId must be an opaque catalog identifier.');
  }
}

function validateBoundedString(
  value: unknown,
  name: string,
  maxLength: number,
): asserts value is string {
  if (typeof value !== 'string' || value.length === 0 || value.length > maxLength) {
    throw new InvalidProjectHeadInputError(
      `${name} must be a non-empty string of at most ${maxLength} characters.`,
    );
  }
  if (!isWellFormedUnicode(value)) {
    throw new InvalidProjectHeadInputError(`${name} must contain well-formed Unicode.`);
  }
}

function isWellFormedUnicode(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(index + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return false;
      index += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return false;
    }
  }
  return true;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
