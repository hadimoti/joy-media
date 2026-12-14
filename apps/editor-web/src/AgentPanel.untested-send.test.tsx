import {
  createJoyAgentRunController,
  type JoyAgentRunController,
} from './joy-agent/run-controller.js';
import { routeForDesktopProfile } from './active-agent-route.js';
import { createAgentPreviewStore } from './agent-preview-store.js';
// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildEditorContext } from '@joy-media/agent-tools';
import { DUAL_LENS_FLAG_KEY } from '@joy-media/project-schema';
import { buildReferenceSpikeProject } from '@joy-media/test-fixtures';
import {
  AgentPanel,
  type ActiveAgentConnectionRoute,
  type AgentPanelCommand,
  type AgentPanelNativeApproval,
} from './AgentPanel.js';
import {
  CLEAN_PROFILE_AGENT_POLICY,
  DEFAULT_AGENT_POLICY,
  type AgentPolicyPreferences,
} from './agent-policy-settings.js';
import {
  createDesktopJoyCodeNativeApprovalHost,
  type NativeApprovedProjectHeadPort,
} from './desktop-joy-code-native-approval-host.js';
import { EditorSession } from './editor-session.js';
import { readCompleteEditorSessionBundle } from './editor-session-hydration.js';
import { INITIAL_EDITOR_PROJECT } from './editor-project.js';
import type { JoyAgentEngineClient, JoyAgentRunHost } from './joy-agent/engine-client.js';
import type { HostRpcHandlerContext, HostRpcMethod } from './joy-agent/host-rpc.js';
import type { ByokSessionStatus } from './joy-agent/protocol.js';
import type { JoyAgentGenerationToolAdapter } from './joy-agent/tool-bridge.js';
import {
  AGENT_RUN_USAGE_LEDGER_KEY,
  type UsageLedgerEntry,
} from './joy-agent/transfer-controls.js';
import type { ProjectCatalogEntry } from './project-catalog.js';
import type { ProjectHeadReadResult } from './project-head-client.js';
import type { ProjectWriterHandle, ProjectWriterStorage } from './project-writer.js';

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

// jsdom does not lay out, so the chat's scroll-to-end call needs a stub.
Element.prototype.scrollIntoView = vi.fn();

/**
 * Defect 164: a message sent while the model capability is untested must not
 * be shown as sent. The typed text stays in the composer, the notice is shown,
 * and the same text can be sent again once a model has been tested.
 */

const UNTESTED: ByokSessionStatus = {
  provider: 'openai-compatible',
  modelId: 'gpt-test',
  capability: 'untested',
};
const TOOL_LOOP: ByokSessionStatus = { ...UNTESTED, capability: 'tool-loop' };
const PROMPT = 'Trim the first clip by two seconds';
const NOTICE = 'The model capability is untested. Test a model in Joy Code Settings.';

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

/** A client that reports the status the test sets; a run ends at once with no events. */
function controllableClient(status: { current: ByokSessionStatus }) {
  const startRun = vi.fn(() => {
    const iterator = (async function* () {
      // No events: the run ends as soon as it starts.
    })();
    return Object.assign(iterator, { run: { runId: 'run-untested-1', epoch: 1 } });
  });
  const client = {
    getStatus: () => status.current,
    getMediaCapabilities: () => undefined,
    cancel: vi.fn(async () => undefined),
    startRun,
  } as unknown as JoyAgentEngineClient;
  return { client, startRun };
}

function renderPanel(
  client: JoyAgentEngineClient,
  settings: AgentPolicyPreferences = DEFAULT_AGENT_POLICY,
): { session: EditorSession; setPolicy: (policy: AgentPolicyPreferences) => void } {
  const project = buildReferenceSpikeProject();
  const session = new EditorSession(memoryStorage(), project, INITIAL_EDITOR_PROJECT);
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  const storage = memoryStorage();
  const panel = (policy: AgentPolicyPreferences) => (
    <AgentPanel
      project={project}
      selectedClipIds={[]}
      playheadUs={0}
      agentContext={buildEditorContext(project)}
      onUndo={() => undefined}
      session={session}
      settings={policy}
      storage={storage as never}
      joyAgentEngineClient={client}
      creativeBriefOptedIn
      creativeBriefRunner={() => new Promise(() => undefined)}
    />
  );
  const setPolicy = (policy: AgentPolicyPreferences) => act(() => root?.render(panel(policy)));
  setPolicy(settings);
  return { session, setPolicy };
}

function composer(): { textarea: HTMLTextAreaElement; send: HTMLButtonElement } {
  const textarea = container?.querySelector<HTMLTextAreaElement>(
    'textarea[aria-label="Message Joy Code"]',
  );
  const send = container?.querySelector<HTMLButtonElement>('button.joy-code-send');
  if (textarea === null || textarea === undefined || send === null || send === undefined) {
    throw new Error('The Joy Code composer is missing');
  }
  return { textarea, send };
}

function typeText(text: string): void {
  const { textarea } = composer();
  const setValue = Object.getOwnPropertyDescriptor(
    window.HTMLTextAreaElement.prototype,
    'value',
  )?.set;
  if (setValue === undefined) throw new Error('No textarea value setter');
  act(() => {
    setValue.call(textarea, text);
    textarea.dispatchEvent(new window.Event('input', { bubbles: true }));
  });
}

async function clickSend(): Promise<void> {
  const { send } = composer();
  expect(send.disabled).toBe(false);
  await act(async () => {
    send.click();
  });
}

function userBubbles(): string[] {
  // The body is the paragraph; the speaker label ("You") is a separate strong element.
  return Array.from(container?.querySelectorAll('.joy-code-message.is-user p') ?? []).map(
    (paragraph) => paragraph.textContent ?? '',
  );
}

function assistantTexts(): string[] {
  return Array.from(container?.querySelectorAll('.joy-code-message.is-assistant') ?? []).map(
    (bubble) => bubble.textContent ?? '',
  );
}

