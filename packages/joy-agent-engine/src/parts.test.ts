import { describe, expect, it } from 'vitest';
import {
  JOY_CODE_PUBLIC_MAX_BYTES,
  appendJoyCodePublicHistory,
  parseJoyCodePublicEvent,
  parseJoyCodePublicMessage,
  parseJoyCodePublicPart,
  parseJoyCodePublicSession,
  readJoyCodePublicHistory,
  reduceJoyCodePublicSession,
  replayJoyCodePublicSession,
  type JoyCodePublicHistory,
} from './parts.js';

const scope = { version: 1, projectId: 'project', sessionId: 'session' };
const binding = { ...scope, runId: 'run', attemptId: 'attempt' };
const at = '2026-12-15T00:00:00.000Z';
const empty = () => parseJoyCodePublicSession(JSON.stringify({ ...scope, messages: [] }));
const readEvent = (input: object) =>
  parseJoyCodePublicEvent(JSON.stringify({ ...binding, ...input }));
const start = readEvent({
  type: 'start',
  sequence: 0,
  messageId: 'reply',
  at,
  userMessage: { id: 'prompt', text: 'این کلیپ را کوتاه کن' },
});
const reply = (sequence: number, part: object) =>
  readEvent({ type: 'part', sequence, part: { version: 1, ...part } });
const terminal = (sequence: number, status: string) =>
  readEvent({ type: 'terminal', sequence, status });

