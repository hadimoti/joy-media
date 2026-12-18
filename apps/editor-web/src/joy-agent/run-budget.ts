import {
  CEILING_JOY_AGENT_POLICY,
  DEFAULT_JOY_AGENT_POLICY,
  createJoyAgentBudgetLedger,
  resolveJoyAgentPolicy,
  type JoyAgentAdapterKind,
  type JoyAgentBudgetLedger,
  type JoyAgentBudgetLedgerOptions,
  type JoyAgentBudgetPolicy,
  type JoyAgentBudgetPolicyInput,
} from '@joy-media/joy-agent-engine';

export {
  CEILING_JOY_AGENT_POLICY,
  DEFAULT_JOY_AGENT_POLICY,
  createJoyAgentBudgetLedger,
  resolveJoyAgentPolicy,
  type JoyAgentAdapterKind,
  type JoyAgentBudgetLedger,
  type JoyAgentBudgetLedgerOptions,
  type JoyAgentBudgetPolicy,
  type JoyAgentBudgetPolicyInput,
};

export const JOY_AGENT_RUN_BUDGET_VERSION = 1 as const;

/** Unified active-time wall budget (300 s default from `DEFAULT_JOY_AGENT_POLICY`). */
export const STOCK_RUN_WALL_MS = DEFAULT_JOY_AGENT_POLICY.activeTimeMs;

/** Hard safety ceilings derived from `CEILING_JOY_AGENT_POLICY`. */
export const MAX_JOY_AGENT_RUN_BUDGET_V1 = Object.freeze({
  maxToolSteps: CEILING_JOY_AGENT_POLICY.maxToolCalls,
  maxOutputBytes: CEILING_JOY_AGENT_POLICY.maxCumulativeBytes,
  maxWallTimeMs: CEILING_JOY_AGENT_POLICY.activeTimeMs,
  maxRepairAttempts: CEILING_JOY_AGENT_POLICY.maxRetries,
});

export interface JoyAgentRunBudgetV1 {
  readonly version: typeof JOY_AGENT_RUN_BUDGET_VERSION;
  readonly maxToolSteps: number;
  readonly maxOutputBytes: number;
  readonly maxWallTimeMs: number;
  readonly maxRepairAttempts: number;
}

/** Unified default run budget derived from `DEFAULT_JOY_AGENT_POLICY`. */
export const DEFAULT_JOY_AGENT_RUN_BUDGET: JoyAgentRunBudgetV1 = Object.freeze({
  version: JOY_AGENT_RUN_BUDGET_VERSION,
  maxToolSteps: DEFAULT_JOY_AGENT_POLICY.maxToolCalls,
  maxOutputBytes: DEFAULT_JOY_AGENT_POLICY.maxCumulativeBytes,
  maxWallTimeMs: DEFAULT_JOY_AGENT_POLICY.activeTimeMs,
  maxRepairAttempts: DEFAULT_JOY_AGENT_POLICY.maxRetries,
});

export function hasStockTools(tools: readonly string[] = []): boolean {
  return tools.includes('stock_search') && tools.includes('stock_import');
}

/** Projects a resolved v2 policy into the compatibility run-budget view. */
export function joyAgentRunBudgetFromPolicy(policy: JoyAgentBudgetPolicy): JoyAgentRunBudgetV1 {
  return Object.freeze({
    version: JOY_AGENT_RUN_BUDGET_VERSION,
    maxToolSteps: policy.maxToolCalls,
    maxOutputBytes: policy.maxCumulativeBytes,
    maxWallTimeMs: policy.activeTimeMs,
    maxRepairAttempts: policy.maxRetries,
  });
}

/** All host tool profiles share the unified engine policy budget (no stale 8/16 split). */
export function budgetForHostTools(_tools: readonly string[] = []): JoyAgentRunBudgetV1 {
  return DEFAULT_JOY_AGENT_RUN_BUDGET;
}

export interface JoyAgentRunBudgetStateV1 {
  readonly version: typeof JOY_AGENT_RUN_BUDGET_VERSION;
  readonly budget: JoyAgentRunBudgetV1;
  readonly startedAtMs: number;
  readonly deadlineAtMs: number;
  readonly lastDecisionAtMs: number;
  readonly usage: {
    readonly toolSteps: number;
    readonly outputBytes: number;
    readonly repairAttempts: number;
  };
  readonly cancellation?: JoyAgentRunBudgetCancellation;
}

