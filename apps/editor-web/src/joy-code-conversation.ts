import {
  isJoyCodeMessageParts,
  loadJoyCodeThreads,
  type JoyCodeHistoryStorage,
  type JoyCodeMessage,
  type JoyCodeThreadStatus,
} from './joy-code-history.js';
import {
  isJoyAgentConversationEntityReference,
  JOY_AGENT_CONVERSATION_ENTITY_REFERENCE_MAX_COUNT,
  type JoyAgentConversationEntityReference,
} from './joy-agent/conversation-entity-references.js';

const MAX_MESSAGES = 120;
const MAX_ID_CHARS = 128;
const MAX_TIMESTAMP_CHARS = 64;
export const JOY_CODE_CONVERSATION_PREFIX = 'joy-media.joy-code-conversation.v1';
export const JOY_CODE_SESSIONS_PREFIX = 'joy-media.joy-code-sessions.v2';
const MAX_SESSIONS = 20;
const MAX_SESSION_STORE_BYTES = 512 * 1024;

interface JoyCodeSession {
  readonly id: string;
  readonly legacyThreadId?: string;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly conversation: JoyCodeConversation;
}

interface JoyCodeSessionStore {
  readonly version: 2;
  readonly projectId: string;
  readonly activeSessionId: string;
  readonly sessions: readonly JoyCodeSession[];
}

/**
 * The active Joy Code conversation for an editor project. Conversations stay
 * browser-local; provider keys and remote chat history are not part of it.
 */
export interface JoyCodeConversation {
  readonly version: 1;
  readonly id: string;
  readonly status: JoyCodeThreadStatus;
  readonly messages: readonly JoyCodeMessage[];
  /** Safe host-derived targets from the last committed JOY edit, never prompt/model text. */
  readonly recentEntityReferences?: readonly JoyAgentConversationEntityReference[];
  readonly updatedAt: string;
}

export function joyCodeConversationKey(projectId: string): string {
  return `${JOY_CODE_CONVERSATION_PREFIX}:${projectId}`;
}

export function joyCodeSessionStoreKey(projectId: string): string {
  return `${JOY_CODE_SESSIONS_PREFIX}:${projectId}`;
}

export function createJoyCodeConversation(id: string, now: string): JoyCodeConversation {
  return { version: 1, id, status: 'draft', messages: [], updatedAt: now };
}

/**
 * Read the v1 conversation, or seed it from the latest legacy task exactly
 * once in memory. The legacy array remains untouched so an upgrade is always
 * reversible and older builds can still read their own data.
 */
export function loadJoyCodeConversation(
  storage: JoyCodeHistoryStorage,
  projectId: string,
): JoyCodeConversation | undefined {
  const raw = storage.getItem(joyCodeConversationKey(projectId));
  if (raw !== null) {
    const parsed = parseJoyCodeConversation(raw);
    if (parsed !== undefined) return parsed;
  }

  const sessionStore = readSessionStore(storage, projectId);
  if (sessionStore !== undefined) {
    const active = sessionStore.sessions.find(
      (session) => session.id === sessionStore.activeSessionId,
    );
    if (active !== undefined) return active.conversation;
  }

  const latestLegacyThread = loadJoyCodeThreads(storage, projectId)[0];
  if (latestLegacyThread === undefined) return undefined;
  return normalizeConversation({
    version: 1,
    id: latestLegacyThread.id,
    status: latestLegacyThread.status,
    messages: latestLegacyThread.messages,
    updatedAt: latestLegacyThread.updatedAt,
  });
}

/** Parse one current conversation without consulting or mutating legacy storage. */
export function parseJoyCodeConversation(raw: string): JoyCodeConversation | undefined {
  try {
    const parsed: unknown = JSON.parse(raw);
    return isJoyCodeConversation(parsed) ? normalizeConversation(parsed) : undefined;
  } catch {
    return undefined;
  }
}

