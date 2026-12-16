import { z } from 'zod';
import { JOY_AGENT_ERROR_CODES } from './contracts.js';

export const JOY_CODE_PUBLIC_VERSION = 1 as const;
export const JOY_CODE_PUBLIC_MAX_BYTES = 512 * 1024;
const MAX_MESSAGES = 120;
const MAX_PARTS = 256;
// A terminal event advances the sequence and replaces the running status.
const TERMINAL_BYTE_RESERVE = 16;
const encoder = new TextEncoder();
const byteLength = (text: string): number => encoder.encode(text).byteLength;
const version = z.literal(JOY_CODE_PUBLIC_VERSION);
const id = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/);
const legacyId = z
  .string()
  .min(1)
  .max(128)
  .refine((value) => [...value].every((char) => char.charCodeAt(0) >= 32));
const timestamp = z.string().min(1).max(64);
const boundedText = (limit: number) =>
  z
    .string()
    .max(limit)
    .refine((value) => byteLength(value) <= limit);
const count = z.number().int().min(0).max(1_000_000_000);
const failureCode = z.enum([...JOY_AGENT_ERROR_CODES, 'legacy-failure']);
const change = z.enum(['timeline', 'text', 'caption', 'transition', 'motion', 'scene']);
const changes = z.array(change).min(1).max(16).readonly();
const mediaKind = z.enum(['image', 'video', 'audio', 'document']);
const mediaJobState = z.enum([
  'queued',
  'running',
  'downloading',
  'completed',
  'failed',
  'cancelled',
  'abandoned-locally',
  'timed-out',
]);
const part = <const Kind extends string, Shape extends z.ZodRawShape>(kind: Kind, shape: Shape) =>
  z.strictObject({ ...shape, version, kind: z.literal(kind) });

/** Public text and descriptions come from the host's sanctioned projection. */
const livePart = z
  .discriminatedUnion('kind', [
    part('summary', { text: boundedText(8192), elapsedMs: count.optional() }),
    part('text', { text: boundedText(24_000) }),
    part('tool-status', {
      callId: id,
      toolId: id,
      status: z.enum(['ready', 'running', 'completed', 'failed', 'cancelled']),
      elapsedMs: count.optional(),
    }),
    part('approval', {
      approvalId: id,
      callId: id,
      status: z.enum(['pending', 'approved', 'denied', 'expired', 'cancelled']),
    }),
    part('usage', {
      accuracy: z.enum(['reported', 'estimated', 'unknown']),
      inputTokens: count.optional(),
      outputTokens: count.optional(),
      totalTokens: count.optional(),
    }),
    part('media-reference', {
      referenceId: id,
      mediaKind,
    }),
    part('qc', {
      reportId: id,
      verdict: z.enum(['passed', 'warned', 'failed', 'unavailable']),
      findingCount: count,
    }),
    part('failure', { code: z.enum(JOY_AGENT_ERROR_CODES) }),
    part('receipt', { receiptId: id, operationCount: count, changes }),
  ])
  .superRefine((value, context) => {
    if (value.kind !== 'usage') return;
    const { accuracy, inputTokens, outputTokens, totalTokens } = value;
    const measured =
      inputTokens !== undefined || outputTokens !== undefined || totalTokens !== undefined;
    if (measured === (accuracy === 'unknown')) {
      context.addIssue({
        code: 'custom',
        message: 'Usage requires counters or an explicit unknown',
      });
    }
  })
  .readonly();

const publicPart = z.union([
  livePart,
  part('legacy-edit-receipt', { changes }).readonly(),
  part('legacy-media', {
    jobId: legacyId,
    mediaKind: z.enum(['image', 'video']),
    label: boundedText(600).optional(),
    state: mediaJobState.optional(),
    startedAt: timestamp.optional(),
    endedAt: timestamp.optional(),
  }).readonly(),
  part('legacy-failure', { code: failureCode }).readonly(),
]);

// A provider request can finish before the logical worker run settles.
const terminalStatus = z.enum(['completed', 'failed', 'cancelled', 'continued', 'interrupted']);
const attempt = z
  .strictObject({
    runId: id,
    attemptId: id,
    lastSequence: z
      .number()
      .int()
      .min(0)
      .max(MAX_PARTS + 1),
    status: z.enum(['running', ...terminalStatus.options]),
  })
  .readonly();

