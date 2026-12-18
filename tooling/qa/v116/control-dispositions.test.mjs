import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

import {
  dedupeEvidenceRecords,
  evidenceDigest,
  matrixQualification,
  observedCaseContent,
  sourceInventoryDigest,
} from './control-dispositions.mjs';
import { reconcileMatrix } from './control-matrix.mjs';
import { inspectSource, inventory } from './inventory.mjs';

function freezeRequirements(input, buildIdentity) {
  input.requiredCaseManifest = {
    origin: 'independent-preflight',
    candidate_sha: input.source,
    build_identity: buildIdentity,
    source_inventory_sha256: sourceInventoryDigest(input.inventory),
    catalog_sha256: evidenceDigest(input.catalog),
    review: {
      by: 'unit-requirements-reviewer',
      at: '2026-12-14T20:00:00Z',
      reason: 'Synthetic unit contract only',
    },
    cases: structuredClone(input.expected),
  };
  input.qualification = matrixQualification({ ...input, buildIdentity });
}

function bindReceipts(input) {
  input.evidencePayloads = Object.fromEntries(
    input.evidenceRecords.map((artifact) => {
      const observations = input.observations.filter((row) =>
        row.evidenceIds?.includes(artifact.id),
      );
      const ids = new Set(observations.map(({ id }) => id));
      const payload = structuredClone({
        candidate_sha: input.source,
        build_identity: input.qualification.build_identity,
        source_inventory_sha256: input.qualification.source_inventory_sha256,
        finished: true,
        expected: input.expected.filter(({ id }) => ids.has(id)),
        observations: observations.map(observedCaseContent),
        states: input.states,
      });
      if (artifact.kind === 'native') {
        payload.nativeContext = {
          processId: 123,
          windowId: 'w-123',
          isolatedProfile: 'unit-isolated-profile',
          build_identity: input.qualification.build_identity,
          executableSha256: evidenceDigest('unit-executable'),
          rendererSha256: input.catalog.stage.entry,
          mainSha256: evidenceDigest('unit-main'),
          preloadSha256: evidenceDigest('unit-preload'),
          workerSha256: evidenceDigest('unit-worker'),
        };
        payload.nativeReceipts = observations.map((result, index) => ({
          caseId: result.id,
          processId: 123,
          windowId: 'w-123',
          request: {
            command: input.expected.find(({ id }) => id === result.id).nativeCommand,
            targetRef: `@s${index}before:e1`,
            processId: 123,
            windowId: 'w-123',
          },
          before: {
            processId: 123,
            windowId: 'w-123',
            snapshotId: `s${index}before`,
            targetRef: `@s${index}before:e1`,
            targetMatches: 1,
          },
          action: {
            ok: true,
            command: 'click',
            data: {
              disposition: { delivery: 'delivered_unverified' },
              surfaces: [{ id: 'w-123', type: 'window' }],
            },
          },
          after: {
            processId: 123,
            windowId: 'w-123',
            snapshotId: `s${index}after`,
            inspected: true,
            observed: structuredClone(result.observed),
          },
        }));
      }
      return [artifact.id, payload];
    }),
  );
}

function assertBlocked(input) {
  let report;
  try {
    report = reconcileMatrix(input);
  } catch (error) {
    assert(error instanceof assert.AssertionError);
    return;
  }
  assert.equal(report.complete, false);
}

