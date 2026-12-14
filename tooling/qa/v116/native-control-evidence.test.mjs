import assert from 'node:assert/strict';
import test from 'node:test';
import { importNativeControlRoutes } from './native-control-evidence.mjs';

function fixture() {
  const registration = {
    id: 'menu/view/view.panel.flow',
    category: 'menu',
    menu: 'view',
    target: 'view/view.panel.flow',
    label: 'Flow',
  };
  const catalog = {
    editorSource: 'exact-source',
    stage: { entry: 'renderer-sha' },
    rows: [registration],
  };
  const window = { id: 'w-12345', title: 'Disposable QA' };
  const receipt = (command, delivery) => ({
    command,
    ok: true,
    data: {
      disposition: { delivery },
      steps: [{ mechanism: 'semantic_api', outcome: 'succeeded' }],
      surfaces: [{ ...window, type: 'window' }],
    },
  });
  const row = {
    id: registration.id,
    kind: 'view',
    label: registration.label,
    source: catalog.editorSource,
    before: { sequence: 10 },
    seen: [
      {
        name: 'Flow',
        role: 'menuitem',
        ref: '@old:e1',
        ancestors: ['Disposable QA', 'Application menu'],
      },
    ],
    action: receipt('click', 'delivered_unverified'),
    open: receipt('expand', 'delivered_verified'),
    menuClosed: true,
    passed: true,
    after: {
      id: registration.id,
      events: [{ trusted: true, role: 'menuitem', text: 'Flow' }],
      dom: [{ shown: true, label: 'Flow', selected: 'true' }],
    },
    terminal: [
      {
        role: 'tab',
        name: 'Flow',
        states: ['selected'],
        ancestors: ['Disposable QA', 'Flow'],
      },
      {
        role: 'tab',
        name: 'Flow',
        states: [],
        ancestors: ['Disposable QA', 'Dual Lens'],
      },
    ],
  };
  const artifact = {
    evidence: 'receipt.json',
    report: { ...window, source: catalog.editorSource, rows: [row] },
    build: { commit: catalog.editorSource, renderer: catalog.stage.entry },
  };
  return { catalog, artifact, row };
}

test('credits an exact native action with a unique scoped terminal without claiming a JSX source', () => {
  const { catalog, artifact } = fixture();
  const run = importNativeControlRoutes(catalog, [artifact]);
  assert.equal(run.observations[0].status, 'passed');
  assert.deepEqual(run.observations[0].observed, run.expected[0].expected);
  assert.equal(run.expected[0].sourceRefs, undefined);
});

test('requires the trusted leaf, scoped native delivery and unique selected panel', () => {
  const mutations = [
    (row) => {
      row.after.events[0].trusted = false;
    },
    (row) => {
      row.seen.push(structuredClone(row.seen[0]));
    },
    (row) => {
      row.action.data.surfaces[0].id = 'w-42';
    },
    (row) => {
      row.terminal.push(structuredClone(row.terminal[0]));
    },
    (row) => {
      row.terminal[0].ancestors = ['Disposable QA', 'Dual Lens'];
    },
  ];
  for (const mutate of mutations) {
    const { catalog, artifact, row } = fixture();
    mutate(row);
    assert.equal(importNativeControlRoutes(catalog, [artifact]).observations[0].status, 'failed');
  }
});

test('preserves a failed attempt and its actual retry as separate receipts', () => {
  const { catalog, artifact, row } = fixture();
  const retry = structuredClone(artifact);
  retry.report.rows[0].before.sequence += 5;
  row.after.events = [];
  const run = importNativeControlRoutes(catalog, [artifact, retry]);
  assert.deepEqual(
    run.observations.map(({ status }) => status),
    ['failed', 'passed'],
  );
  assert.throws(
    () => importNativeControlRoutes(catalog, [artifact, artifact]),
    /Duplicate native state/u,
  );
});

test('refuses stale source, renderer, report or action evidence', () => {
  const { catalog, artifact, row } = fixture();
  artifact.build.commit = 'old-source';
  assert.throws(() => importNativeControlRoutes(catalog, [artifact]), /Stale native source/u);
  artifact.build.commit = catalog.editorSource;
  artifact.build.renderer = 'old-renderer';
  assert.throws(() => importNativeControlRoutes(catalog, [artifact]), /Stale native renderer/u);
  artifact.build.renderer = catalog.stage.entry;
  artifact.report.source = 'old-source';
  assert.throws(() => importNativeControlRoutes(catalog, [artifact]), /Stale native report/u);
  artifact.report.source = catalog.editorSource;
  row.source = 'old-source';
  assert.throws(() => importNativeControlRoutes(catalog, [artifact]), /Stale native route/u);
});
