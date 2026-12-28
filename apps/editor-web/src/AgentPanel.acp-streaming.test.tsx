// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildEditorContext } from '@joy-media/agent-tools';
import { buildReferenceSpikeProject } from '@joy-media/test-fixtures';
import { AgentPanel } from './AgentPanel.js';
import { DEFAULT_AGENT_POLICY } from './agent-policy-settings.js';
import { EditorSession } from './editor-session.js';
import { INITIAL_EDITOR_PROJECT } from './editor-project.js';
import { acpSelectionStore } from './joy-agent/acp-selection-store.js';
import { acpLiveTurnStore } from './joy-agent/acp-live-turn-store.js';

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

Element.prototype.scrollIntoView = vi.fn();

function memoryStorage() {
  const values = new Map<string, string>();
  return {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => values.set(key, value),
    removeItem: (key: string) => values.delete(key),
  };
}

interface MockDesktopHarness {
  readonly invokeCalls: Array<{ channel: string; payload: unknown }>;
  emitStream: (ev: Record<string, unknown>) => void;
  emitUi: (ev: Record<string, unknown>) => void;
  resolvePrompt: (res: Record<string, unknown>) => void;
}

function installMockAcpDesktop(): MockDesktopHarness {
  const invokeCalls: Array<{ channel: string; payload: unknown }> = [];
  const streamListeners = new Set<(ev: Record<string, unknown>) => void>();
  const uiListeners = new Set<(ev: Record<string, unknown>) => void>();
  let promptResolver: ((res: Record<string, unknown>) => void) | null = null;

  (window as unknown as { joyDesktop?: unknown }).joyDesktop = {
    channels: [
      'desktop.acp.list-agents',
      'desktop.acp.prompt',
      'desktop.acp.cancel',
      'desktop.acp.permission',
      'desktop.acp.steer',
    ],
    invoke: vi.fn((channel: string, payload?: unknown) => {
      invokeCalls.push({ channel, payload });
      if (channel === 'desktop.acp.prompt') {
        return new Promise<Record<string, unknown>>((resolve) => {
          promptResolver = resolve;
        });
      }
      return Promise.resolve(undefined);
    }),
    onAgentStreamV1: (listener: (ev: Record<string, unknown>) => void) => {
      streamListeners.add(listener);
      return () => streamListeners.delete(listener);
    },
    onAcpStreamEvent: (listener: (ev: Record<string, unknown>) => void) => {
      uiListeners.add(listener);
      return () => uiListeners.delete(listener);
    },
  };

  return {
    invokeCalls,
    emitStream(ev) {
      for (const l of streamListeners) l(ev);
    },
    emitUi(ev) {
      for (const l of uiListeners) l(ev);
    },
    resolvePrompt(res) {
      const fn = promptResolver;
      promptResolver = null;
      fn?.(res);
    },
  };
}

let root: Root | undefined;
let container: HTMLDivElement | undefined;

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  root = undefined;
  container = undefined;
  acpSelectionStore.select(null);
  acpLiveTurnStore.resetForTest();
  delete (window as unknown as { joyDesktop?: unknown }).joyDesktop;
});

function renderAcpAgentPanel(): void {
  const project = buildReferenceSpikeProject();
  const session = new EditorSession(memoryStorage(), project, INITIAL_EDITOR_PROJECT);
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  const storage = memoryStorage();
  act(() => {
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
        creativeBriefOptedIn
      />,
    );
  });
}

function typeAndSend(text: string): void {
  const textarea = container?.querySelector<HTMLTextAreaElement>(
    'textarea[aria-label="Message Joy Code"]',
  );
  if (!textarea) throw new Error('Composer textarea missing');
  const setValue = Object.getOwnPropertyDescriptor(
    window.HTMLTextAreaElement.prototype,
    'value',
  )?.set;
  act(() => {
    setValue?.call(textarea, text);
    textarea.dispatchEvent(new window.Event('input', { bubbles: true }));
  });
  const send = container?.querySelector<HTMLButtonElement>('button.joy-code-send');
  if (!send) throw new Error('Send button missing');
  act(() => {
    send.click();
  });
}

