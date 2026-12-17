/**
 * Scoped interactive Pause SVG island + shared floating JoyComposer host (`CI-3-01..05`).
 *
 * - Decoration & flight trail remain `pointer-events: none`; ONLY the compact action
 *   island and open floating composer accept pointer events.
 * - Interactive controls are NEVER placed inside an `aria-hidden` ancestor.
 * - Floating composer opens ONLY after authoritative host `status === 'paused'`.
 * - Reuses the exact shared `<JoyComposer variant="floating" />` + `JoyComposerDraftStore`
 *   (zero second composer or attachment implementation).
 * - Opaque `#000000` interior, restrained warm-yellow exterior glow + dark drop shadow,
 *   monochrome `currentColor` SVG-only actions with `aria-label` + `title`.
 */

import { useEffect, useRef, useState } from 'react';
import type { JoyCodePauseLifecycleState } from '@joy-media/joy-agent-engine';
import type { AgentReasoningEffort } from '@joy-media/provider-sdk';
import { JoyComposer } from './JoyComposer.js';
import type { JoyComposerDraftStore } from './composer-draft-store.js';
import {
  computeFloatingComposerPlacement,
  type AnchorBox,
  type FloatingComposerRegion,
  type ViewportBounds,
} from './floating-composer-placement.js';
import './JoyContextualPauseIsland.css';

export interface JoyContextualPauseIslandProps {
  /** Authoritative host pause lifecycle state (NEVER a cosmetic renderer boolean). */
  readonly pauseStatus: JoyCodePauseLifecycleState;
  /** Optional click-context tooltip text (e.g. "Clip intro · 00:00:02:00"). */
  readonly contextSummary?: string | undefined;
  /** Sanitized immutable click-context snapshot JSON for CI-2-01 audit readback. */
  readonly pauseContextJson?: string | undefined;
  /** Actionable recovery message on rejected resume or `resuming_unknown`. */
  readonly recoveryNotice?: string | undefined;
  /** True when resuming from pending approval so Resume announces return to approval. */
  readonly hasPendingApproval?: boolean | undefined;
  /** Controlled dismissed state shared across badge-island and stationary-turn hosts (`CI-3-03`). */
  readonly dismissed?: boolean | undefined;
  readonly onDismissChange?: ((dismissed: boolean) => void) | undefined;
  /** Visual presentation: badge-adjacent floating island vs stationary live-turn control. */
  readonly presentation?: 'badge-island' | 'stationary-turn' | undefined;
  /** Whether this host renders the floating steering composer on pause. Defaults to true for badge-island and false for stationary-turn so no duplicate composer appears inside the chat log. */
  readonly renderFloatingComposer?: boolean | undefined;
  /** Badge anchor geometry in its own document coordinate space. */
  readonly badgeBox?: AnchorBox | null | undefined;
  readonly parentFallbackBox?: AnchorBox | null | undefined;
  readonly liveTurnFallbackBox?: AnchorBox | null | undefined;
  readonly viewport?: ViewportBounds | undefined;
  /** Shared draft store & scope key shared with docked Joy Code (`CI-3-03`). */
  readonly draftStore: JoyComposerDraftStore;
  readonly draftScopeKey: string;
  readonly providerId?: string | null | undefined;
  readonly modelLabel?: string | null | undefined;
  readonly reasoningEffort?: AgentReasoningEffort | undefined;
  readonly onRequestPause: () => void;
  readonly onResume: (steeringDraft: string) => void;
  readonly onReconcileUnknown?: (() => void) | undefined;
  readonly onOpenModelPicker?: (() => void) | undefined;
  readonly onOpenAttach?: (() => void) | undefined;
}

function PauseGlyph() {
  return (
    <svg
      aria-hidden="true"
      width="12"
      height="12"
      viewBox="0 0 16 16"
      fill="currentColor"
    >
      <rect x="4" y="3" width="2.75" height="10" rx="0.9" />
      <rect x="9.25" y="3" width="2.75" height="10" rx="0.9" />
    </svg>
  );
}

