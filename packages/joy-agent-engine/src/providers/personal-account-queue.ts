/**
 * PA-Q-01..PA-Q-06 — Browser-safe Main-Owned Durable Personal Generation Job Coordinator,
 * Approval Digest Fencing, Phase-Specific Restart Recovery, Independent Cancel/Track/Transfer/Publish
 * States, Approved Root Verification, and Per-Output Provenance Store.
 *
 * ZERO `node:*` imports.
 */

export type DurableJobPhase =
  | 'queued'
  | 'submitting'
  | 'uncertain-send'
  | 'polling'
  | 'downloading'
  | 'importing'
  | 'completed'
  | 'failed'
  | 'cancelled';

export type WorkerLocalLeaseKind = 'prepare-local' | 'probe-local' | 'publish-local';

export type RemoteCancellationState =
  | 'none'
  | 'cancel-before-send'
  | 'remote-cancel-requested'
  | 'remote-cancel-confirmed'
  | 'late-billable-result';

export type JobTrackingState = 'active' | 'stop-tracking';
export type TransferState = 'idle' | 'downloading' | 'failed-retryable' | 'verified';
export type PublicationState = 'pending' | 'paused-root-issue' | 'published';

export interface PersonalGenerationJobRecord {
  readonly jobId: string;
  readonly legacyRouteCompatible: boolean;
  readonly providerId: string;
  readonly accountRef: string;
  readonly connectionGeneration: number;
  readonly approvedRootId: string;
  readonly approvalDigest: string;
  readonly idempotencyKey: string;
  readonly attemptId: string;
  readonly phase: DurableJobPhase;
  readonly remoteTaskId?: string;
  readonly authorizedResultRef?: string;
  readonly progressPercent?: number;
  readonly remoteCancellationState: RemoteCancellationState;
  readonly trackingState: JobTrackingState;
  readonly transferState: TransferState;
  readonly publicationState: PublicationState;
  readonly libraryAssetId?: string;
  readonly safeError?: string;
  readonly nextRetryAtMs?: number;
  readonly pausedByJoyCode?: boolean;
}

export interface OutputProvenanceRecord {
  readonly provenanceKey: string;
  readonly jobId: string;
  readonly attemptId: string;
  readonly outputOrdinal: number;
  readonly approvedRootId: string;
  readonly contentDigest: string;
  readonly libraryAssetId: string;
  readonly providerId: string;
  readonly model: string;
  readonly seed?: number;
  readonly importedAtIso: string;
  readonly undoPlacementClaimsRefund: false;
}

/**
 * Deterministic browser-safe FNV-1a 64-bit hex digest for immutable approval payloads (zero `node:crypto`).
 */
export function computeCanonicalApprovalDigest(payload: Record<string, unknown>): string {
  const canonical = JSON.stringify(
    Object.keys(payload)
      .sort()
      .reduce<Record<string, unknown>>((acc, key) => {
        acc[key] = payload[key];
        return acc;
      }, {}),
  );
  let h1 = 0xcbf29ce484222325n;
  const prime = 0x100000001b3n;
  const mask = 0xffffffffffffffffn;
  for (let i = 0; i < canonical.length; i += 1) {
    h1 ^= BigInt(canonical.charCodeAt(i));
    h1 = (h1 * prime) & mask;
  }
  return `pa-dig-${h1.toString(16).padStart(16, '0')}`;
}

/**
 * PA-Q-01: Legacy route compatibility mapping (MiniMax / legacy generation routes resolve to
 * the unified Jobs/transcript durable job identity without losing history).
 */
export function resolveLegacyGenerationJobRoute(legacyRouteId: string): {
  readonly normalizedRoute: string;
  readonly preservedLegacyAlias: string;
} {
  const trimmed = legacyRouteId.trim();
  if (trimmed.startsWith('minimax:') || trimmed.startsWith('legacy-gen:')) {
    return {
      normalizedRoute: `jobs/generation/${trimmed.split(':').slice(1).join(':')}`,
      preservedLegacyAlias: trimmed,
    };
  }
  return {
    normalizedRoute: trimmed.startsWith('jobs/') ? trimmed : `jobs/generation/${trimmed}`,
    preservedLegacyAlias: trimmed,
  };
}

