// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_AGENT_POLICY } from './agent-policy-settings.js';
import {
  UNIFIED_SETTINGS_SECTIONS,
  UnifiedSettingsDraftStore,
  resolveSettingsEntryRoute,
} from './settings-routes.js';
import { UnifiedSettingsDialog } from './UnifiedSettingsDialog.js';

const CSS_PATH = resolve(import.meta.dirname, 'UnifiedSettingsDialog.css');

afterEach(() => {
  document.body.innerHTML = '';
});

describe('Unified Settings Host & Minimal Modal Layout (7C-01 & 7C-03)', () => {
  it('enforces 960x680 viewport-fit geometry, dedicated scroll region, black input/listbox/checkbox interiors, and obsidian chrome', () => {
    const css = readFileSync(CSS_PATH, 'utf8');
    expect(css).toContain('width: min(960px, calc(100vw - 32px));');
    expect(css).toContain('height: min(680px, calc(100vh - 32px));');
    expect(css).toMatch(/\.unified-settings-content\s*\{[^}]*overflow-y:\s*auto;/u);
    expect(css).toContain('grid-template-columns: repeat(3, minmax(0, 1fr));');

    // Black-Box Law (7C-03 AC1 + 0af4b1cb): black interiors for inputs, selects, options, listboxes, disabled & mixed checkboxes.
    expect(css).toContain('.unified-settings-dialog .joy-accessible-select-trigger');
    expect(css).toContain('.unified-settings-dialog .joy-accessible-select-listbox');
    expect(css).toContain(".unified-settings-dialog input[type='checkbox']:indeterminate");
    expect(css).toContain(".unified-settings-dialog input[type='checkbox']:disabled");

    // Guarded focus-visible selector (7A-09).
    expect(css).toContain(':focus-visible:not([data-joy-pointer-focus])');
  });

  it('routes legacy File/Ctrl+,/Library/panel entries to exact sections, supports keyboard tablist traversal, EN/FA bidi, and focus restoration without secret leakage', async () => {
    expect(resolveSettingsEntryRoute('file-settings').section).toBe('ai-models');
    expect(resolveSettingsEntryRoute('keyboard-shortcut').section).toBe('ai-models');
    expect(resolveSettingsEntryRoute('library-gear').section).toBe('media-stock');
    expect(resolveSettingsEntryRoute('runtime-whisper').section).toBe('local-runtimes');
    expect(resolveSettingsEntryRoute('media-support-check').section).toBe('diagnostics');

    // Draft store strictly strips secret keys so private material stays in OS vault authority.
    const store = new UnifiedSettingsDraftStore({
      aiModels: {
        reasoningEffort: 'medium',
        apiKey: 'sk-must-strip',
        refreshToken: 'rt-must-strip',
      },
    });
    expect(store.snapshot().saved.aiModels).toEqual({ reasoningEffort: 'medium' });

    const launcher = document.createElement('button');
    launcher.textContent = 'Open Settings';
    document.body.append(launcher);
    launcher.focus();

    const container = document.createElement('div');
    document.body.append(container);
    const root = createRoot(container);
    const onClose = vi.fn();
    const onPolicyCommit = vi.fn();

    await act(async () => {
      root.render(
        <UnifiedSettingsDialog
          open
          entry="library-gear"
          pendingTaskIntent="تنظیم پوشه کتابخانه رسانه"
          returnFocusTo={launcher}
          policy={DEFAULT_AGENT_POLICY}
          onPolicyCommit={onPolicyCommit}
          libraryDirectory="D:\\رسانه\\JOY Library"
          onClose={onClose}
        />,
      );
    });

    const dialog = container.querySelector<HTMLElement>('[role="dialog"]')!;
    expect(dialog.getAttribute('dir')).toBe('auto');
    expect(dialog.dataset.activeSettingsSection).toBe('media-stock');
    expect(dialog.querySelector('h3')?.textContent).toContain('Media & Stock APIs');

    // All 5 canonical sections exist and traverse cleanly via keyboard arrows & Home/End.
    const tablist = container.querySelector<HTMLElement>('[role="tablist"]')!;
    const tabs = [...tablist.querySelectorAll<HTMLButtonElement>('[role="tab"]')];
    expect(tabs).toHaveLength(UNIFIED_SETTINGS_SECTIONS.length);

    await act(async () => {
      tablist.dispatchEvent(new KeyboardEvent('keydown', { key: 'End', bubbles: true }));
    });
    expect(dialog.dataset.activeSettingsSection).toBe('diagnostics');
    expect(dialog.querySelector('h3')?.textContent).toContain('Diagnostics & Media Check');

    await act(async () => {
      tablist.dispatchEvent(new KeyboardEvent('keydown', { key: 'Home', bubbles: true }));
    });
    expect(dialog.dataset.activeSettingsSection).toBe('ai-models');
    expect(dialog.querySelector('h3')?.textContent).toContain('AI Models & Providers');

    // Cancel restores focus cleanly to launcher without committing unrelated preferences.
    const cancelBtn = [...container.querySelectorAll('button')].find(
      (b) => b.textContent?.trim() === 'Cancel',
    )!;
    await act(async () => {
      cancelBtn.click();
      await Promise.resolve();
    });

    expect(onClose).toHaveBeenCalledOnce();
    expect(onPolicyCommit).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(launcher);

    await act(async () => root.unmount());
  });
});
