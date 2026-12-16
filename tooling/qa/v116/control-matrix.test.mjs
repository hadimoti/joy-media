import assert from 'node:assert/strict';
import test from 'node:test';
import {
  assembleContractDispositions,
  buildContractReport,
  buildV3ContractReceipt,
} from './control-contract-report.mjs';
import { reconcileMatrix } from './control-matrix.mjs';
import { inspectSource } from './inventory.mjs';
import { isSourceAction, TIMELINE_TOOLBAR_VARIANT } from './control-source-evidence.mjs';
import { TRACK_JOURNAL_VARIANT } from './control-track-journal.mjs';
import { readFileSync } from 'node:fs';
import {
  evidenceDigest,
  matrixQualification,
  observedCaseContent,
  sourceInventoryDigest,
} from './control-dispositions.mjs';

test('timeline command evidence identifies a trusted clip context leaf and exact routed label', () => {
  const path = 'apps/editor-web/src/TimelineContextMenu.tsx';
  const code = readFileSync(new URL(`../../../${path}`, import.meta.url), 'utf8');
  const [row] = inspectSource(path, code).filter(
    ({ props, iterators }) => props?.role === '"menuitem"' && iterators?.includes('menu.items.map'),
  );
  const trace = {
    trusted: true,
    source: row.id,
    domSource: row.id,
    handler: 'onClick',
    role: 'menuitem',
    timelineContextLabel: 'Split at playhead',
  };
  assert.equal(
    isSourceAction({ category: 'timeline-command', target: 'tool.split' }, row, trace),
    true,
  );
  for (const [target, change] of [
    ['tool.split', { timelineContextLabel: 'Split tool (razor)' }],
    ['clip.delete', {}],
    ['tool.split', { role: 'button' }],
    ['tool.split', { domSource: 'different-source' }],
    ['tool.split', { trusted: false }],
    ['zoom.in', { timelineContextLabel: 'Zoom in' }],
  ]) {
    assert.equal(
      isSourceAction({ category: 'timeline-command', target }, row, { ...trace, ...change }),
      false,
    );
  }
});

test('timeline toolbar command evidence requires a trusted click on the exact routed handler', () => {
  const path = 'apps/editor-web/src/TimelinePanel.tsx';
  const code = readFileSync(new URL(`../../../${path}`, import.meta.url), 'utf8');
  const rows = inspectSource(path, code);
  for (const [target, name] of [
    ['playback.toggle', 'Play'],
    ['playback.toggle', 'Pause'],
    ['playback.back1s', 'Back one second'],
    ['playback.forward1s', 'Forward one second'],
    ['track.addVideo', 'Add video track'],
    ['marker.add', 'Add marker at playhead'],
    ['tool.select', 'Select tool'],
    ['tool.snapping', 'Snapping enabled'],
    ['tool.snapping', 'Snapping disabled'],
    ['clip.paste', 'Paste clip'],
    ['zoom.in', 'Zoom in'],
    ['zoom.out', 'Zoom out'],
    ['zoom.fit', 'Fit timeline to width'],
  ]) {
    const [row] = rows.filter(({ names }) =>
      names?.['aria-label']?.some(({ kind, text }) => kind === 'exact' && text === name),
    );
    assert(row, `Missing ${name} JSX row`);
    const registration = { category: 'timeline-command', target };
    const trace = {
      trusted: true,
      source: row.id,
      domSource: row.id,
      name,
      handler: 'onClick',
      timelineToolbar: true,
    };
    assert.equal(isSourceAction(registration, row, trace, TIMELINE_TOOLBAR_VARIANT), true);
    assert.equal(isSourceAction(registration, row, trace), false);
    for (const other of [
      { trusted: false },
      { domSource: 'wrong-row' },
      { timelineToolbar: false },
      { handler: 'onKeyDown' },
      { name: 'Other command' },
    ]) {
      assert.equal(
        isSourceAction(registration, row, { ...trace, ...other }, TIMELINE_TOOLBAR_VARIANT),
        false,
      );
    }
    const matchingNameWrongHandler = { ...row, props: { ...row.props, onClick: '{unrelated}' } };
    assert.equal(
      isSourceAction(registration, matchingNameWrongHandler, trace, TIMELINE_TOOLBAR_VARIANT),
      false,
    );
  }
});

