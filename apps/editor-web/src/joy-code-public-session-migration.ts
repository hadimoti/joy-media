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
  JOY_CODE_SESSION_VALIDATION_MAX_SESSIONS,
  recoverJoyCodeSessionMessages,
  type JoyCodeProjectSessionContract,
  type JoyCodeSessionConversationPart,
} from '@joy-media/project-persistence';
import { joyCodeHistoryKey, type JoyCodeHistoryStorage } from './joy-code-history.js';
import {
  joyCodeConversationKey,
  joyCodeSessionStoreKey,
  parseJoyCodeConversation,
} from './joy-code-conversation.js';
import { projectJoyCodeSessionContractFromBrowser } from './joy-code-session-contract.js';

const version = JOY_CODE_PUBLIC_VERSION;
const MAX_PUBLIC_TEXT_PART_BYTES = 24_000;
const encoder = new TextEncoder();

function splitPublicTextParts(text: string): JoyCodePublicPart[] {
  if (text.length <= 8_000 || encoder.encode(text).byteLength <= MAX_PUBLIC_TEXT_PART_BYTES) {
    return [{ version, kind: 'text', text }];
  }
  const chunks: JoyCodePublicPart[] = [];
  let chunk = '';
  let chunkBytes = 0;
  for (const ch of text) {
    const cp = ch.codePointAt(0)!;
    const charBytes = cp <= 0x7f ? 1 : cp <= 0x7ff ? 2 : cp <= 0xffff ? 3 : 4;
    if (chunkBytes + charBytes > MAX_PUBLIC_TEXT_PART_BYTES) {
      chunks.push({ version, kind: 'text', text: chunk });
      chunk = ch;
      chunkBytes = charBytes;
    } else {
      chunk += ch;
      chunkBytes += charBytes;
    }
  }
  if (chunk.length > 0) {
    chunks.push({ version, kind: 'text', text: chunk });
  }
  return chunks;
}

function projectLegacyParts(part: JoyCodeSessionConversationPart): readonly JoyCodePublicPart[] {
  switch (part.kind) {
    case 'text':
      return splitPublicTextParts(part.text);
    case 'edit-receipt':
      return [{ version, kind: 'legacy-edit-receipt', changes: part.changes }];
    case 'image':
    case 'video':
      return [
        {
          version,
          kind: 'legacy-media',
          jobId: part.jobId,
          mediaKind: part.kind,
          label: part.label,
        },
      ];
    case 'job':
      return [
        {
          version,
          kind: 'legacy-media',
          jobId: part.jobId,
          mediaKind: part.mediaKind,
          state: part.state,
          startedAt: part.startedAt,
          endedAt: part.endedAt,
        },
      ];
    case 'acp-activity':
      return splitPublicTextParts(
        part.reasoning ??
          (part.toolCount > 0 ? `Ran ${part.toolCount} tool actions.` : 'Completed tool turn.'),
      );
  }
}

export interface JoyCodePublicMigrationReport {
  readonly session: JoyCodePublicSession;
  /** Invalid, duplicate or excess source rows removed by legacy recovery. */
  readonly omittedLegacyRows: number;
  readonly omittedInvalidPublicRows: number;
  readonly omittedForByteLimit: number;
}

