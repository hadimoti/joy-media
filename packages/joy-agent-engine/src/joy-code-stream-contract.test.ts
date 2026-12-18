import { describe, expect, it, vi } from 'vitest';
import {
  admitJoyCodeStreamEvent,
  JOY_CODE_STREAM_VERSION,
  parseJoyCodeStreamCommand,
  parseJoyCodeStreamEvent,
  type JoyCodeStreamIdentity,
} from './joy-code-stream-contract.js';

const identity: JoyCodeStreamIdentity = {
  pageId: 'page-1',
  windowGeneration: 'generation-1',
  projectId: 'project-1',
  sessionId: 'session-1',
  runId: 'run-1',
  attemptId: 'attempt-1',
  requestId: 'request-1',
};
const base = { version: JOY_CODE_STREAM_VERSION, ...identity, seq: 0 };

describe('JOY Code stream contract', () => {
  it('parses start and cancel commands and all public event variants', () => {
    for (const type of ['start', 'cancel'] as const) {
      expect(parseJoyCodeStreamCommand({ ...base, type })).toEqual({ ...base, type });
    }
    const payloads = [
      { type: 'accepted', capability: 'streaming' },
      { type: 'accepted', capability: 'buffered' },
      { type: 'part', partId: 'part-1', kind: 'text', text: 'سلام' },
      { type: 'part', partId: 'part-2', kind: 'summary', text: 'Summary' },
      { type: 'tool-ready', callId: 'call-1', toolId: 'inspect' },
      { type: 'usage', accuracy: 'measured', inputTokens: 2, outputTokens: 3, totalTokens: 5 },
      { type: 'usage', accuracy: 'estimated', inputTokens: 10, outputTokens: 4, totalTokens: 14 },
      { type: 'usage', accuracy: 'unknown' },
      { type: 'approval', callId: 'call-1', approvalId: 'approval-1' },
      { type: 'terminal', status: 'completed' },
      { type: 'terminal', status: 'cancelled' },
      { type: 'terminal', status: 'failed', code: 'JOY_AGENT_ABORTED' },
    ];
    for (const payload of payloads) {
      expect(parseJoyCodeStreamEvent({ ...base, ...payload })).toEqual({ ...base, ...payload });
    }
  });

  it('binds every sender and attempt identity and admits exactly the next sequence', () => {
    const event = { ...base, type: 'accepted', capability: 'streaming' };
    expect(admitJoyCodeStreamEvent(event, identity, -1)).toEqual(event);
    for (const key of Object.keys(identity) as Array<keyof JoyCodeStreamIdentity>) {
      expect(() => admitJoyCodeStreamEvent({ ...event, [key]: 'foreign' }, identity, -1)).toThrow(
        'JOY_CODE_STALE_STREAM_MESSAGE',
      );
    }
    for (const seq of [0, 2, 100]) {
      expect(() => admitJoyCodeStreamEvent({ ...event, seq }, identity, 0)).toThrow(
        'JOY_CODE_STALE_STREAM_MESSAGE',
      );
    }
  });

  it('rejects malformed, oversized and private fields', () => {
    const part = { ...base, type: 'part', partId: 'part-1', kind: 'text', text: 'ok' };
    expect(parseJoyCodeStreamEvent({ ...part, text: 'a'.repeat(8192) })).toBeDefined();
    for (const value of [
      null,
      [],
      {},
      { ...part, version: 2 },
      { ...part, seq: -1 },
      { ...part, seq: 0.5 },
      { ...part, pageId: 'a'.repeat(129) },
      { ...part, partId: '' },
      { ...part, text: 'a'.repeat(8193) },
      { ...part, kind: 'reasoning' },
      { ...part, reasoning: 'private' },
      { ...part, arguments: '{}' },
      { ...base, type: 'tool-ready', callId: 'call-1', toolId: 'inspect', arguments: '{}' },
      { ...base, type: 'usage', inputTokens: 2, outputTokens: 3, totalTokens: 5 },
      {
        ...base,
        type: 'usage',
        accuracy: 'measured',
        inputTokens: -1,
        outputTokens: 0,
        totalTokens: 0,
      },
      { ...base, type: 'usage', accuracy: 'measured' },
      {
        ...base,
        type: 'usage',
        accuracy: 'unknown',
        inputTokens: 0,
        outputTokens: 0,
        totalTokens: 0,
      },
      { ...base, type: 'terminal', status: 'failed', code: 'unknown' },
      { ...base, type: 'accepted', capability: 'unknown' },
    ]) {
      expect(() => parseJoyCodeStreamEvent(value)).toThrow('JOY_CODE_INVALID_STREAM_MESSAGE');
    }
    expect(() => parseJoyCodeStreamCommand({ ...base, type: 'start', raw: 'private' })).toThrow(
      'JOY_CODE_INVALID_STREAM_MESSAGE',
    );
    expect(() => parseJoyCodeStreamCommand({ ...base, type: 'accepted' })).toThrow();
  });
});

