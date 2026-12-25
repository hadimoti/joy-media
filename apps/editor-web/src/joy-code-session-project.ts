import type { JoyCodeHistoryStorage, JoyCodeMessage } from './joy-code-history.js';
import { addJoyCodeConversationMessage } from './joy-code-conversation.js';
import {
  appendJoyCodePublicHistory,
  readJoyCodePublicHistory,
  type JoyCodePublicEvent,
  type JoyCodePublicSession,
} from '@joy-media/joy-agent-engine/parts';
import {
  appendJoyCodeSessionEvent,
  projectJoyCodeSessionContractFromBrowser,
  readJoyCodeProjectSessionMirror,
} from './joy-code-session-contract.js';
import { recoverJoyCodeV1SessionProject } from './joy-code-public-session-migration.js';
import {
  isJoyCodeProjectSessionContract,
  JOY_CODE_SESSION_VALIDATION_MAX_SESSIONS,
  recoverJoyCodeSessionMessages,
  type JoyCodeProjectSession,
  type JoyCodeProjectSessionContract,
  type JoyCodeSessionEventKind,
  type JoyCodeSessionSummaryCode,
} from '@joy-media/project-persistence';

export const JOY_CODE_LOCAL_SESSION_INDEX_PREFIX = 'joy-media.joy-code-session-index.v1';
const MAX_DRAFT_CHARS = 64_000;

export type JoyCodeLocalSessionProjectRead =
  | { readonly status: 'missing' }
  | { readonly status: 'unreadable' }
  | { readonly status: 'corrupt'; readonly fallback?: JoyCodeProjectSessionContract }
  | {
      readonly status: 'ready';
      readonly source: 'local-index' | 'migration-mirror' | 'legacy';
      readonly record: JoyCodeProjectSessionContract;
      readonly nativeMirror?: true;
    };

export function joyCodeLocalSessionIndexKey(projectId: string): string {
  return `${JOY_CODE_LOCAL_SESSION_INDEX_PREFIX}:${encodeURIComponent(projectId)}`;
}

/** Read the project index first, then prior migration/v1 records without modifying any source. */
export function loadJoyCodeLocalSessionProject(
  storage: JoyCodeHistoryStorage,
  projectId: string,
): JoyCodeLocalSessionProjectRead {
  const key = joyCodeLocalSessionIndexKey(projectId);
  let raw: string | null;
  try {
    raw = storage.getItem(key);
  } catch {
    return { status: 'unreadable' };
  }
  if (raw !== null) {
    try {
      const value: unknown = JSON.parse(raw);
      if (isJoyCodeProjectSessionContract(value, projectId))
        return { status: 'ready', source: 'local-index', record: value };
      if (value !== null && typeof value === 'object' && 'nativeMirror' in value) {
        const { nativeMirror, ...record } = value;
        if (nativeMirror === true && isJoyCodeProjectSessionContract(record, projectId))
          return { status: 'ready', source: 'local-index', record, nativeMirror };
      }
    } catch {
      // Retain the unreadable bytes and try the older readable conversation below.
    }
    const fallback = loadLegacySessionProject(storage, projectId);
    return fallback === undefined ? { status: 'corrupt' } : { status: 'corrupt', fallback };
  }

  const mirror = readJoyCodeProjectSessionMirror(storage, projectId);
  if (mirror.status === 'ready')
    return { status: 'ready', source: 'migration-mirror', record: mirror.record.contract };
  const fallback = loadLegacySessionProject(storage, projectId);
  return fallback === undefined
    ? mirror.status === 'unreadable'
      ? { status: 'unreadable' }
      : { status: 'missing' }
    : { status: 'ready', source: 'legacy', record: fallback };
}