function fixture() {
  const source = [
    "const FEATURE_ROUTES = ['a', 'b'];",
    "registry.register('open', open);",
    "document.addEventListener('keydown', onKeys);",
    'const control = <button aria-label="Open" onClick={open} />;',
    'const wrapper = <ActionButton onClick={open} />;',
    'const data = <div role="status">Saved</div>;',
    "legacy.register('old-open', redirect);",
  ].join('\n');
  const rows = inspectSource('unit-mixed-inventory.tsx', source);
  assert.equal(rows.length, 7);
  const [catalog, registration, wiring, control, delegated, data, retired] = rows;
  const buildIdentity = evidenceDigest({ unitBuild: true });
  const input = {
    source: 'unit-candidate',
    finished: true,
    inventory: {
      sha: 'unit-candidate',
      sourceFiles: [{ path: control.path, sha256: control.sourceSha256 }],
      rows,
    },
    catalog: {
      editorSource: 'unit-candidate',
      stage: { entry: evidenceDigest('unit-renderer') },
      rows: [
        { id: 'open/a', category: 'unit-action', sourceRef: control.id, handler: 'onClick' },
        { id: 'open/b', category: 'unit-action' },
      ],
      declarations: [
        {
          source: catalog.id,
          target: catalog.target,
          variants: [
            { id: 'a', action: 'open/a' },
            { id: 'b', action: 'open/b' },
          ],
        },
      ],
    },
    states: [
      {
        id: 'unit-tray',
        dom: [
          { tag: 'button', role: 'button', name: 'Open', visible: true, source: control.id },
          { tag: 'div', role: 'status', name: 'Saved', visible: true, source: data.id },
        ],
      },
    ],
    expected: [],
    observations: [],
    evidenceRecords: ['native', 'contract'].map((kind) => ({
      id: `unit-${kind}-format`,
      kind,
      path: 'synthetic-format-fixture.json',
      sha256: evidenceDigest({ unitFixture: true }),
      candidate_sha: 'unit-candidate',
      build_identity: buildIdentity,
      inspected: true,
    })),
    sourceDispositions: [],
  };
  const add = (id, action, inputMethod, expected, extra = {}) => {
    input.expected.push({
      id,
      action,
      state: 'unit-tray',
      input: inputMethod,
      ...(inputMethod === 'contract' ? {} : { nativeCommand: 'click' }),
      expected,
      ...extra,
    });
    const result = {
      id,
      status: 'passed',
      observed: expected,
      evidenceIds: [inputMethod === 'contract' ? 'unit-contract-format' : 'unit-native-format'],
    };
    input.observations.push(result);
    return result;
  };
  const witness = {
    source: control.id,
    domSource: control.id,
    handler: 'onClick',
    trusted: true,
    match: 'semantic-action',
    state: 'unit-tray',
    index: 0,
    unique: true,
  };
  for (const [id, method] of [
    ['click', 'pointer'],
    ['semantic', 'agent-desktop-mcp'],
  ]) {
    const result = add(
      id,
      'open/a',
      method,
      { opened: 'a' },
      {
        sourceRefs: [control.id],
        catalogVariant: 'a',
      },
    );
    Object.assign(result, { witnessVersion: 2, witnesses: [{ ...witness }] });
  }
  const proof = (result, row, kind, extra = {}) => {
    result.sourceProofs ??= [];
    result.sourceProofs.push({
      source: row.id,
      kind,
      trusted: true,
      sourceSha256: row.sourceSha256,
      referenceSha256: row.referenceSha256,
      action: input.expected.find(({ id }) => id === result.id).action,
      observed: result.observed,
      ...extra,
    });
  };
  for (const [id, outcome] of [
    ['accepted', 'accepted'],
    ['refused', 'refused'],
  ]) {
    proof(
      add(id, 'open/a', 'contract', { outcome, historyEntries: outcome === 'accepted' ? 1 : 0 }),
      registration,
      'registration',
      {
        target: registration.target,
        arguments: registration.arguments,
        receiver: 'unit-command-authority',
        invocationId: `unit-invocation-${id}`,
      },
    );
  }
  add('variant-b', 'open/b', 'contract', { opened: 'b' }, { catalogVariant: 'b' });
  proof(add('catalog', 'open/a', 'contract', { shipped: ['a', 'b'] }), catalog, 'catalog', {
    target: catalog.target,
    declaredValues: catalog.values,
    variantIds: ['a', 'b'],
  });
  proof(add('lifecycle', 'open/a', 'contract', { dispatches: 1, remaining: 0 }), wiring, 'wiring', {
    target: wiring.target,
    arguments: wiring.arguments,
    ownerAction: 'open/a',
    dispatchId: 'unit-dispatch',
    dispatched: true,
    lifecycle: { attached: 3, detached: 3, remaining: 0 },
    duplicateDispatches: 0,
    staleCallbacks: 0,
  });
  proof(input.observations[0], delegated, 'delegated', {
    ownerSource: control.id,
    instance: 'unit-instance',
    rendered: true,
  });
  proof(add('dependency', 'open/a', 'contract', { retained: true }), data, 'dependency', {
    ownerAction: 'open/a',
    retained: true,
  });
  proof(
    add('retirement', 'open/b', 'contract', { oldInvoked: false, destinationOpened: true }),
    retired,
    'retirement',
    { mode: 'redirect', destinationAction: 'open/b', negativePassed: true },
  );
  const disposition = (row, kind, caseIds, extra = {}) => ({
    source: row.id,
    class: kind,
    sourceSha256: row.sourceSha256,
    referenceSha256: row.referenceSha256,
    caseIds,
    evidenceIds: ['unit-native-format', 'unit-contract-format'],
    ...extra,
  });
  const review = { by: 'unit-reviewer', at: '2026-12-14T20:00:00Z', reason: 'Unit fixture only' };
  input.sourceDispositions.push(
    disposition(control, 'interactive', ['click', 'semantic'], {
      instances: [{ state: 'unit-tray', index: 0, caseIds: ['click', 'semantic'] }],
    }),
    disposition(registration, 'registration', ['accepted', 'refused']),
    disposition(catalog, 'catalog', ['catalog'], {
      variants: [
        { id: 'a', action: 'open/a', caseIds: ['click', 'semantic'] },
        { id: 'b', action: 'open/b', caseIds: ['variant-b'] },
      ],
    }),
    disposition(wiring, 'wiring', ['lifecycle'], { ownerAction: 'open/a' }),
    disposition(delegated, 'delegated', ['click'], { ownerSource: control.id }),
    disposition(data, 'noninteractive', ['dependency'], { ownerAction: 'open/a', review }),
    disposition(retired, 'retired', ['retirement'], { review }),
  );
  input.catalog.sourceInventorySha256 = sourceInventoryDigest(input.inventory);
  freezeRequirements(input, buildIdentity);
  bindReceipts(input);
  return input;
}

