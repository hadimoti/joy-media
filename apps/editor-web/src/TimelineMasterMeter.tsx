import React, { useCallback, useEffect, useImperativeHandle, useRef } from 'react';
import {
  NEAR_FULL_SCALE_DB,
  STEREO_METER_FLOOR_DB,
  createStereoMeterBallisticsState,
  formatSamplePeakReadout,
  resetStereoMeterBallisticsLatch,
  stepStereoMeterBallisticsInPlace,
  type AudioPathStereoMeterSnapshot,
  type StereoMeterBallisticsState,
  type StereoMeterSnapshot,
} from '@joy-media/audio-core';
import type { PreviewLimiterStatus } from './preview-master-limiter.js';
import './TimelineMasterMeter.css';

const READOUT_THROTTLE_MS = 83; // ~12 Hz numeric readout update (Part 05 §4.3)
const MIN_ACTIVE_SAMPLE_INTERVAL_MS = 32; // ~30 Hz steady-state meter polling/paint (0A-04 D3D11 overlay parity)
const METER_SCALE_TICKS = ['0', '-12', '-24', '-36', '-48'] as const;

function quantizeMeterPaintKey(
  cssWidth: number,
  cssHeight: number,
  state: StereoMeterBallisticsState,
): string {
  const barPxL = Math.round(dbToNormalizedHeight(state.barDbLeft) * cssHeight);
  const barPxR = Math.round(dbToNormalizedHeight(state.barDbRight) * cssHeight);
  const holdPxL = Math.round(dbToNormalizedHeight(state.holdDbLeft) * cssHeight);
  const holdPxR = Math.round(dbToNormalizedHeight(state.holdDbRight) * cssHeight);
  return `${cssWidth}x${cssHeight}:${barPxL}:${barPxR}:${holdPxL}:${holdPxR}:${state.latchedOverloadLeft ? 1 : 0}:${state.latchedOverloadRight ? 1 : 0}`;
}

function updateReadoutTextInPlace(el: HTMLSpanElement, nextText: string): void {
  const first = el.firstChild;
  if (first && first.nodeType === 3) {
    if (first.nodeValue !== nextText) {
      first.nodeValue = nextText;
    }
    return;
  }
  if (el.textContent !== nextText) {
    el.textContent = nextText;
  }
}

export type TimelineMasterMeterState = 'live' | 'silent' | 'pending' | 'unavailable' | 'error';

export interface TimelineMasterMeterDiagnostics {
  readonly rafActive: boolean;
  readonly atRest: boolean;
  readonly lastReadoutText: string;
  readonly paintCount: number;
  readonly latchedOverloadLeft: boolean;
  readonly latchedOverloadRight: boolean;
}

export interface TimelineMasterMeterHandle {
  /** Wake the Canvas rAF loop when new audio-path activity arrives without rerendering React. */
  notifyActivity(): void;
  /** Synchronously clear displayed peak hold & overload latch visuals without remounting. */
  clearLatchVisuals(): void;
  /** Read current ballistics & rAF running diagnostics (read-only). */
  getDiagnostics(): TimelineMasterMeterDiagnostics;
}

export interface TimelineMasterMeterProps {
  /** Called inside rAF to consume pre-allocated audio-path stereo meter snapshots. */
  readonly readSnapshot: () => AudioPathStereoMeterSnapshot | StereoMeterSnapshot;
  /** True while playback/scrubbing is active; rAF runs until ballistics decay to rest, then stops. */
  readonly active?: boolean | undefined;
  /** Invoked ONLY by the Reset control — clears the overload latch only. */
  readonly onResetOverload: () => void;
  /** Invoked ONLY by the Mixer control — toggles the anchored Mixer popover only. */
  readonly onToggleMixer: (anchor: HTMLButtonElement) => void;
  readonly mixerOpen?: boolean | undefined;
  readonly limiterStatus?: PreviewLimiterStatus | undefined;
  readonly unavailable?: boolean | undefined;
  readonly meterHandleRef?: React.Ref<TimelineMasterMeterHandle> | undefined;
  readonly className?: string | undefined;
}

function dbToNormalizedHeight(db: number, floorDb = STEREO_METER_FLOOR_DB): number {
  if (!Number.isFinite(db) || db <= floorDb) return 0;
  if (db >= 0) return 1;
  return (db - floorDb) / (0 - floorDb);
}