export function saveJoyCodeConversation(
  storage: JoyCodeHistoryStorage,
  projectId: string,
  conversation: JoyCodeConversation,
): void {
  const normalized = normalizeConversation(conversation);
  // The readable v1 record remains the only browser-local write. A v2 mirror
  // shares localStorage quota across projects and waits for a native session
  // adapter before it can become durable.
  storage.setItem(joyCodeConversationKey(projectId), JSON.stringify(normalized));
}

/**
 * Produce a bounded v2 record for a future native session adapter. This is a
 * read-only projection; normal browser saves must not persist it to localStorage.
 */
export function projectJoyCodeSessionStore(
  storage: JoyCodeHistoryStorage,
  projectId: string,
  conversation: JoyCodeConversation,
): string | undefined {
  try {
    const normalized = normalizeConversation(conversation);
    const v2Raw = storage.getItem(joyCodeSessionStoreKey(projectId));
    const existing = v2Raw === null ? undefined : parseSessionStore(v2Raw, projectId);
    // Unknown or damaged v2 data is recoverable user data. Never project over it.
    if (v2Raw !== null && existing === undefined) return undefined;
    const sessions = existing?.sessions ?? legacySessions(storage, projectId, normalized);
    const currentSessionId = existing?.activeSessionId ?? deterministicSessionId(normalized.id);
    const target = sessions.find((session) => session.id === currentSessionId);
    const session: JoyCodeSession = {
      id: currentSessionId,
      ...(target?.legacyThreadId === undefined ? {} : { legacyThreadId: target.legacyThreadId }),
      createdAt: target?.createdAt ?? normalized.updatedAt,
      updatedAt: normalized.updatedAt,
      conversation: normalized,
    };
    const nextSessions = [session, ...sessions.filter((item) => item.id !== currentSessionId)];
    const bounded = boundSessionStore({
      version: 2,
      projectId,
      activeSessionId: currentSessionId,
      sessions: nextSessions,
    });
    return JSON.stringify(bounded);
  } catch {
    // Projection is optional and must not affect authoritative v1 storage.
    return undefined;
  }
}

/** Delete only the record whose embedded and key scopes both match this project. */
export function removeJoyCodeSessionStore(
  storage: JoyCodeHistoryStorage & { removeItem?: (key: string) => void },
  projectId: string,
): void {
  const key = joyCodeSessionStoreKey(projectId);
  let raw: string | null;
  try {
    raw = storage.getItem(key);
  } catch {
    return;
  }
  if (raw === null) return;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (
      typeof parsed === 'object' &&
      parsed !== null &&
      (parsed as { projectId?: unknown }).projectId === projectId
    )
      storage.removeItem?.(key);
  } catch {
    // Keep corrupt data for manual recovery.
  }
}

export function removeJoyCodeConversationData(
  storage: JoyCodeHistoryStorage & { removeItem?: (key: string) => void },
  projectId: string,
): void {
  storage.removeItem?.(joyCodeConversationKey(projectId));
  removeJoyCodeSessionStore(storage, projectId);
}

