import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  createPreviewMeteredOutput,
  createPreviewMixBus,
  connectPreviewMixSource,
} from './preview-mix-bus.ts';
import { PreviewMasterLimiter } from './preview-master-limiter.ts';

const setting = { enabled: true, ceiling: -6, releaseUs: 100000 };
const tick = () => new Promise((resolve) => setImmediate(resolve));

function fixture() {
  let resolve, reject;
  const pending = new Promise((yes, no) => {
    resolve = yes;
    reject = no;
  });
  const makeNode = (name, transform = (value) => value) => ({
    name,
    transform,
    edges: new Set(),
    connect(to) {
      this.edges.add(to);
    },
    disconnect() {
      this.edges.clear();
    },
  });
  const destination = makeNode('destination');
  const meter = makeNode('meter');
  const context = {
    state: 'running',
    destination,
    createGain: () => makeNode('gain'),
    audioWorklet: { addModule: () => pending },
    addEventListener() {},
    removeEventListener() {},
  };
  const output = createPreviewMeteredOutput(context, meter);
  const bus = createPreviewMixBus(context, output);
  const sources = ['video', 'replacement', 'lane'].map((name) => makeNode(name));
  sources.forEach((source) => connectPreviewMixSource(source, bus));
  const nodes = [];
  const createNode = () => {
    const node = makeNode('limiter', (value) => Math.min(value, 0.5));
    node.messages = [];
    node.port = {
      onmessage: null,
      postMessage(message) {
        node.messages.push(message);
      },
      close() {},
    };
    nodes.push(node);
    return node;
  };
  const statuses = [];
  const limiter = new PreviewMasterLimiter(
    context,
    bus,
    'worklet.js',
    (s) => statuses.push(s),
    createNode,
    output,
  );
  // Sum at each node before applying its transform, as with a shared audio mix.
  function read() {
    const seen = new Map();
    const paths = new Map();
    function visit(node, value) {
      seen.set(node, (seen.get(node) ?? 0) + value);
      paths.set(node, (paths.get(node) ?? 0) + 1);
    }
    sources.forEach((source) => visit(source, 0.4));
    for (const node of [...sources, bus, ...nodes, output, destination, meter]) {
      const value = node.transform(seen.get(node) ?? 0);
      for (const next of node.edges) visit(next, value);
    }
    return {
      audible: seen.get(destination) ?? 0,
      metered: seen.get(meter) ?? 0,
      audiblePaths: paths.get(destination) ?? 0,
    };
  }
  return {
    limiter,
    nodes,
    output,
    bus,
    meter,
    destination,
    sources,
    statuses,
    resolve,
    reject,
    read,
  };
}

test('post-limiter meter follows bypass, loading, seek gating, errors and cleanup', async () => {
  const f = fixture();
  f.limiter.set(undefined);
  assert.deepEqual(f.read(), {
    audible: 1.2000000000000002,
    metered: 1.2000000000000002,
    audiblePaths: 1,
  });
  assert.deepEqual([...f.output.edges], [f.destination, f.meter]);
  assert.equal(f.meter.edges.size, 0);
  for (const source of f.sources) assert.deepEqual([...source.edges], [f.bus]);

  f.limiter.set(setting);
  assert.equal(f.statuses.at(-1), 'loading');
  assert.equal(f.read().metered, 0);
  assert.equal(f.read().audible, 0);
  f.resolve();
  await tick();
  assert.deepEqual(f.read(), { audible: 0.5, metered: 0.5, audiblePaths: 1 });
  assert.equal(f.statuses.at(-1), 'active');

  const seek = f.limiter.reset();
  const id = f.nodes[0].messages.at(-1).id;
  assert.equal(f.read().metered, 0);
  assert.equal(f.read().audible, 0);
  f.nodes[0].port.onmessage({ data: { type: 'reset-ack', id } });
  await seek.ready;
  seek.finish();
  assert.equal(f.read().metered, 0);
  f.nodes[0].port.onmessage({ data: { type: 'resume-ack', id } });
  assert.equal(f.read().metered, 0.5);
  f.nodes[0].onprocessorerror();
  assert.equal(f.statuses.at(-1), 'error');
  assert.equal(f.read().metered, 0);
  assert.equal(f.read().audible, 0);
  f.limiter.set(undefined);
  assert.equal(f.read().metered, f.read().audible);
  f.limiter.set(setting);
  assert.deepEqual(f.read(), { audible: 0.5, metered: 0.5, audiblePaths: 1 });
  f.limiter.cancel();
  assert.equal(f.read().metered, 0);
  f.limiter.set(setting);
  assert.equal(f.read().metered, 0.5);
  f.limiter.dispose();
  assert.equal(f.read().metered, 0);
  f.output.disconnect();
  assert.equal(f.output.edges.size, 0);
});

test('load failure stays silent and late completion cannot restore a cancelled route', async () => {
  const f = fixture();
  f.limiter.set(setting);
  f.reject(Error('load failed'));
  await tick();
  assert.equal(f.statuses.at(-1), 'error');
  assert.equal(f.read().metered, 0);
  assert.equal(f.read().audible, 0);
  f.limiter.dispose();
  const g = fixture();
  g.limiter.set(setting);
  g.limiter.cancel();
  g.resolve();
  await tick();
  assert.equal(g.nodes.length, 0);
  assert.equal(g.read().metered, 0);
  assert.equal(g.read().audible, 0);
  g.limiter.dispose();
});

test('forwards post-limiter worklet meter reports only for the active revision and supports flush/reset (5D-02)', async () => {
  const f = fixture();
  const reports = [];
  f.limiter.setMeterReportListener((r) => reports.push(r), 4);
  f.limiter.set(setting);
  f.resolve();
  await tick();
  assert.equal(f.nodes.length, 1);
  f.limiter.flushMeter();
  assert.equal(f.nodes[0].messages.at(-1).type, 'meter-flush');
  f.limiter.resetMeter();
  assert.equal(f.nodes[0].messages.at(-1).type, 'meter-reset');

  f.nodes[0].port.onmessage({
    data: {
      type: 'meter-report',
      peakLeft: 1.05,
      peakRight: 0.4,
      overloadCountLeft: 1,
      overloadCountRight: 0,
      frameCount: 512,
      channelCount: 2,
      limiterBypassed: false,
    },
  });
  assert.equal(reports.length, 1);
  assert.equal(reports[0].peakLeft, 1.05);
  assert.equal(reports[0].overloadCountLeft, 1);

  // After cancel, stale node messages must be ignored.
  const staleNode = f.nodes[0];
  f.limiter.cancel();
  staleNode.port.onmessage?.({
    data: { type: 'meter-report', peakLeft: 0.9, peakRight: 0.9, frameCount: 128 },
  });
  assert.equal(reports.length, 1);
  f.limiter.dispose();
});
