import {
  CANONICAL_PARITY_TRACES,
  JoyAgentPolicyError,
  JoyHostEnginePort,
  SnapshotReadWriteCoordinator,
  computeOperationDigest,
  createJoyAgentBudgetLedger,
  createJoyAgentPermissionPolicy,
  executeCommonEngineParityTrace,
  resolveJoyAgentPolicy,
  runParitySuite,
  validateHostSwitchEligibility,
  type HostPortExecutionContext,
  type JoyAgentPublicUsage,
  type JoyParityCancellationOutcome,
  type JoyParityEnginePath,
  type JoyParityManifest,
  type JoyParityNormalizedOutcome,
  type JoyParityNormalizedProposal,
  type JoyParityNormalizedReceipt,
  type JoyParityReport,
  type JoyParityTraceInput,
} from '@joy-media/joy-agent-engine';
import type { HostRpcJson } from './host-rpc.js';
import {
  JOY_AGENT_HOST_TOOL_NAMES,
  runBoundedToolExchange,
  type JoyAgentHostToolName,
} from './bounded-tool-loop.js';

function mapReadToolToDesktopHostTool(name: string): JoyAgentHostToolName {
  if ((JOY_AGENT_HOST_TOOL_NAMES as readonly string[]).includes(name)) {
    return name as JoyAgentHostToolName;
  }
  return 'read_project_context';
}

function accumulateUsage(
  current: JoyAgentPublicUsage | undefined,
  next: JoyAgentPublicUsage,
): JoyAgentPublicUsage {
  if (next.accuracy === 'unknown') return current ?? { accuracy: 'unknown' };
  if (current === undefined || current.accuracy === 'unknown') return Object.freeze({ ...next });
  return Object.freeze({
    accuracy:
      current.accuracy === 'estimated' || next.accuracy === 'estimated' ? 'estimated' : 'measured',
    inputTokens: current.inputTokens + next.inputTokens,
    outputTokens: current.outputTokens + next.outputTokens,
    totalTokens: current.totalTokens + next.totalTokens,
  });
}

function toProviderUsageEnvelope(usage: JoyAgentPublicUsage): Record<string, number> | undefined {
  if (usage.accuracy === 'unknown') return undefined;
  return {
    prompt_tokens: usage.inputTokens,
    completion_tokens: usage.outputTokens,
    total_tokens: usage.totalTokens,
  };
}

/**
 * Runs a recorded `JoyParityTraceInput` through the current Desktop execution
 * path (`runBoundedToolExchange` from `bounded-tool-loop.ts` + shared snapshot
 * coordinator) in side-effect-free dry-run mode so Desktop and CLI parity can
 * be measured without ever running two live writers.
 */