export type JoyAgentRunBudgetCancellationReason =
  | 'tool-steps-exhausted'
  | 'output-bytes-exhausted'
  | 'repair-attempts-exhausted'
  | 'externally-cancelled'
  | 'wall-time-exhausted';

export interface JoyAgentRunBudgetCancellation {
  readonly reason: JoyAgentRunBudgetCancellationReason;
  readonly atMs: number;
}

export type JoyAgentRunBudgetAction =
  | { readonly kind: 'tool-step'; readonly atMs: number }
  | { readonly kind: 'output-bytes'; readonly bytes: number; readonly atMs: number }
  | { readonly kind: 'repair-attempt'; readonly atMs: number }
  | { readonly kind: 'cancel'; readonly atMs: number }
  | { readonly kind: 'check'; readonly atMs: number };

export type JoyAgentRunBudgetDecision =
  | { readonly kind: 'continue'; readonly state: JoyAgentRunBudgetStateV1 }
  | {
      readonly kind: 'cancel';
      readonly reason: JoyAgentRunBudgetCancellationReason;
      readonly state: JoyAgentRunBudgetStateV1;
    };

export function parseJoyAgentRunBudget(value: unknown): JoyAgentRunBudgetV1 {
  if (
    !isRecord(value) ||
    !hasExactKeys(value, [
      'version',
      'maxToolSteps',
      'maxOutputBytes',
      'maxWallTimeMs',
      'maxRepairAttempts',
    ]) ||
    value.version !== JOY_AGENT_RUN_BUDGET_VERSION ||
    !isSafeNonNegativeInteger(value.maxToolSteps) ||
    value.maxToolSteps > MAX_JOY_AGENT_RUN_BUDGET_V1.maxToolSteps ||
    !isSafePositiveInteger(value.maxOutputBytes) ||
    value.maxOutputBytes > MAX_JOY_AGENT_RUN_BUDGET_V1.maxOutputBytes ||
    !isSafePositiveInteger(value.maxWallTimeMs) ||
    value.maxWallTimeMs > MAX_JOY_AGENT_RUN_BUDGET_V1.maxWallTimeMs ||
    !isSafeNonNegativeInteger(value.maxRepairAttempts) ||
    value.maxRepairAttempts > MAX_JOY_AGENT_RUN_BUDGET_V1.maxRepairAttempts
  ) {
    throw new Error('JOY_AGENT_INVALID_RUN_BUDGET');
  }
  return Object.freeze({
    version: JOY_AGENT_RUN_BUDGET_VERSION,
    maxToolSteps: value.maxToolSteps,
    maxOutputBytes: value.maxOutputBytes,
    maxWallTimeMs: value.maxWallTimeMs,
    maxRepairAttempts: value.maxRepairAttempts,
  });
}

export function createJoyAgentRunBudgetState(
  budget: JoyAgentRunBudgetV1,
  startedAtMs: number,
): JoyAgentRunBudgetStateV1 {
  const parsedBudget = parseJoyAgentRunBudget(budget);
  if (!isSafeNonNegativeInteger(startedAtMs)) throw new Error('JOY_AGENT_INVALID_RUN_BUDGET');
  const deadlineAtMs = startedAtMs + parsedBudget.maxWallTimeMs;
  if (!Number.isSafeInteger(deadlineAtMs)) throw new Error('JOY_AGENT_INVALID_RUN_BUDGET');
  return createState(parsedBudget, startedAtMs, deadlineAtMs, startedAtMs, {
    toolSteps: 0,
    outputBytes: 0,
    repairAttempts: 0,
  });
}

/**
 * Parse untrusted persisted or cross-thread state before making a decision.
 * A mismatched deadline or exhausted counter can never be repaired by simply
 * continuing the run.
 */
