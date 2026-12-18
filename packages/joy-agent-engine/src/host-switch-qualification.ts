/**
 * Reversible host-switch qualification, frozen pause-protocol binding, fail-closed
 * legacy-executor retirement gate, and candidate-bound acceptance evidence (`6B.2-05`,
 * `6B.2-06`, `6B.2-07`).
 *
 * ZERO `node:*` imports — safe in both browser worker bundles and Node CLI/Desktop hosts.
 */

import type { JoyParityEnginePath, JoyParityReport } from './parity.js';
import type { JoyParityManifest } from './parity-manifest.js';
import { validateHostSwitchEligibility } from './parity-manifest.js';
import {
  PAUSE_PROTOCOL_SCHEMA_VERSION,
  type JoyCodePauseLifecycleState,
  type JoyCodePauseWorkPhase,
} from './pause-protocol.js';

export interface HostSwitchPausePort {
  readonly schemaVersion: typeof PAUSE_PROTOCOL_SCHEMA_VERSION;
  /** Exposes the agreed future pause/checkpoint seam WITHOUT shipping a cosmetic Pause button (`6B.2-05`). */
  readonly cosmeticPauseButtonShipped: false;
  readonly getLifecycleState: () => JoyCodePauseLifecycleState;
  readonly getWorkPhase: () => JoyCodePauseWorkPhase;
  readonly captureCheckpoint: (runId: string) => Readonly<{
    readonly schemaVersion: typeof PAUSE_PROTOCOL_SCHEMA_VERSION;
    readonly runId: string;
    readonly lifecycleState: JoyCodePauseLifecycleState;
    readonly workPhase: JoyCodePauseWorkPhase;
    readonly capturedAt: string;
  }>;
}

export interface HostRollbackPreservedState {
  readonly conversationIds: readonly string[];
  readonly durableReceiptIds: readonly string[];
  readonly pendingApprovalIds: readonly string[];
  readonly projectRevisionId: string;
  readonly projectReadable: boolean;
}

export interface ReversibleHostRollbackResult {
  readonly activeWriter: 'current-host';
  readonly dualWriteForbidden: true;
  readonly preserved: HostRollbackPreservedState;
  readonly dataDropped: false;
  readonly reason: string;
  readonly rolledBackAt: string;
}

export interface ReversibleHostSwitchQualification {
  readonly candidateSha: string;
  readonly buildId: string;
  readonly activeWriter: JoyParityEnginePath;
  readonly dualWriteForbidden: true;
  readonly pausePort: HostSwitchPausePort;
  readonly desktopParityMatched: boolean;
  readonly cliParityMatched: boolean;
  readonly switchApproved: boolean;
  readonly blockingReasons: readonly string[];
}

export function createDormantPauseProtocolPort(options?: {
  readonly now?: () => string;
}): HostSwitchPausePort {
  const now = options?.now ?? (() => new Date().toISOString());
  return Object.freeze({
    schemaVersion: PAUSE_PROTOCOL_SCHEMA_VERSION,
    cosmeticPauseButtonShipped: false as const,
    getLifecycleState: () => 'running' as const,
    getWorkPhase: () => 'idle' as const,
    captureCheckpoint: (runId: string) =>
      Object.freeze({
        schemaVersion: PAUSE_PROTOCOL_SCHEMA_VERSION,
        runId,
        lifecycleState: 'running' as const,
        workPhase: 'idle' as const,
        capturedAt: now(),
      }),
  });
}

/**
 * Evaluates whether the reversible host switch can activate `'common-engine'` on
 * one immutable candidate while binding the frozen contextual-pause port (`6B.2-05`).
 */
