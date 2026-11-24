import { sha256Hex } from '@joy-media/workflow-engine';
import { isSafeJoyAgentRunOpaqueId } from './joy-agent/run-events.js';

const LEGACY_ID_PREFIX = 'legacy-session-';

/** Keep ordinary IDs stable and use a distinct namespace for normalized legacy IDs. */
export function joyCodeRunConversationId(sessionId: string): string {
  const candidate: unknown = sessionId;
  if (isSafeJoyAgentRunOpaqueId(candidate) && !sessionId.startsWith(LEGACY_ID_PREFIX))
    return sessionId;
  // JSON encodes isolated surrogates losslessly before the UTF-8 hash.
  return `${LEGACY_ID_PREFIX}${sha256Hex(JSON.stringify(sessionId))}`;
}
