/**
 * REL-01-T1 — Fail-closed schema and binding checks for local-only RC evidence
 * (layered RC worktree authorization, KIT-01 Batch C MCP/plugin parity, OF-121/122 flags,
 * and isolated disposable clean-install / v1.1.2 -> v1.1.4 upgrade / rollback receipt).
 */

export const LOCAL_RC_EVIDENCE_SCHEMA = 'joy-media.local-rc-evidence/1' as const;
export const ISOLATED_LIFECYCLE_RECEIPT_SCHEMA = 'joy-media.isolated-lifecycle-receipt/1' as const;
export const KIT01_BINDING_SCHEMA = 'joy-media.kit01-binding/1' as const;
export const CHATTERBOX_MIT_DIGEST =
  '6afe503b1b1202633ecaa3bc931358c26769d3532775cd4df1020ff014e53847' as const;

export interface IsolatedLifecycleReceipt {
  readonly schema: typeof ISOLATED_LIFECYCLE_RECEIPT_SCHEMA;
  readonly candidateSha: string;
  readonly candidateVersion: string;
  readonly fromVersions: readonly string[];
  readonly isolatedRootDisjoint: boolean;
  readonly cleanInstallPassed: boolean;
  readonly upgradeFrom112Passed: boolean;
  readonly faultRollbackPassed: boolean;
  readonly uninstallPassed: boolean;
  readonly windowsCliMcpPassed: boolean;
  readonly wsl2CliSmokePassed: boolean;
  readonly unrelatedDriftCount: number;
  readonly beforeSha256: string;
  readonly afterUpgradeSha256: string;
  readonly recordedAt: string;
}

export interface Kit01BindingRecord {
  readonly schema: typeof KIT01_BINDING_SCHEMA;
  readonly version: string;
  readonly mcpServerName: string;
  readonly toolsCount: number;
  readonly pluginJsonSha256: string;
  readonly mcpJsonSha256: string;
}

export interface LocalRcEvidence {
  readonly schema: typeof LOCAL_RC_EVIDENCE_SCHEMA;
  readonly candidateSha: string;
  readonly headSha: string;
  readonly lockfileSha256: string;
  readonly candidateVersion: string;
  readonly releaseProfile: 'local-only';
  readonly layeredWorktreeAllowed: boolean;
  readonly sandboxHypervisorUsed: false;
  readonly commandProfile: 'local-rc' | 'standard';
  readonly kit01Binding: Kit01BindingRecord;
  readonly of121LowDiskRecovery: {
    readonly verified: true;
    readonly stagedCleanupVerified: true;
    readonly sourcePreservedVerified: true;
  };
  readonly of122RightsSbom: {
    readonly verified: true;
    readonly chatterboxMitSha256: string;
    readonly separatedCategories: 4;
  };
  readonly recordedAt: string;
}

const SHA256_RE = /^[0-9a-f]{64}$/u;
const SHA1_RE = /^[0-9a-f]{40}$/u;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function isValidLocalRcEvidence(
  value: unknown,
  context: {
    readonly candidateSha: string;
    readonly headSha?: string | undefined;
    readonly lockfileSha256?: string | undefined;
    readonly candidateVersion?: string | undefined;
  },
): value is LocalRcEvidence {
  return validateLocalRcEvidence(value, context).length === 0;
}

