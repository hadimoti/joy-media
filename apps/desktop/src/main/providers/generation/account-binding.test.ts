import { describe, expect, it, vi } from 'vitest';
import { createSignInAttempts } from '../../oauth/sign-in-attempts.js';
import { findForbiddenSecretPaths } from './adapter-contract.js';
import {
  createGenerationAccountBindingStore,
  type GenerationInvalidationEvent,
  type GenerationSecretVault,
} from './account-binding.js';

function createMemoryVault(available = true): GenerationSecretVault & {
  readonly keys: () => readonly string[];
  setAvailable: (next: boolean) => void;
} {
  let isAvail = available;
  const map = new Map<string, string>();
  return {
    isAvailable: () => isAvail,
    setAvailable: (next) => {
      isAvail = next;
    },
    setSecret: async (key, value) => {
      map.set(key, value);
    },
    getSecret: async (key) => map.get(key),
    deleteSecret: async (key) => {
      map.delete(key);
    },
    keys: () => [...map.keys()],
  };
}

describe('PA-A-02: native OAuth and secret binding to exact provider account generation', () => {
  it('fails closed when OS secure storage is unavailable', async () => {
    const vault = createMemoryVault(false);
    const store = createGenerationAccountBindingStore({ vault });

    const connected = await store.bindConnectedAccount(
      {
        ownerProfileId: 'owner-1',
        providerId: 'personal-provider-sim',
        issuer: 'https://auth.provider.example',
        subject: 'sub-1',
        workspaceId: 'ws-personal',
        workspaceLabel: 'Personal',
        creditClass: 'personal-paid',
      },
      { accessToken: 'tok_secret_123', refreshToken: 'ref_secret_456' },
    );
    expect(connected).toMatchObject({ status: 'refused', code: 'AUTH_REQUIRED' });
    expect(vault.keys()).toEqual([]);

    const status = store.status('owner-1', 'personal-provider-sim');
    expect(status).toMatchObject({ status: 'refused', code: 'AUTH_REQUIRED' });
  });

  it('binds 6-tuple identity + generation, serializes refresh, invalidates caches, and never leaks secrets into public state', async () => {
    const vault = createMemoryVault(true);
    const invalidations: GenerationInvalidationEvent[] = [];
    const signInAttempts = createSignInAttempts({
      now: () => 1_000,
      waitMs: 60_000,
      openExternal: () => undefined,
    });
    const store = createGenerationAccountBindingStore({
      vault,
      signInAttempts,
      onInvalidateGeneration: (ev) => invalidations.push(ev),
    });

    const connectA = await store.connectWithOAuth('sim-provider', async (ctx) => {
      ctx?.setAuthorizationUrl('https://auth.example/authorize?code_challenge=pkce');
      return {
        identity: {
          ownerProfileId: 'owner-1',
          providerId: 'sim-provider',
          issuer: 'https://auth.example',
          subject: 'user-A',
          workspaceId: 'ws-A',
          workspaceLabel: 'Workspace A',
          creditClass: 'personal-paid',
        },
        tokens: { accessToken: 'secret-access-g1', refreshToken: 'secret-refresh-g1' },
      };
    });
    expect(connectA.status).toBe('succeeded');
    expect(findForbiddenSecretPaths(connectA)).toEqual([]);
    expect(JSON.stringify(connectA)).not.toContain('secret-access-g1');
    expect(JSON.stringify(connectA)).not.toContain('secret-refresh-g1');
    if (connectA.status !== 'succeeded') throw new Error('expected succeeded');

    const acctA = connectA.data.activeAccount!;
    expect(acctA.connectionGeneration).toBe(1);
    expect(acctA.issuer).toBe('https://auth.example');
    expect(acctA.subject).toBe('user-A');
    expect(acctA.workspaceId).toBe('ws-A');

    // Serialized concurrent refresh executes provider refresh ONCE and rotates vault key from g1 -> g2.
    const refreshCalls = vi.fn(async () => ({
      accessToken: 'secret-access-g2',
      refreshToken: 'secret-refresh-g2',
    }));
    const [r1, r2] = await Promise.all([
      store.refreshAccount(acctA.accountRefId, 1, refreshCalls),
      store.refreshAccount(acctA.accountRefId, 1, refreshCalls),
    ]);
    expect(refreshCalls).toHaveBeenCalledTimes(1);
    expect(r1.status).toBe('succeeded');
    expect(r2.status).toBe('succeeded');
    expect(findForbiddenSecretPaths(r1)).toEqual([]);
    expect(vault.keys()).toHaveLength(1);
    expect(vault.keys()[0]).toContain(':g2');

    // Stale generation (g1) is refused for main network calls while g2 succeeds.
    const staleRead = await store.readSecretForMainNetworkCall(acctA.accountRefId, 1);
    expect(staleRead).toMatchObject({ status: 'refused', code: 'STALE_CONNECTION_GENERATION' });
    const freshRead = await store.readSecretForMainNetworkCall(acctA.accountRefId, 2);
    expect(freshRead.status).toBe('succeeded');

    // Disconnect clears OS vault and invalidates generation.
    const disconnected = await store.disconnectAccount(acctA.accountRefId, 2, async () => true);
    expect(disconnected).toEqual({ status: 'succeeded', data: { revokedRemotely: true } });
    expect(vault.keys()).toEqual([]);
    expect(invalidations.map((e) => e.reason)).toEqual(['connect', 'refresh', 'disconnect']);
  });

  it('invalidates prior account generation immediately on account switch A -> B and never reuses generations on B -> A', async () => {
    const vault = createMemoryVault(true);
    const invalidations: GenerationInvalidationEvent[] = [];
    const store = createGenerationAccountBindingStore({
      vault,
      onInvalidateGeneration: (ev) => invalidations.push(ev),
    });

    const bindA = await store.bindConnectedAccount(
      {
        ownerProfileId: 'owner-1',
        providerId: 'sim-provider',
        issuer: 'https://auth.example',
        subject: 'user-A',
        workspaceId: 'ws-A',
        workspaceLabel: 'Workspace A',
        creditClass: 'personal-paid',
      },
      { accessToken: 'tok-A' },
    );
    const bindB = await store.bindConnectedAccount(
      {
        ownerProfileId: 'owner-1',
        providerId: 'sim-provider',
        issuer: 'https://auth.example',
        subject: 'user-B',
        workspaceId: 'ws-B',
        workspaceLabel: 'Workspace B',
        creditClass: 'personal-paid',
      },
      { accessToken: 'tok-B' },
    );
    if (bindA.status !== 'succeeded' || bindB.status !== 'succeeded') {
      throw new Error('expected both binds to succeed');
    }
    const acctA = bindA.data.activeAccount!;
    const acctB = bindB.data.activeAccount!;
    expect(acctA.connectionGeneration).toBe(1);
    expect(acctB.connectionGeneration).toBe(1);

    // Switch back from B (gen 1) to A -> B's gen 1 must immediately become stale (advanced to 2), and A advances to 2!
    const switchToA = store.selectAccount('owner-1', 'sim-provider', acctA.accountRefId);
    expect(switchToA.status).toBe('succeeded');
    if (switchToA.status !== 'succeeded') throw new Error('expected switch to A');
    expect(switchToA.data.activeAccount?.connectionGeneration).toBe(2);

    // Stale in-flight call on switched-away account B with gen 1 MUST fail closed!
    const staleB = await store.readSecretForMainNetworkCall(acctB.accountRefId, 1);
    expect(staleB).toMatchObject({ status: 'refused', code: 'STALE_CONNECTION_GENERATION' });

    // Switching back to B advances B to gen 3 (never colliding with invalidated gen 2)!
    const switchToB = store.selectAccount('owner-1', 'sim-provider', acctB.accountRefId);
    expect(switchToB.status).toBe('succeeded');
    if (switchToB.status !== 'succeeded') throw new Error('expected switch to B');
    expect(switchToB.data.activeAccount?.connectionGeneration).toBe(3);

    // And A's previous gen 2 is now immediately stale!
    const staleA = await store.readSecretForMainNetworkCall(acctA.accountRefId, 2);
    expect(staleA).toMatchObject({ status: 'refused', code: 'STALE_CONNECTION_GENERATION' });

    // Reading active B at fresh gen 3 succeeds!
    const freshB = await store.readSecretForMainNetworkCall(acctB.accountRefId, 3);
    expect(freshB.status).toBe('succeeded');
    expect(
      invalidations
        .filter((e) => e.reason === 'switch')
        .map((e) => [e.previousGeneration, e.nextGeneration]),
    ).toEqual([
      [1, 2],
      [2, 3],
    ]);
  });
});
