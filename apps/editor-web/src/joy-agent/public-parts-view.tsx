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

import { useEffect, useRef, useState, type ReactNode } from 'react';
import joyCodeStateGifUrl from '../brand-assets/joycode-state.gif';
import joyCodeStateStaticUrl from '../brand-assets/joycode-state-static.png';
import { JoyCodeMarkdown } from '../joy-code-inline-marks.js';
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
      readonly workingElapsedSeconds?: number;
      readonly isLive?: boolean;
      readonly errorMessage?: string;
      readonly canUndo?: boolean;
      readonly onUndo?: () => void;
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

function redactFullToolPayload(raw: string | undefined): string | undefined {
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  if (trimmed.length === 0) return undefined;
  let result = trimmed;
  for (const [pattern, replacement] of REDACT_PATTERNS) {
    result = result.replace(pattern, replacement);
  }
  try {
    const parsed: unknown = JSON.parse(result);
    const pretty = JSON.stringify(parsed, null, 2);
    return pretty.length > 1400 ? `${pretty.slice(0, 1397)}…` : pretty;
  } catch {
    return result.length > 1400 ? `${result.slice(0, 1397)}…` : result;
  }
}

interface FormattedToolRow {
  readonly kind: 'read' | 'search' | 'run' | 'error';
  readonly verb: string;
  readonly subject?: string;
}

function tryParseArgsRecord(raw: string | undefined): Record<string, unknown> | undefined {
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  if (!trimmed.startsWith('{')) return undefined;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

function formatPublicToolRow(tool: PublicToolPartItem): FormattedToolRow {
  const args = tryParseArgsRecord(tool.argsSummary);
  if (tool.status === 'failed') {
    return { kind: 'error', verb: tool.label };
  }
  if (args !== undefined && typeof args.domain === 'string' && args.domain.trim().length > 0) {
    const domain = args.domain.trim();
    const query = typeof args.query === 'string' ? args.query.trim() : '';
    if (query.length > 0) {
      return { kind: 'search', verb: 'Searched', subject: `${domain} · "${query}"` };
    }
    return { kind: 'read', verb: 'Analyzed', subject: domain };
  }
  const lower = tool.label.toLowerCase();
  if (
    lower.startsWith('reading ') ||
    lower.startsWith('inspecting ') ||
    lower.startsWith('checked ')
  ) {
    return { kind: 'read', verb: tool.label };
  }
  if (lower.startsWith('searching ') || lower.startsWith('finding ')) {
    return { kind: 'search', verb: tool.label };
  }
  return { kind: 'run', verb: tool.label };
}

function PublicToolIcon({ kind }: { readonly kind: FormattedToolRow['kind'] }) {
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
      const title = row.subject ? `${row.verb} ${row.subject}` : row.verb;
      return {
        id: tool.id,
        title,
        status: tool.status === 'failed' ? 'failed' : 'done',
      };
    });
    if (activeTool !== undefined) {
      const row = formatPublicToolRow(activeTool);
      const title = row.subject ? `${row.verb} ${row.subject}` : row.verb;
      synthesized.push({
        id: activeTool.id,
        title,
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
export function InlinePublicAssistantTurn({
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
  const taskSteps = buildLiveTaskSteps(turn.steps, completedTools, turn.activeTool, turn.isLive);
  const elapsedLabel = formatElapsed(turn.workingElapsedSeconds);
  const showInlineWorking =
    turn.isLive === true &&
    !showReasoning &&
    turn.activeTool === undefined &&
    (turn.text === undefined || turn.text.trim().length === 0);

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
                          {row.subject && (
                            <span className="joy-public-tool-subject">{row.subject}</span>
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
                        {row.subject && (
                          <span className="joy-public-tool-subject">{row.subject}</span>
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

      {turn.activeTool && (
        <div className="joy-public-live-row">
          <div
            className="joy-public-live-pill"
            data-part-kind="active-tool"
            role="status"
            aria-live="polite"
          >
            <JoyThinkingSpinner />
            <span dir="auto">{turn.activeTool.label}</span>
            {elapsedLabel && <span className="joy-public-elapsed">{elapsedLabel}</span>}
          </div>
          {liveAction}
        </div>
      )}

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
            {elapsedLabel && <span className="joy-public-elapsed">{elapsedLabel}</span>}
          </div>
          {liveAction}
        </div>
      )}

      {!turn.activeTool && !showInlineWorking && liveAction}

      {turn.text !== undefined && turn.text.trim().length > 0 && (
        <div className="joy-public-assistant-prose" dir="auto">
          <JoyCodeMarkdown
            text={turn.text}
            lang={/[\u0600-\u06ff]/u.test(turn.text) ? 'fa' : undefined}
          />
        </div>
      )}

      {turn.errorMessage !== undefined && turn.errorMessage.trim().length > 0 && (
        <div className="joy-public-turn-error" role="alert" dir="auto">
          {redactPublicToolDetail(turn.errorMessage)}
        </div>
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
