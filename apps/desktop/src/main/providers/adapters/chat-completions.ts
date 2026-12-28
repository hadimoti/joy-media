/**
 * Chat Completions adapter (PLAN-v4 §6a): OpenRouter, Grok, MiniMax, Gemini, Kimi, an OpenAI key
 * and a custom endpoint all speak this format. It builds the request and reads the model list.
 * It performs no I/O; the broker sends the request.
 */
import { clampOutputTokensForAdapter } from '@joy-media/joy-agent-engine';
import { endpointUrl, getProviderThinkingMode } from '@joy-media/provider-sdk';
import type { CompletionBody } from '../request-body.js';
import { isRecord } from '../request-body.js';
import type { PreparedCall, ModelEntry } from './types.js';
import { JOY_TITLE_HEADER, JOY_TITLE } from './types.js';

export function prepareChatCompletion(input: {
  readonly provider: string;
  readonly baseUrl: string;
  readonly apiKey: string | undefined;
  readonly modelId: string;
  readonly body: CompletionBody;
  readonly stream?: boolean;
  /** Distinguishes capability probes (probe-only thinking suppression) from real agent turns (6A-04). */
  readonly purpose?: 'turn' | 'probe';
  /** Selects the per-adapter output token ceiling (6B.1-03 C01). */
  readonly adapter?: 'chat-completions' | 'local-loopback' | 'strata-local';
  /** Optional model-advertised max output token cap (expands `strata-local` up to 32,768). */
  readonly maxOutputTokenCeiling?: number;
  /** Optional Strata per-effort reasoning budget tokens (`reasoning_budget_tokens`). */
  readonly reasoningBudgetTokens?: number;
  /** The name the completion limit is sent under. Only OpenAI's newer models differ. */
  readonly tokenLimitKey?: 'max_tokens' | 'max_completion_tokens';
  /** The provider state a tool call carries back unchanged, by the call and its message index (see ContinuationState). */
  readonly extraContentFor?: (call: Record<string, unknown>, messageIndex: number) => unknown;
  /** Private reasoning_content preserved across tool-call turns (DeepSeek and Strata, 6A-04 / v1.2.3). */
  readonly reasoningContentFor?: (
    call: Record<string, unknown>,
    messageIndex: number,
  ) => string | undefined;
}): PreparedCall {
  const {
    max_tokens: maxTokens,
    messages,
    reasoning_effort: reasoningEffort,
    reasoning_budget_tokens: bodyReasoningBudgetTokens,
    ...rest
  } = input.body;
  const limitKey = input.tokenLimitKey ?? 'max_tokens';
  const purpose = input.purpose ?? 'turn';
  const rawClampedMaxTokens = clampOutputTokensForAdapter(
    maxTokens,
    input.adapter ?? 'chat-completions',
    input.maxOutputTokenCeiling,
  );
  const clampedMaxTokens =
    input.provider === 'strata' && purpose === 'probe'
      ? Math.min(rawClampedMaxTokens, 16)
      : rawClampedMaxTokens;
  const carry = input.extraContentFor;
  const carryReasoning = input.reasoningContentFor;
  const thinkingMode = getProviderThinkingMode(input.provider, purpose);
  const effectiveBudget = input.reasoningBudgetTokens ?? bodyReasoningBudgetTokens;
  const reasoningWireFields = chatCompletionsReasoningFields(
    input.provider,
    purpose,
    thinkingMode,
    reasoningEffort,
    effectiveBudget,
  );
  const payload = {
    ...rest,
    ...reasoningWireFields,
    messages:
      carry === undefined && carryReasoning === undefined
        ? messages
        : messages.map((message, index) =>
            withContinuationFields(
              message,
              carry === undefined ? undefined : (call) => carry(call, index),
              carryReasoning === undefined ? undefined : (call) => carryReasoning(call, index),
            ),
          ),
    [limitKey]: clampedMaxTokens,
    model: input.modelId,
    stream: input.stream ?? false,
  };
  return {
    method: 'POST',
    url: endpointUrl(input.baseUrl, 'chat/completions'),
    headers: headersFor(input.apiKey, input.stream === true),
    body: JSON.stringify(payload),
  };
}

