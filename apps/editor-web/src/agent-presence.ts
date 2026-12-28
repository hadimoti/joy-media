import {
  createContext,
  createElement,
  useContext,
  useSyncExternalStore,
  type ReactNode,
} from 'react';
import type { PanelId } from './workspace.js';
import type {
  JoyAgentRunTargetSurface,
  JoyAgentTargetDiagnosticCode,
} from './joy-agent/run-events.js';

/** The only phases that may be shown by a JOY Agent surface. */
export const JOY_AGENT_PHASES = [
  'connecting',
  'thinking',
  'inspecting',
  'planning',
  'previewing',
  'awaiting-approval',
  'applying',
  'completed',
  'failed',
  'cancelled',
] as const;
export type JoyAgentPhase = (typeof JOY_AGENT_PHASES)[number];

export type JoyAgentPresenceStatus = 'idle' | 'active' | 'completed' | 'failed' | 'cancelled';
export type JoyAgentEntityKind = 'clip' | 'track' | 'asset' | 'property' | 'brief' | 'scene';
export type JoyAgentCapability = 'edit' | 'creative-brief';

/** A trusted UI target. These values are produced by the code-owned target map. */
export interface JoyAgentTarget {
  readonly panelId: PanelId;
  readonly sectionId?: string;
  /** Optional product capability to open when the target is Composer. */
  readonly capability?: JoyAgentCapability;
  readonly entity?: { readonly kind: JoyAgentEntityKind; readonly id: string };
}

/** Canonical target identity for Follow dispatch and deferred replay. */
export function agentTargetIdentity(target: JoyAgentTarget | undefined): string {
  return target === undefined
    ? ''
    : JSON.stringify([
        target.panelId,
        target.sectionId ?? null,
        target.entity?.kind ?? null,
        target.entity?.id ?? null,
        target.capability ?? null,
      ]);
}

export interface JoyAgentMeasuredProgress {
  readonly current: number;
  readonly total: number;
}

export interface JoyAgentPreviewPresence {
  readonly revision: number;
  readonly summaryCode: string;
  readonly targetCount: number;
}

export interface AgentPresenceDiagnostic {
  readonly projectId: string | undefined;
  readonly runId: string;
  readonly seq: number;
  readonly surface: JoyAgentRunTargetSurface;
  readonly code: JoyAgentTargetDiagnosticCode;
  readonly reason: string;
  readonly operationKind?: string | undefined;
  readonly at: string;
}

/**
 * Safe, UI-facing event contract. It deliberately contains codes and IDs only;
 * provider prompts, model output, tool payloads, URLs, and error objects never
 * cross this boundary.
 */
export interface JoyAgentPresenceEvent {
  readonly protocolVersion: 1;
  readonly projectId?: string | undefined;
  readonly runId: string;
  readonly seq: number;
  readonly at: string;
  readonly revision: number;
  readonly kind:
    | 'activity'
    | 'progress'
    | 'preview'
    | 'approval-required'
    | 'completed'
    | 'failed'
    | 'cancelled';
  readonly phase: JoyAgentPhase;
  readonly targets?: readonly JoyAgentTarget[];
  readonly stepLabel?: string | undefined;
  readonly operationKind?: string | undefined;
  readonly targetSurface?: JoyAgentRunTargetSurface | undefined;
  readonly autoOpenTarget?: boolean | undefined;
  readonly canStop?: boolean | undefined;
  readonly targetDiagnostic?: {
    readonly surface: JoyAgentRunTargetSurface;
    readonly code: JoyAgentTargetDiagnosticCode;
    readonly reason: string;
    readonly operationKind?: string | undefined;
  };
  readonly progress?: JoyAgentMeasuredProgress;
  readonly preview?: JoyAgentPreviewPresence;
  readonly errorCode?:
    | 'JOY_AGENT_ABORTED'
    | 'JOY_AGENT_TIMEOUT'
    | 'JOY_AGENT_IDLE_TIMEOUT'
    | 'JOY_AGENT_APPROVAL_EXPIRED'
    | 'JOY_AGENT_PERMISSION_DENIED'
    | 'JOY_AGENT_BUDGET_EXHAUSTED'
    | 'JOY_AGENT_CORS_OR_NETWORK'
    | 'JOY_AGENT_AUTH_FAILED'
    | 'JOY_AGENT_BILLING_REQUIRED'
    | 'JOY_AGENT_RESPONSE_TOO_LARGE'
    | 'JOY_AGENT_INVALID_TOOL'
    | 'JOY_AGENT_INVALID_PROPOSAL'
    | 'JOY_AGENT_STALE_REVISION'
    | 'JOY_AGENT_PROVIDER_INCOMPATIBLE'
    | 'JOY_AGENT_PROVIDER_UNAVAILABLE'
    | 'JOY_AGENT_RATE_LIMITED'
    | 'JOY_AGENT_TOOL_LIMIT'
    | 'JOY_AGENT_EMPTY_ANSWER';
}

