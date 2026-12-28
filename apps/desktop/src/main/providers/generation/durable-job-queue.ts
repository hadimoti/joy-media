/**
 * PA-Q-01, PA-Q-02, PA-Q-03: Additively versioned durable generation job queue
 * with single main-owned submission authority, exact approval digest persistence,
 * uncertain-send reconciliation (zero blind resubmission), and phase-specific
 * restart recovery with bounded local Worker leases.
 */

import { createHash } from 'node:crypto';
import {
  findForbiddenSecretPaths,
  type GenerationAdapterResult,
  type GenerationMediaKind,
  type OpaqueGenerationAccountRef,
} from './adapter-contract.js';

export const DURABLE_GENERATION_JOB_SCHEMA_VERSION = 2 as const;

export type DurableGenerationJobPhase =
  | 'queued'
  | 'submitting'
  | 'uncertain-send'
  | 'polling'
  | 'downloading'
  | 'importing'
  | 'completed'
  | 'cancelled'
  | 'failed';

/** Bounded local-only operations a Worker lease is permitted to execute (never remote submit/OAuth). */
export type WorkerLocalLeaseOperation = 'prepare-local' | 'probe-local' | 'publish-local';

export interface DurableGenerationAttempt {
  readonly attemptId: string;
  readonly idempotencyKey: string;
  readonly approvalDigest: string;
  readonly submittedAtMs: number;
  readonly providerTaskRef?: string | undefined;
  readonly uncertainReason?: string | undefined;
}

export interface DurableGenerationJobRecord {
  readonly schemaVersion: typeof DURABLE_GENERATION_JOB_SCHEMA_VERSION;
  readonly durableJobId: string;
  readonly projectId: string;
  readonly approvedRootId: string;
  readonly mediaKind: GenerationMediaKind;
  readonly providerId: string;
  readonly modelId: string;
  /** Permanent original-account ownership (never transferred on account switch). */
  readonly originalAccountRefId: string;
  readonly originalConnectionGeneration: number;
  readonly opaqueInputAssetRefs: readonly string[];
  readonly approvalDigest: string;
  readonly phase: DurableGenerationJobPhase;
  readonly activeAttempt?: DurableGenerationAttempt | undefined;
  readonly providerTaskRef?: string | undefined;
  /** Unknown progress remains strictly undefined (phase-only; never fabricated percentage). */
  readonly progressPercent?: number | undefined;
  readonly nextRetryAtMs?: number | undefined;
  readonly pollAttemptCount: number;
  readonly safeError?: string | undefined;
  readonly workerLease?:
    | {
        readonly leaseId: string;
        readonly operation: WorkerLocalLeaseOperation;
        readonly acquiredAtMs: number;
        readonly expiresAtMs: number;
      }
    | undefined;
  readonly updatedAtMs: number;
}

export interface GenerationApprovalInput {
  readonly durableJobId: string;
  readonly projectId: string;
  readonly approvedRootId: string;
  readonly accountRefId: string;
  readonly connectionGeneration: number;
  readonly providerId: string;
  readonly modelId: string;
  readonly mediaKind: GenerationMediaKind;
  readonly prompt: string;
  readonly opaqueInputAssetRefs: readonly string[];
  readonly quantity: number;
  readonly durationSeconds?: number | undefined;
  readonly aspectRatio?: string | undefined;
  readonly resolution?: string | undefined;
  readonly fps?: number | undefined;
  readonly seed?: number | undefined;
  readonly templateId?: string | undefined;
  readonly steps?: number | undefined;
  readonly negativePrompt?: string | undefined;
  readonly loraPreset?: string | undefined;
  readonly quoteId?: string | undefined;
  readonly estimatedCredits?: number | undefined;
}

/** Shared canonical collector for opaque input asset references across orchestrator & Live MCP. */
export function collectOpaqueInputRefs(input: {
  readonly opaqueInputAssetRefs?: readonly string[] | undefined;
  readonly startImageRef?: string | undefined;
  readonly endImageRef?: string | undefined;
  readonly referenceAssetRefs?: readonly string[] | undefined;
}): readonly string[] {
  const refs: string[] = [];
  if (input.opaqueInputAssetRefs) {
    for (const r of input.opaqueInputAssetRefs) refs.push(r);
  }
  if (input.startImageRef) refs.push(`start:${input.startImageRef}`);
  if (input.endImageRef) refs.push(`end:${input.endImageRef}`);
  if (input.referenceAssetRefs) {
    for (const r of input.referenceAssetRefs) refs.push(r);
  }
  return refs;
}