/** Read-only projection with explicit counts for all omitted target-session rows. */
export function inspectJoyCodePublicSessionFromV3(
  contract: JoyCodeProjectSessionContract,
  projectId: string,
  sessionId = contract.activeSessionId,
): JoyCodePublicMigrationReport | undefined {
  if (!Array.isArray(contract.sessions)) return undefined;
  const matches = contract.sessions.filter((session) => session?.id === sessionId);
  if (matches.length !== 1) return undefined;
  const source = matches[0]!;
  if (!Array.isArray(source.conversation?.messages)) return undefined;
  // Validate target metadata independently: a broken sibling cannot erase this
  // session. Events are not migrated and cannot confer executable authority.
  const header = {
    ...contract,
    activeSessionId: sessionId,
    sessions: [{ ...source, conversation: { ...source.conversation, messages: [] } }],
    events: [],
  };
  if (!isJoyCodeProjectSessionContract(header, projectId)) return undefined;
  const base = { version, projectId, sessionId, messages: [] };
  let bytes = encoder.encode(JSON.stringify(base)).byteLength;
  const messages: JoyCodePublicMessage[] = [];
  const recovered = recoverJoyCodeSessionMessages(source.conversation.messages);
  const omittedLegacyRows = source.conversation.messages.length - recovered.length;
  let omittedInvalidPublicRows = 0;
  let omittedForByteLimit = 0;
  const rows = [...recovered].reverse();
  for (const message of rows) {
    const projectedParts = (message.parts ?? []).flatMap(projectLegacyParts);
    const firstLegacyPart = message.parts?.[0];
    const leadingLegacyText =
      firstLegacyPart?.kind === 'text'
        ? firstLegacyPart.text
        : firstLegacyPart?.kind === 'acp-activity'
          ? (firstLegacyPart.reasoning ??
            (firstLegacyPart.toolCount > 0
              ? `Ran ${firstLegacyPart.toolCount} tool actions.`
              : 'Completed tool turn.'))
          : undefined;
    // Only the leading part mirrors the old body. A later matching part can
    // be a distinct utterance and must not suppress the original body.
    const parts: JoyCodePublicPart[] =
      message.body && leadingLegacyText !== message.body
        ? [...splitPublicTextParts(message.body), ...projectedParts]
        : [...projectedParts];
    if (message.failureKey) parts.push({ version, kind: 'legacy-failure', code: 'legacy-failure' });
    const row = JSON.stringify({
      version,
      id: message.id,
      role: message.role,
      createdAt: message.createdAt,
      parts,
    });
    const rowBytes = encoder.encode(row).byteLength + (messages.length ? 1 : 0);
    if (bytes + rowBytes > JOY_CODE_PUBLIC_MAX_BYTES) {
      omittedForByteLimit++;
      continue;
    }
    try {
      messages.push(parseJoyCodePublicMessage(row));
    } catch {
      omittedInvalidPublicRows++;
      continue;
    }
    bytes += rowBytes;
  }
  return {
    session: parseJoyCodePublicSession(JSON.stringify({ ...base, messages: messages.reverse() })),
    omittedLegacyRows,
    omittedInvalidPublicRows,
    omittedForByteLimit,
  };
}

/** Compatibility read-only view. Use inspectJoyCodePublicSessionFromV3 for omission diagnostics. */
export function projectJoyCodePublicSessionFromV3(
  contract: JoyCodeProjectSessionContract,
  projectId: string,
  sessionId = contract.activeSessionId,
): JoyCodePublicSession | undefined {
  return inspectJoyCodePublicSessionFromV3(contract, projectId, sessionId)?.session;
}

function recoverBrowserMessages(value: unknown): unknown {
  if (typeof value !== 'object' || value === null || !('messages' in value)) return value;
  if (!Array.isArray(value.messages)) return value;
  return { ...value, messages: recoverJoyCodeSessionMessages(value.messages) };
}

