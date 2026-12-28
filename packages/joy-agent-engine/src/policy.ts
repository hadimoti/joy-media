import type { JoyAgentErrorCode, JoyAgentUsageAccuracy } from './contracts.js';

/** Versioned unified engine policy schema version (6B.1-03). */
export const JOY_AGENT_POLICY_VERSION = 2 as const;

export const JOY_AGENT_ADAPTER_KINDS = [
  'chat-completions',
  'anthropic-messages',
  'chatgpt-responses',
  'local-loopback',
  'strata-local',
] as const;
export type JoyAgentAdapterKind = (typeof JOY_AGENT_ADAPTER_KINDS)[number];

/** Hard upper bound when a `strata-local` model advertises a higher output-token cap. */
export const STRATA_LOCAL_HARD_MAX_OUTPUT_TOKENS = 32_768 as const;

/** Per-adapter max output token ceilings applied when clamping `maxOutputTokensPerResponse`. */
export const JOY_AGENT_ADAPTER_OUTPUT_TOKEN_CEILINGS: Readonly<
  Record<JoyAgentAdapterKind, number>
> = Object.freeze({
  'chat-completions': 16_384,
  'anthropic-messages': 8_192,
  'chatgpt-responses': 16_384,
  'local-loopback': 4_096,
  'strata-local': 16_384,
});

/** Explicit 6-class permission model keeping local inspection, local generation, uploads, network, remote generation, and edits distinct. */
export const JOY_AGENT_PERMISSION_CLASSES = [
  'local-read',
  'local-generation',
  'upload',
  'network',
  'generation',
  'edit',
] as const;
export type JoyAgentPermissionClass = (typeof JOY_AGENT_PERMISSION_CLASSES)[number];

export const JOY_AGENT_EXECUTION_MODES = [
  'suggest-only',
  'preview-and-approve',
  'auto-apply-low-risk',
  'full-auto-limited',
] as const;
export type JoyAgentExecutionMode = (typeof JOY_AGENT_EXECUTION_MODES)[number];

export interface JoyAgentBudgetPolicy {
  readonly version: typeof JOY_AGENT_POLICY_VERSION;
  readonly maxExchanges: number;
  readonly maxToolCalls: number;
  readonly maxConcurrentReads: number;
  readonly maxOutputTokensPerResponse: number;
  readonly activeTimeMs: number;
  readonly idleTimeoutMs: number;
  readonly approvalTimeoutMs: number;
  readonly maxOperations: number;
  readonly probeTimeMs: number;
  readonly contextBytes: number;
  readonly toolPayloadBytes: number;
  readonly providerResponseBytes: number;
  readonly maxRetries: number;
  readonly maxCompactions: number;
  readonly maxSubtasks: number;
  readonly maxTotalTokens: number;
  readonly maxCumulativeBytes: number;
  readonly maxCostMicrodollars: number;
}

export type JoyAgentBudgetPolicyInput = Partial<Omit<JoyAgentBudgetPolicy, 'version'>>;

export interface ResolveJoyAgentPolicyOptions {
  readonly adapter?: JoyAgentAdapterKind | undefined;
  /** Optional model-advertised max output token cap (allows `strata-local` to scale up to `32_768`). */
  readonly modelMaxOutputTokens?: number | undefined;
}

export const DEFAULT_JOY_AGENT_POLICY: JoyAgentBudgetPolicy = Object.freeze({
  version: JOY_AGENT_POLICY_VERSION,
  maxExchanges: 32,
  maxToolCalls: 64,
  maxConcurrentReads: 2,
  maxOutputTokensPerResponse: 16_384,
  activeTimeMs: 300_000,
  idleTimeoutMs: 90_000,
  approvalTimeoutMs: 300_000,
  maxOperations: 32,
  probeTimeMs: 15_000,
  contextBytes: 524_288,
  toolPayloadBytes: 65_536,
  providerResponseBytes: 2_097_152,
  maxRetries: 3,
  maxCompactions: 4,
  maxSubtasks: 8,
  maxTotalTokens: 256_000,
  maxCumulativeBytes: 8_388_608,
  maxCostMicrodollars: 5_000_000,
});

/**
 * Hard safety ceilings for v2 policy overrides.
 * `maxExchanges` may be overridden up to 64 while cumulative byte, token, cost,
 * and retry ceilings remain strictly bounded.
 */
