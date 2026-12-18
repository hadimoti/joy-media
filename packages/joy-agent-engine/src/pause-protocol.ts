import { z } from 'zod';
import { JOY_AGENT_ERROR_CODES, type JoyAgentErrorCode } from './contracts.js';

/** Frozen schema version for the JOY Code resumable pause & checkpoint protocol. */
export const PAUSE_PROTOCOL_SCHEMA_VERSION = 1 as const;

/** Hard serialized UTF-8 byte ceiling for pause snapshots, checkpoints, and commands. */
export const JOY_CODE_PAUSE_MAX_BYTES = 128 * 1024;

/** Authoritative non-terminal lifecycle states for contextual pause/resume. */
export const JOY_CODE_PAUSE_ACTIVE_STATES = [
  'running',
  'pauseRequested',
  'paused',
  'resuming',
  'resuming_unknown',
] as const;
export type JoyCodePauseActiveState = (typeof JOY_CODE_PAUSE_ACTIVE_STATES)[number];

/** Separate terminal outcomes. Pause NEVER routes through `cancelled`. */
export const JOY_CODE_PAUSE_TERMINAL_OUTCOMES = [
  'completed',
  'failed',
  'cancelled',
  'interrupted',
  'expired',
] as const;
export type JoyCodePauseTerminalOutcome = (typeof JOY_CODE_PAUSE_TERMINAL_OUTCOMES)[number];

export const JOY_CODE_PAUSE_LIFECYCLE_STATES = [
  ...JOY_CODE_PAUSE_ACTIVE_STATES,
  ...JOY_CODE_PAUSE_TERMINAL_OUTCOMES,
] as const;
export type JoyCodePauseLifecycleState = (typeof JOY_CODE_PAUSE_LIFECYCLE_STATES)[number];

/** Public work phase inside a logical run, orthogonal to pause/resume admission state. */
export const JOY_CODE_PAUSE_WORK_PHASES = [
  'idle',
  'planning',
  'reading',
  'streaming',
  'awaitingApproval',
  'applying',
  'verifying',
] as const;
export type JoyCodePauseWorkPhase = (typeof JOY_CODE_PAUSE_WORK_PHASES)[number];

/** Per-operation local mutation settlement outcomes. */
export const JOY_CODE_LOCAL_OPERATION_SETTLEMENTS = [
  'in_flight',
  'committed',
  'retired',
  'pending_unknown',
] as const;
export type JoyCodeLocalOperationSettlement = (typeof JOY_CODE_LOCAL_OPERATION_SETTLEMENTS)[number];

/** Separately owned external async jobs (e.g. PA-Q generation jobs) unaffected by local pause. */
export const JOY_CODE_EXTERNAL_JOB_KINDS = [
  'image-generation',
  'video-generation',
  'audio-generation',
  'stock-download',
  'external-async',
] as const;
export type JoyCodeExternalJobKind = (typeof JOY_CODE_EXTERNAL_JOB_KINDS)[number];

export const JOY_CODE_EXTERNAL_JOB_STATUSES = [
  'submitted',
  'running',
  'completed',
  'failed',
  'unknown',
] as const;
export type JoyCodeExternalJobStatus = (typeof JOY_CODE_EXTERNAL_JOB_STATUSES)[number];

export const JOY_CODE_CONTINUATION_CAPABILITIES = [
  'private-provider-continuation',
  'public-state-recovery',
] as const;
export type JoyCodeContinuationCapability = (typeof JOY_CODE_CONTINUATION_CAPABILITIES)[number];

export const JOY_CODE_PROPOSAL_INVALIDATION_REASONS = [
  'project_revision_changed',
  'draft_revision_changed',
  'target_changed',
  'target_deleted',
  'target_locked',
  'intent_changing_steering',
  'approval_expired',
  'retargeted',
] as const;
export type JoyCodeProposalInvalidationReason =
  (typeof JOY_CODE_PROPOSAL_INVALIDATION_REASONS)[number];

export const JOY_CODE_RESUME_ACTION_KINDS = [
  'continue_execution',
  'return_to_awaiting_approval',
  'replan_required',
  'replan_with_steering',
] as const;
export type JoyCodeResumeActionKind = (typeof JOY_CODE_RESUME_ACTION_KINDS)[number];

export const JOY_CODE_PAUSE_REJECTION_REASONS = [
  'invalid_payload',
  'project_mismatch',
  'stale_project_generation',
  'project_generation_mismatch',
  'session_mismatch',
  'stale_session_generation',
  'session_generation_mismatch',
  'run_mismatch',
  'attempt_mismatch',
  'stale_attempt_epoch',
  'attempt_epoch_mismatch',
  'stale_event_sequence',
  'request_id_conflict',
  'checkpoint_cas_mismatch',
  'checkpoint_expired',
  'pause_request_mismatch',
  'resume_request_mismatch',
  'invalid_transition',
  'run_already_terminal',
  'admission_closed',
  'unsettled_local_operations',
  'budget_reset_forbidden',
  'budget_exhausted',
  'credentials_expired',
  'permission_denied',
  'duplicate_external_job',
  'duplicate_receipt_id',
  'target_deleted',
  'target_locked',
  'reconciliation_required',
  'operation_not_found',
  'operation_already_recorded',
  'invalid_next_attempt',
  'clock_regression',
] as const;
export type JoyCodePauseRejectionReason = (typeof JOY_CODE_PAUSE_REJECTION_REASONS)[number];

export const DEFAULT_JOY_CODE_PAUSE_DEADLINES = Object.freeze({
  pauseSettlementMs: 15_000,
  resumeAckMs: 15_000,
  checkpointTtlMs: 3_600_000,
});

const encoder = new TextEncoder();
const byteLength = (text: string): number => encoder.encode(text).byteLength;

const schemaVersionLiteral = z.literal(PAUSE_PROTOCOL_SCHEMA_VERSION);
const safeId = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/);
const positiveInt = z.number().int().min(1).max(1_000_000_000);
const nonNegativeInt = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const boundedCount = z.number().int().min(0).max(1_000_000_000);
const boundedText = (maxBytes: number) =>
  z
    .string()
    .max(maxBytes)
    .refine((value) => byteLength(value) <= maxBytes, {
      message: `Text exceeds ${maxBytes} UTF-8 bytes`,
    });

/**
 * Authoritative run/session/project identity with monotonic generations,
 * attempt epoch, and event sequence (CI-1-01-C01).
 */
export const JoyCodePauseIdentitySchema = z
  .strictObject({
    schemaVersion: schemaVersionLiteral,
    projectId: safeId,
    projectGeneration: positiveInt,
    sessionId: safeId,
    sessionGeneration: positiveInt,
    runId: safeId,
    attemptId: safeId,
    attemptEpoch: positiveInt,
    eventSequence: boundedCount,
  })
  .readonly();
export type JoyCodePauseIdentity = z.infer<typeof JoyCodePauseIdentitySchema>;

/** Lookup scope for host queries bound to project/session generations and logical run ID. */
export const JoyCodePauseLookupScopeSchema = z
  .strictObject({
    schemaVersion: schemaVersionLiteral,
    projectId: safeId,
    projectGeneration: positiveInt,
    sessionId: safeId,
    sessionGeneration: positiveInt,
    runId: safeId,
  })
  .readonly();
export type JoyCodePauseLookupScope = z.infer<typeof JoyCodePauseLookupScopeSchema>;

/** Worker-facing attempt identity without mutable sequence counter. */
export const JoyCodePauseAttemptIdentitySchema = z
  .strictObject({
    schemaVersion: schemaVersionLiteral,
    projectId: safeId,
    projectGeneration: positiveInt,
    sessionId: safeId,
    sessionGeneration: positiveInt,
    runId: safeId,
    attemptId: safeId,
    attemptEpoch: positiveInt,
  })
  .readonly();
export type JoyCodePauseAttemptIdentity = z.infer<typeof JoyCodePauseAttemptIdentitySchema>;

/**
 * Synchronous single-sample playhead provenance.
 * Unavailable playheads carry an explicit reason and NEVER invent `0` or derived frame indices.
 */
export const JoyCodePlayheadSampleSchema = z
  .discriminatedUnion('status', [
    z
      .strictObject({
        status: z.literal('available'),
        playheadUs: nonNegativeInt,
        fpsNumerator: positiveInt,
        fpsDenominator: positiveInt,
        frameIndex: nonNegativeInt,
        canonicalFrameStartUs: nonNegativeInt,
        displayTimecode: boundedText(64),
        timecodeConvention: z.enum(['smpte-ndf', 'smpte-df', 'frames', 'seconds-ms']),
        transportState: z.enum(['playing', 'paused']),
      })
      .superRefine((value, ctx) => {
        if (value.canonicalFrameStartUs > value.playheadUs) {
          ctx.addIssue({
            code: 'custom',
            message: 'canonicalFrameStartUs cannot exceed playheadUs',
          });
        }
      })
      .readonly(),
    z
      .strictObject({
        status: z.literal('unavailable'),
        reason: z.enum([
          'no-active-sequence',
          'unloaded-timeline',
          'headless-context',
          'clock-unverified',
          'unknown',
        ]),
        transportState: z.enum(['playing', 'paused', 'unknown']),
      })
      .readonly(),
  ])
  .readonly();
export type JoyCodePlayheadSample = z.infer<typeof JoyCodePlayheadSampleSchema>;

/**
 * Explicit source-time provenance. Only populated when a verified mapping exists;
 * missing facts stay explicitly unavailable rather than inventing `0`.
 */
export const JoyCodeSourceTimeSchema = z
  .discriminatedUnion('status', [
    z
      .strictObject({
        status: z.literal('available'),
        sourceTimeUs: nonNegativeInt,
        mappingConfidence: z.enum(['verified-exact', 'verified-retimed']),
        mediaAssetId: safeId,
      })
      .readonly(),
    z
      .strictObject({
        status: z.literal('unavailable'),
        reason: z.enum([
          'playhead-unavailable',
          'no-selected-clip',
          'unmapped-generator',
          'unverified-mapping',
          'unknown',
        ]),
      })
      .readonly(),
  ])
  .readonly();
export type JoyCodeSourceTime = z.infer<typeof JoyCodeSourceTimeSchema>;

/** Stable target identity including nested occurrence path so duplicated assets stay unambiguous. */
export const JoyCodeTargetOccurrenceSchema = z
  .strictObject({
    objectId: safeId,
    kind: z.enum([
      'clip',
      'track',
      'effect',
      'keyframe',
      'caption',
      'scene-node',
      'asset',
      'sequence',
      'project',
    ]),
    occurrencePath: z.array(safeId).min(1).max(32).readonly(),
    trackId: safeId.optional(),
    effectInstanceId: safeId.optional(),
    propertyBinding: safeId.optional(),
    keyframeId: safeId.optional(),
  })
  .readonly();
export type JoyCodeTargetOccurrence = z.infer<typeof JoyCodeTargetOccurrenceSchema>;

export const JoyCodeSelectedRangeSchema = z
  .strictObject({
    startUs: nonNegativeInt,
    endUs: nonNegativeInt,
    scope: z.enum(['composition', 'local']),
  })
  .superRefine((value, ctx) => {
    if (value.endUs < value.startUs) {
      ctx.addIssue({ code: 'custom', message: 'selectedRange.endUs cannot precede startUs' });
    }
  })
  .readonly();
export type JoyCodeSelectedRange = z.infer<typeof JoyCodeSelectedRangeSchema>;

/** User selection & active editor surface captured separately from agent operation targets. */
export const JoyCodeSelectionAndLocationSchema = z
  .strictObject({
    selectedTargets: z.array(JoyCodeTargetOccurrenceSchema).max(64).readonly(),
    primaryTarget: JoyCodeTargetOccurrenceSchema.optional(),
    activeSurface: safeId,
    activeTool: safeId.optional(),
    activeRoute: boundedText(256).optional(),
    visibleSemanticAnchor: safeId.optional(),
    selectedRange: JoyCodeSelectedRangeSchema.optional(),
  })
  .readonly();
export type JoyCodeSelectionAndLocation = z.infer<typeof JoyCodeSelectionAndLocationSchema>;

export const JoyCodePreparedProposalRefSchema = z
  .strictObject({
    proposalId: safeId,
    proposalHash: safeId,
    baseRevision: safeId,
    approvalId: safeId.optional(),
    approvalPending: z.boolean(),
  })
  .readonly();
export type JoyCodePreparedProposalRef = z.infer<typeof JoyCodePreparedProposalRefSchema>;

/**
 * Operational summary of the agent work being interrupted.
 * Strict object schema forbids raw filesystem paths, credentials, and private reasoning.
 */
