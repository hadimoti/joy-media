import { createHash, randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { validateCommandEnvelope, type CommandEnvelope } from '@joy-media/commands';

const MAX_REQUEST_BYTES = 256 * 1024;
const MAX_RESPONSE_BYTES = 8 * 1024;
const MAX_PENDING = 64;
const MAX_MANIFEST_BYTES = 32 * 1024;
const MANIFEST_KEY = 'private_pending_folder_commands_v1';
const CREATE_TABLE =
  'CREATE TABLE project_folder_pending_commands (project_id TEXT PRIMARY KEY NOT NULL, token TEXT NOT NULL, request_json TEXT NOT NULL, response_json TEXT, integrity TEXT NOT NULL)';
const ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,255}$/u;
const FENCE = /^[a-f0-9]{64}$/u;
const TOKEN = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/u;

type JsonObject = Record<string, unknown>;
type CommandRequest = {
  readonly requestId: string;
  readonly projectId: string;
  readonly payload: JsonObject;
};

export type PendingFolderCommand = {
  readonly projectId: string;
  readonly token: string;
  readonly serializedRequest: string;
} & (
  | { readonly state: 'staged-unsent' | 'dispatch-uncertain' }
  | { readonly state: 'confirmed'; readonly serializedResponse: string }
);

type PendingSnapshot = { readonly records: PendingFolderCommand[]; readonly marker: string };

type StageResult =
  | { readonly kind: 'staged' | 'existing'; readonly record: PendingFolderCommand }
  | { readonly kind: 'conflict' | 'full' };

function object(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function hasKeys(value: JsonObject, keys: readonly string[]): boolean {
  return (
    Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key))
  );
}

function parseJson(serialized: string, limit: number): unknown {
  if (typeof serialized !== 'string' || Buffer.byteLength(serialized, 'utf8') > limit)
    throw new Error('Invalid pending command data');
  const parsed: unknown = JSON.parse(serialized);
  // Only the exact JSON snapshot may be staged or restored; reject duplicate keys and lossy input.
  if (JSON.stringify(parsed) !== serialized) throw new Error('Invalid pending command data');
  return parsed;
}

function parseRequest(serialized: string): CommandRequest {
  const value = parseJson(serialized, MAX_REQUEST_BYTES);
  if (
    !object(value) ||
    !hasKeys(value, ['version', 'requestId', 'projectId', 'operation', 'payload']) ||
    value.version !== 1 ||
    typeof value.requestId !== 'string' ||
    !ID.test(value.requestId) ||
    typeof value.projectId !== 'string' ||
    !ID.test(value.projectId) ||
    (value.operation !== 'command.apply' &&
      value.operation !== 'command.undo' &&
      value.operation !== 'command.redo') ||
    !object(value.payload)
  )
    throw new Error('Invalid pending command request');
  const payload = value.payload;
  const apply = value.operation === 'command.apply';
  const keys = apply
    ? ['projectId', 'expectedRevision', 'requestId', 'actor', 'command', 'bindingFence']
    : ['projectId', 'expectedRevision', 'requestId', 'actor', 'bindingFence'];
  if (
    !hasKeys(payload, keys) ||
    payload.projectId !== value.projectId ||
    typeof payload.bindingFence !== 'string' ||
    !FENCE.test(payload.bindingFence) ||
    !object(payload.actor) ||
    !hasKeys(payload.actor, ['type', 'id'])
  )
    throw new Error('Invalid pending command request');
  const envelope = {
    projectId: payload.projectId,
    expectedRevision: payload.expectedRevision,
    requestId: payload.requestId,
    actor: payload.actor,
    command: apply
      ? payload.command
      : { type: 'timeline.renameTrack', payload: { compositionId: '_', trackId: '_' } },
  } as unknown as CommandEnvelope;
  validateCommandEnvelope(envelope);
  return { requestId: value.requestId, projectId: value.projectId, payload };
}

