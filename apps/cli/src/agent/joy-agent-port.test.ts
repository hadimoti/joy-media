import { describe, expect, it, vi } from 'vitest';
import {
  CEILING_JOY_AGENT_POLICY,
  DEFAULT_JOY_AGENT_POLICY,
  DeferredCapabilityError,
} from '@joy-media/joy-agent-engine';
import { agentTimeoutMs, createCliHostEnginePort } from './joy-agent.js';

describe('6B.2-01 CLI JoyHostEnginePort integration', () => {
  it('binds CLI execution onto the unified budget/permission policy and refuses deferred capabilities', async () => {
    expect(agentTimeoutMs()).toBe(DEFAULT_JOY_AGENT_POLICY.activeTimeMs);
    expect(CEILING_JOY_AGENT_POLICY.activeTimeMs).toBe(600_000);

    const observedContexts: Array<{
      readonly host: string;
      readonly enginePath: string;
      readonly maxExchanges: number;
      readonly executionMode: string;
    }> = [];
    const runner = vi.fn(async (_input: { readonly prompt: string }, ctx) => {
      observedContexts.push({
        host: ctx.host,
        enginePath: ctx.enginePath,
        maxExchanges: ctx.policy.maxExchanges,
        executionMode: ctx.permissionPolicy.executionMode,
      });
      return { ok: true };
    });

    const port = createCliHostEnginePort<{ readonly prompt: string }, { readonly ok: boolean }>({
      runCurrentHost: runner,
      runCommonEngine: runner,
    });

    const res = await port.execute({
      input: { prompt: 'Trim clip' },
      executionMode: 'preview-and-approve',
      budgetPolicy: { maxExchanges: 64 },
    });
    expect(res.output).toEqual({ ok: true });
    expect(observedContexts).toEqual([
      {
        host: 'cli',
        enginePath: 'current-host',
        maxExchanges: 64,
        executionMode: 'preview-and-approve',
      },
    ]);

    await expect(
      port.execute({
        input: { prompt: 'Spawn autonomous subagent' },
        requestedCapabilities: ['autonomous-subagents'],
      }),
    ).rejects.toThrow(DeferredCapabilityError);
  });
});
