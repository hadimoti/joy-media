import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { assembleCatalogDispositions } from './control-catalog-dispositions.mjs';
import { evidenceDigest, sourceInventoryDigest } from './control-dispositions.mjs';

const source = 'a'.repeat(40);
const build = 'b'.repeat(64);
const row = {
  id: 'editor/catalog.ts:1:1',
  path: 'editor/catalog.ts',
  kind: 'catalog',
  target: 'EXAMPLE_OPTIONS',
  values: ['one', 'two'],
  sourceSha256: 'c'.repeat(64),
  referenceSha256: 'd'.repeat(64),
};
const makeCase = (id, fields) => ({
  id,
  state: 'fixture',
  expected: { changed: true },
  ...fields,
});
function fixture() {
  const inventory = {
    sha: source,
    sourceFiles: [{ path: row.path, sha256: row.sourceSha256 }],
    rows: [row],
  };
  const members = [
    { id: 'one', action: 'example/one' },
    { id: 'two', action: 'example/two' },
  ];
  const catalog = {
    editorSource: source,
    sourceInventorySha256: sourceInventoryDigest(inventory),
    rows: [{ id: 'example/membership' }, ...members.map(({ action }) => ({ id: action }))],
    declarations: [{ source: row.id, target: row.target, variants: members }],
  };
  const expected = [
    makeCase('membership', {
      action: 'example/membership',
      input: 'contract',
      catalogMembership: row.id,
    }),
    ...members.map(({ id, action }) =>
      makeCase(id, { action, input: 'pointer', catalogSource: row.id, catalogVariant: id }),
    ),
  ];
  const observations = expected.map((item) => ({
    id: item.id,
    status: 'passed',
    observed: { ...item.expected },
    evidenceIds: [item.input],
  }));
  observations[0].sourceProofs = [
    {
      source: row.id,
      kind: 'catalog',
      action: expected[0].action,
      target: row.target,
      trusted: true,
      sourceSha256: row.sourceSha256,
      referenceSha256: row.referenceSha256,
      observed: { changed: true },
      declaredValues: ['one', 'two'],
      variantIds: ['one', 'two'],
    },
  ];
  const states = [{ id: 'fixture', dom: [] }];
  const identity = {
    candidate_sha: source,
    build_identity: build,
    source_inventory_sha256: sourceInventoryDigest(inventory),
  };
  const evidenceRecords = [
    { id: 'contract', kind: 'contract' },
    { id: 'pointer', kind: 'browser' },
  ].map((artifact) => ({
    ...artifact,
    ...identity,
    path: `${artifact.id}.json`,
    sha256: 'e'.repeat(64),
    inspected: true,
  }));
  const evidencePayloads = Object.fromEntries(
    evidenceRecords.map(({ id }) => [
      id,
      {
        ...identity,
        finished: true,
        states,
        expected: expected.filter(({ input }) => input === id),
        observations: observations.filter(({ evidenceIds }) => evidenceIds.includes(id)),
      },
    ]),
  );
  const requiredCaseManifest = {
    origin: 'independent-preflight',
    review: {
      by: 'Synthetic format fixture',
      at: '2026-01-01T00:00:00Z',
      reason: 'Verifier exercise only',
    },
    ...identity,
    catalog_sha256: evidenceDigest(catalog),
    cases: structuredClone(expected),
  };
  return {
    inventory,
    catalog,
    source,
    finished: true,
    expected,
    observations,
    states,
    evidenceRecords,
    evidencePayloads,
    requiredCaseManifest,
  };
}

test('assembles only the catalog whose independently mapped variants and membership proof pass', () => {
  const result = assembleCatalogDispositions(fixture());
  assert.equal(result.qualification.version, 3);
  assert.deepEqual(result.catalogDiagnostics[0].issues, []);
  assert.deepEqual(result.sourceDispositions, [
    {
      source: row.id,
      class: 'catalog',
      sourceSha256: row.sourceSha256,
      referenceSha256: row.referenceSha256,
      caseIds: ['membership'],
      variants: [
        { id: 'one', action: 'example/one', caseIds: ['one'] },
        { id: 'two', action: 'example/two', caseIds: ['two'] },
      ],
      evidenceIds: ['contract', 'pointer'],
    },
  ]);
});