export const CEILING_JOY_AGENT_POLICY: JoyAgentBudgetPolicy = Object.freeze({
  version: JOY_AGENT_POLICY_VERSION,
  maxExchanges: 64,
  maxToolCalls: 128,
  maxConcurrentReads: 4,
  maxOutputTokensPerResponse: 16_384,
  activeTimeMs: 600_000,
  idleTimeoutMs: 180_000,
  approvalTimeoutMs: 1_800_000,
  maxOperations: 32,
  probeTimeMs: 30_000,
  contextBytes: 524_288,
  toolPayloadBytes: 65_536,
  providerResponseBytes: 2_097_152,
  maxRetries: 3,
  maxCompactions: 4,
  maxSubtasks: 8,
  maxTotalTokens: 256_000,
  maxCumulativeBytes: 8_388_608,
  maxCostMicrodollars: 5_000_000,
});

const ZERO_ALLOWED_KEYS = new Set<keyof Omit<JoyAgentBudgetPolicy, 'version'>>([
  'maxRetries',
  'maxCompactions',
  'maxSubtasks',
  'maxCostMicrodollars',
]);

function resolveIntegerBound(
  requested: number | undefined,
  fallback: number,
  ceiling: number,
  allowZero: boolean,
): number {
  const min = allowZero ? 0 : 1;
  if (
    typeof requested !== 'number' ||
    !Number.isFinite(requested) ||
    !Number.isInteger(requested) ||
    requested < min
  ) {
    return Math.min(fallback, ceiling);
  }
  return Math.min(requested, ceiling);
}

/**
 * Computes the effective max output token ceiling for an adapter, honoring an
 * optional model-advertised cap (expanding `strata-local` up to `32_768`).
 */
export function adapterOutputTokenCeiling(
  adapter: JoyAgentAdapterKind,
  modelMaxOutputTokens?: number,
): number {
  const baseCeiling = JOY_AGENT_ADAPTER_OUTPUT_TOKEN_CEILINGS[adapter];
  if (
    typeof modelMaxOutputTokens !== 'number' ||
    !Number.isFinite(modelMaxOutputTokens) ||
    !Number.isInteger(modelMaxOutputTokens) ||
    modelMaxOutputTokens < 1
  ) {
    return baseCeiling;
  }
  if (adapter === 'strata-local') {
    return Math.min(modelMaxOutputTokens, STRATA_LOCAL_HARD_MAX_OUTPUT_TOKENS);
  }
  return Math.min(baseCeiling, modelMaxOutputTokens);
}

/** Clamps a response output-token limit to the specified adapter's ceiling. */
export function clampOutputTokensForAdapter(
  requested: number | undefined,
  adapter: JoyAgentAdapterKind,
  modelMaxOutputTokens?: number,
): number {
  const effectiveCeiling = adapterOutputTokenCeiling(adapter, modelMaxOutputTokens);
  const boundCeiling =
    adapter === 'strata-local'
      ? effectiveCeiling
      : Math.min(CEILING_JOY_AGENT_POLICY.maxOutputTokensPerResponse, effectiveCeiling);
  return resolveIntegerBound(
    requested,
    DEFAULT_JOY_AGENT_POLICY.maxOutputTokensPerResponse,
    boundCeiling,
    false,
  );
}

/**
 * Resolves a v2 budget policy by applying valid requested overrides up to
 * `CEILING_JOY_AGENT_POLICY` and per-adapter output token ceilings.
 */
export function resolveJoyAgentPolicy(
  requested?: JoyAgentBudgetPolicyInput,
  options?: ResolveJoyAgentPolicyOptions,
): JoyAgentBudgetPolicy {
  const candidate = requested ?? {};
  const keys = Object.keys(DEFAULT_JOY_AGENT_POLICY).filter(
    (key): key is keyof Omit<JoyAgentBudgetPolicy, 'version'> => key !== 'version',
  );
  const resolved: Record<string, number> = { version: JOY_AGENT_POLICY_VERSION };
  for (const key of keys) {
    resolved[key] = resolveIntegerBound(
      candidate[key],
      DEFAULT_JOY_AGENT_POLICY[key],
      CEILING_JOY_AGENT_POLICY[key],
      ZERO_ALLOWED_KEYS.has(key),
    );
  }
  if (options?.adapter !== undefined) {
    resolved.maxOutputTokensPerResponse = clampOutputTokensForAdapter(
      candidate.maxOutputTokensPerResponse,
      options.adapter,
      options.modelMaxOutputTokens,
    );
  }
  resolved.idleTimeoutMs = Math.min(resolved.idleTimeoutMs!, resolved.activeTimeMs!);
  return Object.freeze(resolved as unknown as JoyAgentBudgetPolicy);
}

export type JoyAgentPolicyErrorCode = Extract<
  JoyAgentErrorCode,
  | 'JOY_AGENT_BUDGET_EXHAUSTED'
  | 'JOY_AGENT_IDLE_TIMEOUT'
  | 'JOY_AGENT_APPROVAL_EXPIRED'
  | 'JOY_AGENT_PERMISSION_DENIED'
  | 'TOOL_CALL_LIMIT_EXCEEDED'
>;

