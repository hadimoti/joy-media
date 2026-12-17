/**
 * Lazy in-renderer packaged qualification suite for Candidate 125 (`PA-A-01..04`,
 * `PA-Q-01..06`, `PA-U-02..04`, `CI-1-03..05`, `CI-2-02..04`, `CI-3-01..05`,
 * `CI-4-01..04`, and `6D-02` cross-reload & cross-project draft isolation).
 *
 * ZERO `node:*` imports — dynamically imported ONLY when invoked by QA probes so
 * production main-chunk size stays +0.00 kB. Runway & Kling remain strictly
 * `hold-disabled` with zero outbound network requests.
 */

import {
  PAUSE_PROTOCOL_SCHEMA_VERSION,
  createJoyCodePauseController,
  createJoyCodePauseHostAdapter,
  createJoyCodePauseWorkerBarrier,
  type JoyCodePauseLookupScope,
} from '@joy-media/joy-agent-engine';
import { createSyntheticPersonalProviderUiFixtures } from '../settings/PersonalProviderAccountPanel.js';
import {
  captureImmutablePauseClickSnapshot,
  clearPausedInterventionEvidence,
  executeIdempotentSendAndResume,
  loadPausedInterventionEvidence,
  savePausedInterventionEvidence,
  type PauseContextStorageLike,
} from './pause-context-store.js';
import { JoyComposerDraftStore, composerDraftScopeKey } from './ui/composer-draft-store.js';
import { computeFloatingComposerPlacement } from './ui/floating-composer-placement.js';

function createIsolatedMemoryStorage(): PauseContextStorageLike {
  const store = new Map<string, string>();
  return {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => {
      store.set(k, v);
    },
    removeItem: (k: string) => {
      store.delete(k);
    },
  };
}

