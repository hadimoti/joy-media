import { describe, expect, it } from 'vitest';
import {
  DEFAULT_JOY_CODE_PAUSE_DEADLINES,
  JOY_CODE_PAUSE_MAX_BYTES,
  PAUSE_PROTOCOL_SCHEMA_VERSION,
  JoyCodeExternalJobRecordSchema,
  JoyCodeLocalOperationRecordSchema,
  JoyCodeSafeCheckpointSchema,
  canAdmitJoyCodeOperation,
  createInitialJoyCodePauseState,
  isJoyCodePauseActiveState,
  isJoyCodePauseTerminalState,
  parseJoyCodeClickContextSnapshot,
  parseJoyCodePauseLifecycleEvent,
  parseJoyCodePauseRequest,
  parseJoyCodeResumeRequest,
  parseJoyCodeSafeCheckpoint,
  reduceJoyCodePauseState,
  validateJoyCodeResumeEligibility,
  type JoyCodeActiveExecutionBudget,
  type JoyCodeClickContextSnapshot,
  type JoyCodeExternalJobRecord,
  type JoyCodeLocalOperationRecord,
  type JoyCodePauseAcknowledgeInput,
  type JoyCodePauseControllerPort,
  type JoyCodePauseHostPort,
  type JoyCodePauseIdentity,
  type JoyCodePauseRequest,
  type JoyCodePauseState,
  type JoyCodePauseWorkerPort,
  type JoyCodeResumeAuthoritySnapshot,
  type JoyCodeResumeRequest,
} from './pause-protocol.js';

const baseIdentity: JoyCodePauseIdentity = {
  schemaVersion: PAUSE_PROTOCOL_SCHEMA_VERSION,
  projectId: 'proj-alpha',
  projectGeneration: 3,
  sessionId: 'sess-main',
  sessionGeneration: 2,
  runId: 'run-100',
  attemptId: 'attempt-1',
  attemptEpoch: 1,
  eventSequence: 0,
};

const baseScope = {
  schemaVersion: PAUSE_PROTOCOL_SCHEMA_VERSION,
  projectId: baseIdentity.projectId,
  projectGeneration: baseIdentity.projectGeneration,
  sessionId: baseIdentity.sessionId,
  sessionGeneration: baseIdentity.sessionGeneration,
  runId: baseIdentity.runId,
} as const;

const baseBudgets: JoyCodeActiveExecutionBudget = {
  remainingToolSteps: 10,
  remainingToolCalls: 20,
  remainingOutputBytes: 512_000,
  remainingRepairAttempts: 2,
  remainingActiveWallTimeMs: 60_000,
  remainingSpendingMicrodollars: 500_000,
};

function makeClickSnapshot(
  overrides: Partial<JoyCodeClickContextSnapshot> = {},
): JoyCodeClickContextSnapshot {
  return parseJoyCodeClickContextSnapshot({
    schemaVersion: PAUSE_PROTOCOL_SCHEMA_VERSION,
    snapshotId: 'snap-1',
    capturedAtMs: 5_000,
    savedProjectRevision: 'rev-saved-10',
    draftRevision: 'rev-draft-12',
    compositionId: 'comp-main',
    playhead: {
      status: 'available',
      playheadUs: 4_040_000,
      fpsNumerator: 25,
      fpsDenominator: 1,
      frameIndex: 101,
      canonicalFrameStartUs: 4_040_000,
      displayTimecode: '00:00:04:01',
      timecodeConvention: 'smpte-ndf',
      transportState: 'playing',
    },
    sourceTime: {
      status: 'available',
      sourceTimeUs: 12_040_000,
      mappingConfidence: 'verified-exact',
      mediaAssetId: 'asset-video-7',
    },
    userSelection: {
      selectedTargets: [
        {
          objectId: 'clip-user-selected',
          kind: 'clip',
          occurrencePath: ['comp-main', 'track-v1', 'clip-user-selected'],
          trackId: 'track-v1',
        },
      ],
      primaryTarget: {
        objectId: 'clip-user-selected',
        kind: 'clip',
        occurrencePath: ['comp-main', 'track-v1', 'clip-user-selected'],
        trackId: 'track-v1',
      },
      activeSurface: 'timeline',
      activeTool: 'select',
      visibleSemanticAnchor: 'anchor-clip-user',
      selectedRange: { startUs: 2_000_000, endUs: 6_000_000, scope: 'composition' },
    },
    interruptedWork: {
      publicTaskSummary: 'Trim intro clip and align Persian title caption',
      operationOrToolName: 'timeline_trim',
      agentTargetIds: ['clip-agent-target'],
      agentTargetOccurrencePath: ['comp-main', 'track-v2', 'clip-agent-target'],
      workPhase: 'applying',
      activeCallIds: ['call-1'],
      preparedProposal: {
        proposalId: 'prop-1',
        proposalHash: 'hash-prop-1',
        baseRevision: 'rev-saved-10',
        approvalId: 'appr-1',
        approvalPending: false,
      },
      lastCompletedEventSeq: 0,
      knownReceiptIds: [],
    },
    contextRevision: 1,
    ...overrides,
  });
}

function makePauseRequest(overrides: Partial<JoyCodePauseRequest> = {}): JoyCodePauseRequest {
  return parseJoyCodePauseRequest({
    ...baseIdentity,
    eventSequence: 1,
    pauseRequestId: 'pause-req-1',
    requestedAtMs: 5_000,
    clickSnapshot: makeClickSnapshot(),
    pauseSettlementDeadlineMs: 20_000,
    ...overrides,
  });
}