export async function executeDesktopCurrentPathParityTrace(
  trace: JoyParityTraceInput,
): Promise<JoyParityNormalizedOutcome> {
  const policy = resolveJoyAgentPolicy(trace.budgetPolicy);
  const ledger = createJoyAgentBudgetLedger({ policy });
  const coordinator = new SnapshotReadWriteCoordinator({
    snapshot: trace.snapshot,
    ledger,
    maxConcurrentReads: policy.maxConcurrentReads,
    syntheticReplay: true,
  });

  const proposals: JoyParityNormalizedProposal[] = [];
  const receipts: JoyParityNormalizedReceipt[] = [];
  let usage: JoyAgentPublicUsage | undefined;
  let status: JoyParityNormalizedOutcome['status'] = 'completed';
  let errorCode: string | undefined;
  let previewOnly = trace.executionMode === 'suggest-only' || trace.capability === 'plan-only';
  let cancellation: JoyParityCancellationOutcome | undefined;

  const controller = new AbortController();
  const permissionPolicy =
    trace.permissionPolicy ??
    createJoyAgentPermissionPolicy({ executionMode: trace.executionMode });

  // Plan-only capability runs without issuing tool calls, matching JoyAgentEngine plan-only semantics.
  if (trace.capability === 'plan-only') {
    const step = trace.scriptedSteps[0];
    if (step?.kind === 'plan-only-output') {
      usage = step.usage;
      proposals.push(
        Object.freeze({
          changeSetId: `plan-${trace.traceId}`,
          baseRevision: trace.snapshot.baseRevision,
          operationKinds: Object.freeze([...step.operationKinds]),
          operationCount: step.operationKinds.length,
          operationDigest: computeOperationDigest(
            trace.traceId,
            trace.snapshot.baseRevision,
            step.operationKinds,
          ),
        }),
      );
      status = 'proposed';
      previewOnly = true;
    }
    const stats = coordinator.getStats();
    return Object.freeze({
      traceId: trace.traceId,
      domain: trace.domain,
      host: 'desktop',
      enginePath: 'current-host',
      capability: trace.capability,
      status,
      previewOnly,
      proposals: Object.freeze(proposals),
      usage: usage ?? Object.freeze({ accuracy: 'unknown' as const }),
      receipts: Object.freeze(receipts),
      readSnapshotId: stats.readSnapshotId,
      maxConcurrentReads: stats.maxConcurrentReads,
      maxConcurrentWrites: stats.maxConcurrentWrites,
      sideEffectsPerformed: stats.sideEffectsPerformed,
    });
  }

  let stepIdx = 0;
  let bootstrappedContext = false;

  try {
    await runBoundedToolExchange(
      [
        { role: 'system', content: 'Desktop parity dry-run harness.' },
        { role: 'user', content: trace.prompt },
      ],
      async () => {
        if (trace.cancelAtStep === stepIdx) {
          controller.abort();
          cancellation = Object.freeze({
            requested: true,
            match: 'active',
            abortDispatched: true,
          });
          throw new DOMException('aborted', 'AbortError');
        }
        const step = trace.scriptedSteps[stepIdx];
        const currentIndex = stepIdx;
        stepIdx += 1;

        if (step === undefined) {
          return JSON.stringify({
            choices: [{ message: { role: 'assistant', content: 'Parity trace settled.' } }],
          });
        }

        usage = accumulateUsage(usage, step.usage);
        const wireUsage = toProviderUsageEnvelope(step.usage);

        if (step.kind === 'parallel-reads') {
          const toolCalls = step.reads.map((r, idx) => {
            const hostName = mapReadToolToDesktopHostTool(r.toolName);
            if (hostName === 'read_project_context') bootstrappedContext = true;
            return {
              id: `read-${currentIndex}-${idx}`,
              type: 'function',
              function: {
                name: hostName,
                arguments: JSON.stringify(
                  hostName === 'read_project_context'
                    ? {}
                    : hostName === 'qc_report_read'
                      ? { reportId: r.target }
                      : { assetId: r.target },
                ),
              },
            };
          });
          if (!bootstrappedContext) {
            bootstrappedContext = true;
            toolCalls.unshift({
              id: `read-${currentIndex}-ctx`,
              type: 'function',
              function: { name: 'read_project_context', arguments: '{}' },
            });
          }
          return JSON.stringify({
            choices: [{ message: { role: 'assistant', content: null, tool_calls: toolCalls } }],
            ...(wireUsage === undefined ? {} : { usage: wireUsage }),
          });
        }

        if (step.kind === 'serial-write') {
          if (trace.executionMode === 'suggest-only' && !step.previewOnly) {
            throw new JoyAgentPolicyError('JOY_AGENT_PERMISSION_DENIED', 'suggest-only-mode');
          }
          // Execute the dry-run serialized write under SnapshotReadWriteCoordinator directly
          // without touching any real project state or storage.
          await coordinator.runSerializedWrite(
            step.toolName,
            async (snap) => {
              const digest = computeOperationDigest(
                trace.traceId,
                snap.baseRevision,
                step.operationKinds,
              );
              proposals.push(
                Object.freeze({
                  changeSetId: `cs-${trace.traceId}-${currentIndex}`,
                  baseRevision: snap.baseRevision,
                  operationKinds: Object.freeze([...step.operationKinds]),
                  operationCount: step.operationKinds.length,
                  operationDigest: digest,
                }),
              );
              if (!step.previewOnly && step.commitReceiptId !== undefined) {
                previewOnly = false;
                receipts.push(
                  Object.freeze({
                    receiptId: step.commitReceiptId,
                    operationCount: step.operationKinds.length,
                    changes: Object.freeze([...step.changes]),
                  }),
                );
              } else {
                previewOnly = true;
              }
              return digest;
            },
            { signal: controller.signal, isLiveMutation: false },
          );
          status = receipts.length > 0 ? 'completed' : 'proposed';
          return JSON.stringify({
            choices: [{ message: { role: 'assistant', content: 'Proposal staged.' } }],
            ...(wireUsage === undefined ? {} : { usage: wireUsage }),
          });
        }

        if (step.kind === 'answer') {
          status = 'completed';
          return JSON.stringify({
            choices: [{ message: { role: 'assistant', content: step.text } }],
            ...(wireUsage === undefined ? {} : { usage: wireUsage }),
          });
        }

        return JSON.stringify({
          choices: [{ message: { role: 'assistant', content: 'Done.' } }],
        });
      },
      async (method, _args): Promise<HostRpcJson> => {
        return coordinator.runParallelRead(
          async (snap) => {
            await Promise.resolve();
            return {
              tool: method,
              snapshotId: snap.snapshotId,
              baseRevision: snap.baseRevision,
            } as unknown as HostRpcJson;
          },
          { signal: controller.signal },
        );
      },
      {
        signal: controller.signal,
        ledger,
        policy,
        permissionPolicy,
        allowedToolNames: JOY_AGENT_HOST_TOOL_NAMES,
      },
    );

    if (trace.recoveryContext !== undefined && !controller.signal.aborted) {
      status = 'recovered';
    }
  } catch (error) {
    if (controller.signal.aborted) {
      status = 'cancelled';
      errorCode = 'JOY_AGENT_ABORTED';
    } else if (error instanceof JoyAgentPolicyError) {
      status = error.code === 'JOY_AGENT_PERMISSION_DENIED' ? 'denied' : 'failed';
      errorCode = error.code;
    } else {
      status = 'failed';
      errorCode = 'JOY_AGENT_PROVIDER_INCOMPATIBLE';
    }
  }

  const stats = coordinator.getStats();
  return Object.freeze({
    traceId: trace.traceId,
    domain: trace.domain,
    host: 'desktop',
    enginePath: 'current-host',
    capability: trace.capability,
    status,
    ...(errorCode === undefined ? {} : { errorCode }),
    previewOnly,
    proposals: Object.freeze(proposals),
    usage: usage ?? Object.freeze({ accuracy: 'unknown' as const }),
    receipts: Object.freeze(receipts),
    ...(cancellation === undefined ? {} : { cancellation }),
    ...(trace.recoveryContext === undefined
      ? {}
      : {
          recoveryPreservedApprovalIds: Object.freeze([
            ...trace.recoveryContext.pendingApprovalIds,
          ]),
          recoveryPreservedReceiptIds: Object.freeze([
            ...trace.recoveryContext.committedReceiptIds,
          ]),
        }),
    readSnapshotId: stats.readSnapshotId,
    maxConcurrentReads: stats.maxConcurrentReads,
    maxConcurrentWrites: stats.maxConcurrentWrites,
    sideEffectsPerformed: stats.sideEffectsPerformed,
  });
}

