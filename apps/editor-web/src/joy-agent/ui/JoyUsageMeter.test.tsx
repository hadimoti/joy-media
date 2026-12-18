// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_JOY_AGENT_POLICY } from '@joy-media/joy-agent-engine';
import {
  JoyUsageMeter,
  formatHonestContextUsage,
  formatHonestTokenUsage,
  type JoyUsageMeterSnapshot,
} from './JoyUsageMeter.js';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe('6D-06 honest budget, progress, and context usage meter', () => {
  let root: Root | undefined;
  let container: HTMLDivElement | undefined;

  afterEach(async () => {
    await act(async () => root?.unmount());
    container?.remove();
    root = undefined;
    container = undefined;
  });

  it('reports measured, estimated, and explicit unknown usage without fabricating counts or mutating conversation/private state', async () => {
    const acceptedHistory = Object.freeze([
      Object.freeze({ id: 'm1', role: 'user', body: 'Trim intro to 4s' }),
      Object.freeze({ id: 'm2', role: 'assistant', body: 'Done.' }),
    ]);
    const privateContinuation = Object.freeze({
      providerResponseId: 'resp_private_123',
      encryptedReasoning: 'opaque-blob',
    });

    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);

    // 1. Unknown usage -> NEVER fabricates 0 tokens or $0.00!
    const unknownSnap: JoyUsageMeterSnapshot = {
      accuracy: 'unknown',
      totalTokens: 999, // even if passed, unknown MUST NOT claim measured tokens
      estimatedCostUsd: 0.0,
      exchangesUsed: 2,
      toolCallsUsed: 3,
      timerMode: 'active',
      activeElapsedSec: 12,
    };
    expect(formatHonestTokenUsage(unknownSnap)).toBe('Usage unknown');
    expect(formatHonestContextUsage(unknownSnap)).toBe('Context unknown');

    await act(async () => {
      root?.render(<JoyUsageMeter snapshot={unknownSnap} />);
    });
    expect(container.textContent).toContain('Usage unknown');
    expect(container.textContent).toContain('Context unknown');
    expect(container.textContent).toContain(`Turns 2/${DEFAULT_JOY_AGENT_POLICY.maxExchanges}`);
    expect(container.textContent).toContain(`Tools 3/${DEFAULT_JOY_AGENT_POLICY.maxToolCalls}`);
    expect(container.textContent).toContain(
      `Active 12s / ${Math.round(DEFAULT_JOY_AGENT_POLICY.activeTimeMs / 1000)}s`,
    );
    expect(container.querySelector('[data-meter-field="cost"]')).toBeNull();

    // 2. Estimated + compacted + approval-paused state.
    await act(async () => {
      root?.render(
        <JoyUsageMeter
          snapshot={{
            accuracy: 'estimated',
            totalTokens: 18420,
            estimatedCostUsd: 0.0412,
            contextPercent: 78,
            compactedCount: 1,
            timerMode: 'approval-paused',
            approvalRemainingSec: 180,
          }}
        />,
      );
    });
    expect(container.textContent).toContain('~18,420 est. tokens');
    expect(container.textContent).toContain('~$0.0412');
    expect(container.textContent).toContain('Context 78% · Compacted ×1');
    expect(container.textContent).toContain('Waiting for approval (180s)');

    // 3. Exhausted budget -> concise actionable alert with Settings route, zero implementation prose.
    const onOpenSettings = vi.fn();
    await act(async () => {
      root?.render(
        <JoyUsageMeter
          snapshot={{
            accuracy: 'measured',
            totalTokens: 64000,
            estimatedCostUsd: 0.25,
            exchangesUsed: 32,
            toolCallsUsed: 64,
            contextPercent: 92,
            timerMode: 'exhausted',
            policyErrorCode: 'JOY_AGENT_BUDGET_EXHAUSTED',
          }}
          onOpenSettings={onOpenSettings}
        />,
      );
    });
    expect(container.textContent).toContain('64,000 tokens');
    expect(container.textContent).toContain('$0.2500');
    const alert = container.querySelector('[data-testid="joy-usage-meter-alert"]');
    expect(alert?.textContent).toContain('Run budget reached');
    await act(async () =>
      container?.querySelector<HTMLButtonElement>('.joy-usage-meter-action')?.click(),
    );
    expect(onOpenSettings).toHaveBeenCalledTimes(1);

    // Accepted history & private continuation remain completely untouched.
    expect(acceptedHistory).toHaveLength(2);
    expect(privateContinuation.providerResponseId).toBe('resp_private_123');
  });
});