export const JoyCodeInterruptedWorkSchema = z
  .strictObject({
    publicTaskSummary: boundedText(512),
    operationOrToolName: safeId.optional(),
    agentTargetIds: z.array(safeId).max(64).readonly(),
    agentTargetOccurrencePath: z.array(safeId).min(1).max(32).readonly().optional(),
    workPhase: z.enum(JOY_CODE_PAUSE_WORK_PHASES),
    activeCallIds: z.array(safeId).max(32).readonly(),
    preparedProposal: JoyCodePreparedProposalRefSchema.optional(),
    lastCompletedEventSeq: boundedCount,
    knownReceiptIds: z.array(safeId).max(64).readonly(),
  })
  .readonly();
export type JoyCodeInterruptedWork = z.infer<typeof JoyCodeInterruptedWorkSchema>;

/**
 * Immutable click-time context snapshot captured synchronously when Pause is invoked.
 * Kept strictly separate from settled checkpoint state so manual edits or commits winning
 * the settlement race never rewrite the original interruption record.
 */
export const JoyCodeClickContextSnapshotSchema = z
  .strictObject({
    schemaVersion: schemaVersionLiteral,
    snapshotId: safeId,
    capturedAtMs: nonNegativeInt,
    savedProjectRevision: safeId,
    draftRevision: safeId,
    compositionId: safeId.optional(),
    playhead: JoyCodePlayheadSampleSchema,
    sourceTime: JoyCodeSourceTimeSchema,
    userSelection: JoyCodeSelectionAndLocationSchema,
    interruptedWork: JoyCodeInterruptedWorkSchema,
    contextRevision: positiveInt,
  })
  .superRefine((value, ctx) => {
    if (value.playhead.status === 'unavailable' && value.sourceTime.status === 'available') {
      ctx.addIssue({
        code: 'custom',
        message: 'sourceTime must remain unavailable when playhead is unavailable',
      });
    }
  })
  .readonly();
export type JoyCodeClickContextSnapshot = z.infer<typeof JoyCodeClickContextSnapshotSchema>;

/** Tracked local operation record for pre-checkpoint settlement enforcement. */
export const JoyCodeLocalOperationRecordSchema = z
  .strictObject({
    operationId: safeId,
    callId: safeId,
    toolId: safeId,
    mutating: z.boolean(),
    settlement: z.enum(JOY_CODE_LOCAL_OPERATION_SETTLEMENTS),
    durableReceiptId: safeId.optional(),
    settledAtMs: nonNegativeInt.optional(),
    safeBoundaryReached: z.boolean(),
  })
  .superRefine((value, ctx) => {
    if (value.settlement === 'committed' && value.durableReceiptId === undefined) {
      ctx.addIssue({
        code: 'custom',
        message: 'committed local operation requires durableReceiptId',
      });
    }
    if (value.settlement !== 'committed' && value.durableReceiptId !== undefined) {
      ctx.addIssue({
        code: 'custom',
        message: 'durableReceiptId is only permitted on committed local operations',
      });
    }
    if (
      (value.settlement === 'committed' || value.settlement === 'retired') &&
      !value.safeBoundaryReached
    ) {
      ctx.addIssue({
        code: 'custom',
        message: 'settled local operation must report safeBoundaryReached=true',
      });
    }
  })
  .readonly();
export type JoyCodeLocalOperationRecord = z.infer<typeof JoyCodeLocalOperationRecordSchema>;

/**
 * Only definitively settled local operations (`committed` with durable receipt ID or
 * `retired`/proved not applied) may appear inside an acknowledged `paused` checkpoint.
 */
export const JoyCodeSettledLocalOperationSchema = z
  .discriminatedUnion('settlement', [
    z
      .strictObject({
        operationId: safeId,
        callId: safeId,
        toolId: safeId,
        mutating: z.boolean(),
        settlement: z.literal('committed'),
        durableReceiptId: safeId,
        settledAtMs: nonNegativeInt,
        safeBoundaryReached: z.literal(true),
      })
      .readonly(),
    z
      .strictObject({
        operationId: safeId,
        callId: safeId,
        toolId: safeId,
        mutating: z.boolean(),
        settlement: z.literal('retired'),
        settledAtMs: nonNegativeInt,
        safeBoundaryReached: z.literal(true),
      })
      .readonly(),
  ])
  .readonly();
export type JoyCodeSettledLocalOperation = z.infer<typeof JoyCodeSettledLocalOperationSchema>;

/**
 * External async job record (e.g., submitted PA-Q media generation job).
 * Explicitly forbids promising remote cancellation (`remoteCancelPromised: false`)
 * and carries a stable `dedupeKey` to prevent duplicate scheduling on resume.
 */
export const JoyCodeExternalJobRecordSchema = z
  .strictObject({
    externalJobId: safeId,
    providerJobId: safeId.optional(),
    jobKind: z.enum(JOY_CODE_EXTERNAL_JOB_KINDS),
    status: z.enum(JOY_CODE_EXTERNAL_JOB_STATUSES),
    remoteCancelPromised: z.literal(false),
    dedupeKey: safeId,
    submittedAtMs: nonNegativeInt,
    submittedAttemptId: safeId,
  })
  .readonly();
export type JoyCodeExternalJobRecord = z.infer<typeof JoyCodeExternalJobRecordSchema>;

/** Independent read result reusable across resume only if revisions still match. */
export const JoyCodeReusableReadRefSchema = z
  .strictObject({
    readId: safeId,
    toolId: safeId,
    targetIds: z.array(safeId).max(64).readonly(),
    projectRevision: safeId,
    draftRevision: safeId,
    digest: safeId,
  })
  .readonly();
export type JoyCodeReusableReadRef = z.infer<typeof JoyCodeReusableReadRefSchema>;

/** Active-execution budgets suspended during pause and restored without resetting limits. */
export const JoyCodeActiveExecutionBudgetSchema = z
  .strictObject({
    remainingToolSteps: boundedCount,
    remainingToolCalls: boundedCount,
    remainingOutputBytes: boundedCount,
    remainingRepairAttempts: boundedCount,
    remainingActiveWallTimeMs: nonNegativeInt,
    remainingSpendingMicrodollars: nonNegativeInt.optional(),
  })
  .readonly();
export type JoyCodeActiveExecutionBudget = z.infer<typeof JoyCodeActiveExecutionBudgetSchema>;

/** Separate wall-clock deadlines that continue ticking while intentionally paused. */
export const JoyCodeWallClockExpirationsSchema = z
  .strictObject({
    pauseSettlementDeadlineMs: nonNegativeInt.optional(),
    resumeAckDeadlineMs: nonNegativeInt.optional(),
    checkpointExpiresAtMs: nonNegativeInt.optional(),
    approvalExpiresAtMs: nonNegativeInt.optional(),
    credentialExpiresAtMs: nonNegativeInt.optional(),
    providerContinuationExpiresAtMs: nonNegativeInt.optional(),
  })
  .readonly();
export type JoyCodeWallClockExpirations = z.infer<typeof JoyCodeWallClockExpirationsSchema>;

export const JoyCodePendingApprovalRefSchema = z
  .strictObject({
    approvalId: safeId,
    proposalId: safeId,
    proposalHash: safeId,
    baseRevision: safeId,
    expiresAtMs: nonNegativeInt.optional(),
  })
  .readonly();
export type JoyCodePendingApprovalRef = z.infer<typeof JoyCodePendingApprovalRefSchema>;

/**
 * Authoritative settled checkpoint emitted only after admission is closed and
 * every admitted local operation has definitively settled (`committed` or `retired`).
 */
export const JoyCodeSafeCheckpointSchema = z
  .strictObject({
    schemaVersion: schemaVersionLiteral,
    checkpointId: safeId,
    checkpointRevision: positiveInt,
    pauseRequestId: safeId,
    identity: JoyCodePauseIdentitySchema,
    settledAtMs: nonNegativeInt,
    settledSavedProjectRevision: safeId,
    settledDraftRevision: safeId,
    workPhaseAtPause: z.enum(JOY_CODE_PAUSE_WORK_PHASES),
    clickSnapshot: JoyCodeClickContextSnapshotSchema,
    settledOperations: z.array(JoyCodeSettledLocalOperationSchema).max(128).readonly(),
    pendingExternalJobs: z.array(JoyCodeExternalJobRecordSchema).max(64).readonly(),
    reusableReads: z.array(JoyCodeReusableReadRefSchema).max(64).readonly(),
    remainingBudgets: JoyCodeActiveExecutionBudgetSchema,
    wallClockExpirations: JoyCodeWallClockExpirationsSchema,
    continuationCapability: z.enum(JOY_CODE_CONTINUATION_CAPABILITIES),
    pendingApproval: JoyCodePendingApprovalRefSchema.optional(),
  })
  .readonly();
export type JoyCodeSafeCheckpoint = z.infer<typeof JoyCodeSafeCheckpointSchema>;

export const JoyCodePauseRequestSchema = z
  .strictObject({
    schemaVersion: schemaVersionLiteral,
    projectId: safeId,
    projectGeneration: positiveInt,
    sessionId: safeId,
    sessionGeneration: positiveInt,
    runId: safeId,
    attemptId: safeId,
    attemptEpoch: positiveInt,
    eventSequence: boundedCount,
    pauseRequestId: safeId,
    requestedAtMs: nonNegativeInt,
    clickSnapshot: JoyCodeClickContextSnapshotSchema,
    pauseSettlementDeadlineMs: nonNegativeInt.optional(),
  })
  .readonly();
export type JoyCodePauseRequest = z.infer<typeof JoyCodePauseRequestSchema>;

export const JoyCodePauseAcknowledgeInputSchema = z
  .strictObject({
    schemaVersion: schemaVersionLiteral,
    projectId: safeId,
    projectGeneration: positiveInt,
    sessionId: safeId,
    sessionGeneration: positiveInt,
    runId: safeId,
    attemptId: safeId,
    attemptEpoch: positiveInt,
    eventSequence: boundedCount,
    pauseRequestId: safeId,
    checkpointId: safeId,
    checkpointRevision: positiveInt,
    settledAtMs: nonNegativeInt,
    settledSavedProjectRevision: safeId,
    settledDraftRevision: safeId,
    reusableReads: z.array(JoyCodeReusableReadRefSchema).max(64).readonly(),
    remainingBudgets: JoyCodeActiveExecutionBudgetSchema,
    wallClockExpirations: JoyCodeWallClockExpirationsSchema,
    continuationCapability: z.enum(JOY_CODE_CONTINUATION_CAPABILITIES),
    pendingApproval: JoyCodePendingApprovalRefSchema.optional(),
  })
  .readonly();
export type JoyCodePauseAcknowledgeInput = z.infer<typeof JoyCodePauseAcknowledgeInputSchema>;

export const JoyCodeRetargetContextSchema = z
  .strictObject({
    targetId: safeId,
    occurrencePath: z.array(safeId).min(1).max(32).readonly(),
    contextRevision: positiveInt,
  })
  .readonly();
export type JoyCodeRetargetContext = z.infer<typeof JoyCodeRetargetContextSchema>;

export const JoyCodeResumeRequestSchema = z
  .strictObject({
    schemaVersion: schemaVersionLiteral,
    projectId: safeId,
    projectGeneration: positiveInt,
    sessionId: safeId,
    sessionGeneration: positiveInt,
    runId: safeId,
    eventSequence: boundedCount,
    resumeRequestId: safeId,
    expectedCheckpointId: safeId,
    expectedCheckpointRevision: positiveInt,
    expectedPausedAttemptEpoch: positiveInt,
    requestedAtMs: nonNegativeInt,
    steeringInstruction: boundedText(24_000).optional(),
    steeringChangesIntent: z.boolean().optional(),
    retargetContext: JoyCodeRetargetContextSchema.optional(),
    candidateExternalJobDedupeKeys: z.array(safeId).max(64).readonly().optional(),
    allowReplanOnTargetConflict: z.boolean().optional(),
    resumeAckDeadlineMs: nonNegativeInt.optional(),
  })
  .readonly();
export type JoyCodeResumeRequest = z.infer<typeof JoyCodeResumeRequestSchema>;

export const JoyCodeTargetAuthorityStatusSchema = z
  .strictObject({
    targetId: safeId,
    exists: z.boolean(),
    locked: z.boolean(),
    occurrencePathChanged: z.boolean().optional(),
  })
  .readonly();
export type JoyCodeTargetAuthorityStatus = z.infer<typeof JoyCodeTargetAuthorityStatusSchema>;

