/**
 * Anthropic Messages adapter (PLAN-v4 §6a): Claude, through an API key only. The broker speaks the
 * Chat Completions shape to the rest of the app, so this module converts the request out and the
 * reply back. It performs no I/O.
 */
import { clampOutputTokensForAdapter } from '@joy-media/joy-agent-engine';
import { endpointUrl } from '@joy-media/provider-sdk';
import { isRecord, type CompletionBody } from '../request-body.js';
import {
  AdapterRequestError,
  JOY_TITLE,
  JOY_TITLE_HEADER,
  type ModelEntry,
  type PreparedCall,
} from './types.js';

export const ANTHROPIC_VERSION = '2023-06-01';
const INLINE_IMAGE = /^data:(image\/(?:jpeg|png|gif|webp));base64,([A-Za-z0-9+/]+={0,2})$/;

type Block = Record<string, unknown> & { readonly type: string };
interface AnthropicMessage {
  readonly role: 'user' | 'assistant';
  readonly content: Block[];
}

export function prepareAnthropicMessages(input: {
  readonly baseUrl: string;
  readonly apiKey: string;
  readonly modelId: string;
  readonly body: CompletionBody;
  readonly stream?: boolean;
  readonly purpose?: 'turn' | 'probe';
  /** The content of the turn a tool use came in, by the call and its message index (see ContinuationState). */
  readonly turnFor?: (call: Record<string, unknown>, messageIndex: number) => unknown;
}): PreparedCall {
  const { system, messages } = toAnthropicMessages(input.body.messages, input.turnFor);
  const tools = (input.body.tools ?? []).map(toAnthropicTool);
  const maxTokens = clampOutputTokensForAdapter(input.body.max_tokens, 'anthropic-messages');
  const effort = input.purpose === 'probe' ? undefined : input.body.reasoning_effort;
  const thinkingFields = anthropicReasoningFields(effort, maxTokens);
  const thinkingEnabled =
    isRecord(thinkingFields.thinking) && thinkingFields.thinking.type === 'enabled';
  const payload: Record<string, unknown> = {
    model: input.modelId,
    max_tokens: maxTokens,
    messages,
    ...(system === undefined ? {} : { system }),
    ...(input.body.temperature === undefined || thinkingEnabled
      ? {}
      : { temperature: Math.min(input.body.temperature, 1) }),
    ...thinkingFields,
    ...(tools.length === 0 ? {} : { tools, tool_choice: toToolChoice(input.body.tool_choice) }),
    ...(input.stream === true ? { stream: true } : {}),
  };
  return {
    method: 'POST',
    url: endpointUrl(input.baseUrl, 'messages'),
    headers: headersFor(input.apiKey, input.stream === true),
    body: JSON.stringify(payload),
  };
}

function anthropicReasoningFields(
  effort: CompletionBody['reasoning_effort'],
  maxTokens: number,
): Record<string, unknown> {
  if (effort === undefined) return {};
  if (effort === 'off') return { thinking: { type: 'disabled' } };
  const targetBudget = effort === 'low' ? 1024 : effort === 'medium' ? 2048 : 4096;
  const maxBudget = maxTokens - 256;
  return {
    ...(maxBudget >= 1024
      ? { thinking: { type: 'enabled', budget_tokens: Math.min(targetBudget, maxBudget) } }
      : {}),
    output_config: { effort },
  };
}

export function prepareAnthropicModels(input: {
  readonly baseUrl: string;
  readonly apiKey: string;
}): PreparedCall {
  return {
    method: 'GET',
    // Anthropic pages its model list, 20 entries by default. 1000 is the largest page it returns.
    url: `${endpointUrl(input.baseUrl, 'models')}?limit=1000`,
    headers: headersFor(input.apiKey),
    body: undefined,
  };
}

export function parseAnthropicModels(text: string): readonly ModelEntry[] {
  const parsed: unknown = JSON.parse(text);
  const list = isRecord(parsed) && Array.isArray(parsed.data) ? parsed.data : [];
  return list.flatMap((item): ModelEntry[] => {
    if (!isRecord(item) || typeof item.id !== 'string' || item.id.length === 0) return [];
    const name =
      typeof item.display_name === 'string' && item.display_name.length > 0
        ? item.display_name
        : item.id;
    return [{ id: item.id, name }];
  });
}

/**
 * Converts an Anthropic reply into a Chat Completions reply, so the engine reads one shape
 * whatever the provider. Throws when the reply has no content list.
 */
