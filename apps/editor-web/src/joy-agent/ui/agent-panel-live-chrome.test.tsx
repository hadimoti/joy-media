// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildEditorContext } from '@joy-media/agent-tools';
import { buildReferenceSpikeProject } from '@joy-media/test-fixtures';
import { AgentPanel } from '../../AgentPanel.js';
import { DEFAULT_AGENT_POLICY } from '../../agent-policy-settings.js';
import { EditorSession } from '../../editor-session.js';
import { INITIAL_EDITOR_PROJECT } from '../../editor-project.js';
import type { JoyAgentEngineClient } from '../engine-client.js';
import type { ByokSessionStatus } from '../protocol.js';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
Element.prototype.scrollIntoView = vi.fn();

function memoryStorage() {
  const values = new Map<string, string>();
  return {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => values.set(key, value),
    removeItem: (key: string) => values.delete(key),
  };
}

describe('AgentPanel live JoyCodeHeader (6D-01) and JoyComposer (6C-01) wiring', () => {
  let root: Root | undefined;
  let container: HTMLDivElement | undefined;

  afterEach(async () => {
    await act(async () => root?.unmount());
    container?.remove();
    root = undefined;
    container = undefined;
  });

  it('mounts 34px JoyCodeHeader + compact JoyComposer live with hidden popovers at rest and preserves exact QA/Settings selectors', async () => {
    const project = buildReferenceSpikeProject();
    const session = new EditorSession(memoryStorage(), project, INITIAL_EDITOR_PROJECT);
    const onOpenSettings = vi.fn();
    const status: ByokSessionStatus = {
      provider: 'openai-compatible',
      providerId: 'deepseek',
      modelId: 'deepseek-reasoner',
      reasoningEffort: 'high',
      capability: 'tool-loop',
    };
    const client = {
      getStatus: () => status,
      getMediaCapabilities: () => undefined,
      cancel: vi.fn(async () => undefined),
    } as unknown as JoyAgentEngineClient;

    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);

    await act(async () => {
      root?.render(
        <AgentPanel
          project={project}
          selectedClipIds={[]}
          playheadUs={0}
          agentContext={buildEditorContext(project)}
          onUndo={() => undefined}
          session={session}
          settings={DEFAULT_AGENT_POLICY}
          storage={memoryStorage() as never}
          joyAgentEngineClient={client}
          onOpenSettings={onOpenSettings}
        />,
      );
    });

    // 1. Live JoyCodeHeader (6D-01): 34px single row, clean title (not legacy "Session <hash>"), 4 SVG triggers.
    const header = container.querySelector<HTMLElement>('[data-testid="joy-code-header"]');
    expect(header).not.toBeNull();
    expect(header?.getAttribute('data-header-height-px')).toBe('34');
    const titleBtn = header?.querySelector<HTMLButtonElement>('.joy-code-header-title-btn');
    expect(titleBtn?.textContent).toBe('New conversation');
    expect(header?.querySelector('[data-header-action="new-conversation"]')).not.toBeNull();
    expect(header?.querySelector('[data-header-action="history"]')).not.toBeNull();
    expect(header?.querySelector('[data-header-action="studio-tools"]')).not.toBeNull();

    const settingsBtn = header?.querySelector<HTMLButtonElement>(
      'button.joy-code-settings-trigger-btn[aria-label="Joy Code Settings"]',
    );
    expect(settingsBtn).not.toBeNull();
    await act(async () => settingsBtn?.click());
    expect(onOpenSettings).toHaveBeenCalledTimes(1);

    // 2. Legacy multi-row clutter is hidden at rest behind History & Studio Tools popovers.
    const historyPopover = container.querySelector<HTMLElement>('[data-header-popover="history"]');
    const studioPopover = container.querySelector<HTMLElement>('[data-header-popover="studio-tools"]');
    expect(historyPopover?.hidden).toBe(true);
    expect(studioPopover?.hidden).toBe(true);

    // Clicking History toggles history popover on; clicking Studio Tools switches to studio tools popover.
    await act(async () =>
      header?.querySelector<HTMLButtonElement>('[data-header-action="history"]')?.click(),
    );
    expect(historyPopover?.hidden).toBe(false);
    expect(studioPopover?.hidden).toBe(true);

    await act(async () =>
      header?.querySelector<HTMLButtonElement>('[data-header-action="studio-tools"]')?.click(),
    );
    expect(historyPopover?.hidden).toBe(true);
    expect(studioPopover?.hidden).toBe(false);

    // 3. Live JoyComposer (6C-01): compact 36px black composer preserving Message Joy Code & Send message selectors.
    const composerShell = container.querySelector<HTMLElement>('[data-testid="joy-composer-shell"]');
    expect(composerShell).not.toBeNull();
    const textarea = composerShell?.querySelector<HTMLTextAreaElement>(
      'textarea[aria-label="Message Joy Code"]',
    );
    expect(textarea).not.toBeNull();
    expect(textarea?.style.height).toBe('36px');

    const sendBtn = composerShell?.querySelector<HTMLButtonElement>(
      '.joy-code-input button.joy-code-send[aria-label="Send message"]',
    );
    expect(sendBtn).not.toBeNull();
    expect(sendBtn?.disabled).toBe(true);

    // Footer model trigger displays active provider/model/effort and opens Settings.
    const modelTrigger = composerShell?.querySelector<HTMLButtonElement>('.joy-composer-model-trigger');
    expect(modelTrigger?.textContent).toContain('deepseek-reasoner');
    expect(modelTrigger?.textContent).toContain('High');
    expect(modelTrigger?.getAttribute('data-composer-provider-id')).toBe('deepseek');
    await act(async () => modelTrigger?.click());
    expect(onOpenSettings).toHaveBeenCalledTimes(2);
  });
});
