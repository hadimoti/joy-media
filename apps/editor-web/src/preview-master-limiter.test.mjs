import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PreviewMasterLimiter } from './preview-master-limiter.ts';

const setting = { enabled: true, ceiling: -3, releaseUs: 80000 };

function fixture() {
  let resolve, reject;
  const pending = new Promise((yes, no) => {
    resolve = yes;
    reject = no;
  });
  const edges = new Set(['destination']);
  const bus = {
    connect(node) {
      edges.add(node.id);
    },
    disconnect() {
      edges.clear();
    },
  };
  const destination = { id: 'destination' };
  const listeners = new Set();
  const context = {
    state: 'running',
    destination,
    audioWorklet: { addModule: () => pending },
    addEventListener(_name, listener) {
      listeners.add(listener);
    },
    removeEventListener(_name, listener) {
      listeners.delete(listener);
    },
  };
  const statuses = [];
  const nodes = [];
  const createNode = (_context, config) => {
    const node = {
      id: `node${nodes.length}`,
      config,
      connections: [],
      messages: [],
      connect(to) {
        this.connections.push(to);
      },
      disconnect() {
        this.connections = [];
      },
      port: {
        postMessage(message) {
          node.messages.push(message);
        },
        onmessage: null,
        close() {},
      },
      onprocessorerror: null,
    };
    nodes.push(node);
    return node;
  };
  const limiter = new PreviewMasterLimiter(
    context,
    bus,
    'worklet.js',
    (value) => statuses.push(value),
    createNode,
  );
  return { limiter, context, bus, edges, statuses, nodes, resolve, reject, listeners };
}
const tick = () => new Promise((resolve) => setImmediate(resolve));

test('disabled keeps direct output; enabled waits silently and connects exactly one worklet', async () => {
  const f = fixture();
  f.limiter.set(undefined);
  assert.deepEqual([...f.edges], ['destination']);
  f.limiter.set(setting);
  assert.equal(f.edges.size, 0);
  assert.equal(f.statuses.at(-1), 'loading');
  f.resolve();
  await tick();
  assert.deepEqual([...f.edges], ['node0']);
  assert.equal(f.nodes[0].config.processorOptions.setting.ceiling, -3);
  assert.deepEqual(f.nodes[0].connections, [f.context.destination]);
  assert.equal(f.statuses.at(-1), 'active');
  f.limiter.set(setting);
  assert.equal(f.nodes.length, 1);
  const seek = f.limiter.reset();
  const request = f.nodes[0].messages.at(-1);
  assert.equal(request.type, 'reset');
  assert.equal(f.edges.size, 0);
  f.nodes[0].port.onmessage({ data: { type: 'reset-ack', id: request.id } });
  await seek.ready;
  seek.finish();
  assert.equal(f.edges.size, 0);
  f.nodes[0].port.onmessage({ data: { type: 'resume-ack', id: request.id } });
  assert.deepEqual([...f.edges], ['node0']);
  f.limiter.set(undefined);
  assert.deepEqual([...f.edges], ['destination']);
});

test('overlapping seeks wait for the matching acknowledgement and release only the latest seek', async () => {
  const f = fixture();
  f.limiter.set(setting);
  f.resolve();
  await tick();
  const first = f.limiter.reset();
  const firstId = f.nodes[0].messages.at(-1).id;
  const second = f.limiter.reset();
  const secondId = f.nodes[0].messages.at(-1).id;
  first.finish();
  f.nodes[0].port.onmessage({ data: { type: 'reset-ack', id: firstId } });
  assert.equal(f.edges.size, 0);
  f.nodes[0].port.onmessage({ data: { type: 'reset-ack', id: secondId } });
  await second.ready;
  assert.equal(f.edges.size, 0);
  second.finish();
  assert.deepEqual(f.nodes[0].messages.at(-1), { type: 'resume', id: secondId });
  f.nodes[0].port.onmessage({ data: { type: 'resume-ack', id: firstId } });
  assert.equal(f.edges.size, 0);
  f.nodes[0].port.onmessage({ data: { type: 'resume-ack', id: secondId } });
  assert.deepEqual([...f.edges], ['node0']);
  f.limiter.dispose();
});

test('settings changes during seek keep enabled audio gated; disabling and teardown invalidate old replies', async () => {
  const f = fixture();
  f.limiter.set(setting);
  f.resolve();
  await tick();
  const seek = f.limiter.reset();
  const staleHandler = f.nodes[0].port.onmessage;
  const staleId = f.nodes[0].messages.at(-1).id;
  f.limiter.set({ ...setting, ceiling: -9 });
  assert.equal(f.edges.size, 0);
  staleHandler({ data: { type: 'reset-ack', id: staleId } });
  seek.finish();
  assert.equal(f.edges.size, 0);
  const id = f.nodes[1].messages.at(-1).id;
  f.nodes[1].port.onmessage({ data: { type: 'reset-ack', id } });
  await seek.ready;
  f.nodes[1].port.onmessage({ data: { type: 'resume-ack', id } });
  assert.deepEqual([...f.edges], ['node1']);
  const pending = f.limiter.reset();
  const late = f.nodes[1].port.onmessage;
  const lateId = f.nodes[1].messages.at(-1).id;
  f.limiter.set(undefined);
  await pending.ready;
  late({ data: { type: 'reset-ack', id: lateId } });
  pending.finish();
  assert.deepEqual([...f.edges], ['destination']);
  const disabled = f.limiter.reset();
  await disabled.ready;
  disabled.finish();
  assert.deepEqual([...f.edges], ['destination']);
  f.limiter.set(setting);
  const disposing = f.limiter.reset();
  f.limiter.dispose();
  await disposing.ready;
  disposing.finish();
  assert.equal(f.edges.size, 0);
});