test('diagnoses historical action coverage without converting it to source credit', () => {
  const result = assembleCatalogDispositions({ ...fixture(), requiredCaseManifest: undefined });
  assert.equal(result.qualification, undefined);
  assert.deepEqual(result.sourceDispositions, []);
  assert.equal(result.catalogDiagnostics[0].variantsWithNamedActionPass, 2);
  assert.match(result.catalogDiagnostics[0].issues.join(' '), /preflight is missing/u);
});

test('matching action names and catalogVariant alone cannot establish independently mapped variants', () => {
  const input = fixture();
  for (const list of [input.expected, input.requiredCaseManifest.cases])
    delete list.find(({ id }) => id === 'two').catalogSource;
  const result = assembleCatalogDispositions(input);
  assert.deepEqual(result.sourceDispositions, []);
  assert.match(
    result.catalogDiagnostics[0].issues.join(' '),
    /No preflight outcomes for variants: two/u,
  );
});

test('partial membership, failed required variants, and uninspected receipts remain unresolved', () => {
  for (const [change, message] of [
    [(input) => input.observations[0].sourceProofs[0].variantIds.pop(), /variant sets differ/u],
    [
      (input) => {
        input.observations[2].status = 'failed';
      },
      /Required case not passed: two/u,
    ],
    [
      (input) => {
        input.evidenceRecords[1].inspected = false;
      },
      /Uninspected artifact/u,
    ],
    [
      (input) => {
        input.finished = false;
      },
      /did not finish/u,
    ],
  ]) {
    const input = fixture();
    change(input);
    const result = assembleCatalogDispositions(input);
    assert.deepEqual(result.sourceDispositions, []);
    assert.match(result.catalogDiagnostics[0].issues.join(' '), message);
  }
});

test('rejects invalid mappings, altered frozen obligations and dropped receipt attempts', () => {
  for (const [change, message] of [
    [
      (input) => {
        input.requiredCaseManifest.cases[2].catalogVariant = 'one';
      },
      /exact shipped catalog variant/u,
    ],
    [
      (input) => {
        input.requiredCaseManifest.cases.pop();
      },
      /independently required case manifest/u,
    ],
    [(input) => input.observations.pop(), /Dropped receipt attempt/u],
  ]) {
    const input = fixture();
    change(input);
    assert.throws(() => assembleCatalogDispositions(input), message);
  }
});