export const JoyCodeResumeAuthoritySnapshotSchema = z
  .strictObject({
    schemaVersion: schemaVersionLiteral,
    projectId: safeId,
    projectGeneration: positiveInt,
    sessionId: safeId,
    sessionGeneration: positiveInt,
    currentSavedProjectRevision: safeId,
    currentDraftRevision: safeId,
    nowMs: nonNegativeInt,
    targetStatuses: z.array(JoyCodeTargetAuthorityStatusSchema).max(64).readonly(),
    hasWritePermission: z.boolean(),
    hasValidCredentials: z.boolean(),
    providerContinuationValid: z.boolean(),
    pendingReceiptIds: z.array(safeId).max(64).readonly().optional(),
  })
  .readonly();
export type JoyCodeResumeAuthoritySnapshot = z.infer<typeof JoyCodeResumeAuthoritySnapshotSchema>;

export const JoyCodeResumeAcknowledgeInputSchema = z
  .strictObject({
    schemaVersion: schemaVersionLiteral,
    projectId: safeId,
    projectGeneration: positiveInt,
    sessionId: safeId,
    sessionGeneration: positiveInt,
    runId: safeId,
    resumeRequestId: safeId,
    nextAttemptId: safeId,
    nextAttemptEpoch: positiveInt,
    eventSequence: boundedCount,
    acknowledgedAtMs: nonNegativeInt,
    remainingBudgets: JoyCodeActiveExecutionBudgetSchema,
    continuationCapability: z.enum(JOY_CODE_CONTINUATION_CAPABILITIES).optional(),
  })
  .readonly();
export type JoyCodeResumeAcknowledgeInput = z.infer<typeof JoyCodeResumeAcknowledgeInputSchema>;

export const JoyCodeResumeRejectInputSchema = z
  .strictObject({
    schemaVersion: schemaVersionLiteral,
    projectId: safeId,
    projectGeneration: positiveInt,
    sessionId: safeId,
    sessionGeneration: positiveInt,
    runId: safeId,
    resumeRequestId: safeId,
    eventSequence: boundedCount,
    rejectedAtMs: nonNegativeInt,
    reason: z.enum(JOY_CODE_PAUSE_REJECTION_REASONS),
  })
  .readonly();
export type JoyCodeResumeRejectInput = z.infer<typeof JoyCodeResumeRejectInputSchema>;

export const JoyCodeResumeReconcileInputSchema = z
  .discriminatedUnion('outcome', [
    z
      .strictObject({
        schemaVersion: schemaVersionLiteral,
        projectId: safeId,
        projectGeneration: positiveInt,
        sessionId: safeId,
        sessionGeneration: positiveInt,
        runId: safeId,
        resumeRequestId: safeId,
        eventSequence: boundedCount,
        reconciledAtMs: nonNegativeInt,
        outcome: z.literal('confirmed_running'),
        nextAttemptId: safeId,
        nextAttemptEpoch: positiveInt,
        remainingBudgets: JoyCodeActiveExecutionBudgetSchema,
      })
      .readonly(),
    z
      .strictObject({
        schemaVersion: schemaVersionLiteral,
        projectId: safeId,
        projectGeneration: positiveInt,
        sessionId: safeId,
        sessionGeneration: positiveInt,
        runId: safeId,
        resumeRequestId: safeId,
        eventSequence: boundedCount,
        reconciledAtMs: nonNegativeInt,
        outcome: z.literal('confirmed_paused'),
      })
      .readonly(),
    z
      .strictObject({
        schemaVersion: schemaVersionLiteral,
        projectId: safeId,
        projectGeneration: positiveInt,
        sessionId: safeId,
        sessionGeneration: positiveInt,
        runId: safeId,
        resumeRequestId: safeId,
        eventSequence: boundedCount,
        reconciledAtMs: nonNegativeInt,
        outcome: z.literal('confirmed_terminal'),
        terminalOutcome: z.enum(JOY_CODE_PAUSE_TERMINAL_OUTCOMES),
        errorCode: z.enum(JOY_AGENT_ERROR_CODES).optional(),
      })
      .readonly(),
  ])
  .readonly();
export type JoyCodeResumeReconcileInput = z.infer<typeof JoyCodeResumeReconcileInputSchema>;

/**
 * Bounded public lifecycle event. References snapshots and checkpoints by opaque ID
 * and safe summary rather than dumping private or bulky context payloads.
 */
export const JoyCodePauseLifecycleEventSchema = z
  .strictObject({
    schemaVersion: schemaVersionLiteral,
    projectId: safeId,
    projectGeneration: positiveInt,
    sessionId: safeId,
    sessionGeneration: positiveInt,
    runId: safeId,
    attemptId: safeId,
    attemptEpoch: positiveInt,
    eventSequence: boundedCount,
    atMs: nonNegativeInt,
    state: z.enum(JOY_CODE_PAUSE_LIFECYCLE_STATES),
    admissionOpen: z.boolean(),
    workPhase: z.enum(JOY_CODE_PAUSE_WORK_PHASES),
    pauseRequestId: safeId.optional(),
    snapshotId: safeId.optional(),
    checkpointId: safeId.optional(),
    checkpointRevision: positiveInt.optional(),
    resumeRequestId: safeId.optional(),
    summary: boundedText(256),
  })
  .readonly();
export type JoyCodePauseLifecycleEvent = z.infer<typeof JoyCodePauseLifecycleEventSchema>;

export interface JoyCodePendingResumeState {
  readonly resumeRequestId: string;
  readonly expectedCheckpointId: string;
  readonly expectedCheckpointRevision: number;
  readonly requestedAtMs: number;
  readonly resumeAckDeadlineMs: number;
  readonly steeringInstruction?: string;
  readonly hasSteeringInstruction: boolean;
  readonly resumeAction: JoyCodeResumeActionKind;
  readonly executePendingEdit: false;
  readonly preparedProposalInvalidated: boolean;
  readonly approvalInvalidated: boolean;
  readonly proposalInvalidationReasons: readonly JoyCodeProposalInvalidationReason[];
  readonly continuationMode: JoyCodeContinuationCapability;
  readonly retargetContext?: JoyCodeRetargetContext;
}

export interface JoyCodeRequestLedgerEntry {
  readonly kind: 'pause' | 'resume';
  readonly requestId: string;
  readonly fingerprint: string;
  readonly recordedAtMs: number;
}

export interface JoyCodePauseState {
  readonly schemaVersion: typeof PAUSE_PROTOCOL_SCHEMA_VERSION;
  readonly identity: JoyCodePauseIdentity;
  readonly status: JoyCodePauseLifecycleState;
  readonly admissionOpen: boolean;
  readonly workPhase: JoyCodePauseWorkPhase;
  readonly activeClockRunning: boolean;
  readonly lastActiveClockTickMs: number;
  readonly remainingBudgets: JoyCodeActiveExecutionBudget;
  readonly wallClockExpirations: JoyCodeWallClockExpirations;
  readonly localOperations: readonly JoyCodeLocalOperationRecord[];
  readonly externalJobs: readonly JoyCodeExternalJobRecord[];
  readonly knownReceiptIds: readonly string[];
  readonly activePauseRequestId?: string;
  readonly activeClickSnapshot?: JoyCodeClickContextSnapshot;
  readonly checkpoint?: JoyCodeSafeCheckpoint;
  readonly pendingResume?: JoyCodePendingResumeState;
  readonly preservedClickSnapshots: readonly JoyCodeClickContextSnapshot[];
  readonly appliedSteeringRequestIds: readonly string[];
  readonly requestLedger: readonly JoyCodeRequestLedgerEntry[];
  readonly unresolvedOperationIds: readonly string[];
  readonly terminalErrorCode?: JoyAgentErrorCode;
  readonly lastRejectionReason?: JoyCodePauseRejectionReason;
}

export interface JoyCodeResumeValidationResult {
  readonly eligible: boolean;
  readonly hardBlockers: readonly JoyCodePauseRejectionReason[];
  readonly resumeAction: JoyCodeResumeActionKind;
  readonly executePendingEdit: false;
  readonly preparedProposalInvalidated: boolean;
  readonly approvalInvalidated: boolean;
  readonly proposalInvalidationReasons: readonly JoyCodeProposalInvalidationReason[];
  readonly reusableReadIds: readonly string[];
  readonly invalidatedReadIds: readonly string[];
  readonly continuationMode: JoyCodeContinuationCapability;
  readonly duplicateExternalJobDedupeKeys: readonly string[];
  readonly preservedClickSnapshot?: JoyCodeClickContextSnapshot;
}

export type JoyCodePauseAction =
  | { readonly type: 'requestPause'; readonly request: JoyCodePauseRequest }
  | {
      readonly type: 'recordLocalOperation';
      readonly identity: JoyCodePauseIdentity;
      readonly operation: JoyCodeLocalOperationRecord;
      readonly atMs: number;
    }
  | {
      readonly type: 'settleLocalOperation';
      readonly identity: JoyCodePauseIdentity;
      readonly operationId: string;
      readonly settlement: Exclude<JoyCodeLocalOperationSettlement, 'in_flight'>;
      readonly durableReceiptId?: string;
      readonly settledAtMs: number;
      readonly safeBoundaryReached: boolean;
    }
  | {
      readonly type: 'recordExternalJob';
      readonly identity: JoyCodePauseIdentity;
      readonly job: JoyCodeExternalJobRecord;
      readonly atMs: number;
    }
  | {
      readonly type: 'acknowledgePause';
      readonly input: JoyCodePauseAcknowledgeInput;
    }
  | {
      readonly type: 'beginResume';
      readonly request: JoyCodeResumeRequest;
      readonly authority: JoyCodeResumeAuthoritySnapshot;
    }
  | {
      readonly type: 'acknowledgeResume';
      readonly input: JoyCodeResumeAcknowledgeInput;
    }
  | {
      readonly type: 'rejectResume';
      readonly input: JoyCodeResumeRejectInput;
    }
  | {
      readonly type: 'markResumeAckLost';
      readonly identity: JoyCodePauseLookupScope;
      readonly resumeRequestId: string;
      readonly eventSequence: number;
      readonly atMs: number;
    }
  | {
      readonly type: 'reconcileResumingUnknown';
      readonly input: JoyCodeResumeReconcileInput;
    }
  | {
      readonly type: 'evaluateDeadlines';
      readonly identity: JoyCodePauseLookupScope;
      readonly eventSequence: number;
      readonly nowMs: number;
    }
  | {
      readonly type: 'terminate';
      readonly identity: JoyCodePauseLookupScope;
      readonly eventSequence: number;
      readonly outcome: JoyCodePauseTerminalOutcome;
      readonly atMs: number;
      readonly errorCode?: JoyAgentErrorCode;
    };

export interface JoyCodePauseTransitionResult {
  readonly status: 'applied' | 'idempotent_duplicate' | 'rejected' | 'blocked_unsettled_mutations';
  readonly state: JoyCodePauseState;
  readonly reason?: JoyCodePauseRejectionReason;
  readonly event?: JoyCodePauseLifecycleEvent;
  readonly validation?: JoyCodeResumeValidationResult;
  readonly unresolvedOperationIds?: readonly string[];
}

export interface JoyCodePauseRequestAck {
  readonly status: 'accepted' | 'idempotent_duplicate' | 'rejected';
  readonly pauseRequestId: string;
  readonly state: JoyCodePauseState;
  readonly reason?: JoyCodePauseRejectionReason;
  readonly event?: JoyCodePauseLifecycleEvent;
}

export interface JoyCodeResumeBeginResult {
  readonly status: 'accepted' | 'idempotent_duplicate' | 'rejected';
  readonly resumeRequestId: string;
  readonly state: JoyCodePauseState;
  readonly validation: JoyCodeResumeValidationResult;
  readonly reason?: JoyCodePauseRejectionReason;
  readonly event?: JoyCodePauseLifecycleEvent;
}

export interface JoyCodeWorkerCloseAdmissionCommand {
  readonly identity: JoyCodePauseAttemptIdentity;
  readonly pauseRequestId: string;
  readonly requestedAtMs: number;
  readonly settlementDeadlineMs: number;
}

export interface JoyCodeWorkerSettlementReport {
  readonly identity: JoyCodePauseAttemptIdentity;
  readonly pauseRequestId: string;
  readonly admissionClosed: true;
  readonly localOperations: readonly JoyCodeLocalOperationRecord[];
  readonly externalJobs: readonly JoyCodeExternalJobRecord[];
  readonly settledAtMs: number;
}

export interface JoyCodeWorkerAbortCommand {
  readonly identity: JoyCodePauseAttemptIdentity;
  readonly pauseRequestId: string;
  readonly abortReads: boolean;
  readonly abortProviderStream: boolean;
}

