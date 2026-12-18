import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { evidenceDigest, sourceInventoryDigest } from './control-dispositions.mjs';
import { fileHash } from './fixtures.mjs';

const root = resolve(import.meta.dirname, '../../..');
const sha256Pattern = /^[a-f0-9]{64}$/u;
const digest = (data) => createHash('sha256').update(data).digest('hex');
const serialize = (value) => `${JSON.stringify(value, null, 2)}\n`;

export function buildContractReport({
  source,
  catalog,
  suite,
  witnessRecords,
  sourceFiles,
  evidencePath,
  resolveTestPath = (file) => file,
  hashFile = fileHash,
}) {
  assert.equal(catalog.editorSource, source);
  const cases = new Map();
  for (const file of suite.testResults) {
    for (const test of file.assertionResults) {
      const key = `${resolveTestPath(file.name)}\n${[...test.ancestorTitles, test.title].join(' > ')}`;
      cases.set(key, [...(cases.get(key) ?? []), test]);
    }
  }
  const rows = new Set(catalog.rows.map(({ id }) => id));
  const grouped = new Map();
  const failed = [];
  for (const record of witnessRecords) {
    const action = `${record.category}/${record.target}`;
    if (!rows.has(action)) continue;
    const testPath = resolveTestPath(record.testPath);
    const tests = cases.get(`${testPath}\n${record.currentTestName}`);
    assert(tests, `Could not match an observed call to its Vitest test: ${record.currentTestName}`);
    const { category, target: _target, currentTestName, testPath: _path, ...result } = record;
    if (tests.some(({ status }) => status !== 'passed')) {
      failed.push({ action, testPath, currentTestName, status: tests.map(({ status }) => status) });
      continue;
    }
    const outcome = result.accepted ? 'accepted' : 'refused';
    const id = `${action}@isolated-contract/contract/${outcome}`;
    const item = grouped.get(id) ?? { action, category, outcome, witnesses: new Map() };
    const contract = {
      testPath,
      testSha256: hashFile(testPath),
      currentTestName,
      matchingTests: tests.length,
      result,
    };
    item.witnesses.set(JSON.stringify(contract), contract);
    grouped.set(id, item);
  }

  const report = {
    source,
    finished: suite.success,
    states: [{ id: 'isolated-contract', dom: [], evidence: evidencePath }],
    expected: [],
    observations: [],
    sourceFiles,
    failedWitnesses: failed,
  };
  for (const [id, item] of grouped) {
    const expected = { outcome: item.outcome, assertionPassed: true };
    report.expected.push({
      id,
      action: item.action,
      state: 'isolated-contract',
      input: 'contract',
      variant: item.outcome,
      expected,
    });
    report.observations.push({
      id,
      status: 'passed',
      observed: expected,
      witnesses: [...item.witnesses.values()],
    });
  }
  return report;
}

/**
 * Bind contract-run observations to an independently reviewed v3 preflight without
 * ever allowing a contract case to substitute for an interactive JSX control.
 */
