import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';

export const REQUIRED_RECOVERY_FAULT_CASES = Object.freeze([
  'forced-fallback',
  'codec-unsupported',
  'corruption',
  'worker-crash',
]);

const HEX_SHA_PATTERN = /^[a-f0-9]{7,64}$/u;
const SHA256_PATTERN = /^[a-f0-9]{64}$/u;

function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

function isValidSha256(value) {
  return isNonEmptyString(value) && SHA256_PATTERN.test(value);
}

/**
 * Fail-closed `0A-05` recovery & fault qualification verifier.
 *
 * Requires real triggered recovery cases (`forced-fallback`, `codec-unsupported`,
 * `corruption`, `worker-crash`) bound 1:1 to inventory case IDs with candidate
 * provenance and fresh before/after state snapshots. Refuses probe-only booleans,
 * duplicate/stale/skipped cases, or unrecovered faults.
 */
export function evaluateRecoveryFaultQualification({
  candidateSha,
  buildIdentity,
  sourceInventorySha256,
  cases = [],
  inventoryBoundCaseIds = [],
  probeOnly = false,
  generatedAt = new Date().toISOString(),
}) {
  const blockers = [];

  if (!isNonEmptyString(candidateSha) || !HEX_SHA_PATTERN.test(candidateSha)) {
    blockers.push('invalid-candidate-sha');
  }
  if (!isValidSha256(buildIdentity)) {
    blockers.push('invalid-build-identity');
  }
  if (!isValidSha256(sourceInventorySha256)) {
    blockers.push('invalid-source-inventory-sha256');
  }
  if (probeOnly === true) {
    blockers.push('probe-only-evidence-prohibited');
  }

  const boundSet = new Set(inventoryBoundCaseIds.filter(isNonEmptyString));
  const seenKinds = new Set();
  const seenCaseIds = new Set();
  const byKind = new Map();

  for (const entry of cases) {
    if (!entry || !isNonEmptyString(entry.kind)) {
      blockers.push('malformed-recovery-case');
      continue;
    }
    if (seenKinds.has(entry.kind)) {
      blockers.push(`duplicate-recovery-kind:${entry.kind}`);
      continue;
    }
    seenKinds.add(entry.kind);
    if (isNonEmptyString(entry.caseId)) {
      if (seenCaseIds.has(entry.caseId)) {
        blockers.push(`duplicate-case-id:${entry.caseId}`);
      }
      seenCaseIds.add(entry.caseId);
    }
    byKind.set(entry.kind, entry);
  }

  const evaluatedCases = [];
  for (const kind of REQUIRED_RECOVERY_FAULT_CASES) {
    const entry = byKind.get(kind);
    if (!entry) {
      blockers.push(`missing-recovery-case:${kind}`);
      evaluatedCases.push({
        kind,
        caseId: null,
        status: 'missing',
        verified: false,
        reasons: ['missing-recovery-case'],
      });
      continue;
    }

    const reasons = [];
    if (entry.candidateSha !== candidateSha) reasons.push('candidate-sha-mismatch');
    if (entry.buildIdentity !== buildIdentity) reasons.push('build-identity-mismatch');
    if (!isNonEmptyString(entry.caseId)) {
      reasons.push('missing-case-id');
    } else if (!boundSet.has(entry.caseId)) {
      reasons.push(`unbound-inventory-case-id:${entry.caseId}`);
    }
    if (entry.probeOnly === true) reasons.push('case-is-probe-only');
    if (entry.triggered !== true) reasons.push('fault-not-triggered');
    if (entry.recovered !== true) reasons.push('recovery-not-verified');
    if (entry.skipped === true) reasons.push('case-skipped');
    if (entry.status !== 'pass') reasons.push(`case-status-not-pass:${entry.status ?? 'unknown'}`);
    if (!isNonEmptyString(entry.beforeStateId)) reasons.push('missing-before-state-id');
    if (!isNonEmptyString(entry.afterStateId)) reasons.push('missing-after-state-id');
    if (
      (kind === 'codec-unsupported' || kind === 'corruption') &&
      entry.actionableErrorShown !== true
    ) {
      reasons.push('missing-actionable-error-state');
    }
    if (kind === 'codec-unsupported' && entry.bogusJobsEnqueued !== 0) {
      reasons.push(`bogus-jobs-enqueued:${entry.bogusJobsEnqueued ?? 'unknown'}`);
    }
    if (kind === 'corruption' && entry.originalDataPreserved !== true) {
      reasons.push('original-data-not-preserved');
    }
    if (kind === 'worker-crash' && entry.uiRemainedResponsive !== true) {
      reasons.push('ui-unresponsive-after-worker-crash');
    }

    for (const reason of reasons) {
      blockers.push(`${kind}:${reason}`);
    }

    evaluatedCases.push({
      kind,
      caseId: entry.caseId ?? null,
      status: entry.status ?? 'unknown',
      triggered: entry.triggered === true,
      recovered: entry.recovered === true,
      beforeStateId: entry.beforeStateId ?? null,
      afterStateId: entry.afterStateId ?? null,
      verified: reasons.length === 0,
      reasons,
    });
  }

  const body = {
    schema: 'joy-media.v116.recovery-fault-qualification.v1',
    generatedAt,
    candidateSha,
    buildIdentity,
    sourceInventorySha256,
    probeOnly: Boolean(probeOnly),
    status: blockers.length === 0 ? 'pass' : 'open',
    cases: evaluatedCases,
    blockers,
  };

  const qualificationSha256 = createHash('sha256')
    .update(JSON.stringify(body))
    .digest('hex');

  return {
    ...body,
    qualificationSha256,
  };
}

if (process.argv[1] && resolve(process.argv[1]) === import.meta.filename) {
  const [inputPath, outputPath] = process.argv.slice(2);
  if (!inputPath || !outputPath) {
    throw new Error('Usage: recovery-fault-qualification.mjs <input.json> <output.json>');
  }
  const input = JSON.parse(readFileSync(inputPath, 'utf8').replace(/^\uFEFF/u, ''));
  const result = evaluateRecoveryFaultQualification(input);
  writeFileSync(outputPath, `${JSON.stringify(result, null, 2)}\n`);
  if (result.status !== 'pass') process.exitCode = 1;
}