function chatCompletionsReasoningFields(
  provider: string,
  purpose: 'turn' | 'probe',
  thinkingMode: 'disabled' | undefined,
  reasoningEffort: CompletionBody['reasoning_effort'],
  reasoningBudgetTokens?: number,
): Record<string, unknown> {
  if (provider === 'strata') {
    if (purpose === 'probe' || reasoningEffort === 'off') {
      return { reasoning_effort: 'none' };
    }
    if (reasoningEffort === 'low' || reasoningEffort === 'medium' || reasoningEffort === 'high') {
      return {
        reasoning_effort: reasoningEffort,
        ...(reasoningBudgetTokens === undefined
          ? {}
          : { reasoning_budget_tokens: reasoningBudgetTokens }),
      };
    }
    return {};
  }
  if (purpose === 'probe') {
    return thinkingMode === 'disabled' ? { thinking: { type: 'disabled' } } : {};
  }
  if (provider === 'deepseek') {
    if (reasoningEffort === 'off') return { thinking: { type: 'disabled' } };
    if (reasoningEffort !== undefined) return { thinking: { type: 'enabled' } };
    return thinkingMode === 'disabled' ? { thinking: { type: 'disabled' } } : {};
  }
  if (reasoningEffort === 'low' || reasoningEffort === 'medium' || reasoningEffort === 'high') {
    return { reasoning_effort: reasoningEffort };
  }
  return thinkingMode === 'disabled' ? { thinking: { type: 'disabled' } } : {};
}

/** Adds the provider state kept for each tool call (and DeepSeek/Strata reasoning_content) of an assistant message. */
function withContinuationFields(
  message: Record<string, unknown>,
  extraContentFor: ((call: Record<string, unknown>) => unknown) | undefined,
  reasoningContentFor: ((call: Record<string, unknown>) => string | undefined) | undefined,
): Record<string, unknown> {
  if (message.role !== 'assistant' || !Array.isArray(message.tool_calls)) return message;
  let reasoningContent: string | undefined;
  const toolCalls = message.tool_calls.map((call: unknown) => {
    if (!isRecord(call)) return call;
    if (reasoningContent === undefined && reasoningContentFor !== undefined) {
      reasoningContent = reasoningContentFor(call);
    }
    const extra = extraContentFor?.(call);
    return extra === undefined ? call : { ...call, extra_content: extra };
  });
  return {
    ...message,
    ...(reasoningContent === undefined || typeof message.reasoning_content === 'string'
      ? {}
      : { reasoning_content: reasoningContent }),
    tool_calls: toolCalls,
  };
}

export function prepareChatModels(input: {
  readonly baseUrl: string;
  readonly apiKey: string | undefined;
}): PreparedCall {
  return {
    method: 'GET',
    url: endpointUrl(input.baseUrl, 'models'),
    headers: headersFor(input.apiKey),
    body: undefined,
  };
}

/** Reads `{ data: [{ id }] }` or a bare array, the two shapes these providers return. */
export function parseChatModels(text: string): readonly ModelEntry[] {
  const parsed: unknown = JSON.parse(text);
  const list = isRecord(parsed) && Array.isArray(parsed.data) ? parsed.data : parsed;
  if (!Array.isArray(list)) return [];
  return list.flatMap((item): ModelEntry[] => {
    if (typeof item === 'string') return item.length > 0 ? [{ id: item, name: item }] : [];
    if (!isRecord(item) || typeof item.id !== 'string' || item.id.length === 0) return [];
    const name = typeof item.name === 'string' && item.name.length > 0 ? item.name : item.id;
    return [{ id: item.id, name }];
  });
}

function headersFor(apiKey: string | undefined, stream = false): Readonly<Record<string, string>> {
  return {
    'content-type': 'application/json',
    ...(stream ? { accept: 'text/event-stream' } : {}),
    [JOY_TITLE_HEADER]: JOY_TITLE,
    ...(apiKey === undefined ? {} : { authorization: `Bearer ${apiKey}` }),
  };
}