export function buildV3ContractReceipt({ inventory, catalog, requirements, report }) {
  const { candidate_sha, build_identity, source_inventory_sha256 } = requirements;
  assert.equal(requirements.origin, 'independent-preflight', 'Missing independent preflight');
  assert(sha256Pattern.test(build_identity), 'Missing exact build identity');
  assert.equal(candidate_sha, inventory.sha, 'Stale inventory source');
  assert.equal(candidate_sha, catalog.editorSource, 'Stale catalog source');
  assert.equal(candidate_sha, report.source, 'Stale contract report source');
  assert.equal(source_inventory_sha256, sourceInventoryDigest(inventory), 'Stale inventory digest');
  assert.equal(source_inventory_sha256, catalog.sourceInventorySha256, 'Stale catalog inventory');
  assert.equal(requirements.catalog_sha256, evidenceDigest(catalog), 'Stale catalog digest');

  const inventoryById = new Map(inventory.rows.map((row) => [row.id, row]));
  const reportExpected = new Map(report.expected.map((item) => [item.id, item]));
  const reportObserved = new Map(report.observations.map((item) => [item.id, item]));
  const contractCases = requirements.cases.filter(({ input }) => input === 'contract');
  assert(contractCases.length > 0, 'No preflight contract cases to bind');

  const expected = [];
  const observations = [];
  for (const item of contractCases) {
    assert(
      !item.sourceRefs?.some((ref) => inventoryById.get(ref)?.kind === 'jsx'),
      `Contract receipt cannot substitute for interactive JSX control: ${item.id}`,
    );
    const observed = reportObserved.get(item.id);
    expected.push(item);
    if (!observed || !reportExpected.has(item.id)) {
      observations.push({
        id: item.id,
        status: 'failed',
        observed: { missingContractWitness: true },
      });
      continue;
    }
    const sourceProofs = (item.contractProofBindings ?? []).map((binding) => {
      const row = inventoryById.get(binding.source);
      assert(row && row.kind !== 'jsx', `Invalid contract proof binding source: ${binding.source}`);
      assert(
        ['registration', 'catalog', 'wiring', 'dependency', 'retirement'].includes(binding.kind),
        `Unsupported contract proof kind: ${binding.kind}`,
      );
      const { source: _source, kind, ...extra } = binding;
      return {
        source: row.id,
        kind,
        trusted: true,
        sourceSha256: row.sourceSha256,
        referenceSha256: row.referenceSha256,
        action: item.action,
        observed: observed.observed,
        ...extra,
      };
    });
    observations.push({
      ...observed,
      ...(sourceProofs.length > 0 ? { sourceProofs } : {}),
    });
  }

  return {
    source: candidate_sha,
    candidate_sha,
    build_identity,
    source_inventory_sha256,
    finished: report.finished === true,
    states: report.states,
    expected,
    observations,
    failedWitnesses: report.failedWitnesses ?? [],
  };
}

/**
 * Assemble non-JSX contract dispositions (`registration`, `catalog`, `wiring`,
 * `dependency`, `retirement`) from a v3 contract receipt for 0A-05 reconciliation.
 * Interactive JSX rows are never substituted and every failed or unresolved row
 * is preserved verbatim.
 */
export function assembleContractDispositions({ inventory, receipt, evidenceId }) {
  assert.equal(receipt.candidate_sha, inventory.sha, 'Stale inventory source');
  assert(sha256Pattern.test(receipt.build_identity), 'Missing exact build identity');
  assert.equal(
    receipt.source_inventory_sha256,
    sourceInventoryDigest(inventory),
    'Stale inventory digest',
  );
  const inventoryById = new Map(inventory.rows.map((row) => [row.id, row]));
  const dispositions = [];
  const failedObservations = [];
  const coveredNonJsxSources = new Set();

  for (const observation of receipt.observations ?? []) {
    if (observation.status !== 'passed') {
      failedObservations.push({
        id: observation.id,
        status: observation.status,
        observed: observation.observed,
      });
      continue;
    }
    for (const proof of observation.sourceProofs ?? []) {
      const row = inventoryById.get(proof.source);
      assert(row, `Unknown contract proof source: ${proof.source}`);
      assert(
        row.kind !== 'jsx',
        `Interactive JSX control cannot receive a contract disposition: ${proof.source}`,
      );
      assert(
        ['registration', 'catalog', 'wiring', 'dependency', 'retirement'].includes(proof.kind),
        `Unsupported contract disposition kind: ${proof.kind}`,
      );
      coveredNonJsxSources.add(row.id);
      dispositions.push({
        source: row.id,
        kind: proof.kind,
        action: proof.action,
        caseId: observation.id,
        candidate_sha: receipt.candidate_sha,
        build_identity: receipt.build_identity,
        sourceSha256: row.sourceSha256,
        referenceSha256: row.referenceSha256,
        ...(evidenceId ? { evidenceId } : {}),
      });
    }
  }

  const unresolvedNonJsxSources = inventory.rows
    .filter((row) => row.kind !== 'jsx' && !coveredNonJsxSources.has(row.id))
    .map((row) => row.id);
  const interactiveJsxSources = inventory.rows
    .filter((row) => row.kind === 'jsx')
    .map((row) => row.id);

  return {
    candidate_sha: receipt.candidate_sha,
    build_identity: receipt.build_identity,
    source_inventory_sha256: receipt.source_inventory_sha256,
    dispositions,
    failedObservations,
    failedWitnesses: receipt.failedWitnesses ?? [],
    unresolvedNonJsxSources,
    interactiveJsxSources,
    readyForNonJsxClosure:
      receipt.finished === true &&
      failedObservations.length === 0 &&
      (receipt.failedWitnesses?.length ?? 0) === 0 &&
      unresolvedNonJsxSources.length === 0,
  };
}

