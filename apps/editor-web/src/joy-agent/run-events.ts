/**
 * Small, serialisable lifecycle vocabulary for one project-owned JOY run.
 *
 * These values intentionally carry only opaque identities, bounded display
 * text and safe result references. Provider configuration, prompt/context
 * payloads, approval handles and editor writer capabilities never belong in
 * this event stream.
 */
export const JOY_AGENT_RUN_EVENT_VERSION = 1 as const;
export const JOY_AGENT_SCOPED_RUN_EVENT_VERSION = 2 as const;

export const JOY_AGENT_RUN_STATES = [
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
] as const;

export type JoyAgentRunState = (typeof JOY_AGENT_RUN_STATES)[number];
export type JoyAgentActiveRunState = Exclude<JoyAgentRunState, 'idle'>;

export const JOY_AGENT_RUN_ARTIFACT_KINDS = [
  'prepared-change',
  'execution-receipt',
  'verification',
] as const;

export type JoyAgentRunArtifactKind = (typeof JOY_AGENT_RUN_ARTIFACT_KINDS)[number];

export const JOY_AGENT_RUN_ERROR_CODES = [
  'JOY_AGENT_ABORTED',
  'JOY_AGENT_TIMEOUT',
  'JOY_AGENT_IDLE_TIMEOUT',
  'JOY_AGENT_APPROVAL_EXPIRED',
  'JOY_AGENT_PERMISSION_DENIED',
  'JOY_AGENT_BUDGET_EXHAUSTED',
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
] as const;

export type JoyAgentRunErrorCode = (typeof JOY_AGENT_RUN_ERROR_CODES)[number];

export const JOY_AGENT_SEMANTIC_TARGET_SURFACES = [
  'composer',
  'timeline',
  'monitor',
  'captions',
  'inspector',
  'effects',
  'media',
  'scene3d',
  'flow',
  'workflows',
  'jobs',
] as const;

export type JoyAgentRunTargetSurface = (typeof JOY_AGENT_SEMANTIC_TARGET_SURFACES)[number];

export type JoyAgentTargetDiagnosticCode = 'unavailable' | 'unverified-target';
export type JoyAgentTargetVerificationStatus = 'verified' | JoyAgentTargetDiagnosticCode;

export type JoyAgentTargetOrigin =
  | 'validated-tool-start'
  | 'validated-operation-commit'
  | 'speculative-plan'
  | 'transcript-replay'
  | 'unseen-target';

export type JoyAgentScopedEntityKind =
  'clip' | 'track-lane' | 'track-header' | 'section' | 'asset' | 'control' | 'node';

/**
 * 6E-01: Scoped semantic target reference keyed by project, project generation,
 * active dock, surface, composition, occurrence path, and optional entity.
 */
export interface JoyAgentScopedTargetRef {
  readonly projectId: string;
  readonly projectGeneration: string;
  readonly activeDockId: string;
  readonly surface: JoyAgentRunTargetSurface;
  readonly compositionId: string;
  readonly occurrencePath: readonly string[];
  readonly entity?: {
    readonly kind: JoyAgentScopedEntityKind;
    readonly id: string;
  };
}

/** Deterministic key for deduplicating and comparing scoped target anchors. */
export function scopedTargetRefKey(ref: JoyAgentScopedTargetRef): string {
  return JSON.stringify([
    ref.projectId,
    ref.projectGeneration,
    ref.activeDockId,
    ref.surface,
    ref.compositionId,
    [...ref.occurrencePath],
    ref.entity?.kind ?? '',
    ref.entity?.id ?? '',
  ]);
}

/**
 * Only validated tool execution starts and committed operation dispatches may
 * drive live presence movement; speculative arguments, transcript replays, and
 * unseen targets can never imply a workspace visit.
 */
export function isAuthorizedPresenceOrigin(origin: JoyAgentTargetOrigin | undefined): boolean {
  return (
    origin === undefined ||
    origin === 'validated-tool-start' ||
    origin === 'validated-operation-commit'
  );
}

