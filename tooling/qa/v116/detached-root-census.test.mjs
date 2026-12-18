import assert from 'node:assert/strict';
import test from 'node:test';
import { JSDOM } from 'jsdom';
import { installDetachedRootCensus, sampleDetachedRootCensus } from './detached-root-census.mjs';

const identity = {
  type: 'click',
  scriptId: '44',
  lineNumber: 8,
  columnNumber: 2,
  useCapture: false,
};
const listener = (backendNodeId) =>
  backendNodeId === undefined ? identity : { ...identity, backendNodeId };

function fakeCdp(responses, failures = {}) {
  const calls = [];
  return {
    calls,
    async send(method, params) {
      calls.push({ method, params });
      if (failures[method]) throw new Error(failures[method]);
      switch (method) {
        case 'Runtime.evaluate':
          return { result: { objectId: 'array' } };
        case 'Runtime.getProperties':
          return {
            result: [
              {
                name: '0',
                value: {
                  value: JSON.stringify({
                    distinctDetachedRoots: responses.length,
                    roots: responses.map(() => ({ nodeName: 'DIV', subtreeNodes: 10 })),
                  }),
                },
              },
              ...responses.map((_, index) => ({
                name: String(index + 1),
                value: { objectId: String(index) },
              })),
            ],
          };
        case 'DOMDebugger.getEventListeners': {
          const result = responses[Number(params.objectId)];
          if (result instanceof Error) throw result;
          return { listeners: result };
        }
        case 'DOM.describeNode':
          return {
            node: { nodeName: 'DIV', attributes: ['id', 'private-id', 'class', 'workspace'] },
          };
        case 'Runtime.releaseObjectGroup':
          return {};
        default:
          assert.fail(method);
      }
    },
  };
}

test('deduplicates overlapping targets while retaining distinct callbacks at one source site', async () => {
  const cdp = fakeCdp([
    [listener(10), listener(10), listener(11), listener()],
    [listener(10), listener(12)],
  ]);
  const result = await sampleDetachedRootCensus(cdp);
  assert.equal(result.status, 'sampled');
  assert.equal(result.uniqueListeners, 4);
  assert.equal(result.unidentifiedListeners, 1);
  assert.equal(result.roots[1].repeatedTargets, 1);
  assert.deepEqual(result.roots[0].topSites, [{ ...identity, count: 4 }]);
  assert.deepEqual(result.roots[0].topTargets[0], {
    backendNodeId: 10,
    listeners: 2,
    nodeName: 'DIV',
    classes: 'workspace',
  });
  assert(
    cdp.calls
      .filter(({ method }) => method === 'DOMDebugger.getEventListeners')
      .every(({ params }) => params.depth === -1 && params.pierce === false),
  );
  assert.equal(cdp.calls.at(-1).method, 'Runtime.releaseObjectGroup');
});

test('reports an empty eligible census separately from a missing CDP method', async () => {
  const empty = await sampleDetachedRootCensus(fakeCdp([]));
  assert.equal(empty.status, 'sampled');
  assert.equal(empty.scope.distinctDetachedRoots, 0);
  assert.equal(empty.uniqueListeners, 0);

  const cdp = fakeCdp([[]], { 'DOMDebugger.getEventListeners': "Method wasn't found" });
  const unsupported = await sampleDetachedRootCensus(cdp);
  assert.equal(unsupported.status, 'unsupported');
  assert.equal(unsupported.failure.operation, 'DOMDebugger.getEventListeners');
  assert.equal(cdp.calls.at(-1).method, 'Runtime.releaseObjectGroup');
});

test('keeps remaining samples and records vanished targets and cleanup failures', async () => {
  const cdp = fakeCdp([new Error('Target was collected'), [listener(11)]], {
    'Runtime.releaseObjectGroup': 'session closed',
  });
  const result = await sampleDetachedRootCensus(cdp);
  assert.equal(result.status, 'partial');
  assert.equal(result.roots[0].status, 'failed');
  assert.equal(result.roots[0].reason, 'Target was collected');
  assert.equal(result.uniqueListeners, 1);
  assert.equal(result.cleanup.status, 'failed');

  const broken = fakeCdp([], { 'Runtime.getProperties': 'Invalid object id' });
  assert.equal((await sampleDetachedRootCensus(broken)).status, 'failed');
  assert.equal(broken.calls.at(-1).method, 'Runtime.releaseObjectGroup');
});

test('bounds per-root detail and continues when node descriptions fail', async () => {
  const cdp = fakeCdp(
    [
      Array.from({ length: 60 }, (_, index) => ({
        ...listener(index + 1),
        lineNumber: index,
      })),
    ],
    { 'DOM.describeNode': 'Unknown backend node' },
  );
  const result = await sampleDetachedRootCensus(cdp);
  assert.equal(result.uniqueListeners, 60);
  assert.equal(result.roots[0].sourceSites, 60);
  assert.equal(result.roots[0].topSites.length, result.bounds.sourceSitesPerRoot);
  assert.equal(result.roots[0].topTargets.length, result.bounds.describedTargetsPerRoot);
  assert(result.roots[0].topTargets.every(({ status }) => status === 'failed'));
});

test('discovers one weak root for children removed separately and then reunited off document', async () => {
  const { window } = new JSDOM('<body><main><div></div><aside></aside></main></body>', {
    runScripts: 'outside-only',
  });
  const former = window.document.querySelector('main');
  const child = former.querySelector('div');
  assert.equal(window.eval('(' + installDetachedRootCensus.toString() + ')()').status, 'ready');
  child.remove();
  former.remove();
  former.append(child);
  await Promise.resolve();
  const bounds = { roots: 8, candidates: 24, nodesPerRoot: 32, sampledNodes: 64, walkedNodes: 128 };
  const [header, root] = window.__joyDetachedRootCensus(bounds);
  assert(root === former);
  assert.equal(JSON.parse(header).distinctDetachedRoots, 1);
  assert.equal(JSON.parse(header).selectedNodes, 3);

  const [limited] = window.__joyDetachedRootCensus({ ...bounds, nodesPerRoot: 2 });
  assert.equal(JSON.parse(limited).oversizedRoots, 1);
  assert.deepEqual(JSON.parse(limited).roots, []);
  window.close();
});