test('a limiter enabled or loaded during a seek stays silent until the seek finishes', async () => {
  const f = fixture();
  f.limiter.set(undefined);
  const seek = f.limiter.reset();
  await seek.ready;
  f.limiter.set(setting);
  assert.equal(f.edges.size, 0);
  f.resolve();
  await tick();
  const id = f.nodes[0].messages.at(-1).id;
  f.nodes[0].port.onmessage({ data: { type: 'reset-ack', id } });
  assert.equal(f.edges.size, 0);
  seek.finish();
  f.nodes[0].port.onmessage({ data: { type: 'resume-ack', id } });
  assert.deepEqual([...f.edges], ['node0']);
  f.limiter.dispose();
});

test('resume acknowledgement timeout leaves the enabled route silent', async () => {
  const f = fixture();
  f.limiter.set(setting);
  f.resolve();
  await tick();
  const seek = f.limiter.reset();
  const id = f.nodes[0].messages.at(-1).id;
  f.nodes[0].port.onmessage({ data: { type: 'reset-ack', id } });
  await seek.ready;
  seek.finish();
  await new Promise((resolve) => setTimeout(resolve, 1100));
  assert.equal(f.edges.size, 0);
  assert.equal(f.statuses.at(-1), 'error');
  f.limiter.dispose();
});

test('missing acknowledgement and port failure fail closed instead of resuming stale audio', async () => {
  const f = fixture();
  f.limiter.set(setting);
  f.resolve();
  await tick();
  const seek = f.limiter.reset();
  seek.finish();
  await seek.ready;
  assert.equal(f.edges.size, 0);
  assert.equal(f.statuses.at(-1), 'error');
  f.limiter.dispose();
  const g = fixture();
  g.limiter.set(setting);
  g.resolve();
  await tick();
  g.nodes[0].port.postMessage = () => {
    throw Error('closed');
  };
  const failed = g.limiter.reset();
  await failed.ready;
  failed.finish();
  assert.equal(g.edges.size, 0);
  assert.equal(g.statuses.at(-1), 'error');
  g.limiter.dispose();
});

test('latest settings win and cancellation or disposal defeats stale loads', async () => {
  const f = fixture();
  f.limiter.set(setting);
  f.limiter.set({ ...setting, ceiling: -9 });
  f.resolve();
  await tick();
  assert.equal(f.nodes.length, 1);
  assert.equal(f.nodes[0].config.processorOptions.setting.ceiling, -9);
  f.limiter.set({ ...setting, ceiling: -12 });
  assert.equal(f.nodes.length, 2);
  assert.deepEqual([...f.edges], ['node1']);
  f.limiter.dispose();
  assert.equal(f.edges.size, 0);
  const g = fixture();
  g.limiter.set(setting);
  g.limiter.cancel();
  g.resolve();
  await tick();
  assert.equal(g.nodes.length, 0);
  assert.equal(g.edges.size, 0);
});

test('load failure, closed context, and processor errors remain silent and visible', async () => {
  const f = fixture();
  f.limiter.set(setting);
  f.reject(new Error('unavailable'));
  await tick();
  assert.equal(f.edges.size, 0);
  assert.equal(f.statuses.at(-1), 'error');
  f.limiter.set(undefined);
  assert.deepEqual([...f.edges], ['destination']);
  const g = fixture();
  g.limiter.set(setting);
  g.context.state = 'closed';
  g.resolve();
  await tick();
  assert.equal(g.nodes.length, 0);
  assert.equal(g.statuses.at(-1), 'error');
  const h = fixture();
  h.limiter.set(setting);
  h.resolve();
  await tick();
  h.nodes[0].onprocessorerror();
  assert.equal(h.edges.size, 0);
  assert.equal(h.statuses.at(-1), 'error');
  const i = fixture();
  i.limiter.set(setting);
  i.resolve();
  await tick();
  i.context.state = 'closed';
  for (const listener of i.listeners) listener();
  assert.equal(i.edges.size, 0);
  assert.equal(i.statuses.at(-1), 'error');
});

test('stale failures cannot override a disabled or disposed graph', async () => {
  const f = fixture();
  f.limiter.set(setting);
  f.limiter.set(undefined);
  f.reject(new Error('late'));
  await tick();
  assert.deepEqual([...f.edges], ['destination']);
  assert.equal(f.statuses.at(-1), 'disabled');
  const g = fixture();
  g.limiter.set(setting);
  g.limiter.dispose();
  g.resolve();
  await tick();
  assert.equal(g.nodes.length, 0);
  assert.equal(g.edges.size, 0);
  assert.equal(g.listeners.size, 0);
});

test('effect cleanup and setup reuse the pending module without a duplicate processor', async () => {
  const f = fixture();
  f.limiter.set(setting);
  f.limiter.cancel();
  f.limiter.set(setting);
  f.resolve();
  await tick();
  assert.equal(f.nodes.length, 1);
  assert.deepEqual([...f.edges], ['node0']);
});

test('invalid configuration, missing worklet and worklet error messages fail closed', async () => {
  const f = fixture();
  f.limiter.set({ ...setting, ceiling: 1 });
  assert.equal(f.statuses.at(-1), 'error');
  assert.equal(f.edges.size, 0);
  const g = fixture();
  g.context.audioWorklet = undefined;
  g.limiter.set(setting);
  assert.equal(g.statuses.at(-1), 'error');
  assert.equal(g.edges.size, 0);
  const h = fixture();
  h.limiter.set(setting);
  h.resolve();
  await tick();
  h.nodes[0].port.onmessage({ data: { type: 'error' } });
  assert.equal(h.statuses.at(-1), 'error');
  assert.equal(h.edges.size, 0);
});
