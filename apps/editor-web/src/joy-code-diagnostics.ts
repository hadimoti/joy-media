import {
  isJoyCodeProjectSessionContract,
  type JoyCodeSessionEvent,
} from '@joy-media/project-persistence';
import {
  isJoyAgentRunControllerSnapshot,
  type JoyAgentRunControllerSnapshot,
} from './joy-agent/run-controller.js';
import { joyCodeRunConversationId } from './joy-code-run-scope.js';

export interface JoyCodeSessionSupportEvent {
  readonly sequence: number;
  readonly revision: number;
  readonly kind: JoyCodeSessionEvent['kind'];
  readonly summaryCode: JoyCodeSessionEvent['summaryCode'];
  readonly runId?: string;
  readonly baseRevision?: string;
  readonly resultRevision?: string;
  readonly operationCount?: number;
}

export interface JoyCodeSessionSupportReport {
  readonly schemaVersion: 1;
  readonly status: 'ready' | 'corrupt' | 'session-missing';
  readonly scope: { readonly sessionId?: string; readonly runId?: string };
  readonly session?: {
    readonly revision: number;
    readonly status: 'draft' | 'planning' | 'completed' | 'failed';
    readonly messageCount: number;
    readonly draftPresent: boolean;
    readonly eventCount: number;
    readonly truncatedEventCount: number;
  };
  readonly events: readonly JoyCodeSessionSupportEvent[];
  readonly run?: {
    readonly runId: string;
    readonly epoch: number;
    readonly sequence: number;
    readonly stage: JoyAgentRunControllerSnapshot['state'];
    readonly errorCode?: string;
    readonly changeSetVersion: number;
    readonly phase?: string;
    readonly phaseElapsedMs?: number;
    /** Internal timestamp used to refresh elapsed time; removed by serialization. */
    readonly phaseStartedAt?: string;
    readonly recoveryOutcome?: 'interrupted';
  };
}

export interface JoyCodeSupportPhaseTiming {
  readonly runId: string | undefined;
  readonly phase: string | undefined;
  readonly phaseStartedAt: string | undefined;
}

const MAX_EXPORTED_EVENTS = 40;
const MAX_PHASE_ELAPSED_MS = 24 * 60 * 60 * 1000;
const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const UNSAFE_ID_TEXT =
  /(?:bearer\s+|sk-[A-Za-z0-9_-]{16,}|AIza[A-Za-z0-9_-]{20,}|https?:\/\/|ftp:\/\/|blob:|data:|file:|opfs:|(?:[A-Za-z]:[\\/])|(?:api[_-]?key|authorization|secret|token|password|credential|private[_-]?key)\s*[:=]?)/i;
const SAFE_REVISION = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const SAFE_SESSION_STATUSES = new Set(['draft', 'planning', 'completed', 'failed']);
const SAFE_EVENT_KINDS = new Set([
  'session.created',
  'session.activated',
  'session.renamed',
  'session.archived',
  'session.restored',
  'plan.approved',
  'plan.applied',
  'run.failed',
  'run.cancelled',
  'migration.completed',
]);
const SAFE_SUMMARY_CODES = new Set([
  'session-lifecycle',
  'text-edit',
  'timeline-edit',
  'audio-edit',
  'asset-reference',
  'quality-review',
  'workflow-run',
  'migration',
]);
const SAFE_RUN_STATES = new Set([
  'idle',
  'inspecting',
  'preparing',
  'preview-ready',
  'awaiting-approval',
  'committing',
  'verifying',
  'completed',
  'failed',
  'cancel-requested',
  'cancelled',
  'interrupted',
]);
const SAFE_RUN_ERROR_CODES = new Set([
  'JOY_AGENT_ABORTED',
  'JOY_AGENT_TIMEOUT',
  'JOY_AGENT_CORS_OR_NETWORK',
  'JOY_AGENT_AUTH_FAILED',
  'JOY_AGENT_BILLING_REQUIRED',
  'JOY_AGENT_RESPONSE_TOO_LARGE',
  'JOY_AGENT_INVALID_TOOL',
  'JOY_AGENT_INVALID_PROPOSAL',
  'JOY_AGENT_STALE_REVISION',
  'JOY_AGENT_PROVIDER_INCOMPATIBLE',
  'JOY_AGENT_PROVIDER_UNAVAILABLE',
  'JOY_AGENT_RATE_LIMITED',
  'JOY_AGENT_TOOL_LIMIT',
  'JOY_AGENT_EMPTY_ANSWER',
  'JOY_AGENT_INTERRUPTED',
  'JOY_AGENT_VERIFICATION_FAILED',
]);
const SAFE_RUN_PHASES = new Set([
  'connecting',
  'thinking',
  'inspecting',
  'planning',
  'previewing',
  'awaiting-approval',
  'applying',
]);
const SAFE_ACTIVE_RUN_STATES = new Set([
  'inspecting',
  'preparing',
  'preview-ready',
  'awaiting-approval',
  'committing',
  'verifying',
  'cancel-requested',
]);

