/**
 * 6D-04: Inline live public parts renderer with clean collapsible conversation rhythm.
 *
 * - Right-aligned user bubbles and left-aligned assistant prose with `dir="auto"`.
 * - Zero sticky footer status and zero repeated "You" / "Joy Code" speaker headers.
 * - Live in-progress work renders inline as the last left-aligned message item.
 * - Shows sanctioned public summaries only (`Working` + elapsed time is valid when
 *   only time is known; empty or fabricated reasoning is omitted).
 * - Groups completed tools, redacts args/results, preserves explicit user expand/collapse
 *   state across updates, displays actionable errors, and auto-scrolls only while near bottom.
 */

import { memo, useEffect, useRef, useState, type ReactNode } from 'react';
import joyCodeStateGifUrl from '../brand-assets/joycode-state.gif';
import joyCodeStateStaticUrl from '../brand-assets/joycode-state-static.png';
import { JoyCodeMarkdown } from '../joy-code-inline-marks.js';
import {
  formatToolStep,
  type FormattedToolStep,
  type ToolStepKind,
} from './tool-step-formatter.js';
import './public-parts-view.css';

function prefersReducedMotionNow(): boolean {
  try {
    return (
      typeof window !== 'undefined' &&
      typeof window.matchMedia === 'function' &&
      window.matchMedia('(prefers-reduced-motion: reduce)').matches
    );
  } catch {
    return false;
  }
}

function JoyThinkingSpinner() {
  return (
    <img
      className="joy-public-live-gif"
      src={prefersReducedMotionNow() ? joyCodeStateStaticUrl : joyCodeStateGifUrl}
      alt=""
      aria-hidden="true"
      draggable={false}
    />
  );
}

export interface PublicToolPartItem {
  readonly id: string;
  readonly label: string;
  readonly status: 'running' | 'completed' | 'failed';
  readonly argsSummary?: string;
  readonly resultSummary?: string;
  readonly errorDetail?: string;
}

export interface PublicReasoningSummaryPart {
  readonly id: string;
  readonly summary: string;
  readonly elapsedSeconds?: number;
}

export interface PublicTaskStepItem {
  readonly id: string;
  readonly title: string;
  readonly status: 'done' | 'in_progress' | 'pending' | 'failed';
}

export type PublicTurnTimelineSegment =
  | {
      readonly kind: 'prose';
      readonly id: string;
      readonly text: string;
    }
  | {
      readonly kind: 'tool';
      readonly id: string;
      readonly tool: PublicToolPartItem;
    };

export interface PublicExportReceiptItem {
  readonly exportId: string;
  readonly fileName: string;
  readonly bytes: number;
  readonly durationSec: number;
  readonly width: number;
  readonly height: number;
  readonly fps: number;
  readonly createdAtMs?: number | undefined;
}

export type PublicConversationTurn =
  | {
      readonly id: string;
      readonly role: 'user';
      readonly text: string;
    }
  | {
      readonly id: string;
      readonly role: 'assistant';
      readonly text?: string;
      readonly reasoning?: PublicReasoningSummaryPart;
      readonly steps?: readonly PublicTaskStepItem[];
      readonly completedTools?: readonly PublicToolPartItem[];
      readonly activeTool?: PublicToolPartItem;
      readonly timeline?: readonly PublicTurnTimelineSegment[];
      readonly exports?: readonly PublicExportReceiptItem[];
      readonly workingElapsedSeconds?: number;
      readonly workingStartedAtMs?: number;
      readonly isLive?: boolean;
      readonly errorMessage?: string;
      readonly canUndo?: boolean;
      readonly onUndo?: () => void;
      readonly createdAt?: string | undefined;
      readonly onBranch?: (() => void) | undefined;
      readonly branchDisabled?: boolean | undefined;
    };

export interface PublicPartsConversationViewProps {
  readonly turns: readonly PublicConversationTurn[];
  readonly nearBottomThresholdPx?: number;
}

