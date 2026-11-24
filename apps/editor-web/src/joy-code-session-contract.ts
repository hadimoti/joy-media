import type { JoyCodeHistoryStorage } from './joy-code-history.js';
import { loadJoyCodeThreads } from './joy-code-history.js';
import {
  joyCodeConversationKey,
  parseJoyCodeConversation,
  projectJoyCodeSessionStore,
} from './joy-code-conversation.js';
import type { JoyCodeConversation } from './joy-code-conversation.js';

export const JOY_CODE_SESSION_CONTRACT_VERSION = 3 as const;
export const JOY_CODE_SESSION_DIAGNOSTIC_VERSION = 1 as const;
const MAX_SESSIONS = 20;
const MAX_EVENTS = 200;
const MAX_SESSION_BYTES = 512 * 1024;
const MAX_MIGRATION_RECEIPTS = 16;
const MAX_PROJECT_RECORD_BYTES = 768 * 1024;
const MAX_ID_CHARS = 128;
const MAX_TITLE_CHARS = 120;
const MAX_TIMESTAMP_CHARS = 64;

export type JoyCodeSessionEventKind =
  | 'session.created'
  | 'session.activated'
  | 'session.renamed'
  | 'session.archived'
  | 'session.restored'
  | 'plan.approved'
  | 'plan.applied'
  | 'run.failed'
  | 'run.cancelled'
  | 'migration.completed';

export type JoyCodeSessionSummaryCode =
  | 'session-lifecycle'
  | 'text-edit'
  | 'timeline-edit'
  | 'audio-edit'
  | 'asset-reference'
  | 'quality-review'
  | 'workflow-run'
  | 'migration';

export interface JoyCodeSessionArtifactReference {
  readonly id: string;
  readonly kind: 'creative' | 'look' | 'render' | 'media';
}

export interface JoyCodeSessionEvent {
  readonly schemaVersion: 1;
  readonly id: string;
  readonly projectId: string;
  readonly sessionId: string;
  readonly sequence: number;
  readonly revision: number;
  readonly at: string;
  readonly kind: JoyCodeSessionEventKind;
  readonly summaryCode: JoyCodeSessionSummaryCode;
  readonly runId?: string;
  readonly baseRevision?: string;
  readonly resultRevision?: string;
  readonly operationCount?: number;
  readonly artifactRefs?: readonly JoyCodeSessionArtifactReference[];
}

export interface JoyCodeProjectSession {
  readonly id: string;
  readonly legacyThreadId?: string;
  readonly title?: string;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly archivedAt?: string;
  readonly conversation: JoyCodeConversation;
}

export interface JoyCodeProjectSessionContract {
  readonly schemaVersion: typeof JOY_CODE_SESSION_CONTRACT_VERSION;
  readonly projectId: string;
  readonly revision: number;
  readonly activeSessionId: string;
  readonly sessions: readonly JoyCodeProjectSession[];
  readonly events: readonly JoyCodeSessionEvent[];
}

export interface JoyCodeSessionMigrationRequest {
  readonly schemaVersion: 1;
  readonly migrationId: string;
  readonly projectId: string;
  /** Exact readable v1 bytes are included only for adapter CAS and replay identity. */
  readonly source: { readonly key: string; readonly raw: string };
  readonly contract: JoyCodeProjectSessionContract;
}

export interface JoyCodeSessionMigrationAdapter {
  /** Must commit project store and migration receipt atomically; same bytes replay. */
  commitMigration(request: JoyCodeSessionMigrationRequest): Promise<'committed' | 'replayed'>;
}

export interface JoyCodeProjectSessionMigrationReceipt {
  readonly schemaVersion: 1;
  readonly migrationId: string;
  readonly sourceKey: string;
  readonly sourceHash: string;
  readonly requestHash: string;
}

/** A browser copy produced by migration; it is not an authoritative v3 writer. */
export interface JoyCodeProjectSessionMirrorRecord {
  readonly schemaVersion: 1;
  readonly mode: 'migration-mirror';
  readonly projectId: string;
  readonly contract: JoyCodeProjectSessionContract;
  readonly migrationReceipts: readonly JoyCodeProjectSessionMigrationReceipt[];
}