export function createJoyCodeSessionProject(
  projectId: string,
  sessionId: string,
  now: string,
): JoyCodeProjectSessionContract {
  const conversation = {
    version: 1 as const,
    id: sessionId,
    status: 'draft' as const,
    messages: [],
    updatedAt: now,
  };
  return {
    schemaVersion: 3,
    projectId,
    revision: 0,
    activeSessionId: sessionId,
    sessions: [{ id: sessionId, createdAt: now, updatedAt: now, draft: '', conversation }],
    events: [],
  };
}

/** One atomic project-keyed write. The native migration mirror and legacy v1 keys are untouched. */
export function saveJoyCodeLocalSessionProject(
  storage: JoyCodeHistoryStorage,
  projectId: string,
  record: JoyCodeProjectSessionContract,
  expectedRaw?: string | null,
  nativeMirror = false,
): string {
  if (!isJoyCodeProjectSessionContract(record, projectId))
    throw new Error('The Joy Code session project is invalid.');
  const key = joyCodeLocalSessionIndexKey(projectId);
  const serialized = JSON.stringify(nativeMirror ? { ...record, nativeMirror: true } : record);
  if (expectedRaw !== undefined) {
    let actual: string | null;
    try {
      actual = storage.getItem(key);
    } catch {
      throw new Error('Joy Code sessions could not be saved in this browser.');
    }
    if (actual !== expectedRaw) throw new Error('JOY_CODE_SESSION_INDEX_CONFLICT');
  }
  try {
    storage.setItem(key, serialized);
    if (storage.getItem(key) !== serialized) throw new Error('readback mismatch');
  } catch {
    throw new Error('Joy Code sessions could not be saved in this browser.');
  }
  return serialized;
}

export function updateJoyCodeSessionConversation(
  record: JoyCodeProjectSessionContract,
  conversation: JoyCodeProjectSession['conversation'],
): JoyCodeProjectSessionContract {
  const active = record.sessions.find((session) => session.id === record.activeSessionId);
  if (active === undefined || conversation.id !== active.id)
    throw new Error('The Joy Code conversation is outside the active session.');
  return {
    ...record,
    sessions: record.sessions.map((session) =>
      session.id === active.id
        ? { ...session, updatedAt: conversation.updatedAt, conversation }
        : session,
    ),
  };
}

/** Append one message only when both projectId and active sessionId match the verified target. */
export function appendJoyCodeSessionMessage(
  record: JoyCodeProjectSessionContract,
  target: { readonly projectId: string; readonly sessionId: string },
  message: JoyCodeMessage,
): JoyCodeProjectSessionContract {
  if (record.projectId !== target.projectId || record.activeSessionId !== target.sessionId)
    throw new Error('JOY_CODE_SESSION_SCOPE_MISMATCH');
  const active = record.sessions.find((session) => session.id === target.sessionId);
  if (active === undefined || active.conversation.id !== target.sessionId)
    throw new Error('JOY_CODE_SESSION_SCOPE_MISMATCH');
  const nextConversation = addJoyCodeConversationMessage(active.conversation, message);
  return updateJoyCodeSessionConversation(record, nextConversation);
}

/** Apply public events to the same active project record as drafts and legacy rows. */
export function appendJoyCodeSessionPublicEvents(
  record: JoyCodeProjectSessionContract,
  events: readonly JoyCodePublicEvent[],
  at: string,
): JoyCodeProjectSessionContract | undefined {
  const active = record.sessions.find((session) => session.id === record.activeSessionId);
  if (
    active === undefined ||
    events.some((event) => event.projectId !== record.projectId || event.sessionId !== active.id)
  )
    return;
  const publicHistory = appendJoyCodePublicHistory(active.publicHistory, events);
  if (publicHistory === undefined) return;
  if (publicHistory === active.publicHistory) return record;
  const next = {
    ...record,
    sessions: record.sessions.map((session) =>
      session === active ? { ...session, updatedAt: at, publicHistory } : session,
    ),
  };
  if (isJoyCodeProjectSessionContract(next, record.projectId)) return next;
}