function paintStereoMeterCanvas(
  canvas: HTMLCanvasElement,
  ctx: CanvasRenderingContext2D,
  cssWidth: number,
  cssHeight: number,
  state: StereoMeterBallisticsState,
): void {
  const dpr =
    typeof window !== 'undefined' && window.devicePixelRatio > 0 ? window.devicePixelRatio : 1;
  const pixelWidth = Math.round(cssWidth * dpr);
  const pixelHeight = Math.round(cssHeight * dpr);
  if (canvas.width !== pixelWidth || canvas.height !== pixelHeight) {
    canvas.width = pixelWidth;
    canvas.height = pixelHeight;
  }

  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, cssWidth, cssHeight);

  // Two crisp L/R bar tracks filling the dedicated meter well (ticks live in their own adjacent column).
  const barGap = 2;
  const insetX = 1;
  const usableWidth = Math.max(8, cssWidth - insetX * 2);
  const barWidth = Math.max(4, Math.floor((usableWidth - barGap) / 2));
  const leftX = insetX;
  const rightX = leftX + barWidth + barGap;

  // Neutral recessed graphite bar wells (not pure black).
  ctx.fillStyle = '#262626';
  ctx.fillRect(leftX, 0, barWidth, cssHeight);
  ctx.fillRect(rightX, 0, barWidth, cssHeight);

  const drawChannel = (
    x: number,
    barDb: number,
    holdDb: number,
    latchedOverload: boolean,
  ): void => {
    const norm = dbToNormalizedHeight(barDb);
    if (norm > 0) {
      const barH = Math.max(1, norm * cssHeight);
      const topY = cssHeight - barH;
      const greenTopY = cssHeight * (1 - dbToNormalizedHeight(-12));
      const amberTopY = cssHeight * (1 - dbToNormalizedHeight(-3));

      // Green zone (-48..-12 dBFS)
      if (topY < cssHeight) {
        const segTop = Math.max(topY, greenTopY);
        if (cssHeight > segTop) {
          ctx.fillStyle = '#22c55e';
          ctx.fillRect(x, segTop, barWidth, cssHeight - segTop);
        }
      }
      // Amber/Warm-yellow zone (-12..-3 dBFS)
      if (topY < greenTopY) {
        const segTop = Math.max(topY, amberTopY);
        if (greenTopY > segTop) {
          ctx.fillStyle = '#ffd568';
          ctx.fillRect(x, segTop, barWidth, greenTopY - segTop);
        }
      }
      // Red near-full-scale / overload zone (-3..0 dBFS)
      if (topY < amberTopY) {
        ctx.fillStyle = '#ef4444';
        ctx.fillRect(x, topY, barWidth, amberTopY - topY);
      }
    }

    // 2px bright white peak-hold tick (Part 05 §4.2)
    const holdNorm = dbToNormalizedHeight(holdDb);
    if (holdNorm > 0) {
      const holdY = Math.max(0, Math.min(cssHeight - 2, Math.round((1 - holdNorm) * cssHeight)));
      ctx.fillStyle = '#e6e6e6';
      ctx.fillRect(x, holdY, barWidth, 2);
    }

    // Latched sample-overload LED cap at 0 dBFS
    if (latchedOverload) {
      ctx.fillStyle = '#ef4444';
      ctx.fillRect(x, 0, barWidth, 3);
    }
  };

  drawChannel(leftX, state.barDbLeft, state.holdDbLeft, state.latchedOverloadLeft);
  drawChannel(rightX, state.barDbRight, state.holdDbRight, state.latchedOverloadRight);

  // Subtle horizontal tick marks across bar area for -12, -24, -36 dBFS
  ctx.fillStyle = 'rgba(255, 255, 255, 0.14)';
  for (const tickDb of [-12, -24, -36]) {
    const y = Math.round((1 - dbToNormalizedHeight(tickDb)) * cssHeight);
    ctx.fillRect(leftX, y, barWidth * 2 + barGap, 1);
  }
}

