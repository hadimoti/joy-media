import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type CSSProperties,
  type RefObject,
} from 'react';
import {
  useAgentPresenceSnapshot,
  useAgentPresenceStore,
  type AgentPresenceState,
  type AgentPresenceStore,
  type JoyAgentTarget,
} from './agent-presence.js';
import {
  AGENT_PRESENCE_TIMING,
  ZERO_WIGGLE_TRANSFORM,
  computeArrivalWiggle,
  formatPresenceStatusLabel,
  interpolatePoint,
  prefersReducedMotion,
  preserveFocusDuring,
  resolveSemanticSurfaceAnchor,
  scrollOverflowTargetTabIntoView,
  shouldRevealPresenceTarget,
  subscribeReducedMotion,
  type FlightMotionPhase,
  type Point2D,
  type WiggleTransform,
} from './agent-presence-flight.js';
import { JoyMovingLogoMark } from './JoyCodeProcessingIcon.js';
import type { JoyAgentRunTargetSurface } from './joy-agent/run-events.js';

export interface AgentPresenceOverlayProps {
  readonly store?: AgentPresenceStore;
  readonly rootRef?: RefObject<HTMLElement | null>;
  readonly onRevealSurface?: (surface: JoyAgentRunTargetSurface, target?: JoyAgentTarget) => void;
}

interface OverlayRenderState {
  readonly visible: boolean;
  readonly mode: 'flight' | 'reduced-stationary';
  readonly phase: FlightMotionPhase;
  readonly surface: JoyAgentRunTargetSurface | undefined;
  readonly position: Point2D | undefined;
  readonly trailEnd?: Point2D;
  readonly wiggle: WiggleTransform;
}

const HIDDEN_RENDER_STATE: OverlayRenderState = Object.freeze({
  visible: false,
  mode: 'flight',
  phase: 'idle',
  surface: undefined,
  position: undefined,
  wiggle: ZERO_WIGGLE_TRANSFORM,
});

interface FlightControllerInternals {
  runKey: string;
  phase: FlightMotionPhase;
  surface: JoyAgentRunTargetSurface | undefined;
  fromPoint: Point2D | undefined;
  currentPoint: Point2D | undefined;
  targetPoint: Point2D | undefined;
  phaseStartedAtMs: number;
  rafId: number | undefined;
  settleTimerId: number | undefined;
  revealTimerId: number | undefined;
  diagnosedKeys: Set<string>;
}

function nowMs(): number {
  return typeof performance !== 'undefined' && typeof performance.now === 'function'
    ? performance.now()
    : Date.now();
}

