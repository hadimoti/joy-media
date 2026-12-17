import { describe, expect, it } from 'vitest';
import {
  PAUSE_PROTOCOL_SCHEMA_VERSION,
  createJoyCodePauseController,
  createJoyCodePauseHostAdapter,
  createJoyCodePauseWorkerBarrier,
  type JoyCodePauseLookupScope,
} from '@joy-media/joy-agent-engine';
import {
  captureImmutablePauseClickSnapshot,
  clearPausedInterventionEvidence,
  executeIdempotentSendAndResume,
  loadPausedInterventionEvidence,
  savePausedInterventionEvidence,
} from './pause-context-store.js';

function memoryStorage() {
  const map = new Map<string, string>();
  return {
    getItem: (key: string) => map.get(key) ?? null,
    setItem: (key: string, value: string) => {
      map.set(key, value);
    },
    removeItem: (key: string) => {
      map.delete(key);
    },
  };
}

describe('CI-2-01..04: Immutable click snapshot, persisted evidence, idempotent Send-and-Resume & revalidation', () => {
  it('captures exact integer playhead/FPS/nested occurrence and keeps unavailable time explicitly unavailable (never 0)', () => {
    const exact = captureImmutablePauseClickSnapshot({
      snapshotId: 'snap-exact',
      capturedAtMs: 5000,
      savedProjectRevision: 'rev-10',
      draftRevision: 'draft-10',
      compositionId: 'comp-1',
      playheadSample: {
        available: true,
        playheadUs: 1_500_000,
        fpsNumerator: 30,
        fpsDenominator: 1,
        timecodeConvention: 'smpte-ndf',
        transportState: 'playing',
      },
      sourceTimeSample: {
        available: true,
        sourceTimeUs: 750_000,
        mappingConfidence: 'verified-retimed',
        mediaAssetId: 'asset-video-1',
      },
      userSelection: {
        selectedTargets: [
          {
            objectId: 'clip-nested',
            kind: 'clip',
            occurrencePath: ['comp-1', 'subcomp-a', 'clip-nested'],
            trackId: 'track-v1',
          },
        ],
        primaryTarget: {
          objectId: 'clip-nested',
          kind: 'clip',
          occurrencePath: ['comp-1', 'subcomp-a', 'clip-nested'],
        },
        activeSurface: 'timeline',
      },
      interruptedWork: {
        publicTaskSummary: 'Inspect C:\\Users\\secret\\file.mp4 with Bearer secret1234567890',
        operationOrToolName: 'read_timeline',
        agentTargetIds: ['clip-other'],
        workPhase: 'reading',
        activeCallIds: ['call-1'],
        lastCompletedEventSeq: 3,
        knownReceiptIds: [],
      },
    });

    expect(exact.playhead).toMatchObject({
      status: 'available',
      playheadUs: 1_500_000,
      frameIndex: 45,
      canonicalFrameStartUs: 1_500_000,
      displayTimecode: '00:00:01:15',
      transportState: 'playing',
    });
    expect(exact.sourceTime).toMatchObject({
      status: 'available',
      sourceTimeUs: 750_000,
      mappingConfidence: 'verified-retimed',
    });
    expect(exact.interruptedWork.publicTaskSummary).not.toContain('secret1234567890');
    expect(exact.interruptedWork.publicTaskSummary).not.toContain('C:\\Users');
    // User selection and agent target remain distinct.
    expect(exact.userSelection.primaryTarget?.objectId).toBe('clip-nested');
    expect(exact.interruptedWork.agentTargetIds).toEqual(['clip-other']);

    const unavail = captureImmutablePauseClickSnapshot({
      snapshotId: 'snap-unavail',
      capturedAtMs: 5001,
      savedProjectRevision: 'rev-10',
      draftRevision: 'draft-10',
      playheadSample: { available: false, reason: 'no-active-sequence' },
      sourceTimeSample: {
        available: true,
        sourceTimeUs: 100,
        mappingConfidence: 'verified-exact',
        mediaAssetId: 'a1',
      },
      userSelection: { selectedTargets: [], activeSurface: 'composer' },
      interruptedWork: {
        publicTaskSummary: 'Planning edit',
        agentTargetIds: [],
        workPhase: 'planning',
        activeCallIds: [],
        lastCompletedEventSeq: 0,
        knownReceiptIds: [],
      },
    });
    expect(unavail.playhead.status).toBe('unavailable');
    expect(unavail.sourceTime).toEqual({ status: 'unavailable', reason: 'playhead-unavailable' });
  });

  it('persists paused drafts & interrupted evidence per project/session without live lease or cross-project leakage (CI-2-02)', () => {
    const storage = memoryStorage();
    const scopeA: JoyCodePauseLookupScope = {
      schemaVersion: PAUSE_PROTOCOL_SCHEMA_VERSION,
      projectId: 'proj-A',
      projectGeneration: 2,
      sessionId: 'sess-1',
      sessionGeneration: 1,
      runId: 'run-1',
    };
    const snapshot = captureImmutablePauseClickSnapshot({
      snapshotId: 'snap-a',
      capturedAtMs: 6000,
      savedProjectRevision: 'rev-a',
      draftRevision: 'draft-a',
      playheadSample: { available: false, reason: 'headless-context' },
      userSelection: { selectedTargets: [], activeSurface: 'timeline' },
      interruptedWork: {
        publicTaskSummary: 'Trimming',
        agentTargetIds: ['clip-1'],
        workPhase: 'applying',
        activeCallIds: [],
        lastCompletedEventSeq: 1,
        knownReceiptIds: [],
      },
    });

    const saved = savePausedInterventionEvidence(storage, {
      schemaVersion: PAUSE_PROTOCOL_SCHEMA_VERSION,
      interventionId: 'int-1',
      projectId: scopeA.projectId,
      projectGeneration: scopeA.projectGeneration,
      sessionId: scopeA.sessionId,
      sessionGeneration: scopeA.sessionGeneration,
      runId: scopeA.runId,
      draftText: 'Keep the intro music intact',
      composerDismissed: true,
      clickSnapshot: snapshot,
      updatedAtMs: 6050,
    });
    expect(saved.saved).toBe(true);

    const restored = loadPausedInterventionEvidence(storage, scopeA);
    expect(restored.found).toBe(true);
    if (restored.found) {
      expect(restored.record.draftText).toBe('Keep the intro music intact');
      expect(restored.record.restoredLiveLease).toBe(false);
      expect(restored.record.autoExecuteTranscript).toBe(false);
    }

    // Stale generation or different project cannot read proj-A's draft!
    expect(
      loadPausedInterventionEvidence(storage, { ...scopeA, projectGeneration: 3 }).found,
    ).toBe(false);
    expect(loadPausedInterventionEvidence(storage, { ...scopeA, projectId: 'proj-B' }).found).toBe(
      false,
    );

    clearPausedInterventionEvidence(storage, scopeA);
    expect(loadPausedInterventionEvidence(storage, scopeA).found).toBe(false);
  });

  it('handles empty Resume, single-append steering, lost-ack reconciliation, and revision/lock revalidation (CI-2-03, CI-2-04)', async () => {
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
          remainingToolSteps: 5,
          remainingToolCalls: 10,
          remainingOutputBytes: 16_384,
          remainingRepairAttempts: 2,
          remainingActiveWallTimeMs: 40_000,
        },
        workPhase: 'awaitingApproval',
      },
      worker,
    );

    const clickSnapshot = captureImmutablePauseClickSnapshot({
      snapshotId: 'snap-1',
      capturedAtMs: 1500,
      savedProjectRevision: 'rev-1',
      draftRevision: 'draft-1',
      playheadSample: {
        available: true,
        playheadUs: 1_000_000,
        fpsNumerator: 30,
        fpsDenominator: 1,
        transportState: 'paused',
      },
      userSelection: { selectedTargets: [], activeSurface: 'timeline' },
      interruptedWork: {
        publicTaskSummary: 'Prepared clip trim',
        agentTargetIds: ['clip-1'],
        workPhase: 'awaitingApproval',
        activeCallIds: [],
        preparedProposal: {
          proposalId: 'prop-1',
          proposalHash: 'hash-1',
          baseRevision: 'rev-1',
          approvalId: 'appr-1',
          approvalPending: true,
        },
        lastCompletedEventSeq: 2,
        knownReceiptIds: [],
      },
    });

    const controller = createJoyCodePauseController({
      host,
      scope,
      captureClickSnapshot: () => clickSnapshot,
      readAuthoritySnapshot: () => ({
        schemaVersion: PAUSE_PROTOCOL_SCHEMA_VERSION,
        projectId: 'proj-1',
        projectGeneration: 1,
        sessionId: 'sess-1',
        sessionGeneration: 1,
        currentSavedProjectRevision: 'rev-1',
        currentDraftRevision: 'draft-1',
        nowMs: 2500,
        targetStatuses: [{ targetId: 'clip-1', exists: true, locked: false }],
        hasWritePermission: true,
        hasValidCredentials: true,
        providerContinuationValid: true,
      }),
      now: () => 2000,
    });

    await controller.requestPause('pause-1');
    const preAck = host.getRunStateSync(scope)!;
    const pauseAcked = await host.acknowledgePause({
      ...attempt1,
      eventSequence: preAck.identity.eventSequence + 1,
      pauseRequestId: 'pause-1',
      checkpointId: 'ckpt-1',
      checkpointRevision: 1,
      settledAtMs: 2050,
      settledSavedProjectRevision: 'rev-1',
      settledDraftRevision: 'draft-1',
      reusableReads: [],
      remainingBudgets: {
        ...preAck.remainingBudgets,
        remainingActiveWallTimeMs: Math.max(
          0,
          preAck.remainingBudgets.remainingActiveWallTimeMs -
            Math.max(0, 2050 - preAck.lastActiveClockTickMs),
        ),
      },
      wallClockExpirations: preAck.wallClockExpirations,
      continuationCapability: 'private-provider-continuation',
      pendingApproval: {
        approvalId: 'appr-1',
        proposalId: 'prop-1',
        proposalHash: 'hash-1',
        baseRevision: 'rev-1',
      },
    });
    expect(pauseAcked.status).toBe('applied');

    const appended: string[] = [];
    const seenIds = new Set<string>();
    const appendOnce = (id: string, text: string) => {
      if (seenIds.has(id)) return false;
      seenIds.add(id);
      appended.push(text);
      return true;
    };

    // 1. Locked target rejects resume AND preserves draft text!
    const lockedRes = await executeIdempotentSendAndResume({
      host,
      controller,
      scope,
      resumeRequestId: 'resume-locked',
      draftText: 'Make it warmer instead',
      authority: {
        schemaVersion: PAUSE_PROTOCOL_SCHEMA_VERSION,
        projectId: 'proj-1',
        projectGeneration: 1,
        sessionId: 'sess-1',
        sessionGeneration: 1,
        currentSavedProjectRevision: 'rev-1',
        currentDraftRevision: 'draft-1',
        nowMs: 2200,
        targetStatuses: [{ targetId: 'clip-1', exists: true, locked: true }],
        hasWritePermission: true,
        hasValidCredentials: true,
        providerContinuationValid: true,
      },
      appendUserMessageOnce: appendOnce,
      nextAttemptId: 'att-2',
      now: () => 2200,
    });
    expect(lockedRes.status).toBe('rejected');
    expect(lockedRes.draftPreserved).toBe('Make it warmer instead');
    expect(appended).toEqual([]);

    // 2. Lost ack stays resuming_unknown and preserves text until reconciled!
    const lostAck = await executeIdempotentSendAndResume({
      host,
      controller,
      scope,
      resumeRequestId: 'resume-lost',
      draftText: 'Keep audio untouched',
      steeringChangesIntent: true,
      authority: {
        schemaVersion: PAUSE_PROTOCOL_SCHEMA_VERSION,
        projectId: 'proj-1',
        projectGeneration: 1,
        sessionId: 'sess-1',
        sessionGeneration: 1,
        currentSavedProjectRevision: 'rev-2',
        currentDraftRevision: 'draft-2',
        nowMs: 2300,
        targetStatuses: [{ targetId: 'clip-1', exists: true, locked: false }],
        hasWritePermission: true,
        hasValidCredentials: true,
        providerContinuationValid: false,
      },
      appendUserMessageOnce: appendOnce,
      simulateLostAck: true,
      nextAttemptId: 'att-2',
      now: () => 2300,
    });
    expect(lostAck.status).toBe('resuming_unknown');
    expect(lostAck.state.status).toBe('resuming_unknown');
    expect(lostAck.draftPreserved).toBe('Keep audio untouched');
    expect(lostAck.beginResult?.validation.preparedProposalInvalidated).toBe(true);
    expect(lostAck.beginResult?.validation.continuationMode).toBe('public-state-recovery');

    // Reconcile back to paused, then perform real Send-and-Resume once.
    const reconciled = await controller.reconcileLostResume('resume-lost');
    expect(reconciled.state.status).toBe('paused');

    const ok = await executeIdempotentSendAndResume({
      host,
      controller,
      scope,
      resumeRequestId: 'resume-ok',
      draftText: 'Keep audio untouched',
      steeringChangesIntent: true,
      authority: {
        schemaVersion: PAUSE_PROTOCOL_SCHEMA_VERSION,
        projectId: 'proj-1',
        projectGeneration: 1,
        sessionId: 'sess-1',
        sessionGeneration: 1,
        currentSavedProjectRevision: 'rev-2',
        currentDraftRevision: 'draft-2',
        nowMs: 2400,
        targetStatuses: [{ targetId: 'clip-1', exists: true, locked: false }],
        hasWritePermission: true,
        hasValidCredentials: true,
        providerContinuationValid: true,
      },
      appendUserMessageOnce: appendOnce,
      nextAttemptId: 'att-2',
      now: () => 2400,
    });
    expect(ok.status).toBe('resumed');
    expect(ok.appendedUserMessage).toBe('Keep audio untouched');
    expect(ok.state.status).toBe('running');
    expect(ok.state.identity.attemptEpoch).toBe(2);
    expect(ok.preservedOriginalClickSnapshot?.savedProjectRevision).toBe('rev-1');
    expect(appended).toEqual(['Keep audio untouched']);
  });
});
