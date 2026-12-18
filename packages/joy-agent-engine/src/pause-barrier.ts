/**
 * Host-owned pause barrier, local operation reconciliation, budget & external-job
 * preservation, controller bridge, and Desktop/CLI parity qualification (`CI-1-02..05`).
 *
 * Built strictly on the frozen `pause-protocol.ts` contract (`CI-1-01`).
 * ZERO `node:*` imports — safe in both browser bundles and Node Desktop/CLI hosts.
 */

import {
  PAUSE_PROTOCOL_SCHEMA_VERSION,
  canAdmitJoyCodeOperation,
  createInitialJoyCodePauseState,
  isJoyCodePauseTerminalState,
  reduceJoyCodePauseState,
  validateJoyCodeResumeEligibility,
  type CreateInitialJoyCodePauseStateInput,
  type JoyCodeClickContextSnapshot,
  type JoyCodeExternalJobRecord,
  type JoyCodeLocalOperationRecord,
  type JoyCodePauseAcknowledgeInput,
  type JoyCodePauseAttemptIdentity,
  type JoyCodePauseControllerPort,
  type JoyCodePauseHostPort,
  type JoyCodePauseLifecycleEvent,
  type JoyCodePauseLookupScope,
  type JoyCodePauseRequest,
  type JoyCodePauseRequestAck,
  type JoyCodePauseState,
  type JoyCodePauseTerminalOutcome,
  type JoyCodePauseTransitionResult,
  type JoyCodePauseWorkerPort,
  type JoyCodeResumeAcknowledgeInput,
  type JoyCodeResumeAuthoritySnapshot,
  type JoyCodeResumeBeginResult,
  type JoyCodeResumeReconcileInput,
  type JoyCodeResumeRejectInput,
  type JoyCodeResumeRequest,
  type JoyCodeResumeValidationResult,
  type JoyCodeReusableReadRef,
  type JoyCodeWorkerAbortCommand,
  type JoyCodeWorkerCloseAdmissionCommand,
  type JoyCodeWorkerResumeAck,
  type JoyCodeWorkerResumeCommand,
  type JoyCodeWorkerSettlementReport,
} from './pause-protocol.js';
import type { JoyAgentErrorCode } from './contracts.js';

export type PauseHostKind = 'desktop' | 'cli';

function runScopeKey(scope: {
  readonly projectId: string;
  readonly projectGeneration: number;
  readonly sessionId: string;
  readonly sessionGeneration: number;
  readonly runId: string;
}): string {
  return `${scope.projectId}:${scope.projectGeneration}:${scope.sessionId}:${scope.sessionGeneration}:${scope.runId}`;
}

export interface PauseDispatchAdmissionResult {
  readonly admitted: boolean;
  readonly reason?:
    | 'admission_closed'
    | 'stale_attempt_epoch'
    | 'run_already_terminal'
    | 'run_not_found'
    | 'duplicate_external_job';
  readonly slotId?: string;
}

export interface JoyCodePauseWorkerBarrier extends JoyCodePauseWorkerPort {
  /** Attempt to admit a tool call or child operation on a parallel slot for this run. */
  admitSlotDispatch(input: {
    readonly identity: JoyCodePauseAttemptIdentity;
    readonly slotId: string;
    readonly operation: JoyCodeLocalOperationRecord;
  }): PauseDispatchAdmissionResult;
  /** Record settlement for an admitted local operation (`committed`, `retired`, or `pending_unknown`). */
  settleSlotOperation(input: {
    readonly identity: JoyCodePauseAttemptIdentity;
    readonly operationId: string;
    readonly settlement: 'committed' | 'retired' | 'pending_unknown';
    readonly durableReceiptId?: string;
    readonly settledAtMs: number;
    readonly safeBoundaryReached: boolean;
  }): boolean;
  /** Track an independent PA-Q external async job without promising remote cancellation. */
  registerExternalJob(
    identity: JoyCodePauseAttemptIdentity,
    job: JoyCodeExternalJobRecord,
  ): PauseDispatchAdmissionResult;
  /** Discard late output emitted by an older attempt epoch after pause or resume. */
  shouldAcceptAttemptOutput(identity: JoyCodePauseAttemptIdentity): boolean;
  /** Observe whether cooperative abort was issued for a pause request. */
  readonly abortedPauseRequestIds: () => readonly string[];
  /** Observe active parallel slots for a run. */
  readonly activeSlotCount: () => number;
}

/**
 * Worker-side execution barrier enforcing immediate admission closure across all
 * parallel slots and child work, late-output epoch fencing, and settlement reporting (`CI-1-02`, `CI-1-03`).
 */