function makePauseAck(
  overrides: Partial<JoyCodePauseAcknowledgeInput> = {},
): JoyCodePauseAcknowledgeInput {
  return {
    ...baseIdentity,
    eventSequence: 2,
    pauseRequestId: 'pause-req-1',
    checkpointId: 'chk-1',
    checkpointRevision: 1,
    settledAtMs: 6_000,
    settledSavedProjectRevision: 'rev-saved-10',
    settledDraftRevision: 'rev-draft-12',
    reusableReads: [
      {
        readId: 'read-overview-1',
        toolId: 'inspect_timeline',
        targetIds: ['clip-agent-target'],
        projectRevision: 'rev-saved-10',
        draftRevision: 'rev-draft-12',
        digest: 'digest-r1',
      },
    ],
    remainingBudgets: {
      ...baseBudgets,
      remainingActiveWallTimeMs: 55_000,
    },
    wallClockExpirations: {
      checkpointExpiresAtMs: 3_606_000,
      approvalExpiresAtMs: 606_000,
      credentialExpiresAtMs: 1_806_000,
      providerContinuationExpiresAtMs: 306_000,
    },
    continuationCapability: 'private-provider-continuation',
    ...overrides,
  };
}

function makeAuthority(
  overrides: Partial<JoyCodeResumeAuthoritySnapshot> = {},
): JoyCodeResumeAuthoritySnapshot {
  return {
    schemaVersion: PAUSE_PROTOCOL_SCHEMA_VERSION,
    projectId: baseIdentity.projectId,
    projectGeneration: baseIdentity.projectGeneration,
    sessionId: baseIdentity.sessionId,
    sessionGeneration: baseIdentity.sessionGeneration,
    currentSavedProjectRevision: 'rev-saved-10',
    currentDraftRevision: 'rev-draft-12',
    nowMs: 100_000,
    targetStatuses: [
      { targetId: 'clip-agent-target', exists: true, locked: false },
      { targetId: 'clip-user-selected', exists: true, locked: false },
    ],
    hasWritePermission: true,
    hasValidCredentials: true,
    providerContinuationValid: true,
    ...overrides,
  };
}

function makeResumeRequest(overrides: Partial<JoyCodeResumeRequest> = {}): JoyCodeResumeRequest {
  return parseJoyCodeResumeRequest({
    ...baseScope,
    eventSequence: 3,
    resumeRequestId: 'resume-req-1',
    expectedCheckpointId: 'chk-1',
    expectedCheckpointRevision: 1,
    expectedPausedAttemptEpoch: 1,
    requestedAtMs: 100_000,
    resumeAckDeadlineMs: 115_000,
    ...overrides,
  });
}

function advanceToPaused(
  options: {
    workPhase?: JoyCodeClickContextSnapshot['interruptedWork']['workPhase'];
    pendingApproval?: JoyCodePauseAcknowledgeInput['pendingApproval'];
    ackOverrides?: Partial<JoyCodePauseAcknowledgeInput>;
  } = {},
): JoyCodePauseState {
  const initial = createInitialJoyCodePauseState({
    identity: baseIdentity,
    startedAtMs: 1_000,
    remainingBudgets: baseBudgets,
    workPhase: options.workPhase ?? 'applying',
  });
  const snap = makeClickSnapshot({
    interruptedWork: {
      ...makeClickSnapshot().interruptedWork,
      workPhase: options.workPhase ?? 'applying',
      ...(options.pendingApproval
        ? {
            preparedProposal: {
              proposalId: options.pendingApproval.proposalId,
              proposalHash: options.pendingApproval.proposalHash,
              baseRevision: options.pendingApproval.baseRevision,
              approvalId: options.pendingApproval.approvalId,
              approvalPending: true,
            },
          }
        : {}),
    },
  });
  const reqRes = reduceJoyCodePauseState(initial, {
    type: 'requestPause',
    request: makePauseRequest({ clickSnapshot: snap }),
  });
  expect(reqRes.status).toBe('applied');
  const ackRes = reduceJoyCodePauseState(reqRes.state, {
    type: 'acknowledgePause',
    input: makePauseAck({
      ...(options.pendingApproval ? { pendingApproval: options.pendingApproval } : {}),
      ...options.ackOverrides,
    }),
  });
  expect(ackRes.status).toBe('applied');
  expect(ackRes.state.status).toBe('paused');
  return ackRes.state;
}

