import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { fileHash } from './fixtures.mjs';

const root = resolve(import.meta.dirname, '../../..');
const [evidence, catalogFile, output] = process.argv.slice(2);
if (!evidence || !catalogFile || !output)
  throw Error(
    'Usage: control-contract-report.mjs <witness directory> <catalog.json> <output.json>',
  );

const source = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim();
const read = (file) => readFileSync(file, 'utf8');
const relativePath = (file) => relative(root, file).replaceAll('\\', '/');
const ndjson = (name) => read(join(evidence, name)).trim().split('\n').map(JSON.parse);
const catalog = JSON.parse(read(catalogFile));
assert.equal(catalog.editorSource, source);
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
const cases = new Map();
for (const file of suite.testResults) {
  for (const test of file.assertionResults) {
    const key = `${relativePath(file.name)}\n${[...test.ancestorTitles, test.title].join(' > ')}`;
    cases.set(key, [...(cases.get(key) ?? []), test]);
  }
}
const rows = new Set(catalog.rows.map(({ id }) => id));
const grouped = new Map();
const failed = [];
for (const record of readdirSync(evidence)
  .filter((name) => name.startsWith('worker-'))
  .flatMap(ndjson)) {
  const action = `${record.category}/${record.target}`;
  if (!rows.has(action)) continue;
  const testPath = relativePath(record.testPath);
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
    testSha256: fileHash(join(root, testPath)),
    currentTestName,
    matchingTests: tests.length,
    result,
  };
  item.witnesses.set(JSON.stringify(contract), contract);
  grouped.set(id, item);
}

const result = {
  source,
  finished: suite.success,
  states: [{ id: 'isolated-contract', dom: [], evidence: join(evidence, 'vitest.json') }],
  expected: [],
  observations: [],
  sourceFiles: [...definitions.values()],
  failedWitnesses: failed,
};
for (const [id, item] of grouped) {
  const expected = { outcome: item.outcome, assertionPassed: true };
  result.expected.push({
    id,
    action: item.action,
    state: 'isolated-contract',
    input: 'contract',
    variant: item.outcome,
    expected,
  });
  result.observations.push({
    id,
    status: 'passed',
    observed: expected,
    witnesses: [...item.witnesses.values()],
  });
}
writeFileSync(output, JSON.stringify(result, null, 2) + '\n');
console.log({
  passedTests: suite.numPassedTests,
  failedTests: suite.numFailedTests,
  observedRegistrations: new Set([...grouped.values()].map(({ action }) => action)).size,
  witnessedOutcomes: grouped.size,
});
if (!result.finished) process.exitCode = 1;
