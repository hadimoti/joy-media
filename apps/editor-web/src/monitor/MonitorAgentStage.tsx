import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
} from 'react';
import './MonitorAgentStage.css';
import { useAgentPresenceSnapshot } from '../agent-presence.js';
import type { EditorPanelContextValue } from '../editor-panel-context.js';
import { acpLiveTurnStore, type AcpDailyFrame } from '../joy-agent/acp-live-turn-store.js';
import {
  formatStageTimecode,
  hasFrameAspectMismatch,
  pickDefaultDailyFrame,
  selectProjectMonitorStage,
} from '../joy-agent/acp-monitor-stage-model.js';
import {
  DEFAULT_EDITOR_UI_PREFERENCES,
  loadEditorUiPreferences,
  updateEditorUiPreferences,
  type UiPreferenceStorage,
} from '../ui-preferences.js';
import type { MonitorSize } from './monitor-view-state.js';

export interface MonitorAgentStageProps {
  readonly frameRect: CSSProperties;
  readonly frameSize: MonitorSize;
  readonly frameRate: { readonly num: number; readonly den: number };
  readonly context?: Pick<
    EditorPanelContextValue,
    'timelineProject' | 'joyAgentRunProjectId' | 'storage' | 'activatePanel'
  >;
  /** Optional direct overrides for isolated unit tests. */
  readonly timelineProjectId?: string | undefined;
  readonly catalogProjectId?: string | undefined;
  readonly storage?: UiPreferenceStorage | undefined;
  readonly activatePanel?: ((panelId: string) => void) | undefined;
}

export interface TimelineAgentWhisperProps {
  readonly timelineProjectId: string;
  readonly catalogProjectId?: string | undefined;
}

function gcd(a: number, b: number): number {
  let x = Math.abs(Math.round(a));
  let y = Math.abs(Math.round(b));
  while (y !== 0) {
    const t = y;
    y = x % y;
    x = t;
  }
  return x || 1;
}

function formatAspectRatio(width: number, height: number): string {
  if (!(width > 0) || !(height > 0)) return '';
  const ratio = width / height;
  const known: readonly [number, string][] = [
    [16 / 9, '16:9'],
    [9 / 16, '9:16'],
    [1, '1:1'],
    [4 / 5, '4:5'],
    [5 / 4, '5:4'],
    [4 / 3, '4:3'],
    [3 / 4, '3:4'],
    [21 / 9, '21:9'],
    [2 / 3, '2:3'],
    [3 / 2, '3:2'],
  ];
  for (const [target, label] of known) {
    if (Math.abs(ratio - target) < 0.015) return label;
  }
  const divisor = gcd(width, height);
  return `${Math.round(width / divisor)}:${Math.round(height / divisor)}`;
}

function formatFrameRate(frameRate: { readonly num: number; readonly den: number }): string {
  if (!(frameRate.num > 0) || !(frameRate.den > 0)) return '30fps';
  if (frameRate.den === 1) return `${frameRate.num}fps`;
  const fps = frameRate.num / frameRate.den;
  return `${Number(fps.toFixed(2))}fps`;
}

function formatCanvasBadge(
  frameSize: MonitorSize,
  frameRate: { readonly num: number; readonly den: number },
): string {
  const aspect = formatAspectRatio(frameSize.width, frameSize.height);
  const dims = `${Math.round(frameSize.width)}×${Math.round(frameSize.height)}`;
  const fps = formatFrameRate(frameRate);
  return aspect.length > 0 ? `${aspect} · ${dims} · ${fps}` : `${dims} · ${fps}`;
}

function formatSourceTag(frame: AcpDailyFrame, index: number, total: number): string {
  if (frame.sourceKind === 'library') {
    return `LIBRARY SCOUT · ${frame.displayName}`;
  }
  const kindLabel = frame.sourceKind === 'render' ? 'RENDER' : 'PROOF';
  return `${kindLabel} ${index + 1}/${total} · ${frame.displayName}`;
}

function focusPermissionCardInAgentPanel(
  activatePanel: ((panelId: string) => void) | undefined,
): void {
  activatePanel?.('agent');
  const focusTarget = () => {
    if (typeof document === 'undefined') return;
    const card = document.querySelector<HTMLElement>('[data-testid="joy-acp-permission-card"]');
    if (card === null) return;
    card.scrollIntoView?.({ block: 'nearest' });
    const control =
      card.querySelector<HTMLElement>('button.is-primary, button.is-auto-approve, button') ?? card;
    control.focus({ preventScroll: true });
  };
  if (typeof requestAnimationFrame === 'function') {
    requestAnimationFrame(focusTarget);
  } else {
    focusTarget();
  }
}