test('workspace preset evidence requires the correct trusted mapped radio handler', () => {
  const path = 'apps/editor-web/src/WorkspaceSwitcher.tsx';
  const code = readFileSync(new URL(`../../../${path}`, import.meta.url), 'utf8');
  const [row] = inspectSource(path, code).filter(
    ({ props, iterators }) =>
      props?.role === '"menuitemradio"' && iterators?.includes('WORKSPACE_PRESETS.map'),
  );
  const registration = { category: 'workspace-preset', target: 'custom', label: 'Custom' };
  const trace = {
    trusted: true,
    source: row.id,
    domSource: row.id,
    handler: 'onClick',
    role: 'menuitemradio',
    workspacePresetLabel: 'Custom',
  };
  assert.equal(isSourceAction(registration, row, trace), true);
  for (const change of [
    { workspacePresetLabel: 'Edit', name: 'Custom' },
    { workspacePresetLabel: undefined, name: 'Custom' },
    { domSource: 'different-source' },
    { trusted: false },
    { role: 'menuitem' },
  ]) {
    assert.equal(isSourceAction(registration, row, { ...trace, ...change }), false);
  }
  assert.equal(isSourceAction(registration, { ...row, iterators: [] }, trace), false);
});

function qualifyControl(input) {
  const [row] = input.inventory.rows;
  const artifact = {
    id: 'unit-format-fixture',
    path: 'unit-format-fixture.json',
    sha256: evidenceDigest({ unitFixture: true }),
    kind: 'browser',
    candidate_sha: input.source,
    build_identity: evidenceDigest({ unitBuild: true }),
    inspected: true,
  };
  input.inventory.sourceFiles = [{ path: row.path, sha256: row.sourceSha256 }];
  input.catalog.sourceInventorySha256 = sourceInventoryDigest(input.inventory);
  input.states[0].dom[0].source = row.id;
  input.observations[0].evidenceIds = [artifact.id];
  Object.assign(input.observations[0].witnesses[0], { state: 'tray', index: 0, unique: true });
  input.evidenceRecords = [artifact];
  input.sourceDispositions = [
    {
      source: row.id,
      class: 'interactive',
      sourceSha256: row.sourceSha256,
      referenceSha256: row.referenceSha256,
      caseIds: ['open-a'],
      evidenceIds: [artifact.id],
      instances: [{ state: 'tray', index: 0, caseIds: ['open-a'] }],
    },
  ];
  input.requiredCaseManifest = {
    origin: 'independent-preflight',
    candidate_sha: input.source,
    build_identity: artifact.build_identity,
    source_inventory_sha256: sourceInventoryDigest(input.inventory),
    catalog_sha256: evidenceDigest(input.catalog),
    review: {
      by: 'unit-contract-reviewer',
      at: '2026-12-14T20:00:00Z',
      reason: 'One-case unit format contract only',
    },
    cases: input.expected,
  };
  input.qualification = matrixQualification({
    ...input,
    buildIdentity: artifact.build_identity,
  });
  input.evidencePayloads = {
    [artifact.id]: {
      candidate_sha: input.source,
      build_identity: artifact.build_identity,
      source_inventory_sha256: input.qualification.source_inventory_sha256,
      finished: true,
      states: input.states,
      expected: input.expected,
      observations: input.observations.map(observedCaseContent),
    },
  };
}

