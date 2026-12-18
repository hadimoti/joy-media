import { ProviderSseDecoder } from './provider-sse.js';
import { PrivateToolAssembly, type AdmittedTool } from './private-tool-assembly.js';
import { parseJoyCodeStreamEvent } from './joy-code-stream-contract.js';
import type { JoyCodeStreamEvent, JoyCodeStreamIdentity } from './joy-code-stream-contract.js';

interface MeasuredStreamUsage {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly totalTokens: number;
}

function safeTokenCount(value: unknown): number | undefined {
  return typeof value === 'number' &&
    Number.isSafeInteger(value) &&
    value >= 0 &&
    value <= 1_000_000_000
    ? value
    : undefined;
}

function parseMeasuredStreamUsage(raw: unknown): MeasuredStreamUsage | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const record = raw as Record<string, unknown>;
  const inputTokens = safeTokenCount(record.prompt_tokens) ?? safeTokenCount(record.input_tokens);
  const outputTokens =
    safeTokenCount(record.completion_tokens) ?? safeTokenCount(record.output_tokens);
  if (inputTokens === undefined || outputTokens === undefined) return undefined;
  const totalTokens = safeTokenCount(record.total_tokens) ?? inputTokens + outputTokens;
  if (totalTokens > 1_000_000_000) return undefined;
  return { inputTokens, outputTokens, totalTokens };
}

const MAX_PRIVATE_REASONING_BYTES = 262_144;

export interface ChatCompletionPrivateContinuation {
  readonly extraContentByCallId: Readonly<Record<string, unknown>>;
  readonly reasoningContent?: string;
}