describe('AgentPanel: a message sent while the model is untested', () => {
  it('keeps the typed text in the composer, adds no user bubble, and shows the notice', async () => {
    const status = { current: UNTESTED };
    const { client, startRun } = controllableClient(status);
    renderPanel(client);

    typeText(PROMPT);
    await clickSend();

    expect(composer().textarea.value).toBe(PROMPT);
    expect(userBubbles()).toEqual([]);
    expect(assistantTexts().some((text) => text.includes(NOTICE))).toBe(true);
    expect(startRun).not.toHaveBeenCalled();
  });

  it('sends the kept text once a model has been tested', async () => {
    const status = { current: UNTESTED };
    const { client, startRun } = controllableClient(status);
    renderPanel(client);

    typeText(PROMPT);
    await clickSend();
    expect(startRun).not.toHaveBeenCalled();

    status.current = TOOL_LOOP;
    await clickSend();

    expect(startRun).toHaveBeenCalledTimes(1);
    expect(userBubbles()).toEqual([PROMPT]);
    expect(composer().textarea.value).toBe('');
  });
});

describe('AgentPanel: Edit text while legacy recipes are paused', () => {
  it('sends an ordinary removal request through the tested model', async () => {
    const status = { current: UNTESTED };
    const { client, startRun } = controllableClient(status);
    renderPanel(client);

    const prompt = 'Remove the dissolve between the two cards';
    typeText(prompt);
    status.current = TOOL_LOOP;
    await clickSend();

    expect(startRun).toHaveBeenCalledTimes(1);
    expect(userBubbles()).toEqual([prompt]);
    expect(container?.textContent).not.toContain('Recipes are paused');
  });

  it('keeps an ordinary removal request as a draft with an untested model', async () => {
    const { client, startRun } = controllableClient({ current: UNTESTED });
    renderPanel(client);

    const prompt = 'Remove the dissolve between the two cards';
    typeText(prompt);
    await clickSend();

    expect(startRun).not.toHaveBeenCalled();
    expect(composer().textarea.value).toBe(prompt);
    expect(userBubbles()).toEqual([]);
    expect(container?.textContent).toContain(NOTICE);
  });

  it('keeps an explicit paused recipe command local', async () => {
    const status = { current: UNTESTED };
    const { client, startRun } = controllableClient(status);
    renderPanel(client);

    typeText('/remove');
    status.current = TOOL_LOOP;
    await clickSend();

    expect(startRun).not.toHaveBeenCalled();
    expect(container?.textContent).toContain('Recipes are paused');
  });
});