export type JoyCodeProjectSessionMirrorRead =
  | { readonly status: 'missing' }
  | { readonly status: 'corrupt' | 'unreadable' }
  | { readonly status: 'ready'; readonly record: JoyCodeProjectSessionMirrorRecord };

export type JoyCodeSessionMigrationResult =
  | {
      readonly status: 'committed' | 'replayed';
      readonly sessionCount: number;
      readonly revision: number;
    }
  | { readonly status: 'source-missing' | 'source-invalid' | 'destination-invalid' | 'unreadable' };

export class JoyCodeSessionScopeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'JoyCodeSessionScopeError';
  }
}

export function joyCodeProjectSessionRecordKey(projectId: string): string {
  return `joy-media.joy-code-project-sessions.v3:${encodeURIComponent(projectId)}`;
}

/** Read the mirror row without treating it as the authoritative conversation. */
export function readJoyCodeProjectSessionMirror(
  storage: JoyCodeHistoryStorage,
  projectId: string,
): JoyCodeProjectSessionMirrorRead {
  if (!isBoundedProjectId(projectId)) return { status: 'corrupt' };
  let raw: string | null;
  try {
    raw = storage.getItem(joyCodeProjectSessionRecordKey(projectId));
  } catch {
    return { status: 'unreadable' };
  }
  if (raw === null) return { status: 'missing' };
  if (raw.length * 2 > MAX_PROJECT_RECORD_BYTES) return { status: 'corrupt' };
  try {
    const value: unknown = JSON.parse(raw);
    return isJoyCodeProjectSessionMirrorRecord(value, projectId)
      ? { status: 'ready', record: value }
      : { status: 'corrupt' };
  } catch {
    return { status: 'corrupt' };
  }
}

/**
 * Guarded browser adapter. The v3 mirror and migration receipt share one
 * project-local storage row, so one synchronous setItem is the commit point.
 */
export function createBrowserJoyCodeSessionMigrationAdapter(
  storage: JoyCodeHistoryStorage,
): JoyCodeSessionMigrationAdapter {
  return {
    async commitMigration(request) {
      if (!isValidMigrationRequest(request))
        throw new Error('invalid project session migration request');
      const sourceKey = joyCodeConversationKey(request.projectId);
      if (request.source.key !== sourceKey)
        throw new Error('project session migration source key is out of scope');
      let currentSource: string | null;
      try {
        currentSource = storage.getItem(sourceKey);
      } catch {
        throw new Error('project session source read failed');
      }
      if (currentSource === null) throw new Error('project session source is missing');
      if (currentSource !== request.source.raw)
        throw new Error('project session source changed before migration commit');

      const key = joyCodeProjectSessionRecordKey(request.projectId);
      let rawRecord: string | null;
      try {
        rawRecord = storage.getItem(key);
      } catch {
        throw new Error('project session row read failed');
      }
      let existing: JoyCodeProjectSessionMirrorRecord | undefined;
      if (rawRecord !== null) {
        if (rawRecord.length * 2 > MAX_PROJECT_RECORD_BYTES)
          throw new Error('invalid project session row: size limit exceeded');
        try {
          const parsed: unknown = JSON.parse(rawRecord);
          if (!isJoyCodeProjectSessionMirrorRecord(parsed, request.projectId))
            throw new Error('invalid project session row');
          existing = parsed;
        } catch {
          throw new Error('invalid project session row; original bytes retained');
        }
      }

      const requestHash = await sha256Hex(JSON.stringify(request));
      const sourceHash = await sha256Hex(request.source.raw);
      const priorReceipt = existing?.migrationReceipts.find(
        (receipt) => receipt.migrationId === request.migrationId,
      );
      if (priorReceipt !== undefined) {
        if (
          priorReceipt.sourceKey !== sourceKey ||
          priorReceipt.sourceHash !== sourceHash ||
          priorReceipt.requestHash !== requestHash
        )
          throw new Error('JOY_CODE_SESSION_MIGRATION_CONFLICT');
        const readback = readJoyCodeProjectSessionMirror(storage, request.projectId);
        if (readback.status !== 'ready' || JSON.stringify(readback.record) !== rawRecord)
          throw new Error('project session migration replay readback mismatch');
        return 'replayed';
      }
      if ((existing?.migrationReceipts.length ?? 0) >= MAX_MIGRATION_RECEIPTS)
        throw new Error('project session migration receipt limit reached');

      const mergedContract = existing
        ? mergeMirroredSessionContracts(existing.contract, request.contract)
        : request.contract;
      if (mergedContract === undefined)
        throw new Error('project session migration would exceed session bounds');
      const record: JoyCodeProjectSessionMirrorRecord = {
        schemaVersion: 1,
        mode: 'migration-mirror',
        projectId: request.projectId,
        contract: mergedContract,
        migrationReceipts: [
          ...(existing?.migrationReceipts ?? []),
          {
            schemaVersion: 1,
            migrationId: request.migrationId,
            sourceKey,
            sourceHash,
            requestHash,
          },
        ],
      };
      const serialized = JSON.stringify(record);
      if (serialized.length * 2 > MAX_PROJECT_RECORD_BYTES)
        throw new Error('project session row exceeds storage bounds');
      // Hashing yielded to the event loop; confirm the exact source once more
      // immediately before the synchronous single-row staging operation.
      let finalSource: string | null;
      try {
        finalSource = storage.getItem(sourceKey);
      } catch {
        throw new Error('project session source recheck failed');
      }
      if (finalSource !== request.source.raw)
        throw new Error('project session source changed before migration staging');
      let finalRecord: string | null;
      try {
        finalRecord = storage.getItem(key);
      } catch {
        throw new Error('project session row recheck failed');
      }
      if (finalRecord !== rawRecord)
        throw new Error('project session row changed before migration staging');
      try {
        storage.setItem(key, serialized);
      } catch {
        throw new Error('project session storage write failed; legacy source retained');
      }
      let readback: string | null;
      try {
        readback = storage.getItem(key);
      } catch {
        throw new Error('project session storage readback failed; legacy source retained');
      }
      if (readback !== serialized)
        throw new Error('project session storage readback mismatch; legacy source retained');
      return 'committed';
    },
  };
}