/** Isolated 1 Hz timecode leaf so the parent MonitorAgentStage does not re-render every second. */
function StageTimecodeClock({ startedAtMs }: { readonly startedAtMs: number }) {
  const [nowMs, setNowMs] = useState(() => Date.now());
  useEffect(() => {
    setNowMs(Date.now());
    const id = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [startedAtMs]);
  return (
    <span className="monitor-stage-timecode" dir="ltr" data-testid="monitor-stage-timecode">
      {formatStageTimecode(nowMs - startedAtMs)}
    </span>
  );
}

function EyeIcon({ closed }: { readonly closed?: boolean }) {
  return (
    <svg
      width="13"
      height="13"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.4"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
    >
      <path d="M1.5 8s2.4-4.2 6.5-4.2S14.5 8 14.5 8s-2.4 4.2-6.5 4.2S1.5 8 1.5 8Z" />
      <circle cx="8" cy="8" r="2" />
      {closed === true && <path d="M2.5 13.5 13.5 2.5" />}
    </svg>
  );
}

function WarningIcon() {
  return (
    <svg
      width="13"
      height="13"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
      data-testid="monitor-stage-aspect-warning-icon"
    >
      <path d="M8 2.25 14.25 13.25H1.75L8 2.25Z" />
      <path d="M8 6.25V9.5" />
      <path d="M8 11.5v.01" />
    </svg>
  );
}

function readShowAgentStagePreference(storage: UiPreferenceStorage | undefined): boolean {
  if (storage === undefined) return true;
  return loadEditorUiPreferences(storage).monitorPreview?.showAgentStage !== false;
}

export function MonitorAgentStage({
  frameRect,
  frameSize,
  frameRate,
  context,
  timelineProjectId: timelineProjectIdProp,
  catalogProjectId: catalogProjectIdProp,
  storage: storageProp,
  activatePanel: activatePanelProp,
}: MonitorAgentStageProps) {
  const timelineProjectId = timelineProjectIdProp ?? context?.timelineProject.id ?? '';
  const catalogProjectId = catalogProjectIdProp ?? context?.joyAgentRunProjectId;
  const storage = storageProp ?? context?.storage;
  const activatePanel = activatePanelProp ?? context?.activatePanel;

  const acpSnapshot = useSyncExternalStore(
    acpLiveTurnStore.subscribe,
    acpLiveTurnStore.getSnapshot,
    acpLiveTurnStore.getSnapshot,
  );
  const presenceState = useAgentPresenceSnapshot();

  const stage = useMemo(
    () =>
      selectProjectMonitorStage({
        acpSnapshot,
        presenceState,
        timelineProjectId,
        catalogProjectId,
      }),
    [acpSnapshot, presenceState, timelineProjectId, catalogProjectId],
  );

  const [showAgentStage, setShowAgentStage] = useState<boolean>(() =>
    readShowAgentStagePreference(storage),
  );
  useEffect(() => {
    setShowAgentStage(readShowAgentStagePreference(storage));
  }, [storage]);

  const toggleShowAgentStage = useCallback(() => {
    setShowAgentStage((previous) => {
      const next = !previous;
      if (storage !== undefined) {
        updateEditorUiPreferences(storage, (current) => ({
          ...current,
          monitorPreview: {
            quality:
              current.monitorPreview?.quality ??
              DEFAULT_EDITOR_UI_PREFERENCES.monitorPreview?.quality ??
              'auto',
            ...current.monitorPreview,
            showAgentStage: next,
          },
        }));
      }
      return next;
    });
  }, [storage]);

  const [pinnedFrameId, setPinnedFrameId] = useState<string | undefined>(undefined);
  const stageProjectKey = stage.mode === 'hidden' ? undefined : stage.projectKey;
  const stageMode = stage.mode;
  const prevModeRef = useRef(stageMode);
  useEffect(() => {
    setPinnedFrameId(undefined);
  }, [stageProjectKey]);
  useEffect(() => {
    if (prevModeRef.current === 'retained-dailies' && stageMode !== 'retained-dailies') {
      setPinnedFrameId(undefined);
    }
    prevModeRef.current = stageMode;
  }, [stageMode]);

  const thumbRefs = useRef<Map<string, HTMLButtonElement | null>>(new Map());

  const handleFocusApproval = useCallback(() => {
    focusPermissionCardInAgentPanel(activatePanel);
  }, [activatePanel]);

  const handleDismissRetained = useCallback(() => {
    if (stage.mode !== 'retained-dailies') return;
    acpLiveTurnStore.dismissRetainedDailies(stage.projectKey);
  }, [stage]);

  if (stage.mode === 'hidden') return null;

  // Pure Blackout preference: pure #000000 matte with a single dimmed restore micro-pill.
  if (!showAgentStage) {
    return (
      <div
        className="monitor-agent-stage is-blackout"
        style={frameRect}
        data-testid="monitor-agent-stage"
        data-stage-mode="blackout"
      >
        <div className="monitor-stage-hud-top">
          <div className="monitor-stage-hud-group">
            <button
              type="button"
              className="monitor-stage-pill monitor-stage-pill-btn is-blackout-restore"
              dir="ltr"
              data-testid="monitor-stage-blackout-restore"
              aria-label="Show Joy Code monitor stage"
              title="Restore Joy Code live monitor preview"
              onClick={toggleShowAgentStage}
            >
              {stage.mode === 'retained-dailies' ? (
                <>
                  <span aria-hidden="true">◇</span>
                  <span>
                    CAPTURED DAILIES · {stage.dailies.length}{' '}
                    {stage.dailies.length === 1 ? 'FRAME' : 'FRAMES'}
                  </span>
                </>
              ) : (
                <>
                  <span
                    className={
                      stage.phase === 'awaiting-approval'
                        ? 'monitor-stage-dot is-warning'
                        : 'monitor-stage-dot'
                    }
                    aria-hidden="true"
                  />
                  <span>{stage.agentLabel.toUpperCase()}</span>
                  <span aria-hidden="true">·</span>
                  <StageTimecodeClock startedAtMs={stage.startedAtMs} />
                </>
              )}
            </button>
          </div>
        </div>
      </div>
    );
  }

  // Mode 1: Director's Calibration Slate
  if (stage.mode === 'active-slate') {
    const awaitingApproval =
      stage.phase === 'awaiting-approval' || stage.pendingPermission !== undefined;
    const visibleChips = stage.scoutedAssets.slice(-4);
    const canvasBadge = formatCanvasBadge(frameSize, frameRate);
    const actionCounter =
      stage.actionCount > 0 || stage.assetCount > 0
        ? [
            `${stage.actionCount} ${stage.actionCount === 1 ? 'action' : 'actions'}`,
            ...(stage.assetCount > 0
              ? [`${stage.assetCount} ${stage.assetCount === 1 ? 'asset' : 'assets'} scouted`]
              : []),
          ].join(' · ')
        : undefined;

    return (
      <div
        className="monitor-agent-stage is-slate"
        style={frameRect}
        data-testid="monitor-agent-stage"
        data-stage-mode="active-slate"
        data-stage-phase={stage.phase}
      >
        <div className="monitor-stage-reticle" aria-hidden="true">
          <span className="monitor-stage-corner is-tl" />
          <span className="monitor-stage-corner is-tr" />
          <span className="monitor-stage-corner is-bl" />
          <span className="monitor-stage-corner is-br" />
          <span className="monitor-stage-center-cross" />
        </div>

        <div className="monitor-stage-hud-top">
          <div className="monitor-stage-hud-group">
            {awaitingApproval ? (
              <button
                type="button"
                className="monitor-stage-pill monitor-stage-pill-btn is-approval"
                dir="ltr"
                data-testid="monitor-stage-approval-pill"
                onClick={handleFocusApproval}
              >
                <span className="monitor-stage-dot is-warning" aria-hidden="true" />
                <span className="monitor-stage-pill-label">AWAITING APPROVAL · Review →</span>
              </button>
            ) : (
              <span
                className="monitor-stage-pill monitor-stage-pill--agent"
                dir="ltr"
                title={stage.agentLabel}
                data-testid="monitor-stage-status-pill"
              >
                <span className="monitor-stage-dot" aria-hidden="true" />
                <span className="monitor-stage-pill-label">{stage.agentLabel.toUpperCase()}</span>
                <span className="monitor-stage-pill-sep" aria-hidden="true">
                  ·
                </span>
                <StageTimecodeClock startedAtMs={stage.startedAtMs} />
              </span>
            )}
          </div>

          <div className="monitor-stage-hud-group is-right">
            <span
              className="monitor-stage-pill is-subtle"
              dir="ltr"
              data-testid="monitor-stage-format"
            >
              {canvasBadge}
            </span>
            <button
              type="button"
              className="monitor-stage-icon-btn"
              data-testid="monitor-stage-blackout-toggle"
              aria-label="Hide Joy Code monitor stage"
              aria-pressed="false"
              title="Pure blackout (hide Joy Code monitor overlay)"
              onClick={toggleShowAgentStage}
            >
              <EyeIcon />
            </button>
          </div>
        </div>

        <div className="monitor-stage-slate-body">
          <p
            className={
              awaitingApproval ? 'monitor-stage-eyebrow is-warning' : 'monitor-stage-eyebrow'
            }
            dir="ltr"
            data-testid="monitor-stage-eyebrow"
          >
            {stage.phaseLabel}
          </p>
          <p className="monitor-stage-headline" dir="auto" data-testid="monitor-stage-headline">
            {stage.headline}
          </p>

          {stage.steps.length >= 2 && (
            <div
              className="monitor-stage-plan-rail"
              role="list"
              aria-label="Production plan steps"
              data-testid="monitor-stage-plan-rail"
            >
              {stage.steps.slice(0, 6).map((step) => {
                const glyph =
                  step.status === 'done'
                    ? '■'
                    : step.status === 'in_progress'
                      ? '▣'
                      : step.status === 'failed'
                        ? '×'
                        : '□';
                const statusClass =
                  step.status === 'done'
                    ? 'is-completed'
                    : step.status === 'in_progress'
                      ? 'is-in-progress'
                      : step.status === 'failed'
                        ? 'is-failed'
                        : 'is-pending';
                return (
                  <span
                    key={step.id}
                    role="listitem"
                    className={`monitor-stage-plan-step ${statusClass}`}
                    data-step-status={step.status}
                  >
                    <span className="monitor-stage-plan-glyph" aria-hidden="true">
                      {glyph}
                    </span>
                    <span className="monitor-stage-plan-label" dir="auto">
                      {step.title}
                    </span>
                  </span>
                );
              })}
            </div>
          )}

          {actionCounter !== undefined && (
            <p className="monitor-stage-counters" dir="ltr" data-testid="monitor-stage-counters">
              {actionCounter}
            </p>
          )}

          {visibleChips.length > 0 && (
            <div
              className="monitor-stage-chips"
              aria-label="Scouted assets"
              data-testid="monitor-stage-asset-chips"
            >
              {visibleChips.map((chip) => (
                <span key={chip.id} className="monitor-stage-chip">
                  <span className="monitor-stage-chip-dept" dir="ltr">
                    {chip.department}
                  </span>
                  <span className="monitor-stage-chip-name" dir="ltr">
                    {chip.label}
                  </span>
                </span>
              ))}
            </div>
          )}
        </div>
      </div>
    );
  }

  // Mode 2: Live Studio Dailies (active-dailies OR Option B retained-dailies)
  const dailies = stage.dailies;
  const defaultFrame = pickDefaultDailyFrame(dailies);
  const pinnedFrame =
    pinnedFrameId !== undefined
      ? dailies.find((item) => item.frameId === pinnedFrameId)
      : undefined;
  const activeFrame = pinnedFrame ?? defaultFrame ?? dailies[dailies.length - 1];
  if (activeFrame === undefined) return null;

  const activeIndex = Math.max(
    0,
    dailies.findIndex((item) => item.frameId === activeFrame.frameId),
  );
  const showFollowLatest =
    pinnedFrame !== undefined &&
    defaultFrame !== undefined &&
    pinnedFrame.frameId !== defaultFrame.frameId;
  const aspectMismatch = hasFrameAspectMismatch(activeFrame, frameSize);
  const isRetained = stage.mode === 'retained-dailies';
  const awaitingApproval =
    !isRetained && (stage.phase === 'awaiting-approval' || stage.pendingPermission !== undefined);

  const selectByIndex = (nextIndex: number) => {
    const clamped = Math.max(0, Math.min(dailies.length - 1, nextIndex));
    const target = dailies[clamped];
    if (target === undefined) return;
    setPinnedFrameId(target.frameId);
    thumbRefs.current.get(target.frameId)?.focus({ preventScroll: true });
  };

  const handleStripKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (dailies.length < 2) return;
    if (event.key === 'ArrowLeft') {
      event.preventDefault();
      selectByIndex(activeIndex - 1);
    } else if (event.key === 'ArrowRight') {
      event.preventDefault();
      selectByIndex(activeIndex + 1);
    } else if (event.key === 'Home') {
      event.preventDefault();
      selectByIndex(0);
    } else if (event.key === 'End') {
      event.preventDefault();
      selectByIndex(dailies.length - 1);
    }
  };

  const dockWhisper = isRetained
    ? `Captured before turn ${stage.outcome} · dismiss or place media to clear`
    : stage.headline;

  return (
    <div
      className="monitor-agent-stage is-dailies"
      style={frameRect}
      data-testid="monitor-agent-stage"
      data-stage-mode={stage.mode}
    >
      <div className="monitor-stage-daily-canvas">
        <img
          className="monitor-stage-daily-img"
          src={activeFrame.previewUrl}
          alt={activeFrame.displayName}
          decoding="async"
          draggable={false}
          data-testid="monitor-stage-daily-image"
          data-frame-id={activeFrame.frameId}
          data-frame-revision={activeFrame.revision}
        />
      </div>

      <div className="monitor-stage-hud-top">
        <div className="monitor-stage-hud-group">
          {awaitingApproval ? (
            <button
              type="button"
              className="monitor-stage-pill monitor-stage-pill-btn is-approval"
              dir="ltr"
              data-testid="monitor-stage-approval-pill"
              onClick={handleFocusApproval}
            >
              <span className="monitor-stage-dot is-warning" aria-hidden="true" />
              <span>AWAITING APPROVAL · Review →</span>
            </button>
          ) : isRetained ? (
            <span className="monitor-stage-pill" dir="ltr" data-testid="monitor-stage-status-pill">
              <span aria-hidden="true">◇</span>
              <span className="monitor-stage-pill-label">
                CAPTURED DAILIES · {dailies.length} {dailies.length === 1 ? 'FRAME' : 'FRAMES'}
              </span>
            </span>
          ) : (
            <span
              className="monitor-stage-pill monitor-stage-pill--agent"
              dir="ltr"
              title={`Live from ${stage.agentLabel}`}
              data-testid="monitor-stage-status-pill"
            >
              <span className="monitor-stage-dot is-live" aria-hidden="true" />
              <span className="monitor-stage-pill-label">
                <span className="monitor-stage-pill-prefix">LIVE FROM </span>
                {stage.agentLabel.toUpperCase()}
              </span>
              <span className="monitor-stage-pill-sep" aria-hidden="true">
                ·
              </span>
              <StageTimecodeClock startedAtMs={stage.startedAtMs} />
            </span>
          )}

          <span
            className="monitor-stage-pill is-subtle"
            dir="ltr"
            data-testid="monitor-stage-frame-tag"
          >
            <span className="monitor-stage-pill-name">
              {formatSourceTag(activeFrame, activeIndex, dailies.length)}
            </span>
          </span>

          {activeFrame.revision > 1 && (
            <span
              className="monitor-stage-pill is-revision"
              dir="ltr"
              data-testid="monitor-stage-revision-badge"
            >
              v{activeFrame.revision} UPDATED
            </span>
          )}
        </div>

        <div className="monitor-stage-hud-group is-right">
          {activeFrame.width !== undefined && activeFrame.height !== undefined && (
            <span
              className={
                aspectMismatch ? 'monitor-stage-pill is-warning' : 'monitor-stage-pill is-subtle'
              }
              dir="ltr"
              data-testid="monitor-stage-dimensions"
              data-aspect-mismatch={aspectMismatch ? 'true' : 'false'}
              title={aspectMismatch ? 'Frame aspect ratio differs from project canvas' : undefined}
            >
              <span>
                {activeFrame.width}×{activeFrame.height}
              </span>
              {aspectMismatch && <WarningIcon />}
            </span>
          )}

          {isRetained && (
            <button
              type="button"
              className="monitor-stage-pill monitor-stage-pill-btn is-dismiss"
              dir="ltr"
              data-testid="monitor-stage-dismiss-btn"
              onClick={handleDismissRetained}
            >
              × Dismiss
            </button>
          )}

          <button
            type="button"
            className="monitor-stage-icon-btn"
            data-testid="monitor-stage-blackout-toggle"
            aria-label="Hide Joy Code monitor stage"
            aria-pressed="false"
            title="Pure blackout (hide Joy Code monitor overlay)"
            onClick={toggleShowAgentStage}
          >
            <EyeIcon />
          </button>
        </div>
      </div>

      <div className="monitor-stage-dock" data-testid="monitor-stage-dock">
        {dailies.length >= 2 && (
          <div className="monitor-stage-filmstrip-row">
            <div
              className="monitor-stage-filmstrip"
              role="listbox"
              aria-label="Captured proof frames"
              dir="ltr"
              data-testid="monitor-stage-filmstrip"
              onKeyDown={handleStripKeyDown}
            >
              {dailies.map((frame, index) => {
                const isActive = frame.frameId === activeFrame.frameId;
                const thumbAspect =
                  frame.width !== undefined &&
                  frame.height !== undefined &&
                  frame.width > 0 &&
                  frame.height > 0
                    ? `${frame.width} / ${frame.height}`
                    : `${frameSize.width} / ${frameSize.height}`;
                return (
                  <button
                    key={frame.frameId}
                    ref={(node) => {
                      thumbRefs.current.set(frame.frameId, node);
                    }}
                    type="button"
                    role="option"
                    aria-selected={isActive}
                    tabIndex={isActive ? 0 : -1}
                    className={isActive ? 'monitor-stage-thumb is-active' : 'monitor-stage-thumb'}
                    style={{ aspectRatio: thumbAspect }}
                    data-testid={`monitor-stage-thumb-${index}`}
                    data-frame-id={frame.frameId}
                    title={frame.displayName}
                    onClick={() => setPinnedFrameId(frame.frameId)}
                  >
                    <img
                      className="monitor-stage-thumb-img"
                      src={frame.previewUrl}
                      alt={frame.displayName}
                      decoding="async"
                      draggable={false}
                    />
                    {frame.revision > 1 && (
                      <span className="monitor-stage-thumb-rev" dir="ltr">
                        v{frame.revision}
                      </span>
                    )}
                  </button>
                );
              })}
            </div>

            {showFollowLatest && (
              <button
                type="button"
                className="monitor-stage-follow-btn"
                dir="ltr"
                data-testid="monitor-stage-follow-latest"
                onClick={() => setPinnedFrameId(undefined)}
              >
                Follow latest
              </button>
            )}
          </div>
        )}

        <div className="monitor-stage-dock-meta">
          <span
            className="monitor-stage-dock-whisper"
            dir="auto"
            data-testid="monitor-stage-dock-whisper"
          >
            {dockWhisper}
          </span>
          <span className="monitor-stage-dock-note" dir="ltr">
            Preview only · 0 clips
          </span>
        </div>
      </div>
    </div>
  );
}

