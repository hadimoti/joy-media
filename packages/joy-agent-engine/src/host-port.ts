import {
  createJoyAgentPermissionPolicy,
  resolveJoyAgentPolicy,
  type JoyAgentAdapterKind,
  type JoyAgentBudgetPolicy,
  type JoyAgentBudgetPolicyInput,
  type JoyAgentExecutionMode,
  type JoyAgentPermissionPolicy,
} from './policy.js';
import { JoyHostCommitArbitrator } from './commit-arbitration.js';
import type { JoyParityEnginePath, JoyParityHost, JoyParityReport } from './parity.js';
import { validateHostSwitchEligibility, type JoyParityManifest } from './parity-manifest.js';

/**
 * Capabilities explicitly deferred beyond 6B.2 (`6B.2-01`).
 * Neither Desktop nor CLI host ports may enable them implicitly.
 */
export const DEFERRED_AGENT_CAPABILITIES = [
  'autonomous-subagents',
  'acp',
  'self-modifying-skills',
] as const;

export type DeferredAgentCapability = (typeof DEFERRED_AGENT_CAPABILITIES)[number];

export class DeferredCapabilityError extends Error {
  readonly code = 'JOY_AGENT_CAPABILITY_DEFERRED' as const;
  readonly capability: DeferredAgentCapability;

  constructor(capability: DeferredAgentCapability) {
    super(`JOY_AGENT_CAPABILITY_DEFERRED: "${capability}" is explicitly deferred.`);
    this.name = 'DeferredCapabilityError';
    this.capability = capability;
  }
}

export function isDeferredAgentCapability(value: string): value is DeferredAgentCapability {
  return (DEFERRED_AGENT_CAPABILITIES as readonly string[]).includes(value);
}

/** Fail-closed guard refusing deferred capabilities (`autonomous-subagents`, `acp`, `self-modifying-skills`). */
export function assertNonDeferredCapability(capability: string): void {
  if (isDeferredAgentCapability(capability)) {
    throw new DeferredCapabilityError(capability);
  }
}

export const RETAINED_HOST_CAPABILITIES = [
  'plan-only',
  'ordinary-editing',
  'stock',
  'qc',
  'media',
  'staged-preview',
] as const;

export type RetainedHostCapability = (typeof RETAINED_HOST_CAPABILITIES)[number];

export interface HostPortExecutionContext {
  readonly host: JoyParityHost;
  readonly enginePath: JoyParityEnginePath;
  readonly policy: JoyAgentBudgetPolicy;
  readonly permissionPolicy: JoyAgentPermissionPolicy;
  readonly retainedCapabilities: readonly RetainedHostCapability[];
}

export interface HostPortRunRequest<TInput> {
  readonly input: TInput;
  readonly executionMode?: JoyAgentExecutionMode | undefined;
  readonly budgetPolicy?: JoyAgentBudgetPolicyInput | undefined;
  readonly adapter?: JoyAgentAdapterKind | undefined;
  readonly permissionPolicy?: JoyAgentPermissionPolicy | undefined;
  /** Optional capability tags requested by the caller; deferred tags are refused fail-closed. */
  readonly requestedCapabilities?: readonly string[] | undefined;
}

export interface HostPortRunResult<TOutput> {
  readonly host: JoyParityHost;
  readonly enginePath: JoyParityEnginePath;
  readonly policy: JoyAgentBudgetPolicy;
  readonly permissionPolicy: JoyAgentPermissionPolicy;
  readonly output: TOutput;
}

export interface HostPortSwitchVerdict {
  readonly switched: boolean;
  readonly activePath: JoyParityEnginePath;
  readonly reasons: readonly string[];
}

export interface JoyHostEnginePortOptions<TInput, TOutput> {
  readonly host: JoyParityHost;
  /** Existing host execution loop (e.g. Desktop bounded-tool-loop or CLI runner). */
  readonly runCurrentHost: (
    input: TInput,
    context: HostPortExecutionContext,
  ) => Promise<TOutput>;
  /** Qualified common engine (`JoyAgentEngine`) execution loop. */
  readonly runCommonEngine: (
    input: TInput,
    context: HostPortExecutionContext,
  ) => Promise<TOutput>;
  /** Optional initial path; defaults safely to `'current-host'`. */
  readonly initialPath?: JoyParityEnginePath | undefined;
}

/**
 * Shared reversible single-loop execution port for Desktop and CLI hosts (`6B.2-01`).
 * Guarantees:
 * - Strictly ONE loop admits or executes tools at any moment (zero dual-execution).
 * - Identical `JoyAgentBudgetPolicy` & `JoyAgentPermissionPolicy` apply on both hosts.
 * - Preserves `plan-only`, `stock`, `qc`, `media`, `staged-preview`, and original error semantics.
 * - Hard-refuses deferred capabilities (`autonomous-subagents`, `acp`, `self-modifying-skills`).
 * - Supports qualified switching to `'common-engine'` and instant rollback to `'current-host'`.
 */