/** Reuse the browser projection with recovered messages in a read-only view of its input. */
function projectLegacyBrowser(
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

/** Inspect the standalone V1 source or the stored V2 target without writes. */
export function inspectJoyCodePublicSessionFromBrowser(
  storage: JoyCodeHistoryStorage,
  projectId: string,
): (JoyCodePublicMigrationReport & { readonly ignoredSiblingSessions: number }) | undefined {
  let raw: string | null;
  try {
    raw = storage.getItem(joyCodeSessionStoreKey(projectId));
  } catch {
    return undefined;
  }
  if (raw === null) {
    const recovered = recoverJoyCodeV1SessionProject(storage, projectId);
    if (recovered === undefined) return;
    const report = inspectJoyCodePublicSessionFromV3(recovered.contract, projectId);
    return (
      report && {
        ...report,
        omittedLegacyRows: report.omittedLegacyRows + recovered.omittedLegacyRows,
        ignoredSiblingSessions: recovered.contract.sessions.length - 1,
      }
    );
  }
  if (
    raw.length > JOY_CODE_SESSION_VALIDATION_MAX_BYTES ||
    encoder.encode(raw).byteLength > JOY_CODE_SESSION_VALIDATION_MAX_BYTES
  )
    return undefined;
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  if (
    record.version !== 2 ||
    record.projectId !== projectId ||
    typeof record.activeSessionId !== 'string' ||
    !Array.isArray(record.sessions) ||
    record.sessions.length < 1 ||
    record.sessions.length > JOY_CODE_SESSION_VALIDATION_MAX_SESSIONS
  )
    return undefined;
  const ids = new Set<string>();
  let target: Record<string, unknown> | undefined;
  for (const candidate of record.sessions) {
    if (typeof candidate !== 'object' || candidate === null || Array.isArray(candidate)) continue;
    const session = candidate as Record<string, unknown>;
    if (typeof session.id !== 'string') continue;
    if (ids.has(session.id)) return undefined;
    ids.add(session.id);
    if (session.id === record.activeSessionId) target = session;
  }
  if (
    !target ||
    typeof target.conversation !== 'object' ||
    target.conversation === null ||
    Array.isArray(target.conversation)
  )
    return undefined;
  const conversation = target.conversation as Record<string, unknown>;
  const scopedConversation = {
    ...conversation,
    ...(Array.isArray(conversation.recentEntityReferences)
      ? {
          recentEntityReferences: conversation.recentEntityReferences.filter(
            (ref) =>
              typeof ref === 'object' &&
              ref !== null &&
              'projectId' in ref &&
              ref.projectId === projectId,
          ),
        }
      : {}),
  };
  const session = {
    id: target.id,
    createdAt: target.createdAt,
    updatedAt: target.updatedAt,
    ...(target.legacyThreadId === undefined ? {} : { legacyThreadId: target.legacyThreadId }),
    conversation: scopedConversation,
  };
  const contract = {
    schemaVersion: 3,
    projectId,
    revision: 0,
    activeSessionId: record.activeSessionId,
    sessions: [session],
    events: [],
  } as unknown as JoyCodeProjectSessionContract;
  const report = inspectJoyCodePublicSessionFromV3(contract, projectId);
  return report && { ...report, ignoredSiblingSessions: record.sessions.length - 1 };
}

/** Recover valid rows from an older standalone conversation without changing its source. */
export function recoverJoyCodeV1SessionProject(
  storage: JoyCodeHistoryStorage,
  projectId: string,
):
  | { readonly contract: JoyCodeProjectSessionContract; readonly omittedLegacyRows: number }
  | undefined {
  try {
    const raw = storage.getItem(joyCodeConversationKey(projectId));
    if (
      raw === null ||
      raw.length > JOY_CODE_SESSION_VALIDATION_MAX_BYTES ||
      encoder.encode(raw).byteLength > JOY_CODE_SESSION_VALIDATION_MAX_BYTES
    )
      return;
    const value: unknown = JSON.parse(raw);
    if (
      !value ||
      typeof value !== 'object' ||
      !('messages' in value) ||
      !Array.isArray(value.messages)
    )
      return;
    const recovered = recoverJoyCodeSessionMessages(value.messages);
    const conversation = parseJoyCodeConversation(
      JSON.stringify({ ...value, messages: recovered }),
    );
    if (conversation === undefined) return;
    const contract = projectJoyCodeSessionContractFromBrowser(storage, projectId, conversation);
    return contract && { contract, omittedLegacyRows: value.messages.length - recovered.length };
  } catch {
    // Unreadable legacy bytes remain in their original key.
    return undefined;
  }
}

/** Compatibility read-only view. The inspection API exposes V1 and V2 omission counts. */
export function projectJoyCodePublicSessionFromBrowser(
  storage: JoyCodeHistoryStorage,
  projectId: string,
): JoyCodePublicSession | undefined {
  let raw: string | null;
  try {
    raw = storage.getItem(joyCodeSessionStoreKey(projectId));
  } catch {
    return undefined;
  }
  if (raw === null) return projectLegacyBrowser(storage, projectId);
  // Refuse ambiguous or invalid V2 targets before consulting the legacy view.
  const inspected = inspectJoyCodePublicSessionFromBrowser(storage, projectId);
  if (!inspected) return undefined;
  // Preserve the established V1 overlay when the full legacy projection can
  // validate it; otherwise recover the independently validated V2 target.
  return projectLegacyBrowser(storage, projectId) ?? inspected.session;
}