/**
 * Prepare and hand a deterministic v1→v3 migration to a project-scoped native
 * adapter. This function reads browser storage only; the original conversation
 * remains untouched on malformed input, adapter failure, or interrupted retry.
 */
export async function migrateJoyCodeSessionToAdapter(
  storage: JoyCodeHistoryStorage,
  projectId: string,
  adapter: JoyCodeSessionMigrationAdapter,
): Promise<JoyCodeSessionMigrationResult> {
  if (!isBoundedProjectId(projectId)) return { status: 'source-invalid' };
  const sourceKey = joyCodeConversationKey(projectId);
  let raw: string | null;
  try {
    raw = storage.getItem(sourceKey);
  } catch {
    return { status: 'unreadable' };
  }
  if (raw === null) return { status: 'source-missing' };
  const conversation = parseJoyCodeConversation(raw);
  if (conversation === undefined) return { status: 'source-invalid' };
  const projected = projectJoyCodeSessionStore(storage, projectId, conversation);
  if (projected === undefined) return { status: 'destination-invalid' };

  let sourceStore: unknown;
  try {
    sourceStore = JSON.parse(projected);
  } catch {
    return { status: 'destination-invalid' };
  }
  const contract = contractFromV2Projection(storage, projectId, sourceStore);
  if (contract === undefined || !isJoyCodeProjectSessionContract(contract))
    return { status: 'destination-invalid' };

  const request: JoyCodeSessionMigrationRequest = {
    schemaVersion: 1,
    migrationId: migrationIdForConversation(conversation.id),
    projectId,
    source: { key: sourceKey, raw },
    contract,
  };
  const status = await adapter.commitMigration(request);
  return { status, sessionCount: contract.sessions.length, revision: contract.revision };
}

