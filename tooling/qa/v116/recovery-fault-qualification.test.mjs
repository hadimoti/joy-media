import assert from 'node:assert/strict';
import test from 'node:test';
import {
  REQUIRED_RECOVERY_FAULT_CASES,
  evaluateRecoveryFaultQualification,
} from './recovery-fault-qualification.mjs';

const CANDIDATE_SHA = '278059ab5e168b58203793b68ebb78dba5ff667b';
const BUILD_IDENTITY = '0'.repeat(64);
const INVENTORY_SHA = '1'.repeat(64);

function makePassingCases() {
  return [
    {
      kind: 'forced-fallback',
      caseId: '0A-05/recovery/forced-fallback',
      candidateSha: CANDIDATE_SHA,
      buildIdentity: BUILD_IDENTITY,
      status: 'pass',
      triggered: true,
      recovered: true,
      beforeStateId: 'snap-fb-before',
      afterStateId: 'snap-fb-after',
    },
    {
      kind: 'codec-unsupported',
      caseId: '0A-05/recovery/codec-unsupported',
      candidateSha: CANDIDATE_SHA,
      buildIdentity: BUILD_IDENTITY,
      status: 'pass',
      triggered: true,
      recovered: true,
      actionableErrorShown: true,
      bogusJobsEnqueued: 0,
      beforeStateId: 'snap-codec-before',
      afterStateId: 'snap-codec-after',
    },
    {
      kind: 'corruption',
      caseId: '0A-05/recovery/corruption',
      candidateSha: CANDIDATE_SHA,
      buildIdentity: BUILD_IDENTITY,
      status: 'pass',
      triggered: true,
      recovered: true,
      actionableErrorShown: true,
      originalDataPreserved: true,
      beforeStateId: 'snap-corrupt-before',
      afterStateId: 'snap-corrupt-after',
    },
    {
      kind: 'worker-crash',
      caseId: '0A-05/recovery/worker-crash',
      candidateSha: CANDIDATE_SHA,
      buildIdentity: BUILD_IDENTITY,
      status: 'pass',
      triggered: true,
      recovered: true,
      uiRemainedResponsive: true,
      beforeStateId: 'snap-worker-before',
      afterStateId: 'snap-worker-after',
    },
  ];
}

test('0A-05 recovery fault qualification: passes only when all 4 real fault cases trigger, recover, and bind 1:1 to inventory', () => {
  const cases = makePassingCases();
  const result = evaluateRecoveryFaultQualification({
    candidateSha: CANDIDATE_SHA,
    buildIdentity: BUILD_IDENTITY,
    sourceInventorySha256: INVENTORY_SHA,
    cases,
    inventoryBoundCaseIds: cases.map((c) => c.caseId),
    generatedAt: '2026-12-17T15:40:00.000Z',
  });

  assert.equal(result.status, 'pass');
  assert.deepEqual(result.blockers, []);
  assert.deepEqual(
    result.cases.map((c) => c.kind),
    [...REQUIRED_RECOVERY_FAULT_CASES],
  );
  assert.ok(result.cases.every((c) => c.verified && c.triggered && c.recovered));
  assert.match(result.qualificationSha256, /^[a-f0-9]{64}$/u);
});

test('0A-05 recovery fault qualification: refuses probe-only evidence, untriggered cases, unbound case IDs, or bogus jobs', () => {
  const cases = makePassingCases();
  cases[0].triggered = false;
  cases[1].bogusJobsEnqueued = 1;
  cases[2].originalDataPreserved = false;
  cases[3].caseId = '0A-05/recovery/unbound-id';

  const result = evaluateRecoveryFaultQualification({
    candidateSha: CANDIDATE_SHA,
    buildIdentity: BUILD_IDENTITY,
    sourceInventorySha256: INVENTORY_SHA,
    cases,
    inventoryBoundCaseIds: makePassingCases().map((c) => c.caseId),
    probeOnly: true,
  });

  assert.equal(result.status, 'open');
  assert.ok(result.blockers.includes('probe-only-evidence-prohibited'));
  assert.ok(result.blockers.includes('forced-fallback:fault-not-triggered'));
  assert.ok(result.blockers.includes('codec-unsupported:bogus-jobs-enqueued:1'));
  assert.ok(result.blockers.includes('corruption:original-data-not-preserved'));
  assert.ok(
    result.blockers.includes('worker-crash:unbound-inventory-case-id:0A-05/recovery/unbound-id'),
  );
});
