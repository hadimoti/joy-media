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

    // BUG-P13-JC-21: Thinking effort drawer stays closed on initial open until a model row is hovered or focused.
    expect(container.querySelector('[data-testid="joy-model-picker-efforts"]')).toBeNull();
    const claudeRow = container.querySelector<HTMLButtonElement>(
      '.joy-model-picker-item[data-picker-provider-id="claude"]',
    )!;
    await act(async () => claudeRow.focus());

    // Supported effort buttons reflect focused/hovered option only (4 buttons for Claude).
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

  it('renders floating Model header with Refresh, all Qwen models with inline effort, hover Thinking effort flyout with checkmark, and Manage providers footer', async () => {
    const qwenOptions: readonly QuickPickerModelOption[] = [
      {
        profileId: 'acp:qwen',
        profileName: 'Qwen Code (ACP)',
        providerId: 'qwen',
        providerLabel: 'Qwen Code',
        modelId: 'qwen4-max',
        displayLabel: 'Qwen4-Max',
        currentEffort: 'high',
        supportedEfforts: ['off', 'low', 'medium', 'high'],
      },
      {
        profileId: 'acp:qwen',
        profileName: 'Qwen Code (ACP)',
        providerId: 'qwen',
        providerLabel: 'Qwen Code',
        modelId: 'qwen3.8-max',
        displayLabel: 'Qwen3.8-Max',
        currentEffort: 'medium',
        supportedEfforts: ['off', 'low', 'medium', 'high'],
      },
      {
        profileId: 'acp:qwen',
        profileName: 'Qwen Code (ACP)',
        providerId: 'qwen',
        providerLabel: 'Qwen Code',
        modelId: 'qwen3.8-flash',
        displayLabel: 'Qwen3.8-Flash',
        currentEffort: 'low',
        supportedEfforts: ['off', 'low', 'medium', 'high'],
      },
    ];

    const onSelectForNextRun = vi.fn();
    const onManageProviders = vi.fn();
    const onRefreshModels = vi.fn();

    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);

    await act(async () => {
      root?.render(
        <JoyModelQuickPicker
          open
          options={qwenOptions}
          activeProfileId="acp:qwen"
          activeModelId="qwen4-max"
          activeEffort="high"
          onSelectForNextRun={onSelectForNextRun}
          onManageProviders={onManageProviders}
          onRefreshModels={onRefreshModels}
        />,
      );
    });

    const picker = container.querySelector('[data-testid="joy-model-quick-picker"]')!;
    expect(picker).not.toBeNull();

    // Header shows "Model · Qwen Code" (BUG-DESKTOP-v123-06) and a working Refresh models button.
    const headerTitle = picker.querySelector('.joy-model-picker-header-title');
    expect(headerTitle?.textContent).toBe('Model · Qwen Code');
    const refreshBtn = picker.querySelector<HTMLButtonElement>(
      'button[aria-label="Refresh models"]',
    )!;
    expect(refreshBtn).not.toBeNull();
    await act(async () => refreshBtn.click());
    expect(onRefreshModels).toHaveBeenCalledTimes(1);

    // All 3 Qwen models render with their display label + inline effort summary.
    const modelRows = [...picker.querySelectorAll<HTMLButtonElement>('.joy-model-picker-item')];
    expect(modelRows).toHaveLength(3);
    expect(modelRows[0]?.textContent).toContain('Qwen4-Max');
    expect(modelRows[0]?.textContent).toContain('High');
    expect(modelRows[1]?.textContent).toContain('Qwen3.8-Max');
    expect(modelRows[1]?.textContent).toContain('Medium');
    expect(modelRows[2]?.textContent).toContain('Qwen3.8-Flash');
    expect(modelRows[2]?.textContent).toContain('Low');

    // BUG-P13-JC-21: Side flyout stays closed until hovering/focusing a model row.
    expect(picker.querySelector('[data-testid="joy-model-picker-efforts"]')).toBeNull();
    await act(async () => {
      modelRows[0]!.focus();
    });
    const flyout = picker.querySelector('[data-testid="joy-model-picker-efforts"]')!;
    expect(flyout.textContent).toContain('Thinking effort');
    expect(flyout.querySelector('[data-effort-selected="true"]')?.textContent).toContain('High');

    // Focusing/hovering Qwen3.8-Max moves the Thinking effort flyout target to Qwen3.8-Max (Medium checked).
    await act(async () => {
      modelRows[1]!.focus();
    });
    expect(
      picker.querySelector('[data-testid="joy-model-picker-efforts"] [data-effort-selected="true"]')
        ?.textContent,
    ).toContain('Medium');

    // Picking Low inside the flyout commits qwen3.8-max + low effort in one click.
    const lowEffortBtn = [
      ...picker.querySelectorAll<HTMLButtonElement>(
        '[data-testid="joy-model-picker-efforts"] button',
      ),
    ].find((btn) => btn.textContent?.includes('Low'))!;
    await act(async () => lowEffortBtn.click());
    expect(onSelectForNextRun).toHaveBeenCalledWith({
      profileId: 'acp:qwen',
      providerId: 'qwen',
      modelId: 'qwen3.8-max',
      reasoningEffort: 'low',
      appliesTo: 'next-run',
    });

    // Footer shows Manage providers (never View Usage).
    const manageBtn = picker.querySelector<HTMLButtonElement>(
      '[data-picker-action="manage-providers"]',
    )!;
    expect(manageBtn.textContent).toContain('Manage providers');
    expect(picker.textContent).not.toContain('View Usage');
  });

  it('shows a helpful empty-state message when no models are connected', async () => {
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);

    await act(async () => {
      root?.render(
        <JoyModelQuickPicker
          open
          options={[]}
          activeRunInFlight={false}
          onSelectForNextRun={vi.fn()}
          onManageProviders={vi.fn()}
          onClose={vi.fn()}
        />,
      );
    });

    const empty = container.querySelector('.joy-model-picker-empty');
    expect(empty?.textContent).toContain('No connected models yet');
    expect(empty?.textContent).toContain('Manage providers');
  });

  it('groups effort-suffixed models into one base row and opens effort levels in the hover sub-drawer', async () => {
    const onSelect = vi.fn();
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);

    const options: QuickPickerModelOption[] = [
      {
        profileId: 'agy-1',
        profileName: 'Google Antigravity (ACP)',
        providerId: 'antigravity',
        providerLabel: 'Google Antigravity',
        modelId: 'gemini-4-helium-high',
        displayLabel: 'Gemini Helium (High)',
        supportedEfforts: [],
      },
      {
        profileId: 'agy-1',
        profileName: 'Google Antigravity (ACP)',
        providerId: 'antigravity',
        providerLabel: 'Google Antigravity',
        modelId: 'gemini-4-helium-xhigh',
        displayLabel: 'Gemini Helium (XHigh)',
        supportedEfforts: [],
      },
      {
        profileId: 'agy-1',
        profileName: 'Google Antigravity (ACP)',
        providerId: 'antigravity',
        providerLabel: 'Google Antigravity',
        modelId: 'gemini-4-helium-low',
        displayLabel: 'Gemini Helium (Low)',
        supportedEfforts: [],
      },
      {
        profileId: 'agy-1',
        profileName: 'Google Antigravity (ACP)',
        providerId: 'antigravity',
        providerLabel: 'Google Antigravity',
        modelId: 'gemini-4-carbon-high',
        displayLabel: 'Gemini Carbon (High)',
        supportedEfforts: [],
      },
      {
        profileId: 'agy-1',
        profileName: 'Google Antigravity (ACP)',
        providerId: 'antigravity',
        providerLabel: 'Google Antigravity',
        modelId: 'gemini-4-carbon-low',
        displayLabel: 'Gemini Carbon (Low)',
        supportedEfforts: [],
      },
    ];

    await act(async () => {
      root?.render(
        <JoyModelQuickPicker
          open
          options={options}
          activeProfileId="agy-1"
          activeModelId="gemini-4-helium-high"
          onSelectForNextRun={onSelect}
          onManageProviders={vi.fn()}
          onClose={vi.fn()}
        />,
      );
    });

    // Only 2 grouped base model rows (Gemini Helium & Gemini Carbon), NOT 5 duplicate rows
    const rows = Array.from(
      container.querySelectorAll<HTMLButtonElement>('.joy-model-picker-item'),
    );
    expect(rows).toHaveLength(2);
    expect(rows[0]?.textContent).toContain('Gemini Helium');
    expect(rows[0]?.textContent).toContain('High');
    expect(rows[0]?.querySelector('.joy-model-picker-item-chevron')).not.toBeNull();
    expect(rows[1]?.textContent).toContain('Gemini Carbon');

    // 2nd drawer is hidden until hover/focus
    expect(container.querySelector('[data-testid="joy-model-picker-efforts"]')).toBeNull();

    // Hovering Gemini Helium reveals its exact effort variants (Low, High, XHigh) in order
    await act(async () => {
      rows[0]?.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
    });
    const effortButtons = Array.from(
      container.querySelectorAll<HTMLButtonElement>('.joy-model-picker-effort-btn'),
    );
    expect(effortButtons.map((b) => b.textContent?.trim())).toEqual(['Low', 'High', 'XHigh']);

    // Clicking XHigh selects the exact backing modelId gemini-4-helium-xhigh
    await act(async () => {
      effortButtons[2]?.click();
    });
    expect(onSelect).toHaveBeenCalledWith({
      profileId: 'agy-1',
      providerId: 'antigravity',
      modelId: 'gemini-4-helium-xhigh',
      reasoningEffort: 'high',
      appliesTo: 'next-run',
    });
  });
});
