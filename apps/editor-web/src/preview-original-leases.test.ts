import { describe, expect, it, vi } from 'vitest';
import { PreviewOriginalLeases } from './preview-original-leases.js';
describe('PreviewOriginalLeases', () => {
  it('deduplicates repeated seeks and revokes an in-flight lease on reset', async () => {
    let finish!: (v: { check(): Promise<void>; dispose(): void }) => void;
    const open = vi.fn(
      () =>
        new Promise<{ check(): Promise<void>; dispose(): void }>((resolve) => {
          finish = resolve;
        }),
    );
    const leases = new PreviewOriginalLeases();
    const first = leases.acquire('one', open);
    const second = leases.acquire('one', open);
    await Promise.resolve();
    expect(open).toHaveBeenCalledOnce();
    leases.clear();
    const lease = { check: vi.fn(async () => {}), dispose: vi.fn() };
    finish(lease);
    expect(await first).toBeUndefined();
    expect(await second).toBeUndefined();
    expect(lease.dispose).toHaveBeenCalledOnce();
  });
  it('skips evicted queued opens while waiting for a native admission', async () => {
    let finish!: (v: { check(): Promise<void>; dispose(): void }) => void;
    const leases = new PreviewOriginalLeases();
    const first = leases.acquire(
      'first',
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    await Promise.resolve();
    const opens = Array.from({ length: 6 }, () =>
      vi.fn(async () => ({ check: async () => {}, dispose: () => {} })),
    );
    const pending = opens.map((open, i) => {
      leases.cancelPendingExcept('queued' + i);
      return leases.acquire('queued' + i, open);
    });
    finish({ check: async () => {}, dispose: () => {} });
    await Promise.all([first, ...pending]);
    expect(opens.slice(0, 5).every((open) => open.mock.calls.length === 0)).toBe(true);
    expect(opens[5]).toHaveBeenCalledOnce();
    leases.clear();
  });
  it('reuses the verified identity and checks it for every seek', async () => {
    const leases = new PreviewOriginalLeases();
    const lease = { check: vi.fn(async () => {}), dispose: vi.fn() };
    const open = vi.fn(async () => lease);
    expect(await leases.acquire('one', open)).toBe(lease);
    expect(await leases.acquire('one', open)).toBe(lease);
    expect(open).toHaveBeenCalledOnce();
    leases.clear();
    expect(lease.dispose).toHaveBeenCalledOnce();
  });
});