export interface JoyAgentLiveActivitySummary {
  readonly stepLabel: string;
  readonly operationKind: string;
  readonly targetSurface: JoyAgentRunTargetSurface;
  readonly canStop: boolean;
  readonly targetStatus?: JoyAgentTargetVerificationStatus;
  readonly diagnosticCode?: JoyAgentTargetDiagnosticCode;
  readonly diagnosticReason?: string;
  readonly scopedTarget?: JoyAgentScopedTargetRef;
  readonly origin?: JoyAgentTargetOrigin;
}

export interface JoyAgentLiveActivityEvent extends JoyAgentLiveActivitySummary {
  readonly projectId: string;
  readonly runId: string;
  readonly sequence: number;
  readonly at: string;
  readonly phase?: JoyAgentActiveRunState;
}

export type JoyAgentLiveActivityRejectionReason =
  | 'invalid-event'
  | 'no-active-run'
  | 'project-mismatch'
  | 'run-mismatch'
  | 'non-monotonic-sequence'
  | 'run-terminal';

export interface JoyAgentLiveActivityDiagnostic {
  readonly projectId: string;
  readonly runId: string;
  readonly sequence: number;
  readonly operationKind: string;
  readonly targetSurface: JoyAgentRunTargetSurface;
  readonly diagnosticCode: JoyAgentTargetDiagnosticCode;
  readonly reason: string;
  readonly at: string;
}

export interface JoyAgentLiveActivityAcceptance {
  readonly accepted: boolean;
  readonly snapshot: JoyAgentLiveActivitySnapshot;
  readonly reason?: JoyAgentLiveActivityRejectionReason;
}

export interface JoyAgentLiveActivitySnapshot {
  readonly projectId: string | undefined;
  readonly runId: string | undefined;
  readonly sequence: number;
  readonly active: boolean;
  readonly terminal: boolean;
  readonly canStop: boolean;
  readonly lastVerifiedTarget: JoyAgentRunTargetSurface | undefined;
  readonly current: JoyAgentLiveActivityEvent | undefined;
  readonly visitedTargets: readonly JoyAgentRunTargetSurface[];
  readonly events: readonly JoyAgentLiveActivityEvent[];
  readonly diagnostics: readonly JoyAgentLiveActivityDiagnostic[];
}

export interface JoyAgentLiveActivityTracker {
  getSnapshot(): JoyAgentLiveActivitySnapshot;
  subscribe(listener: () => void): () => void;
  beginRun(input: {
    readonly projectId: string;
    readonly runId: string;
    readonly at: string;
    readonly stepLabel?: string;
    readonly operationKind?: string;
  }): JoyAgentLiveActivitySnapshot;
  push(event: unknown): JoyAgentLiveActivityAcceptance;
  recordUnavailableTarget(input: {
    readonly projectId: string;
    readonly runId: string;
    readonly sequence: number;
    readonly stepLabel: string;
    readonly operationKind: string;
    readonly targetSurface: JoyAgentRunTargetSurface;
    readonly diagnosticCode: JoyAgentTargetDiagnosticCode;
    readonly diagnosticReason: string;
    readonly at: string;
    readonly canStop?: boolean;
    readonly phase?: JoyAgentActiveRunState;
  }): JoyAgentLiveActivityAcceptance;
  resetForProjectSwitch(nextProjectId?: string): void;
}

/** Exact route for an externally produced lifecycle event. */
export interface RunScope {
  readonly projectId: string;
  readonly runId: string;
  readonly epoch: number;
  readonly seq: number;
}

/**
 * A display-safe reference to a trusted host artifact. It is not authority to
 * read, preview, commit or approve the referenced thing.
 */
export interface JoyAgentRunArtifactReference {
  readonly kind: JoyAgentRunArtifactKind;
  readonly id: string;
  /** Monotonic host-side version, such as a prepared change-set generation. */
  readonly version: number;
}

/**
 * One observed lifecycle fact. The controller accepts only an event whose
 * scope is strictly newer within the exact project/run/epoch tuple.
 */