/** Deterministic SHA-256 digest binding the exact user-approved generation request. */
export function computeGenerationApprovalDigest(input: GenerationApprovalInput): string {
  const canonical = JSON.stringify({
    v: 1,
    durableJobId: input.durableJobId,
    projectId: input.projectId,
    approvedRootId: input.approvedRootId,
    accountRefId: input.accountRefId,
    connectionGeneration: input.connectionGeneration,
    providerId: input.providerId,
    modelId: input.modelId,
    mediaKind: input.mediaKind,
    prompt: input.prompt,
    opaqueInputAssetRefs: [...input.opaqueInputAssetRefs],
    quantity: input.quantity,
    durationSeconds: input.durationSeconds ?? null,
    aspectRatio: input.aspectRatio ?? null,
    resolution: input.resolution ?? null,
    fps: input.fps ?? null,
    seed: input.seed ?? null,
    templateId: input.templateId ?? null,
    steps: input.steps ?? null,
    negativePrompt: input.negativePrompt ?? null,
    loraPreset: input.loraPreset ?? null,
    quoteId: input.quoteId ?? null,
    estimatedCredits: input.estimatedCredits ?? null,
  });
  return createHash('sha256').update(canonical).digest('hex');
}

export interface RestartRecoveryPlan {
  readonly durableJobId: string;
  readonly action:
    | 'submit-main'
    | 'reconcile-uncertain-send'
    | 'poll-existing-task'
    | 'resume-download'
    | 'resume-local-import'
    | 'require-account-reauth'
    | 'terminal-noop';
  readonly providerTaskRef?: string | undefined;
  readonly delayMs: number;
  readonly reason: string;
}

export function computeBoundedPollDelayMs(
  pollAttemptCount: number,
  providerRetryAfterMs?: number | undefined,
): number {
  const base = Math.min(60_000, 1_500 * Math.pow(2, Math.min(6, Math.max(0, pollAttemptCount))));
  if (providerRetryAfterMs !== undefined && Number.isFinite(providerRetryAfterMs)) {
    return Math.max(500, Math.min(120_000, Math.round(providerRetryAfterMs)));
  }
  return base;
}

/**
 * In-memory / persistence-backed durable generation job authority owned strictly by Desktop main.
 * Enforces:
 * - Zero secret leakage into queue records (`findForbiddenSecretPaths`).
 * - Single-flight deduplication across concurrent windows & duplicate approval callbacks.
 * - Mandatory pre-submit persistence of exact `approvalDigest` + `attemptId` + `idempotencyKey`.
 * - Explicit `uncertain-send` fencing on post-send crash/timeout (zero blind resubmission).
 * - Bounded local-only Worker leases (Worker can NEVER submit remote jobs or fabricate completion).
 */
export class DurableGenerationJobQueue {
  private readonly records = new Map<string, DurableGenerationJobRecord>();
  private readonly attemptByKey = new Map<string, string>();
  private readonly nowMs: () => number;

  constructor(options?: { readonly nowMs?: (() => number) | undefined }) {
    this.nowMs = options?.nowMs ?? Date.now;
  }

  /** Additively migrate v1/legacy or persisted v2 records into v2 schema cleanly. */
  hydrate(record: DurableGenerationJobRecord): void {
    const leaks = findForbiddenSecretPaths(record);
    if (leaks.length > 0) {
      throw new Error(
        `Refused persisting forbidden secret fields in durable job queue: ${leaks.join(', ')}`,
      );
    }
    this.records.set(record.durableJobId, Object.freeze({ ...record }));
    if (record.activeAttempt) {
      this.attemptByKey.set(
        `${record.durableJobId}:${record.activeAttempt.approvalDigest}`,
        record.activeAttempt.attemptId,
      );
    }
  }

  get(durableJobId: string): DurableGenerationJobRecord | undefined {
    return this.records.get(durableJobId);
  }

  list(): readonly DurableGenerationJobRecord[] {
    return [...this.records.values()];
  }

