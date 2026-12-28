import { isRecord } from '@joy-media/provider-oauth';
import {
  STRATA_MAX_REASONING_BUDGET_TOKENS,
  STRATA_MIN_REASONING_BUDGET_TOKENS,
  parseAgentReasoningEffort,
  type AgentReasoningEffort,
} from '@joy-media/provider-sdk';

export { isRecord } from '@joy-media/provider-oauth';

/**
 * The only fields a caller may send to a provider (PLAN-v4 §6b). Everything else is dropped, so a
 * renderer or a Worker cannot choose a model, a stream mode, a URL or a header by adding a field.
 */

export const MAX_MESSAGES = 512;
export const MAX_TOOLS = 128;
const MAX_MAX_TOKENS = 32_768;

export interface CompletionBody {
  readonly messages: readonly Record<string, unknown>[];
  readonly tools?: readonly Record<string, unknown>[];
  readonly tool_choice?: string | Record<string, unknown>;
  readonly temperature?: number;
  readonly max_tokens?: number;
  readonly reasoning_effort?: AgentReasoningEffort;
  readonly reasoning_budget_tokens?: number;
}

export type CompletionBodyResult =
  | { readonly ok: true; readonly body: CompletionBody }
  | { readonly ok: false; readonly message: string };

export function parseCompletionBody(value: unknown): CompletionBodyResult {
  if (!isRecord(value)) return invalid('The request body must be an object.');
  const {
    messages,
    tools,
    tool_choice: toolChoice,
    temperature,
    max_tokens: maxTokens,
    reasoning_effort: rawReasoningEffort,
    reasoning_budget_tokens: rawReasoningBudgetTokens,
  } = value;

  if (!Array.isArray(messages) || messages.length === 0 || messages.length > MAX_MESSAGES) {
    return invalid(`messages must be a list of 1 to ${MAX_MESSAGES} entries.`);
  }
  if (!messages.every((message) => isRecord(message) && typeof message.role === 'string')) {
    return invalid('Each message must be an object with a role.');
  }

  if (tools !== undefined) {
    if (!Array.isArray(tools) || tools.length > MAX_TOOLS || !tools.every(isRecord)) {
      return invalid(`tools must be a list of at most ${MAX_TOOLS} objects.`);
    }
  }
  if (toolChoice !== undefined && typeof toolChoice !== 'string' && !isRecord(toolChoice)) {
    return invalid('tool_choice must be a string or an object.');
  }
  if (
    temperature !== undefined &&
    (typeof temperature !== 'number' ||
      !Number.isFinite(temperature) ||
      temperature < 0 ||
      temperature > 2)
  ) {
    return invalid('temperature must be a number from 0 to 2.');
  }
  if (
    maxTokens !== undefined &&
    (!Number.isInteger(maxTokens) ||
      (maxTokens as number) < 1 ||
      (maxTokens as number) > MAX_MAX_TOKENS)
  ) {
    return invalid(`max_tokens must be an integer from 1 to ${MAX_MAX_TOKENS}.`);
  }
  let reasoningEffort: AgentReasoningEffort | undefined;
  if (rawReasoningEffort !== undefined) {
    reasoningEffort = parseAgentReasoningEffort(rawReasoningEffort);
    if (reasoningEffort === undefined) {
      return invalid('reasoning_effort must be one of off, low, medium or high.');
    }
  }
  let reasoningBudgetTokens: number | undefined;
  if (rawReasoningBudgetTokens !== undefined) {
    if (
      typeof rawReasoningBudgetTokens !== 'number' ||
      !Number.isInteger(rawReasoningBudgetTokens) ||
      rawReasoningBudgetTokens < STRATA_MIN_REASONING_BUDGET_TOKENS ||
      rawReasoningBudgetTokens > STRATA_MAX_REASONING_BUDGET_TOKENS
    ) {
      return invalid(
        `reasoning_budget_tokens must be an integer from ${STRATA_MIN_REASONING_BUDGET_TOKENS} to ${STRATA_MAX_REASONING_BUDGET_TOKENS}.`,
      );
    }
    reasoningBudgetTokens = rawReasoningBudgetTokens;
  }

  return {
    ok: true,
    body: {
      messages: messages as Record<string, unknown>[],
      ...(tools === undefined ? {} : { tools: tools as Record<string, unknown>[] }),
      ...(toolChoice === undefined
        ? {}
        : { tool_choice: toolChoice as string | Record<string, unknown> }),
      ...(temperature === undefined ? {} : { temperature }),
      ...(maxTokens === undefined ? {} : { max_tokens: maxTokens as number }),
      ...(reasoningEffort === undefined ? {} : { reasoning_effort: reasoningEffort }),
      ...(reasoningBudgetTokens === undefined
        ? {}
        : { reasoning_budget_tokens: reasoningBudgetTokens }),
    },
  };
}

function invalid(message: string): CompletionBodyResult {
  return { ok: false, message };
}
