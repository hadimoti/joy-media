/**
 * PA-Q-04, PA-Q-05, PA-Q-06: Independent cancellation/tracking/transfer/publication
 * state machine, pinned bounded download & root-witness verification, and
 * independent per-output provenance with exactly-once import receipts.
 */

import { createHash } from 'node:crypto';
import type { GenerationMediaKind } from './adapter-contract.js';

export type RemoteCancellationState =
  | 'active'
  | 'cancel-before-send'
  | 'remote-cancel-requested'
  | 'remote-cancel-confirmed'
  | 'stop-tracking'
  | 'late-billable-result';

export type TransferState = 'idle' | 'downloading' | 'verified' | 'retry-needed' | 'failed';
export type PublicationState =
  'pending' | 'paused-root-error' | 'reconciliation-required' | 'published';

export interface SeparatedJobLifecycleState {
  readonly durableJobId: string;
  readonly providerTaskRef?: string | undefined;
  readonly cancellationState: RemoteCancellationState;
  readonly transferState: TransferState;
  readonly publicationState: PublicationState;
  readonly authorizedResultRef?: string | undefined;
  readonly impliesRefund: false;
  readonly settlementReconciliationPermitted: boolean;
  readonly joyCodePauseJobId?: string | undefined;
  readonly joyCodePauseCanCancelOrCharge: false;
  readonly regenerationTriggered: false;
}

export function createSeparatedJobLifecycle(
  durableJobId: string,
  providerTaskRef?: string,
): SeparatedJobLifecycleState {
  return Object.freeze({
    durableJobId,
    providerTaskRef,
    cancellationState: 'active',
    transferState: 'idle',
    publicationState: 'pending',
    impliesRefund: false,
    settlementReconciliationPermitted: providerTaskRef !== undefined,
    joyCodePauseCanCancelOrCharge: false,
    regenerationTriggered: false,
  });
}

/**
 * Transition remote cancellation, tracking, JoyCode pause, or authorized download retry
 * without conflating local abort with remote cancellation/refund or triggering regeneration (PA-Q-04).
 */
export function transitionSeparatedJobLifecycle(
  state: SeparatedJobLifecycleState,
  event:
    | { readonly type: 'cancel-before-send' }
    | { readonly type: 'request-remote-cancel' }
    | { readonly type: 'confirm-remote-cancel' }
    | { readonly type: 'stop-tracking' }
    | { readonly type: 'late-billable-result'; readonly authorizedResultRef: string }
    | { readonly type: 'local-download-abort' }
    | { readonly type: 'retry-download'; readonly authorizedResultRef: string }
    | { readonly type: 'joycode-pause-recorded'; readonly pauseJobId: string },
): SeparatedJobLifecycleState {
  switch (event.type) {
    case 'cancel-before-send':
      if (state.providerTaskRef !== undefined) {
        // Accepted remote work cannot revert to cancel-before-send; escalate to remote-cancel-requested.
        return Object.freeze({
          ...state,
          cancellationState: 'remote-cancel-requested',
          settlementReconciliationPermitted: true,
        });
      }
      return Object.freeze({
        ...state,
        cancellationState: 'cancel-before-send',
        settlementReconciliationPermitted: false,
      });
    case 'request-remote-cancel':
      return Object.freeze({
        ...state,
        cancellationState: 'remote-cancel-requested',
        settlementReconciliationPermitted: true,
      });
    case 'confirm-remote-cancel':
      return Object.freeze({
        ...state,
        cancellationState: 'remote-cancel-confirmed',
        settlementReconciliationPermitted: true,
      });
    case 'stop-tracking':
      return Object.freeze({
        ...state,
        cancellationState: 'stop-tracking',
        settlementReconciliationPermitted: state.providerTaskRef !== undefined,
      });
    case 'late-billable-result':
      return Object.freeze({
        ...state,
        cancellationState: 'late-billable-result',
        authorizedResultRef: event.authorizedResultRef,
        transferState: 'retry-needed',
        settlementReconciliationPermitted: true,
      });
    case 'local-download-abort':
      // Local abort affects ONLY transferState — NEVER implies remote cancel or refund!
      return Object.freeze({
        ...state,
        transferState: 'retry-needed',
      });
    case 'retry-download':
      if (!event.authorizedResultRef || event.authorizedResultRef.trim().length === 0) {
        throw new Error(
          'Download retry requires an authorized result reference; never regenerate media.',
        );
      }
      return Object.freeze({
        ...state,
        authorizedResultRef: event.authorizedResultRef,
        transferState: 'downloading',
      });
    case 'joycode-pause-recorded':
      // JoyCode pause records independent job identity without cancelling or authorizing spend.
      return Object.freeze({
        ...state,
        joyCodePauseJobId: event.pauseJobId,
      });
  }
}