function fixture() {
  const rows = inspectSource(
    'fixture.tsx',
    [
      'function Tray({ clips }) {',
      '  return clips.map((clip) => <button aria-label={`Open ${clip.label}`} onClick={clip.open} />);',
      '}',
    ].join('\n'),
  );
  const action = 'tray/open';
  return {
    source: 'source-revision',
    finished: true,
    inventory: { sha: 'source-revision', rows },
    catalog: {
      editorSource: 'source-revision',
      rows: [
        { id: action, category: 'tray' },
        { id: 'tray/remove', category: 'tray' },
      ],
    },
    states: [
      { id: 'tray', dom: [{ role: 'button', tag: 'button', visible: true, name: 'Open Clip A' }] },
    ],
    expected: [
      { id: 'open-a', action, state: 'tray', input: 'keyboard', expected: { opened: 'Clip A' } },
    ],
    observations: [],
  };
}

test('requires a new typed track command, recovered change and Undo before crediting a document case', () => {
  const input = fixture();
  const path = 'apps/editor-web/src/TimelinePanel.tsx';
  const [row] = inspectSource(
    path,
    readFileSync(new URL(`../../../${path}`, import.meta.url), 'utf8'),
  ).filter(({ props }) => props?.onClick === "{() => toggle(track.id, 'locked')}");
  const target = 'timeline.setTrackLocked';
  const action = `document-command/${target}`;
  const observed = { command: target, restored: true };
  input.inventory.rows = [row];
  input.catalog.rows = [{ id: action, target, category: 'document-command' }];
  Object.assign(input.expected[0], {
    action,
    variant: TRACK_JOURNAL_VARIANT,
    expected: observed,
    sourceRefs: [row.id],
  });
  const tracks = [
    { id: 'track-0', enabled: true },
    { id: 'track-1', enabled: true },
  ];
  input.observations.push({
    id: 'open-a',
    status: 'passed',
    witnessVersion: 2,
    observed,
    witnesses: [
      {
        source: row.id,
        domSource: row.id,
        match: 'semantic-action',
        handler: 'onClick',
        trusted: true,
        name: 'Lock V2',
        timelineTrackId: 'track-0',
      },
    ],
    documentCommandJournal: {
      projectId: 'golden-social-edit',
      before: { revision: 4, tracks },
      after: { revision: 5, tracks: [{ ...tracks[0], locked: true }, tracks[1]] },
      undo: { revision: 6, tracks },
      transactions: [
        {
          revision: 5,
          checksum: 'a2b81da5',
          payload: {
            commands: [
              {
                type: target,
                payload: { compositionId: 'root', trackId: 'track-0', locked: true },
              },
            ],
          },
        },
      ],
    },
  });
  assert.equal(reconcileMatrix(input).counts.passed, 1);
  assert.equal(reconcileMatrix(input).complete, false);
  for (const change of [
    ({ documentCommandJournal: journal }) => {
      journal.transactions[0].revision = 4;
    },
    ({ documentCommandJournal: journal }) => {
      journal.transactions[0].payload.commands[0].type = 'timeline.setTrackMuted';
    },
    ({ documentCommandJournal: journal }) => {
      journal.transactions[0].payload.commands[0].payload.trackId = 'track-1';
    },
    ({ documentCommandJournal: journal }) => {
      journal.after.tracks[0].locked = false;
    },
    ({ documentCommandJournal: journal }) => {
      journal.undo.tracks = journal.after.tracks;
    },
    ({ witnesses }) => {
      witnesses[0].timelineTrackId = 'track-1';
    },
    ({ witnesses }) => {
      witnesses[0].trusted = false;
    },
    (result) => {
      delete result.documentCommandJournal;
    },
  ]) {
    const changed = structuredClone(input);
    change(changed.observations[0]);
    assert.throws(() => reconcileMatrix(changed));
  }
});