export class JoyAgentPolicyError extends Error {
  readonly code: JoyAgentPolicyErrorCode;
  readonly reason: string;

  constructor(code: JoyAgentPolicyErrorCode, reason: string) {
    super(`${code}: ${reason}`);
    this.name = 'JoyAgentPolicyError';
    this.code = code;
    this.reason = reason;
  }
}

export interface JoyAgentBudgetUsageInput {
  readonly accuracy: JoyAgentUsageAccuracy;
  readonly inputTokens?: number | undefined;
  readonly outputTokens?: number | undefined;
  readonly totalTokens?: number | undefined;
}

export type JoyAgentPublicUsage =
  | {
      readonly accuracy: 'measured' | 'estimated';
      readonly inputTokens: number;
      readonly outputTokens: number;
      readonly totalTokens: number;
    }
  | {
      readonly accuracy: 'unknown';
    };

export interface JoyAgentBudgetDelta {
  readonly exchanges?: number | undefined;
  readonly toolCalls?: number | undefined;
  readonly retries?: number | undefined;
  readonly compactions?: number | undefined;
  readonly bytes?: number | undefined;
  readonly costMicrodollars?: number | undefined;
  readonly usage?: JoyAgentBudgetUsageInput | undefined;
}

export interface JoyAgentApprovalClockState {
  readonly pending: boolean;
  readonly approvalId?: string | undefined;
  readonly startedAtMs?: number | undefined;
  readonly expiresAtMs?: number | undefined;
  readonly timeoutMs?: number | undefined;
  readonly remainingMs: number;
  readonly expired: boolean;
}

export interface JoyAgentApprovalResolution {
  readonly status: 'approved' | 'denied';
  readonly approvalId: string;
  readonly waitedMs: number;
}

/**
 * Independent wall-clock approval timer. Approval waiting never consumes the
 * active execution clock, and approvals expire cleanly on wall-clock time.
 */
export class JoyAgentApprovalClock {
  private readonly now: () => number;
  private readonly defaultTimeoutMs: number;
  private pendingApproval:
    | {
        readonly approvalId: string;
        readonly startedAtMs: number;
        readonly timeoutMs: number;
        readonly expiresAtMs: number;
      }
    | undefined;

  constructor(options?: {
    readonly defaultTimeoutMs?: number | undefined;
    readonly now?: (() => number) | undefined;
  }) {
    this.now = options?.now ?? (() => Date.now());
    this.defaultTimeoutMs = resolveIntegerBound(
      options?.defaultTimeoutMs,
      DEFAULT_JOY_AGENT_POLICY.approvalTimeoutMs,
      CEILING_JOY_AGENT_POLICY.approvalTimeoutMs,
      false,
    );
  }

  isPending(): boolean {
    return this.pendingApproval !== undefined;
  }

  begin(
    approvalId: string,
    options?: { readonly timeoutMs?: number | undefined; readonly atMs?: number | undefined },
  ): JoyAgentApprovalClockState {
    if (approvalId.trim().length === 0) {
      throw new JoyAgentPolicyError('JOY_AGENT_APPROVAL_EXPIRED', 'invalid-approval-id');
    }
    const atMs = options?.atMs ?? this.now();
    const timeoutMs = resolveIntegerBound(
      options?.timeoutMs,
      this.defaultTimeoutMs,
      CEILING_JOY_AGENT_POLICY.approvalTimeoutMs,
      false,
    );
    this.pendingApproval = {
      approvalId,
      startedAtMs: atMs,
      timeoutMs,
      expiresAtMs: atMs + timeoutMs,
    };
    return this.check(atMs);
  }

  check(atMs?: number): JoyAgentApprovalClockState {
    const pending = this.pendingApproval;
    if (pending === undefined) {
      return Object.freeze({ pending: false, remainingMs: 0, expired: false });
    }
    const nowMs = Math.max(pending.startedAtMs, atMs ?? this.now());
    const remainingMs = Math.max(0, pending.expiresAtMs - nowMs);
    const expired = nowMs >= pending.expiresAtMs;
    return Object.freeze({
      pending: true,
      approvalId: pending.approvalId,
      startedAtMs: pending.startedAtMs,
      expiresAtMs: pending.expiresAtMs,
      timeoutMs: pending.timeoutMs,
      remainingMs,
      expired,
    });
  }

  resolve(
    approvalId: string,
    decision: 'approved' | 'denied',
    atMs?: number,
  ): JoyAgentApprovalResolution {
    const pending = this.pendingApproval;
    if (pending === undefined || pending.approvalId !== approvalId) {
      throw new JoyAgentPolicyError('JOY_AGENT_APPROVAL_EXPIRED', 'approval-not-pending');
    }
    const nowMs = Math.max(pending.startedAtMs, atMs ?? this.now());
    this.pendingApproval = undefined;
    if (nowMs >= pending.expiresAtMs) {
      throw new JoyAgentPolicyError('JOY_AGENT_APPROVAL_EXPIRED', 'approval-expired');
    }
    return Object.freeze({
      status: decision,
      approvalId: pending.approvalId,
      waitedMs: Math.max(0, nowMs - pending.startedAtMs),
    });
  }