export function anthropicReplyToChatCompletion(text: string, modelId: string): string {
  const parsed: unknown = JSON.parse(text);
  if (!isRecord(parsed) || !Array.isArray(parsed.content)) {
    throw new Error('The provider reply did not contain a content list.');
  }
  const textParts: string[] = [];
  const toolCalls: Record<string, unknown>[] = [];
  for (const block of parsed.content) {
    if (!isRecord(block)) continue;
    if (block.type === 'text' && typeof block.text === 'string') textParts.push(block.text);
    if (
      block.type === 'tool_use' &&
      typeof block.id === 'string' &&
      typeof block.name === 'string'
    ) {
      toolCalls.push({
        id: block.id,
        type: 'function',
        function: { name: block.name, arguments: JSON.stringify(block.input ?? {}) },
      });
    }
  }
  const message = {
    role: 'assistant',
    content: textParts.length > 0 ? textParts.join('') : toolCalls.length > 0 ? null : '',
    ...(toolCalls.length === 0 ? {} : { tool_calls: toolCalls }),
  };
  const usage = isRecord(parsed.usage) ? usageOf(parsed.usage) : undefined;
  return JSON.stringify({
    id: typeof parsed.id === 'string' ? parsed.id : 'anthropic',
    object: 'chat.completion',
    model: modelId,
    choices: [{ index: 0, message, finish_reason: finishReason(parsed.stop_reason) }],
    ...(usage === undefined ? {} : { usage }),
  });
}

function headersFor(apiKey: string, stream = false): Readonly<Record<string, string>> {
  return {
    'content-type': 'application/json',
    ...(stream ? { accept: 'text/event-stream' } : {}),
    'x-api-key': apiKey,
    'anthropic-version': ANTHROPIC_VERSION,
    [JOY_TITLE_HEADER]: JOY_TITLE,
  };
}

function toAnthropicMessages(
  messages: readonly Record<string, unknown>[],
  turnFor?: (call: Record<string, unknown>, messageIndex: number) => unknown,
): {
  readonly system?: string;
  readonly messages: AnthropicMessage[];
} {
  const systemParts: string[] = [];
  const out: AnthropicMessage[] = [];
  for (const [index, message] of messages.entries()) {
    const { role } = message;
    if (role === 'system' || role === 'developer') {
      systemParts.push(textOf(message.content));
    } else if (role === 'user') {
      append(out, 'user', userBlocks(message.content));
    } else if (role === 'assistant') {
      append(out, 'assistant', assistantBlocks(message, index, turnFor));
    } else if (role === 'tool') {
      append(out, 'user', [
        {
          type: 'tool_result',
          tool_use_id: requireString(message.tool_call_id, 'tool_call_id'),
          content: textOf(message.content),
        },
      ]);
    } else {
      throw new AdapterRequestError(`Unsupported message role "${String(role)}".`);
    }
  }
  const system = systemParts.filter((part) => part.length > 0).join('\n\n');
  return system.length === 0 ? { messages: out } : { system, messages: out };
}

/** Anthropic wants alternating turns, so consecutive blocks for one role share a message. */
function append(out: AnthropicMessage[], role: 'user' | 'assistant', blocks: Block[]): void {
  if (blocks.length === 0) return;
  const last = out[out.length - 1];
  if (last !== undefined && last.role === role) {
    last.content.push(...blocks);
    return;
  }
  out.push({ role, content: blocks });
}

function userBlocks(content: unknown): Block[] {
  if (typeof content === 'string') return textBlocks(content);
  if (!Array.isArray(content)) throw new AdapterRequestError('User content must be text or parts.');
  return content.flatMap((part): Block[] => {
    if (isRecord(part) && part.type === 'text' && typeof part.text === 'string') {
      return textBlocks(part.text);
    }
    if (isRecord(part) && part.type === 'image_url' && isRecord(part.image_url)) {
      return [imageBlock(part.image_url.url)];
    }
    throw new AdapterRequestError('This content type cannot be sent to this provider.');
  });
}

function assistantBlocks(
  message: Record<string, unknown>,
  messageIndex: number,
  turnFor?: (call: Record<string, unknown>, messageIndex: number) => unknown,
): Block[] {
  const text = textBlocks(textOf(message.content));
  if (!Array.isArray(message.tool_calls)) return text;
  const toolUses: Block[] = [];
  for (const call of message.tool_calls) {
    if (!isRecord(call) || !isRecord(call.function)) {
      throw new AdapterRequestError('A tool call is malformed.');
    }
    toolUses.push({
      type: 'tool_use',
      id: requireString(call.id, 'tool call id'),
      name: requireString(call.function.name, 'tool name'),
      input: parseArguments(call.function.arguments),
    });
  }
  return keptTurn(message.tool_calls, toolUses, messageIndex, turnFor) ?? [...text, ...toolUses];
}