const find = (input, kind) => input.sourceDispositions.find((row) => row.class === kind);
const result = (input, id) => input.observations.find((row) => row.id === id);
const renew = (input) => {
  input.qualification = matrixQualification({
    ...input,
    buildIdentity: input.qualification.build_identity,
  });
};

test('a complete mixed inventory resolves all references once without making declarations into clicks', () => {
  const report = reconcileMatrix(fixture());
  assert.equal(report.complete, true);
  assert.equal(report.coverageCounts.staticSourceReferences, 7);
  assert.equal(report.coverageCounts.resolvedSourceReferences, 7);
  assert.equal(report.coverageCounts.renderedInstances, 2);
  assert.equal(report.coverageCounts.attempts, 9);
  assert.equal(report.coverageCounts.registeredActions, 2);
  assert.equal(report.verifiedSourceActions.length, 1);
  for (const kind of [
    'interactive',
    'registration',
    'catalog',
    'wiring',
    'delegated',
    'noninteractive',
    'retired',
  ])
    assert.equal(report.sourceReconciliation.classCounts[kind], 1);
});

test('unclassified rows remain present and block acceptance, including non-JSX rows', () => {
  for (const kind of [
    'interactive',
    'registration',
    'catalog',
    'wiring',
    'delegated',
    'noninteractive',
    'retired',
  ]) {
    const input = fixture();
    const missing = find(input, kind);
    input.sourceDispositions = input.sourceDispositions.filter((row) => row !== missing);
    const report = reconcileMatrix(input);
    assert.equal(report.complete, false, kind);
    assert.equal(report.sourceReconciliation.records.length, 7);
    assert(report.sourceWithoutCase.includes(missing.source));
  }
});

