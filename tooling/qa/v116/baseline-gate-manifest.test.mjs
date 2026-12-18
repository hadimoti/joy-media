import assert from 'node:assert/strict';
import test from 'node:test';
import { buildBaselineGateManifest, REQUIRED_BASELINE_GATES } from './baseline-gate-manifest.mjs';

const CANDIDATE_SHA = 'bfbdb687412135ba6eeadc27e7cd896041985c9a';
const BUILD_IDENTITY = 'b'.repeat(64);
const INVENTORY_SHA = 'c'.repeat(64);
const ARTIFACT_SHA = 'd'.repeat(64);

function passingGates() {
  return REQUIRED_BASELINE_GATES.map((id) => ({
    id,
    status: 'pass',
    candidateSha: CANDIDATE_SHA,
    buildIdentity: BUILD_IDENTITY,
    artifactPath: `evidence/v116-after/${CANDIDATE_SHA}/${id}/report.json`,
    artifactSha256: ARTIFACT_SHA,
  }));
}

test('0A-06: produces ready manifest only when all required gates and live runs match candidate provenance', () => {
  const manifest = buildBaselineGateManifest({
    candidateSha: CANDIDATE_SHA,
    buildIdentity: BUILD_IDENTITY,
    sourceInventorySha256: INVENTORY_SHA,
    gates: passingGates(),
    liveRuns: [
      {
        id: 'agent-desktop-4k-c109',
        candidateSha: CANDIDATE_SHA,
        buildIdentity: BUILD_IDENTITY,
        evidencePath: `evidence/v116-after/${CANDIDATE_SHA}/live.json`,
        evidenceSha256: 'e'.repeat(64),
      },
    ],
    generatedAt: '2026-12-17T00:00:00.000Z',
  });
  assert.equal(manifest.gateStatus, 'ready');
  assert.deepEqual(manifest.blockers, []);
  assert.equal(manifest.gates.length, 4);
  assert.ok(manifest.gates.every((g) => g.verified));
  assert.match(manifest.manifestSha256, /^[a-f0-9]{64}$/u);
});

test('0A-06: fails closed when any required gate is missing, open, or stale-provenance', () => {
  const gates = passingGates();
  gates[1] = { ...gates[1], status: 'open' };
  gates[2] = { ...gates[2], candidateSha: 'c85f154c00000000000000000000000000000000' };
  gates.pop(); // drop 0A-05

  const manifest = buildBaselineGateManifest({
    candidateSha: CANDIDATE_SHA,
    buildIdentity: BUILD_IDENTITY,
    sourceInventorySha256: INVENTORY_SHA,
    gates,
  });

  assert.equal(manifest.gateStatus, 'open');
  assert.ok(manifest.blockers.includes('0A-03:gate-not-passed:open'));
  assert.ok(manifest.blockers.includes('0A-04:candidate-sha-mismatch'));
  assert.ok(manifest.blockers.includes('missing-gate:0A-05'));
});

test('0A-06: keeps gate open for remaining failures and enforces explicit owner + task links and unknowns', () => {
  const manifest = buildBaselineGateManifest({
    candidateSha: CANDIDATE_SHA,
    buildIdentity: BUILD_IDENTITY,
    sourceInventorySha256: INVENTORY_SHA,
    gates: passingGates(),
    openFailures: [
      {
        id: 'listener-peak-4k',
        owner: 'coordinator',
        taskId: '0A-03',
        reason: 'Pending live 4K repeated close/reopen verification',
      },
      {
        id: 'unowned-regression',
        owner: '',
        taskId: '',
        reason: 'Missing owner metadata',
      },
    ],
    unknowns: [{ id: 'codec-fallback-matrix', detail: 'Not yet observed on candidate' }],
  });

  assert.equal(manifest.gateStatus, 'open');
  assert.equal(manifest.openFailures[0].validOwnership, true);
  assert.equal(manifest.openFailures[1].validOwnership, false);
  assert.ok(manifest.blockers.includes('open-failure:listener-peak-4k'));
  assert.ok(
    manifest.blockers.includes('open-failure-meta:unowned-regression:missing-failure-owner'),
  );
  assert.ok(
    manifest.blockers.includes('open-failure-meta:unowned-regression:missing-failure-task-link'),
  );
  assert.ok(manifest.blockers.includes('open-unknown:codec-fallback-matrix'));
});

