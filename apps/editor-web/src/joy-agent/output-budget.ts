import {
  DEFAULT_JOY_AGENT_POLICY,
  clampOutputTokensForAdapter,
  type JoyAgentAdapterKind,
} from '@joy-media/joy-agent-engine';
import { isLoopbackOrLocalHost } from './transfer-controls.js';

/**
 * Unified output-token budget for Joy Code agent calls (6B.1-03).
 *
 * Uses the unified engine ceiling (`DEFAULT_JOY_AGENT_POLICY.maxOutputTokensPerResponse` = 16,384)
 * and clamps per adapter via `clampOutputTokensForAdapter` instead of applying stale 2,048 caps.
 */
export const DEFAULT_AGENT_OUTPUT_TOKENS = DEFAULT_JOY_AGENT_POLICY.maxOutputTokensPerResponse;
export const MINIMAX_AGENT_OUTPUT_TOKENS = DEFAULT_JOY_AGENT_POLICY.maxOutputTokensPerResponse;

/** Infers the engine adapter kind from a provider connection when not explicitly declared. */
export function inferJoyAgentAdapterKind(connection: {
  readonly baseUrl: string;
  readonly providerId?: string | undefined;
  readonly adapter?: JoyAgentAdapterKind | undefined;
}): JoyAgentAdapterKind {
  if (connection.adapter !== undefined) return connection.adapter;
  if (connection.providerId === 'strata') return 'strata-local';
  let parsed: URL;
  try {
    parsed = new URL(connection.baseUrl);
  } catch {
    return 'chat-completions';
  }
  const host = parsed.hostname.toLowerCase();
  const pathname = parsed.pathname.toLowerCase();
  if (isLoopbackOrLocalHost(parsed.host)) return 'local-loopback';
  if (
    host === 'api.anthropic.com' ||
    host.endsWith('.anthropic.com') ||
    pathname.includes('/anthropic')
  ) {
    return 'anthropic-messages';
  }
  if (pathname.endsWith('/responses') || pathname.includes('/responses/')) {
    return 'chatgpt-responses';
  }
  return 'chat-completions';
}

export function outputTokenBudget(connection: {
  readonly baseUrl: string;
  readonly providerId?: string | undefined;
  readonly adapter?: JoyAgentAdapterKind | undefined;
  readonly requestedMaxOutputTokens?: number | undefined;
  readonly modelMaxOutputTokens?: number | undefined;
}): number {
  return clampOutputTokensForAdapter(
    connection.requestedMaxOutputTokens,
    inferJoyAgentAdapterKind(connection),
    connection.modelMaxOutputTokens,
  );
}