export class JoyHostEnginePort<TInput, TOutput> {
  readonly commitArbitrator = new JoyHostCommitArbitrator();
  private readonly host: JoyParityHost;
  private readonly runCurrentHost: JoyHostEnginePortOptions<TInput, TOutput>['runCurrentHost'];
  private readonly runCommonEngine: JoyHostEnginePortOptions<TInput, TOutput>['runCommonEngine'];
  private activePath: JoyParityEnginePath;
  private activeLoopCount = 0;
  private peakConcurrentLoops = 0;
  private readonly rollbackHistory: Array<{ readonly reason: string; readonly at: string }> = [];

  constructor(options: JoyHostEnginePortOptions<TInput, TOutput>) {
    this.host = options.host;
    this.runCurrentHost = options.runCurrentHost;
    this.runCommonEngine = options.runCommonEngine;
    this.activePath = options.initialPath ?? 'current-host';
  }

  getActivePath(): JoyParityEnginePath {
    return this.activePath;
  }

  getStats(): {
    readonly host: JoyParityHost;
    readonly activePath: JoyParityEnginePath;
    readonly activeLoopCount: number;
    readonly peakConcurrentLoops: number;
    readonly deferredCapabilities: readonly DeferredAgentCapability[];
    readonly rollbackCount: number;
  } {
    return Object.freeze({
      host: this.host,
      activePath: this.activePath,
      activeLoopCount: this.activeLoopCount,
      peakConcurrentLoops: this.peakConcurrentLoops,
      deferredCapabilities: DEFERRED_AGENT_CAPABILITIES,
      rollbackCount: this.rollbackHistory.length,
    });
  }

  /**
   * Switches active loop to `'common-engine'` ONLY when both the parity report
   * and parity manifest live gates pass, and no run is currently in flight.
   */
  switchToCommonEngine(
    report: JoyParityReport,
    manifest: JoyParityManifest,
  ): HostPortSwitchVerdict {
    const reasons: string[] = [];
    if (this.activeLoopCount > 0) {
      reasons.push('Cannot switch engine loop while a run is actively executing');
    }
    if (report.switchDecision !== 'ready-for-qualified-switch') {
      reasons.push(
        report.rollbackPlan.blockingReason ??
          `Parity report blocked switch (${report.mismatchCount} mismatch(es))`,
      );
    }
    const eligibility = validateHostSwitchEligibility(manifest);
    if (!eligibility.allowed) {
      reasons.push(...eligibility.reasons);
    }
    if (reasons.length > 0) {
      this.activePath = 'current-host';
      return Object.freeze({
        switched: false,
        activePath: this.activePath,
        reasons: Object.freeze(reasons),
      });
    }
    this.activePath = 'common-engine';
    return Object.freeze({
      switched: true,
      activePath: this.activePath,
      reasons: Object.freeze([]),
    });
  }

  rollbackToCurrentHost(reason: string, now: () => Date = () => new Date()): void {
    this.activePath = 'current-host';
    this.rollbackHistory.push(Object.freeze({ reason, at: now().toISOString() }));
  }

  /** Executes a single run through the ONE active loop authority, preserving original errors verbatim. */
  async execute(request: HostPortRunRequest<TInput>): Promise<HostPortRunResult<TOutput>> {
    for (const cap of request.requestedCapabilities ?? []) {
      assertNonDeferredCapability(cap);
    }
    if (this.activeLoopCount > 0) {
      throw new Error('JOY_HOST_DUAL_EXECUTION_FORBIDDEN');
    }

    const policy = resolveJoyAgentPolicy(request.budgetPolicy, {
      ...(request.adapter === undefined ? {} : { adapter: request.adapter }),
    });
    const permissionPolicy =
      request.permissionPolicy ??
      createJoyAgentPermissionPolicy({
        executionMode: request.executionMode ?? 'preview-and-approve',
      });
    const pathSnapshot = this.activePath;
    const context: HostPortExecutionContext = Object.freeze({
      host: this.host,
      enginePath: pathSnapshot,
      policy,
      permissionPolicy,
      retainedCapabilities: RETAINED_HOST_CAPABILITIES,
    });

    this.activeLoopCount += 1;
    if (this.activeLoopCount > this.peakConcurrentLoops) {
      this.peakConcurrentLoops = this.activeLoopCount;
    }
    try {
      const output =
        pathSnapshot === 'common-engine'
          ? await this.runCommonEngine(request.input, context)
          : await this.runCurrentHost(request.input, context);
      return Object.freeze({
        host: this.host,
        enginePath: pathSnapshot,
        policy,
        permissionPolicy,
        output,
      });
    } finally {
      this.activeLoopCount -= 1;
    }
  }
}
