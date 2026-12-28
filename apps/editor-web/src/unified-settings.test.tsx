// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_AGENT_POLICY, type AgentPolicyPreferences } from './agent-policy-settings.js';
import type { DesktopAgentSlot } from './desktop-client.js';
import {
  LOCAL_RUNTIME_CATALOG,
  LocalRuntimeJobTracker,
  buildRuntimeDeepLink,
  defaultUnavailableRuntimeStates,
  type LocalRuntimeBackendAuthority,
  type LocalRuntimeState,
} from './local-runtime-registry.js';
import {
  RESERVED_PA_ACCOUNT_SLOTS,
  applyQualifiedSafetyPreferencePatch,
  buildQualifiedHarnessSafetyProjection,
  projectSlotModelEffortIdentity,
  slotMatchesComposerIdentity,
} from './settings-preferences-bridge.js';
import {
  SETTINGS_RETIREMENT_RECORDS,
  formatDiagnosticOutcome,
  humanDiagnosticScopeLabel,
  humanProviderDisplayLabel,
  humanRuntimeLabel,
  humanRuntimeStatusLabel,
} from './settings-labels.js';
import {
  UNIFIED_SETTINGS_SECTIONS,
  UnifiedSettingsDraftStore,
  resolveSettingsEntryRoute,
} from './settings-routes.js';
import { UnifiedSettingsDialog } from './UnifiedSettingsDialog.js';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const WORKHORSE_SLOT: DesktopAgentSlot = {
  id: 'workhorse',
  label: 'Workhorse',
  profileId: 'prof-claude',
  profileName: 'Work Claude',
  profileProvider: 'claude',
  model: 'claude-sonnet-4-5',
  instructions: '',
  settings: { reasoningEffort: 'high' },
  ready: true,
};

const QUICK_SLOT: DesktopAgentSlot = {
  id: 'creative',
  label: 'Quick',
  profileId: 'prof-gemini',
  profileName: 'Quick Gemini',
  profileProvider: 'gemini',
  model: 'gemini-2.5-flash',
  instructions: '',
  settings: { reasoningEffort: 'low' },
  ready: true,
};

