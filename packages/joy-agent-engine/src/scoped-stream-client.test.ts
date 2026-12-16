import { it, expect, vi } from 'vitest';
import { beginScopedStream } from './scoped-stream-client.js';
import type { JoyCodeStreamEvent, JoyCodeStreamPort } from './joy-code-stream-contract.js';
const id = {
  pageId: 'p',
  windowGeneration: 'w',
  projectId: 'p',
  sessionId: 's',
  runId: 'r',
  attemptId: 'a',
  requestId: 'q',
};
it('unsubscribes a synchronous pre-start event without starting the transport', async () => {
  const off = vi.fn();
  const start = vi.fn(async () => {});
  const errors = vi.fn();
  await expect(
    beginScopedStream(
      {
        subscribe(fn) {
          fn({ ...id, version: 1, seq: 0, type: 'accepted', capability: 'streaming' });
          return off;
        },
        start,
        cancel: async () => {},
      },
      id,
      vi.fn(),
      errors,
    ),
  ).rejects.toThrow('closed during subscription');
  expect(off).toHaveBeenCalledOnce();
  expect(errors).toHaveBeenCalledOnce();
  expect(start).not.toHaveBeenCalled();
});
it('subscribes first, ignores foreign events, batches parts and retains terminal after one cancellation', async () => {
  let listener: (event: JoyCodeStreamEvent) => void = () => {};
  const off = vi.fn();
  const batches: JoyCodeStreamEvent[][] = [];
  const errors = vi.fn();
  const order: string[] = [];
  const cancel = vi.fn(async () => {});
  const port: JoyCodeStreamPort = {
    subscribe: (fn) => {
      order.push('subscribe');
      listener = fn;
      return off;
    },
    start: async () => {
      order.push('start');
      listener({ ...id, version: 1, seq: 0, type: 'accepted', capability: 'streaming' });
    },
    cancel,
  };
  const session = await beginScopedStream(port, id, (b) => batches.push([...b]), errors);
  listener({
    ...id,
    pageId: 'other',
    version: 1,
    seq: 0,
    type: 'accepted',
    capability: 'buffered',
  });
  listener({ ...id, version: 1, seq: 1, type: 'part', partId: 'p', kind: 'text', text: 'a' });
  listener({ ...id, version: 1, seq: 2, type: 'part', partId: 'p', kind: 'text', text: 'b' });
  await Promise.all([session.cancel(), session.cancel()]);
  listener({ ...id, version: 1, seq: 3, type: 'terminal', status: 'cancelled' });
  expect(order).toEqual(['subscribe', 'start']);
  expect(cancel).toHaveBeenCalledOnce();
  expect(batches.flat().map((x) => x.seq)).toEqual([0, 1, 2, 3]);
  expect(off).toHaveBeenCalledOnce();
  expect(errors).not.toHaveBeenCalled();
});
it('reports sequence errors and disposes', async () => {
  let listener: (event: JoyCodeStreamEvent) => void = () => {};
  const off = vi.fn(),
    errors = vi.fn();
  const port: JoyCodeStreamPort = {
    subscribe: (fn) => {
      listener = fn;
      return off;
    },
    start: async () => {},
    cancel: async () => {},
  };
  await beginScopedStream(port, id, () => {}, errors);
  listener({ ...id, version: 1, seq: 2, type: 'terminal', status: 'completed' });
  expect(errors).toHaveBeenCalledOnce();
  expect(off).toHaveBeenCalledOnce();
});

it('bounds synchronous paint bursts and preserves the original binding through cancellation', async () => {
  const binding = { ...id };
  const batches: (readonly JoyCodeStreamEvent[])[] = [];
  let send: (event: JoyCodeStreamEvent) => void = () => {};
  const cancel = vi.fn(async () => {});
  const session = await beginScopedStream(
    {
      subscribe(fn) {
        send = fn;
        return () => {};
      },
      start: async () =>
        send({ ...id, version: 1, seq: 0, type: 'accepted', capability: 'streaming' }),
      cancel,
    },
    binding,
    (batch) => batches.push(batch),
    (error) => {
      throw error;
    },
  );
  binding.attemptId = 'later';
  for (let seq = 1; seq <= 260; seq++) {
    send({
      ...id,
      version: 1,
      seq,
      type: 'part',
      partId: 'p',
      kind: 'text',
      text: seq <= 130 ? 'a' : 'ب'.repeat(4096),
    });
  }
  await session.cancel();
  send({ ...id, version: 1, seq: 261, type: 'terminal', status: 'cancelled' });
  expect(cancel).toHaveBeenCalledWith(expect.objectContaining({ attemptId: id.attemptId }));
  expect(batches.flat().map((x) => x.seq)).toEqual(Array.from({ length: 262 }, (_, i) => i));
  for (const batch of batches) {
    expect(batch.length).toBeLessThanOrEqual(128);
    expect(
      batch.reduce(
        (n, x) => n + (x.type === 'part' ? new TextEncoder().encode(x.text).length : 0),
        0,
      ),
    ).toBeLessThanOrEqual(65536);
  }
});

it('propagates versioned cancel acknowledgements and dispatches cancel even before immediate dispose (6A-05)', async () => {
  const cancel = vi.fn(async () => ({
    version: 1 as const,
    match: 'active' as const,
    abortDispatched: true,
  }));
  const session = await beginScopedStream(
    {
      subscribe: () => () => {},
      start: async () => {},
      cancel,
    },
    id,
    () => {},
    () => {},
  );
  const ackPromise = session.cancel();
  session.dispose();
  await expect(ackPromise).resolves.toEqual({
    version: 1,
    match: 'active',
    abortDispatched: true,
  });
  expect(cancel).toHaveBeenCalledOnce();
});