export interface AgentPresenceState {
  readonly status: JoyAgentPresenceStatus;
  readonly projectId: string | undefined;
  readonly runId: string | undefined;
  readonly seq: number;
  readonly revision: number;
  readonly phase: JoyAgentPhase | 'idle';
  /** Start time from the first observed event in the current phase. */
  readonly phaseStartedAt: string | undefined;
  readonly targets: readonly JoyAgentTarget[];
  readonly stepLabel: string | undefined;
  readonly operationKind: string | undefined;
  readonly targetSurface: JoyAgentRunTargetSurface | undefined;
  readonly autoOpenTarget: boolean;
  readonly canStop: boolean;
  readonly visitedSurfaces: readonly JoyAgentRunTargetSurface[];
  readonly diagnostics: readonly AgentPresenceDiagnostic[];
  readonly progress: JoyAgentMeasuredProgress | undefined;
  readonly preview: JoyAgentPreviewPresence | undefined;
  /** The terminal target stays long enough for the green confirmation marker. */
  readonly terminalTarget: JoyAgentTarget | undefined;
  readonly terminalAt: string | undefined;
}

export const EMPTY_AGENT_PRESENCE: AgentPresenceState = Object.freeze({
  status: 'idle',
  projectId: undefined,
  runId: undefined,
  seq: -1,
  revision: 0,
  phase: 'idle',
  phaseStartedAt: undefined,
  targets: Object.freeze([]),
  stepLabel: undefined,
  operationKind: undefined,
  targetSurface: undefined,
  autoOpenTarget: false,
  canStop: false,
  visitedSurfaces: Object.freeze([]),
  diagnostics: Object.freeze([]),
  progress: undefined,
  preview: undefined,
  terminalTarget: undefined,
  terminalAt: undefined,
});

function validProgress(progress: JoyAgentMeasuredProgress | undefined): boolean {
  return (
    progress !== undefined &&
    Number.isSafeInteger(progress.current) &&
    Number.isSafeInteger(progress.total) &&
    progress.total > 0 &&
    progress.current >= 0 &&
    progress.current <= progress.total
  );
}

function targetKey(target: JoyAgentTarget): string {
  return agentTargetIdentity(target);
}