  cancel(): void {
    this.pendingApproval = undefined;
  }
}

export interface JoyAgentBudgetLedgerSnapshot {
  readonly policyVersion: typeof JOY_AGENT_POLICY_VERSION;
  readonly exchanges: number;
  readonly toolCalls: number;
  readonly retries: number;
  readonly compactions: number;
  readonly subtasks: number;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly totalTokens: number;
  readonly cumulativeBytes: number;
  readonly costMicrodollars: number;
  readonly activeTimeMs: number;
  readonly lastProgressAtMs: number;
  readonly usageAccuracy: JoyAgentUsageAccuracy;
  readonly awaitingApproval: boolean;
  readonly approvalExpiresAtMs?: number | undefined;
  readonly approvalRemainingMs: number;
  readonly remainingActiveTimeMs: number;
}

export interface JoyAgentBudgetLedgerOptions {
  readonly policy?: JoyAgentBudgetPolicy | JoyAgentBudgetPolicyInput | undefined;
  readonly adapter?: JoyAgentAdapterKind | undefined;
  readonly startedAtMs?: number | undefined;
  readonly now?: (() => number) | undefined;
}

function nonNegativeInt(value: number | undefined, field: string): number {
  if (value === undefined) return 0;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw new JoyAgentPolicyError('JOY_AGENT_BUDGET_EXHAUSTED', `invalid-${field}`);
  }
  return value;
}

/**
 * Host-neutral cumulative budget ledger for a JOY agent run.
 * Retries, compactions, and subtasks all accumulate into the same totals, and
 * approval waits pause the active execution and idle clocks while ticking their
 * own independent expiring wall-clock timer.
 */
export class JoyAgentBudgetLedger {
  readonly policy: JoyAgentBudgetPolicy;
  private readonly now: () => number;
  private readonly approvalClock: JoyAgentApprovalClock;
  private exchanges = 0;
  private toolCalls = 0;
  private retries = 0;
  private compactions = 0;
  private subtasks = 0;
  private inputTokens = 0;
  private outputTokens = 0;
  private totalTokens = 0;
  private cumulativeBytes = 0;
  private costMicrodollars = 0;
  private activeTimeMs = 0;
  private lastClockAtMs: number;
  private lastProgressAtMs: number;
  private lastMonotonicNowMs: number;
  private usageAccuracy: JoyAgentUsageAccuracy = 'unknown';
  private hasUsageObservation = false;

  constructor(options?: JoyAgentBudgetLedgerOptions) {
    this.policy = resolveJoyAgentPolicy(options?.policy, { adapter: options?.adapter });
    this.now = options?.now ?? (() => Date.now());
    const startedAtMs = options?.startedAtMs ?? this.now();
    this.lastClockAtMs = startedAtMs;
    this.lastProgressAtMs = startedAtMs;
    this.lastMonotonicNowMs = startedAtMs;
    this.approvalClock = new JoyAgentApprovalClock({
      defaultTimeoutMs: this.policy.approvalTimeoutMs,
      now: this.now,
    });
  }

  private monotonicNow(atMs?: number): number {
    const candidate = atMs ?? this.now();
    if (candidate > this.lastMonotonicNowMs) {
      this.lastMonotonicNowMs = candidate;
    }
    return this.lastMonotonicNowMs;
  }

  private advanceActiveClock(atMs?: number): number {
    const nowMs = this.monotonicNow(atMs);
    if (!this.approvalClock.isPending()) {
      this.activeTimeMs += Math.max(0, nowMs - this.lastClockAtMs);
      this.lastClockAtMs = nowMs;
    }
    return nowMs;
  }

  /** Verifies active execution time, idle timeout, and expiring approval clock. */
  checkTimers(atMs?: number): void {
    const nowMs = this.advanceActiveClock(atMs);
    if (this.approvalClock.isPending()) {
      const approval = this.approvalClock.check(nowMs);
      if (approval.expired) {
        throw new JoyAgentPolicyError('JOY_AGENT_APPROVAL_EXPIRED', 'approval-expired');
      }
      return;
    }
    if (this.activeTimeMs > this.policy.activeTimeMs) {
      throw new JoyAgentPolicyError('JOY_AGENT_BUDGET_EXHAUSTED', 'active-time-exhausted');
    }
    if (nowMs - this.lastProgressAtMs > this.policy.idleTimeoutMs) {
      throw new JoyAgentPolicyError('JOY_AGENT_IDLE_TIMEOUT', 'idle-timeout-exceeded');
    }
  }