export interface JoyAgentRunEvent {
  readonly version: typeof JOY_AGENT_RUN_EVENT_VERSION | typeof JOY_AGENT_SCOPED_RUN_EVENT_VERSION;
  readonly sessionId?: string;
  readonly scope: RunScope;
  readonly state: JoyAgentActiveRunState;
  readonly at: string;
  readonly display?: string;
  readonly errorCode?: JoyAgentRunErrorCode;
  readonly changeSetVersion?: number;
  readonly artifacts?: readonly JoyAgentRunArtifactReference[];
  readonly activity?: JoyAgentLiveActivitySummary;
}

const OPAQUE_ID = /^[A-Za-z0-9][A-Za-z0-9._:=-]{0,255}$/;
const MAX_DISPLAY_CHARS = 512;
const MAX_ARTIFACTS = 32;
const UNSAFE_TEXT =
  /(?:bearer\s+|sk-[A-Za-z0-9_-]{16,}|AIza[A-Za-z0-9_-]{20,}|https?:\/\/|blob:|data:|file:|opfs:|(?:[A-Za-z]:[\\/]|\\\\)[^\s]+)/i;

const RUN_STATES = new Set<string>(JOY_AGENT_RUN_STATES);
const ARTIFACT_KINDS = new Set<string>(JOY_AGENT_RUN_ARTIFACT_KINDS);
const ERROR_CODES = new Set<string>(JOY_AGENT_RUN_ERROR_CODES);
const SEMANTIC_TARGET_SURFACES = new Set<string>(JOY_AGENT_SEMANTIC_TARGET_SURFACES);
const TERMINAL_ACTIVITY_STATES = new Set<JoyAgentActiveRunState>([
  'completed',
  'cancelled',
  'failed',
  'interrupted',
]);

const TRANSITIONS: Readonly<Record<JoyAgentRunState, readonly JoyAgentActiveRunState[]>> = {
  idle: ['inspecting', 'preparing', 'failed', 'interrupted'],
  // A bounded answer or clarification can complete after inspection without
  // preparing an edit. It still has no writer authority or preview artifact.
  inspecting: ['inspecting', 'preparing', 'completed', 'cancel-requested', 'failed', 'interrupted'],
  preparing: [
    'preparing',
    'preview-ready',
    'completed',
    'cancel-requested',
    'failed',
    'interrupted',
  ],
  'preview-ready': [
    'preview-ready',
    'preparing',
    'awaiting-approval',
    'cancel-requested',
    'failed',
    'interrupted',
  ],
  'awaiting-approval': [
    'awaiting-approval',
    'committing',
    'cancel-requested',
    'failed',
    'interrupted',
  ],
  committing: ['committing', 'verifying', 'completed', 'cancel-requested', 'failed', 'interrupted'],
  verifying: ['verifying', 'completed', 'cancel-requested', 'failed', 'interrupted'],
  'cancel-requested': [
    'cancel-requested',
    'cancelled',
    'verifying',
    'completed',
    'failed',
    'interrupted',
  ],
  completed: [],
  failed: [],
  cancelled: [],
  interrupted: [],
};

export function isTerminalJoyAgentRunState(state: JoyAgentRunState): boolean {
  return (
    state === 'completed' || state === 'failed' || state === 'cancelled' || state === 'interrupted'
  );
}

export function isAllowedJoyAgentRunTransition(
  current: JoyAgentRunState,
  next: JoyAgentActiveRunState,
): boolean {
  return TRANSITIONS[current].includes(next);
}

/**
 * This deliberately allows a gap: a bounded Worker or host may coalesce
 * intermediate UI events, but it can never resend or reorder an old event.
 */
export function isNextEvent(current: RunScope, next: RunScope): boolean {
  return (
    isRunScope(current) &&
    isRunScope(next) &&
    next.projectId === current.projectId &&
    next.runId === current.runId &&
    next.epoch === current.epoch &&
    next.seq > current.seq
  );
}