export function parseJoyAgentRunBudgetState(value: unknown): JoyAgentRunBudgetStateV1 {
  if (
    !isRecord(value) ||
    !(
      hasExactKeys(value, [
        'version',
        'budget',
        'startedAtMs',
        'deadlineAtMs',
        'lastDecisionAtMs',
        'usage',
      ]) ||
      hasExactKeys(value, [
        'version',
        'budget',
        'startedAtMs',
        'deadlineAtMs',
        'lastDecisionAtMs',
        'usage',
        'cancellation',
      ])
    ) ||
    value.version !== JOY_AGENT_RUN_BUDGET_VERSION ||
    !isSafeNonNegativeInteger(value.startedAtMs) ||
    !isSafeNonNegativeInteger(value.deadlineAtMs) ||
    !isSafeNonNegativeInteger(value.lastDecisionAtMs)
  ) {
    throw new Error('JOY_AGENT_INVALID_RUN_BUDGET');
  }
  const hasCancellation = Object.prototype.hasOwnProperty.call(value, 'cancellation');
  if (hasCancellation && value.cancellation === undefined) {
    throw new Error('JOY_AGENT_INVALID_RUN_BUDGET');
  }
  const budget = parseJoyAgentRunBudget(value.budget);
  const deadlineAtMs = value.startedAtMs + budget.maxWallTimeMs;
  if (
    !Number.isSafeInteger(deadlineAtMs) ||
    value.deadlineAtMs !== deadlineAtMs ||
    value.lastDecisionAtMs < value.startedAtMs ||
    value.lastDecisionAtMs > deadlineAtMs ||
    !isRecord(value.usage) ||
    !hasExactKeys(value.usage, ['toolSteps', 'outputBytes', 'repairAttempts']) ||
    !isSafeNonNegativeInteger(value.usage.toolSteps) ||
    value.usage.toolSteps > budget.maxToolSteps ||
    !isSafeNonNegativeInteger(value.usage.outputBytes) ||
    value.usage.outputBytes > budget.maxOutputBytes ||
    !isSafeNonNegativeInteger(value.usage.repairAttempts) ||
    value.usage.repairAttempts > budget.maxRepairAttempts
  ) {
    throw new Error('JOY_AGENT_INVALID_RUN_BUDGET');
  }
  const cancellation = hasCancellation
    ? parseJoyAgentRunBudgetCancellation(value.cancellation)
    : undefined;
  if (cancellation === undefined && value.lastDecisionAtMs >= deadlineAtMs)
    throw new Error('JOY_AGENT_INVALID_RUN_BUDGET');
  if (cancellation !== undefined) {
    const reasonMatchesUsage =
      (cancellation.reason === 'tool-steps-exhausted' &&
        value.usage.toolSteps === budget.maxToolSteps) ||
      // An output-bytes cancellation is latched when the *next* chunk would
      // exceed the allowance; the rejected bytes are never charged, so usage
      // can hold any value at or below the cap (the > cap case already threw).
      (cancellation.reason === 'output-bytes-exhausted' &&
        value.usage.outputBytes <= budget.maxOutputBytes) ||
      (cancellation.reason === 'repair-attempts-exhausted' &&
        value.usage.repairAttempts === budget.maxRepairAttempts) ||
      (cancellation.reason === 'wall-time-exhausted' && cancellation.atMs === deadlineAtMs) ||
      cancellation.reason === 'externally-cancelled';
    if (
      cancellation.atMs !== value.lastDecisionAtMs ||
      cancellation.atMs < value.startedAtMs ||
      cancellation.atMs > deadlineAtMs ||
      !reasonMatchesUsage
    ) {
      throw new Error('JOY_AGENT_INVALID_RUN_BUDGET');
    }
  }
  return createState(
    budget,
    value.startedAtMs,
    deadlineAtMs,
    value.lastDecisionAtMs,
    {
      toolSteps: value.usage.toolSteps,
      outputBytes: value.usage.outputBytes,
      repairAttempts: value.usage.repairAttempts,
    },
    cancellation,
  );
}

