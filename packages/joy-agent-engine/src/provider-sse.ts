/** Bounded incremental SSE decoder. EOF must follow a blank event terminator. */
export interface ProviderSseEvent {
  readonly event: string;
  readonly data: string;
}
export class ProviderSseDecoder {
  readonly #decoder = new TextDecoder('utf-8', { fatal: true });
  #bytes = 0;
  #line = '';
  #data: string[] = [];
  #event = '';
  #hasFields = false;
  #afterCR = false;
  #closed = false;
  constructor(
    readonly maxBytes = 2_097_152,
    readonly maxLineChars = 65_536,
  ) {
    if (
      !Number.isSafeInteger(maxBytes) ||
      maxBytes < 1 ||
      !Number.isSafeInteger(maxLineChars) ||
      maxLineChars < 1
    )
      throw new RangeError('Invalid stream limits');
  }
  push(bytes: Uint8Array): readonly ProviderSseEvent[] {
    if (this.#closed) throw new Error('Stream closed');
    this.#bytes += bytes.byteLength;
    if (this.#bytes > this.maxBytes) {
      this.#closed = true;
      throw new Error('Stream too large');
    }
    try {
      return this.#consume(this.#decoder.decode(bytes, { stream: true }));
    } catch (error) {
      this.#closed = true;
      throw error;
    }
  }
  end(): readonly ProviderSseEvent[] {
    if (this.#closed) throw new Error('Stream closed');
    this.#closed = true;
    const events = this.#consume(this.#decoder.decode());
    if (this.#line !== '' || this.#hasFields) throw new Error('Truncated SSE event');
    return events;
  }
  #consume(text: string): ProviderSseEvent[] {
    const result: ProviderSseEvent[] = [];
    for (const char of text) {
      if (this.#afterCR) {
        this.#afterCR = false;
        if (char === '\n') continue;
      }
      if (char === '\r' || char === '\n') {
        this.#flushLine(result);
        this.#afterCR = char === '\r';
        continue;
      }
      this.#line += char;
      if (this.#line.length > this.maxLineChars) throw new Error('SSE line too large');
    }
    return result;
  }
  #flushLine(result: ProviderSseEvent[]) {
    const line = this.#line;
    this.#line = '';
    if (line === '') {
      if (this.#data.length)
        result.push({
          event: this.#event || 'message',
          data: this.#data.join('\n'),
        });
      this.#data = [];
      this.#event = '';
      this.#hasFields = false;
      return;
    }
    if (line.startsWith(':')) return;
    const colon = line.indexOf(':');
    const field = colon < 0 ? line : line.slice(0, colon);
    let value = colon < 0 ? '' : line.slice(colon + 1);
    if (value.startsWith(' ')) value = value.slice(1);
    if (field === 'data') {
      this.#data.push(value);
      this.#hasFields = true;
    } else if (field === 'event') {
      this.#event = value;
      this.#hasFields = true;
    }
  }
}