  /**
   * Persist approved job & unique attempt BEFORE remote submission (PA-Q-02).
   * Concurrent windows / duplicate callbacks with the same `(durableJobId, approvalDigest)`
   * deterministically reuse the single logical attempt without double submission.
   */
  beginApprovedSubmission(options: {
    readonly approval: GenerationApprovalInput;
    readonly account: OpaqueGenerationAccountRef;
    readonly expectedApprovalDigest: string;
  }): GenerationAdapterResult<{
    readonly record: DurableGenerationJobRecord;
    readonly attempt: DurableGenerationAttempt;
    readonly deduplicated: boolean;
  }> {
    const computedDigest = computeGenerationApprovalDigest(options.approval);
    if (computedDigest !== options.expectedApprovalDigest) {
      return {
        status: 'refused',
        code: 'APPROVAL_REQUIRED',
        message:
          'Request payload no longer matches the persisted approval digest; fresh approval required.',
      };
    }
    if (
      options.approval.accountRefId !== options.account.accountRefId ||
      options.approval.connectionGeneration !== options.account.connectionGeneration
    ) {
      return {
        status: 'refused',
        code: 'ACCOUNT_MISMATCH',
        message: 'Approved account generation does not match the active bound account.',
      };
    }

    const existing = this.records.get(options.approval.durableJobId);
    const dedupeKey = `${options.approval.durableJobId}:${computedDigest}`;
    const existingAttemptId = this.attemptByKey.get(dedupeKey);

    if (existing) {
      if (existing.phase === 'uncertain-send') {
        return {
          status: 'refused',
          code: 'APPROVAL_REQUIRED',
          message: 'Previous submission outcome is uncertain; reconcile before any retry.',
        };
      }
      if (existingAttemptId && existing.activeAttempt?.attemptId === existingAttemptId) {
        return {
          status: 'succeeded',
          data: {
            record: existing,
            attempt: existing.activeAttempt,
            deduplicated: true,
          },
        };
      }
    }

    const now = this.nowMs();
    const attemptId = `attempt-${createHash('sha256')
      .update(`${options.approval.durableJobId}:${computedDigest}`)
      .digest('hex')
      .slice(0, 16)}`;
    const idempotencyKey = `joy-gen-${attemptId}`;
    const attempt: DurableGenerationAttempt = Object.freeze({
      attemptId,
      idempotencyKey,
      approvalDigest: computedDigest,
      submittedAtMs: now,
    });

    const record: DurableGenerationJobRecord = Object.freeze({
      schemaVersion: DURABLE_GENERATION_JOB_SCHEMA_VERSION,
      durableJobId: options.approval.durableJobId,
      projectId: options.approval.projectId,
      approvedRootId: options.approval.approvedRootId,
      mediaKind: options.approval.mediaKind,
      providerId: options.approval.providerId,
      modelId: options.approval.modelId,
      originalAccountRefId: options.account.accountRefId,
      originalConnectionGeneration: options.account.connectionGeneration,
      opaqueInputAssetRefs: Object.freeze([...options.approval.opaqueInputAssetRefs]),
      approvalDigest: computedDigest,
      phase: 'submitting',
      activeAttempt: attempt,
      pollAttemptCount: 0,
      updatedAtMs: now,
    });

    this.hydrate(record);
    return {
      status: 'succeeded',
      data: { record, attempt, deduplicated: false },
    };
  }

  /** Record remote provider acceptance with opaque `providerTaskRef` (transitions `submitting -> polling`). */
  recordProviderAccepted(
    durableJobId: string,
    attemptId: string,
    providerTaskRef: string,
    options?: {
      readonly progressPercent?: number | undefined;
      readonly retryAfterMs?: number | undefined;
    },
  ): DurableGenerationJobRecord {
    const existing = this.requireRecord(durableJobId);
    if (existing.activeAttempt?.attemptId !== attemptId) {
      throw new Error(`Attempt mismatch for ${durableJobId}`);
    }
    const now = this.nowMs();
    const next: DurableGenerationJobRecord = Object.freeze({
      ...existing,
      phase: 'polling',
      providerTaskRef,
      activeAttempt: Object.freeze({ ...existing.activeAttempt, providerTaskRef }),
      progressPercent:
        options?.progressPercent !== undefined && Number.isFinite(options.progressPercent)
          ? Math.max(0, Math.min(100, options.progressPercent))
          : undefined,
      nextRetryAtMs:
        now + computeBoundedPollDelayMs(existing.pollAttemptCount, options?.retryAfterMs),
      updatedAtMs: now,
    });
    this.hydrate(next);
    return next;
  }

