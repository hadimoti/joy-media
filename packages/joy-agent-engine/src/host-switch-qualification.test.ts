import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  CANONICAL_PARITY_TRACES,
  executeCommonEngineParityTrace,
  runParitySuite,
} from './parity.js';
import { parseJoyParityManifest } from './parity-manifest.js';
import {
  buildHostSwitchAcceptanceEvidence,
  createDormantPauseProtocolPort,
  evaluateLegacyExecutorRetirementGate,
  evaluateReversibleHostSwitchQualification,
  executeReversibleHostRollback,
} from './host-switch-qualification.js';

const MANIFEST_PATH = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
  'parity-manifest.v1.json',
);

describe('6B.2-05, 6B.2-06, 6B.2-07 reversible host switch, pause port, retirement gate & acceptance evidence', () => {
  it('binds frozen pause protocol without shipping a cosmetic Pause button, gates switch until manifest passes, and preserves all state on rollback (6B.2-05)', async () => {
    const desktopReport = await runParitySuite({
      host: 'desktop',
      traces: CANONICAL_PARITY_TRACES,
      runCurrentHost: (trace) => executeCommonEngineParityTrace(trace, 'desktop'),
      runCommonEngine: (trace) => executeCommonEngineParityTrace(trace, 'desktop'),
    });
    const cliReport = await runParitySuite({
      host: 'cli',
      traces: CANONICAL_PARITY_TRACES,
      runCurrentHost: (trace) => executeCommonEngineParityTrace(trace, 'cli'),
      runCommonEngine: (trace) => executeCommonEngineParityTrace(trace, 'cli'),
    });

    const rawManifest = JSON.parse(fs.readFileSync(MANIFEST_PATH, 'utf8')) as unknown;
    const currentManifest = parseJoyParityManifest(rawManifest);
    const pausePort = createDormantPauseProtocolPort({ now: () => '2026-12-17T10:30:00.000Z' });
    expect(pausePort.cosmeticPauseButtonShipped).toBe(false);
    expect(pausePort.captureCheckpoint('run-1').runId).toBe('run-1');

    // Blocked while live gates remain unaccepted in manifest.
    const blocked = evaluateReversibleHostSwitchQualification({
      candidateSha: '314879070ee1bd4f5e4de82f6cd9fe6509777553',
      buildId: 'df637f4d',
      desktopReport,
      cliReport,
      manifest: currentManifest,
      pausePort,
    });
    expect(blocked.switchApproved).toBe(false);
    expect(blocked.activeWriter).toBe('current-host');
    expect(blocked.dualWriteForbidden).toBe(true);

    // Approved once manifest live gates are accepted.
    const acceptedManifest = parseJoyParityManifest({
      ...currentManifest,
      observedHostParity: {
        ...currentManifest.observedHostParity,
        liveDesktopReplay: {
          executed: true,
          evidenceRefs: ['evidence/c116/desktop-parity.json'],
          note: 'Verified',
        },
        liveCliReplay: {
          executed: true,
          evidenceRefs: ['evidence/c116/cli-parity.json'],
          note: 'Verified',
        },
      },
      acceptedGates: {
        ...currentManifest.acceptedGates,
        liveDesktopGateAccepted: true,
        liveCliGateAccepted: true,
        hostSwitchApproved: true,
      },
      blockingLiveGatesFor6B2: [],
    });
    const approved = evaluateReversibleHostSwitchQualification({
      candidateSha: '314879070ee1bd4f5e4de82f6cd9fe6509777553',
      buildId: 'df637f4d',
      desktopReport,
      cliReport,
      manifest: acceptedManifest,
      pausePort,
    });
    expect(approved.switchApproved).toBe(true);
    expect(approved.activeWriter).toBe('common-engine');

    // Rollback preserves conversations, receipts, pending approvals, and project readability.
    const rolledBack = executeReversibleHostRollback({
      reason: 'drill-rollback',
      preserved: {
        conversationIds: ['conv-1', 'conv-2'],
        durableReceiptIds: ['rcpt-1'],
        pendingApprovalIds: ['appr-9'],
        projectRevisionId: 'rev-42',
        projectReadable: true,
      },
    });
    expect(rolledBack.activeWriter).toBe('current-host');
    expect(rolledBack.dataDropped).toBe(false);
    expect(rolledBack.preserved.conversationIds).toEqual(['conv-1', 'conv-2']);
    expect(rolledBack.preserved.durableReceiptIds).toEqual(['rcpt-1']);
    expect(rolledBack.preserved.pendingApprovalIds).toEqual(['appr-9']);

    // 6B.2-06: Legacy executor retirement stays blocked until live switch evidence is accepted!
    const withheld = evaluateLegacyExecutorRetirementGate({
      switchQualification: approved,
      liveSwitchEvidenceAccepted: false,
      conformanceFixturesAccounted: ['plan-only', 'stop', 'branch-undo'],
      negativeMigrationChecksPassing: true,
      recoveryPathsVerified: true,
      activeExecutionLoopCount: 1,
      rollbackDataRetained: true,
    });
    expect(withheld.retirementAllowed).toBe(false);
    expect(withheld.dualLoopsPossible).toBe(false);

    // 6B.2-06: Allowed strictly once live switch evidence is accepted & single loop holds.
    const allowed = evaluateLegacyExecutorRetirementGate({
      switchQualification: approved,
      liveSwitchEvidenceAccepted: true,
      conformanceFixturesAccounted: ['plan-only', 'stop', 'branch-undo'],
      negativeMigrationChecksPassing: true,
      recoveryPathsVerified: true,
      activeExecutionLoopCount: 1,
      rollbackDataRetained: true,
    });
    expect(allowed.retirementAllowed).toBe(true);
    expect(allowed.dataDroppedForRollback).toBe(false);
  });

  it('produces fail-closed candidate-bound acceptance evidence refusing hidden provider actions or duplicate writes (6B.2-07)', () => {
    const failed = buildHostSwitchAcceptanceEvidence({
      candidateSha: '314879070ee1bd4f5e4de82f6cd9fe6509777553',
      buildId: 'df637f4d',
      nativeControlsVerified: true,
      cliParityPassed: true,
      desktopParityPassed: true,
      stopArbitrationVerified: true,
      branchingReceiptUndoVerified: false,
      reloadPersistenceVerified: true,
      pendingApprovalVerified: true,
      hiddenExternalProviderActions: 1,
      duplicateWritesObserved: 0,
      evidenceRefs: ['evidence/c116/run3.json'],
    });
    expect(failed.status).toBe('open');
    expect(failed.retainRollback).toBe(true);
    expect(failed.failedChecks).toContain('branching-receipt-undo-unverified');
    expect(failed.failedChecks).toContain('hidden-external-provider-action-detected');

    const passed = buildHostSwitchAcceptanceEvidence({
      candidateSha: '314879070ee1bd4f5e4de82f6cd9fe6509777553',
      buildId: 'df637f4d',
      nativeControlsVerified: true,
      cliParityPassed: true,
      desktopParityPassed: true,
      stopArbitrationVerified: true,
      branchingReceiptUndoVerified: true,
      reloadPersistenceVerified: true,
      pendingApprovalVerified: true,
      hiddenExternalProviderActions: 0,
      duplicateWritesObserved: 0,
      evidenceRefs: ['evidence/c116/live-joycode-report.json', 'evidence/c116/cli-parity.json'],
    });
    expect(passed.status).toBe('accepted-ready');
    expect(passed.retainRollback).toBe(false);
    expect(passed.sourcePresentAloneInsufficient).toBe(true);
  });
});