  /** Marks active progress (e.g. streamed tokens) without consuming an exchange slot. */
  recordProgress(atMs?: number): JoyAgentBudgetLedgerSnapshot {
    this.checkTimers(atMs);
    const nowMs = this.monotonicNow(atMs);
    if (!this.approvalClock.isPending()) {
      this.lastProgressAtMs = nowMs;
    }
    return this.snapshot(nowMs);
  }

  private applyUsage(usage: JoyAgentBudgetUsageInput | undefined): void {
    if (usage === undefined) return;
    if (usage.accuracy === 'unknown') {
      this.hasUsageObservation = true;
      this.usageAccuracy = 'unknown';
      return;
    }
    const input = nonNegativeInt(usage.inputTokens, 'inputTokens');
    const output = nonNegativeInt(usage.outputTokens, 'outputTokens');
    const total =
      usage.totalTokens === undefined
        ? input + output
        : nonNegativeInt(usage.totalTokens, 'totalTokens');
    this.inputTokens += input;
    this.outputTokens += output;
    this.totalTokens += total;
    if (!this.hasUsageObservation) {
      this.hasUsageObservation = true;
      this.usageAccuracy = usage.accuracy;
    } else if (this.usageAccuracy === 'measured' && usage.accuracy === 'estimated') {
      this.usageAccuracy = 'estimated';
    }
    // If an earlier observation was 'unknown', cumulative accuracy stays 'unknown'.
  }

  private assertCumulativeTotals(): void {
    if (this.exchanges > this.policy.maxExchanges) {
      throw new JoyAgentPolicyError('JOY_AGENT_BUDGET_EXHAUSTED', 'exchange-limit-exceeded');
    }
    if (this.toolCalls > this.policy.maxToolCalls) {
      throw new JoyAgentPolicyError('TOOL_CALL_LIMIT_EXCEEDED', 'tool-call-limit-exceeded');
    }
    if (this.retries > this.policy.maxRetries) {
      throw new JoyAgentPolicyError('JOY_AGENT_BUDGET_EXHAUSTED', 'retry-limit-exceeded');
    }
    if (this.compactions > this.policy.maxCompactions) {
      throw new JoyAgentPolicyError('JOY_AGENT_BUDGET_EXHAUSTED', 'compaction-limit-exceeded');
    }
    if (this.subtasks > this.policy.maxSubtasks) {
      throw new JoyAgentPolicyError('JOY_AGENT_BUDGET_EXHAUSTED', 'subtask-limit-exceeded');
    }
    if (this.totalTokens > this.policy.maxTotalTokens) {
      throw new JoyAgentPolicyError('JOY_AGENT_BUDGET_EXHAUSTED', 'token-budget-exhausted');
    }
    if (this.cumulativeBytes > this.policy.maxCumulativeBytes) {
      throw new JoyAgentPolicyError('JOY_AGENT_BUDGET_EXHAUSTED', 'byte-budget-exhausted');
    }
    if (this.costMicrodollars > this.policy.maxCostMicrodollars) {
      throw new JoyAgentPolicyError('JOY_AGENT_BUDGET_EXHAUSTED', 'cost-budget-exhausted');
    }
    if (this.activeTimeMs > this.policy.activeTimeMs) {
      throw new JoyAgentPolicyError('JOY_AGENT_BUDGET_EXHAUSTED', 'active-time-exhausted');
    }
  }

  private applyDelta(
    counts: {
      readonly exchanges?: number;
      readonly toolCalls?: number;
      readonly retries?: number;
      readonly compactions?: number;
      readonly subtasks?: number;
    },
    delta: JoyAgentBudgetDelta | undefined,
    atMs?: number,
  ): JoyAgentBudgetLedgerSnapshot {
    if (this.approvalClock.isPending()) {
      const approval = this.approvalClock.check(this.monotonicNow(atMs));
      if (approval.expired) {
        throw new JoyAgentPolicyError('JOY_AGENT_APPROVAL_EXPIRED', 'approval-expired');
      }
      throw new JoyAgentPolicyError('JOY_AGENT_PERMISSION_DENIED', 'awaiting-approval');
    }
    this.checkTimers(atMs);
    const nowMs = this.monotonicNow(atMs);
    this.exchanges += nonNegativeInt(counts.exchanges, 'exchanges');
    this.toolCalls += nonNegativeInt(counts.toolCalls, 'toolCalls');
    this.retries += nonNegativeInt(counts.retries, 'retries');
    this.compactions += nonNegativeInt(counts.compactions, 'compactions');
    this.subtasks += nonNegativeInt(counts.subtasks, 'subtasks');
    this.cumulativeBytes += nonNegativeInt(delta?.bytes, 'bytes');
    this.costMicrodollars += nonNegativeInt(delta?.costMicrodollars, 'costMicrodollars');
    this.applyUsage(delta?.usage);
    this.lastProgressAtMs = nowMs;
    this.assertCumulativeTotals();
    return this.snapshot(nowMs);
  }