test('CLI validates actual inspected receipt bytes before saving a catalog proposal', () => {
  const dir = mkdtempSync(join(tmpdir(), 'joy-catalog-dispositions-'));
  try {
    const input = fixture();
    const write = (name, value) => {
      const path = join(dir, name);
      writeFileSync(path, JSON.stringify(value));
      return path;
    };
    for (const record of input.evidenceRecords) {
      const payload = JSON.stringify(input.evidencePayloads[record.id]);
      writeFileSync(join(dir, record.path), payload);
      record.sha256 = createHash('sha256').update(payload).digest('hex');
    }
    const output = join(dir, 'dispositions.json');
    const args = [
      join(import.meta.dirname, 'control-catalog-dispositions.mjs'),
      write('inventory.json', input.inventory),
      write('catalog.json', input.catalog),
      write('requirements.json', input.requiredCaseManifest),
      output,
      write('run.json', { ...input, evidencePayloads: undefined }),
    ];
    const success = spawnSync(process.execPath, args, { encoding: 'utf8' });
    assert.equal(success.status, 0, success.stderr);
    assert(existsSync(output));
    rmSync(output);
    writeFileSync(join(dir, 'pointer.json'), '{}');
    const failure = spawnSync(process.execPath, args, { encoding: 'utf8' });
    assert.equal(failure.status, 1);
    assert.match(failure.stderr, /Changed evidence artifact: pointer/u);
    assert(!existsSync(output));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('honors valid pre-classified noninteractive catalog constants while still rejecting invalid or unclassified ones', () => {
  const input = fixture();
  const storageKeyRow = {
    id: 'editor/custom-shortcuts.ts:42:14',
    path: 'editor/custom-shortcuts.ts',
    kind: 'catalog',
    target: 'SHORTCUT_STORAGE_KEY',
    values: ['joy.shortcuts.v1'],
    sourceSha256: '1'.repeat(64),
    referenceSha256: '2'.repeat(64),
  };
  input.inventory.sourceFiles.push({
    path: storageKeyRow.path,
    sha256: storageKeyRow.sourceSha256,
  });
  input.inventory.rows.push(storageKeyRow);
  const depCase = makeCase('shortcut-storage-dep', {
    action: 'example/one',
    input: 'contract',
    expected: { retained: true },
  });
  input.expected.push(depCase);
  input.observations.push({
    id: depCase.id,
    status: 'passed',
    observed: { retained: true },
    evidenceIds: ['contract'],
    sourceProofs: [
      {
        source: storageKeyRow.id,
        kind: 'dependency',
        trusted: true,
        sourceSha256: storageKeyRow.sourceSha256,
        referenceSha256: storageKeyRow.referenceSha256,
        action: 'example/one',
        observed: { retained: true },
        ownerAction: 'example/one',
        retained: true,
      },
    ],
  });
  const refreshDigest = () => {
    const invSha = sourceInventoryDigest(input.inventory);
    input.catalog.sourceInventorySha256 = invSha;
    input.requiredCaseManifest.source_inventory_sha256 = invSha;
    input.requiredCaseManifest.catalog_sha256 = evidenceDigest(input.catalog);
    input.requiredCaseManifest.cases = structuredClone(input.expected);
    for (const record of input.evidenceRecords) {
      record.source_inventory_sha256 = invSha;
      input.evidencePayloads[record.id].source_inventory_sha256 = invSha;
      input.evidencePayloads[record.id].expected = input.expected.filter(
        ({ input: kind }) => kind === record.id,
      );
      input.evidencePayloads[record.id].observations = input.observations.filter(
        ({ evidenceIds }) => evidenceIds.includes(record.id),
      );
    }
  };
  refreshDigest();

  // Without an explicit noninteractive disposition, the constant remains blocking.
  const unclassified = assembleCatalogDispositions(input);
  const constantDiag = unclassified.catalogDiagnostics.find((d) => d.source === storageKeyRow.id);
  assert.match(constantDiag.issues.join(' '), /No independently collected shipped declaration/u);

  // With a valid audited noninteractive disposition, catalog assembly passes with zero issues.
  input.sourceDispositions = [
    {
      source: storageKeyRow.id,
      class: 'noninteractive',
      sourceSha256: storageKeyRow.sourceSha256,
      referenceSha256: storageKeyRow.referenceSha256,
      caseIds: [depCase.id],
      evidenceIds: ['contract'],
      ownerAction: 'example/one',
      review: {
        by: 'unit-reviewer',
        at: '2026-12-16T00:00:00Z',
        reason: 'Storage key constant consumed by shortcut persistence',
      },
    },
  ];
  const classified = assembleCatalogDispositions(input);
  const constantClassified = classified.catalogDiagnostics.find(
    (d) => d.source === storageKeyRow.id,
  );
  assert.equal(constantClassified.alreadyClassified, true);
  assert.deepEqual(constantClassified.issues, []);
  assert.equal(classified.sourceDispositions.length, 1);

  // Tampering with the pre-classified disposition's dependency proof still fails closed.
  input.observations.at(-1).sourceProofs[0].retained = false;
  refreshDigest();
  const invalid = assembleCatalogDispositions(input);
  const constantInvalid = invalid.catalogDiagnostics.find((d) => d.source === storageKeyRow.id);
  assert.match(constantInvalid.issues.join(' '), /No retained dependency witness/u);
});