/**
 * The content of the turn these tool calls came in, exactly as the provider sent it, when the broker kept it. It is
 * used only when the turn is these calls: the same tool uses, with the same ids, names and inputs, in the same order.
 * Otherwise the turn is rebuilt from the message.
 */
function keptTurn(
  calls: readonly unknown[],
  toolUses: readonly Block[],
  messageIndex: number,
  turnFor?: (call: Record<string, unknown>, messageIndex: number) => unknown,
): Block[] | undefined {
  const first = calls[0];
  if (turnFor === undefined || !isRecord(first)) return undefined;
  const kept: unknown = turnFor(first, messageIndex);
  if (!Array.isArray(kept)) return undefined;
  const blocks: unknown[] = kept;
  if (!blocks.every((block) => isRecord(block) && typeof block.type === 'string')) return undefined;
  const keptUses = blocks.filter(
    (block): block is Block => isRecord(block) && block.type === 'tool_use',
  );
  const same =
    keptUses.length === toolUses.length &&
    toolUses.every((use, index) => {
      const match = keptUses[index];
      return (
        match !== undefined &&
        match.id === use.id &&
        match.name === use.name &&
        JSON.stringify(match.input ?? {}) === JSON.stringify(use.input)
      );
    });
  // A copy: blocks added to the message later must never change what was kept.
  return same ? [...(blocks as Block[])] : undefined;
}

function textBlocks(text: string): Block[] {
  return text.length === 0 ? [] : [{ type: 'text', text }];
}

function imageBlock(url: unknown): Block {
  const match = typeof url === 'string' ? INLINE_IMAGE.exec(url) : null;
  if (match === null) {
    throw new AdapterRequestError('Only inline images can be sent to this provider.');
  }
  return {
    type: 'image',
    source: { type: 'base64', media_type: match[1], data: match[2] },
  };
}

function parseArguments(value: unknown): Record<string, unknown> {
  if (typeof value !== 'string') return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    throw new AdapterRequestError('A tool call has arguments that are not JSON.');
  }
  return isRecord(parsed) ? parsed : {};
}

function textOf(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((part) => (isRecord(part) && typeof part.text === 'string' ? part.text : ''))
    .join('');
}

function toAnthropicTool(tool: Record<string, unknown>): Record<string, unknown> {
  if (tool.type !== 'function' || !isRecord(tool.function)) {
    throw new AdapterRequestError('Only function tools can be sent to this provider.');
  }
  const fn = tool.function;
  const name = requireString(fn.name, 'tool name');
  return {
    name,
    ...(typeof fn.description === 'string' ? { description: fn.description } : {}),
    input_schema: isRecord(fn.parameters) ? fn.parameters : { type: 'object', properties: {} },
  };
}

function toToolChoice(choice: CompletionBody['tool_choice']): Record<string, unknown> {
  if (choice === undefined || choice === 'auto') return { type: 'auto' };
  if (choice === 'required') return { type: 'any' };
  if (choice === 'none') return { type: 'none' };
  if (isRecord(choice) && choice.type === 'function' && isRecord(choice.function)) {
    return { type: 'tool', name: requireString(choice.function.name, 'tool name') };
  }
  throw new AdapterRequestError('This tool_choice cannot be sent to this provider.');
}

function requireString(value: unknown, label: string): string {
  if (typeof value !== 'string' || value.length === 0) {
    throw new AdapterRequestError(`The ${label} is missing.`);
  }
  return value;
}

function finishReason(stop: unknown): string {
  if (stop === 'refusal') return 'content_filter';
  if (stop === 'tool_use') return 'tool_calls';
  if (stop === 'max_tokens') return 'length';
  return 'stop';
}

function safeTokenCount(value: unknown): number | undefined {
  return typeof value === 'number' &&
    Number.isSafeInteger(value) &&
    value >= 0 &&
    value <= 1_000_000_000
    ? value
    : undefined;
}

function usageOf(usage: Record<string, unknown>): Record<string, number> | undefined {
  const input = safeTokenCount(usage.input_tokens);
  const output = safeTokenCount(usage.output_tokens);
  if (input === undefined || output === undefined) return undefined;
  const total = input + output;
  if (total > 1_000_000_000) return undefined;
  return { prompt_tokens: input, completion_tokens: output, total_tokens: total };
}
