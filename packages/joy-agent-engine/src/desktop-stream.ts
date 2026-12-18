import {
  ChatCompletionStreamAdapter,
  type ChatCompletionPrivateContinuation,
} from './chat-completion-stream-adapter.js';
import { ProviderSseDecoder } from './provider-sse.js';
import { PrivateToolAssembly } from './private-tool-assembly.js';
import {
  parseJoyCodeStreamEvent,
  type JoyCodeStreamEvent,
  type JoyCodeStreamIdentity,
} from './joy-code-stream-contract.js';

export * from './joy-code-stream-contract.js';
export type { ChatCompletionPrivateContinuation } from './chat-completion-stream-adapter.js';

const MAX_PUBLISHED_EVENTS = 1024;
const MAX_PUBLIC_TEXT_BYTES = 64 * 1024;
const MAX_PRIVATE_BLOCK_BYTES = 512 * 1024;

export interface StreamTextScreener {
  push(text: string): string;
  flush(): string;
}

export interface DesktopChatStreamResult {
  readonly text: string;
  readonly continuation: ChatCompletionPrivateContinuation;
}

export interface DesktopAnthropicStreamResult {
  readonly text: string;
  /** Exact ordered Anthropic blocks (`thinking`, `redacted_thinking`, `text`, `tool_use`) for private ContinuationState only. */
  readonly anthropicBlocks: readonly Record<string, unknown>[];
}

export type DesktopChatGptStreamResult =
  | { readonly kind: 'completed'; readonly text: string }
  | { readonly kind: 'plan-limit' }
  | { readonly kind: 'incomplete' }
  | { readonly kind: 'interrupted' }
  | { readonly kind: 'failed'; readonly code: string };

