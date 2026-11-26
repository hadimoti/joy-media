// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildEditorContext } from '@joy-media/agent-tools';
import { buildReferenceSpikeProject } from '@joy-media/test-fixtures';
import { AgentPanel } from './AgentPanel.js';
import { DEFAULT_AGENT_POLICY, type AgentPolicyPreferences } from './agent-policy-settings.js';
import { EditorSession } from './editor-session.js';
import { INITIAL_EDITOR_PROJECT } from './editor-project.js';
import type { JoyAgentEngineClient } from './joy-agent/engine-client.js';
import type { ByokSessionStatus } from './joy-agent/protocol.js';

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
const NOTICE = 'The model capability is untested. Test a model in Agent Settings.';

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
});
