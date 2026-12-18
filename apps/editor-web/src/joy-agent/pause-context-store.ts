/**
 * Immutable pause-context capture, bounded interrupted-evidence persistence,
 * idempotent Send-and-Resume orchestration, and continuation revalidation (`CI-2-01..04`).
 *
 * ZERO `node:*` imports — runs strictly in browser/editor-web.
 */

import {
  JOY_CODE_PAUSE_MAX_BYTES,
  PAUSE_PROTOCOL_SCHEMA_VERSION,
  parseJoyCodeClickContextSnapshot,
  parseJoyCodeSafeCheckpoint,
  type JoyCodeClickContextSnapshot,
  type JoyCodePauseControllerPort,
  type JoyCodePauseHostAdapter,
  type JoyCodePauseLookupScope,
  type JoyCodePauseState,
  type JoyCodePauseWorkPhase,
  type JoyCodePlayheadSample,
  type JoyCodePreparedProposalRef,
  type JoyCodeResumeAuthoritySnapshot,
  type JoyCodeResumeBeginResult,
  type JoyCodeRetargetContext,
  type JoyCodeSafeCheckpoint,
  type JoyCodeSelectedRange,
  type JoyCodeSourceTime,
  type JoyCodeTargetOccurrence,
} from '@joy-media/joy-agent-engine';

export interface PauseContextStorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem?: ((key: string) => void) | undefined;
}

