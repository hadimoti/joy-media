import {
  JOY_AGENT_ERROR_CODES,
  JOY_AGENT_USAGE_ACCURACIES,
  type JoyAgentErrorCode,
  type JoyAgentUsageAccuracy,
} from './contracts.js';

export const JOY_CODE_STREAM_VERSION = 1 as const;
export type JoyCodeStreamCapability = 'streaming' | 'buffered';

/** Identifies the originating host scope and one attempt within a logical run. */
export interface JoyCodeStreamIdentity {
  readonly pageId: string;
  readonly windowGeneration: string;
  readonly projectId: string;
  readonly sessionId: string;
  readonly runId: string;
  readonly attemptId: string;
  readonly requestId: string;
}

type Envelope = JoyCodeStreamIdentity & {
  readonly version: typeof JOY_CODE_STREAM_VERSION;
  readonly seq: number;
};

export type JoyCodeStreamCommand = Envelope &
  ({ readonly type: 'start' } | { readonly type: 'cancel' });

export type JoyCodeStreamEvent = Envelope &
  (
    | { readonly type: 'accepted'; readonly capability: JoyCodeStreamCapability }
    | {
        readonly type: 'part';
        readonly partId: string;
        readonly kind: 'text' | 'summary';
        readonly text: string;
      }
    | { readonly type: 'tool-ready'; readonly callId: string; readonly toolId: string }
    | {
        readonly type: 'usage';
        readonly accuracy: JoyAgentUsageAccuracy;
        readonly inputTokens?: number;
        readonly outputTokens?: number;
        readonly totalTokens?: number;
      }
    | { readonly type: 'approval'; readonly callId: string; readonly approvalId: string }
    | { readonly type: 'terminal'; readonly status: 'completed' | 'cancelled' }
    | { readonly type: 'terminal'; readonly status: 'failed'; readonly code: JoyAgentErrorCode }
  );

export interface JoyCodeStreamCancelAck {
  readonly version: typeof JOY_CODE_STREAM_VERSION;
  readonly match: 'active' | 'settled' | 'unknown';
  readonly abortDispatched: boolean;
}

/** Subscribe before start. Dispose removes the listener and is safe to call repeatedly.
 * Cancellation requests termination of this attempt. Disposal alone does not cancel it.
 */
export interface JoyCodeStreamPort {
  subscribe(listener: (event: JoyCodeStreamEvent) => void): () => void;
  start(command: Extract<JoyCodeStreamCommand, { type: 'start' }>): Promise<void>;
  cancel(
    command: Extract<JoyCodeStreamCommand, { type: 'cancel' }>,
  ): Promise<JoyCodeStreamCancelAck | void>;
}

const identityKeys = [
  'pageId',
  'windowGeneration',
  'projectId',
  'sessionId',
  'runId',
  'attemptId',
  'requestId',
] as const;
const safeId = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const safeCallId = /^[A-Za-z0-9_.:-]{1,128}$/;
const id = (v: unknown): v is string => typeof v === 'string' && safeId.test(v);
const callId = (v: unknown): v is string => typeof v === 'string' && safeCallId.test(v);
const count = (v: unknown): v is number =>
  typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 && v <= 1_000_000_000;
const invalid = (): never => {
  throw new Error('JOY_CODE_INVALID_STREAM_MESSAGE');
};

// Read data properties only. Snapshot before validation so the returned value
// cannot change through caller mutation or an accessor.
function snapshot(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return invalid();
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) return invalid();
  const copy: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
  for (const key of Reflect.ownKeys(value)) {
    if (typeof key !== 'string' || key === '__proto__') return invalid();
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (!descriptor || !descriptor.enumerable || !('value' in descriptor)) return invalid();
    Object.defineProperty(copy, key, {
      value: descriptor.value,
      enumerable: true,
      configurable: true,
      writable: true,
    });
  }
  return copy;
}

function validIdentity(v: Record<string, unknown>): boolean {
  return identityKeys.every((key) => id(v[key]));
}

function parseEnvelope(value: unknown): Record<string, unknown> {
  const v = snapshot(value);
  if (v.version !== JOY_CODE_STREAM_VERSION || !count(v.seq) || !validIdentity(v)) return invalid();
  return v;
}