describe('public Joy Code reducer', () => {
  it('retains the newest public rows and replays its compacted checkpoint and bounded tail', () => {
    let history: JoyCodePublicHistory | undefined;
    for (let turn = 0; turn < 30; turn++) {
      const attemptScope = { runId: `run-${turn}`, attemptId: `attempt-${turn}` };
      const batch = [
        readEvent({ ...attemptScope, type: 'start', sequence: 0, messageId: `reply-${turn}`, at }),
        readEvent({
          ...attemptScope,
          type: 'part',
          sequence: 1,
          part: { version: 1, kind: 'text', text: `${turn}: ${'ر'.repeat(650)}` },
        }),
        readEvent({ ...attemptScope, type: 'terminal', sequence: 2, status: 'completed' }),
      ];
      history = appendJoyCodePublicHistory(history, batch);
      expect(history).toBeDefined();
      expect(appendJoyCodePublicHistory(history, batch)).toBe(history);
    }

    const stored = JSON.parse(JSON.stringify(history)) as JoyCodePublicHistory;
    const restored = readJoyCodePublicHistory(stored, scope.projectId, scope.sessionId);
    expect(stored.checkpoint.messages.length).toBeGreaterThan(0);
    expect(stored.events.length).toBeLessThanOrEqual(8);
    expect(restored?.messages.length).toBeLessThanOrEqual(24);
    expect(restored?.messages[0]?.id).not.toBe('reply-0');
    expect(restored?.messages.at(-1)).toMatchObject({
      id: 'reply-29',
      parts: [{ version: 1, kind: 'text', text: `29: ${'ر'.repeat(650)}` }],
      attempt: { status: 'completed', lastSequence: 2 },
    });
    expect(readJoyCodePublicHistory(stored, 'other-project', scope.sessionId)).toBeUndefined();
  });

  it('replays all sanctioned parts deterministically through a checkpoint', () => {
    const parts = [
      { kind: 'summary', text: 'Inspect duration', elapsedMs: 412 },
      { kind: 'text', text: 'کلیپ کوتاه شد 🎬' },
      { kind: 'tool-status', toolId: 'trim', callId: 'c1', status: 'completed', elapsedMs: 21 },
      { kind: 'approval', approvalId: 'a1', callId: 'c1', status: 'approved' },
      { kind: 'usage', accuracy: 'reported', inputTokens: 10, outputTokens: 20, totalTokens: 30 },
      { kind: 'media-reference', mediaKind: 'video', referenceId: 'clip-1' },
      { kind: 'qc', reportId: 'review', verdict: 'warned', findingCount: 1 },
      { kind: 'failure', code: 'JOY_AGENT_INVALID_TOOL' },
      { kind: 'receipt', receiptId: 'commit', operationCount: 1, changes: ['timeline'] },
    ];
    const events = [
      start,
      ...parts.map((part, index) => reply(index + 1, part)),
      terminal(10, 'completed'),
    ];
    const full = replayJoyCodePublicSession(empty(), events);
    const checkpoint = replayJoyCodePublicSession(empty(), events.slice(0, 5)).session;
    const restored = parseJoyCodePublicSession(JSON.stringify(checkpoint));
    const resumed = replayJoyCodePublicSession(restored, events);
    expect(full.status).toBe('applied');
    expect(full.session.messages[0]?.parts[0]?.kind).toBe('text');
    expect(full.session.messages[1]?.parts).toEqual(parts.map((part) => ({ version: 1, ...part })));
    expect(full.session.messages[1]?.attempt?.status).toBe('completed');
    expect(resumed.session).toEqual(full.session);
    expect(Object.isFrozen(resumed.session.messages[1]?.parts[8])).toBe(true);
    expect(replayJoyCodePublicSession(resumed.session, events).session).toBe(resumed.session);
  });

  it('only admits the next sequence from the active project, session, run and attempt', () => {
    const started = reduceJoyCodePublicSession(empty(), start).session;
    const first = reply(1, { kind: 'text', text: 'first' });
    const applied = reduceJoyCodePublicSession(started, first);
    for (const mismatch of [
      { projectId: 'other' },
      { sessionId: 'other' },
      { runId: 'other' },
      { attemptId: 'other' },
    ]) {
      expect(reduceJoyCodePublicSession(started, { ...first, ...mismatch })).toEqual({
        status: 'stale',
        session: started,
      });
    }
    expect(reduceJoyCodePublicSession(started, reply(2, { kind: 'text', text: 'first' }))).toEqual({
      status: 'gap',
      session: started,
    });
    expect(
      reduceJoyCodePublicSession(applied.session, reply(1, { kind: 'text', text: 'different' })),
    ).toEqual({ status: 'duplicate', session: applied.session });
    expect(applied.session.messages[1]?.parts).toEqual([
      { version: 1, kind: 'text', text: 'first' },
    ]);
  });

  it('rejects concurrent starts, permits a new attempt after a failed run and seals completed runs', () => {
    let source = reduceJoyCodePublicSession(empty(), start).session;
    const second = readEvent({
      type: 'start',
      sequence: 0,
      attemptId: 'retry',
      messageId: 'retry',
      at,
    });
    expect(reduceJoyCodePublicSession(source, second).status).toBe('conflict');
    source = reduceJoyCodePublicSession(source, terminal(1, 'failed')).session;
    source = reduceJoyCodePublicSession(source, second).session;
    expect(source.messages.at(-1)?.attempt?.attemptId).toBe('retry');
    expect(reduceJoyCodePublicSession(source, terminal(2, 'completed')).status).toBe('stale');
    const done = readEvent({
      type: 'terminal',
      sequence: 1,
      attemptId: 'retry',
      status: 'completed',
    });
    source = reduceJoyCodePublicSession(source, done).session;
    expect(
      reduceJoyCodePublicSession(
        source,
        readEvent({
          type: 'start',
          sequence: 0,
          attemptId: 'latest',
          messageId: 'latest',
          at,
        }),
      ).status,
    ).toBe('conflict');
    expect(
      reduceJoyCodePublicSession(
        source,
        readEvent({ type: 'terminal', sequence: 2, attemptId: 'retry', status: 'completed' }),
      ).status,
    ).toBe('stale');
  });

  it('rejects duplicate receipt identifiers across sequences and attempts', () => {
    const receipt = { kind: 'receipt', receiptId: 'applied', operationCount: 1, changes: ['text'] };
    const source = replayJoyCodePublicSession(empty(), [start, reply(1, receipt)]).session;
    expect(reduceJoyCodePublicSession(source, reply(2, receipt))).toEqual({
      status: 'conflict',
      session: source,
    });
    expect(reduceJoyCodePublicSession(source, terminal(2, 'completed')).status).toBe('applied');
  });

  it('ignores late redelivery from an earlier attempt interleaved into the active retry', () => {
    const first = reply(1, { kind: 'text', text: 'before retry' });
    const failed = terminal(2, 'failed');
    const retry = readEvent({
      type: 'start',
      sequence: 0,
      attemptId: 'retry',
      messageId: 'retry-reply',
      at,
    });
    const next = readEvent({
      type: 'part',
      sequence: 1,
      attemptId: 'retry',
      part: { version: 1, kind: 'text', text: 'after retry' },
    });
    const done = readEvent({
      type: 'terminal',
      sequence: 2,
      attemptId: 'retry',
      status: 'completed',
    });
    const replay = replayJoyCodePublicSession(empty(), [
      start,
      first,
      failed,
      retry,
      start,
      first,
      next,
      failed,
      first,
      done,
    ]);
    expect(replay.status).toBe('applied');
    expect(replay.session.messages.slice(1)).toEqual([
      {
        version: 1,
        id: 'reply',
        role: 'assistant',
        createdAt: at,
        parts: [{ version: 1, kind: 'text', text: 'before retry' }],
        attempt: { runId: 'run', attemptId: 'attempt', lastSequence: 2, status: 'failed' },
      },
      {
        version: 1,
        id: 'retry-reply',
        role: 'assistant',
        createdAt: at,
        parts: [{ version: 1, kind: 'text', text: 'after retry' }],
        attempt: { runId: 'run', attemptId: 'retry', lastSequence: 2, status: 'completed' },
      },
    ]);
  });

  it.each(['conflict', 'limit'] as const)(
    'replays through the accepted prefix and stops on %s',
    (failure) => {
      const text = { kind: 'text', text: 'x'.repeat(24000) };
      const receipt = {
        kind: 'receipt',
        receiptId: 'applied',
        operationCount: 1,
        changes: ['text'],
      };
      const prefix =
        failure === 'conflict'
          ? [reply(1, receipt)]
          : Array.from({ length: 21 }, (_, index) => reply(index + 1, text));
      const sequence = prefix.length + 1;
      const failing = reply(sequence, failure === 'conflict' ? receipt : text);
      const done = terminal(sequence, 'completed');
      function* recorded() {
        yield start;
        yield* prefix;
        yield failing;
        throw new Error('Replay read beyond the rejected event');
      }
      const replay = replayJoyCodePublicSession(empty(), recorded());
      expect(replay.status).toBe(failure);
      expect(replay.session.messages[1]?.parts).toHaveLength(prefix.length);
      expect(replay.session.messages[1]?.attempt?.lastSequence).toBe(prefix.length);
      expect(replay.session.messages[1]?.attempt?.status).toBe('running');
      const restored = parseJoyCodePublicSession(JSON.stringify(replay.session));
      expect(
        replayJoyCodePublicSession(restored, [done]).session.messages[1]?.attempt?.status,
      ).toBe('completed');
    },
  );

  it('rejects private payloads, malformed IDs, unknown versions and inconsistent checkpoints', () => {
    expect(() =>
      reply(1, { kind: 'summary', text: 'public', privateReasoning: 'opaque' }),
    ).toThrow();
    expect(() =>
      reply(1, {
        kind: 'tool-status',
        toolId: 'trim',
        callId: 'c1',
        status: 'running',
        rawArgs: {},
      }),
    ).toThrow();
    expect(() =>
      reply(1, { kind: 'approval', approvalId: 'C:/private', callId: 'c1', status: 'approved' }),
    ).toThrow();
    expect(() => reply(1, { kind: 'usage', accuracy: 'unknown', totalTokens: 1 })).toThrow();
    expect(() => readEvent({ type: 'terminal', status: 'completed', sequence: 0 })).toThrow();
    expect(() =>
      parseJoyCodePublicPart(JSON.stringify({ version: 2, kind: 'text', text: 'unknown' })),
    ).toThrow();
    expect(() =>
      parseJoyCodePublicMessage(
        JSON.stringify({
          version: 1,
          id: 'm',
          role: 'assistant',
          createdAt: at,
          parts: [{ version: 1, kind: 'text', text: 'visible', token: 'opaque' }],
        }),
      ),
    ).toThrow();
    const source = reduceJoyCodePublicSession(empty(), start).session;
    const running = source.messages[1];
    expect(() =>
      parseJoyCodePublicSession(
        JSON.stringify({ ...source, messages: [running, source.messages[0]] }),
      ),
    ).toThrow();
    expect(() =>
      parseJoyCodePublicSession(
        JSON.stringify({
          ...source,
          messages: [{ ...running, attempt: { ...running?.attempt, lastSequence: 26 } }],
        }),
      ),
    ).toThrow();
  });

  it('enforces Unicode size, part counts, and the total checkpoint budget with room to finish', () => {
    expect(() => reply(1, { kind: 'summary', text: 'ق'.repeat(4097) })).toThrow();
    const long = { kind: 'text', text: 'a'.repeat(24000) };
    let source = reduceJoyCodePublicSession(empty(), start).session;
    for (let seq = 1; seq <= 21; seq++) {
      const result = reduceJoyCodePublicSession(source, reply(seq, long));
      expect(result.status).toBe('applied');
      source = result.session;
    }
    expect(reduceJoyCodePublicSession(source, reply(22, long))).toEqual({
      status: 'limit',
      session: source,
    });
    expect(reduceJoyCodePublicSession(source, terminal(22, 'completed')).status).toBe('applied');
    expect(() => parseJoyCodePublicSession(' '.repeat(JOY_CODE_PUBLIC_MAX_BYTES + 1))).toThrow(
      'JOY_CODE_PUBLIC_LIMIT',
    );
    const short = { kind: 'text', text: 'a' };
    let capped = reduceJoyCodePublicSession(empty(), start).session;
    for (let seq = 1; seq <= 256; seq++) {
      capped = reduceJoyCodePublicSession(capped, reply(seq, short)).session;
    }
    expect(reduceJoyCodePublicSession(capped, reply(257, short)).status).toBe('limit');
    expect(reduceJoyCodePublicSession(capped, terminal(257, 'completed')).status).toBe('applied');
  });

  it('tracks cumulative evictedMessageCount on >8 event, >24 message, and >32KB folds while omitting it at zero', () => {
    // >8 events with <=24 messages and <=32KB folds without evicting: evictedMessageCount omitted.
    let zeroEviction: JoyCodePublicHistory | undefined;
    for (let turn = 0; turn < 3; turn++) {
      const attemptScope = { runId: `zero-run-${turn}`, attemptId: `zero-attempt-${turn}` };
      zeroEviction = appendJoyCodePublicHistory(zeroEviction, [
        readEvent({
          ...attemptScope,
          type: 'start',
          sequence: 0,
          messageId: `zero-reply-${turn}`,
          at,
        }),
        readEvent({
          ...attemptScope,
          type: 'part',
          sequence: 1,
          part: { version: 1, kind: 'text', text: `short-${turn}` },
        }),
        readEvent({ ...attemptScope, type: 'terminal', sequence: 2, status: 'completed' }),
      ]);
    }
    expect(zeroEviction).toBeDefined();
    expect(zeroEviction?.events).toHaveLength(0);
    expect(zeroEviction?.checkpoint.messages).toHaveLength(3);
    expect(zeroEviction?.evictedMessageCount).toBeUndefined();
    expect(Object.keys(zeroEviction!)).toEqual(['version', 'checkpoint', 'events']);
    expect(
      readJoyCodePublicHistory(zeroEviction, scope.projectId, scope.sessionId)?.messages,
    ).toHaveLength(3);

    // >24 messages: 30 messages total -> 6 oldest evicted cumulatively.
    let byCount: JoyCodePublicHistory | undefined;
    for (let turn = 0; turn < 30; turn++) {
      const attemptScope = { runId: `count-run-${turn}`, attemptId: `count-attempt-${turn}` };
      byCount = appendJoyCodePublicHistory(byCount, [
        readEvent({
          ...attemptScope,
          type: 'start',
          sequence: 0,
          messageId: `count-reply-${turn}`,
          at,
        }),
        readEvent({
          ...attemptScope,
          type: 'part',
          sequence: 1,
          part: { version: 1, kind: 'text', text: `msg-${turn}` },
        }),
        readEvent({ ...attemptScope, type: 'terminal', sequence: 2, status: 'completed' }),
      ]);
    }
    expect(byCount?.evictedMessageCount).toBe(6);
    expect(byCount?.checkpoint.messages).toHaveLength(24);
    expect(
      readJoyCodePublicHistory(byCount, scope.projectId, scope.sessionId)?.messages.map(
        (m) => m.id,
      ),
    ).toEqual(Array.from({ length: 24 }, (_, idx) => `count-reply-${idx + 6}`));

    // Subsequent fold increments evictedMessageCount cumulatively.
    const nextScope = { runId: 'count-run-30', attemptId: 'count-attempt-30' };
    const afterOneMore = appendJoyCodePublicHistory(byCount, [
      readEvent({ ...nextScope, type: 'start', sequence: 0, messageId: 'count-reply-30', at }),
      readEvent({
        ...nextScope,
        type: 'part',
        sequence: 1,
        part: { version: 1, kind: 'text', text: 'msg-30' },
      }),
      readEvent({ ...nextScope, type: 'terminal', sequence: 2, status: 'completed' }),
    ]);
    expect(afterOneMore?.evictedMessageCount).toBe(7);
    expect(
      readJoyCodePublicHistory(afterOneMore, scope.projectId, scope.sessionId)?.messages.at(-1)?.id,
    ).toBe('count-reply-30');

    // >32KB byte budget trim: each message ~8KB, 6 messages (~48KB) must trim oldest to fit <=32KB.
    let byBytes: JoyCodePublicHistory | undefined;
    for (let turn = 0; turn < 6; turn++) {
      const attemptScope = { runId: `byte-run-${turn}`, attemptId: `byte-attempt-${turn}` };
      byBytes = appendJoyCodePublicHistory(byBytes, [
        readEvent({
          ...attemptScope,
          type: 'start',
          sequence: 0,
          messageId: `byte-reply-${turn}`,
          at,
        }),
        readEvent({
          ...attemptScope,
          type: 'part',
          sequence: 1,
          part: { version: 1, kind: 'text', text: `b${turn}-` + 'x'.repeat(8000) },
        }),
        readEvent({ ...attemptScope, type: 'terminal', sequence: 2, status: 'completed' }),
      ]);
    }
    expect(byBytes).toBeDefined();
    expect(new TextEncoder().encode(JSON.stringify(byBytes)).byteLength).toBeLessThanOrEqual(
      32 * 1024,
    );
    const remainingBytesMessages = byBytes!.checkpoint.messages.length;
    expect(remainingBytesMessages).toBeLessThan(6);
    expect(byBytes!.evictedMessageCount).toBe(6 - remainingBytesMessages);
    expect(readJoyCodePublicHistory(byBytes, scope.projectId, scope.sessionId)).toBeDefined();

    // readJoyCodePublicHistory rejects invalid evictedMessageCount values.
    expect(
      readJoyCodePublicHistory(
        { ...byBytes, evictedMessageCount: -1 },
        scope.projectId,
        scope.sessionId,
      ),
    ).toBeUndefined();
    expect(
      readJoyCodePublicHistory(
        { ...byBytes, evictedMessageCount: 1.5 },
        scope.projectId,
        scope.sessionId,
      ),
    ).toBeUndefined();
  });
});