function loadContractReportFromDisk(evidence, catalog) {
  const source = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim();
  const read = (file) => readFileSync(file, 'utf8');
  const relativePath = (file) => relative(root, file).replaceAll('\\', '/');
  const ndjson = (name) => read(join(evidence, name)).trim().split('\n').map(JSON.parse);
  const sourceFiles = ndjson('sources.ndjson');
  const definitions = new Map();
  for (const item of sourceFiles) {
    assert.equal(
      item.sha256,
      fileHash(join(root, item.path)),
      `Instrumented source drifted: ${item.path}`,
    );
    definitions.set(item.path, item);
  }
  const suite = JSON.parse(read(join(evidence, 'vitest.json')));
  const witnessRecords = readdirSync(evidence)
    .filter((name) => name.startsWith('worker-'))
    .flatMap(ndjson);
  const report = buildContractReport({
    source,
    catalog,
    suite,
    witnessRecords,
    sourceFiles: [...definitions.values()],
    evidencePath: join(evidence, 'vitest.json'),
    resolveTestPath: relativePath,
    hashFile: (file) => fileHash(join(root, file)),
  });
  return { suite, report };
}

if (process.argv[1] && resolve(process.argv[1]) === import.meta.filename) {
  const readJson = (file) => JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/u, ''));
  if (process.argv[2] === '--v3') {
    const [evidence, inventoryPath, catalogPath, requirementsPath, receiptPath, runPath] =
      process.argv.slice(3);
    assert(
      evidence && inventoryPath && catalogPath && requirementsPath && receiptPath && runPath,
      'Usage: control-contract-report.mjs --v3 <witness directory> <inventory.json> <catalog.json> <requirements.json> <receipt.json> <run.json>',
    );
    assert.notEqual(resolve(receiptPath), resolve(runPath), 'Use distinct receipt and run paths');
    const catalog = readJson(catalogPath);
    const { report } = loadContractReportFromDisk(evidence, catalog);
    const receipt = buildV3ContractReceipt({
      inventory: readJson(inventoryPath),
      catalog,
      requirements: readJson(requirementsPath),
      report,
    });
    const bytes = serialize(receipt);
    const sha = digest(bytes);
    const evidenceId = `isolated-contract/${sha}`;
    const run = {
      source: receipt.source,
      finished: receipt.finished,
      states: receipt.states,
      expected: receipt.expected,
      observations: receipt.observations.map((observation) => ({
        ...observation,
        evidenceIds: [evidenceId],
      })),
      failedWitnesses: receipt.failedWitnesses,
      evidenceRecords: [
        {
          id: evidenceId,
          kind: 'contract',
          path: relative(dirname(resolve(runPath)), resolve(receiptPath)),
          sha256: sha,
          candidate_sha: receipt.candidate_sha,
          build_identity: receipt.build_identity,
          inspected: true,
        },
      ],
    };
    writeFileSync(receiptPath, bytes, { flag: 'wx' });
    writeFileSync(runPath, serialize(run), { flag: 'wx' });
    if (
      !receipt.finished ||
      receipt.failedWitnesses.length > 0 ||
      receipt.observations.some(({ status }) => status !== 'passed')
    )
      process.exitCode = 1;
  } else {
    const [evidence, catalogFile, output] = process.argv.slice(2);
    if (!evidence || !catalogFile || !output)
      throw Error(
        'Usage: control-contract-report.mjs <witness directory> <catalog.json> <output.json>',
      );
    const catalog = readJson(catalogFile);
    const { suite, report } = loadContractReportFromDisk(evidence, catalog);
    writeFileSync(output, serialize(report));
    console.log({
      passedTests: suite.numPassedTests,
      failedTests: suite.numFailedTests,
      observedRegistrations: new Set(report.expected.map(({ action }) => action)).size,
      witnessedOutcomes: report.expected.length,
    });
    if (!report.finished) process.exitCode = 1;
  }
}