export function consumeJoyAgentRunBudget(
  state: unknown,
  action: unknown,
): JoyAgentRunBudgetDecision {
  const parsedState = parseJoyAgentRunBudgetState(state);
  const parsedAction = parseJoyAgentRunBudgetAction(action);
  if (parsedAction.atMs < parsedState.lastDecisionAtMs)
    throw new Error('JOY_AGENT_INVALID_RUN_BUDGET');
  if (parsedState.cancellation !== undefined)
    return { kind: 'cancel', reason: parsedState.cancellation.reason, state: parsedState };
  // A timer may wake after the deadline. Record expiry at the immutable
  // deadline itself so the latched state remains valid and reproducible.
  if (parsedAction.atMs >= parsedState.deadlineAtMs)
    return cancel(parsedState, 'wall-time-exhausted', parsedState.deadlineAtMs);
  if (parsedAction.kind === 'cancel')
    return cancel(parsedState, 'externally-cancelled', parsedAction.atMs);
  if (parsedAction.kind === 'check') {
    return {
      kind: 'continue',
      state: createState(
        parsedState.budget,
        parsedState.startedAtMs,
        parsedState.deadlineAtMs,
        parsedAction.atMs,
        parsedState.usage,
      ),
    };
  }
  if (parsedAction.kind === 'output-bytes') {
    if (parsedState.usage.outputBytes + parsedAction.bytes > parsedState.budget.maxOutputBytes)
      return cancel(parsedState, 'output-bytes-exhausted', parsedAction.atMs);
    return {
      kind: 'continue',
      state: createState(
        parsedState.budget,
        parsedState.startedAtMs,
        parsedState.deadlineAtMs,
        parsedAction.atMs,
        { ...parsedState.usage, outputBytes: parsedState.usage.outputBytes + parsedAction.bytes },
      ),
    };
  }
  if (parsedAction.kind === 'repair-attempt') {
    if (parsedState.usage.repairAttempts >= parsedState.budget.maxRepairAttempts)
      return cancel(parsedState, 'repair-attempts-exhausted', parsedAction.atMs);
    return {
      kind: 'continue',
      state: createState(
        parsedState.budget,
        parsedState.startedAtMs,
        parsedState.deadlineAtMs,
        parsedAction.atMs,
        { ...parsedState.usage, repairAttempts: parsedState.usage.repairAttempts + 1 },
      ),
    };
  }
  if (parsedState.usage.toolSteps >= parsedState.budget.maxToolSteps)
    return cancel(parsedState, 'tool-steps-exhausted', parsedAction.atMs);
  return {
    kind: 'continue',
    state: createState(
      parsedState.budget,
      parsedState.startedAtMs,
      parsedState.deadlineAtMs,
      parsedAction.atMs,
      { ...parsedState.usage, toolSteps: parsedState.usage.toolSteps + 1 },
    ),
  };
}

function cancel(
  state: JoyAgentRunBudgetStateV1,
  reason: JoyAgentRunBudgetCancellationReason,
  atMs: number,
): JoyAgentRunBudgetDecision {
  const next = createState(state.budget, state.startedAtMs, state.deadlineAtMs, atMs, state.usage, {
    reason,
    atMs,
  });
  return { kind: 'cancel', reason, state: next };
}

function parseJoyAgentRunBudgetAction(value: unknown): JoyAgentRunBudgetAction {
  if (!isRecord(value) || !isSafeNonNegativeInteger(value.atMs))
    throw new Error('JOY_AGENT_INVALID_RUN_BUDGET');
  if (value.kind === 'tool-step' && hasExactKeys(value, ['kind', 'atMs']))
    return { kind: 'tool-step', atMs: value.atMs };
  if (
    value.kind === 'output-bytes' &&
    hasExactKeys(value, ['kind', 'bytes', 'atMs']) &&
    isSafeNonNegativeInteger(value.bytes)
  ) {
    return { kind: 'output-bytes', bytes: value.bytes, atMs: value.atMs };
  }
  if (value.kind === 'repair-attempt' && hasExactKeys(value, ['kind', 'atMs']))
    return { kind: 'repair-attempt', atMs: value.atMs };
  if (value.kind === 'cancel' && hasExactKeys(value, ['kind', 'atMs']))
    return { kind: 'cancel', atMs: value.atMs };
  if (value.kind === 'check' && hasExactKeys(value, ['kind', 'atMs']))
    return { kind: 'check', atMs: value.atMs };
  throw new Error('JOY_AGENT_INVALID_RUN_BUDGET');
}

function parseJoyAgentRunBudgetCancellation(value: unknown): JoyAgentRunBudgetCancellation {
  if (
    !isRecord(value) ||
    !hasExactKeys(value, ['reason', 'atMs']) ||
    !isSafeNonNegativeInteger(value.atMs) ||
    ![
      'tool-steps-exhausted',
      'output-bytes-exhausted',
      'repair-attempts-exhausted',
      'externally-cancelled',
      'wall-time-exhausted',
    ].includes(value.reason as string)
  ) {
    throw new Error('JOY_AGENT_INVALID_RUN_BUDGET');
  }
  return { reason: value.reason as JoyAgentRunBudgetCancellationReason, atMs: value.atMs };
}