test('duplicate, unknown and changed classifications fail closed', () => {
  const duplicate = fixture();
  duplicate.sourceDispositions.push({ ...duplicate.sourceDispositions[0] });
  assert.throws(() => reconcileMatrix(duplicate), /duplicate source disposition/u);
  const unknown = fixture();
  unknown.sourceDispositions[0].source = 'missing.tsx:1:1';
  assert.throws(() => reconcileMatrix(unknown), /Unknown disposition source/u);
  const unknownClass = fixture();
  unknownClass.sourceDispositions[0].class = 'waived';
  assert.throws(() => reconcileMatrix(unknownClass), /Unknown source evidence class/u);
  for (const field of ['sourceSha256', 'referenceSha256']) {
    const input = fixture();
    input.sourceDispositions[0][field] = 'f'.repeat(64);
    assert.throws(() => reconcileMatrix(input), /Stale source\/reference hash/u);
  }
});

test('the frozen source, build, catalog and exact required-case list cannot drift', () => {
  const source = fixture();
  source.inventory.rows.pop();
  assert.throws(() => reconcileMatrix(source), /different source tree/u);
  const bytes = fixture();
  bytes.inventory.sourceFiles[0].sha256 = 'f'.repeat(64);
  assert.throws(() => reconcileMatrix(bytes), /different source tree/u);
  const cases = fixture();
  cases.expected = cases.expected.filter(({ id }) => id !== 'semantic');
  cases.observations = cases.observations.filter(({ id }) => id !== 'semantic');
  assert.throws(() => reconcileMatrix(cases), /required-case qualification/u);
  const build = fixture();
  build.evidenceRecords[0].build_identity = 'f'.repeat(64);
  assert.throws(() => reconcileMatrix(build), /Stale artifact build/u);
  const catalog = fixture();
  catalog.catalog.rows[0].label = 'Changed';
  assert.throws(() => reconcileMatrix(catalog), /required-case qualification/u);
});

test('historical, uninspected and incorrectly typed evidence receives no new credit', () => {
  const legacy = fixture();
  delete legacy.qualification;
  assert.equal(reconcileMatrix(legacy).complete, false);
  for (const mutate of [
    (input) => {
      input.evidenceRecords[0].inspected = false;
    },
    (input) => {
      input.evidenceRecords[0].kind = 'contract';
    },
    (input) => {
      delete result(input, 'click').evidenceIds;
    },
    (input) => {
      delete result(input, 'click').witnessVersion;
    },
  ]) {
    const input = fixture();
    mutate(input);
    assertBlocked(input);
  }
});

test('every source proof needs a trusted same-source result and its class-specific trace', () => {
  for (const id of ['accepted', 'catalog', 'lifecycle', 'dependency', 'retirement']) {
    const input = fixture();
    result(input, id).sourceProofs[0].trusted = false;
    bindReceipts(input);
    assertBlocked(input);
  }
  for (const mutate of [
    (input) => {
      delete result(input, 'accepted').sourceProofs[0].receiver;
    },
    (input) => {
      result(input, 'accepted').sourceProofs[0].arguments = ['wrong'];
    },
    (input) => {
      result(input, 'lifecycle').sourceProofs[0].lifecycle.remaining = 1;
    },
    (input) => {
      result(input, 'lifecycle').sourceProofs[0].lifecycle.detached = 2;
    },
    (input) => {
      result(input, 'lifecycle').sourceProofs[0].duplicateDispatches = 1;
    },
    (input) => {
      result(input, 'lifecycle').sourceProofs[0].staleCallbacks = 1;
    },
    (input) => {
      result(input, 'dependency').sourceProofs[0].retained = false;
    },
    (input) => {
      result(input, 'retirement').sourceProofs[0].negativePassed = false;
    },
  ]) {
    const input = fixture();
    mutate(input);
    bindReceipts(input);
    assertBlocked(input);
  }
});

