import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';

export const REQUIRED_BASELINE_GATES = Object.freeze(['0A-02', '0A-03', '0A-04', '0A-05']);

const HEX_SHA_PATTERN = /^[a-f0-9]{7,64}$/u;
const SHA256_PATTERN = /^[a-f0-9]{64}$/u;

function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

/**
 * Fail-closed 0A-06 baseline gate manifest consolidator.
 *
 * Reconciles candidate SHA, build identity, source inventory digest, required
 * 0A-02..0A-05 evidence artifacts, explicit open failure ownership, and
 * qualifying live run references. Never invents gate credit: any missing,
 * open, failed, stale, or unowned item leaves `gateStatus: 'open'`.
 */
export function buildBaselineGateManifest({
  candidateSha,
  buildIdentity,
  sourceInventorySha256,
  gates = [],
  openFailures = [],
  unknowns = [],
  liveRuns = [],
  lifecycleCycles,
  sustainedPlayback,
  mcpQualification,
  recoveryFaults,
  generatedAt = new Date().toISOString(),
}) {
  const blockers = [];

  if (!isNonEmptyString(candidateSha) || !HEX_SHA_PATTERN.test(candidateSha)) {
    blockers.push('invalid-candidate-sha');
  }
  if (!isNonEmptyString(buildIdentity) || !SHA256_PATTERN.test(buildIdentity)) {
    blockers.push('invalid-build-identity');
  }
  if (!isNonEmptyString(sourceInventorySha256) || !SHA256_PATTERN.test(sourceInventorySha256)) {
    blockers.push('invalid-source-inventory-sha256');
  }

  const gateById = new Map();
  for (const gate of gates) {
    if (!gate || !isNonEmptyString(gate.id)) {
      blockers.push('malformed-gate-entry');
      continue;
    }
    if (gateById.has(gate.id)) {
      blockers.push(`duplicate-gate-entry:${gate.id}`);
      continue;
    }
    gateById.set(gate.id, gate);
  }

  const reconciledGates = [];
  for (const requiredId of REQUIRED_BASELINE_GATES) {
    const gate = gateById.get(requiredId);
    if (!gate) {
      blockers.push(`missing-gate:${requiredId}`);
      reconciledGates.push({
        id: requiredId,
        status: 'missing',
        verified: false,
        reasons: ['missing-gate'],
      });
      continue;
    }
    const reasons = [];
    if (gate.candidateSha !== candidateSha) reasons.push('candidate-sha-mismatch');
    if (gate.buildIdentity !== buildIdentity) reasons.push('build-identity-mismatch');
    if (!isNonEmptyString(gate.artifactPath)) reasons.push('missing-artifact-path');
    if (!isNonEmptyString(gate.artifactSha256) || !SHA256_PATTERN.test(gate.artifactSha256)) {
      reasons.push('invalid-artifact-sha256');
    }
    if (gate.status !== 'pass') {
      reasons.push(`gate-not-passed:${gate.status ?? 'unknown'}`);
    }
    if (reasons.length > 0) {
      for (const reason of reasons) blockers.push(`${requiredId}:${reason}`);
    }
    reconciledGates.push({
      id: requiredId,
      status: gate.status ?? 'unknown',
      candidateSha: gate.candidateSha ?? null,
      buildIdentity: gate.buildIdentity ?? null,
      artifactPath: gate.artifactPath ?? null,
      artifactSha256: gate.artifactSha256 ?? null,
      verified: reasons.length === 0,
      reasons,
    });
  }

  const reconciledFailures = [];
  for (const failure of openFailures) {
    const reasons = [];
    if (!failure || !isNonEmptyString(failure.id)) reasons.push('missing-failure-id');
    if (!failure || !isNonEmptyString(failure.owner)) reasons.push('missing-failure-owner');
    if (!failure || !isNonEmptyString(failure.taskId)) reasons.push('missing-failure-task-link');
    if (!failure || !isNonEmptyString(failure.reason)) reasons.push('missing-failure-reason');
    blockers.push(`open-failure:${failure?.id ?? 'unknown'}`);
    for (const reason of reasons) {
      blockers.push(`open-failure-meta:${failure?.id ?? 'unknown'}:${reason}`);
    }
    reconciledFailures.push({
      id: failure?.id ?? null,
      owner: failure?.owner ?? null,
      taskId: failure?.taskId ?? null,
      reason: failure?.reason ?? null,
      validOwnership: reasons.length === 0,
      reasons,
    });
  }

  const reconciledUnknowns = [];
  for (const item of unknowns) {
    const id = isNonEmptyString(item?.id) ? item.id : String(item ?? 'unknown');
    blockers.push(`open-unknown:${id}`);
    reconciledUnknowns.push({
      id,
      detail: isNonEmptyString(item?.detail) ? item.detail : null,
    });
  }

  const reconciledLiveRuns = [];
  for (const run of liveRuns) {
    const reasons = [];
    if (!run || !isNonEmptyString(run.id)) reasons.push('missing-live-run-id');
    if (run?.candidateSha !== candidateSha) reasons.push('candidate-sha-mismatch');
    if (run?.buildIdentity !== buildIdentity) reasons.push('build-identity-mismatch');
    if (!isNonEmptyString(run?.evidencePath)) reasons.push('missing-evidence-path');
    if (!isNonEmptyString(run?.evidenceSha256) || !SHA256_PATTERN.test(run.evidenceSha256)) {
      reasons.push('invalid-evidence-sha256');
    }
    if (reasons.length > 0) {
      for (const reason of reasons) {
        blockers.push(`live-run:${run?.id ?? 'unknown'}:${reason}`);
      }
    }
    reconciledLiveRuns.push({
      id: run?.id ?? null,
      candidateSha: run?.candidateSha ?? null,
      buildIdentity: run?.buildIdentity ?? null,
      evidencePath: run?.evidencePath ?? null,
      evidenceSha256: run?.evidenceSha256 ?? null,
      verified: reasons.length === 0,
      reasons,
    });
  }

  let lifecycleSummary = null;
  if (lifecycleCycles !== undefined) {
    const reasons = [];
    if (lifecycleCycles?.candidateSha !== candidateSha) reasons.push('candidate-sha-mismatch');
    if (lifecycleCycles?.buildIdentity !== buildIdentity) reasons.push('build-identity-mismatch');
    if (lifecycleCycles?.forcedGcUsed === true) reasons.push('forced-gc-prohibited');
    if (lifecycleCycles?.diagnosticOnly === true) reasons.push('diagnostic-only-prohibited');
    if (
      Array.isArray(lifecycleCycles?.flags) &&
      lifecycleCycles.flags.some(
        (flag) => typeof flag === 'string' && flag.startsWith('--diagnostic-'),
      )
    ) {
      reasons.push('diagnostic-flag-prohibited');
    }
    if (lifecycleCycles?.status !== 'pass') {
      reasons.push(`lifecycle-not-passed:${lifecycleCycles?.status ?? 'unknown'}`);
    }
    for (const reason of reasons) blockers.push(`0A-03-cycles:${reason}`);
    lifecycleSummary = {
      status: lifecycleCycles?.status ?? 'unknown',
      verified: reasons.length === 0,
      reasons,
      counters: lifecycleCycles?.counters ?? null,
    };
  }

  let playbackSummary = null;
  if (sustainedPlayback !== undefined) {
    const reasons = [];
    if (sustainedPlayback?.candidateSha !== candidateSha) reasons.push('candidate-sha-mismatch');
    if (sustainedPlayback?.buildIdentity !== buildIdentity) reasons.push('build-identity-mismatch');
    if (sustainedPlayback?.status !== 'pass') {
      reasons.push(`playback-not-passed:${sustainedPlayback?.status ?? 'unknown'}`);
    }
    for (const reason of reasons) blockers.push(`0A-04-playback:${reason}`);
    playbackSummary = {
      status: sustainedPlayback?.status ?? 'unknown',
      verified: reasons.length === 0,
      reasons,
      worstDropRate: sustainedPlayback?.worstDropRate ?? null,
    };
  }

  let mcpSummary = null;
  if (mcpQualification !== undefined) {
    const reasons = [];
    if (mcpQualification?.candidateSha !== candidateSha) reasons.push('candidate-sha-mismatch');
    if (mcpQualification?.buildIdentity !== buildIdentity) reasons.push('build-identity-mismatch');
    if (mcpQualification?.statusOk !== true) reasons.push('mcp-status-not-ok');
    if (!isNonEmptyString(mcpQualification?.beforeSnapshotId)) {
      reasons.push('missing-before-snapshot-id');
    }
    if (!isNonEmptyString(mcpQualification?.afterSnapshotId)) {
      reasons.push('missing-after-snapshot-id');
    }
    if (
      typeof mcpQualification?.nodeCountBefore !== 'number' ||
      mcpQualification.nodeCountBefore <= 0
    ) {
      reasons.push('empty-before-snapshot-tree');
    }
    if (
      typeof mcpQualification?.nodeCountAfter !== 'number' ||
      mcpQualification.nodeCountAfter <= 0
    ) {
      reasons.push('empty-after-snapshot-tree');
    }
    if (mcpQualification?.skippedActions !== 0) {
      reasons.push(`skipped-actions-nonzero:${mcpQualification?.skippedActions ?? 'unknown'}`);
    }
    for (const reason of reasons) blockers.push(`0A-04-mcp:${reason}`);
    mcpSummary = {
      verified: reasons.length === 0,
      reasons,
      nodeCountBefore: mcpQualification?.nodeCountBefore ?? 0,
      nodeCountAfter: mcpQualification?.nodeCountAfter ?? 0,
      skippedActions: mcpQualification?.skippedActions ?? null,
    };
  }

  let recoverySummary = null;
  if (recoveryFaults !== undefined) {
    const reasons = [];
    if (recoveryFaults?.candidateSha !== candidateSha) reasons.push('candidate-sha-mismatch');
    if (recoveryFaults?.buildIdentity !== buildIdentity) reasons.push('build-identity-mismatch');
    if (recoveryFaults?.probeOnly === true) reasons.push('probe-only-prohibited');
    if (recoveryFaults?.status !== 'pass') {
      reasons.push(`recovery-not-passed:${recoveryFaults?.status ?? 'unknown'}`);
    }
    for (const reason of reasons) blockers.push(`0A-05-recovery:${reason}`);
    recoverySummary = {
      status: recoveryFaults?.status ?? 'unknown',
      verified: reasons.length === 0,
      reasons,
      qualificationSha256: recoveryFaults?.qualificationSha256 ?? null,
    };
  }

  const body = {
    schema: 'joy-media.v116.baseline-gate-manifest.v1',
    generatedAt,
    candidateSha,
    buildIdentity,
    sourceInventorySha256,
    gateStatus: blockers.length === 0 ? 'ready' : 'open',
    gates: reconciledGates,
    openFailures: reconciledFailures,
    unknowns: reconciledUnknowns,
    liveRuns: reconciledLiveRuns,
    ...(lifecycleSummary === null ? {} : { lifecycleCycles: lifecycleSummary }),
    ...(playbackSummary === null ? {} : { sustainedPlayback: playbackSummary }),
    ...(mcpSummary === null ? {} : { mcpQualification: mcpSummary }),
    ...(recoverySummary === null ? {} : { recoveryFaults: recoverySummary }),
    blockers,
  };
  const manifestSha256 = createHash('sha256')
    .update(JSON.stringify(body))
    .digest('hex');

  return {
    ...body,
    manifestSha256,
  };
}

if (process.argv[1] && resolve(process.argv[1]) === import.meta.filename) {
  const [inputPath, outputPath] = process.argv.slice(2);
  if (!inputPath || !outputPath) {
    throw new Error('Usage: baseline-gate-manifest.mjs <input.json> <output.json>');
  }
  const input = JSON.parse(readFileSync(inputPath, 'utf8').replace(/^\uFEFF/u, ''));
  const manifest = buildBaselineGateManifest(input);
  writeFileSync(outputPath, `${JSON.stringify(manifest, null, 2)}\n`);
  if (manifest.gateStatus !== 'ready') process.exitCode = 1;
}
