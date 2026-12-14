import assert from 'node:assert/strict';
import test from 'node:test';
import { reconcileMatrix } from './control-matrix.mjs';
import { inspectSource } from './inventory.mjs';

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
  const witness = {
    source: input.inventory.rows[0].id,
    match: 'semantic-action',
    handler: 'onClick',
    trusted: true,
  };
  const result = {
    id: 'open-a',
    status: 'passed',
    observed: { opened: 'Clip A' },
    witnesses: [witness],
  };
  input.observations.push(result);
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
  assert.equal(reconcileMatrix(input).counts.blocked, 1);
  assert.equal(reconcileMatrix(input).complete, false);
  input.observations.push({ ...result });
  assert.throws(() => reconcileMatrix(input), /duplicate observed case/u);
  input.observations[1].id = 'unregistered-execution';
  assert.throws(() => reconcileMatrix(input), /Observed unexpected case/u);
  input.source = 'wrong-revision';
  assert.throws(() => reconcileMatrix(input), /same editor source/u);
});