const REDACT_PUBLIC_PATTERNS: readonly [RegExp, string][] = [
  [/Bearer\s+[A-Za-z0-9._-]{6,}/giu, 'Bearer [redacted]'],
  [/sk-[A-Za-z0-9]{12,}/gu, '[redacted-key]'],
  [/([A-Za-z]:\\[^\s"',;)]+)/gu, '[local-path]'],
  [/(\/(?:Users|home|var|private|Volumes)\/[^\s"',;)]+)/gu, '[local-path]'],
];

function sanitizePublicSummary(raw: string): string {
  let clean = raw.trim();
  for (const [pattern, replacement] of REDACT_PUBLIC_PATTERNS) {
    clean = clean.replace(pattern, replacement);
  }
  return clean.length > 500 ? `${clean.slice(0, 497)}…` : clean;
}

function formatSmpteTimecode(
  frameIndex: number,
  fpsNumerator: number,
  fpsDenominator: number,
  convention: 'smpte-ndf' | 'smpte-df' | 'frames' | 'seconds-ms',
): string {
  const nominalFps = Math.max(1, Math.round(fpsNumerator / fpsDenominator));
  if (convention === 'frames') return `${frameIndex}f`;
  if (convention === 'seconds-ms') {
    const ms = Math.round((frameIndex * fpsDenominator * 1000) / fpsNumerator);
    const secs = Math.floor(ms / 1000);
    return `${secs}.${String(ms % 1000).padStart(3, '0')}s`;
  }
  const ff = frameIndex % nominalFps;
  const totalSeconds = Math.floor(frameIndex / nominalFps);
  const ss = totalSeconds % 60;
  const totalMinutes = Math.floor(totalSeconds / 60);
  const mm = totalMinutes % 60;
  const hh = Math.floor(totalMinutes / 60);
  const sep = convention === 'smpte-df' ? ';' : ':';
  return `${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}:${String(ss).padStart(2, '0')}${sep}${String(ff).padStart(2, '0')}`;
}

export interface CapturePauseClickSnapshotInput {
  readonly snapshotId: string;
  readonly capturedAtMs: number;
  readonly savedProjectRevision: string;
  readonly draftRevision: string;
  readonly compositionId?: string | undefined;
  /** Synchronous single-sample playhead reading. Omit `playheadUs` when unavailable — NEVER fabricates `0`. */
  readonly playheadSample:
    | {
        readonly available: true;
        readonly playheadUs: number;
        readonly fpsNumerator: number;
        readonly fpsDenominator: number;
        readonly timecodeConvention?: 'smpte-ndf' | 'smpte-df' | 'frames' | 'seconds-ms';
        readonly transportState: 'playing' | 'paused';
      }
    | {
        readonly available: false;
        readonly reason:
          | 'no-active-sequence'
          | 'unloaded-timeline'
          | 'headless-context'
          | 'clock-unverified'
          | 'unknown';
        readonly transportState?: 'playing' | 'paused' | 'unknown';
      };
  /** Verified source-time mapping if available; stays explicitly unavailable otherwise. */
  readonly sourceTimeSample?:
    | {
        readonly available: true;
        readonly sourceTimeUs: number;
        readonly mappingConfidence: 'verified-exact' | 'verified-retimed';
        readonly mediaAssetId: string;
      }
    | {
        readonly available: false;
        readonly reason:
          | 'playhead-unavailable'
          | 'no-selected-clip'
          | 'unmapped-generator'
          | 'unverified-mapping'
          | 'unknown';
      };
  readonly userSelection: {
    readonly selectedTargets: readonly JoyCodeTargetOccurrence[];
    readonly primaryTarget?: JoyCodeTargetOccurrence | undefined;
    readonly activeSurface: string;
    readonly activeTool?: string | undefined;
    readonly activeRoute?: string | undefined;
    readonly visibleSemanticAnchor?: string | undefined;
    readonly selectedRange?: JoyCodeSelectedRange | undefined;
  };
  readonly interruptedWork: {
    readonly publicTaskSummary: string;
    readonly operationOrToolName?: string | undefined;
    readonly agentTargetIds: readonly string[];
    readonly agentTargetOccurrencePath?: readonly string[] | undefined;
    readonly workPhase: JoyCodePauseWorkPhase;
    readonly activeCallIds: readonly string[];
    readonly preparedProposal?: JoyCodePreparedProposalRef | undefined;
    readonly lastCompletedEventSeq: number;
    readonly knownReceiptIds: readonly string[];
  };
  readonly contextRevision?: number;
}

/**
 * Captures an immutable click-time context snapshot synchronously from one
 * editor-state sample (`CI-2-01`). Unavailable playhead/source times stay
 * explicitly unavailable and NEVER fabricate `0`. Private paths/credentials are
 * scrubbed; screenshots and private model reasoning are never attached.
 */
export function captureImmutablePauseClickSnapshot(
  input: CapturePauseClickSnapshotInput,
): JoyCodeClickContextSnapshot {
  let playhead: JoyCodePlayheadSample;
  if (input.playheadSample.available) {
    const playheadUs = Math.max(0, Math.trunc(input.playheadSample.playheadUs));
    const fpsNumerator = Math.max(1, Math.trunc(input.playheadSample.fpsNumerator));
    const fpsDenominator = Math.max(1, Math.trunc(input.playheadSample.fpsDenominator));
    const convention = input.playheadSample.timecodeConvention ?? 'smpte-ndf';
    const frameIndex = Math.floor((playheadUs * fpsNumerator) / (1_000_000 * fpsDenominator));
    const canonicalFrameStartUs = Math.min(
      playheadUs,
      Math.floor((frameIndex * 1_000_000 * fpsDenominator) / fpsNumerator),
    );
    playhead = {
      status: 'available',
      playheadUs,
      fpsNumerator,
      fpsDenominator,
      frameIndex,
      canonicalFrameStartUs,
      displayTimecode: formatSmpteTimecode(frameIndex, fpsNumerator, fpsDenominator, convention),
      timecodeConvention: convention,
      transportState: input.playheadSample.transportState,
    };
  } else {
    playhead = {
      status: 'unavailable',
      reason: input.playheadSample.reason,
      transportState: input.playheadSample.transportState ?? 'unknown',
    };
  }

  let sourceTime: JoyCodeSourceTime;
  if (playhead.status === 'unavailable') {
    sourceTime = { status: 'unavailable', reason: 'playhead-unavailable' };
  } else if (input.sourceTimeSample?.available) {
    sourceTime = {
      status: 'available',
      sourceTimeUs: Math.max(0, Math.trunc(input.sourceTimeSample.sourceTimeUs)),
      mappingConfidence: input.sourceTimeSample.mappingConfidence,
      mediaAssetId: input.sourceTimeSample.mediaAssetId,
    };
  } else {
    sourceTime = {
      status: 'unavailable',
      reason: input.sourceTimeSample?.reason ?? 'no-selected-clip',
    };
  }

  const candidate: JoyCodeClickContextSnapshot = {
    schemaVersion: PAUSE_PROTOCOL_SCHEMA_VERSION,
    snapshotId: input.snapshotId,
    capturedAtMs: Math.max(0, Math.trunc(input.capturedAtMs)),
    savedProjectRevision: input.savedProjectRevision,
    draftRevision: input.draftRevision,
    ...(input.compositionId === undefined ? {} : { compositionId: input.compositionId }),
    playhead,
    sourceTime,
    userSelection: {
      selectedTargets: input.userSelection.selectedTargets,
      ...(input.userSelection.primaryTarget === undefined
        ? {}
        : { primaryTarget: input.userSelection.primaryTarget }),
      activeSurface: input.userSelection.activeSurface,
      ...(input.userSelection.activeTool === undefined
        ? {}
        : { activeTool: input.userSelection.activeTool }),
      ...(input.userSelection.activeRoute === undefined
        ? {}
        : { activeRoute: input.userSelection.activeRoute }),
      ...(input.userSelection.visibleSemanticAnchor === undefined
        ? {}
        : { visibleSemanticAnchor: input.userSelection.visibleSemanticAnchor }),
      ...(input.userSelection.selectedRange === undefined
        ? {}
        : { selectedRange: input.userSelection.selectedRange }),
    },
    interruptedWork: {
      publicTaskSummary: sanitizePublicSummary(input.interruptedWork.publicTaskSummary),
      ...(input.interruptedWork.operationOrToolName === undefined
        ? {}
        : { operationOrToolName: input.interruptedWork.operationOrToolName }),
      agentTargetIds: input.interruptedWork.agentTargetIds,
      ...(input.interruptedWork.agentTargetOccurrencePath === undefined
        ? {}
        : { agentTargetOccurrencePath: input.interruptedWork.agentTargetOccurrencePath }),
      workPhase: input.interruptedWork.workPhase,
      activeCallIds: input.interruptedWork.activeCallIds,
      ...(input.interruptedWork.preparedProposal === undefined
        ? {}
        : { preparedProposal: input.interruptedWork.preparedProposal }),
      lastCompletedEventSeq: Math.max(0, Math.trunc(input.interruptedWork.lastCompletedEventSeq)),
      knownReceiptIds: input.interruptedWork.knownReceiptIds,
    },
    contextRevision: Math.max(1, Math.trunc(input.contextRevision ?? 1)),
  };

  return parseJoyCodeClickContextSnapshot(candidate);
}

/**
 * Persisted interrupted-evidence record stored per project/session/run (`CI-2-02`).
 * Reloading restores ONLY passive evidence — NEVER a live writer/pause lease or executable transcript.
 */
export interface PersistedPausedInterventionRecord {
  readonly schemaVersion: typeof PAUSE_PROTOCOL_SCHEMA_VERSION;
  readonly interventionId: string;
  readonly projectId: string;
  readonly projectGeneration: number;
  readonly sessionId: string;
  readonly sessionGeneration: number;
  readonly runId: string;
  readonly draftText: string;
  readonly composerDismissed: boolean;
  readonly clickSnapshot: JoyCodeClickContextSnapshot;
  readonly checkpoint?: JoyCodeSafeCheckpoint | undefined;
  readonly updatedAtMs: number;
  readonly restoredLiveLease: false;
  readonly autoExecuteTranscript: false;
}

const STORAGE_PREFIX = 'joy-code-paused-intervention:v1:';
const encoder = new TextEncoder();

function storageKeyForScope(scope: {
  readonly projectId: string;
  readonly sessionId: string;
  readonly runId: string;
}): string {
  return `${STORAGE_PREFIX}${scope.projectId}:${scope.sessionId}:${scope.runId}`;
}

const FORBIDDEN_PRIVATE_KEYS = [
  'privateContinuation',
  'providerReasoning',
  'thinkingSignature',
  'apiKey',
  'bearerToken',
  'authorization',
] as const;

export function savePausedInterventionEvidence(
  storage: PauseContextStorageLike,
  record: Omit<PersistedPausedInterventionRecord, 'restoredLiveLease' | 'autoExecuteTranscript'>,
):
  | { readonly saved: true; readonly bytes: number }
  | { readonly saved: false; readonly reason: string } {
  // Reject private continuation fields or oversized payloads before persistence (`CI-2-02`).
  const rawRecord = record as unknown as Record<string, unknown>;
  for (const key of FORBIDDEN_PRIVATE_KEYS) {
    if (key in rawRecord) {
      return { saved: false, reason: `Forbidden private field "${key}" cannot be persisted.` };
    }
  }
  parseJoyCodeClickContextSnapshot(record.clickSnapshot);
  if (record.checkpoint !== undefined) {
    parseJoyCodeSafeCheckpoint(record.checkpoint);
  }
  const normalized: PersistedPausedInterventionRecord = Object.freeze({
    ...record,
    restoredLiveLease: false as const,
    autoExecuteTranscript: false as const,
  });
  const serialized = JSON.stringify(normalized);
  const bytes = encoder.encode(serialized).byteLength;
  if (bytes > JOY_CODE_PAUSE_MAX_BYTES) {
    return {
      saved: false,
      reason: `Paused intervention record (${bytes} bytes) exceeds ${JOY_CODE_PAUSE_MAX_BYTES}-byte limit.`,
    };
  }
  storage.setItem(storageKeyForScope(record), serialized);
  return { saved: true, bytes };
}

export function loadPausedInterventionEvidence(
  storage: PauseContextStorageLike,
  expectedScope: JoyCodePauseLookupScope,
):
  | { readonly found: true; readonly record: PersistedPausedInterventionRecord }
  | { readonly found: false; readonly reason?: string } {
  const raw = storage.getItem(storageKeyForScope(expectedScope));
  if (raw === null) return { found: false };
  if (encoder.encode(raw).byteLength > JOY_CODE_PAUSE_MAX_BYTES) {
    return { found: false, reason: 'oversized_record' };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { found: false, reason: 'invalid_json' };
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { found: false, reason: 'invalid_record' };
  }
  const obj = parsed as Record<string, unknown>;
  for (const key of FORBIDDEN_PRIVATE_KEYS) {
    if (key in obj) {
      return { found: false, reason: 'forbidden_private_continuation' };
    }
  }
  if (
    obj.schemaVersion !== PAUSE_PROTOCOL_SCHEMA_VERSION ||
    obj.projectId !== expectedScope.projectId ||
    obj.projectGeneration !== expectedScope.projectGeneration ||
    obj.sessionId !== expectedScope.sessionId ||
    obj.sessionGeneration !== expectedScope.sessionGeneration ||
    obj.runId !== expectedScope.runId ||
    typeof obj.interventionId !== 'string' ||
    typeof obj.draftText !== 'string' ||
    typeof obj.composerDismissed !== 'boolean' ||
    typeof obj.updatedAtMs !== 'number'
  ) {
    return { found: false, reason: 'stale_generation_or_scope' };
  }
  try {
    const clickSnapshot = parseJoyCodeClickContextSnapshot(obj.clickSnapshot);
    const checkpoint =
      obj.checkpoint === undefined ? undefined : parseJoyCodeSafeCheckpoint(obj.checkpoint);
    return {
      found: true,
      record: Object.freeze({
        schemaVersion: PAUSE_PROTOCOL_SCHEMA_VERSION,
        interventionId: obj.interventionId,
        projectId: obj.projectId,
        projectGeneration: obj.projectGeneration,
        sessionId: obj.sessionId,
        sessionGeneration: obj.sessionGeneration,
        runId: obj.runId,
        draftText: obj.draftText,
        composerDismissed: obj.composerDismissed,
        clickSnapshot,
        ...(checkpoint === undefined ? {} : { checkpoint }),
        updatedAtMs: obj.updatedAtMs,
        restoredLiveLease: false as const,
        autoExecuteTranscript: false as const,
      }),
    };
  } catch {
    return { found: false, reason: 'schema_validation_failed' };
  }
}

export function clearPausedInterventionEvidence(
  storage: PauseContextStorageLike,
  scope: { readonly projectId: string; readonly sessionId: string; readonly runId: string },
): void {
  const key = storageKeyForScope(scope);
  if (typeof storage.removeItem === 'function') {
    storage.removeItem(key);
  } else {
    storage.setItem(key, '');
  }
}

export interface SendAndResumeOutcome {
  readonly status: 'resumed' | 'idempotent_duplicate' | 'resuming_unknown' | 'rejected';
  readonly appendedUserMessage: string | undefined;
  readonly draftPreserved: string;
  readonly state: JoyCodePauseState;
  readonly beginResult?: JoyCodeResumeBeginResult | undefined;
  readonly preservedOriginalClickSnapshot: JoyCodeClickContextSnapshot | undefined;
  readonly autoSeekedOrPlayed: false;
  readonly grantedUploadOrSpendConsent: false;
}

/**
 * Idempotent Send-and-Resume orchestrator (`CI-2-03`, `CI-2-04`):
 * - Empty Resume creates NO empty message and returns to `awaitingApproval` when pending.
 * - Nonempty steering appends the instruction at most once per `resumeRequestId`.
 * - Lost ack transitions to `resuming_unknown` while retaining draft text until reconciled.
 * - Rejection retains draft text and acknowledged `paused` state.
 * - Never auto-seeks, starts playback, replays completed tools, or grants upload/spend consent.
 */
export async function executeIdempotentSendAndResume(options: {
  readonly host: JoyCodePauseHostAdapter;
  readonly controller: JoyCodePauseControllerPort;
  readonly scope: JoyCodePauseLookupScope;
  readonly resumeRequestId: string;
  readonly draftText: string;
  readonly steeringChangesIntent?: boolean | undefined;
  readonly retargetContext?: JoyCodeRetargetContext | undefined;
  readonly allowReplanOnTargetConflict?: boolean | undefined;
  readonly authority: JoyCodeResumeAuthoritySnapshot;
  readonly appendUserMessageOnce: (requestId: string, text: string) => boolean;
  readonly simulateLostAck?: boolean | undefined;
  readonly nextAttemptId: string;
  readonly now?: () => number;
}): Promise<SendAndResumeOutcome> {
  const now = options.now ?? (() => Date.now());
  const current = options.controller.getState();
  const checkpoint = current.checkpoint;
  if (checkpoint === undefined) {
    return Object.freeze({
      status: 'rejected' as const,
      appendedUserMessage: undefined,
      draftPreserved: options.draftText,
      state: current,
      preservedOriginalClickSnapshot: current.activeClickSnapshot,
      autoSeekedOrPlayed: false as const,
      grantedUploadOrSpendConsent: false as const,
    });
  }

  const trimmed = options.draftText.trim();
  const beginResult = await options.host.beginResume(
    {
      schemaVersion: PAUSE_PROTOCOL_SCHEMA_VERSION,
      projectId: options.scope.projectId,
      projectGeneration: options.scope.projectGeneration,
      sessionId: options.scope.sessionId,
      sessionGeneration: options.scope.sessionGeneration,
      runId: options.scope.runId,
      eventSequence: current.identity.eventSequence + 1,
      resumeRequestId: options.resumeRequestId,
      expectedCheckpointId: checkpoint.checkpointId,
      expectedCheckpointRevision: checkpoint.checkpointRevision,
      expectedPausedAttemptEpoch: current.identity.attemptEpoch,
      requestedAtMs: now(),
      ...(trimmed.length > 0 ? { steeringInstruction: trimmed } : {}),
      ...(options.steeringChangesIntent === undefined
        ? {}
        : { steeringChangesIntent: options.steeringChangesIntent }),
      ...(options.retargetContext === undefined
        ? {}
        : { retargetContext: options.retargetContext }),
      ...(options.allowReplanOnTargetConflict === undefined
        ? {}
        : { allowReplanOnTargetConflict: options.allowReplanOnTargetConflict }),
    },
    options.authority,
  );

  if (beginResult.status === 'idempotent_duplicate') {
    return Object.freeze({
      status: 'idempotent_duplicate' as const,
      appendedUserMessage: undefined,
      draftPreserved: '',
      state: beginResult.state,
      beginResult,
      preservedOriginalClickSnapshot: beginResult.validation.preservedClickSnapshot,
      autoSeekedOrPlayed: false as const,
      grantedUploadOrSpendConsent: false as const,
    });
  }

  if (beginResult.status === 'rejected') {
    return Object.freeze({
      status: 'rejected' as const,
      appendedUserMessage: undefined,
      // Draft text is ALWAYS preserved on rejection so the user never loses typing.
      draftPreserved: options.draftText,
      state: beginResult.state,
      beginResult,
      preservedOriginalClickSnapshot: beginResult.validation.preservedClickSnapshot,
      autoSeekedOrPlayed: false as const,
      grantedUploadOrSpendConsent: false as const,
    });
  }

  if (options.simulateLostAck) {
    const unknown = options.host.markResumeAckLost({
      scope: options.scope,
      resumeRequestId: options.resumeRequestId,
      atMs: now(),
    });
    return Object.freeze({
      status: 'resuming_unknown' as const,
      appendedUserMessage: undefined,
      // Keep text until original request is reconciled.
      draftPreserved: options.draftText,
      state: unknown.state,
      beginResult,
      preservedOriginalClickSnapshot: beginResult.validation.preservedClickSnapshot,
      autoSeekedOrPlayed: false as const,
      grantedUploadOrSpendConsent: false as const,
    });
  }

  const acked = await options.host.acknowledgeResume({
    schemaVersion: PAUSE_PROTOCOL_SCHEMA_VERSION,
    projectId: options.scope.projectId,
    projectGeneration: options.scope.projectGeneration,
    sessionId: options.scope.sessionId,
    sessionGeneration: options.scope.sessionGeneration,
    runId: options.scope.runId,
    resumeRequestId: options.resumeRequestId,
    nextAttemptId: options.nextAttemptId,
    nextAttemptEpoch: current.identity.attemptEpoch + 1,
    eventSequence: beginResult.state.identity.eventSequence + 1,
    acknowledgedAtMs: now(),
    remainingBudgets: beginResult.state.remainingBudgets,
    continuationCapability: beginResult.validation.continuationMode,
  });

  if (acked.status !== 'applied') {
    return Object.freeze({
      status: 'rejected' as const,
      appendedUserMessage: undefined,
      draftPreserved: options.draftText,
      state: acked.state,
      beginResult,
      preservedOriginalClickSnapshot: beginResult.validation.preservedClickSnapshot,
      autoSeekedOrPlayed: false as const,
      grantedUploadOrSpendConsent: false as const,
    });
  }

  let appendedUserMessage: string | undefined;
  if (trimmed.length > 0 && options.appendUserMessageOnce(options.resumeRequestId, trimmed)) {
    appendedUserMessage = trimmed;
  }

  return Object.freeze({
    status: 'resumed' as const,
    appendedUserMessage,
    draftPreserved: '',
    state: acked.state,
    beginResult,
    preservedOriginalClickSnapshot: beginResult.validation.preservedClickSnapshot,
    autoSeekedOrPlayed: false as const,
    grantedUploadOrSpendConsent: false as const,
  });
}