/** A bounded OpenAI chat-completions stream decoder. Provider bytes, reasoning_content, extra_content and arguments stay private. */
export class ChatCompletionStreamAdapter {
  readonly #sse = new ProviderSseDecoder();
  readonly #assembly = new PrivateToolAssembly();
  readonly #encoder = new TextEncoder();
  #seq = 0;
  #started = false;
  #terminal = false;
  #finish = false;
  #done = false;
  #usage: MeasuredStreamUsage | undefined;
  #reasoningContent = '';
  #reasoningBytes = 0;
  #calls = new Map<number, { id: string; name: string; extraContent?: unknown }>();
  constructor(
    readonly identity: JoyCodeStreamIdentity,
    readonly emit: (event: JoyCodeStreamEvent) => void,
  ) {}
  start() {
    if (this.#started || this.#terminal) throw new Error('Invalid adapter lifecycle');
    this.#started = true;
    this.#emit({
      ...this.identity,
      version: 1,
      seq: this.#seq++,
      type: 'accepted',
      capability: 'streaming',
    });
  }
  #emit(event: JoyCodeStreamEvent) {
    try {
      this.emit(parseJoyCodeStreamEvent(event));
    } catch (error) {
      this.#terminal = true;
      throw error;
    }
  }
  #fail() {
    if (this.#started && !this.#terminal) {
      this.#terminal = true;
      this.#emit({
        ...this.identity,
        version: 1,
        seq: this.#seq++,
        type: 'terminal',
        status: 'failed',
        code: 'JOY_AGENT_PROVIDER_INCOMPATIBLE',
      });
    }
  }
  push(bytes: Uint8Array) {
    if (!this.#started || this.#terminal) throw new Error('Invalid adapter lifecycle');
    try {
      if (!(bytes instanceof Uint8Array)) throw Error();
      for (const event of this.#sse.push(bytes)) this.#event(event.event, event.data);
    } catch {
      this.#fail();
      throw new Error('Invalid provider stream');
    }
  }
  #event(name: string, data: string) {
    if (name !== 'message') throw Error();
    if (data === '[DONE]') {
      if (this.#done || !this.#finish) throw Error();
      this.#done = true;
      return;
    }
    if (this.#done) throw Error();
    const value: unknown = JSON.parse(data);
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw Error();
    const obj = value as Record<string, unknown>;
    if (obj.error !== undefined) throw Error();
    if (this.#finish) {
      if (Array.isArray(obj.choices) && obj.choices.length === 0 && obj.usage !== undefined) {
        const measured = parseMeasuredStreamUsage(obj.usage);
        if (measured !== undefined) this.#usage = measured;
        return;
      }
      throw Error();
    }
    if (!Array.isArray(obj.choices) || obj.choices.length !== 1) throw Error();
    if (obj.usage !== undefined && obj.usage !== null) {
      const measured = parseMeasuredStreamUsage(obj.usage);
      if (measured !== undefined) this.#usage = measured;
    }
    const choice = obj.choices[0];
    if (!choice || typeof choice !== 'object' || Array.isArray(choice)) throw Error();
    const c = choice as Record<string, unknown>;
    if (c.index !== 0 || !c.delta || typeof c.delta !== 'object' || Array.isArray(c.delta))
      throw Error();
    const delta = c.delta as Record<string, unknown>;
    if (delta.refusal != null) throw Error();
    if (delta.reasoning_content !== undefined && delta.reasoning_content !== null) {
      if (typeof delta.reasoning_content !== 'string') throw Error();
      if (delta.reasoning_content.length > 0) {
        this.#reasoningBytes += this.#encoder.encode(delta.reasoning_content).length;
        if (this.#reasoningBytes > MAX_PRIVATE_REASONING_BYTES) throw Error();
        this.#reasoningContent += delta.reasoning_content;
      }
    }
    if (delta.content != null && delta.content !== '') {
      if (
        typeof delta.content !== 'string' ||
        new TextEncoder().encode(delta.content).length > 8192
      )
        throw Error();
      this.#assembly.accept({ type: 'text', index: 127, text: delta.content });
      this.#emit({
        ...this.identity,
        version: 1,
        seq: this.#seq++,
        type: 'part',
        partId: 'text',
        kind: 'text',
        text: delta.content,
      });
    }
    if (delta.tool_calls !== undefined) {
      if (!Array.isArray(delta.tool_calls)) throw Error();
      for (const item of delta.tool_calls) {
        if (!item || typeof item !== 'object' || Array.isArray(item)) throw Error();
        const call = item as Record<string, unknown>;
        const index = call.index;
        if (!Number.isSafeInteger(index) || (index as number) < 0 || (index as number) >= 127)
          throw Error();
        const n = index as number;
        if (call.type !== undefined && call.type !== 'function') throw Error();
        const fn = call.function;
        if (!fn || typeof fn !== 'object' || Array.isArray(fn)) throw Error();
        const f = fn as Record<string, unknown>;
        let known = this.#calls.get(n);
        if (!known) {
          if (
            typeof call.id !== 'string' ||
            typeof f.name !== 'string' ||
            (call.type !== undefined && call.type !== 'function')
          )
            throw Error();
          known = {
            id: call.id,
            name: f.name,
            ...(call.extra_content === undefined ? {} : { extraContent: call.extra_content }),
          };
          this.#calls.set(n, known);
          this.#assembly.accept({
            type: 'tool-start',
            index: n,
            callId: known.id,
            toolId: known.name,
          });
        } else if (
          (call.id !== undefined && call.id !== known.id) ||
          (f.name !== undefined && f.name !== known.name)
        )
          throw Error();
        else if (call.extra_content !== undefined) {
          known.extraContent = call.extra_content;
        }
        if (f.arguments !== undefined) {
          if (typeof f.arguments !== 'string') throw Error();
          this.#assembly.accept({
            type: 'tool-arguments',
            index: n,
            fragment: f.arguments,
          });
        }
      }
    }
    if (c.finish_reason !== null && c.finish_reason !== undefined) {
      if (c.finish_reason !== 'stop' && c.finish_reason !== 'tool_calls') throw Error();
      const hasCalls = this.#calls.size > 0;
      if ((c.finish_reason === 'tool_calls') !== hasCalls) throw Error();
      for (const n of this.#calls.keys()) this.#assembly.accept({ type: 'tool-end', index: n });
      this.#assembly.accept({ type: 'finish', reason: 'success' });
      this.#finish = true;
    }
  }
  getUsage():
    | {
        readonly accuracy: 'measured';
        readonly inputTokens: number;
        readonly outputTokens: number;
        readonly totalTokens: number;
      }
    | { readonly accuracy: 'unknown' } {
    return this.#usage !== undefined
      ? Object.freeze({ accuracy: 'measured', ...this.#usage })
      : Object.freeze({ accuracy: 'unknown' });
  }
  /** Private continuation metadata (Gemini extra_content, DeepSeek reasoning_content) for broker ContinuationState only. */
  getPrivateContinuation(): ChatCompletionPrivateContinuation {
    const extraContentByCallId: Record<string, unknown> = {};
    for (const call of this.#calls.values()) {
      if (call.extraContent !== undefined) {
        extraContentByCallId[call.id] = call.extraContent;
      }
    }
    return Object.freeze({
      extraContentByCallId: Object.freeze(extraContentByCallId),
      ...(this.#reasoningContent.length > 0 ? { reasoningContent: this.#reasoningContent } : {}),
    });
  }
  end<T>(policy: {
    validate: (toolId: string, args: unknown) => T;
    permitted: (toolId: string, args: T) => boolean;
    current: () => boolean;
  }): readonly AdmittedTool<T>[] {
    if (!this.#started || this.#terminal) throw new Error('Invalid adapter lifecycle');
    try {
      for (const event of this.#sse.end()) this.#event(event.event, event.data);
      if (!this.#done || !this.#finish) throw Error();
      this.#assembly.close();
      const tools = this.#assembly.admit(policy);
      this.#terminal = true;
      if (this.#usage !== undefined) {
        this.#emit({
          ...this.identity,
          version: 1,
          seq: this.#seq++,
          type: 'usage',
          accuracy: 'measured',
          inputTokens: this.#usage.inputTokens,
          outputTokens: this.#usage.outputTokens,
          totalTokens: this.#usage.totalTokens,
        });
      } else {
        this.#emit({
          ...this.identity,
          version: 1,
          seq: this.#seq++,
          type: 'usage',
          accuracy: 'unknown',
        });
      }
      this.#emit({
        ...this.identity,
        version: 1,
        seq: this.#seq++,
        type: 'terminal',
        status: 'completed',
      });
      return tools;
    } catch {
      this.#fail();
      throw new Error('Provider stream not admitted');
    }
  }
}
