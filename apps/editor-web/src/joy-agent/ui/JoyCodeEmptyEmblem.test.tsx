// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildEditorContext } from '@joy-media/agent-tools';
import { buildReferenceSpikeProject } from '@joy-media/test-fixtures';
import { AgentPanel } from '../../AgentPanel.js';
import { DEFAULT_AGENT_POLICY } from '../../agent-policy-settings.js';
import { INITIAL_EDITOR_PROJECT } from '../../editor-project.js';
import { EditorSession } from '../../editor-session.js';
import type { JoyAgentEngineClient } from '../engine-client.js';
import { getJoyCodeEmblemTierPaths, JoyCodeEmptyEmblem } from './JoyCodeEmptyEmblem.js';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
Element.prototype.scrollIntoView = () => undefined;

function memoryStorage() {
  const values = new Map<string, string>();
  return {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => values.set(key, value),
    removeItem: (key: string) => values.delete(key),
  };
}

describe('JoyCodeEmptyEmblem', () => {
  let root: Root | undefined;
  let container: HTMLDivElement | undefined;

  afterEach(async () => {
    await act(async () => root?.unmount());
    container?.remove();
    root = undefined;
    container = undefined;
  });

  it('computes a deterministic 108-cell 6-tier vector-ASCII iris once and freezes the result', () => {
    const first = getJoyCodeEmblemTierPaths();
    const second = getJoyCodeEmblemTierPaths();
    expect(first).toBe(second);
    expect(Object.isFrozen(first)).toBe(true);
    expect(first.activeCellCount).toBe(108);
    expect(first.tier1Dot.length).toBeGreaterThan(100);
    expect(first.tier2Colon.length).toBeGreaterThan(100);
    expect(first.tier3Equals.length).toBeGreaterThan(100);
    expect(first.tier4Plus.length).toBeGreaterThan(100);
    expect(first.tier5Asterisk.length).toBeGreaterThan(100);
    expect(first.tier6Hash.length).toBeGreaterThan(100);
  });

  it('renders strictly aria-hidden, non-focusable SVG geometry with zero text or tab stops', () => {
    const markup = renderToStaticMarkup(<JoyCodeEmptyEmblem />);
    expect(markup).toContain('data-testid="joy-code-empty-emblem"');
    expect(markup).toContain('aria-hidden="true"');
    expect(markup).toContain('focusable="false"');
    expect(markup).not.toContain('<text');
    expect(markup).not.toContain('tabindex');
  });

  it('obeys CSS token, type-floor, focus-modality, and reduced-motion invariants', () => {
    const cssPath = join(dirname(fileURLToPath(import.meta.url)), 'JoyCodeEmptyEmblem.css');
    const css = readFileSync(cssPath, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
    expect(css).not.toMatch(/font-size\s*:/i);
    expect(css).not.toMatch(/--joy-text-[\w-]+\s*:/);
    expect(css).not.toContain(':focus-visible');
    expect(css).toContain('pointer-events: none');
    expect(css).toContain('var(--joy-motion-hover) var(--joy-ease)');
    expect(css).toContain('@media (prefers-reduced-motion: reduce)');
  });

  it('mounts directly above "What should we edit?" when empty and unmounts completely once a message exists', async () => {
    const project = buildReferenceSpikeProject();
    const session = new EditorSession(memoryStorage(), project, INITIAL_EDITOR_PROJECT);
    const storage = memoryStorage();
    const client = {
      getStatus: () => ({
        provider: 'openai-compatible',
        providerId: 'deepseek',
        modelId: 'deepseek-reasoner',
        capability: 'tool-loop',
      }),
      getMediaCapabilities: () => undefined,
      startRun: vi.fn((request: { runId: string }) => {
        const iterator = (async function* () {
          await Promise.resolve();
          yield {
            protocolVersion: 1,
            runId: request.runId,
            runEpoch: 1,
            seq: 1,
            at: '2026-12-27T00:00:00.000Z',
            phase: 'completed',
            result: { kind: 'answer', text: 'Ready to edit.' },
          } as never;
        })();
        return Object.assign(iterator, { run: { runId: request.runId, epoch: 1 } });
      }),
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
          storage={storage as never}
          joyAgentEngineClient={client}
        />,
      );
    });

    const welcome = container.querySelector('.joy-code-welcome');
    const emblem = welcome?.querySelector('[data-testid="joy-code-empty-emblem"]');
    const heading = welcome?.querySelector('h3.joy-code-welcome-title');
    expect(emblem).not.toBeNull();
    expect(heading?.textContent).toBe('What should we edit?');
    expect(welcome?.firstElementChild).toBe(emblem);

    const textarea = container.querySelector<HTMLTextAreaElement>(
      'textarea[aria-label="Message Joy Code"]',
    );
    expect(textarea).not.toBeNull();
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!;
    await act(async () => {
      setter.call(textarea, 'Tighten the intro cut');
      textarea!.dispatchEvent(new Event('input', { bubbles: true }));
    });
    const sendButton = container.querySelector<HTMLButtonElement>(
      '.joy-code-footer .joy-code-input button.joy-code-send',
    );
    expect(sendButton).not.toBeNull();
    await act(async () => {
      sendButton!.click();
      await Promise.resolve();
    });

    await vi.waitFor(() => {
      expect(container?.querySelector('[data-testid="joy-code-empty-emblem"]')).toBeNull();
      expect(container?.querySelector('.joy-code-welcome')).toBeNull();
    });
  });
});