  recordExchange(delta?: JoyAgentBudgetDelta, atMs?: number): JoyAgentBudgetLedgerSnapshot {
    return this.applyDelta({ exchanges: delta?.exchanges ?? 1 }, delta, atMs);
  }

  recordToolCall(delta?: JoyAgentBudgetDelta, atMs?: number): JoyAgentBudgetLedgerSnapshot {
    return this.applyDelta({ toolCalls: delta?.toolCalls ?? 1 }, delta, atMs);
  }

  /** Retries count toward retries, exchanges, bytes, tokens, cost, and active time. */
  recordRetry(delta?: JoyAgentBudgetDelta, atMs?: number): JoyAgentBudgetLedgerSnapshot {
    return this.applyDelta(
      { retries: delta?.retries ?? 1, exchanges: delta?.exchanges ?? 1 },
      delta,
      atMs,
    );
  }

  /** Compactions count toward compactions, exchanges, bytes, tokens, cost, and active time. */
  recordCompaction(delta?: JoyAgentBudgetDelta, atMs?: number): JoyAgentBudgetLedgerSnapshot {
    return this.applyDelta(
      { compactions: delta?.compactions ?? 1, exchanges: delta?.exchanges ?? 1 },
      delta,
      atMs,
    );
  }

  /** Subtasks count toward subtasks, exchanges, tool calls, retries, compactions, bytes, tokens, and cost. */
  recordSubtask(delta?: JoyAgentBudgetDelta, atMs?: number): JoyAgentBudgetLedgerSnapshot {
    return this.applyDelta(
      {
        subtasks: 1,
        exchanges: delta?.exchanges ?? 1,
        toolCalls: delta?.toolCalls ?? 0,
        retries: delta?.retries ?? 0,
        compactions: delta?.compactions ?? 0,
      },
      delta,
      atMs,
    );
  }

  /**
   * Pauses the active execution and idle clocks while waiting for human approval
   * and starts an independent wall-clock expiration timer.
   */
  beginApprovalWait(
    approvalId: string,
    options?: { readonly timeoutMs?: number | undefined; readonly atMs?: number | undefined },
  ): JoyAgentApprovalClockState {
    this.checkTimers(options?.atMs);
    const nowMs = this.monotonicNow(options?.atMs);
    return this.approvalClock.begin(approvalId, {
      timeoutMs: options?.timeoutMs,
      atMs: nowMs,
    });
  }

  checkApproval(atMs?: number): JoyAgentApprovalClockState {
    return this.approvalClock.check(this.monotonicNow(atMs));
  }

  /**
   * Resolves a pending approval wait. Throws `JOY_AGENT_APPROVAL_EXPIRED` if the
   * independent approval wall clock has elapsed; otherwise resumes the active
   * clock without charging the approval wait against `activeTimeMs` or `idleTimeoutMs`.
   */
  resolveApprovalWait(
    approvalId: string,
    decision: 'approved' | 'denied',
    atMs?: number,
  ): JoyAgentApprovalResolution {
    const nowMs = this.monotonicNow(atMs);
    const result = this.approvalClock.resolve(approvalId, decision, nowMs);
    this.lastClockAtMs = nowMs;
    this.lastProgressAtMs = nowMs;
    return result;
  }

  /** Returns an honest public usage summary without fabricating zero counters when unknown. */
  toPublicUsage(): JoyAgentPublicUsage {
    if (!this.hasUsageObservation || this.usageAccuracy === 'unknown') {
      return Object.freeze({ accuracy: 'unknown' });
    }
    return Object.freeze({
      accuracy: this.usageAccuracy,
      inputTokens: this.inputTokens,
      outputTokens: this.outputTokens,
      totalTokens: this.totalTokens,
    });
  }

  snapshot(atMs?: number): JoyAgentBudgetLedgerSnapshot {
    const nowMs = this.advanceActiveClock(atMs);
    const approval = this.approvalClock.check(nowMs);
    return Object.freeze({
      policyVersion: this.policy.version,
      exchanges: this.exchanges,
      toolCalls: this.toolCalls,
      retries: this.retries,
      compactions: this.compactions,
      subtasks: this.subtasks,
      inputTokens: this.inputTokens,
      outputTokens: this.outputTokens,
      totalTokens: this.totalTokens,
      cumulativeBytes: this.cumulativeBytes,
      costMicrodollars: this.costMicrodollars,
      activeTimeMs: this.activeTimeMs,
      lastProgressAtMs: this.lastProgressAtMs,
      usageAccuracy: this.usageAccuracy,
      awaitingApproval: approval.pending,
      ...(approval.expiresAtMs === undefined ? {} : { approvalExpiresAtMs: approval.expiresAtMs }),
      approvalRemainingMs: approval.remainingMs,
      remainingActiveTimeMs: Math.max(0, this.policy.activeTimeMs - this.activeTimeMs),
    });
  }
}

