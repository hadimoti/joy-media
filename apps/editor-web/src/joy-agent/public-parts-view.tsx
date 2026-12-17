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
            <span className="joy-public-accordion-chevron" aria-hidden="true">
              {expandedKeys[reasoningKey] === true ? '▴' : '▾'}
            </span>
          </button>
          {expandedKeys[reasoningKey] === true && (
            <div className="joy-public-accordion-body" dir="auto">
              {turn.reasoning.summary}
            </div>
          )}
        </div>
      )}

      {completedTools.length > 0 && (
        <div className="joy-public-accordion" data-part-kind="completed-tools">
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
              <span className="joy-public-accordion-chevron" aria-hidden="true">
                {expandedKeys[toolsKey] === true ? '▴' : '▾'}
              </span>
            </button>
            {turn.canUndo && turn.onUndo && (
              <button
                type="button"
                className="joy-public-inline-undo"
                onClick={turn.onUndo}
              >
                Undo
              </button>
            )}
          </div>
          {expandedKeys[toolsKey] === true && (
            <ul className="joy-public-tool-list">
              {completedTools.map((tool) => {
                const safeArgs = redactPublicToolDetail(tool.argsSummary);
                const safeResult = redactPublicToolDetail(tool.resultSummary);
                const safeError = redactPublicToolDetail(tool.errorDetail);
                return (
                  <li
                    key={tool.id}
                    className="joy-public-tool-item"
                    data-tool-status={tool.status}
                  >
                    <span className="joy-public-tool-label" dir="auto">
                      {tool.label}
                    </span>
                    {safeArgs && (
                      <span className="joy-public-tool-detail" dir="auto">
                        {safeArgs}
                      </span>
                    )}
                    {safeResult && (
                      <span className="joy-public-tool-detail" dir="auto">
                        {safeResult}
                      </span>
                    )}
                    {safeError && (
                      <span className="joy-public-tool-error" role="alert" dir="auto">
                        {safeError}
                      </span>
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