const CHATGPT_PLAN_LIMIT_CODES: ReadonlySet<string> = new Set([
  'subscription_sharing_usage_limit_exceeded',
  'subscription_sharing_usage_unavailable',
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function safeTokenCount(value: unknown): number | undefined {
  return typeof value === 'number' &&
    Number.isSafeInteger(value) &&
    value >= 0 &&
    value <= 1_000_000_000
    ? value
    : undefined;
}

function safeCode(code: string): string {
  return /^[a-z_]{1,64}$/.test(code) ? code : 'unknown';
}

/**
 * Bridges a Chat Completions SSE stream (authenticated or loopback) back to the private worker reply
 * format while preserving Gemini `extra_content` and DeepSeek `reasoning_content` privately for
 * broker ContinuationState (6A-04).
 */
export async function readDesktopChatStreamWithContinuation(
  body: ReadableStream<Uint8Array>,
  identity: JoyCodeStreamIdentity,
  allowedTools: ReadonlySet<string>,
  signal: AbortSignal,
  publish: (event: Extract<JoyCodeStreamEvent, { type: 'accepted' | 'part' }>) => void,
  onUsage?: (event: Extract<JoyCodeStreamEvent, { type: 'usage' }>) => void,
  screenText?: StreamTextScreener,
): Promise<DesktopChatStreamResult> {
  const reader = body.getReader();
  const parts: string[] = [];
  let capturedUsage: Extract<JoyCodeStreamEvent, { type: 'usage' }> | undefined;
  let textBytes = 0;
  let publishedPartCount = 0;
  let nextSeq = 0;
  const encoder = new TextEncoder();
  const cancel = (): void => {
    void reader.cancel().catch(() => undefined);
  };
  const emitScreenedPart = (text: string): void => {
    if (text.length === 0) return;
    textBytes += encoder.encode(text).length;
    if (publishedPartCount >= MAX_PUBLISHED_EVENTS || textBytes > MAX_PUBLIC_TEXT_BYTES) {
      throw new Error('Public stream limit exceeded');
    }
    publishedPartCount += 1;
    parts.push(text);
    publish(
      parseJoyCodeStreamEvent({
        ...identity,
        version: 1,
        seq: nextSeq++,
        type: 'part',
        partId: 'text',
        kind: 'text',
        text,
      }) as Extract<JoyCodeStreamEvent, { type: 'part' }>,
    );
  };
  const adapter = new ChatCompletionStreamAdapter(identity, (event) => {
    signal.throwIfAborted();
    if (event.type === 'accepted') {
      publish(
        parseJoyCodeStreamEvent({
          ...identity,
          version: 1,
          seq: nextSeq++,
          type: 'accepted',
          capability: event.capability,
        }) as Extract<JoyCodeStreamEvent, { type: 'accepted' }>,
      );
      return;
    }
    if (event.type === 'part') {
      const safeChunk = screenText === undefined ? event.text : screenText.push(event.text);
      emitScreenedPart(safeChunk);
      return;
    }
    if (event.type === 'usage') {
      capturedUsage = event;
      onUsage?.(event);
    }
  });
  signal.addEventListener('abort', cancel, { once: true });
  try {
    signal.throwIfAborted();
    adapter.start();
    for (;;) {
      const { done, value } = await reader.read();
      signal.throwIfAborted();
      if (done) break;
      adapter.push(value);
    }
    const calls = adapter.end({
      validate(_toolId, args) {
        if (typeof args !== 'object' || args === null || Array.isArray(args))
          throw new Error('Invalid tool arguments');
        return args;
      },
      permitted: (toolId) => allowedTools.has(toolId),
      current: () => !signal.aborted,
    });
    if (screenText !== undefined) {
      emitScreenedPart(screenText.flush());
    }
    const toolCalls = calls.map(({ callId, toolId, arguments: args }) => ({
      id: callId,
      type: 'function',
      function: { name: toolId, arguments: JSON.stringify(args) },
    }));
    const usage =
      capturedUsage?.accuracy === 'measured' &&
      capturedUsage.inputTokens !== undefined &&
      capturedUsage.outputTokens !== undefined &&
      capturedUsage.totalTokens !== undefined
        ? {
            prompt_tokens: capturedUsage.inputTokens,
            completion_tokens: capturedUsage.outputTokens,
            total_tokens: capturedUsage.totalTokens,
          }
        : undefined;
    const text = JSON.stringify({
      choices: [
        {
          finish_reason: toolCalls.length === 0 ? 'stop' : 'tool_calls',
          message: {
            role: 'assistant',
            content: parts.join('') || null,
            ...(toolCalls.length === 0 ? {} : { tool_calls: toolCalls }),
          },
        },
      ],
      ...(usage === undefined ? {} : { usage }),
    });
    return {
      text,
      continuation: adapter.getPrivateContinuation(),
    };
  } finally {
    signal.removeEventListener('abort', cancel);
    cancel();
    reader.releaseLock();
  }
}

/** Bridges a Chat Completions SSE response back to the existing private worker reply format. */
export async function readDesktopChatStream(
  body: ReadableStream<Uint8Array>,
  identity: JoyCodeStreamIdentity,
  allowedTools: ReadonlySet<string>,
  signal: AbortSignal,
  publish: (event: Extract<JoyCodeStreamEvent, { type: 'accepted' | 'part' }>) => void,
  onUsage?: (event: Extract<JoyCodeStreamEvent, { type: 'usage' }>) => void,
  screenText?: StreamTextScreener,
): Promise<string> {
  const result = await readDesktopChatStreamWithContinuation(
    body,
    identity,
    allowedTools,
    signal,
    publish,
    onUsage,
    screenText,
  );
  return result.text;
}

type AnthropicPendingBlock =
  | { readonly type: 'text'; text: string }
  | { readonly type: 'thinking'; thinking: string; signature: string }
  | { readonly type: 'redacted_thinking'; readonly data: string }
  | {
      readonly type: 'tool_use';
      readonly id: string;
      readonly name: string;
      readonly assemblyIndex: number;
      readonly initialInput: Record<string, unknown>;
      hasArgsDelta: boolean;
    };

/**
 * Incrementally decodes an Anthropic Messages SSE stream with streaming credential screening and
 * private ordered block preservation (`thinking` + `signature`, `redacted_thinking`, `text`,
 * `tool_use`). Private thinking/signature blocks and partial tool arguments are never published.
 */
export async function readDesktopAnthropicStream(
  body: ReadableStream<Uint8Array>,
  identity: JoyCodeStreamIdentity,
  modelId: string,
  allowedTools: ReadonlySet<string>,
  signal: AbortSignal,
  publish: (event: Extract<JoyCodeStreamEvent, { type: 'accepted' | 'part' }>) => void,
  onUsage?: (event: Extract<JoyCodeStreamEvent, { type: 'usage' }>) => void,
  screenText?: StreamTextScreener,
): Promise<DesktopAnthropicStreamResult> {
  const reader = body.getReader();
  const sse = new ProviderSseDecoder();
  const assembly = new PrivateToolAssembly();
  const encoder = new TextEncoder();
  const blocks = new Map<number, AnthropicPendingBlock>();
  const orderedIndices: number[] = [];
  const publicParts: string[] = [];
  let publicBytes = 0;
  let privateBytes = 0;
  let nextSeq = 0;
  let messageId = 'anthropic';
  let inputTokens: number | undefined;
  let outputTokens: number | undefined;
  let stopReason: string | undefined;
  let messageStopped = false;
  let nextToolAssemblyIndex = 0;
  const cancel = (): void => {
    void reader.cancel().catch(() => undefined);
  };
  const addPrivateBytes = (value: string): void => {
    privateBytes += encoder.encode(value).length;
    if (privateBytes > MAX_PRIVATE_BLOCK_BYTES)
      throw new Error('Anthropic private stream limit exceeded');
  };
  const emitPublicText = (text: string): void => {
    if (text.length === 0) return;
    publicBytes += encoder.encode(text).length;
    if (publicParts.length >= MAX_PUBLISHED_EVENTS || publicBytes > MAX_PUBLIC_TEXT_BYTES) {
      throw new Error('Public stream limit exceeded');
    }
    publicParts.push(text);
    publish(
      parseJoyCodeStreamEvent({
        ...identity,
        version: 1,
        seq: nextSeq++,
        type: 'part',
        partId: 'text',
        kind: 'text',
        text,
      }) as Extract<JoyCodeStreamEvent, { type: 'part' }>,
    );
  };
  const handleEvent = (rawData: string): void => {
    const parsed: unknown = JSON.parse(rawData);
    if (!isRecord(parsed) || typeof parsed.type !== 'string') {
      throw new Error('Invalid Anthropic SSE payload');
    }
    switch (parsed.type) {
      case 'ping':
        return;
      case 'message_start': {
        if (!isRecord(parsed.message)) throw new Error('Invalid Anthropic message_start');
        if (typeof parsed.message.id === 'string' && parsed.message.id.length > 0) {
          messageId = parsed.message.id;
        }
        if (isRecord(parsed.message.usage)) {
          inputTokens = safeTokenCount(parsed.message.usage.input_tokens);
        }
        return;
      }
      case 'content_block_start': {
        const index = parsed.index;
        if (
          !Number.isSafeInteger(index) ||
          (index as number) < 0 ||
          !isRecord(parsed.content_block)
        ) {
          throw new Error('Invalid Anthropic content_block_start');
        }
        const blockIndex = index as number;
        if (blocks.has(blockIndex)) throw new Error('Duplicate Anthropic content block index');
        const block = parsed.content_block;
        orderedIndices.push(blockIndex);
        if (block.type === 'text') {
          const initial = typeof block.text === 'string' ? block.text : '';
          blocks.set(blockIndex, { type: 'text', text: initial });
          if (initial.length > 0) {
            assembly.accept({ type: 'text', index: 127, text: initial });
            emitPublicText(screenText === undefined ? initial : screenText.push(initial));
          }
          return;
        }
        if (block.type === 'thinking') {
          const thinking = typeof block.thinking === 'string' ? block.thinking : '';
          const signature = typeof block.signature === 'string' ? block.signature : '';
          addPrivateBytes(thinking);
          addPrivateBytes(signature);
          blocks.set(blockIndex, { type: 'thinking', thinking, signature });
          return;
        }
        if (block.type === 'redacted_thinking') {
          if (typeof block.data !== 'string') throw new Error('Invalid redacted_thinking block');
          addPrivateBytes(block.data);
          blocks.set(blockIndex, { type: 'redacted_thinking', data: block.data });
          return;
        }
        if (block.type === 'tool_use') {
          if (typeof block.id !== 'string' || typeof block.name !== 'string') {
            throw new Error('Invalid Anthropic tool_use block');
          }
          const assemblyIndex = nextToolAssemblyIndex++;
          if (assemblyIndex >= 127) throw new Error('Too many Anthropic tool blocks');
          blocks.set(blockIndex, {
            type: 'tool_use',
            id: block.id,
            name: block.name,
            assemblyIndex,
            initialInput: isRecord(block.input) ? block.input : {},
            hasArgsDelta: false,
          });
          assembly.accept({
            type: 'tool-start',
            index: assemblyIndex,
            callId: block.id,
            toolId: block.name,
          });
          return;
        }
        throw new Error(`Unsupported Anthropic content block type: ${String(block.type)}`);
      }
      case 'content_block_delta': {
        const index = parsed.index;
        if (!Number.isSafeInteger(index) || !isRecord(parsed.delta)) {
          throw new Error('Invalid Anthropic content_block_delta');
        }
        const pending = blocks.get(index as number);
        if (pending === undefined) throw new Error('Unknown Anthropic content block delta');
        const delta = parsed.delta;
        if (delta.type === 'text_delta') {
          if (pending.type !== 'text' || typeof delta.text !== 'string') {
            throw new Error('Invalid Anthropic text_delta');
          }
          pending.text += delta.text;
          if (delta.text.length > 0) {
            assembly.accept({ type: 'text', index: 127, text: delta.text });
            emitPublicText(screenText === undefined ? delta.text : screenText.push(delta.text));
          }
          return;
        }
        if (delta.type === 'thinking_delta') {
          if (pending.type !== 'thinking' || typeof delta.thinking !== 'string') {
            throw new Error('Invalid Anthropic thinking_delta');
          }
          addPrivateBytes(delta.thinking);
          pending.thinking += delta.thinking;
          return;
        }
        if (delta.type === 'signature_delta') {
          if (pending.type !== 'thinking' || typeof delta.signature !== 'string') {
            throw new Error('Invalid Anthropic signature_delta');
          }
          addPrivateBytes(delta.signature);
          pending.signature += delta.signature;
          return;
        }
        if (delta.type === 'input_json_delta') {
          if (pending.type !== 'tool_use' || typeof delta.partial_json !== 'string') {
            throw new Error('Invalid Anthropic input_json_delta');
          }
          if (delta.partial_json.length > 0) pending.hasArgsDelta = true;
          assembly.accept({
            type: 'tool-arguments',
            index: pending.assemblyIndex,
            fragment: delta.partial_json,
          });
          return;
        }
        throw new Error(`Unsupported Anthropic delta type: ${String(delta.type)}`);
      }
      case 'content_block_stop': {
        const index = parsed.index;
        if (!Number.isSafeInteger(index)) throw new Error('Invalid Anthropic content_block_stop');
        const pending = blocks.get(index as number);
        if (pending === undefined) throw new Error('Unknown Anthropic content_block_stop');
        if (pending.type === 'tool_use') {
          if (!pending.hasArgsDelta) {
            assembly.accept({
              type: 'tool-arguments',
              index: pending.assemblyIndex,
              fragment: JSON.stringify(pending.initialInput),
            });
          }
          assembly.accept({ type: 'tool-end', index: pending.assemblyIndex });
        }
        return;
      }
      case 'message_delta': {
        if (isRecord(parsed.delta) && typeof parsed.delta.stop_reason === 'string') {
          stopReason = parsed.delta.stop_reason;
        }
        if (isRecord(parsed.usage)) {
          const out = safeTokenCount(parsed.usage.output_tokens);
          if (out !== undefined) outputTokens = out;
        }
        return;
      }
      case 'message_stop': {
        messageStopped = true;
        return;
      }
      case 'error':
        throw new Error('Anthropic stream error');
      default:
        return;
    }
  };

  signal.addEventListener('abort', cancel, { once: true });
  try {
    signal.throwIfAborted();
    publish(
      parseJoyCodeStreamEvent({
        ...identity,
        version: 1,
        seq: nextSeq++,
        type: 'accepted',
        capability: 'streaming',
      }) as Extract<JoyCodeStreamEvent, { type: 'accepted' }>,
    );
    for (;;) {
      const { done, value } = await reader.read();
      signal.throwIfAborted();
      if (done) break;
      for (const event of sse.push(value)) {
        signal.throwIfAborted();
        handleEvent(event.data);
      }
    }
    for (const event of sse.end()) {
      signal.throwIfAborted();
      handleEvent(event.data);
    }
    if (!messageStopped) throw new Error('Truncated Anthropic stream');
    if (stopReason === 'pause_turn') {
      throw new Error('ANTHROPIC_PAUSE_TURN');
    }
    if (stopReason === 'refusal') {
      assembly.accept({ type: 'finish', reason: 'refusal' });
      assembly.close();
      throw new Error('ANTHROPIC_REFUSAL');
    }
    const finishState =
      stopReason === 'end_turn' || stopReason === 'tool_use' || stopReason === 'stop_sequence'
        ? 'success'
        : stopReason === 'max_tokens'
          ? 'truncated'
          : 'error';
    assembly.accept({ type: 'finish', reason: finishState });
    assembly.close();
    if (finishState !== 'success') throw new Error('Anthropic stream did not finish cleanly');
    const admittedTools = assembly.admit({
      validate(_toolId, args) {
        if (!isRecord(args)) throw new Error('Invalid tool arguments');
        return args;
      },
      permitted: (toolId) => allowedTools.has(toolId),
      current: () => !signal.aborted,
    });
    if (screenText !== undefined) {
      emitPublicText(screenText.flush());
    }
    const argsByCallId = new Map<string, Record<string, unknown>>();
    for (const tool of admittedTools) {
      argsByCallId.set(tool.callId, tool.arguments);
    }
    const anthropicBlocks: Record<string, unknown>[] = [];
    for (const blockIndex of orderedIndices) {
      const pending = blocks.get(blockIndex);
      if (pending === undefined) continue;
      if (pending.type === 'text') {
        anthropicBlocks.push({ type: 'text', text: pending.text });
      } else if (pending.type === 'thinking') {
        anthropicBlocks.push({
          type: 'thinking',
          thinking: pending.thinking,
          ...(pending.signature.length > 0 ? { signature: pending.signature } : {}),
        });
      } else if (pending.type === 'redacted_thinking') {
        anthropicBlocks.push({ type: 'redacted_thinking', data: pending.data });
      } else if (pending.type === 'tool_use') {
        anthropicBlocks.push({
          type: 'tool_use',
          id: pending.id,
          name: pending.name,
          input: argsByCallId.get(pending.id) ?? {},
        });
      }
    }
    const toolCalls = admittedTools.map(({ callId, toolId, arguments: args }) => ({
      id: callId,
      type: 'function',
      function: { name: toolId, arguments: JSON.stringify(args) },
    }));
    const totalTokens =
      inputTokens !== undefined &&
      outputTokens !== undefined &&
      inputTokens + outputTokens <= 1_000_000_000
        ? inputTokens + outputTokens
        : undefined;
    if (inputTokens !== undefined && outputTokens !== undefined && totalTokens !== undefined) {
      onUsage?.(
        parseJoyCodeStreamEvent({
          ...identity,
          version: 1,
          seq: nextSeq++,
          type: 'usage',
          accuracy: 'measured',
          inputTokens,
          outputTokens,
          totalTokens,
        }) as Extract<JoyCodeStreamEvent, { type: 'usage' }>,
      );
    } else {
      onUsage?.(
        parseJoyCodeStreamEvent({
          ...identity,
          version: 1,
          seq: nextSeq++,
          type: 'usage',
          accuracy: 'unknown',
        }) as Extract<JoyCodeStreamEvent, { type: 'usage' }>,
      );
    }
    const text = JSON.stringify({
      id: messageId,
      object: 'chat.completion',
      model: modelId,
      choices: [
        {
          index: 0,
          message: {
            role: 'assistant',
            content:
              publicParts.length > 0 ? publicParts.join('') : toolCalls.length > 0 ? null : '',
            ...(toolCalls.length === 0 ? {} : { tool_calls: toolCalls }),
          },
          finish_reason: toolCalls.length > 0 ? 'tool_calls' : 'stop',
        },
      ],
      ...(inputTokens !== undefined && outputTokens !== undefined && totalTokens !== undefined
        ? {
            usage: {
              prompt_tokens: inputTokens,
              completion_tokens: outputTokens,
              total_tokens: totalTokens,
            },
          }
        : {}),
    });
    return { text, anthropicBlocks };
  } finally {
    signal.removeEventListener('abort', cancel);
    cancel();
    reader.releaseLock();
  }
}

/**
 * Incrementally decodes a ChatGPT Responses SSE stream using ProviderSseDecoder and PrivateToolAssembly
 * with streaming credential screening and buffered parity (6A-04).
 */
export async function readDesktopChatGptStream(
  body: ReadableStream<Uint8Array>,
  identity: JoyCodeStreamIdentity,
  allowedTools: ReadonlySet<string>,
  signal: AbortSignal,
  publish: (event: Extract<JoyCodeStreamEvent, { type: 'accepted' | 'part' }>) => void,
  onUsage?: (event: Extract<JoyCodeStreamEvent, { type: 'usage' }>) => void,
  screenText?: StreamTextScreener,
): Promise<DesktopChatGptStreamResult> {
  const reader = body.getReader();
  const sse = new ProviderSseDecoder();
  const assembly = new PrivateToolAssembly();
  const encoder = new TextEncoder();
  const publicParts: string[] = [];
  const streamedItems: unknown[] = [];
  const pendingCallsByItemId = new Map<
    string,
    {
      readonly assemblyIndex: number;
      readonly callId: string;
      readonly name: string;
      hasArgsDelta: boolean;
      ended: boolean;
    }
  >();
  let nextToolAssemblyIndex = 0;
  let publicBytes = 0;
  let nextSeq = 0;
  let terminalOutcome: DesktopChatGptStreamResult | undefined;
  let completedResponse: Record<string, unknown> | undefined;
  const cancel = (): void => {
    void reader.cancel().catch(() => undefined);
  };
  const emitPublicText = (text: string): void => {
    if (text.length === 0) return;
    publicBytes += encoder.encode(text).length;
    if (publicParts.length >= MAX_PUBLISHED_EVENTS || publicBytes > MAX_PUBLIC_TEXT_BYTES) {
      throw new Error('Public stream limit exceeded');
    }
    publicParts.push(text);
    publish(
      parseJoyCodeStreamEvent({
        ...identity,
        version: 1,
        seq: nextSeq++,
        type: 'part',
        partId: 'text',
        kind: 'text',
        text,
      }) as Extract<JoyCodeStreamEvent, { type: 'part' }>,
    );
  };
  const registerFunctionCall = (itemKey: string, callId: string, name: string): number => {
    const existing = pendingCallsByItemId.get(itemKey);
    if (existing !== undefined) return existing.assemblyIndex;
    const assemblyIndex = nextToolAssemblyIndex++;
    if (assemblyIndex >= 127) throw new Error('Too many ChatGPT tool calls');
    pendingCallsByItemId.set(itemKey, {
      assemblyIndex,
      callId,
      name,
      hasArgsDelta: false,
      ended: false,
    });
    assembly.accept({ type: 'tool-start', index: assemblyIndex, callId, toolId: name });
    return assemblyIndex;
  };
  const handleEvent = (rawData: string): void => {
    if (terminalOutcome !== undefined || completedResponse !== undefined) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawData);
    } catch {
      return;
    }
    if (!isRecord(parsed) || typeof parsed.type !== 'string') return;
    switch (parsed.type) {
      case 'response.output_text.delta': {
        if (typeof parsed.delta === 'string' && parsed.delta.length > 0) {
          assembly.accept({ type: 'text', index: 127, text: parsed.delta });
          emitPublicText(screenText === undefined ? parsed.delta : screenText.push(parsed.delta));
        }
        return;
      }
      case 'response.output_item.added': {
        const item = parsed.item;
        if (
          isRecord(item) &&
          item.type === 'function_call' &&
          typeof item.call_id === 'string' &&
          typeof item.name === 'string'
        ) {
          const itemKey =
            typeof item.id === 'string' && item.id.length > 0 ? item.id : item.call_id;
          registerFunctionCall(itemKey, item.call_id, item.name);
        }
        return;
      }
      case 'response.function_call_arguments.delta': {
        const itemKey =
          typeof parsed.item_id === 'string'
            ? parsed.item_id
            : typeof parsed.call_id === 'string'
              ? parsed.call_id
              : undefined;
        if (itemKey !== undefined && typeof parsed.delta === 'string') {
          const pending = pendingCallsByItemId.get(itemKey);
          if (pending !== undefined && !pending.ended) {
            if (parsed.delta.length > 0) pending.hasArgsDelta = true;
            assembly.accept({
              type: 'tool-arguments',
              index: pending.assemblyIndex,
              fragment: parsed.delta,
            });
          }
        }
        return;
      }
      case 'response.output_item.done': {
        const item = parsed.item;
        if (item !== undefined) streamedItems.push(item);
        if (
          isRecord(item) &&
          item.type === 'function_call' &&
          typeof item.call_id === 'string' &&
          typeof item.name === 'string'
        ) {
          const itemKey =
            typeof item.id === 'string' && item.id.length > 0 ? item.id : item.call_id;
          const existing = pendingCallsByItemId.get(itemKey);
          if (existing === undefined) {
            const idx = registerFunctionCall(itemKey, item.call_id, item.name);
            if (typeof item.arguments === 'string') {
              assembly.accept({ type: 'tool-arguments', index: idx, fragment: item.arguments });
            }
            assembly.accept({ type: 'tool-end', index: idx });
            pendingCallsByItemId.get(itemKey)!.ended = true;
          } else if (!existing.ended) {
            if (!existing.hasArgsDelta && typeof item.arguments === 'string') {
              assembly.accept({
                type: 'tool-arguments',
                index: existing.assemblyIndex,
                fragment: item.arguments,
              });
              existing.hasArgsDelta = true;
            }
            assembly.accept({ type: 'tool-end', index: existing.assemblyIndex });
            existing.ended = true;
          }
        }
        return;
      }
      case 'response.completed': {
        completedResponse = isRecord(parsed.response) ? parsed.response : {};
        return;
      }
      case 'response.incomplete': {
        assembly.accept({ type: 'finish', reason: 'truncated' });
        assembly.close();
        terminalOutcome = { kind: 'incomplete' };
        return;
      }
      case 'response.failed':
      case 'error': {
        const response = isRecord(parsed.response) ? parsed.response : {};
        const nested = isRecord(response.error) ? response.error : undefined;
        const direct = isRecord(parsed.error) ? parsed.error : undefined;
        const rawCode = (nested ?? direct ?? parsed).code;
        const code = typeof rawCode === 'string' ? rawCode : '';
        assembly.accept({
          type: 'finish',
          reason: CHATGPT_PLAN_LIMIT_CODES.has(code) ? 'quota' : 'error',
        });
        assembly.close();
        terminalOutcome = CHATGPT_PLAN_LIMIT_CODES.has(code)
          ? { kind: 'plan-limit' }
          : { kind: 'failed', code: safeCode(code) };
        return;
      }
      default:
        return;
    }
  };

  signal.addEventListener('abort', cancel, { once: true });
  try {
    signal.throwIfAborted();
    publish(
      parseJoyCodeStreamEvent({
        ...identity,
        version: 1,
        seq: nextSeq++,
        type: 'accepted',
        capability: 'streaming',
      }) as Extract<JoyCodeStreamEvent, { type: 'accepted' }>,
    );
    for (;;) {
      const { done, value } = await reader.read();
      signal.throwIfAborted();
      if (done) break;
      for (const event of sse.push(value)) {
        signal.throwIfAborted();
        handleEvent(event.data);
      }
    }
    for (const event of sse.end()) {
      signal.throwIfAborted();
      handleEvent(event.data);
    }
    if (terminalOutcome !== undefined) return terminalOutcome;
    if (completedResponse === undefined) {
      assembly.close();
      return { kind: 'interrupted' };
    }
    const output = Array.isArray(completedResponse.output) ? completedResponse.output : [];
    const items = output.length > 0 ? output : streamedItems;
    let finalText = '';
    let refusal: string | undefined;
    for (const item of items) {
      if (!isRecord(item)) continue;
      if (item.type === 'message' && Array.isArray(item.content)) {
        for (const part of item.content) {
          if (!isRecord(part)) continue;
          if (part.type === 'output_text' && typeof part.text === 'string') finalText += part.text;
          if (part.type === 'refusal' && typeof part.refusal === 'string') refusal = part.refusal;
        }
      }
      if (
        item.type === 'function_call' &&
        typeof item.call_id === 'string' &&
        typeof item.name === 'string' &&
        typeof item.arguments === 'string'
      ) {
        const itemKey = typeof item.id === 'string' && item.id.length > 0 ? item.id : item.call_id;
        const existing = pendingCallsByItemId.get(itemKey);
        if (existing === undefined) {
          const idx = registerFunctionCall(itemKey, item.call_id, item.name);
          assembly.accept({ type: 'tool-arguments', index: idx, fragment: item.arguments });
          assembly.accept({ type: 'tool-end', index: idx });
          pendingCallsByItemId.get(itemKey)!.ended = true;
        } else if (!existing.ended) {
          if (!existing.hasArgsDelta) {
            assembly.accept({
              type: 'tool-arguments',
              index: existing.assemblyIndex,
              fragment: item.arguments,
            });
            existing.hasArgsDelta = true;
          }
          assembly.accept({ type: 'tool-end', index: existing.assemblyIndex });
          existing.ended = true;
        }
      }
    }
    if (refusal !== undefined && refusal.length > 0) {
      assembly.accept({ type: 'finish', reason: 'refusal' });
      assembly.close();
      throw new Error('CHATGPT_REFUSAL');
    }
    for (const pending of pendingCallsByItemId.values()) {
      if (!pending.ended) {
        assembly.accept({ type: 'tool-end', index: pending.assemblyIndex });
        pending.ended = true;
      }
    }
    assembly.accept({ type: 'finish', reason: 'success' });
    assembly.close();
    const admittedTools = assembly.admit({
      validate(_toolId, args) {
        if (!isRecord(args)) throw new Error('Invalid tool arguments');
        return args;
      },
      permitted: (toolId) => allowedTools.has(toolId),
      current: () => !signal.aborted,
    });
    if (screenText !== undefined) {
      emitPublicText(screenText.flush());
    }
    const streamedText = publicParts.join('');
    const resolvedText = finalText.length > 0 ? finalText : streamedText;
    const toolCalls = admittedTools.map(({ callId, toolId, arguments: args }) => ({
      id: callId,
      type: 'function',
      function: { name: toolId, arguments: JSON.stringify(args) },
    }));
    const rawUsage = isRecord(completedResponse.usage) ? completedResponse.usage : undefined;
    const inputTokens =
      rawUsage === undefined
        ? undefined
        : (safeTokenCount(rawUsage.input_tokens) ?? safeTokenCount(rawUsage.prompt_tokens));
    const outputTokens =
      rawUsage === undefined
        ? undefined
        : (safeTokenCount(rawUsage.output_tokens) ?? safeTokenCount(rawUsage.completion_tokens));
    const totalTokens =
      inputTokens !== undefined && outputTokens !== undefined
        ? (safeTokenCount(rawUsage?.total_tokens) ?? inputTokens + outputTokens)
        : undefined;
    const hasMeasuredUsage =
      inputTokens !== undefined &&
      outputTokens !== undefined &&
      totalTokens !== undefined &&
      totalTokens <= 1_000_000_000;
    if (hasMeasuredUsage) {
      onUsage?.(
        parseJoyCodeStreamEvent({
          ...identity,
          version: 1,
          seq: nextSeq++,
          type: 'usage',
          accuracy: 'measured',
          inputTokens,
          outputTokens,
          totalTokens,
        }) as Extract<JoyCodeStreamEvent, { type: 'usage' }>,
      );
    } else {
      onUsage?.(
        parseJoyCodeStreamEvent({
          ...identity,
          version: 1,
          seq: nextSeq++,
          type: 'usage',
          accuracy: 'unknown',
        }) as Extract<JoyCodeStreamEvent, { type: 'usage' }>,
      );
    }
    const text = JSON.stringify({
      choices: [
        {
          message: {
            role: 'assistant',
            content: resolvedText || null,
            ...(toolCalls.length === 0 ? {} : { tool_calls: toolCalls }),
          },
          finish_reason: toolCalls.length > 0 ? 'tool_calls' : 'stop',
        },
      ],
      ...(hasMeasuredUsage
        ? {
            usage: {
              prompt_tokens: inputTokens,
              completion_tokens: outputTokens,
              total_tokens: totalTokens,
            },
          }
        : {}),
    });
    return { kind: 'completed', text };
  } finally {
    signal.removeEventListener('abort', cancel);
    cancel();
    reader.releaseLock();
  }
}
