import assert from 'node:assert/strict';
import test from 'node:test';
import {
  REQUIRED_LIFECYCLE_PHASES,
  REQUIRED_USER_DATA_DOMAINS,
  evaluateUpgradeRollbackQualification,
} from './upgrade-rollback-qualification.mjs';

const CANDIDATE_SHA = 'a553e285c547db2fe6e122ab2d1dc7818a0b4b8f';
const BUILD_IDENTITY = 'b'.repeat(64);
const HASH = 'c'.repeat(64);

function makePassingInput() {
  const domains = Object.fromEntries(
    REQUIRED_USER_DATA_DOMAINS.map((name) => [
      name,
      {
        readableAfterUpgrade: true,
        readableAfterRollback: true,
        immutableOriginal: name === 'media',
        beforeSha256: HASH,
        afterSha256: HASH,
      },
    ]),
  );
  const phases = Object.fromEntries(
    REQUIRED_LIFECYCLE_PHASES.map((phase) => [
      phase,
      {
        passed: true,
        dataPreserved: true,
        evidenceRef: `evidence/resume-20261214/candidate-124/${phase}.json`,
      },
    ]),
  );
  return {
    candidateSha: CANDIDATE_SHA,
    buildIdentity: BUILD_IDENTITY,
    disposableProfileIsolated: true,
    migrationRepeatable: true,
    rollbackPreservesNewData: true,
    recoveryReplayedAgentSideEffects: false,
    silentFieldDropsObserved: false,
    domains,
    phases,
    generatedAt: '2026-12-17T16:00:00.000Z',
  };
}

test('7D-02 upgrade/rollback qualification: passes when all 6 user-data domains & 4 lifecycle phases verify cleanly', () => {
  const res = evaluateUpgradeRollbackQualification(makePassingInput());
  assert.equal(res.status, 'pass');
  assert.deepEqual(res.blockers, []);
  assert.match(res.qualificationSha256, /^[a-f0-9]{64}$/u);
});

test('7D-02 upgrade/rollback qualification: blocks on mutated original media, agent side-effect replay, or dropped fields', () => {
  const input = makePassingInput();
  input.domains.media.afterSha256 = 'd'.repeat(64);
  input.recoveryReplayedAgentSideEffects = true;
  input.silentFieldDropsObserved = true;
  input.phases.rollback.dataPreserved = false;

  const res = evaluateUpgradeRollbackQualification(input);
  assert.equal(res.status, 'blocked');
  assert.ok(res.blockers.includes('domain:media:immutable-original-mutated'));
  assert.ok(res.blockers.includes('recovery-replayed-agent-side-effects'));
  assert.ok(res.blockers.includes('silent-field-drops-observed'));
  assert.ok(res.blockers.includes('phase:rollback:data-not-preserved'));
});