  /**
   * Timeout or crash between send and receipt: persist explicit `uncertain-send` so
   * ordinary restart or retry NEVER blindly resubmits a potentially billed task (PA-Q-02).
   */
  recordUncertainSend(
    durableJobId: string,
    attemptId: string,
    safeReason: string,
  ): DurableGenerationJobRecord {
    const existing = this.requireRecord(durableJobId);
    if (existing.activeAttempt?.attemptId !== attemptId) {
      throw new Error(`Attempt mismatch for ${durableJobId}`);
    }
    const now = this.nowMs();
    const next: DurableGenerationJobRecord = Object.freeze({
      ...existing,
      phase: 'uncertain-send',
      activeAttempt: Object.freeze({ ...existing.activeAttempt, uncertainReason: safeReason }),
      safeError: safeReason,
      progressPercent: undefined,
      updatedAtMs: now,
    });
    this.hydrate(next);
    return next;
  }

  /**
   * Reconcile an `uncertain-send` after querying provider task listing / idempotency status.
   * Either attaches the discovered `providerTaskRef` (transitions to `polling`) or confirms
   * remote non-receipt so a fresh user-approved attempt can be authorized.
   */
  reconcileUncertainSend(
    durableJobId: string,
    outcome:
      | { readonly found: true; readonly providerTaskRef: string }
      | { readonly found: false; readonly reason: string },
  ): DurableGenerationJobRecord {
    const existing = this.requireRecord(durableJobId);
    if (existing.phase !== 'uncertain-send') {
      throw new Error(`Job ${durableJobId} is in phase ${existing.phase}, not uncertain-send`);
    }
    const now = this.nowMs();
    if (outcome.found) {
      const next: DurableGenerationJobRecord = Object.freeze({
        ...existing,
        phase: 'polling',
        providerTaskRef: outcome.providerTaskRef,
        safeError: undefined,
        activeAttempt: existing.activeAttempt
          ? Object.freeze({
              ...existing.activeAttempt,
              providerTaskRef: outcome.providerTaskRef,
              uncertainReason: undefined,
            })
          : undefined,
        updatedAtMs: now,
      });
      this.hydrate(next);
      return next;
    }
    const next: DurableGenerationJobRecord = Object.freeze({
      ...existing,
      phase: 'failed',
      safeError: outcome.reason,
      updatedAtMs: now,
    });
    this.hydrate(next);
    return next;
  }

  /** Acquire a bounded local-only Worker lease (`prepare-local`/`probe-local`/`publish-local` ONLY). */
  acquireWorkerLocalLease(
    durableJobId: string,
    operation: WorkerLocalLeaseOperation,
    ttlMs = 30_000,
  ): DurableGenerationJobRecord {
    const existing = this.requireRecord(durableJobId);
    const now = this.nowMs();
    const next: DurableGenerationJobRecord = Object.freeze({
      ...existing,
      workerLease: Object.freeze({
        leaseId: `lease-${durableJobId}-${operation}-${now}`,
        operation,
        acquiredAtMs: now,
        expiresAtMs: now + Math.max(1_000, ttlMs),
      }),
      updatedAtMs: now,
    });
    this.hydrate(next);
    return next;
  }

  /** Interrupting a local Worker lease NEVER abandons an accepted remote job or fabricates completion (PA-Q-01/03). */
  onWorkerLeaseInterrupted(durableJobId: string): DurableGenerationJobRecord {
    const existing = this.requireRecord(durableJobId);
    const now = this.nowMs();
    const preservedPhase: DurableGenerationJobPhase =
      existing.providerTaskRef !== undefined &&
      (existing.phase === 'polling' ||
        existing.phase === 'downloading' ||
        existing.phase === 'importing')
        ? existing.phase
        : existing.phase === 'submitting'
          ? 'uncertain-send'
          : existing.phase;
    const next: DurableGenerationJobRecord = Object.freeze({
      ...existing,
      phase: preservedPhase,
      workerLease: undefined,
      updatedAtMs: now,
    });
    this.hydrate(next);
    return next;
  }

