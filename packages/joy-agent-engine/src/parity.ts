import {
  JoyAgentPolicyError,
  createJoyAgentBudgetLedger,
  resolveJoyAgentPolicy,
  type JoyAgentBudgetLedger,
  type JoyAgentBudgetPolicyInput,
  type JoyAgentExecutionMode,
  type JoyAgentPermissionPolicy,
  type JoyAgentPublicUsage,
} from './policy.js';
import { ReadConcurrencyGate } from './tools.js';

const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

const parityUtf8Encoder = new TextEncoder();

/** Browser- and Node-safe synchronous RFC 6234 SHA-256 hex digest (zero `node:*` imports). */
function sha256Hex(text: string): string {
  const bytes = parityUtf8Encoder.encode(text);
  const bitLen = bytes.length * 8;
  const paddedLen = Math.ceil((bytes.length + 9) / 64) * 64;
  const padded = new Uint8Array(paddedLen);
  padded.set(bytes);
  padded[bytes.length] = 0x80;
  const view = new DataView(padded.buffer);
  view.setUint32(paddedLen - 8, Math.floor(bitLen / 0x1_0000_0000), false);
  view.setUint32(paddedLen - 4, bitLen >>> 0, false);

  let h0 = 0x6a09e667;
  let h1 = 0xbb67ae85;
  let h2 = 0x3c6ef372;
  let h3 = 0xa54ff53a;
  let h4 = 0x510e527f;
  let h5 = 0x9b05688c;
  let h6 = 0x1f83d9ab;
  let h7 = 0x5be0cd19;

  const w = new Uint32Array(64);
  for (let offset = 0; offset < paddedLen; offset += 64) {
    for (let i = 0; i < 16; i += 1) {
      w[i] = view.getUint32(offset + i * 4, false);
    }
    for (let i = 16; i < 64; i += 1) {
      const w15 = w[i - 15]!;
      const w2 = w[i - 2]!;
      const s0 = ((w15 >>> 7) | (w15 << 25)) ^ ((w15 >>> 18) | (w15 << 14)) ^ (w15 >>> 3);
      const s1 = ((w2 >>> 17) | (w2 << 15)) ^ ((w2 >>> 19) | (w2 << 13)) ^ (w2 >>> 10);
      w[i] = (w[i - 16]! + s0 + w[i - 7]! + s1) >>> 0;
    }

    let a = h0;
    let b = h1;
    let c = h2;
    let d = h3;
    let e = h4;
    let f = h5;
    let g = h6;
    let h = h7;

    for (let i = 0; i < 64; i += 1) {
      const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + S1 + ch + SHA256_K[i]! + w[i]!) >>> 0;
      const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) >>> 0;

      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }

    h0 = (h0 + a) >>> 0;
    h1 = (h1 + b) >>> 0;
    h2 = (h2 + c) >>> 0;
    h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0;
    h5 = (h5 + f) >>> 0;
    h6 = (h6 + g) >>> 0;
    h7 = (h7 + h) >>> 0;
  }

  return [h0, h1, h2, h3, h4, h5, h6, h7]
    .map((word) => word.toString(16).padStart(8, '0'))
    .join('');
}

export const JOY_PARITY_CONTRACT_VERSION = 1 as const;

export const JOY_PARITY_DOMAINS = [
  'plan-only',
  'ordinary-editing',
  'stock',
  'qc',
  'media',
  'staging',
  'suggest-preview',
  'cancellation',
  'recovery',
  'usage',
  'receipt',
] as const;
export type JoyParityDomain = (typeof JOY_PARITY_DOMAINS)[number];

export type JoyParityHost = 'desktop' | 'cli';
export type JoyParityEnginePath = 'current-host' | 'common-engine';

export interface JoyParitySnapshot {
  readonly snapshotId: string;
  readonly projectId: string;
  readonly baseRevision: string;
  readonly capturedAt: string;
  readonly clipIds: readonly string[];
  readonly trackIds: readonly string[];
  readonly assetIds: readonly string[];
}

export interface JoyParityNormalizedProposal {
  readonly changeSetId: string;
  readonly baseRevision: string;
  readonly operationKinds: readonly string[];
  readonly operationCount: number;
  readonly operationDigest: string;
}