function keys(v: Record<string, unknown>, extra: readonly string[]): void {
  const allowed = new Set<string>(['version', 'seq', 'type', ...identityKeys, ...extra]);
  if (Object.keys(v).some((key) => !allowed.has(key))) invalid();
}

/** Parse only public, bounded fields. Provider reasoning and tool arguments are never accepted. */
export function parseJoyCodeStreamEvent(value: unknown): JoyCodeStreamEvent {
  const v = parseEnvelope(value);
  switch (v.type) {
    case 'accepted':
      keys(v, ['capability']);
      if (v.capability !== 'streaming' && v.capability !== 'buffered') return invalid();
      break;
    case 'part':
      keys(v, ['partId', 'kind', 'text']);
      if (
        !id(v.partId) ||
        (v.kind !== 'text' && v.kind !== 'summary') ||
        typeof v.text !== 'string' ||
        v.text.length > 8192 ||
        new TextEncoder().encode(v.text).length > 8192
      )
        return invalid();
      break;
    case 'tool-ready':
      keys(v, ['callId', 'toolId']);
      if (!callId(v.callId) || !id(v.toolId)) return invalid();
      break;
    case 'usage': {
      keys(v, ['accuracy', 'inputTokens', 'outputTokens', 'totalTokens']);
      if (!JOY_AGENT_USAGE_ACCURACIES.includes(v.accuracy as JoyAgentUsageAccuracy))
        return invalid();
      const hasInput = v.inputTokens !== undefined;
      const hasOutput = v.outputTokens !== undefined;
      const hasTotal = v.totalTokens !== undefined;
      if (v.accuracy === 'unknown') {
        if (hasInput || hasOutput || hasTotal) return invalid();
      } else {
        if (
          (!hasInput && !hasOutput && !hasTotal) ||
          (hasInput && !count(v.inputTokens)) ||
          (hasOutput && !count(v.outputTokens)) ||
          (hasTotal && !count(v.totalTokens))
        )
          return invalid();
      }
      break;
    }
    case 'approval':
      keys(v, ['callId', 'approvalId']);
      if (!callId(v.callId) || !id(v.approvalId)) return invalid();
      break;
    case 'terminal':
      if (v.status === 'failed') {
        keys(v, ['status', 'code']);
        if (!JOY_AGENT_ERROR_CODES.includes(v.code as JoyAgentErrorCode)) return invalid();
      } else {
        keys(v, ['status']);
        if (v.status !== 'completed' && v.status !== 'cancelled') return invalid();
      }
      break;
    default:
      return invalid();
  }
  return Object.freeze({ ...v }) as unknown as JoyCodeStreamEvent;
}

export function parseJoyCodeStreamCommand(value: unknown): JoyCodeStreamCommand {
  const v = parseEnvelope(value);
  keys(v, []);
  if (v.type !== 'start' && v.type !== 'cancel') return invalid();
  return Object.freeze({ ...v }) as unknown as JoyCodeStreamCommand;
}

export function parseJoyCodeStreamCancelAck(value: unknown): JoyCodeStreamCancelAck | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const v = value as Record<string, unknown>;
  if (
    v.version !== JOY_CODE_STREAM_VERSION ||
    (v.match !== 'active' && v.match !== 'settled' && v.match !== 'unknown') ||
    typeof v.abortDispatched !== 'boolean'
  ) {
    return undefined;
  }
  return Object.freeze({
    version: JOY_CODE_STREAM_VERSION,
    match: v.match,
    abortDispatched: v.abortDispatched,
  });
}

/** Admit exactly the next event for the authenticated sender's already-bound attempt. */
export function admitJoyCodeStreamEvent(
  value: unknown,
  expected: JoyCodeStreamIdentity,
  previousSeq: number,
): JoyCodeStreamEvent {
  const event = parseJoyCodeStreamEvent(value);
  const binding = snapshot(expected);
  if (
    !validIdentity(binding) ||
    Object.keys(binding).some(
      (key) => !identityKeys.includes(key as (typeof identityKeys)[number]),
    ) ||
    !Number.isSafeInteger(previousSeq) ||
    previousSeq < -1 ||
    previousSeq >= 1_000_000_000
  )
    return invalid();
  if (!identityKeys.every((key) => event[key] === binding[key]) || event.seq !== previousSeq + 1)
    throw new Error('JOY_CODE_STALE_STREAM_MESSAGE');
  return event;
}