describe('public message ownership and bounds', () => {
  it('returns frozen owned plain values and never invokes accessors', () => {
    const input = { ...base, type: 'part', partId: 'part-1', kind: 'text', text: 'hello' };
    const parsed = parseJoyCodeStreamEvent(input);
    input.text = 'changed';
    expect(parsed).toMatchObject({ text: 'hello' });
    expect(Object.getPrototypeOf(parsed)).toBe(Object.prototype);
    expect(Object.isFrozen(parsed)).toBe(true);
    const getter = vi.fn(() => 'hello');
    const accessor = Object.defineProperty({ ...input }, 'text', { enumerable: true, get: getter });
    expect(() => parseJoyCodeStreamEvent(accessor)).toThrow('JOY_CODE_INVALID_STREAM_MESSAGE');
    expect(getter).not.toHaveBeenCalled();
    expect(() =>
      parseJoyCodeStreamEvent(Object.assign(Object.create({ extra: 1 }), input)),
    ).toThrow('JOY_CODE_INVALID_STREAM_MESSAGE');
    expect(() => parseJoyCodeStreamEvent({ ...input, [Symbol('private')]: 1 })).toThrow();
    const command = parseJoyCodeStreamCommand({ ...base, type: 'start' });
    expect(Object.isFrozen(command)).toBe(true);
  });

  it('rejects invalid prior sequences and bindings while allowing separate namespaces', () => {
    const event = { ...base, type: 'accepted', capability: 'streaming' };
    for (const previous of [NaN, Infinity, -2, -1.5, 1_000_000_000]) {
      expect(() => admitJoyCodeStreamEvent(event, identity, previous)).toThrow(
        'JOY_CODE_INVALID_STREAM_MESSAGE',
      );
    }
    const shared = { ...identity, attemptId: identity.runId };
    expect(admitJoyCodeStreamEvent({ ...event, ...shared }, shared, -1)).toBeDefined();
    expect(
      parseJoyCodeStreamEvent({
        ...base,
        type: 'part',
        partId: identity.runId,
        kind: 'text',
        text: 'x',
      }),
    ).toBeDefined();
    expect(
      parseJoyCodeStreamEvent({
        ...base,
        type: 'approval',
        callId: 'call-1',
        approvalId: 'call-1',
      }),
    ).toBeDefined();
    expect(() => admitJoyCodeStreamEvent(event, { ...identity, runId: '' }, -1)).toThrow();
    const getter = vi.fn(() => identity.runId);
    const binding = Object.defineProperty({ ...identity }, 'runId', {
      enumerable: true,
      get: getter,
    });
    expect(() => admitJoyCodeStreamEvent(event, binding, -1)).toThrow();
    expect(getter).not.toHaveBeenCalled();
  });

  it('bounds text by UTF-8 bytes for Persian and supplementary characters', () => {
    const part = { ...base, type: 'part', partId: 'part-1', kind: 'text' };
    for (const text of ['س'.repeat(4096), '😀'.repeat(2048)]) {
      expect(new TextEncoder().encode(text)).toHaveLength(8192);
      expect(parseJoyCodeStreamEvent({ ...part, text })).toMatchObject({ text });
      expect(() => parseJoyCodeStreamEvent({ ...part, text: text + 'x' })).toThrow();
    }
  });
});