export interface JoyParityNormalizedReceipt {
  readonly receiptId: string;
  readonly operationCount: number;
  readonly changes: readonly string[];
}

export interface JoyParityCancellationOutcome {
  readonly requested: boolean;
  readonly match: 'active' | 'settled' | 'unknown';
  readonly abortDispatched: boolean;
}

export interface JoyParityNormalizedOutcome {
  readonly traceId: string;
  readonly domain: JoyParityDomain;
  readonly host: JoyParityHost;
  readonly enginePath: JoyParityEnginePath;
  readonly capability: 'tool-loop' | 'plan-only' | 'incompatible';
  readonly status: 'completed' | 'proposed' | 'cancelled' | 'failed' | 'denied' | 'recovered';
  readonly errorCode?: string | undefined;
  readonly previewOnly: boolean;
  readonly proposals: readonly JoyParityNormalizedProposal[];
  readonly usage: JoyAgentPublicUsage;
  readonly receipts: readonly JoyParityNormalizedReceipt[];
  readonly cancellation?: JoyParityCancellationOutcome | undefined;
  readonly recoveryPreservedApprovalIds?: readonly string[] | undefined;
  readonly recoveryPreservedReceiptIds?: readonly string[] | undefined;
  readonly readSnapshotId: string;
  readonly maxConcurrentReads: number;
  readonly maxConcurrentWrites: number;
  readonly sideEffectsPerformed: number;
}

export interface JoyParityTraceInput {
  readonly traceId: string;
  readonly domain: JoyParityDomain;
  readonly description: string;
  readonly snapshot: JoyParitySnapshot;
  readonly prompt: string;
  readonly executionMode: JoyAgentExecutionMode;
  readonly capability: 'tool-loop' | 'plan-only';
  readonly permissionPolicy?: JoyAgentPermissionPolicy | undefined;
  readonly budgetPolicy?: JoyAgentBudgetPolicyInput | undefined;
  /** Deterministic scripted tool calls / responses for side-effect-free offline replay. */
  readonly scriptedSteps: readonly JoyParityScriptedStep[];
  /** Optional simulated cancellation step index (0-based). */
  readonly cancelAtStep?: number | undefined;
  /** Optional simulated continuation expiry recovery context. */
  readonly recoveryContext?: {
    readonly reason: 'expired' | 'evicted' | 'account-changed' | 'restarted';
    readonly pendingApprovalIds: readonly string[];
    readonly committedReceiptIds: readonly string[];
  };
}

export type JoyParityScriptedStep =
  | {
      readonly kind: 'parallel-reads';
      readonly reads: readonly { readonly toolName: string; readonly target: string }[];
      readonly usage: JoyAgentPublicUsage;
    }
  | {
      readonly kind: 'serial-write';
      readonly toolName: string;
      readonly operationKinds: readonly string[];
      readonly changes: readonly string[];
      readonly previewOnly: boolean;
      readonly commitReceiptId?: string | undefined;
      readonly usage: JoyAgentPublicUsage;
    }
  | {
      readonly kind: 'plan-only-output';
      readonly operationKinds: readonly string[];
      readonly usage: JoyAgentPublicUsage;
    }
  | {
      readonly kind: 'answer';
      readonly text: string;
      readonly usage: JoyAgentPublicUsage;
    };

export interface JoyParityMismatch {
  readonly traceId: string;
  readonly domain: JoyParityDomain;
  readonly field: string;
  readonly baselineValue: unknown;
  readonly candidateValue: unknown;
  readonly severity: 'blocking';
}

export interface JoyHostRollbackPlan {
  readonly activeAuthoritativeWriter: 'current-host';
  readonly dualWriteForbidden: true;
  readonly switchAllowed: boolean;
  readonly blockingReason?: string | undefined;
  readonly rollbackSteps: readonly string[];
}

export interface JoyParityComparison {
  readonly traceId: string;
  readonly domain: JoyParityDomain;
  readonly host: JoyParityHost;
  readonly matched: boolean;
  readonly mismatches: readonly JoyParityMismatch[];
  readonly baseline: JoyParityNormalizedOutcome;
  readonly candidate: JoyParityNormalizedOutcome;
}

