/** Provider adapters translate only verified protocol events into these private messages. */
export type PrivateProviderPart =
  | { readonly type: 'text'; readonly index: number; readonly text: string }
  | {
      readonly type: 'tool-start';
      readonly index: number;
      readonly callId: string;
      readonly toolId: string;
    }
  | {
      readonly type: 'tool-arguments';
      readonly index: number;
      readonly fragment: string;
    }
  | { readonly type: 'tool-end'; readonly index: number }
  | {
      readonly type: 'finish';
      readonly reason: 'success' | 'refusal' | 'quota' | 'truncated' | 'error';
    };
export interface AdmittedTool<T> {
  readonly callId: string;
  readonly toolId: string;
  readonly arguments: T;
}
type Pending = { callId: string; toolId: string; json: string; ended: boolean };
const toolIdPattern = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
/** Allows Kimi-style tool call IDs containing ':' (e.g. `functions.name:0`) while forbidding slashes/control chars. */
const callIdPattern = /^[A-Za-z0-9_.:-]{1,128}$/;
/** One attempt; no argument bytes escape before clean EOF and successful authorization. */
export class PrivateToolAssembly {
  #calls = new Map<number, Pending>();
  #indices = new Map<number, 'text' | 'tool'>();
  #ids = new Set<string>();
  #finished = false;
  #failed = false;
  #success = false;
  #closed = false;
  #consumed = false;
  #bytes = 0;
  constructor(
    readonly maxBytes = 1_048_576,
    readonly maxParts = 128,
  ) {
    if (
      !Number.isSafeInteger(maxBytes) ||
      maxBytes < 1 ||
      !Number.isSafeInteger(maxParts) ||
      maxParts < 1
    )
      throw new RangeError('Invalid assembly limits');
  }
  accept(part: PrivateProviderPart): void {
    try {
      this.#accept(part);
    } catch (error) {
      this.#failed = true;
      throw error;
    }
  }
  #accept(part: PrivateProviderPart): void {
    if (this.#closed || this.#finished || this.#failed)
      throw new Error('Invalid provider sequence');
    if (part.type === 'finish') {
      if (!['success', 'refusal', 'quota', 'truncated', 'error'].includes(part.reason))
        throw new Error('Invalid finish');
      this.#finished = true;
      this.#success = part.reason === 'success';
      return;
    }
    if (!Number.isSafeInteger(part.index) || part.index < 0 || part.index >= this.maxParts)
      throw new Error('Invalid block index');
    const existing = this.#indices.get(part.index);
    if (part.type === 'text') {
      if (existing === 'tool' || typeof part.text !== 'string')
        throw new Error('Invalid text block');
      this.#indices.set(part.index, 'text');
      this.#addBytes(part.text);
      return;
    }
    if (part.type === 'tool-start') {
      if (
        existing !== undefined ||
        typeof part.callId !== 'string' ||
        typeof part.toolId !== 'string' ||
        !callIdPattern.test(part.callId) ||
        !toolIdPattern.test(part.toolId) ||
        this.#ids.has(part.callId)
      )
        throw new Error('Invalid tool start');
      this.#ids.add(part.callId);
      this.#indices.set(part.index, 'tool');
      this.#calls.set(part.index, {
        callId: part.callId,
        toolId: part.toolId,
        json: '',
        ended: false,
      });
      return;
    }
    const call = this.#calls.get(part.index);
    if (!call || call.ended) throw new Error('Invalid tool block');
    if (part.type === 'tool-end') {
      call.ended = true;
      return;
    }
    if (part.type !== 'tool-arguments' || typeof part.fragment !== 'string')
      throw new Error('Invalid tool delta');
    this.#addBytes(part.fragment);
    call.json += part.fragment;
  }
  #addBytes(value: string) {
    this.#bytes += new TextEncoder().encode(value).length;
    if (this.#bytes > this.maxBytes) throw new Error('Assembly too large');
  }
  /** Called only after transport EOF; unsuccessful, incomplete or malformed attempts yield no tools. */
  close(): void {
    this.#closed = true;
    if (!this.#finished || !this.#success || [...this.#calls.values()].some((c) => !c.ended))
      this.#failed = true;
  }
  /** Atomic caller-side admission: synchronous schema, permission and revision checks before any result is returned. */
  admit<T>(options: {
    validate: (toolId: string, args: unknown) => T;
    permitted: (toolId: string, args: T) => boolean;
    current: () => boolean;
  }): readonly AdmittedTool<T>[] {
    if (!this.#closed || this.#failed || this.#consumed) throw new Error('Tool admission denied');
    this.#consumed = true;
    try {
      if (!options.current()) throw new Error('stale');
      const tools = [...this.#calls.entries()]
        .sort(([a], [b]) => a - b)
        .map(([, c]) => {
          const args = options.validate(c.toolId, JSON.parse(c.json));
          if (!options.permitted(c.toolId, args)) throw new Error('permission denied');
          return { callId: c.callId, toolId: c.toolId, arguments: args };
        });
      if (!options.current()) throw new Error('stale');
      return tools;
    } catch {
      this.#failed = true;
      throw new Error('Tool admission denied');
    } finally {
      this.#calls.clear();
    }
  }
}