export function createJoyAgentBudgetLedger(
  options?: JoyAgentBudgetLedgerOptions,
): JoyAgentBudgetLedger {
  return new JoyAgentBudgetLedger(options);
}

export interface JoyAgentPermissionPolicy {
  readonly version: typeof JOY_AGENT_POLICY_VERSION;
  readonly executionMode: JoyAgentExecutionMode;
  readonly allowedClasses: readonly JoyAgentPermissionClass[];
  readonly approvalRequiredClasses: readonly JoyAgentPermissionClass[];
  readonly privacyMode: 'ask-before-remote' | 'local-only';
}

export interface JoyAgentPermissionDecision {
  readonly permissionClass: JoyAgentPermissionClass;
  readonly executionMode: JoyAgentExecutionMode;
  readonly decision: 'allow' | 'require-approval' | 'deny';
  readonly code?: 'JOY_AGENT_PERMISSION_DENIED' | undefined;
  readonly reason: string;
}

const REMOTE_PERMISSION_CLASSES: ReadonlySet<JoyAgentPermissionClass> = new Set([
  'upload',
  'network',
  'generation',
]);

export const SUGGEST_ONLY_PERMISSION_POLICY: JoyAgentPermissionPolicy = Object.freeze({
  version: JOY_AGENT_POLICY_VERSION,
  executionMode: 'suggest-only',
  allowedClasses: Object.freeze(['local-read'] as const),
  approvalRequiredClasses: Object.freeze([
    'local-generation',
    'upload',
    'network',
    'generation',
    'edit',
  ] as const),
  privacyMode: 'ask-before-remote',
});

export const DEFAULT_PREVIEW_PERMISSION_POLICY: JoyAgentPermissionPolicy = Object.freeze({
  version: JOY_AGENT_POLICY_VERSION,
  executionMode: 'preview-and-approve',
  allowedClasses: Object.freeze([
    'local-read',
    'local-generation',
    'upload',
    'network',
    'generation',
    'edit',
  ] as const),
  approvalRequiredClasses: Object.freeze([
    'local-generation',
    'upload',
    'network',
    'generation',
    'edit',
  ] as const),
  privacyMode: 'ask-before-remote',
});

export function createJoyAgentPermissionPolicy(
  input?: Partial<Omit<JoyAgentPermissionPolicy, 'version'>>,
): JoyAgentPermissionPolicy {
  const mode = input?.executionMode ?? DEFAULT_PREVIEW_PERMISSION_POLICY.executionMode;
  const base =
    mode === 'suggest-only' ? SUGGEST_ONLY_PERMISSION_POLICY : DEFAULT_PREVIEW_PERMISSION_POLICY;
  const allowedClasses = input?.allowedClasses
    ? Object.freeze(
        [...new Set(input.allowedClasses)].filter((item): item is JoyAgentPermissionClass =>
          JOY_AGENT_PERMISSION_CLASSES.includes(item),
        ),
      )
    : base.allowedClasses;
  const approvalRequiredClasses = input?.approvalRequiredClasses
    ? Object.freeze(
        [...new Set(input.approvalRequiredClasses)].filter(
          (item): item is JoyAgentPermissionClass => JOY_AGENT_PERMISSION_CLASSES.includes(item),
        ),
      )
    : base.approvalRequiredClasses;
  return Object.freeze({
    version: JOY_AGENT_POLICY_VERSION,
    executionMode: mode,
    allowedClasses,
    approvalRequiredClasses,
    privacyMode: input?.privacyMode ?? base.privacyMode,
  });
}

export interface JoyAgentPermissionTarget {
  /** True when a local bridge targets an RFC1918 LAN host rather than loopback. */
  readonly isLanBridge?: boolean | undefined;
  /** True when executing the operation sends data off this device. */
  readonly dataLeavesDevice?: boolean | undefined;
}

/**
 * Evaluates a permission request against the 6-class model and execution mode:
 * - `suggest-only` (Suggest) permits inspection (`local-read`) and always denies `edit` and `generation`.
 * - `preview-and-approve` (Preview) always requires explicit approval for `edit` (when allowed) and
 *   keeps `local-read`, `local-generation`, `upload`, `network`, `generation`, and `edit` independently gated.
 * - `local-only` privacy denies all remote-crossing classes (`upload`, `network`, `generation`) and
 *   denies `local-generation` when targeting a LAN bridge (`isLanBridge` or `dataLeavesDevice`).
 */