function contractFromV2Projection(
  storage: JoyCodeHistoryStorage,
  projectId: string,
  value: unknown,
): JoyCodeProjectSessionContract | undefined {
  if (!isRecord(value) || value.version !== 2 || value.projectId !== projectId) return undefined;
  if (
    typeof value.activeSessionId !== 'string' ||
    !Array.isArray(value.sessions) ||
    value.sessions.length > MAX_SESSIONS
  )
    return undefined;
  const titles = new Map(
    loadJoyCodeThreads(storage, projectId).map((thread) => [thread.id, thread.title]),
  );
  const sessions: JoyCodeProjectSession[] = [];
  for (const candidate of value.sessions) {
    if (!isRecord(candidate)) return undefined;
    const conversation = candidate.conversation;
    if (
      typeof candidate.id !== 'string' ||
      typeof candidate.createdAt !== 'string' ||
      typeof candidate.updatedAt !== 'string' ||
      !isRecord(conversation) ||
      typeof conversation.id !== 'string'
    )
      return undefined;
    const parsed = parseJoyCodeConversation(JSON.stringify(conversation));
    if (parsed === undefined || parsed.id !== conversation.id) return undefined;
    const legacyThreadId =
      typeof candidate.legacyThreadId === 'string' ? candidate.legacyThreadId : undefined;
    const title = titles.get(legacyThreadId ?? candidate.id);
    sessions.push({
      id: candidate.id,
      ...(legacyThreadId === undefined ? {} : { legacyThreadId }),
      ...(title === undefined ? {} : { title: title.slice(0, MAX_TITLE_CHARS) }),
      createdAt: candidate.createdAt,
      updatedAt: candidate.updatedAt,
      conversation: parsed,
    });
  }
  if (!sessions.some((session) => session.id === value.activeSessionId)) return undefined;
  return {
    schemaVersion: JOY_CODE_SESSION_CONTRACT_VERSION,
    projectId,
    revision: 0,
    activeSessionId: value.activeSessionId,
    sessions,
    events: [],
  };
}

function mergeMirroredSessionContracts(
  existing: JoyCodeProjectSessionContract,
  incoming: JoyCodeProjectSessionContract,
): JoyCodeProjectSessionContract | undefined {
  if (existing.projectId !== incoming.projectId) return undefined;
  const byId = new Map(incoming.sessions.map((session) => [session.id, session]));
  for (const session of existing.sessions) if (!byId.has(session.id)) byId.set(session.id, session);
  if (byId.size > MAX_SESSIONS) return undefined;
  const active = byId.get(incoming.activeSessionId);
  if (active === undefined) return undefined;
  const sessions = [active, ...[...byId.values()].filter((session) => session.id !== active.id)];
  return {
    schemaVersion: JOY_CODE_SESSION_CONTRACT_VERSION,
    projectId: incoming.projectId,
    revision: existing.revision,
    activeSessionId: incoming.activeSessionId,
    sessions,
    events: existing.events,
  };
}

function isValidMigrationRequest(value: unknown): value is JoyCodeSessionMigrationRequest {
  if (
    !isRecord(value) ||
    !hasExactKeys(value, ['schemaVersion', 'migrationId', 'projectId', 'source', 'contract']) ||
    value.schemaVersion !== 1 ||
    !isBoundedProjectId(value.projectId) ||
    !isSafeMigrationId(value.migrationId) ||
    !isRecord(value.source) ||
    !hasExactKeys(value.source, ['key', 'raw']) ||
    typeof value.source.key !== 'string' ||
    typeof value.source.raw !== 'string' ||
    value.source.raw.length * 2 > MAX_SESSION_BYTES ||
    !isJoyCodeProjectSessionContract(value.contract)
  )
    return false;
  if (value.contract.projectId !== value.projectId) return false;
  if (value.contract.revision !== 0 || value.contract.events.length !== 0) return false;
  const conversation = parseJoyCodeConversation(value.source.raw);
  return (
    conversation !== undefined &&
    value.migrationId === migrationIdForConversation(conversation.id) &&
    value.contract.activeSessionId === conversation.id &&
    value.contract.sessions.some((session) => session.id === conversation.id)
  );
}

function migrationIdForConversation(conversationId: string): string {
  return `joy-code-session-v1-v3:${conversationId}`;
}

function isSafeMigrationId(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= 'joy-code-session-v1-v3:'.length + MAX_ID_CHARS &&
    value.startsWith('joy-code-session-v1-v3:')
  );
}