describe('AgentPanel ACP live streaming, tool/plan cards, model override, and Stop (BUG-05)', () => {
  it('hides disconnected readiness banner when ACP is active and streams plan, tools, thoughts, and tokens live before completion', async () => {
    const harness = installMockAcpDesktop();
    acpSelectionStore.select({
      agentId: 'qwen',
      agentName: 'Qwen Code',
      modelOptionId: 'qwen3.8-flash',
      modelName: 'Qwen3.8-Flash',
      writeApprovalPolicy: 'staged-proposal',
    });

    renderAcpAgentPanel();

    // Disconnected BYOK readiness banner must NOT appear when an ACP harness is active
    expect(container?.querySelector('[aria-label="Edit readiness"]')).toBeNull();

    typeAndSend('Inspect timeline and stream live');

    const promptCall = harness.invokeCalls.find((c) => c.channel === 'desktop.acp.prompt');
    expect(promptCall).toBeDefined();
    const payload = promptCall!.payload as {
      requestId: string;
      conversationId: string;
      agentId: string;
      configOverrides?: Record<string, string>;
    };
    expect(payload.agentId).toBe('qwen');
    expect(payload.configOverrides).toEqual({ model: 'qwen3.8-flash' });

    // 1. Stream plan steps + thought summary + active tool BEFORE prompt resolves
    act(() => {
      harness.emitUi({
        kind: 'update_plan_steps',
        conversationId: payload.conversationId,
        requestId: payload.requestId,
        steps: [
          { id: 's1', title: 'Inspect timeline tracks', status: 'in_progress' },
          { id: 's2', title: 'Summarize clips', status: 'pending' },
        ],
      });
      harness.emitStream({
        requestId: payload.requestId,
        type: 'part',
        kind: 'summary',
        text: 'Checking V1 and A1 tracks first.',
      });
      harness.emitUi({
        kind: 'tool-call',
        conversationId: payload.conversationId,
        requestId: payload.requestId,
        toolCall: {
          callId: 'tc-1',
          title: 'joy_project_inspect',
          kind: 'read',
          status: 'in_progress',
          input: { projectId: 'p1' },
        },
      });
    });

    const liveTurn = container?.querySelector('[data-joy-live-turn="true"]');
    expect(liveTurn).not.toBeNull();
    expect(liveTurn?.querySelector('[data-part-kind="task-steps"]')?.textContent).toContain(
      'Inspect timeline tracks',
    );
    expect(liveTurn?.querySelector('[data-part-kind="reasoning"]')?.textContent).toContain(
      'Thought',
    );
    expect(liveTurn?.querySelector('[data-part-kind="active-tool"]')?.textContent).toContain(
      'Inspect live project',
    );

    // 2. Complete tool call and stream token deltas while prompt is STILL pending
    act(() => {
      harness.emitUi({
        kind: 'tool-call-update',
        conversationId: payload.conversationId,
        requestId: payload.requestId,
        toolCall: {
          callId: 'tc-1',
          title: 'joy_project_inspect',
          kind: 'read',
          status: 'completed',
          input: { projectId: 'p1' },
          output: { tracks: 2 },
        },
      });
      harness.emitStream({
        requestId: payload.requestId,
        type: 'part',
        kind: 'text',
        text: 'Live token 1 — ',
      });
      harness.emitStream({
        requestId: payload.requestId,
        type: 'part',
        kind: 'text',
        text: 'سلام دنیا!',
      });
    });
    await act(async () => {
      await new Promise((resolve) => requestAnimationFrame(resolve));
    });

    expect(liveTurn?.querySelector('[data-part-kind="completed-tools"]')?.textContent).toContain(
      'Completed 1 action',
    );
    expect(liveTurn?.textContent).toContain('Live token 1 — سلام دنیا!');

    // 3. Resolve prompt and verify completed turn retains message + accordions
    await act(async () => {
      harness.resolvePrompt({ accepted: true, stopReason: 'end_turn' });
    });

    expect(container?.querySelector('[data-joy-live-turn="true"]')).toBeNull();
    const completedAssistant = container?.querySelector('[data-turn-role="assistant"]');
    expect(completedAssistant?.textContent).toContain('Live token 1 — سلام دنیا!');
    expect(
      completedAssistant?.querySelector('[data-part-kind="completed-tools"]')?.textContent,
    ).toContain('Completed 1 action');
  });

  it('stops active ACP turn cleanly with forceStop, preserves partial text, and appends no spurious error', async () => {
    const harness = installMockAcpDesktop();
    acpSelectionStore.select({
      agentId: 'grok',
      agentName: 'Grok Build',
      modelOptionId: 'grok-4.7',
      modelName: 'Grok 4.7',
      writeApprovalPolicy: 'staged-proposal',
    });

    renderAcpAgentPanel();
    typeAndSend('Generate a long explanation');

    const promptCall = harness.invokeCalls.find((c) => c.channel === 'desktop.acp.prompt');
    const payload = promptCall!.payload as { requestId: string; conversationId: string };

    act(() => {
      harness.emitStream({
        requestId: payload.requestId,
        type: 'part',
        kind: 'text',
        text: 'Partial streamed answer before stop.',
      });
    });

    const stopBtn = container?.querySelector<HTMLButtonElement>('button[aria-label*="Stop"]');
    expect(stopBtn).not.toBeNull();
    act(() => {
      stopBtn!.click();
    });

    const cancelCall = harness.invokeCalls.find((c) => c.channel === 'desktop.acp.cancel');
    expect(cancelCall).toBeDefined();
    expect(cancelCall?.payload).toEqual({
      conversationId: payload.conversationId,
      forceStop: true,
    });

    // Even if main process resolves after child kill with an error or cancelled stopReason, no error bubble is added
    await act(async () => {
      harness.resolvePrompt({ accepted: true, error: 'Connection closed on forceStop' });
    });

    const assistantTurns = Array.from(
      container?.querySelectorAll('[data-turn-role="assistant"]') ?? [],
    );
    expect(assistantTurns.length).toBe(1);
    expect(assistantTurns[0]?.textContent).toContain('Partial streamed answer before stop.');
    expect(assistantTurns[0]?.textContent).not.toContain('Connection closed');
    expect(container?.querySelector('button[aria-label*="Stop"]')).toBeNull();
  });

  it('appends zero error bubbles when Stopped during thinking before any text tokens arrive and resolves interactive ACP permissions', async () => {
    const harness = installMockAcpDesktop();
    acpSelectionStore.select({
      agentId: 'codex',
      agentName: 'Codex',
      modelOptionId: 'gpt-6.1-terra',
      modelName: 'GPT-6.1 Terra',
      writeApprovalPolicy: 'staged-proposal',
    });

    renderAcpAgentPanel();
    typeAndSend('Run interactive tool then stop');

    const promptCall = harness.invokeCalls.find((c) => c.channel === 'desktop.acp.prompt');
    const payload = promptCall!.payload as { requestId: string; conversationId: string };

    // Interactive permission card appears live and invokes desktop.acp.permission on Allow
    act(() => {
      harness.emitUi({
        kind: 'permission-request',
        conversationId: payload.conversationId,
        requestId: payload.requestId,
        permissionId: 'perm-live-1',
        callId: 'tc-perm',
        title: 'joy_edit trim intro clip',
        toolKind: 'edit',
      });
    });

    const allowBtn = container?.querySelector<HTMLButtonElement>(
      'button[aria-label="Allow tool action"]',
    );
    expect(allowBtn).not.toBeNull();
    act(() => {
      allowBtn!.click();
    });
    const permCall = harness.invokeCalls.find((c) => c.channel === 'desktop.acp.permission');
    expect(permCall?.payload).toEqual({ permissionId: 'perm-live-1', outcome: 'allow_once' });

    // Now click Stop before any text or completed tool arrives
    const stopBtn = container?.querySelector<HTMLButtonElement>('button[aria-label*="Stop"]');
    expect(stopBtn).not.toBeNull();
    act(() => {
      stopBtn!.click();
    });

    await act(async () => {
      harness.resolvePrompt({ accepted: true, error: 'ACP connection closed' });
    });

    const assistantTurns = Array.from(
      container?.querySelectorAll('[data-turn-role="assistant"]') ?? [],
    );
    expect(assistantTurns.length).toBe(0);
  });

  it('formats ACP provider labels humanly in quick picker ("Qwen Code" not "qwen"), dismisses quick picker on Escape, and preserves Settings/Hub/Flow layout rules (BUG-15, BUG-16, BUG-17, BUG-18)', async () => {
    const { readFileSync } = await import('node:fs');
    const { dirname, resolve } = await import('node:path');
    const { fileURLToPath } = await import('node:url');
    const { humanProviderDisplayLabel } = await import('./settings-labels.js');
    const { acpHarnessLabel } = await import('./provider-labels.js');

    // BUG-17: ACP agent IDs resolve to human display names, never raw lowercase slugs
    expect(humanProviderDisplayLabel('qwen')).toBe('Qwen Code');
    expect(humanProviderDisplayLabel('grok')).toBe('Grok (xAI)');
    expect(acpHarnessLabel('grok')).toBe('Grok Build');
    expect(humanProviderDisplayLabel('codex')).toBe('Codex');
    expect(humanProviderDisplayLabel('claude')).toBe('Claude (Anthropic)');
    expect(acpHarnessLabel('claude')).toBe('Claude Code');
    expect(humanProviderDisplayLabel('dsh')).toBe('DeepSeek Harness');
    expect(humanProviderDisplayLabel('agy')).toBe('Google Antigravity');

    acpSelectionStore.select({
      agentId: 'qwen',
      modelOptionId: 'qwen4-max',
      writeApprovalPolicy: 'staged-proposal',
    });
    renderAcpAgentPanel();

    const modelBtn = container?.querySelector<HTMLButtonElement>(
      'button[aria-label^="Model selector"]',
    );
    expect(modelBtn).not.toBeNull();
    expect(modelBtn?.getAttribute('aria-label')).toContain('Qwen Code');

    // Open quick picker -> shows "Qwen Code" & "Qwen Code (ACP)" and closes on Escape
    act(() => {
      modelBtn!.click();
    });
    const quickPicker = container?.querySelector('[data-testid="joy-model-quick-picker"]');
    expect(quickPicker).not.toBeNull();
    expect(quickPicker?.textContent).toContain('Qwen Code');
    expect(quickPicker?.textContent).toContain('Qwen Code (ACP)');

    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    expect(container?.querySelector('[data-testid="joy-model-quick-picker"]')).toBeNull();

    // BUG-15 & BUG-16: UnifiedSettingsDialog.css icon padding specificity + Run check nowrap
    const here = dirname(fileURLToPath(import.meta.url));
    const unifiedCss = readFileSync(resolve(here, 'UnifiedSettingsDialog.css'), 'utf8');
    const baseInputIdx = unifiedCss.indexOf("input:not([type='checkbox']):not([type='radio'])");
    const iconInputIdx = unifiedCss.indexOf('input.unified-settings-input-with-icon');
    expect(iconInputIdx).toBeGreaterThan(baseInputIdx);
    expect(unifiedCss).toMatch(
      /\.unified-runtime-row\s*>\s*button[^{]*\{[^}]*white-space:\s*nowrap/s,
    );

    // BUG-17: Connections Hub column flex resets flex-wrap: nowrap & strong flex-basis: auto, and hides raw "acp-cli"
    const joySettingsCss = readFileSync(resolve(here, 'JoyAgentSettingsDialog.css'), 'utf8');
    expect(joySettingsCss).toMatch(
      /\.joy-hub-connection-card\s+\.joy-settings-provider-meta\s*\{[^}]*flex-wrap:\s*nowrap/s,
    );
    expect(joySettingsCss).toMatch(
      /\.joy-hub-connection-card\s+\.joy-settings-provider-meta\s+strong\s*\{[^}]*flex-basis:\s*auto/s,
    );
    const hubTsx = readFileSync(resolve(here, 'ProviderSignInPanel.hub.tsx'), 'utf8');
    expect(hubTsx).not.toContain('acp-cli · Connected');

    // BUG-18: Flow TimelineCanvas uses uniform 62px track height matching .timeline-lane min-height: 62px
    const timelineCanvasTsx = readFileSync(resolve(here, 'TimelineCanvas.tsx'), 'utf8');
    expect(timelineCanvasTsx).not.toContain('style={{ height: 44 }}');
  });

  it('drives floating JOY presence overlay + pause binding during ACP runs and counts >32 completed actions without freezing (BUG-QA-01, BUG-QA-02)', async () => {
    const { createAgentPresenceStore } = await import('./agent-presence.js');
    const { getLivePauseBridgeForStore } = await import('./joy-agent/live-pause-session-bridge.js');
    const harness = installMockAcpDesktop();
    const presenceStore = createAgentPresenceStore();
    acpSelectionStore.select({
      agentId: 'qwen',
      agentName: 'Qwen Code',
      modelOptionId: 'qwen4-max',
      modelName: 'Qwen4-Max',
      writeApprovalPolicy: 'staged-proposal',
    });

    const project = buildReferenceSpikeProject();
    const session = new EditorSession(memoryStorage(), project, INITIAL_EDITOR_PROJECT);
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    const storage = memoryStorage();
    act(() => {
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
          agentPresenceStore={presenceStore}
          creativeBriefOptedIn
        />,
      );
    });

    typeAndSend('Build 3D chamber and inspect timeline');
    const promptCall = harness.invokeCalls.find((c) => c.channel === 'desktop.acp.prompt');
    const payload = promptCall!.payload as { requestId: string; conversationId: string };

    // BUG-QA-02: Floating presence store must immediately become active with live pause binding
    expect(presenceStore.getState().status).toBe('active');
    expect(presenceStore.getState().runId).toBe(payload.requestId);
    const pauseBridge = getLivePauseBridgeForStore(presenceStore);
    expect(pauseBridge.getBinding()).toBeDefined();
    expect(pauseBridge.getBinding()?.pauseStatus).toBe('running');

    // Stream 36 completed tool actions + 1 active scene tool: count must reach 36 (not freeze at 32!)
    act(() => {
      for (let i = 1; i <= 36; i += 1) {
        harness.emitUi({
          kind: 'tool-call',
          conversationId: payload.conversationId,
          requestId: payload.requestId,
          toolCall: {
            callId: `tc-${i}`,
            title: i === 36 ? 'joy_project_inspect' : `Bash step ${i}`,
            kind: 'execute',
            status: 'in_progress',
          },
        });
        harness.emitUi({
          kind: 'tool-call-update',
          conversationId: payload.conversationId,
          requestId: payload.requestId,
          toolCall: {
            callId: `tc-${i}`,
            title: i === 36 ? 'joy_project_inspect' : `Bash step ${i}`,
            kind: 'execute',
            status: 'completed',
          },
        });
      }
      harness.emitUi({
        kind: 'tool-call',
        conversationId: payload.conversationId,
        requestId: payload.requestId,
        toolCall: {
          callId: 'tc-scene',
          title: 'joy_scene_write_html',
          kind: 'edit',
          status: 'in_progress',
        },
      });
    });

    const liveTurn = container?.querySelector('[data-joy-live-turn="true"]');
    expect(liveTurn?.querySelector('[data-part-kind="completed-tools"]')?.textContent).toContain(
      'Completed 36 actions',
    );
    // Presence target flies to Program Monitor on scene tool
    expect(presenceStore.getState().targetSurface).toBe('monitor');

    // Clicking Pause on the floating badge requests pause, holds presence active for steering, and cancels the active ACP prompt
    await act(async () => {
      pauseBridge.getBinding()?.onRequestPause();
    });
    const cancelCall = harness.invokeCalls.find((c) => c.channel === 'desktop.acp.cancel');
    expect(cancelCall?.payload).toEqual({
      conversationId: payload.conversationId,
      forceStop: true,
    });
    expect(pauseBridge.getBinding()?.pauseStatus).toBe('paused');
    expect(presenceStore.getState().status).toBe('active');
  });

  it('passes verified bindingScope (catalogProjectId, timelineProjectId, sessionId) and pinned model/effort on desktop ACP turns, including after session reopen', async () => {
    const { createJoyCodeSessionCoordinator } = await import('./joy-agent/session-coordinator.js');
    const harness = installMockAcpDesktop();
    acpSelectionStore.select({
      agentId: 'qwen',
      agentName: 'Qwen Code',
      modelOptionId: 'qwen3.8-flash',
      modelName: 'Qwen3.8-Flash',
      reasoningEffort: 'medium',
      writeApprovalPolicy: 'staged-proposal',
    });

    const project = { ...buildReferenceSpikeProject(), id: 'tl-acp-bind-1' };
    const storage = memoryStorage();
    const session = new EditorSession(storage, project, INITIAL_EDITOR_PROJECT);
    const coordinator = createJoyCodeSessionCoordinator({
      browserProjectId: 'tl-acp-bind-1',
      catalogProjectId: 'cat-acp-bind-1',
      storage,
      initialSessionId: 'session-acp-1',
    });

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
          settings={DEFAULT_AGENT_POLICY}
          storage={storage as never}
          sessionCoordinator={coordinator}
          attachmentProjectId="cat-acp-bind-1"
          creativeBriefOptedIn
        />,
      );
    });

    typeAndSend('Remember desktop fact D-901');
    const firstCall = harness.invokeCalls.find((c) => c.channel === 'desktop.acp.prompt');
    expect(firstCall).toBeDefined();
    expect(firstCall!.payload).toMatchObject({
      conversationId: 'session-acp-1',
      agentId: 'qwen',
      promptText: 'Remember desktop fact D-901',
      configOverrides: {
        model: 'qwen3.8-flash',
        reasoningEffort: 'medium',
      },
      bindingScope: {
        catalogProjectId: 'cat-acp-bind-1',
        timelineProjectId: 'tl-acp-bind-1',
        sessionId: 'session-acp-1',
      },
    });
    await act(async () => {
      harness.resolvePrompt({ accepted: true, stopReason: 'end_turn' });
    });

    // Simulate cold reopen after Telegram advanced the session: desktop sends follow-up with the same verified bindingScope
    act(() => root?.unmount());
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
          settings={DEFAULT_AGENT_POLICY}
          storage={storage as never}
          sessionCoordinator={coordinator}
          attachmentProjectId="cat-acp-bind-1"
          creativeBriefOptedIn
        />,
      );
    });

    typeAndSend('Recall phone fact P-404');
    const promptCalls = harness.invokeCalls.filter((c) => c.channel === 'desktop.acp.prompt');
    expect(promptCalls).toHaveLength(2);
    expect(promptCalls[1]!.payload).toMatchObject({
      conversationId: 'session-acp-1',
      agentId: 'qwen',
      promptText: 'Recall phone fact P-404',
      bindingScope: {
        catalogProjectId: 'cat-acp-bind-1',
        timelineProjectId: 'tl-acp-bind-1',
        sessionId: 'session-acp-1',
      },
    });
    await act(async () => {
      harness.resolvePrompt({ accepted: true, stopReason: 'end_turn' });
    });
    coordinator.dispose();
  });

  it('wires dailies-frame, scouted asset chips, Option B retention, export-completed attachment card, and empty-reply fallback', async () => {
    const harness = installMockAcpDesktop();
    const revealSpy = vi.fn().mockResolvedValue({ ok: true });
    (
      window as unknown as { joyDesktop: { acpRevealExport?: typeof revealSpy } }
    ).joyDesktop.acpRevealExport = revealSpy;

    acpSelectionStore.select({
      agentId: 'qwen',
      agentName: 'Qwen Code',
      modelOptionId: 'qwen4-max',
      modelName: 'Qwen4-Max',
      writeApprovalPolicy: 'staged-proposal',
    });

    const project = { ...buildReferenceSpikeProject(), id: 'tl-dailies-1' };
    const storage = memoryStorage();
    const session = new EditorSession(storage, project, INITIAL_EDITOR_PROJECT);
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
          settings={DEFAULT_AGENT_POLICY}
          storage={storage as never}
          joyAgentRunProjectId="cat-dailies-1"
          creativeBriefOptedIn
        />,
      );
    });

    typeAndSend('Scout 3D asset, capture proof frame, and export final MP4');
    const promptCall = harness.invokeCalls.find((c) => c.channel === 'desktop.acp.prompt');
    const payload = promptCall!.payload as { requestId: string; conversationId: string };

    act(() => {
      harness.emitUi({
        kind: 'tool-call',
        conversationId: payload.conversationId,
        requestId: payload.requestId,
        toolCall: {
          callId: 'tc-scout',
          title: 'Read',
          kind: 'read',
          status: 'completed',
          input: { file_path: 'C:/Users/HadiMoti/joy-media-assets/obsidian-compass.glb' },
        },
      });
      harness.emitUi({
        kind: 'dailies-frame',
        conversationId: payload.conversationId,
        requestId: payload.requestId,
        frameId: 'frame-proof-1',
        revision: 1,
        previewUrl: 'joy-acp-peek://frame/aaaa-bbbb',
        displayName: 'sc1_4.0s.png',
        folderLabel: 'proofs',
        sourceKind: 'proof',
        width: 1080,
        height: 1920,
        capturedAtMs: Date.now(),
      });
      harness.emitUi({
        kind: 'export-completed',
        conversationId: payload.conversationId,
        requestId: payload.requestId,
        exportReceipt: {
          exportId: 'exp_live_01',
          fileName: 'project15-reel.mp4',
          bytes: 15_728_640,
          durationSec: 22,
          width: 1080,
          height: 1920,
          fps: 30,
        },
      });
    });

    const liveTurn = acpLiveTurnStore.getActiveTurn(payload.conversationId);
    expect(liveTurn?.catalogProjectId).toBe('cat-dailies-1');
    expect(liveTurn?.dailies).toHaveLength(1);
    expect(liveTurn?.scoutedAssets?.[0]).toMatchObject({
      department: '3D',
      label: 'obsidian-compass.glb',
    });
    expect(liveTurn?.exports?.[0]?.exportId).toBe('exp_live_01');

    // Resolve turn with zero streamed assistant text -> empty-reply defense-in-depth + export card + Option B retained dailies!
    await act(async () => {
      harness.resolvePrompt({ accepted: true, stopReason: 'end_turn' });
    });

    const assistantTurn = container?.querySelector('[data-turn-role="assistant"]');
    expect(assistantTurn?.textContent).toContain('Export ready: project15-reel.mp4');

    const exportCard = assistantTurn?.querySelector('[data-testid="joy-export-attachment-card"]');
    expect(exportCard?.textContent).toContain('project15-reel.mp4');
    expect(exportCard?.textContent).toContain('0:22 · 1080×1920 · 15.0 MB');
    await act(async () => {
      exportCard?.querySelector<HTMLButtonElement>('button.joy-public-export-reveal-btn')?.click();
    });
    expect(revealSpy).toHaveBeenCalledWith('exp_live_01');

    // Option B retained dailies persisted for exact dual-key project until dismissed or new turn starts.
    const retainedEntries = Object.values(acpLiveTurnStore.getSnapshot().retainedDailiesByProject);
    expect(retainedEntries).toHaveLength(1);
    expect(retainedEntries[0]?.catalogProjectId).toBe('cat-dailies-1');
    expect(retainedEntries[0]?.projectId).toBe('tl-dailies-1');
    expect(retainedEntries[0]?.dailies).toHaveLength(1);
  });
});
