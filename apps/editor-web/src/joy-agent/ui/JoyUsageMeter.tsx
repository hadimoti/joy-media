import {
  DEFAULT_JOY_AGENT_POLICY,
  type JoyAgentPolicyErrorCode,
  type JoyAgentUsageAccuracy,
} from '@joy-media/joy-agent-engine';
import './JoyUsageMeter.css';

export type JoyUsageTimerMode = 'idle' | 'active' | 'approval-paused' | 'exhausted';

export interface JoyUsageMeterSnapshot {
  readonly accuracy: JoyAgentUsageAccuracy;
  /** Present ONLY when `accuracy !== 'unknown'`; never fabricated when unknown (`6D-06`). */
  readonly totalTokens?: number | undefined;
  readonly estimatedCostUsd?: number | undefined;
  readonly exchangesUsed?: number | undefined;
  readonly maxExchanges?: number | undefined;
  readonly toolCallsUsed?: number | undefined;
  readonly maxToolCalls?: number | undefined;
  /** Known context window fill (0..100). Undefined when model context window is unknown. */
  readonly contextPercent?: number | undefined;
  readonly compactedCount?: number | undefined;
  readonly timerMode: JoyUsageTimerMode;
  readonly activeElapsedSec?: number | undefined;
  readonly maxActiveSec?: number | undefined;
  readonly idleElapsedSec?: number | undefined;
  readonly maxIdleSec?: number | undefined;
  readonly approvalRemainingSec?: number | undefined;
  readonly policyErrorCode?: JoyAgentPolicyErrorCode | undefined;
}

export interface JoyUsageMeterProps {
  readonly snapshot: JoyUsageMeterSnapshot;
  readonly onOpenSettings?: (() => void) | undefined;
}

export function formatHonestTokenUsage(snapshot: JoyUsageMeterSnapshot): string {
  if (snapshot.accuracy === 'unknown' || snapshot.totalTokens === undefined) {
    return 'Usage unknown';
  }
  const rounded = Math.max(0, Math.round(snapshot.totalTokens));
  const prefix = snapshot.accuracy === 'estimated' ? '~' : '';
  const suffix = snapshot.accuracy === 'estimated' ? ' est. tokens' : ' tokens';
  return `${prefix}${rounded.toLocaleString('en-US')}${suffix}`;
}

export function formatHonestContextUsage(snapshot: JoyUsageMeterSnapshot): string {
  if (snapshot.contextPercent === undefined || !Number.isFinite(snapshot.contextPercent)) {
    return 'Context unknown';
  }
  const pct = Math.max(0, Math.min(100, Math.round(snapshot.contextPercent)));
  const compactTag =
    snapshot.compactedCount !== undefined && snapshot.compactedCount > 0
      ? ` · Compacted ×${snapshot.compactedCount}`
      : '';
  return `Context ${pct}%${compactTag}`;
}

export function formatHonestTimerLabel(snapshot: JoyUsageMeterSnapshot): string {
  const maxActive = snapshot.maxActiveSec ?? Math.round(DEFAULT_JOY_AGENT_POLICY.activeTimeMs / 1000);
  const maxIdle = snapshot.maxIdleSec ?? Math.round(DEFAULT_JOY_AGENT_POLICY.idleTimeoutMs / 1000);
  if (snapshot.timerMode === 'approval-paused') {
    const rem = snapshot.approvalRemainingSec;
    return rem !== undefined ? `Waiting for approval (${Math.max(0, Math.round(rem))}s)` : 'Waiting for approval';
  }
  if (snapshot.timerMode === 'active') {
    const elapsed = Math.max(0, Math.round(snapshot.activeElapsedSec ?? 0));
    return `Active ${elapsed}s / ${maxActive}s`;
  }
  if (snapshot.timerMode === 'exhausted') {
    return 'Run limit reached';
  }
  if (snapshot.idleElapsedSec !== undefined && snapshot.idleElapsedSec > 0) {
    return `Idle ${Math.round(snapshot.idleElapsedSec)}s / ${maxIdle}s`;
  }
  return 'Ready';
}