function isJoyCodeProjectSessionMirrorRecord(
  value: unknown,
  expectedProjectId: string,
): value is JoyCodeProjectSessionMirrorRecord {
  if (
    !isRecord(value) ||
    !hasExactKeys(value, ['schemaVersion', 'mode', 'projectId', 'contract', 'migrationReceipts']) ||
    value.schemaVersion !== 1 ||
    value.mode !== 'migration-mirror' ||
    value.projectId !== expectedProjectId ||
    !isJoyCodeProjectSessionContract(value.contract) ||
    value.contract.projectId !== expectedProjectId ||
    !Array.isArray(value.migrationReceipts) ||
    value.migrationReceipts.length === 0 ||
    value.migrationReceipts.length > MAX_MIGRATION_RECEIPTS
  )
    return false;
  const receipts = value.migrationReceipts;
  if (
    !receipts.every(
      (receipt) =>
        isJoyCodeProjectSessionMigrationReceipt(receipt) &&
        receipt.sourceKey === joyCodeConversationKey(expectedProjectId),
    )
  )
    return false;
  return new Set(receipts.map((receipt) => receipt.migrationId)).size === receipts.length;
}

function isJoyCodeProjectSessionMigrationReceipt(
  value: unknown,
): value is JoyCodeProjectSessionMigrationReceipt {
  return (
    isRecord(value) &&
    hasExactKeys(value, [
      'schemaVersion',
      'migrationId',
      'sourceKey',
      'sourceHash',
      'requestHash',
    ]) &&
    value.schemaVersion === 1 &&
    isSafeMigrationId(value.migrationId) &&
    typeof value.sourceKey === 'string' &&
    value.sourceKey.length <= 512 &&
    isSha256(value.sourceHash) &&
    isSha256(value.requestHash)
  );
}

function isSha256(value: unknown): value is string {
  return typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
}