export function createJoyCodePauseWorkerBarrier(options: {
  readonly initialIdentity: JoyCodePauseAttemptIdentity;
  readonly now?: () => number;
}): JoyCodePauseWorkerBarrier {
  const now = options.now ?? (() => Date.now());
  let currentIdentity: JoyCodePauseAttemptIdentity = Object.freeze({ ...options.initialIdentity });
  let admissionOpen = true;
  const operations = new Map<string, JoyCodeLocalOperationRecord>();
  const activeSlots = new Map<string, string>();
  const externalJobs = new Map<string, JoyCodeExternalJobRecord>();
  const abortedRequests: string[] = [];

  const matchesCurrentAttempt = (identity: JoyCodePauseAttemptIdentity): boolean =>
    identity.projectId === currentIdentity.projectId &&
    identity.projectGeneration === currentIdentity.projectGeneration &&
    identity.sessionId === currentIdentity.sessionId &&
    identity.sessionGeneration === currentIdentity.sessionGeneration &&
    identity.runId === currentIdentity.runId &&
    identity.attemptId === currentIdentity.attemptId &&
    identity.attemptEpoch === currentIdentity.attemptEpoch;

  return {
    admitSlotDispatch(input): PauseDispatchAdmissionResult {
      if (!matchesCurrentAttempt(input.identity)) {
        return { admitted: false, reason: 'stale_attempt_epoch' };
      }
      if (!admissionOpen) {
        return { admitted: false, reason: 'admission_closed' };
      }
      operations.set(input.operation.operationId, Object.freeze({ ...input.operation }));
      activeSlots.set(input.slotId, input.operation.operationId);
      return { admitted: true, slotId: input.slotId };
    },

    settleSlotOperation(input): boolean {
      if (!matchesCurrentAttempt(input.identity)) return false;
      const existing = operations.get(input.operationId);
      if (existing === undefined) return false;
      const updated: JoyCodeLocalOperationRecord = Object.freeze({
        operationId: existing.operationId,
        callId: existing.callId,
        toolId: existing.toolId,
        mutating: existing.mutating,
        settlement: input.settlement,
        ...(input.settlement === 'committed' && input.durableReceiptId !== undefined
          ? { durableReceiptId: input.durableReceiptId }
          : {}),
        settledAtMs: input.settledAtMs,
        safeBoundaryReached: input.safeBoundaryReached,
      });
      operations.set(input.operationId, updated);
      if (input.settlement === 'committed' || input.settlement === 'retired') {
        for (const [slotId, opId] of activeSlots.entries()) {
          if (opId === input.operationId) activeSlots.delete(slotId);
        }
      }
      return true;
    },

    registerExternalJob(identity, job): PauseDispatchAdmissionResult {
      if (!matchesCurrentAttempt(identity)) {
        return { admitted: false, reason: 'stale_attempt_epoch' };
      }
      if (!admissionOpen) {
        return { admitted: false, reason: 'admission_closed' };
      }
      if (externalJobs.has(job.dedupeKey)) {
        return { admitted: false, reason: 'duplicate_external_job' };
      }
      externalJobs.set(job.dedupeKey, Object.freeze({ ...job }));
      return { admitted: true };
    },

    shouldAcceptAttemptOutput(identity): boolean {
      return matchesCurrentAttempt(identity) && admissionOpen;
    },

    async closeAdmission(
      command: JoyCodeWorkerCloseAdmissionCommand,
    ): Promise<JoyCodeWorkerSettlementReport> {
      if (matchesCurrentAttempt(command.identity)) {
        admissionOpen = false;
      }
      return Object.freeze({
        identity: currentIdentity,
        pauseRequestId: command.pauseRequestId,
        admissionClosed: true as const,
        localOperations: Object.freeze([...operations.values()]),
        externalJobs: Object.freeze([...externalJobs.values()]),
        settledAtMs: now(),
      });
    },

    async abortCooperativeWork(command: JoyCodeWorkerAbortCommand): Promise<void> {
      if (!matchesCurrentAttempt(command.identity)) return;
      admissionOpen = false;
      if (!abortedRequests.includes(command.pauseRequestId)) {
        abortedRequests.push(command.pauseRequestId);
      }
    },

    async queryOperationSettlement(
      identity: JoyCodePauseAttemptIdentity,
    ): Promise<readonly JoyCodeLocalOperationRecord[]> {
      if (!matchesCurrentAttempt(identity)) return Object.freeze([]);
      return Object.freeze([...operations.values()]);
    },

    async resumeAttempt(command: JoyCodeWorkerResumeCommand): Promise<JoyCodeWorkerResumeAck> {
      if (command.nextAttemptEpoch <= currentIdentity.attemptEpoch) {
        throw new Error('PAUSE_BARRIER_STALE_RESUME_EPOCH');
      }
      currentIdentity = Object.freeze({
        schemaVersion: PAUSE_PROTOCOL_SCHEMA_VERSION,
        projectId: command.checkpoint.identity.projectId,
        projectGeneration: command.checkpoint.identity.projectGeneration,
        sessionId: command.checkpoint.identity.sessionId,
        sessionGeneration: command.checkpoint.identity.sessionGeneration,
        runId: command.checkpoint.identity.runId,
        attemptId: command.nextAttemptId,
        attemptEpoch: command.nextAttemptEpoch,
      });
      admissionOpen = true;
      return Object.freeze({
        resumeRequestId: command.resumeRequestId,
        nextAttemptId: command.nextAttemptId,
        nextAttemptEpoch: command.nextAttemptEpoch,
        acknowledgedAtMs: now(),
        admissionOpen: true as const,
      });
    },

    abortedPauseRequestIds: () => Object.freeze([...abortedRequests]),
    activeSlotCount: () => activeSlots.size,
  };
}

