import {
  CANONICAL_PARITY_TRACES,
  JoyAgentPolicyError,
  SnapshotReadWriteCoordinator,
  computeOperationDigest,
  createJoyAgentBudgetLedger,
  executeCommonEngineParityTrace,
  resolveJoyAgentPolicy,
  runParitySuite,
  type JoyAgentPublicUsage,
  type JoyParityCancellationOutcome,
  type JoyParityNormalizedOutcome,
  type JoyParityNormalizedProposal,
  type JoyParityNormalizedReceipt,
  type JoyParityReport,
  type JoyParityTraceInput,
} from '@joy-media/joy-agent-engine';
import { createCliHostEnginePort } from './joy-agent.js';

function accumulateCliUsage(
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

/**
 * Executes a canonical `JoyParityTraceInput` through the CLI host port in
 * side-effect-free synthetic replay mode (`6B.1-05`) so CLI and Desktop parity
 * can be verified against the qualified common engine without ever running two
 * live writers.
 */
export async function executeCliCurrentPathParityTrace(
  trace: JoyParityTraceInput,
): Promise<JoyParityNormalizedOutcome> {
  const port = createCliHostEnginePort<JoyParityTraceInput, JoyParityNormalizedOutcome>({
    runCurrentHost: async (input, context) => {
      const ledger = createJoyAgentBudgetLedger({ policy: context.policy });
      const coordinator = new SnapshotReadWriteCoordinator({
        snapshot: input.snapshot,
        ledger,
        maxConcurrentReads: context.policy.maxConcurrentReads,
        syntheticReplay: true,
      });

      const proposals: JoyParityNormalizedProposal[] = [];
      const receipts: JoyParityNormalizedReceipt[] = [];
      let usage: JoyAgentPublicUsage | undefined;
      let status: JoyParityNormalizedOutcome['status'] = 'completed';
      let errorCode: string | undefined;
      let previewOnly = input.executionMode === 'suggest-only' || input.capability === 'plan-only';
      let cancellation: JoyParityCancellationOutcome | undefined;
      const controller = new AbortController();

      if (input.capability === 'plan-only') {
        const step = input.scriptedSteps[0];
        if (step?.kind === 'plan-only-output') {
          usage = step.usage;
          proposals.push(
            Object.freeze({
              changeSetId: `plan-${input.traceId}`,
              baseRevision: input.snapshot.baseRevision,
              operationKinds: Object.freeze([...step.operationKinds]),
              operationCount: step.operationKinds.length,
              operationDigest: computeOperationDigest(
                input.traceId,
                input.snapshot.baseRevision,
                step.operationKinds,
              ),
            }),
          );
          status = 'proposed';
          previewOnly = true;
        }
        const stats = coordinator.getStats();
        return Object.freeze({
          traceId: input.traceId,
          domain: input.domain,
          host: 'cli',
          enginePath: 'current-host',
          capability: input.capability,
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

      try {
        for (let stepIdx = 0; stepIdx < input.scriptedSteps.length; stepIdx += 1) {
          if (input.cancelAtStep === stepIdx) {
            controller.abort();
            cancellation = Object.freeze({
              requested: true,
              match: 'active',
              abortDispatched: true,
            });
            status = 'cancelled';
            errorCode = 'JOY_AGENT_ABORTED';
            break;
          }
          const step = input.scriptedSteps[stepIdx]!;
          usage = accumulateCliUsage(usage, step.usage);

          if (step.kind === 'parallel-reads') {
            await Promise.all(
              step.reads.map((read) =>
                coordinator.runParallelRead(
                  async (snap) => {
                    await Promise.resolve();
                    return {
                      tool: read.toolName,
                      target: read.target,
                      snapshotId: snap.snapshotId,
                    };
                  },
                  { signal: controller.signal },
                ),
              ),
            );
            continue;
          }

          if (step.kind === 'serial-write') {
            if (input.executionMode === 'suggest-only' && !step.previewOnly) {
              throw new JoyAgentPolicyError('JOY_AGENT_PERMISSION_DENIED', 'suggest-only-mode');
            }
            await coordinator.runSerializedWrite(
              step.toolName,
              async (snap) => {
                const digest = computeOperationDigest(
                  input.traceId,
                  snap.baseRevision,
                  step.operationKinds,
                );
                proposals.push(
                  Object.freeze({
                    changeSetId: `cs-${input.traceId}-${stepIdx}`,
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
            continue;
          }

          if (step.kind === 'answer') {
            status = 'completed';
            continue;
          }
        }

        if (input.recoveryContext !== undefined && !controller.signal.aborted) {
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
        traceId: input.traceId,
        domain: input.domain,
        host: 'cli',
        enginePath: 'current-host',
        capability: input.capability,
        status,
        ...(errorCode === undefined ? {} : { errorCode }),
        previewOnly,
        proposals: Object.freeze(proposals),
        usage: usage ?? Object.freeze({ accuracy: 'unknown' as const }),
        receipts: Object.freeze(receipts),
        ...(cancellation === undefined ? {} : { cancellation }),
        ...(input.recoveryContext === undefined
          ? {}
          : {
              recoveryPreservedApprovalIds: Object.freeze([
                ...input.recoveryContext.pendingApprovalIds,
              ]),
              recoveryPreservedReceiptIds: Object.freeze([
                ...input.recoveryContext.committedReceiptIds,
              ]),
            }),
        readSnapshotId: stats.readSnapshotId,
        maxConcurrentReads: stats.maxConcurrentReads,
        maxConcurrentWrites: stats.maxConcurrentWrites,
        sideEffectsPerformed: stats.sideEffectsPerformed,
      });
    },
  });

  const policy = resolveJoyAgentPolicy(trace.budgetPolicy);
  const runResult = await port.execute({
    input: trace,
    executionMode: trace.executionMode,
    budgetPolicy: policy,
    permissionPolicy: trace.permissionPolicy,
  });
  return runResult.output;
}

/**
 * Runs the full 11-domain CLI capability parity suite against the qualified
 * common engine in synthetic side-effect-free mode (`6B.1-05`).
 */
export async function runCliHostParitySuite(
  traces: readonly JoyParityTraceInput[] = CANONICAL_PARITY_TRACES,
): Promise<JoyParityReport> {
  return runParitySuite({
    host: 'cli',
    traces,
    runCurrentHost: (trace) => executeCliCurrentPathParityTrace(trace),
    runCommonEngine: (trace) => executeCommonEngineParityTrace(trace, 'cli'),
  });
}
