import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  evidenceDigest,
  matrixQualification,
  reconcileSourceDispositions,
  sourceInventoryDigest,
} from './control-dispositions.mjs';
import {
  importNativeControlReceipts,
  importNativeControlRoutes,
} from './native-control-evidence.mjs';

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

function qualifiedFixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'joy-v116-native-unit-'));
  t.after(() => {
    assert.equal(dirname(resolve(root)), resolve(tmpdir()));
    rmSync(root, { force: true, recursive: true });
  });
  const hash = (data) => createHash('sha256').update(data).digest('hex');
  const write = (leaf, data) => {
    const path = join(root, leaf);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, data);
    return path;
  };
  const sha = 'a'.repeat(40);
  const rendererModule = 'renderer/assets/editor-unit.js';
  const artifacts = [
    'renderer/index.html',
    rendererModule,
    'dist/main/electron-entry.js',
    'dist/preload/preload.cjs',
    'worker/index.js',
  ].map((path) => {
    const data =
      path === 'renderer/index.html'
        ? '<script type="module" src="/assets/editor-unit.js"></script>'
        : path;
    write(path, data);
    return { path, sha256: hash(data) };
  });
  const manifest = JSON.stringify({
    schema: 'joy-v116-candidate/v1',
    source: { head: sha },
    stage: root,
    artifacts,
  });
  const binding = {
    candidateSha: sha,
    buildIdentity: hash(manifest),
    manifestPath: write('manifest.json', manifest),
    stageRoot: root,
    profileRoot: join(root, 'isolated'),
    executablePath: write('test.exe', 'synthetic executable'),
    executableSha256: hash('synthetic executable'),
    mainPid: 123,
    hwnd: '42',
    nativeWindowId: 'w-42',
    processInstance: 'windows-proc-v1:10:20',
    targetUrl: 'joy-media-app://renderer/index.html',
    artifacts: [
      { role: 'renderer', path: join(root, rendererModule), sha256: hash(rendererModule) },
    ],
    boundAt: '2026-12-15T00:00:00Z',
  };
  const inventory = {
    sha,
    rows: [],
    sourceFiles: [{ path: 'synthetic.ts', sha256: hash('synthetic source') }],
  };
  const scope = 'Application menu';
  const nativeTarget = { role: 'menuitem', name: 'Flow', ancestor: scope };
  const nativeOutcome = {
    selected: { target: { role: 'tab', name: 'Flow' }, property: 'state', state: 'selected' },
  };
  const actionId = 'menu/view/view.panel.flow';
  const catalog = {
    editorSource: sha,
    sourceInventorySha256: sourceInventoryDigest(inventory),
    stage: { entry: artifacts[0].sha256 },
    rows: [{ id: actionId, label: 'Flow' }],
  };
  const item = {
    id: 'flow-observed-1',
    state: 'native-menu-open',
    action: actionId,
    input: 'agent-desktop-mcp',
    variant: 'semantic-uia',
    nativeCommand: 'click',
    nativeTarget,
    nativeOutcome,
    expected: { selected: true },
  };
  const requirements = {
    origin: 'independent-preflight',
    review: { by: 'Synthetic unit fixture', reason: 'Validate producer', at: binding.boundAt },
    candidate_sha: sha,
    build_identity: binding.buildIdentity,
    source_inventory_sha256: catalog.sourceInventorySha256,
    catalog_sha256: evidenceDigest(catalog),
    cases: [item],
  };
  const window = { id: binding.nativeWindowId, title: 'Disposable QA' };
  const before = {
    at: '2026-12-15T00:00:01Z',
    windows: {
      ok: true,
      command: 'list-windows',
      data: [{ ...window, pid: binding.mainPid, process_instance: binding.processInstance }],
    },
    snapshot: {
      ok: true,
      command: 'snapshot',
      data: {
        window,
        complete: true,
        snapshot_id: 's1before',
        tree: {
          role: 'menu',
          name: scope,
          children: [{ role: 'menuitem', name: 'Flow', ref_id: '@s1before:e1' }],
        },
      },
    },
  };
  const after = structuredClone(before);
  after.at = '2026-12-15T00:00:03Z';
  after.snapshot.data.snapshot_id = 's2after';
  after.snapshot.data.tree = { role: 'tab', name: 'Flow', states: ['selected'] };
  const capture = {
    caseId: item.id,
    before,
    request: { command: 'click', targetRef: '@s1before:e1' },
    actionAt: '2026-12-15T00:00:02Z',
    action: {
      ok: true,
      command: 'click',
      data: {
        disposition: { delivery: 'delivered_unverified' },
        steps: [{ mechanism: 'semantic_api', outcome: 'succeeded' }],
        surfaces: [{ ...window, type: 'window' }],
      },
    },
    after,
  };
  return { catalog, inventory, requirements, binding, captures: [capture], root, write };
}