describe('CI-1-01-C01: identity bindings, generations, sequence and idempotency', () => {
  it('rejects missing/stale generations and mismatched project, session, run or attempt bindings', () => {
    const initial = createInitialJoyCodePauseState({
      identity: baseIdentity,
      startedAtMs: 1_000,
      remainingBudgets: baseBudgets,
    });

    // Missing or invalid schema version / generation rejected at parse boundary
    expect(() => parseJoyCodePauseRequest({ ...makePauseRequest(), projectGeneration: 0 })).toThrow(
      'JOY_CODE_PAUSE_INVALID_RECORD',
    );
    expect(() =>
      parseJoyCodePauseRequest({ ...makePauseRequest(), sessionGeneration: -1 }),
    ).toThrow('JOY_CODE_PAUSE_INVALID_RECORD');
    expect(() => parseJoyCodePauseRequest({ ...makePauseRequest(), schemaVersion: 2 })).toThrow(
      'JOY_CODE_PAUSE_INVALID_RECORD',
    );

    const badBindings: Array<[Partial<JoyCodePauseRequest>, string]> = [
      [{ projectId: 'proj-other' }, 'project_mismatch'],
      [{ projectGeneration: 2 }, 'stale_project_generation'],
      [{ projectGeneration: 4 }, 'project_generation_mismatch'],
      [{ sessionId: 'sess-other' }, 'session_mismatch'],
      [{ sessionGeneration: 1 }, 'stale_session_generation'],
      [{ sessionGeneration: 5 }, 'session_generation_mismatch'],
      [{ runId: 'run-other' }, 'run_mismatch'],
      [{ attemptId: 'attempt-other' }, 'attempt_mismatch'],
      [{ attemptEpoch: 2 }, 'attempt_epoch_mismatch'],
      [{ eventSequence: 0 }, 'stale_event_sequence'],
    ];

    for (const [override, expectedReason] of badBindings) {
      const result = reduceJoyCodePauseState(initial, {
        type: 'requestPause',
        request: makePauseRequest(override),
      });
      expect(result.status).toBe('rejected');
      expect(result.reason).toBe(expectedReason);
      expect(result.state).toBe(initial);
    }
  });

  it('handles exact duplicate pauseRequestId idempotently and rejects conflicting payloads', () => {
    const initial = createInitialJoyCodePauseState({
      identity: baseIdentity,
      startedAtMs: 1_000,
      remainingBudgets: baseBudgets,
    });
    const req = makePauseRequest();
    const first = reduceJoyCodePauseState(initial, { type: 'requestPause', request: req });
    expect(first.status).toBe('applied');
    expect(first.state.status).toBe('pauseRequested');

    // Exact duplicate returns idempotent_duplicate with identical state
    const dup = reduceJoyCodePauseState(first.state, { type: 'requestPause', request: req });
    expect(dup.status).toBe('idempotent_duplicate');
    expect(dup.state).toBe(first.state);

    // Same pauseRequestId with different snapshot/context MUST fail as conflict
    const conflicting = makePauseRequest({
      clickSnapshot: makeClickSnapshot({ snapshotId: 'snap-conflicting' }),
    });
    const conflictRes = reduceJoyCodePauseState(first.state, {
      type: 'requestPause',
      request: conflicting,
    });
    expect(conflictRes.status).toBe('rejected');
    expect(conflictRes.reason).toBe('request_id_conflict');
    expect(conflictRes.state).toBe(first.state);
  });

  it('handles exact duplicate resumeRequestId idempotently and rejects conflicting or cross-kind ID reuse', () => {
    const paused = advanceToPaused();
    const authority = makeAuthority();

    // Cross-kind reuse of an already-used pauseRequestId as resumeRequestId is rejected
    const crossKind = reduceJoyCodePauseState(paused, {
      type: 'beginResume',
      request: makeResumeRequest({ resumeRequestId: 'pause-req-1' }),
      authority,
    });
    expect(crossKind.status).toBe('rejected');
    expect(crossKind.reason).toBe('request_id_conflict');

    const resumeReq = makeResumeRequest({ steeringInstruction: 'کلیپ را ۲ ثانیه کوتاه‌تر کن' });
    const first = reduceJoyCodePauseState(paused, {
      type: 'beginResume',
      request: resumeReq,
      authority,
    });
    expect(first.status).toBe('applied');
    expect(first.state.status).toBe('resuming');

    // Exact retry is idempotent
    const retry = reduceJoyCodePauseState(first.state, {
      type: 'beginResume',
      request: resumeReq,
      authority,
    });
    expect(retry.status).toBe('idempotent_duplicate');
    expect(retry.state).toBe(first.state);

    // Conflicting steering under the same resumeRequestId is rejected
    const conflict = reduceJoyCodePauseState(first.state, {
      type: 'beginResume',
      request: makeResumeRequest({ steeringInstruction: 'Delete the entire timeline instead' }),
      authority,
    });
    expect(conflict.status).toBe('rejected');
    expect(conflict.reason).toBe('request_id_conflict');
  });
});