test('expands template anchors and loop context without crediting a label as an exercised control', () => {
  const input = fixture();
  const [row] = input.inventory.rows;
  assert.equal(row.scope, 'Tray');
  assert.deepEqual(row.iterators, ['clips.map']);
  assert.deepEqual(row.names['aria-label'], [
    { kind: 'template', parts: ['Open ', ''], substitutions: ['clip.label'] },
  ]);
  const report = reconcileMatrix(input);
  assert.equal(report.sourceCandidates[0].status, 'candidate');
  assert.equal(report.sourceCandidates[0].candidates[0].name, 'Open Clip A');
  assert.deepEqual(report.sourceWithoutCase, [row.id]);
  assert.deepEqual(
    report.registrationsWithoutCase.map(({ id }) => id),
    ['tray/remove'],
  );
  assert.deepEqual(report.counts, { passed: 0, failed: 0, blocked: 0, unrun: 1 });
  assert.equal(report.complete, false);
});

test('requires a linked source, a registered action and a matching postcondition to credit a complete matrix', () => {
  const input = fixture();
  input.expected[0].sourceRefs = [input.inventory.rows[0].id];
  input.catalog.rows.pop();
  input.catalog.rows[0].sourceRef = input.inventory.rows[0].id;
  const witness = {
    source: input.inventory.rows[0].id,
    domSource: input.inventory.rows[0].id,
    match: 'semantic-action',
    handler: 'onClick',
    trusted: true,
  };
  const result = {
    id: 'open-a',
    status: 'passed',
    witnessVersion: 2,
    observed: { opened: 'Clip A' },
    witnesses: [witness],
  };
  input.observations.push(result);
  assert.equal(reconcileMatrix(input).complete, false, 'Legacy witnesses remain diagnostic');
  qualifyControl(input);
  assert.equal(reconcileMatrix(input).complete, true);
  input.finished = false;
  assert.equal(reconcileMatrix(input).complete, false);
  input.finished = true;
  witness.trusted = false;
  assert.throws(() => reconcileMatrix(input), /Unverified source event/u);
  witness.trusted = true;
  result.observed = { opened: 'Clip B' };
  assert.throws(() => reconcileMatrix(input), /does not prove its postcondition/u);
  result.status = 'blocked';
  input.evidencePayloads['unit-format-fixture'].observations =
    input.observations.map(observedCaseContent);
  assert.equal(reconcileMatrix(input).counts.blocked, 1);
  assert.equal(reconcileMatrix(input).complete, false);
  input.observations.push({ ...result });
  assert.throws(() => reconcileMatrix(input), /duplicate observed case/u);
  input.observations[1].id = 'unregistered-execution';
  assert.throws(() => reconcileMatrix(input), /Observed unexpected case/u);
  input.source = 'wrong-revision';
  assert.throws(() => reconcileMatrix(input), /same editor source/u);
});

test('keeps duplicate controls and ambiguous source names visible without crediting a pass', () => {
  const input = fixture();
  const [first] = input.inventory.rows;
  const second = { ...first, id: 'other.tsx:2:1', path: 'other.tsx' };
  input.inventory.rows.push(second);
  const control = input.states[0].dom[0];
  input.states[0].dom.push(
    { ...control },
    { ...control, source: second.id, instance: 'clip-b', name: 'custom translated label' },
    { ...control, source: 'old.tsx:99:2' },
  );
  const report = reconcileMatrix(input);
  assert.deepEqual(
    report.runtimeControls.map(({ index, status }) => [index, status]),
    [
      [0, 'ambiguous'],
      [1, 'ambiguous'],
      [2, 'source-witnessed'],
      [3, 'unindexed-marker'],
    ],
  );
  assert(report.runtimeControls.slice(0, 2).every(({ duplicate }) => duplicate));
  assert.deepEqual(
    report.sourceCandidates[1].candidates.map(({ index, match }) => [index, match]),
    [
      [0, 'template'],
      [1, 'template'],
      [2, 'marker'],
    ],
  );
  assert.deepEqual(report.sourceWithoutCase, [first.id, second.id]);
  assert.deepEqual(report.verifiedSourceActions, []);
});