export interface JoyCodeWorkerResumeCommand {
  readonly checkpoint: JoyCodeSafeCheckpoint;
  readonly resumeRequestId: string;
  readonly nextAttemptId: string;
  readonly nextAttemptEpoch: number;
  readonly resumeAction: JoyCodeResumeActionKind;
  readonly executePendingEdit: false;
  readonly steeringInstruction?: string;
  readonly retargetContext?: JoyCodeRetargetContext;
  readonly continuationMode: JoyCodeContinuationCapability;
  readonly reusableReadIds: readonly string[];
}

export interface JoyCodeWorkerResumeAck {
  readonly resumeRequestId: string;
  readonly nextAttemptId: string;
  readonly nextAttemptEpoch: number;
  readonly acknowledgedAtMs: number;
  readonly admissionOpen: true;
}

/**
 * Authoritative host port owning run epoch, admission barrier, settlement,
 * checkpoints, and resume reconciliation (CI-1-01-C03).
 */
export interface JoyCodePauseHostPort {
  getRunState(scope: JoyCodePauseLookupScope): Promise<JoyCodePauseState | undefined>;
  requestPause(request: JoyCodePauseRequest): Promise<JoyCodePauseRequestAck>;
  acknowledgePause(input: JoyCodePauseAcknowledgeInput): Promise<JoyCodePauseTransitionResult>;
  beginResume(
    request: JoyCodeResumeRequest,
    authority: JoyCodeResumeAuthoritySnapshot,
  ): Promise<JoyCodeResumeBeginResult>;
  acknowledgeResume(input: JoyCodeResumeAcknowledgeInput): Promise<JoyCodePauseTransitionResult>;
  reconcileResume(input: JoyCodeResumeReconcileInput): Promise<JoyCodePauseTransitionResult>;
  subscribe(listener: (event: JoyCodePauseLifecycleEvent) => void): () => void;
}

/**
 * Worker-side execution port commanded by the authoritative host (CI-1-01-C03).
 */
export interface JoyCodePauseWorkerPort {
  closeAdmission(
    command: JoyCodeWorkerCloseAdmissionCommand,
  ): Promise<JoyCodeWorkerSettlementReport>;
  abortCooperativeWork(command: JoyCodeWorkerAbortCommand): Promise<void>;
  queryOperationSettlement(
    identity: JoyCodePauseAttemptIdentity,
  ): Promise<readonly JoyCodeLocalOperationRecord[]>;
  resumeAttempt(command: JoyCodeWorkerResumeCommand): Promise<JoyCodeWorkerResumeAck>;
}

/**
 * Controller-side protocol bridge for renderer/client integration without exposing
 * cosmetic pause booleans or UI controls (CI-1-01-C03).
 */
export interface JoyCodePauseControllerPort {
  getState(): JoyCodePauseState;
  captureClickSnapshot(): JoyCodeClickContextSnapshot;
  requestPause(pauseRequestId: string): Promise<JoyCodePauseRequestAck>;
  validateResume(
    request: JoyCodeResumeRequest,
    authority: JoyCodeResumeAuthoritySnapshot,
  ): JoyCodeResumeValidationResult;
  resume(request: JoyCodeResumeRequest): Promise<JoyCodeResumeBeginResult>;
  reconcileLostResume(resumeRequestId: string): Promise<JoyCodePauseTransitionResult>;
  subscribe(listener: (state: JoyCodePauseState) => void): () => void;
}

export interface CreateInitialJoyCodePauseStateInput {
  readonly identity: JoyCodePauseIdentity;
  readonly startedAtMs: number;
  readonly remainingBudgets: JoyCodeActiveExecutionBudget;
  readonly workPhase?: JoyCodePauseWorkPhase;
  readonly wallClockExpirations?: JoyCodeWallClockExpirations;
  readonly knownReceiptIds?: readonly string[];
}

export function isJoyCodePauseTerminalState(
  status: JoyCodePauseLifecycleState,
): status is JoyCodePauseTerminalOutcome {
  return (JOY_CODE_PAUSE_TERMINAL_OUTCOMES as readonly string[]).includes(status);
}

export function isJoyCodePauseActiveState(
  status: JoyCodePauseLifecycleState,
): status is JoyCodePauseActiveState {
  return (JOY_CODE_PAUSE_ACTIVE_STATES as readonly string[]).includes(status);
}

/** Admission barrier guard: new local tools/mutations may be admitted ONLY while running & open. */
export function canAdmitJoyCodeOperation(
  state: JoyCodePauseState,
):
  | { readonly allowed: true }
  | { readonly allowed: false; readonly reason: JoyCodePauseRejectionReason } {
  if (isJoyCodePauseTerminalState(state.status)) {
    return Object.freeze({ allowed: false, reason: 'run_already_terminal' });
  }
  if (state.status !== 'running' || !state.admissionOpen) {
    return Object.freeze({ allowed: false, reason: 'admission_closed' });
  }
  return Object.freeze({ allowed: true });
}

function deepFreeze<T>(value: T): T {
  if (value === null || typeof value !== 'object') return value;
  if (Object.isFrozen(value)) return value;
  if (Array.isArray(value)) {
    for (const item of value) deepFreeze(item);
  } else {
    for (const key of Object.keys(value as Record<string, unknown>)) {
      deepFreeze((value as Record<string, unknown>)[key]);
    }
  }
  return Object.freeze(value);
}

