import { describe, expect, it } from 'vitest';
import {
  createJoyCodeTurnLeaseRegistry,
  resolvedSessionScopeKey,
  sameJoyCodeSessionScope,
  type JoyCodeSessionScope,
} from './turn-lease.js';

function makeScope(overrides: Partial<JoyCodeSessionScope> = {}): JoyCodeSessionScope {
  return {
    catalogProjectId: 'catalog-a',
    browserProjectId: 'browser-a',
    sessionId: 'session-shared',
    scopeEpoch: 1,
    writerFence: 7,
    nativeHostId: 'host-1',
    ...overrides,
  };
}

describe('JoyCodeTurnLeaseRegistry', () => {
  it('admits exactly one winner for two simultaneous submissions on the same resolved project/session', () => {
    const registry = createJoyCodeTurnLeaseRegistry();
    const scope = makeScope();

    const first = registry.acquire({
      scope,
      origin: 'desktop',
      requestId: 'req-1',
      runId: 'run-1',
      now: '2026-12-21T00:00:00.000Z',
    });
    const second = registry.acquire({
      scope,
      origin: 'remote',
      requestId: 'req-2',
      runId: 'run-2',
      now: '2026-12-21T00:00:00.001Z',
    });

    expect(first.ok).toBe(true);
    if (!first.ok) throw new Error('expected first acquisition to succeed');
    expect(second).toMatchObject({
      ok: false,
      reason: 'busy',
      activeLease: {
        leaseId: first.lease.leaseId,
        runId: 'run-1',
        origin: 'desktop',
      },
    });
    expect(registry.isCurrent(first.lease)).toBe(true);
  });

  it('isolates identical session IDs in different projects', () => {
    const registry = createJoyCodeTurnLeaseRegistry();
    const scopeA = makeScope({
      catalogProjectId: 'catalog-a',
      browserProjectId: 'browser-a',
      sessionId: 'identical-session-id',
    });
    const scopeB = makeScope({
      catalogProjectId: 'catalog-b',
      browserProjectId: 'browser-b',
      sessionId: 'identical-session-id',
    });

    expect(resolvedSessionScopeKey(scopeA)).not.toBe(resolvedSessionScopeKey(scopeB));
    expect(sameJoyCodeSessionScope(scopeA, scopeB)).toBe(false);

    const leaseA = registry.acquire({
      scope: scopeA,
      origin: 'desktop',
      requestId: 'req-a',
      runId: 'run-a',
    });
    const leaseB = registry.acquire({
      scope: scopeB,
      origin: 'desktop',
      requestId: 'req-b',
      runId: 'run-b',
    });

    expect(leaseA.ok).toBe(true);
    expect(leaseB.ok).toBe(true);
    if (!leaseA.ok || !leaseB.ok) throw new Error('expected isolated scopes to acquire');

    expect(registry.isCurrent(leaseA.lease)).toBe(true);
    expect(registry.isCurrent(leaseB.lease)).toBe(true);

    // Invalidating project A must not affect project B even though sessionId is identical.
    registry.invalidateProject('catalog-a', 'browser-a');
    expect(registry.isCurrent(leaseA.lease)).toBe(false);
    expect(registry.isCurrent(leaseB.lease)).toBe(true);
  });

  it('rejects cross-session execution during a pending switch', () => {
    const registry = createJoyCodeTurnLeaseRegistry();
    const scopeA = makeScope({ sessionId: 'session-a' });
    const scopeB = makeScope({ sessionId: 'session-b' });

    registry.setSwitching('catalog-a', 'browser-a', true);
    const deniedA = registry.acquire({ scope: scopeA, origin: 'desktop', requestId: 'req-a' });
    const deniedB = registry.acquire({ scope: scopeB, origin: 'remote', requestId: 'req-b' });
    expect(deniedA).toEqual({ ok: false, reason: 'switching' });
    expect(deniedB).toEqual({ ok: false, reason: 'switching' });

    registry.setSwitching('catalog-a', 'browser-a', false);
    const admitted = registry.acquire({ scope: scopeB, origin: 'remote', requestId: 'req-b2' });
    expect(admitted.ok).toBe(true);
  });

  it('releases only for the owning run and epoch in a guarded finally block', () => {
    const registry = createJoyCodeTurnLeaseRegistry();
    const scope = makeScope();

    const first = registry.acquire({
      scope,
      origin: 'desktop',
      requestId: 'req-1',
      runId: 'run-same',
    });
    if (!first.ok) throw new Error('expected first lease');

    // Cancel first lease, then start a second run with the same runId (higher epoch).
    const cancelled = registry.cancel(first.lease, { origin: 'desktop' });
    expect(cancelled.ok).toBe(true);

    const second = registry.acquire({
      scope,
      origin: 'desktop',
      requestId: 'req-2',
      runId: 'run-same',
    });
    if (!second.ok) throw new Error('expected second lease');
    expect(second.lease.epoch).toBeGreaterThan(first.lease.epoch);

    // Late finally block from first run must NOT release second run's lease!
    const lateFinish = registry.finish(first.lease, 'cancelled');
    expect(lateFinish).toEqual({ ok: false, reason: 'stale-lease' });
    expect(registry.isCurrent(second.lease)).toBe(true);

    // Real owner can finish cleanly.
    const realFinish = registry.finish(second.lease, 'completed');
    expect(realFinish).toMatchObject({ ok: true, outcome: 'completed' });
    expect(registry.isCurrent(second.lease)).toBe(false);
  });

  it('forbids remote cancellation of a desktop-origin lease while preserving local cancel', () => {
    const registry = createJoyCodeTurnLeaseRegistry();
    const scope = makeScope();

    const desktop = registry.acquire({ scope, origin: 'desktop', requestId: 'req-desk' });
    if (!desktop.ok) throw new Error('expected desktop lease');

    const remoteCancel = registry.cancel(desktop.lease, { origin: 'remote' });
    expect(remoteCancel).toEqual({ ok: false, reason: 'origin-mismatch' });
    expect(registry.isCurrent(desktop.lease)).toBe(true);

    const desktopCancel = registry.cancel(desktop.lease, { origin: 'desktop' });
    expect(desktopCancel).toMatchObject({ ok: true, outcome: 'cancelled' });
    expect(registry.isCurrent(desktop.lease)).toBe(false);
  });

  it('invalidates active leases and denies new acquisitions after dispose', () => {
    const registry = createJoyCodeTurnLeaseRegistry();
    const scope = makeScope();

    const acquired = registry.acquire({ scope, origin: 'desktop', requestId: 'req-1' });
    if (!acquired.ok) throw new Error('expected lease');

    registry.dispose();
    expect(registry.isCurrent(acquired.lease)).toBe(false);
    expect(registry.acquire({ scope, origin: 'desktop', requestId: 'req-2' })).toEqual({
      ok: false,
      reason: 'disposed',
    });
  });
});
