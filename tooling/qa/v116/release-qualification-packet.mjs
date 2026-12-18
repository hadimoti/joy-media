import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { evaluateReleaseReadinessGate } from './release-readiness-gate.mjs';

export const PACKET_GATE_IDS = Object.freeze([
  '7D-01',
  '7D-02',
  '7D-03',
  '7D-04',
  '7D-05',
  '7D-06',
  '7D-07',
]);

const SHA256_PATTERN = /^[a-f0-9]{64}$/u;

function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

function isValidSha256(value) {
  return isNonEmptyString(value) && SHA256_PATTERN.test(value);
}

/**
 * Complete `7D-01..07` Release Qualification Packet evaluator (with `7D-08` and
 * `PA-FR`/`PA-FK` strictly HELD until explicit owner publication authority).
 */
export function evaluateReleaseQualificationPacket({
  candidateSha,
  buildIdentity,
  packagedCandidate,
  installUpgradeRollback,
  controlRegression,
  visualConsistency,
  exportParity,
  providerAndIntervention,
  independentAcceptance,
  publicationHold = {
    taskId: '7D-08',
    status: 'HELD',
    ownerPublicationAuthorityGranted: false,
    reason:
      '7D-08 publication remains strictly HELD pending explicit owner publication authorization.',
  },
  generatedAt = new Date().toISOString(),
}) {
  const base = evaluateReleaseReadinessGate({
    candidateSha,
    buildIdentity,
    packagedCandidate,
    installUpgradeRollback,
    controlRegression,
    visualConsistency,
    exportParity,
    providerAndIntervention,
    generatedAt,
  });

  const blockers = [...base.blockers];
  const acceptanceReasons = [];
  if (!independentAcceptance || typeof independentAcceptance !== 'object') {
    acceptanceReasons.push('missing-independent-acceptance');
  } else {
    if (independentAcceptance.candidateSha !== candidateSha) {
      acceptanceReasons.push('candidate-sha-mismatch');
    }
    if (independentAcceptance.buildIdentity !== buildIdentity) {
      acceptanceReasons.push('build-identity-mismatch');
    }
    if (!isNonEmptyString(independentAcceptance.reviewer)) {
      acceptanceReasons.push('missing-reviewer-identity');
    }
    if (!isValidSha256(independentAcceptance.resultJsonSha256)) {
      acceptanceReasons.push('invalid-result-json-sha256');
    }
    if (independentAcceptance.decision !== 'accepted') {
      acceptanceReasons.push(
        `decision-not-accepted:${independentAcceptance.decision ?? 'pending'}`,
      );
    }
    if (independentAcceptance.blockersRemaining !== 0) {
      acceptanceReasons.push(
        `unresolved-blockers:${independentAcceptance.blockersRemaining ?? 'unknown'}`,
      );
    }
    if (independentAcceptance.unapprovedProviderChanges === true) {
      acceptanceReasons.push('unapproved-provider-changes');
    }
  }
  for (const reason of acceptanceReasons) blockers.push(`7D-07:${reason}`);

  const gate7d07 = {
    id: '7D-07',
    status: acceptanceReasons.length === 0 ? 'pass' : 'blocked',
    verified: acceptanceReasons.length === 0,
    reasons: acceptanceReasons,
  };

  // 7D-08 MUST stay strictly HELD unless explicit owner publication authority is granted.
  const holdValid =
    publicationHold?.taskId === '7D-08' &&
    publicationHold?.status === 'HELD' &&
    publicationHold?.ownerPublicationAuthorityGranted === false;
  if (!holdValid) {
    blockers.push('7D-08:invalid-publication-hold-state');
  }

  const gates = [...base.gates, gate7d07];
  const body = {
    schema: 'joy-media.v116.release-qualification-packet.v1',
    generatedAt,
    candidateSha,
    buildIdentity,
    packetStatus: blockers.length === 0 ? 'ready-for-owner-publication-gate' : 'blocked',
    baseReadinessPacketSha256: base.packetSha256,
    gates,
    publicationGate7d08: {
      taskId: '7D-08',
      status: publicationHold?.status ?? 'HELD',
      ownerPublicationAuthorityGranted: Boolean(publicationHold?.ownerPublicationAuthorityGranted),
      reason: publicationHold?.reason ?? null,
    },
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
    throw new Error('Usage: release-qualification-packet.mjs <input.json> <output.json>');
  }
  const input = JSON.parse(readFileSync(inputPath, 'utf8').replace(/^\uFEFF/u, ''));
  const packet = evaluateReleaseQualificationPacket(input);
  writeFileSync(outputPath, `${JSON.stringify(packet, null, 2)}\n`);
  if (packet.packetStatus !== 'ready-for-owner-publication-gate') process.exitCode = 1;
}