export function actionablePolicyAlertText(
  code: JoyAgentPolicyErrorCode | undefined,
): string | undefined {
  switch (code) {
    case 'JOY_AGENT_BUDGET_EXHAUSTED':
      return 'Run budget reached. Start a new turn or adjust limits in Settings.';
    case 'TOOL_CALL_LIMIT_EXCEEDED':
      return 'Tool call limit reached for this turn. Continue in a new turn or review limits in Settings.';
    case 'JOY_AGENT_IDLE_TIMEOUT':
      return 'Model stopped responding before the idle limit. Retry or switch models.';
    case 'JOY_AGENT_APPROVAL_EXPIRED':
      return 'Approval timed out before applying changes. Request a fresh preview.';
    case 'JOY_AGENT_PERMISSION_DENIED':
      return 'Action blocked by current permissions. Review permissions in Settings.';
    default:
      return undefined;
  }
}

/**
 * Pure read-only budget, progress, and context usage meter (`6D-06`).
 * Updating this component NEVER rewrites accepted conversation or private provider state.
 */
export function JoyUsageMeter({ snapshot, onOpenSettings }: JoyUsageMeterProps) {
  const maxExchanges = snapshot.maxExchanges ?? DEFAULT_JOY_AGENT_POLICY.maxExchanges;
  const maxTools = snapshot.maxToolCalls ?? DEFAULT_JOY_AGENT_POLICY.maxToolCalls;
  const usageLabel = formatHonestTokenUsage(snapshot);
  const contextLabel = formatHonestContextUsage(snapshot);
  const timerLabel = formatHonestTimerLabel(snapshot);
  const alertText = actionablePolicyAlertText(snapshot.policyErrorCode);

  return (
    <div
      className="joy-usage-meter"
      role="status"
      aria-label="Joy Code usage and budget"
      data-testid="joy-usage-meter"
      data-usage-accuracy={snapshot.accuracy}
      data-timer-mode={snapshot.timerMode}
      data-policy-error={snapshot.policyErrorCode ?? ''}
    >
      <div className="joy-usage-meter-group">
        <span className="joy-usage-meter-item" data-meter-field="tokens">
          <strong>{usageLabel}</strong>
        </span>
        {snapshot.accuracy !== 'unknown' &&
          snapshot.estimatedCostUsd !== undefined &&
          Number.isFinite(snapshot.estimatedCostUsd) && (
            <span className="joy-usage-meter-item" data-meter-field="cost">
              {snapshot.accuracy === 'estimated' ? '~' : ''}$
              {snapshot.estimatedCostUsd.toFixed(4)}
            </span>
          )}
        {snapshot.exchangesUsed !== undefined && (
          <span className="joy-usage-meter-item" data-meter-field="exchanges">
            Turns {snapshot.exchangesUsed}/{maxExchanges}
          </span>
        )}
        {snapshot.toolCallsUsed !== undefined && (
          <span className="joy-usage-meter-item" data-meter-field="tools">
            Tools {snapshot.toolCallsUsed}/{maxTools}
          </span>
        )}
      </div>

      <div className="joy-usage-meter-group">
        <span className="joy-usage-meter-item" data-meter-field="context">
          {contextLabel}
        </span>
        <span className="joy-usage-meter-item" data-meter-field="timer">
          {timerLabel}
        </span>
      </div>

      {alertText !== undefined && (
        <div className="joy-usage-meter-alert" role="alert" data-testid="joy-usage-meter-alert">
          <span>{alertText}</span>
          {onOpenSettings !== undefined && (
            <button
              type="button"
              className="joy-usage-meter-action"
              onClick={onOpenSettings}
            >
              Limits
            </button>
          )}
        </div>
      )}
    </div>
  );
}
