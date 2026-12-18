import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import {
  DEFERRED_AGENT_CAPABILITIES,
  DeferredCapabilityError,
  JoyHostEnginePort,
  RETAINED_HOST_CAPABILITIES,
  assertNonDeferredCapability,
} from './host-port.js';
import {
  CANONICAL_PARITY_TRACES,
  executeCommonEngineParityTrace,
  runParitySuite,
} from './parity.js';
import { parseJoyParityManifest } from './parity-manifest.js';

const PACKAGE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MANIFEST_PATH = path.join(PACKAGE_ROOT, 'parity-manifest.v1.json');

describe('6B.2-01 shared single-loop JoyHostEnginePort for Desktop and CLI', () => {
  it('enforces one active loop at a time, shared budgets/permissions, preserved errors, and deferred-capability refusals', async () => {
    const currentRunner = vi.fn(async (input: string, ctx) => {
      await new Promise((resolve) => setTimeout(resolve, 10));
      return `${ctx.enginePath}:${ctx.host}:${input}:maxExchanges=${ctx.policy.maxExchanges}`;
    });
    const commonRunner = vi.fn(async (input: string, ctx) => {
      return `${ctx.enginePath}:${ctx.host}:${input}:mode=${ctx.permissionPolicy.executionMode}`;
    });

    const port = new JoyHostEnginePort({
      host: 'desktop',
      runCurrentHost: currentRunner,
      runCommonEngine: commonRunner,
    });

    expect(port.getActivePath()).toBe('current-host');
    expect(RETAINED_HOST_CAPABILITIES).toEqual([
      'plan-only',
      'ordinary-editing',
      'stock',
      'qc',
      'media',
      'staged-preview',
    ]);

    // Deferred capabilities are hard-refused fail-closed.
    expect(DEFERRED_AGENT_CAPABILITIES).toEqual([
      'autonomous-subagents',
      'acp',
      'self-modifying-skills',
    ]);
    for (const cap of DEFERRED_AGENT_CAPABILITIES) {
      expect(() => assertNonDeferredCapability(cap)).toThrow(DeferredCapabilityError);
      await expect(port.execute({ input: 'test', requestedCapabilities: [cap] })).rejects.toThrow(
        DeferredCapabilityError,
      );
    }

    // Concurrent dual execution is forbidden.
    const first = port.execute({ input: 'trim', budgetPolicy: { maxExchanges: 64 } });
    await expect(port.execute({ input: 'concurrent' })).rejects.toThrow(
      'JOY_HOST_DUAL_EXECUTION_FORBIDDEN',
    );
    const res = await first;
    expect(res.output).toBe('current-host:desktop:trim:maxExchanges=64');
    expect(res.policy.maxExchanges).toBe(64);
    expect(currentRunner).toHaveBeenCalledTimes(1);
    expect(commonRunner).not.toHaveBeenCalled();
    expect(port.getStats().peakConcurrentLoops).toBe(1);

    // Original error semantics pass through unmodified.
    const errorPort = new JoyHostEnginePort({
      host: 'cli',
      runCurrentHost: async () => {
        throw new Error('JOY_AGENT_PROVIDER_INCOMPATIBLE');
      },
      runCommonEngine: async () => 'ok',
    });
    await expect(errorPort.execute({ input: 'fail' })).rejects.toThrow(
      'JOY_AGENT_PROVIDER_INCOMPATIBLE',
    );
  });

  it('switches to common-engine only after parity + manifest live gates pass, and rolls back cleanly', async () => {
    const report = await runParitySuite({
      host: 'cli',
      traces: CANONICAL_PARITY_TRACES,
      runCurrentHost: async (trace) =>
        Object.freeze({
          ...(await executeCommonEngineParityTrace(trace, 'cli')),
          enginePath: 'current-host' as const,
        }),
    });
    const rawManifest = JSON.parse(fs.readFileSync(MANIFEST_PATH, 'utf8')) as unknown;
    const heldManifest = parseJoyParityManifest(rawManifest);

    const currentRunner = vi.fn(async () => 'legacy');
    const commonRunner = vi.fn(async () => 'common');
    const port = new JoyHostEnginePort({
      host: 'cli',
      runCurrentHost: currentRunner,
      runCommonEngine: commonRunner,
    });

    // Held manifest blocks switch fail-closed.
    const blocked = port.switchToCommonEngine(report, heldManifest);
    expect(blocked.switched).toBe(false);
    expect(port.getActivePath()).toBe('current-host');

    const qualifiedManifest = parseJoyParityManifest({
      ...heldManifest,
      observedHostParity: {
        ...heldManifest.observedHostParity,
        liveDesktopReplay: { executed: true, evidenceRefs: ['e1'], note: 'ok' },
        liveCliReplay: { executed: true, evidenceRefs: ['e2'], note: 'ok' },
      },
      acceptedGates: {
        ...heldManifest.acceptedGates,
        liveDesktopGateAccepted: true,
        liveCliGateAccepted: true,
        hostSwitchApproved: true,
      },
      blockingLiveGatesFor6B2: [],
    });

    const switched = port.switchToCommonEngine(report, qualifiedManifest);
    expect(switched).toEqual({ switched: true, activePath: 'common-engine', reasons: [] });
    const commonRes = await port.execute({ input: 'edit', executionMode: 'suggest-only' });
    expect(commonRes.enginePath).toBe('common-engine');
    expect(commonRes.output).toBe('common');
    expect(commonRunner).toHaveBeenCalledTimes(1);
    expect(currentRunner).not.toHaveBeenCalled();

    port.rollbackToCurrentHost('drill');
    expect(port.getActivePath()).toBe('current-host');
    expect(port.getStats().rollbackCount).toBe(1);
  });
});