/**
 * Whisper-quiet 32px hairline status strip mounted on an empty root timeline while
 * Joy Code is actively running for the current dual-key project. Strictly
 * `pointer-events: none` so media drag-and-drop onto V1/A1 stays unobstructed.
 */
export function TimelineAgentWhisper({
  timelineProjectId,
  catalogProjectId,
}: TimelineAgentWhisperProps) {
  const acpSnapshot = useSyncExternalStore(
    acpLiveTurnStore.subscribe,
    acpLiveTurnStore.getSnapshot,
    acpLiveTurnStore.getSnapshot,
  );
  const presenceState = useAgentPresenceSnapshot();

  const stage = useMemo(
    () =>
      selectProjectMonitorStage({
        acpSnapshot,
        presenceState,
        timelineProjectId,
        catalogProjectId,
      }),
    [acpSnapshot, presenceState, timelineProjectId, catalogProjectId],
  );

  if (stage.mode !== 'active-slate' && stage.mode !== 'active-dailies') {
    return null;
  }

  const metric =
    stage.dailies.length > 0
      ? `${stage.dailies.length} ${stage.dailies.length === 1 ? 'daily' : 'dailies'} captured`
      : stage.actionCount > 0
        ? `${stage.actionCount} ${stage.actionCount === 1 ? 'action' : 'actions'}`
        : 'preparing';

  return (
    <div
      className="timeline-agent-whisper"
      role="status"
      aria-live="polite"
      data-testid="timeline-agent-whisper"
    >
      <div className="timeline-agent-whisper-viewport" dir="ltr">
        <div
          className="timeline-agent-whisper-marquee"
          data-testid="timeline-agent-whisper-marquee"
        >
          <span className="timeline-agent-whisper-glyph" aria-hidden="true">
            ◇
          </span>
          <span className="timeline-agent-whisper-text" dir="auto">
            {`${stage.agentLabel} active · ${stage.phaseLabel.toLowerCase()} (${metric}) — tracks populate automatically when edits commit`}
          </span>
        </div>
      </div>
    </div>
  );
}

export default MonitorAgentStage;