export interface JoyCodePauseHostAdapter extends JoyCodePauseHostPort {
  readonly host: PauseHostKind;
  registerRun(
    input: CreateInitialJoyCodePauseStateInput,
    worker?: JoyCodePauseWorkerPort,
  ): JoyCodePauseState;
  admitLocalOperation(input: {
    readonly scope: JoyCodePauseLookupScope;
    readonly operation: JoyCodeLocalOperationRecord;
    readonly atMs: number;
  }): JoyCodePauseTransitionResult;
  settleLocalOperation(input: {
    readonly scope: JoyCodePauseLookupScope;
    readonly operationId: string;
    readonly settlement: 'committed' | 'retired' | 'pending_unknown';
    readonly durableReceiptId?: string;
    readonly settledAtMs: number;
    readonly safeBoundaryReached: boolean;
  }): JoyCodePauseTransitionResult;
  recordExternalJob(input: {
    readonly scope: JoyCodePauseLookupScope;
    readonly job: JoyCodeExternalJobRecord;
    readonly atMs: number;
  }): JoyCodePauseTransitionResult;
  rejectResume(input: JoyCodeResumeRejectInput): Promise<JoyCodePauseTransitionResult>;
  markResumeAckLost(input: {
    readonly scope: JoyCodePauseLookupScope;
    readonly resumeRequestId: string;
    readonly atMs: number;
  }): JoyCodePauseTransitionResult;
  evaluateDeadlines(input: {
    readonly scope: JoyCodePauseLookupScope;
    readonly nowMs: number;
  }): JoyCodePauseTransitionResult;
  terminateRun(input: {
    readonly scope: JoyCodePauseLookupScope;
    readonly outcome: JoyCodePauseTerminalOutcome;
    readonly atMs: number;
    readonly errorCode?: JoyAgentErrorCode;
  }): JoyCodePauseTransitionResult;
  /** Read synchronous snapshot for controller/tests without bypassing host authority. */
  getRunStateSync(scope: JoyCodePauseLookupScope): JoyCodePauseState | undefined;
}

/**
 * Authoritative host-owned pause adapter shared by Desktop and CLI hosts (`CI-1-02..05`).
 *
 * Guarantees:
 * - Only the host reducer transitions lifecycle states; renderer booleans cannot acknowledge pause.
 * - Immediately closes worker admission on `requestPause`.
 * - Refuses `paused` acknowledgement while any local operation is `in_flight` or `pending_unknown`.
 * - Never resurrects a cancelled or terminal run.
 * - Preserves budgets, wall-clock expirations, durable receipts, and independent external jobs.
 */
