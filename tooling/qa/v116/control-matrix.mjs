import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

import {
  CLIP_DOCUMENT_ROUTES,
  CLIP_JOURNAL_VARIANT,
  DIRECT_CLIP_DOCUMENT_TARGETS,
  DIRECT_CLIP_JOURNAL_VARIANT,
  TRACK_DOCUMENT_COMMANDS,
  isSourceAction,
  reconcileSourceControls,
} from './control-source-evidence.mjs';
import { dedupeEvidenceRecords, reconcileSourceDispositions } from './control-dispositions.mjs';
import { assertClipJournal, assertDirectClipJournal } from './control-clip-journal.mjs';
import { TRACK_JOURNAL_VARIANT, assertTrackJournal } from './control-track-journal.mjs';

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
  qualification,
  requiredCaseManifest,
  sourceDispositions = [],
  evidenceRecords = [],
  evidencePayloads = {},
  failedWitnesses = [],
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
  assert(sourceIds.size > 0, 'Empty static source inventory');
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
      const registration = registrations.get(item.action);
      assert.deepEqual(
        result.observed,
        item.expected,
        `Passed case ${result.id} does not prove its postcondition`,
      );
      if (
        item.variant === TRACK_JOURNAL_VARIANT ||
        (result.witnessVersion === 2 &&
          registration.category === 'document-command' &&
          Object.hasOwn(TRACK_DOCUMENT_COMMANDS, registration.target))
      ) {
        assert.equal(item.variant, TRACK_JOURNAL_VARIANT);
        assert.equal(result.witnessVersion, 2);
        assertTrackJournal(
          registration,
          result.documentCommandJournal,
          result.witnesses ?? [],
          sourceIds,
        );
      }
      if (
        item.variant === CLIP_JOURNAL_VARIANT ||
        (result.witnessVersion === 2 &&
          registration.category === 'document-command' &&
          Object.hasOwn(CLIP_DOCUMENT_ROUTES, registration.target))
      ) {
        assert.equal(item.variant, CLIP_JOURNAL_VARIANT);
        assert.equal(result.witnessVersion, 2);
        assertClipJournal(
          registration,
          result.documentCommandJournal,
          result.witnesses ?? [],
          sourceIds,
        );
      }
      if (
        item.variant === DIRECT_CLIP_JOURNAL_VARIANT ||
        (result.witnessVersion === 2 &&
          registration.category === 'document-command' &&
          DIRECT_CLIP_DOCUMENT_TARGETS.includes(registration.target))
      ) {
        assert.equal(item.variant, DIRECT_CLIP_JOURNAL_VARIANT);
        assert.equal(result.witnessVersion, 2);
        assertDirectClipJournal(
          registration,
          result.documentCommandJournal,
          result.witnesses ?? [],
          sourceIds,
        );
      }
      verifiedActions.add(item.action);
      for (const witness of result.witnesses ?? []) {
        if (witness.match !== 'supporting-event' && witness.match !== 'semantic-action') continue;
        const row = sourceIds.get(witness.source);
        assert(
          witness.trusted && row?.handlers?.includes(witness.handler),
          `Unverified source event for ${item.id}: ${witness.source}`,
        );
        supportingSource.add(witness.source);
        if (witness.match === 'semantic-action' && result.witnessVersion === 2) {
          assert(
            isSourceAction(registration, row, witness, item.variant),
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
  const sourceReconciliation = reconcileSourceDispositions({
    inventory,
    catalog,
    expected,
    observations,
    states,
    runtimeControls,
    qualification,
    requiredCaseManifest,
    sourceDispositions,
    evidenceRecords,
    evidencePayloads,
    failedWitnesses,
  });
  const sourceWithoutCase = sourceReconciliation.unresolved;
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
    qualification: qualification ?? null,
    sourceReconciliation,
    evidenceRecords,
    failedWitnesses,
    coverageCounts: {
      registeredActions: registrations.size,
      actionsWithCases: coveredActions.size,
      actionsWithPasses: verifiedActions.size,
      renderedInstances: runtimeControls.length,
      unresolvedRenderedInstances: sourceReconciliation.runtimeUnresolved.length,
      staticSourceReferences: sourceIds.size,
      resolvedSourceReferences: sourceIds.size - sourceWithoutCase.length,
      attempts: results.size,
      casesWithoutInspectedOutcome: sourceReconciliation.outcomeUnresolved.length,
    },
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
      registrationsWithoutPass.length === 0 &&
      sourceReconciliation.qualified &&
      sourceWithoutCase.length === 0 &&
      sourceReconciliation.runtimeUnresolved.length === 0 &&
      sourceReconciliation.outcomeUnresolved.length === 0 &&
      failedWitnesses.length === 0,
  };
}

if (process.argv[1] && resolve(process.argv[1]) === import.meta.filename) {
  const [inventoryPath, catalogPath, runPath, outputPath, ...extra] = process.argv.slice(2);
  if (!inventoryPath || !catalogPath || !runPath || !outputPath) {
    throw Error(
      'Usage: node control-matrix.mjs <inventory.json> <catalog.json> <run.json> <output.json> [more-run.json ...] [--dispositions reconciliation.json --requirements requirements.json]',
    );
  }
  const read = (file) => JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/u, ''));
  const supplementalPaths = [];
  let dispositionPath;
  let requirementsPath;
  for (let index = 0; index < extra.length; index += 1) {
    if (extra[index] === '--dispositions') {
      assert(!dispositionPath && extra[index + 1], 'One --dispositions file is required');
      dispositionPath = extra[++index];
    } else if (extra[index] === '--requirements') {
      assert(!requirementsPath && extra[index + 1], 'One --requirements file is required');
      requirementsPath = extra[++index];
    } else {
      assert(!extra[index].startsWith('--'), `Unknown matrix option: ${extra[index]}`);
      supplementalPaths.push(extra[index]);
    }
  }
  const [main, ...supplemental] = [runPath, ...supplementalPaths].map(read);
  for (const run of supplemental)
    assert.equal(run.source, main.source, 'Supplemental runs must use the same source');
  const runs = [main, ...supplemental];
  const dispositionRun = dispositionPath ? read(dispositionPath) : {};
  const qualification = dispositionRun.qualification ?? main.qualification;
  if (qualification) assert(requirementsPath, 'Qualified reconciliation requires --requirements');
  const requiredCaseManifest = requirementsPath ? read(requirementsPath) : undefined;
  const evidenceRecords = dedupeEvidenceRecords(
    [
      ...runs.map((run, index) => ({ run, path: [runPath, ...supplementalPaths][index] })),
      ...(dispositionPath ? [{ run: dispositionRun, path: dispositionPath }] : []),
    ].flatMap(({ run, path }) =>
      (run.evidenceRecords ?? []).map((artifact) => ({
        ...artifact,
        path: resolve(dirname(path), artifact.path),
      })),
    ),
  );
  const evidencePayloads = {};
  if (qualification) {
    // Artifact links are checked against the bytes read at reconciliation time.
    // A filename, uninspected screenshot or caller-supplied digest is not a pass.
    for (const artifact of evidenceRecords) {
      const digest = createHash('sha256').update(readFileSync(artifact.path)).digest('hex');
      assert.equal(digest, artifact.sha256, `Changed evidence artifact: ${artifact.id}`);
      if (artifact.kind !== 'review') evidencePayloads[artifact.id] = read(artifact.path);
    }
  }
  const report = reconcileMatrix({
    inventory: read(inventoryPath),
    catalog: read(catalogPath),
    source: main.source,
    finished: runs.every(({ finished }) => finished),
    states: runs.flatMap(({ states }) => states),
    expected: runs.flatMap(({ expected }) => expected),
    observations: runs.flatMap(({ observations }) => observations),
    qualification,
    requiredCaseManifest,
    sourceDispositions: [...runs, dispositionRun].flatMap(
      ({ sourceDispositions = [] }) => sourceDispositions,
    ),
    evidenceRecords,
    evidencePayloads,
    failedWitnesses: runs.flatMap(({ failedWitnesses = [] }) => failedWitnesses),
  });
  report.runEvidence = [runPath, ...supplementalPaths];
  writeFileSync(outputPath, `${JSON.stringify(report, null, 2)}\n`);
  console.log({
    ...report.counts,
    namedActionsWithoutCase: report.registrationsWithoutCase.length,
    namedActionsWithoutPass: report.registrationsWithoutPass.length,
    staticReferencesWithoutCase: report.sourceWithoutCase.length,
    unresolvedByKind: report.sourceReconciliation.unresolvedByKind,
    unresolvedRenderedInstances: report.sourceReconciliation.runtimeUnresolved.length,
    sourceClasses: report.sourceReconciliation.classCounts,
    complete: report.complete,
  });
  if (!report.complete) process.exitCode = 1;
}