function canonicalize(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalize).join(',')}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, entryValue]) => entryValue !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([key, entryValue]) => `${JSON.stringify(key)}:${canonicalize(entryValue)}`).join(',')}}`;
}

function parseBoundedSchema<Schema extends z.ZodType>(
  input: string | unknown,
  schema: Schema,
): z.output<Schema> {
  let raw: unknown;
  if (typeof input === 'string') {
    if (input.length > JOY_CODE_PAUSE_MAX_BYTES || byteLength(input) > JOY_CODE_PAUSE_MAX_BYTES) {
      throw new Error('JOY_CODE_PAUSE_PAYLOAD_LIMIT');
    }
    try {
      raw = JSON.parse(input) as unknown;
    } catch {
      throw new Error('JOY_CODE_PAUSE_INVALID_RECORD');
    }
  } else {
    let serialized: string;
    try {
      serialized = JSON.stringify(input);
    } catch {
      throw new Error('JOY_CODE_PAUSE_INVALID_RECORD');
    }
    if (
      typeof serialized !== 'string' ||
      serialized.length > JOY_CODE_PAUSE_MAX_BYTES ||
      byteLength(serialized) > JOY_CODE_PAUSE_MAX_BYTES
    ) {
      throw new Error('JOY_CODE_PAUSE_PAYLOAD_LIMIT');
    }
    raw = JSON.parse(serialized) as unknown;
  }
  const parsed = schema.safeParse(raw);
  if (!parsed.success) {
    throw new Error('JOY_CODE_PAUSE_INVALID_RECORD');
  }
  return deepFreeze(parsed.data);
}

export function parseJoyCodeClickContextSnapshot(
  input: string | unknown,
): JoyCodeClickContextSnapshot {
  return parseBoundedSchema(input, JoyCodeClickContextSnapshotSchema);
}

export function parseJoyCodeSafeCheckpoint(input: string | unknown): JoyCodeSafeCheckpoint {
  return parseBoundedSchema(input, JoyCodeSafeCheckpointSchema);
}

export function parseJoyCodePauseRequest(input: string | unknown): JoyCodePauseRequest {
  return parseBoundedSchema(input, JoyCodePauseRequestSchema);
}

export function parseJoyCodeResumeRequest(input: string | unknown): JoyCodeResumeRequest {
  return parseBoundedSchema(input, JoyCodeResumeRequestSchema);
}

export function parseJoyCodePauseLifecycleEvent(
  input: string | unknown,
): JoyCodePauseLifecycleEvent {
  return parseBoundedSchema(input, JoyCodePauseLifecycleEventSchema);
}

export function createInitialJoyCodePauseState(
  input: CreateInitialJoyCodePauseStateInput,
): JoyCodePauseState {
  const identity = parseBoundedSchema(input.identity, JoyCodePauseIdentitySchema);
  const remainingBudgets = parseBoundedSchema(
    input.remainingBudgets,
    JoyCodeActiveExecutionBudgetSchema,
  );
  const wallClockExpirations = parseBoundedSchema(
    input.wallClockExpirations ?? {},
    JoyCodeWallClockExpirationsSchema,
  );
  const workPhase = z.enum(JOY_CODE_PAUSE_WORK_PHASES).parse(input.workPhase ?? 'planning');
  const startedAtMs = nonNegativeInt.parse(input.startedAtMs);
  const knownReceiptIds = z
    .array(safeId)
    .max(64)
    .readonly()
    .parse(input.knownReceiptIds ?? []);

  return deepFreeze({
    schemaVersion: PAUSE_PROTOCOL_SCHEMA_VERSION,
    identity,
    status: 'running' as const,
    admissionOpen: true,
    workPhase,
    activeClockRunning: true,
    lastActiveClockTickMs: startedAtMs,
    remainingBudgets,
    wallClockExpirations,
    localOperations: [],
    externalJobs: [],
    knownReceiptIds,
    preservedClickSnapshots: [],
    appliedSteeringRequestIds: [],
    requestLedger: [],
    unresolvedOperationIds: [],
  });
}

function validateScopeBinding(
  state: JoyCodePauseState,
  candidate: {
    readonly projectId: string;
    readonly projectGeneration: number;
    readonly sessionId: string;
    readonly sessionGeneration: number;
    readonly runId: string;
  },
): JoyCodePauseRejectionReason | undefined {
  if (candidate.projectId !== state.identity.projectId) return 'project_mismatch';
  if (candidate.projectGeneration < state.identity.projectGeneration) {
    return 'stale_project_generation';
  }
  if (candidate.projectGeneration !== state.identity.projectGeneration) {
    return 'project_generation_mismatch';
  }
  if (candidate.sessionId !== state.identity.sessionId) return 'session_mismatch';
  if (candidate.sessionGeneration < state.identity.sessionGeneration) {
    return 'stale_session_generation';
  }
  if (candidate.sessionGeneration !== state.identity.sessionGeneration) {
    return 'session_generation_mismatch';
  }
  if (candidate.runId !== state.identity.runId) return 'run_mismatch';
  return undefined;
}

function validateAttemptBinding(
  state: JoyCodePauseState,
  candidate: {
    readonly attemptId: string;
    readonly attemptEpoch: number;
  },
): JoyCodePauseRejectionReason | undefined {
  if (candidate.attemptEpoch < state.identity.attemptEpoch) return 'stale_attempt_epoch';
  if (candidate.attemptEpoch !== state.identity.attemptEpoch) return 'attempt_epoch_mismatch';
  if (candidate.attemptId !== state.identity.attemptId) return 'attempt_mismatch';
  return undefined;
}

function checkRequestIdempotency(
  state: JoyCodePauseState,
  kind: 'pause' | 'resume',
  requestId: string,
  fingerprint: string,
): 'fresh' | 'duplicate' | 'conflict' {
  const existing = state.requestLedger.find((entry) => entry.requestId === requestId);
  if (!existing) return 'fresh';
  if (existing.kind === kind && existing.fingerprint === fingerprint) return 'duplicate';
  return 'conflict';
}

function budgetsNeverExceed(
  candidate: JoyCodeActiveExecutionBudget,
  ceiling: JoyCodeActiveExecutionBudget,
): boolean {
  if (
    candidate.remainingToolSteps > ceiling.remainingToolSteps ||
    candidate.remainingToolCalls > ceiling.remainingToolCalls ||
    candidate.remainingOutputBytes > ceiling.remainingOutputBytes ||
    candidate.remainingRepairAttempts > ceiling.remainingRepairAttempts ||
    candidate.remainingActiveWallTimeMs > ceiling.remainingActiveWallTimeMs
  ) {
    return false;
  }
  if (ceiling.remainingSpendingMicrodollars !== undefined) {
    if (
      candidate.remainingSpendingMicrodollars === undefined ||
      candidate.remainingSpendingMicrodollars > ceiling.remainingSpendingMicrodollars
    ) {
      return false;
    }
  } else if (candidate.remainingSpendingMicrodollars !== undefined) {
    return false;
  }
  return true;
}

function deductActiveClock(
  state: JoyCodePauseState,
  nowMs: number,
): { readonly ok: true; readonly budgets: JoyCodeActiveExecutionBudget } | { readonly ok: false } {
  if (nowMs < state.lastActiveClockTickMs) return { ok: false };
  if (!state.activeClockRunning) {
    return { ok: true, budgets: state.remainingBudgets };
  }
  const elapsed = nowMs - state.lastActiveClockTickMs;
  const remainingActiveWallTimeMs = Math.max(
    0,
    state.remainingBudgets.remainingActiveWallTimeMs - elapsed,
  );
  return {
    ok: true,
    budgets: deepFreeze({
      ...state.remainingBudgets,
      remainingActiveWallTimeMs,
    }),
  };
}

function makeLifecycleEvent(
  state: JoyCodePauseState,
  atMs: number,
  summary: string,
  extras?: {
    readonly pauseRequestId?: string;
    readonly snapshotId?: string;
    readonly checkpointId?: string;
    readonly checkpointRevision?: number;
    readonly resumeRequestId?: string;
  },
): JoyCodePauseLifecycleEvent {
  return deepFreeze({
    schemaVersion: PAUSE_PROTOCOL_SCHEMA_VERSION,
    projectId: state.identity.projectId,
    projectGeneration: state.identity.projectGeneration,
    sessionId: state.identity.sessionId,
    sessionGeneration: state.identity.sessionGeneration,
    runId: state.identity.runId,
    attemptId: state.identity.attemptId,
    attemptEpoch: state.identity.attemptEpoch,
    eventSequence: state.identity.eventSequence,
    atMs,
    state: state.status,
    admissionOpen: state.admissionOpen,
    workPhase: state.workPhase,
    ...(extras?.pauseRequestId !== undefined ? { pauseRequestId: extras.pauseRequestId } : {}),
    ...(extras?.snapshotId !== undefined ? { snapshotId: extras.snapshotId } : {}),
    ...(extras?.checkpointId !== undefined ? { checkpointId: extras.checkpointId } : {}),
    ...(extras?.checkpointRevision !== undefined
      ? { checkpointRevision: extras.checkpointRevision }
      : {}),
    ...(extras?.resumeRequestId !== undefined ? { resumeRequestId: extras.resumeRequestId } : {}),
    summary,
  });
}

function reject(
  state: JoyCodePauseState,
  reason: JoyCodePauseRejectionReason,
  extras?: {
    readonly validation?: JoyCodeResumeValidationResult;
    readonly unresolvedOperationIds?: readonly string[];
  },
): JoyCodePauseTransitionResult {
  return deepFreeze({
    status: 'rejected' as const,
    state,
    reason,
    ...(extras?.validation !== undefined ? { validation: extras.validation } : {}),
    ...(extras?.unresolvedOperationIds !== undefined
      ? { unresolvedOperationIds: extras.unresolvedOperationIds }
      : {}),
  });
}

function hasNonEmptySteering(request: JoyCodeResumeRequest): boolean {
  return request.steeringInstruction !== undefined && request.steeringInstruction.trim().length > 0;
}

/**
 * Pure resume eligibility & revalidation check (CI-1-01-C02).
 * Evaluates identity/generation, checkpoint CAS, wall-clock expiration, permissions,
 * external job dedupe, target/revision drift, prepared proposal invalidation,
 * empty-resume awaiting-approval behavior, and continuation fallback.
 */
export function validateJoyCodeResumeEligibility(
  state: JoyCodePauseState,
  rawRequest: JoyCodeResumeRequest,
  rawAuthority: JoyCodeResumeAuthoritySnapshot,
): JoyCodeResumeValidationResult {
  const parsedRequest = JoyCodeResumeRequestSchema.safeParse(rawRequest);
  const parsedAuthority = JoyCodeResumeAuthoritySnapshotSchema.safeParse(rawAuthority);
  if (!parsedRequest.success || !parsedAuthority.success) {
    return deepFreeze({
      eligible: false,
      hardBlockers: ['invalid_payload'],
      resumeAction: 'replan_required' as const,
      executePendingEdit: false as const,
      preparedProposalInvalidated: true,
      approvalInvalidated: true,
      proposalInvalidationReasons: [],
      reusableReadIds: [],
      invalidatedReadIds: [],
      continuationMode: 'public-state-recovery' as const,
      duplicateExternalJobDedupeKeys: [],
    });
  }

  const request = parsedRequest.data;
  const authority = parsedAuthority.data;
  const hardBlockers: JoyCodePauseRejectionReason[] = [];
  const proposalInvalidationReasons: JoyCodeProposalInvalidationReason[] = [];

  const scopeIssue = validateScopeBinding(state, request);
  if (scopeIssue) hardBlockers.push(scopeIssue);

  const authorityScopeIssue = validateScopeBinding(state, {
    ...authority,
    runId: state.identity.runId,
  });
  if (authorityScopeIssue && !hardBlockers.includes(authorityScopeIssue)) {
    hardBlockers.push(authorityScopeIssue);
  }

  if (state.status === 'resuming_unknown') {
    hardBlockers.push('reconciliation_required');
  } else if (isJoyCodePauseTerminalState(state.status)) {
    hardBlockers.push('run_already_terminal');
  } else if (state.status !== 'paused') {
    hardBlockers.push('invalid_transition');
  }

  const checkpoint = state.checkpoint;
  if (!checkpoint) {
    if (!hardBlockers.includes('checkpoint_cas_mismatch')) {
      hardBlockers.push('checkpoint_cas_mismatch');
    }
    return deepFreeze({
      eligible: false,
      hardBlockers,
      resumeAction: 'replan_required' as const,
      executePendingEdit: false as const,
      preparedProposalInvalidated: true,
      approvalInvalidated: true,
      proposalInvalidationReasons,
      reusableReadIds: [],
      invalidatedReadIds: [],
      continuationMode: 'public-state-recovery' as const,
      duplicateExternalJobDedupeKeys: [],
    });
  }

  if (
    request.expectedCheckpointId !== checkpoint.checkpointId ||
    request.expectedCheckpointRevision !== checkpoint.checkpointRevision ||
    request.expectedPausedAttemptEpoch !== checkpoint.identity.attemptEpoch
  ) {
    hardBlockers.push('checkpoint_cas_mismatch');
  }

  const requestFingerprint = canonicalize(request);
  const idempotency = checkRequestIdempotency(
    state,
    'resume',
    request.resumeRequestId,
    requestFingerprint,
  );
  if (idempotency === 'conflict') {
    hardBlockers.push('request_id_conflict');
  }

  const expirations = checkpoint.wallClockExpirations;
  if (
    expirations.checkpointExpiresAtMs !== undefined &&
    authority.nowMs > expirations.checkpointExpiresAtMs
  ) {
    hardBlockers.push('checkpoint_expired');
  }

  if (
    !authority.hasValidCredentials ||
    (expirations.credentialExpiresAtMs !== undefined &&
      authority.nowMs > expirations.credentialExpiresAtMs)
  ) {
    hardBlockers.push('credentials_expired');
  }

  if (!authority.hasWritePermission) {
    hardBlockers.push('permission_denied');
  }

  if (
    checkpoint.remainingBudgets.remainingToolSteps <= 0 ||
    checkpoint.remainingBudgets.remainingActiveWallTimeMs <= 0
  ) {
    hardBlockers.push('budget_exhausted');
  }

  const submittedDedupeKeys = new Set(checkpoint.pendingExternalJobs.map((job) => job.dedupeKey));
  const duplicateExternalJobDedupeKeys = (request.candidateExternalJobDedupeKeys ?? []).filter(
    (key) => submittedDedupeKeys.has(key),
  );
  if (duplicateExternalJobDedupeKeys.length > 0) {
    hardBlockers.push('duplicate_external_job');
  }

  const projectRevisionChanged =
    authority.currentSavedProjectRevision !== checkpoint.settledSavedProjectRevision ||
    (checkpoint.pendingApproval !== undefined &&
      authority.currentSavedProjectRevision !== checkpoint.pendingApproval.baseRevision);
  if (projectRevisionChanged) {
    proposalInvalidationReasons.push('project_revision_changed');
  }

  const draftRevisionChanged = authority.currentDraftRevision !== checkpoint.settledDraftRevision;
  if (draftRevisionChanged) {
    proposalInvalidationReasons.push('draft_revision_changed');
  }

  const relevantTargetIds = new Set<string>([
    ...checkpoint.clickSnapshot.interruptedWork.agentTargetIds,
    ...(checkpoint.clickSnapshot.userSelection.primaryTarget
      ? [checkpoint.clickSnapshot.userSelection.primaryTarget.objectId]
      : []),
  ]);

  let hasDeletedTarget = false;
  let hasLockedTarget = false;
  let hasChangedTargetOccurrence = false;
  for (const target of authority.targetStatuses) {
    if (relevantTargetIds.size > 0 && !relevantTargetIds.has(target.targetId)) continue;
    if (!target.exists) hasDeletedTarget = true;
    if (target.locked) hasLockedTarget = true;
    if (target.occurrencePathChanged) hasChangedTargetOccurrence = true;
  }

  if (hasDeletedTarget) {
    proposalInvalidationReasons.push('target_deleted');
    if (!request.allowReplanOnTargetConflict) {
      hardBlockers.push('target_deleted');
    }
  }
  if (hasLockedTarget) {
    proposalInvalidationReasons.push('target_locked');
    if (!request.allowReplanOnTargetConflict) {
      hardBlockers.push('target_locked');
    }
  }
  if (hasChangedTargetOccurrence) {
    proposalInvalidationReasons.push('target_changed');
  }

  const hasSteering = hasNonEmptySteering(request);
  const intentChanged = request.steeringChangesIntent ?? hasSteering;
  if (intentChanged) {
    proposalInvalidationReasons.push('intent_changing_steering');
  }

  if (request.retargetContext !== undefined) {
    proposalInvalidationReasons.push('retargeted');
  }

  const approvalDeadline =
    checkpoint.pendingApproval?.expiresAtMs ?? expirations.approvalExpiresAtMs;
  if (approvalDeadline !== undefined && authority.nowMs > approvalDeadline) {
    proposalInvalidationReasons.push('approval_expired');
  }

  const hadPreparedProposal =
    checkpoint.pendingApproval !== undefined ||
    checkpoint.clickSnapshot.interruptedWork.preparedProposal !== undefined;
  const hadPendingApproval =
    checkpoint.pendingApproval !== undefined ||
    checkpoint.workPhaseAtPause === 'awaitingApproval' ||
    checkpoint.clickSnapshot.interruptedWork.preparedProposal?.approvalPending === true;

  const preparedProposalInvalidated = hadPreparedProposal && proposalInvalidationReasons.length > 0;
  const approvalInvalidated = hadPendingApproval && proposalInvalidationReasons.length > 0;

  let resumeAction: JoyCodeResumeActionKind;
  if (!hasSteering && hadPendingApproval && !approvalInvalidated && !preparedProposalInvalidated) {
    resumeAction = 'return_to_awaiting_approval';
  } else if (hasSteering) {
    resumeAction = 'replan_with_steering';
  } else if (preparedProposalInvalidated || approvalInvalidated) {
    resumeAction = 'replan_required';
  } else {
    resumeAction = 'continue_execution';
  }

  const reusableReadIds: string[] = [];
  const invalidatedReadIds: string[] = [];
  for (const read of checkpoint.reusableReads) {
    if (
      read.projectRevision === authority.currentSavedProjectRevision &&
      read.draftRevision === authority.currentDraftRevision
    ) {
      reusableReadIds.push(read.readId);
    } else {
      invalidatedReadIds.push(read.readId);
    }
  }

  const continuationExpired =
    expirations.providerContinuationExpiresAtMs !== undefined &&
    authority.nowMs > expirations.providerContinuationExpiresAtMs;
  const continuationMode: JoyCodeContinuationCapability =
    checkpoint.continuationCapability === 'private-provider-continuation' &&
    authority.providerContinuationValid &&
    !continuationExpired
      ? 'private-provider-continuation'
      : 'public-state-recovery';

  return deepFreeze({
    eligible: hardBlockers.length === 0,
    hardBlockers,
    resumeAction,
    executePendingEdit: false as const,
    preparedProposalInvalidated,
    approvalInvalidated,
    proposalInvalidationReasons,
    reusableReadIds,
    invalidatedReadIds,
    continuationMode,
    duplicateExternalJobDedupeKeys,
    preservedClickSnapshot: checkpoint.clickSnapshot,
  });
}

function getUnsettledLocalOperationIds(
  operations: readonly JoyCodeLocalOperationRecord[],
): readonly string[] {
  return operations
    .filter(
      (op) =>
        op.settlement === 'pending_unknown' ||
        op.settlement === 'in_flight' ||
        !op.safeBoundaryReached,
    )
    .map((op) => op.operationId);
}

function toSettledLocalOperations(
  operations: readonly JoyCodeLocalOperationRecord[],
  fallbackSettledAtMs: number,
): readonly JoyCodeSettledLocalOperation[] {
  return operations.map((op): JoyCodeSettledLocalOperation => {
    if (op.settlement === 'committed' && op.durableReceiptId !== undefined) {
      return {
        operationId: op.operationId,
        callId: op.callId,
        toolId: op.toolId,
        mutating: op.mutating,
        settlement: 'committed',
        durableReceiptId: op.durableReceiptId,
        settledAtMs: op.settledAtMs ?? fallbackSettledAtMs,
        safeBoundaryReached: true,
      };
    }
    return {
      operationId: op.operationId,
      callId: op.callId,
      toolId: op.toolId,
      mutating: op.mutating,
      settlement: 'retired',
      settledAtMs: op.settledAtMs ?? fallbackSettledAtMs,
      safeBoundaryReached: true,
    };
  });
}

/**
 * Pure authoritative state machine reducer for JOY Code contextual pause/resume.
 *
 * Enforces:
 * - `running -> pauseRequested -> paused -> resuming -> running` with separate terminal outcomes
 * - Immediate admission barrier closure on `pauseRequested`, reopened only on fresh-epoch resume ack
 * - Strict local mutation settlement gating (no `paused` checkpoint while any operation is `pending_unknown`/`in_flight`)
 * - Idempotent exact duplicate requests vs conflicting request ID rejection
 * - Non-reset active-execution budgets suspended while paused vs ticking wall-clock expirations
 * - Lost resume acknowledgement recovery via `resuming_unknown`
 */
export function reduceJoyCodePauseState(
  state: JoyCodePauseState,
  action: JoyCodePauseAction,
): JoyCodePauseTransitionResult {
  switch (action.type) {
    case 'requestPause': {
      const parsed = JoyCodePauseRequestSchema.safeParse(action.request);
      if (!parsed.success) return reject(state, 'invalid_payload');
      const request = parsed.data;

      const scopeIssue = validateScopeBinding(state, request);
      if (scopeIssue) return reject(state, scopeIssue);

      const fingerprint = canonicalize(request);
      const idempotency = checkRequestIdempotency(
        state,
        'pause',
        request.pauseRequestId,
        fingerprint,
      );
      if (idempotency === 'duplicate') {
        return deepFreeze({ status: 'idempotent_duplicate' as const, state });
      }
      if (idempotency === 'conflict') {
        return reject(state, 'request_id_conflict');
      }

      if (isJoyCodePauseTerminalState(state.status)) {
        return reject(state, 'run_already_terminal');
      }
      if (state.status !== 'running') {
        return reject(state, 'invalid_transition');
      }

      const attemptIssue = validateAttemptBinding(state, request);
      if (attemptIssue) return reject(state, attemptIssue);

      if (request.eventSequence <= state.identity.eventSequence) {
        return reject(state, 'stale_event_sequence');
      }

      const clockResult = deductActiveClock(state, request.requestedAtMs);
      if (!clockResult.ok) return reject(state, 'clock_regression');

      const settlementDeadlineMs =
        request.pauseSettlementDeadlineMs ??
        request.requestedAtMs + DEFAULT_JOY_CODE_PAUSE_DEADLINES.pauseSettlementMs;

      const nextState: JoyCodePauseState = deepFreeze({
        ...state,
        identity: {
          ...state.identity,
          eventSequence: request.eventSequence,
        },
        status: 'pauseRequested' as const,
        admissionOpen: false,
        workPhase: request.clickSnapshot.interruptedWork.workPhase,
        activeClockRunning: true,
        lastActiveClockTickMs: request.requestedAtMs,
        remainingBudgets: clockResult.budgets,
        wallClockExpirations: {
          ...state.wallClockExpirations,
          pauseSettlementDeadlineMs: settlementDeadlineMs,
        },
        activePauseRequestId: request.pauseRequestId,
        activeClickSnapshot: request.clickSnapshot,
        preservedClickSnapshots: [...state.preservedClickSnapshots, request.clickSnapshot],
        requestLedger: [
          ...state.requestLedger,
          {
            kind: 'pause' as const,
            requestId: request.pauseRequestId,
            fingerprint,
            recordedAtMs: request.requestedAtMs,
          },
        ],
      });

      return deepFreeze({
        status: 'applied' as const,
        state: nextState,
        event: makeLifecycleEvent(
          nextState,
          request.requestedAtMs,
          'Pause requested; admission closed',
          {
            pauseRequestId: request.pauseRequestId,
            snapshotId: request.clickSnapshot.snapshotId,
          },
        ),
      });
    }

    case 'recordLocalOperation': {
      const parsedIdentity = JoyCodePauseIdentitySchema.safeParse(action.identity);
      const parsedOp = JoyCodeLocalOperationRecordSchema.safeParse(action.operation);
      if (
        !parsedIdentity.success ||
        !parsedOp.success ||
        !nonNegativeInt.safeParse(action.atMs).success
      ) {
        return reject(state, 'invalid_payload');
      }
      const identity = parsedIdentity.data;
      const op = parsedOp.data;

      const scopeIssue = validateScopeBinding(state, identity);
      if (scopeIssue) return reject(state, scopeIssue);
      const attemptIssue = validateAttemptBinding(state, identity);
      if (attemptIssue) return reject(state, attemptIssue);

      const admission = canAdmitJoyCodeOperation(state);
      if (!admission.allowed) return reject(state, admission.reason);

      if (identity.eventSequence <= state.identity.eventSequence) {
        return reject(state, 'stale_event_sequence');
      }
      if (state.localOperations.some((existing) => existing.operationId === op.operationId)) {
        return reject(state, 'operation_already_recorded');
      }
      if (
        op.durableReceiptId !== undefined &&
        state.knownReceiptIds.includes(op.durableReceiptId)
      ) {
        return reject(state, 'duplicate_receipt_id');
      }

      const clockResult = deductActiveClock(state, action.atMs);
      if (!clockResult.ok) return reject(state, 'clock_regression');

      const nextState: JoyCodePauseState = deepFreeze({
        ...state,
        identity: {
          ...state.identity,
          eventSequence: identity.eventSequence,
        },
        lastActiveClockTickMs: action.atMs,
        remainingBudgets: clockResult.budgets,
        localOperations: [...state.localOperations, op],
        knownReceiptIds:
          op.durableReceiptId !== undefined
            ? [...state.knownReceiptIds, op.durableReceiptId]
            : state.knownReceiptIds,
      });

      return deepFreeze({
        status: 'applied' as const,
        state: nextState,
      });
    }

    case 'settleLocalOperation': {
      const parsedIdentity = JoyCodePauseIdentitySchema.safeParse(action.identity);
      if (
        !parsedIdentity.success ||
        !safeId.safeParse(action.operationId).success ||
        !nonNegativeInt.safeParse(action.settledAtMs).success
      ) {
        return reject(state, 'invalid_payload');
      }
      const identity = parsedIdentity.data;

      const scopeIssue = validateScopeBinding(state, identity);
      if (scopeIssue) return reject(state, scopeIssue);
      const attemptIssue = validateAttemptBinding(state, identity);
      if (attemptIssue) return reject(state, attemptIssue);

      if (state.status !== 'running' && state.status !== 'pauseRequested') {
        return reject(state, 'invalid_transition');
      }
      if (identity.eventSequence <= state.identity.eventSequence) {
        return reject(state, 'stale_event_sequence');
      }

      const existing = state.localOperations.find((op) => op.operationId === action.operationId);
      if (!existing) return reject(state, 'operation_not_found');

      const updatedCandidate = JoyCodeLocalOperationRecordSchema.safeParse({
        ...existing,
        settlement: action.settlement,
        ...(action.durableReceiptId !== undefined
          ? { durableReceiptId: action.durableReceiptId }
          : {}),
        settledAtMs: action.settledAtMs,
        safeBoundaryReached: action.safeBoundaryReached,
      });
      if (!updatedCandidate.success) return reject(state, 'invalid_payload');
      const updated = updatedCandidate.data;

      if (
        updated.durableReceiptId !== undefined &&
        existing.durableReceiptId !== updated.durableReceiptId &&
        state.knownReceiptIds.includes(updated.durableReceiptId)
      ) {
        return reject(state, 'duplicate_receipt_id');
      }

      const nextOperations = state.localOperations.map((op) =>
        op.operationId === updated.operationId ? updated : op,
      );
      const nextReceipts =
        updated.durableReceiptId !== undefined &&
        !state.knownReceiptIds.includes(updated.durableReceiptId)
          ? [...state.knownReceiptIds, updated.durableReceiptId]
          : state.knownReceiptIds;

      const nextState: JoyCodePauseState = deepFreeze({
        ...state,
        identity: {
          ...state.identity,
          eventSequence: identity.eventSequence,
        },
        localOperations: nextOperations,
        knownReceiptIds: nextReceipts,
        unresolvedOperationIds: getUnsettledLocalOperationIds(nextOperations),
      });

      return deepFreeze({
        status: 'applied' as const,
        state: nextState,
      });
    }

    case 'recordExternalJob': {
      const parsedIdentity = JoyCodePauseIdentitySchema.safeParse(action.identity);
      const parsedJob = JoyCodeExternalJobRecordSchema.safeParse(action.job);
      if (
        !parsedIdentity.success ||
        !parsedJob.success ||
        !nonNegativeInt.safeParse(action.atMs).success
      ) {
        return reject(state, 'invalid_payload');
      }
      const identity = parsedIdentity.data;
      const job = parsedJob.data;

      const scopeIssue = validateScopeBinding(state, identity);
      if (scopeIssue) return reject(state, scopeIssue);
      const attemptIssue = validateAttemptBinding(state, identity);
      if (attemptIssue) return reject(state, attemptIssue);

      if (identity.eventSequence <= state.identity.eventSequence) {
        return reject(state, 'stale_event_sequence');
      }

      const existingById = state.externalJobs.find(
        (existing) => existing.externalJobId === job.externalJobId,
      );

      if (!existingById) {
        // Submitting a brand-new external job requires open admission and a unique dedupeKey.
        const admission = canAdmitJoyCodeOperation(state);
        if (!admission.allowed) return reject(state, admission.reason);
        if (state.externalJobs.some((existing) => existing.dedupeKey === job.dedupeKey)) {
          return reject(state, 'duplicate_external_job');
        }
      } else {
        // Updating status of an already-submitted external job is permitted while paused/draining
        // because external jobs continue independently, provided dedupeKey stays immutable.
        if (existingById.dedupeKey !== job.dedupeKey) {
          return reject(state, 'duplicate_external_job');
        }
      }

      const nextJobs = existingById
        ? state.externalJobs.map((existing) =>
            existing.externalJobId === job.externalJobId ? job : existing,
          )
        : [...state.externalJobs, job];

      const nextState: JoyCodePauseState = deepFreeze({
        ...state,
        identity: {
          ...state.identity,
          eventSequence: identity.eventSequence,
        },
        externalJobs: nextJobs,
      });

      return deepFreeze({
        status: 'applied' as const,
        state: nextState,
      });
    }

    case 'acknowledgePause': {
      const parsed = JoyCodePauseAcknowledgeInputSchema.safeParse(action.input);
      if (!parsed.success) return reject(state, 'invalid_payload');
      const input = parsed.data;

      const scopeIssue = validateScopeBinding(state, input);
      if (scopeIssue) return reject(state, scopeIssue);
      const attemptIssue = validateAttemptBinding(state, input);
      if (attemptIssue) return reject(state, attemptIssue);

      if (state.status !== 'pauseRequested') {
        return reject(state, 'invalid_transition');
      }
      if (state.activePauseRequestId !== input.pauseRequestId || !state.activeClickSnapshot) {
        return reject(state, 'pause_request_mismatch');
      }
      if (input.eventSequence <= state.identity.eventSequence) {
        return reject(state, 'stale_event_sequence');
      }

      // CRITICAL GATE: Refuse to acknowledge `paused` while ANY admitted local operation
      // is `pending_unknown` or still `in_flight` without reaching a safe boundary.
      const unsettledIds = getUnsettledLocalOperationIds(state.localOperations);
      if (unsettledIds.length > 0) {
        return deepFreeze({
          status: 'blocked_unsettled_mutations' as const,
          state: deepFreeze({
            ...state,
            unresolvedOperationIds: unsettledIds,
          }),
          reason: 'unsettled_local_operations' as const,
          unresolvedOperationIds: unsettledIds,
        });
      }

      const clockResult = deductActiveClock(state, input.settledAtMs);
      if (!clockResult.ok) return reject(state, 'clock_regression');

      // Pausing may preserve or consume active budget up to settlement, NEVER reset upwards.
      if (!budgetsNeverExceed(input.remainingBudgets, clockResult.budgets)) {
        return reject(state, 'budget_reset_forbidden');
      }

      if (
        state.checkpoint !== undefined &&
        input.checkpointRevision <= state.checkpoint.checkpointRevision
      ) {
        return reject(state, 'checkpoint_cas_mismatch');
      }

      const nextIdentity: JoyCodePauseIdentity = {
        ...state.identity,
        eventSequence: input.eventSequence,
      };
      const mergedExpirations: JoyCodeWallClockExpirations = {
        ...state.wallClockExpirations,
        ...input.wallClockExpirations,
        ...(input.wallClockExpirations.checkpointExpiresAtMs === undefined &&
        state.wallClockExpirations.checkpointExpiresAtMs === undefined
          ? {
              checkpointExpiresAtMs:
                input.settledAtMs + DEFAULT_JOY_CODE_PAUSE_DEADLINES.checkpointTtlMs,
            }
          : {}),
      };

      const checkpointCandidate = JoyCodeSafeCheckpointSchema.safeParse({
        schemaVersion: PAUSE_PROTOCOL_SCHEMA_VERSION,
        checkpointId: input.checkpointId,
        checkpointRevision: input.checkpointRevision,
        pauseRequestId: input.pauseRequestId,
        identity: nextIdentity,
        settledAtMs: input.settledAtMs,
        settledSavedProjectRevision: input.settledSavedProjectRevision,
        settledDraftRevision: input.settledDraftRevision,
        workPhaseAtPause: state.workPhase,
        clickSnapshot: state.activeClickSnapshot,
        settledOperations: toSettledLocalOperations(state.localOperations, input.settledAtMs),
        pendingExternalJobs: state.externalJobs,
        reusableReads: input.reusableReads,
        remainingBudgets: input.remainingBudgets,
        wallClockExpirations: mergedExpirations,
        continuationCapability: input.continuationCapability,
        ...(input.pendingApproval !== undefined ? { pendingApproval: input.pendingApproval } : {}),
      });
      if (!checkpointCandidate.success) return reject(state, 'invalid_payload');
      const checkpoint = checkpointCandidate.data;

      const nextState: JoyCodePauseState = deepFreeze({
        ...state,
        identity: nextIdentity,
        status: 'paused' as const,
        admissionOpen: false,
        activeClockRunning: false,
        lastActiveClockTickMs: input.settledAtMs,
        remainingBudgets: input.remainingBudgets,
        wallClockExpirations: mergedExpirations,
        checkpoint,
        unresolvedOperationIds: [],
      });

      return deepFreeze({
        status: 'applied' as const,
        state: nextState,
        event: makeLifecycleEvent(
          nextState,
          input.settledAtMs,
          'Pause acknowledged with safe checkpoint',
          {
            pauseRequestId: input.pauseRequestId,
            snapshotId: checkpoint.clickSnapshot.snapshotId,
            checkpointId: checkpoint.checkpointId,
            checkpointRevision: checkpoint.checkpointRevision,
          },
        ),
      });
    }

    case 'beginResume': {
      const parsedRequest = JoyCodeResumeRequestSchema.safeParse(action.request);
      const parsedAuthority = JoyCodeResumeAuthoritySnapshotSchema.safeParse(action.authority);
      if (!parsedRequest.success || !parsedAuthority.success) {
        return reject(state, 'invalid_payload');
      }
      const request = parsedRequest.data;
      const authority = parsedAuthority.data;

      const scopeIssue = validateScopeBinding(state, request);
      if (scopeIssue) return reject(state, scopeIssue);

      const fingerprint = canonicalize(request);
      const idempotency = checkRequestIdempotency(
        state,
        'resume',
        request.resumeRequestId,
        fingerprint,
      );
      if (idempotency === 'duplicate') {
        return deepFreeze({ status: 'idempotent_duplicate' as const, state });
      }
      if (idempotency === 'conflict') {
        return reject(state, 'request_id_conflict');
      }

      const validation = validateJoyCodeResumeEligibility(state, request, authority);
      if (!validation.eligible) {
        return reject(state, validation.hardBlockers[0] ?? 'invalid_transition', { validation });
      }

      if (request.eventSequence <= state.identity.eventSequence) {
        return reject(state, 'stale_event_sequence', { validation });
      }

      const resumeAckDeadlineMs =
        request.resumeAckDeadlineMs ??
        request.requestedAtMs + DEFAULT_JOY_CODE_PAUSE_DEADLINES.resumeAckMs;

      const trimmedSteering = hasNonEmptySteering(request)
        ? request.steeringInstruction!.trim()
        : undefined;

      const pendingResume: JoyCodePendingResumeState = {
        resumeRequestId: request.resumeRequestId,
        expectedCheckpointId: request.expectedCheckpointId,
        expectedCheckpointRevision: request.expectedCheckpointRevision,
        requestedAtMs: request.requestedAtMs,
        resumeAckDeadlineMs,
        ...(trimmedSteering !== undefined ? { steeringInstruction: trimmedSteering } : {}),
        hasSteeringInstruction: trimmedSteering !== undefined,
        resumeAction: validation.resumeAction,
        executePendingEdit: false,
        preparedProposalInvalidated: validation.preparedProposalInvalidated,
        approvalInvalidated: validation.approvalInvalidated,
        proposalInvalidationReasons: validation.proposalInvalidationReasons,
        continuationMode: validation.continuationMode,
        ...(request.retargetContext !== undefined
          ? { retargetContext: request.retargetContext }
          : {}),
      };

      const nextState: JoyCodePauseState = deepFreeze({
        ...state,
        identity: {
          ...state.identity,
          eventSequence: request.eventSequence,
        },
        status: 'resuming' as const,
        admissionOpen: false,
        activeClockRunning: false,
        wallClockExpirations: {
          ...state.wallClockExpirations,
          resumeAckDeadlineMs,
        },
        pendingResume,
        requestLedger: [
          ...state.requestLedger,
          {
            kind: 'resume' as const,
            requestId: request.resumeRequestId,
            fingerprint,
            recordedAtMs: request.requestedAtMs,
          },
        ],
      });

      return deepFreeze({
        status: 'applied' as const,
        state: nextState,
        validation,
        event: makeLifecycleEvent(
          nextState,
          request.requestedAtMs,
          'Resume requested; awaiting acknowledgement',
          {
            checkpointId: request.expectedCheckpointId,
            checkpointRevision: request.expectedCheckpointRevision,
            resumeRequestId: request.resumeRequestId,
          },
        ),
      });
    }

    case 'acknowledgeResume': {
      const parsed = JoyCodeResumeAcknowledgeInputSchema.safeParse(action.input);
      if (!parsed.success) return reject(state, 'invalid_payload');
      const input = parsed.data;

      const scopeIssue = validateScopeBinding(state, input);
      if (scopeIssue) return reject(state, scopeIssue);

      if (state.status !== 'resuming' || !state.pendingResume || !state.checkpoint) {
        return reject(state, 'invalid_transition');
      }
      if (state.pendingResume.resumeRequestId !== input.resumeRequestId) {
        return reject(state, 'resume_request_mismatch');
      }
      if (input.eventSequence <= state.identity.eventSequence) {
        return reject(state, 'stale_event_sequence');
      }
      if (
        input.nextAttemptId === state.identity.attemptId ||
        input.nextAttemptEpoch !== state.identity.attemptEpoch + 1
      ) {
        return reject(state, 'invalid_next_attempt');
      }

      // Pausing & resuming MUST preserve remaining budgets without resetting limits.
      if (!budgetsNeverExceed(input.remainingBudgets, state.checkpoint.remainingBudgets)) {
        return reject(state, 'budget_reset_forbidden');
      }

      const nextWorkPhase: JoyCodePauseWorkPhase =
        state.pendingResume.resumeAction === 'return_to_awaiting_approval'
          ? 'awaitingApproval'
          : 'planning';

      const appliedSteeringRequestIds =
        state.pendingResume.hasSteeringInstruction &&
        !state.appliedSteeringRequestIds.includes(input.resumeRequestId)
          ? [...state.appliedSteeringRequestIds, input.resumeRequestId]
          : state.appliedSteeringRequestIds;

      const nextState: JoyCodePauseState = deepFreeze({
        schemaVersion: PAUSE_PROTOCOL_SCHEMA_VERSION,
        identity: {
          ...state.identity,
          attemptId: input.nextAttemptId,
          attemptEpoch: input.nextAttemptEpoch,
          eventSequence: input.eventSequence,
        },
        status: 'running' as const,
        admissionOpen: true,
        workPhase: nextWorkPhase,
        activeClockRunning: true,
        lastActiveClockTickMs: input.acknowledgedAtMs,
        remainingBudgets: input.remainingBudgets,
        wallClockExpirations: {
          ...(state.wallClockExpirations.approvalExpiresAtMs !== undefined
            ? { approvalExpiresAtMs: state.wallClockExpirations.approvalExpiresAtMs }
            : {}),
          ...(state.wallClockExpirations.credentialExpiresAtMs !== undefined
            ? { credentialExpiresAtMs: state.wallClockExpirations.credentialExpiresAtMs }
            : {}),
          ...(state.wallClockExpirations.providerContinuationExpiresAtMs !== undefined
            ? {
                providerContinuationExpiresAtMs:
                  state.wallClockExpirations.providerContinuationExpiresAtMs,
              }
            : {}),
        },
        localOperations: [],
        externalJobs: state.externalJobs,
        knownReceiptIds: state.knownReceiptIds,
        checkpoint: state.checkpoint,
        preservedClickSnapshots: state.preservedClickSnapshots,
        appliedSteeringRequestIds,
        requestLedger: state.requestLedger,
        unresolvedOperationIds: [],
      });

      return deepFreeze({
        status: 'applied' as const,
        state: nextState,
        event: makeLifecycleEvent(
          nextState,
          input.acknowledgedAtMs,
          nextWorkPhase === 'awaitingApproval'
            ? 'Resume acknowledged; returned to awaitingApproval without executing pending edit'
            : 'Resume acknowledged; fresh attempt epoch admitted',
          {
            checkpointId: state.checkpoint.checkpointId,
            checkpointRevision: state.checkpoint.checkpointRevision,
            resumeRequestId: input.resumeRequestId,
          },
        ),
      });
    }

    case 'rejectResume': {
      const parsed = JoyCodeResumeRejectInputSchema.safeParse(action.input);
      if (!parsed.success) return reject(state, 'invalid_payload');
      const input = parsed.data;

      const scopeIssue = validateScopeBinding(state, input);
      if (scopeIssue) return reject(state, scopeIssue);

      if (state.status !== 'resuming' || !state.pendingResume || !state.checkpoint) {
        return reject(state, 'invalid_transition');
      }
      if (state.pendingResume.resumeRequestId !== input.resumeRequestId) {
        return reject(state, 'resume_request_mismatch');
      }
      if (input.eventSequence <= state.identity.eventSequence) {
        return reject(state, 'stale_event_sequence');
      }

      const nextState: JoyCodePauseState = deepFreeze({
        schemaVersion: PAUSE_PROTOCOL_SCHEMA_VERSION,
        identity: {
          ...state.identity,
          eventSequence: input.eventSequence,
        },
        status: 'paused' as const,
        admissionOpen: false,
        workPhase: state.workPhase,
        activeClockRunning: false,
        lastActiveClockTickMs: state.lastActiveClockTickMs,
        remainingBudgets: state.remainingBudgets,
        wallClockExpirations: {
          ...state.wallClockExpirations,
        },
        localOperations: state.localOperations,
        externalJobs: state.externalJobs,
        knownReceiptIds: state.knownReceiptIds,
        ...(state.activePauseRequestId !== undefined
          ? { activePauseRequestId: state.activePauseRequestId }
          : {}),
        ...(state.activeClickSnapshot !== undefined
          ? { activeClickSnapshot: state.activeClickSnapshot }
          : {}),
        checkpoint: state.checkpoint,
        preservedClickSnapshots: state.preservedClickSnapshots,
        appliedSteeringRequestIds: state.appliedSteeringRequestIds,
        requestLedger: state.requestLedger,
        unresolvedOperationIds: [],
        lastRejectionReason: input.reason,
      });

      return deepFreeze({
        status: 'applied' as const,
        state: nextState,
        event: makeLifecycleEvent(
          nextState,
          input.rejectedAtMs,
          'Resume rejected; acknowledged paused state preserved',
          {
            checkpointId: state.checkpoint.checkpointId,
            checkpointRevision: state.checkpoint.checkpointRevision,
            resumeRequestId: input.resumeRequestId,
          },
        ),
      });
    }

    case 'markResumeAckLost': {
      const parsedScope = JoyCodePauseLookupScopeSchema.safeParse(action.identity);
      if (
        !parsedScope.success ||
        !safeId.safeParse(action.resumeRequestId).success ||
        !boundedCount.safeParse(action.eventSequence).success ||
        !nonNegativeInt.safeParse(action.atMs).success
      ) {
        return reject(state, 'invalid_payload');
      }

      const scopeIssue = validateScopeBinding(state, parsedScope.data);
      if (scopeIssue) return reject(state, scopeIssue);

      if (state.status !== 'resuming' || !state.pendingResume) {
        return reject(state, 'invalid_transition');
      }
      if (state.pendingResume.resumeRequestId !== action.resumeRequestId) {
        return reject(state, 'resume_request_mismatch');
      }
      if (action.eventSequence <= state.identity.eventSequence) {
        return reject(state, 'stale_event_sequence');
      }

      const nextState: JoyCodePauseState = deepFreeze({
        ...state,
        identity: {
          ...state.identity,
          eventSequence: action.eventSequence,
        },
        status: 'resuming_unknown' as const,
        admissionOpen: false,
        activeClockRunning: false,
      });

      return deepFreeze({
        status: 'applied' as const,
        state: nextState,
        event: makeLifecycleEvent(
          nextState,
          action.atMs,
          'Resume acknowledgement lost; reconciliation required before further continuation',
          {
            resumeRequestId: action.resumeRequestId,
            ...(state.checkpoint
              ? {
                  checkpointId: state.checkpoint.checkpointId,
                  checkpointRevision: state.checkpoint.checkpointRevision,
                }
              : {}),
          },
        ),
      });
    }

    case 'reconcileResumingUnknown': {
      const parsed = JoyCodeResumeReconcileInputSchema.safeParse(action.input);
      if (!parsed.success) return reject(state, 'invalid_payload');
      const input = parsed.data;

      const scopeIssue = validateScopeBinding(state, input);
      if (scopeIssue) return reject(state, scopeIssue);

      if (state.status !== 'resuming_unknown' || !state.pendingResume) {
        return reject(state, 'invalid_transition');
      }
      if (state.pendingResume.resumeRequestId !== input.resumeRequestId) {
        return reject(state, 'resume_request_mismatch');
      }
      if (input.eventSequence <= state.identity.eventSequence) {
        return reject(state, 'stale_event_sequence');
      }

      if (input.outcome === 'confirmed_running') {
        if (!state.checkpoint) return reject(state, 'checkpoint_cas_mismatch');
        if (
          input.nextAttemptId === state.identity.attemptId ||
          input.nextAttemptEpoch !== state.identity.attemptEpoch + 1
        ) {
          return reject(state, 'invalid_next_attempt');
        }
        if (!budgetsNeverExceed(input.remainingBudgets, state.checkpoint.remainingBudgets)) {
          return reject(state, 'budget_reset_forbidden');
        }

        const nextWorkPhase: JoyCodePauseWorkPhase =
          state.pendingResume.resumeAction === 'return_to_awaiting_approval'
            ? 'awaitingApproval'
            : 'planning';

        const appliedSteeringRequestIds =
          state.pendingResume.hasSteeringInstruction &&
          !state.appliedSteeringRequestIds.includes(input.resumeRequestId)
            ? [...state.appliedSteeringRequestIds, input.resumeRequestId]
            : state.appliedSteeringRequestIds;

        const nextState: JoyCodePauseState = deepFreeze({
          schemaVersion: PAUSE_PROTOCOL_SCHEMA_VERSION,
          identity: {
            ...state.identity,
            attemptId: input.nextAttemptId,
            attemptEpoch: input.nextAttemptEpoch,
            eventSequence: input.eventSequence,
          },
          status: 'running' as const,
          admissionOpen: true,
          workPhase: nextWorkPhase,
          activeClockRunning: true,
          lastActiveClockTickMs: input.reconciledAtMs,
          remainingBudgets: input.remainingBudgets,
          wallClockExpirations: state.wallClockExpirations,
          localOperations: [],
          externalJobs: state.externalJobs,
          knownReceiptIds: state.knownReceiptIds,
          checkpoint: state.checkpoint,
          preservedClickSnapshots: state.preservedClickSnapshots,
          appliedSteeringRequestIds,
          requestLedger: state.requestLedger,
          unresolvedOperationIds: [],
        });

        return deepFreeze({
          status: 'applied' as const,
          state: nextState,
          event: makeLifecycleEvent(
            nextState,
            input.reconciledAtMs,
            'Reconciled lost resume acknowledgement as running',
            {
              checkpointId: state.checkpoint.checkpointId,
              checkpointRevision: state.checkpoint.checkpointRevision,
              resumeRequestId: input.resumeRequestId,
            },
          ),
        });
      }

      if (input.outcome === 'confirmed_paused') {
        const nextState: JoyCodePauseState = deepFreeze({
          schemaVersion: PAUSE_PROTOCOL_SCHEMA_VERSION,
          identity: {
            ...state.identity,
            eventSequence: input.eventSequence,
          },
          status: 'paused' as const,
          admissionOpen: false,
          workPhase: state.workPhase,
          activeClockRunning: false,
          lastActiveClockTickMs: state.lastActiveClockTickMs,
          remainingBudgets: state.remainingBudgets,
          wallClockExpirations: state.wallClockExpirations,
          localOperations: state.localOperations,
          externalJobs: state.externalJobs,
          knownReceiptIds: state.knownReceiptIds,
          ...(state.activePauseRequestId !== undefined
            ? { activePauseRequestId: state.activePauseRequestId }
            : {}),
          ...(state.activeClickSnapshot !== undefined
            ? { activeClickSnapshot: state.activeClickSnapshot }
            : {}),
          ...(state.checkpoint !== undefined ? { checkpoint: state.checkpoint } : {}),
          preservedClickSnapshots: state.preservedClickSnapshots,
          appliedSteeringRequestIds: state.appliedSteeringRequestIds,
          requestLedger: state.requestLedger,
          unresolvedOperationIds: [],
        });

        return deepFreeze({
          status: 'applied' as const,
          state: nextState,
          event: makeLifecycleEvent(
            nextState,
            input.reconciledAtMs,
            'Reconciled lost resume acknowledgement as still paused',
            {
              resumeRequestId: input.resumeRequestId,
              ...(state.checkpoint
                ? {
                    checkpointId: state.checkpoint.checkpointId,
                    checkpointRevision: state.checkpoint.checkpointRevision,
                  }
                : {}),
            },
          ),
        });
      }

      // confirmed_terminal
      const nextState: JoyCodePauseState = deepFreeze({
        ...state,
        identity: {
          ...state.identity,
          eventSequence: input.eventSequence,
        },
        status: input.terminalOutcome,
        admissionOpen: false,
        activeClockRunning: false,
        ...(input.errorCode !== undefined ? { terminalErrorCode: input.errorCode } : {}),
      });

      return deepFreeze({
        status: 'applied' as const,
        state: nextState,
        event: makeLifecycleEvent(
          nextState,
          input.reconciledAtMs,
          `Reconciled lost resume acknowledgement as terminal (${input.terminalOutcome})`,
          {
            resumeRequestId: input.resumeRequestId,
          },
        ),
      });
    }

    case 'evaluateDeadlines': {
      const parsedScope = JoyCodePauseLookupScopeSchema.safeParse(action.identity);
      if (
        !parsedScope.success ||
        !boundedCount.safeParse(action.eventSequence).success ||
        !nonNegativeInt.safeParse(action.nowMs).success
      ) {
        return reject(state, 'invalid_payload');
      }
      const scopeIssue = validateScopeBinding(state, parsedScope.data);
      if (scopeIssue) return reject(state, scopeIssue);

      if (isJoyCodePauseTerminalState(state.status)) {
        return reject(state, 'run_already_terminal');
      }
      if (action.eventSequence <= state.identity.eventSequence) {
        return reject(state, 'stale_event_sequence');
      }

      // 1. Pause settlement deadline exceeded -> bounded recovery terminal outcome `interrupted`
      //    (NEVER silently downgraded to `paused` when operations remain unsettled).
      if (
        state.status === 'pauseRequested' &&
        state.wallClockExpirations.pauseSettlementDeadlineMs !== undefined &&
        action.nowMs > state.wallClockExpirations.pauseSettlementDeadlineMs
      ) {
        const unresolved = getUnsettledLocalOperationIds(state.localOperations);
        const nextState: JoyCodePauseState = deepFreeze({
          ...state,
          identity: {
            ...state.identity,
            eventSequence: action.eventSequence,
          },
          status: 'interrupted' as const,
          admissionOpen: false,
          activeClockRunning: false,
          unresolvedOperationIds: unresolved,
          terminalErrorCode: 'JOY_AGENT_TIMEOUT',
        });

        return deepFreeze({
          status: 'applied' as const,
          state: nextState,
          unresolvedOperationIds: unresolved,
          event: makeLifecycleEvent(
            nextState,
            action.nowMs,
            'Pause settlement deadline exceeded; transitioned to interrupted recovery outcome',
            {
              ...(state.activePauseRequestId !== undefined
                ? { pauseRequestId: state.activePauseRequestId }
                : {}),
            },
          ),
        });
      }

      // 2. Resume acknowledgement deadline exceeded -> `resuming_unknown` (never claims `paused`).
      if (
        state.status === 'resuming' &&
        state.pendingResume !== undefined &&
        action.nowMs > state.pendingResume.resumeAckDeadlineMs
      ) {
        const nextState: JoyCodePauseState = deepFreeze({
          ...state,
          identity: {
            ...state.identity,
            eventSequence: action.eventSequence,
          },
          status: 'resuming_unknown' as const,
          admissionOpen: false,
          activeClockRunning: false,
        });

        return deepFreeze({
          status: 'applied' as const,
          state: nextState,
          event: makeLifecycleEvent(
            nextState,
            action.nowMs,
            'Resume acknowledgement deadline exceeded; entered resuming_unknown',
            {
              resumeRequestId: state.pendingResume.resumeRequestId,
              ...(state.checkpoint
                ? {
                    checkpointId: state.checkpoint.checkpointId,
                    checkpointRevision: state.checkpoint.checkpointRevision,
                  }
                : {}),
            },
          ),
        });
      }

      // 3. Checkpoint wall-clock expiration while paused -> terminal `expired`.
      if (
        state.status === 'paused' &&
        state.wallClockExpirations.checkpointExpiresAtMs !== undefined &&
        action.nowMs > state.wallClockExpirations.checkpointExpiresAtMs
      ) {
        const nextState: JoyCodePauseState = deepFreeze({
          ...state,
          identity: {
            ...state.identity,
            eventSequence: action.eventSequence,
          },
          status: 'expired' as const,
          admissionOpen: false,
          activeClockRunning: false,
        });

        return deepFreeze({
          status: 'applied' as const,
          state: nextState,
          event: makeLifecycleEvent(nextState, action.nowMs, 'Paused checkpoint expired', {
            ...(state.checkpoint
              ? {
                  checkpointId: state.checkpoint.checkpointId,
                  checkpointRevision: state.checkpoint.checkpointRevision,
                }
              : {}),
          }),
        });
      }

      return deepFreeze({ status: 'applied' as const, state });
    }

    case 'terminate': {
      const parsedScope = JoyCodePauseLookupScopeSchema.safeParse(action.identity);
      const parsedOutcome = z.enum(JOY_CODE_PAUSE_TERMINAL_OUTCOMES).safeParse(action.outcome);
      if (
        !parsedScope.success ||
        !parsedOutcome.success ||
        !boundedCount.safeParse(action.eventSequence).success ||
        !nonNegativeInt.safeParse(action.atMs).success
      ) {
        return reject(state, 'invalid_payload');
      }

      const scopeIssue = validateScopeBinding(state, parsedScope.data);
      if (scopeIssue) return reject(state, scopeIssue);

      if (isJoyCodePauseTerminalState(state.status)) {
        return reject(state, 'run_already_terminal');
      }
      if (action.eventSequence <= state.identity.eventSequence) {
        return reject(state, 'stale_event_sequence');
      }

      const nextState: JoyCodePauseState = deepFreeze({
        ...state,
        identity: {
          ...state.identity,
          eventSequence: action.eventSequence,
        },
        status: parsedOutcome.data,
        admissionOpen: false,
        activeClockRunning: false,
        ...(action.errorCode !== undefined ? { terminalErrorCode: action.errorCode } : {}),
      });

      return deepFreeze({
        status: 'applied' as const,
        state: nextState,
        event: makeLifecycleEvent(nextState, action.atMs, `Run terminated (${parsedOutcome.data})`),
      });
    }
  }
}