/** Builds a session-scoped JSON report from the safe session and run authorities. */
export function projectJoyCodeSessionSupportReport(
  value: unknown,
  sessionId: string,
  runSnapshot?: unknown,
  boundRunProjectId?: string,
  phaseTiming?: JoyCodeSupportPhaseTiming,
  nowMs = Date.now(),
): JoyCodeSessionSupportReport {
  if (!isJoyCodeProjectSessionContract(value)) {
    return { schemaVersion: 1, status: 'corrupt', scope: {}, events: [] };
  }
  const session = value.sessions.find((entry) => entry.id === sessionId);
  if (session === undefined) {
    return {
      schemaVersion: 1,
      status: 'session-missing',
      scope: { ...(isSafeId(sessionId) ? { sessionId } : {}) },
      events: [],
    };
  }

  const run =
    isJoyAgentRunControllerSnapshot(runSnapshot) &&
    runSnapshot.projectId === (boundRunProjectId ?? value.projectId) &&
    runSnapshot.conversationId === joyCodeRunConversationId(session.id) &&
    runSnapshot.run !== undefined &&
    isSafeId(runSnapshot.run.scope.runId)
      ? runSnapshot.run
      : undefined;
  const runId = run?.scope.runId;
  const scopedEvents = value.events.filter(
    (event) => event.sessionId === session.id && (runId === undefined || event.runId === runId),
  );
  const events = scopedEvents.slice(-MAX_EXPORTED_EVENTS).flatMap(projectSafeEvent);
  const safeSessionId = isSafeId(session.id) ? session.id : undefined;
  const safeRunId = runId !== undefined && isSafeId(runId) ? runId : undefined;
  const phaseElapsedMs =
    phaseTiming !== undefined &&
    phaseTiming.runId === safeRunId &&
    SAFE_ACTIVE_RUN_STATES.has(run?.state ?? '') &&
    isSafeRunPhase(phaseTiming.phase) &&
    phaseTiming.phaseStartedAt !== undefined
      ? projectPhaseElapsedMs(phaseTiming.phaseStartedAt, nowMs)
      : undefined;
  return {
    schemaVersion: 1,
    status: 'ready',
    scope: {
      ...(safeSessionId === undefined ? {} : { sessionId: safeSessionId }),
      ...(safeRunId === undefined ? {} : { runId: safeRunId }),
    },
    session: {
      revision: value.revision,
      status: session.conversation.status,
      messageCount: session.conversation.messages.length,
      draftPresent: (session.draft ?? '').length > 0,
      eventCount: scopedEvents.length,
      truncatedEventCount: Math.max(0, scopedEvents.length - events.length),
    },
    events,
    ...(run === undefined || safeRunId === undefined
      ? {}
      : {
          run: {
            runId: safeRunId,
            epoch: run.scope.epoch,
            sequence: run.scope.seq,
            stage: run.state,
            ...(run.errorCode === undefined ? {} : { errorCode: run.errorCode }),
            changeSetVersion: run.changeSetVersion,
            ...(phaseElapsedMs === undefined || phaseTiming === undefined
              ? {}
              : {
                  phase: phaseTiming.phase!,
                  phaseElapsedMs,
                  ...(phaseTiming.phaseStartedAt === undefined
                    ? {}
                    : { phaseStartedAt: phaseTiming.phaseStartedAt }),
                }),
            ...(run.state === 'interrupted' ? { recoveryOutcome: 'interrupted' as const } : {}),
          },
        }),
  };
}