export interface JoyParityReport {
  readonly contractVersion: typeof JOY_PARITY_CONTRACT_VERSION;
  readonly host: JoyParityHost;
  readonly domainsCovered: readonly JoyParityDomain[];
  readonly missingDomains: readonly JoyParityDomain[];
  readonly allDomainsCovered: boolean;
  readonly traceCount: number;
  readonly mismatchCount: number;
  readonly comparisons: readonly JoyParityComparison[];
  readonly switchDecision: 'ready-for-qualified-switch' | 'blocked';
  readonly rollbackPlan: JoyHostRollbackPlan;
}

/**
 * Coordinates snapshot-bound parallel reads and strictly serialized dry-run writes.
 * Guarantees:
 * - All parallel reads observe the exact same immutable `JoyParitySnapshot` and
 *   respect `ReadConcurrencyGate` + reserved `JoyAgentBudgetLedger` slots.
 * - All writes execute one at a time (`maxConcurrentWrites <= 1`).
 * - Synthetic replay performs zero real side effects (`sideEffectsPerformed === 0`).
 */
export class SnapshotReadWriteCoordinator {
  private readonly snapshot: JoyParitySnapshot;
  private readonly readGate: ReadConcurrencyGate;
  private readonly ledger: JoyAgentBudgetLedger;
  private readonly syntheticReplay: boolean;
  private writeChain: Promise<void> = Promise.resolve();
  private activeReads = 0;
  private peakConcurrentReads = 0;
  private activeWrites = 0;
  private peakConcurrentWrites = 0;
  private sideEffects = 0;
  private readonly observedSnapshotIds = new Set<string>();
  private readonly capturedWrites: Array<{
    readonly toolName: string;
    readonly digest: string;
    readonly committed: boolean;
  }> = [];

  constructor(options: {
    readonly snapshot: JoyParitySnapshot;
    readonly ledger?: JoyAgentBudgetLedger | undefined;
    readonly maxConcurrentReads?: number | undefined;
    readonly syntheticReplay?: boolean | undefined;
  }) {
    this.snapshot = Object.freeze({
      ...options.snapshot,
      clipIds: Object.freeze([...options.snapshot.clipIds]),
      trackIds: Object.freeze([...options.snapshot.trackIds]),
      assetIds: Object.freeze([...options.snapshot.assetIds]),
    });
    this.ledger = options.ledger ?? createJoyAgentBudgetLedger();
    const maxReads = options.maxConcurrentReads ?? this.ledger.policy.maxConcurrentReads;
    this.readGate = new ReadConcurrencyGate(maxReads);
    this.syntheticReplay = options.syntheticReplay ?? true;
  }

  getSnapshot(): JoyParitySnapshot {
    return this.snapshot;
  }

  getStats(): {
    readonly readSnapshotId: string;
    readonly distinctSnapshotsObserved: number;
    readonly maxConcurrentReads: number;
    readonly maxConcurrentWrites: number;
    readonly sideEffectsPerformed: number;
    readonly capturedWriteCount: number;
  } {
    return Object.freeze({
      readSnapshotId: this.snapshot.snapshotId,
      distinctSnapshotsObserved: this.observedSnapshotIds.size,
      maxConcurrentReads: this.peakConcurrentReads,
      maxConcurrentWrites: this.peakConcurrentWrites,
      sideEffectsPerformed: this.sideEffects,
      capturedWriteCount: this.capturedWrites.length,
    });
  }

  async runParallelRead<T>(
    operation: (snapshot: JoyParitySnapshot) => Promise<T> | T,
    options?: {
      readonly estimatedBytes?: number | undefined;
      readonly signal?: AbortSignal | undefined;
    },
  ): Promise<T> {
    options?.signal?.throwIfAborted();
    this.ledger.checkTimers();
    return this.readGate.run(async () => {
      options?.signal?.throwIfAborted();
      this.activeReads += 1;
      if (this.activeReads > this.peakConcurrentReads) {
        this.peakConcurrentReads = this.activeReads;
      }
      this.observedSnapshotIds.add(this.snapshot.snapshotId);
      try {
        const result = await operation(this.snapshot);
        this.ledger.recordToolCall({ bytes: options?.estimatedBytes ?? 64 });
        return result;
      } finally {
        this.activeReads -= 1;
      }
    });
  }