export function evaluateReversibleHostSwitchQualification(input: {
  readonly candidateSha: string;
  readonly buildId: string;
  readonly desktopReport: JoyParityReport;
  readonly cliReport: JoyParityReport;
  readonly manifest: JoyParityManifest;
  readonly pausePort?: HostSwitchPausePort | undefined;
}): ReversibleHostSwitchQualification {
  const pausePort = input.pausePort ?? createDormantPauseProtocolPort();
  const blockingReasons: string[] = [];

  if (input.candidateSha.trim().length === 0 || input.buildId.trim().length === 0) {
    blockingReasons.push('Immutable candidateSha and buildId are required.');
  }
  const desktopOk =
    input.desktopReport.host === 'desktop' &&
    input.desktopReport.allDomainsCovered &&
    input.desktopReport.mismatchCount === 0 &&
    input.desktopReport.switchDecision === 'ready-for-qualified-switch';
  if (!desktopOk) {
    blockingReasons.push('Desktop 11-domain parity report is not clean.');
  }
  const cliOk =
    input.cliReport.host === 'cli' &&
    input.cliReport.allDomainsCovered &&
    input.cliReport.mismatchCount === 0 &&
    input.cliReport.switchDecision === 'ready-for-qualified-switch';
  if (!cliOk) {
    blockingReasons.push('CLI 11-domain parity report is not clean.');
  }
  const manifestCheck = validateHostSwitchEligibility(input.manifest);
  if (!manifestCheck.allowed) {
    blockingReasons.push(...manifestCheck.reasons);
  }
  if (pausePort.schemaVersion !== PAUSE_PROTOCOL_SCHEMA_VERSION) {
    blockingReasons.push('Pause protocol schema version mismatch.');
  }

  const switchApproved = blockingReasons.length === 0;
  return Object.freeze({
    candidateSha: input.candidateSha,
    buildId: input.buildId,
    activeWriter: switchApproved ? 'common-engine' : 'current-host',
    dualWriteForbidden: true as const,
    pausePort,
    desktopParityMatched: desktopOk,
    cliParityMatched: cliOk,
    switchApproved,
    blockingReasons: Object.freeze(blockingReasons),
  });
}

/**
 * Verifies deterministic rollback back to `'current-host'` preserving conversations,
 * durable receipts, pending approvals, and project readability (`6B.2-05`).
 */
export function executeReversibleHostRollback(input: {
  readonly reason: string;
  readonly preserved: HostRollbackPreservedState;
  readonly now?: () => string;
}): ReversibleHostRollbackResult {
  if (!input.preserved.projectReadable) {
    throw new Error('HOST_ROLLBACK_FAILED: project state must remain readable after rollback.');
  }
  return Object.freeze({
    activeWriter: 'current-host' as const,
    dualWriteForbidden: true as const,
    preserved: Object.freeze({
      conversationIds: Object.freeze([...input.preserved.conversationIds]),
      durableReceiptIds: Object.freeze([...input.preserved.durableReceiptIds]),
      pendingApprovalIds: Object.freeze([...input.preserved.pendingApprovalIds]),
      projectRevisionId: input.preserved.projectRevisionId,
      projectReadable: true,
    }),
    dataDropped: false as const,
    reason: input.reason,
    rolledBackAt: (input.now ?? (() => new Date().toISOString()))(),
  });
}

export interface LegacyExecutorRetirementGateInput {
  readonly switchQualification: ReversibleHostSwitchQualification;
  readonly liveSwitchEvidenceAccepted: boolean;
  readonly conformanceFixturesAccounted: readonly string[];
  readonly negativeMigrationChecksPassing: boolean;
  readonly recoveryPathsVerified: boolean;
  readonly activeExecutionLoopCount: number;
  readonly rollbackDataRetained: boolean;
}

export interface LegacyExecutorRetirementGateVerdict {
  readonly retirementAllowed: boolean;
  readonly dualLoopsPossible: boolean;
  readonly dataDroppedForRollback: boolean;
  readonly blockingReasons: readonly string[];
}

/**
 * Fail-closed gate governing retirement of the old bounded desktop executor (`6B.2-06`).
 * Withholds removal until `6B.2` switch evidence is accepted and proves zero dual loops
 * and zero dropped migration/rollback data.
 */
