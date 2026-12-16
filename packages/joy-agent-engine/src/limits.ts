import { DEFAULT_JOY_AGENT_POLICY, type JoyAgentBudgetPolicy } from './policy.js';

export interface JoyAgentLimits {
  readonly maxSteps: number;
  readonly maxToolCalls: number;
  readonly maxConcurrentReads: number;
  readonly maxOperations: number;
  readonly wallTimeMs: number;
  readonly idleTimeoutMs: number;
  readonly approvalTimeoutMs: number;
  readonly probeTimeMs: number;
  readonly contextBytes: number;
  readonly toolPayloadBytes: number;
  readonly providerResponseBytes: number;
  readonly maxOutputTokens: number;
}

/** Projects a resolved v2 policy into the engine's runtime limit view. */
export function joyAgentLimitsFromPolicy(policy: JoyAgentBudgetPolicy): JoyAgentLimits {
  return Object.freeze({
    maxSteps: policy.maxExchanges,
    maxToolCalls: policy.maxToolCalls,
    maxConcurrentReads: policy.maxConcurrentReads,
    maxOperations: policy.maxOperations,
    wallTimeMs: policy.activeTimeMs,
    idleTimeoutMs: policy.idleTimeoutMs,
    approvalTimeoutMs: policy.approvalTimeoutMs,
    probeTimeMs: policy.probeTimeMs,
    contextBytes: policy.contextBytes,
    toolPayloadBytes: policy.toolPayloadBytes,
    providerResponseBytes: policy.providerResponseBytes,
    maxOutputTokens: policy.maxOutputTokensPerResponse,
  });
}

export const DEFAULT_JOY_AGENT_LIMITS: JoyAgentLimits = joyAgentLimitsFromPolicy(
  DEFAULT_JOY_AGENT_POLICY,
);

/**
 * Apply user-selected limits without allowing a session to weaken a JOY
 * safety boundary. Invalid, non-finite, fractional, or non-positive values
 * use the default rather than becoming an accidental unlimited value.
 */
export function clampJoyAgentLimits(
  requested: Partial<JoyAgentLimits> | undefined,
): JoyAgentLimits {
  const candidate = requested ?? {};
  const entries = Object.entries(DEFAULT_JOY_AGENT_LIMITS).map(([key, maximum]) => {
    const requestedValue = candidate[key as keyof JoyAgentLimits];
    const value =
      typeof requestedValue === 'number' &&
      Number.isFinite(requestedValue) &&
      Number.isInteger(requestedValue) &&
      requestedValue > 0
        ? Math.min(requestedValue, maximum)
        : maximum;
    return [key, value] as const;
  });
  return Object.freeze(Object.fromEntries(entries) as JoyAgentLimits);
}
