/**
 * Authoritative live contextual-pause session bridge (`CI-1..CI-4`).
 *
 * Binds `AgentPanel` and `AgentPresenceOverlay` through a `WeakMap` keyed by
 * `AgentPresenceStore` so both surfaces share ONE host-owned pause barrier,
 * controller, immutable click snapshot, and shared `JoyComposerDraftStore`
 * without bloating `App.tsx` or leaking state across tests/projects.
 *
 * ZERO `node:*` imports.
 */

import {
  PAUSE_PROTOCOL_SCHEMA_VERSION,
  createJoyCodePauseController,
  createJoyCodePauseHostAdapter,
  createJoyCodePauseWorkerBarrier,
  type JoyCodeClickContextSnapshot,
  type JoyCodePauseControllerPort,
  type JoyCodePauseHostAdapter,
  type JoyCodePauseLookupScope,
  type JoyCodePauseWorkPhase,
  type JoyCodePauseWorkerBarrier,
  type JoyCodeResumeAuthoritySnapshot,
  type JoyCodeTargetOccurrence,
} from '@joy-media/joy-agent-engine';
import type { AgentReasoningEffort } from '@joy-media/provider-sdk';
import type { AgentPresenceStore } from '../agent-presence.js';
import type { AgentPresenceContextualPauseBinding } from '../AgentPresenceOverlay.js';
import {
  captureImmutablePauseClickSnapshot,
  clearPausedInterventionEvidence,
  executeIdempotentSendAndResume,
  savePausedInterventionEvidence,
  type CapturePauseClickSnapshotInput,
  type PauseContextStorageLike,
} from './pause-context-store.js';
import type { JoyComposerDraftStore } from './ui/composer-draft-store.js';

export interface LivePauseRunRegistration {
  readonly projectId: string;
  readonly sessionId: string;
  readonly runId: string;
  readonly revisionId: string;
  readonly workPhase: JoyCodePauseWorkPhase;
  readonly hasPendingApproval: boolean;
  readonly playheadUs: number;
  readonly selectedClipIds: readonly string[];
  readonly activeSurface: string;
  readonly taskSummary: string;
  readonly draftStore: JoyComposerDraftStore;
  readonly draftScopeKey: string;
  readonly storage?: PauseContextStorageLike | undefined;
  readonly providerId?: string | null | undefined;
  readonly modelLabel?: string | null | undefined;
  readonly reasoningEffort?: AgentReasoningEffort | undefined;
  readonly getLatestRevisionId: () => string;
  readonly getLatestPlayheadUs: () => number;
  readonly getLatestSelectedClipIds: () => readonly string[];
  readonly getLatestCompositionId?: (() => string | undefined) | undefined;
  readonly getLatestFps?:
    (() => { readonly num: number; readonly den: number } | undefined) | undefined;
  readonly getLatestSourceTimeSample?:
    (() => CapturePauseClickSnapshotInput['sourceTimeSample']) | undefined;
  readonly getLatestUserSelectionTargets?: (() => readonly JoyCodeTargetOccurrence[]) | undefined;
  readonly getLatestAgentTargetIds?: (() => readonly string[]) | undefined;
  readonly getLatestAgentTargetOccurrencePath?: (() => readonly string[] | undefined) | undefined;
  readonly getLatestKnownReceiptIds?: (() => readonly string[]) | undefined;
  readonly getLatestTargetStatuses?:
    | (() => readonly {
        readonly targetId: string;
        readonly exists: boolean;
        readonly locked: boolean;
      }[])
    | undefined;
  readonly onCooperativeAbort: (runId: string) => void;
  readonly onResumeContinuation: (steeringInstruction: string) => void;
  readonly onOpenModelPicker?: (() => void) | undefined;
  readonly onOpenAttach?: (() => void) | undefined;
}

