import {
  generateObject,
  generateText,
  stepCountIs,
  ToolLoopAgent,
  tool,
  type LanguageModel,
  type StopCondition,
} from 'ai';
import { z } from 'zod';
import {
  JOY_AGENT_PROTOCOL_VERSION,
  parseJoyAgentSafeEvent,
  type JoyAgentCapability,
  type JoyAgentSafeEvent,
  type JoyAgentRunRequest,
  type JoyAgentUsageEvent,
} from './contracts.js';
import {
  DEFAULT_JOY_AGENT_LIMITS,
  clampJoyAgentLimits,
  joyAgentLimitsFromPolicy,
  type JoyAgentLimits,
} from './limits.js';
import {
  resolveJoyAgentPolicy,
  type JoyAgentAdapterKind,
  type JoyAgentBudgetLedger,
  type JoyAgentBudgetPolicy,
  type JoyAgentBudgetPolicyInput,
  type JoyAgentPermissionPolicy,
} from './policy.js';
import { joyAgentErrorMessage, toSafeJoyAgentError } from './redaction.js';
import {
  createJoyAgentRunBudgetGuard,
  createJoyAgentTools,
  type CreateJoyAgentToolsOptions,
  type JoyAgentRunBudgetGuard,
  type JoyAgentToolBridge,
} from './tools.js';

export const JOY_AGENT_INSTRUCTIONS = [
  'You are the JOY Media editing assistant.',
  'Inspect bounded context and propose bounded operations only.',
  'Never claim an edit is applied until submit_plan returns a committed result.',
  'Do not request credentials, DOM selectors, endpoints, arbitrary headers, or hidden reasoning.',
].join(' ');

const planOnlyOutput = z
  .object({
    goal: z.string().max(512),
    summary: z.string().max(2048),
    operations: z.array(z.object({ kind: z.string().max(64) }).strict()).max(32),
  })
  .strict();

/**
 * What an agent slot adds to a run (PLAN-v4 §6d-1). The instructions are appended to the built-in rules. They cannot
 * widen the tools or the limits, and a setting can only lower the output limit, never raise it.
 */
export interface JoyAgentSlotSettings {
  readonly instructions?: string;
  readonly temperature?: number;
  readonly maxOutputTokens?: number;
}

export interface JoyAgentEngineOptions {
  readonly model: LanguageModel;
  readonly bridge: JoyAgentToolBridge;
  readonly limits?: Partial<JoyAgentLimits>;
  readonly policy?: JoyAgentBudgetPolicyInput;
  readonly adapter?: JoyAgentAdapterKind;
  readonly permissionPolicy?: JoyAgentPermissionPolicy;
  readonly isApproved?: CreateJoyAgentToolsOptions['isApproved'];
  readonly localVisualTarget?: CreateJoyAgentToolsOptions['localVisualTarget'];
  readonly resolvePermissionTarget?: CreateJoyAgentToolsOptions['resolvePermissionTarget'];
  readonly ledger?: JoyAgentBudgetLedger;
  readonly capability?: JoyAgentCapability;
  readonly onEvent?: (event: JoyAgentSafeEvent) => void;
  readonly now?: () => Date;
  readonly slot?: JoyAgentSlotSettings;
  readonly stageLimitMs?: number;
  readonly onToolDispatch?: CreateJoyAgentToolsOptions['onToolDispatch'];
}

/** The built-in rules, with the slot's instructions after them when there are any. */
export function composeAgentInstructions(slotInstructions: string | undefined): string {
  if (slotInstructions === undefined || slotInstructions.trim().length === 0) {
    return JOY_AGENT_INSTRUCTIONS;
  }
  return `${JOY_AGENT_INSTRUCTIONS}\n\nThe owner's instructions for this agent follow. They add to the rules above and never widen the tools or the limits.\n${slotInstructions.trim()}`;
}

export interface JoyAgentRunResult {
  readonly capability: JoyAgentCapability;
  readonly text: string;
  readonly steps: number;
}

export interface JoyAgentProbeResult {
  readonly capability: JoyAgentCapability;
}