export function isRunScope(value: unknown): value is RunScope {
  if (!isRecord(value) || !hasExactKeys(value, ['projectId', 'runId', 'epoch', 'seq']))
    return false;
  return (
    isSafeOpaqueId(value.projectId) &&
    isSafeOpaqueId(value.runId) &&
    isPositiveSafeInteger(value.epoch) &&
    isNonNegativeSafeInteger(value.seq)
  );
}

export function isJoyAgentRunArtifactReference(
  value: unknown,
): value is JoyAgentRunArtifactReference {
  return (
    isRecord(value) &&
    hasExactKeys(value, ['kind', 'id', 'version']) &&
    typeof value.kind === 'string' &&
    ARTIFACT_KINDS.has(value.kind) &&
    isSafeOpaqueId(value.id) &&
    isPositiveSafeInteger(value.version)
  );
}

export function isJoyAgentRunEvent(value: unknown): value is JoyAgentRunEvent {
  if (!isRecord(value)) return false;
  const keys = [
    'version',
    'scope',
    'state',
    'at',
    ...(value.version === JOY_AGENT_SCOPED_RUN_EVENT_VERSION ? ['sessionId'] : []),
    ...(value.display === undefined ? [] : ['display']),
    ...(value.errorCode === undefined ? [] : ['errorCode']),
    ...(value.changeSetVersion === undefined ? [] : ['changeSetVersion']),
    ...(value.artifacts === undefined ? [] : ['artifacts']),
    ...(value.activity === undefined ? [] : ['activity']),
  ];
  if (!hasExactKeys(value, keys)) return false;
  if (
    (value.version !== JOY_AGENT_RUN_EVENT_VERSION &&
      value.version !== JOY_AGENT_SCOPED_RUN_EVENT_VERSION) ||
    (value.version === JOY_AGENT_SCOPED_RUN_EVENT_VERSION && !isSafeOpaqueId(value.sessionId)) ||
    !isRunScope(value.scope) ||
    typeof value.state !== 'string' ||
    !RUN_STATES.has(value.state) ||
    value.state === 'idle' ||
    !isSafeTimestamp(value.at)
  ) {
    return false;
  }
  if (value.display !== undefined && !isSafeDisplayText(value.display)) return false;
  if (
    value.errorCode !== undefined &&
    (typeof value.errorCode !== 'string' || !ERROR_CODES.has(value.errorCode))
  ) {
    return false;
  }
  if (value.changeSetVersion !== undefined && !isNonNegativeSafeInteger(value.changeSetVersion))
    return false;
  if (value.activity !== undefined && !isJoyAgentLiveActivitySummary(value.activity)) return false;
  return (
    value.artifacts === undefined ||
    (Array.isArray(value.artifacts) &&
      value.artifacts.length <= MAX_ARTIFACTS &&
      value.artifacts.every(isJoyAgentRunArtifactReference) &&
      hasDistinctArtifactReferences(value.artifacts))
  );
}

/** Validate, clone and freeze one transport/persistence-safe event. */
export function cloneJoyAgentRunEvent(event: JoyAgentRunEvent): JoyAgentRunEvent {
  if (!isJoyAgentRunEvent(event)) throw new TypeError('JOY_AGENT_RUN_EVENT_INVALID');
  return Object.freeze({
    version: event.version,
    ...(event.sessionId === undefined ? {} : { sessionId: event.sessionId }),
    scope: Object.freeze({ ...event.scope }),
    state: event.state,
    at: event.at,
    ...(event.display === undefined ? {} : { display: event.display }),
    ...(event.errorCode === undefined ? {} : { errorCode: event.errorCode }),
    ...(event.changeSetVersion === undefined ? {} : { changeSetVersion: event.changeSetVersion }),
    ...(event.artifacts === undefined
      ? {}
      : {
          artifacts: Object.freeze(
            event.artifacts.map((artifact) => Object.freeze({ ...artifact })),
          ),
        }),
    ...(event.activity === undefined ? {} : { activity: Object.freeze({ ...event.activity }) }),
  });
}