/** Count of oldest public history messages trimmed to stay within the bounded page budget. */
export function getJoyCodePublicHistoryEvictedCount(
  history: JoyCodeProjectSession['publicHistory'],
): number {
  const evicted = history?.evictedMessageCount;
  return typeof evicted === 'number' && Number.isSafeInteger(evicted) && evicted > 0 ? evicted : 0;
}

/** Display text in the original conversation without exposing approval or tool identities. */
export function displayJoyCodeSessionMessages(
  restored: JoyCodePublicSession | undefined,
  conversation: JoyCodeProjectSession['conversation'],
): JoyCodeProjectSession['conversation']['messages'] {
  if (restored === undefined) return conversation.messages;
  const display = [...conversation.messages];
  const legacyIds = new Set(display.map((message) => message.id));
  for (const { id, createdAt, parts, attempt } of restored.messages) {
    if (attempt?.status !== 'completed' || legacyIds.has(id)) continue;
    const body = parts.flatMap((part) => (part.kind === 'text' ? [part.text] : [])).join('');
    if (!body) continue;
    // Keep legacy row order even when an older source has non-monotone timestamps.
    let insertAt = display.length;
    while (insertAt > 0 && display[insertAt - 1]!.createdAt > createdAt) insertAt--;
    display.splice(insertAt, 0, { id, role: 'assistant', body, createdAt });
  }
  return display;
}

export function updateJoyCodeSessionDraft(
  record: JoyCodeProjectSessionContract,
  draft: string,
): JoyCodeProjectSessionContract {
  return updateJoyCodeSessionDraftForSession(record, record.activeSessionId, draft);
}

/** Update the saved composer draft for a specific session (for example, preserving an outgoing draft during switch). */
export function updateJoyCodeSessionDraftForSession(
  record: JoyCodeProjectSessionContract,
  sessionId: string,
  draft: string,
): JoyCodeProjectSessionContract {
  if (draft.length > MAX_DRAFT_CHARS) throw new Error('The Joy Code draft is too long.');
  if (!record.sessions.some((session) => session.id === sessionId))
    throw new Error('JOY_CODE_SESSION_MISSING');
  return {
    ...record,
    sessions: record.sessions.map((session) =>
      session.id === sessionId ? { ...session, draft } : session,
    ),
  };
}

export function createJoyCodeProjectSession(
  record: JoyCodeProjectSessionContract,
  sessionId: string,
  now: string,
  eventId: string,
): JoyCodeProjectSessionContract {
  if (record.sessions.length >= JOY_CODE_SESSION_VALIDATION_MAX_SESSIONS)
    throw new Error('JOY_CODE_SESSION_LIMIT_REACHED');
  if (record.sessions.some((session) => session.id === sessionId))
    throw new Error('JOY_CODE_SESSION_ID_EXISTS');
  const next: JoyCodeProjectSessionContract = {
    ...record,
    activeSessionId: sessionId,
    sessions: [
      {
        id: sessionId,
        createdAt: now,
        updatedAt: now,
        draft: '',
        conversation: {
          version: 1,
          id: sessionId,
          status: 'draft',
          messages: [],
          updatedAt: now,
        },
      },
      ...record.sessions,
    ],
  };
  return appendLifecycleEvent(next, sessionId, 'session.created', now, eventId);
}

