// @vitest-environment jsdom
import { act, type ReactElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildEditorContext } from '@joy-media/agent-tools';
import { buildReferenceSpikeProject } from '@joy-media/test-fixtures';
import { AgentPanel } from './AgentPanel.js';
import { DEFAULT_AGENT_POLICY } from './agent-policy-settings.js';
import { EditorSession } from './editor-session.js';
import { INITIAL_EDITOR_PROJECT } from './editor-project.js';
import type { JoyAgentEngineClient, JoyAgentRunIterator } from './joy-agent/engine-client.js';
import {
  JOY_AGENT_PROTOCOL_VERSION,
  type ByokSessionStatus,
  type JoyAgentErrorCode,
  type JoyAgentSafeEvent,
} from './joy-agent/protocol.js';
import type { JoyAgentPublicUsage } from '@joy-media/joy-agent-engine';

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

Element.prototype.scrollIntoView = vi.fn();

const CONNECTED: ByokSessionStatus = {
  provider: 'openai-compatible',
  modelId: 'gpt-test',
  capability: 'tool-loop',
};

function memoryStorage() {
  const values = new Map<string, string>();
  return {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => values.set(key, value),
    removeItem: (key: string) => values.delete(key),
  };
}

let root: Root | undefined;
let container: HTMLDivElement | undefined;

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  root = undefined;
  container = undefined;
});

function renderInto(element: ReactElement) {
  if (container === undefined || root === undefined) {
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
  }
  act(() => root?.render(element));
}

function makeEventIterator(
  runId: string,
  events: readonly Omit<
    JoyAgentSafeEvent,
    'protocolVersion' | 'runId' | 'runEpoch' | 'seq' | 'at'
  >[],
): JoyAgentRunIterator {
  const list: JoyAgentSafeEvent[] = events.map((entry, idx) => ({
    protocolVersion: JOY_AGENT_PROTOCOL_VERSION,
    runId,
    runEpoch: 1,
    seq: idx + 1,
    at: new Date(Date.now() + idx).toISOString(),
    ...entry,
  }));
  let index = 0;
  return {
    run: { runId, epoch: 1 },
    [Symbol.asyncIterator]() {
      return this;
    },
    async next() {
      if (index < list.length) return { value: list[index++]!, done: false };
      return { value: undefined, done: true };
    },
    async return() {
      return { value: undefined, done: true };
    },
  };
}

async function submitPrompt(prompt: string) {
  const input = container?.querySelector<HTMLTextAreaElement>(
    '.joy-code-footer textarea[aria-label="Message Joy Code"]',
  );
  const send = container?.querySelector<HTMLButtonElement>(
    '.joy-code-footer .joy-code-input button.joy-code-send',
  );
  if (!input || !send) throw new Error('Joy Code composer controls not found');
  act(() => {
    const setter = Object.getOwnPropertyDescriptor(
      window.HTMLTextAreaElement.prototype,
      'value',
    )?.set;
    setter?.call(input, prompt);
    input.dispatchEvent(new window.Event('input', { bubbles: true }));
  });
  expect(send.disabled).toBe(false);
  await act(async () => {
    send.click();
    await Promise.resolve();
    await Promise.resolve();
    await new Promise((resolve) => setTimeout(resolve, 20));
  });
}

describe('AgentPanel honest usage and policy error cards (6B.1-03)', () => {
  it('renders measured token usage honestly and unknown usage without fabricating zero counters', async () => {
    const project = buildReferenceSpikeProject();
    const storage = memoryStorage();
    const session = new EditorSession(memoryStorage(), project, INITIAL_EDITOR_PROJECT);
    let nextUsage: JoyAgentPublicUsage = {
      accuracy: 'measured',
      inputTokens: 640,
      outputTokens: 360,
      totalTokens: 1000,
    };
    const client = {
      getStatus: () => CONNECTED,
      getMediaCapabilities: () => undefined,
      cancel: vi.fn(async () => undefined),
      startRun: vi.fn((request: { runId: string }) =>
        makeEventIterator(request.runId, [
          {
            phase: 'completed',
            result: { kind: 'answer', text: 'Summary complete.' },
            usage: nextUsage,
          },
        ]),
      ),
    } as unknown as JoyAgentEngineClient;

    renderInto(
      <AgentPanel
        project={project}
        selectedClipIds={[]}
        playheadUs={0}
        agentContext={buildEditorContext(project)}
        onUndo={() => undefined}
        session={session}
        settings={DEFAULT_AGENT_POLICY}
        storage={storage as never}
        joyAgentEngineClient={client}
      />,
    );

    await submitPrompt('Summarize the timeline');
    const measuredPill = container?.querySelector('[data-testid="joy-code-usage-summary"]');
    expect(measuredPill).not.toBeNull();
    expect(measuredPill?.getAttribute('data-usage-accuracy')).toBe('measured');
    expect(measuredPill?.getAttribute('data-usage-total-tokens')).toBe('1000');
    expect(measuredPill?.textContent).toContain('Measured');
    expect(measuredPill?.textContent).toContain('1,000 tokens');

    nextUsage = { accuracy: 'unknown' };
    await submitPrompt('Summarize again without provider usage');
    const unknownPill = container?.querySelector('[data-testid="joy-code-usage-summary"]');
    expect(unknownPill).not.toBeNull();
    expect(unknownPill?.getAttribute('data-usage-accuracy')).toBe('unknown');
    expect(unknownPill?.getAttribute('data-usage-total-tokens')).toBeNull();
    expect(unknownPill?.textContent).toBe('Usage unknown');
    expect(unknownPill?.textContent).not.toContain('0');
  });

  it.each([
    { code: 'JOY_AGENT_BUDGET_EXHAUSTED' as JoyAgentErrorCode, title: 'Run budget reached' },
    { code: 'JOY_AGENT_IDLE_TIMEOUT' as JoyAgentErrorCode, title: 'The model stopped responding' },
    {
      code: 'JOY_AGENT_PERMISSION_DENIED' as JoyAgentErrorCode,
      title: 'Action blocked by permissions',
    },
    { code: 'JOY_AGENT_APPROVAL_EXPIRED' as JoyAgentErrorCode, title: 'Approval timed out' },
  ])('renders dedicated policy failure card for $code', async ({ code, title }) => {
    const project = buildReferenceSpikeProject();
    const storage = memoryStorage();
    const session = new EditorSession(memoryStorage(), project, INITIAL_EDITOR_PROJECT);
    const client = {
      getStatus: () => CONNECTED,
      getMediaCapabilities: () => undefined,
      cancel: vi.fn(async () => undefined),
      startRun: vi.fn((request: { runId: string }) =>
        makeEventIterator(request.runId, [
          {
            phase: 'failed',
            errorCode: code,
          },
        ]),
      ),
    } as unknown as JoyAgentEngineClient;

    renderInto(
      <AgentPanel
        project={project}
        selectedClipIds={[]}
        playheadUs={0}
        agentContext={buildEditorContext(project)}
        onUndo={() => undefined}
        session={session}
        settings={DEFAULT_AGENT_POLICY}
        storage={storage as never}
        joyAgentEngineClient={client}
      />,
    );

    await submitPrompt('Trigger policy error');
    const cardTitle = container?.querySelector('.joy-code-failure-card-title');
    expect(cardTitle?.textContent).toBe(title);
    expect(container?.textContent).not.toContain('four steps');
    expect(container?.textContent).not.toContain('2,048');
  });
});