const message = z
  .strictObject({
    version,
    id: legacyId,
    role: z.enum(['assistant', 'user']),
    createdAt: timestamp,
    parts: z.array(publicPart).max(MAX_PARTS).readonly(),
    attempt: attempt.optional(),
  })
  .superRefine(({ role, parts, attempt }, context) => {
    if (
      attempt &&
      (role !== 'assistant' ||
        parts.some((part) => part.kind.startsWith('legacy-')) ||
        attempt.lastSequence !== parts.length + (attempt.status === 'running' ? 0 : 1))
    ) {
      context.addIssue({ code: 'custom', message: 'Invalid message attempt' });
    }
  })
  .readonly();

const scope = {
  version,
  projectId: z.string().min(1).max(256),
  sessionId: legacyId,
};
const session = z
  .strictObject({
    ...scope,
    messages: z.array(message).max(MAX_MESSAGES).readonly(),
  })
  .superRefine(({ messages }, context) => {
    const runs = new Map<string, { status: string; attempts: Set<string> }>();
    const messageIds = new Set<string>();
    const receipts = new Set<string>();
    for (const { id, parts, attempt } of messages) {
      const duplicateReceipt = parts.some((part) => {
        if (part.kind !== 'receipt') return false;
        if (receipts.has(part.receiptId)) return true;
        receipts.add(part.receiptId);
        return false;
      });
      if (messageIds.has(id) || duplicateReceipt) {
        context.addIssue({ code: 'custom', message: 'Duplicate message or receipt identity' });
        return;
      }
      messageIds.add(id);
      if (!attempt) continue;
      const run = runs.get(attempt.runId);
      if (
        (attempt.status === 'running' && messages.at(-1)?.id !== id) ||
        run?.status === 'completed' ||
        run?.attempts.has(attempt.attemptId)
      ) {
        context.addIssue({ code: 'custom', message: 'Invalid message attempt ownership' });
        return;
      }
      const attempts = run?.attempts ?? new Set<string>();
      attempts.add(attempt.attemptId);
      runs.set(attempt.runId, { status: attempt.status, attempts });
    }
  })
  .readonly();

const eventBinding = { ...scope, runId: id, attemptId: id };
const event = z
  .discriminatedUnion('type', [
    z.strictObject({
      ...eventBinding,
      type: z.literal('start'),
      sequence: z.literal(0),
      messageId: id,
      at: timestamp,
      userMessage: z
        .strictObject({ id, text: boundedText(24_000) })
        .readonly()
        .optional(),
    }),
    z.strictObject({
      ...eventBinding,
      type: z.literal('part'),
      sequence: z
        .number()
        .int()
        .min(1)
        .max(MAX_PARTS + 1),
      part: livePart,
    }),
    z.strictObject({
      ...eventBinding,
      type: z.literal('terminal'),
      sequence: z
        .number()
        .int()
        .min(1)
        .max(MAX_PARTS + 1),
      status: terminalStatus,
    }),
  ])
  .readonly();

export type JoyCodePublicPart = z.infer<typeof publicPart>;
export type JoyCodePublicMessage = z.infer<typeof message>;
export type JoyCodePublicSession = z.infer<typeof session>;
export type JoyCodePublicEvent = z.infer<typeof event>;

/** Apply byte bounds before schema parsing and report errors without input details. */
function parsePublicJson<Schema extends z.ZodType>(
  encoded: string,
  schema: Schema,
): z.output<Schema> {
  if (encoded.length > JOY_CODE_PUBLIC_MAX_BYTES || byteLength(encoded) > JOY_CODE_PUBLIC_MAX_BYTES)
    throw new Error('JOY_CODE_PUBLIC_LIMIT');
  let value: unknown;
  try {
    value = JSON.parse(encoded) as unknown;
  } catch {
    throw new Error('JOY_CODE_INVALID_PUBLIC_RECORD');
  }
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw new Error('JOY_CODE_INVALID_PUBLIC_RECORD');
  return parsed.data;
}

function fitsSessionBudget(value: JoyCodePublicSession): boolean {
  const reserve = value.messages.at(-1)?.attempt?.status === 'running' ? TERMINAL_BYTE_RESERVE : 0;
  return byteLength(JSON.stringify(value)) <= JOY_CODE_PUBLIC_MAX_BYTES - reserve;
}

export function parseJoyCodePublicPart(encoded: string): JoyCodePublicPart {
  return parsePublicJson(encoded, publicPart);
}

