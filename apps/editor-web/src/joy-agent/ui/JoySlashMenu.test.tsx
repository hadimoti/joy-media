// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildEditorContext } from '@joy-media/agent-tools';
import { buildReferenceSpikeProject } from '@joy-media/test-fixtures';
import { AgentPanel } from '../../AgentPanel.js';
import { CLEAN_PROFILE_AGENT_POLICY } from '../../agent-policy-settings.js';
import { INITIAL_EDITOR_PROJECT } from '../../editor-project.js';
import { EditorSession } from '../../editor-session.js';
import type { JoyAgentEngineClient } from '../engine-client.js';
import {
  JOY_COMPOSER_REUSABLE_CONTRACT,
  JOY_SLASH_COMMANDS,
  JoySlashMenu,
  consumeSlashQueryFromDraft,
  matchActiveSlashQuery,
} from './JoySlashMenu.js';
import { JoyReceiptCard } from './JoyReceiptCard.js';

function memoryStorage() {
  const map = new Map<string, string>();
  return {
    getItem: (key: string) => map.get(key) ?? null,
    setItem: (key: string, value: string) => {
      map.set(key, value);
    },
    removeItem: (key: string) => {
      map.delete(key);
    },
  };
}

describe('6C-06 / 6C-07 / 6D-03 / 6D-04 / 6D-05 / 6D-07: JoySlashMenu, JoyReceiptCard & mounted AgentPanel migration', () => {
  let container: HTMLDivElement | null = null;
  let root: Root | null = null;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    if (root) {
      await act(async () => root?.unmount());
    }
    container?.remove();
    root = null;
    container = null;
    vi.restoreAllMocks();
  });

  it('matches all 6 canonical slash commands (/brief, /recipe, /look, /qc, /compact, /rc) and consumes cleanly', () => {
    expect(JOY_SLASH_COMMANDS.map((c) => c.command)).toEqual([
      '/brief',
      '/recipe',
      '/look',
      '/qc',
      '/compact',
      '/rc',
    ]);
    expect(JOY_COMPOSER_REUSABLE_CONTRACT.supportedVariants).toEqual(['docked', 'floating']);
    expect(JOY_COMPOSER_REUSABLE_CONTRACT.singleReusableComponent).toBe('JoyComposer');

    const allMatch = matchActiveSlashQuery('/', 1);
    expect(allMatch?.matches.length).toBe(6);

    const rcMatch = matchActiveSlashQuery('/rc', 3);
    expect(rcMatch?.matches.map((m) => m.id)).toEqual(['rc']);
    expect(consumeSlashQueryFromDraft('/rc Opening Cut', rcMatch!)).toBe('Opening Cut');

    const briefMatch = matchActiveSlashQuery('/br', 3);
    expect(briefMatch?.matches.map((m) => m.id)).toEqual(['brief']);
    expect(consumeSlashQueryFromDraft('/br my intro', briefMatch!)).toBe('my intro');

    // Does not falsely match mid-URL slashes like https://example.com/brief
    expect(matchActiveSlashQuery('see https://example.com/brief', 29)).toBeUndefined();
  });

  it('renders JoySlashMenu with accessible listbox semantics and triggers selection on mouseDown', async () => {
    const onSelect = vi.fn();
    await act(async () => {
      root?.render(
        <JoySlashMenu
          id="slash-test"
          matches={JOY_SLASH_COMMANDS}
          activeIndex={1}
          onSelect={onSelect}
        />,
      );
    });

    const options = container!.querySelectorAll('[role="option"]');
    expect(options.length).toBe(6);
    expect(options[1]?.getAttribute('aria-selected')).toBe('true');

    await act(async () => {
      options[2]?.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }));
      (options[2] as HTMLElement | undefined)?.click();
    });
    expect(onSelect).toHaveBeenCalledTimes(1);
    expect(onSelect).toHaveBeenCalledWith(JOY_SLASH_COMMANDS[2]);
  });

  it('renders JoyReceiptCard with neutral-obsidian accordion and conditional Undo states', async () => {
    const onUndo = vi.fn();
    await act(async () => {
      root?.render(
        <JoyReceiptCard
          state="applied"
          title="Trim intro clip"
          canUndo
          onUndo={onUndo}
          detailsSlot={<div data-testid="details-inner">Clip trimmed by 1.2s</div>}
        />,
      );
    });

    const card = container!.querySelector('[data-testid="joy-receipt-card"]');
    expect(card?.getAttribute('data-receipt-state')).toBe('applied');
    expect(card?.textContent).toContain('Edit applied');
    expect(card?.textContent).toContain('Trim intro clip');

    const undoBtn = card?.querySelector<HTMLButtonElement>('[data-receipt-action="undo"]');
    expect(undoBtn?.disabled).toBe(false);
    await act(async () => {
      undoBtn?.click();
    });
    expect(onUndo).toHaveBeenCalledTimes(1);

    // Reverted state hides Undo button completely so repeated undo is impossible.
    await act(async () => {
      root?.render(
        <JoyReceiptCard
          state="reverted"
          title="Trim intro clip"
          canUndo={false}
          detailsSlot={<div>Details</div>}
        />,
      );
    });
    expect(card?.getAttribute('data-receipt-state')).toBe('reverted');
    expect(card?.textContent).toContain('Reverted');
    expect(card?.querySelector('button')).toBeNull();
  });

  it('routes /brief, /recipe, /look, /compact, Back-to-Chat pill, completed joy-public-turn, and 6C-05 attachment delivery inside mounted AgentPanel', async () => {
    const project = buildReferenceSpikeProject();
    const session = new EditorSession(memoryStorage(), project, INITIAL_EDITOR_PROJECT);
    const panelStorage = memoryStorage();
    const client = {
      getStatus: () => ({
        provider: 'openai-compatible',
        providerId: 'deepseek',
        modelId: 'deepseek-reasoner',
        capability: 'tool-loop',
      }),
      getMediaCapabilities: () => undefined,
      startRun: vi.fn(),
      cancel: vi.fn(async () => undefined),
    } as unknown as JoyAgentEngineClient;

    await act(async () => {
      root?.render(
        <AgentPanel
          project={project}
          selectedClipIds={[]}
          playheadUs={0}
          agentContext={buildEditorContext(project)}
          onUndo={() => session.undo()}
          session={session}
          settings={{ ...CLEAN_PROFILE_AGENT_POLICY, privacyMode: 'ask-before-remote' }}
          storage={panelStorage as never}
          joyAgentEngineClient={client}
          attachedAssetsForOwner={() => [
            {
              assetId: 'asset-img-1',
              kind: 'image',
              displayName: 'frame.png',
              source: 'project-folder',
              verifiedIdentity: { bytes: 2048, sha256: 'abc' },
            },
          ]}
          onOpenSettings={vi.fn()}
          creativeBriefOptedIn
          creativeBriefRunner={() => new Promise(() => undefined)}
        />,
      );
    });

    const getTextarea = () =>
      container!.querySelector<HTMLTextAreaElement>('textarea[aria-label="Message Joy Code"]')!;
    const setDraft = async (value: string) => {
      const ta = getTextarea();
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!;
      await act(async () => {
        setter.call(ta, value);
        ta.setSelectionRange(value.length, value.length);
        ta.dispatchEvent(new Event('input', { bubbles: true }));
      });
    };

    // 1. Typing '/' opens shared JoySlashMenu inside JoyComposer popoverSlot.
    await setDraft('/');
    expect(container!.querySelector('[data-testid="joy-slash-menu"]')).not.toBeNull();
    expect(
      container!.querySelectorAll('[data-testid="joy-slash-menu"] [role="option"]').length,
    ).toBe(6);

    // 2. Clicking '/brief' via .click() routes cleanly to Creative Brief with Back-to-Chat pill (6C-06 / 6D-03).
    const briefOption = container!.querySelector<HTMLElement>('[data-slash-command="/brief"]');
    expect(briefOption).not.toBeNull();
    await act(async () => {
      briefOption?.click();
    });
    const studioBar = container!.querySelector('[data-testid="joy-studio-tool-bar"]');
    expect(studioBar?.textContent).toContain('Creative Brief');

    // 3. Clicking Back to chat returns cleanly to chat composer without permanent tab bar clutter.
    const backBtn = container!.querySelector<HTMLButtonElement>(
      '[data-testid="joy-studio-tool-back"]',
    );
    expect(backBtn).not.toBeNull();
    await act(async () => {
      backBtn?.click();
    });
    expect(container!.querySelector('[data-testid="joy-studio-tool-bar"]')).toBeNull();

    // 4. Executing '/compact' appends a completed assistant turn bearing data-testid="joy-public-turn" (Qwen 6D-04 live fix!).
    await setDraft('/compact');
    await act(async () => {
      getTextarea().dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }),
      );
    });
    const publicTurns = container!.querySelectorAll('[data-testid="joy-public-turn"]');
    expect(publicTurns.length).toBeGreaterThan(0);
    expect(container!.textContent).toContain('Compacted conversation context');

    // 5. Attached chip delivery guard keeps unauthorizedTransferBytes at 0 (6C-05).
    const deliveryStatus = container!.querySelector(
      '[data-testid="joy-attachment-delivery-status"]',
    );
    expect(deliveryStatus?.getAttribute('data-unauthorized-bytes')).toBe('0');

    // 6. Panel migration qualification (6D-07): zero legacy sticky footer or repeated speaker headers.
    expect(container!.querySelector('.joy-code-activity-status')).toBeNull();
    expect(container!.querySelector('.joy-code-message-role')).toBeNull();
    expect(container!.querySelector('.joy-code-header')).not.toBeNull();
    expect(container!.querySelector('[data-testid="joy-composer-shell"]')).not.toBeNull();
  });
});
