import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';

export const RELEASE_GATE_IDS = Object.freeze([
  '7D-01',
  '7D-02',
  '7D-03',
  '7D-04',
  '7D-05',
  '7D-06',
]);

export const HELD_PROVIDER_KEYS = Object.freeze(['runway', 'kling']);

const HEX_SHA_PATTERN = /^[a-f0-9]{7,64}$/u;
const SHA256_PATTERN = /^[a-f0-9]{64}$/u;

function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

function hasValidSha256(value) {
  return isNonEmptyString(value) && SHA256_PATTERN.test(value);
}

function verifyProvenance(section, candidateSha, buildIdentity, reasons) {
  if (!section || typeof section !== 'object') {
    reasons.push('missing-section');
    return false;
  }
  if (section.candidateSha !== candidateSha) reasons.push('candidate-sha-mismatch');
  if (section.buildIdentity !== buildIdentity) reasons.push('build-identity-mismatch');
  return true;
}

/**
 * Fail-closed deterministic verifier for JOY Media v1.1.6 release-readiness gates (`7D-01..7D-06`).
 *
 * - `7D-01`: Packaged candidate freeze, clean source state, loaded artifact hashes.
 * - `7D-02`: Install, upgrade, recovery, and rollback qualification with persisted data intact.
 * - `7D-03`: Candidate control & regression evidence reconciliation (zero unowned failures, zero duplicate claims).
 * - `7D-04`: Windows visual & interaction consistency across native DPI screenshots and fresh UIA snapshots.
 * - `7D-05`: Independent decoded export picture, sound, and recovery parity beyond UI acknowledgement.
 * - `7D-06`: Personal AI provider HOLD (`runway`/`kling` disabled unless signed GO) & Contextual Intervention eligibility.
 */