test('links a fresh inspected native result to the frozen case and real artifact hashes', (t) => {
  const input = qualifiedFixture(t);
  const receipt = importNativeControlReceipts(input);
  assert.deepEqual(receipt.expected, input.requirements.cases);
  assert.equal(receipt.nativeContext.isolatedProfile, input.binding.profileRoot);
  assert.equal(receipt.nativeReceipts[0].before.targetMatches, 1);
  assert.equal(receipt.nativeReceipts[0].request.targetRef, input.captures[0].request.targetRef);
  assert.deepEqual(receipt.nativeReceipts[0].after.observed, receipt.observations[0].observed);
  assert.deepEqual(receipt.observations, [
    { id: receipt.expected[0].id, status: 'passed', observed: { selected: true } },
  ]);
  const id = 'native-test-receipt';
  const { inventory, catalog, requirements } = input;
  const report = reconcileSourceDispositions({
    inventory,
    catalog,
    states: receipt.states,
    expected: receipt.expected,
    observations: receipt.observations.map((observation) => ({
      ...observation,
      evidenceIds: [id],
    })),
    runtimeControls: [],
    qualification: matrixQualification({
      inventory,
      catalog,
      expected: receipt.expected,
      buildIdentity: receipt.build_identity,
      requiredCaseManifest: requirements,
    }),
    requiredCaseManifest: requirements,
    evidenceRecords: [
      {
        id,
        kind: 'native',
        path: 'unit-receipt.json',
        sha256: evidenceDigest(receipt),
        candidate_sha: receipt.candidate_sha,
        build_identity: receipt.build_identity,
        inspected: true,
      },
    ],
    evidencePayloads: { [id]: receipt },
  });
  assert.deepEqual(report.outcomeUnresolved, []);
});

test('retains failed delivery and failed postconditions without credit', (t) => {
  const input = qualifiedFixture(t);
  input.captures[0].after.snapshot.data.tree.states = [];
  let receipt = importNativeControlReceipts(input);
  assert.deepEqual(receipt.observations[0].observed, { selected: false });
  assert.equal(receipt.observations[0].status, 'failed');
  input.captures[0].after.snapshot.data.tree.states = ['selected'];
  input.captures[0].action.ok = false;
  receipt = importNativeControlReceipts(input);
  assert.deepEqual(receipt.observations[0].observed, { selected: true });
  assert.equal(receipt.observations[0].status, 'failed');
});

test('rejects stale builds and incomplete, wrong-window, reused, or ambiguous captures', (t) => {
  const checks = [
    [(x) => x.write('worker/index.js', 'changed'), /Changed build artifact/u],
    [(x) => x.write('manifest.json', '{}'), /Changed build manifest/u],
    [(x) => (x.inventory.sourceFiles[0].path = 'changed.ts'), /Stale inventory digest/u],
    [(x) => (x.requirements.cases[0].sourceRefs = ['some-source']), /cannot attest JSX/u],
    [(x) => x.write('renderer/assets/editor-unit.js', 'changed'), /Changed build artifact/u],
    [(x) => x.captures.push(x.captures[0]), /Duplicate native attempt/u],
    [(x) => (x.captures[0].before.snapshot.data.complete = false), /complete scoped native/u],
    [(x) => (x.captures[0].after.windows.data[0].pid += 1), /Wrong native window or process/u],
    [(x) => (x.captures[0].after.windows.data[0].process_instance += '1'), /process instance/u],
    [
      (x) => (x.captures[0].after.snapshot.data.snapshot_id = 's1before'),
      /Reused native snapshot/u,
    ],
    [(x) => (x.captures[0].actionAt = x.captures[0].after.at), /chronological/u],
    [
      (x) => (x.captures[0].request.targetRef = '@somewhere-else:e1'),
      /Wrong native action request/u,
    ],
    [(x) => (x.captures[0].request.command = 'expand'), /Wrong native action request/u],
    [
      (x) =>
        x.captures[0].before.snapshot.data.tree.children.push({
          role: 'menuitem',
          name: 'Flow',
          ref_id: '@s1before:e2',
        }),
      /ambiguous native action target/u,
    ],
    [(x) => (x.captures[0].after.snapshot.data.tree.name = 'Other'), /Missing native outcome/u],
  ];
  for (const [mutate, error] of checks) {
    const input = qualifiedFixture(t);
    mutate(input);
    assert.throws(() => importNativeControlReceipts(input), error);
  }
});

test('writes a digest-linked v3 receipt and run and exits nonzero for failed evidence', (t) => {
  const input = qualifiedFixture(t);
  input.captures[0].after.snapshot.data.tree.states = [];
  const paths = ['inventory', 'catalog', 'requirements', 'binding', 'captures'].map((key) =>
    input.write(`${key}.json`, JSON.stringify(input[key])),
  );
  const receiptPath = join(input.root, 'receipt.json');
  const runPath = join(input.root, 'run.json');
  const cli = fileURLToPath(new URL('./native-control-evidence.mjs', import.meta.url));
  const result = spawnSync(process.execPath, [cli, '--v3', ...paths, receiptPath, runPath], {
    encoding: 'utf8',
  });
  assert.equal(result.status, 1, result.stderr);
  const receiptBytes = readFileSync(receiptPath);
  const receipt = JSON.parse(receiptBytes);
  const run = JSON.parse(readFileSync(runPath));
  assert.equal(
    run.evidenceRecords[0].sha256,
    createHash('sha256').update(receiptBytes).digest('hex'),
  );
  assert.equal(run.observations[0].status, 'failed');
  assert.equal(receipt.observations[0].status, 'failed');
  assert.equal(run.observations[0].evidenceIds[0], run.evidenceRecords[0].id);
  assert.equal(receipt.observations[0].evidenceIds, undefined);
});
