import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';

const nameFields = ['aria-label', 'label', 'content', 'title'];
const acceptedStatuses = new Set(['passed', 'failed', 'blocked']);
const normalize = (label) => label.trim().replace(/\s+/gu, ' ').toLowerCase();
const escape = (text) => text.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');

function unique(items, key, kind) {
  const entries = new Map();
  for (const item of items) {
    const id = key(item);
    assert(id && !entries.has(id), `Missing or duplicate ${kind}: ${id}`);
    entries.set(id, item);
  }
  return entries;
}

function compatibleRole(tag, control) {
  if (tag === control.tag) return true;
  if (/button|toggle|trigger/iu.test(tag))
    return control.role === 'button' || control.tag === 'button';
  if (/tab/iu.test(tag)) return control.role === 'tab';
  if (/checkbox|switch/iu.test(tag)) return ['checkbox', 'switch'].includes(control.role ?? '');
  if (/select|combobox/iu.test(tag))
    return ['select', 'combobox'].includes(control.role ?? control.tag);
  return /^[A-Z]/u.test(tag);
}

function namePattern(evidence) {
  if (evidence.kind === 'exact' && evidence.text.trim() !== '') {
    return new RegExp(`^${escape(normalize(evidence.text))}$`, 'u');
  }
  if (evidence.kind === 'template' && evidence.parts.join('').replace(/\s/gu, '').length >= 3) {
    const source = evidence.parts
      .map((part) => escape(part.replace(/\s+/gu, ' ').toLowerCase()))
      .join('.+?');
    return new RegExp(`^${source.trim()}$`, 'u');
  }
  return undefined;
}

function sourceCandidates(row, controls) {
  const hints = nameFields.flatMap((field) => row.names?.[field] ?? []);
  const matchers = hints.flatMap((name) => {
    const pattern = namePattern(name);
    return pattern ? [{ type: name.kind, pattern }] : [];
  });
  const candidates = [];
  for (const control of controls) {
    if (!control.visible || !control.name || !compatibleRole(row.tag, control)) continue;
    const evidence = matchers.find(({ pattern }) => pattern.test(normalize(control.name)));
    if (evidence)
      candidates.push({
        state: control.state,
        panel: control.panel,
        action: control.action,
        name: control.name,
        role: control.role,
        match: evidence.type,
      });
  }
  const hasDynamic =
    hints.some(({ kind }) => kind !== 'exact') ||
    row.iterators?.length > 0 ||
    row.spreads?.length > 0;
  return {
    source: row.id,
    scope: row.scope,
    tag: row.tag,
    status:
      candidates.length > 0
        ? 'candidate'
        : hasDynamic
          ? 'unresolved-dynamic'
          : matchers.length > 0
            ? 'unobserved-name'
            : 'unnamed',
    hints,
    iterators: row.iterators ?? [],
    candidates: [
      ...new Map(candidates.map((candidate) => [JSON.stringify(candidate), candidate])).values(),
    ],
  };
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
  const coveredActions = new Set();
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
      boundSource.add(source);
    }
  }
  for (const result of results.values()) {
    assert(cases.has(result.id), `Observed unexpected case ${result.id}`);
    assert(acceptedStatuses.has(result.status), `Invalid status for ${result.id}`);
    assert(Object.hasOwn(result, 'observed'), `Missing observed outcome for ${result.id}`);
    if (result.status === 'passed') {
      assert.deepEqual(
        result.observed,
        cases.get(result.id).expected,
        `Passed case ${result.id} does not prove its postcondition`,
      );
    }
  }
  const controls = states.flatMap(({ id, dom }) =>
    dom.map((control) => ({ state: id, ...control })),
  );
  const candidates = inventory.rows
    .filter(({ kind }) => kind === 'jsx')
    .map((row) => sourceCandidates(row, controls));
  const registrationsWithoutCase = catalog.rows.filter(({ id }) => !coveredActions.has(id));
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
    missingRegistrationCounts,
    sourceCandidates: candidates,
    sourceWithoutCase,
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
  const [inventoryPath, catalogPath, runPath, outputPath] = process.argv.slice(2);
  if (!inventoryPath || !catalogPath || !runPath || !outputPath) {
    throw Error(
      'Usage: node control-matrix.mjs <inventory.json> <catalog.json> <run.json> <output.json>',
    );
  }
  const read = (file) => JSON.parse(readFileSync(file, 'utf8'));
  const report = reconcileMatrix({
    inventory: read(inventoryPath),
    catalog: read(catalogPath),
    ...read(runPath),
  });
  writeFileSync(outputPath, `${JSON.stringify(report, null, 2)}\n`);
  console.log({
    ...report.counts,
    namedActionsWithoutCase: report.registrationsWithoutCase.length,
    staticReferencesWithoutCase: report.sourceWithoutCase.length,
    complete: report.complete,
  });
}