test('catalog coverage is set equality with a witnessed outcome for every shipped variant', () => {
  for (const mutate of [
    (input) => {
      find(input, 'catalog').variants.pop();
    },
    (input) => {
      find(input, 'catalog').variants.pop();
      result(input, 'catalog').sourceProofs[0].variantIds.pop();
    },
    (input) => {
      result(input, 'catalog').sourceProofs[0].variantIds.push('unknown');
    },
    (input) => {
      result(input, 'catalog').sourceProofs[0].declaredValues = ['a'];
    },
    (input) => {
      find(input, 'catalog').variants[1].caseIds = [];
    },
    (input) => {
      find(input, 'catalog').variants[1].action = 'unknown';
    },
    (input) => {
      result(input, 'variant-b').status = 'blocked';
    },
    (input) => {
      input.expected.find(({ id }) => id === 'variant-b').catalogVariant = 'a';
      renew(input);
    },
  ]) {
    const input = fixture();
    mutate(input);
    assertBlocked(input);
  }
});

test('a contract, data label or owner-free wrapper cannot replace interactive behavior', () => {
  const input = fixture();
  find(input, 'interactive').class = 'noninteractive';
  Object.assign(find(input, 'noninteractive'), {
    review: { by: 'unit', at: '2026-12-14T20:00:00Z', reason: 'Not a valid exemption' },
    ownerAction: 'open/a',
  });
  assert.equal(reconcileMatrix(input).complete, false);
  const contract = fixture();
  contract.expected[0].input = 'contract';
  renew(contract);
  assertBlocked(contract);
  const owner = fixture();
  find(owner, 'delegated').ownerSource = 'missing-owner';
  assert.throws(() => reconcileMatrix(owner), /Unknown delegated owner/u);
  const cycle = fixture();
  find(cycle, 'delegated').ownerSource = find(cycle, 'delegated').source;
  assert.throws(() => reconcileMatrix(cycle), /Cyclic delegated source ownership/u);
});

test('missing physical/semantic cases, original failures and failed witnesses remain blocking', () => {
  for (const id of ['click', 'semantic']) {
    const input = fixture();
    input.observations = input.observations.filter((row) => row.id !== id);
    bindReceipts(input);
    assert.equal(reconcileMatrix(input).complete, false);
  }
  const failed = fixture();
  failed.expected.push({ ...failed.expected[0], id: 'original-failed-attempt' });
  failed.observations.push({
    id: 'original-failed-attempt',
    status: 'failed',
    observed: { opened: false },
  });
  freezeRequirements(failed, failed.qualification.build_identity);
  bindReceipts(failed);
  assert.equal(reconcileMatrix(failed).counts.failed, 1);
  assert.equal(reconcileMatrix(failed).complete, false);
  const witness = fixture();
  witness.failedWitnesses = [{ action: 'open/a', test: 'failed-original' }];
  assert.equal(reconcileMatrix(witness).complete, false);
});

test('runtime unknowns, stale markers and unexercised duplicate occurrences stay open', () => {
  for (const mutate of [
    (input) => {
      input.states[0].dom[0].source = 'old.tsx:1:1';
    },
    (input) => {
      input.states[0].dom[0].tag = 'input';
    },
    (input) => {
      delete input.states[0].dom[0].source;
    },
    (input) => {
      input.states[0].dom.push({ ...input.states[0].dom[0] });
    },
    (input) => {
      result(input, 'click').witnesses[0].unique = false;
    },
  ]) {
    const input = fixture();
    mutate(input);
    bindReceipts(input);
    const report = reconcileMatrix(input);
    assert.equal(report.complete, false);
    assert(report.sourceReconciliation.runtimeUnresolved.length > 0);
  }
});