test('accepts a source marker on an unnamed dynamic control as rendered evidence only', () => {
  const input = fixture();
  const [row] = input.inventory.rows;
  row.names = { 'aria-label': [{ kind: 'expression', source: 'resolveTitle(clip)' }] };
  input.states[0].dom[0].source = row.id;
  const observed = reconcileMatrix(input);
  assert.equal(observed.sourceCandidates[0].status, 'rendered');
  assert.deepEqual(observed.verifiedSourceActions, []);
  delete input.states[0].dom[0].source;
  assert.equal(reconcileMatrix(input).sourceCandidates[0].status, 'unresolved-dynamic');
});

test('blocks a duplicate menu label from crediting a different group or a stale event marker', () => {
  const input = fixture();
  const [row] = input.inventory.rows;
  input.catalog.rows[0] = {
    ...input.catalog.rows[0],
    category: 'menu',
    label: 'Delete',
    menu: 'clip',
  };
  input.expected[0].sourceRefs = [row.id];
  const witness = {
    source: row.id,
    domSource: row.id,
    handler: 'onClick',
    trusted: true,
    match: 'semantic-action',
    name: 'Delete',
    menuRole: 'item',
    menu: 'Edit',
  };
  const result = {
    id: 'open-a',
    status: 'passed',
    witnessVersion: 2,
    observed: { opened: 'Clip A' },
    witnesses: [witness],
  };
  input.observations.push(result);
  assert.throws(() => reconcileMatrix(input), /Unverified source identity/u);
  witness.menu = 'Clip';
  witness.domSource = 'another-file.tsx:10:1';
  assert.throws(() => reconcileMatrix(input), /Unverified source identity/u);
  witness.domSource = row.id;
  assert.deepEqual(reconcileMatrix(input).verifiedSourceActions, [row.id]);
  delete result.witnessVersion;
  const historical = reconcileMatrix(input);
  assert.deepEqual(historical.verifiedSourceActions, []);
  assert.deepEqual(historical.historicalSourceClaims, [row.id]);
});

test('requires a dynamic feature instance to match both the runtime hub and the list item', () => {
  const input = fixture();
  const [row] = input.inventory.rows;
  input.catalog.rows[0] = {
    ...input.catalog.rows[0],
    category: 'feature',
    target: 'create/media',
    label: 'Media',
  };
  input.expected[0].sourceRefs = [row.id];
  const witness = {
    source: row.id,
    domSource: row.id,
    handler: 'onClick',
    trusted: true,
    match: 'semantic-action',
    name: 'Media',
    role: 'tab',
    hub: 'enhance',
    feature: 'media',
  };
  input.observations.push({
    id: 'open-a',
    status: 'passed',
    witnessVersion: 2,
    observed: { opened: 'Clip A' },
    witnesses: [witness],
  });
  assert.throws(() => reconcileMatrix(input), /Unverified source identity/u);
  witness.hub = 'create';
  assert.deepEqual(reconcileMatrix(input).verifiedSourceActions, [row.id]);
});