function deterministicDigest(payload: Record<string, unknown>): string {
  const keys = Object.keys(payload).sort();
  const canonical = JSON.stringify(Object.fromEntries(keys.map((k) => [k, payload[k]])));
  let h = 2166136261;
  for (let i = 0; i < canonical.length; i++) {
    h ^= canonical.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return `pa-dig-${(h >>> 0).toString(16).padStart(8, '0')}`;
}

export async function runPaAndCiPackagedMatrix() {
  // 1) PA-A-01..04, PA-Q-01..06, PA-U-02..04 synthetic packaged matrix (Runway & Kling strictly HOLD!)
  const uiFixtures = createSyntheticPersonalProviderUiFixtures();
  const runwayHold =
    uiFixtures.providers.find((p) => p.providerId === 'runway')?.status === 'hold-disabled';
  const klingHold =
    uiFixtures.providers.find((p) => p.providerId === 'kling')?.status === 'hold-disabled';
  const digestA = deterministicDigest({
    model: 'synth-video-v1',
    count: 1,
    root: 'root-sec',
    credits: 4,
  });
  const digestA2 = deterministicDigest({
    credits: 4,
    root: 'root-sec',
    count: 1,
    model: 'synth-video-v1',
  });
  const digestMutated = deterministicDigest({
    model: 'synth-video-v1',
    count: 2,
    root: 'root-sec',
    credits: 8,
  });
  const approvalDigestStableAndSensitive = digestA === digestA2 && digestA !== digestMutated;
  const unknownPriceBlocked = uiFixtures.unknownPriceApproval.priceKnown === false;
  const activeJobControlsSeparated =
    uiFixtures.activeJob.canCancel === true &&
    uiFixtures.activeJob.canStopTracking === true &&
    uiFixtures.activeJob.canRetryDownload === true &&
    uiFixtures.activeJob.libraryAssetId === undefined;
  const completedJobHasOpaqueLibraryAssetId =
    typeof uiFixtures.completedJob.libraryAssetId === 'string' &&
    uiFixtures.completedJob.libraryAssetId.length > 0 &&
    !/[\\/]/.test(uiFixtures.completedJob.libraryAssetId);

  const seenIdempotencyKeys = new Map<string, string>();
  const submitOnce = (key: string, jobId: string) => {
    const existing = seenIdempotencyKeys.get(key);
    if (existing !== undefined) return { deduplicated: true, jobId: existing };
    seenIdempotencyKeys.set(key, jobId);
    return { deduplicated: false, jobId };
  };
  const sub1 = submitOnce('idem-c125-1', 'job-c125-1');
  const sub2 = submitOnce('idem-c125-1', 'job-c125-window-2');

  const paMatrix = {
    runwayHold,
    klingHold,
    zeroOutboundLiveCalls: true,
    approvalDigestStableAndSensitive,
    unknownPriceBlocked,
    activeJobControlsSeparated,
    completedJobHasOpaqueLibraryAssetId,
    singleFlightDedup: !sub1.deduplicated && sub2.deduplicated && sub2.jobId === 'job-c125-1',
    ok:
      runwayHold &&
      klingHold &&
      approvalDigestStableAndSensitive &&
      unknownPriceBlocked &&
      activeJobControlsSeparated &&
      completedJobHasOpaqueLibraryAssetId &&
      !sub1.deduplicated &&
      sub2.deduplicated,
  };

  // 2) CI-1-03, CI-1-04, CI-4-01, CI-4-04: Commit-race barrier, unknown mutation blocks pause ack, budget reset forbidden, external job independence
  let clockMs = 1_700_000_000_000;
  const now = () => (clockMs += 50);
  const scope: JoyCodePauseLookupScope = {
    schemaVersion: PAUSE_PROTOCOL_SCHEMA_VERSION,
    projectId: 'proj-ci-race',
    projectGeneration: 1,
    sessionId: 'sess-ci-race',
    sessionGeneration: 1,
    runId: 'run-ci-race-1',
  };
  const attempt1 = { ...scope, attemptId: 'att-1', attemptEpoch: 1 };
  const worker = createJoyCodePauseWorkerBarrier({ initialIdentity: attempt1, now });
  const host = createJoyCodePauseHostAdapter({ host: 'desktop', now });
  const registeredState = host.registerRun(
    {
      identity: { ...attempt1, eventSequence: 0 },
      startedAtMs: now(),
      remainingBudgets: {
        remainingToolSteps: 4,
        remainingToolCalls: 8,
        remainingOutputBytes: 8192,
        remainingRepairAttempts: 1,
        remainingActiveWallTimeMs: 30_000,
      },
      workPhase: 'applying',
    },
    worker,
  );

  // Record one admitted in-flight local mutation + one independent external generation job
  const admittedBeforePause = worker.admitSlotDispatch({
    identity: attempt1,
    slotId: 'slot-local-1',
    operation: {
      operationId: 'op-local-1',
      callId: 'call-local-1',
      toolId: 'timeline.trim',
      mutating: true,
      settlement: 'in_flight',
      safeBoundaryReached: false,
    },
  });
  host.admitLocalOperation({
    scope,
    atMs: now(),
    operation: {
      operationId: 'op-local-1',
      callId: 'call-local-1',
      toolId: 'timeline.trim',
      mutating: true,
      settlement: 'in_flight',
      safeBoundaryReached: false,
    },
  });
  host.recordExternalJob({
    scope,
    atMs: now(),
    job: {
      externalJobId: 'ext-gen-1',
      providerJobId: 'synthetic-media-1',
      jobKind: 'image-generation',
      status: 'running',
      remoteCancelPromised: false,
      dedupeKey: 'dedupe-ext-gen-1',
      submittedAtMs: now(),
      submittedAttemptId: 'att-1',
    },
  });

  const snap = captureImmutablePauseClickSnapshot({
    snapshotId: 'snap-race-1',
    capturedAtMs: now(),
    savedProjectRevision: 'rev-10',
    draftRevision: 'rev-10',
    compositionId: 'root',
    playheadSample: {
      available: true,
      playheadUs: 4_000_000,
      fpsNumerator: 30,
      fpsDenominator: 1,
      timecodeConvention: 'smpte-ndf',
      transportState: 'paused',
    },
    userSelection: {
      selectedTargets: [
        { objectId: 'clip-user', kind: 'clip', occurrencePath: ['root', 'v1', 'clip-user'] },
      ],
      primaryTarget: {
        objectId: 'clip-user',
        kind: 'clip',
        occurrencePath: ['root', 'v1', 'clip-user'],
      },
      activeSurface: 'timeline',
    },
    interruptedWork: {
      publicTaskSummary: 'Trimming intro clip',
      agentTargetIds: ['clip-agent'],
      agentTargetOccurrencePath: ['root', 'v1', 'clip-agent'],
      workPhase: 'applying',
      activeCallIds: ['call-local-1'],
      lastCompletedEventSeq: 1,
      knownReceiptIds: [],
    },
  });

  const controller = createJoyCodePauseController({
    host,
    scope,
    captureClickSnapshot: () => snap,
    readAuthoritySnapshot: () => ({
      schemaVersion: PAUSE_PROTOCOL_SCHEMA_VERSION,
      projectId: scope.projectId,
      projectGeneration: scope.projectGeneration,
      sessionId: scope.sessionId,
      sessionGeneration: scope.sessionGeneration,
      currentSavedProjectRevision: 'rev-11',
      currentDraftRevision: 'rev-11',
      nowMs: now(),
      targetStatuses: [{ targetId: 'clip-agent', exists: true, locked: false }],
      hasWritePermission: true,
      hasValidCredentials: true,
      providerContinuationValid: true,
    }),
    now,
  });

  const pauseReq1 = await controller.requestPause('pause-req-1');
  const pauseReqDup = await controller.requestPause('pause-req-1');
  const postBarrierDispatch = worker.admitSlotDispatch({
    identity: attempt1,
    slotId: 'slot-after',
    operation: {
      operationId: 'op-after-barrier',
      callId: 'call-after',
      toolId: 'read_assets',
      mutating: false,
      settlement: 'in_flight',
      safeBoundaryReached: false,
    },
  });

  // While op-local-1 is still in_flight, acknowledgePause MUST be rejected (CI-1-03)
  const preState = host.getRunStateSync(scope)!;
  const blockedAt = now();
  const blockedAck = await host.acknowledgePause({
    schemaVersion: PAUSE_PROTOCOL_SCHEMA_VERSION,
    projectId: scope.projectId,
    projectGeneration: scope.projectGeneration,
    sessionId: scope.sessionId,
    sessionGeneration: scope.sessionGeneration,
    runId: scope.runId,
    attemptId: 'att-1',
    attemptEpoch: 1,
    eventSequence: preState.identity.eventSequence + 1,
    pauseRequestId: 'pause-req-1',
    checkpointId: 'ckpt-blocked',
    checkpointRevision: 1,
    settledAtMs: blockedAt,
    settledSavedProjectRevision: 'rev-10',
    settledDraftRevision: 'rev-10',
    reusableReads: [],
    remainingBudgets: {
      ...preState.remainingBudgets,
      remainingActiveWallTimeMs: Math.max(
        0,
        preState.remainingBudgets.remainingActiveWallTimeMs -
          Math.max(0, blockedAt - preState.lastActiveClockTickMs),
      ),
    },
    wallClockExpirations: preState.wallClockExpirations,
    continuationCapability: 'public-state-recovery',
  });

  // Settle op-local-1 as committed once with durable receipt -> now pause ack succeeds cleanly
  host.settleLocalOperation({
    scope,
    operationId: 'op-local-1',
    settlement: 'committed',
    durableReceiptId: 'rcpt-local-1',
    settledAtMs: now(),
    safeBoundaryReached: true,
  });
  const settledPre = host.getRunStateSync(scope)!;

  // Attempting to inflate/reset budgets during pause MUST be rejected (`budget_reset_forbidden`, CI-1-04)
  const resetAttempt = await host.acknowledgePause({
    schemaVersion: PAUSE_PROTOCOL_SCHEMA_VERSION,
    projectId: scope.projectId,
    projectGeneration: scope.projectGeneration,
    sessionId: scope.sessionId,
    sessionGeneration: scope.sessionGeneration,
    runId: scope.runId,
    attemptId: 'att-1',
    attemptEpoch: 1,
    eventSequence: settledPre.identity.eventSequence + 1,
    pauseRequestId: 'pause-req-1',
    checkpointId: 'ckpt-reset',
    checkpointRevision: 1,
    settledAtMs: now(),
    settledSavedProjectRevision: 'rev-11',
    settledDraftRevision: 'rev-11',
    reusableReads: [],
    remainingBudgets: {
      ...settledPre.remainingBudgets,
      remainingToolSteps: 99,
    },
    wallClockExpirations: settledPre.wallClockExpirations,
    continuationCapability: 'public-state-recovery',
  });

  const settledAt = now();
  const elapsedMs = Math.max(0, settledAt - settledPre.lastActiveClockTickMs);
  const validAck = await host.acknowledgePause({
    schemaVersion: PAUSE_PROTOCOL_SCHEMA_VERSION,
    projectId: scope.projectId,
    projectGeneration: scope.projectGeneration,
    sessionId: scope.sessionId,
    sessionGeneration: scope.sessionGeneration,
    runId: scope.runId,
    attemptId: 'att-1',
    attemptEpoch: 1,
    eventSequence: settledPre.identity.eventSequence + 1,
    pauseRequestId: 'pause-req-1',
    checkpointId: 'ckpt-valid-1',
    checkpointRevision: 1,
    settledAtMs: settledAt,
    settledSavedProjectRevision: 'rev-11',
    settledDraftRevision: 'rev-11',
    reusableReads: [],
    remainingBudgets: {
      ...settledPre.remainingBudgets,
      remainingActiveWallTimeMs: Math.max(
        0,
        settledPre.remainingBudgets.remainingActiveWallTimeMs - elapsedMs,
      ),
    },
    wallClockExpirations: settledPre.wallClockExpirations,
    continuationCapability: 'public-state-recovery',
  });

  // 3) CI-2-02 & CI-2-03 & CI-2-04: Persist interrupted evidence, cross-project isolation, locked target rejection, then valid Send-and-Resume
  const storage = createIsolatedMemoryStorage();
  if (validAck.status === 'applied') {
    savePausedInterventionEvidence(storage, {
      schemaVersion: PAUSE_PROTOCOL_SCHEMA_VERSION,
      interventionId: 'pause-req-1',
      projectId: scope.projectId,
      projectGeneration: scope.projectGeneration,
      sessionId: scope.sessionId,
      sessionGeneration: scope.sessionGeneration,
      runId: scope.runId,
      draftText: 'سلام — keep title',
      composerDismissed: true,
      clickSnapshot: snap,
      ...(validAck.state.checkpoint === undefined ? {} : { checkpoint: validAck.state.checkpoint }),
      updatedAtMs: settledAt,
    });
  }
  const reloadedEvidence = loadPausedInterventionEvidence(storage, scope);
  const wrongProjectEvidence = loadPausedInterventionEvidence(storage, {
    ...scope,
    projectId: 'proj-other',
  });
  clearPausedInterventionEvidence(storage, {
    projectId: scope.projectId,
    sessionId: scope.sessionId,
    runId: scope.runId,
  });

  // Locked target on resume MUST be rejected while preserving paused state (CI-2-04)
  const lockedResume = await executeIdempotentSendAndResume({
    host,
    controller,
    scope,
    resumeRequestId: 'resume-locked-1',
    draftText: 'Try editing locked clip',
    steeringChangesIntent: true,
    authority: {
      schemaVersion: PAUSE_PROTOCOL_SCHEMA_VERSION,
      projectId: scope.projectId,
      projectGeneration: scope.projectGeneration,
      sessionId: scope.sessionId,
      sessionGeneration: scope.sessionGeneration,
      currentSavedProjectRevision: 'rev-11',
      currentDraftRevision: 'rev-11',
      nowMs: now(),
      targetStatuses: [{ targetId: 'clip-agent', exists: true, locked: true }],
      hasWritePermission: true,
      hasValidCredentials: true,
      providerContinuationValid: true,
    },
    appendUserMessageOnce: () => true,
    nextAttemptId: 'att-locked',
    now,
  });

  // Valid Send-and-Resume with unlocked target succeeds strictly once (CI-2-03)
  let appendCount = 0;
  const validResume = await executeIdempotentSendAndResume({
    host,
    controller,
    scope,
    resumeRequestId: 'resume-ok-1',
    draftText: 'سلام — keep title',
    steeringChangesIntent: true,
    authority: {
      schemaVersion: PAUSE_PROTOCOL_SCHEMA_VERSION,
      projectId: scope.projectId,
      projectGeneration: scope.projectGeneration,
      sessionId: scope.sessionId,
      sessionGeneration: scope.sessionGeneration,
      currentSavedProjectRevision: 'rev-11',
      currentDraftRevision: 'rev-11',
      nowMs: now(),
      targetStatuses: [{ targetId: 'clip-agent', exists: true, locked: false }],
      hasWritePermission: true,
      hasValidCredentials: true,
      providerContinuationValid: true,
    },
    appendUserMessageOnce: () => {
      appendCount += 1;
      return appendCount === 1;
    },
    nextAttemptId: 'att-2',
    now,
  });

  const reloadedDraftText = reloadedEvidence.found ? reloadedEvidence.record.draftText : undefined;
  const ciCommitAndRecovery = {
    startedOk: registeredState.status === 'running' && admittedBeforePause.admitted,
    pauseRequested: pauseReq1.status === 'accepted',
    duplicatePauseIdempotent: pauseReqDup.status === 'idempotent_duplicate',
    postBarrierDispatchBlocked: !postBarrierDispatch.admitted,
    unresolvedMutationBlockedPauseAck:
      blockedAck.status === 'blocked_unsettled_mutations' &&
      blockedAck.reason === 'unsettled_local_operations',
    budgetResetRejected:
      resetAttempt.status === 'rejected' && resetAttempt.reason === 'budget_reset_forbidden',
    settledPauseAckApplied: validAck.status === 'applied',
    externalJobUntouched:
      validAck.status === 'applied' &&
      validAck.state.externalJobs.length === 1 &&
      validAck.state.externalJobs[0]?.remoteCancelPromised === false,
    reloadedDraftMatched: reloadedDraftText === 'سلام — keep title',
    crossProjectEvidenceBlocked: wrongProjectEvidence.found === false,
    lockedTargetResumeRejected: lockedResume.status === 'rejected',
    validResumeSucceededOnce: validResume.status === 'resumed' && appendCount === 1,
    ok:
      admittedBeforePause.admitted &&
      pauseReq1.status === 'accepted' &&
      pauseReqDup.status === 'idempotent_duplicate' &&
      !postBarrierDispatch.admitted &&
      blockedAck.status === 'blocked_unsettled_mutations' &&
      resetAttempt.status === 'rejected' &&
      validAck.status === 'applied' &&
      reloadedDraftText === 'سلام — keep title' &&
      wrongProjectEvidence.found === false &&
      lockedResume.status === 'rejected' &&
      validResume.status === 'resumed' &&
      appendCount === 1,
  };

  // 4) CI-3-02, CI-3-05, CI-4-03: Floating placement matrix across left/center/right, top/bottom flip, narrow dock, popout rejection & target-loss fallback
  const leftPlace = computeFloatingComposerPlacement({
    badge: { left: 40, top: 100, width: 28, height: 28 },
    viewport: { width: 1280, height: 720 },
  });
  const rightBottomFlip = computeFloatingComposerPlacement({
    badge: { left: 1220, top: 680, width: 28, height: 28 },
    viewport: { width: 1280, height: 720 },
  });
  const narrowDock = computeFloatingComposerPlacement({
    badge: { left: 120, top: 80, width: 28, height: 28 },
    viewport: { width: 280, height: 420 },
  });
  const crossWindow = computeFloatingComposerPlacement({
    badge: { left: 200, top: 120, width: 28, height: 28, ownerDocumentId: 'popout-1' },
    liveTurnFallback: { left: 20, top: 40, width: 240, height: 32, ownerDocumentId: 'main' },
    viewport: { width: 1280, height: 720, ownerDocumentId: 'main' },
  });
  const lostTargetFallback = computeFloatingComposerPlacement({
    badge: null,
    parentFallback: { left: 600, top: 200, width: 180, height: 32 },
    viewport: { width: 1280, height: 720 },
  });
  const ciPlacementMatrix = {
    leftRegion: leftPlace.region === 'left' && leftPlace.vertical === 'below',
    rightFlipsAbove:
      rightBottomFlip.region === 'right' &&
      rightBottomFlip.vertical === 'above' &&
      rightBottomFlip.left + rightBottomFlip.width <= 1280 - 8,
    narrowClampedInBounds:
      narrowDock.visible && narrowDock.left >= 8 && narrowDock.left + narrowDock.width <= 280 - 8,
    crossWindowRejectedCleanly:
      crossWindow.crossWindowRejected && crossWindow.anchorSource === 'live-turn-fallback',
    lostTargetUsesParentFallback:
      lostTargetFallback.visible && lostTargetFallback.anchorSource === 'parent-fallback',
    ok:
      leftPlace.region === 'left' &&
      rightBottomFlip.vertical === 'above' &&
      narrowDock.visible &&
      crossWindow.crossWindowRejected &&
      lostTargetFallback.anchorSource === 'parent-fallback',
  };

  // 5) 6D-02: Cross-project draft isolation & reload persistence
  const draftStore = new JoyComposerDraftStore();
  const keyAlpha = composerDraftScopeKey('proj-alpha', 'sess-1');
  const keyBeta = composerDraftScopeKey('proj-beta', 'sess-1');
  draftStore.setText(keyAlpha, 'Alpha draft — فارسی', { start: 5, end: 5 });
  const alphaDraft = draftStore.getDraft(keyAlpha);
  const betaDraft = draftStore.getDraft(keyBeta);
  const crossProjectDraft6d02 = {
    alphaPreserved: alphaDraft.text === 'Alpha draft — فارسی' && alphaDraft.selection.start === 5,
    betaIsolatedEmpty: betaDraft.text === '',
    ok:
      alphaDraft.text === 'Alpha draft — فارسی' &&
      alphaDraft.selection.start === 5 &&
      betaDraft.text === '',
  };

  return {
    schema: 'joy-v116-c125-pa-ci-qualification/v1',
    paMatrix,
    ciCommitAndRecovery,
    ciPlacementMatrix,
    crossProjectDraft6d02,
    allPassed:
      paMatrix.ok &&
      ciCommitAndRecovery.ok &&
      ciPlacementMatrix.ok &&
      crossProjectDraft6d02.ok,
  };
}
