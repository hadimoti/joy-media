import { isSafeJoyAgentRunOpaqueId } from './joy-agent/run-events.js';

/** Keep valid IDs stable; map legacy session identifiers into the run protocol's safe domain. */
export function joyCodeRunConversationId(sessionId: string): string {
  const candidate: unknown = sessionId;
  if (isSafeJoyAgentRunOpaqueId(candidate)) return sessionId;
  // Hash UTF-16 code units directly so even legacy strings containing isolated
  // surrogates remain distinct from U+FFFD and from one another.
  const seeds = [0x811c9dc5, 0x9e3779b9, 0x85ebca6b, 0xc2b2ae35];
  const hashes = seeds.map((seed) => seed >>> 0);
  for (let index = 0; index < sessionId.length; index += 1) {
    const unit = sessionId.charCodeAt(index);
    for (let lane = 0; lane < hashes.length; lane += 1) {
      const previous = hashes[lane]!;
      const mixed = Math.imul(previous ^ (unit + lane * 0x9e37), 0x01000193) >>> 0;
      hashes[lane] = mixed ^ (mixed >>> 13);
    }
  }
  return `legacy-session-${hashes.map((hash) => (hash >>> 0).toString(16).padStart(8, '0')).join('')}`;
}