function PendingGlyph() {
  return (
    <svg
      aria-hidden="true"
      width="12"
      height="12"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.6"
      strokeLinecap="round"
    >
      <circle cx="8" cy="8" r="5" strokeOpacity="0.28" />
      <path d="M8 3a5 5 0 0 1 5 5" />
    </svg>
  );
}

function ResumeGlyph() {
  return (
    <svg
      aria-hidden="true"
      width="12"
      height="12"
      viewBox="0 0 16 16"
      fill="currentColor"
    >
      <path d="M5 3.25v9.5l8-4.75-8-4.75Z" />
    </svg>
  );
}

function SendAndResumeGlyph() {
  return (
    <svg
      aria-hidden="true"
      width="12"
      height="12"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.7"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d="M8 12.5V3.5" />
      <path d="M4.25 7.25 8 3.5l3.75 3.75" />
    </svg>
  );
}

function ContextInfoGlyph() {
  return (
    <svg
      aria-hidden="true"
      width="14"
      height="14"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <circle cx="8" cy="8" r="5.5" />
      <path d="M8 7.5v3" />
      <circle cx="8" cy="5.25" r="0.6" fill="currentColor" stroke="none" />
    </svg>
  );
}

export function JoyContextualPauseIsland({
  pauseStatus,
  contextSummary,
  pauseContextJson,
  recoveryNotice,
  hasPendingApproval = false,
  dismissed: controlledDismissed,
  onDismissChange,
  presentation = 'badge-island',
  renderFloatingComposer,
  badgeBox,
  parentFallbackBox,
  liveTurnFallbackBox,
  viewport,
  draftStore,
  draftScopeKey,
  providerId,
  modelLabel,
  reasoningEffort,
  onRequestPause,
  onResume,
  onReconcileUnknown,
  onOpenModelPicker,
  onOpenAttach,
}: JoyContextualPauseIslandProps) {
  const [draft, setDraft] = useState<string>(() => draftStore.getDraft(draftScopeKey).text);
  const [uncontrolledDismissed, setUncontrolledDismissed] = useState(false);
  const dismissed = controlledDismissed ?? uncontrolledDismissed;
  const setDismissed = (next: boolean) => {
    setUncontrolledDismissed(next);
    onDismissChange?.(next);
  };
  const [isTyping, setIsTyping] = useState(false);
  const [frozenRegion, setFrozenRegion] = useState<FloatingComposerRegion | undefined>(undefined);

  const triggerBtnRef = useRef<HTMLButtonElement | null>(null);
  const floatingTextareaRef = useRef<HTMLTextAreaElement | null>(null);
  const prevStatusRef = useRef<JoyCodePauseLifecycleState>(pauseStatus);

  // Sync draft cleanly when project/session scope changes (never leak across projects).
  useEffect(() => {
    setDraft(draftStore.getDraft(draftScopeKey).text);
    setUncontrolledDismissed(false);
  }, [draftStore, draftScopeKey]);

  // Keep draft synchronized with shared draftStore when reopening after Escape dismissal.
  useEffect(() => {
    if (!dismissed) {
      const stored = draftStore.getDraft(draftScopeKey).text;
      if (stored !== draft) {
        setDraft(stored);
      }
    }
  }, [dismissed, draft, draftScopeKey, draftStore]);

  const allowFloatingComposer = renderFloatingComposer ?? true;

  // Open composer & move focus ONLY when authoritative host transitions into `paused`.
  useEffect(() => {
    const prev = prevStatusRef.current;
    prevStatusRef.current = pauseStatus;
    if (allowFloatingComposer && pauseStatus === 'paused' && prev !== 'paused') {
      setUncontrolledDismissed(false);
      onDismissChange?.(false);
      queueMicrotask(() => {
        floatingTextareaRef.current?.focus({ preventScroll: true });
      });
    }
  }, [allowFloatingComposer, onDismissChange, pauseStatus]);

  const showFloatingShell =
    allowFloatingComposer &&
    (pauseStatus === 'paused' || pauseStatus === 'resuming' || pauseStatus === 'resuming_unknown') &&
    !dismissed;

  // Escape always dismisses an open floating composer cleanly without resuming, cancelling, or losing draft text (`CI-3-03`).
  useEffect(() => {
    if (!showFloatingShell || typeof document === 'undefined') return undefined;
    const onDocKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      setUncontrolledDismissed(true);
      onDismissChange?.(true);
      setIsTyping(false);
      queueMicrotask(() => {
        triggerBtnRef.current?.focus({ preventScroll: true });
      });
    };
    document.addEventListener('keydown', onDocKeyDown);
    return () => document.removeEventListener('keydown', onDocKeyDown);
  }, [onDismissChange, showFloatingShell]);

  const effectiveViewport: ViewportBounds = viewport ?? {
    width: typeof window !== 'undefined' ? window.innerWidth : 1280,
    height: typeof window !== 'undefined' ? window.innerHeight : 800,
  };

  const placement = computeFloatingComposerPlacement({
    badge: badgeBox,
    parentFallback: parentFallbackBox,
    liveTurnFallback: liveTurnFallbackBox,
    viewport: effectiveViewport,
    isTyping,
    frozenRegion,
  });

  useEffect(() => {
    if (showFloatingShell && placement.visible && !isTyping) {
      setFrozenRegion(placement.region);
    }
  }, [showFloatingShell, placement.visible, placement.region, isTyping]);

  const isRunning = pauseStatus === 'running';
  const isPausePending = pauseStatus === 'pauseRequested';
  const isPaused = pauseStatus === 'paused';
  const isResuming = pauseStatus === 'resuming';
  const isResumingUnknown = pauseStatus === 'resuming_unknown';
  const hasSteeringText = draft.trim().length > 0;

  if (
    !isRunning &&
    !isPausePending &&
    !isPaused &&
    !isResuming &&
    !isResumingUnknown
  ) {
    return null;
  }

  const primaryActionLabel = isRunning
    ? presentation === 'stationary-turn'
      ? 'Pause current Joy Code turn'
      : 'Pause Joy Code'
    : isPausePending
      ? 'Pausing Joy Code…'
      : isResuming
        ? 'Resuming Joy Code…'
        : isResumingUnknown
          ? 'Reconcile Joy Code resume status'
          : dismissed
            ? 'Open paused Joy Code composer'
            : hasSteeringText
              ? 'Send steering instruction and resume Joy Code'
              : hasPendingApproval
                ? 'Resume Joy Code to pending approval'
                : presentation === 'stationary-turn'
                  ? 'Resume current Joy Code turn'
                  : 'Resume Joy Code';

  const handlePrimaryTriggerClick = () => {
    if (isRunning) {
      onRequestPause();
      return;
    }
    if (isPaused && dismissed) {
      setDismissed(false);
      queueMicrotask(() => {
        floatingTextareaRef.current?.focus({ preventScroll: true });
      });
      return;
    }
    if (isPaused && !dismissed) {
      onResume(draft);
      return;
    }
    if (isResumingUnknown && onReconcileUnknown !== undefined) {
      onReconcileUnknown();
    }
  };

  const handleDismissComposer = () => {
    // Closing/dismissing composer NEVER resumes, cancels, or discards draft text (`CI-3-03`).
    setDismissed(true);
    setIsTyping(false);
    queueMicrotask(() => {
      triggerBtnRef.current?.focus({ preventScroll: true });
    });
  };

  const handleDraftChange = (nextValue: string) => {
    setDraft(nextValue);
    draftStore.setText(draftScopeKey, nextValue);
  };

  const handleSubmitResume = (text: string) => {
    if (isResuming || isResumingUnknown) return;
    setIsTyping(false);
    onResume(text);
  };

  return (
    <div
      className={`joy-pause-island-root joy-pause-island-root--${presentation}`}
      data-testid="joy-contextual-pause-island"
      data-pause-status={pauseStatus}
      data-composer-dismissed={dismissed ? 'true' : 'false'}
      data-pause-context-json={pauseContextJson}
    >
      <div
        className="joy-pause-action-island"
        role="group"
        aria-label="Joy Code contextual pause controls"
      >
        <button
          ref={triggerBtnRef}
          type="button"
          className="joy-pause-icon-btn"
          data-testid={isPaused && dismissed ? 'joy-reopen-paused-composer' : 'joy-pause-trigger'}
          data-joy-pause-control="true"
          data-pause-action={
            isRunning
              ? 'pause'
              : isPausePending
                ? 'pending'
                : isPaused && dismissed
                  ? 'reopen'
                  : hasSteeringText
                    ? 'send-and-resume'
                    : 'resume'
          }
          aria-label={primaryActionLabel}
          title={primaryActionLabel}
          aria-busy={isPausePending || isResuming}
          disabled={isPausePending || isResuming}
          onClick={handlePrimaryTriggerClick}
        >
          {isRunning ? (
            <PauseGlyph />
          ) : isPausePending || isResuming ? (
            <PendingGlyph />
          ) : isPaused && !dismissed && hasSteeringText ? (
            <SendAndResumeGlyph />
          ) : (
            <ResumeGlyph />
          )}
        </button>

        {contextSummary !== undefined && contextSummary.trim().length > 0 && (
          <span
            className="joy-pause-context-indicator"
            role="img"
            aria-label={`Captured pause context: ${contextSummary}`}
            title={contextSummary}
          >
            <ContextInfoGlyph />
          </span>
        )}
      </div>

      {showFloatingShell && (presentation === 'stationary-turn' || placement.visible) && (
        <div
          className="joy-floating-composer-host"
          data-testid="joy-floating-composer-host"
          data-placement-region={placement.region}
          data-placement-dir={placement.arrangementDir}
          data-placement-vertical={placement.vertical}
          data-anchor-source={placement.anchorSource}
          data-pause-context-json={pauseContextJson}
          style={
            presentation === 'badge-island'
              ? {
                  position: 'fixed',
                  left: `${placement.left}px`,
                  top: `${placement.top}px`,
                  width: `${placement.width}px`,
                }
              : undefined
          }
        >
          {(recoveryNotice !== undefined || isResumingUnknown) && (
            <div
              className="joy-floating-recovery-bar"
              role="alert"
              data-testid="joy-floating-recovery-bar"
            >
              <span>
                {recoveryNotice ??
                  'Resume acknowledgement is pending; reconciling the original request.'}
              </span>
              {isResumingUnknown && onReconcileUnknown !== undefined && (
                <button
                  type="button"
                  className="joy-floating-recovery-btn"
                  onClick={onReconcileUnknown}
                >
                  Reconcile
                </button>
              )}
            </div>
          )}

          <div
            className="joy-floating-composer-inner"
            data-arrangement={placement.arrangementDir}
          >
            <JoyComposer
              variant="floating"
              value={draft}
              onChange={handleDraftChange}
              onSubmit={handleSubmitResume}
              isRunning={isResuming}
              disabled={isResuming || isResumingUnknown}
              sendDisabled={isResuming || isResumingUnknown}
              submitButtonTestId="joy-floating-send-resume"
              placeholder="Steer Joy Code or resume…"
              textareaAriaLabel="Steer paused Joy Code run"
              sendAriaLabel={
                hasSteeringText
                  ? 'Send steering instruction and resume Joy Code'
                  : hasPendingApproval
                    ? 'Resume Joy Code to pending approval'
                    : 'Resume Joy Code'
              }
              sendTitle={
                hasSteeringText
                  ? 'Send and resume'
                  : hasPendingApproval
                    ? 'Resume to approval'
                    : 'Resume'
              }
              textDirection="auto"
              draftStore={draftStore}
              draftScopeKey={draftScopeKey}
              providerId={providerId}
              modelLabel={modelLabel}
              reasoningEffort={reasoningEffort}
              onOpenModelPicker={onOpenModelPicker}
              onOpenAttach={onOpenAttach}
              textareaRef={floatingTextareaRef}
              onTextareaFocus={() => setIsTyping(true)}
              onTextareaBlur={() => setIsTyping(false)}
              onBeforeKeyDown={(event) => {
                if (event.key === 'Escape') {
                  event.preventDefault();
                  event.stopPropagation();
                  handleDismissComposer();
                  return true;
                }
                if (event.key === 'Enter' && !event.shiftKey && !hasSteeringText) {
                  // Empty Enter resumes directly without inserting an empty user message (`CI-2-03`).
                  event.preventDefault();
                  handleSubmitResume('');
                  return true;
                }
                return false;
              }}
            />
          </div>
        </div>
      )}
    </div>
  );
}