export function parseJoyCodePublicMessage(encoded: string): JoyCodePublicMessage {
  return parsePublicJson(encoded, message);
}

export function parseJoyCodePublicSession(encoded: string): JoyCodePublicSession {
  const parsed = parsePublicJson(encoded, session);
  if (!fitsSessionBudget(parsed)) throw new Error('JOY_CODE_PUBLIC_LIMIT');
  return parsed;
}

/** Bind or resume only with a host-authored start. Subsequent events are scoped to that attempt. */
export function parseJoyCodePublicEvent(encoded: string): JoyCodePublicEvent {
  return parsePublicJson(encoded, event);
}

export interface JoyCodePublicReduction {
  readonly status: 'applied' | 'duplicate' | 'stale' | 'gap' | 'conflict' | 'limit';
  readonly session: JoyCodePublicSession;
}

function admitMessages(
  current: JoyCodePublicSession,
  messages: JoyCodePublicMessage[],
): JoyCodePublicReduction {
  const next = Object.freeze({ ...current, messages: Object.freeze(messages) });
  if (messages.length > MAX_MESSAGES || !fitsSessionBudget(next))
    return { status: 'limit', session: current };
  return { status: 'applied', session: next };
}

/** Reduce previously parsed input. A start event is local host admission, never provider input. */
export function reduceJoyCodePublicSession(
  current: JoyCodePublicSession,
  input: JoyCodePublicEvent,
): JoyCodePublicReduction {
  if (current.projectId !== input.projectId || current.sessionId !== input.sessionId)
    return { status: 'stale', session: current };
  const last = current.messages.at(-1);
  const existing = current.messages.find(
    ({ attempt }) => attempt?.runId === input.runId && attempt.attemptId === input.attemptId,
  );
  // The committed content for this attempt/sequence wins over all redeliveries.
  if (existing?.attempt && input.sequence <= existing.attempt.lastSequence)
    return { status: 'duplicate', session: current };

  if (input.type === 'start') {
    if (last?.attempt?.status === 'running') return { status: 'conflict', session: current };
    if (
      current.messages.some(
        ({ attempt }) => attempt?.runId === input.runId && attempt.status === 'completed',
      )
    )
      return { status: 'conflict', session: current };
    const user = input.userMessage;
    if (
      user?.id === input.messageId ||
      current.messages.some(({ id }) => id === input.messageId || id === user?.id)
    )
      return { status: 'conflict', session: current };
    const messages = [...current.messages];
    if (user)
      messages.push(
        Object.freeze({
          version: input.version,
          id: user.id,
          role: 'user',
          createdAt: input.at,
          parts: Object.freeze([
            Object.freeze({ version: input.version, kind: 'text', text: user.text }),
          ]),
        }),
      );
    messages.push(
      Object.freeze({
        version: input.version,
        id: input.messageId,
        role: 'assistant',
        createdAt: input.at,
        parts: Object.freeze([]),
        attempt: Object.freeze({
          runId: input.runId,
          attemptId: input.attemptId,
          lastSequence: input.sequence,
          status: 'running',
        }),
      }),
    );
    return admitMessages(current, messages);
  }

  if (!last?.attempt || last !== existing || last.attempt.status !== 'running')
    return { status: 'stale', session: current };
  if (input.sequence !== last.attempt.lastSequence + 1) return { status: 'gap', session: current };
  if (input.type === 'part') {
    if (last.parts.length >= MAX_PARTS) return { status: 'limit', session: current };
    const part = input.part;
    if (
      part.kind === 'receipt' &&
      current.messages.some(({ parts }) =>
        parts.some((other) => other.kind === 'receipt' && other.receiptId === part.receiptId),
      )
    )
      return { status: 'conflict', session: current };
  }

  const next = Object.freeze({
    ...last,
    parts: input.type === 'part' ? Object.freeze([...last.parts, input.part]) : last.parts,
    attempt: Object.freeze({
      ...last.attempt,
      lastSequence: input.sequence,
      status: input.type === 'terminal' ? input.status : last.attempt.status,
    }),
  });
  return admitMessages(current, [...current.messages.slice(0, -1), next]);
}