  /** Transition persisted phase cleanly (e.g. `polling -> downloading -> importing -> completed`). */
  setPhase(
    durableJobId: string,
    phase: DurableGenerationJobPhase,
    options?: {
      readonly progressPercent?: number | undefined;
      readonly safeError?: string | undefined;
      readonly bumpPollCount?: boolean | undefined;
    },
  ): DurableGenerationJobRecord {
    const existing = this.requireRecord(durableJobId);
    const now = this.nowMs();
    const pollAttemptCount =
      options?.bumpPollCount === true ? existing.pollAttemptCount + 1 : existing.pollAttemptCount;
    const next: DurableGenerationJobRecord = Object.freeze({
      ...existing,
      phase,
      pollAttemptCount,
      progressPercent: options?.progressPercent,
      safeError: options?.safeError,
      updatedAtMs: now,
    });
    this.hydrate(next);
    return next;
  }

  /**
   * Phase-specific restart recovery router (PA-Q-03).
   * Preserves original account binding, respects unavailable-account reauth, keeps missing
   * post-send task IDs strictly uncertain, and polls existing tasks with bounded backoff.
   */
  planRestartRecovery(
    durableJobId: string,
    options: {
      readonly originalAccountAvailable: boolean;
      readonly providerRetryAfterMs?: number | undefined;
    },
  ): RestartRecoveryPlan {
    const record = this.requireRecord(durableJobId);
    if (record.phase === 'completed' || record.phase === 'cancelled' || record.phase === 'failed') {
      return {
        durableJobId,
        action: 'terminal-noop',
        delayMs: 0,
        reason: `Job is already terminal (${record.phase}).`,
      };
    }
    if (
      !options.originalAccountAvailable &&
      (record.phase === 'queued' ||
        record.phase === 'submitting' ||
        record.phase === 'uncertain-send' ||
        record.phase === 'polling' ||
        record.phase === 'downloading')
    ) {
      return {
        durableJobId,
        action: 'require-account-reauth',
        providerTaskRef: record.providerTaskRef,
        delayMs: 0,
        reason: `Original bound account (${record.originalAccountRefId}) is unavailable; explicit account recovery required.`,
      };
    }
    if (record.phase === 'queued') {
      return {
        durableJobId,
        action: 'submit-main',
        delayMs: 0,
        reason: 'Queued job has not been submitted yet; main owns submission.',
      };
    }
    if (record.phase === 'submitting' || record.phase === 'uncertain-send') {
      return {
        durableJobId,
        action: 'reconcile-uncertain-send',
        providerTaskRef: record.providerTaskRef,
        delayMs: computeBoundedPollDelayMs(record.pollAttemptCount, options.providerRetryAfterMs),
        reason: 'Submission interrupted before provider receipt; reconcile before any retry.',
      };
    }
    if (record.phase === 'polling') {
      if (!record.providerTaskRef) {
        return {
          durableJobId,
          action: 'reconcile-uncertain-send',
          delayMs: computeBoundedPollDelayMs(record.pollAttemptCount, options.providerRetryAfterMs),
          reason: 'Polling job is missing providerTaskRef; treating as uncertain-send.',
        };
      }
      return {
        durableJobId,
        action: 'poll-existing-task',
        providerTaskRef: record.providerTaskRef,
        delayMs: computeBoundedPollDelayMs(record.pollAttemptCount, options.providerRetryAfterMs),
        reason: 'Resuming bounded polling of existing accepted remote task.',
      };
    }
    if (record.phase === 'downloading') {
      return {
        durableJobId,
        action: 'resume-download',
        providerTaskRef: record.providerTaskRef,
        delayMs: 0,
        reason: 'Resuming authorized download without regenerating media.',
      };
    }
    return {
      durableJobId,
      action: 'resume-local-import',
      providerTaskRef: record.providerTaskRef,
      delayMs: 0,
      reason: 'Resuming local probe and verified Library publication via bounded Worker lease.',
    };
  }

  private requireRecord(durableJobId: string): DurableGenerationJobRecord {
    const existing = this.records.get(durableJobId);
    if (!existing) throw new Error(`Unknown durable generation job: ${durableJobId}`);
    return existing;
  }
}