export function createJoyCodePauseHostAdapter(options: {
  readonly host: PauseHostKind;
  readonly now?: () => number;
}): JoyCodePauseHostAdapter {
  const now = options.now ?? (() => Date.now());
  const runs = new Map<string, { state: JoyCodePauseState; worker?: JoyCodePauseWorkerPort }>();
  const listeners = new Set<(event: JoyCodePauseLifecycleEvent) => void>();

  const emit = (event: JoyCodePauseLifecycleEvent | undefined): void => {
    if (event === undefined) return;
    for (const listener of listeners) {
      listener(event);
    }
  };

  const nextSeq = (state: JoyCodePauseState): number => state.identity.eventSequence + 1;

  const missingRunTransition = (
    scope: JoyCodePauseLookupScope,
    reason: 'run_mismatch' = 'run_mismatch',
  ): JoyCodePauseTransitionResult => {
    const dummy = createInitialJoyCodePauseState({
      identity: {
        schemaVersion: PAUSE_PROTOCOL_SCHEMA_VERSION,
        projectId: scope.projectId,
        projectGeneration: scope.projectGeneration,
        sessionId: scope.sessionId,
        sessionGeneration: scope.sessionGeneration,
        runId: scope.runId,
        attemptId: 'missing',
        attemptEpoch: 1,
        eventSequence: 0,
      },
      startedAtMs: now(),
      remainingBudgets: {
        remainingToolSteps: 0,
        remainingToolCalls: 0,
        remainingOutputBytes: 0,
        remainingRepairAttempts: 0,
        remainingActiveWallTimeMs: 0,
      },
    });
    return Object.freeze({ status: 'rejected' as const, state: dummy, reason });
  };

  const adapter: JoyCodePauseHostAdapter = {
    host: options.host,

    registerRun(input, worker): JoyCodePauseState {
      const state = createInitialJoyCodePauseState(input);
      const key = runScopeKey(state.identity);
      runs.set(key, worker === undefined ? { state } : { state, worker });
      return state;
    },

    getRunStateSync(scope): JoyCodePauseState | undefined {
      return runs.get(runScopeKey(scope))?.state;
    },

    async getRunState(scope): Promise<JoyCodePauseState | undefined> {
      return runs.get(runScopeKey(scope))?.state;
    },

    admitLocalOperation(input): JoyCodePauseTransitionResult {
      const key = runScopeKey(input.scope);
      const entry = runs.get(key);
      if (entry === undefined) return missingRunTransition(input.scope);
      const res = reduceJoyCodePauseState(entry.state, {
        type: 'recordLocalOperation',
        identity: {
          ...entry.state.identity,
          eventSequence: nextSeq(entry.state),
        },
        operation: input.operation,
        atMs: input.atMs,
      });
      entry.state = res.state;
      emit(res.event);
      return res;
    },

    settleLocalOperation(input): JoyCodePauseTransitionResult {
      const key = runScopeKey(input.scope);
      const entry = runs.get(key);
      if (entry === undefined) return missingRunTransition(input.scope);
      const res = reduceJoyCodePauseState(entry.state, {
        type: 'settleLocalOperation',
        identity: {
          ...entry.state.identity,
          eventSequence: nextSeq(entry.state),
        },
        operationId: input.operationId,
        settlement: input.settlement,
        ...(input.durableReceiptId === undefined
          ? {}
          : { durableReceiptId: input.durableReceiptId }),
        settledAtMs: input.settledAtMs,
        safeBoundaryReached: input.safeBoundaryReached,
      });
      entry.state = res.state;
      emit(res.event);
      return res;
    },

    recordExternalJob(input): JoyCodePauseTransitionResult {
      const key = runScopeKey(input.scope);
      const entry = runs.get(key);
      if (entry === undefined) return missingRunTransition(input.scope);
      const res = reduceJoyCodePauseState(entry.state, {
        type: 'recordExternalJob',
        identity: {
          ...entry.state.identity,
          eventSequence: nextSeq(entry.state),
        },
        job: input.job,
        atMs: input.atMs,
      });
      entry.state = res.state;
      emit(res.event);
      return res;
    },

    async requestPause(request: JoyCodePauseRequest): Promise<JoyCodePauseRequestAck> {
      const key = runScopeKey(request);
      const entry = runs.get(key);
      if (entry === undefined) {
        const missing = missingRunTransition(request);
        return Object.freeze({
          status: 'rejected' as const,
          pauseRequestId: request.pauseRequestId,
          state: missing.state,
          reason: 'run_mismatch' as const,
        });
      }
      const res = reduceJoyCodePauseState(entry.state, { type: 'requestPause', request });
      entry.state = res.state;
      emit(res.event);
      if (res.status === 'applied' && entry.worker !== undefined) {
        const attemptIdentity: JoyCodePauseAttemptIdentity = {
          schemaVersion: PAUSE_PROTOCOL_SCHEMA_VERSION,
          projectId: entry.state.identity.projectId,
          projectGeneration: entry.state.identity.projectGeneration,
          sessionId: entry.state.identity.sessionId,
          sessionGeneration: entry.state.identity.sessionGeneration,
          runId: entry.state.identity.runId,
          attemptId: entry.state.identity.attemptId,
          attemptEpoch: entry.state.identity.attemptEpoch,
        };
        await entry.worker.closeAdmission({
          identity: attemptIdentity,
          pauseRequestId: request.pauseRequestId,
          requestedAtMs: request.requestedAtMs,
          settlementDeadlineMs:
            entry.state.wallClockExpirations.pauseSettlementDeadlineMs ??
            request.requestedAtMs + 15_000,
        });
        await entry.worker.abortCooperativeWork({
          identity: attemptIdentity,
          pauseRequestId: request.pauseRequestId,
          abortReads: true,
          abortProviderStream: true,
        });
      }
      return Object.freeze({
        status:
          res.status === 'applied'
            ? ('accepted' as const)
            : res.status === 'idempotent_duplicate'
              ? ('idempotent_duplicate' as const)
              : ('rejected' as const),
        pauseRequestId: request.pauseRequestId,
        state: res.state,
        ...(res.reason === undefined ? {} : { reason: res.reason }),
        ...(res.event === undefined ? {} : { event: res.event }),
      });
    },

    async acknowledgePause(
      input: JoyCodePauseAcknowledgeInput,
    ): Promise<JoyCodePauseTransitionResult> {
      const key = runScopeKey(input);
      const entry = runs.get(key);
      if (entry === undefined) return missingRunTransition(input);
      const res = reduceJoyCodePauseState(entry.state, { type: 'acknowledgePause', input });
      entry.state = res.state;
      emit(res.event);
      return res;
    },

    async beginResume(
      request: JoyCodeResumeRequest,
      authority: JoyCodeResumeAuthoritySnapshot,
    ): Promise<JoyCodeResumeBeginResult> {
      const key = runScopeKey(request);
      const entry = runs.get(key);
      if (entry === undefined) {
        const missing = missingRunTransition(request);
        const validation = validateJoyCodeResumeEligibility(missing.state, request, authority);
        return Object.freeze({
          status: 'rejected' as const,
          resumeRequestId: request.resumeRequestId,
          state: missing.state,
          validation,
          reason: 'run_mismatch' as const,
        });
      }
      const res = reduceJoyCodePauseState(entry.state, {
        type: 'beginResume',
        request,
        authority,
      });
      entry.state = res.state;
      emit(res.event);
      const validation =
        res.validation ?? validateJoyCodeResumeEligibility(entry.state, request, authority);
      return Object.freeze({
        status:
          res.status === 'applied'
            ? ('accepted' as const)
            : res.status === 'idempotent_duplicate'
              ? ('idempotent_duplicate' as const)
              : ('rejected' as const),
        resumeRequestId: request.resumeRequestId,
        state: res.state,
        validation,
        ...(res.reason === undefined ? {} : { reason: res.reason }),
        ...(res.event === undefined ? {} : { event: res.event }),
      });
    },

    async acknowledgeResume(
      input: JoyCodeResumeAcknowledgeInput,
    ): Promise<JoyCodePauseTransitionResult> {
      const key = runScopeKey(input);
      const entry = runs.get(key);
      if (entry === undefined) return missingRunTransition(input);
      const checkpointBefore = entry.state.checkpoint;
      const pendingBefore = entry.state.pendingResume;
      const res = reduceJoyCodePauseState(entry.state, { type: 'acknowledgeResume', input });
      entry.state = res.state;
      emit(res.event);
      if (
        res.status === 'applied' &&
        entry.worker !== undefined &&
        checkpointBefore !== undefined &&
        pendingBefore !== undefined
      ) {
        await entry.worker.resumeAttempt({
          checkpoint: checkpointBefore,
          resumeRequestId: input.resumeRequestId,
          nextAttemptId: input.nextAttemptId,
          nextAttemptEpoch: input.nextAttemptEpoch,
          resumeAction: pendingBefore.resumeAction,
          executePendingEdit: false,
          ...(pendingBefore.steeringInstruction === undefined
            ? {}
            : { steeringInstruction: pendingBefore.steeringInstruction }),
          ...(pendingBefore.retargetContext === undefined
            ? {}
            : { retargetContext: pendingBefore.retargetContext }),
          continuationMode: pendingBefore.continuationMode,
          reusableReadIds: checkpointBefore.reusableReads.map((r) => r.readId),
        });
      }
      return res;
    },

    async rejectResume(input: JoyCodeResumeRejectInput): Promise<JoyCodePauseTransitionResult> {
      const key = runScopeKey(input);
      const entry = runs.get(key);
      if (entry === undefined) return missingRunTransition(input);
      const res = reduceJoyCodePauseState(entry.state, { type: 'rejectResume', input });
      entry.state = res.state;
      emit(res.event);
      return res;
    },

    markResumeAckLost(input): JoyCodePauseTransitionResult {
      const key = runScopeKey(input.scope);
      const entry = runs.get(key);
      if (entry === undefined) return missingRunTransition(input.scope);
      const res = reduceJoyCodePauseState(entry.state, {
        type: 'markResumeAckLost',
        identity: input.scope,
        resumeRequestId: input.resumeRequestId,
        eventSequence: nextSeq(entry.state),
        atMs: input.atMs,
      });
      entry.state = res.state;
      emit(res.event);
      return res;
    },

    async reconcileResume(
      input: JoyCodeResumeReconcileInput,
    ): Promise<JoyCodePauseTransitionResult> {
      const key = runScopeKey(input);
      const entry = runs.get(key);
      if (entry === undefined) return missingRunTransition(input);
      const res = reduceJoyCodePauseState(entry.state, {
        type: 'reconcileResumingUnknown',
        input,
      });
      entry.state = res.state;
      emit(res.event);
      return res;
    },

    evaluateDeadlines(input): JoyCodePauseTransitionResult {
      const key = runScopeKey(input.scope);
      const entry = runs.get(key);
      if (entry === undefined) return missingRunTransition(input.scope);
      const res = reduceJoyCodePauseState(entry.state, {
        type: 'evaluateDeadlines',
        identity: input.scope,
        eventSequence: nextSeq(entry.state),
        nowMs: input.nowMs,
      });
      entry.state = res.state;
      emit(res.event);
      return res;
    },

    terminateRun(input): JoyCodePauseTransitionResult {
      const key = runScopeKey(input.scope);
      const entry = runs.get(key);
      if (entry === undefined) return missingRunTransition(input.scope);
      const res = reduceJoyCodePauseState(entry.state, {
        type: 'terminate',
        identity: input.scope,
        eventSequence: nextSeq(entry.state),
        outcome: input.outcome,
        atMs: input.atMs,
        ...(input.errorCode === undefined ? {} : { errorCode: input.errorCode }),
      });
      entry.state = res.state;
      emit(res.event);
      return res;
    },

    subscribe(listener): () => void {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };

  return adapter;
}

/**
 * Controller-side bridge bound to an authoritative `JoyCodePauseHostAdapter`.
 * Never manufactures cosmetic paused states; every state change reflects host truth.
 */
export function createJoyCodePauseController(options: {
  readonly host: JoyCodePauseHostAdapter;
  readonly scope: JoyCodePauseLookupScope;
  readonly captureClickSnapshot: () => JoyCodeClickContextSnapshot;
  readonly readAuthoritySnapshot: () => JoyCodeResumeAuthoritySnapshot;
  readonly now?: () => number;
}): JoyCodePauseControllerPort {
  const now = options.now ?? (() => Date.now());
  const stateListeners = new Set<(state: JoyCodePauseState) => void>();
  const sentPauseRequests = new Map<string, JoyCodePauseRequest>();

  const requireState = (): JoyCodePauseState => {
    const state = options.host.getRunStateSync(options.scope);
    if (state === undefined) {
      throw new Error(`JOY_PAUSE_RUN_NOT_FOUND:${options.scope.runId}`);
    }
    return state;
  };

  const notifyAll = (): void => {
    const current = options.host.getRunStateSync(options.scope);
    if (current === undefined) return;
    for (const listener of stateListeners) {
      listener(current);
    }
  };

  options.host.subscribe((event) => {
    if (
      event.projectId === options.scope.projectId &&
      event.sessionId === options.scope.sessionId &&
      event.runId === options.scope.runId
    ) {
      notifyAll();
    }
  });

  return {
    getState: requireState,

    captureClickSnapshot: () => options.captureClickSnapshot(),

    async requestPause(pauseRequestId: string): Promise<JoyCodePauseRequestAck> {
      const current = requireState();
      const existing = sentPauseRequests.get(pauseRequestId);
      const request: JoyCodePauseRequest =
        existing ??
        Object.freeze({
          schemaVersion: PAUSE_PROTOCOL_SCHEMA_VERSION,
          projectId: current.identity.projectId,
          projectGeneration: current.identity.projectGeneration,
          sessionId: current.identity.sessionId,
          sessionGeneration: current.identity.sessionGeneration,
          runId: current.identity.runId,
          attemptId: current.identity.attemptId,
          attemptEpoch: current.identity.attemptEpoch,
          eventSequence: current.identity.eventSequence + 1,
          pauseRequestId,
          requestedAtMs: now(),
          clickSnapshot: options.captureClickSnapshot(),
        });
      if (existing === undefined) {
        sentPauseRequests.set(pauseRequestId, request);
      }
      const ack = await options.host.requestPause(request);
      notifyAll();
      return ack;
    },

    validateResume(
      request: JoyCodeResumeRequest,
      authority: JoyCodeResumeAuthoritySnapshot,
    ): JoyCodeResumeValidationResult {
      return validateJoyCodeResumeEligibility(requireState(), request, authority);
    },

    async resume(request: JoyCodeResumeRequest): Promise<JoyCodeResumeBeginResult> {
      const authority = options.readAuthoritySnapshot();
      const result = await options.host.beginResume(request, authority);
      notifyAll();
      return result;
    },

    async reconcileLostResume(resumeRequestId: string): Promise<JoyCodePauseTransitionResult> {
      const current = requireState();
      const outcome = isJoyCodePauseTerminalState(current.status)
        ? ({
            schemaVersion: PAUSE_PROTOCOL_SCHEMA_VERSION,
            projectId: current.identity.projectId,
            projectGeneration: current.identity.projectGeneration,
            sessionId: current.identity.sessionId,
            sessionGeneration: current.identity.sessionGeneration,
            runId: current.identity.runId,
            resumeRequestId,
            eventSequence: current.identity.eventSequence + 1,
            reconciledAtMs: now(),
            outcome: 'confirmed_terminal' as const,
            terminalOutcome: current.status,
          } satisfies JoyCodeResumeReconcileInput)
        : ({
            schemaVersion: PAUSE_PROTOCOL_SCHEMA_VERSION,
            projectId: current.identity.projectId,
            projectGeneration: current.identity.projectGeneration,
            sessionId: current.identity.sessionId,
            sessionGeneration: current.identity.sessionGeneration,
            runId: current.identity.runId,
            resumeRequestId,
            eventSequence: current.identity.eventSequence + 1,
            reconciledAtMs: now(),
            outcome: 'confirmed_paused' as const,
          } satisfies JoyCodeResumeReconcileInput);
      const res = await options.host.reconcileResume(outcome);
      notifyAll();
      return res;
    },

    subscribe(listener: (state: JoyCodePauseState) => void): () => void {
      stateListeners.add(listener);
      return () => {
        stateListeners.delete(listener);
      };
    },
  };
}

export interface HostPauseParityTraceSummary {
  readonly host: PauseHostKind;
  readonly postBarrierDispatchBlocked: boolean;
  readonly unknownMutationBlockedPausedAck: boolean;
  readonly committedReceiptPreserved: boolean;
  readonly lateOutputSuppressed: boolean;
  readonly budgetsPreservedWithoutReset: boolean;
  readonly externalJobRemoteCancelPromised: boolean;
  readonly finalStatus: JoyCodePauseState['status'];
  readonly finalAttemptEpoch: number;
}

export interface DesktopCliPauseParityReport {
  readonly parityMatched: boolean;
  readonly desktop: HostPauseParityTraceSummary;
  readonly cli: HostPauseParityTraceSummary;
  readonly mismatches: readonly string[];
}

/**
 * Qualifies pause barrier, settlement, budget, late-output suppression, and
 * checkpoint parity across both Desktop and CLI host adapters (`CI-1-05`).
 */
export async function runDesktopCliPauseParityQualification(options: {
  readonly clickSnapshot: JoyCodeClickContextSnapshot;
  readonly reusableReads?: readonly JoyCodeReusableReadRef[];
}): Promise<DesktopCliPauseParityReport> {
  const executeForHost = async (hostKind: PauseHostKind): Promise<HostPauseParityTraceSummary> => {
    const baseMs = 1_700_000_000_000;
    const scope: JoyCodePauseLookupScope = {
      schemaVersion: PAUSE_PROTOCOL_SCHEMA_VERSION,
      projectId: 'proj-parity',
      projectGeneration: 1,
      sessionId: 'sess-parity',
      sessionGeneration: 1,
      runId: `run-${hostKind}`,
    };
    const attempt1: JoyCodePauseAttemptIdentity = {
      ...scope,
      attemptId: 'att-1',
      attemptEpoch: 1,
    };
    const worker = createJoyCodePauseWorkerBarrier({
      initialIdentity: attempt1,
      now: () => baseMs + 50,
    });
    const host = createJoyCodePauseHostAdapter({ host: hostKind, now: () => baseMs + 50 });
    host.registerRun(
      {
        identity: { ...attempt1, eventSequence: 0 },
        startedAtMs: baseMs,
        remainingBudgets: {
          remainingToolSteps: 6,
          remainingToolCalls: 12,
          remainingOutputBytes: 32_768,
          remainingRepairAttempts: 2,
          remainingActiveWallTimeMs: 45_000,
        },
        workPhase: 'applying',
      },
      worker,
    );

    const op: JoyCodeLocalOperationRecord = {
      operationId: 'op-trim-1',
      callId: 'call-1',
      toolId: 'propose_timeline',
      mutating: true,
      settlement: 'in_flight',
      safeBoundaryReached: false,
    };
    worker.admitSlotDispatch({ identity: attempt1, slotId: 'slot-1', operation: op });
    host.admitLocalOperation({ scope, operation: op, atMs: baseMs + 10 });

    const externalJob: JoyCodeExternalJobRecord = {
      externalJobId: 'ext-gen-1',
      jobKind: 'image-generation',
      status: 'running',
      remoteCancelPromised: false,
      dedupeKey: 'dedupe-ext-1',
      submittedAtMs: baseMs + 12,
      submittedAttemptId: 'att-1',
    };
    worker.registerExternalJob(attempt1, externalJob);
    host.recordExternalJob({ scope, job: externalJob, atMs: baseMs + 12 });

    // Request pause -> closes admission immediately!
    const pauseAck = await host.requestPause({
      ...attempt1,
      eventSequence: host.getRunStateSync(scope)!.identity.eventSequence + 1,
      pauseRequestId: 'pause-req-1',
      requestedAtMs: baseMs + 20,
      clickSnapshot: options.clickSnapshot,
    });
    const postBarrierWorker = worker.admitSlotDispatch({
      identity: attempt1,
      slotId: 'slot-2',
      operation: { ...op, operationId: 'op-post-barrier' },
    });
    const postBarrierHost = canAdmitJoyCodeOperation(pauseAck.state).allowed;
    const lateOutputSuppressed = !worker.shouldAcceptAttemptOutput(attempt1);

    // Mark local mutation pending_unknown -> MUST block paused acknowledgement!
    host.settleLocalOperation({
      scope,
      operationId: 'op-trim-1',
      settlement: 'pending_unknown',
      settledAtMs: baseMs + 25,
      safeBoundaryReached: false,
    });
    const blockedAck = await host.acknowledgePause({
      ...attempt1,
      eventSequence: host.getRunStateSync(scope)!.identity.eventSequence + 1,
      pauseRequestId: 'pause-req-1',
      checkpointId: 'ckpt-1',
      checkpointRevision: 1,
      settledAtMs: baseMs + 30,
      settledSavedProjectRevision: options.clickSnapshot.savedProjectRevision,
      settledDraftRevision: options.clickSnapshot.draftRevision,
      reusableReads: options.reusableReads ?? [],
      remainingBudgets: host.getRunStateSync(scope)!.remainingBudgets,
      wallClockExpirations: host.getRunStateSync(scope)!.wallClockExpirations,
      continuationCapability: 'public-state-recovery',
    });

    // Reconcile committed write with durable receipt -> now paused acknowledgement succeeds!
    worker.settleSlotOperation({
      identity: attempt1,
      operationId: 'op-trim-1',
      settlement: 'committed',
      durableReceiptId: 'rcpt-trim-1',
      settledAtMs: baseMs + 35,
      safeBoundaryReached: true,
    });
    host.settleLocalOperation({
      scope,
      operationId: 'op-trim-1',
      settlement: 'committed',
      durableReceiptId: 'rcpt-trim-1',
      settledAtMs: baseMs + 35,
      safeBoundaryReached: true,
    });
    const settledStateBeforeAck = host.getRunStateSync(scope)!;
    const elapsedBeforePauseMs = Math.max(
      0,
      baseMs + 40 - settledStateBeforeAck.lastActiveClockTickMs,
    );
    const ackedPause = await host.acknowledgePause({
      ...attempt1,
      eventSequence: settledStateBeforeAck.identity.eventSequence + 1,
      pauseRequestId: 'pause-req-1',
      checkpointId: 'ckpt-1',
      checkpointRevision: 1,
      settledAtMs: baseMs + 40,
      settledSavedProjectRevision: 'rev-after-commit',
      settledDraftRevision: 'draft-after-commit',
      reusableReads: options.reusableReads ?? [],
      remainingBudgets: {
        ...settledStateBeforeAck.remainingBudgets,
        remainingActiveWallTimeMs: Math.max(
          0,
          settledStateBeforeAck.remainingBudgets.remainingActiveWallTimeMs - elapsedBeforePauseMs,
        ),
      },
      wallClockExpirations: settledStateBeforeAck.wallClockExpirations,
      continuationCapability: 'public-state-recovery',
    });

    return Object.freeze({
      host: hostKind,
      postBarrierDispatchBlocked: !postBarrierWorker.admitted && !postBarrierHost,
      unknownMutationBlockedPausedAck:
        blockedAck.status === 'blocked_unsettled_mutations' &&
        blockedAck.state.status === 'pauseRequested',
      committedReceiptPreserved: ackedPause.state.knownReceiptIds.includes('rcpt-trim-1'),
      lateOutputSuppressed,
      budgetsPreservedWithoutReset:
        ackedPause.state.remainingBudgets.remainingToolSteps === 6 &&
        ackedPause.state.remainingBudgets.remainingToolCalls === 12,
      externalJobRemoteCancelPromised: ackedPause.state.externalJobs.some(
        (j) => (j.remoteCancelPromised as boolean) === true,
      ),
      finalStatus: ackedPause.state.status,
      finalAttemptEpoch: ackedPause.state.identity.attemptEpoch,
    });
  };

  const desktop = await executeForHost('desktop');
  const cli = await executeForHost('cli');
  const mismatches: string[] = [];
  const keys: (keyof Omit<HostPauseParityTraceSummary, 'host'>)[] = [
    'postBarrierDispatchBlocked',
    'unknownMutationBlockedPausedAck',
    'committedReceiptPreserved',
    'lateOutputSuppressed',
    'budgetsPreservedWithoutReset',
    'externalJobRemoteCancelPromised',
    'finalStatus',
    'finalAttemptEpoch',
  ];
  for (const key of keys) {
    if (desktop[key] !== cli[key]) {
      mismatches.push(
        `Mismatch on ${key}: desktop=${String(desktop[key])} cli=${String(cli[key])}`,
      );
    }
  }
  return Object.freeze({
    parityMatched:
      mismatches.length === 0 &&
      desktop.postBarrierDispatchBlocked &&
      desktop.unknownMutationBlockedPausedAck &&
      desktop.committedReceiptPreserved &&
      desktop.lateOutputSuppressed &&
      desktop.budgetsPreservedWithoutReset &&
      !desktop.externalJobRemoteCancelPromised &&
      desktop.finalStatus === 'paused',
    desktop,
    cli,
    mismatches: Object.freeze(mismatches),
  });
}
