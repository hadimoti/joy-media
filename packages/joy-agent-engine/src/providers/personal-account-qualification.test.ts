import { describe, expect, it } from 'vitest';
import {
  HELD_PERSONAL_PROVIDERS,
  bindPersonalAccountGeneration,
  createSerializedPersonalAccountAuthority,
  filterReviewedMediaCapabilities,
  findLeakedSecretKeys,
  guardHeldProviderAction,
  sanitizePublicAccountProjection,
  validateQuoteForChargeableSubmission,
} from './personal-account-contract.js';
import {
  computeCanonicalApprovalDigest,
  createPersonalAccountJobCoordinator,
  planPersonalJobRestartRecovery,
  resolveLegacyGenerationJobRoute,
  verifyAndPublishApprovedOutput,
} from './personal-account-queue.js';

describe('PA-A-01..04 Personal Account Adapter, Binding, Serialized Authority & Capability Negotiation', () => {
  it('enforces Runway & Kling HOLD disablement and fails closed on unavailable OS secure storage (PA-A-01, PA-A-02)', () => {
    expect([...HELD_PERSONAL_PROVIDERS]).toEqual(['runway', 'kling']);
    expect(guardHeldProviderAction('runway')?.code).toBe('PROVIDER_ON_HOLD_DISABLED');
    expect(guardHeldProviderAction('kling')?.code).toBe('PROVIDER_ON_HOLD_DISABLED');

    const noSecureStore = bindPersonalAccountGeneration({
      ownerProfileId: 'profile-1',
      providerId: 'synthetic-media',
      issuer: 'https://auth.synthetic.local',
      subject: 'sub-1',
      workspaceId: 'ws-a',
      connectionGeneration: 1,
      status: 'connected',
      secureStorageAvailable: false,
    });
    expect(noSecureStore.status).toBe('failed');
    expect(noSecureStore.code).toBe('SECURE_STORAGE_UNAVAILABLE');

    const bound = bindPersonalAccountGeneration({
      ownerProfileId: 'profile-1',
      providerId: 'synthetic-media',
      issuer: 'https://auth.synthetic.local',
      subject: 'sub-1',
      workspaceId: 'ws-a',
      connectionGeneration: 2,
      status: 'connected',
      secureStorageAvailable: true,
    });
    expect(bound.status).toBe('succeeded');
    const pub = sanitizePublicAccountProjection(bound.data!);
    expect(pub.accountRef).toBe('acct:synthetic-media:ws-a:g2');
    expect(findLeakedSecretKeys(pub)).toEqual([]);
    expect(
      findLeakedSecretKeys({ nested: { accessToken: 'secret', signedUrl: 'https://x' } }),
    ).toEqual(['nested.accessToken', 'nested.signedUrl']);
  });

  it('serializes concurrent refreshes and rejects cross-account / revoked late callbacks (PA-A-03)', async () => {
    const authority = createSerializedPersonalAccountAuthority();
    const order: string[] = [];

    const p1 = authority.enqueueSerializedRefresh('acct:synthetic:ws-a:g1', async () => {
      order.push('r1-start');
      await new Promise((r) => setTimeout(r, 15));
      order.push('r1-end');
      return 'ok1';
    });
    const p2 = authority.enqueueSerializedRefresh('acct:synthetic:ws-a:g1', async () => {
      order.push('r2-start');
      order.push('r2-end');
      return 'ok2';
    });
    expect(await Promise.all([p1, p2])).toEqual(['ok1', 'ok2']);
    expect(order).toEqual(['r1-start', 'r1-end', 'r2-start', 'r2-end']);

    // Cross-account callback blocked.
    const crossAccount = authority.acceptAccountScopedCallback({
      jobBoundAccountRef: 'acct:synthetic:ws-a:g1',
      jobBoundGeneration: 1,
      callbackAccountRef: 'acct:synthetic:ws-b:g2',
      callbackGeneration: 2,
    });
    expect(crossAccount.status).toBe('refused');
    expect(crossAccount.code).toBe('CROSS_ACCOUNT_RESULT_BLOCKED');

    // Disconnected account requires explicit reauth.
    authority.disconnectAccount('acct:synthetic:ws-a:g1');
    const revoked = authority.acceptAccountScopedCallback({
      jobBoundAccountRef: 'acct:synthetic:ws-a:g1',
      jobBoundGeneration: 1,
      callbackAccountRef: 'acct:synthetic:ws-a:g1',
      callbackGeneration: 1,
    });
    expect(revoked.status).toBe('refused');
    expect(revoked.code).toBe('ACCOUNT_REVOKED_REAUTH_REQUIRED');
  });

  it('filters to reviewed media tools only and blocks chargeable submit on unknown or expired prices (PA-A-04)', () => {
    const reviewed = filterReviewedMediaCapabilities([
      { toolId: 'media.generate_image', mediaKind: 'image', description: '<b>Make</b> image' },
      { toolId: 'billing.buy_credits', mediaKind: 'image', mutatesAccountOrBilling: true },
      { toolId: 'shell.exec_arbitrary', mediaKind: 'video' },
    ]);
    expect(reviewed).toHaveLength(1);
    expect(reviewed[0]?.toolId).toBe('media.generate_image');
    expect(reviewed[0]?.remoteDescriptionTrusted).toBe(false);
    expect(reviewed[0]?.sanitizedSummary).toBe('Make image');

    const unknownPrice = validateQuoteForChargeableSubmission(
      {
        quoteId: 'q-1',
        accountRef: 'acct:synthetic:ws-a:g1',
        connectionGeneration: 1,
        toolId: 'media.generate_image',
        model: 'synth-v1',
        quotedAtMs: 1000,
        expiresAtMs: 60_000,
        cancellationChargeDisclosure: 'Cancel after start may still be billed.',
      },
      {
        nowMs: 2000,
        expectedAccountRef: 'acct:synthetic:ws-a:g1',
        expectedGeneration: 1,
        reviewedToolIds: reviewed.map((t) => t.toolId),
      },
    );
    expect(unknownPrice.status).toBe('refused');
    expect(unknownPrice.code).toBe('UNKNOWN_PRICE_BLOCKED');

    const validPrice = validateQuoteForChargeableSubmission(
      {
        quoteId: 'q-2',
        accountRef: 'acct:synthetic:ws-a:g1',
        connectionGeneration: 1,
        toolId: 'media.generate_image',
        model: 'synth-v1',
        estimatedCredits: 2,
        quotedAtMs: 1000,
        expiresAtMs: 60_000,
        cancellationChargeDisclosure: 'Cancel after start may still be billed.',
      },
      {
        nowMs: 2000,
        expectedAccountRef: 'acct:synthetic:ws-a:g1',
        expectedGeneration: 1,
        reviewedToolIds: reviewed.map((t) => t.toolId),
      },
    );
    expect(validPrice.status).toBe('succeeded');
    expect(validPrice.data).toEqual({ crediblePriceMax: 2, balanceKnown: false });
  });
});