export interface ApprovedLibraryRootWitness {
  readonly rootId: string;
  readonly catalogWitness: string;
  readonly exists: boolean;
  readonly writable: boolean;
  readonly freeBytes: number;
}

export interface BoundedDownloadPublicationRequest {
  readonly approvedRootId: string;
  readonly expectedCatalogWitness: string;
  readonly liveRoot: ApprovedLibraryRootWitness;
  readonly mediaKind: GenerationMediaKind;
  readonly sourceHost: string;
  readonly allowedHosts: readonly string[];
  readonly stagedBytes: Uint8Array;
  readonly maxAllowedBytes: number;
  readonly elapsedDownloadMs: number;
  readonly maxAllowedDownloadMs: number;
  readonly decodedFormatValid: boolean;
  readonly registerVerifiedLocalAsset: (input: {
    readonly rootId: string;
    readonly sha256: string;
    readonly bytes: number;
  }) => Promise<{ readonly localAssetHandle: string }>;
  readonly addToLibraryCatalog: (input: {
    readonly rootId: string;
    readonly localAssetHandle: string;
    readonly sha256: string;
  }) => Promise<{ readonly libraryAssetId: string }>;
}

export type BoundedDownloadPublicationResult =
  | {
      readonly ok: true;
      readonly publicationState: 'published';
      readonly approvedRootId: string;
      readonly localAssetHandle: string;
      readonly libraryAssetId: string;
      readonly sha256: string;
      readonly bytes: number;
      readonly fellBackToPrimaryRoot: false;
    }
  | {
      readonly ok: false;
      readonly publicationState: 'paused-root-error' | 'pending';
      readonly code:
        | 'HOST_NOT_PINNED'
        | 'SIZE_LIMIT_EXCEEDED'
        | 'TIMEOUT_EXCEEDED'
        | 'INVALID_FORMAT'
        | 'ROOT_UNAVAILABLE_OR_CHANGED'
        | 'MISSING_LIBRARY_ASSET_ID';
      readonly reason: string;
      readonly fellBackToPrimaryRoot: false;
    };

/**
 * Verifies pinned CDN/provider host, size/time/format limits, root ID & catalog witness,
 * registers verified local asset BEFORE Library catalog add, and requires an opaque
 * Library asset ID for completion (PA-Q-05). Never silently falls back to the primary root.
 */
export async function verifyAndPublishGenerationOutput(
  request: BoundedDownloadPublicationRequest,
): Promise<BoundedDownloadPublicationResult> {
  const normalizedHost = request.sourceHost.trim().toLowerCase();
  const pinned = request.allowedHosts.some((host) => host.trim().toLowerCase() === normalizedHost);
  if (!pinned) {
    return {
      ok: false,
      publicationState: 'pending',
      code: 'HOST_NOT_PINNED',
      reason: `Download host "${request.sourceHost}" is not in the reviewed provider/CDN pin allowlist.`,
      fellBackToPrimaryRoot: false,
    };
  }
  if (request.elapsedDownloadMs > request.maxAllowedDownloadMs) {
    return {
      ok: false,
      publicationState: 'pending',
      code: 'TIMEOUT_EXCEEDED',
      reason: `Download exceeded bounded time limit (${request.maxAllowedDownloadMs} ms).`,
      fellBackToPrimaryRoot: false,
    };
  }
  if (
    request.stagedBytes.byteLength === 0 ||
    request.stagedBytes.byteLength > request.maxAllowedBytes
  ) {
    return {
      ok: false,
      publicationState: 'pending',
      code: 'SIZE_LIMIT_EXCEEDED',
      reason: `Staged output size (${request.stagedBytes.byteLength} bytes) violates bounded limit (1..${request.maxAllowedBytes}).`,
      fellBackToPrimaryRoot: false,
    };
  }
  if (!request.decodedFormatValid) {
    return {
      ok: false,
      publicationState: 'pending',
      code: 'INVALID_FORMAT',
      reason: `Downloaded ${request.mediaKind} failed local decode/format verification.`,
      fellBackToPrimaryRoot: false,
    };
  }

  // Revalidate approved root & catalog witness — pause without silent primary-root fallback!
  const root = request.liveRoot;
  if (
    root.rootId !== request.approvedRootId ||
    root.catalogWitness !== request.expectedCatalogWitness ||
    !root.exists ||
    !root.writable ||
    root.freeBytes < request.stagedBytes.byteLength
  ) {
    return {
      ok: false,
      publicationState: 'paused-root-error',
      code: 'ROOT_UNAVAILABLE_OR_CHANGED',
      reason: `Approved Library root "${request.approvedRootId}" is missing, changed, read-only, or full; publication paused without primary-root fallback.`,
      fellBackToPrimaryRoot: false,
    };
  }

  const sha256 = createHash('sha256').update(request.stagedBytes).digest('hex');
  const registered = await request.registerVerifiedLocalAsset({
    rootId: request.approvedRootId,
    sha256,
    bytes: request.stagedBytes.byteLength,
  });
  const added = await request.addToLibraryCatalog({
    rootId: request.approvedRootId,
    localAssetHandle: registered.localAssetHandle,
    sha256,
  });
  if (!added.libraryAssetId || added.libraryAssetId.trim().length === 0) {
    return {
      ok: false,
      publicationState: 'pending',
      code: 'MISSING_LIBRARY_ASSET_ID',
      reason: 'Output completion requires a verified opaque Library asset ID.',
      fellBackToPrimaryRoot: false,
    };
  }

  return {
    ok: true,
    publicationState: 'published',
    approvedRootId: request.approvedRootId,
    localAssetHandle: registered.localAssetHandle,
    libraryAssetId: added.libraryAssetId,
    sha256,
    bytes: request.stagedBytes.byteLength,
    fellBackToPrimaryRoot: false,
  };
}