test('0A-06: binds lifecycleCycles (0A-03) and sustainedPlayback (0A-04) verdicts and fails closed on forced GC or stale provenance', () => {
  const ready = buildBaselineGateManifest({
    candidateSha: CANDIDATE_SHA,
    buildIdentity: BUILD_IDENTITY,
    sourceInventorySha256: INVENTORY_SHA,
    gates: passingGates(),
    lifecycleCycles: {
      candidateSha: CANDIDATE_SHA,
      buildIdentity: BUILD_IDENTITY,
      status: 'pass',
      forcedGcUsed: false,
      diagnosticOnly: false,
      counters: {
        rawPeakListenerGrowth: 4,
        peakRssGrowthMiB: 28,
        retainedDetachedRootsAfterSettle: 0,
      },
    },
    sustainedPlayback: {
      candidateSha: CANDIDATE_SHA,
      buildIdentity: BUILD_IDENTITY,
      status: 'pass',
      worstDropRate: 0.9,
    },
  });
  assert.equal(ready.gateStatus, 'ready');
  assert.equal(ready.lifecycleCycles?.verified, true);
  assert.equal(ready.sustainedPlayback?.verified, true);

  const failed = buildBaselineGateManifest({
    candidateSha: CANDIDATE_SHA,
    buildIdentity: BUILD_IDENTITY,
    sourceInventorySha256: INVENTORY_SHA,
    gates: passingGates(),
    lifecycleCycles: {
      candidateSha: CANDIDATE_SHA,
      buildIdentity: BUILD_IDENTITY,
      status: 'fail',
      forcedGcUsed: true,
      diagnosticOnly: false,
    },
    sustainedPlayback: {
      candidateSha: 'c85f154c00000000000000000000000000000000',
      buildIdentity: BUILD_IDENTITY,
      status: 'fail',
    },
  });
  assert.equal(failed.gateStatus, 'open');
  assert.ok(failed.blockers.includes('0A-03-cycles:forced-gc-prohibited'));
  assert.ok(failed.blockers.includes('0A-03-cycles:lifecycle-not-passed:fail'));
  assert.ok(failed.blockers.includes('0A-04-playback:candidate-sha-mismatch'));
  assert.ok(failed.blockers.includes('0A-04-playback:playback-not-passed:fail'));
});

test('0A-06: fails closed on --diagnostic-* flags in lifecycleCycles and on empty/skipped MCP qualification runs', () => {
  const ready = buildBaselineGateManifest({
    candidateSha: CANDIDATE_SHA,
    buildIdentity: BUILD_IDENTITY,
    sourceInventorySha256: INVENTORY_SHA,
    gates: passingGates(),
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
    mcpQualification: {
      candidateSha: CANDIDATE_SHA,
      buildIdentity: BUILD_IDENTITY,
      statusOk: true,
      beforeSnapshotId: 's-before-1',
      afterSnapshotId: 's-after-1',
      nodeCountBefore: 313,
      nodeCountAfter: 313,
      skippedActions: 0,
    },
  });
  assert.equal(ready.gateStatus, 'ready');
  assert.equal(ready.mcpQualification?.verified, true);

  const blocked = buildBaselineGateManifest({
    candidateSha: CANDIDATE_SHA,
    buildIdentity: BUILD_IDENTITY,
    sourceInventorySha256: INVENTORY_SHA,
    gates: passingGates(),
    lifecycleCycles: {
      candidateSha: CANDIDATE_SHA,
      buildIdentity: BUILD_IDENTITY,
      status: 'pass',
      forcedGcUsed: false,
      diagnosticOnly: false,
      flags: ['--visible-focused', '--diagnostic-listeners'],
    },
    mcpQualification: {
      candidateSha: CANDIDATE_SHA,
      buildIdentity: BUILD_IDENTITY,
      statusOk: true,
      beforeSnapshotId: null,
      afterSnapshotId: null,
      nodeCountBefore: 0,
      nodeCountAfter: 0,
      skippedActions: 6,
    },
  });
  assert.equal(blocked.gateStatus, 'open');
  assert.ok(blocked.blockers.includes('0A-03-cycles:diagnostic-flag-prohibited'));
  assert.ok(blocked.blockers.includes('0A-04-mcp:missing-before-snapshot-id'));
  assert.ok(blocked.blockers.includes('0A-04-mcp:missing-after-snapshot-id'));
  assert.ok(blocked.blockers.includes('0A-04-mcp:empty-before-snapshot-tree'));
  assert.ok(blocked.blockers.includes('0A-04-mcp:empty-after-snapshot-tree'));
  assert.ok(blocked.blockers.includes('0A-04-mcp:skipped-actions-nonzero:6'));
});