describe('Slice 7C unified Settings host, local runtimes, preferences bridge, black CSS, and clean labels', () => {
  let root: Root | undefined;
  let container: HTMLDivElement | undefined;

  afterEach(async () => {
    await act(async () => root?.unmount());
    container?.remove();
    root = undefined;
    container = undefined;
  });

  it('routes every legacy and new entry point to the exact unified section while preserving intent and draft/focus boundaries (7C-01)', async () => {
    expect(UNIFIED_SETTINGS_SECTIONS).toEqual([
      'ai-models',
      'agent-safety',
      'media-stock',
      'local-runtimes',
      'diagnostics',
    ]);
    expect(resolveSettingsEntryRoute('library-gear')).toMatchObject({
      section: 'media-stock',
      subSection: 'folders',
    });
    expect(resolveSettingsEntryRoute('stock-setup')).toMatchObject({
      section: 'media-stock',
      subSection: 'stock',
    });
    expect(
      resolveSettingsEntryRoute('runtime-whisper', {
        pendingTaskIntent: 'Generate Persian captions',
      }),
    ).toMatchObject({
      section: 'local-runtimes',
      runtimeId: 'whisper',
      pendingTaskIntent: 'Generate Persian captions',
    });
    expect(resolveSettingsEntryRoute('agent-permissions')).toMatchObject({
      section: 'agent-safety',
      subSection: 'permissions',
    });
    expect(resolveSettingsEntryRoute('diagnostics')).toMatchObject({
      section: 'diagnostics',
      subSection: 'media-check',
    });

    // Draft store isolates sections, strips secret keys, and preserves saved baseline across cancel/reopen.
    const store = new UnifiedSettingsDraftStore({
      aiModels: { reasoningEffort: 'medium', apiKey: 'sk-secret-must-not-persist' },
      agentSafety: { executionMode: 'preview-and-approve', localOnlyMode: false },
    });
    expect(store.snapshot().saved.aiModels).not.toHaveProperty('apiKey');

    store.updateSectionDraft('agent-safety', { localOnlyMode: true });
    expect(store.snapshot().dirtySections).toEqual(['agent-safety']);
    // Committing agent-safety leaves aiModels untouched.
    store.commitSection('agent-safety');
    expect(store.snapshot().saved.agentSafety.localOnlyMode).toBe(true);
    expect(store.snapshot().saved.aiModels.reasoningEffort).toBe('medium');

    // Editing ai-models then cancelling discards draft without altering saved agentSafety.
    store.updateSectionDraft('ai-models', { reasoningEffort: 'high' });
    expect(store.snapshot().isDirty).toBe(true);
    store.discardDrafts();
    expect(store.snapshot().isDirty).toBe(false);
    expect(store.snapshot().saved.aiModels.reasoningEffort).toBe('medium');
    expect(store.snapshot().saved.agentSafety.localOnlyMode).toBe(true);

    // Mount UnifiedSettingsDialog from a trigger button, edit draft, cancel -> saved unchanged & focus returns.
    const trigger = document.createElement('button');
    trigger.textContent = 'Open Library Settings';
    document.body.append(trigger);
    trigger.focus();

    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);

    const onPolicyCommit = vi.fn();
    const onClose = vi.fn();
    await act(async () => {
      root?.render(
        <UnifiedSettingsDialog
          open
          entry="library-gear"
          returnFocusTo={trigger}
          policy={DEFAULT_AGENT_POLICY}
          onPolicyCommit={onPolicyCommit}
          workhorseSlot={WORKHORSE_SLOT}
          libraryDirectory="D:\\Users\\Demo\\JOY\\Library"
          onClose={onClose}
        />,
      );
    });

    const dialog = container.querySelector<HTMLElement>('[role="dialog"]');
    expect(dialog?.getAttribute('data-active-settings-section')).toBe('media-stock');

    // Switch to Agent Safety, toggle local-only checkbox, then click Cancel -> must NOT commit.
    const safetyTab = container.querySelector<HTMLButtonElement>(
      '[data-settings-tab="agent-safety"]',
    );
    await act(async () => safetyTab?.click());
    const checkbox = container.querySelector<HTMLInputElement>('input[type="checkbox"]');
    expect(checkbox?.checked).toBe(false);
    await act(async () => checkbox?.click());
    expect(checkbox?.checked).toBe(true);

    const cancelBtn = [...container.querySelectorAll('button')].find(
      (b) => b.textContent === 'Cancel',
    );
    await act(async () => cancelBtn?.click());
    await act(async () => {
      await Promise.resolve();
    });
    expect(onPolicyCommit).not.toHaveBeenCalled();
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(document.activeElement).toBe(trigger);
    trigger.remove();
  });

  it('consolidates all 5 local runtimes with real backend authority, recovery, active job cancellation, and task-intent deep links (7C-02)', async () => {
    expect(LOCAL_RUNTIME_CATALOG.map((r) => r.id)).toEqual([
      'whisper',
      'voices',
      'audio-enhance',
      'video-upscale',
      'mask-track',
    ]);
    for (const item of LOCAL_RUNTIME_CATALOG) {
      expect(item.impliesRemoteProviderTrial).toBe(false);
    }

    const tracker = new LocalRuntimeJobTracker();
    tracker.registerJob({
      jobId: 'job-whisper-42',
      runtimeId: 'whisper',
      originPanel: 'captions',
    });

    const fixtureStates: LocalRuntimeState[] = [
      {
        id: 'whisper',
        status: 'running',
        hardwareSupported: true,
        hardwareSummary: 'CPU + GPU available',
        activeJobId: 'job-whisper-42',
        canInstall: false,
        canRecover: false,
        canCancel: true,
      },
      {
        id: 'voices',
        status: 'error',
        hardwareSupported: true,
        hardwareSummary: 'CPU ready',
        reason: 'Local TTS worker exited unexpectedly.',
        canInstall: false,
        canRecover: true,
        canCancel: false,
      },
      {
        id: 'audio-enhance',
        status: 'ready',
        hardwareSupported: true,
        hardwareSummary: 'GPU ready',
        canInstall: false,
        canRecover: false,
        canCancel: false,
      },
      {
        id: 'video-upscale',
        status: 'unavailable',
        hardwareSupported: false,
        hardwareSummary: 'Requires 6 GB VRAM GPU',
        reason: 'No supported local GPU detected for Real-ESRGAN.',
        canInstall: false,
        canRecover: false,
        canCancel: false,
      },
      {
        id: 'mask-track',
        status: 'setup-required',
        hardwareSupported: true,
        hardwareSummary: 'GPU ready',
        reason: 'Install SAM 2 model weights locally.',
        canInstall: true,
        canRecover: false,
        canCancel: false,
      },
    ];

    const cancelJob = vi.fn(async (runtimeId: LocalRuntimeState['id'], jobId: string) => ({
      jobId,
      runtimeId,
      cancelled: true,
      status: 'cancelled' as const,
    }));
    const recoverRuntime = vi.fn(async (runtimeId: LocalRuntimeState['id']) => ({
      ...fixtureStates.find((s) => s.id === runtimeId)!,
      status: 'ready' as const,
      reason: undefined,
      canRecover: false,
    }));
    const authority: LocalRuntimeBackendAuthority = {
      inspectAll: vi.fn(async () => fixtureStates),
      recoverRuntime,
      cancelJob,
    };

    // Deep link retains pending task intent from Create/Enhance/Inspector.
    const deepLink = buildRuntimeDeepLink(fixtureStates[4]!, 'Mask subject in clip-intro');
    expect(deepLink).toMatchObject({
      runtimeId: 'mask-track',
      entryPoint: 'runtime-mask',
      pendingTaskIntent: 'Mask subject in clip-intro',
    });

    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);

    const onJobCancelled = vi.fn();
    await act(async () => {
      root?.render(
        <UnifiedSettingsDialog
          open
          entry="runtime-whisper"
          pendingTaskIntent="Transcribe Persian interview"
          policy={DEFAULT_AGENT_POLICY}
          onPolicyCommit={vi.fn()}
          runtimeAuthority={authority}
          runtimeJobTracker={tracker}
          onRuntimeJobCancelled={onJobCancelled}
          onClose={vi.fn()}
        />,
      );
    });
    await act(async () => {
      await Promise.resolve();
    });

    // Pending task intent banner visible.
    expect(container.querySelector('[data-pending-task-intent]')?.textContent).toContain(
      'Transcribe Persian interview',
    );
    // Unavailable upscale shows the status badge and actionable reason without a redundant disabled button or setup invitation.
    const upscaleRow = container.querySelector('[data-runtime-id="video-upscale"]');
    expect(upscaleRow?.querySelector('button')).toBeNull();
    expect(upscaleRow?.textContent).toContain('Unavailable');
    expect(upscaleRow?.textContent).not.toContain('Set up locally');
    expect(upscaleRow?.textContent).toContain('No supported local GPU detected');

    // Cancelling active whisper job delegates to real backend authority + tracker.
    const whisperCancelBtn = container
      .querySelector('[data-runtime-id="whisper"]')
      ?.querySelector<HTMLButtonElement>('button');
    await act(async () => whisperCancelBtn?.click());
    expect(cancelJob).toHaveBeenCalledWith('whisper', 'job-whisper-42');
    expect(onJobCancelled).toHaveBeenCalledWith(
      expect.objectContaining({ jobId: 'job-whisper-42', cancelled: true }),
    );
    expect(tracker.getJob('job-whisper-42')?.status).toBe('cancelled');

    // Recovering failed voices runtime delegates to backend authority.
    const voicesRecoverBtn = container
      .querySelector('[data-runtime-id="voices"]')
      ?.querySelector<HTMLButtonElement>('button');
    await act(async () => voicesRecoverBtn?.click());
    expect(recoverRuntime).toHaveBeenCalledWith('voices');
    expect(container.querySelector('[data-testid="runtime-status-voices"]')?.textContent).toBe(
      'Ready',
    );
  });

  it('enforces black control interiors, hidden spinners, 960x680 layout, and full-width triplet grids across Settings & AppDialogs CSS (7C-03)', () => {
    const srcDir = path.dirname(fileURLToPath(import.meta.url));
    const unifiedCss = readFileSync(path.join(srcDir, 'UnifiedSettingsDialog.css'), 'utf8');
    const agentCss = readFileSync(path.join(srcDir, 'JoyAgentSettingsDialog.css'), 'utf8');
    const appDialogsCss = readFileSync(path.join(srcDir, 'AppDialogs.css'), 'utf8');

    // Zero bright yellow `accent-color` checkbox fills in Settings or AppDialogs CSS.
    expect(unifiedCss).not.toContain('accent-color:');
    expect(agentCss).not.toContain('accent-color:');
    expect(appDialogsCss).not.toContain('accent-color:');

    // Nominal 960x680 frame + full-width 3-column triplet + solid black token `--joy-bg-input` + spinner suppression.
    expect(unifiedCss).toContain('min(960px, calc(100vw - 32px))');
    expect(unifiedCss).toContain('min(680px, calc(100vh - 32px))');
    expect(unifiedCss).toContain('grid-template-columns: repeat(3, minmax(0, 1fr))');
    expect(unifiedCss).toContain('background: var(--joy-bg-input)');
    // 0af4b1cb Black-Box Law: container/chrome surfaces use neutral obsidian grays, never `--joy-bg-deep` (#000000).
    expect(unifiedCss).not.toContain('background: var(--joy-bg-deep)');
    expect(unifiedCss).toContain(':focus-visible:not([data-joy-pointer-focus])');
    expect(unifiedCss).toContain('-webkit-inner-spin-button');
    expect(agentCss).toContain("input[type='checkbox']:indeterminate");
    expect(agentCss).toContain('-webkit-inner-spin-button');
    expect(agentCss).not.toMatch(/\.joy-settings-model-chips\s*\{[^}]*--joy-bg-input/);
    expect(appDialogsCss).toContain("input[type='checkbox']:checked");
    expect(appDialogsCss).toContain('-webkit-inner-spin-button');
  });

  it('syncs Workhorse model/effort with JoyCode composer, binds qualified harness safety limits, and holds PA-FR/PA-FK slots disabled (7C-04)', () => {
    const projected = projectSlotModelEffortIdentity(WORKHORSE_SLOT);
    expect(projected).toEqual({
      slotId: 'workhorse',
      providerId: 'claude',
      providerLabel: 'Claude (Anthropic)',
      profileName: 'Work Claude',
      modelId: 'claude-sonnet-4-5',
      reasoningEffort: 'high',
      effortLabel: 'High',
    });

    expect(
      slotMatchesComposerIdentity(WORKHORSE_SLOT, {
        provider: 'openai-compatible',
        providerId: 'claude',
        profileName: 'Work Claude',
        modelId: 'claude-sonnet-4-5',
        reasoningEffort: 'high',
        capability: 'tool-loop',
      }),
    ).toBe(true);
    expect(
      slotMatchesComposerIdentity(WORKHORSE_SLOT, {
        provider: 'openai-compatible',
        providerId: 'deepseek',
        modelId: 'claude-sonnet-4-5',
        reasoningEffort: 'high',
        capability: 'tool-loop',
      }),
    ).toBe(false);

    // Harness safety projection clamps overrides to qualified ceilings and preserves unrelated prefs.
    const safety = buildQualifiedHarnessSafetyProjection(DEFAULT_AGENT_POLICY, {
      maxExchanges: 999, // clamped to 64 ceiling
      maxToolCalls: 500, // clamped to 128 ceiling
    });
    expect(safety.budget.maxExchanges).toBe(64);
    expect(safety.budget.maxToolCalls).toBe(128);
    expect(safety.compactionTriggerPercent).toBe(75);
    expect(safety.permissionClasses).toEqual([
      'local-read',
      'local-generation',
      'upload',
      'network',
      'generation',
      'edit',
    ]);

    const patched: AgentPolicyPreferences = applyQualifiedSafetyPreferencePatch(
      DEFAULT_AGENT_POLICY,
      { privacyMode: 'local-only' },
    );
    expect(patched.privacyMode).toBe('local-only');
    expect(patched.executionMode).toBe(DEFAULT_AGENT_POLICY.executionMode);
    expect(patched.maxCostPerRunUsd).toBe(DEFAULT_AGENT_POLICY.maxCostPerRunUsd);

    // PA-FR (Runway) / PA-FK (Kling) slots remain explicitly disabled in HOLD with zero authority grants.
    expect(RESERVED_PA_ACCOUNT_SLOTS).toHaveLength(2);
    expect(RESERVED_PA_ACCOUNT_SLOTS.map((slot) => slot.label)).toEqual([
      'Runway Personal Account (PA-FR HOLD)',
      'Kling Personal Account (PA-FK HOLD)',
    ]);
    for (const slot of RESERVED_PA_ACCOUNT_SLOTS) {
      expect(slot.status).toBe('hold-unavailable');
      expect(slot.disabled).toBe(true);
      expect(slot.grantsAccountAuthority).toBe(false);
      expect(slot.grantsUploadAuthority).toBe(false);
      expect(slot.grantsSpendingAuthority).toBe(false);
    }

    // Quick slot also matches composer identity accurately.
    expect(
      slotMatchesComposerIdentity(QUICK_SLOT, {
        provider: 'openai-compatible',
        providerId: 'gemini',
        profileName: 'Quick Gemini',
        modelId: 'gemini-2.5-flash',
        reasoningEffort: 'low',
        capability: 'tool-loop',
      }),
    ).toBe(true);
  });

  it('provides clean human-readable labels, explicit diagnostic scopes, and verified retirement dispositions for every relocated entry (7C-05)', () => {
    expect(humanProviderDisplayLabel('openai-compatible')).toBe('Custom / Local');
    expect(humanProviderDisplayLabel('custom')).toBe('Custom / Local');
    expect(humanProviderDisplayLabel('claude')).toBe('Claude (Anthropic)');
    expect(humanRuntimeLabel('whisper')).toBe('Speech & Captions (Whisper)');
    expect(humanRuntimeStatusLabel('setup-required')).toBe('Setup needed');
    expect(humanDiagnosticScopeLabel('local-only')).toContain('no network');
    expect(
      formatDiagnosticOutcome({
        id: 'hw',
        label: 'Hardware encoder',
        scope: 'local-hardware',
        status: 'ready',
        detail: 'H.264 NVENC available',
      }),
    ).toBe('Hardware encoder: Ready — H.264 NVENC available');

    // Unavailable defaults never invite fake downloads.
    const unavailable = defaultUnavailableRuntimeStates();
    for (const item of unavailable) {
      expect(item.status).toBe('unavailable');
      expect(item.canInstall).toBe(false);
      expect(item.reason).toBeTruthy();
    }

    // Every retired/relocated settings entry resolves cleanly to its declared unified section.
    expect(SETTINGS_RETIREMENT_RECORDS.length).toBeGreaterThanOrEqual(8);
    for (const rec of SETTINGS_RETIREMENT_RECORDS) {
      expect(rec.accessibleLabel.trim().length).toBeGreaterThan(0);
      const resolved = resolveSettingsEntryRoute(rec.receivingEntry);
      expect(resolved.section).toBe(rec.receivingSection);
    }
  });

  it('places Local Bridges (Strata & WanGP) above on-device runtimes and links directly to Runway & Kling accounts', async () => {
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    await act(async () => {
      root?.render(
        <UnifiedSettingsDialog
          open
          entry="local-runtimes"
          policy={DEFAULT_AGENT_POLICY}
          onPolicyCommit={() => undefined}
          onClose={() => undefined}
        />,
      );
    });
    const bridgesEl = container.querySelector('[data-testid="local-bridges-section"]');
    const runtimesEl = container.querySelector('[aria-label="Local AI runtimes"]');
    expect(bridgesEl).not.toBeNull();
    expect(runtimesEl).not.toBeNull();
    // Node.DOCUMENT_POSITION_FOLLOWING === 4: runtimesEl follows bridgesEl in DOM order.
    expect(bridgesEl!.compareDocumentPosition(runtimesEl!) & 4).toBe(4);

    const jumpBtn = container.querySelector<HTMLButtonElement>(
      '[data-testid="local-runtimes-jump-runway-kling"]',
    );
    expect(jumpBtn).not.toBeNull();
    await act(async () => jumpBtn!.click());
    expect(
      container
        .querySelector('[data-active-settings-section]')
        ?.getAttribute('data-active-settings-section'),
    ).toBe('ai-models');
  });
});