export interface GenerationOutputProvenanceRecord {
  readonly outputKey: string;
  readonly importReceiptId: string;
  readonly durableJobId: string;
  readonly attemptId: string;
  readonly outputOrdinal: number;
  readonly approvedRootId: string;
  readonly sha256: string;
  readonly bytes: number;
  readonly libraryAssetId: string;
  readonly providerId: string;
  readonly modelId: string;
  readonly parametersHash: string;
  readonly seed?: number | undefined;
  readonly createdAt: string;
  readonly usageCredits?: number | undefined;
  /** Timeline placement is always a separate revision-checked Undoable edit. */
  readonly timelinePlacementSeparate: true;
}

/**
 * Independent per-output provenance & exactly-once import receipt store (PA-Q-06).
 * Keyed by `(attemptId, outputOrdinal, approvedRootId, sha256)` — distinct from content-addressed
 * asset identity so identical bytes across jobs/ordinals/roots keep independent history while
 * conflicting retry bytes for the same `(attemptId, outputOrdinal)` require reconciliation.
 */
export class GenerationOutputProvenanceStore {
  private readonly byOutputKey = new Map<string, GenerationOutputProvenanceRecord>();
  private readonly byAttemptOrdinal = new Map<string, GenerationOutputProvenanceRecord>();

  recordOrReconcileImport(
    input: Omit<
      GenerationOutputProvenanceRecord,
      'outputKey' | 'importReceiptId' | 'timelinePlacementSeparate'
    >,
  ):
    | {
        readonly ok: true;
        readonly record: GenerationOutputProvenanceRecord;
        readonly reconciledExisting: boolean;
      }
    | {
        readonly ok: false;
        readonly code: 'CONFLICTING_RETRY_BYTES';
        readonly existingSha256: string;
        readonly incomingSha256: string;
        readonly reason: string;
      } {
    const slotKey = `${input.attemptId}:${input.outputOrdinal}:${input.approvedRootId}`;
    const existingSlot = this.byAttemptOrdinal.get(slotKey);
    if (existingSlot !== undefined) {
      if (existingSlot.sha256 !== input.sha256) {
        return {
          ok: false,
          code: 'CONFLICTING_RETRY_BYTES',
          existingSha256: existingSlot.sha256,
          incomingSha256: input.sha256,
          reason: `Conflicting retry bytes for ${slotKey}: reconciliation required before overwriting.`,
        };
      }
      // Idempotent crash-after-catalog-write reconciliation -> returns exact single import receipt!
      return {
        ok: true,
        record: existingSlot,
        reconciledExisting: true,
      };
    }

    const outputKey = `${slotKey}:${input.sha256}`;
    const importReceiptId = `rcpt-${createHash('sha256').update(outputKey).digest('hex').slice(0, 16)}`;
    const record: GenerationOutputProvenanceRecord = Object.freeze({
      ...input,
      outputKey,
      importReceiptId,
      timelinePlacementSeparate: true as const,
    });
    this.byOutputKey.set(outputKey, record);
    this.byAttemptOrdinal.set(slotKey, record);
    return {
      ok: true,
      record,
      reconciledExisting: false,
    };
  }

  list(): readonly GenerationOutputProvenanceRecord[] {
    return [...this.byOutputKey.values()];
  }
}
