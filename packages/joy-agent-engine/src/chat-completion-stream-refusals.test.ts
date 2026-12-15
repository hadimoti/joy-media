import { describe, expect, it, vi } from 'vitest';
import { ChatCompletionStreamAdapter } from './chat-completion-stream-adapter.js';

const identity = {
  pageId: 'p',
  windowGeneration: 'w',
  projectId: 'p',
  sessionId: 's',
  runId: 'r',
  attemptId: 'a',
  requestId: 'q',
};
const frame = (delta: unknown, finish_reason: string | null = null) =>
  'data: ' + JSON.stringify({ choices: [{ index: 0, delta, finish_reason }] }) + '\n\n';
const start = frame({
  tool_calls: [
    { index: 0, id: 'call', type: 'function', function: { name: 'edit', arguments: '{"x":' } },
  ],
});
const tail = frame({ tool_calls: [{ index: 0, function: { arguments: '1}' } }] });
const done = 'data: [DONE]\n\n';
const policy = {
  validate: (_id: string, value: unknown) => value,
  permitted: () => true,
  current: () => true,
};
const push = (adapter: ChatCompletionStreamAdapter, data: string) =>
  adapter.push(new TextEncoder().encode(data));

describe('chat completion refused attempts', () => {
  it.each([
    ['quota error', 'data: {"error":{"code":"insufficient_quota"}}\n\n'],
    ['refusal delta', frame({ refusal: 'Denied' })],
    ['done without finish', start + tail + done],
    ['stop with tools', start + tail + frame({}, 'stop') + done],
    ['tools finish without calls', frame({}, 'tool_calls') + done],
    ['length finish', start + tail + frame({}, 'length') + done],
    [
      'changed call id',
      start + frame({ tool_calls: [{ index: 0, id: 'other', function: { arguments: '1}' } }] }),
    ],
    [
      'changed tool name',
      start + frame({ tool_calls: [{ index: 0, function: { name: 'other', arguments: '1}' } }] }),
    ],
    [
      'duplicate id at another index',
      start + frame({ tool_calls: [{ index: 1, id: 'call', function: { name: 'edit' } }] }),
    ],
    ['data after done', start + tail + frame({}, 'tool_calls') + done + frame({ content: 'late' })],
  ])('rejects %s without exposing arguments', (_label, data) => {
    const events: unknown[] = [];
    const adapter = new ChatCompletionStreamAdapter(identity, (event) => events.push(event));
    adapter.start();
    expect(() => push(adapter, data)).toThrow();
    expect(() => adapter.end(policy)).toThrow();
    expect(events).toHaveLength(2);
    expect(events[1]).toMatchObject({ type: 'terminal', status: 'failed' });
    expect(JSON.stringify(events)).not.toContain('arguments');
  });

  it.each([
    ['missing done', start + tail + frame({}, 'tool_calls')],
    ['partial event', start + 'data: {"choices":'],
    ['partial UTF-8', start],
    ['incomplete JSON arguments', start + frame({}, 'tool_calls') + done],
  ])('rejects %s at EOF', (label, data) => {
    const events: unknown[] = [];
    const adapter = new ChatCompletionStreamAdapter(identity, (event) => events.push(event));
    adapter.start();
    push(adapter, data);
    if (label === 'partial UTF-8') adapter.push(Uint8Array.of(0xd8));
    expect(() => adapter.end(policy)).toThrow();
    expect(events[1]).toMatchObject({ type: 'terminal', status: 'failed' });
  });

  it('refuses admission after cancellation invalidates the current attempt', () => {
    const validate = vi.fn(policy.validate);
    const adapter = new ChatCompletionStreamAdapter(identity, () => undefined);
    adapter.start();
    push(adapter, start + tail + frame({}, 'tool_calls') + done);
    expect(() => adapter.end({ ...policy, validate, current: () => false })).toThrow();
    expect(validate).not.toHaveBeenCalled();
  });
});