describe('PA-Q-01..06 Durable Queue, Recovery, Cancel/Track Separation, Root Verification & Per-Output Provenance', () => {
  it('deduplicates concurrent submissions, preserves legacy routes, and fences uncertain-send across restarts (PA-Q-01..03)', () => {
    expect(resolveLegacyGenerationJobRoute('minimax:job-9').normalizedRoute).toBe(
      'jobs/generation/job-9',
    );

    const coordinator = createPersonalAccountJobCoordinator();
    const digest = computeCanonicalApprovalDigest({
      model: 'synth-v1',
      count: 1,
      root: 'root-sec',
    });
    const first = coordinator.submitApprovedJob({
      jobId: 'job-100',
      providerId: 'synthetic-media',
      accountRef: 'acct:synthetic:ws-a:g1',
      connectionGeneration: 1,
      approvedRootId: 'root-sec',
      approvalDigest: digest,
      idempotencyKey: 'idem-100',
      attemptId: 'att-1',
    });
    const dup = coordinator.submitApprovedJob({
      jobId: 'job-100-window-2',
      providerId: 'synthetic-media',
      accountRef: 'acct:synthetic:ws-a:g1',
      connectionGeneration: 1,
      approvedRootId: 'root-sec',
      approvalDigest: digest,
      idempotencyKey: 'idem-100',
      attemptId: 'att-2',
    });
    expect(first.deduplicated).toBe(false);
    expect(dup.deduplicated).toBe(true);
    expect(dup.job.jobId).toBe('job-100');

    const uncertain = coordinator.markUncertainSend('job-100', 'Network timeout after send');
    const recovery = planPersonalJobRestartRecovery(uncertain, {
      accountAvailable: true,
      nowMs: 10_000,
    });
    expect(recovery.action).toBe('reconcile-before-retry');

    const disconnectedRecovery = planPersonalJobRestartRecovery(uncertain, {
      accountAvailable: false,
      nowMs: 10_000,
    });
    expect(disconnectedRecovery.action).toBe('require-account-reconnect');
  });

  it('keeps remote cancel, stop-tracking, download retry, JoyCode pause, approved root checks, and per-output provenance distinct (PA-Q-04..06)', () => {
    const coordinator = createPersonalAccountJobCoordinator();
    const digest = computeCanonicalApprovalDigest({
      model: 'synth-v1',
      count: 2,
      root: 'root-sec',
    });
    coordinator.submitApprovedJob({
      jobId: 'job-200',
      providerId: 'synthetic-media',
      accountRef: 'acct:synthetic:ws-a:g1',
      connectionGeneration: 1,
      approvedRootId: 'root-sec',
      approvalDigest: digest,
      idempotencyKey: 'idem-200',
      attemptId: 'att-200',
    });
    coordinator.markRemoteAccepted('job-200', 'remote-task-200');

    // JoyCode pause does NOT cancel or charge.
    const paused = coordinator.recordJoyCodePause('job-200');
    expect(paused.pausedByJoyCode).toBe(true);
    expect(paused.remoteCancellationState).toBe('none');

    // Separate cancel vs stop-tracking vs authorized download retry.
    expect(coordinator.requestRemoteCancel('job-200').remoteCancellationState).toBe(
      'remote-cancel-requested',
    );
    expect(coordinator.stopTracking('job-200').trackingState).toBe('stop-tracking');
    const retryDl = coordinator.retryDownload('job-200', 'auth-ref://cdn/out-1');
    expect(retryDl.regenerated).toBe(false);
    expect(retryDl.job.authorizedResultRef).toBe('auth-ref://cdn/out-1');

    // Approved root failure pauses without silent primary fallback (PA-Q-05).
    const rootFull = verifyAndPublishApprovedOutput({
      sourceHost: 'cdn.synthetic.local',
      allowedHosts: ['cdn.synthetic.local'],
      bytes: 4096,
      maxBytes: 10_000_000,
      elapsedMs: 120,
      maxElapsedMs: 30_000,
      decodedFormatValid: true,
      approvedRootId: 'root-sec',
      rootState: 'full',
      localAssetRegistered: true,
      opaqueLibraryAssetId: 'lib-asset-1',
    });
    expect(rootFull).toEqual({
      publicationState: 'paused-root-issue',
      code: 'APPROVED_ROOT_FULL',
      fallbackToPrimaryUsed: false,
    });

    // Identical bytes across different ordinals keep independent provenance; conflicting retry fails closed (PA-Q-06).
    const out0 = coordinator.recordOutputProvenance({
      jobId: 'job-200',
      attemptId: 'att-200',
      outputOrdinal: 0,
      approvedRootId: 'root-sec',
      contentDigest: 'sha256:samebytes',
      libraryAssetId: 'lib-asset-0',
      providerId: 'synthetic-media',
      model: 'synth-v1',
      seed: 42,
      importedAtIso: '2026-12-17T15:40:00.000Z',
    });
    const out1 = coordinator.recordOutputProvenance({
      jobId: 'job-200',
      attemptId: 'att-200',
      outputOrdinal: 1,
      approvedRootId: 'root-sec',
      contentDigest: 'sha256:samebytes',
      libraryAssetId: 'lib-asset-1',
      providerId: 'synthetic-media',
      model: 'synth-v1',
      seed: 42,
      importedAtIso: '2026-12-17T15:40:01.000Z',
    });
    const crashReplay = coordinator.recordOutputProvenance({
      jobId: 'job-200',
      attemptId: 'att-200',
      outputOrdinal: 0,
      approvedRootId: 'root-sec',
      contentDigest: 'sha256:samebytes',
      libraryAssetId: 'lib-asset-0',
      providerId: 'synthetic-media',
      model: 'synth-v1',
      importedAtIso: '2026-12-17T15:40:02.000Z',
    });
    const conflictRetry = coordinator.recordOutputProvenance({
      jobId: 'job-200',
      attemptId: 'att-200',
      outputOrdinal: 0,
      approvedRootId: 'root-sec',
      contentDigest: 'sha256:differentbytes',
      libraryAssetId: 'lib-asset-bad',
      providerId: 'synthetic-media',
      model: 'synth-v1',
      importedAtIso: '2026-12-17T15:40:03.000Z',
    });

    expect(out0.status).toBe('recorded');
    expect(out1.status).toBe('recorded');
    expect(crashReplay.status).toBe('reconciled-existing');
    expect(conflictRetry.status).toBe('conflict-reconciliation-required');
    expect(coordinator.listProvenance()).toHaveLength(2);
    expect(coordinator.getJob('job-200')?.libraryAssetId).toBe('lib-asset-1');
  });
});
