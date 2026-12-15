import { describe, expect, it, vi } from 'vitest';
import { readDesktopChatStream, type JoyCodeStreamEvent } from './desktop-stream.js';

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
const done = 'data: [DONE]\n\n';
const encode = (text: string) => new TextEncoder().encode(text);
const tool = frame({
  tool_calls: [
    { index: 0, id: 'call', type: 'function', function: { name: 'edit', arguments: '{"x":1}' } },
  ],
});

function source(text: string) {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(encode(text));
      controller.close();
    },
  });
}

describe('desktop stream lifecycle', () => {
  it('cancels a pending read and releases its lock on abort', async () => {
    const cancel = vi.fn();
    const body = new ReadableStream<Uint8Array>({ cancel });
    const abort = new AbortController();
    const publish = vi.fn(
      (_event: Extract<JoyCodeStreamEvent, { type: 'accepted' | 'part' }>) => undefined,
    );
    const result = readDesktopChatStream(body, identity, new Set(), abort.signal, publish);
    expect(body.locked).toBe(true);
    abort.abort();
    await expect(result).rejects.toThrow();
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(body.locked).toBe(false);
    expect(publish).toHaveBeenCalledTimes(1);
  });

  it('releases the reader after a source error', async () => {
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.error(new Error('synthetic read failure'));
      },
    });
    await expect(
      readDesktopChatStream(
        body,
        identity,
        new Set(),
        new AbortController().signal,
        () => undefined,
      ),
    ).rejects.toThrow('synthetic read failure');
    expect(body.locked).toBe(false);
  });

  it('bounds total public text and event count and releases the reader', async () => {
    for (const text of [
      frame({ content: 'آ'.repeat(4096) }).repeat(9),
      frame({ content: 'x' }).repeat(1025),
    ]) {
      const body = source(text + frame({}, 'stop') + done);
      const publish = vi.fn(
        (_event: Extract<JoyCodeStreamEvent, { type: 'accepted' | 'part' }>) => undefined,
      );
      await expect(
        readDesktopChatStream(body, identity, new Set(), new AbortController().signal, publish),
      ).rejects.toThrow();
      expect(body.locked).toBe(false);
      const parts = publish.mock.calls
        .map(([event]) => event)
        .filter((event) => event.type === 'part');
      expect(parts.length).toBeLessThanOrEqual(1024);
      expect(parts.reduce((sum, event) => sum + encode(event.text).length, 0)).toBeLessThanOrEqual(
        65536,
      );
    }
  });

  it('projects only admitted current tools into the private reply', async () => {
    const data = frame({ content: 'سلام' }) + tool + frame({}, 'tool_calls') + done;
    const publish = vi.fn(
      (_event: Extract<JoyCodeStreamEvent, { type: 'accepted' | 'part' }>) => undefined,
    );
    const body = source(data);
    const reply = JSON.parse(
      await readDesktopChatStream(
        body,
        identity,
        new Set(['edit']),
        new AbortController().signal,
        publish,
      ),
    );
    expect(reply.choices[0].message).toEqual({
      role: 'assistant',
      content: 'سلام',
      tool_calls: [
        { id: 'call', type: 'function', function: { name: 'edit', arguments: '{"x":1}' } },
      ],
    });
    expect(JSON.stringify(publish.mock.calls)).not.toContain('arguments');
    expect(body.locked).toBe(false);
    const denied = source(data);
    await expect(
      readDesktopChatStream(
        denied,
        identity,
        new Set(),
        new AbortController().signal,
        () => undefined,
      ),
    ).rejects.toThrow();
    expect(denied.locked).toBe(false);
  });
});