export function isJoyAgentLiveActivitySummary(
  value: unknown,
): value is JoyAgentLiveActivitySummary {
  if (!isRecord(value)) return false;
  const keys = [
    'stepLabel',
    'operationKind',
    'targetSurface',
    'canStop',
    ...(value.targetStatus === undefined ? [] : ['targetStatus']),
    ...(value.diagnosticCode === undefined ? [] : ['diagnosticCode']),
    ...(value.diagnosticReason === undefined ? [] : ['diagnosticReason']),
  ];
  if (!hasExactKeys(value, keys)) return false;
  if (
    !isSafeDisplayText(value.stepLabel) ||
    !isSafeOpaqueId(value.operationKind) ||
    typeof value.targetSurface !== 'string' ||
    !SEMANTIC_TARGET_SURFACES.has(value.targetSurface) ||
    typeof value.canStop !== 'boolean'
  ) {
    return false;
  }
  const status = value.targetStatus;
  if (
    status !== undefined &&
    status !== 'verified' &&
    status !== 'unavailable' &&
    status !== 'unverified-target'
  ) {
    return false;
  }
  const diag = value.diagnosticCode;
  if (diag !== undefined && diag !== 'unavailable' && diag !== 'unverified-target') {
    return false;
  }
  const hasDiagnostic =
    status === 'unavailable' || status === 'unverified-target' || diag !== undefined;
  if (hasDiagnostic) {
    if (diag === undefined) return false;
    if (status !== undefined && status !== diag) return false;
    if (!isSafeDisplayText(value.diagnosticReason)) return false;
  } else if (value.diagnosticReason !== undefined) {
    return false;
  }
  return true;
}

export function isJoyAgentLiveActivityEvent(value: unknown): value is JoyAgentLiveActivityEvent {
  if (!isRecord(value)) return false;
  const keys = [
    'projectId',
    'runId',
    'sequence',
    'at',
    'stepLabel',
    'operationKind',
    'targetSurface',
    'canStop',
    ...(value.phase === undefined ? [] : ['phase']),
    ...(value.targetStatus === undefined ? [] : ['targetStatus']),
    ...(value.diagnosticCode === undefined ? [] : ['diagnosticCode']),
    ...(value.diagnosticReason === undefined ? [] : ['diagnosticReason']),
  ];
  if (!hasExactKeys(value, keys)) return false;
  if (
    !isSafeOpaqueId(value.projectId) ||
    !isSafeOpaqueId(value.runId) ||
    !isPositiveSafeInteger(value.sequence) ||
    !isSafeTimestamp(value.at)
  ) {
    return false;
  }
  if (
    value.phase !== undefined &&
    (typeof value.phase !== 'string' || !RUN_STATES.has(value.phase) || value.phase === 'idle')
  ) {
    return false;
  }
  if (
    value.phase !== undefined &&
    TERMINAL_ACTIVITY_STATES.has(value.phase as JoyAgentActiveRunState) &&
    value.canStop !== false
  ) {
    return false;
  }
  return isJoyAgentLiveActivitySummary({
    stepLabel: value.stepLabel,
    operationKind: value.operationKind,
    targetSurface: value.targetSurface,
    canStop: value.canStop,
    ...(value.targetStatus === undefined ? {} : { targetStatus: value.targetStatus }),
    ...(value.diagnosticCode === undefined ? {} : { diagnosticCode: value.diagnosticCode }),
    ...(value.diagnosticReason === undefined ? {} : { diagnosticReason: value.diagnosticReason }),
  });
}

export const EMPTY_JOY_AGENT_LIVE_ACTIVITY_SNAPSHOT: JoyAgentLiveActivitySnapshot = Object.freeze({
  projectId: undefined,
  runId: undefined,
  sequence: 0,
  active: false,
  terminal: false,
  canStop: false,
  lastVerifiedTarget: undefined,
  current: undefined,
  visitedTargets: Object.freeze([]),
  events: Object.freeze([]),
  diagnostics: Object.freeze([]),
});

