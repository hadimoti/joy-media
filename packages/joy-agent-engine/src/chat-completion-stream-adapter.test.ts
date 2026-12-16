import { it, expect } from 'vitest';
import { ChatCompletionStreamAdapter } from './chat-completion-stream-adapter.js';
it('admits only after a complete mapped chat-completion and keeps arguments out of public events', () => {
  const events: unknown[] = [];
  const id = {
    pageId: 'p',
    windowGeneration: 'w',
    projectId: 'p',
    sessionId: 's',
    runId: 'r',
    attemptId: 'a',
    requestId: 'q',
  };
  const adapter = new ChatCompletionStreamAdapter(id, (e) => events.push(e));
  adapter.start();
  const frames = [
    { choices: [{ index: 0, delta: { role: 'assistant', content: '' }, finish_reason: null }] },
    {
      choices: [
        {
          index: 0,
          delta: {
            content: 'سلام',
            tool_calls: [
              {
                index: 0,
                id: 'call',
                type: 'function',
                function: { name: 'edit', arguments: '{"x":' },
              },
            ],
          },
          finish_reason: null,
        },
      ],
    },
    {
      choices: [
        {
          index: 0,
          delta: { tool_calls: [{ index: 0, function: { arguments: '1}' } }] },
          finish_reason: null,
        },
      ],
    },
    { choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] },
  ];
  const data =
    frames.map((x) => 'data: ' + JSON.stringify(x) + '\n\n').join('') + 'data: [DONE]\n\n';
  for (const byte of new TextEncoder().encode(data)) adapter.push(Uint8Array.of(byte));
  expect(
    adapter.end({
      validate: (_n, x) => x,
      permitted: () => true,
      current: () => true,
    }),
  ).toEqual([{ callId: 'call', toolId: 'edit', arguments: { x: 1 } }]);
  expect(events[1]).toMatchObject({ type: 'part', text: 'سلام', seq: 1 });
  expect(events[2]).toMatchObject({ type: 'usage', accuracy: 'unknown', seq: 2 });
  expect(events[2]).not.toHaveProperty('inputTokens');
  expect(events[2]).not.toHaveProperty('outputTokens');
  expect(events[2]).not.toHaveProperty('totalTokens');
  expect(events[3]).toMatchObject({ type: 'terminal', status: 'completed', seq: 3 });
  expect(JSON.stringify(events)).not.toContain('arguments');
  expect(events).toHaveLength(4);
});

it.each(['error', 'quota', 'refusal'])(
  'rejects %s events even with success-shaped data',
  (name) => {
    const identity = {
      pageId: 'p',
      windowGeneration: 'w',
      projectId: 'p',
      sessionId: 's',
      runId: 'r',
      attemptId: 'a',
      requestId: 'q',
    };
    const adapter = new ChatCompletionStreamAdapter(identity, () => undefined);
    adapter.start();
    const data = JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] });
    expect(() =>
      adapter.push(
        new TextEncoder().encode('event: ' + name + '\ndata: ' + data + '\n\ndata: [DONE]\n\n'),
      ),
    ).toThrow();
    expect(() =>
      adapter.end({ validate: () => null, permitted: () => true, current: () => true }),
    ).toThrow();
  },
);

it('enforces lifecycle and produces one failed terminal after malformed input', () => {
  const events: any[] = [];
  const id = {
    pageId: 'p',
    windowGeneration: 'w',
    projectId: 'p',
    sessionId: 's',
    runId: 'r',
    attemptId: 'a',
    requestId: 'q',
  };
  const adapter = new ChatCompletionStreamAdapter(id, (e) => events.push(e));
  expect(() => adapter.push(new Uint8Array())).toThrow();
  expect(events).toHaveLength(0);
  adapter.start();
  expect(() => adapter.start()).toThrow();
  expect(() => adapter.push(new TextEncoder().encode('data: nope\n\n'))).toThrow();
  expect(() => adapter.push(new Uint8Array())).toThrow();
  expect(() =>
    adapter.end({
      validate: (_n, x) => x,
      permitted: () => true,
      current: () => true,
    }),
  ).toThrow();
  expect(events.map((e) => [e.seq, e.type, e.status])).toEqual([
    [0, 'accepted', undefined],
    [1, 'terminal', 'failed'],
  ]);
});
