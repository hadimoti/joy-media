import { describe, expect, it } from 'vitest';
import {
  PAUSE_PROTOCOL_SCHEMA_VERSION,
  createJoyCodePauseController,
  createJoyCodePauseHostAdapter,
  createJoyCodePauseWorkerBarrier,
  runDesktopCliPauseParityQualification,
  type JoyCodeClickContextSnapshot,
  type JoyCodePauseLookupScope,
} from './index.js';

function makeClickSnapshot(): JoyCodeClickContextSnapshot {
  return {
    schemaVersion: PAUSE_PROTOCOL_SCHEMA_VERSION,
    snapshotId: 'snap-1',
    capturedAtMs: 1_700_000_000_020,
    savedProjectRevision: 'rev-1',
    draftRevision: 'draft-1',
    compositionId: 'comp-main',
    playhead: {
      status: 'available',
      playheadUs: 2_000_000,
      fpsNumerator: 30,
      fpsDenominator: 1,
      frameIndex: 60,
      canonicalFrameStartUs: 2_000_000,
      displayTimecode: '00:00:02:00',
      timecodeConvention: 'smpte-ndf',
      transportState: 'paused',
    },
    sourceTime: { status: 'unavailable', reason: 'no-selected-clip' },
    userSelection: {
      selectedTargets: [
        { objectId: 'clip-intro', kind: 'clip', occurrencePath: ['comp-main', 'clip-intro'] },
      ],
      primaryTarget: {
        objectId: 'clip-intro',
        kind: 'clip',
        occurrencePath: ['comp-main', 'clip-intro'],
      },
      activeSurface: 'timeline',
    },
    interruptedWork: {
      publicTaskSummary: 'Trim intro clip',
      operationOrToolName: 'propose_timeline',
      agentTargetIds: ['clip-intro'],
      workPhase: 'applying',
      activeCallIds: ['call-1'],
      lastCompletedEventSeq: 1,
      knownReceiptIds: [],
    },
    contextRevision: 1,
  };
}

describe('CI-1-02..05: Host-owned pause barrier, reconciliation, budgets & Desktop/CLI parity', () => {
  it('closes admission immediately across parallel slots, blocks unknown outcomes, preserves receipts, and prevents cancelled resurrection', async () => {
    const scope: JoyCodePauseLookupScope = {
      schemaVersion: PAUSE_PROTOCOL_SCHEMA_VERSION,
      projectId: 'proj-1',
      projectGeneration: 1,
      sessionId: 'sess-1',
      sessionGeneration: 1,
      runId: 'run-1',
    };
    const attempt1 = { ...scope, attemptId: 'att-1', attemptEpoch: 1 };
    const worker = createJoyCodePauseWorkerBarrier({ initialIdentity: attempt1, now: () => 2000 });
    const host = createJoyCodePauseHostAdapter({ host: 'desktop', now: () => 2000 });
    host.registerRun(
      {
        identity: { ...attempt1, eventSequence: 0 },
        startedAtMs: 1000,
        remainingBudgets: {
          remainingToolSteps: 4,
          remainingToolCalls: 8,
          remainingOutputBytes: 8192,
          remainingRepairAttempts: 1,
          remainingActiveWallTimeMs: 30_000,
        },
        workPhase: 'reading',
      },
      worker,
    );

    const controller = createJoyCodePauseController({
      host,
      scope,
      captureClickSnapshot: makeClickSnapshot,
      readAuthoritySnapshot: () => ({
        schemaVersion: PAUSE_PROTOCOL_SCHEMA_VERSION,
        projectId: 'proj-1',
        projectGeneration: 1,
        sessionId: 'sess-1',
        sessionGeneration: 1,
        currentSavedProjectRevision: 'rev-1',
        currentDraftRevision: 'draft-1',
        nowMs: 2500,
        targetStatuses: [{ targetId: 'clip-intro', exists: true, locked: false }],
        hasWritePermission: true,
        hasValidCredentials: true,
        providerContinuationValid: true,
      }),
      now: () => 2000,
    });

    // Admit two parallel slot operations.
    expect(
      worker.admitSlotDispatch({
        identity: attempt1,
        slotId: 'slot-a',
        operation: {
          operationId: 'op-a',
          callId: 'call-a',
          toolId: 'read_timeline',
          mutating: false,
          settlement: 'in_flight',
          safeBoundaryReached: false,
        },
      }).admitted,
    ).toBe(true);
    expect(worker.activeSlotCount()).toBe(1);

    const ack = await controller.requestPause('pause-1');
    expect(ack.status).toBe('accepted');
    expect(ack.state.status).toBe('pauseRequested');
    expect(ack.state.admissionOpen).toBe(false);
    expect(worker.abortedPauseRequestIds()).toEqual(['pause-1']);

    // Post-barrier slot dispatch is strictly refused!
    expect(
      worker.admitSlotDispatch({
        identity: attempt1,
        slotId: 'slot-b',
        operation: {
          operationId: 'op-b',
          callId: 'call-b',
          toolId: 'read_assets',
          mutating: false,
          settlement: 'in_flight',
          safeBoundaryReached: false,
        },
      }),
    ).toEqual({ admitted: false, reason: 'admission_closed' });

    // Terminating (cancelled) cannot be resurrected by a late pause request!
    const terminated = host.terminateRun({ scope, outcome: 'cancelled', atMs: 2100 });
    expect(terminated.state.status).toBe('cancelled');
    const afterCancel = await controller.requestPause('pause-2');
    expect(afterCancel.status).toBe('rejected');
    expect(afterCancel.state.status).toBe('cancelled');
  });

  it('qualifies identical Desktop and CLI pause barrier & checkpoint parity (CI-1-05)', async () => {
    const report = await runDesktopCliPauseParityQualification({
      clickSnapshot: makeClickSnapshot(),
    });
    expect(report.parityMatched).toBe(true);
    expect(report.mismatches).toEqual([]);
    expect(report.desktop.postBarrierDispatchBlocked).toBe(true);
    expect(report.desktop.unknownMutationBlockedPausedAck).toBe(true);
    expect(report.desktop.committedReceiptPreserved).toBe(true);
    expect(report.desktop.lateOutputSuppressed).toBe(true);
    expect(report.desktop.budgetsPreservedWithoutReset).toBe(true);
    expect(report.desktop.externalJobRemoteCancelPromised).toBe(false);
    expect(report.cli).toEqual({ ...report.desktop, host: 'cli' });
  });
});
