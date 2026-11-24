import type { JoyCodeHistoryStorage } from './joy-code-history.js';
import { loadJoyCodeThreads } from './joy-code-history.js';
import {
  isJoyCodeProjectSessionContract,
  isJoyCodeSessionEvent,
  JOY_CODE_SESSION_CONTRACT_VERSION,
  JOY_CODE_SESSION_VALIDATION_MAX_BYTES,
  JOY_CODE_SESSION_VALIDATION_MAX_EVENTS,
  JOY_CODE_SESSION_VALIDATION_MAX_SESSIONS,
  type JoyCodeProjectSession,
  type JoyCodeProjectSessionContract,
  type JoyCodeSessionArtifactReference,
  type JoyCodeSessionEvent,
  type JoyCodeSessionEventKind,
  type JoyCodeSessionSummaryCode,
} from '@joy-media/project-persistence';
export {
  JOY_CODE_SESSION_CONTRACT_VERSION,
  type JoyCodeProjectSession,
  type JoyCodeProjectSessionContract,
  type JoyCodeSessionArtifactReference,
  type JoyCodeSessionEvent,
  type JoyCodeSessionEventKind,
  type JoyCodeSessionSummaryCode,
};
import {
  joyCodeConversationKey,
  loadJoyCodeConversation,
  parseJoyCodeConversation,
  projectJoyCodeSessionStore,
} from './joy-code-conversation.js';
import type { JoyCodeConversation } from './joy-code-conversation.js';

export const JOY_CODE_SESSION_DIAGNOSTIC_VERSION = 1 as const;
const MAX_SESSIONS = JOY_CODE_SESSION_VALIDATION_MAX_SESSIONS;
const MAX_EVENTS = JOY_CODE_SESSION_VALIDATION_MAX_EVENTS;
const MAX_SESSION_BYTES = JOY_CODE_SESSION_VALIDATION_MAX_BYTES;
const MAX_MIGRATION_RECEIPTS = 16;
const MAX_PROJECT_RECORD_BYTES = 768 * 1024;
const MAX_ID_CHARS = 128;
const MAX_TITLE_CHARS = 120;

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

/** Build a validated v3 project contract from existing Browser session/v1 data without writing it. */
export function projectJoyCodeSessionContractFromBrowser(
  storage: JoyCodeHistoryStorage,
  projectId: string,
  activeConversation?: JoyCodeConversation,
): JoyCodeProjectSessionContract | undefined {
  if (!isBoundedProjectId(projectId)) return undefined;
  const conversation = activeConversation ?? loadJoyCodeConversation(storage, projectId);
  if (conversation === undefined) return undefined;
  const projected = projectJoyCodeSessionStore(storage, projectId, conversation);
  if (projected === undefined) return undefined;
  try {
    const contract = contractFromV2Projection(storage, projectId, JSON.parse(projected) as unknown);
    return contract !== undefined && isJoyCodeProjectSessionContract(contract, projectId)
      ? contract
      : undefined;
  } catch {
    return undefined;
  }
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
    const scopedConversation: JoyCodeConversation = {
      ...parsed,
      ...(parsed.recentEntityReferences === undefined
        ? {}
        : {
            recentEntityReferences: parsed.recentEntityReferences.filter(
              (reference) => reference.projectId === projectId,
            ),
          }),
    };
    const legacyThreadId =
      typeof candidate.legacyThreadId === 'string' ? candidate.legacyThreadId : undefined;
    const title = titles.get(legacyThreadId ?? candidate.id);
    sessions.push({
      id: candidate.id,
      ...(legacyThreadId === undefined ? {} : { legacyThreadId }),
      ...(title === undefined ? {} : { title: title.slice(0, MAX_TITLE_CHARS) }),
      createdAt: candidate.createdAt,
      updatedAt: candidate.updatedAt,
      conversation: scopedConversation,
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

function hasExactKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  return (
    Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key))
  );
}

function isBoundedProjectId(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 256;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