test('the CLI reads the actual linked evidence bytes and rejects an altered artifact', () => {
  const directory = mkdtempSync(join(tmpdir(), 'joy-v116-source-gate-'));
  try {
    const input = fixture();
    for (const entry of input.evidenceRecords) {
      const artifact = join(directory, `${entry.id}.json`);
      const body = JSON.stringify(input.evidencePayloads[entry.id]);
      writeFileSync(artifact, body);
      entry.path = artifact;
      entry.sha256 = createHash('sha256').update(body).digest('hex');
    }
    const save = (name, value) => {
      const path = join(directory, name + '.json');
      writeFileSync(path, JSON.stringify(value));
      return path;
    };
    const args = [
      fileURLToPath(new URL('./control-matrix.mjs', import.meta.url)),
      save('inventory', input.inventory),
      save('catalog', input.catalog),
      save('run', input),
      join(directory, 'report.json'),
      '--requirements',
      save('requirements', input.requiredCaseManifest),
    ];
    execFileSync(process.execPath, args, { stdio: 'pipe' });
    writeFileSync(input.evidenceRecords[0].path, 'changed');
    assert.throws(
      () => execFileSync(process.execPath, args, { stdio: 'pipe' }),
      (error) => String(error.stderr).includes('Changed evidence artifact'),
    );
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('irrelevant, altered or trimmed raw receipts cannot be promoted by linking their filename', () => {
  for (const mutate of [
    (input) => {
      input.evidencePayloads['unit-native-format'] = { unrelated: true };
    },
    (input) => {
      input.evidencePayloads['unit-native-format'].observations[0].observed = { opened: false };
    },
    (input) => {
      input.observations = input.observations.filter(({ id }) => id !== 'click');
    },
    (input) => {
      delete input.evidencePayloads['unit-native-format'].nativeContext;
    },
    (input) => {
      input.evidencePayloads['unit-native-format'].nativeReceipts[0].windowId = 'w-456';
    },
    (input) => {
      input.evidencePayloads['unit-native-format'].nativeReceipts[0].before.targetMatches = 2;
    },
    (input) => {
      input.evidencePayloads['unit-native-format'].nativeReceipts[0].after.snapshotId = 's0before';
    },
    (input) => {
      input.evidencePayloads['unit-native-format'].nativeReceipts[0].after.inspected = false;
    },
    (input) => {
      input.evidencePayloads['unit-native-format'].nativeReceipts[0].after.observed = {
        opened: false,
      };
    },
  ]) {
    const input = fixture();
    mutate(input);
    assertBlocked(input);
  }
});

test('regenerating qualification cannot silently shrink an independently reviewed requirement list', () => {
  const input = fixture();
  input.expected = input.expected.filter(({ id }) => id !== 'semantic');
  input.observations = input.observations.filter(({ id }) => id !== 'semantic');
  renew(input);
  assert.throws(() => reconcileMatrix(input), /independently required case manifest/u);
});

test('nonignored untracked runtime files join the inventory and invalidate prior qualification', () => {
  const directory = mkdtempSync(join(tmpdir(), 'joy-v116-source-tree-'));
  try {
    const git = (...args) => execFileSync('git', args, { cwd: directory, stdio: 'pipe' });
    git('init', '--quiet');
    mkdirSync(join(directory, 'apps/editor-web/src'), { recursive: true });
    writeFileSync(
      join(directory, 'apps/editor-web/src/base.tsx'),
      '<button onClick={open}>Open</button>',
    );
    git('add', '.');
    git(
      '-c',
      'user.name=Unit',
      '-c',
      'user.email=unit@example.invalid',
      'commit',
      '-qm',
      'unit fixture',
    );
    const before = inventory({ sourceRoot: directory });
    writeFileSync(
      join(directory, 'apps/editor-web/src/untracked.tsx'),
      '<button onClick={close}>Close</button>',
    );
    writeFileSync(
      join(directory, 'apps/editor-web/src/untracked.test.tsx'),
      '<button>Not runtime</button>',
    );
    const after = inventory({ sourceRoot: directory });
    assert.equal(after.rows.length, before.rows.length + 1);
    assert.equal(after.sourceFiles.length, before.sourceFiles.length + 1);
    assert.notEqual(sourceInventoryDigest(before), sourceInventoryDigest(after));
    assert.equal(before.sha, after.sha);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('a listener cannot bypass lifecycle accounting by claiming registration evidence', () => {
  const input = fixture();
  const row = find(input, 'wiring');
  row.class = 'registration';
  Object.assign(result(input, 'lifecycle').sourceProofs[0], {
    kind: 'registration',
    receiver: 'unit',
    invocationId: 'unit-invocation',
  });
  bindReceipts(input);
  const report = reconcileMatrix(input);
  assert.equal(report.complete, false);
  assert(
    report.sourceReconciliation.records
      .find(({ source }) => source === row.source)
      .issues.includes('Listener calls require lifecycle ownership evidence'),
  );
});

test('an unreachable retirement cannot excuse a still-visible interactive control', () => {
  const input = fixture();
  const row = find(input, 'interactive');
  row.class = 'retired';
  row.review = { by: 'unit', at: '2026-12-14T20:00:00Z', reason: 'Adversarial unit claim' };
  for (const id of row.caseIds) {
    result(input, id).sourceProofs ??= [];
    result(input, id).sourceProofs.push({
      source: row.source,
      kind: 'retirement',
      trusted: true,
      sourceSha256: row.sourceSha256,
      referenceSha256: row.referenceSha256,
      action: 'open/a',
      observed: result(input, id).observed,
      negativePassed: true,
      mode: 'unreachable',
    });
  }
  bindReceipts(input);
  const report = reconcileMatrix(input);
  assert.equal(report.complete, false);
  assert(report.sourceReconciliation.runtimeUnresolved.some(({ marker }) => marker === row.source));
});
test('native input requires native receipts for catalog variants without JSX bindings', () => {
  const input = fixture();
  const item = input.expected.find(({ id }) => id === 'variant-b');
  item.input = 'agent-desktop-mcp';
  item.nativeCommand = 'click';
  freezeRequirements(input, input.qualification.build_identity);
  bindReceipts(input);
  const report = reconcileMatrix(input);
  assert.equal(report.complete, false);
  assert(report.sourceReconciliation.outcomeUnresolved.includes('variant-b'));
  assert(
    report.sourceReconciliation.records
      .find(({ class: kind }) => kind === 'catalog')
      .issues.includes('Missing inspected native outcome evidence: variant-b'),
  );
});

test('supplemental native cases without source bindings still require inspected outcome evidence', () => {
  const input = fixture();
  input.expected.push({
    id: 'extra-native',
    action: 'open/a',
    state: 'unit-tray',
    input: 'agent-desktop-mcp',
    nativeCommand: 'click',
    expected: { opened: 'a' },
  });
  input.observations.push({ id: 'extra-native', status: 'passed', observed: { opened: 'a' } });
  freezeRequirements(input, input.qualification.build_identity);
  bindReceipts(input);
  const report = reconcileMatrix(input);
  assert.equal(report.complete, false);
  assert.deepEqual(report.sourceReconciliation.outcomeUnresolved, ['extra-native']);
  result(input, 'extra-native').evidenceIds = ['unit-native-format'];
  bindReceipts(input);
  assert.equal(reconcileMatrix(input).complete, true);
});

test('native action requests bind exact target, command and both snapshot identities', () => {
  for (const mutate of [
    (receipt) => {
      delete receipt.request;
    },
    (receipt) => {
      receipt.request.targetRef = '@s0before:e2';
    },
    (receipt) => {
      receipt.request.command = 'type';
    },
    (receipt) => {
      receipt.request.processId = 456;
    },
    (receipt) => {
      receipt.request.windowId = 'w-456';
    },
    (receipt) => {
      receipt.action.command = 'type';
    },
    (receipt) => {
      receipt.before.processId = 456;
    },
    (receipt) => {
      receipt.before.windowId = 'w-456';
    },
    (receipt) => {
      receipt.after.processId = 456;
    },
    (receipt) => {
      receipt.after.windowId = 'w-456';
    },
  ]) {
    const input = fixture();
    mutate(input.evidencePayloads['unit-native-format'].nativeReceipts[0]);
    const report = reconcileMatrix(input);
    assert.equal(report.complete, false);
    assert(report.sourceReconciliation.outcomeUnresolved.includes('click'));
  }
});

test('rendered delegated wrapper instances resolve via owner semantic-action witness and fail closed when unbacked', () => {
  const input = fixture();
  const delegatedRow = input.inventory.rows.find((row) => row.tag === 'ActionButton');
  const delegatedDisposition = find(input, 'delegated');
  // Add a visible rendered DOM instance of the delegated wrapper itself.
  input.states[0].dom.push({
    tag: 'ActionButton',
    role: 'button',
    name: 'Open',
    visible: true,
    source: delegatedRow.id,
  });
  const delegatedIndex = input.states[0].dom.length - 1;
  // Without an instance binding on the delegated disposition, the rendered wrapper stays unresolved.
  bindReceipts(input);
  let report = reconcileMatrix(input);
  assert.equal(report.complete, false);
  assert(
    report.sourceReconciliation.runtimeUnresolved.some(({ marker }) => marker === delegatedRow.id),
  );

  // Binding the exact rendered instance and delegated proof with owner's trusted semantic-action resolves it.
  delegatedDisposition.instances = [
    { state: 'unit-tray', index: delegatedIndex, caseIds: ['click'] },
  ];
  const clickProof = result(input, 'click').sourceProofs.find((p) => p.source === delegatedRow.id);
  clickProof.state = 'unit-tray';
  clickProof.index = delegatedIndex;
  bindReceipts(input);
  report = reconcileMatrix(input);
  assert.equal(report.complete, true);
  assert.equal(report.sourceReconciliation.runtimeUnresolved.length, 0);
  assert.deepEqual(report.sourceReconciliation.unresolvedByKind, { jsx: 0, catalog: 0, call: 0 });

  // Mismatched delegated proof index fails closed.
  clickProof.index = delegatedIndex + 1;
  bindReceipts(input);
  report = reconcileMatrix(input);
  assert.equal(report.complete, false);
  assert(
    report.sourceReconciliation.runtimeUnresolved.some(({ marker }) => marker === delegatedRow.id),
  );
});

test('unresolvedByKind reports unresolved jsx, catalog, and call references separately without omission', () => {
  const input = fixture();
  const dropped = new Set([
    find(input, 'interactive').source,
    find(input, 'catalog').source,
    find(input, 'wiring').source,
  ]);
  input.sourceDispositions = input.sourceDispositions.filter(({ source }) => !dropped.has(source));
  const report = reconcileMatrix(input);
  assert.equal(report.complete, false);
  // Dropping interactive also cascades to its delegated wrapper (both jsx), plus catalog + call.
  assert.equal(report.sourceWithoutCase.length, 4);
  assert.deepEqual(report.sourceReconciliation.unresolvedByKind, { jsx: 2, catalog: 1, call: 1 });
});

test('dedupeEvidenceRecords collapses identical shared artifacts and fails closed on conflicting metadata', () => {
  const shared = {
    id: 'shared-contract',
    kind: 'contract',
    path: '/tmp/receipt.json',
    sha256: 'a'.repeat(64),
    candidate_sha: 'b'.repeat(40),
    build_identity: 'c'.repeat(64),
    inspected: true,
  };
  assert.deepEqual(dedupeEvidenceRecords([shared, { ...shared }]), [shared]);
  assert.throws(
    () => dedupeEvidenceRecords([shared, { ...shared, sha256: 'f'.repeat(64) }]),
    /Conflicting duplicate evidence artifact: shared-contract/u,
  );
});
