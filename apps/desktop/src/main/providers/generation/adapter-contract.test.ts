import { describe, expect, it, vi } from 'vitest';
import {
  adaptLegacyGenerationOutcome,
  createMiniMaxCompatibilityAdapter,
  findForbiddenSecretPaths,
  GENERATION_ADAPTER_CONTRACT_VERSION,
  MINIMAX_COMPATIBILITY_CAPABILITIES,
  type OpaqueGenerationAccountRef,
} from './adapter-contract.js';

const ACCOUNT_REF: OpaqueGenerationAccountRef = {
  accountRefId: 'acct-mm-1',
  ownerProfileId: 'owner-local',
  providerId: 'minimax',
  issuer: 'https://api.minimax.io',
  subject: 'profile-minimax-1',
  workspaceId: 'default',
  workspaceLabel: 'Personal API Key',
  connectionGeneration: 3,
  creditClass: 'api-key',
  active: true,
};

describe('PA-A-01: media-generation adapter contract and compatibility boundary', () => {
  it('exposes all 11 lifecycle methods with explicit optional capabilities and zero fabricated parity', async () => {
    const adapter = createMiniMaxCompatibilityAdapter({ accountRef: ACCOUNT_REF });

    expect(adapter.contractVersion).toBe(GENERATION_ADAPTER_CONTRACT_VERSION);
    expect(adapter.authBoundary).toBe('generation-dedicated');
    expect(adapter.capabilities).toEqual(MINIMAX_COMPATIBILITY_CAPABILITIES);
    expect(adapter.capabilities.supportsOAuth).toBe(false);
    expect(adapter.capabilities.supportsCreditQuote).toBe(false);
    expect(adapter.capabilities.supportsRemoteCancel).toBe(false);
    expect(adapter.capabilities.supportsLegacyRouteFallback).toBe(true);

    // Unsupported optional capabilities return explicit `unsupported` without manufacturing success.
    const connectRes = await adapter.connect({ ownerProfileId: 'owner-local' });
    expect(connectRes.status).toBe('unsupported');
    if (connectRes.status === 'unsupported') expect(connectRes.capability).toBe('supportsOAuth');

    const refreshRes = await adapter.refresh({
      accountRefId: ACCOUNT_REF.accountRefId,
      connectionGeneration: ACCOUNT_REF.connectionGeneration,
    });
    expect(refreshRes.status).toBe('unsupported');

    const disconnectRes = await adapter.disconnect({
      accountRefId: ACCOUNT_REF.accountRefId,
      connectionGeneration: ACCOUNT_REF.connectionGeneration,
    });
    expect(disconnectRes.status).toBe('unsupported');

    const selectRes = await adapter.selectAccount({
      ownerProfileId: 'owner-local',
      accountRefId: ACCOUNT_REF.accountRefId,
    });
    expect(selectRes.status).toBe('unsupported');

    const quoteRes = await adapter.quote({
      accountRefId: ACCOUNT_REF.accountRefId,
      connectionGeneration: ACCOUNT_REF.connectionGeneration,
      mediaKind: 'image',
      modelId: 'image-01',
      prompt: 'Studio product shot',
    });
    expect(quoteRes.status).toBe('unsupported');
    if (quoteRes.status === 'unsupported') {
      expect(quoteRes.capability).toBe('supportsCreditQuote');
    }

    const cancelRes = await adapter.cancel({
      durableJobId: 'job-1',
      accountRefId: ACCOUNT_REF.accountRefId,
      connectionGeneration: ACCOUNT_REF.connectionGeneration,
      providerTaskRef: 'task-1',
    });
    expect(cancelRes.status).toBe('unsupported');
    if (cancelRes.status === 'unsupported') {
      expect(cancelRes.capability).toBe('supportsRemoteCancel');
    }

    const statusRes = await adapter.status('owner-local');
    expect(statusRes.status).toBe('succeeded');
    expect(findForbiddenSecretPaths(statusRes)).toEqual([]);
  });

  it('normalizes legacy GenerationOutcome errors cleanly without dropping semantics', () => {
    expect(adaptLegacyGenerationOutcome({ ok: false, code: 'AUTH', message: 'bad key' })).toEqual({
      status: 'refused',
      code: 'AUTH_REQUIRED',
      message: 'bad key',
    });
    expect(
      adaptLegacyGenerationOutcome({ ok: false, code: 'NOT_ALLOWED', message: 'plan blocked' }),
    ).toEqual({ status: 'refused', code: 'INELIGIBLE_PLAN', message: 'plan blocked' });
    expect(
      adaptLegacyGenerationOutcome({ ok: false, code: 'QUOTA', message: 'no balance' }),
    ).toEqual({
      status: 'failed',
      code: 'QUOTA_EXCEEDED',
      message: 'no balance',
      retryable: false,
    });
    expect(
      adaptLegacyGenerationOutcome({ ok: false, code: 'ROUTE_MISSING', message: '404' }),
    ).toEqual({
      status: 'failed',
      code: 'ROUTE_MISSING',
      message: '404',
      retryable: true,
    });
  });

  it('preserves MiniMax current -> legacy route fallback, polling, and download retry without remote calls', async () => {
    const startVideo = vi
      .fn()
      .mockResolvedValueOnce({ ok: false, code: 'ROUTE_MISSING', message: 'H3 unavailable' })
      .mockResolvedValueOnce({ ok: true, data: { taskId: 'task_legacy_42' } });
    const pollVideo = vi
      .fn()
      .mockResolvedValueOnce({ ok: true, data: { state: 'pending', message: 'Rendering' } })
      .mockResolvedValueOnce({ ok: true, data: { state: 'ready', fileId: 'file_legacy_99' } });
    const videoBytes = new Uint8Array([0, 0, 0, 24, 0x66, 0x74, 0x79, 0x70]);
    const downloadVideo = vi
      .fn()
      .mockResolvedValue({ ok: true, data: { mimeType: 'video/mp4', bytes: videoBytes } });

    const adapter = createMiniMaxCompatibilityAdapter({
      accountRef: ACCOUNT_REF,
      startVideo,
      pollVideo,
      downloadVideo,
    });

    const submitRes = await adapter.submit({
      durableJobId: 'job-vid-1',
      approvalDigest: 'sha256:approved-1',
      accountRefId: ACCOUNT_REF.accountRefId,
      connectionGeneration: ACCOUNT_REF.connectionGeneration,
      mediaKind: 'video',
      modelId: 'MiniMax-Hailuo-2.3',
      prompt: 'Slow pan across dark studio desk',
    });
    expect(submitRes.status).toBe('succeeded');
    expect(startVideo).toHaveBeenCalledTimes(2);
    if (submitRes.status !== 'succeeded') throw new Error('expected succeeded');
    expect(submitRes.route).toBe('legacy');
    expect(submitRes.data.providerTaskRef).toBe('task_legacy_42');

    const poll1 = await adapter.poll({
      durableJobId: 'job-vid-1',
      accountRefId: ACCOUNT_REF.accountRefId,
      connectionGeneration: ACCOUNT_REF.connectionGeneration,
      providerTaskRef: 'task_legacy_42',
      route: 'legacy',
    });
    expect(poll1.status).toBe('pending');

    const poll2 = await adapter.poll({
      durableJobId: 'job-vid-1',
      accountRefId: ACCOUNT_REF.accountRefId,
      connectionGeneration: ACCOUNT_REF.connectionGeneration,
      providerTaskRef: 'task_legacy_42',
      route: 'legacy',
    });
    expect(poll2.status).toBe('succeeded');

    const fetched = await adapter.fetchResult({
      durableJobId: 'job-vid-1',
      accountRefId: ACCOUNT_REF.accountRefId,
      connectionGeneration: ACCOUNT_REF.connectionGeneration,
      providerTaskRef: 'task_legacy_42',
      route: 'legacy',
    });
    expect(fetched.status).toBe('succeeded');
    if (fetched.status === 'succeeded') {
      expect(fetched.data.mimeType).toBe('video/mp4');
      expect(fetched.data.bytes).toEqual(videoBytes);
      expect(fetched.data.route).toBe('legacy');
    }
    expect(findForbiddenSecretPaths(fetched)).toEqual([]);
  });

  it('refuses stale connection generations, mismatched accounts, and flags leaked secret fields', async () => {
    const adapter = createMiniMaxCompatibilityAdapter({ accountRef: ACCOUNT_REF });

    const staleGen = await adapter.discover({
      accountRefId: ACCOUNT_REF.accountRefId,
      connectionGeneration: 2,
    });
    expect(staleGen).toMatchObject({ status: 'refused', code: 'STALE_CONNECTION_GENERATION' });

    const wrongAcct = await adapter.discover({
      accountRefId: 'acct-other',
      connectionGeneration: ACCOUNT_REF.connectionGeneration,
    });
    expect(wrongAcct).toMatchObject({ status: 'refused', code: 'ACCOUNT_MISMATCH' });

    expect(
      findForbiddenSecretPaths({
        account: { accessToken: 'secret', nested: { signedUrl: 'https://example' } },
      }),
    ).toEqual(['account.accessToken', 'account.nested.signedUrl']);
  });
});