function distinctTargets(
  targets: readonly JoyAgentTarget[] | undefined,
): readonly JoyAgentTarget[] {
  if (targets === undefined || targets.length === 0) return [];
  const seen = new Set<string>();
  return targets.filter((target) => {
    const key = targetKey(target);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function surfaceFromTarget(target: JoyAgentTarget | undefined): JoyAgentRunTargetSurface {
  if (!target || target.panelId === 'agent') return 'composer';
  if (target.panelId === 'timeline') return 'timeline';
  if (target.panelId === 'monitor') return 'monitor';
  if (target.panelId === 'inspector') return 'inspector';
  if (target.panelId === 'effects') return 'effects';
  if (target.panelId === 'scene3d') return 'scene3d';
  if (target.panelId === 'flow') return 'flow';
  if (target.panelId === 'workflows') return 'workflows';
  if (target.panelId === 'jobs') return 'jobs';
  if (target.panelId === 'media' && target.sectionId === 'captions') return 'captions';
  return 'media';
}

function appendVisitedSurface(
  visited: readonly JoyAgentRunTargetSurface[],
  surface: JoyAgentRunTargetSurface | undefined,
): readonly JoyAgentRunTargetSurface[] {
  if (!surface) return visited;
  if (visited[visited.length - 1] === surface) return visited;
  return Object.freeze([...visited, surface]);
}

/**
 * Monotonic reducer. A caller starts a new run with beginRun; events cannot
 * silently switch a live run or project, or resurrect a terminal run.
 */
export function reduceAgentPresence(
  state: AgentPresenceState,
  event: JoyAgentPresenceEvent,
): AgentPresenceState {
  if (event.protocolVersion !== 1 || event.seq <= state.seq) return state;
  if (state.projectId !== undefined && event.projectId !== state.projectId) return state;
  if (state.runId !== undefined && event.runId !== state.runId) return state;
  if (state.status === 'completed' || state.status === 'failed' || state.status === 'cancelled')
    return state;
  const isTerminalKind =
    event.kind === 'completed' || event.kind === 'failed' || event.kind === 'cancelled';
  if (!isTerminalKind && event.revision < state.revision) return state;
  const effectiveRevision = Math.max(state.revision, event.revision);

  const projectId = event.projectId ?? state.projectId;
  const isUnverified = event.targetDiagnostic !== undefined;
  const targets = isUnverified
    ? state.targets
    : event.targets === undefined
      ? state.targets
      : distinctTargets(event.targets);
  const primaryTarget = targets[0];
  const phase = event.phase;
  const phaseStartedAt =
    state.runId !== event.runId || state.phase !== phase ? event.at : state.phaseStartedAt;
  const stepLabel = event.stepLabel ?? state.stepLabel;
  const operationKind = event.operationKind ?? state.operationKind;
  const diagnostics =
    event.targetDiagnostic !== undefined
      ? Object.freeze([
          ...state.diagnostics,
          Object.freeze({
            projectId,
            runId: event.runId,
            seq: event.seq,
            surface: event.targetDiagnostic.surface,
            code: event.targetDiagnostic.code,
            reason: event.targetDiagnostic.reason,
            ...(event.targetDiagnostic.operationKind === undefined && operationKind === undefined
              ? {}
              : { operationKind: event.targetDiagnostic.operationKind ?? operationKind }),
            at: event.at,
          }),
        ])
      : state.diagnostics;

  if (event.kind === 'cancelled' || event.kind === 'failed') {
    const returnSurface = event.targetSurface ?? 'composer';
    const nextVisited = isUnverified
      ? state.visitedSurfaces
      : appendVisitedSurface(state.visitedSurfaces, returnSurface);
    return Object.freeze({
      ...state,
      status: event.kind,
      projectId,
      runId: event.runId,
      seq: event.seq,
      revision: effectiveRevision,
      phase,
      phaseStartedAt,
      targets: Object.freeze([]),
      stepLabel,
      operationKind,
      targetSurface: returnSurface,
      autoOpenTarget: false,
      canStop: false,
      visitedSurfaces: nextVisited,
      diagnostics,
      progress: undefined,
      preview: undefined,
      terminalTarget: event.kind === 'failed' ? primaryTarget : undefined,
      terminalAt: event.at,
    });
  }
  if (event.kind === 'completed') {
    const returnSurface = event.targetSurface ?? 'composer';
    const nextVisited = isUnverified
      ? state.visitedSurfaces
      : appendVisitedSurface(state.visitedSurfaces, returnSurface);
    return Object.freeze({
      ...state,
      status: 'completed',
      projectId,
      runId: event.runId,
      seq: event.seq,
      revision: effectiveRevision,
      phase: 'completed',
      phaseStartedAt,
      targets,
      stepLabel,
      operationKind,
      targetSurface: returnSurface,
      autoOpenTarget: false,
      canStop: false,
      visitedSurfaces: nextVisited,
      diagnostics,
      progress: validProgress(event.progress) ? event.progress : undefined,
      preview: undefined,
      terminalTarget: primaryTarget,
      terminalAt: event.at,
    });
  }

  const nextSurface = isUnverified
    ? state.targetSurface === event.targetDiagnostic?.surface
      ? (state.visitedSurfaces.filter((s) => s !== event.targetDiagnostic?.surface).at(-1) ??
        'composer')
      : state.targetSurface
    : (event.targetSurface ??
      (event.targets !== undefined ? surfaceFromTarget(primaryTarget) : state.targetSurface));
  const nextVisited = isUnverified
    ? Object.freeze(
        state.visitedSurfaces[state.visitedSurfaces.length - 1] === event.targetDiagnostic?.surface
          ? state.visitedSurfaces.slice(0, -1)
          : state.visitedSurfaces,
      )
    : appendVisitedSurface(state.visitedSurfaces, nextSurface);
  const canStop = event.canStop ?? true;

  return Object.freeze({
    ...state,
    status: phase === 'awaiting-approval' ? 'active' : 'active',
    projectId,
    runId: event.runId,
    seq: event.seq,
    revision: event.revision,
    phase,
    phaseStartedAt,
    targets,
    stepLabel,
    operationKind,
    targetSurface: nextSurface,
    autoOpenTarget: Boolean(!isUnverified && event.autoOpenTarget),
    canStop,
    visitedSurfaces: nextVisited,
    diagnostics,
    progress: validProgress(event.progress)
      ? event.progress
      : event.kind === 'progress'
        ? undefined
        : state.progress,
    preview:
      event.kind === 'preview' && event.preview?.revision === event.revision
        ? event.preview
        : event.kind === 'preview'
          ? undefined
          : state.preview,
    terminalTarget: undefined,
    terminalAt: undefined,
  });
}

export interface AgentPanelPresence {
  readonly panelId: PanelId;
  readonly active: boolean;
  readonly phase: JoyAgentPhase | 'idle';
  readonly status: JoyAgentPresenceStatus;
  readonly awaitingApproval: boolean;
  readonly progress: JoyAgentMeasuredProgress | undefined;
  readonly targetCount: number;
}

export interface AgentSectionPresence extends AgentPanelPresence {
  readonly sectionId: string;
  readonly active: boolean;
}

export interface AgentEntityPresence {
  readonly kind: JoyAgentEntityKind;
  readonly id: string;
  readonly active: boolean;
  readonly phase: JoyAgentPhase | 'idle';
}

export interface AgentPresenceStore {
  getState(): AgentPresenceState;
  subscribe(listener: () => void): () => void;
  subscribeSelector<T>(selector: () => T, listener: () => void): () => void;
  dispatch(event: JoyAgentPresenceEvent): void;
  beginRun(runId: string, revision: number, projectId?: string): void;
  recordTargetDiagnostic(input: {
    readonly projectId?: string;
    readonly runId: string;
    readonly surface: JoyAgentRunTargetSurface;
    readonly code: JoyAgentTargetDiagnosticCode;
    readonly reason: string;
    readonly operationKind?: string;
    readonly at?: string;
  }): void;
  invalidatePreview(revision: number): void;
  completeHandoff(expectedRunId?: string): void;
  resetForProjectSwitch(nextProjectId?: string): void;
  clear(): void;
  getPanelPresence(panelId: PanelId): AgentPanelPresence;
  getSectionPresence(panelId: PanelId, sectionId: string): AgentSectionPresence;
  getEntityPresence(kind: JoyAgentEntityKind, id: string): AgentEntityPresence;
}

function panelPresence(state: AgentPresenceState, panelId: PanelId): AgentPanelPresence {
  const targets = state.targets.filter((target) => target.panelId === panelId);
  return Object.freeze({
    panelId,
    active: targets.length > 0 || state.terminalTarget?.panelId === panelId,
    phase: state.phase,
    status: state.status,
    awaitingApproval: state.phase === 'awaiting-approval',
    progress: state.progress,
    targetCount: targets.length,
  });
}

export function createAgentPresenceStore(): AgentPresenceStore {
  let state = EMPTY_AGENT_PRESENCE;
  const listeners = new Set<() => void>();
  const panelCache = new Map<PanelId, { key: string; value: AgentPanelPresence }>();
  const sectionCache = new Map<string, { key: string; value: AgentSectionPresence }>();
  const entityCache = new Map<string, { key: string; value: AgentEntityPresence }>();

  const notify = (previous: AgentPresenceState) => {
    if (previous === state) return;
    for (const listener of listeners) listener();
  };
  const subscribe = (listener: () => void) => {
    listeners.add(listener);
    return () => listeners.delete(listener);
  };
  const subscribeSelector = <T>(selector: () => T, listener: () => void) => {
    let selected = selector();
    return subscribe(() => {
      const next = selector();
      if (Object.is(next, selected)) return;
      selected = next;
      listener();
    });
  };

  return {
    getState: () => state,
    subscribe,
    subscribeSelector,
    dispatch: (event) => {
      const previous = state;
      state = reduceAgentPresence(state, event);
      notify(previous);
    },
    beginRun: (runId, revision, projectId) => {
      const previous = state;
      state = Object.freeze({
        ...EMPTY_AGENT_PRESENCE,
        projectId,
        runId,
        revision,
        seq: -1,
        targetSurface: 'composer',
        canStop: true,
        visitedSurfaces: Object.freeze(['composer'] as const),
      });
      notify(previous);
    },
    recordTargetDiagnostic: (input) => {
      if (state.runId !== input.runId) return;
      if (state.projectId !== undefined && input.projectId !== state.projectId) return;
      if (
        state.status === 'completed' ||
        state.status === 'failed' ||
        state.status === 'cancelled'
      ) {
        return;
      }
      const previous = state;
      const nextPhase = state.phase === 'idle' ? 'inspecting' : state.phase;
      state = reduceAgentPresence(state, {
        protocolVersion: 1,
        ...(state.projectId === undefined && input.projectId === undefined
          ? {}
          : { projectId: input.projectId ?? state.projectId }),
        runId: input.runId,
        seq: state.seq + 1,
        at: input.at ?? new Date().toISOString(),
        revision: state.revision,
        kind: 'activity',
        phase: nextPhase,
        targetDiagnostic: {
          surface: input.surface,
          code: input.code,
          reason: input.reason,
          ...(input.operationKind === undefined ? {} : { operationKind: input.operationKind }),
        },
      });
      notify(previous);
    },
    invalidatePreview: (revision) => {
      if (revision < state.revision || state.preview === undefined) return;
      const previous = state;
      state = Object.freeze({ ...state, revision, preview: undefined });
      notify(previous);
    },
    completeHandoff: (expectedRunId) => {
      if (
        (state.status !== 'completed' &&
          state.status !== 'cancelled' &&
          state.status !== 'failed') ||
        (expectedRunId !== undefined && state.runId !== expectedRunId)
      ) {
        return;
      }
      const previous = state;
      state =
        state.projectId === undefined
          ? EMPTY_AGENT_PRESENCE
          : Object.freeze({ ...EMPTY_AGENT_PRESENCE, projectId: state.projectId });
      notify(previous);
    },
    resetForProjectSwitch: (nextProjectId) => {
      const previous = state;
      const next =
        nextProjectId === undefined
          ? EMPTY_AGENT_PRESENCE
          : Object.freeze({ ...EMPTY_AGENT_PRESENCE, projectId: nextProjectId });
      if (
        previous.status === next.status &&
        previous.projectId === next.projectId &&
        previous.runId === next.runId &&
        previous.diagnostics.length === 0 &&
        previous.targets.length === 0
      ) {
        return;
      }
      state = next;
      notify(previous);
    },
    clear: () => {
      if (state === EMPTY_AGENT_PRESENCE) return;
      const previous = state;
      state = EMPTY_AGENT_PRESENCE;
      notify(previous);
    },
    getPanelPresence: (panelId) => {
      const relevant = state.targets.filter((target) => target.panelId === panelId);
      const terminalRelevant =
        state.terminalTarget?.panelId === panelId ? state.terminalTarget : undefined;
      const active = relevant.length > 0 || terminalRelevant !== undefined;
      const key = `${panelId}|${active ? state.status : 'idle'}|${active ? state.phase : 'idle'}|${active ? (state.progress?.current ?? '') : ''}|${active ? (state.progress?.total ?? '') : ''}|${relevant.map(targetKey).join(',')}|${terminalRelevant === undefined ? '' : targetKey(terminalRelevant)}`;
      const cached = panelCache.get(panelId);
      if (cached?.key === key) return cached.value;
      const value = panelPresence(state, panelId);
      panelCache.set(panelId, { key, value });
      return value;
    },
    getSectionPresence: (panelId, sectionId) => {
      const key = `${state.runId ?? ''}|${state.seq}|${state.status}|${state.phase}|${state.revision}|${state.targets.map(targetKey).join(',')}|${state.terminalTarget === undefined ? '' : targetKey(state.terminalTarget)}`;
      const cacheKey = `${panelId}:${sectionId}`;
      const cached = sectionCache.get(cacheKey);
      if (cached?.key === key) return cached.value;
      const panel = panelPresence(state, panelId);
      const active = state.targets.some(
        (target) => target.panelId === panelId && target.sectionId === sectionId,
      );
      const value = Object.freeze({ ...panel, sectionId, active });
      sectionCache.set(cacheKey, { key, value });
      return value;
    },
    getEntityPresence: (kind, id) => {
      const key = `${state.runId ?? ''}|${state.seq}|${state.status}|${state.phase}|${state.revision}|${state.targets.map(targetKey).join(',')}|${state.terminalTarget === undefined ? '' : targetKey(state.terminalTarget)}`;
      const cacheKey = `${kind}:${id}`;
      const cached = entityCache.get(cacheKey);
      if (cached?.key === key) return cached.value;
      const active = state.targets.some(
        (target) => target.entity?.kind === kind && target.entity.id === id,
      );
      const value = Object.freeze({ kind, id, active, phase: state.phase });
      entityCache.set(cacheKey, { key, value });
      return value;
    },
  };
}

export const defaultAgentPresenceStore = createAgentPresenceStore();
export const AgentPresenceContext = createContext<AgentPresenceStore>(defaultAgentPresenceStore);
/** Dockview supplies this per durable panel; nested components need not thread panel IDs. */
export const PanelIdentityContext = createContext<PanelId | undefined>(undefined);

export function AgentPresenceProvider({
  store,
  children,
}: {
  readonly store: AgentPresenceStore;
  readonly children: ReactNode;
}) {
  return createElement(AgentPresenceContext.Provider, { value: store }, children);
}

export function useAgentPresenceStore(): AgentPresenceStore {
  return useContext(AgentPresenceContext);
}

export function useAgentPresenceSnapshot(): AgentPresenceState {
  const store = useAgentPresenceStore();
  return useSyncExternalStore(store.subscribe, store.getState, () => EMPTY_AGENT_PRESENCE);
}

export function useAgentPanelPresence(panelId: PanelId): AgentPanelPresence {
  const store = useAgentPresenceStore();
  return useSyncExternalStore(
    (listener) => store.subscribeSelector(() => store.getPanelPresence(panelId), listener),
    () => store.getPanelPresence(panelId),
    () => panelPresence(EMPTY_AGENT_PRESENCE, panelId),
  );
}

export function useAgentSectionPresence(panelId: PanelId, sectionId: string): AgentSectionPresence {
  const store = useAgentPresenceStore();
  return useSyncExternalStore(
    (listener) =>
      store.subscribeSelector(() => store.getSectionPresence(panelId, sectionId), listener),
    () => store.getSectionPresence(panelId, sectionId),
    () => ({ ...panelPresence(EMPTY_AGENT_PRESENCE, panelId), sectionId, active: false }),
  );
}

export function useAgentEntityPresence(kind: JoyAgentEntityKind, id: string): AgentEntityPresence {
  const store = useAgentPresenceStore();
  return useSyncExternalStore(
    (listener) => store.subscribeSelector(() => store.getEntityPresence(kind, id), listener),
    () => store.getEntityPresence(kind, id),
    () => ({ kind, id, active: false, phase: 'idle' }),
  );
}
