import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { buildBaselineGateManifest } from './baseline-gate-manifest.mjs';

const HEX_SHA_PATTERN = /^[a-f0-9]{7,64}$/u;
const SHA256_PATTERN = /^[a-f0-9]{64}$/u;

function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

function isValidSha256(value) {
  return isNonEmptyString(value) && SHA256_PATTERN.test(value);
}

/**
 * Builds the fail-closed `0A-06` baseline reconciliation record binding:
 * - C01: Exact candidate SHA, build identity, source inventory digest, and reconciled 0A-02..0A-05 manifest.
 * - C02: Explicit ownership (`owner` + `taskId` + `reason`) for every open failure or known limitation.
 * - C03: Verified GBrain & task-tracker handoff readback (`gbrainFactId`, `trackerSha256`, `readbackVerified`).
 */
export function buildReconciliationRecord({
  candidateSha,
  buildIdentity,
  sourceInventorySha256,
  gates = [],
  openFailures = [],
  knownLimitations = [],
  unknowns = [],
  liveRuns = [],
  lifecycleCycles,
  sustainedPlayback,
  mcpQualification,
  recoveryFaults,
  handoffReadback,
  generatedAt = new Date().toISOString(),
}) {
  const baselineManifest = buildBaselineGateManifest({
    candidateSha,
    buildIdentity,
    sourceInventorySha256,
    gates,
    openFailures,
    unknowns,
    liveRuns,
    lifecycleCycles,
    sustainedPlayback,
    mcpQualification,
    recoveryFaults,
    generatedAt,
  });

  const blockers = [...baselineManifest.blockers];
  if (!isNonEmptyString(candidateSha) || !HEX_SHA_PATTERN.test(candidateSha)) {
    if (!blockers.includes('invalid-candidate-sha')) blockers.push('invalid-candidate-sha');
  }
  if (!isValidSha256(buildIdentity)) {
    if (!blockers.includes('invalid-build-identity')) blockers.push('invalid-build-identity');
  }

  // C02: Every known limitation (even non-blocking watch items) MUST carry explicit owner + taskId + reason.
  const reconciledLimitations = [];
  for (const item of knownLimitations) {
    const reasons = [];
    if (!item || !isNonEmptyString(item.id)) reasons.push('missing-limitation-id');
    if (!item || !isNonEmptyString(item.owner)) reasons.push('missing-limitation-owner');
    if (!item || !isNonEmptyString(item.taskId)) reasons.push('missing-limitation-task-link');
    if (!item || !isNonEmptyString(item.reason)) reasons.push('missing-limitation-reason');
    for (const reason of reasons) {
      blockers.push(`known-limitation-meta:${item?.id ?? 'unknown'}:${reason}`);
    }
    reconciledLimitations.push({
      id: item?.id ?? null,
      owner: item?.owner ?? null,
      taskId: item?.taskId ?? null,
      reason: item?.reason ?? null,
      severity: isNonEmptyString(item?.severity) ? item.severity : 'info',
      verifiedAt: isNonEmptyString(item?.verifiedAt) ? item.verifiedAt : generatedAt,
      validOwnership: reasons.length === 0,
      reasons,
    });
  }

  // C03: Handoff readback proof for GBrain + IMPLEMENTATION-TRACKER.json.
  const readbackReasons = [];
  if (!handoffReadback || typeof handoffReadback !== 'object') {
    readbackReasons.push('missing-handoff-readback');
  } else {
    if (!isNonEmptyString(handoffReadback.gbrainFactId)) {
      readbackReasons.push('missing-gbrain-fact-id');
    }
    if (!isNonEmptyString(handoffReadback.gbrainVerifiedAt)) {
      readbackReasons.push('missing-gbrain-verified-at');
    }
    if (!isValidSha256(handoffReadback.gbrainSummarySha256)) {
      readbackReasons.push('invalid-gbrain-summary-sha256');
    }
    if (!isNonEmptyString(handoffReadback.trackerPath)) {
      readbackReasons.push('missing-tracker-path');
    }
    if (!isValidSha256(handoffReadback.trackerSha256)) {
      readbackReasons.push('invalid-tracker-sha256');
    }
    if (
      typeof handoffReadback.trackerStandingCount !== 'number' ||
      handoffReadback.trackerStandingCount < 0
    ) {
      readbackReasons.push('invalid-tracker-standing-count');
    }
    if (
      typeof handoffReadback.trackerStandingPoints !== 'number' ||
      handoffReadback.trackerStandingPoints < 0
    ) {
      readbackReasons.push('invalid-tracker-standing-points');
    }
    if (handoffReadback.readbackVerified !== true) {
      readbackReasons.push('readback-not-verified');
    }
  }
  for (const reason of readbackReasons) {
    blockers.push(`handoff-readback:${reason}`);
  }

  const body = {
    schema: 'joy-media.v116.baseline-reconciliation-record.v1',
    generatedAt,
    candidateSha,
    buildIdentity,
    sourceInventorySha256,
    reconciliationStatus: blockers.length === 0 ? 'ready' : 'open',
    baselineManifestSha256: baselineManifest.manifestSha256,
    baselineGateStatus: baselineManifest.gateStatus,
    gates: baselineManifest.gates,
    openFailures: baselineManifest.openFailures,
    knownLimitations: reconciledLimitations,
    unknowns: baselineManifest.unknowns,
    liveRuns: baselineManifest.liveRuns,
    ...(baselineManifest.lifecycleCycles
      ? { lifecycleCycles: baselineManifest.lifecycleCycles }
      : {}),
    ...(baselineManifest.sustainedPlayback
      ? { sustainedPlayback: baselineManifest.sustainedPlayback }
      : {}),
    ...(baselineManifest.mcpQualification
      ? { mcpQualification: baselineManifest.mcpQualification }
      : {}),
    ...(baselineManifest.recoveryFaults ? { recoveryFaults: baselineManifest.recoveryFaults } : {}),
    handoffReadback: {
      verified: readbackReasons.length === 0,
      reasons: readbackReasons,
      gbrainFactId: handoffReadback?.gbrainFactId ?? null,
      gbrainVerifiedAt: handoffReadback?.gbrainVerifiedAt ?? null,
      gbrainSummarySha256: handoffReadback?.gbrainSummarySha256 ?? null,
      trackerPath: handoffReadback?.trackerPath ?? null,
      trackerSha256: handoffReadback?.trackerSha256 ?? null,
      trackerStandingCount: handoffReadback?.trackerStandingCount ?? null,
      trackerStandingPoints: handoffReadback?.trackerStandingPoints ?? null,
    },
    blockers,
  };

  const recordSha256 = createHash('sha256').update(JSON.stringify(body)).digest('hex');
  return {
    ...body,
    recordSha256,
  };
}

if (process.argv[1] && resolve(process.argv[1]) === import.meta.filename) {
  const [inputPath, outputPath] = process.argv.slice(2);
  if (!inputPath || !outputPath) {
    throw new Error('Usage: write-reconciliation-record.mjs <input.json> <output.json>');
  }
  const input = JSON.parse(readFileSync(inputPath, 'utf8').replace(/^\uFEFF/u, ''));
  const record = buildReconciliationRecord(input);
  writeFileSync(outputPath, `${JSON.stringify(record, null, 2)}\n`);
  if (record.reconciliationStatus !== 'ready') process.exitCode = 1;
}