function legacySessions(
  storage: JoyCodeHistoryStorage,
  projectId: string,
  activeConversation: JoyCodeConversation,
): JoyCodeSession[] {
  const byId = new Map<string, JoyCodeSession>();
  for (const thread of loadJoyCodeThreads(storage, projectId)) {
    const conversation = normalizeConversation({
      version: 1,
      id: thread.id,
      status: thread.status,
      messages: thread.messages,
      updatedAt: thread.updatedAt,
    });
    byId.set(thread.id, {
      id: deterministicSessionId(thread.id),
      legacyThreadId: thread.id,
      createdAt: thread.createdAt,
      updatedAt: thread.updatedAt,
      conversation,
    });
  }
  // The current v1 conversation wins over a legacy thread with the same id.
  byId.set(activeConversation.id, {
    id: deterministicSessionId(activeConversation.id),
    legacyThreadId: activeConversation.id,
    createdAt: activeConversation.updatedAt,
    updatedAt: activeConversation.updatedAt,
    conversation: activeConversation,
  });
  return [...byId.values()].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

function deterministicSessionId(threadId: string): string {
  // The containing storage key already scopes the ID to a project. Retaining
  // the exact bounded thread ID is deterministic and cannot hash-collide.
  return threadId;
}

function readSessionStore(
  storage: JoyCodeHistoryStorage,
  projectId: string,
): JoyCodeSessionStore | undefined {
  try {
    const raw = storage.getItem(joyCodeSessionStoreKey(projectId));
    return raw === null ? undefined : parseSessionStore(raw, projectId);
  } catch {
    return undefined;
  }
}

function parseSessionStore(raw: string, projectId: string): JoyCodeSessionStore | undefined {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== 'object' || parsed === null) return undefined;
    const candidate = parsed as Partial<JoyCodeSessionStore>;
    if (
      candidate.version !== 2 ||
      candidate.projectId !== projectId ||
      typeof candidate.activeSessionId !== 'string' ||
      !Array.isArray(candidate.sessions) ||
      candidate.sessions.length > MAX_SESSIONS ||
      !candidate.sessions.every(isJoyCodeSession)
    )
      return undefined;
    const store = candidate as JoyCodeSessionStore;
    if (
      !store.sessions.some((session) => session.id === store.activeSessionId) ||
      new Set(store.sessions.map((session) => session.id)).size !== store.sessions.length
    )
      return undefined;
    if (JSON.stringify(store).length * 2 > MAX_SESSION_STORE_BYTES) return undefined;
    return store;
  } catch {
    return undefined;
  }
}

function isJoyCodeSession(value: unknown): value is JoyCodeSession {
  if (typeof value !== 'object' || value === null) return false;
  const candidate = value as Partial<JoyCodeSession>;
  return (
    typeof candidate.id === 'string' &&
    candidate.id.length <= MAX_ID_CHARS &&
    (candidate.legacyThreadId === undefined ||
      (typeof candidate.legacyThreadId === 'string' &&
        candidate.legacyThreadId.length <= MAX_ID_CHARS)) &&
    typeof candidate.createdAt === 'string' &&
    candidate.createdAt.length <= MAX_TIMESTAMP_CHARS &&
    typeof candidate.updatedAt === 'string' &&
    candidate.updatedAt.length <= MAX_TIMESTAMP_CHARS &&
    isJoyCodeConversation(candidate.conversation)
  );
}

function boundSessionStore(store: JoyCodeSessionStore): JoyCodeSessionStore {
  const active = store.sessions.find((session) => session.id === store.activeSessionId);
  const sessions = [
    ...(active === undefined ? [] : [active]),
    ...store.sessions.filter((session) => session.id !== store.activeSessionId),
  ].slice(0, MAX_SESSIONS);
  let result: JoyCodeSessionStore = { ...store, sessions };
  while (sessions.length > 1 && JSON.stringify(result).length * 2 > MAX_SESSION_STORE_BYTES) {
    const activeIndex = sessions.findIndex((session) => session.id === store.activeSessionId);
    const removeIndex = activeIndex === 0 ? sessions.length - 1 : 0;
    sessions.splice(removeIndex, 1);
    result = { ...store, sessions: [...sessions] };
  }
  if (JSON.stringify(result).length * 2 > MAX_SESSION_STORE_BYTES) {
    const active = sessions.find((session) => session.id === store.activeSessionId);
    if (active !== undefined) {
      const messages = [...active.conversation.messages];
      while (messages.length > 0) {
        const conversation = normalizeConversation({
          ...active.conversation,
          messages: messages.slice(1),
        });
        result = { ...store, sessions: [{ ...active, conversation }] };
        if (JSON.stringify(result).length * 2 <= MAX_SESSION_STORE_BYTES) break;
        messages.shift();
      }
    }
  }
  return result;
}

const MAX_CONVERSATION_MESSAGE_BODY_CHARS = 64_000;

function sanitizeJoyCodeMessageForStorage(message: JoyCodeMessage): JoyCodeMessage {
  const safeBody =
    message.body.length > MAX_CONVERSATION_MESSAGE_BODY_CHARS
      ? `${message.body.slice(0, MAX_CONVERSATION_MESSAGE_BODY_CHARS - 1)}…`
      : message.body;
  const safeParts = message.parts?.map((part) =>
    part.kind === 'text' && part.text.length > MAX_CONVERSATION_MESSAGE_BODY_CHARS
      ? { ...part, text: `${part.text.slice(0, MAX_CONVERSATION_MESSAGE_BODY_CHARS - 1)}…` }
      : part,
  );
  if (safeBody === message.body && safeParts === undefined) return message;
  return {
    ...message,
    body: safeBody,
    ...(safeParts === undefined ? {} : { parts: safeParts }),
  };
}

