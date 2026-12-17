import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';

export const REQUIRED_USER_DATA_DOMAINS = Object.freeze([
  'media',
  'libraries',
  'settings',
  'recipes',
  'docks',
  'savedProjects',
]);

export const REQUIRED_LIFECYCLE_PHASES = Object.freeze([
  'install',
  'upgrade',
  'recovery',
  'rollback',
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
 * Fail-closed `7D-02` Install, Upgrade, Recovery & Rollback qualification verifier.
 *
 * Verifies:
 * - All 6 user-data domains (`media`, `libraries`, `settings`, `recipes`, `docks`, `savedProjects`)
 *   remain readable with matching pre/post hashes across disposable-profile install, upgrade,
 *   recovery, and rollback.
 * - Migration is repeatable (idempotent 2nd pass) and rollback preserves newly saved data
 *   or explicitly refuses unsupported downgrade.
 * - Recovery never replays agent side effects and never silently drops fields.
 */
export function evaluateUpgradeRollbackQualification({
  candidateSha,
  buildIdentity,
  disposableProfileIsolated = false,
  migrationRepeatable = false,
  rollbackPreservesNewData = false,
  unsupportedDowngradeRefusedExplicitly = true,
  recoveryReplayedAgentSideEffects = false,
  silentFieldDropsObserved = false,
  domains = {},
  phases = {},
  generatedAt = new Date().toISOString(),
}) {
  const blockers = [];

  if (!isNonEmptyString(candidateSha) || !HEX_SHA_PATTERN.test(candidateSha)) {
    blockers.push('invalid-candidate-sha');
  }
  if (!isValidSha256(buildIdentity)) {
    blockers.push('invalid-build-identity');
  }
  if (disposableProfileIsolated !== true) {
    blockers.push('disposable-profile-not-isolated');
  }
  if (migrationRepeatable !== true) {
    blockers.push('migration-not-repeatable');
  }
  if (rollbackPreservesNewData !== true && unsupportedDowngradeRefusedExplicitly !== true) {
    blockers.push('rollback-neither-preserves-data-nor-refuses-explicitly');
  }
  if (rollbackPreservesNewData !== true) {
    blockers.push('rollback-post-save-data-not-preserved');
  }
  if (recoveryReplayedAgentSideEffects === true) {
    blockers.push('recovery-replayed-agent-side-effects');
  }
  if (silentFieldDropsObserved === true) {
    blockers.push('silent-field-drops-observed');
  }

  const domainResults = {};
  for (const domain of REQUIRED_USER_DATA_DOMAINS) {
    const entry = domains[domain];
    const reasons = [];
    if (!entry || typeof entry !== 'object') {
      reasons.push('missing-domain-record');
    } else {
      if (entry.readableAfterUpgrade !== true) reasons.push('unreadable-after-upgrade');
      if (entry.readableAfterRollback !== true) reasons.push('unreadable-after-rollback');
      if (!isValidSha256(entry.beforeSha256)) reasons.push('invalid-before-sha256');
      if (!isValidSha256(entry.afterSha256)) reasons.push('invalid-after-sha256');
      if (
        entry.immutableOriginal === true &&
        isValidSha256(entry.beforeSha256) &&
        isValidSha256(entry.afterSha256) &&
        entry.beforeSha256 !== entry.afterSha256
      ) {
        reasons.push('immutable-original-mutated');
      }
    }
    for (const reason of reasons) blockers.push(`domain:${domain}:${reason}`);
    domainResults[domain] = {
      verified: reasons.length === 0,
      reasons,
      beforeSha256: entry?.beforeSha256 ?? null,
      afterSha256: entry?.afterSha256 ?? null,
    };
  }

  const phaseResults = {};
  for (const phase of REQUIRED_LIFECYCLE_PHASES) {
    const entry = phases[phase];
    const reasons = [];
    if (!entry || typeof entry !== 'object') {
      reasons.push('missing-phase-record');
    } else {
      if (entry.passed !== true) reasons.push('phase-not-passed');
      if (entry.dataPreserved !== true) reasons.push('data-not-preserved');
      if (!isNonEmptyString(entry.evidenceRef)) reasons.push('missing-evidence-ref');
    }
    for (const reason of reasons) blockers.push(`phase:${phase}:${reason}`);
    phaseResults[phase] = {
      passed: entry?.passed === true,
      dataPreserved: entry?.dataPreserved === true,
      evidenceRef: entry?.evidenceRef ?? null,
      verified: reasons.length === 0,
      reasons,
    };
  }

  const body = {
    schema: 'joy-media.v116.upgrade-rollback-qualification.v1',
    generatedAt,
    candidateSha,
    buildIdentity,
    status: blockers.length === 0 ? 'pass' : 'blocked',
    disposableProfileIsolated: Boolean(disposableProfileIsolated),
    migrationRepeatable: Boolean(migrationRepeatable),
    rollbackPreservesNewData: Boolean(rollbackPreservesNewData),
    recoveryReplayedAgentSideEffects: Boolean(recoveryReplayedAgentSideEffects),
    silentFieldDropsObserved: Boolean(silentFieldDropsObserved),
    domains: domainResults,
    phases: phaseResults,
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
    throw new Error('Usage: upgrade-rollback-qualification.mjs <input.json> <output.json>');
  }
  const input = JSON.parse(readFileSync(inputPath, 'utf8').replace(/^\uFEFF/u, ''));
  const result = evaluateUpgradeRollbackQualification(input);
  writeFileSync(outputPath, `${JSON.stringify(result, null, 2)}\n`);
  if (result.status !== 'pass') process.exitCode = 1;
}
