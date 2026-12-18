import assert from 'node:assert/strict';
import test from 'node:test';
import {
  PACKET_GATE_IDS,
  evaluateReleaseQualificationPacket,
} from './release-qualification-packet.mjs';

const CANDIDATE_SHA = 'a553e285c547db2fe6e122ab2d1dc7818a0b4b8f';
const BUILD_IDENTITY = 'b'.repeat(64);
const HASH = 'c'.repeat(64);

function makePassingPacketInput() {
  return {
    candidateSha: CANDIDATE_SHA,
    buildIdentity: BUILD_IDENTITY,
    generatedAt: '2026-12-17T16:00:00.000Z',
    packagedCandidate: {
      candidateSha: CANDIDATE_SHA,
      buildIdentity: BUILD_IDENTITY,
      worktreeClean: true,
      installedIdentityMatches: true,
      loadedArtifactHashes: [{ name: 'renderer/index.html', sha256: HASH, verified: true }],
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
      baselineManifestSha256: HASH,
    },
    visualConsistency: {
      candidateSha: CANDIDATE_SHA,
      buildIdentity: BUILD_IDENTITY,
      freshUiaSnapshotVerified: true,
      ownerReview0af4b1cbPreserved: true,
      typeFloorPassed: true,
      focusModalityPassed: true,
      captures: [{ id: 'c124-header-wide', sha256: HASH, inspected: true }],
    },
    exportParity: {
      candidateSha: CANDIDATE_SHA,
      buildIdentity: BUILD_IDENTITY,
      independentDecodeVerified: true,
      pictureParityPassed: true,
      audioParityPassed: true,
      recoveryParityPassed: true,
      decodedArtifacts: [{ kind: 'mp4', sha256: HASH, width: 1920, height: 1080 }],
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
          decisionRecordSha256: HASH,
        },
        kling: {
          decision: 'HOLD',
          connectorState: 'DISABLED',
          outboundCallsObserved: 0,
          decisionRecordSha256: HASH,
        },
      },
    },
    independentAcceptance: {
      candidateSha: CANDIDATE_SHA,
      buildIdentity: BUILD_IDENTITY,
      reviewer: 'qwen4max-high',
      resultJsonSha256: HASH,
      decision: 'accepted',
      blockersRemaining: 0,
      unapprovedProviderChanges: false,
    },
  };
}

test('7D-01..07 release qualification packet: approves ready-for-owner-publication-gate while keeping 7D-08 HELD', () => {
  const packet = evaluateReleaseQualificationPacket(makePassingPacketInput());
  assert.equal(packet.packetStatus, 'ready-for-owner-publication-gate');
  assert.deepEqual(packet.blockers, []);
  assert.deepEqual(
    packet.gates.map((g) => g.id),
    [...PACKET_GATE_IDS],
  );
  assert.equal(packet.publicationGate7d08.status, 'HELD');
  assert.equal(packet.publicationGate7d08.ownerPublicationAuthorityGranted, false);
  assert.match(packet.packetSha256, /^[a-f0-9]{64}$/u);
});

test('7D-07/08 release qualification packet: blocks on pending independent decision or attempted 7D-08 auto-publication', () => {
  const input = makePassingPacketInput();
  input.independentAcceptance.decision = 'pending';
  input.independentAcceptance.blockersRemaining = 2;
  input.publicationHold = {
    taskId: '7D-08',
    status: 'PUBLISHED',
    ownerPublicationAuthorityGranted: true,
  };

  const packet = evaluateReleaseQualificationPacket(input);
  assert.equal(packet.packetStatus, 'blocked');
  assert.ok(packet.blockers.includes('7D-07:decision-not-accepted:pending'));
  assert.ok(packet.blockers.includes('7D-07:unresolved-blockers:2'));
  assert.ok(packet.blockers.includes('7D-08:invalid-publication-hold-state'));
});