export function branchJoyCodeProjectSession(
  record: JoyCodeProjectSessionContract,
  sessionId: string,
  upToMessageId: string,
  now: string,
  eventId: string,
): JoyCodeProjectSessionContract {
  if (record.sessions.length >= JOY_CODE_SESSION_VALIDATION_MAX_SESSIONS)
    throw new Error('JOY_CODE_SESSION_LIMIT_REACHED');
  if (record.sessions.some((session) => session.id === sessionId))
    throw new Error('JOY_CODE_SESSION_ID_EXISTS');
  const active = record.sessions.find((session) => session.id === record.activeSessionId);
  if (active === undefined) throw new Error('JOY_CODE_SESSION_MISSING');

  const restoredPublic =
    active.publicHistory === undefined
      ? undefined
      : readJoyCodePublicHistory(active.publicHistory, record.projectId, active.id);
  const mergedMessages = displayJoyCodeSessionMessages(restoredPublic, active.conversation);
  const cutIndex = mergedMessages.findIndex((message) => message.id === upToMessageId);
  if (cutIndex < 0) throw new Error('JOY_CODE_MESSAGE_MISSING');

  const boundedSlice = mergedMessages
    .slice(0, cutIndex + 1)
    .map((message) =>
      message.body.length > MAX_DRAFT_CHARS
        ? { ...message, body: message.body.slice(0, MAX_DRAFT_CHARS) }
        : message,
    );
  const branchMessages = [...recoverJoyCodeSessionMessages(boundedSlice)];

  const rawBaseTitle =
    active.title?.replace(/^Branch\s*·\s*/u, '').trim() ||
    mergedMessages
      .find((message) => message.role === 'user')
      ?.body.trim()
      .split(/\r?\n/u)[0]
      ?.trim() ||
    'Session';
  const branchTitle = `Branch · ${rawBaseTitle}`.slice(0, 120).trim();

  const next: JoyCodeProjectSessionContract = {
    ...record,
    activeSessionId: sessionId,
    sessions: [
      {
        id: sessionId,
        title: branchTitle,
        createdAt: now,
        updatedAt: now,
        draft: '',
        conversation: {
          version: 1,
          id: sessionId,
          status: branchMessages.length > 0 ? 'completed' : 'draft',
          messages: branchMessages,
          ...(active.conversation.recentEntityReferences !== undefined
            ? { recentEntityReferences: active.conversation.recentEntityReferences }
            : {}),
          updatedAt: now,
        },
      },
      ...record.sessions,
    ],
  };
  const branched = appendLifecycleEvent(next, sessionId, 'session.created', now, eventId);
  if (!isJoyCodeProjectSessionContract(branched, record.projectId))
    throw new Error('JOY_CODE_SESSION_LIMIT_REACHED');
  return branched;
}

export function activateJoyCodeProjectSession(
  record: JoyCodeProjectSessionContract,
  sessionId: string,
  now: string,
  eventId: string,
): JoyCodeProjectSessionContract {
  const session = record.sessions.find((entry) => entry.id === sessionId);
  if (session === undefined) throw new Error('JOY_CODE_SESSION_MISSING');
  if (session.archivedAt !== undefined) throw new Error('JOY_CODE_SESSION_ARCHIVED');
  if (sessionId === record.activeSessionId) return record;
  return appendLifecycleEvent(
    { ...record, activeSessionId: sessionId },
    sessionId,
    'session.activated',
    now,
    eventId,
  );
}

export function renameJoyCodeProjectSession(
  record: JoyCodeProjectSessionContract,
  sessionId: string,
  title: string,
  now: string,
  eventId: string,
): JoyCodeProjectSessionContract {
  const normalizedTitle = title.trim();
  if (normalizedTitle.length === 0 || normalizedTitle.length > 120)
    throw new Error('JOY_CODE_SESSION_TITLE_INVALID');
  if (!record.sessions.some((session) => session.id === sessionId))
    throw new Error('JOY_CODE_SESSION_MISSING');
  const next = {
    ...record,
    sessions: record.sessions.map((session) =>
      session.id === sessionId ? { ...session, title: normalizedTitle, updatedAt: now } : session,
    ),
  };
  return appendLifecycleEvent(next, sessionId, 'session.renamed', now, eventId);
}

/** Restores a prior desktop session title verbatim, including clearing back to untitled (`undefined`). */
export function restoreJoyCodeProjectSessionTitle(
  record: JoyCodeProjectSessionContract,
  sessionId: string,
  previousTitle: string | undefined,
  now: string,
  eventId: string,
): JoyCodeProjectSessionContract {
  if (previousTitle !== undefined) {
    return renameJoyCodeProjectSession(record, sessionId, previousTitle, now, eventId);
  }
  if (!record.sessions.some((session) => session.id === sessionId))
    throw new Error('JOY_CODE_SESSION_MISSING');
  const next = {
    ...record,
    sessions: record.sessions.map((session) => {
      if (session.id !== sessionId) return session;
      const { title: _cleared, ...rest } = session;
      return { ...rest, updatedAt: now };
    }),
  };
  return appendLifecycleEvent(next, sessionId, 'session.renamed', now, eventId);
}