export function evaluateReleaseReadinessGate({
  candidateSha,
  buildIdentity,
  packagedCandidate,
  installUpgradeRollback,
  controlRegression,
  visualConsistency,
  exportParity,
  providerAndIntervention,
  generatedAt = new Date().toISOString(),
}) {
  const blockers = [];

  if (!isNonEmptyString(candidateSha) || !HEX_SHA_PATTERN.test(candidateSha)) {
    blockers.push('invalid-candidate-sha');
  }
  if (!hasValidSha256(buildIdentity)) {
    blockers.push('invalid-build-identity');
  }

  const gates = [];

  // 7D-01: Freeze and verify the exact packaged candidate
  {
    const reasons = [];
    if (verifyProvenance(packagedCandidate, candidateSha, buildIdentity, reasons)) {
      if (packagedCandidate.worktreeClean !== true) reasons.push('dirty-worktree');
      if (
        !Array.isArray(packagedCandidate.loadedArtifactHashes) ||
        packagedCandidate.loadedArtifactHashes.length === 0
      ) {
        reasons.push('missing-loaded-artifact-hashes');
      } else {
        for (const artifact of packagedCandidate.loadedArtifactHashes) {
          if (!isNonEmptyString(artifact?.name) || !hasValidSha256(artifact?.sha256)) {
            reasons.push(`invalid-artifact-hash:${artifact?.name ?? 'unknown'}`);
          } else if (artifact.verified !== true) {
            reasons.push(`unverified-artifact:${artifact.name}`);
          }
        }
      }
      if (packagedCandidate.installedIdentityMatches !== true) {
        reasons.push('installed-identity-unverified');
      }
    }
    for (const reason of reasons) blockers.push(`7D-01:${reason}`);
    gates.push({
      id: '7D-01',
      status: reasons.length === 0 ? 'pass' : 'blocked',
      verified: reasons.length === 0,
      reasons,
    });
  }

  // 7D-02: Qualify install, upgrade, recovery and rollback with data preserved
  {
    const reasons = [];
    if (verifyProvenance(installUpgradeRollback, candidateSha, buildIdentity, reasons)) {
      for (const phase of ['install', 'upgrade', 'recovery', 'rollback']) {
        const entry = installUpgradeRollback.phases?.[phase];
        if (!entry || entry.passed !== true) {
          reasons.push(`phase-not-passed:${phase}`);
        }
        if (entry && entry.dataPreserved !== true) {
          reasons.push(`data-preservation-failed:${phase}`);
        }
      }
      if (installUpgradeRollback.disposableProfileIsolated !== true) {
        reasons.push('disposable-profile-not-isolated');
      }
      if (installUpgradeRollback.sourceHashesVerified !== true) {
        reasons.push('source-hashes-unverified');
      }
    }
    for (const reason of reasons) blockers.push(`7D-02:${reason}`);
    gates.push({
      id: '7D-02',
      status: reasons.length === 0 ? 'pass' : 'blocked',
      verified: reasons.length === 0,
      reasons,
    });
  }

  // 7D-03: Complete candidate control and regression evidence reconciliation
  {
    const reasons = [];
    if (verifyProvenance(controlRegression, candidateSha, buildIdentity, reasons)) {
      if (controlRegression.baselineGateStatus !== 'ready') {
        reasons.push(
          `baseline-gate-not-ready:${controlRegression.baselineGateStatus ?? 'unknown'}`,
        );
      }
      if (controlRegression.unresolvedCatalogCount !== 0) {
        reasons.push(
          `unresolved-catalogs:${controlRegression.unresolvedCatalogCount ?? 'unknown'}`,
        );
      }
      if (controlRegression.duplicateClaimCount !== 0) {
        reasons.push(
          `duplicate-evidence-claims:${controlRegression.duplicateClaimCount ?? 'unknown'}`,
        );
      }
      if (controlRegression.openUnownedFailureCount !== 0) {
        reasons.push(
          `open-unowned-failures:${controlRegression.openUnownedFailureCount ?? 'unknown'}`,
        );
      }
      if (!hasValidSha256(controlRegression.baselineManifestSha256)) {
        reasons.push('invalid-baseline-manifest-sha256');
      }
    }
    for (const reason of reasons) blockers.push(`7D-03:${reason}`);
    gates.push({
      id: '7D-03',
      status: reasons.length === 0 ? 'pass' : 'blocked',
      verified: reasons.length === 0,
      reasons,
    });
  }

  // 7D-04: Qualify complete visual and interaction consistency on Windows
  {
    const reasons = [];
    if (verifyProvenance(visualConsistency, candidateSha, buildIdentity, reasons)) {
      const captures = Array.isArray(visualConsistency.captures) ? visualConsistency.captures : [];
      if (captures.length === 0) {
        reasons.push('missing-visual-captures');
      } else {
        for (const cap of captures) {
          if (!isNonEmptyString(cap?.id) || !hasValidSha256(cap?.sha256)) {
            reasons.push(`invalid-capture-hash:${cap?.id ?? 'unknown'}`);
          }
          if (cap?.inspected !== true) {
            reasons.push(`uninspected-capture:${cap?.id ?? 'unknown'}`);
          }
        }
      }
      if (visualConsistency.freshUiaSnapshotVerified !== true) {
        reasons.push('fresh-uia-snapshot-unverified');
      }
      if (visualConsistency.ownerReview0af4b1cbPreserved !== true) {
        reasons.push('owner-review-0af4b1cb-regression');
      }
      if (visualConsistency.typeFloorPassed !== true) reasons.push('type-floor-failed');
      if (visualConsistency.focusModalityPassed !== true) reasons.push('focus-modality-failed');
    }
    for (const reason of reasons) blockers.push(`7D-04:${reason}`);
    gates.push({
      id: '7D-04',
      status: reasons.length === 0 ? 'pass' : 'blocked',
      verified: reasons.length === 0,
      reasons,
    });
  }

  // 7D-05: Verify real exported pictures, sound and recovery parity
  {
    const reasons = [];
    if (verifyProvenance(exportParity, candidateSha, buildIdentity, reasons)) {
      if (exportParity.independentDecodeVerified !== true) {
        reasons.push('independent-decode-unverified');
      }
      if (exportParity.pictureParityPassed !== true) reasons.push('picture-parity-failed');
      if (exportParity.audioParityPassed !== true) reasons.push('audio-parity-failed');
      if (exportParity.recoveryParityPassed !== true) reasons.push('recovery-parity-failed');
      if (
        !Array.isArray(exportParity.decodedArtifacts) ||
        exportParity.decodedArtifacts.length === 0
      ) {
        reasons.push('missing-decoded-artifacts');
      } else {
        for (const artifact of exportParity.decodedArtifacts) {
          if (!isNonEmptyString(artifact?.kind) || !hasValidSha256(artifact?.sha256)) {
            reasons.push(`invalid-export-artifact:${artifact?.kind ?? 'unknown'}`);
          }
          if (typeof artifact?.width === 'number' && artifact.width <= 0) {
            reasons.push(`invalid-export-dimensions:${artifact.kind}`);
          }
        }
      }
    }
    for (const reason of reasons) blockers.push(`7D-05:${reason}`);
    gates.push({
      id: '7D-05',
      status: reasons.length === 0 ? 'pass' : 'blocked',
      verified: reasons.length === 0,
      reasons,
    });
  }

  // 7D-06: Reconcile provider and contextual-intervention release eligibility
  {
    const reasons = [];
    if (verifyProvenance(providerAndIntervention, candidateSha, buildIdentity, reasons)) {
      const providers = providerAndIntervention.providers ?? {};
      for (const providerKey of HELD_PROVIDER_KEYS) {
        const record = providers[providerKey];
        if (!record) {
          reasons.push(`missing-provider-record:${providerKey}`);
          continue;
        }
        if (record.decision === 'HOLD') {
          if (record.connectorState !== 'DISABLED') {
            reasons.push(`held-provider-must-be-disabled:${providerKey}`);
          }
          if (record.outboundCallsObserved !== 0) {
            reasons.push(`held-provider-outbound-calls:${providerKey}`);
          }
          if (!hasValidSha256(record.decisionRecordSha256)) {
            reasons.push(`invalid-decision-record-sha256:${providerKey}`);
          }
        } else if (record.decision === 'GO') {
          if (
            !hasValidSha256(record.decisionRecordSha256) ||
            record.signedApprovalVerified !== true
          ) {
            reasons.push(`unsigned-go-decision:${providerKey}`);
          }
        } else {
          reasons.push(`invalid-provider-decision:${providerKey}`);
        }
      }
      if (providerAndIntervention.contextualInterventionPassed !== true) {
        reasons.push('contextual-intervention-not-passed');
      }
      if (providerAndIntervention.noSilentSpendVerified !== true) {
        reasons.push('silent-spend-guard-unverified');
      }
    }
    for (const reason of reasons) blockers.push(`7D-06:${reason}`);
    gates.push({
      id: '7D-06',
      status: reasons.length === 0 ? 'pass' : 'blocked',
      verified: reasons.length === 0,
      reasons,
    });
  }

  const body = {
    schema: 'joy-media.v116.release-readiness-gate.v1',
    generatedAt,
    candidateSha,
    buildIdentity,
    releaseStatus: blockers.length === 0 ? 'ready' : 'blocked',
    gates,
    blockers,
  };

  const packetSha256 = createHash('sha256').update(JSON.stringify(body)).digest('hex');

  return {
    ...body,
    packetSha256,
  };
}

if (process.argv[1] && resolve(process.argv[1]) === import.meta.filename) {
  const [inputPath, outputPath] = process.argv.slice(2);
  if (!inputPath || !outputPath) {
    throw new Error('Usage: release-readiness-gate.mjs <input.json> <output.json>');
  }
  const input = JSON.parse(readFileSync(inputPath, 'utf8').replace(/^\uFEFF/u, ''));
  const result = evaluateReleaseReadinessGate(input);
  writeFileSync(outputPath, `${JSON.stringify(result, null, 2)}\n`);
  if (result.releaseStatus !== 'ready') process.exitCode = 1;
}