export interface LivePauseSessionBridge {
  /** Register or update an active run owned by the authoritative host adapter. */
  syncActiveRun(registration: LivePauseRunRegistration): void;
  /** Report whether the floating presence orb overlay is currently hosting the floating composer. */
  setBadgeOverlayMounted(mounted: boolean): void;
  /** End an active running attempt cleanly if it is NOT paused/pauseRequested/resuming. */
  clearIfNotPaused(runId?: string): void;
  /** Terminate any paused/active state on explicit Stop or project/session switch. */
  terminateRun(outcome: 'completed' | 'cancelled' | 'failed'): void;
  /** Read current reactive binding for `<AgentPresenceOverlay>` and `<AgentPanel>`. */
  getBinding(): AgentPresenceContextualPauseBinding | undefined;
  /** Subscribe for `useSyncExternalStore`. */
  subscribe(listener: () => void): () => void;
}

function sanitizeSafeId(raw: string, fallback: string): string {
  const cleaned = raw.replace(/[^A-Za-z0-9._:-]/g, '_').replace(/^[^A-Za-z0-9]+/, '');
  return cleaned.length > 0 ? cleaned.slice(0, 120) : fallback;
}

export function createLivePauseSessionBridge(options?: {
  readonly now?: () => number;
}): LivePauseSessionBridge {
  const now = options?.now ?? (() => Date.now());
  const listeners = new Set<() => void>();

  let activeReg: LivePauseRunRegistration | undefined;
  let host: JoyCodePauseHostAdapter | undefined;
  let worker: JoyCodePauseWorkerBarrier | undefined;
  let controller: JoyCodePauseControllerPort | undefined;
  let scope: JoyCodePauseLookupScope | undefined;
  let activeRunRawId: string | undefined;
  let activeProjectGen = 1;
  let activeSessionGen = 1;
  let requestCounter = 0;
  let lastClickSnapshot: JoyCodeClickContextSnapshot | undefined;
  let recoveryNotice: string | undefined;
  let composerDismissed = false;
  let badgeOverlayMounted = false;
  let resumeInFlight = false;
  let cachedBinding: AgentPresenceContextualPauseBinding | undefined;
  const appendedSteeringIds = new Set<string>();

  const emit = () => {
    rebuildBinding();
    for (const listener of listeners) {
      listener();
    }
  };

  const buildSnapshot = (reg: LivePauseRunRegistration): JoyCodeClickContextSnapshot => {
    const playheadUs = reg.getLatestPlayheadUs();
    const rev = sanitizeSafeId(reg.getLatestRevisionId(), 'rev-0');
    const selectedIds = reg.getLatestSelectedClipIds();
    const compId = sanitizeSafeId(reg.getLatestCompositionId?.() ?? 'comp-main', 'comp-main');
    const fps = reg.getLatestFps?.();
    const fpsNumerator = fps && fps.num > 0 ? Math.trunc(fps.num) : 30;
    const fpsDenominator = fps && fps.den > 0 ? Math.trunc(fps.den) : 1;
    const customTargets = reg.getLatestUserSelectionTargets?.();
    const selectedTargets: readonly JoyCodeTargetOccurrence[] =
      customTargets !== undefined && customTargets.length > 0
        ? customTargets.slice(0, 16).map((t) => ({
            ...t,
            objectId: sanitizeSafeId(t.objectId, 'clip'),
            occurrencePath: t.occurrencePath.map((seg) => sanitizeSafeId(seg, 'seg')),
          }))
        : selectedIds.slice(0, 16).map((id) => ({
            objectId: sanitizeSafeId(id, 'clip'),
            kind: 'clip' as const,
            occurrencePath: [compId, sanitizeSafeId(id, 'clip')],
          }));
    const rawAgentTargetIds = reg.getLatestAgentTargetIds?.();
    const agentTargetIds = (
      rawAgentTargetIds !== undefined && rawAgentTargetIds.length > 0
        ? rawAgentTargetIds
        : selectedIds
    )
      .slice(0, 16)
      .map((id) => sanitizeSafeId(id, 'target'));
    const rawAgentPath = reg.getLatestAgentTargetOccurrencePath?.();
    const agentTargetOccurrencePath =
      rawAgentPath !== undefined && rawAgentPath.length > 0
        ? rawAgentPath.slice(0, 16).map((seg) => sanitizeSafeId(seg, 'seg'))
        : undefined;
    const knownReceiptIds = (reg.getLatestKnownReceiptIds?.() ?? [])
      .slice(0, 32)
      .map((id) => sanitizeSafeId(id, 'receipt'));
    const sourceTimeSample = reg.getLatestSourceTimeSample?.();
    return captureImmutablePauseClickSnapshot({
      snapshotId: `snap-${++requestCounter}`,
      capturedAtMs: now(),
      savedProjectRevision: rev,
      draftRevision: rev,
      compositionId: compId,
      playheadSample: {
        available: true,
        playheadUs: Math.max(0, Math.trunc(playheadUs)),
        fpsNumerator,
        fpsDenominator,
        timecodeConvention: 'smpte-ndf',
        transportState: 'paused',
      },
      ...(sourceTimeSample === undefined ? {} : { sourceTimeSample }),
      userSelection: {
        selectedTargets,
        ...(selectedTargets[0] !== undefined ? { primaryTarget: selectedTargets[0] } : {}),
        activeSurface: sanitizeSafeId(reg.activeSurface, 'composer'),
      },
      interruptedWork: {
        publicTaskSummary: reg.taskSummary || 'Running Joy Code',
        agentTargetIds,
        ...(agentTargetOccurrencePath === undefined ? {} : { agentTargetOccurrencePath }),
        workPhase: reg.workPhase,
        activeCallIds: [],
        lastCompletedEventSeq: host?.getRunStateSync(scope!)?.identity.eventSequence ?? 0,
        knownReceiptIds,
      },
    });
  };

  const readAuthority = (reg: LivePauseRunRegistration): JoyCodeResumeAuthoritySnapshot => {
    const rev = sanitizeSafeId(reg.getLatestRevisionId(), 'rev-0');
    const selectedIds = reg.getLatestSelectedClipIds();
    const customStatuses = reg.getLatestTargetStatuses?.();
    return {
      schemaVersion: PAUSE_PROTOCOL_SCHEMA_VERSION,
      projectId: scope!.projectId,
      projectGeneration: scope!.projectGeneration,
      sessionId: scope!.sessionId,
      sessionGeneration: scope!.sessionGeneration,
      currentSavedProjectRevision: rev,
      currentDraftRevision: rev,
      nowMs: now(),
      targetStatuses:
        customStatuses !== undefined
          ? customStatuses.slice(0, 32).map((item) => ({
              targetId: sanitizeSafeId(item.targetId, 'clip'),
              exists: item.exists,
              locked: item.locked,
            }))
          : selectedIds.slice(0, 16).map((id) => ({
              targetId: sanitizeSafeId(id, 'clip'),
              exists: true,
              locked: false,
            })),
      hasWritePermission: true,
      hasValidCredentials: true,
      providerContinuationValid: true,
    };
  };

  const handleRequestPause = async (): Promise<void> => {
    if (!activeReg || !host || !controller || !scope) return;
    const reg = activeReg;
    const pauseRequestId = `pause-${++requestCounter}`;
    recoveryNotice = undefined;
    composerDismissed = false;

    const ack = await controller.requestPause(pauseRequestId);
    if (ack.status === 'rejected') {
      recoveryNotice = 'Run could not be paused in its current state.';
      emit();
      return;
    }
    lastClickSnapshot = ack.state.activeClickSnapshot;
    emit();

    // Cooperatively abort active read/provider stream WITHOUT routing through terminal `cancelled`.
    reg.onCooperativeAbort(reg.runId);

    const preAck = host.getRunStateSync(scope);
    if (!preAck || preAck.status !== 'pauseRequested') {
      emit();
      return;
    }
    const settledAtMs = now();
    const rev = sanitizeSafeId(reg.getLatestRevisionId(), 'rev-0');
    const elapsedMs = Math.max(0, settledAtMs - preAck.lastActiveClockTickMs);
    const pauseAcked = await host.acknowledgePause({
      schemaVersion: PAUSE_PROTOCOL_SCHEMA_VERSION,
      projectId: preAck.identity.projectId,
      projectGeneration: preAck.identity.projectGeneration,
      sessionId: preAck.identity.sessionId,
      sessionGeneration: preAck.identity.sessionGeneration,
      runId: preAck.identity.runId,
      attemptId: preAck.identity.attemptId,
      attemptEpoch: preAck.identity.attemptEpoch,
      eventSequence: preAck.identity.eventSequence + 1,
      pauseRequestId,
      checkpointId: `ckpt-${++requestCounter}`,
      checkpointRevision: (preAck.checkpoint?.checkpointRevision ?? 0) + 1,
      settledAtMs,
      settledSavedProjectRevision: rev,
      settledDraftRevision: rev,
      reusableReads: [],
      remainingBudgets: {
        ...preAck.remainingBudgets,
        remainingActiveWallTimeMs: Math.max(
          0,
          preAck.remainingBudgets.remainingActiveWallTimeMs - elapsedMs,
        ),
      },
      wallClockExpirations: preAck.wallClockExpirations,
      continuationCapability: 'public-state-recovery',
    });

    if (pauseAcked.status === 'applied' && reg.storage && lastClickSnapshot) {
      savePausedInterventionEvidence(reg.storage, {
        schemaVersion: PAUSE_PROTOCOL_SCHEMA_VERSION,
        interventionId: pauseRequestId,
        projectId: scope.projectId,
        projectGeneration: scope.projectGeneration,
        sessionId: scope.sessionId,
        sessionGeneration: scope.sessionGeneration,
        runId: scope.runId,
        draftText: reg.draftStore.getDraft(reg.draftScopeKey).text,
        composerDismissed: false,
        clickSnapshot: lastClickSnapshot,
        ...(pauseAcked.state.checkpoint === undefined
          ? {}
          : { checkpoint: pauseAcked.state.checkpoint }),
        updatedAtMs: settledAtMs,
      });
    }
    emit();
  };

  const handleDismissChange = (nextDismissed: boolean): void => {
    if (composerDismissed === nextDismissed) return;
    composerDismissed = nextDismissed;
    if (activeReg?.storage && scope && lastClickSnapshot && host) {
      const state = host.getRunStateSync(scope);
      savePausedInterventionEvidence(activeReg.storage, {
        schemaVersion: PAUSE_PROTOCOL_SCHEMA_VERSION,
        interventionId: state?.activePauseRequestId ?? `pause-${requestCounter}`,
        projectId: scope.projectId,
        projectGeneration: scope.projectGeneration,
        sessionId: scope.sessionId,
        sessionGeneration: scope.sessionGeneration,
        runId: scope.runId,
        draftText: activeReg.draftStore.getDraft(activeReg.draftScopeKey).text,
        composerDismissed,
        clickSnapshot: lastClickSnapshot,
        ...(state?.checkpoint === undefined ? {} : { checkpoint: state.checkpoint }),
        updatedAtMs: now(),
      });
    }
    emit();
  };

  const handleResume = async (steeringDraft: string): Promise<void> => {
    if (!activeReg || !host || !controller || !scope || resumeInFlight) return;
    resumeInFlight = true;
    const reg = activeReg;
    const resumeRequestId = `resume-${++requestCounter}`;
    recoveryNotice = undefined;

    try {
      const outcome = await executeIdempotentSendAndResume({
        host,
        controller,
        scope,
        resumeRequestId,
        draftText: steeringDraft,
        steeringChangesIntent: steeringDraft.trim().length > 0,
        authority: readAuthority(reg),
        appendUserMessageOnce: (reqId) => {
          if (appendedSteeringIds.has(reqId)) return false;
          appendedSteeringIds.add(reqId);
          return true;
        },
        nextAttemptId: `att-${++requestCounter}`,
        now,
      });

      if (outcome.status === 'rejected') {
        recoveryNotice = 'Resume was rejected; your draft is preserved.';
        emit();
        return;
      }

      if (outcome.status === 'resuming_unknown') {
        recoveryNotice = 'Resume acknowledgement is pending; reconciling the original request.';
        emit();
        return;
      }

      if (outcome.status === 'resumed') {
        if (reg.storage) {
          clearPausedInterventionEvidence(reg.storage, scope);
        }
        reg.draftStore.setText(reg.draftScopeKey, '');
        const steering = outcome.appendedUserMessage ?? '';
        // Clear current paused binding before invoking continuation so a new run can register cleanly.
        cachedBinding = undefined;
        activeReg = undefined;
        activeRunRawId = undefined;
        composerDismissed = false;
        emit();
        reg.onResumeContinuation(steering);
        return;
      }

      emit();
    } finally {
      resumeInFlight = false;
    }
  };

  const handleReconcileUnknown = async (): Promise<void> => {
    if (!controller || !scope || !host) return;
    const state = host.getRunStateSync(scope);
    const reqId = state?.pendingResume?.resumeRequestId;
    if (reqId === undefined) return;
    await controller.reconcileLostResume(reqId);
    recoveryNotice = undefined;
    emit();
  };

  const rebuildBinding = (): void => {
    if (!activeReg || !host || !scope) {
      cachedBinding = undefined;
      return;
    }
    const state = host.getRunStateSync(scope);
    if (
      state === undefined ||
      state.status === 'completed' ||
      state.status === 'failed' ||
      state.status === 'cancelled' ||
      state.status === 'interrupted' ||
      state.status === 'expired'
    ) {
      cachedBinding = undefined;
      return;
    }
    const snap = lastClickSnapshot;
    const summaryParts: string[] = [];
    if (snap?.userSelection.primaryTarget !== undefined) {
      summaryParts.push(snap.userSelection.primaryTarget.objectId);
    }
    if (snap?.playhead.status === 'available') {
      summaryParts.push(snap.playhead.displayTimecode);
    }
    cachedBinding = Object.freeze({
      pauseStatus: state.status,
      ...(summaryParts.length > 0 ? { contextSummary: summaryParts.join(' · ') } : {}),
      ...(snap !== undefined ? { pauseContextJson: JSON.stringify(snap) } : {}),
      ...(recoveryNotice === undefined ? {} : { recoveryNotice }),
      hasPendingApproval: activeReg.hasPendingApproval,
      dismissed: composerDismissed,
      badgeOverlayMounted,
      onDismissChange: handleDismissChange,
      draftStore: activeReg.draftStore,
      draftScopeKey: activeReg.draftScopeKey,
      providerId: activeReg.providerId,
      modelLabel: activeReg.modelLabel,
      reasoningEffort: activeReg.reasoningEffort,
      onRequestPause: () => {
        void handleRequestPause();
      },
      onResume: (draftText: string) => {
        void handleResume(draftText);
      },
      onReconcileUnknown: () => {
        void handleReconcileUnknown();
      },
      onOpenModelPicker: activeReg.onOpenModelPicker,
      onOpenAttach: activeReg.onOpenAttach,
    });
  };

  return {
    syncActiveRun(registration: LivePauseRunRegistration): void {
      if (
        activeReg !== undefined &&
        activeRunRawId === registration.runId &&
        scope !== undefined &&
        host !== undefined
      ) {
        activeReg = registration;
        emit();
        return;
      }

      if (activeReg !== undefined && activeReg.projectId !== registration.projectId) {
        activeProjectGen += 1;
      }
      if (activeReg !== undefined && activeReg.sessionId !== registration.sessionId) {
        activeSessionGen += 1;
      }

      activeReg = registration;
      activeRunRawId = registration.runId;
      lastClickSnapshot = undefined;
      recoveryNotice = undefined;

      const nextScope: JoyCodePauseLookupScope = {
        schemaVersion: PAUSE_PROTOCOL_SCHEMA_VERSION,
        projectId: sanitizeSafeId(registration.projectId, 'proj-1'),
        projectGeneration: activeProjectGen,
        sessionId: sanitizeSafeId(registration.sessionId, 'sess-1'),
        sessionGeneration: activeSessionGen,
        runId: sanitizeSafeId(registration.runId, 'run-1'),
      };
      scope = nextScope;
      const attempt1 = {
        ...nextScope,
        attemptId: `att-${++requestCounter}`,
        attemptEpoch: 1,
      };
      worker = createJoyCodePauseWorkerBarrier({ initialIdentity: attempt1, now });
      host = createJoyCodePauseHostAdapter({ host: 'desktop', now });
      host.registerRun(
        {
          identity: { ...attempt1, eventSequence: 0 },
          startedAtMs: now(),
          remainingBudgets: {
            remainingToolSteps: 12,
            remainingToolCalls: 24,
            remainingOutputBytes: 65_536,
            remainingRepairAttempts: 3,
            remainingActiveWallTimeMs: 120_000,
          },
          workPhase: registration.workPhase,
        },
        worker,
      );
      controller = createJoyCodePauseController({
        host,
        scope: nextScope,
        captureClickSnapshot: () => buildSnapshot(activeReg ?? registration),
        readAuthoritySnapshot: () => readAuthority(activeReg ?? registration),
        now,
      });
      emit();
    },

    setBadgeOverlayMounted(mounted: boolean): void {
      if (badgeOverlayMounted === mounted) return;
      badgeOverlayMounted = mounted;
      emit();
    },

    clearIfNotPaused(runId?: string): void {
      if (runId !== undefined && activeRunRawId !== runId) return;
      if (!host || !scope) return;
      const state = host.getRunStateSync(scope);
      if (
        state !== undefined &&
        (state.status === 'pauseRequested' ||
          state.status === 'paused' ||
          state.status === 'resuming' ||
          state.status === 'resuming_unknown')
      ) {
        return;
      }
      if (state !== undefined && state.status === 'running') {
        host.terminateRun({ scope, outcome: 'completed', atMs: now() });
      }
      activeReg = undefined;
      activeRunRawId = undefined;
      cachedBinding = undefined;
      emit();
    },

    terminateRun(outcome: 'completed' | 'cancelled' | 'failed'): void {
      if (host && scope) {
        const state = host.getRunStateSync(scope);
        if (
          state !== undefined &&
          state.status !== 'completed' &&
          state.status !== 'cancelled' &&
          state.status !== 'failed'
        ) {
          host.terminateRun({ scope, outcome, atMs: now() });
        }
        if (activeReg?.storage) {
          clearPausedInterventionEvidence(activeReg.storage, scope);
        }
      }
      activeReg = undefined;
      activeRunRawId = undefined;
      lastClickSnapshot = undefined;
      recoveryNotice = undefined;
      composerDismissed = false;
      resumeInFlight = false;
      cachedBinding = undefined;
      emit();
    },

    getBinding: () => cachedBinding,

    subscribe(listener: () => void): () => void {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}

const STORE_BRIDGES = new WeakMap<AgentPresenceStore, LivePauseSessionBridge>();

/**
 * Returns the isolated `LivePauseSessionBridge` bound to a specific
 * `AgentPresenceStore` instance (zero cross-test pollution, zero `App.tsx` imports).
 */
export function getLivePauseBridgeForStore(store: AgentPresenceStore): LivePauseSessionBridge {
  if (typeof window !== 'undefined') {
    const win = window as unknown as {
      __joyCodeLiveQualification?: {
        runPackagedMatrix: () => Promise<unknown>;
      };
      __joyPaAndCiQualification?: {
        runFullMatrix: () => Promise<unknown>;
      };
      __joyCodeFinalQualification?: {
        runFullMatrix: () => Promise<unknown>;
      };
    };
    if (import.meta.env.DEV) {
      if (win.__joyCodeLiveQualification === undefined) {
        win.__joyCodeLiveQualification = {
          runPackagedMatrix: () =>
            import('./c124-live-joycode-qualification.js').then((mod) =>
              mod.runPackagedJoyCodeQualificationMatrix(),
            ),
        };
      }
      if (win.__joyPaAndCiQualification === undefined) {
        win.__joyPaAndCiQualification = {
          runFullMatrix: () =>
            import('./c125-pa-ci-qualification.js').then((mod) => mod.runPaAndCiPackagedMatrix()),
        };
      }
      if (win.__joyCodeFinalQualification === undefined) {
        win.__joyCodeFinalQualification = {
          runFullMatrix: () =>
            import('./c127-joycode-final-qualification.js').then((mod) =>
              mod.runC127JoyCodeFinalPackagedMatrix(),
            ),
        };
      }
    }
  }
  let existing = STORE_BRIDGES.get(store);
  if (existing === undefined) {
    existing = createLivePauseSessionBridge();
    STORE_BRIDGES.set(store, existing);
  }
  return existing;
}