export function validateLocalRcEvidence(
  value: unknown,
  context: {
    readonly candidateSha: string;
    readonly headSha?: string | undefined;
    readonly lockfileSha256?: string | undefined;
    readonly candidateVersion?: string | undefined;
  },
): readonly string[] {
  if (!isRecord(value)) return ['local-rc: receipt must be an object'];
  const reasons: string[] = [];
  if (value.schema !== LOCAL_RC_EVIDENCE_SCHEMA) {
    reasons.push(`local-rc: schema must be ${LOCAL_RC_EVIDENCE_SCHEMA}`);
  }
  if (typeof value.candidateSha !== 'string' || !SHA1_RE.test(value.candidateSha)) {
    reasons.push('local-rc: candidateSha must be a 40-char commit SHA');
  } else if (value.candidateSha !== context.candidateSha) {
    reasons.push(
      `local-rc: candidateSha ${value.candidateSha} does not match ${context.candidateSha}`,
    );
  }
  if (typeof value.headSha !== 'string' || !SHA1_RE.test(value.headSha)) {
    reasons.push('local-rc: headSha must be a 40-char commit SHA');
  } else if (context.headSha !== undefined && value.headSha !== context.headSha) {
    reasons.push(
      `local-rc: headSha ${value.headSha} does not match workspace HEAD ${context.headSha}`,
    );
  }
  if (typeof value.lockfileSha256 !== 'string' || !SHA256_RE.test(value.lockfileSha256)) {
    reasons.push('local-rc: lockfileSha256 must be a valid SHA-256');
  } else if (
    context.lockfileSha256 !== undefined &&
    value.lockfileSha256 !== context.lockfileSha256
  ) {
    reasons.push('local-rc: lockfileSha256 does not match workspace pnpm-lock.yaml');
  }
  if (typeof value.candidateVersion !== 'string' || value.candidateVersion.trim() === '') {
    reasons.push('local-rc: candidateVersion must be non-empty');
  } else if (
    context.candidateVersion !== undefined &&
    value.candidateVersion !== context.candidateVersion
  ) {
    reasons.push(
      `local-rc: candidateVersion ${value.candidateVersion} does not match ${context.candidateVersion}`,
    );
  }
  if (value.releaseProfile !== 'local-only') {
    reasons.push('local-rc: releaseProfile must be local-only');
  }
  if (typeof value.layeredWorktreeAllowed !== 'boolean') {
    reasons.push('local-rc: layeredWorktreeAllowed must be boolean');
  }
  if (value.sandboxHypervisorUsed !== false) {
    reasons.push('local-rc: sandboxHypervisorUsed must explicitly be false');
  }
  if (value.commandProfile !== 'local-rc' && value.commandProfile !== 'standard') {
    reasons.push('local-rc: commandProfile must be local-rc or standard');
  }
  if (!isRecord(value.kit01Binding)) {
    reasons.push('local-rc: kit01Binding object is required');
  } else {
    const kit = value.kit01Binding;
    if (kit.schema !== KIT01_BINDING_SCHEMA) {
      reasons.push(`local-rc: kit01Binding.schema must be ${KIT01_BINDING_SCHEMA}`);
    }
    if (kit.version !== value.candidateVersion) {
      reasons.push('local-rc: kit01Binding.version must match candidateVersion');
    }
    if (kit.mcpServerName !== 'joy-media' || kit.toolsCount !== 15) {
      reasons.push('local-rc: kit01Binding must pin joy-media MCP server with 15 tools');
    }
    if (
      typeof kit.pluginJsonSha256 !== 'string' ||
      !SHA256_RE.test(kit.pluginJsonSha256) ||
      typeof kit.mcpJsonSha256 !== 'string' ||
      !SHA256_RE.test(kit.mcpJsonSha256)
    ) {
      reasons.push('local-rc: kit01Binding plugin/mcp SHA-256 digests must be valid');
    }
  }
  if (
    !isRecord(value.of121LowDiskRecovery) ||
    value.of121LowDiskRecovery.verified !== true ||
    value.of121LowDiskRecovery.stagedCleanupVerified !== true ||
    value.of121LowDiskRecovery.sourcePreservedVerified !== true
  ) {
    reasons.push('local-rc: of121LowDiskRecovery flags must all be verified');
  }
  if (
    !isRecord(value.of122RightsSbom) ||
    value.of122RightsSbom.verified !== true ||
    value.of122RightsSbom.chatterboxMitSha256 !== CHATTERBOX_MIT_DIGEST ||
    value.of122RightsSbom.separatedCategories !== 4
  ) {
    reasons.push('local-rc: of122RightsSbom must verify 4 categories and MIT Chatterbox digest');
  }
  if (typeof value.recordedAt !== 'string' || !Number.isFinite(Date.parse(value.recordedAt))) {
    reasons.push('local-rc: recordedAt must be a valid ISO timestamp');
  }
  return reasons;
}

export function validateIsolatedLifecycleReceipt(
  value: unknown,
  context: {
    readonly candidateSha: string;
    readonly candidateVersion?: string | undefined;
  },
): readonly string[] {
  if (!isRecord(value)) return ['isolated-lifecycle: receipt must be an object'];
  const reasons: string[] = [];
  if (value.schema !== ISOLATED_LIFECYCLE_RECEIPT_SCHEMA) {
    reasons.push(`isolated-lifecycle: schema must be ${ISOLATED_LIFECYCLE_RECEIPT_SCHEMA}`);
  }
  if (value.candidateSha !== context.candidateSha) {
    reasons.push('isolated-lifecycle: candidateSha mismatch');
  }
  if (
    context.candidateVersion !== undefined &&
    value.candidateVersion !== context.candidateVersion
  ) {
    reasons.push('isolated-lifecycle: candidateVersion mismatch');
  }
  if (!Array.isArray(value.fromVersions) || !value.fromVersions.includes('1.1.2')) {
    reasons.push('isolated-lifecycle: fromVersions must include 1.1.2');
  }
  const requiredFlags = [
    'isolatedRootDisjoint',
    'cleanInstallPassed',
    'upgradeFrom112Passed',
    'faultRollbackPassed',
    'uninstallPassed',
    'windowsCliMcpPassed',
    'wsl2CliSmokePassed',
  ] as const;
  for (const flag of requiredFlags) {
    if (value[flag] !== true) {
      reasons.push(`isolated-lifecycle: ${flag} must be true`);
    }
  }
  if (value.unrelatedDriftCount !== 0) {
    reasons.push('isolated-lifecycle: unrelatedDriftCount must be 0');
  }
  if (
    typeof value.beforeSha256 !== 'string' ||
    !SHA256_RE.test(value.beforeSha256) ||
    typeof value.afterUpgradeSha256 !== 'string' ||
    !SHA256_RE.test(value.afterUpgradeSha256)
  ) {
    reasons.push(
      'isolated-lifecycle: beforeSha256 and afterUpgradeSha256 must be valid SHA-256 digests',
    );
  }
  if (typeof value.recordedAt !== 'string' || !Number.isFinite(Date.parse(value.recordedAt))) {
    reasons.push('isolated-lifecycle: recordedAt must be an ISO timestamp');
  }
  return reasons;
}