function createState(
  budget: JoyAgentRunBudgetV1,
  startedAtMs: number,
  deadlineAtMs: number,
  lastDecisionAtMs: number,
  usage: JoyAgentRunBudgetStateV1['usage'],
  cancellation?: JoyAgentRunBudgetCancellation,
): JoyAgentRunBudgetStateV1 {
  const next = {
    version: JOY_AGENT_RUN_BUDGET_VERSION,
    budget,
    startedAtMs,
    deadlineAtMs,
    lastDecisionAtMs,
    usage: Object.freeze({ ...usage }),
    ...(cancellation === undefined ? {} : { cancellation: Object.freeze({ ...cancellation }) }),
  };
  return Object.freeze(next);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function hasExactKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  return (
    Object.keys(value).length === keys.length &&
    Object.keys(value).every((key) => keys.includes(key))
  );
}

function isSafeNonNegativeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function isSafePositiveInteger(value: unknown): value is number {
  return isSafeNonNegativeInteger(value) && value > 0;
}

export interface JoyAgentRunFence {
  readonly runId: string;
  readonly expectedRevision: string;
  readonly allowedStates: readonly ('running' | 'queued' | 'ready' | 'prepared')[];
}

export function isJoyAgentRunFenceValid(
  fence: JoyAgentRunFence,
  actual: {
    readonly runId: string;
    readonly revision: string;
    readonly jobState: string;
    readonly aborted?: boolean;
  },
): boolean {
  return (
    actual.aborted !== true &&
    actual.runId === fence.runId &&
    actual.revision === fence.expectedRevision &&
    fence.allowedStates.includes(actual.jobState as JoyAgentRunFence['allowedStates'][number])
  );
}

export function remainingJoyAgentRunBudgetMs(
  state: JoyAgentRunBudgetStateV1,
  atMs: number,
): number {
  const parsed = parseJoyAgentRunBudgetState(state);
  if (!isSafeNonNegativeInteger(atMs) || atMs < parsed.lastDecisionAtMs) {
    throw new Error('JOY_AGENT_INVALID_RUN_BUDGET');
  }
  if (parsed.cancellation !== undefined) return 0;
  return Math.max(0, parsed.deadlineAtMs - atMs);
}

export function computeEffectiveStageDeadlineMs(
  state: JoyAgentRunBudgetStateV1,
  stageLimitMs: number,
  atMs: number,
): number {
  const remaining = remainingJoyAgentRunBudgetMs(state, atMs);
  if (!Number.isFinite(stageLimitMs) || stageLimitMs <= 0) return remaining;
  return Math.max(0, Math.min(Math.floor(stageLimitMs), remaining));
}

export type JoyAgentSlotReservationDecision =
  | {
      readonly kind: 'continue';
      readonly grantedSlots: number;
      readonly remainingMs: number;
      readonly state: JoyAgentRunBudgetStateV1;
    }
  | {
      readonly kind: 'cancel';
      readonly reason: JoyAgentRunBudgetCancellationReason;
      readonly errorCode: 'BUDGET_EXHAUSTED' | 'TOOL_CALL_LIMIT_EXCEEDED';
      readonly grantedSlots: 0;
      readonly remainingMs: number;
      readonly state: JoyAgentRunBudgetStateV1;
    };

/**
 * Atomically reserve `count` tool slots before dispatching any handler in a
 * parallel or batched turn. Rejects all requested slots if remaining budget
 * cannot cover `count`.
 */