function resolveMeterState(
  snapshotStatus: StereoMeterSnapshot['status'],
  limiterStatus: PreviewLimiterStatus | undefined,
  unavailable: boolean,
): TimelineMasterMeterState {
  if (limiterStatus === 'error') return 'error';
  if (limiterStatus === 'loading') return 'pending';
  if (unavailable || snapshotStatus === 'unavailable') return 'unavailable';
  if (snapshotStatus === 'silent') return 'silent';
  return 'live';
}

/**
 * Right-edge vertical stereo master sample-peak meter rail (5D-03 / 5D-04).
 *
 * - Pinned outside horizontal track scrolling.
 * - Uses elapsed-time 1.5 s peak hold & decay and stops rAF cleanly once at rest.
 * - Zero React rerenders per frame: Canvas painting, throttled (~12 Hz) numeric readout,
 *   and overload/warning indicators update imperatively via DOM refs.
 * - Exposes Reset and Mixer as distinct keyboard-accessible hit targets.
 */
export function TimelineMasterMeter({
  readSnapshot,
  active = false,
  onResetOverload,
  onToggleMixer,
  mixerOpen = false,
  limiterStatus,
  unavailable = false,
  meterHandleRef,
  className,
}: TimelineMasterMeterProps) {
  const railRef = useRef<HTMLElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const resetButtonRef = useRef<HTMLButtonElement | null>(null);
  const readoutRef = useRef<HTMLSpanElement | null>(null);
  const mixerButtonRef = useRef<HTMLButtonElement | null>(null);

  const readSnapshotRef = useRef(readSnapshot);
  readSnapshotRef.current = readSnapshot;

  const activeRef = useRef(active);
  activeRef.current = active;

  const limiterStatusRef = useRef(limiterStatus);
  limiterStatusRef.current = limiterStatus;

  const unavailableRef = useRef(unavailable);
  unavailableRef.current = unavailable;

  const ballisticsRef = useRef<StereoMeterBallisticsState>(createStereoMeterBallisticsState());
  const rafIdRef = useRef<number | null>(null);
  const lastFrameTimeRef = useRef<number | null>(null);
  const lastReadoutTimeRef = useRef<number>(-Infinity);
  const lastReadoutTextRef = useRef<string>('−∞');
  const paintCountRef = useRef<number>(0);
  // Cached 2D context, ResizeObserver dimensions, and dirty-checked DOM attribute values
  // eliminate 60 Hz write-then-read forced layout reflows during playback (0A-04).
  const canvasCtxRef = useRef<CanvasRenderingContext2D | null>(null);
  const canvasCtxOwnerRef = useRef<HTMLCanvasElement | null>(null);
  const canvasSizeRef = useRef<{ width: number; height: number } | null>(null);
  const lastMeterStateRef = useRef<TimelineMasterMeterState | null>(null);
  const lastLatchedRef = useRef<boolean | null>(null);
  const lastNearFullScaleRef = useRef<boolean | null>(null);
  const lastPaintKeyRef = useRef<string | null>(null);

  const syncDomFromBallistics = useCallback((nowMs: number, forceReadout: boolean) => {
    const state = ballisticsRef.current;
    const meterState = resolveMeterState(
      state.status,
      limiterStatusRef.current,
      unavailableRef.current,
    );
    const latched = state.latchedOverloadLeft || state.latchedOverloadRight;
    const nearFullScale =
      state.nearFullScaleLeft ||
      state.nearFullScaleRight ||
      Math.max(state.barDbLeft, state.barDbRight) >= NEAR_FULL_SCALE_DB;

    if (lastMeterStateRef.current !== meterState) {
      lastMeterStateRef.current = meterState;
      if (railRef.current) {
        railRef.current.dataset.meterState = meterState;
      }
      if (resetButtonRef.current) {
        resetButtonRef.current.dataset.meterState = meterState;
      }
    }
    if (lastLatchedRef.current !== latched) {
      lastLatchedRef.current = latched;
      if (resetButtonRef.current) {
        const latchedStr = latched ? 'true' : 'false';
        resetButtonRef.current.dataset.latched = latchedStr;
        resetButtonRef.current.setAttribute('aria-pressed', latchedStr);
      }
    }
    if (lastNearFullScaleRef.current !== nearFullScale) {
      lastNearFullScaleRef.current = nearFullScale;
      if (resetButtonRef.current) {
        resetButtonRef.current.dataset.nearFullScale = nearFullScale ? 'true' : 'false';
      }
    }

    const elapsedSinceReadout = nowMs - lastReadoutTimeRef.current;
    if (forceReadout || elapsedSinceReadout < 0 || elapsedSinceReadout >= READOUT_THROTTLE_MS) {
      const displayPeakDb = Math.max(
        state.barDbLeft,
        state.barDbRight,
        state.holdDbLeft,
        state.holdDbRight,
      );
      const nextText = formatSamplePeakReadout(displayPeakDb, {
        status: unavailableRef.current ? 'unavailable' : state.status,
        pending: limiterStatusRef.current === 'loading',
        error: limiterStatusRef.current === 'error',
      });
      lastReadoutTimeRef.current = nowMs;
      if (readoutRef.current && lastReadoutTextRef.current !== nextText) {
        updateReadoutTextInPlace(readoutRef.current, nextText);
      }
      lastReadoutTextRef.current = nextText;
    }

    const canvas = canvasRef.current;
    if (canvas) {
      if (canvasCtxOwnerRef.current !== canvas) {
        canvasCtxOwnerRef.current = canvas;
        canvasCtxRef.current = canvas.getContext('2d');
        lastPaintKeyRef.current = null;
      }
      const ctx = canvasCtxRef.current;
      if (ctx) {
        if (canvasSizeRef.current === null) {
          canvasSizeRef.current = {
            width: Math.max(18, canvas.clientWidth || 26),
            height: Math.max(48, canvas.clientHeight || 120),
          };
        }
        const paintKey = quantizeMeterPaintKey(
          canvasSizeRef.current.width,
          canvasSizeRef.current.height,
          state,
        );
        if (forceReadout || lastPaintKeyRef.current !== paintKey) {
          lastPaintKeyRef.current = paintKey;
          paintStereoMeterCanvas(
            canvas,
            ctx,
            canvasSizeRef.current.width,
            canvasSizeRef.current.height,
            state,
          );
          paintCountRef.current += 1;
        }
      }
    }
  }, []);

  const stopLoop = useCallback(() => {
    if (rafIdRef.current !== null) {
      cancelAnimationFrame(rafIdRef.current);
      rafIdRef.current = null;
    }
    lastFrameTimeRef.current = null;
  }, []);

  const tickRef = useRef<(timestamp: number) => void>(() => {});
  tickRef.current = (timestamp: number) => {
    rafIdRef.current = null;
    const prev = lastFrameTimeRef.current;
    const dtMs = prev === null ? 0 : Math.max(0, timestamp - prev);

    // During steady active playback, throttle analyser polling & 2D canvas paints to ~30 Hz (32ms)
    // to eliminate 60 Hz GPU compositor / D3D11 video-overlay contention on 4K displays.
    if (activeRef.current && prev !== null && dtMs < MIN_ACTIVE_SAMPLE_INTERVAL_MS) {
      rafIdRef.current = requestAnimationFrame((nextTs) => tickRef.current(nextTs));
      return;
    }

    lastFrameTimeRef.current = timestamp;
    const wasAtRest = ballisticsRef.current.atRest;
    const wasLatched =
      ballisticsRef.current.latchedOverloadLeft || ballisticsRef.current.latchedOverloadRight;
    const snapshot = readSnapshotRef.current();
    stepStereoMeterBallisticsInPlace(ballisticsRef.current, snapshot, dtMs);
    const isLatched =
      ballisticsRef.current.latchedOverloadLeft || ballisticsRef.current.latchedOverloadRight;
    // Edge-only forced readout: never bypass the 12 Hz throttle while latched or at rest.
    const shouldForceReadout =
      wasAtRest !== ballisticsRef.current.atRest || wasLatched !== isLatched;
    syncDomFromBallistics(timestamp, shouldForceReadout);

    if (activeRef.current || !ballisticsRef.current.atRest) {
      rafIdRef.current = requestAnimationFrame((nextTs) => tickRef.current(nextTs));
    } else {
      lastFrameTimeRef.current = null;
    }
  };

  const ensureRunning = useCallback(() => {
    if (rafIdRef.current !== null) return;
    rafIdRef.current = requestAnimationFrame((ts) => tickRef.current(ts));
  }, []);

  const clearLatchVisuals = useCallback(() => {
    resetStereoMeterBallisticsLatch(ballisticsRef.current);
    const now = typeof performance !== 'undefined' ? performance.now() : 0;
    syncDomFromBallistics(now, true);
  }, [syncDomFromBallistics]);

  useImperativeHandle(
    meterHandleRef,
    () => ({
      notifyActivity() {
        ensureRunning();
      },
      clearLatchVisuals,
      getDiagnostics() {
        const state = ballisticsRef.current;
        return {
          rafActive: rafIdRef.current !== null,
          atRest: state.atRest,
          lastReadoutText: lastReadoutTextRef.current,
          paintCount: paintCountRef.current,
          latchedOverloadLeft: state.latchedOverloadLeft,
          latchedOverloadRight: state.latchedOverloadRight,
        };
      },
    }),
    [clearLatchVisuals, ensureRunning],
  );

  // Sync initial / discrete status changes and start/stop rAF cleanly.
  useEffect(() => {
    const snapshot = readSnapshotRef.current();
    stepStereoMeterBallisticsInPlace(ballisticsRef.current, snapshot, 0);
    const now = typeof performance !== 'undefined' ? performance.now() : 0;
    syncDomFromBallistics(now, true);

    if (active || !ballisticsRef.current.atRest) {
      ensureRunning();
    } else {
      stopLoop();
    }
  }, [active, limiterStatus, unavailable, ensureRunning, stopLoop, syncDomFromBallistics]);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return undefined;
    canvasSizeRef.current = {
      width: Math.max(18, canvas.clientWidth || 26),
      height: Math.max(48, canvas.clientHeight || 120),
    };
    if (typeof ResizeObserver !== 'function') return undefined;
    const observer = new ResizeObserver((entries) => {
      const rect = entries[0]?.contentRect;
      if (!rect) return;
      canvasSizeRef.current = {
        width: Math.max(18, Math.round(rect.width || 26)),
        height: Math.max(48, Math.round(rect.height || 120)),
      };
      lastPaintKeyRef.current = null;
    });
    observer.observe(canvas);
    return () => {
      observer.disconnect();
    };
  }, []);

  useEffect(() => {
    // Zero-cost pull-only readout for live 5D-01/5D-02/5D-04 qualification (zero per-frame overhead).
    const readoutFn = () => {
      const state = ballisticsRef.current;
      return {
        barDbLeft: state.barDbLeft,
        barDbRight: state.barDbRight,
        holdDbLeft: state.holdDbLeft,
        holdDbRight: state.holdDbRight,
        latchedOverloadLeft: state.latchedOverloadLeft,
        latchedOverloadRight: state.latchedOverloadRight,
        nearFullScaleLeft: state.nearFullScaleLeft,
        nearFullScaleRight: state.nearFullScaleRight,
        status: state.status,
        atRest: state.atRest,
        rafActive: rafIdRef.current !== null,
        paintCount: paintCountRef.current,
        lastReadoutText: lastReadoutTextRef.current,
        measurementMethod: 'sample-peak' as const,
        claimsLufs: false as const,
        claimsTruePeak: false as const,
      };
    };
    const wakeFn = () => {
      const snapshot = readSnapshotRef.current();
      stepStereoMeterBallisticsInPlace(ballisticsRef.current, snapshot, 0);
      const now = typeof performance !== 'undefined' ? performance.now() : 0;
      syncDomFromBallistics(now, true);
      if (activeRef.current || !ballisticsRef.current.atRest) {
        ensureRunning();
      }
    };
    if (typeof window !== 'undefined') {
      const win = window as unknown as Record<string, unknown>;
      win.__joyMasterMeterReadout = readoutFn;
      win.__joyMasterMeterWake = wakeFn;
    }
    let cleanupDevQualification: (() => void) | undefined;
    if (import.meta.env.DEV && typeof window !== 'undefined') {
      const qualificationBridge = {
        runFullMatrix: () =>
          import('./retime/audio-live-qualification.js').then((mod) =>
            mod.runFullRetimeAudioQualification(),
          ),
      };
      const enhance3dBridge = {
        runFullMatrix: () =>
          import('./enhance/c127-enhance-3d-qualification.js').then((mod) =>
            mod.runC127Enhance3dQualificationMatrix(),
          ),
      };
      const win = window as unknown as Record<string, unknown>;
      win.__joyRetimeAudioQualification = qualificationBridge;
      win.__joyEnhance3dQualification = enhance3dBridge;
      cleanupDevQualification = () => {
        if (win.__joyRetimeAudioQualification === qualificationBridge) {
          delete win.__joyRetimeAudioQualification;
        }
        if (win.__joyEnhance3dQualification === enhance3dBridge) {
          delete win.__joyEnhance3dQualification;
        }
      };
    }
    return () => {
      if (typeof window !== 'undefined') {
        const win = window as unknown as Record<string, unknown>;
        if (win.__joyMasterMeterReadout === readoutFn) delete win.__joyMasterMeterReadout;
        if (win.__joyMasterMeterWake === wakeFn) delete win.__joyMasterMeterWake;
      }
      cleanupDevQualification?.();
      stopLoop();
      canvasCtxRef.current = null;
      canvasCtxOwnerRef.current = null;
    };
  }, [ensureRunning, stopLoop, syncDomFromBallistics]);

  const handleResetClick = useCallback(() => {
    onResetOverload();
    clearLatchVisuals();
  }, [clearLatchVisuals, onResetOverload]);

  const handleMixerClick = useCallback(() => {
    if (mixerButtonRef.current) {
      onToggleMixer(mixerButtonRef.current);
    }
  }, [onToggleMixer]);

  const initialMeterState = resolveMeterState(
    unavailable ? 'unavailable' : 'silent',
    limiterStatus,
    unavailable,
  );
  const initialReadout = formatSamplePeakReadout(-Infinity, {
    status: unavailable ? 'unavailable' : 'silent',
    pending: limiterStatus === 'loading',
    error: limiterStatus === 'error',
  });

  return (
    <aside
      ref={railRef}
      className={
        className ? `timeline-master-meter-rail ${className}` : 'timeline-master-meter-rail'
      }
      data-testid="timeline-master-meter"
      data-meter-state={initialMeterState}
      aria-label="Master stereo sample peak meter (dBFS)"
    >
      <button
        ref={resetButtonRef}
        type="button"
        className="timeline-master-meter-reset"
        data-testid="timeline-meter-reset"
        data-latched="false"
        data-near-full-scale="false"
        data-meter-state={initialMeterState}
        aria-label="Reset master sample peak overload latch"
        aria-pressed="false"
        title="Master sample peak (dBFS) — reset overload latch"
        onClick={handleResetClick}
      >
        <span
          ref={readoutRef}
          className="timeline-master-meter-readout"
          data-testid="timeline-meter-readout"
          aria-hidden="true"
        >
          {initialReadout}
        </span>
      </button>

      <div className="timeline-master-meter-body">
        <div className="timeline-master-meter-canvas-wrap">
          <div className="timeline-master-meter-bars-well">
            <canvas
              ref={canvasRef}
              className="timeline-master-meter-canvas"
              data-testid="timeline-meter-canvas"
              aria-hidden="true"
            />
          </div>
          <div className="timeline-master-meter-ticks" aria-hidden="true">
            {METER_SCALE_TICKS.map((tick) => (
              <span key={tick}>{tick}</span>
            ))}
          </div>
        </div>
        <div className="timeline-master-meter-channels" aria-hidden="true">
          <span>L</span>
          <span>R</span>
        </div>
      </div>

      <button
        ref={mixerButtonRef}
        type="button"
        className="timeline-master-meter-mixer"
        data-testid="timeline-meter-mixer"
        data-open={mixerOpen ? 'true' : 'false'}
        aria-label="Open audio mixer"
        aria-haspopup="dialog"
        aria-expanded={mixerOpen}
        title="Audio Mixer"
        onClick={handleMixerClick}
      >
        <svg
          viewBox="0 0 16 16"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.5"
          aria-hidden="true"
        >
          <path d="M3 2.5v11M8 2.5v11M13 2.5v11" strokeLinecap="round" />
          <circle cx="3" cy="6" r="1.6" fill="currentColor" stroke="none" />
          <circle cx="8" cy="10.5" r="1.6" fill="currentColor" stroke="none" />
          <circle cx="13" cy="5" r="1.6" fill="currentColor" stroke="none" />
        </svg>
      </button>
    </aside>
  );
}