async function sha256Hex(value: string): Promise<string> {
  if (globalThis.crypto?.subtle === undefined)
    throw new Error('project session migration requires browser SHA-256 support');
  const digest = await globalThis.crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

/** Append a bounded event only when the project, session, sequence and revision match. */
export function appendJoyCodeSessionEvent(
  contract: JoyCodeProjectSessionContract,
  projectId: string,
  event: JoyCodeSessionEvent,
): JoyCodeProjectSessionContract {
  if (!isJoyCodeProjectSessionContract(contract))
    throw new JoyCodeSessionScopeError('session contract is invalid');
  if (contract.projectId !== projectId || event.projectId !== projectId)
    throw new JoyCodeSessionScopeError('event project scope does not match the session contract');
  if (!contract.sessions.some((session) => session.id === event.sessionId))
    throw new JoyCodeSessionScopeError('event references an unknown session');
  if (!isJoyCodeSessionEvent(event)) throw new Error('unsupported event fields or invalid event');

  const existing = contract.events.find((candidate) => candidate.id === event.id);
  if (existing !== undefined) {
    if (JSON.stringify(existing) === JSON.stringify(event)) return contract;
    throw new Error('JOY_CODE_SESSION_EVENT_CONFLICT');
  }
  const lastSequence = contract.events.at(-1)?.sequence ?? 0;
  if (event.sequence !== lastSequence + 1 || event.revision !== contract.revision + 1)
    throw new Error('JOY_CODE_SESSION_EVENT_STALE');
  assertEventRequirements(event);
  const events = [...contract.events, event].slice(-MAX_EVENTS);
  const next = { ...contract, revision: event.revision, events };
  if (JSON.stringify(next).length * 2 > MAX_SESSION_BYTES)
    throw new Error('JOY_CODE_SESSION_STORE_TOO_LARGE');
  return next;
}

/** A diagnostic projection containing only allowlisted states and aggregate counts. */
export function projectJoyCodeSessionDiagnostic(value: unknown): JoyCodeSessionDiagnostic {
  if (!isJoyCodeProjectSessionContract(value))
    return {
      schemaVersion: JOY_CODE_SESSION_DIAGNOSTIC_VERSION,
      status: 'corrupt',
      sessionCount: 0,
      archivedSessionCount: 0,
      activeSessionPresent: false,
      messageCount: 0,
      eventCount: 0,
      approvedPlanCount: 0,
      appliedPlanCount: 0,
      artifactReferenceCount: 0,
    };
  return {
    schemaVersion: JOY_CODE_SESSION_DIAGNOSTIC_VERSION,
    status: 'ready',
    sessionCount: value.sessions.length,
    archivedSessionCount: value.sessions.filter((session) => session.archivedAt !== undefined)
      .length,
    activeSessionPresent: value.sessions.some((session) => session.id === value.activeSessionId),
    messageCount: value.sessions.reduce(
      (count, session) => count + session.conversation.messages.length,
      0,
    ),
    eventCount: value.events.length,
    approvedPlanCount: value.events.filter((event) => event.kind === 'plan.approved').length,
    appliedPlanCount: value.events.filter((event) => event.kind === 'plan.applied').length,
    artifactReferenceCount: value.events.reduce(
      (count, event) => count + (event.artifactRefs?.length ?? 0),
      0,
    ),
  };
}

export interface JoyCodeSessionDiagnostic {
  readonly schemaVersion: typeof JOY_CODE_SESSION_DIAGNOSTIC_VERSION;
  readonly status: 'ready' | 'corrupt';
  readonly sessionCount: number;
  readonly archivedSessionCount: number;
  readonly activeSessionPresent: boolean;
  readonly messageCount: number;
  readonly eventCount: number;
  readonly approvedPlanCount: number;
  readonly appliedPlanCount: number;
  readonly artifactReferenceCount: number;
}

const EVENT_KINDS: readonly JoyCodeSessionEventKind[] = [
  'session.created',
  'session.activated',
  'session.renamed',
  'session.archived',
  'session.restored',
  'plan.approved',
  'plan.applied',
  'run.failed',
  'run.cancelled',
  'migration.completed',
];

const SUMMARY_CODES: readonly JoyCodeSessionSummaryCode[] = [
  'session-lifecycle',
  'text-edit',
  'timeline-edit',
  'audio-edit',
  'asset-reference',
  'quality-review',
  'workflow-run',
  'migration',
];

const ARTIFACT_KINDS: readonly JoyCodeSessionArtifactReference['kind'][] = [
  'creative',
  'look',
  'render',
  'media',
];

function isJoyCodeProjectSessionContract(value: unknown): value is JoyCodeProjectSessionContract {
  if (!isRecord(value)) return false;
  if (
    !hasExactKeys(value, [
      'schemaVersion',
      'projectId',
      'revision',
      'activeSessionId',
      'sessions',
      'events',
    ]) ||
    value.schemaVersion !== JOY_CODE_SESSION_CONTRACT_VERSION ||
    !isBoundedProjectId(value.projectId) ||
    !Number.isSafeInteger(value.revision) ||
    (value.revision as number) < 0 ||
    typeof value.activeSessionId !== 'string' ||
    !Array.isArray(value.sessions) ||
    value.sessions.length === 0 ||
    value.sessions.length > MAX_SESSIONS ||
    !Array.isArray(value.events) ||
    value.events.length > MAX_EVENTS
  )
    return false;
  const sessions = value.sessions;
  if (!sessions.every(isJoyCodeProjectSession)) return false;
  const sessionIds = new Set(sessions.map((session) => (session as JoyCodeProjectSession).id));
  if (sessionIds.size !== sessions.length || !sessionIds.has(value.activeSessionId)) return false;
  if (!value.events.every((event) => isJoyCodeSessionEvent(event, value.projectId as string)))
    return false;
  const events = value.events as JoyCodeSessionEvent[];
  if (
    new Set(events.map((event) => event.id)).size !== events.length ||
    events.some(
      (event, index) =>
        !sessionIds.has(event.sessionId) ||
        (index > 0 &&
          (event.sequence !== events[index - 1]!.sequence + 1 ||
            event.revision !== events[index - 1]!.revision + 1)),
    ) ||
    (events.length > 0 && events[events.length - 1]!.revision > (value.revision as number))
  )
    return false;
  return JSON.stringify(value).length * 2 <= MAX_SESSION_BYTES;
}

function isJoyCodeProjectSession(value: unknown): value is JoyCodeProjectSession {
  if (!isRecord(value)) return false;
  if (
    !hasOnlyKeys(value, [
      'id',
      'legacyThreadId',
      'title',
      'createdAt',
      'updatedAt',
      'archivedAt',
      'conversation',
    ]) ||
    typeof value.id !== 'string' ||
    value.id.length === 0 ||
    value.id.length > MAX_ID_CHARS ||
    (value.legacyThreadId !== undefined &&
      (typeof value.legacyThreadId !== 'string' || value.legacyThreadId.length > MAX_ID_CHARS)) ||
    (value.title !== undefined &&
      (typeof value.title !== 'string' || value.title.length > MAX_TITLE_CHARS)) ||
    !isTimestamp(value.createdAt) ||
    !isTimestamp(value.updatedAt) ||
    (value.archivedAt !== undefined && !isTimestamp(value.archivedAt)) ||
    !isRecord(value.conversation)
  )
    return false;
  const conversation = parseJoyCodeConversation(JSON.stringify(value.conversation));
  return conversation !== undefined && conversation.id === value.conversation.id;
}

function isJoyCodeSessionEvent(
  value: unknown,
  expectedProjectId?: string,
): value is JoyCodeSessionEvent {
  if (!isRecord(value)) return false;
  if (
    !hasOnlyKeys(value, [
      'schemaVersion',
      'id',
      'projectId',
      'sessionId',
      'sequence',
      'revision',
      'at',
      'kind',
      'summaryCode',
      'runId',
      'baseRevision',
      'resultRevision',
      'operationCount',
      'artifactRefs',
    ]) ||
    value.schemaVersion !== 1 ||
    !isSafeId(value.id) ||
    !isBoundedProjectId(value.projectId) ||
    (expectedProjectId !== undefined && value.projectId !== expectedProjectId) ||
    typeof value.sessionId !== 'string' ||
    value.sessionId.length === 0 ||
    value.sessionId.length > MAX_ID_CHARS ||
    !Number.isSafeInteger(value.sequence) ||
    (value.sequence as number) < 1 ||
    !Number.isSafeInteger(value.revision) ||
    (value.revision as number) < 1 ||
    !isTimestamp(value.at) ||
    !EVENT_KINDS.includes(value.kind as JoyCodeSessionEventKind) ||
    !SUMMARY_CODES.includes(value.summaryCode as JoyCodeSessionSummaryCode) ||
    (value.runId !== undefined && !isSafeId(value.runId)) ||
    (value.baseRevision !== undefined && !isSafeRevision(value.baseRevision)) ||
    (value.resultRevision !== undefined && !isSafeRevision(value.resultRevision)) ||
    (value.operationCount !== undefined &&
      (!Number.isSafeInteger(value.operationCount) ||
        (value.operationCount as number) < 0 ||
        (value.operationCount as number) > 24))
  )
    return false;
  if (value.artifactRefs !== undefined) {
    if (
      !Array.isArray(value.artifactRefs) ||
      value.artifactRefs.length > 20 ||
      !value.artifactRefs.every(
        (reference) =>
          isRecord(reference) &&
          hasExactKeys(reference, ['id', 'kind']) &&
          isSafeId(reference.id) &&
          ARTIFACT_KINDS.includes(reference.kind as JoyCodeSessionArtifactReference['kind']),
      )
    )
      return false;
  }
  return true;
}

function assertEventRequirements(event: JoyCodeSessionEvent): void {
  if (
    event.kind === 'plan.approved' &&
    (event.runId === undefined ||
      event.baseRevision === undefined ||
      event.operationCount === undefined)
  )
    throw new Error('approved-plan event requires run, base revision, and operation count');
  if (
    event.kind === 'plan.applied' &&
    (event.runId === undefined ||
      event.baseRevision === undefined ||
      event.resultRevision === undefined ||
      event.operationCount === undefined)
  )
    throw new Error(
      'applied-plan event requires run, source and result revisions, and operation count',
    );
}

function hasExactKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  return (
    Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key))
  );
}

function hasOnlyKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  return Object.keys(value).every((key) => keys.includes(key));
}

function isTimestamp(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= MAX_TIMESTAMP_CHARS;
}

function isSafeId(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= MAX_ID_CHARS &&
    /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(value)
  );
}

function isSafeRevision(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= 256 &&
    !value.includes('\\') &&
    !value.includes('/') &&
    [...value].every((character) => character.charCodeAt(0) >= 32)
  );
}

function isBoundedProjectId(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 256;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