export function reserveJoyAgentRunBudgetToolSlots(
  state: unknown,
  count: number,
  atMs: number,
): JoyAgentSlotReservationDecision {
  const parsedState = parseJoyAgentRunBudgetState(state);
  if (!isSafePositiveInteger(atMs < 0 ? -1 : atMs) && !isSafeNonNegativeInteger(atMs)) {
    throw new Error('JOY_AGENT_INVALID_RUN_BUDGET');
  }
  if (!isSafePositiveInteger(count) || atMs < parsedState.lastDecisionAtMs) {
    throw new Error('JOY_AGENT_INVALID_RUN_BUDGET');
  }
  if (parsedState.cancellation !== undefined) {
    return {
      kind: 'cancel',
      reason: parsedState.cancellation.reason,
      errorCode: 'BUDGET_EXHAUSTED',
      grantedSlots: 0,
      remainingMs: 0,
      state: parsedState,
    };
  }
  if (atMs >= parsedState.deadlineAtMs) {
    const expired = cancel(parsedState, 'wall-time-exhausted', parsedState.deadlineAtMs);
    return {
      kind: 'cancel',
      reason: 'wall-time-exhausted',
      errorCode: 'BUDGET_EXHAUSTED',
      grantedSlots: 0,
      remainingMs: 0,
      state: expired.state,
    };
  }
  const remainingMs = Math.max(0, parsedState.deadlineAtMs - atMs);
  if (parsedState.usage.toolSteps + count > parsedState.budget.maxToolSteps) {
    const exhausted = createState(
      parsedState.budget,
      parsedState.startedAtMs,
      parsedState.deadlineAtMs,
      atMs,
      { ...parsedState.usage, toolSteps: parsedState.budget.maxToolSteps },
      { reason: 'tool-steps-exhausted', atMs },
    );
    return {
      kind: 'cancel',
      reason: 'tool-steps-exhausted',
      errorCode: 'TOOL_CALL_LIMIT_EXCEEDED',
      grantedSlots: 0,
      remainingMs,
      state: exhausted,
    };
  }
  const nextState = createState(
    parsedState.budget,
    parsedState.startedAtMs,
    parsedState.deadlineAtMs,
    atMs,
    { ...parsedState.usage, toolSteps: parsedState.usage.toolSteps + count },
  );
  return {
    kind: 'continue',
    grantedSlots: count,
    remainingMs,
    state: nextState,
  };
}

export class JoyAgentRunBudgetExhaustedError extends Error {
  readonly code: 'BUDGET_EXHAUSTED' | 'TOOL_CALL_LIMIT_EXCEEDED';
  readonly reason: JoyAgentRunBudgetCancellationReason;

  constructor(
    code: 'BUDGET_EXHAUSTED' | 'TOOL_CALL_LIMIT_EXCEEDED',
    reason: JoyAgentRunBudgetCancellationReason,
  ) {
    super(`${code}: ${reason}`);
    this.name = 'JoyAgentRunBudgetExhaustedError';
    this.code = code;
    this.reason = reason;
  }
}

export function createJoyAgentRunBudgetLedger(
  budget: JoyAgentRunBudgetV1,
  startedAtMs: number,
  now: () => number = () => Date.now(),
) {
  let current = createJoyAgentRunBudgetState(budget, startedAtMs);
  const monotonicAt = (): number => Math.max(current.lastDecisionAtMs, Math.floor(now()));
  return {
    get state(): JoyAgentRunBudgetStateV1 {
      return current;
    },
    remainingMs(): number {
      return remainingJoyAgentRunBudgetMs(current, monotonicAt());
    },
    effectiveStageDeadlineMs(stageLimitMs: number): number {
      return computeEffectiveStageDeadlineMs(current, stageLimitMs, monotonicAt());
    },
    reserveToolSlots(
      count = 1,
      stageLimitMs?: number,
    ): { readonly remainingMs: number; readonly stageDeadlineMs: number } {
      const atMs = monotonicAt();
      const decision = reserveJoyAgentRunBudgetToolSlots(current, count, atMs);
      current = decision.state;
      if (decision.kind === 'cancel') {
        throw new JoyAgentRunBudgetExhaustedError(decision.errorCode, decision.reason);
      }
      const stageDeadlineMs =
        stageLimitMs === undefined || !Number.isFinite(stageLimitMs) || stageLimitMs <= 0
          ? decision.remainingMs
          : Math.max(1, Math.min(Math.floor(stageLimitMs), decision.remainingMs));
      return { remainingMs: decision.remainingMs, stageDeadlineMs };
    },
    cancel(): JoyAgentRunBudgetStateV1 {
      const decision = consumeJoyAgentRunBudget(current, { kind: 'cancel', atMs: monotonicAt() });
      current = decision.state;
      return current;
    },
  };
}