export function createJoyAgentLiveActivityTracker(
  initialProjectId?: string,
): JoyAgentLiveActivityTracker {
  let snapshot: JoyAgentLiveActivitySnapshot = Object.freeze({
    ...EMPTY_JOY_AGENT_LIVE_ACTIVITY_SNAPSHOT,
    projectId: isSafeOpaqueId(initialProjectId) ? initialProjectId : undefined,
  });
  const listeners = new Set<() => void>();

  const emit = () => {
    for (const listener of listeners) {
      listener();
    }
  };

  const commit = (next: JoyAgentLiveActivitySnapshot): JoyAgentLiveActivitySnapshot => {
    snapshot = next;
    emit();
    return snapshot;
  };

  const push = (rawEvent: unknown): JoyAgentLiveActivityAcceptance => {
    if (!isJoyAgentLiveActivityEvent(rawEvent)) {
      return Object.freeze({ accepted: false, snapshot, reason: 'invalid-event' });
    }
    if (!snapshot.runId || !snapshot.projectId) {
      return Object.freeze({ accepted: false, snapshot, reason: 'no-active-run' });
    }
    if (rawEvent.projectId !== snapshot.projectId) {
      return Object.freeze({ accepted: false, snapshot, reason: 'project-mismatch' });
    }
    if (rawEvent.runId !== snapshot.runId) {
      return Object.freeze({ accepted: false, snapshot, reason: 'run-mismatch' });
    }
    if (snapshot.terminal) {
      return Object.freeze({ accepted: false, snapshot, reason: 'run-terminal' });
    }
    if (rawEvent.sequence <= snapshot.sequence) {
      return Object.freeze({ accepted: false, snapshot, reason: 'non-monotonic-sequence' });
    }

    const frozenEvent = Object.freeze({ ...rawEvent });
    const isUnverified =
      frozenEvent.targetStatus === 'unavailable' ||
      frozenEvent.targetStatus === 'unverified-target' ||
      frozenEvent.diagnosticCode !== undefined;
    const isTerminal =
      frozenEvent.phase !== undefined && TERMINAL_ACTIVITY_STATES.has(frozenEvent.phase);

    const visitedTargets = [...snapshot.visitedTargets];
    let lastVerifiedTarget = snapshot.lastVerifiedTarget;
    if (!isUnverified) {
      if (visitedTargets[visitedTargets.length - 1] !== frozenEvent.targetSurface) {
        visitedTargets.push(frozenEvent.targetSurface);
      }
      lastVerifiedTarget = frozenEvent.targetSurface;
    }

    const diagnostics = [...snapshot.diagnostics];
    if (isUnverified && frozenEvent.diagnosticCode && frozenEvent.diagnosticReason) {
      diagnostics.push(
        Object.freeze({
          projectId: frozenEvent.projectId,
          runId: frozenEvent.runId,
          sequence: frozenEvent.sequence,
          operationKind: frozenEvent.operationKind,
          targetSurface: frozenEvent.targetSurface,
          diagnosticCode: frozenEvent.diagnosticCode,
          reason: frozenEvent.diagnosticReason,
          at: frozenEvent.at,
        }),
      );
    }

    const nextSnapshot = Object.freeze({
      projectId: snapshot.projectId,
      runId: snapshot.runId,
      sequence: frozenEvent.sequence,
      active: !isTerminal,
      terminal: isTerminal,
      canStop: !isTerminal && frozenEvent.canStop,
      lastVerifiedTarget,
      current: frozenEvent,
      visitedTargets: Object.freeze(visitedTargets),
      events: Object.freeze([...snapshot.events, frozenEvent]),
      diagnostics: Object.freeze(diagnostics),
    });

    return Object.freeze({ accepted: true, snapshot: commit(nextSnapshot) });
  };

  return {
    getSnapshot: () => snapshot,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    beginRun: (input) => {
      if (
        !isSafeOpaqueId(input.projectId) ||
        !isSafeOpaqueId(input.runId) ||
        !isSafeTimestamp(input.at)
      ) {
        throw new TypeError('JOY_AGENT_LIVE_ACTIVITY_RUN_INVALID');
      }
      const stepLabel = input.stepLabel ?? 'Starting Joy Code run';
      const operationKind = input.operationKind ?? 'run.start';
      if (!isSafeDisplayText(stepLabel) || !isSafeOpaqueId(operationKind)) {
        throw new TypeError('JOY_AGENT_LIVE_ACTIVITY_RUN_INVALID');
      }
      const startEvent: JoyAgentLiveActivityEvent = Object.freeze({
        projectId: input.projectId,
        runId: input.runId,
        sequence: 0,
        at: input.at,
        phase: 'inspecting',
        stepLabel,
        operationKind,
        targetSurface: 'composer',
        canStop: true,
        targetStatus: 'verified',
      });
      return commit(
        Object.freeze({
          projectId: input.projectId,
          runId: input.runId,
          sequence: 0,
          active: true,
          terminal: false,
          canStop: true,
          lastVerifiedTarget: 'composer',
          current: startEvent,
          visitedTargets: Object.freeze(['composer'] as const),
          events: Object.freeze([startEvent]),
          diagnostics: Object.freeze([]),
        }),
      );
    },
    push,
    recordUnavailableTarget: (input) =>
      push({
        projectId: input.projectId,
        runId: input.runId,
        sequence: input.sequence,
        at: input.at,
        ...(input.phase === undefined ? {} : { phase: input.phase }),
        stepLabel: input.stepLabel,
        operationKind: input.operationKind,
        targetSurface: input.targetSurface,
        canStop: input.canStop ?? true,
        targetStatus: input.diagnosticCode,
        diagnosticCode: input.diagnosticCode,
        diagnosticReason: input.diagnosticReason,
      }),
    resetForProjectSwitch: (nextProjectId) => {
      const normalizedProjectId = isSafeOpaqueId(nextProjectId) ? nextProjectId : undefined;
      commit(
        Object.freeze({
          ...EMPTY_JOY_AGENT_LIVE_ACTIVITY_SNAPSHOT,
          projectId: normalizedProjectId,
        }),
      );
    },
  };
}

