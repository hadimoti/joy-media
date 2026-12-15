import {
  JOY_CODE_PUBLIC_VERSION,
  JOY_CODE_PUBLIC_MAX_BYTES,
  parseJoyCodePublicMessage,
  parseJoyCodePublicSession,
  type JoyCodePublicMessage,
  type JoyCodePublicPart,
  type JoyCodePublicSession,
} from '@joy-media/joy-agent-engine/parts';
import {
  isJoyCodeProjectSessionContract,
  JOY_CODE_SESSION_VALIDATION_MAX_BYTES,
  recoverJoyCodeSessionMessages,
  type JoyCodeProjectSessionContract,
  type JoyCodeSessionConversationPart,
} from '@joy-media/project-persistence';
import { joyCodeHistoryKey, type JoyCodeHistoryStorage } from './joy-code-history.js';
import { joyCodeConversationKey, joyCodeSessionStoreKey } from './joy-code-conversation.js';
import { projectJoyCodeSessionContractFromBrowser } from './joy-code-session-contract.js';

const version = JOY_CODE_PUBLIC_VERSION;
const encoder = new TextEncoder();

function projectLegacyPart(part: JoyCodeSessionConversationPart): JoyCodePublicPart {
  switch (part.kind) {
    case 'text':
      return { version, kind: 'text', text: part.text };
    case 'edit-receipt':
      return { version, kind: 'legacy-edit-receipt', changes: part.changes };
    case 'image':
    case 'video':
      return {
        version,
        kind: 'legacy-media',
        jobId: part.jobId,
        mediaKind: part.kind,
        label: part.label,
      };
    case 'job':
      return {
        version,
        kind: 'legacy-media',
        jobId: part.jobId,
        mediaKind: part.mediaKind,
        state: part.state,
        startedAt: part.startedAt,
        endedAt: part.endedAt,
      };
  }
}

/** Validate project metadata and recover individual legacy rows into a detached replay base. */
export function projectJoyCodePublicSessionFromV3(
  contract: JoyCodeProjectSessionContract,
  projectId: string,
  sessionId = contract.activeSessionId,
): JoyCodePublicSession | undefined {
  if (
    !Array.isArray(contract.sessions) ||
    !contract.sessions.every((session) => Array.isArray(session?.conversation?.messages))
  )
    return undefined;
  const header = {
    ...contract,
    sessions: contract.sessions.map((session) => ({
      ...session,
      conversation: { ...session.conversation, messages: [] },
    })),
  };
  if (!isJoyCodeProjectSessionContract(header, projectId)) return undefined;
  const source = contract.sessions.find(({ id }) => id === sessionId);
  if (!source) return undefined;
  const base = { version, projectId, sessionId, messages: [] };
  let bytes = encoder.encode(JSON.stringify(base)).byteLength;
  const messages: JoyCodePublicMessage[] = [];
  const rows = [...recoverJoyCodeSessionMessages(source.conversation.messages)].reverse();
  for (const message of rows) {
    const parts = (message.parts ?? []).map(projectLegacyPart);
    if (message.body && !parts.some((part) => part.kind === 'text' && part.text === message.body)) {
      parts.unshift({ version, kind: 'text', text: message.body });
    }
    if (message.failureKey) {
      parts.push({ version, kind: 'legacy-failure', code: 'legacy-failure' });
    }
    const row = JSON.stringify({
      version,
      id: message.id,
      role: message.role,
      createdAt: message.createdAt,
      parts,
    });
    const rowBytes = encoder.encode(row).byteLength + (messages.length ? 1 : 0);
    if (bytes + rowBytes > JOY_CODE_PUBLIC_MAX_BYTES) continue;
    try {
      messages.push(parseJoyCodePublicMessage(row));
    } catch {
      continue;
    }
    bytes += rowBytes;
  }
  return parseJoyCodePublicSession(JSON.stringify({ ...base, messages: messages.reverse() }));
}

function recoverBrowserMessages(value: unknown): unknown {
  if (typeof value !== 'object' || value === null || !('messages' in value)) return value;
  if (!Array.isArray(value.messages)) return value;
  return { ...value, messages: recoverJoyCodeSessionMessages(value.messages) };
}

/** Reuse the browser projection with recovered messages in a read-only view of its input. */
export function projectJoyCodePublicSessionFromBrowser(
  storage: JoyCodeHistoryStorage,
  projectId: string,
): JoyCodePublicSession | undefined {
  const conversationKey = joyCodeConversationKey(projectId);
  const sessionStoreKey = joyCodeSessionStoreKey(projectId);
  const historyKey = joyCodeHistoryKey(projectId);
  const contract = projectJoyCodeSessionContractFromBrowser(
    {
      setItem() {
        throw new Error('Public session migration is read-only');
      },
      getItem(key) {
        const raw = storage.getItem(key);
        if (raw === null || raw.length > JOY_CODE_SESSION_VALIDATION_MAX_BYTES) return null;
        try {
          const value: unknown = JSON.parse(raw);
          if (key === conversationKey) return JSON.stringify(recoverBrowserMessages(value));
          if (key === historyKey && Array.isArray(value)) {
            return JSON.stringify(value.map(recoverBrowserMessages));
          }
          if (
            key === sessionStoreKey &&
            typeof value === 'object' &&
            value !== null &&
            'sessions' in value &&
            Array.isArray(value.sessions)
          ) {
            return JSON.stringify({
              ...value,
              sessions: value.sessions.map((session: unknown) =>
                typeof session === 'object' && session !== null && 'conversation' in session
                  ? { ...session, conversation: recoverBrowserMessages(session.conversation) }
                  : session,
              ),
            });
          }
        } catch {
          return null;
        }
        return raw;
      },
    },
    projectId,
  );
  return contract && projectJoyCodePublicSessionFromV3(contract, projectId);
}
