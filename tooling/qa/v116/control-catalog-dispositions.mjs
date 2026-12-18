import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { dedupeEvidenceRecords, matrixQualification } from './control-dispositions.mjs';
import { reconcileMatrix } from './control-matrix.mjs';

/**
 * Assemble catalog dispositions from an independently reviewed preflight and
 * existing, digest-verified receipts. Do not construct membership proofs or
 * infer variant evidence from a passing action with a similar name.
 */
export function assembleCatalogDispositions(input) {
  const { inventory, catalog, expected, observations, requiredCaseManifest } = input;
  const existing = input.sourceDispositions ?? [];
  const classified = new Set(existing.map(({ source }) => source));
  const results = new Map(observations.map((result) => [result.id, result]));
  const declarations = new Map((catalog.declarations ?? []).map((item) => [item.source, item]));
  const namedActionPasses = new Set(
    expected.filter(({ id }) => results.get(id)?.status === 'passed').map(({ action }) => action),
  );
  const reviewedCases = requiredCaseManifest?.cases ?? [];
  for (const item of reviewedCases) {
    if (item.catalogMembership !== undefined)
      assert(
        declarations.has(item.catalogMembership),
        `Unknown membership declaration: ${item.id}`,
      );
    if (item.catalogSource !== undefined)
      assert(
        declarations
          .get(item.catalogSource)
          ?.variants.some(({ id, action }) => id === item.catalogVariant && action === item.action),
        `Case does not bind an exact shipped catalog variant: ${item.id}`,
      );
  }

  const proposals = [];
  const diagnostics = inventory.rows
    .filter(({ kind }) => kind === 'catalog')
    .map((row) => {
      const declaration = declarations.get(row.id);
      const alreadyClassified = classified.has(row.id);
      const issues = [];
      if (alreadyClassified) {
        // Honor explicit pre-classified dispositions (including audited noninteractive
        // constants without a shipped declaration) and still verify them via reconcileMatrix.
      } else if (!declaration) issues.push('No independently collected shipped declaration');
      else if (!input.finished) issues.push('Source observation run did not finish');
      else if (!requiredCaseManifest)
        issues.push('Independent reviewed catalog preflight is missing');
      else {
        const membership = reviewedCases.filter(
          ({ catalogMembership }) => catalogMembership === row.id,
        );
        if (membership.length === 0)
          issues.push('No preflight case for the observed membership set');
        const variants = declaration.variants.map(({ id, action }) => ({
          id,
          action,
          caseIds: reviewedCases
            .filter(
              (item) =>
                item.catalogSource === row.id &&
                item.catalogVariant === id &&
                item.action === action,
            )
            .map((item) => item.id),
        }));
        const missing = variants.filter(({ caseIds }) => caseIds.length === 0).map(({ id }) => id);
        if (missing.length > 0)
          issues.push(`No preflight outcomes for variants: ${missing.join(', ')}`);
        if (issues.length === 0) {
          const caseIds = membership.map(({ id }) => id);
          const evidenceIds = [
            ...new Set(
              [...caseIds, ...variants.flatMap((variant) => variant.caseIds)].flatMap(
                (id) => results.get(id)?.evidenceIds ?? [],
              ),
            ),
          ];
          proposals.push({
            source: row.id,
            class: 'catalog',
            sourceSha256: row.sourceSha256,
            referenceSha256: row.referenceSha256,
            caseIds,
            variants,
            evidenceIds,
          });
        }
      }
      return {
        source: row.id,
        target: row.target,
        ...(alreadyClassified ? { alreadyClassified: true } : {}),
        collectedVariants: declaration?.variants.length ?? 0,
        variantsWithNamedActionPass:
          declaration?.variants.filter(({ action }) => namedActionPasses.has(action)).length ?? 0,
        issues,
      };
    });

  const qualification =
    requiredCaseManifest === undefined
      ? undefined
      : matrixQualification({
          inventory,
          catalog,
          expected,
          buildIdentity: requiredCaseManifest.build_identity,
          requiredCaseManifest,
        });
  const report = reconcileMatrix({
    ...input,
    qualification,
    sourceDispositions: [...existing, ...proposals],
  });
  const records = new Map(
    report.sourceReconciliation.records.map((record) => [record.source, record]),
  );
  const sourceDispositions = proposals.filter(({ source }) => records.get(source).resolved);
  for (const diagnostic of diagnostics) {
    if (diagnostic.issues.length === 0)
      diagnostic.issues.push(...records.get(diagnostic.source).issues);
  }
  return {
    ...(qualification ? { qualification } : {}),
    sourceDispositions,
    catalogDiagnostics: diagnostics,
  };
}

if (process.argv[1] && resolve(process.argv[1]) === import.meta.filename) {
  const [inventoryPath, catalogPath, requirementsPath, outputPath, ...runPaths] =
    process.argv.slice(2);
  assert(
    outputPath && runPaths.length > 0,
    'Usage: node control-catalog-dispositions.mjs <inventory.json> <catalog.json> <requirements.json or -> <output.json> <run.json> [more-run.json ...]',
  );
  const parse = (bytes) => JSON.parse(bytes.toString('utf8').replace(/^\uFEFF/u, ''));
  const read = (file) => parse(readFileSync(file));
  const inventory = read(inventoryPath);
  const catalog = read(catalogPath);
  const requiredCaseManifest = requirementsPath === '-' ? undefined : read(requirementsPath);
  const runs = runPaths.map(read);
  for (const run of runs)
    assert.equal(run.source, inventory.sha, 'Run source differs from inventory');
  const evidenceRecords = dedupeEvidenceRecords(
    runs.flatMap((run, index) =>
      (run.evidenceRecords ?? []).map((artifact) => ({
        ...artifact,
        path: resolve(dirname(runPaths[index]), artifact.path),
      })),
    ),
  );
  const evidencePayloads = Object.create(null);
  if (requiredCaseManifest) {
    for (const artifact of evidenceRecords) {
      const bytes = readFileSync(artifact.path);
      assert.equal(
        createHash('sha256').update(bytes).digest('hex'),
        artifact.sha256,
        `Changed evidence artifact: ${artifact.id}`,
      );
      if (artifact.kind !== 'review') evidencePayloads[artifact.id] = parse(bytes);
    }
  }
  const result = assembleCatalogDispositions({
    inventory,
    catalog,
    source: inventory.sha,
    finished: runs.every(({ finished }) => finished),
    expected: runs.flatMap(({ expected }) => expected),
    observations: runs.flatMap(({ observations }) => observations),
    states: runs.flatMap(({ states }) => states),
    sourceDispositions: runs.flatMap(({ sourceDispositions = [] }) => sourceDispositions),
    failedWitnesses: runs.flatMap(({ failedWitnesses = [] }) => failedWitnesses),
    evidenceRecords,
    evidencePayloads,
    requiredCaseManifest,
  });
  writeFileSync(outputPath, JSON.stringify(result, null, 2) + '\n', { flag: 'wx' });
  if (result.catalogDiagnostics.some(({ issues }) => issues.length > 0)) process.exitCode = 1;
}