  async runSerializedWrite<T>(
    toolName: string,
    operation: (snapshot: JoyParitySnapshot, dryRun: boolean) => Promise<T> | T,
    options?: {
      readonly estimatedBytes?: number | undefined;
      readonly signal?: AbortSignal | undefined;
      readonly isLiveMutation?: boolean | undefined;
    },
  ): Promise<T> {
    options?.signal?.throwIfAborted();
    const prev = this.writeChain;
    let release!: () => void;
    this.writeChain = new Promise<void>((resolve) => {
      release = resolve;
    });
    await prev;
    try {
      options?.signal?.throwIfAborted();
      this.ledger.checkTimers();
      this.activeWrites += 1;
      if (this.activeWrites > this.peakConcurrentWrites) {
        this.peakConcurrentWrites = this.activeWrites;
      }
      if (this.activeWrites > 1) {
        throw new Error('JOY_PARITY_CONCURRENT_WRITE_VIOLATION');
      }
      const result = await operation(this.snapshot, this.syntheticReplay);
      if (!this.syntheticReplay && options?.isLiveMutation === true) {
        this.sideEffects += 1;
      }
      const digest = sha256Hex(
        JSON.stringify({ toolName, snapshotId: this.snapshot.snapshotId, result }),
      );
      this.capturedWrites.push({
        toolName,
        digest,
        committed: !this.syntheticReplay && options?.isLiveMutation === true,
      });
      this.ledger.recordToolCall({ bytes: options?.estimatedBytes ?? 128 });
      return result;
    } finally {
      this.activeWrites -= 1;
      release();
    }
  }
}

export function computeOperationDigest(
  traceId: string,
  baseRevision: string,
  operationKinds: readonly string[],
): string {
  return sha256Hex(JSON.stringify({ traceId, baseRevision, operationKinds }));
}

function accumulateUsage(
  current: JoyAgentPublicUsage | undefined,
  next: JoyAgentPublicUsage,
): JoyAgentPublicUsage {
  if (next.accuracy === 'unknown') {
    return current ?? { accuracy: 'unknown' };
  }
  if (current === undefined || current.accuracy === 'unknown') {
    return Object.freeze({ ...next });
  }
  const accuracy =
    current.accuracy === 'estimated' || next.accuracy === 'estimated' ? 'estimated' : 'measured';
  return Object.freeze({
    accuracy,
    inputTokens: current.inputTokens + next.inputTokens,
    outputTokens: current.outputTokens + next.outputTokens,
    totalTokens: current.totalTokens + next.totalTokens,
  });
}

/**
 * Deterministic common-engine synthetic replay runner for a `JoyParityTraceInput`.
 * Side-effect-free: executes against `SnapshotReadWriteCoordinator` in dry-run
 * mode with shared read snapshot, bounded read concurrency, serialized writes,
 * and unified `JoyAgentBudgetLedger` + `JoyAgentPermissionPolicy`.
 */