describe('AgentPanel: local-only privacy', () => {
  it.each([TOOL_LOOP, UNTESTED])(
    'preserves the draft and project without starting a model run ($capability)',
    async (current) => {
      const { client, startRun } = controllableClient({ current });
      const { session } = renderPanel(client, {
        ...DEFAULT_AGENT_POLICY,
        privacyMode: 'local-only',
      });
      const before = {
        revision: session.projectRevisionId,
        timeline: JSON.stringify(session.timelineProject),
        visual: JSON.stringify(session.visualProject),
      };

      typeText(PROMPT);
      await clickSend();

      expect(composer().textarea.value).toBe(PROMPT);
      expect(userBubbles()).toEqual([]);
      expect(startRun).not.toHaveBeenCalled();
      expect(assistantTexts().some((text) => text.includes('Local-only mode is enabled.'))).toBe(
        true,
      );
      expect({
        revision: session.projectRevisionId,
        timeline: JSON.stringify(session.timelineProject),
        visual: JSON.stringify(session.visualProject),
      }).toEqual(before);
    },
  );

  it('cancels the active run when Local-only is enabled and ignores its late response', async () => {
    let release!: () => void;
    const pendingResponse = new Promise<void>((resolve) => {
      release = resolve;
    });
    const startRun = vi.fn((request: { runId: string }) => {
      const iterator = (async function* () {
        await pendingResponse;
        yield {
          protocolVersion: 1,
          runId: request.runId,
          runEpoch: 1,
          seq: 1,
          at: '2026-11-26T00:00:00.000Z',
          phase: 'completed',
          result: { kind: 'answer', text: 'Late private-model response' },
        } as never;
      })();
      return Object.assign(iterator, { run: { runId: request.runId, epoch: 1 } });
    });
    const cancel = vi.fn(async () => undefined);
    const status = { current: UNTESTED };
    const client = {
      getStatus: () => status.current,
      getMediaCapabilities: () => undefined,
      startRun,
      cancel,
    } as unknown as JoyAgentEngineClient;
    const { session, setPolicy } = renderPanel(client);
    const before = {
      revision: session.projectRevisionId,
      timeline: JSON.stringify(session.timelineProject),
      visual: JSON.stringify(session.visualProject),
    };
    typeText(PROMPT);
    status.current = TOOL_LOOP;
    await clickSend();
    expect(startRun).toHaveBeenCalledTimes(1);
    const runId = startRun.mock.calls[0]![0].runId;

    try {
      typeText('Keep this next draft');
      setPolicy({ ...DEFAULT_AGENT_POLICY, privacyMode: 'local-only' });
      expect(cancel).toHaveBeenCalledWith(runId);
      expect(container?.textContent).toContain('Joy Code stopped the active model run.');
      expect(container?.textContent).not.toContain('The previous preview was discarded.');
      expect(composer().textarea.value).toBe('Keep this next draft');
      setPolicy(DEFAULT_AGENT_POLICY);
      await act(async () => {
        release();
        await pendingResponse;
      });

      expect(startRun).toHaveBeenCalledTimes(1);
      expect(container?.textContent).not.toContain('Late private-model response');
      expect(container?.querySelector('button[aria-label="Apply changes"]')).toBeNull();
      expect({
        revision: session.projectRevisionId,
        timeline: JSON.stringify(session.timelineProject),
        visual: JSON.stringify(session.visualProject),
      }).toEqual(before);
    } finally {
      await act(async () => {
        release();
        await pendingResponse;
      });
    }
  });

  it('continues to route an explicit command locally', async () => {
    const { client, startRun } = controllableClient({ current: TOOL_LOOP });
    renderPanel(client, { ...DEFAULT_AGENT_POLICY, privacyMode: 'local-only' });
    typeText('/remove');
    await clickSend();

    expect(startRun).not.toHaveBeenCalled();
    expect(container?.textContent).toContain('Recipes are paused');
    expect(assistantTexts().some((text) => text.includes('Local-only mode is enabled.'))).toBe(
      false,
    );
  });

  it('wires full-auto-limited execution mode, TransferControlGuard telemetry, AgentRunUsageLedger, and mid-run Stop revocation (AI-01 R2 Defect 2)', async () => {
    let release!: () => void;
    const pendingResponse = new Promise<void>((resolve) => {
      release = resolve;
    });
    const startRun = vi.fn((request: { runId: string }) => {
      const iterator = (async function* () {
        await pendingResponse;
        yield {
          protocolVersion: 1,
          runId: request.runId,
          runEpoch: 1,
          seq: 1,
          at: '2026-12-10T00:00:00.000Z',
          phase: 'completed',
          result: { kind: 'answer', text: 'Late response after Stop button click' },
        } as never;
      })();
      return Object.assign(iterator, { run: { runId: request.runId, epoch: 1 } });
    });
    const cancel = vi.fn(async () => undefined);
    const client = {
      getStatus: () => TOOL_LOOP,
      getMediaCapabilities: () => undefined,
      startRun,
      cancel,
    } as unknown as JoyAgentEngineClient;

    const { session } = renderPanel(client, {
      ...CLEAN_PROFILE_AGENT_POLICY,
      privacyMode: 'ask-before-remote',
    });
    const composerSection = container?.querySelector<HTMLElement>('.joy-code-composer');
    expect(composerSection?.dataset.agentExecutionMode).toBe('full-auto-limited');
    expect(composerSection?.dataset.usageBillableJobs).toBe('0');
    expect(composerSection?.dataset.transferRemoteBytes).toBe('0');

    const before = {
      revision: session.projectRevisionId,
      timeline: JSON.stringify(session.timelineProject),
      visual: JSON.stringify(session.visualProject),
    };

    typeText(PROMPT);
    const sendButton = container?.querySelector<HTMLButtonElement>(
      '.joy-code-footer .joy-code-input button.joy-code-send',
    );
    expect(sendButton).not.toBeNull();
    expect({
      value: composer().textarea.value,
      disabled: sendButton?.disabled,
      ariaLabel: sendButton?.getAttribute('aria-label'),
      phase: composerSection?.dataset.agentPhase ?? null,
      action: sendButton?.dataset.agentAction ?? null,
    }).toEqual({
      value: PROMPT,
      disabled: false,
      ariaLabel: 'Send message',
      phase: null,
      action: 'submit',
    });
    await act(async () => {
      sendButton?.click();
      await Promise.resolve();
    });
    expect(startRun).toHaveBeenCalledTimes(1);
    const runId = startRun.mock.calls[0]![0].runId;

    // Outbound excerpt telemetry was logged on run dispatch
    expect(Number(composerSection?.dataset.transferRemoteBytes)).toBeGreaterThan(0);

    // Click Stop mid-run -> revokes TransferControlGuard & AgentRunRevocationGuard immediately
    const stopBtn = container?.querySelector<HTMLButtonElement>(
      '.joy-code-footer .joy-code-input button.joy-code-send[data-agent-action="stop"]',
    );
    expect(stopBtn).not.toBeNull();
    await act(async () => {
      stopBtn?.click();
      await Promise.resolve();
    });
    expect(cancel).toHaveBeenCalledWith(runId);

    try {
      await act(async () => {
        release();
        await pendingResponse;
      });
      expect(container?.textContent).not.toContain('Late response after Stop button click');
      expect({
        revision: session.projectRevisionId,
        timeline: JSON.stringify(session.timelineProject),
        visual: JSON.stringify(session.visualProject),
      }).toEqual(before);
    } finally {
      await act(async () => {
        release();
        await pendingResponse;
      });
    }
  });

  it('uses the broker-authenticated ChatGPT route during startup, without hiding unknown or mixed routes', () => {
    const project = buildReferenceSpikeProject();
    const storage = memoryStorage();
    const session = new EditorSession(memoryStorage(), project, INITIAL_EDITOR_PROJECT);
    const refresh = vi.fn();
    const status = { current: TOOL_LOOP };
    const { client } = controllableClient(status);
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    const render = (next: ByokSessionStatus, route?: ActiveAgentConnectionRoute) => {
      status.current = next;
      act(() =>
        root?.render(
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
            onRefreshConnectionRoute={refresh}
            {...(route === undefined ? {} : { activeConnectionRoute: route })}
          />,
        ),
      );
    };
    const notice = () => container?.querySelector('.joy-code-billing-notice');
    const oauth: ByokSessionStatus = {
      ...TOOL_LOOP,
      desktopAuthentication: { kind: 'chatgpt-oauth', profileId: 'oauth-profile' },
    };

    render(oauth);
    expect(notice()).toBeNull();
    expect(container.textContent).not.toMatch(/free usage|included usage/iu);
    render({ ...oauth, capability: 'incompatible', reason: 'rate-limited' });
    expect(notice()).toBeNull();

    render(oauth, {
      connectionId: 'old-local',
      category: 'local-endpoint',
      routeKind: 'local-loopback',
    });
    expect(notice()?.textContent).toContain('provider charges may apply');
    render(TOOL_LOOP);
    expect(notice()?.querySelector('button')?.textContent?.trim()).toBe('Retry billing route');
    act(() => notice()?.querySelector('button')?.click());
    expect(refresh).toHaveBeenCalledOnce();
    render(oauth, {
      connectionId: 'oauth-profile',
      baseUrl: 'https://api.openai.com/v1',
      category: 'subscription-oauth',
      routeKind: 'oauth',
    });
    expect(notice()).toBeNull();
  });

  it('classifies local loopback, OAuth subscription, and remote BYOK usage routes accurately with post-execution outcome reconciliation (AI-01 R3 Fix 3)', async () => {
    const renderCustom = (options: {
      readonly status: ByokSessionStatus;
      readonly activeConnectionRoute?: ActiveAgentConnectionRoute;
      readonly policy?: AgentPolicyPreferences;
      readonly phase?: 'completed' | 'failed';
      readonly staleLocal?: boolean;
    }) => {
      const storage = memoryStorage();
      if (options.staleLocal)
        storage.setItem(
          'joy-media.connections-hub.v1',
          JSON.stringify({
            version: 1,
            selectedConnectionId: 'local-runtime-default',
            selections: {},
          }),
        );
      const project = buildReferenceSpikeProject();
      const session = new EditorSession(memoryStorage(), project, INITIAL_EDITOR_PROJECT);
      const startRun = vi.fn((request: { runId: string }) => {
        const iterator = (async function* () {
          yield {
            protocolVersion: 1,
            runId: request.runId,
            runEpoch: 1,
            seq: 1,
            at: '2026-12-10T00:00:00.000Z',
            phase: options.phase ?? 'completed',
            ...(options.phase === 'failed'
              ? { errorCode: 'JOY_AGENT_PROVIDER_UNAVAILABLE' }
              : { result: { kind: 'answer', text: 'Done.' } }),
          } as never;
        })();
        return Object.assign(iterator, { run: { runId: request.runId, epoch: 1 } });
      });
      const client = {
        getStatus: () => options.status,
        getMediaCapabilities: () => undefined,
        startRun,
        cancel: vi.fn(async () => undefined),
      } as unknown as JoyAgentEngineClient;

      container = document.createElement('div');
      document.body.append(container);
      root = createRoot(container);
      act(() => {
        root?.render(
          <AgentPanel
            project={project}
            selectedClipIds={[]}
            playheadUs={0}
            agentContext={buildEditorContext(project)}
            onUndo={() => undefined}
            session={session}
            settings={options.policy ?? DEFAULT_AGENT_POLICY}
            {...(options.activeConnectionRoute === undefined
              ? {}
              : { activeConnectionRoute: options.activeConnectionRoute })}
            storage={storage as never}
            joyAgentEngineClient={client}
            creativeBriefOptedIn
            creativeBriefRunner={() => new Promise(() => undefined)}
          />,
        );
      });
      return { storage };
    };

    const readLedger = (storage: ReturnType<typeof memoryStorage>): UsageLedgerEntry[] => {
      const raw = storage.getItem(AGENT_RUN_USAGE_LEDGER_KEY);
      return raw === null ? [] : (JSON.parse(raw) as UsageLedgerEntry[]);
    };

    const clickFooterSend = async () => {
      const btn = container?.querySelector<HTMLButtonElement>(
        '.joy-code-footer .joy-code-input button.joy-code-send',
      );
      expect(btn).not.toBeNull();
      expect(btn?.disabled).toBe(false);
      await act(async () => {
        btn?.click();
        await Promise.resolve();
      });
    };

    // A configured model with profile metadata unavailable must not claim a billing route.
    const unknownRun = renderCustom({
      status: { ...TOOL_LOOP, modelId: 'local-stale-model' },
      staleLocal: true,
    });
    expect(container?.textContent).toContain(
      'Billing route unavailable; provider charges may apply.',
    );
    typeText(PROMPT);
    await clickFooterSend();
    await vi.waitFor(() => expect(readLedger(unknownRun.storage)).toHaveLength(1));
    expect(readLedger(unknownRun.storage)[0]).toMatchObject({
      routeKind: 'unknown',
      billable: null,
      estimatedCostUsd: null,
    });
    expect(
      container?.querySelector<HTMLElement>('.joy-code-composer')?.dataset.usageUnknownJobs,
    ).toBe('1');
    act(() => root?.unmount());
    container?.remove();

    // 1. Remote BYOK openai-compatible (succeeded) -> paid, billableJobs=1, remote bytes > 0
    const remoteOk = renderCustom({
      status: TOOL_LOOP,
      activeConnectionRoute: {
        connectionId: 'byok-openai',
        category: 'api-key',
        routeKind: 'api-key',
        baseUrl: 'https://api.openai.com/v1',
      },
      phase: 'completed',
    });
    typeText(PROMPT);
    await clickFooterSend();
    await vi.waitFor(() => expect(readLedger(remoteOk.storage)).toHaveLength(1));
    expect(readLedger(remoteOk.storage)[0]).toMatchObject({
      routeKind: 'paid',
      billable: true,
      outcome: 'succeeded',
    });
    const comp1 = container?.querySelector<HTMLElement>('.joy-code-composer');
    expect(comp1?.dataset.usageBillableJobs).toBe('1');
    expect(Number(comp1?.dataset.transferRemoteBytes)).toBeGreaterThan(0);

    // Explicit API-key metadata wins over a subscription-looking provider name.
    act(() => root?.unmount());
    container?.remove();
    const kimiKey = renderCustom({
      status: TOOL_LOOP,
      activeConnectionRoute: {
        connectionId: 'kimi-api',
        category: 'api-key',
        routeKind: 'api-key',
        baseUrl: 'https://api.moonshot.ai/v1',
      },
    });
    typeText(PROMPT);
    await clickFooterSend();
    await vi.waitFor(() => expect(readLedger(kimiKey.storage)).toHaveLength(1));
    expect(readLedger(kimiKey.storage)[0]).toMatchObject({ routeKind: 'paid', billable: true });

    // Exercise the same desktop profile projection used by App on the shared xAI endpoint.
    const desktopProfile = {
      id: 'xai-profile',
      provider: 'xai',
      baseUrl: 'https://api.x.ai/v1',
      modelId: 'model',
      createdAt: '',
      updatedAt: '',
      bound: true,
    };
    for (const [expiresAt, expected] of [
      [123456789, 'subscription'],
      [undefined, 'paid'],
    ] as const) {
      act(() => root?.unmount());
      container?.remove();
      const route = routeForDesktopProfile({
        ...desktopProfile,
        ...(expiresAt === undefined ? {} : { xaiAuthorizationExpiresAt: expiresAt }),
      });
      expect(route).toBeDefined();
      const run = renderCustom({ status: TOOL_LOOP, activeConnectionRoute: route! });
      typeText(PROMPT);
      await clickFooterSend();
      await vi.waitFor(() => expect(readLedger(run.storage)).toHaveLength(1));
      expect(readLedger(run.storage)[0]).toMatchObject({
        routeKind: expected,
        billable: expected === 'paid',
      });
    }
    act(() => root?.unmount());
    container?.remove();
    const localProfile = routeForDesktopProfile({
      ...desktopProfile,
      provider: 'custom',
      baseUrl: 'http://127.0.0.1:11434/v1',
    });
    expect(localProfile).toBeDefined();
    const projectedLocal = renderCustom({
      status: TOOL_LOOP,
      activeConnectionRoute: localProfile!,
    });
    typeText(PROMPT);
    await clickFooterSend();
    await vi.waitFor(() => expect(readLedger(projectedLocal.storage)).toHaveLength(1));
    expect(readLedger(projectedLocal.storage)[0]).toMatchObject({
      routeKind: 'local',
      billable: false,
    });

    // 2. Failed remote BYOK run -> outcome='failed' (never unconditionally recorded as 'succeeded')
    act(() => root?.unmount());
    container?.remove();
    const remoteFail = renderCustom({
      status: { provider: 'custom', modelId: 'custom-model', capability: 'tool-loop' },
      activeConnectionRoute: {
        connectionId: 'custom-remote',
        category: 'api-key',
        routeKind: 'api-key',
        baseUrl: 'https://llm.vendor.example/v1',
      },
      phase: 'failed',
    });
    typeText(PROMPT);
    await clickFooterSend();
    await vi.waitFor(() => expect(readLedger(remoteFail.storage)).toHaveLength(1));
    expect(readLedger(remoteFail.storage)[0]).toMatchObject({
      routeKind: 'paid',
      outcome: 'failed',
    });

    // 3. Loopback local endpoint -> local, billableJobs=0, remoteBytes=0
    act(() => root?.unmount());
    container?.remove();
    const localRun = renderCustom({
      status: TOOL_LOOP,
      activeConnectionRoute: {
        connectionId: 'local-ollama',
        category: 'local-endpoint',
        routeKind: 'local-loopback',
        baseUrl: 'http://127.0.0.1:11434/v1',
      },
      phase: 'completed',
    });
    typeText(PROMPT);
    await clickFooterSend();
    await vi.waitFor(() => expect(readLedger(localRun.storage)).toHaveLength(1));
    expect(readLedger(localRun.storage)[0]).toMatchObject({
      routeKind: 'local',
      billable: false,
      outcome: 'succeeded',
    });
    const compLocal = container?.querySelector<HTMLElement>('.joy-code-composer');
    expect(compLocal?.dataset.usageBillableJobs).toBe('0');
    expect(compLocal?.dataset.transferRemoteBytes).toBe('0');

    // 4. OAuth / subscription session -> subscription, billableJobs=0
    act(() => root?.unmount());
    container?.remove();
    const oauthRun = renderCustom({
      status: TOOL_LOOP,
      activeConnectionRoute: {
        connectionId: 'oauth-chatgpt',
        category: 'subscription-oauth',
        routeKind: 'oauth',
        baseUrl: 'https://chatgpt.com/backend-api/codex',
      },
      phase: 'completed',
    });
    typeText(PROMPT);
    await clickFooterSend();
    await vi.waitFor(() => expect(readLedger(oauthRun.storage)).toHaveLength(1));
    expect(readLedger(oauthRun.storage)[0]).toMatchObject({
      routeKind: 'subscription',
      billable: false,
      outcome: 'succeeded',
    });
    expect(
      container?.querySelector<HTMLElement>('.joy-code-composer')?.dataset.usageBillableJobs,
    ).toBe('0');
  });

  it('auto-applies eligible reversible proposals under full-auto-limited in Browser and Desktop nativeApprovalRequired modes, and aborts Stop during async Desktop coordinator yield (AI-01 R3 Fix 2)', async () => {
    const stageProposalRun = (
      titleContent: string,
      requestHolder?: {
        readonly onRun?: (runId: string) => void;
        readonly releaseLateEvent?: Promise<void>;
      },
    ) =>
      vi.fn((request: { runId: string }, host?: JoyAgentRunHost) => {
        requestHolder?.onRun?.(request.runId);
        const iterator = (async function* () {
          await Promise.resolve();
          const validate = host?.methods.validate_proposal as
            HostRpcMethod<Record<string, unknown>, Record<string, unknown>> | undefined;
          if (validate === undefined) throw new Error('validate_proposal missing');
          const rpcContext: HostRpcHandlerContext = {
            run: { runId: request.runId, epoch: 1 },
            requestId: 'proposal-rpc-1',
            signal: new AbortController().signal,
            deadlineAt: Number.MAX_SAFE_INTEGER,
          };
          const parsedProposal = validate.parseArgs({
            summary: 'Insert clean title',
            operations: [
              {
                id: 'title-op',
                dependsOn: [],
                kind: 'text.insertTemplate',
                templateId: 'clean-title',
                content: titleContent,
                startUs: 0,
                durationUs: 1_000_000,
                placementPreset: 'center',
              },
            ],
          });
          const prepared = await validate.execute(parsedProposal, rpcContext);
          yield {
            protocolVersion: 1,
            runId: request.runId,
            runEpoch: 1,
            seq: 1,
            at: '2026-12-10T00:00:00.000Z',
            phase: 'previewing',
            proposal: prepared,
          } as never;
          yield {
            protocolVersion: 1,
            runId: request.runId,
            runEpoch: 1,
            seq: 2,
            at: '2026-12-10T00:00:01.000Z',
            phase: 'awaiting-approval',
          } as never;
          if (requestHolder?.releaseLateEvent !== undefined) {
            await requestHolder.releaseLateEvent;
            yield {
              protocolVersion: 1,
              runId: request.runId,
              runEpoch: 1,
              seq: 3,
              at: '2026-12-10T00:00:02.000Z',
              phase: 'cancelled',
            } as never;
          }
        })();
        return Object.assign(iterator, { run: { runId: request.runId, epoch: 1 } });
      });

    // 1. Browser auto-apply under full-auto-limited (CLEAN_PROFILE_AGENT_POLICY)
    const browserStorage = memoryStorage();
    const browserSessionStorage = memoryStorage();
    browserSessionStorage.setItem(DUAL_LENS_FLAG_KEY, 'on');
    const browserProject = buildReferenceSpikeProject();
    const browserSession = new EditorSession(
      browserSessionStorage,
      browserProject,
      INITIAL_EDITOR_PROJECT,
    );
    const initialRev = browserSession.projectRevisionId;
    const browserClient = {
      getStatus: () => TOOL_LOOP,
      getMediaCapabilities: () => undefined,
      startRun: stageProposalRun('Auto Title Browser'),
      cancel: vi.fn(async () => undefined),
    } as unknown as JoyAgentEngineClient;

    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    act(() => {
      root?.render(
        <AgentPanel
          project={browserProject}
          selectedClipIds={[]}
          playheadUs={0}
          agentContext={buildEditorContext(browserProject)}
          onUndo={() => undefined}
          session={browserSession}
          settings={{ ...CLEAN_PROFILE_AGENT_POLICY, privacyMode: 'ask-before-remote' }}
          storage={browserStorage as never}
          joyAgentEngineClient={browserClient}
          creativeBriefOptedIn
          creativeBriefRunner={() => new Promise(() => undefined)}
        />,
      );
    });
    typeText('Add a clean title');
    const browserSend = container.querySelector<HTMLButtonElement>(
      '.joy-code-footer .joy-code-input button.joy-code-send',
    );
    await act(async () => {
      browserSend?.click();
      await new Promise((resolve) => setTimeout(resolve, 40));
    });
    await vi.waitFor(() => expect(browserSession.projectRevisionId).not.toBe(initialRev));
    expect(JSON.stringify(browserSession.visualProject)).toContain('Auto Title Browser');

    // 2. Desktop nativeApprovalRequired: Stop issued during async coordinator import yield aborts before host.submit
    act(() => root?.unmount());
    container.remove();

    const makeNativeHarness = () => {
      const storage = memoryStorage();
      storage.setItem(DUAL_LENS_FLAG_KEY, 'on');
      const timeline = buildReferenceSpikeProject();
      const visual = { ...INITIAL_EDITOR_PROJECT, id: `${timeline.id}-visual` };
      const session = new EditorSession(storage, timeline, visual);
      const entry: ProjectCatalogEntry = {
        id: 'catalog-native-ai01',
        title: 'AI01 Native Project',
        createdAt: '2026-12-10T00:00:00.000Z',
        updatedAt: '2026-12-10T00:00:00.000Z',
        timelineProjectId: timeline.id,
        visualProjectId: visual.id,
      };
      const writer = {
        fence: 1,
        assertActive: () => undefined,
        guardStorage: (v: ProjectWriterStorage) => v,
        release: async () => undefined,
      } as unknown as ProjectWriterHandle;
      const initialBundle = readCompleteEditorSessionBundle(session);
      if (initialBundle === undefined) throw new Error('Expected bundle');
      let head: ProjectHeadReadResult = {
        kind: 'found',
        projectId: entry.id,
        revision: 'native-rev-0',
        bundle: initialBundle,
      };
      const submitSpy = vi.fn(
        async (
          req: Parameters<NativeApprovedProjectHeadPort['submit']>[0],
          canDispatch: () => boolean,
          _stop?: AbortSignal,
        ) => {
          if (!canDispatch()) return { kind: 'cancelled' } as const;
          head = {
            kind: 'found',
            projectId: req.projectId,
            revision: 'native-rev-1',
            bundle: req.bundle,
          };
          return {
            kind: 'saved',
            receipt: {
              projectId: req.projectId,
              baseRevision: req.expectedRevision,
              resultingRevision: 'native-rev-1',
            },
          } as const;
        },
      );
      const port: NativeApprovedProjectHeadPort = {
        get: vi.fn(async () => head),
        submit: submitSpy,
        reconcile: vi.fn(async () => ({ kind: 'none' as const })),
      };
      const host = createDesktopJoyCodeNativeApprovalHost({ native: port, entry, session, writer });
      const acceptProjectedHead = vi.fn(async () => true);
      const nativeApproval: AgentPanelNativeApproval = {
        host,
        catalogProjectId: entry.id,
        observedRevision: 'native-rev-0',
        beginApprovedWrite: () => () => undefined,
        acceptProjectedHead,
      };
      return { storage, timeline, session, nativeApproval, submitSpy, acceptProjectedHead };
    };

    const nativeStopHarness = makeNativeHarness();
    const previewStore = createAgentPreviewStore();
    let capturedRunId = '';
    const nativeStopClient = {
      getStatus: () => TOOL_LOOP,
      getMediaCapabilities: () => undefined,
      startRun: stageProposalRun('Aborted Native Title', {
        onRun: (id) => {
          capturedRunId = id;
        },
      }),
      cancel: vi.fn(async () => undefined),
    } as unknown as JoyAgentEngineClient;

    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    const renderNativeStop = (
      command?: AgentPanelCommand,
      harness = nativeStopHarness,
      client = nativeStopClient,
      previews = previewStore,
      controller?: JoyAgentRunController,
    ) =>
      act(() => {
        root?.render(
          <AgentPanel
            project={harness.timeline}
            selectedClipIds={[]}
            playheadUs={0}
            agentContext={buildEditorContext(harness.timeline)}
            onUndo={() => undefined}
            session={harness.session}
            settings={DEFAULT_AGENT_POLICY}
            {...(command === undefined ? {} : { command })}
            storage={harness.storage as never}
            joyAgentEngineClient={client}
            nativeApprovalRequired
            nativeApproval={harness.nativeApproval}
            agentPreviewStore={previews}
            {...(controller === undefined ? {} : { joyAgentRunController: controller })}
            creativeBriefOptedIn
            creativeBriefRunner={() => new Promise(() => undefined)}
          />,
        );
      });
    renderNativeStop();

    typeText('Add title then stop');
    const nativeSend1 = container.querySelector<HTMLButtonElement>(
      '.joy-code-footer .joy-code-input button.joy-code-send',
    );
    await act(async () => {
      nativeSend1?.click();
      await Promise.resolve();
    });
    const preview = await vi.waitFor(() => {
      const bundle = previewStore.getBundle();
      if (!bundle?.document) throw new Error('Waiting for staged document');
      return bundle;
    });
    await act(async () => previewStore.reportDocumentFailure(preview.runId, preview.version));
    await vi.waitFor(() =>
      expect(container!.textContent).toContain(
        '3D scene preview failed. The edit cannot be approved',
      ),
    );
    const blocked = [...container!.querySelectorAll<HTMLButtonElement>('button')].find((button) =>
      button.textContent?.includes('Approve & apply'),
    );
    expect(blocked === undefined || blocked.disabled).toBe(true);
    await act(async () => {
      if (preview.timeline)
        previewStore.acknowledgeRender(preview.runId, preview.version, 'timeline');
      previewStore.acknowledgeRender(preview.runId, preview.version, 'document');
    });
    await vi.waitFor(() =>
      expect(container!.textContent).not.toContain(
        '3D scene preview failed. The edit cannot be approved',
      ),
    );
    const approveBtn = await vi.waitFor(() => {
      const btn = [...container!.querySelectorAll<HTMLButtonElement>('button')].find(
        (b) => b.textContent?.includes('Approve & apply') && !b.disabled,
      );
      if (btn === undefined) throw new Error('Waiting for native Approve & apply');
      return btn;
    });

    await act(async () => {
      // Trigger apply (starts async coordinator import), then immediately issue Stop before import resolves
      approveBtn.click();
      renderNativeStop({ serial: 1, type: 'stop', runId: capturedRunId });
      await new Promise((resolve) => setTimeout(resolve, 10));
    });
    expect(nativeStopHarness.submitSpy).not.toHaveBeenCalled();
    expect(nativeStopHarness.acceptProjectedHead).not.toHaveBeenCalled();

    for (const savedBeforeStop of [false, true]) {
      act(() => root?.unmount());
      container.remove();
      container = document.createElement('div');
      document.body.append(container);
      root = createRoot(container);
      const harness = makeNativeHarness();
      const before = harness.session.projectRevisionId;
      const previews = createAgentPreviewStore();
      let runId = '';
      let stopSignal: AbortSignal | undefined;
      let canDispatch: (() => boolean) | undefined;
      let sendLateEvent!: () => void;
      const releaseLateEvent = new Promise<void>((resolve) => {
        sendLateEvent = resolve;
      });
      let deliver!: () => void;
      const delivered = new Promise<void>((resolve) => {
        deliver = resolve;
      });
      const realSubmit = harness.submitSpy.getMockImplementation()!;
      harness.submitSpy.mockImplementation(async (request, allowed, stop) => {
        stopSignal = stop;
        canDispatch = allowed;
        const saved = savedBeforeStop ? await realSubmit(request, allowed) : undefined;
        await delivered;
        return saved ?? { kind: 'cancelled' };
      });
      const cancel = vi.fn(async () => undefined);
      const client = {
        getStatus: () => TOOL_LOOP,
        getMediaCapabilities: () => undefined,
        startRun: stageProposalRun('Title racing Stop', {
          releaseLateEvent,
          onRun: (id) => {
            runId = id;
          },
        }),
        cancel,
      } as unknown as JoyAgentEngineClient;
      const controller = createJoyAgentRunController({
        projectId: harness.timeline.id,
        conversationId: 'native-stop-test',
      });
      const terminals: string[] = [];
      const unsubscribe = controller.subscribe(() => {
        const { state } = controller.getSnapshot();
        if (
          state === 'cancelled' ||
          state === 'completed' ||
          state === 'failed' ||
          state === 'interrupted'
        ) {
          terminals.push(state);
        }
      });
      renderNativeStop(undefined, harness, client, previews, controller);
      typeText('Approve a title then race Stop');
      await act(async () => {
        container
          ?.querySelector<HTMLButtonElement>('.joy-code-footer button.joy-code-send')
          ?.click();
      });
      const draft = await vi.waitFor(() => {
        const bundle = previews.getBundle();
        if (!bundle?.document) throw new Error('Waiting for native Stop draft');
        return bundle;
      });
      await act(async () => {
        if (draft.timeline) previews.acknowledgeRender(draft.runId, draft.version, 'timeline');
        previews.acknowledgeRender(draft.runId, draft.version, 'document');
      });
      const approve = await vi.waitFor(() => {
        const button = [...container!.querySelectorAll<HTMLButtonElement>('button')].find(
          (entry) => entry.textContent?.includes('Approve & apply') && !entry.disabled,
        );
        if (button === undefined) throw new Error('Waiting for approval button');
        return button;
      });
      await act(async () => approve.click());
      await vi.waitFor(() => expect(stopSignal).toBeDefined());
      expect(canDispatch?.()).toBe(true);
      renderNativeStop({ serial: 1, type: 'stop', runId }, harness, client, previews, controller);
      renderNativeStop({ serial: 2, type: 'stop', runId }, harness, client, previews, controller);
      expect(stopSignal?.aborted).toBe(true);
      expect(canDispatch?.()).toBe(false);
      expect(controller.getSnapshot().state).toBe('cancel-requested');
      expect(cancel).toHaveBeenCalledExactlyOnceWith(runId);
      const cancelledText = 'JOY run cancelled before the edit was saved.';
      expect(container.textContent).not.toContain(cancelledText);
      await act(async () => sendLateEvent());
      expect(container.textContent).not.toContain('JOY run cancelled. No edits were applied.');
      await act(async () => deliver());
      const expected = savedBeforeStop
        ? 'The approved edit was saved. Reopen the project'
        : cancelledText;
      const terminalMessages = [...container.querySelectorAll('.joy-code-message')];
      const matching = terminalMessages.filter((message) =>
        message.textContent?.includes(expected),
      );
      expect(matching).toHaveLength(1);
      expect(container.textContent?.includes(cancelledText)).toBe(!savedBeforeStop);
      expect(harness.submitSpy).toHaveBeenCalledTimes(1);
      expect(harness.acceptProjectedHead).not.toHaveBeenCalled();
      expect(harness.session.projectRevisionId).toBe(before);
      const artifacts = controller.getSnapshot().run?.artifacts ?? [];
      expect(artifacts.filter(({ kind }) => kind === 'execution-receipt')).toHaveLength(
        savedBeforeStop ? 1 : 0,
      );
      expect(terminals).toEqual([savedBeforeStop ? 'completed' : 'cancelled']);
      unsubscribe();
    }

    // 3. Desktop nativeApprovalRequired clean auto-apply under full-auto-limited
    act(() => root?.unmount());
    container.remove();
    const nativeAutoHarness = makeNativeHarness();
    const nativeAutoClient = {
      getStatus: () => TOOL_LOOP,
      getMediaCapabilities: () => undefined,
      startRun: stageProposalRun('Native Auto Title'),
      cancel: vi.fn(async () => undefined),
    } as unknown as JoyAgentEngineClient;

    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    act(() => {
      root?.render(
        <AgentPanel
          project={nativeAutoHarness.timeline}
          selectedClipIds={[]}
          playheadUs={0}
          agentContext={buildEditorContext(nativeAutoHarness.timeline)}
          onUndo={() => undefined}
          session={nativeAutoHarness.session}
          settings={{ ...CLEAN_PROFILE_AGENT_POLICY, privacyMode: 'ask-before-remote' }}
          storage={nativeAutoHarness.storage as never}
          joyAgentEngineClient={nativeAutoClient}
          nativeApprovalRequired
          nativeApproval={nativeAutoHarness.nativeApproval}
          creativeBriefOptedIn
          creativeBriefRunner={() => new Promise(() => undefined)}
        />,
      );
    });
    typeText('Add auto native title');
    const nativeSend2 = container.querySelector<HTMLButtonElement>(
      '.joy-code-footer .joy-code-input button.joy-code-send',
    );
    await act(async () => {
      nativeSend2?.click();
      await Promise.resolve();
    });
    await vi.waitFor(() => expect(nativeAutoHarness.submitSpy).toHaveBeenCalledTimes(1));
    await vi.waitFor(() => expect(nativeAutoHarness.acceptProjectedHead).toHaveBeenCalledTimes(1));
  });

  it('fails closed in allowGeneration after transfer consent or run revocation (CONSENT_REVOKED) with 0 adapter calls and 0 billable jobs (AI-01 R3 Fix 1)', async () => {
    const adapter: JoyAgentGenerationToolAdapter = {
      enqueue: vi.fn(() => 'gen-revoked-req-1'),
      start: vi.fn(async () => 'job-should-not-start'),
      awaitJob: vi.fn(async () => ({
        jobId: 'job-1',
        kind: 'image' as const,
        status: 'completed' as const,
      })),
      attach: vi.fn(async () => ({ assetId: 'asset-gen', placed: false })),
      canAttachCompletedJob: vi.fn(async () => true),
      requestApproval: vi.fn(async () => false),
    };
    const startRun = vi.fn((request: { runId: string }, host?: JoyAgentRunHost) => {
      const iterator = (async function* () {
        await Promise.resolve();
        const gen = host?.methods.generate_media as
          HostRpcMethod<Record<string, unknown>, Record<string, unknown>> | undefined;
        if (gen === undefined) throw new Error('generate_media missing');
        const rpcContext: HostRpcHandlerContext = {
          run: { runId: request.runId, epoch: 1 },
          requestId: 'gen-rpc-1',
          signal: new AbortController().signal,
          deadlineAt: Number.MAX_SAFE_INTEGER,
        };
        const enqueued = await gen.execute(
          { kind: 'image', prompt: 'sunrise over calm sea', aspect: '16:9' },
          rpcContext,
        );
        yield {
          protocolVersion: 1,
          runId: request.runId,
          runEpoch: 1,
          seq: 1,
          at: '2026-12-10T00:00:00.000Z',
          phase: 'completed',
          result: { kind: 'generation', requestId: enqueued.requestId, mediaKind: 'image' },
        } as never;
      })();
      return Object.assign(iterator, { run: { runId: request.runId, epoch: 1 } });
    });
    const client = {
      getStatus: () => ({ provider: 'openrouter', modelId: 'flux-model', capability: 'tool-loop' }),
      getMediaCapabilities: () => undefined,
      startRun,
      cancel: vi.fn(async () => undefined),
    } as unknown as JoyAgentEngineClient;

    const project = buildReferenceSpikeProject();
    const session = new EditorSession(memoryStorage(), project, INITIAL_EDITOR_PROJECT);
    const storage = memoryStorage();
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    const renderPanelGen = (policy: AgentPolicyPreferences) =>
      act(() => {
        root?.render(
          <AgentPanel
            project={project}
            selectedClipIds={[]}
            playheadUs={0}
            agentContext={buildEditorContext(project)}
            onUndo={() => undefined}
            session={session}
            settings={policy}
            storage={storage as never}
            joyAgentEngineClient={client}
            generationAdapter={adapter as never}
            creativeBriefOptedIn
            creativeBriefRunner={() => new Promise(() => undefined)}
          />,
        );
      });
    renderPanelGen(DEFAULT_AGENT_POLICY);

    typeText('Create a picture of sunrise over calm sea');
    const sendBtn = container.querySelector<HTMLButtonElement>(
      '.joy-code-footer .joy-code-input button.joy-code-send',
    );
    await act(async () => {
      sendBtn?.click();
      await Promise.resolve();
    });
    await vi.waitFor(() => expect(container?.textContent).toContain('Generation Cost Card'));

    // Tighten to local-only then loosen back to ask-before-remote: revokes both run & TransferControlGuard
    renderPanelGen({ ...DEFAULT_AGENT_POLICY, privacyMode: 'local-only' });
    renderPanelGen(DEFAULT_AGENT_POLICY);

    const allowBtn = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Allow generation"]',
    );
    expect(allowBtn).not.toBeNull();
    await act(async () => {
      allowBtn?.click();
      await Promise.resolve();
    });

    expect(adapter.start).not.toHaveBeenCalled();
    expect(container.textContent).toContain(
      'Transfer consent or privacy policy blocked this generation request.',
    );
  });
});