function matchesResponse(serialized: string, request: CommandRequest): boolean {
  try {
    const response = parseJson(serialized, MAX_RESPONSE_BYTES);
    if (
      !object(response) ||
      !hasKeys(response, ['version', 'requestId', 'ok', 'value']) ||
      response.version !== 1 ||
      response.requestId !== request.requestId ||
      response.ok !== true ||
      !object(response.value) ||
      !hasKeys(response.value, ['kind', 'value']) ||
      response.value.kind !== 'bound' ||
      !object(response.value.value)
    )
      return false;
    const receipt = response.value.value;
    if (
      !hasKeys(receipt, ['projectId', 'baseRevision', 'resultingRevision']) ||
      receipt.projectId !== request.projectId ||
      receipt.baseRevision !== request.payload.expectedRevision
    )
      return false;
    // Reuse the writer's revision and actor validation for the returned revision.
    validateCommandEnvelope({
      projectId: request.projectId,
      requestId: request.payload.requestId,
      expectedRevision: receipt.resultingRevision,
      actor: request.payload.actor,
      command: { type: 'timeline.renameTrack', payload: { compositionId: '_', trackId: '_' } },
    } as unknown as CommandEnvelope);
    return true;
  } catch {
    return false;
  }
}

function checksum(
  projectId: string,
  token: string,
  request: string,
  response: string | null,
): string {
  return createHash('sha256')
    .update(JSON.stringify([projectId, token, request, response]))
    .digest('hex');
}

function legacyManifest(records: readonly PendingFolderCommand[]): string {
  const identities = records.map((record) => [
    record.projectId,
    record.token,
    record.serializedRequest,
    record.state === 'confirmed' ? record.serializedResponse : null,
  ]);
  return JSON.stringify({
    version: 1,
    count: records.length,
    digest: createHash('sha256').update(JSON.stringify(identities)).digest('hex'),
  });
}

function manifest(records: readonly PendingFolderCommand[]): string {
  const ordered = [...records].sort((a, b) =>
    a.projectId < b.projectId ? -1 : a.projectId > b.projectId ? 1 : 0,
  );
  const states = ordered.map((record) => [record.projectId, record.state]);
  const identities = ordered.map((record) => [
    record.projectId,
    record.token,
    record.serializedRequest,
    record.state === 'confirmed' ? record.serializedResponse : null,
    record.state,
  ]);
  return JSON.stringify({
    version: 2,
    count: ordered.length,
    states,
    digest: createHash('sha256').update(JSON.stringify(identities)).digest('hex'),
  });
}

/**
 * Private catalog prerequisite. It never dispatches commands or authenticates actors.
 * A trusted caller must commit beginDispatch before sending the staged JSON snapshot and
 * confirm only its correlated worker reply. A failed or ambiguous claim must not be sent.
 * The caller must use fresh transport IDs; confirmation does not authenticate the reply's origin.
 * The token is a coordination capability, not authentication. Uncertain records cannot be
 * dispatched again or acknowledged away; legacy unresolved records are always uncertain.
 */