/**
 * Executes the Desktop half of the canonical 11-domain parity suite comparing
 * `bounded-tool-loop.ts` (`current-host`) against `JoyAgentEngine` (`common-engine`).
 */
export async function runDesktopParitySuite(
  traces: readonly JoyParityTraceInput[] = CANONICAL_PARITY_TRACES,
): Promise<JoyParityReport> {
  return runParitySuite({
    host: 'desktop',
    traces,
    runCurrentHost: (trace) => executeDesktopCurrentPathParityTrace(trace),
    runCommonEngine: (trace) => executeCommonEngineParityTrace(trace, 'desktop'),
  });
}

export interface DesktopEngineSwitchState {
  readonly activeWriter: JoyParityEnginePath;
  readonly dualWriteForbidden: true;
  readonly lastSwitchReason?: string | undefined;
  readonly rollbackHistory: readonly { readonly reason: string; readonly at: string }[];
}

/**
 * Reversible host-switch adapter (`6B.1-05` / `6B.1-06`).
 * Guarantees:
 * - Defaults to `'current-host'` (`bounded-tool-loop.ts`).
 * - Refuses switching to `'common-engine'` unless BOTH the synthetic parity
 *   report has zero mismatches across all 11 domains AND the manifest live
 *   gates are accepted (`validateHostSwitchEligibility`).
 * - Enforces strictly one authoritative writer (`dualWriteForbidden: true`).
 * - Supports immediate deterministic rollback to `'current-host'`.
 */
