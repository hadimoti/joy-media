/**
 * The check that a text holds a credential (PLAN-v4 §6b). The broker runs it on the replies and the model values it
 * returns, and the ChatGPT sign-in runs it on the model it saves, so both refuse a credential the same way.
 */

/** How deep a string that holds JSON is searched. Past it, a string that parses is refused. */
const MAX_NESTED_JSON = 8;

/**
 * True when the key shows in the reply: in its text, in a JSON string, or in a string that is itself
 * JSON, such as a tool call's arguments. JSON escapes do not hide it (PLAN-v4 §6b).
 */
export function holdsCredential(reply: string, key: string): boolean {
  return textHoldsKey(reply, key, 0);
}

function textHoldsKey(text: string, key: string, depth: number): boolean {
  if (text.includes(key)) return true;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return false;
  }
  return valueHoldsKey(parsed, key, depth);
}

function valueHoldsKey(value: unknown, key: string, depth: number): boolean {
  if (typeof value === 'string') {
    if (value.includes(key)) return true;
    // Only a string with a backslash can hide the key behind a JSON escape.
    if (!value.includes('\\')) return false;
    if (depth >= MAX_NESTED_JSON) return isJsonText(value);
    return textHoldsKey(value, key, depth + 1);
  }
  if (Array.isArray(value)) return value.some((item) => valueHoldsKey(item, key, depth));
  if (typeof value === 'object' && value !== null) {
    // A property name is a string too: it can hold JSON, escapes and all.
    return Object.entries(value).some(
      ([name, item]) => valueHoldsKey(name, key, depth) || valueHoldsKey(item, key, depth),
    );
  }
  return false;
}

/**
 * Thrown by the streaming credential screener before a single character of a leaked secret
 * can be published to the renderer or public event stream (6A-04).
 */
export class CredentialLeakError extends Error {
  constructor() {
    super('The provider reply was refused: it contained a credential.');
    this.name = 'CredentialLeakError';
  }
}

export interface StreamingCredentialScreener {
  push(text: string): string;
  flush(): string;
}

/**
 * Incremental credential screener for authenticated streams (6A-04). Holds back at most the
 * trailing lookahead required to detect any secret split across SSE chunks (including JSON-escaped
 * variants) and throws `CredentialLeakError` before releasing any leaked character.
 */
export function createStreamingCredentialScreener(
  secrets: readonly string[],
): StreamingCredentialScreener {
  const active = secrets.filter((secret) => secret.length > 0);
  if (active.length === 0) {
    return {
      push: (text: string) => text,
      flush: () => '',
    };
  }
  const maxSecretLength = active.reduce((max, secret) => Math.max(max, secret.length), 0);
  let pending = '';

  const assertSafe = (candidate: string): void => {
    for (const secret of active) {
      if (holdsCredential(candidate, secret)) throw new CredentialLeakError();
    }
  };

  return {
    push(text: string): string {
      if (text.length === 0) return '';
      pending += text;
      assertSafe(pending);
      const hold = trailingHoldLength(pending, active, maxSecretLength);
      if (hold === 0) {
        const out = pending;
        pending = '';
        return out;
      }
      const splitAt = pending.length - hold;
      const out = pending.slice(0, splitAt);
      pending = pending.slice(splitAt);
      return out;
    },
    flush(): string {
      if (pending.length === 0) return '';
      assertSafe(pending);
      const out = pending;
      pending = '';
      return out;
    },
  };
}

function trailingHoldLength(
  text: string,
  secrets: readonly string[],
  maxSecretLength: number,
): number {
  let hold = 0;
  for (const secret of secrets) {
    const max = Math.min(text.length, secret.length - 1);
    for (let len = max; len > hold; len -= 1) {
      if (text.endsWith(secret.slice(0, len))) {
        hold = len;
        break;
      }
    }
  }
  // If a trailing backslash escape window could encode part of a secret, retain enough characters
  // to catch `\uXXXX`-escaped splits across chunks without stalling normal prose.
  const escapeIndex = text.lastIndexOf('\\');
  if (escapeIndex >= 0) {
    const tailFromEscape = text.length - escapeIndex;
    const maxEscapeWindow = maxSecretLength * 6;
    if (tailFromEscape < maxEscapeWindow) {
      hold = Math.max(hold, Math.min(text.length, tailFromEscape));
    }
  }
  return hold;
}

function isJsonText(text: string): boolean {
  try {
    JSON.parse(text);
    return true;
  } catch {
    return false;
  }
}