const REDACT_PATTERNS: readonly [RegExp, string][] = [
  [/Bearer\s+[A-Za-z0-9._-]{6,}/giu, 'Bearer [redacted]'],
  [/sk-[A-Za-z0-9]{12,}/gu, '[redacted-key]'],
  [/([A-Za-z]:\\[^\s"',;)]+)/gu, '[local-path]'],
  [/(\/(?:Users|home|var|private|Volumes)\/[^\s"',;)]+)/gu, '[local-path]'],
  [/local-revision:v\d+:[^\s"',;)]+/giu, '[revision]'],
];

/** Redact secrets, local filesystem paths, and raw revision strings from public tool details. */
export function redactPublicToolDetail(raw: string | undefined): string | undefined {
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  if (trimmed.length === 0) return undefined;
  let result = trimmed;
  for (const [pattern, replacement] of REDACT_PATTERNS) {
    result = result.replace(pattern, replacement);
  }
  return result.length > 240 ? `${result.slice(0, 237)}…` : result;
}

const MAX_REDACT_PAYLOAD_CACHE = 512;
const redactFullToolPayloadCache = new Map<string, string | undefined>();

function redactFullToolPayload(raw: string | undefined): string | undefined {
  if (raw === undefined) return undefined;
  if (redactFullToolPayloadCache.has(raw)) {
    return redactFullToolPayloadCache.get(raw);
  }
  const trimmed = raw.trim();
  let formatted: string | undefined;
  if (trimmed.length > 0) {
    let result = trimmed;
    for (const [pattern, replacement] of REDACT_PATTERNS) {
      result = result.replace(pattern, replacement);
    }
    try {
      const parsed: unknown = JSON.parse(result);
      const pretty = JSON.stringify(parsed, null, 2);
      formatted = pretty.length > 1400 ? `${pretty.slice(0, 1397)}…` : pretty;
    } catch {
      formatted = result.length > 1400 ? `${result.slice(0, 1397)}…` : result;
    }
  }
  if (redactFullToolPayloadCache.size >= MAX_REDACT_PAYLOAD_CACHE) {
    const oldest = redactFullToolPayloadCache.keys().next().value as string | undefined;
    if (oldest !== undefined) redactFullToolPayloadCache.delete(oldest);
  }
  redactFullToolPayloadCache.set(raw, formatted);
  return formatted;
}

function formatPublicToolRow(tool: PublicToolPartItem): FormattedToolStep {
  return formatToolStep({
    label: tool.label,
    status: tool.status,
    argsSummary: tool.argsSummary,
    resultSummary: tool.resultSummary,
    errorDetail: tool.errorDetail,
  });
}

function PublicToolIcon({ kind }: { readonly kind: ToolStepKind }) {
  if (kind === 'search') {
    return (
      <svg className="joy-public-tool-icon" viewBox="0 0 16 16" fill="none" aria-hidden="true">
        <circle cx="7" cy="7" r="4.5" stroke="currentColor" strokeWidth="1.4" />
        <path
          d="M10.5 10.5L13.8 13.8"
          stroke="currentColor"
          strokeWidth="1.4"
          strokeLinecap="round"
        />
      </svg>
    );
  }
  if (kind === 'read') {
    return (
      <svg className="joy-public-tool-icon" viewBox="0 0 16 16" fill="none" aria-hidden="true">
        <rect
          x="3"
          y="2.25"
          width="10"
          height="11.5"
          rx="1.75"
          stroke="currentColor"
          strokeWidth="1.35"
        />
        <path
          d="M5.5 6H10.5M5.5 8.75H10.5M5.5 11.25H8.5"
          stroke="currentColor"
          strokeWidth="1.25"
          strokeLinecap="round"
        />
      </svg>
    );
  }
  if (kind === 'write') {
    return (
      <svg className="joy-public-tool-icon" viewBox="0 0 16 16" fill="none" aria-hidden="true">
        <path
          d="M3 11.5L10.7 3.8a1.4 1.4 0 0 1 2 2L5 13.5H3v-2Z"
          stroke="currentColor"
          strokeWidth="1.3"
          strokeLinejoin="round"
        />
      </svg>
    );
  }
  if (kind === 'task') {
    return (
      <svg className="joy-public-tool-icon" viewBox="0 0 16 16" fill="none" aria-hidden="true">
        <rect
          x="2.5"
          y="2.5"
          width="11"
          height="11"
          rx="2"
          stroke="currentColor"
          strokeWidth="1.3"
        />
        <path
          d="M5.3 8.1L7.1 9.9L10.7 6.2"
          stroke="currentColor"
          strokeWidth="1.35"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      </svg>
    );
  }
  if (kind === 'timeline') {
    return (
      <svg className="joy-public-tool-icon" viewBox="0 0 16 16" fill="none" aria-hidden="true">
        <rect x="2" y="4" width="12" height="3" rx="1" stroke="currentColor" strokeWidth="1.25" />
        <rect x="4" y="9" width="10" height="3" rx="1" stroke="currentColor" strokeWidth="1.25" />
      </svg>
    );
  }
  if (kind === 'render' || kind === 'web') {
    return (
      <svg className="joy-public-tool-icon" viewBox="0 0 16 16" fill="none" aria-hidden="true">
        <circle cx="8" cy="8" r="5.5" stroke="currentColor" strokeWidth="1.3" />
        <path d="M2.5 8h11M8 2.5c1.8 1.6 1.8 9.4 0 11" stroke="currentColor" strokeWidth="1.2" />
      </svg>
    );
  }
  if (kind === 'wait') {
    return (
      <svg className="joy-public-tool-icon" viewBox="0 0 16 16" fill="none" aria-hidden="true">
        <circle cx="8" cy="8" r="5.5" stroke="currentColor" strokeWidth="1.3" />
        <path
          d="M8 4.8V8.2L10.4 9.7"
          stroke="currentColor"
          strokeWidth="1.3"
          strokeLinecap="round"
        />
      </svg>
    );
  }
  if (kind === 'error') {
    return (
      <svg
        className="joy-public-tool-icon is-error"
        viewBox="0 0 16 16"
        fill="none"
        aria-hidden="true"
      >
        <circle cx="8" cy="8" r="5.75" stroke="currentColor" strokeWidth="1.35" />
        <path
          d="M8 5.1V8.4M8 10.9H8.01"
          stroke="currentColor"
          strokeWidth="1.4"
          strokeLinecap="round"
        />
      </svg>
    );
  }
  return (
    <svg className="joy-public-tool-icon" viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <path
        d="M3.5 5L6.75 8L3.5 11"
        stroke="currentColor"
        strokeWidth="1.4"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <path d="M8 11H12.5" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
    </svg>
  );
}

function PublicStepStatusIcon({ status }: { readonly status: PublicTaskStepItem['status'] }) {
  if (status === 'done') {
    return (
      <svg
        className="joy-public-step-icon is-done"
        viewBox="0 0 16 16"
        fill="none"
        aria-hidden="true"
      >
        <circle cx="8" cy="8" r="6" stroke="currentColor" strokeWidth="1.25" />
        <path
          d="M5.4 8.2L7.1 9.9L10.7 6.3"
          stroke="currentColor"
          strokeWidth="1.35"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      </svg>
    );
  }
  if (status === 'in_progress') {
    return (
      <svg
        className="joy-public-step-icon is-active"
        viewBox="0 0 16 16"
        fill="currentColor"
        aria-hidden="true"
      >
        <circle cx="5.5" cy="5.5" r="1.5" />
        <circle cx="10.5" cy="5.5" r="1.5" opacity="0.72" />
        <circle cx="5.5" cy="10.5" r="1.5" opacity="0.55" />
        <circle cx="10.5" cy="10.5" r="1.5" opacity="0.88" />
      </svg>
    );
  }
  if (status === 'failed') {
    return (
      <svg
        className="joy-public-step-icon is-failed"
        viewBox="0 0 16 16"
        fill="none"
        aria-hidden="true"
      >
        <circle cx="8" cy="8" r="6" stroke="currentColor" strokeWidth="1.25" />
        <path
          d="M5.8 5.8L10.2 10.2M10.2 5.8L5.8 10.2"
          stroke="currentColor"
          strokeWidth="1.35"
          strokeLinecap="round"
        />
      </svg>
    );
  }
  return (
    <svg
      className="joy-public-step-icon is-pending"
      viewBox="0 0 16 16"
      fill="none"
      aria-hidden="true"
    >
      <circle cx="8" cy="8" r="6" stroke="currentColor" strokeWidth="1.25" />
    </svg>
  );
}

function buildLiveTaskSteps(
  explicitSteps: readonly PublicTaskStepItem[] | undefined,
  completedTools: readonly PublicToolPartItem[],
  activeTool: PublicToolPartItem | undefined,
  isLive: boolean | undefined,
): readonly PublicTaskStepItem[] {
  if (explicitSteps !== undefined && explicitSteps.length >= 2) {
    return explicitSteps;
  }
  // Synthesize a live multi-step checklist card when Joy Code is actively working
  // through a multi-action run (2+ steps in progress/completed).
  if (isLive === true && completedTools.length + (activeTool !== undefined ? 1 : 0) >= 2) {
    const synthesized: PublicTaskStepItem[] = completedTools.slice(-6).map((tool) => {
      const row = formatPublicToolRow(tool);
      return {
        id: tool.id,
        title: row.fullTitle,
        status: tool.status === 'failed' ? 'failed' : 'done',
      };
    });
    if (activeTool !== undefined) {
      const row = formatPublicToolRow(activeTool);
      synthesized.push({
        id: activeTool.id,
        title: row.fullTitle,
        status: 'in_progress',
      });
    }
    return synthesized;
  }
  return [];
}

function PublicChevronIcon({ open }: { readonly open: boolean }) {
  return (
    <svg
      className={`joy-public-chevron-svg${open ? ' is-open' : ''}`}
      viewBox="0 0 12 12"
      fill="none"
      aria-hidden="true"
    >
      <path
        d="M3 4.5L6 7.5L9 4.5"
        stroke="currentColor"
        strokeWidth="1.35"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

/** Auto-scroll only when the user is already near the bottom of the transcript. */
export function shouldAutoScrollConversation(metrics: {
  readonly scrollTop: number;
  readonly scrollHeight: number;
  readonly clientHeight: number;
  readonly thresholdPx?: number;
}): boolean {
  const threshold = metrics.thresholdPx ?? 48;
  const distanceFromBottom = metrics.scrollHeight - (metrics.scrollTop + metrics.clientHeight);
  return distanceFromBottom <= threshold;
}

function formatElapsed(seconds: number | undefined): string | undefined {
  if (seconds === undefined || !Number.isFinite(seconds) || seconds < 0) return undefined;
  const whole = Math.floor(seconds);
  const mins = Math.floor(whole / 60);
  const secs = whole % 60;
  return `${mins}:${secs.toString().padStart(2, '0')}`;
}

/**
 * Self-contained 1-second elapsed timer leaf (`S2-ui`).
 * Keeps ticking isolated inside this tiny span so the 12K-line `AgentPanel`
 * never re-renders once per second during active turns.
 */
export const WorkingElapsedLabel = memo(function WorkingElapsedLabel({
  startedAtMs,
  elapsedSeconds,
}: {
  readonly startedAtMs?: number | undefined;
  readonly elapsedSeconds?: number | undefined;
}) {
  const [liveSeconds, setLiveSeconds] = useState<number>(() =>
    startedAtMs !== undefined ? Math.max(0, Math.floor((Date.now() - startedAtMs) / 1000)) : 0,
  );

  useEffect(() => {
    if (startedAtMs === undefined) return undefined;
    const update = () => {
      setLiveSeconds(Math.max(0, Math.floor((Date.now() - startedAtMs) / 1000)));
    };
    update();
    const timer = window.setInterval(update, 1000);
    return () => window.clearInterval(timer);
  }, [startedAtMs]);

  const label = formatElapsed(startedAtMs !== undefined ? liveSeconds : elapsedSeconds);
  if (label === undefined) return null;
  return <span className="joy-public-elapsed">{label}</span>;
});

/** Formats an export duration in seconds into `M:SS`. */
export function formatExportDuration(durationSec: number): string {
  const whole = Math.max(0, Math.round(Number.isFinite(durationSec) ? durationSec : 0));
  const mins = Math.floor(whole / 60);
  const secs = whole % 60;
  return `${mins}:${secs.toString().padStart(2, '0')}`;
}

/** Formats an export file size in bytes into a compact `XX.X MB` / `XXX KB` label. */
export function formatExportBytes(bytes: number): string {
  const safe = Math.max(0, Number.isFinite(bytes) ? bytes : 0);
  if (safe < 102_400) {
    return `${Math.max(1, Math.round(safe / 1024))} KB`;
  }
  return `${(safe / (1024 * 1024)).toFixed(1)} MB`;
}

/**
 * Concise honest fallback summary when an ACP turn finishes with completed
 * tool actions or verified exports but zero streamed assistant text.
 */
export function formatEmptyAcpReplyFallback(
  completedToolCount: number,
  exports?: readonly PublicExportReceiptItem[],
): string {
  const count = Math.max(0, Math.floor(completedToolCount));
  const actionLabel = count === 1 ? 'action' : 'actions';
  if (exports !== undefined && exports.length > 0) {
    const names = exports.map((item) => item.fileName).join(', ');
    const prefix = exports.length === 1 ? 'Export ready' : 'Exports ready';
    return count > 0
      ? `${prefix}: ${names} (completed ${count} ${actionLabel}).`
      : `${prefix}: ${names}.`;
  }
  return `Completed ${count} ${actionLabel} (no additional text reply).`;
}

function JoyExportAttachmentList({
  exports: items,
}: {
  readonly exports: readonly PublicExportReceiptItem[];
}) {
  const [revealErrors, setRevealErrors] = useState<Readonly<Record<string, string>>>({});

  const handleReveal = async (exportId: string) => {
    const revealFn = typeof window !== 'undefined' ? window.joyDesktop?.acpRevealExport : undefined;
    if (typeof revealFn !== 'function') return;
    try {
      const result = await revealFn(exportId);
      if (result && result.ok === false) {
        setRevealErrors((prev) => ({
          ...prev,
          [exportId]: redactPublicToolDetail(result.error) ?? 'Export file is no longer available.',
        }));
      } else {
        setRevealErrors((prev) => {
          if (prev[exportId] === undefined) return prev;
          const next = { ...prev };
          delete next[exportId];
          return next;
        });
      }
    } catch (error: unknown) {
      setRevealErrors((prev) => ({
        ...prev,
        [exportId]:
          redactPublicToolDetail(error instanceof Error ? error.message : String(error)) ??
          'Unable to open folder.',
      }));
    }
  };

  return (
    <div
      className="joy-public-exports"
      data-part-kind="export-attachments"
      dir="ltr"
      role="list"
      aria-label="Verified exports"
    >
      {items.map((exp) => {
        const metaLine = `${formatExportDuration(exp.durationSec)} · ${exp.width}×${exp.height} · ${formatExportBytes(exp.bytes)}`;
        const err = revealErrors[exp.exportId];
        return (
          <div
            key={exp.exportId}
            className="joy-public-export-card"
            data-testid="joy-export-attachment-card"
            data-export-id={exp.exportId}
            role="listitem"
          >
            <div className="joy-public-export-row">
              <svg
                className="joy-public-export-icon"
                viewBox="0 0 16 16"
                fill="none"
                aria-hidden="true"
              >
                <rect
                  x="2"
                  y="3"
                  width="12"
                  height="10"
                  rx="2"
                  stroke="currentColor"
                  strokeWidth="1.35"
                />
                <path d="M6.75 6L10.25 8L6.75 10V6Z" fill="currentColor" />
              </svg>
              <div className="joy-public-export-info">
                <span className="joy-public-export-name" title={exp.fileName}>
                  {exp.fileName}
                </span>
                <span className="joy-public-export-meta">{metaLine}</span>
              </div>
              <button
                type="button"
                className="joy-public-export-reveal-btn"
                onClick={() => void handleReveal(exp.exportId)}
              >
                Show in Folder
              </button>
            </div>
            {err !== undefined && (
              <div className="joy-public-export-error" role="alert" dir="auto">
                {err}
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}

function hasSanctionedReasoning(part: PublicReasoningSummaryPart | undefined): boolean {
  return part !== undefined && part.summary.trim().length > 0;
}

export interface InlinePublicAssistantTurnProps {
  readonly turn: Extract<PublicConversationTurn, { readonly role: 'assistant' }>;
  readonly isLast?: boolean | undefined;
  readonly expandedKeys: Readonly<Record<string, boolean>>;
  readonly onToggleKey: (key: string) => void;
  readonly statusAttributes?: Readonly<Record<string, string | undefined>> | undefined;
  /** Optional inline action (such as contextual Pause) placed beside the live thinking text in 1 row. */
  readonly liveAction?: ReactNode | undefined;
}

/**
 * Shared inline left-aligned assistant turn renderer (`6D-04`).
 * Used by both `PublicPartsConversationView` and live `AgentPanel.tsx` so streaming
 * work, collapsible thought/completed-tool accordions, redaction, and expansion
 * preservation stay 100% consistent across surfaces.
 */
export const InlinePublicAssistantTurn = memo(function InlinePublicAssistantTurn({
  turn,
  isLast = true,
  expandedKeys,
  onToggleKey,
  statusAttributes,
  liveAction,
}: InlinePublicAssistantTurnProps) {
  const showReasoning = hasSanctionedReasoning(turn.reasoning);
  const reasoningKey = `${turn.id}:reasoning`;
  const toolsKey = `${turn.id}:tools`;
  const completedTools = turn.completedTools ?? [];
  const exportReceipts = turn.exports ?? [];
  const taskSteps = buildLiveTaskSteps(turn.steps, completedTools, turn.activeTool, turn.isLive);
  const showInlineWorking = turn.isLive === true && turn.activeTool === undefined;
  const hasTimelineProse =
    turn.timeline !== undefined &&
    turn.timeline.some((seg) => seg.kind === 'prose' && seg.text.trim().length > 0);
  const hasDirectText = turn.text !== undefined && turn.text.trim().length > 0;
  const hasErrorText = turn.errorMessage !== undefined && turn.errorMessage.trim().length > 0;
  const emptyReplyFallbackText =
    !turn.isLive &&
    !hasDirectText &&
    !hasTimelineProse &&
    !hasErrorText &&
    (completedTools.length > 0 || exportReceipts.length > 0)
      ? formatEmptyAcpReplyFallback(completedTools.length, exportReceipts)
      : undefined;
  const footerCopyText = hasDirectText ? turn.text : emptyReplyFallbackText;

  return (
    <div
      className="joy-public-turn joy-public-turn--assistant"
      data-testid="joy-public-turn"
      data-turn-role="assistant"
      data-joy-live-turn={turn.isLive && isLast ? 'true' : undefined}
      {...statusAttributes}
    >
      {taskSteps.length > 0 && (
        <div
          className="joy-public-steps-card"
          data-part-kind="task-steps"
          role="list"
          aria-label="Joy Code task progress"
        >
          {taskSteps.map((step) => (
            <div
              key={step.id}
              className={`joy-public-step-row is-${step.status}`}
              data-step-status={step.status}
              role="listitem"
            >
              <PublicStepStatusIcon status={step.status} />
              <span className="joy-public-step-title" dir="auto">
                {step.title}
              </span>
            </div>
          ))}
        </div>
      )}

      {showReasoning && turn.reasoning && (
        <div className="joy-public-accordion" data-part-kind="reasoning">
          <button
            type="button"
            className="joy-public-accordion-trigger"
            aria-expanded={expandedKeys[reasoningKey] === true}
            onClick={() => onToggleKey(reasoningKey)}
          >
            <span className="joy-public-accordion-label">
              Thought
              {formatElapsed(turn.reasoning.elapsedSeconds)
                ? ` · ${formatElapsed(turn.reasoning.elapsedSeconds)}`
                : ''}
            </span>
            <PublicChevronIcon open={expandedKeys[reasoningKey] === true} />
          </button>
          {expandedKeys[reasoningKey] === true && (
            <div className="joy-public-accordion-body" dir="auto">
              {turn.reasoning.summary}
            </div>
          )}
        </div>
      )}

      {completedTools.length > 0 && (
        <div
          className="joy-public-accordion joy-public-accordion--actions"
          data-part-kind="completed-tools"
        >
          <div className="joy-public-accordion-row">
            <button
              type="button"
              className="joy-public-accordion-trigger"
              aria-expanded={expandedKeys[toolsKey] === true}
              onClick={() => onToggleKey(toolsKey)}
            >
              <span className="joy-public-accordion-label">
                Completed {completedTools.length}{' '}
                {completedTools.length === 1 ? 'action' : 'actions'}
              </span>
              <PublicChevronIcon open={expandedKeys[toolsKey] === true} />
            </button>
            {turn.canUndo && turn.onUndo && (
              <button type="button" className="joy-public-inline-undo" onClick={turn.onUndo}>
                Undo
              </button>
            )}
          </div>
          {expandedKeys[toolsKey] === true && (
            <ul className="joy-public-tool-list">
              {completedTools.map((tool) => {
                const safeArgs = redactFullToolPayload(tool.argsSummary);
                const safeResult = redactFullToolPayload(tool.resultSummary);
                const safeError = redactPublicToolDetail(tool.errorDetail);
                const hasDetails = Boolean(safeArgs || safeResult || safeError);
                const row = formatPublicToolRow(tool);
                return (
                  <li key={tool.id} className="joy-public-tool-item" data-tool-status={tool.status}>
                    {hasDetails ? (
                      <details
                        className="joy-public-tool-details"
                        open={tool.status === 'failed' || undefined}
                      >
                        <summary className="joy-public-tool-summary" dir="auto">
                          <PublicToolIcon kind={row.kind} />
                          <span className="joy-public-tool-verb">{row.verb}</span>
                          {row.target && (
                            <span className="joy-public-tool-subject">{row.target}</span>
                          )}
                          {row.badge && (
                            <span
                              className={`joy-public-tool-badge${row.badgeTone === 'ok' ? ' is-ok' : row.badgeTone === 'fail' ? ' is-fail' : ''}`}
                            >
                              {row.badge}
                            </span>
                          )}
                          <svg
                            className="joy-public-tool-subchevron"
                            viewBox="0 0 12 12"
                            fill="none"
                            aria-hidden="true"
                          >
                            <path
                              d="M4.5 3L7.5 6L4.5 9"
                              stroke="currentColor"
                              strokeWidth="1.35"
                              strokeLinecap="round"
                              strokeLinejoin="round"
                            />
                          </svg>
                        </summary>
                        <div className="joy-public-tool-codebox">
                          {safeArgs && (
                            <div className="joy-public-tool-code-section">
                              <span className="joy-public-tool-code-caption">Input</span>
                              <pre className="joy-public-tool-pre" dir="ltr">
                                <code>{safeArgs}</code>
                              </pre>
                            </div>
                          )}
                          {safeResult && (
                            <div className="joy-public-tool-code-section">
                              <span className="joy-public-tool-code-caption">Output</span>
                              <pre className="joy-public-tool-pre" dir="ltr">
                                <code>{safeResult}</code>
                              </pre>
                            </div>
                          )}
                          {safeError && (
                            <div className="joy-public-tool-error" role="alert" dir="auto">
                              {safeError}
                            </div>
                          )}
                        </div>
                      </details>
                    ) : (
                      <div
                        className="joy-public-tool-summary joy-public-tool-summary--plain"
                        dir="auto"
                      >
                        <PublicToolIcon kind={row.kind} />
                        <span className="joy-public-tool-verb">{row.verb}</span>
                        {row.target && (
                          <span className="joy-public-tool-subject">{row.target}</span>
                        )}
                        {row.badge && (
                          <span
                            className={`joy-public-tool-badge${row.badgeTone === 'ok' ? ' is-ok' : row.badgeTone === 'fail' ? ' is-fail' : ''}`}
                          >
                            {row.badge}
                          </span>
                        )}
                      </div>
                    )}
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      )}

      {(() => {
        const timeline = turn.timeline;
        const hasInterleavedTimeline =
          timeline !== undefined &&
          timeline.some((seg) => seg.kind === 'tool') &&
          timeline.some((seg) => seg.kind === 'prose' && seg.text.trim().length > 0);
        if (hasInterleavedTimeline) {
          return timeline.map((seg, segIdx) => {
            if (seg.kind === 'prose') {
              if (seg.text.trim().length === 0) return null;
              return (
                <div key={seg.id} className="joy-public-assistant-prose" dir="auto">
                  <JoyCodeMarkdown
                    text={seg.text}
                    lang={/[\u0600-\u06ff]/u.test(seg.text) ? 'fa' : undefined}
                  />
                </div>
              );
            }
            // Avoid duplicating the active running pill when it is already the trailing live row.
            const isTrailingActive =
              turn.isLive === true &&
              turn.activeTool?.id === seg.tool.id &&
              segIdx === timeline.length - 1;
            if (isTrailingActive) return null;
            const row = formatPublicToolRow(seg.tool);
            return (
              <div
                key={seg.id}
                className="joy-public-inline-tool-step"
                data-part-kind="inline-tool-step"
                data-tool-id={seg.tool.id}
                data-tool-status={seg.tool.status}
                dir="auto"
              >
                <PublicToolIcon kind={row.kind} />
                <span className="joy-public-tool-verb">{row.verb}</span>
                {row.target && <span className="joy-public-tool-subject">{row.target}</span>}
                {row.badge && (
                  <span
                    className={`joy-public-tool-badge${row.badgeTone === 'ok' ? ' is-ok' : row.badgeTone === 'fail' ? ' is-fail' : ''}`}
                  >
                    {row.badge}
                  </span>
                )}
              </div>
            );
          });
        }
        return (
          <>
            {hasDirectText && turn.text !== undefined && (
              <div className="joy-public-assistant-prose" dir="auto">
                <JoyCodeMarkdown
                  text={turn.text}
                  lang={/[\u0600-\u06ff]/u.test(turn.text) ? 'fa' : undefined}
                />
              </div>
            )}
            {emptyReplyFallbackText !== undefined && (
              <div
                className="joy-public-assistant-prose joy-public-fallback-summary"
                data-part-kind="empty-reply-fallback"
                dir="auto"
              >
                <p className="joy-md-p">{emptyReplyFallbackText}</p>
              </div>
            )}
          </>
        );
      })()}

      {exportReceipts.length > 0 && <JoyExportAttachmentList exports={exportReceipts} />}

      {turn.activeTool &&
        (() => {
          const activeRow = formatPublicToolRow(turn.activeTool);
          const safeActiveArgs = redactFullToolPayload(turn.activeTool.argsSummary);
          return (
            <div className="joy-public-live-row">
              <div
                className="joy-public-live-pill"
                data-part-kind="active-tool"
                role="status"
                aria-live="polite"
              >
                <JoyThinkingSpinner />
                <span className="joy-public-active-verb" dir="auto">
                  {activeRow.verb}
                </span>
                {activeRow.target && (
                  <span className="joy-public-tool-subject" dir="auto">
                    {activeRow.target}
                  </span>
                )}
                {activeRow.badge && (
                  <span
                    className={`joy-public-tool-badge${activeRow.badgeTone === 'ok' ? ' is-ok' : activeRow.badgeTone === 'fail' ? ' is-fail' : ''}`}
                  >
                    {activeRow.badge}
                  </span>
                )}
                <WorkingElapsedLabel
                  startedAtMs={turn.workingStartedAtMs}
                  elapsedSeconds={turn.workingElapsedSeconds}
                />
              </div>
              {safeActiveArgs && (
                <details className="joy-public-active-details">
                  <summary className="joy-public-active-details-toggle">Details</summary>
                  <pre className="joy-public-tool-pre" dir="ltr">
                    <code>{safeActiveArgs}</code>
                  </pre>
                </details>
              )}
              {liveAction}
            </div>
          );
        })()}

      {showInlineWorking && (
        <div className="joy-public-live-row">
          <div
            className="joy-public-live-pill"
            data-part-kind="working"
            role="status"
            aria-live="polite"
          >
            <JoyThinkingSpinner />
            <span>Working</span>
            <WorkingElapsedLabel
              startedAtMs={turn.workingStartedAtMs}
              elapsedSeconds={turn.workingElapsedSeconds}
            />
          </div>
          {liveAction}
        </div>
      )}

      {!turn.activeTool && !showInlineWorking && liveAction}

      {turn.errorMessage !== undefined && turn.errorMessage.trim().length > 0 && (
        <div className="joy-public-turn-error" role="alert" dir="auto">
          {redactPublicToolDetail(turn.errorMessage)}
        </div>
      )}

      {!turn.isLive && footerCopyText !== undefined && footerCopyText.trim().length > 0 && (
        <JoyAssistantTurnFooter
          turnId={turn.id}
          text={footerCopyText}
          createdAt={turn.createdAt}
          onBranch={turn.onBranch}
          branchDisabled={turn.branchDisabled}
        />
      )}
    </div>
  );
});

/** Format an ISO turn timestamp into a compact relative label (`Just now`, `29m ago`, `2h ago`). */
export function formatRelativeTurnTime(
  createdAt: string | undefined,
  nowMs = Date.now(),
): string | undefined {
  if (createdAt === undefined || createdAt.trim().length === 0) return undefined;
  const parsedMs = Date.parse(createdAt);
  if (Number.isNaN(parsedMs)) return undefined;
  const diffSeconds = Math.max(0, Math.floor((nowMs - parsedMs) / 1000));
  if (diffSeconds < 60) return 'Just now';
  const diffMinutes = Math.floor(diffSeconds / 60);
  if (diffMinutes < 60) return `${diffMinutes}m ago`;
  const diffHours = Math.floor(diffMinutes / 60);
  if (diffHours < 24) return `${diffHours}h ago`;
  const diffDays = Math.floor(diffHours / 24);
  if (diffDays < 30) return `${diffDays}d ago`;
  return new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric' }).format(
    new Date(parsedMs),
  );
}

async function copyTurnTextToClipboard(text: string): Promise<boolean> {
  try {
    if (typeof navigator !== 'undefined' && typeof navigator.clipboard?.writeText === 'function') {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Fall back to temporary textarea selection when Clipboard API is restricted.
  }
  try {
    if (typeof document === 'undefined') return false;
    const area = document.createElement('textarea');
    area.value = text;
    area.setAttribute('readonly', 'true');
    area.style.position = 'fixed';
    area.style.opacity = '0';
    area.style.pointerEvents = 'none';
    document.body.append(area);
    area.select();
    const ok = typeof document.execCommand === 'function' && document.execCommand('copy');
    area.remove();
    return ok;
  } catch {
    return false;
  }
}

export interface JoyAssistantTurnFooterProps {
  readonly turnId?: string | undefined;
  readonly text: string;
  readonly createdAt?: string | undefined;
  readonly onBranch?: (() => void) | undefined;
  readonly branchDisabled?: boolean | undefined;
}

export function JoyAssistantTurnFooter({
  turnId,
  text,
  createdAt,
  onBranch,
  branchDisabled,
}: JoyAssistantTurnFooterProps) {
  const [copied, setCopied] = useState(false);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) clearTimeout(copyTimerRef.current);
    };
  }, []);

  useEffect(() => {
    if (createdAt === undefined) return undefined;
    setNowMs(Date.now());
    const id = setInterval(() => {
      setNowMs(Date.now());
    }, 30_000);
    return () => clearInterval(id);
  }, [createdAt]);

  const relativeLabel = formatRelativeTurnTime(createdAt, nowMs);

  const handleCopy = async () => {
    const ok = await copyTurnTextToClipboard(text);
    if (!ok) return;
    setCopied(true);
    if (copyTimerRef.current !== null) clearTimeout(copyTimerRef.current);
    copyTimerRef.current = setTimeout(() => {
      copyTimerRef.current = null;
      setCopied(false);
    }, 1600);
  };

  return (
    <div className="joy-public-turn-footer" data-part-kind="turn-footer" dir="ltr">
      <button
        id={turnId !== undefined ? `joy-turn-copy-${turnId}` : undefined}
        type="button"
        className={`joy-public-turn-action-btn${copied ? ' is-copied' : ''}`}
        aria-label={copied ? 'Copied' : 'Copy message'}
        title={copied ? 'Copied' : 'Copy message'}
        onClick={() => void handleCopy()}
      >
        {copied ? (
          <svg
            className="joy-public-turn-action-icon"
            viewBox="0 0 16 16"
            fill="none"
            aria-hidden="true"
          >
            <path
              d="M3.5 8.5L6.5 11.5L12.75 4.75"
              stroke="currentColor"
              strokeWidth="1.5"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          </svg>
        ) : (
          <svg
            className="joy-public-turn-action-icon"
            viewBox="0 0 16 16"
            fill="none"
            aria-hidden="true"
          >
            <rect
              x="5.25"
              y="2.25"
              width="8.25"
              height="9.75"
              rx="1.5"
              stroke="currentColor"
              strokeWidth="1.35"
            />
            <path
              d="M3 4.75V12.25C3 13.22 3.78 14 4.75 14H11"
              stroke="currentColor"
              strokeWidth="1.35"
              strokeLinecap="round"
            />
          </svg>
        )}
      </button>

      {onBranch !== undefined && (
        <button
          id={turnId !== undefined ? `joy-turn-branch-${turnId}` : undefined}
          type="button"
          className="joy-public-turn-action-btn"
          aria-label="Branch conversation"
          title="Branch conversation"
          disabled={branchDisabled === true}
          onClick={onBranch}
        >
          <svg
            className="joy-public-turn-action-icon"
            viewBox="0 0 16 16"
            fill="none"
            aria-hidden="true"
          >
            <path
              d="M9.75 13.75V2.75"
              stroke="currentColor"
              strokeWidth="1.35"
              strokeLinecap="round"
            />
            <path
              d="M7.5 5L9.75 2.5L12 5"
              stroke="currentColor"
              strokeWidth="1.35"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
            <path
              d="M9.75 11.75C9.75 9.55 8.3 8.25 5.85 8.25H3.25"
              stroke="currentColor"
              strokeWidth="1.35"
              strokeLinecap="round"
            />
            <path
              d="M5.25 6.35L3 8.25L5.25 10.15"
              stroke="currentColor"
              strokeWidth="1.35"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          </svg>
        </button>
      )}

      {relativeLabel !== undefined && (
        <time className="joy-public-turn-time" dateTime={createdAt} title={createdAt}>
          <bdi>{relativeLabel}</bdi>
        </time>
      )}
    </div>
  );
}

export function PublicPartsConversationView({
  turns,
  nearBottomThresholdPx = 48,
}: PublicPartsConversationViewProps) {
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const nearBottomRef = useRef(true);
  // Explicit user expand/collapse choices survive live updates.
  const [expandedKeys, setExpandedKeys] = useState<Readonly<Record<string, boolean>>>({});

  const toggleKey = (key: string) => {
    setExpandedKeys((prev) => ({ ...prev, [key]: !prev[key] }));
  };

  useEffect(() => {
    const node = scrollRef.current;
    if (!node || !nearBottomRef.current) return;
    node.scrollTop = node.scrollHeight;
  }, [turns]);

  return (
    <div
      ref={scrollRef}
      className="joy-public-conversation"
      data-testid="joy-public-conversation"
      onScroll={(event) => {
        const el = event.currentTarget;
        nearBottomRef.current = shouldAutoScrollConversation({
          scrollTop: el.scrollTop,
          scrollHeight: el.scrollHeight,
          clientHeight: el.clientHeight,
          thresholdPx: nearBottomThresholdPx,
        });
      }}
    >
      {turns.map((turn, index) => {
        if (turn.role === 'user') {
          return (
            <div
              key={turn.id}
              className="joy-public-turn joy-public-turn--user"
              data-testid="joy-public-turn"
              data-turn-role="user"
            >
              <div className="joy-public-user-bubble" dir="auto">
                {turn.text}
              </div>
            </div>
          );
        }

        return (
          <InlinePublicAssistantTurn
            key={turn.id}
            turn={turn}
            isLast={index === turns.length - 1}
            expandedKeys={expandedKeys}
            onToggleKey={toggleKey}
          />
        );
      })}
    </div>
  );
}