export class JoyDesktopEngineSwitchAdapter {
  private activeWriter: JoyParityEnginePath = 'current-host';
  private lastSwitchReason: string | undefined;
  private readonly rollbackHistory: Array<{ readonly reason: string; readonly at: string }> = [];

  getState(): DesktopEngineSwitchState {
    return Object.freeze({
      activeWriter: this.activeWriter,
      dualWriteForbidden: true as const,
      ...(this.lastSwitchReason === undefined ? {} : { lastSwitchReason: this.lastSwitchReason }),
      rollbackHistory: Object.freeze([...this.rollbackHistory]),
    });
  }

  requestSwitchToCommonEngine(
    report: JoyParityReport,
    manifest: JoyParityManifest,
  ): {
    readonly switched: boolean;
    readonly activeWriter: JoyParityEnginePath;
    readonly reasons: readonly string[];
  } {
    const reasons: string[] = [];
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
      this.activeWriter = 'current-host';
      return Object.freeze({
        switched: false,
        activeWriter: this.activeWriter,
        reasons: Object.freeze(reasons),
      });
    }
    this.activeWriter = 'common-engine';
    this.lastSwitchReason = `qualified-switch:${manifest.candidate.commitSha}`;
    return Object.freeze({
      switched: true,
      activeWriter: this.activeWriter,
      reasons: Object.freeze([]),
    });
  }

  rollbackToCurrentHost(
    reason: string,
    now: () => Date = () => new Date(),
  ): DesktopEngineSwitchState {
    this.activeWriter = 'current-host';
    this.lastSwitchReason = `rollback:${reason}`;
    this.rollbackHistory.push(Object.freeze({ reason, at: now().toISOString() }));
    return this.getState();
  }
}

/**
 * Builds the reversible Desktop `JoyHostEnginePort` (`6B.2-01`) sharing the exact
 * single-loop admission, budget/permission policy, and deferred-capability contract
 * with the CLI port.
 */
export function createDesktopHostEnginePort<
  TInput = JoyParityTraceInput,
  TOutput = JoyParityNormalizedOutcome,
>(runners?: {
  readonly runCurrentHost?: (input: TInput, context: HostPortExecutionContext) => Promise<TOutput>;
  readonly runCommonEngine?: (input: TInput, context: HostPortExecutionContext) => Promise<TOutput>;
}): JoyHostEnginePort<TInput, TOutput> {
  return new JoyHostEnginePort<TInput, TOutput>({
    host: 'desktop',
    runCurrentHost:
      runners?.runCurrentHost ??
      ((async (input: TInput) =>
        executeDesktopCurrentPathParityTrace(
          input as unknown as JoyParityTraceInput,
        )) as unknown as (input: TInput, context: HostPortExecutionContext) => Promise<TOutput>),
    runCommonEngine:
      runners?.runCommonEngine ??
      ((async (input: TInput) =>
        executeCommonEngineParityTrace(
          input as unknown as JoyParityTraceInput,
          'desktop',
        )) as unknown as (input: TInput, context: HostPortExecutionContext) => Promise<TOutput>),
  });
}