export class SqlitePendingFolderCommands {
  constructor(
    private readonly db: DatabaseSync,
    initialize = false,
  ) {
    this.requireDurable();
    this.db.exec('BEGIN IMMEDIATE');
    try {
      if (
        this.db
          .prepare(
            "SELECT 1 FROM sqlite_schema WHERE type = 'trigger' AND tbl_name IN ('project_folder_pending_commands', 'project_folder_settings')",
          )
          .get() !== undefined
      )
        throw new Error('Pending command schema is invalid');
      const table = this.db
        .prepare("SELECT type FROM sqlite_schema WHERE name = 'project_folder_pending_commands'")
        .get();
      const marker = this.db
        .prepare('SELECT value FROM project_folder_settings WHERE setting_key = ?')
        .get(MANIFEST_KEY);
      if (initialize && table === undefined && marker === undefined) {
        this.db.exec(CREATE_TABLE);
        this.db
          .prepare('INSERT INTO project_folder_settings (setting_key, value) VALUES (?, ?)')
          .run(MANIFEST_KEY, manifest([]));
      } else if (initialize || table?.['type'] !== 'table' || marker === undefined) {
        throw new Error('Pending command schema is invalid');
      }
      this.checkSchema();
      this.db.exec('COMMIT');
    } catch (error) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        /* preserve original error */
      }
      throw error;
    }
  }

  list(): PendingFolderCommand[] {
    return this.transaction(false, () => this.readAll());
  }

  read(projectId: string): PendingFolderCommand | undefined {
    if (!ID.test(projectId)) throw new Error('Invalid pending command project');
    return this.transaction(false, () =>
      this.readAll().find((record) => record.projectId === projectId),
    );
  }

  stage(serializedRequest: string): StageResult {
    const request = parseRequest(serializedRequest);
    return this.transaction<StageResult>(true, () => {
      const { records, marker } = this.readSnapshot();
      const existing = records.find((record) => record.projectId === request.projectId);
      if (existing !== undefined)
        return existing.serializedRequest === serializedRequest
          ? { kind: 'existing', record: existing }
          : { kind: 'conflict' };
      if (
        records.some(
          (record) => parseRequest(record.serializedRequest).requestId === request.requestId,
        )
      )
        return { kind: 'conflict' };
      if (records.length >= MAX_PENDING) return { kind: 'full' };
      const token = randomUUID();
      const record: PendingFolderCommand = {
        projectId: request.projectId,
        token,
        serializedRequest,
        state: 'staged-unsent',
      };
      this.db
        .prepare('INSERT INTO project_folder_pending_commands VALUES (?, ?, ?, NULL, ?)')
        .run(
          request.projectId,
          token,
          serializedRequest,
          checksum(request.projectId, token, serializedRequest, null),
        );
      this.writeManifest(marker, [...records, record]);
      return { kind: 'staged', record };
    });
  }

  /** Exactly one matching owner can claim an unsent request. A claim is never replay permission. */
  beginDispatch(projectId: string, token: string, serializedRequest: string): boolean {
    return this.transaction(true, () => {
      const { records, marker } = this.readSnapshot();
      const current = records.find((record) => record.projectId === projectId);
      if (
        current === undefined ||
        current.state !== 'staged-unsent' ||
        current.token !== token ||
        current.serializedRequest !== serializedRequest
      )
        return false;
      const next: PendingFolderCommand = { ...current, state: 'dispatch-uncertain' };
      this.writeManifest(
        marker,
        records.map((record) => (record === current ? next : record)),
      );
      return true;
    });
  }

  /** Cancel only a provably unsent, exact request; a dispatch claim wins over cancellation. */
  discardUnsent(projectId: string, token: string, serializedRequest: string): boolean {
    return this.transaction(true, () => {
      const { records, marker } = this.readSnapshot();
      const current = records.find((record) => record.projectId === projectId);
      if (
        current === undefined ||
        current.state !== 'staged-unsent' ||
        current.token !== token ||
        current.serializedRequest !== serializedRequest
      )
        return false;
      const deleted = this.db
        .prepare(
          `DELETE FROM project_folder_pending_commands
        WHERE project_id = ? AND token = ? AND request_json = ? AND response_json IS NULL AND integrity = ?`,
        )
        .run(
          projectId,
          token,
          serializedRequest,
          checksum(projectId, token, serializedRequest, null),
        );
      if (Number(deleted.changes) !== 1) throw new Error('Pending command changed');
      this.writeManifest(
        marker,
        records.filter((record) => record !== current),
      );
      return true;
    });
  }

  confirm(
    projectId: string,
    token: string,
    serializedRequest: string,
    serializedResponse: string,
  ): boolean {
    let request: CommandRequest;
    try {
      request = parseRequest(serializedRequest);
    } catch {
      return false;
    }
    if (request.projectId !== projectId || !matchesResponse(serializedResponse, request))
      return false;
    return this.transaction(true, () => {
      const { records, marker } = this.readSnapshot();
      const current = records.find((record) => record.projectId === projectId);
      if (
        current === undefined ||
        current.token !== token ||
        current.serializedRequest !== serializedRequest
      )
        return false;
      if (current.state === 'confirmed') return current.serializedResponse === serializedResponse;
      if (current.state !== 'dispatch-uncertain') return false;
      const updated = this.db
        .prepare(
          `UPDATE project_folder_pending_commands SET response_json = ?, integrity = ?
        WHERE project_id = ? AND token = ? AND request_json = ? AND response_json IS NULL AND integrity = ?`,
        )
        .run(
          serializedResponse,
          checksum(projectId, token, serializedRequest, serializedResponse),
          projectId,
          token,
          serializedRequest,
          checksum(projectId, token, serializedRequest, null),
        );
      if (Number(updated.changes) !== 1) throw new Error('Pending command changed');
      const next: PendingFolderCommand = {
        projectId,
        token,
        serializedRequest,
        state: 'confirmed',
        serializedResponse,
      };
      this.writeManifest(
        marker,
        records.map((record) => (record === current ? next : record)),
      );
      return true;
    });
  }

  acknowledge(projectId: string, token: string, serializedRequest: string): boolean {
    return this.transaction(true, () => {
      const { records, marker } = this.readSnapshot();
      const current = records.find((record) => record.projectId === projectId);
      if (
        current === undefined ||
        current.state !== 'confirmed' ||
        current.token !== token ||
        current.serializedRequest !== serializedRequest
      )
        return false;
      const deleted = this.db
        .prepare(
          `DELETE FROM project_folder_pending_commands
        WHERE project_id = ? AND token = ? AND request_json = ? AND response_json = ? AND integrity = ?`,
        )
        .run(
          projectId,
          token,
          serializedRequest,
          current.serializedResponse,
          checksum(projectId, token, serializedRequest, current.serializedResponse),
        );
      if (Number(deleted.changes) !== 1) throw new Error('Pending command changed');
      this.writeManifest(
        marker,
        records.filter((record) => record !== current),
      );
      return true;
    });
  }

  private requireDurable(): void {
    const main = this.db
      .prepare('PRAGMA database_list')
      .all()
      .find((row) => row['name'] === 'main');
    const databaseFile = main?.['file'];
    const sync = this.db.prepare('PRAGMA synchronous').get()?.['synchronous'];
    const journal = this.db.prepare('PRAGMA journal_mode').get()?.['journal_mode'];
    if (
      typeof databaseFile !== 'string' ||
      databaseFile.length === 0 ||
      (sync !== 2 && sync !== 3) ||
      (journal !== 'wal' && journal !== 'delete')
    )
      throw new Error('Pending commands require a durable catalog');
  }

  private checkSchema(): void {
    const table = this.db
      .prepare(
        "SELECT sql FROM sqlite_schema WHERE type = 'table' AND name = 'project_folder_pending_commands'",
      )
      .get();
    const columns = this.db.prepare('PRAGMA table_xinfo(project_folder_pending_commands)').all();
    const expected = [
      ['project_id', 1, 1],
      ['token', 1, 0],
      ['request_json', 1, 0],
      ['response_json', 0, 0],
      ['integrity', 1, 0],
    ] as const;
    if (
      table?.['sql'] !== CREATE_TABLE ||
      columns.length !== expected.length ||
      columns.some((column, index) => {
        const shape = expected[index];
        return (
          shape === undefined ||
          column['name'] !== shape[0] ||
          column['type'] !== 'TEXT' ||
          column['notnull'] !== shape[1] ||
          column['pk'] !== shape[2] ||
          column['hidden'] !== 0
        );
      }) ||
      this.db
        .prepare(
          "SELECT 1 FROM sqlite_schema WHERE type = 'trigger' AND tbl_name IN ('project_folder_pending_commands', 'project_folder_settings')",
        )
        .get() !== undefined
    )
      throw new Error('Pending command schema is invalid');
  }

  private readAll(): PendingFolderCommand[] {
    return this.readSnapshot().records;
  }

  private readSnapshot(): PendingSnapshot {
    const markerBounds = this.db
      .prepare(
        `SELECT typeof(value) AS type, length(CAST(value AS BLOB)) AS size
      FROM project_folder_settings WHERE setting_key = ?`,
      )
      .get(MANIFEST_KEY);
    if (
      markerBounds?.['type'] !== 'text' ||
      typeof markerBounds['size'] !== 'number' ||
      markerBounds['size'] > MAX_MANIFEST_BYTES
    )
      throw new Error('Pending command manifest is invalid');
    const marker = this.db
      .prepare('SELECT value FROM project_folder_settings WHERE setting_key = ?')
      .get(MANIFEST_KEY)?.['value'];
    if (typeof marker !== 'string') throw new Error('Pending command manifest is invalid');
    let parsedMarker: unknown;
    try {
      parsedMarker = parseJson(marker, MAX_MANIFEST_BYTES);
    } catch {
      throw new Error('Pending command manifest is invalid');
    }
    if (!object(parsedMarker) || (parsedMarker.version !== 1 && parsedMarker.version !== 2))
      throw new Error('Pending command manifest is invalid');
    const markerVersion = parsedMarker.version;
    const states = new Map<string, PendingFolderCommand['state']>();
    if (markerVersion === 2) {
      if (!Array.isArray(parsedMarker.states) || parsedMarker.states.length > MAX_PENDING)
        throw new Error('Pending command manifest is invalid');
      for (const entry of parsedMarker.states) {
        if (
          !Array.isArray(entry) ||
          entry.length !== 2 ||
          typeof entry[0] !== 'string' ||
          !ID.test(entry[0]) ||
          (entry[1] !== 'staged-unsent' &&
            entry[1] !== 'dispatch-uncertain' &&
            entry[1] !== 'confirmed') ||
          states.has(entry[0])
        )
          throw new Error('Pending command manifest is invalid');
        states.set(entry[0], entry[1]);
      }
    }
    const bounds = this.db
      .prepare(
        `SELECT COUNT(*) AS total, SUM(CASE WHEN
      typeof(project_id) != 'text' OR length(CAST(project_id AS BLOB)) > 256 OR
      typeof(token) != 'text' OR length(CAST(token AS BLOB)) != 36 OR
      typeof(request_json) != 'text' OR length(CAST(request_json AS BLOB)) > ${MAX_REQUEST_BYTES} OR
      (response_json IS NOT NULL AND (typeof(response_json) != 'text' OR length(CAST(response_json AS BLOB)) > ${MAX_RESPONSE_BYTES})) OR
      typeof(integrity) != 'text' OR length(CAST(integrity AS BLOB)) != 64 THEN 1 ELSE 0 END) AS invalid
      FROM project_folder_pending_commands`,
      )
      .get();
    if (
      typeof bounds?.['total'] !== 'number' ||
      bounds['total'] > MAX_PENDING ||
      (bounds['invalid'] !== null && bounds['invalid'] !== 0)
    )
      throw new Error('Pending command data is invalid');
    const rows = this.db
      .prepare(
        'SELECT project_id, token, request_json, response_json, integrity FROM project_folder_pending_commands ORDER BY project_id',
      )
      .all();
    const transportIds = new Set<string>();
    const records = rows.map((row) => {
      const projectId = row['project_id'];
      const token = row['token'];
      const request = row['request_json'];
      const response = row['response_json'];
      if (
        typeof projectId !== 'string' ||
        !ID.test(projectId) ||
        typeof token !== 'string' ||
        !TOKEN.test(token) ||
        typeof request !== 'string' ||
        (response !== null && typeof response !== 'string') ||
        row['integrity'] !== checksum(projectId, token, request, response)
      )
        throw new Error('Pending command data is invalid');
      const parsed = parseRequest(request);
      if (
        parsed.projectId !== projectId ||
        transportIds.has(parsed.requestId) ||
        (response !== null && !matchesResponse(response, parsed))
      )
        throw new Error('Pending command data is invalid');
      transportIds.add(parsed.requestId);
      // V1 could not distinguish unsent from sent; never infer that an unresolved row is safe to send.
      const state =
        markerVersion === 1
          ? response === null
            ? 'dispatch-uncertain'
            : 'confirmed'
          : states.get(projectId);
      if (response === null) {
        if (state !== 'staged-unsent' && state !== 'dispatch-uncertain')
          throw new Error('Pending command data is invalid');
        return { projectId, token, serializedRequest: request, state };
      }
      if (state !== 'confirmed') throw new Error('Pending command data is invalid');
      return { projectId, token, serializedRequest: request, state, serializedResponse: response };
    });
    if (
      (markerVersion === 2 && states.size !== records.length) ||
      marker !== (markerVersion === 1 ? legacyManifest(records) : manifest(records))
    )
      throw new Error('Pending command manifest is invalid');
    return { records, marker };
  }

  private writeManifest(expected: string, records: readonly PendingFolderCommand[]): void {
    const value = manifest(records);
    if (Buffer.byteLength(value, 'utf8') > MAX_MANIFEST_BYTES)
      throw new Error('Pending command manifest is invalid');
    const result = this.db
      .prepare('UPDATE project_folder_settings SET value = ? WHERE setting_key = ? AND value = ?')
      .run(value, MANIFEST_KEY, expected);
    if (Number(result.changes) !== 1) throw new Error('Pending command manifest is invalid');
    this.readSnapshot();
  }

  private transaction<T>(write: boolean, action: () => T): T {
    this.requireDurable();
    this.db.exec(write ? 'BEGIN IMMEDIATE' : 'BEGIN');
    try {
      this.checkSchema();
      const result = action();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        /* preserve original error */
      }
      throw error;
    }
  }
}