test('v3 contract receipt binds non-JSX registration proofs and refuses JSX control substitution', () => {
  const source = 'a'.repeat(40);
  const buildIdentity = 'b'.repeat(64);
  const rows = inspectSource(
    'ipc-and-button.tsx',
    [
      "ipcMain.handle('project.save', saveHandler);",
      'const btn = <button aria-label="Save" onClick={saveHandler} />;',
    ].join('\n'),
  );
  const [callRow, jsxRow] = rows;
  const inventory = {
    sha: source,
    sourceFiles: [{ path: callRow.path, sha256: callRow.sourceSha256 }],
    rows,
  };
  const invDigest = sourceInventoryDigest(inventory);
  const catalog = {
    editorSource: source,
    sourceInventorySha256: invDigest,
    rows: [{ id: 'ipc/project.save', category: 'ipc', target: 'project.save' }],
  };
  const report = buildContractReport({
    source,
    catalog,
    suite: {
      success: true,
      numPassedTests: 1,
      numFailedTests: 0,
      testResults: [
        {
          name: 'ipc.test.ts',
          assertionResults: [{ ancestorTitles: ['ipc'], title: 'saves', status: 'passed' }],
        },
      ],
    },
    witnessRecords: [
      {
        category: 'ipc',
        target: 'project.save',
        testPath: 'ipc.test.ts',
        currentTestName: 'ipc > saves',
        accepted: true,
      },
    ],
    sourceFiles: [],
    evidencePath: 'vitest.json',
    hashFile: () => 'e'.repeat(64),
  });
  const baseRequirements = {
    origin: 'independent-preflight',
    candidate_sha: source,
    build_identity: buildIdentity,
    source_inventory_sha256: invDigest,
    catalog_sha256: evidenceDigest(catalog),
    review: { by: 'unit', at: '2026-12-16T00:00:00Z', reason: 'Unit contract' },
    cases: [
      {
        id: 'ipc/project.save@isolated-contract/contract/accepted',
        action: 'ipc/project.save',
        state: 'isolated-contract',
        input: 'contract',
        variant: 'accepted',
        expected: { outcome: 'accepted', assertionPassed: true },
        contractProofBindings: [
          {
            source: callRow.id,
            kind: 'registration',
            target: callRow.target,
            arguments: callRow.arguments,
            receiver: 'electron-ipc-main',
            invocationId: 'ipc-save-1',
          },
        ],
      },
    ],
  };

  const receipt = buildV3ContractReceipt({
    inventory,
    catalog,
    requirements: baseRequirements,
    report,
  });
  assert.equal(receipt.finished, true);
  assert.equal(receipt.observations[0].status, 'passed');
  assert.equal(receipt.observations[0].sourceProofs.length, 1);
  assert.equal(receipt.observations[0].sourceProofs[0].source, callRow.id);
  assert.equal(receipt.observations[0].sourceProofs[0].sourceSha256, callRow.sourceSha256);

  // Attempting to bind a JSX interactive control via contract receipt must fail closed.
  const illegalJsx = structuredClone(baseRequirements);
  illegalJsx.cases[0].sourceRefs = [jsxRow.id];
  assert.throws(
    () =>
      buildV3ContractReceipt({
        inventory,
        catalog,
        requirements: illegalJsx,
        report,
      }),
    /cannot substitute for interactive JSX control/u,
  );

  // 0A-05: assembleContractDispositions preserves non-JSX proofs, isolates JSX rows,
  // and retains failed observations + unresolved sources without hiding them.
  const assembled = assembleContractDispositions({
    inventory,
    receipt,
    evidenceId: 'isolated-contract/test-sha',
  });
  assert.equal(assembled.readyForNonJsxClosure, true);
  assert.equal(assembled.dispositions.length, 1);
  assert.equal(assembled.dispositions[0].source, callRow.id);
  assert.equal(assembled.dispositions[0].kind, 'registration');
  assert.deepEqual(assembled.interactiveJsxSources, [jsxRow.id]);
  assert.deepEqual(assembled.unresolvedNonJsxSources, []);

  const failingReceipt = structuredClone(receipt);
  failingReceipt.observations[0].status = 'failed';
  const failedAssembled = assembleContractDispositions({
    inventory,
    receipt: failingReceipt,
    evidenceId: 'isolated-contract/test-sha',
  });
  assert.equal(failedAssembled.readyForNonJsxClosure, false);
  assert.equal(failedAssembled.failedObservations.length, 1);
  assert.deepEqual(failedAssembled.unresolvedNonJsxSources, [callRow.id]);

  const forgedJsxReceipt = structuredClone(receipt);
  forgedJsxReceipt.observations[0].sourceProofs[0].source = jsxRow.id;
  assert.throws(
    () => assembleContractDispositions({ inventory, receipt: forgedJsxReceipt }),
    /Interactive JSX control cannot receive a contract disposition/u,
  );
});