/** Rebuild the public view in input order without performing the actions described by it. */
export function replayJoyCodePublicSession(
  base: JoyCodePublicSession,
  events: Iterable<JoyCodePublicEvent>,
): JoyCodePublicReduction {
  let current = base;
  for (const event of events) {
    const result = reduceJoyCodePublicSession(current, event);
    if (result.status !== 'applied' && result.status !== 'duplicate') return result;
    current = result.session;
  }
  return { status: 'applied', session: current };
}

const HISTORY_MAX_BYTES = 32 * 1024;
const HISTORY_MAX_MESSAGES = 24;
const HISTORY_MAX_TAIL = 8;
const history = z
  .strictObject({
    version,
    checkpoint: session,
    events: z.array(event).max(HISTORY_MAX_TAIL).readonly(),
    evictedMessageCount: count.optional(),
  })
  .readonly();

export type JoyCodePublicHistory = z.infer<typeof history>;

/** Validate the page at the session CAS boundary, including every tail event's ownership. */
export function readJoyCodePublicHistory(
  value: unknown,
  projectId: string,
  sessionId: string,
): JoyCodePublicSession | undefined {
  const parsed = history.safeParse(value);
  if (!parsed.success || byteLength(JSON.stringify(parsed.data)) > HISTORY_MAX_BYTES) return;
  const { checkpoint, events } = parsed.data;
  if (checkpoint.projectId !== projectId || checkpoint.sessionId !== sessionId) return;
  let current = checkpoint;
  for (const input of events) {
    const reduced = reduceJoyCodePublicSession(current, input);
    if (reduced.status !== 'applied') return;
    current = reduced.session;
  }
  if (current.messages.length <= HISTORY_MAX_MESSAGES) return current;
}

/**
 * Fold a bounded tail into the checkpoint as needed. Retention trims the oldest
 * settled public row and records the cumulative count in `evictedMessageCount`
 * (omitted when zero to keep zero-eviction serializations unchanged).
 */
export function appendJoyCodePublicHistory(
  prior: JoyCodePublicHistory | undefined,
  inputs: readonly JoyCodePublicEvent[],
): JoyCodePublicHistory | undefined {
  const first = inputs[0];
  if (first === undefined) return prior;
  let checkpoint = prior?.checkpoint ?? {
    version: first.version,
    projectId: first.projectId,
    sessionId: first.sessionId,
    messages: [],
  };
  let current = prior
    ? readJoyCodePublicHistory(prior, first.projectId, first.sessionId)
    : checkpoint;
  if (current === undefined) return;
  const priorEvicted = prior?.evictedMessageCount ?? 0;
  const events = [...(prior?.events ?? [])];
  const priorLength = events.length;
  for (const input of inputs) {
    const reduced = reduceJoyCodePublicSession(current, input);
    if (reduced.status === 'duplicate') continue;
    if (reduced.status !== 'applied') return;
    current = reduced.session;
    events.push(input);
  }
  if (events.length === priorLength) return prior;

  const buildPage = (
    nextCheckpoint: JoyCodePublicSession,
    nextEvents: readonly JoyCodePublicEvent[],
    evicted: number,
  ): JoyCodePublicHistory | undefined => {
    if (!Number.isSafeInteger(evicted) || evicted < 0 || evicted > 1_000_000_000) return;
    return evicted > 0
      ? {
          version: first.version,
          checkpoint: nextCheckpoint,
          events: nextEvents,
          evictedMessageCount: evicted,
        }
      : { version: first.version, checkpoint: nextCheckpoint, events: nextEvents };
  };

  const page = buildPage(checkpoint, events, priorEvicted);
  if (page === undefined) return;
  if (
    events.length <= HISTORY_MAX_TAIL &&
    current.messages.length <= HISTORY_MAX_MESSAGES &&
    byteLength(JSON.stringify(page)) <= HISTORY_MAX_BYTES
  )
    return page;
  let dropped = Math.max(0, current.messages.length - HISTORY_MAX_MESSAGES);
  checkpoint = { ...current, messages: current.messages.slice(-HISTORY_MAX_MESSAGES) };
  let folded = buildPage(checkpoint, [], priorEvicted + dropped);
  if (folded === undefined) return;
  while (byteLength(JSON.stringify(folded)) > HISTORY_MAX_BYTES) {
    if (checkpoint.messages.length <= 1) return;
    checkpoint = { ...checkpoint, messages: checkpoint.messages.slice(1) };
    dropped += 1;
    folded = buildPage(checkpoint, [], priorEvicted + dropped);
    if (folded === undefined) return;
  }
  return folded;
}
