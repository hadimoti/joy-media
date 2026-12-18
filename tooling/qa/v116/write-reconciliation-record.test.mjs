import assert from 'node:assert/strict';
import test from 'node:test';
import { REQUIRED_BASELINE_GATES } from './baseline-gate-manifest.mjs';
import { buildReconciliationRecord } from './write-reconciliation-record.mjs';

const CANDIDATE_SHA = '87c5974ea9a7489d5f82e68507b346dc2b1a0047';
const BUILD_IDENTITY = '2'.repeat(64);
const INVENTORY_SHA = '3'.repeat(64);
const ARTIFACT_SHA = '4'.repeat(64);
const GBRAIN_SHA = '5'.repeat(64);
const TRACKER_SHA = '6'.repeat(64);

function makePassingGates() {
  return REQUIRED_BASELINE_GATES.map((id) => ({
    id,
    status: 'pass',
    candidateSha: CANDIDATE_SHA,
    buildIdentity: BUILD_IDENTITY,
    artifactPath: `evidence/resume-20261214/candidate-119-live-perf/${id}.json`,
    artifactSha256: ARTIFACT_SHA,
  }));
}

function makePassingInput() {
  return {
    candidateSha: CANDIDATE_SHA,
    buildIdentity: BUILD_IDENTITY,
    sourceInventorySha256: INVENTORY_SHA,
    gates: makePassingGates(),
    liveRuns: [
      {
        id: 'candidate-119-live-perf',
        candidateSha: CANDIDATE_SHA,
        buildIdentity: BUILD_IDENTITY,
        evidencePath: 'evidence/resume-20261214/candidate-119-live-perf/0a-04-qualification.json',
        evidenceSha256: ARTIFACT_SHA,
      },
    ],
    lifecycleCycles: {
      candidateSha: CANDIDATE_SHA,
      buildIdentity: BUILD_IDENTITY,
      status: 'pass',
      forcedGcUsed: false,
      diagnosticOnly: false,
      flags: [
        '--visible-focused',
        '--mixed-playback',
        '--park-reopens',
        '--require-worker',
        '--mcp-after',
      ],
    },
    sustainedPlayback: {
      candidateSha: CANDIDATE_SHA,
      buildIdentity: BUILD_IDENTITY,
      status: 'pass',
      worstDropRate: 0.48,
    },
    mcpQualification: {
      candidateSha: CANDIDATE_SHA,
      buildIdentity: BUILD_IDENTITY,
      statusOk: true,
      beforeSnapshotId: 's-before-119',
      afterSnapshotId: 's-after-119',
      nodeCountBefore: 335,
      nodeCountAfter: 335,
      skippedActions: 0,
    },
    knownLimitations: [
      {
        id: 'pa-fr-fk-hold',
        owner: 'media-export',
        taskId: 'PA-FR-04',
        reason: 'Runway and Kling remain disabled under signed HOLD until owner GO.',
        severity: 'info',
      },
    ],
    handoffReadback: {
      gbrainFactId: '#4044',
      gbrainVerifiedAt: '2026-12-17T13:30:00.000Z',
      gbrainSummarySha256: GBRAIN_SHA,
      trackerPath: 'C:/Users/HadiMoti/Desktop/joymedia-116/IMPLEMENTATION-TRACKER.json',
      trackerSha256: TRACKER_SHA,
      trackerStandingCount: 91,
      trackerStandingPoints: 37.25,
      readbackVerified: true,
    },
    generatedAt: '2026-12-17T13:30:00.000Z',
  };
}

test('0A-06 reconciliation record: approves only when gates, owner-linked limitations, and GBrain/tracker readback all pass', () => {
  const record = buildReconciliationRecord(makePassingInput());
  assert.equal(record.reconciliationStatus, 'ready');
  assert.equal(record.baselineGateStatus, 'ready');
  assert.deepEqual(record.blockers, []);
  assert.equal(record.handoffReadback.verified, true);
  assert.equal(record.knownLimitations[0].validOwnership, true);
  assert.match(record.recordSha256, /^[a-f0-9]{64}$/u);
});

test('0A-06 reconciliation record: fails closed when GBrain/tracker readback is missing or a limitation lacks owner/taskId', () => {
  const input = makePassingInput();
  input.knownLimitations.push({
    id: 'unowned-watch',
    owner: '',
    taskId: '',
    reason: 'Missing owner and task link',
  });
  input.handoffReadback.readbackVerified = false;
  input.handoffReadback.gbrainFactId = '';

  const record = buildReconciliationRecord(input);
  assert.equal(record.reconciliationStatus, 'open');
  assert.equal(record.handoffReadback.verified, false);
  assert.ok(
    record.blockers.includes('known-limitation-meta:unowned-watch:missing-limitation-owner'),
  );
  assert.ok(
    record.blockers.includes('known-limitation-meta:unowned-watch:missing-limitation-task-link'),
  );
  assert.ok(record.blockers.includes('handoff-readback:missing-gbrain-fact-id'));
  assert.ok(record.blockers.includes('handoff-readback:readback-not-verified'));
});