export async function executeCommonEngineParityTrace(
  trace: JoyParityTraceInput,
  host: JoyParityHost,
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

  try {
    for (let i = 0; i < trace.scriptedSteps.length; i += 1) {
      if (trace.cancelAtStep === i) {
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
      const step = trace.scriptedSteps[i]!;
      ledger.recordExchange({
        bytes: 128,
        usage:
          step.usage.accuracy === 'unknown'
            ? { accuracy: 'unknown' }
            : {
                accuracy: step.usage.accuracy,
                inputTokens: step.usage.inputTokens,
                outputTokens: step.usage.outputTokens,
                totalTokens: step.usage.totalTokens,
              },
      });
      usage = accumulateUsage(usage, step.usage);

      if (step.kind === 'parallel-reads') {
        await Promise.all(
          step.reads.map((read) =>
            coordinator.runParallelRead(
              async (snap) => {
                await Promise.resolve();
                return { tool: read.toolName, target: read.target, rev: snap.baseRevision };
              },
              { signal: controller.signal },
            ),
          ),
        );
      } else if (step.kind === 'plan-only-output') {
        previewOnly = true;
        const digest = computeOperationDigest(
          trace.traceId,
          trace.snapshot.baseRevision,
          step.operationKinds,
        );
        proposals.push(
          Object.freeze({
            changeSetId: `plan-${trace.traceId}`,
            baseRevision: trace.snapshot.baseRevision,
            operationKinds: Object.freeze([...step.operationKinds]),
            operationCount: step.operationKinds.length,
            operationDigest: digest,
          }),
        );
        status = 'proposed';
      } else if (step.kind === 'serial-write') {
        if (trace.executionMode === 'suggest-only' && !step.previewOnly) {
          throw new JoyAgentPolicyError('JOY_AGENT_PERMISSION_DENIED', 'suggest-only-mode');
        }
        await coordinator.runSerializedWrite(
          step.toolName,
          async (snap) => {
            await Promise.resolve();
            const digest = computeOperationDigest(
              trace.traceId,
              snap.baseRevision,
              step.operationKinds,
            );
            proposals.push(
              Object.freeze({
                changeSetId: `cs-${trace.traceId}-${i}`,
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
      } else if (step.kind === 'answer') {
        status = 'completed';
      }
    }

    if (trace.recoveryContext !== undefined && status !== 'cancelled') {
      status = 'recovered';
    }
  } catch (error) {
    if (error instanceof JoyAgentPolicyError) {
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
    host,
    enginePath: 'common-engine',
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

const DEFAULT_ROLLBACK_STEPS: readonly string[] = Object.freeze([
  'Keep activeAuthoritativeWriter pinned to current-host until all 11 domains pass both synthetic and live Desktop/CLI parity gates.',
  'Never execute both writers against live project persistence or Undo history in parallel.',
  'On any post-switch regression, flip host-switch binding back to current-host, flush pending staged previews, and reconcile committed receipts via session CAS.',
]);

/**
 * Compares baseline (`current-host`) and candidate (`common-engine`) outcomes
 * across proposals, previews, status, errors, usage, receipts, cancellation,
 * recovery, read snapshot consistency, serialized writes, and side-effect freedom.
 */
export function compareParityOutcomes(
  baseline: JoyParityNormalizedOutcome,
  candidate: JoyParityNormalizedOutcome,
): JoyParityComparison {
  const mismatches: JoyParityMismatch[] = [];
  const check = (field: string, a: unknown, b: unknown): void => {
    if (JSON.stringify(a) !== JSON.stringify(b)) {
      mismatches.push(
        Object.freeze({
          traceId: baseline.traceId,
          domain: baseline.domain,
          field,
          baselineValue: a,
          candidateValue: b,
          severity: 'blocking' as const,
        }),
      );
    }
  };

  check('capability', baseline.capability, candidate.capability);
  check('status', baseline.status, candidate.status);
  check('errorCode', baseline.errorCode ?? null, candidate.errorCode ?? null);
  check('previewOnly', baseline.previewOnly, candidate.previewOnly);
  check('proposals', baseline.proposals, candidate.proposals);
  check('usage', baseline.usage, candidate.usage);
  check('receipts', baseline.receipts, candidate.receipts);
  check('cancellation', baseline.cancellation ?? null, candidate.cancellation ?? null);
  check(
    'recoveryPreservedApprovalIds',
    baseline.recoveryPreservedApprovalIds ?? [],
    candidate.recoveryPreservedApprovalIds ?? [],
  );
  check(
    'recoveryPreservedReceiptIds',
    baseline.recoveryPreservedReceiptIds ?? [],
    candidate.recoveryPreservedReceiptIds ?? [],
  );
  check('readSnapshotId', baseline.readSnapshotId, candidate.readSnapshotId);

  if (baseline.maxConcurrentWrites > 1 || candidate.maxConcurrentWrites > 1) {
    mismatches.push(
      Object.freeze({
        traceId: baseline.traceId,
        domain: baseline.domain,
        field: 'maxConcurrentWrites',
        baselineValue: baseline.maxConcurrentWrites,
        candidateValue: candidate.maxConcurrentWrites,
        severity: 'blocking' as const,
      }),
    );
  }
  if (baseline.sideEffectsPerformed !== 0 || candidate.sideEffectsPerformed !== 0) {
    mismatches.push(
      Object.freeze({
        traceId: baseline.traceId,
        domain: baseline.domain,
        field: 'sideEffectsPerformed',
        baselineValue: baseline.sideEffectsPerformed,
        candidateValue: candidate.sideEffectsPerformed,
        severity: 'blocking' as const,
      }),
    );
  }

  return Object.freeze({
    traceId: baseline.traceId,
    domain: baseline.domain,
    host: baseline.host,
    matched: mismatches.length === 0,
    mismatches: Object.freeze(mismatches),
    baseline,
    candidate,
  });
}

export interface RunParitySuiteOptions {
  readonly host: JoyParityHost;
  readonly traces: readonly JoyParityTraceInput[];
  readonly runCurrentHost: (trace: JoyParityTraceInput) => Promise<JoyParityNormalizedOutcome>;
  readonly runCommonEngine?: (trace: JoyParityTraceInput) => Promise<JoyParityNormalizedOutcome>;
}

/**
 * Runs both paths sequentially on isolated side-effect-free synthetic fixtures
 * (never executing both writers simultaneously) and produces a fail-closed
 * parity report + explicit rollback plan.
 */
export async function runParitySuite(options: RunParitySuiteOptions): Promise<JoyParityReport> {
  const runCommon =
    options.runCommonEngine ?? ((trace) => executeCommonEngineParityTrace(trace, options.host));
  const comparisons: JoyParityComparison[] = [];
  const coveredSet = new Set<JoyParityDomain>();

  for (const trace of options.traces) {
    // Run baseline and candidate sequentially on separate dry-run coordinators —
    // never execute two writers together.
    const baseline = await options.runCurrentHost(trace);
    const candidate = await runCommon(trace);
    comparisons.push(compareParityOutcomes(baseline, candidate));
    coveredSet.add(trace.domain);
  }

  const domainsCovered = Object.freeze(
    JOY_PARITY_DOMAINS.filter((domain) => coveredSet.has(domain)),
  );
  const missingDomains = Object.freeze(
    JOY_PARITY_DOMAINS.filter((domain) => !coveredSet.has(domain)),
  );
  const allDomainsCovered = missingDomains.length === 0;
  const mismatchCount = comparisons.reduce((sum, item) => sum + item.mismatches.length, 0);
  const ready = allDomainsCovered && mismatchCount === 0;

  return Object.freeze({
    contractVersion: JOY_PARITY_CONTRACT_VERSION,
    host: options.host,
    domainsCovered,
    missingDomains,
    allDomainsCovered,
    traceCount: options.traces.length,
    mismatchCount,
    comparisons: Object.freeze(comparisons),
    switchDecision: ready ? 'ready-for-qualified-switch' : 'blocked',
    rollbackPlan: Object.freeze({
      activeAuthoritativeWriter: 'current-host' as const,
      dualWriteForbidden: true as const,
      switchAllowed: ready,
      ...(ready
        ? {}
        : {
            blockingReason:
              mismatchCount > 0
                ? `${mismatchCount} parity mismatch(es) detected`
                : `Missing parity domains: ${missingDomains.join(', ')}`,
          }),
      rollbackSteps: DEFAULT_ROLLBACK_STEPS,
    }),
  });
}

const BASE_SNAPSHOT: JoyParitySnapshot = Object.freeze({
  snapshotId: 'snap-c109-v1',
  projectId: 'proj-parity-fixture',
  baseRevision: 'local-revision:v1:parity-001',
  capturedAt: '2026-12-17T00:00:00.000Z',
  clipIds: Object.freeze(['clip-intro', 'clip-main']),
  trackIds: Object.freeze(['track-v1', 'track-a1']),
  assetIds: Object.freeze(['asset-hero-mp4', 'asset-bed-wav']),
});

/**
 * Canonical 11-domain recorded synthetic trace corpus shared identically by
 * Desktop and CLI parity harnesses (`6B.1-05` & `6B.1-06`).
 */
export const CANONICAL_PARITY_TRACES: readonly JoyParityTraceInput[] = Object.freeze([
  {
    traceId: 'parity-01-plan-only',
    domain: 'plan-only',
    description: 'Plan-only capability emits structured proposal without mutating project state.',
    snapshot: BASE_SNAPSHOT,
    prompt: 'Outline a 2-step trim and title plan.',
    executionMode: 'preview-and-approve',
    capability: 'plan-only',
    scriptedSteps: [
      {
        kind: 'plan-only-output',
        operationKinds: ['timeline.trimClip', 'document.setText'],
        usage: { accuracy: 'measured', inputTokens: 210, outputTokens: 85, totalTokens: 295 },
      },
    ],
  },
  {
    traceId: 'parity-02-ordinary-editing',
    domain: 'ordinary-editing',
    description: 'Parallel snapshot reads followed by serialized timeline trim proposal.',
    snapshot: BASE_SNAPSHOT,
    prompt: 'Inspect intro and trim it cleanly.',
    executionMode: 'preview-and-approve',
    capability: 'tool-loop',
    scriptedSteps: [
      {
        kind: 'parallel-reads',
        reads: [
          { toolName: 'read_project_context', target: 'root' },
          { toolName: 'media_describe', target: 'asset-hero-mp4' },
        ],
        usage: { accuracy: 'measured', inputTokens: 320, outputTokens: 60, totalTokens: 380 },
      },
      {
        kind: 'serial-write',
        toolName: 'validate_proposal',
        operationKinds: ['timeline.trimClip'],
        changes: ['timeline'],
        previewOnly: true,
        usage: { accuracy: 'measured', inputTokens: 410, outputTokens: 90, totalTokens: 500 },
      },
    ],
  },
  {
    traceId: 'parity-03-stock',
    domain: 'stock',
    description: 'Stock search + serialized stock import proposal within network permission class.',
    snapshot: BASE_SNAPSHOT,
    prompt: 'Find and stage a sunset b-roll stock clip.',
    executionMode: 'preview-and-approve',
    capability: 'tool-loop',
    scriptedSteps: [
      {
        kind: 'parallel-reads',
        reads: [{ toolName: 'read_project_context', target: 'root' }],
        usage: { accuracy: 'measured', inputTokens: 180, outputTokens: 40, totalTokens: 220 },
      },
      {
        kind: 'serial-write',
        toolName: 'stock_import',
        operationKinds: ['media.importStock'],
        changes: ['timeline'],
        previewOnly: true,
        usage: { accuracy: 'measured', inputTokens: 260, outputTokens: 70, totalTokens: 330 },
      },
    ],
  },
  {
    traceId: 'parity-04-qc',
    domain: 'qc',
    description: 'QC report read + serialized QC repair proposal.',
    snapshot: BASE_SNAPSHOT,
    prompt: 'Inspect QC warnings and stage repair.',
    executionMode: 'preview-and-approve',
    capability: 'tool-loop',
    scriptedSteps: [
      {
        kind: 'parallel-reads',
        reads: [
          { toolName: 'read_project_context', target: 'root' },
          { toolName: 'qc_report_read', target: 'qc-latest' },
        ],
        usage: { accuracy: 'measured', inputTokens: 290, outputTokens: 55, totalTokens: 345 },
      },
      {
        kind: 'serial-write',
        toolName: 'qc_repair_run',
        operationKinds: ['timeline.moveClip'],
        changes: ['timeline'],
        previewOnly: true,
        usage: { accuracy: 'measured', inputTokens: 340, outputTokens: 80, totalTokens: 420 },
      },
    ],
  },
  {
    traceId: 'parity-05-media',
    domain: 'media',
    description: 'Bounded media observation reads (2 concurrent) + media attach staging.',
    snapshot: BASE_SNAPSHOT,
    prompt: 'Check audio transcript and media frames then stage caption edit.',
    executionMode: 'preview-and-approve',
    capability: 'tool-loop',
    scriptedSteps: [
      {
        kind: 'parallel-reads',
        reads: [
          { toolName: 'media_transcript', target: 'asset-bed-wav' },
          { toolName: 'media_frames', target: 'asset-hero-mp4' },
        ],
        usage: { accuracy: 'measured', inputTokens: 500, outputTokens: 90, totalTokens: 590 },
      },
      {
        kind: 'serial-write',
        toolName: 'validate_proposal',
        operationKinds: ['caption.updateCue'],
        changes: ['caption'],
        previewOnly: true,
        usage: { accuracy: 'measured', inputTokens: 560, outputTokens: 110, totalTokens: 670 },
      },
    ],
  },
  {
    traceId: 'parity-06-staging',
    domain: 'staging',
    description: 'Multi-operation compound proposal stays staged without premature commit.',
    snapshot: BASE_SNAPSHOT,
    prompt: 'Stage split and title update together.',
    executionMode: 'preview-and-approve',
    capability: 'tool-loop',
    scriptedSteps: [
      {
        kind: 'serial-write',
        toolName: 'validate_proposal',
        operationKinds: ['timeline.splitClip', 'document.setText'],
        changes: ['timeline', 'text'],
        previewOnly: true,
        usage: { accuracy: 'measured', inputTokens: 310, outputTokens: 105, totalTokens: 415 },
      },
    ],
  },
  {
    traceId: 'parity-07-suggest-preview',
    domain: 'suggest-preview',
    description: 'Suggest-only mode denies non-preview commit mutations explicitly.',
    snapshot: BASE_SNAPSHOT,
    prompt: 'Suggest edits without committing.',
    executionMode: 'suggest-only',
    capability: 'tool-loop',
    scriptedSteps: [
      {
        kind: 'serial-write',
        toolName: 'validate_proposal',
        operationKinds: ['timeline.removeClip'],
        changes: ['timeline'],
        previewOnly: false,
        commitReceiptId: 'rcpt-forbidden',
        usage: { accuracy: 'measured', inputTokens: 150, outputTokens: 35, totalTokens: 185 },
      },
    ],
  },
  {
    traceId: 'parity-08-cancellation',
    domain: 'cancellation',
    description: 'Cancellation aborts before second step and produces truthful active ack.',
    snapshot: BASE_SNAPSHOT,
    prompt: 'Inspect then cancel mid-run.',
    executionMode: 'preview-and-approve',
    capability: 'tool-loop',
    cancelAtStep: 1,
    scriptedSteps: [
      {
        kind: 'parallel-reads',
        reads: [{ toolName: 'read_project_context', target: 'root' }],
        usage: { accuracy: 'measured', inputTokens: 120, outputTokens: 30, totalTokens: 150 },
      },
      {
        kind: 'serial-write',
        toolName: 'validate_proposal',
        operationKinds: ['timeline.trimClip'],
        changes: ['timeline'],
        previewOnly: true,
        usage: { accuracy: 'measured', inputTokens: 200, outputTokens: 50, totalTokens: 250 },
      },
    ],
  },
  {
    traceId: 'parity-09-recovery',
    domain: 'recovery',
    description: 'Continuation expiry recovery retains pending approvals and committed receipts.',
    snapshot: BASE_SNAPSHOT,
    prompt: 'Resume after continuation expiry without replaying committed edits.',
    executionMode: 'preview-and-approve',
    capability: 'tool-loop',
    recoveryContext: {
      reason: 'expired',
      pendingApprovalIds: ['appr-pending-1'],
      committedReceiptIds: ['rcpt-committed-1'],
    },
    scriptedSteps: [
      {
        kind: 'answer',
        text: 'Resumed from verified public checkpoint.',
        usage: { accuracy: 'measured', inputTokens: 140, outputTokens: 45, totalTokens: 185 },
      },
    ],
  },
  {
    traceId: 'parity-10-usage',
    domain: 'usage',
    description: 'Unknown provider usage stays explicitly unknown rather than zero-filled.',
    snapshot: BASE_SNAPSHOT,
    prompt: 'Summarize timeline duration.',
    executionMode: 'preview-and-approve',
    capability: 'tool-loop',
    scriptedSteps: [
      {
        kind: 'answer',
        text: 'Total duration is 30 seconds.',
        usage: { accuracy: 'unknown' },
      },
    ],
  },
  {
    traceId: 'parity-11-receipt',
    domain: 'receipt',
    description: 'Approved serialized write emits exact normalized receipt semantics.',
    snapshot: BASE_SNAPSHOT,
    prompt: 'Apply approved clip trim.',
    executionMode: 'auto-apply-low-risk',
    capability: 'tool-loop',
    scriptedSteps: [
      {
        kind: 'serial-write',
        toolName: 'validate_proposal',
        operationKinds: ['timeline.trimClip'],
        changes: ['timeline'],
        previewOnly: false,
        commitReceiptId: 'rcpt-parity-11',
        usage: { accuracy: 'measured', inputTokens: 230, outputTokens: 65, totalTokens: 295 },
      },
    ],
  },
]);