export function AgentPresenceOverlay({
  store: storeProp,
  rootRef,
  onRevealSurface,
}: AgentPresenceOverlayProps) {
  const contextStore = useAgentPresenceStore();
  const store = storeProp ?? contextStore;
  const presence = useAgentPresenceSnapshot();
  // Support explicit `store` override even when rendered outside a matching Provider.
  const [propState, setPropState] = useState<AgentPresenceState>(() => store.getState());
  useEffect(() => {
    setPropState(store.getState());
    return store.subscribe(() => setPropState(store.getState()));
  }, [store]);
  const state = storeProp === undefined ? presence : propState;

  const [reducedMotion, setReducedMotion] = useState<boolean>(() =>
    prefersReducedMotion(typeof window !== 'undefined' ? window : undefined),
  );
  const [renderState, setRenderState] = useState<OverlayRenderState>(HIDDEN_RENDER_STATE);

  const internalsRef = useRef<FlightControllerInternals>({
    runKey: '',
    phase: 'idle',
    surface: undefined,
    fromPoint: undefined,
    currentPoint: undefined,
    targetPoint: undefined,
    phaseStartedAtMs: 0,
    rafId: undefined,
    settleTimerId: undefined,
    revealTimerId: undefined,
    diagnosedKeys: new Set(),
  });
  const latestStateRef = useRef(state);
  latestStateRef.current = state;
  const reducedMotionRef = useRef(reducedMotion);
  reducedMotionRef.current = reducedMotion;

  const resolveRoot = useCallback((): ParentNode | null => {
    if (rootRef?.current) return rootRef.current;
    return typeof document !== 'undefined' ? document.body : null;
  }, [rootRef]);

  const cancelAsyncWork = useCallback(() => {
    const cur = internalsRef.current;
    if (cur.rafId !== undefined && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(cur.rafId);
      cur.rafId = undefined;
    }
    if (cur.settleTimerId !== undefined) {
      window.clearTimeout(cur.settleTimerId);
      cur.settleTimerId = undefined;
    }
    if (cur.revealTimerId !== undefined) {
      window.clearTimeout(cur.revealTimerId);
      cur.revealTimerId = undefined;
    }
  }, []);

  const cancelFlightLoop = useCallback(() => {
    const cur = internalsRef.current;
    if (cur.rafId !== undefined && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(cur.rafId);
      cur.rafId = undefined;
    }
  }, []);

  useEffect(() => {
    if (typeof window === 'undefined') return undefined;
    setReducedMotion(prefersReducedMotion(window));
    return subscribeReducedMotion(window, (matches) => setReducedMotion(matches));
  }, []);

  const recordDiagnosticOnce = useCallback(
    (
      snapshot: AgentPresenceState,
      surface: JoyAgentRunTargetSurface,
      code: 'unavailable' | 'unverified-target',
      reason: string,
    ) => {
      if (!snapshot.runId) return;
      const key = `${snapshot.projectId ?? ''}:${snapshot.runId}:${surface}`;
      if (internalsRef.current.diagnosedKeys.has(key)) return;
      internalsRef.current.diagnosedKeys.add(key);
      store.recordTargetDiagnostic({
        ...(snapshot.projectId === undefined ? {} : { projectId: snapshot.projectId }),
        runId: snapshot.runId,
        surface,
        code,
        reason,
        ...(snapshot.operationKind === undefined ? {} : { operationKind: snapshot.operationKind }),
      });
    },
    [store],
  );

  const stepAnimationFrame = useCallback(() => {
    const cur = internalsRef.current;
    cur.rafId = undefined;
    const latest = latestStateRef.current;
    if (reducedMotionRef.current || latest.status === 'idle' || latest.runId === undefined) {
      return;
    }

    const elapsed = Math.max(0, nowMs() - cur.phaseStartedAtMs);

    if (cur.phase === 'flying') {
      if (!cur.fromPoint || !cur.targetPoint) return;
      const progress = Math.min(1, elapsed / AGENT_PRESENCE_TIMING.FLIGHT_DURATION_MS);
      const point = interpolatePoint(cur.fromPoint, cur.targetPoint, progress);
      cur.currentPoint = point;
      if (progress < 1) {
        setRenderState({
          visible: true,
          mode: 'flight',
          phase: 'flying',
          surface: cur.surface,
          position: point,
          trailEnd: interpolatePoint(cur.fromPoint, cur.targetPoint, Math.max(0, progress - 0.18)),
          wiggle: ZERO_WIGGLE_TRANSFORM,
        });
        if (typeof requestAnimationFrame === 'function') {
          cur.rafId = requestAnimationFrame(stepAnimationFrame);
        }
        return;
      }
      cur.phase = 'arrived-wiggle';
      cur.phaseStartedAtMs = nowMs();
      cur.currentPoint = cur.targetPoint;
      setRenderState({
        visible: true,
        mode: 'flight',
        phase: 'arrived-wiggle',
        surface: cur.surface,
        position: cur.targetPoint,
        wiggle: computeArrivalWiggle(1, AGENT_PRESENCE_TIMING.WIGGLE_DURATION_MS),
      });
      if (typeof requestAnimationFrame === 'function') {
        cur.rafId = requestAnimationFrame(stepAnimationFrame);
      }
      return;
    }

    if (cur.phase === 'arrived-wiggle') {
      if (!cur.targetPoint) return;
      const wiggleDuration = AGENT_PRESENCE_TIMING.WIGGLE_DURATION_MS;
      const wiggle = computeArrivalWiggle(elapsed, wiggleDuration);
      setRenderState({
        visible: true,
        mode: 'flight',
        phase: elapsed < wiggleDuration ? 'arrived-wiggle' : 'idle',
        surface: cur.surface,
        position: cur.targetPoint,
        wiggle,
      });
      if (elapsed < wiggleDuration && typeof requestAnimationFrame === 'function') {
        cur.rafId = requestAnimationFrame(stepAnimationFrame);
      } else {
        cur.phase = 'idle';
      }
      return;
    }

    if (cur.phase === 'returning') {
      if (!cur.fromPoint || !cur.targetPoint) return;
      const progress = Math.min(1, elapsed / AGENT_PRESENCE_TIMING.RETURN_DURATION_MS);
      const point = interpolatePoint(cur.fromPoint, cur.targetPoint, progress);
      cur.currentPoint = point;
      if (progress < 1) {
        setRenderState({
          visible: true,
          mode: 'flight',
          phase: 'returning',
          surface: 'composer',
          position: point,
          trailEnd: interpolatePoint(cur.fromPoint, cur.targetPoint, Math.max(0, progress - 0.18)),
          wiggle: ZERO_WIGGLE_TRANSFORM,
        });
        if (typeof requestAnimationFrame === 'function') {
          cur.rafId = requestAnimationFrame(stepAnimationFrame);
        }
        return;
      }
      cur.phase = 'settled';
      cur.surface = 'composer';
      cur.currentPoint = cur.targetPoint;
      setRenderState({
        visible: true,
        mode: 'flight',
        phase: 'settled',
        surface: 'composer',
        position: cur.targetPoint,
        wiggle: ZERO_WIGGLE_TRANSFORM,
      });
      const expectedRunId = latest.runId;
      if (cur.settleTimerId !== undefined) window.clearTimeout(cur.settleTimerId);
      cur.settleTimerId = window.setTimeout(() => {
        cur.settleTimerId = undefined;
        store.completeHandoff(expectedRunId);
      }, AGENT_PRESENCE_TIMING.SETTLE_HIDE_DELAY_MS);
    }
  }, [store]);

  const startFlightTo = useCallback(
    (surface: JoyAgentRunTargetSurface, destination: Point2D, returning: boolean) => {
      const cur = internalsRef.current;
      cancelFlightLoop();
      const root = resolveRoot();
      const composerAnchor = resolveSemanticSurfaceAnchor(root, 'composer');
      const origin =
        cur.currentPoint ?? (composerAnchor.verified ? composerAnchor.anchor : destination);

      cur.surface = surface;
      cur.fromPoint = origin;
      cur.currentPoint = origin;
      cur.targetPoint = destination;
      cur.phase = returning ? 'returning' : 'flying';
      cur.phaseStartedAtMs = nowMs();

      setRenderState({
        visible: true,
        mode: 'flight',
        phase: cur.phase,
        surface,
        position: origin,
        wiggle: ZERO_WIGGLE_TRANSFORM,
      });

      if (typeof requestAnimationFrame === 'function') {
        cur.rafId = requestAnimationFrame(stepAnimationFrame);
      }
    },
    [cancelFlightLoop, resolveRoot, stepAnimationFrame],
  );

  // Main orchestration effect driven strictly by validated AgentPresenceState + reduced-motion state.
  useEffect(() => {
    const cur = internalsRef.current;
    const runKey = `${state.projectId ?? ''}::${state.runId ?? ''}`;

    if (cur.runKey !== runKey) {
      cancelAsyncWork();
      cur.runKey = runKey;
      cur.phase = 'idle';
      cur.surface = undefined;
      cur.fromPoint = undefined;
      cur.currentPoint = undefined;
      cur.targetPoint = undefined;
      cur.diagnosedKeys.clear();
    }

    if (state.status === 'idle' || state.runId === undefined) {
      cancelAsyncWork();
      cur.phase = 'idle';
      cur.surface = undefined;
      cur.currentPoint = undefined;
      cur.targetPoint = undefined;
      setRenderState(HIDDEN_RENDER_STATE);
      return;
    }

    const root = resolveRoot();
    const targetSurface = state.targetSurface ?? 'composer';

    // Auto-open hidden/collapsed/overflow target tabs cleanly without stealing focus.
    if (shouldRevealPresenceTarget(state)) {
      const primaryTarget = state.targets[0];
      preserveFocusDuring(typeof document !== 'undefined' ? document : undefined, () => {
        scrollOverflowTargetTabIntoView(root, targetSurface);
        onRevealSurface?.(targetSurface, primaryTarget);
      });
    }

    if (reducedMotion) {
      cancelAsyncWork();
      cur.phase = 'reduced-stationary';
      cur.surface = targetSurface;

      if (state.status === 'active' && targetSurface !== 'composer') {
        const directCheck = resolveSemanticSurfaceAnchor(root, targetSurface);
        if (!directCheck.verified) {
          const waitBudgetMs =
            onRevealSurface !== undefined ? AGENT_PRESENCE_TIMING.REVEAL_POLL_TIMEOUT_MS : 48;
          cur.revealTimerId = window.setTimeout(() => {
            cur.revealTimerId = undefined;
            const latest = latestStateRef.current;
            if (
              latest.runId !== state.runId ||
              latest.projectId !== state.projectId ||
              latest.status !== 'active'
            ) {
              return;
            }
            const retry = resolveSemanticSurfaceAnchor(resolveRoot(), targetSurface);
            if (!retry.verified) {
              recordDiagnosticOnce(latest, targetSurface, retry.diagnosticCode, retry.reason);
            }
          }, waitBudgetMs);
        }
      }

      const composerCheck = resolveSemanticSurfaceAnchor(root, 'composer');
      const stationPoint = composerCheck.verified ? composerCheck.anchor : cur.currentPoint;
      if (stationPoint) cur.currentPoint = stationPoint;

      setRenderState({
        visible: true,
        mode: 'reduced-stationary',
        phase: 'reduced-stationary',
        surface: targetSurface,
        position: stationPoint,
        wiggle: ZERO_WIGGLE_TRANSFORM,
      });

      if (
        state.status === 'completed' ||
        state.status === 'cancelled' ||
        state.status === 'failed'
      ) {
        const expectedRunId = state.runId;
        cur.settleTimerId = window.setTimeout(() => {
          cur.settleTimerId = undefined;
          store.completeHandoff(expectedRunId);
        }, AGENT_PRESENCE_TIMING.REDUCED_MOTION_HOLD_MS);
      }
      return;
    }

    if (state.status === 'active') {
      if (cur.revealTimerId !== undefined) {
        window.clearTimeout(cur.revealTimerId);
        cur.revealTimerId = undefined;
      }
      const diagKey = `${state.projectId ?? ''}:${state.runId}:${targetSurface}`;
      if (cur.diagnosedKeys.has(diagKey)) {
        return;
      }

      const attemptSample = (allowRetry: boolean) => {
        const latest = latestStateRef.current;
        if (
          latest.runId !== state.runId ||
          latest.projectId !== state.projectId ||
          latest.status !== 'active'
        ) {
          return;
        }
        const resolved = resolveSemanticSurfaceAnchor(resolveRoot(), targetSurface);
        if (resolved.verified) {
          if (cur.surface === targetSurface && cur.currentPoint && cur.phase !== 'returning') {
            // Same target already tracked: keep position aligned on resize/update without resetting wiggle.
            cur.targetPoint = resolved.anchor;
            if (cur.phase === 'idle') {
              cur.currentPoint = resolved.anchor;
              setRenderState({
                visible: true,
                mode: 'flight',
                phase: 'idle',
                surface: targetSurface,
                position: resolved.anchor,
                wiggle: ZERO_WIGGLE_TRANSFORM,
              });
            }
            return;
          }
          startFlightTo(targetSurface, resolved.anchor, false);
          return;
        }

        if (!allowRetry) {
          recordDiagnosticOnce(latest, targetSurface, resolved.diagnosticCode, resolved.reason);
          return;
        }

        const deadline =
          nowMs() +
          (onRevealSurface !== undefined ? AGENT_PRESENCE_TIMING.REVEAL_POLL_TIMEOUT_MS : 48);
        const poll = () => {
          cur.revealTimerId = undefined;
          const activeLatest = latestStateRef.current;
          if (
            activeLatest.runId !== state.runId ||
            activeLatest.projectId !== state.projectId ||
            activeLatest.status !== 'active'
          ) {
            return;
          }
          const retry = resolveSemanticSurfaceAnchor(resolveRoot(), targetSurface);
          if (retry.verified) {
            startFlightTo(targetSurface, retry.anchor, false);
            return;
          }
          if (nowMs() < deadline) {
            cur.revealTimerId = window.setTimeout(poll, 32);
            return;
          }
          recordDiagnosticOnce(activeLatest, targetSurface, retry.diagnosticCode, retry.reason);
        };
        cur.revealTimerId = window.setTimeout(poll, 16);
      };

      attemptSample(true);
      return;
    }

    // Terminal run state (`completed`, `cancelled` / Stop, `failed`): fly smoothly back to composer then settle.
    if (cur.revealTimerId !== undefined) {
      window.clearTimeout(cur.revealTimerId);
      cur.revealTimerId = undefined;
    }

    const composerResolved = resolveSemanticSurfaceAnchor(root, 'composer');
    if (composerResolved.verified) {
      startFlightTo('composer', composerResolved.anchor, true);
      return;
    }

    // If composer anchor is unmounted during shutdown/error, settle cleanly without fabricating (0, 0).
    const expectedRunId = state.runId;
    cur.phase = 'settled';
    setRenderState(HIDDEN_RENDER_STATE);
    cur.settleTimerId = window.setTimeout(() => {
      cur.settleTimerId = undefined;
      store.completeHandoff(expectedRunId);
    }, AGENT_PRESENCE_TIMING.SETTLE_HIDE_DELAY_MS);
  }, [
    cancelAsyncWork,
    onRevealSurface,
    recordDiagnosticOnce,
    reducedMotion,
    resolveRoot,
    startFlightTo,
    state,
    store,
  ]);

  // Re-sample live DOM geometry on window resize and any workspace scroll without resetting the active flight.
  useEffect(() => {
    if (typeof window === 'undefined') return undefined;
    if (state.status === 'idle' || state.runId === undefined) return undefined;

    const resample = () => {
      const cur = internalsRef.current;
      const latest = latestStateRef.current;
      if (latest.status === 'idle' || latest.runId === undefined) return;
      const surface =
        reducedMotionRef.current || cur.phase === 'returning' || cur.phase === 'settled'
          ? 'composer'
          : (cur.surface ?? latest.targetSurface ?? 'composer');
      const resolved = resolveSemanticSurfaceAnchor(resolveRoot(), surface);
      if (!resolved.verified) return;
      cur.targetPoint = resolved.anchor;
      if (
        cur.phase === 'idle' ||
        cur.phase === 'settled' ||
        cur.phase === 'reduced-stationary' ||
        cur.phase === 'arrived-wiggle'
      ) {
        cur.currentPoint = resolved.anchor;
        setRenderState((prev) =>
          prev.visible
            ? {
                ...prev,
                position: resolved.anchor,
              }
            : prev,
        );
      }
    };

    window.addEventListener('resize', resample, { passive: true });
    window.addEventListener('scroll', resample, { capture: true, passive: true });
    return () => {
      window.removeEventListener('resize', resample);
      window.removeEventListener('scroll', resample, true);
    };
  }, [resolveRoot, state.runId, state.status]);

  useEffect(() => () => cancelAsyncWork(), [cancelAsyncWork]);

  if (!renderState.visible || state.status === 'idle' || state.runId === undefined) {
    return null;
  }

  const pos = renderState.position;
  const x = pos ? pos.x + renderState.wiggle.dx : undefined;
  const y = pos ? pos.y + renderState.wiggle.dy : undefined;

  const tail = renderState.trailEnd;
  const trail = pos && tail ? { dx: tail.x - pos.x, dy: tail.y - pos.y } : undefined;

  const badgeStyle: CSSProperties | undefined =
    x !== undefined && y !== undefined
      ? {
          left: `${Math.round(x)}px`,
          top: `${Math.round(y)}px`,
          transform:
            renderState.mode === 'flight'
              ? `translate(-50%, -50%) rotate(${renderState.wiggle.rotateDeg.toFixed(2)}deg) scale(${renderState.wiggle.scale.toFixed(3)})`
              : 'translate(-50%, -50%)',
          pointerEvents: 'none',
        }
      : { pointerEvents: 'none' };

  return (
    <div
      className="joy-presence-overlay"
      dir="ltr"
      data-presence-mode={renderState.mode}
      data-presence-phase={renderState.phase}
      data-presence-status={state.status}
      data-presence-surface={renderState.surface ?? state.targetSurface ?? 'composer'}
      data-presence-run-id={state.runId}
      data-presence-project-id={state.projectId ?? ''}
      data-presence-seq={String(state.seq)}
      data-presence-x={x === undefined ? undefined : String(Math.round(x))}
      data-presence-y={y === undefined ? undefined : String(Math.round(y))}
      style={{ pointerEvents: 'none' }}
    >
      {pos && trail && !reducedMotion && (
        <span
          className="joy-presence-trail"
          aria-hidden="true"
          style={{
            left: pos.x,
            top: pos.y,
            width: Math.min(144, Math.hypot(trail.dx, trail.dy)),
            transform: `translateY(-50%) rotate(${Math.atan2(trail.dy, trail.dx)}rad)`,
          }}
        />
      )}
      {renderState.mode === 'reduced-stationary' ? (
        <div
          className="joy-presence-stationary-badge"
          style={badgeStyle}
          data-reduced-motion="true"
        >
          <JoyMovingLogoMark className="is-reduced-motion" />
          <span
            className="joy-presence-stationary-status"
            role="status"
            aria-live="polite"
            aria-atomic="true"
            aria-label="Joy Code moving presence status"
          >
            {formatPresenceStatusLabel(state)}
          </span>
        </div>
      ) : pos !== undefined ? (
        <div
          className={
            renderState.phase === 'arrived-wiggle'
              ? 'joy-presence-logo is-arrived-wiggle'
              : 'joy-presence-logo'
          }
          style={badgeStyle}
          aria-hidden="true"
        >
          <JoyMovingLogoMark />
        </div>
      ) : null}
    </div>
  );
}