/**
 * PA-Q-02 & PA-Q-03: Phase-specific restart recovery planner.
 * Never blinds-resubmits an `uncertain-send` job without reconciliation and never abandons
 * an accepted remote job due to local Worker interruption.
 */
export function planPersonalJobRestartRecovery(
  job: PersonalGenerationJobRecord,
  options: { readonly accountAvailable: boolean; readonly nowMs: number },
): {
  readonly action:
    | 'reconcile-before-retry'
    | 'require-account-reconnect'
    | 'resume-poll'
    | 'retry-download-authorized-ref'
    | 'reconcile-local-import'
    | 'submit-queued'
    | 'terminal-noop';
  readonly nextRetryAtMs?: number;
  readonly message: string;
} {
  if (job.phase === 'completed' || job.phase === 'failed' || job.phase === 'cancelled') {
    return {
      action: 'terminal-noop',
      message: `Job ${job.jobId} is already in terminal phase ${job.phase}.`,
    };
  }
  if (
    !options.accountAvailable &&
    (job.phase === 'polling' || job.phase === 'downloading' || job.phase === 'uncertain-send')
  ) {
    return {
      action: 'require-account-reconnect',
      message: `Reconnect original account (${job.accountRef}) to reconcile ${job.phase} job without transferring debit.`,
    };
  }
  if (job.phase === 'uncertain-send' || (job.phase === 'submitting' && !job.remoteTaskId)) {
    return {
      action: 'reconcile-before-retry',
      nextRetryAtMs: options.nowMs + 5_000,
      message:
        'Submission outcome uncertain; reconcile provider idempotency receipt before any retry.',
    };
  }
  if (job.phase === 'polling') {
    return {
      action: 'resume-poll',
      nextRetryAtMs: options.nowMs + 2_000,
      message: `Resuming remote status poll for task ${job.remoteTaskId ?? 'unknown'}.`,
    };
  }
  if (job.phase === 'downloading') {
    return {
      action: 'retry-download-authorized-ref',
      nextRetryAtMs: options.nowMs + 1_000,
      message: 'Retrying download from authorized result reference without regenerating media.',
    };
  }
  if (job.phase === 'importing') {
    return {
      action: 'reconcile-local-import',
      message: 'Reconciling verified local staging bytes against Library catalog entry.',
    };
  }
  return {
    action: 'submit-queued',
    message: 'Submitting approved queued job with persisted idempotency key.',
  };
}

/**
 * PA-Q-05: Verified bounded download & approved Library root publication.
 * Pauses cleanly on missing/read-only/full/changed root WITHOUT silent primary-root fallback.
 */
export function verifyAndPublishApprovedOutput(input: {
  readonly sourceHost: string;
  readonly allowedHosts: readonly string[];
  readonly bytes: number;
  readonly maxBytes: number;
  readonly elapsedMs: number;
  readonly maxElapsedMs: number;
  readonly decodedFormatValid: boolean;
  readonly approvedRootId: string;
  readonly rootState: 'ready' | 'missing' | 'read-only' | 'full' | 'witness-changed';
  readonly localAssetRegistered: boolean;
  readonly opaqueLibraryAssetId?: string;
}):
  | { readonly publicationState: 'published'; readonly libraryAssetId: string }
  | {
      readonly publicationState: 'paused-root-issue';
      readonly code: string;
      readonly fallbackToPrimaryUsed: false;
    }
  | {
      readonly publicationState: 'pending';
      readonly code: string;
      readonly actionableError: string;
    } {
  if (!input.allowedHosts.includes(input.sourceHost)) {
    return {
      publicationState: 'pending',
      code: 'UNPINNED_DOWNLOAD_HOST',
      actionableError: `Download host "${input.sourceHost}" is not in the pinned provider CDN allowlist.`,
    };
  }
  if (input.bytes <= 0 || input.bytes > input.maxBytes) {
    return {
      publicationState: 'pending',
      code: 'DOWNLOAD_SIZE_VIOLATION',
      actionableError: `Output size (${input.bytes} B) exceeds bounded limit (${input.maxBytes} B).`,
    };
  }
  if (input.elapsedMs > input.maxElapsedMs) {
    return {
      publicationState: 'pending',
      code: 'DOWNLOAD_TIMEOUT_VIOLATION',
      actionableError: `Download exceeded bounded transfer window (${input.maxElapsedMs} ms).`,
    };
  }
  if (!input.decodedFormatValid) {
    return {
      publicationState: 'pending',
      code: 'CORRUPT_MEDIA_OUTPUT',
      actionableError: 'Downloaded artifact failed independent media decode check.',
    };
  }
  if (input.rootState !== 'ready') {
    return {
      publicationState: 'paused-root-issue',
      code: `APPROVED_ROOT_${input.rootState.toUpperCase().replaceAll('-', '_')}`,
      fallbackToPrimaryUsed: false,
    };
  }
  if (!input.localAssetRegistered || !input.opaqueLibraryAssetId?.trim()) {
    return {
      publicationState: 'pending',
      code: 'LIBRARY_ASSET_ID_REQUIRED',
      actionableError: 'Completion requires registered local asset and opaque Library asset ID.',
    };
  }
  return {
    publicationState: 'published',
    libraryAssetId: input.opaqueLibraryAssetId,
  };
}