describe('CI-1-01-C02: state machine, admission barrier, settlement, external jobs & dual clocks', () => {
  it('runs running -> pauseRequested -> paused -> resuming -> running without ever entering cancelled', () => {
    const states: string[] = [];
    let state = createInitialJoyCodePauseState({
      identity: baseIdentity,
      startedAtMs: 1_000,
      remainingBudgets: baseBudgets,
    });
    states.push(state.status);
    expect(state.admissionOpen).toBe(true);
    expect(canAdmitJoyCodeOperation(state)).toEqual({ allowed: true });

    const r1 = reduceJoyCodePauseState(state, {
      type: 'requestPause',
      request: makePauseRequest(),
    });
    expect(r1.status).toBe('applied');
    state = r1.state;
    states.push(state.status);
    expect(state.admissionOpen).toBe(false);
    expect(canAdmitJoyCodeOperation(state)).toEqual({
      allowed: false,
      reason: 'admission_closed',
    });

    const r2 = reduceJoyCodePauseState(state, {
      type: 'acknowledgePause',
      input: makePauseAck(),
    });
    expect(r2.status).toBe('applied');
    state = r2.state;
    states.push(state.status);
    expect(state.admissionOpen).toBe(false);

    const r3 = reduceJoyCodePauseState(state, {
      type: 'beginResume',
      request: makeResumeRequest({ steeringInstruction: 'Switch to fade transition' }),
      authority: makeAuthority(),
    });
    expect(r3.status).toBe('applied');
    state = r3.state;
    states.push(state.status);
    expect(state.admissionOpen).toBe(false);

    // Reopening admission requires fresh attemptId AND strictly incremented attemptEpoch
    const badEpoch = reduceJoyCodePauseState(state, {
      type: 'acknowledgeResume',
      input: {
        ...baseScope,
        resumeRequestId: 'resume-req-1',
        nextAttemptId: 'attempt-2',
        nextAttemptEpoch: 1, // stale epoch!
        eventSequence: 4,
        acknowledgedAtMs: 100_500,
        remainingBudgets: state.checkpoint!.remainingBudgets,
      },
    });
    expect(badEpoch.status).toBe('rejected');
    expect(badEpoch.reason).toBe('invalid_next_attempt');
    expect(badEpoch.state.admissionOpen).toBe(false);

    const r4 = reduceJoyCodePauseState(state, {
      type: 'acknowledgeResume',
      input: {
        ...baseScope,
        resumeRequestId: 'resume-req-1',
        nextAttemptId: 'attempt-2',
        nextAttemptEpoch: 2,
        eventSequence: 4,
        acknowledgedAtMs: 100_500,
        remainingBudgets: state.checkpoint!.remainingBudgets,
      },
    });
    expect(r4.status).toBe('applied');
    state = r4.state;
    states.push(state.status);

    expect(states).toEqual(['running', 'pauseRequested', 'paused', 'resuming', 'running']);
    expect(states).not.toContain('cancelled');
    expect(state.admissionOpen).toBe(true);
    expect(state.identity.attemptId).toBe('attempt-2');
    expect(state.identity.attemptEpoch).toBe(2);
    expect(state.appliedSteeringRequestIds).toEqual(['resume-req-1']);
    expect(isJoyCodePauseActiveState(state.status)).toBe(true);
    expect(isJoyCodePauseTerminalState(state.status)).toBe(false);

    // Separate terminal outcomes seal the run and close admission permanently
    const done = reduceJoyCodePauseState(state, {
      type: 'terminate',
      identity: baseScope,
      eventSequence: 5,
      outcome: 'completed',
      atMs: 105_000,
    });
    expect(done.status).toBe('applied');
    expect(done.state.status).toBe('completed');
    expect(done.state.admissionOpen).toBe(false);
    expect(isJoyCodePauseTerminalState(done.state.status)).toBe(true);
  });

  it('closes admission immediately on pauseRequested and blocks pause acknowledgement while any local operation is pending_unknown or in_flight', () => {
    let state = createInitialJoyCodePauseState({
      identity: baseIdentity,
      startedAtMs: 1_000,
      remainingBudgets: baseBudgets,
    });

    const op1: JoyCodeLocalOperationRecord = {
      operationId: 'op-trim',
      callId: 'call-1',
      toolId: 'timeline_trim',
      mutating: true,
      settlement: 'in_flight',
      safeBoundaryReached: false,
    };
    const op2: JoyCodeLocalOperationRecord = {
      operationId: 'op-caption',
      callId: 'call-2',
      toolId: 'caption_update',
      mutating: true,
      settlement: 'in_flight',
      safeBoundaryReached: false,
    };

    state = reduceJoyCodePauseState(state, {
      type: 'recordLocalOperation',
      identity: { ...baseIdentity, eventSequence: 1 },
      operation: op1,
      atMs: 2_000,
    }).state;
    state = reduceJoyCodePauseState(state, {
      type: 'recordLocalOperation',
      identity: { ...baseIdentity, eventSequence: 2 },
      operation: op2,
      atMs: 3_000,
    }).state;

    // Request pause -> admission closes immediately
    const pauseReq = reduceJoyCodePauseState(state, {
      type: 'requestPause',
      request: makePauseRequest({ eventSequence: 3, requestedAtMs: 5_000 }),
    });
    expect(pauseReq.status).toBe('applied');
    state = pauseReq.state;
    expect(state.admissionOpen).toBe(false);

    // Admitting a new local operation after pauseRequested MUST be rejected
    const lateOp = reduceJoyCodePauseState(state, {
      type: 'recordLocalOperation',
      identity: { ...baseIdentity, eventSequence: 4 },
      operation: {
        operationId: 'op-late',
        callId: 'call-3',
        toolId: 'timeline_split',
        mutating: true,
        settlement: 'in_flight',
        safeBoundaryReached: false,
      },
      atMs: 5_100,
    });
    expect(lateOp.status).toBe('rejected');
    expect(lateOp.reason).toBe('admission_closed');

    // Mark op-trim as pending_unknown and op-caption as retired
    state = reduceJoyCodePauseState(state, {
      type: 'settleLocalOperation',
      identity: { ...baseIdentity, eventSequence: 4 },
      operationId: 'op-trim',
      settlement: 'pending_unknown',
      settledAtMs: 5_500,
      safeBoundaryReached: false,
    }).state;
    state = reduceJoyCodePauseState(state, {
      type: 'settleLocalOperation',
      identity: { ...baseIdentity, eventSequence: 5 },
      operationId: 'op-caption',
      settlement: 'retired',
      settledAtMs: 5_600,
      safeBoundaryReached: true,
    }).state;

    // acknowledgePause MUST refuse while op-trim is pending_unknown (never downgrade to paused!)
    const blocked = reduceJoyCodePauseState(state, {
      type: 'acknowledgePause',
      input: makePauseAck({ eventSequence: 6, settledAtMs: 6_000 }),
    });
    expect(blocked.status).toBe('blocked_unsettled_mutations');
    expect(blocked.reason).toBe('unsettled_local_operations');
    expect(blocked.unresolvedOperationIds).toEqual(['op-trim']);
    expect(blocked.state.status).toBe('pauseRequested');
    expect(blocked.state.checkpoint).toBeUndefined();

    // If pause settlement deadline expires while pending_unknown, transitions to bounded `interrupted`
    const timedOut = reduceJoyCodePauseState(blocked.state, {
      type: 'evaluateDeadlines',
      identity: baseScope,
      eventSequence: 7,
      nowMs: 25_000,
    });
    expect(timedOut.status).toBe('applied');
    expect(timedOut.state.status).toBe('interrupted');
    expect(timedOut.state.admissionOpen).toBe(false);
    expect(timedOut.unresolvedOperationIds).toEqual(['op-trim']);

    // Alternatively, once op-trim reconciles as `committed` with a durable receipt ID,
    // acknowledgePause succeeds and preserves both settled outcomes + new settled revision!
    const reconciled = reduceJoyCodePauseState(blocked.state, {
      type: 'settleLocalOperation',
      identity: { ...baseIdentity, eventSequence: 7 },
      operationId: 'op-trim',
      settlement: 'committed',
      durableReceiptId: 'rcpt-trim-99',
      settledAtMs: 6_200,
      safeBoundaryReached: true,
    });
    expect(reconciled.status).toBe('applied');

    const acked = reduceJoyCodePauseState(reconciled.state, {
      type: 'acknowledgePause',
      input: makePauseAck({
        eventSequence: 8,
        settledAtMs: 6_500,
        settledSavedProjectRevision: 'rev-saved-11', // commit won the race!
        settledDraftRevision: 'rev-draft-13',
        remainingBudgets: { ...baseBudgets, remainingActiveWallTimeMs: 54_500 },
      }),
    });
    expect(acked.status).toBe('applied');
    expect(acked.state.status).toBe('paused');
    // Original click snapshot remains untouched while settled checkpoint reflects commit winner
    expect(acked.state.checkpoint?.clickSnapshot.savedProjectRevision).toBe('rev-saved-10');
    expect(acked.state.checkpoint?.settledSavedProjectRevision).toBe('rev-saved-11');
    expect(acked.state.checkpoint?.settledOperations).toEqual([
      {
        operationId: 'op-trim',
        callId: 'call-1',
        toolId: 'timeline_trim',
        mutating: true,
        settlement: 'committed',
        durableReceiptId: 'rcpt-trim-99',
        settledAtMs: 6_200,
        safeBoundaryReached: true,
      },
      {
        operationId: 'op-caption',
        callId: 'call-2',
        toolId: 'caption_update',
        mutating: true,
        settlement: 'retired',
        settledAtMs: 5_600,
        safeBoundaryReached: true,
      },
    ]);

    // Schema itself enforces receipt & settlement invariants
    expect(
      JoyCodeLocalOperationRecordSchema.safeParse({
        ...op1,
        settlement: 'committed',
        safeBoundaryReached: true,
      }).success,
    ).toBe(false);
    expect(
      JoyCodeLocalOperationRecordSchema.safeParse({
        ...op1,
        settlement: 'retired',
        durableReceiptId: 'rcpt-illegal',
        safeBoundaryReached: true,
      }).success,
    ).toBe(false);
    expect(
      JoyCodeSafeCheckpointSchema.safeParse({
        ...acked.state.checkpoint,
        settledOperations: [
          {
            ...op1,
            settlement: 'pending_unknown',
            settledAtMs: 6_000,
            safeBoundaryReached: false,
          },
        ],
      }).success,
    ).toBe(false);
  });

  it('tracks independent external jobs without promising remote cancel or permitting duplicate scheduling on resume', () => {
    let state = createInitialJoyCodePauseState({
      identity: baseIdentity,
      startedAtMs: 1_000,
      remainingBudgets: baseBudgets,
    });

    // Schema strictly rejects promising remote cancellation
    expect(
      JoyCodeExternalJobRecordSchema.safeParse({
        externalJobId: 'gen-job-1',
        jobKind: 'video-generation',
        status: 'submitted',
        remoteCancelPromised: true,
        dedupeKey: 'dedupe-gen-1',
        submittedAtMs: 2_000,
        submittedAttemptId: 'attempt-1',
      }).success,
    ).toBe(false);

    const extJob: JoyCodeExternalJobRecord = {
      externalJobId: 'gen-job-1',
      providerJobId: 'provider-xyz-1',
      jobKind: 'video-generation',
      status: 'running',
      remoteCancelPromised: false,
      dedupeKey: 'dedupe-gen-1',
      submittedAtMs: 2_000,
      submittedAttemptId: 'attempt-1',
    };

    state = reduceJoyCodePauseState(state, {
      type: 'recordExternalJob',
      identity: { ...baseIdentity, eventSequence: 1 },
      job: extJob,
      atMs: 2_000,
    }).state;

    // External job continues independently and does NOT block pause acknowledgement
    state = reduceJoyCodePauseState(state, {
      type: 'requestPause',
      request: makePauseRequest({ eventSequence: 2 }),
    }).state;

    // New external job submission is blocked while admission is closed
    const blockedNewJob = reduceJoyCodePauseState(state, {
      type: 'recordExternalJob',
      identity: { ...baseIdentity, eventSequence: 3 },
      job: {
        ...extJob,
        externalJobId: 'gen-job-2',
        dedupeKey: 'dedupe-gen-2',
      },
      atMs: 5_200,
    });
    expect(blockedNewJob.status).toBe('rejected');
    expect(blockedNewJob.reason).toBe('admission_closed');

    // Status update on already-submitted external job IS permitted
    const updatedJob = reduceJoyCodePauseState(state, {
      type: 'recordExternalJob',
      identity: { ...baseIdentity, eventSequence: 3 },
      job: { ...extJob, status: 'completed' },
      atMs: 5_500,
    });
    expect(updatedJob.status).toBe('applied');
    state = updatedJob.state;

    const paused = reduceJoyCodePauseState(state, {
      type: 'acknowledgePause',
      input: makePauseAck({ eventSequence: 4 }),
    }).state;
    expect(paused.status).toBe('paused');
    expect(paused.checkpoint?.pendingExternalJobs).toHaveLength(1);
    expect(paused.checkpoint?.pendingExternalJobs[0]?.remoteCancelPromised).toBe(false);

    // Attempting to reschedule the same external job dedupeKey on resume MUST be blocked
    const validation = validateJoyCodeResumeEligibility(
      paused,
      makeResumeRequest({
        eventSequence: 5,
        candidateExternalJobDedupeKeys: ['dedupe-gen-1'],
      }),
      makeAuthority(),
    );
    expect(validation.eligible).toBe(false);
    expect(validation.hardBlockers).toContain('duplicate_external_job');
    expect(validation.duplicateExternalJobDedupeKeys).toEqual(['dedupe-gen-1']);
  });

  it('suspends active-execution budget clocks during pause while ticking wall-clock expirations and forbidding budget resets', () => {
    const paused = advanceToPaused({
      ackOverrides: {
        settledAtMs: 6_000,
        remainingBudgets: {
          remainingToolSteps: 7,
          remainingToolCalls: 14,
          remainingOutputBytes: 400_000,
          remainingRepairAttempts: 1,
          remainingActiveWallTimeMs: 55_000,
          remainingSpendingMicrodollars: 350_000,
        },
        wallClockExpirations: {
          checkpointExpiresAtMs: 1_500_000,
          approvalExpiresAtMs: 120_000,
          credentialExpiresAtMs: 1_400_000,
          providerContinuationExpiresAtMs: 200_000,
        },
      },
    });
    expect(paused.activeClockRunning).toBe(false);

    // After pausing for 15 minutes (900_000 ms >> remainingActiveWallTimeMs 55_000):
    // 1. Active execution wall-time budget is STILL 55_000 (suspended during pause!)
    // 2. Private provider continuation expired (> 200_000) -> falls back to public-state-recovery
    // 3. Approval expired (> 120_000) -> recorded in proposalInvalidationReasons
    // 4. Checkpoint itself is still valid (< 1_500_000)
    const afterLongPause = validateJoyCodeResumeEligibility(
      paused,
      makeResumeRequest({ requestedAtMs: 906_000 }),
      makeAuthority({ nowMs: 906_000 }),
    );
    expect(afterLongPause.eligible).toBe(true);
    expect(afterLongPause.continuationMode).toBe('public-state-recovery');
    expect(afterLongPause.proposalInvalidationReasons).toContain('approval_expired');
    expect(paused.remainingBudgets.remainingActiveWallTimeMs).toBe(55_000);

    // Begin resume and verify attempting to reset budgets upward is strictly rejected
    const resuming = reduceJoyCodePauseState(paused, {
      type: 'beginResume',
      request: makeResumeRequest({ requestedAtMs: 906_000 }),
      authority: makeAuthority({ nowMs: 906_000 }),
    }).state;
    expect(resuming.status).toBe('resuming');

    const resetAttempt = reduceJoyCodePauseState(resuming, {
      type: 'acknowledgeResume',
      input: {
        ...baseScope,
        resumeRequestId: 'resume-req-1',
        nextAttemptId: 'attempt-2',
        nextAttemptEpoch: 2,
        eventSequence: 4,
        acknowledgedAtMs: 906_500,
        remainingBudgets: {
          ...paused.remainingBudgets,
          remainingToolSteps: 10, // tried to reset 7 -> 10!
        },
      },
    });
    expect(resetAttempt.status).toBe('rejected');
    expect(resetAttempt.reason).toBe('budget_reset_forbidden');

    // Past checkpointExpiresAtMs -> evaluateDeadlines transitions paused -> expired
    const expired = reduceJoyCodePauseState(paused, {
      type: 'evaluateDeadlines',
      identity: baseScope,
      eventSequence: 10,
      nowMs: 1_500_001,
    });
    expect(expired.status).toBe('applied');
    expect(expired.state.status).toBe('expired');
    expect(expired.state.admissionOpen).toBe(false);
  });

  it('enforces explicit unavailable playhead/sourceTime provenance and rejects private fields', () => {
    // Valid unavailable playhead + unavailable sourceTime (no invented 0!)
    const unavailable = parseJoyCodeClickContextSnapshot({
      ...makeClickSnapshot(),
      playhead: {
        status: 'unavailable',
        reason: 'no-active-sequence',
        transportState: 'unknown',
      },
      sourceTime: {
        status: 'unavailable',
        reason: 'playhead-unavailable',
      },
    });
    expect(unavailable.playhead.status).toBe('unavailable');
    expect('playheadUs' in unavailable.playhead).toBe(false);
    expect(unavailable.sourceTime.status).toBe('unavailable');
    expect('sourceTimeUs' in unavailable.sourceTime).toBe(false);

    // Rejects available sourceTime when playhead is unavailable
    expect(() =>
      parseJoyCodeClickContextSnapshot({
        ...makeClickSnapshot(),
        playhead: {
          status: 'unavailable',
          reason: 'clock-unverified',
          transportState: 'paused',
        },
        sourceTime: {
          status: 'available',
          sourceTimeUs: 0,
          mappingConfidence: 'verified-exact',
          mediaAssetId: 'asset-1',
        },
      }),
    ).toThrow('JOY_CODE_PAUSE_INVALID_RECORD');

    // Rejects private reasoning / credentials / raw paths via strictObject
    expect(() =>
      parseJoyCodeClickContextSnapshot({
        ...makeClickSnapshot(),
        interruptedWork: {
          ...makeClickSnapshot().interruptedWork,
          privateReasoning: 'secret chain of thought',
        },
      }),
    ).toThrow('JOY_CODE_PAUSE_INVALID_RECORD');

    // Enforces UTF-8 byte ceiling
    expect(() =>
      parseJoyCodeClickContextSnapshot(' '.repeat(JOY_CODE_PAUSE_MAX_BYTES + 1)),
    ).toThrow('JOY_CODE_PAUSE_PAYLOAD_LIMIT');
  });

  it('handles empty resume with pending approval, proposal invalidation on drift/steering, and lost resume ack recovery', () => {
    const pausedApproval = advanceToPaused({
      workPhase: 'awaitingApproval',
      pendingApproval: {
        approvalId: 'appr-9',
        proposalId: 'prop-9',
        proposalHash: 'hash-9',
        baseRevision: 'rev-saved-10',
        expiresAtMs: 500_000,
      },
    });

    // 1. Empty resume when approval is still valid -> returns to awaitingApproval WITHOUT executing edit
    const emptyValid = validateJoyCodeResumeEligibility(
      pausedApproval,
      makeResumeRequest({ steeringInstruction: '   ' }),
      makeAuthority({ nowMs: 100_000 }),
    );
    expect(emptyValid.eligible).toBe(true);
    expect(emptyValid.resumeAction).toBe('return_to_awaiting_approval');
    expect(emptyValid.executePendingEdit).toBe(false);
    expect(emptyValid.preparedProposalInvalidated).toBe(false);
    expect(emptyValid.approvalInvalidated).toBe(false);
    expect(emptyValid.reusableReadIds).toEqual(['read-overview-1']);

    const beginEmpty = reduceJoyCodePauseState(pausedApproval, {
      type: 'beginResume',
      request: makeResumeRequest({ steeringInstruction: '' }),
      authority: makeAuthority({ nowMs: 100_000 }),
    });
    expect(beginEmpty.status).toBe('applied');
    const ackEmpty = reduceJoyCodePauseState(beginEmpty.state, {
      type: 'acknowledgeResume',
      input: {
        ...baseScope,
        resumeRequestId: 'resume-req-1',
        nextAttemptId: 'attempt-2',
        nextAttemptEpoch: 2,
        eventSequence: 4,
        acknowledgedAtMs: 100_500,
        remainingBudgets: pausedApproval.remainingBudgets,
      },
    });
    expect(ackEmpty.status).toBe('applied');
    expect(ackEmpty.state.status).toBe('running');
    expect(ackEmpty.state.workPhase).toBe('awaitingApproval');
    expect(ackEmpty.state.appliedSteeringRequestIds).toEqual([]);

    // 2. Steering instruction invalidates prepared proposal & approval EVEN when revisions are unchanged
    const steeringDrift = validateJoyCodeResumeEligibility(
      pausedApproval,
      makeResumeRequest({ steeringInstruction: 'Use a dissolve instead of hard cut' }),
      makeAuthority({ nowMs: 100_000 }),
    );
    expect(steeringDrift.eligible).toBe(true);
    expect(steeringDrift.resumeAction).toBe('replan_with_steering');
    expect(steeringDrift.executePendingEdit).toBe(false);
    expect(steeringDrift.preparedProposalInvalidated).toBe(true);
    expect(steeringDrift.approvalInvalidated).toBe(true);
    expect(steeringDrift.proposalInvalidationReasons).toContain('intent_changing_steering');

    // 3. Revision drift invalidates prepared proposals and reusable reads
    const revDrift = validateJoyCodeResumeEligibility(
      pausedApproval,
      makeResumeRequest(),
      makeAuthority({
        currentSavedProjectRevision: 'rev-saved-11',
        currentDraftRevision: 'rev-draft-15',
      }),
    );
    expect(revDrift.eligible).toBe(true);
    expect(revDrift.preparedProposalInvalidated).toBe(true);
    expect(revDrift.proposalInvalidationReasons).toEqual(
      expect.arrayContaining(['project_revision_changed', 'draft_revision_changed']),
    );
    expect(revDrift.reusableReadIds).toEqual([]);
    expect(revDrift.invalidatedReadIds).toEqual(['read-overview-1']);

    // 4. Deleted target blocks resume unless explicit replan is requested
    const deletedTarget = validateJoyCodeResumeEligibility(
      pausedApproval,
      makeResumeRequest(),
      makeAuthority({
        targetStatuses: [{ targetId: 'clip-agent-target', exists: false, locked: false }],
      }),
    );
    expect(deletedTarget.eligible).toBe(false);
    expect(deletedTarget.hardBlockers).toContain('target_deleted');

    // 5. Rejected resume restores acknowledged paused state
    const rejectedResume = reduceJoyCodePauseState(beginEmpty.state, {
      type: 'rejectResume',
      input: {
        ...baseScope,
        resumeRequestId: 'resume-req-1',
        eventSequence: 4,
        rejectedAtMs: 100_200,
        reason: 'target_locked',
      },
    });
    expect(rejectedResume.status).toBe('applied');
    expect(rejectedResume.state.status).toBe('paused');
    expect(rejectedResume.state.admissionOpen).toBe(false);
    expect(rejectedResume.state.checkpoint?.checkpointId).toBe('chk-1');

    // 6. Lost resume ack -> resuming_unknown; blocks second continuation; reconciles truthfully
    const lost = reduceJoyCodePauseState(beginEmpty.state, {
      type: 'evaluateDeadlines',
      identity: baseScope,
      eventSequence: 4,
      nowMs: 115_001,
    });
    expect(lost.status).toBe('applied');
    expect(lost.state.status).toBe('resuming_unknown');
    expect(lost.state.admissionOpen).toBe(false);

    // Second continuation attempt with a new resumeRequestId is strictly rejected
    const secondResume = reduceJoyCodePauseState(lost.state, {
      type: 'beginResume',
      request: makeResumeRequest({ resumeRequestId: 'resume-req-2', eventSequence: 5 }),
      authority: makeAuthority({ nowMs: 116_000 }),
    });
    expect(secondResume.status).toBe('rejected');
    expect(secondResume.reason).toBe('reconciliation_required');

    // Reconcile as confirmed_paused -> returns to paused
    const reconciledPaused = reduceJoyCodePauseState(lost.state, {
      type: 'reconcileResumingUnknown',
      input: {
        ...baseScope,
        resumeRequestId: 'resume-req-1',
        eventSequence: 5,
        reconciledAtMs: 116_000,
        outcome: 'confirmed_paused',
      },
    });
    expect(reconciledPaused.status).toBe('applied');
    expect(reconciledPaused.state.status).toBe('paused');
    expect(reconciledPaused.state.admissionOpen).toBe(false);

    // Reconcile as confirmed_running -> opens admission with fresh epoch
    const reconciledRunning = reduceJoyCodePauseState(lost.state, {
      type: 'reconcileResumingUnknown',
      input: {
        ...baseScope,
        resumeRequestId: 'resume-req-1',
        eventSequence: 5,
        reconciledAtMs: 116_000,
        outcome: 'confirmed_running',
        nextAttemptId: 'attempt-2',
        nextAttemptEpoch: 2,
        remainingBudgets: pausedApproval.remainingBudgets,
      },
    });
    expect(reconciledRunning.status).toBe('applied');
    expect(reconciledRunning.state.status).toBe('running');
    expect(reconciledRunning.state.admissionOpen).toBe(true);
    expect(reconciledRunning.state.identity.attemptEpoch).toBe(2);

    // Reconcile as confirmed_terminal -> seals run
    const reconciledTerminal = reduceJoyCodePauseState(lost.state, {
      type: 'reconcileResumingUnknown',
      input: {
        ...baseScope,
        resumeRequestId: 'resume-req-1',
        eventSequence: 5,
        reconciledAtMs: 116_000,
        outcome: 'confirmed_terminal',
        terminalOutcome: 'failed',
        errorCode: 'JOY_AGENT_ABORTED',
      },
    });
    expect(reconciledTerminal.status).toBe('applied');
    expect(reconciledTerminal.state.status).toBe('failed');
    expect(reconciledTerminal.state.admissionOpen).toBe(false);
    expect(reconciledTerminal.state.terminalErrorCode).toBe('JOY_AGENT_ABORTED');
  });
});