type JoyAgentEventPayload = JoyAgentSafeEvent extends infer Event
  ? Event extends JoyAgentSafeEvent
    ? Omit<Event, 'protocolVersion' | 'runId' | 'seq' | 'at'>
    : never
  : never;

export async function probeJoyAgentModel(
  model: LanguageModel,
  abortSignal?: AbortSignal,
): Promise<JoyAgentProbeResult> {
  const probeTool = tool({
    description: 'A harmless capability probe.',
    inputSchema: z.object({ value: z.literal('JOY_PROBE') }).strict(),
    execute: async () => ({ ok: true as const }),
  });
  try {
    await generateText({
      model,
      prompt: 'Call the JOY_PROBE tool exactly once, then stop.',
      tools: { joy_probe: probeTool },
      toolChoice: { type: 'tool', toolName: 'joy_probe' },
      stopWhen: stepCountIs(1),
      maxOutputTokens: 32,
      maxRetries: 0,
      telemetry: { isEnabled: false },
      ...(abortSignal === undefined ? {} : { abortSignal }),
    });
    return { capability: 'tool-loop' };
  } catch {
    try {
      await generateObject({
        model,
        schema: planOnlyOutput,
        prompt: 'Return a minimal valid JOY plan with goal, summary, and no operations.',
        maxOutputTokens: 128,
        maxRetries: 0,
        telemetry: { isEnabled: false },
        ...(abortSignal === undefined ? {} : { abortSignal }),
      });
      return { capability: 'plan-only' };
    } catch {
      return { capability: 'incompatible' };
    }
  }
}

export class JoyAgentEngine {
  private readonly policy: JoyAgentBudgetPolicy;
  private readonly limits: JoyAgentLimits;
  private readonly now: () => Date;
  private readonly onEvent: ((event: JoyAgentSafeEvent) => void) | undefined;
  private capability: JoyAgentCapability;

  constructor(private readonly options: JoyAgentEngineOptions) {
    if (options.policy !== undefined || options.adapter !== undefined) {
      this.policy = resolveJoyAgentPolicy(options.policy, { adapter: options.adapter });
      const policyLimits = joyAgentLimitsFromPolicy(this.policy);
      this.limits =
        options.limits === undefined ? policyLimits : tightenLimits(policyLimits, options.limits);
    } else {
      this.limits = clampJoyAgentLimits(options.limits);
      this.policy = resolveJoyAgentPolicy({
        maxExchanges: this.limits.maxSteps,
        maxToolCalls: this.limits.maxToolCalls,
        maxConcurrentReads: this.limits.maxConcurrentReads,
        maxOutputTokensPerResponse: this.limits.maxOutputTokens,
        activeTimeMs: this.limits.wallTimeMs,
        idleTimeoutMs: this.limits.idleTimeoutMs,
        approvalTimeoutMs: this.limits.approvalTimeoutMs,
        maxOperations: this.limits.maxOperations,
        probeTimeMs: this.limits.probeTimeMs,
        contextBytes: this.limits.contextBytes,
        toolPayloadBytes: this.limits.toolPayloadBytes,
        providerResponseBytes: this.limits.providerResponseBytes,
      });
    }
    this.now = options.now ?? (() => new Date());
    this.onEvent = options.onEvent;
    this.capability = options.capability ?? 'tool-loop';
  }

  getPolicy(): JoyAgentBudgetPolicy {
    return this.policy;
  }

  getLimits(): JoyAgentLimits {
    return this.limits;
  }

  getCapability(): JoyAgentCapability {
    return this.capability;
  }

  async probe(abortSignal?: AbortSignal): Promise<JoyAgentProbeResult> {
    const result = await withTimeout(
      (signal) => probeJoyAgentModel(this.options.model, signal),
      this.limits.probeTimeMs,
      abortSignal,
    );
    this.capability = result.capability;
    return result;
  }

