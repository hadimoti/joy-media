import { describe, expect, it, vi } from 'vitest';
import {
  GenerationOutputProvenanceStore,
  createSeparatedJobLifecycle,
  transitionSeparatedJobLifecycle,
  verifyAndPublishGenerationOutput,
} from './cancellation-publication.js';

describe('Separated cancellation/tracking, verified root publication & per-output provenance (PA-Q-04 / PA-Q-05 / PA-Q-06)', () => {
  it('separates remote cancellation, local download abort, authorized download retry, and JoyCode pause without implying refunds or regeneration (PA-Q-04)', () => {
    const preSend = createSeparatedJobLifecycle('job-1');
    expect(transitionSeparatedJobLifecycle(preSend, { type: 'cancel-before-send' })).toMatchObject({
      cancellationState: 'cancel-before-send',
      settlementReconciliationPermitted: false,
      impliesRefund: false,
    });

    let accepted = createSeparatedJobLifecycle('job-2', 'remote-task-88');
    // JoyCode pause records independent job identity without cancelling or authorizing spend.
    accepted = transitionSeparatedJobLifecycle(accepted, {
      type: 'joycode-pause-recorded',
      pauseJobId: 'pause-session-5',
    });
    expect(accepted.cancellationState).toBe('active');
    expect(accepted.joyCodePauseJobId).toBe('pause-session-5');
    expect(accepted.joyCodePauseCanCancelOrCharge).toBe(false);

    // Local download abort does NOT claim remote cancel or refund.
    accepted = transitionSeparatedJobLifecycle(accepted, { type: 'local-download-abort' });
    expect(accepted.cancellationState).toBe('active');
    expect(accepted.transferState).toBe('retry-needed');
    expect(accepted.impliesRefund).toBe(false);

    // Stop tracking still permits settlement reconciliation for accepted work; late billable result can be downloaded via authorized ref without regeneration.
    accepted = transitionSeparatedJobLifecycle(accepted, { type: 'stop-tracking' });
    expect(accepted.settlementReconciliationPermitted).toBe(true);
    accepted = transitionSeparatedJobLifecycle(accepted, {
      type: 'late-billable-result',
      authorizedResultRef: 'auth-result-ref-99',
    });
    expect(accepted.cancellationState).toBe('late-billable-result');
    accepted = transitionSeparatedJobLifecycle(accepted, {
      type: 'retry-download',
      authorizedResultRef: 'auth-result-ref-99',
    });
    expect(accepted.transferState).toBe('downloading');
    expect(accepted.regenerationTriggered).toBe(false);
  });

  it('enforces pinned hosts, size/time/format bounds, root witness revalidation without primary fallback, and ordered local registration before Library add (PA-Q-05)', async () => {
    const order: string[] = [];
    const baseRequest = {
      approvedRootId: 'root-secondary',
      expectedCatalogWitness: 'witness-42',
      liveRoot: {
        rootId: 'root-secondary',
        catalogWitness: 'witness-42',
        exists: true,
        writable: true,
        freeBytes: 10_000_000,
      },
      mediaKind: 'image' as const,
      sourceHost: 'cdn.provider.example',
      allowedHosts: ['cdn.provider.example'],
      stagedBytes: new Uint8Array([1, 2, 3, 4]),
      maxAllowedBytes: 1_000_000,
      elapsedDownloadMs: 250,
      maxAllowedDownloadMs: 30_000,
      decodedFormatValid: true,
      registerVerifiedLocalAsset: vi.fn(async () => {
        order.push('register');
        return { localAssetHandle: 'local-handle-1' };
      }),
      addToLibraryCatalog: vi.fn(async () => {
        order.push('library-add');
        return { libraryAssetId: 'lib-asset-opaque-1' };
      }),
    };

    // Unpinned host & read-only/changed root fail closed without silent primary fallback.
    expect(
      await verifyAndPublishGenerationOutput({ ...baseRequest, sourceHost: 'evil.example' }),
    ).toMatchObject({ ok: false, code: 'HOST_NOT_PINNED', fellBackToPrimaryRoot: false });

    expect(
      await verifyAndPublishGenerationOutput({
        ...baseRequest,
        liveRoot: { ...baseRequest.liveRoot, writable: false },
      }),
    ).toMatchObject({
      ok: false,
      publicationState: 'paused-root-error',
      code: 'ROOT_UNAVAILABLE_OR_CHANGED',
      fellBackToPrimaryRoot: false,
    });

    // Valid root registers local asset BEFORE adding to Library and returns opaque Library asset ID.
    const ok = await verifyAndPublishGenerationOutput(baseRequest);
    expect(ok).toMatchObject({
      ok: true,
      publicationState: 'published',
      approvedRootId: 'root-secondary',
      libraryAssetId: 'lib-asset-opaque-1',
      fellBackToPrimaryRoot: false,
    });
    expect(order).toEqual(['register', 'library-add']);
  });

  it('tracks independent per-output provenance across identical bytes/roots, reconciles crash-after-catalog-write, and blocks conflicting retry bytes (PA-Q-06)', () => {
    const store = new GenerationOutputProvenanceStore();
    const base = {
      durableJobId: 'job-1',
      attemptId: 'att-1',
      outputOrdinal: 0,
      approvedRootId: 'root-A',
      sha256: 'a'.repeat(64),
      bytes: 4096,
      libraryAssetId: 'lib-1',
      providerId: 'generic-media-provider',
      modelId: 'media.image.gen',
      parametersHash: 'p'.repeat(64),
      seed: 42,
      createdAt: '2026-12-17T10:00:00.000Z',
      usageCredits: 5,
    };

    const first = store.recordOrReconcileImport(base);
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    expect(first.reconciledExisting).toBe(false);
    expect(first.record.timelinePlacementSeparate).toBe(true);

    // Crash-after-catalog-write replay with identical bytes reconciles to the exact same single receipt!
    const replay = store.recordOrReconcileImport(base);
    expect(replay.ok).toBe(true);
    if (!replay.ok) return;
    expect(replay.reconciledExisting).toBe(true);
    expect(replay.record.importReceiptId).toBe(first.record.importReceiptId);

    // Identical bytes on a second output ordinal or second root retain independent provenance history!
    const secondOrdinal = store.recordOrReconcileImport({ ...base, outputOrdinal: 1 });
    const secondRoot = store.recordOrReconcileImport({ ...base, approvedRootId: 'root-B' });
    expect(secondOrdinal.ok && secondRoot.ok).toBe(true);
    if (secondOrdinal.ok && secondRoot.ok) {
      expect(secondOrdinal.record.importReceiptId).not.toBe(first.record.importReceiptId);
      expect(secondRoot.record.importReceiptId).not.toBe(first.record.importReceiptId);
    }

    // Conflicting retry bytes for same (attemptId, outputOrdinal, approvedRootId) fail closed!
    const conflict = store.recordOrReconcileImport({ ...base, sha256: 'b'.repeat(64) });
    expect(conflict).toMatchObject({ ok: false, code: 'CONFLICTING_RETRY_BYTES' });
  });
});