export function evaluateJoyAgentPermission(
  policy: JoyAgentPermissionPolicy,
  permissionClass: JoyAgentPermissionClass,
  target?: JoyAgentPermissionTarget,
): JoyAgentPermissionDecision {
  if (!JOY_AGENT_PERMISSION_CLASSES.includes(permissionClass)) {
    return Object.freeze({
      permissionClass,
      executionMode: policy.executionMode,
      decision: 'deny',
      code: 'JOY_AGENT_PERMISSION_DENIED',
      reason: 'unknown-permission-class',
    });
  }
  if (policy.executionMode === 'suggest-only') {
    if (permissionClass === 'edit') {
      return Object.freeze({
        permissionClass,
        executionMode: policy.executionMode,
        decision: 'deny',
        code: 'JOY_AGENT_PERMISSION_DENIED',
        reason: 'suggest-only-blocks-edit',
      });
    }
    if (permissionClass === 'generation' || permissionClass === 'local-generation') {
      return Object.freeze({
        permissionClass,
        executionMode: policy.executionMode,
        decision: 'deny',
        code: 'JOY_AGENT_PERMISSION_DENIED',
        reason: 'suggest-only-blocks-generation',
      });
    }
  }
  if (!policy.allowedClasses.includes(permissionClass)) {
    return Object.freeze({
      permissionClass,
      executionMode: policy.executionMode,
      decision: 'deny',
      code: 'JOY_AGENT_PERMISSION_DENIED',
      reason: 'class-not-allowed',
    });
  }
  if (policy.privacyMode === 'local-only') {
    if (REMOTE_PERMISSION_CLASSES.has(permissionClass)) {
      return Object.freeze({
        permissionClass,
        executionMode: policy.executionMode,
        decision: 'deny',
        code: 'JOY_AGENT_PERMISSION_DENIED',
        reason: 'local-only-blocks-remote',
      });
    }
    if (
      permissionClass === 'local-generation' &&
      (target?.isLanBridge === true || target?.dataLeavesDevice === true)
    ) {
      return Object.freeze({
        permissionClass,
        executionMode: policy.executionMode,
        decision: 'deny',
        code: 'JOY_AGENT_PERMISSION_DENIED',
        reason: 'local-only-blocks-lan-generation',
      });
    }
  }
  if (policy.executionMode === 'preview-and-approve' && permissionClass === 'edit') {
    return Object.freeze({
      permissionClass,
      executionMode: policy.executionMode,
      decision: 'require-approval',
      reason: 'preview-requires-approval',
    });
  }
  if (policy.approvalRequiredClasses.includes(permissionClass)) {
    return Object.freeze({
      permissionClass,
      executionMode: policy.executionMode,
      decision: 'require-approval',
      reason: 'class-requires-approval',
    });
  }
  return Object.freeze({
    permissionClass,
    executionMode: policy.executionMode,
    decision: 'allow',
    reason: 'allowed',
  });
}

export function assertJoyAgentPermission(
  policy: JoyAgentPermissionPolicy,
  permissionClass: JoyAgentPermissionClass,
  options?: {
    readonly approved?: boolean | undefined;
    readonly isLanBridge?: boolean | undefined;
    readonly dataLeavesDevice?: boolean | undefined;
  },
): JoyAgentPermissionDecision {
  const result = evaluateJoyAgentPermission(policy, permissionClass, options);
  if (result.decision === 'deny') {
    throw new JoyAgentPolicyError('JOY_AGENT_PERMISSION_DENIED', result.reason);
  }
  if (result.decision === 'require-approval' && options?.approved !== true) {
    throw new JoyAgentPolicyError('JOY_AGENT_PERMISSION_DENIED', result.reason);
  }
  return result;
}

/** Classifies canonical tool/operation names into the 6-class permission model. */
export function classifyPermissionClassByName(toolId: string): JoyAgentPermissionClass | undefined {
  if (toolId.startsWith('read_')) return 'local-read';
  if (toolId.startsWith('local_visual_') || toolId.startsWith('local_generate_')) {
    return 'local-generation';
  }
  if (toolId === 'stock_search' || toolId === 'stock_import' || toolId.startsWith('network_')) {
    return 'network';
  }
  if (toolId.startsWith('generate_')) return 'generation';
  if (
    toolId.startsWith('upload_') ||
    toolId === 'observation_upload' ||
    toolId === 'frame_upload'
  ) {
    return 'upload';
  }
  if (toolId.startsWith('propose_') || toolId === 'submit_plan' || toolId.startsWith('apply_')) {
    return 'edit';
  }
  return undefined;
}