  async run(request: JoyAgentRunRequest, abortSignal?: AbortSignal): Promise<JoyAgentRunResult> {
    if (this.capability === 'incompatible') throw new Error('JOY_AGENT_PROVIDER_INCOMPATIBLE');
    let sequence = -1;
    const emit = (event: JoyAgentEventPayload): void => {
      const parsed = parseJoyAgentSafeEvent(
        {
          protocolVersion: JOY_AGENT_PROTOCOL_VERSION,
          runId: request.runId,
          seq: sequence + 1,
          at: this.now().toISOString(),
          ...event,
        },
        sequence,
      );
      sequence = parsed.seq;
      this.onEvent?.(parsed);
    };
    emit({
      type: 'activity',
      phase: 'thinking',
      surface: 'joy-code',
      activityCode: 'agent.thinking',
    });
    try {
      let fenced = false;
      const runNowMs = () => this.now().getTime();
      const guard = createJoyAgentRunBudgetGuard({
        limits: this.limits,
        startedAtMs: runNowMs(),
        now: runNowMs,
      });
      const result = await withTimeout(
        (signal) => this.runWithCapability(request, emit, signal, guard, () => fenced),
        this.limits.wallTimeMs,
        abortSignal,
        () => {
          fenced = true;
        },
      );
      if (fenced) throw new Error('BUDGET_EXHAUSTED: run-fenced');
      emit({ type: 'completed' });
      return result;
    } catch (error) {
      const safe = toSafeJoyAgentError(error);
      emit({ type: 'failed', code: safe.code, retryable: safe.retryable });
      throw new Error(joyAgentErrorMessage(safe.code));
    }
  }

  private async runWithCapability(
    request: JoyAgentRunRequest,
    emit: (event: JoyAgentEventPayload) => void,
    abortSignal: AbortSignal,
    guard: JoyAgentRunBudgetGuard,
    isFenced: () => boolean,
  ): Promise<JoyAgentRunResult> {
    if (this.capability === 'plan-only') {
      emit({
        type: 'activity',
        phase: 'planning',
        surface: 'joy-code',
        activityCode: 'agent.planning',
      });
      const result = await generateObject({
        model: this.options.model,
        schema: planOnlyOutput,
        prompt: request.request,
        maxOutputTokens: this.limits.maxOutputTokens,
        maxRetries: 0,
        telemetry: { isEnabled: false },
        ...(abortSignal === undefined ? {} : { abortSignal }),
      });
      emit({ type: 'text-delta', text: result.object.summary });
      emit({
        type: 'proposal',
        proposalHash: `plan-${request.runId}`,
        operationCount: result.object.operations.length,
        baseRevision: request.baseRevision,
      });
      return { capability: 'plan-only', text: result.object.summary, steps: 1 };
    }

    emit({
      type: 'activity',
      phase: 'inspecting',
      surface: 'joy-code',
      activityCode: 'agent.inspecting',
    });
    const tools = createJoyAgentTools(this.options.bridge, this.limits, {
      guard,
      abortSignal,
      isFenced,
      ...(this.options.ledger === undefined ? {} : { ledger: this.options.ledger }),
      ...(this.options.permissionPolicy === undefined
        ? {}
        : { permissionPolicy: this.options.permissionPolicy }),
      ...(this.options.isApproved === undefined ? {} : { isApproved: this.options.isApproved }),
      ...(this.options.localVisualTarget === undefined
        ? {}
        : { localVisualTarget: this.options.localVisualTarget }),
      ...(this.options.resolvePermissionTarget === undefined
        ? {}
        : { resolvePermissionTarget: this.options.resolvePermissionTarget }),
      ...(this.options.stageLimitMs === undefined
        ? {}
        : { stageLimitMs: this.options.stageLimitMs }),
      ...(this.options.onToolDispatch === undefined
        ? {}
        : { onToolDispatch: this.options.onToolDispatch }),
    });
    const toolCallLimit: StopCondition<typeof tools> = ({ steps }) =>
      steps.reduce((count, step) => count + step.toolCalls.length, 0) >= this.limits.maxToolCalls;
    const slot = this.options.slot;
    const agent = new ToolLoopAgent({
      model: this.options.model,
      instructions: composeAgentInstructions(slot?.instructions),
      tools,
      stopWhen: [stepCountIs(this.limits.maxSteps), toolCallLimit],
      maxOutputTokens: Math.min(
        this.limits.maxOutputTokens,
        slot?.maxOutputTokens ?? this.limits.maxOutputTokens,
      ),
      ...(slot?.temperature === undefined ? {} : { temperature: slot.temperature }),
      maxRetries: 0,
      telemetry: { isEnabled: false },
    });
    const result = await agent.generate({
      prompt: request.request,
      ...(abortSignal === undefined ? {} : { abortSignal }),
    });
    if (result.text.length > this.limits.toolPayloadBytes)
      throw new Error('JOY_AGENT_INVALID_TOOL');
    emit({ type: 'text-delta', text: result.text });
    emit({
      type: 'activity',
      phase: 'planning',
      surface: 'joy-code',
      activityCode: 'agent.planning',
    });
    const usageEvent = toHonestUsageEvent(result.usage);
    this.options.ledger?.recordExchange({
      exchanges: Math.max(1, result.steps.length),
      usage:
        usageEvent.accuracy === 'unknown'
          ? { accuracy: 'unknown' }
          : {
              accuracy: usageEvent.accuracy,
              inputTokens: usageEvent.inputTokens,
              outputTokens: usageEvent.outputTokens,
              totalTokens: usageEvent.totalTokens,
            },
    });
    emit(usageEvent);
    return { capability: 'tool-loop', text: result.text, steps: result.steps.length };
  }
}

function isValidTokenCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function toHonestUsageEvent(
  usage:
    | {
        readonly inputTokens?: number | undefined;
        readonly outputTokens?: number | undefined;
        readonly totalTokens?: number | undefined;
      }
    | undefined,
): Omit<JoyAgentUsageEvent, 'protocolVersion' | 'runId' | 'seq' | 'at'> {
  const inputTokens = isValidTokenCount(usage?.inputTokens) ? usage.inputTokens : undefined;
  const outputTokens = isValidTokenCount(usage?.outputTokens) ? usage.outputTokens : undefined;
  const totalTokens = isValidTokenCount(usage?.totalTokens)
    ? usage.totalTokens
    : inputTokens !== undefined && outputTokens !== undefined
      ? inputTokens + outputTokens
      : undefined;
  if (inputTokens === undefined && outputTokens === undefined && totalTokens === undefined) {
    return { type: 'usage', accuracy: 'unknown' };
  }
  return {
    type: 'usage',
    accuracy: 'measured',
    ...(inputTokens === undefined ? {} : { inputTokens }),
    ...(outputTokens === undefined ? {} : { outputTokens }),
    ...(totalTokens === undefined ? {} : { totalTokens }),
  };
}

function tightenLimits(base: JoyAgentLimits, requested: Partial<JoyAgentLimits>): JoyAgentLimits {
  const entries = Object.entries(base).map(([key, ceiling]) => {
    const candidate = requested[key as keyof JoyAgentLimits];
    const value =
      typeof candidate === 'number' &&
      Number.isFinite(candidate) &&
      Number.isInteger(candidate) &&
      candidate > 0
        ? Math.min(candidate, ceiling)
        : ceiling;
    return [key, value] as const;
  });
  return Object.freeze(Object.fromEntries(entries) as JoyAgentLimits);
}

async function withTimeout<T>(
  operation: (signal: AbortSignal) => Promise<T>,
  timeoutMs: number,
  parent?: AbortSignal,
  onTimeoutOrAbort?: () => void,
): Promise<T> {
  const controller = new AbortController();
  const triggerAbort = (): void => {
    onTimeoutOrAbort?.();
    controller.abort();
  };
  if (parent?.aborted === true) triggerAbort();
  parent?.addEventListener('abort', triggerAbort, { once: true });
  const timer = setTimeout(triggerAbort, timeoutMs);
  try {
    return await operation(controller.signal);
  } finally {
    clearTimeout(timer);
    parent?.removeEventListener('abort', triggerAbort);
  }
}

export { DEFAULT_JOY_AGENT_LIMITS };
