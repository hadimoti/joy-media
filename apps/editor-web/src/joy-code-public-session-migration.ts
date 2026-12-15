import {
  JOY_CODE_PUBLIC_VERSION,
  parseJoyCodePublicSession,
  type JoyCodePublicPart,
  type JoyCodePublicSession,
} from '@joy-media/joy-agent-engine/parts';
import {
  isJoyCodeProjectSessionContract,
  type JoyCodeProjectSessionContract,
  type JoyCodeSessionConversationPart,
} from '@joy-media/project-persistence';
import type { JoyCodeHistoryStorage } from './joy-code-history.js';
import { projectJoyCodeSessionContractFromBrowser } from './joy-code-session-contract.js';

const version = JOY_CODE_PUBLIC_VERSION;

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

/** Project one validated v3 conversation into a detached replay base. */
export function projectJoyCodePublicSessionFromV3(
  contract: JoyCodeProjectSessionContract,
  projectId: string,
  sessionId = contract.activeSessionId,
): JoyCodePublicSession | undefined {
  if (!isJoyCodeProjectSessionContract(contract, projectId)) return undefined;
  const source = contract.sessions.find(({ id }) => id === sessionId);
  if (!source) return undefined;
  const messages = source.conversation.messages.map((message) => {
    const parts: JoyCodePublicPart[] = message.body
      ? [{ version, kind: 'text', text: message.body }]
      : [];
    parts.push(...(message.parts ?? []).map(projectLegacyPart));
    if (message.failureKey) {
      parts.push({ version, kind: 'legacy-failure', code: 'legacy-failure' });
    }
    return { version, id: message.id, role: message.role, createdAt: message.createdAt, parts };
  });
  try {
    return parseJoyCodePublicSession(JSON.stringify({ version, projectId, sessionId, messages }));
  } catch {
    return undefined;
  }
}

/** Reuse the read-only browser v1/v2 projection before detaching its public view. */
export function projectJoyCodePublicSessionFromBrowser(
  storage: JoyCodeHistoryStorage,
  projectId: string,
): JoyCodePublicSession | undefined {
  const contract = projectJoyCodeSessionContractFromBrowser(storage, projectId);
  return contract && projectJoyCodePublicSessionFromV3(contract, projectId);
}