export function addJoyCodeConversationMessage(
  conversation: JoyCodeConversation,
  message: JoyCodeMessage,
): JoyCodeConversation {
  return normalizeConversation({
    ...conversation,
    messages: [...conversation.messages, sanitizeJoyCodeMessageForStorage(message)],
    updatedAt: message.createdAt,
  });
}

export function setJoyCodeConversationStatus(
  conversation: JoyCodeConversation,
  status: JoyCodeThreadStatus,
  now: string,
): JoyCodeConversation {
  return normalizeConversation({ ...conversation, status, updatedAt: now });
}

/**
 * Persist only validated fixed-label host references. Clearing the list is
 * intentional after an edit without a safe entity target.
 */
export function setJoyCodeConversationEntityReferences(
  conversation: JoyCodeConversation,
  references: readonly JoyAgentConversationEntityReference[],
  now: string,
): JoyCodeConversation {
  const safeReferences = references
    .filter(isJoyAgentConversationEntityReference)
    .slice(0, JOY_AGENT_CONVERSATION_ENTITY_REFERENCE_MAX_COUNT);
  return normalizeConversation({
    ...conversation,
    updatedAt: now,
    recentEntityReferences: safeReferences,
  });
}

function normalizeConversation(conversation: JoyCodeConversation): JoyCodeConversation {
  const recentEntityReferences = (conversation.recentEntityReferences ?? [])
    .filter(isJoyAgentConversationEntityReference)
    .slice(0, JOY_AGENT_CONVERSATION_ENTITY_REFERENCE_MAX_COUNT);
  return {
    version: 1,
    id: conversation.id,
    status: conversation.status,
    messages: conversation.messages.slice(-MAX_MESSAGES),
    updatedAt: conversation.updatedAt,
    ...(recentEntityReferences.length === 0 ? {} : { recentEntityReferences }),
  };
}

function isJoyCodeConversation(value: unknown): value is JoyCodeConversation {
  if (typeof value !== 'object' || value === null) return false;
  const candidate = value as Partial<JoyCodeConversation>;
  return (
    candidate.version === 1 &&
    typeof candidate.id === 'string' &&
    candidate.id.length <= MAX_ID_CHARS &&
    ['draft', 'planning', 'completed', 'failed'].includes(candidate.status ?? '') &&
    typeof candidate.updatedAt === 'string' &&
    candidate.updatedAt.length <= MAX_TIMESTAMP_CHARS &&
    Array.isArray(candidate.messages) &&
    candidate.messages.length <= MAX_MESSAGES &&
    candidate.messages.every(isJoyCodeMessage) &&
    (candidate.recentEntityReferences === undefined ||
      (Array.isArray(candidate.recentEntityReferences) &&
        candidate.recentEntityReferences.length <=
          JOY_AGENT_CONVERSATION_ENTITY_REFERENCE_MAX_COUNT &&
        candidate.recentEntityReferences.every(isJoyAgentConversationEntityReference)))
  );
}

function isJoyCodeMessage(value: unknown): value is JoyCodeMessage {
  if (typeof value !== 'object' || value === null) return false;
  const candidate = value as Partial<JoyCodeMessage>;
  return (
    typeof candidate.id === 'string' &&
    (candidate.role === 'user' || candidate.role === 'assistant') &&
    typeof candidate.body === 'string' &&
    typeof candidate.createdAt === 'string' &&
    candidate.id.length <= MAX_ID_CHARS &&
    candidate.createdAt.length <= MAX_TIMESTAMP_CHARS &&
    candidate.body.length <= MAX_CONVERSATION_MESSAGE_BODY_CHARS &&
    isJoyCodeMessageParts(candidate.parts)
  );
}