/**
 * PA-Q-01..PA-Q-06 Coordinator managing single-flight approvals, JoyCode pause isolation,
 * independent cancel/stop-tracking/download-retry, and exactly-once per-output provenance.
 */
export function createPersonalAccountJobCoordinator() {
  const jobs = new Map<string, PersonalGenerationJobRecord>();
  const approvalDedupe = new Map<string, string>();
  const provenanceByKey = new Map<string, OutputProvenanceRecord>();
  const provenanceBySlot = new Map<string, OutputProvenanceRecord>();

  return {
    submitApprovedJob(input: {
      readonly jobId: string;
      readonly providerId: string;
      readonly accountRef: string;
      readonly connectionGeneration: number;
      readonly approvedRootId: string;
      readonly approvalDigest: string;
      readonly idempotencyKey: string;
      readonly attemptId: string;
    }): { readonly job: PersonalGenerationJobRecord; readonly deduplicated: boolean } {
      const dedupeKey = `${input.accountRef}:${input.approvalDigest}:${input.idempotencyKey}`;
      const existingId = approvalDedupe.get(dedupeKey);
      if (existingId && jobs.has(existingId)) {
        return { job: jobs.get(existingId)!, deduplicated: true };
      }
      const record: PersonalGenerationJobRecord = Object.freeze({
        jobId: input.jobId,
        legacyRouteCompatible: true,
        providerId: input.providerId,
        accountRef: input.accountRef,
        connectionGeneration: input.connectionGeneration,
        approvedRootId: input.approvedRootId,
        approvalDigest: input.approvalDigest,
        idempotencyKey: input.idempotencyKey,
        attemptId: input.attemptId,
        phase: 'submitting',
        remoteCancellationState: 'none',
        trackingState: 'active',
        transferState: 'idle',
        publicationState: 'pending',
      });
      jobs.set(record.jobId, record);
      approvalDedupe.set(dedupeKey, record.jobId);
      return { job: record, deduplicated: false };
    },

    markUncertainSend(jobId: string, reason: string): PersonalGenerationJobRecord {
      const current = jobs.get(jobId);
      if (!current) throw new Error(`Unknown job: ${jobId}`);
      const next: PersonalGenerationJobRecord = Object.freeze({
        ...current,
        phase: 'uncertain-send',
        safeError: reason,
      });
      jobs.set(jobId, next);
      return next;
    },

    markRemoteAccepted(jobId: string, remoteTaskId: string): PersonalGenerationJobRecord {
      const current = jobs.get(jobId);
      if (!current) throw new Error(`Unknown job: ${jobId}`);
      const next: PersonalGenerationJobRecord = Object.freeze({
        ...current,
        phase: 'polling',
        remoteTaskId,
      });
      jobs.set(jobId, next);
      return next;
    },

    /** PA-Q-04: JoyCode pause records independent job identity without cancelling or charging. */
    recordJoyCodePause(jobId: string): PersonalGenerationJobRecord {
      const current = jobs.get(jobId);
      if (!current) throw new Error(`Unknown job: ${jobId}`);
      const next: PersonalGenerationJobRecord = Object.freeze({
        ...current,
        pausedByJoyCode: true,
      });
      jobs.set(jobId, next);
      return next;
    },

    /** PA-Q-04: Separate remote cancel request (never claims refund from local abort). */
    requestRemoteCancel(jobId: string): PersonalGenerationJobRecord {
      const current = jobs.get(jobId);
      if (!current) throw new Error(`Unknown job: ${jobId}`);
      const remoteCancellationState: RemoteCancellationState =
        current.phase === 'queued' ? 'cancel-before-send' : 'remote-cancel-requested';
      const next: PersonalGenerationJobRecord = Object.freeze({
        ...current,
        remoteCancellationState,
      });
      jobs.set(jobId, next);
      return next;
    },

    /** PA-Q-04: Stop tracking locally without implying remote cancel or refund. */
    stopTracking(jobId: string): PersonalGenerationJobRecord {
      const current = jobs.get(jobId);
      if (!current) throw new Error(`Unknown job: ${jobId}`);
      const next: PersonalGenerationJobRecord = Object.freeze({
        ...current,
        trackingState: 'stop-tracking',
      });
      jobs.set(jobId, next);
      return next;
    },

    /** PA-Q-04: Retry download reuses authorizedResultRef and NEVER regenerates media. */
    retryDownload(
      jobId: string,
      authorizedResultRef: string,
    ): {
      readonly job: PersonalGenerationJobRecord;
      readonly regenerated: false;
    } {
      const current = jobs.get(jobId);
      if (!current) throw new Error(`Unknown job: ${jobId}`);
      const next: PersonalGenerationJobRecord = Object.freeze({
        ...current,
        phase: 'downloading',
        authorizedResultRef,
        transferState: 'downloading',
      });
      jobs.set(jobId, next);
      return { job: next, regenerated: false };
    },

    /**
     * PA-Q-06: Per-output provenance keyed by (attemptId, outputOrdinal, approvedRootId, contentDigest).
     * Identical bytes across jobs/ordinals/roots keep independent history; conflicting retry bytes
     * on the same (attemptId, outputOrdinal, approvedRootId) fail closed for reconciliation.
     */
    recordOutputProvenance(input: {
      readonly jobId: string;
      readonly attemptId: string;
      readonly outputOrdinal: number;
      readonly approvedRootId: string;
      readonly contentDigest: string;
      readonly libraryAssetId: string;
      readonly providerId: string;
      readonly model: string;
      readonly seed?: number;
      readonly importedAtIso: string;
    }):
      | {
          readonly status: 'recorded' | 'reconciled-existing';
          readonly record: OutputProvenanceRecord;
        }
      | { readonly status: 'conflict-reconciliation-required'; readonly existingDigest: string } {
      const slotKey = `${input.attemptId}:${input.outputOrdinal}:${input.approvedRootId}`;
      const fullKey = `${slotKey}:${input.contentDigest}`;
      const existingSlot = provenanceBySlot.get(slotKey);
      if (existingSlot) {
        if (existingSlot.contentDigest !== input.contentDigest) {
          return {
            status: 'conflict-reconciliation-required',
            existingDigest: existingSlot.contentDigest,
          };
        }
        return { status: 'reconciled-existing', record: existingSlot };
      }

      const record: OutputProvenanceRecord = Object.freeze({
        provenanceKey: fullKey,
        jobId: input.jobId,
        attemptId: input.attemptId,
        outputOrdinal: input.outputOrdinal,
        approvedRootId: input.approvedRootId,
        contentDigest: input.contentDigest,
        libraryAssetId: input.libraryAssetId,
        providerId: input.providerId,
        model: input.model,
        ...(input.seed === undefined ? {} : { seed: input.seed }),
        importedAtIso: input.importedAtIso,
        undoPlacementClaimsRefund: false,
      });
      provenanceByKey.set(fullKey, record);
      provenanceBySlot.set(slotKey, record);

      const job = jobs.get(input.jobId);
      if (job) {
        jobs.set(
          input.jobId,
          Object.freeze({
            ...job,
            phase: 'completed',
            transferState: 'verified',
            publicationState: 'published',
            libraryAssetId: input.libraryAssetId,
          }),
        );
      }
      return { status: 'recorded', record };
    },

    getJob(jobId: string) {
      return jobs.get(jobId) ?? null;
    },

    listProvenance(): readonly OutputProvenanceRecord[] {
      return [...provenanceByKey.values()];
    },
  };
}