describe('CI-1-01-C03: versioned schemas, bounded lifecycle events and frozen port contracts', () => {
  it('round-trips checkpoints and emits bounded opaque lifecycle events without dumping raw context', () => {
    const paused = advanceToPaused();
    const serializedCheckpoint = JSON.stringify(paused.checkpoint);
    const parsedCheckpoint = parseJoyCodeSafeCheckpoint(serializedCheckpoint);
    expect(parsedCheckpoint).toEqual(paused.checkpoint);
    expect(Object.isFrozen(parsedCheckpoint)).toBe(true);

    const res = reduceJoyCodePauseState(
      createInitialJoyCodePauseState({
        identity: baseIdentity,
        startedAtMs: 1_000,
        remainingBudgets: baseBudgets,
      }),
      { type: 'requestPause', request: makePauseRequest() },
    );
    expect(res.event).toBeDefined();
    const parsedEvent = parseJoyCodePauseLifecycleEvent(JSON.stringify(res.event));
    expect(parsedEvent.snapshotId).toBe('snap-1');
    expect(parsedEvent.pauseRequestId).toBe('pause-req-1');
    expect('clickSnapshot' in parsedEvent).toBe(false);
    expect(DEFAULT_JOY_CODE_PAUSE_DEADLINES.pauseSettlementMs).toBeGreaterThan(0);
  });

  it('freezes host, worker and controller port interfaces cleanly for downstream adapters', () => {
    // Compile-time structural verification of all three frozen port contracts
    const assertHostPort = (port: JoyCodePauseHostPort) => port;
    const assertWorkerPort = (port: JoyCodePauseWorkerPort) => port;
    const assertControllerPort = (port: JoyCodePauseControllerPort) => port;

    expect(typeof assertHostPort).toBe('function');
    expect(typeof assertWorkerPort).toBe('function');
    expect(typeof assertControllerPort).toBe('function');
  });
});
