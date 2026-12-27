// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  JOY_CODE_HEADER_HEIGHT_PX,
  JOY_CODE_HEADER_ROUTE_LEDGER,
  JoyCodeHeader,
} from './JoyCodeHeader.js';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe('6D-01 single-row 34px JoyCodeHeader', () => {
  let root: Root | undefined;
  let container: HTMLDivElement | undefined;

  afterEach(async () => {
    await act(async () => root?.unmount());
    container?.remove();
    root = undefined;
    container = undefined;
  });

  it('enforces single 34px no-wrap row geometry, guarded focus-visible rules, and verified route ledger', () => {
    expect(JOY_CODE_HEADER_HEIGHT_PX).toBe(34);
    expect(JOY_CODE_HEADER_ROUTE_LEDGER.map((r) => r.receivingAction)).toEqual([
      'new-conversation',
      'history',
      'studio-tools',
      'settings',
    ]);

    const css = readFileSync(
      path.join(path.dirname(fileURLToPath(import.meta.url)), 'JoyCodeHeader.css'),
      'utf8',
    );
    expect(css).toContain('height: 34px');
    expect(css).toContain('flex-wrap: nowrap');
    expect(css).toContain('background: var(--joy-bg-input, #000000)');
    const focusMatches = css.match(/:focus-visible[^\n{]*/g) ?? [];
    expect(focusMatches.length).toBeGreaterThanOrEqual(3);
    for (const sel of focusMatches) {
      expect(sel).toContain(':not([data-joy-pointer-focus])');
    }

    const popoverRuleMatch = css.match(/\.joy-code-header-popover\s*\{([^}]*)\}/);
    expect(popoverRuleMatch).not.toBeNull();
    const popoverRule = popoverRuleMatch?.[1] ?? '';
    expect(popoverRule).toContain('border: 1px solid var(--joy-border-strong)');
    expect(popoverRule).toContain('border-radius:');
    expect(popoverRule).toContain('margin:');
    expect(popoverRule).toContain('background: var(--joy-bg-inset)');
    expect(popoverRule).not.toContain('border-bottom:');
  });

  it('operates inline title rename and all 4 SVG actions while New Conversation preserves provider/model and project context', async () => {
    const onRenameTitle = vi.fn();
    const onNewConversation = vi.fn();
    const onToggleHistory = vi.fn();
    const onToggleStudioTools = vi.fn();
    const onOpenSettings = vi.fn();

    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);

    await act(async () => {
      root?.render(
        <JoyCodeHeader
          title="Winter Trip Edit"
          projectId="proj-winter"
          providerId="deepseek"
          modelId="deepseek-reasoner"
          onRenameTitle={onRenameTitle}
          onNewConversation={onNewConversation}
          onToggleHistory={onToggleHistory}
          onToggleStudioTools={onToggleStudioTools}
          onOpenSettings={onOpenSettings}
        />,
      );
    });

    // Click title -> rename -> Enter commits.
    const titleBtn = container.querySelector<HTMLButtonElement>('.joy-code-header-title-btn');
    await act(async () => titleBtn?.click());
    const input = container.querySelector<HTMLInputElement>('.joy-code-header-title-input');
    expect(input).not.toBeNull();
    await act(async () => {
      if (input) {
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
        setter?.call(input, 'Persian Intro Cut');
        input.dispatchEvent(new Event('input', { bubbles: true }));
        input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
      }
    });
    expect(onRenameTitle).toHaveBeenCalledWith('Persian Intro Cut');

    // New conversation preserves chosen provider/model and current project context.
    const newBtn = container.querySelector<HTMLButtonElement>(
      '[data-header-action="new-conversation"]',
    );
    await act(async () => newBtn?.click());
    expect(onNewConversation).toHaveBeenCalledWith({
      projectId: 'proj-winter',
      providerId: 'deepseek',
      modelId: 'deepseek-reasoner',
    });

    // History, Studio Tools, and Settings triggers all operate cleanly.
    await act(async () =>
      container?.querySelector<HTMLButtonElement>('[data-header-action="history"]')?.click(),
    );
    await act(async () =>
      container?.querySelector<HTMLButtonElement>('[data-header-action="studio-tools"]')?.click(),
    );
    await act(async () =>
      container?.querySelector<HTMLButtonElement>('[data-header-action="settings"]')?.click(),
    );
    expect(onToggleHistory).toHaveBeenCalledTimes(1);
    expect(onToggleStudioTools).toHaveBeenCalledTimes(1);
    expect(onOpenSettings).toHaveBeenCalledTimes(1);
  });

  it('keeps the top header free of Telegram badges/icons when idle and only shows the compact desktop Stop button during an active remote turn', async () => {
    const onStopRemoteTurn = vi.fn();
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);

    // 1. Linked idle state: header stays completely clean (no Telegram badge, no telegram.svg, no Stop button).
    await act(async () => {
      root?.render(
        <JoyCodeHeader
          title="Rough cut"
          projectId="proj-1"
          onNewConversation={vi.fn()}
          onToggleHistory={vi.fn()}
          onToggleStudioTools={vi.fn()}
          telegramState={{
            linked: true,
            alias: 'Rough cut',
            running: false,
            onStopRemoteTurn,
          }}
        />,
      );
    });

    expect(container.querySelector('[data-testid="joy-code-telegram-indicator"]')).toBeNull();
    expect(container.querySelector('img[src*="telegram.svg"]')).toBeNull();
    expect(container.querySelector('[data-testid="joy-code-telegram-stop"]')).toBeNull();
    expect(container.querySelector('.joy-code-header-title-btn')?.textContent).toBe('Rough cut');

    // 2. Running remote turn state: shows compact desktop Stop control without adding a badge or icon to the header.
    await act(async () => {
      root?.render(
        <JoyCodeHeader
          title="Rough cut"
          projectId="proj-1"
          onNewConversation={vi.fn()}
          onToggleHistory={vi.fn()}
          onToggleStudioTools={vi.fn()}
          telegramState={{
            linked: true,
            alias: 'Rough cut',
            running: true,
            onStopRemoteTurn,
          }}
        />,
      );
    });

    expect(container.querySelector('[data-testid="joy-code-telegram-indicator"]')).toBeNull();
    expect(container.querySelector('img[src*="telegram.svg"]')).toBeNull();
    const stopBtn = container.querySelector<HTMLButtonElement>(
      '[data-header-action="stop-telegram-turn"]',
    );
    expect(stopBtn).not.toBeNull();
    expect(stopBtn?.getAttribute('data-testid')).toBe('joy-code-telegram-stop');
    await act(async () => {
      stopBtn?.click();
    });
    expect(onStopRemoteTurn).toHaveBeenCalledTimes(1);
  });
});
