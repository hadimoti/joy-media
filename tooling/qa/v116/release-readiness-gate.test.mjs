import assert from 'node:assert/strict';
import test from 'node:test';
import {
  evaluateReleaseReadinessGate,
  HELD_PROVIDER_KEYS,
  RELEASE_GATE_IDS,
} from './release-readiness-gate.mjs';

const CANDIDATE_SHA = '9e466fded0e766a7c1d4457b8c012efd4996c9d9';
const BUILD_IDENTITY = '3'.repeat(64);
const HASH_A = 'a'.repeat(64);
const HASH_B = 'b'.repeat(64);
const HASH_C = 'c'.repeat(64);
const HASH_D = 'd'.repeat(64);

function makePassingInput() {
  return {
    candidateSha: CANDIDATE_SHA,
    buildIdentity: BUILD_IDENTITY,
    generatedAt: '2026-12-17T12:00:00.000Z',
    packagedCandidate: {
      candidateSha: CANDIDATE_SHA,
      buildIdentity: BUILD_IDENTITY,
      worktreeClean: true,
      installedIdentityMatches: true,
      loadedArtifactHashes: [
        { name: 'dist/main/electron-entry.js', sha256: HASH_A, verified: true },
        { name: 'renderer/index.html', sha256: HASH_B, verified: true },
      ],
    },
    installUpgradeRollback: {
      candidateSha: CANDIDATE_SHA,
      buildIdentity: BUILD_IDENTITY,
      disposableProfileIsolated: true,
      sourceHashesVerified: true,
      phases: {
        install: { passed: true, dataPreserved: true },
        upgrade: { passed: true, dataPreserved: true },
        recovery: { passed: true, dataPreserved: true },
        rollback: { passed: true, dataPreserved: true },
      },
    },
    controlRegression: {
      candidateSha: CANDIDATE_SHA,
      buildIdentity: BUILD_IDENTITY,
      baselineGateStatus: 'ready',
      unresolvedCatalogCount: 0,
      duplicateClaimCount: 0,
      openUnownedFailureCount: 0,
      baselineManifestSha256: HASH_C,
    },
    visualConsistency: {
      candidateSha: CANDIDATE_SHA,
      buildIdentity: BUILD_IDENTITY,
      freshUiaSnapshotVerified: true,
      ownerReview0af4b1cbPreserved: true,
      typeFloorPassed: true,
      focusModalityPassed: true,
      captures: [
        { id: 'c117-desktop-175pct', sha256: HASH_D, inspected: true },
      ],
    },
    exportParity: {
      candidateSha: CANDIDATE_SHA,
      buildIdentity: BUILD_IDENTITY,
      independentDecodeVerified: true,
      pictureParityPassed: true,
      audioParityPassed: true,
      recoveryParityPassed: true,
      decodedArtifacts: [
        { kind: 'mp4', sha256: HASH_A, width: 1920, height: 1080 },
        { kind: 'png', sha256: HASH_B, width: 1920, height: 1080 },
      ],
    },
    providerAndIntervention: {
      candidateSha: CANDIDATE_SHA,
      buildIdentity: BUILD_IDENTITY,
      contextualInterventionPassed: true,
      noSilentSpendVerified: true,
      providers: {
        runway: {
          decision: 'HOLD',
          connectorState: 'DISABLED',
          outboundCallsObserved: 0,
          decisionRecordSha256: HASH_C,
        },
        kling: {
          decision: 'HOLD',
          connectorState: 'DISABLED',
          outboundCallsObserved: 0,
          decisionRecordSha256: HASH_D,
        },
      },
    },
  };
}

test('7D-01..06: approves release packet only when all 6 gates, provenance hashes, and HOLD constraints pass', () => {
  const result = evaluateReleaseReadinessGate(makePassingInput());
  assert.equal(result.releaseStatus, 'ready');
  assert.deepEqual(result.blockers, []);
  assert.deepEqual(
    result.gates.map((g) => g.id),
    [...RELEASE_GATE_IDS],
  );
  assert.ok(result.gates.every((g) => g.verified && g.status === 'pass'));
  assert.match(result.packetSha256, /^[a-f0-9]{64}$/u);
  assert.deepEqual([...HELD_PROVIDER_KEYS], ['runway', 'kling']);
});

test('7D-01..06: fails closed on dirty worktree, rollback data loss, uninspected screenshot, or enabled HOLD provider', () => {
  const input = makePassingInput();
  input.packagedCandidate.worktreeClean = false;
  input.installUpgradeRollback.phases.rollback.dataPreserved = false;
  input.controlRegression.duplicateClaimCount = 2;
  input.visualConsistency.captures[0].inspected = false;
  input.exportParity.independentDecodeVerified = false;
  input.providerAndIntervention.providers.runway.connectorState = 'ENABLED';
  input.providerAndIntervention.providers.kling.outboundCallsObserved = 1;

  const result = evaluateReleaseReadinessGate(input);
  assert.equal(result.releaseStatus, 'blocked');
  assert.ok(result.blockers.includes('7D-01:dirty-worktree'));
  assert.ok(result.blockers.includes('7D-02:data-preservation-failed:rollback'));
  assert.ok(result.blockers.includes('7D-03:duplicate-evidence-claims:2'));
  assert.ok(result.blockers.includes('7D-04:uninspected-capture:c117-desktop-175pct'));
  assert.ok(result.blockers.includes('7D-05:independent-decode-unverified'));
  assert.ok(result.blockers.includes('7D-06:held-provider-must-be-disabled:runway'));
  assert.ok(result.blockers.includes('7D-06:held-provider-outbound-calls:kling'));
});

test('7D-06: rejects unsigned GO decision or stale candidate provenance across sections', () => {
  const input = makePassingInput();
  input.exportParity.candidateSha = '3148790700000000000000000000000000000000';
  input.providerAndIntervention.providers.runway = {
    decision: 'GO',
    connectorState: 'ENABLED',
    outboundCallsObserved: 0,
    decisionRecordSha256: HASH_C,
    signedApprovalVerified: false,
  };

  const result = evaluateReleaseReadinessGate(input);
  assert.equal(result.releaseStatus, 'blocked');
  assert.ok(result.blockers.includes('7D-05:candidate-sha-mismatch'));
  assert.ok(result.blockers.includes('7D-06:unsigned-go-decision:runway'));
});
