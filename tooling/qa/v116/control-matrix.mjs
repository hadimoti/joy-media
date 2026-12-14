import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { isSourceAction, reconcileSourceControls } from './control-source-evidence.mjs';

const acceptedStatuses = new Set(['passed', 'failed', 'blocked']);

function unique(items, key, kind) {
  const entries = new Map();
  for (const item of items) {
    const id = key(item);
    assert(id && !entries.has(id), `Missing or duplicate ${kind}: ${id}`);
    entries.set(id, item);
  }
  return entries;
}

export function reconcileMatrix({
  source,
  finished,
  inventory,
  catalog,
  states,
  expected,
  observations,
}) {
  assert.equal(
    inventory.sha,
    catalog.editorSource,
    'Source inventory and catalog must use the same editor source',
  );
  assert.equal(
    source,
    inventory.sha,
    'Observed cases must use the same editor source as the inventory',
  );
  const stateIds = unique(states, ({ id }) => id, 'state');
  const registrations = unique(catalog.rows, ({ id }) => id, 'catalog registration');
  const sourceIds = unique(inventory.rows, ({ id }) => id, 'static source');
  const cases = unique(expected, ({ id }) => id, 'expected case');
  const results = unique(observations, ({ id }) => id, 'observed case');
  const boundSource = new Set();
  const historicalSourceClaims = new Set();
  const supportingSource = new Set();
  const coveredActions = new Set();
  const verifiedActions = new Set();
  for (const item of cases.values()) {
    assert(stateIds.has(item.state), `Unknown state for ${item.id}: ${item.state}`);
    assert(
      registrations.has(item.action),
      `Unknown registered action for ${item.id}: ${item.action}`,
    );
    assert(item.input && item.expected, `Missing input or postcondition for ${item.id}`);
    coveredActions.add(item.action);
    for (const source of item.sourceRefs ?? []) {
      assert(sourceIds.has(source), `Unknown static source for ${item.id}: ${source}`);
    }
  }
  for (const result of results.values()) {
    assert(cases.has(result.id), `Observed unexpected case ${result.id}`);
    assert(acceptedStatuses.has(result.status), `Invalid status for ${result.id}`);
    assert(Object.hasOwn(result, 'observed'), `Missing observed outcome for ${result.id}`);
    if (result.status === 'passed') {
      const item = cases.get(result.id);
      assert.deepEqual(
        result.observed,
        item.expected,
        `Passed case ${result.id} does not prove its postcondition`,
      );
      verifiedActions.add(item.action);
      for (const witness of result.witnesses ?? []) {
        if (witness.match !== 'supporting-event' && witness.match !== 'semantic-action') continue;
        const row = sourceIds.get(witness.source);
        assert(
          witness.trusted && row?.handlers.includes(witness.handler),
          `Unverified source event for ${item.id}: ${witness.source}`,
        );
        supportingSource.add(witness.source);
        if (witness.match === 'semantic-action' && result.witnessVersion === 2) {
          assert(
            isSourceAction(registrations.get(item.action), row, witness, item.variant),
            `Unverified source identity for ${item.id}: ${witness.source}`,
          );
        }
      }
      for (const source of item.sourceRefs ?? []) {
        assert(
          result.witnesses?.some(
            (witness) => witness.match === 'semantic-action' && witness.source === source,
          ),
          `No semantic witness for ${item.id}: ${source}`,
        );
        if (result.witnessVersion === 2) boundSource.add(source);
        else historicalSourceClaims.add(source);
      }
    }
  }
  const { sourceCandidates, runtimeControls } = reconcileSourceControls(inventory.rows, states);
  const registrationsWithoutCase = catalog.rows.filter(({ id }) => !coveredActions.has(id));
  const registrationsWithoutPass = catalog.rows.filter(({ id }) => !verifiedActions.has(id));
  const sourceWithoutCase = inventory.rows
    .filter(({ id }) => !boundSource.has(id))
    .map(({ id }) => id);
  const missingRegistrationCounts = {};
  for (const { category } of registrationsWithoutCase) {
    missingRegistrationCounts[category] = (missingRegistrationCounts[category] ?? 0) + 1;
  }
  const matrix = expected.map((item) => ({
    ...item,
    result: results.get(item.id) ?? { status: 'unrun' },
  }));
  const counts = Object.fromEntries(
    ['passed', 'failed', 'blocked', 'unrun'].map((status) => [
      status,
      matrix.filter(({ result }) => result.status === status).length,
    ]),
  );
  return {
    sha: inventory.sha,
    finished: finished === true,
    stage: catalog.stage,
    counts,
    states: states.map(({ id, dom, evidence }) => ({ id, domCount: dom.length, evidence })),
    cases: matrix,
    registrationsWithoutCase,
    registrationsWithoutPass,
    missingRegistrationCounts,
    sourceCandidates,
    runtimeControls,
    verifiedSourceActions: [...boundSource].sort(),
    historicalSourceClaims: [...historicalSourceClaims].sort(),
    sourceWithoutCase,
    witnessedSupportingSources: [...supportingSource].sort(),
    otherSourceReferences: inventory.rows.filter(({ kind }) => kind !== 'jsx'),
    complete:
      finished === true &&
      counts.failed + counts.blocked + counts.unrun === 0 &&
      expected.length > 0 &&
      registrationsWithoutCase.length === 0 &&
      sourceWithoutCase.length === 0,
  };
}

if (process.argv[1] && resolve(process.argv[1]) === import.meta.filename) {
  const [inventoryPath, catalogPath, runPath, outputPath, ...supplementalPaths] =
    process.argv.slice(2);
  if (!inventoryPath || !catalogPath || !runPath || !outputPath) {
    throw Error(
      'Usage: node control-matrix.mjs <inventory.json> <catalog.json> <run.json> <output.json> [more-run.json ...]',
    );
  }
  const read = (file) => JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/u, ''));
  const [main, ...supplemental] = [runPath, ...supplementalPaths].map(read);
  for (const run of supplemental)
    assert.equal(run.source, main.source, 'Supplemental runs must use the same source');
  const runs = [main, ...supplemental];
  const report = reconcileMatrix({
    inventory: read(inventoryPath),
    catalog: read(catalogPath),
    source: main.source,
    finished: runs.every(({ finished }) => finished),
    states: runs.flatMap(({ states }) => states),
    expected: runs.flatMap(({ expected }) => expected),
    observations: runs.flatMap(({ observations }) => observations),
  });
  report.runEvidence = [runPath, ...supplementalPaths];
  writeFileSync(outputPath, `${JSON.stringify(report, null, 2)}\n`);
  console.log({
    ...report.counts,
    namedActionsWithoutCase: report.registrationsWithoutCase.length,
    namedActionsWithoutPass: report.registrationsWithoutPass.length,
    staticReferencesWithoutCase: report.sourceWithoutCase.length,
    complete: report.complete,
  });
}
