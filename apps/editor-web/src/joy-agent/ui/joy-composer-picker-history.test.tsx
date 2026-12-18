// @vitest-environment jsdom
import { act, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  JoyComposerDraftStore,
  composerDraftScopeKey,
  isImeComposingKeyEvent,
  isolateLtrToken,
  shouldBlockTextareaSpaceFromTransport,
} from './composer-draft-store.js';
import { JoyComposer } from './JoyComposer.js';
import { JoyModelQuickPicker, type QuickPickerModelOption } from './JoyModelQuickPicker.js';
import { ProviderLogo, resolveProviderLogoKind } from './ProviderLogo.js';
import { ProjectScopedSessionHistoryStore } from '../session-history-store.js';
import { JoyCodeHistoryPopover } from './JoyCodeHistoryPopover.js';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function createMemoryStorage() {
  const map = new Map<string, string>();
  return {
    getItem: (key: string) => map.get(key) ?? null,
    setItem: (key: string, value: string) => {
      map.set(key, value);
    },
  };
}

describe('Candidate 113: 6C-02 draft/IME/bidi, 6C-03 monochrome logos & quick picker, 6D-02 history & diagnostics', () => {
  let root: Root | undefined;
  let container: HTMLDivElement | undefined;

  afterEach(async () => {
    await act(async () => root?.unmount());
    container?.remove();
    root = undefined;
    container = undefined;
  });

  it('preserves shared draft, caret, IME composition, bidi isolation, and Space-vs-transport boundary across reparent/remount/sessions (6C-02)', async () => {
    // LTR isolate for filenames & units in mixed Persian/English prose.
    expect(isolateLtrToken('clip-intro.mp4')).toBe('\u2066clip-intro.mp4\u2069');
    expect(isolateLtrToken('1920×1080')).toBe('\u20661920×1080\u2069');
    expect(isImeComposingKeyEvent({ keyCode: 229 }, false)).toBe(true);
    expect(isImeComposingKeyEvent({ nativeEvent: { isComposing: true } }, false)).toBe(true);
    expect(isImeComposingKeyEvent({}, true)).toBe(true);

    const store = new JoyComposerDraftStore();
    const s1 = composerDraftScopeKey('proj-1', 'sess-1');
    const s2 = composerDraftScopeKey('proj-1', 'sess-2');
    store.setText(s1, 'سلام 1920×1080', { start: 4, end: 4 });
    store.setTextDirection(s1, 'rtl');
    store.setText(s2, 'English draft', { start: 7, end: 7 });

    // Strict session isolation: clearing s2 leaves s1 draft & caret intact.
    store.clearDraft(s2);
    expect(store.getDraft(s1)).toMatchObject({
      text: 'سلام 1920×1080',
      selection: { start: 4, end: 4 },
      textDirection: 'rtl',
    });

    const onSubmit = vi.fn();
    const parentSpaceSpy = vi.fn();

    function DockedWrapper({ scope }: { readonly scope: string }) {
      const [val, setVal] = useState(() => store.getDraft(scope).text);
      return (
        <div onKeyDown={(e) => e.key === ' ' && parentSpaceSpy()}>
          <JoyComposer
            value={val}
            onChange={setVal}
            onSubmit={onSubmit}
            textDirection={store.getDraft(scope).textDirection}
            draftStore={store}
            draftScopeKey={scope}
          />
        </div>
      );
    }

    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);

    await act(async () => {
      root?.render(<DockedWrapper scope={s1} />);
    });

    const ta = container.querySelector<HTMLTextAreaElement>('textarea')!;
    expect(ta.dir).toBe('rtl');
    expect(ta.selectionStart).toBe(4);
    expect(shouldBlockTextareaSpaceFromTransport(ta)).toBe(true);

    // Space inside textarea stops propagation -> global transport never fires!
    await act(async () => {
      ta.dispatchEvent(new KeyboardEvent('keydown', { key: ' ', bubbles: true }));
    });
    expect(parentSpaceSpy).not.toHaveBeenCalled();

    // IME composition + Enter must NEVER submit!
    await act(async () => {
      ta.dispatchEvent(new Event('compositionstart', { bubbles: true }));
      ta.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    });
    expect(onSubmit).not.toHaveBeenCalled();

    // Shift+Enter does NOT submit.
    await act(async () => {
      ta.dispatchEvent(new Event('compositionend', { bubbles: true }));
      ta.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Enter', shiftKey: true, bubbles: true }),
      );
    });
    expect(onSubmit).not.toHaveBeenCalled();

    // Remounting composer preserves draft & caret from shared store (dock reparent seam).
    await act(async () => root?.unmount());
    root = createRoot(container);
    await act(async () => {
      root?.render(<DockedWrapper scope={s1} />);
    });
    const remountedTa = container.querySelector<HTMLTextAreaElement>('textarea')!;
    expect(remountedTa.value).toBe('سلام 1920×1080');
    expect(remountedTa.selectionStart).toBe(4);
  });

  it('covers all 10 registry providers plus JOY custom fallback with monochrome currentColor logos and next-run-only quick picker (6C-03)', async () => {
    expect(resolveProviderLogoKind('chatgpt')).toBe('openai');
    expect(resolveProviderLogoKind('openai')).toBe('openai');
    expect(resolveProviderLogoKind('claude')).toBe('claude');
    expect(resolveProviderLogoKind('gemini')).toBe('gemini');
    expect(resolveProviderLogoKind('deepseek')).toBe('deepseek');
    expect(resolveProviderLogoKind('xai')).toBe('xai');
    expect(resolveProviderLogoKind('grok')).toBe('xai');
    expect(resolveProviderLogoKind('kimi')).toBe('kimi');
    expect(resolveProviderLogoKind('kling')).toBe('kling');
    expect(resolveProviderLogoKind('minimax')).toBe('minimax');
    expect(resolveProviderLogoKind('openrouter')).toBe('openrouter');
    expect(resolveProviderLogoKind('runway')).toBe('runway');
    expect(resolveProviderLogoKind('openrouter', 'anthropic/claude-sonnet-4')).toBe('claude');
    expect(resolveProviderLogoKind('openai-compatible')).toBe('joy-custom');
    expect(resolveProviderLogoKind('custom')).toBe('joy-custom');
    expect(resolveProviderLogoKind('unknown-local')).toBe('joy-custom');

    const options: readonly QuickPickerModelOption[] = [
      {
        profileId: 'p-claude',
        profileName: 'Work Claude',
        providerId: 'claude',
        modelId: 'claude-sonnet-4-5',
        supportedEfforts: ['off', 'low', 'medium', 'high'],
      },
      {
        profileId: 'p-local',
        profileName: 'Ollama',
        providerId: 'openai-compatible',
        modelId: 'qwen2.5-coder',
        supportedEfforts: ['off'],
      },
    ];

    const onSelectForNextRun = vi.fn();
    const onManageProviders = vi.fn();

    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);

    await act(async () => {
      root?.render(
        <div>
          <ProviderLogo providerId="deepseek" />
          <ProviderLogo providerId="openai-compatible" />
          <JoyModelQuickPicker
            open
            options={options}
            activeProfileId="p-claude"
            activeModelId="claude-sonnet-4-5"
            activeEffort="medium"
            activeRunInFlight
            onSelectForNextRun={onSelectForNextRun}
            onManageProviders={onManageProviders}
          />
        </div>,
      );
    });

    // Formatted brand logos for Claude & DeepSeek + monochrome currentColor SVG for JOY custom.
    const logos = [...container.querySelectorAll('[data-provider-logo]')];
    expect(logos.length).toBeGreaterThanOrEqual(4);
    const claudeImg = container.querySelector<HTMLImageElement>('img[data-provider-logo="claude"]');
    expect(claudeImg?.getAttribute('src')).toBe('/assets/ai-icons/claude.png');
    const deepseekImg = container.querySelector<HTMLImageElement>(
      'img[data-provider-logo="deepseek"]',
    );
    expect(deepseekImg?.getAttribute('src')).toBe('/assets/ai-icons/deepseek.svg');
    const svgs = [...container.querySelectorAll('svg')];
    expect(svgs.length).toBeGreaterThanOrEqual(2);
    for (const svg of svgs) {
      expect(svg.outerHTML).not.toMatch(/#[0-9a-f]{3,6}/i);
    }

    // Active run banner warns selection applies strictly to next run.
    expect(container.querySelector('[data-testid="next-run-only-banner"]')?.textContent).toContain(
      'next run',
    );
    // Custom/local never renders raw 'openai-compatible' slug.
    expect(container.textContent).toContain('Custom / Local');
    expect(container.textContent).not.toContain('openai-compatible');

    // Supported effort buttons reflect active option only (4 buttons for Claude).
    const effortBtns = container.querySelectorAll(
      '[data-testid="joy-model-picker-efforts"] button',
    );
    expect(effortBtns).toHaveLength(4);
    await act(async () => (effortBtns[3] as HTMLButtonElement).click());
    expect(onSelectForNextRun).toHaveBeenCalledWith({
      profileId: 'p-claude',
      providerId: 'claude',
      modelId: 'claude-sonnet-4-5',
      reasoningEffort: 'high',
      appliesTo: 'next-run',
    });

    // Manage providers route preserved.
    await act(async () =>
      container
        ?.querySelector<HTMLButtonElement>('[data-picker-action="manage-providers"]')
        ?.click(),
    );
    expect(onManageProviders).toHaveBeenCalledTimes(1);
  });

  it('persists project-isolated sessions with search, rename, archive/restore, active-run guard, and sanitized diagnostics (6D-02)', async () => {
    const storage = createMemoryStorage();
    const storeA = new ProjectScopedSessionHistoryStore({
      storage,
      projectId: 'proj-A',
      now: () => '2026-12-17T02:00:00.000Z',
    });
    const storeB = new ProjectScopedSessionHistoryStore({
      storage,
      projectId: 'proj-B',
      now: () => '2026-12-17T02:00:00.000Z',
    });

    storeA.upsertSession({ id: 's-1', title: 'Intro Trim', status: 'completed' });
    storeA.upsertSession({ id: 's-2', title: 'Persian Captions', status: 'draft' });
    storeB.upsertSession({ id: 's-b', title: 'Other Project', status: 'draft' });

    // Strict project isolation.
    expect(storeA.loadAll().map((s) => s.id)).toEqual(['s-2', 's-1']);
    expect(storeB.loadAll().map((s) => s.id)).toEqual(['s-b']);

    // Active run blocks switching and preserves unsaved draft.
    const blocked = storeA.selectSession('s-1', {
      currentSessionId: 's-2',
      hasActiveRun: true,
      currentDraft: 'Unsaved prompt text',
    });
    expect(blocked).toEqual({
      switched: false,
      selectedSessionId: 's-2',
      guardedReason: 'active-run-in-progress',
      preservedPriorDraft: 'Unsaved prompt text',
    });

    // Archive, search exclusion, restore, rename, and sanitized diagnostics survive reload.
    storeA.archiveSession('s-1');
    expect(storeA.searchSessions('Intro')).toHaveLength(0);
    expect(storeA.searchSessions('Intro', { includeArchived: true })).toHaveLength(1);
    storeA.restoreSession('s-1');
    storeA.renameSession('s-1', 'Intro Trim Final');

    const reloadedA = new ProjectScopedSessionHistoryStore({ storage, projectId: 'proj-A' });
    expect(reloadedA.searchSessions('Final')[0]?.title).toBe('Intro Trim Final');
    const diag = reloadedA.buildSanitizedDiagnostics('s-1');
    expect(diag).toMatchObject({
      projectId: 'proj-A',
      sessionId: 's-1',
      containsProviderPrivateState: false,
    });

    // Render JoyCodeHistoryPopover and click Diagnostics.
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    await act(async () => {
      root?.render(
        <JoyCodeHistoryPopover
          open
          sessions={reloadedA.loadAll()}
          activeSessionId="s-2"
          onSelectSession={vi.fn()}
          onRenameSession={vi.fn()}
          onArchiveSession={vi.fn()}
          onRestoreSession={vi.fn()}
          onDeleteSession={vi.fn()}
          onInspectDiagnostics={(id) => reloadedA.buildSanitizedDiagnostics(id)}
        />,
      );
    });
    const diagBtn = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Diagnostics for Intro Trim Final"]',
    );
    await act(async () => diagBtn?.click());
    const diagBox = container.querySelector('[data-testid="joy-history-diagnostics"]');
    expect(diagBox?.getAttribute('data-private-state')).toBe('false');
    expect(diagBox?.textContent).toContain('Public state only');
  });
});