export function cloneJoyAgentRunArtifactReferences(
  artifacts: readonly JoyAgentRunArtifactReference[],
): readonly JoyAgentRunArtifactReference[] {
  if (
    artifacts.length > MAX_ARTIFACTS ||
    !artifacts.every(isJoyAgentRunArtifactReference) ||
    !hasDistinctArtifactReferences(artifacts)
  ) {
    throw new TypeError('JOY_AGENT_RUN_ARTIFACT_INVALID');
  }
  return Object.freeze(artifacts.map((artifact) => Object.freeze({ ...artifact })));
}

export function isSafeJoyAgentRunDisplayText(value: unknown): value is string {
  return isSafeDisplayText(value);
}

/** Reusable boundary check for project, conversation, run and artifact IDs. */
export function isSafeJoyAgentRunOpaqueId(value: unknown): value is string {
  return isSafeOpaqueId(value);
}

function hasDistinctArtifactReferences(
  artifacts: readonly JoyAgentRunArtifactReference[],
): boolean {
  const seen = new Set<string>();
  for (const artifact of artifacts) {
    const key = `${artifact.kind}:${artifact.id}:${artifact.version}`;
    if (seen.has(key)) return false;
    seen.add(key);
  }
  return true;
}

function isSafeOpaqueId(value: unknown): value is string {
  return typeof value === 'string' && OPAQUE_ID.test(value) && !UNSAFE_TEXT.test(value);
}

function isSafeTimestamp(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= 64 &&
    !UNSAFE_TEXT.test(value) &&
    Number.isFinite(Date.parse(value))
  );
}

function isSafeDisplayText(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= MAX_DISPLAY_CHARS &&
    !UNSAFE_TEXT.test(value)
  );
}

function isNonNegativeSafeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function isPositiveSafeInteger(value: unknown): value is number {
  return isNonNegativeSafeInteger(value) && value > 0;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function hasExactKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  return (
    Object.keys(value).length === keys.length &&
    Object.keys(value).every((key) => keys.includes(key))
  );
}