export function evaluateLegacyExecutorRetirementGate(
  input: LegacyExecutorRetirementGateInput,
): LegacyExecutorRetirementGateVerdict {
  const blockingReasons: string[] = [];
  if (!input.switchQualification.switchApproved) {
    blockingReasons.push('6B.2-05 switch qualification is not approved.');
  }
  if (!input.liveSwitchEvidenceAccepted) {
    blockingReasons.push('6B.2 live host-switch acceptance evidence is not yet accepted.');
  }
  if (input.activeExecutionLoopCount !== 1) {
    blockingReasons.push(
      `Expected strictly 1 active execution loop, observed ${input.activeExecutionLoopCount}.`,
    );
  }
  if (input.conformanceFixturesAccounted.length === 0) {
    blockingReasons.push('Required capability conformance fixtures must remain accounted for.');
  }
  if (!input.negativeMigrationChecksPassing) {
    blockingReasons.push('Negative migration checks are not passing.');
  }
  if (!input.recoveryPathsVerified) {
    blockingReasons.push('Recovery paths are not verified.');
  }
  if (!input.rollbackDataRetained) {
    blockingReasons.push('Rollback data must never be dropped to make rollback appear successful.');
  }

  return Object.freeze({
    retirementAllowed: blockingReasons.length === 0,
    dualLoopsPossible: input.activeExecutionLoopCount > 1,
    dataDroppedForRollback: !input.rollbackDataRetained,
    blockingReasons: Object.freeze(blockingReasons),
  });
}

export interface HostSwitchAcceptanceEvidenceInput {
  readonly candidateSha: string;
  readonly buildId: string;
  readonly nativeControlsVerified: boolean;
  readonly cliParityPassed: boolean;
  readonly desktopParityPassed: boolean;
  readonly stopArbitrationVerified: boolean;
  readonly branchingReceiptUndoVerified: boolean;
  readonly reloadPersistenceVerified: boolean;
  readonly pendingApprovalVerified: boolean;
  readonly hiddenExternalProviderActions: number;
  readonly duplicateWritesObserved: number;
  readonly evidenceRefs: readonly string[];
}

export interface HostSwitchAcceptanceEvidence {
  readonly candidateSha: string;
  readonly buildId: string;
  readonly status: 'accepted-ready' | 'open';
  readonly retainRollback: boolean;
  readonly sourcePresentAloneInsufficient: true;
  readonly hiddenExternalProviderActions: number;
  readonly duplicateWritesObserved: number;
  readonly failedChecks: readonly string[];
  readonly evidenceRefs: readonly string[];
}

/**
 * Builds reproducible candidate-bound host-switch, recovery, and receipt acceptance
 * evidence (`6B.2-07`). Fails closed to `status: 'open'` and `retainRollback: true`
 * whenever any native/CLI/Stop/Undo/reload/approval check is incomplete or any
 * hidden external provider action or duplicate write occurs.
 */
export function buildHostSwitchAcceptanceEvidence(
  input: HostSwitchAcceptanceEvidenceInput,
): HostSwitchAcceptanceEvidence {
  const failedChecks: string[] = [];
  if (input.candidateSha.trim().length === 0 || input.buildId.trim().length === 0) {
    failedChecks.push('missing-candidate-identity');
  }
  if (!input.nativeControlsVerified) failedChecks.push('native-controls-unverified');
  if (!input.cliParityPassed) failedChecks.push('cli-parity-failed');
  if (!input.desktopParityPassed) failedChecks.push('desktop-parity-failed');
  if (!input.stopArbitrationVerified) failedChecks.push('stop-arbitration-unverified');
  if (!input.branchingReceiptUndoVerified) failedChecks.push('branching-receipt-undo-unverified');
  if (!input.reloadPersistenceVerified) failedChecks.push('reload-persistence-unverified');
  if (!input.pendingApprovalVerified) failedChecks.push('pending-approval-unverified');
  if (input.hiddenExternalProviderActions !== 0) {
    failedChecks.push('hidden-external-provider-action-detected');
  }
  if (input.duplicateWritesObserved !== 0) {
    failedChecks.push('duplicate-write-detected');
  }
  if (input.evidenceRefs.length === 0) {
    failedChecks.push('missing-reproducible-evidence-refs');
  }

  const passed = failedChecks.length === 0;
  return Object.freeze({
    candidateSha: input.candidateSha,
    buildId: input.buildId,
    status: passed ? 'accepted-ready' : 'open',
    retainRollback: !passed,
    sourcePresentAloneInsufficient: true as const,
    hiddenExternalProviderActions: input.hiddenExternalProviderActions,
    duplicateWritesObserved: input.duplicateWritesObserved,
    failedChecks: Object.freeze(failedChecks),
    evidenceRefs: Object.freeze([...input.evidenceRefs]),
  });
}