export function archiveJoyCodeProjectSession(
  record: JoyCodeProjectSessionContract,
  sessionId: string,
  now: string,
  eventId: string,
): JoyCodeProjectSessionContract {
  if (record.sessions.length <= 1) throw new Error('JOY_CODE_SESSION_LAST_SESSION');
  if (!record.sessions.some((session) => session.id === sessionId))
    throw new Error('JOY_CODE_SESSION_MISSING');
  const next = {
    ...record,
    sessions: record.sessions.map((session) =>
      session.id === sessionId ? { ...session, archivedAt: now, updatedAt: now } : session,
    ),
  };
  return appendLifecycleEvent(next, sessionId, 'session.archived', now, eventId);
}

export function restoreJoyCodeProjectSession(
  record: JoyCodeProjectSessionContract,
  sessionId: string,
  now: string,
  eventId: string,
): JoyCodeProjectSessionContract {
  if (!record.sessions.some((session) => session.id === sessionId))
    throw new Error('JOY_CODE_SESSION_MISSING');
  const next = {
    ...record,
    sessions: record.sessions.map((session) => {
      if (session.id !== sessionId) return session;
      const { archivedAt: _archivedAt, ...rest } = session;
      return { ...rest, updatedAt: now };
    }),
  };
  return appendLifecycleEvent(next, sessionId, 'session.restored', now, eventId);
}

export function deleteJoyCodeProjectSession(
  record: JoyCodeProjectSessionContract,
  sessionId: string,
  eventId: string,
  now: string,
): JoyCodeProjectSessionContract {
  if (record.sessions.length <= 1) throw new Error('JOY_CODE_SESSION_LAST_SESSION');
  const remaining = record.sessions.filter((session) => session.id !== sessionId);
  if (remaining.length === record.sessions.length) throw new Error('JOY_CODE_SESSION_MISSING');
  const nextActive =
    sessionId === record.activeSessionId
      ? (remaining.find((session) => session.archivedAt === undefined) ?? remaining[0]!).id
      : record.activeSessionId;
  let next: JoyCodeProjectSessionContract = {
    ...record,
    activeSessionId: nextActive,
    sessions: remaining,
    events: record.events
      .filter((event) => event.sessionId !== sessionId)
      .map((event, index) => ({ ...event, sequence: index + 1 })),
  };
  if (nextActive !== record.activeSessionId)
    next = appendLifecycleEvent(next, nextActive, 'session.activated', now, eventId);
  return next;
}

function appendLifecycleEvent(
  record: JoyCodeProjectSessionContract,
  sessionId: string,
  kind: JoyCodeSessionEventKind,
  now: string,
  eventId: string,
): JoyCodeProjectSessionContract {
  const summaryCode: JoyCodeSessionSummaryCode = 'session-lifecycle';
  return appendJoyCodeSessionEvent(record, record.projectId, {
    schemaVersion: 1,
    id: eventId,
    projectId: record.projectId,
    sessionId,
    sequence: (record.events.at(-1)?.sequence ?? 0) + 1,
    revision: record.revision + 1,
    at: now,
    kind,
    summaryCode,
  });
}

function loadLegacySessionProject(
  storage: JoyCodeHistoryStorage,
  projectId: string,
): JoyCodeProjectSessionContract | undefined {
  try {
    return (
      projectJoyCodeSessionContractFromBrowser(storage, projectId) ??
      recoverJoyCodeV1SessionProject(storage, projectId)?.contract
    );
  } catch {
    return undefined;
  }
}