export function serializeJoyCodeSessionSupportReport(
  report: JoyCodeSessionSupportReport,
  nowMs = Date.now(),
): string {
  const value = asRecord(report);
  const scope = asRecord(value?.scope);
  const session = asRecord(value?.session);
  const run = asRecord(value?.run);
  const events = Array.isArray(value?.events) ? value.events.flatMap(serializeSafeEvent) : [];
  const safeSession =
    session !== undefined &&
    isNonNegativeInteger(session.revision) &&
    SAFE_SESSION_STATUSES.has(String(session.status)) &&
    isNonNegativeInteger(session.messageCount) &&
    typeof session.draftPresent === 'boolean'
      ? {
          revision: session.revision,
          status: session.status,
          messageCount: session.messageCount,
          draftPresent: session.draftPresent,
          eventCount: isNonNegativeInteger(session.eventCount) ? session.eventCount : events.length,
          truncatedEventCount: isNonNegativeInteger(session.truncatedEventCount)
            ? session.truncatedEventCount
            : 0,
        }
      : undefined;
  const safePhaseElapsedMs =
    run !== undefined && SAFE_ACTIVE_RUN_STATES.has(String(run.stage)) && isSafeRunPhase(run.phase)
      ? typeof run.phaseStartedAt === 'string'
        ? projectPhaseElapsedMs(run.phaseStartedAt, nowMs)
        : isNonNegativeInteger(run.phaseElapsedMs)
          ? Math.min(MAX_PHASE_ELAPSED_MS, run.phaseElapsedMs)
          : undefined
      : undefined;
  const safeRunRecord =
    run !== undefined &&
    isSafeId(run.runId) &&
    isPositiveInteger(run.epoch) &&
    isNonNegativeInteger(run.sequence) &&
    SAFE_RUN_STATES.has(String(run.stage)) &&
    isNonNegativeInteger(run.changeSetVersion)
      ? {
          runId: run.runId,
          epoch: run.epoch,
          sequence: run.sequence,
          stage: run.stage,
          ...(typeof run.errorCode === 'string' && SAFE_RUN_ERROR_CODES.has(run.errorCode)
            ? { errorCode: run.errorCode }
            : {}),
          changeSetVersion: run.changeSetVersion,
          ...(isSafeRunPhase(run.phase) && safePhaseElapsedMs !== undefined
            ? { phase: run.phase, phaseElapsedMs: safePhaseElapsedMs }
            : {}),
          ...(run.stage === 'interrupted' && run.recoveryOutcome === 'interrupted'
            ? { recoveryOutcome: 'interrupted' }
            : {}),
        }
      : undefined;
  return JSON.stringify(
    {
      schemaVersion: 1,
      status:
        value?.status === 'ready' ||
        value?.status === 'corrupt' ||
        value?.status === 'session-missing'
          ? value.status
          : 'corrupt',
      scope: {
        ...(isSafeId(scope?.sessionId) ? { sessionId: scope.sessionId } : {}),
        ...(isSafeId(scope?.runId) ? { runId: scope.runId } : {}),
      },
      ...(safeSession === undefined ? {} : { session: safeSession }),
      events,
      ...(safeRunRecord === undefined ? {} : { run: safeRunRecord }),
    },
    null,
    2,
  );
}

function projectSafeEvent(event: JoyCodeSessionEvent): JoyCodeSessionSupportEvent[] {
  return [
    {
      sequence: event.sequence,
      revision: event.revision,
      kind: event.kind,
      summaryCode: event.summaryCode,
      ...(isSafeId(event.runId) ? { runId: event.runId } : {}),
      ...(isSafeRevision(event.baseRevision) ? { baseRevision: event.baseRevision } : {}),
      ...(isSafeRevision(event.resultRevision) ? { resultRevision: event.resultRevision } : {}),
      ...(event.operationCount === undefined ? {} : { operationCount: event.operationCount }),
    },
  ];
}

function serializeSafeEvent(value: unknown): JoyCodeSessionSupportEvent[] {
  const event = asRecord(value);
  if (
    event === undefined ||
    !isNonNegativeInteger(event.sequence) ||
    !isNonNegativeInteger(event.revision) ||
    !SAFE_EVENT_KINDS.has(String(event.kind)) ||
    !SAFE_SUMMARY_CODES.has(String(event.summaryCode))
  )
    return [];
  return [
    {
      sequence: event.sequence,
      revision: event.revision,
      kind: event.kind as JoyCodeSessionEvent['kind'],
      summaryCode: event.summaryCode as JoyCodeSessionEvent['summaryCode'],
      ...(isSafeId(event.runId) ? { runId: event.runId } : {}),
      ...(isSafeRevision(event.baseRevision) ? { baseRevision: event.baseRevision } : {}),
      ...(isSafeRevision(event.resultRevision) ? { resultRevision: event.resultRevision } : {}),
      ...(isNonNegativeInteger(event.operationCount)
        ? { operationCount: event.operationCount }
        : {}),
    },
  ];
}

function isSafeId(value: unknown): value is string {
  return typeof value === 'string' && SAFE_ID.test(value) && !UNSAFE_ID_TEXT.test(value);
}

function isSafeRevision(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    SAFE_REVISION.test(value) &&
    !/^[A-Za-z]:/u.test(value) &&
    !UNSAFE_ID_TEXT.test(value)
  );
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function isNonNegativeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function isPositiveInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

function isSafeRunPhase(value: unknown): value is string {
  return typeof value === 'string' && SAFE_RUN_PHASES.has(value);
}

function projectPhaseElapsedMs(startedAt: string, nowMs: number): number | undefined {
  const startedAtMs = Date.parse(startedAt);
  if (
    !Number.isFinite(startedAtMs) ||
    new Date(startedAtMs).toISOString() !== startedAt ||
    !Number.isFinite(nowMs) ||
    !Number.isSafeInteger(startedAtMs) ||
    !Number.isSafeInteger(nowMs)
  )
    return undefined;
  return Math.min(MAX_PHASE_ELAPSED_MS, Math.max(0, nowMs - startedAtMs));
}
