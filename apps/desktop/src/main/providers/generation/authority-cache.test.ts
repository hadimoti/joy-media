import { describe, expect, it, vi } from 'vitest';
import {
  createGenerationAccountBindingStore,
  type GenerationSecretVault,
} from './account-binding.js';
import { createAccountScopedAuthorityCache } from './authority-cache.js';

function createMemoryVault(): GenerationSecretVault & { readonly keys: () => readonly string[] } {
  const map = new Map<string, string>();
  return {
    isAvailable: () => true,
    setSecret: async (k, v) => {
      map.set(k, v);
    },
    getSecret: async (k) => map.get(k),
    deleteSecret: async (k) => {
      map.delete(k);
    },
    keys: () => [...map.keys()],
  };
}

describe('PA-A-03: serialized refresh, account-scoped authority invalidation & job binding', () => {
  it('invalidates cached tools, quotes, approvals, and late callbacks across concurrent refresh and A/B account switch', async () => {
    const vault = createMemoryVault();
    const cache = createAccountScopedAuthorityCache();
    const store = createGenerationAccountBindingStore({
      vault,
      onInvalidateGeneration: (event) => cache.invalidateForEvent(event),
    });

    const bindA = await store.bindConnectedAccount(
      {
        ownerProfileId: 'owner-1',
        providerId: 'sim-gen',
        issuer: 'https://auth.sim.example',
        subject: 'subject-A',
        workspaceId: 'ws-A',
        workspaceLabel: 'Personal A',
        creditClass: 'personal-paid',
      },
      { accessToken: 'tok-A-g1', refreshToken: 'ref-A-g1' },
    );
    if (bindA.status !== 'succeeded') throw new Error('expected A connect');
    const acctA = bindA.data.activeAccount!;
    cache.recordActiveAccount(acctA);

    // Populate account-A generation-1 cached discovery, quote, approval, and an in-flight callback fence.
    expect(
      cache.cacheDiscovery({
        providerId: 'sim-gen',
        accountRefId: acctA.accountRefId,
        connectionGeneration: 1,
        discoveredAt: '2026-12-17T00:00:00Z',
        models: [],
        eligibleBalanceKnown: true,
        eligibleBalanceUnits: 100,
      }),
    ).toBe(true);
    expect(
      cache.cacheQuote({
        known: true,
        quoteId: 'q-1',
        accountRefId: acctA.accountRefId,
        connectionGeneration: 1,
        estimatedCredits: 5,
        unitLabel: 'credits',
        quotedAt: '2026-12-17T00:00:00Z',
        blocksCharge: false,
      }),
    ).toBe(true);
    expect(
      cache.cacheApproval({
        approvalDigest: 'sha256:app-1',
        durableJobId: 'job-A-1',
        accountRefId: acctA.accountRefId,
        connectionGeneration: 1,
        quoteId: 'q-1',
        approvedAtMs: 1_000,
      }),
    ).toBe(true);
    const lateCallbackA = cache.registerCallbackFence('owner-1', 'sim-gen', acctA.accountRefId, 1);
    expect(lateCallbackA.isCurrent()).toBe(true);

    // Concurrent refresh on A runs ONCE, advances A to gen 2, and invalidates gen 1 caches + callback!
    const refreshFn = vi.fn(async () => ({ accessToken: 'tok-A-g2', refreshToken: 'ref-A-g2' }));
    const [ref1, ref2] = await Promise.all([
      store.refreshAccount(acctA.accountRefId, 1, refreshFn),
      store.refreshAccount(acctA.accountRefId, 1, refreshFn),
    ]);
    expect(refreshFn).toHaveBeenCalledTimes(1);
    expect(ref1.status).toBe('succeeded');
    expect(ref2.status).toBe('succeeded');
    expect(cache.readDiscovery(acctA.accountRefId, 1)).toBeUndefined();
    expect(cache.readQuote(acctA.accountRefId, 1, 'q-1')).toBeUndefined();
    expect(cache.readApproval(acctA.accountRefId, 1, 'sha256:app-1')).toBeUndefined();
    expect(lateCallbackA.publish({ frame: 1 })).toMatchObject({
      published: false,
      code: 'STALE_CONNECTION_GENERATION',
    });

    // Now bind Account B and register a callback on A gen 2 before switching A -> B.
    const bindB = await store.bindConnectedAccount(
      {
        ownerProfileId: 'owner-1',
        providerId: 'sim-gen',
        issuer: 'https://auth.sim.example',
        subject: 'subject-B',
        workspaceId: 'ws-B',
        workspaceLabel: 'Personal B',
        creditClass: 'personal-paid',
      },
      { accessToken: 'tok-B-g1' },
    );
    if (bindB.status !== 'succeeded') throw new Error('expected B connect');
    const acctB = bindB.data.activeAccount!;

    const switchedBackA = store.selectAccount('owner-1', 'sim-gen', acctA.accountRefId);
    if (switchedBackA.status !== 'succeeded') throw new Error('expected switch to A');
    const genA = switchedBackA.data.activeAccount!.connectionGeneration;
    cache.recordActiveAccount(switchedBackA.data.activeAccount!);
    const fenceA = cache.registerCallbackFence('owner-1', 'sim-gen', acctA.accountRefId, genA);
    expect(fenceA.isCurrent()).toBe(true);

    // Switch A -> B: late callback from A MUST be rejected as ACCOUNT_MISMATCH (no cross-account publish)!
    const switchToB = store.selectAccount('owner-1', 'sim-gen', acctB.accountRefId);
    if (switchToB.status !== 'succeeded') throw new Error('expected switch to B');
    cache.recordActiveAccount(switchToB.data.activeAccount!);

    expect(fenceA.publish({ result: 'from-A' })).toMatchObject({
      published: false,
      code: 'ACCOUNT_MISMATCH',
    });
  });

  it('keeps original jobs bound to original account and clears local credentials deliberately on disconnect', async () => {
    const vault = createMemoryVault();
    const cache = createAccountScopedAuthorityCache();
    const store = createGenerationAccountBindingStore({
      vault,
      onInvalidateGeneration: (event) => cache.invalidateForEvent(event),
    });

    const bindA = await store.bindConnectedAccount(
      {
        ownerProfileId: 'owner-1',
        providerId: 'sim-gen',
        issuer: 'https://auth.sim.example',
        subject: 'subject-A',
        workspaceId: 'ws-A',
        workspaceLabel: 'Personal A',
        creditClass: 'personal-paid',
      },
      { accessToken: 'tok-A' },
    );
    const bindB = await store.bindConnectedAccount(
      {
        ownerProfileId: 'owner-1',
        providerId: 'sim-gen',
        issuer: 'https://auth.sim.example',
        subject: 'subject-B',
        workspaceId: 'ws-B',
        workspaceLabel: 'Personal B',
        creditClass: 'personal-paid',
      },
      { accessToken: 'tok-B' },
    );
    if (bindA.status !== 'succeeded' || bindB.status !== 'succeeded') {
      throw new Error('expected binds');
    }
    const acctA = bindA.data.activeAccount!;
    const acctB = bindB.data.activeAccount!;

    cache.bindJobToOriginalAccount('job-origin-A', acctA);
    // Reconnecting or selecting Account B MUST NOT assume Account A's job or debit!
    expect(cache.authorizeJobResumption('job-origin-A', acctB)).toMatchObject({
      allowed: false,
      code: 'ACCOUNT_MISMATCH',
    });
    // Reconnecting original Account A is allowed to resume!
    expect(
      cache.authorizeJobResumption('job-origin-A', { ...acctA, connectionGeneration: 4 }),
    ).toMatchObject({
      allowed: true,
    });

    // Disconnect with supported remote revoke calls revoke AND clears local vault key.
    const revokeA = vi.fn(async () => true);
    const discA = await cache.disconnectAndRevoke({
      store,
      accountRefId: acctA.accountRefId,
      connectionGeneration: 1,
      supportsRemoteRevoke: true,
      revokeRemotely: revokeA,
    });
    expect(revokeA).toHaveBeenCalledTimes(1);
    expect(discA).toEqual({ status: 'succeeded', data: { revokedRemotely: true } });

    // Disconnect without remote revoke support still clears local credentials deliberately.
    const discB = await cache.disconnectAndRevoke({
      store,
      accountRefId: acctB.accountRefId,
      connectionGeneration: 1,
      supportsRemoteRevoke: false,
    });
    expect(discB).toEqual({ status: 'succeeded', data: { revokedRemotely: false } });
    expect(vault.keys()).toEqual([]);
  });
});
