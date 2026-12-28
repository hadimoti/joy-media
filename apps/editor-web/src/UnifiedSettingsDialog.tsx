import { useEffect, useMemo, useRef, useState } from 'react';
import type { AgentReasoningEffort } from '@joy-media/provider-sdk';
import { useModalKeys } from './AppDialogs.js';
import { AccessibleSelect, type AccessibleSelectOption } from './components/AccessibleSelect.js';
import { CloseIcon } from './icons.js';
import type { AgentPolicyPreferences } from './agent-policy-settings.js';
import {
  connectDesktopPersonalProvider,
  disconnectDesktopPersonalProvider,
  isDesktopHost,
  listDesktopPersonalProviders,
  reconnectDesktopPersonalProvider,
  refreshDesktopPersonalProvider,
  switchDesktopPersonalProviderAccount,
  type DesktopAgentSlot,
  type DesktopPersonalProviderEntry,
  type DesktopStockProviderStatus,
} from './desktop-client.js';
import { LocalRuntimesSection } from './LocalRuntimesSection.js';
import { LocalBridgesSection } from './LocalBridgesSection.js';
import {
  PersonalProviderAccountPanel,
  type PersonalProviderAccountEntry,
} from './PersonalProviderAccountPanel.js';
import { PersonalGenerationStudio } from './PersonalGenerationStudio.js';
import { ProviderLogo } from './joy-agent/ui/ProviderLogo.js';
import type {
  LocalRuntimeBackendAuthority,
  LocalRuntimeCancelOutcome,
  LocalRuntimeJobTracker,
} from './local-runtime-registry.js';
import {
  AGENT_REASONING_EFFORTS,
  RESERVED_PA_ACCOUNT_SLOTS,
  applyQualifiedSafetyPreferencePatch,
  buildQualifiedHarnessSafetyProjection,
  projectSlotModelEffortIdentity,
} from './settings-preferences-bridge.js';
import {
  formatDiagnosticOutcome,
  humanDiagnosticScopeLabel,
  humanEffortLabel,
  humanProviderDisplayLabel,
  type DiagnosticCheckSummary,
} from './settings-labels.js';
import {
  UNIFIED_SETTINGS_SECTIONS,
  UnifiedSettingsDraftStore,
  resolveSettingsEntryRoute,
  unifiedSettingsSectionLabel,
  type SettingsEntryPoint,
  type UnifiedSettingsSectionId,
} from './settings-routes.js';
import './UnifiedSettingsDialog.css';

export interface UnifiedSettingsDialogProps {
  readonly open: boolean;
  readonly entry?: SettingsEntryPoint | undefined;
  readonly pendingTaskIntent?: string | undefined;
  readonly returnFocusTo?: HTMLElement | null | undefined;
  readonly policy: AgentPolicyPreferences;
  readonly onPolicyCommit: (next: AgentPolicyPreferences) => void;
  readonly workhorseSlot?: DesktopAgentSlot | undefined;
  readonly onWorkhorseEffortCommit?: (effort: AgentReasoningEffort) => void;
  readonly quickSlot?: DesktopAgentSlot | undefined;
  readonly onQuickEffortCommit?: (effort: AgentReasoningEffort) => void;
  readonly libraryDirectory?: string | undefined;
  readonly stockProviders?: readonly DesktopStockProviderStatus[] | undefined;
  readonly runtimeAuthority?: LocalRuntimeBackendAuthority | undefined;
  readonly runtimeJobTracker?: LocalRuntimeJobTracker | undefined;
  readonly onRuntimeJobCancelled?: (outcome: LocalRuntimeCancelOutcome) => void;
  readonly diagnostics?: readonly DiagnosticCheckSummary[] | undefined;
  readonly onRunDiagnostic?: (diagnosticId: string) => void;
  readonly onOpenProviderVault?: () => void;
  readonly onOpenLibraryStorage?: (focusSection?: 'folders' | 'stock') => void;
  readonly projectId?: string | undefined;
  readonly onRevealLibraryAsset?: ((libraryAssetId: string) => void) | undefined;
  readonly onPlaceOnTimeline?: ((libraryAssetId: string) => void) | undefined;
  readonly onSlotsChanged?: (() => void) | undefined;
  readonly onClose: () => void;
}

const EXECUTION_MODE_OPTIONS: readonly AccessibleSelectOption[] = Object.freeze([
  { value: 'suggest-only', label: 'Suggest only' },
  { value: 'preview-and-approve', label: 'Preview & approve (default)' },
  { value: 'auto-apply-low-risk', label: 'Apply safe changes' },
  { value: 'full-auto-limited', label: 'Work on its own' },
]);

const EFFORT_OPTIONS: readonly AccessibleSelectOption[] = Object.freeze(
  AGENT_REASONING_EFFORTS.map((effort) => ({
    value: effort,
    label: humanEffortLabel(effort),
  })),
);

const DEFAULT_DIAGNOSTICS: readonly DiagnosticCheckSummary[] = Object.freeze([
  {
    id: 'local-hardware',
    label: 'Hardware encoder check',
    scope: 'local-hardware',
    status: 'untested',
    detail: 'Run check to verify local MP4/PNG output.',
  },
  {
    id: 'provider-probe',
    label: 'Saved provider connection',
    scope: 'saved-provider-probe',
    status: 'untested',
    detail: 'Tests your active saved model without sending project media.',
  },
]);

export function UnifiedSettingsDialog({
  open,
  entry = 'header-settings',
  pendingTaskIntent,
  returnFocusTo,
  policy,
  onPolicyCommit,
  workhorseSlot,
  onWorkhorseEffortCommit,
  quickSlot,
  onQuickEffortCommit,
  libraryDirectory,
  stockProviders = [],
  runtimeAuthority,
  runtimeJobTracker,
  onRuntimeJobCancelled,
  diagnostics = DEFAULT_DIAGNOSTICS,
  onRunDiagnostic,
  onOpenProviderVault,
  onOpenLibraryStorage,
  projectId,
  onRevealLibraryAsset,
  onPlaceOnTimeline,
  onSlotsChanged,
  onClose,
}: UnifiedSettingsDialogProps) {
  const resolvedRoute = useMemo(
    () => resolveSettingsEntryRoute(entry, { pendingTaskIntent }),
    [entry, pendingTaskIntent],
  );
  const [activeSection, setActiveSection] = useState<UnifiedSettingsSectionId>(
    resolvedRoute.section,
  );
  const dialogRef = useRef<HTMLElement>(null);
  const closeRef = useRef<HTMLButtonElement>(null);

  const initialWorkhorse = useMemo(
    () => (workhorseSlot !== undefined ? projectSlotModelEffortIdentity(workhorseSlot) : undefined),
    [workhorseSlot],
  );
  const initialQuick = useMemo(
    () => (quickSlot !== undefined ? projectSlotModelEffortIdentity(quickSlot) : undefined),
    [quickSlot],
  );

  const [draftPolicy, setDraftPolicy] = useState<AgentPolicyPreferences>(policy);
  const [draftEffort, setDraftEffort] = useState<AgentReasoningEffort>(
    initialWorkhorse?.reasoningEffort ?? 'medium',
  );
  const [draftQuickEffort, setDraftQuickEffort] = useState<AgentReasoningEffort>(
    initialQuick?.reasoningEffort ?? 'low',
  );

  const draftStoreRef = useRef<UnifiedSettingsDraftStore | null>(null);
  if (draftStoreRef.current === null) {
    draftStoreRef.current = new UnifiedSettingsDraftStore({
      aiModels: {
        reasoningEffort: initialWorkhorse?.reasoningEffort ?? 'medium',
        quickReasoningEffort: initialQuick?.reasoningEffort ?? 'low',
      },
      agentSafety: {
        executionMode: policy.executionMode,
        privacyMode: policy.privacyMode,
        maxCostPerRunUsd: policy.maxCostPerRunUsd,
      },
    });
  }
  const [draftSnap, setDraftSnap] = useState(() => draftStoreRef.current!.snapshot());
  const [livePersonalProviders, setLivePersonalProviders] = useState<
    readonly DesktopPersonalProviderEntry[] | null
  >(null);
  const [paBusyProviderId, setPaBusyProviderId] = useState<string | null>(null);
  const [paErrorByProvider, setPaErrorByProvider] = useState<Record<string, string | undefined>>(
    {},
  );

  useEffect(() => {
    if (!open || !isDesktopHost()) return;
    let cancelled = false;
    void listDesktopPersonalProviders()
      .then((entries) => {
        if (!cancelled && entries.length > 0) {
          setLivePersonalProviders(entries);
        }
      })
      .catch(() => {
        /* keep fallback entries when bridge channel unavailable */
      });
    return () => {
      cancelled = true;
    };
  }, [open]);

  const updateProviderEntry = (next: DesktopPersonalProviderEntry): void => {
    setLivePersonalProviders((prev) => {
      if (!prev) return [next];
      const exists = prev.some((p) => p.providerId === next.providerId);
      return exists
        ? prev.map((p) => (p.providerId === next.providerId ? next : p))
        : [...prev, next];
    });
  };

  const runPaAction = async (
    providerId: string,
    action: (id: 'runway' | 'kling') => Promise<DesktopPersonalProviderEntry>,
  ): Promise<void> => {
    if (providerId !== 'runway' && providerId !== 'kling') return;
    setPaBusyProviderId(providerId);
    setPaErrorByProvider((prev) => ({ ...prev, [providerId]: undefined }));
    try {
      const updated = await action(providerId);
      updateProviderEntry(updated);
    } catch (error) {
      setPaErrorByProvider((prev) => ({
        ...prev,
        [providerId]: error instanceof Error ? error.message : 'Action failed.',
      }));
    } finally {
      setPaBusyProviderId((prev) => (prev === providerId ? null : prev));
    }
  };

  const resolvedPersonalProviders: readonly PersonalProviderAccountEntry[] =
    livePersonalProviders !== null
      ? livePersonalProviders
      : RESERVED_PA_ACCOUNT_SLOTS.map((slot) => ({
          providerId: slot.id,
          displayName: slot.label,
          status: 'hold-disabled' as const,
          accounts: [],
          oauthDisclosure: 'OAuth disabled while provider eligibility is on HOLD.',
          creditDisclosure: 'No personal credit spending authorized.',
          reason: slot.reason,
        }));

  const wasOpenRef = useRef(false);
  const lastEntryRef = useRef(entry);

  useEffect(() => {
    if (!open) {
      wasOpenRef.current = false;
      return;
    }
    const opening = !wasOpenRef.current;
    const entryChanged = lastEntryRef.current !== entry;
    wasOpenRef.current = true;
    lastEntryRef.current = entry;
    if (!opening && !entryChanged) return;
    setActiveSection(resolvedRoute.section);
    setDraftPolicy(policy);
    const nextEffort = initialWorkhorse?.reasoningEffort ?? 'medium';
    const nextQuickEffort = initialQuick?.reasoningEffort ?? 'low';
    setDraftEffort(nextEffort);
    setDraftQuickEffort(nextQuickEffort);
    draftStoreRef.current = new UnifiedSettingsDraftStore({
      aiModels: {
        reasoningEffort: nextEffort,
        quickReasoningEffort: nextQuickEffort,
      },
      agentSafety: {
        executionMode: policy.executionMode,
        privacyMode: policy.privacyMode,
        maxCostPerRunUsd: policy.maxCostPerRunUsd,
      },
    });
    const focusEl =
      returnFocusTo !== undefined
        ? returnFocusTo
        : document.activeElement instanceof HTMLElement
          ? document.activeElement
          : null;
    draftStoreRef.current.captureReturnFocus(focusEl);
    setDraftSnap(draftStoreRef.current.snapshot());
  }, [
    open,
    entry,
    resolvedRoute.section,
    policy,
    initialWorkhorse?.reasoningEffort,
    initialQuick?.reasoningEffort,
    returnFocusTo,
  ]);

  const handleCancel = (): void => {
    const store = draftStoreRef.current;
    if (store !== null) {
      setDraftSnap(store.discardDrafts());
    }
    setDraftPolicy(policy);
    setDraftEffort(initialWorkhorse?.reasoningEffort ?? 'medium');
    setDraftQuickEffort(initialQuick?.reasoningEffort ?? 'low');
    onClose();
    queueMicrotask(() => {
      draftStoreRef.current?.restoreReturnFocus();
    });
  };

  const handleSave = (): void => {
    const store = draftStoreRef.current;
    const snap = store?.snapshot();
    if (snap?.dirtySections.includes('agent-safety')) {
      onPolicyCommit(draftPolicy);
    }
    if (snap?.dirtySections.includes('ai-models')) {
      if (
        onWorkhorseEffortCommit !== undefined &&
        draftEffort !== (initialWorkhorse?.reasoningEffort ?? 'medium')
      ) {
        onWorkhorseEffortCommit(draftEffort);
      }
      if (
        onQuickEffortCommit !== undefined &&
        draftQuickEffort !== (initialQuick?.reasoningEffort ?? 'low')
      ) {
        onQuickEffortCommit(draftQuickEffort);
      }
    }
    if (store !== null) {
      setDraftSnap(store.commitAll());
    }
    onClose();
    queueMicrotask(() => {
      draftStoreRef.current?.restoreReturnFocus();
    });
  };

  useModalKeys({
    active: open,
    dialogRef,
    initialFocusRef: closeRef,
    onCancel: handleCancel,
  });

  if (!open) return null;

  const safetyProjection = buildQualifiedHarnessSafetyProjection(draftPolicy);

  return (
    <div className="unified-settings-backdrop" data-testid="unified-settings-backdrop">
      <section
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-label="Settings"
        className="unified-settings-dialog"
        data-active-settings-section={activeSection}
        data-settings-entry={resolvedRoute.entry}
        data-settings-dirty={draftSnap.isDirty ? 'true' : 'false'}
        dir="auto"
      >
        <header className="unified-settings-header">
          <h2>Settings</h2>
          <button
            ref={closeRef}
            type="button"
            className="button-secondary button-sm"
            aria-label="Close settings"
            title="Close settings"
            onClick={handleCancel}
          >
            <CloseIcon />
          </button>
        </header>

        <div className="unified-settings-body">
          <nav
            className="unified-settings-sidebar"
            role="tablist"
            aria-label="Settings sections"
            aria-orientation="vertical"
            onKeyDown={(event) => {
              const currentIndex = UNIFIED_SETTINGS_SECTIONS.indexOf(activeSection);
              let nextIndex = -1;
              if (event.key === 'ArrowDown') {
                nextIndex = (currentIndex + 1) % UNIFIED_SETTINGS_SECTIONS.length;
              } else if (event.key === 'ArrowUp') {
                nextIndex =
                  (currentIndex - 1 + UNIFIED_SETTINGS_SECTIONS.length) %
                  UNIFIED_SETTINGS_SECTIONS.length;
              } else if (event.key === 'Home') {
                nextIndex = 0;
              } else if (event.key === 'End') {
                nextIndex = UNIFIED_SETTINGS_SECTIONS.length - 1;
              }
              if (nextIndex < 0) return;
              event.preventDefault();
              const nextSection = UNIFIED_SETTINGS_SECTIONS[nextIndex]!;
              setActiveSection(nextSection);
              const nextTab = event.currentTarget.querySelector<HTMLButtonElement>(
                `[data-settings-tab="${nextSection}"]`,
              );
              nextTab?.focus();
            }}
          >
            {UNIFIED_SETTINGS_SECTIONS.map((sectionId) => {
              const isActive = activeSection === sectionId;
              const isDirty = draftSnap.dirtySections.includes(sectionId);
              return (
                <button
                  key={sectionId}
                  id={`unified-settings-tab-${sectionId}`}
                  type="button"
                  role="tab"
                  aria-selected={isActive}
                  aria-controls={`unified-settings-panel-${sectionId}`}
                  tabIndex={isActive ? 0 : -1}
                  className={`unified-settings-nav-item${isActive ? ' is-active' : ''}`}
                  data-settings-tab={sectionId}
                  onClick={() => setActiveSection(sectionId)}
                >
                  <span>{unifiedSettingsSectionLabel(sectionId)}</span>
                  {isDirty && (
                    <span className="unified-settings-dirty-dot" aria-label="Unsaved changes" />
                  )}
                </button>
              );
            })}
          </nav>

          <div
            id={`unified-settings-panel-${activeSection}`}
            className="unified-settings-content"
            role="tabpanel"
            aria-labelledby={`unified-settings-tab-${activeSection}`}
            aria-label={unifiedSettingsSectionLabel(activeSection)}
          >
            {activeSection === 'ai-models' && (
              <div className="unified-settings-section" data-settings-section="ai-models">
                <div className="unified-settings-section-head">
                  <h3>AI Models &amp; Providers</h3>
                  <div className="unified-settings-head-actions">
                    <span className="unified-settings-scope-badge">Keys stay in desktop vault</span>
                    {onOpenProviderVault !== undefined && (
                      <button
                        type="button"
                        className="button-secondary button-sm"
                        onClick={onOpenProviderVault}
                      >
                        Manage connections
                      </button>
                    )}
                  </div>
                </div>

                <div className="unified-settings-card">
                  <p className="unified-settings-card-title">Active model</p>
                  <div className="unified-settings-triplet" data-testid="settings-model-triplet">
                    <div className="unified-settings-field">
                      <label htmlFor="unified-settings-provider">Provider</label>
                      <div className="unified-settings-provider-input-wrap">
                        {initialWorkhorse?.providerId !== undefined &&
                          initialWorkhorse.providerId !== null && (
                            <span className="unified-settings-provider-icon" aria-hidden="true">
                              <ProviderLogo
                                providerId={initialWorkhorse.providerId}
                                modelId={initialWorkhorse.modelId}
                                size={16}
                              />
                            </span>
                          )}
                        <input
                          id="unified-settings-provider"
                          type="text"
                          readOnly
                          className={
                            initialWorkhorse?.providerId !== undefined &&
                            initialWorkhorse.providerId !== null
                              ? 'unified-settings-input-with-icon'
                              : undefined
                          }
                          value={
                            initialWorkhorse !== undefined
                              ? initialWorkhorse.providerLabel
                              : humanProviderDisplayLabel(null)
                          }
                        />
                      </div>
                    </div>
                    <div className="unified-settings-field">
                      <label htmlFor="unified-settings-model">Model</label>
                      <input
                        id="unified-settings-model"
                        type="text"
                        readOnly
                        value={initialWorkhorse?.modelId ?? 'Not selected'}
                      />
                    </div>
                    <div className="unified-settings-field">
                      <label htmlFor="unified-settings-effort">Effort</label>
                      <AccessibleSelect
                        id="unified-settings-effort"
                        ariaLabel="Effort"
                        value={draftEffort}
                        options={EFFORT_OPTIONS}
                        onChange={(nextValue) => {
                          const next = nextValue as AgentReasoningEffort;
                          setDraftEffort(next);
                          if (draftStoreRef.current !== null) {
                            setDraftSnap(
                              draftStoreRef.current.updateSectionDraft('ai-models', {
                                reasoningEffort: next,
                              }),
                            );
                          }
                        }}
                      />
                    </div>
                  </div>
                </div>

                {initialQuick !== undefined && (
                  <div className="unified-settings-card">
                    <p className="unified-settings-card-title">Quick model</p>
                    <div className="unified-settings-triplet" data-testid="settings-quick-triplet">
                      <div className="unified-settings-field">
                        <label htmlFor="unified-settings-quick-provider">Provider</label>
                        <div className="unified-settings-provider-input-wrap">
                          {initialQuick.providerId !== null && (
                            <span className="unified-settings-provider-icon" aria-hidden="true">
                              <ProviderLogo
                                providerId={initialQuick.providerId}
                                modelId={initialQuick.modelId}
                                size={16}
                              />
                            </span>
                          )}
                          <input
                            id="unified-settings-quick-provider"
                            type="text"
                            readOnly
                            className={
                              initialQuick.providerId !== null
                                ? 'unified-settings-input-with-icon'
                                : undefined
                            }
                            value={initialQuick.providerLabel}
                          />
                        </div>
                      </div>
                      <div className="unified-settings-field">
                        <label htmlFor="unified-settings-quick-model">Model</label>
                        <input
                          id="unified-settings-quick-model"
                          type="text"
                          readOnly
                          value={initialQuick.modelId ?? 'Not selected'}
                        />
                      </div>
                      <div className="unified-settings-field">
                        <label htmlFor="unified-settings-quick-effort">Effort</label>
                        <AccessibleSelect
                          id="unified-settings-quick-effort"
                          ariaLabel="Quick effort"
                          value={draftQuickEffort}
                          options={EFFORT_OPTIONS}
                          onChange={(nextValue) => {
                            const next = nextValue as AgentReasoningEffort;
                            setDraftQuickEffort(next);
                            if (draftStoreRef.current !== null) {
                              setDraftSnap(
                                draftStoreRef.current.updateSectionDraft('ai-models', {
                                  quickReasoningEffort: next,
                                }),
                              );
                            }
                          }}
                        />
                      </div>
                    </div>
                  </div>
                )}

                <div className="unified-settings-card" data-testid="reserved-pa-slots">
                  <p className="unified-settings-card-title">
                    {livePersonalProviders !== null
                      ? 'Personal AI accounts (Runway & Kling)'
                      : 'Personal AI accounts (reserved)'}
                  </p>
                  <PersonalProviderAccountPanel
                    providers={resolvedPersonalProviders}
                    busyProviderId={paBusyProviderId}
                    errorByProvider={paErrorByProvider}
                    onConnect={(providerId) => {
                      void runPaAction(providerId, (id) => connectDesktopPersonalProvider(id));
                    }}
                    onRefresh={(providerId, accountRefId) => {
                      void runPaAction(providerId, (id) =>
                        refreshDesktopPersonalProvider(id, accountRefId),
                      );
                    }}
                    onReconnect={(providerId, accountRefId) => {
                      void runPaAction(providerId, (id) =>
                        reconnectDesktopPersonalProvider(id, accountRefId),
                      );
                    }}
                    onSwitchAccount={(providerId, accountRefId) => {
                      void runPaAction(providerId, (id) =>
                        switchDesktopPersonalProviderAccount(id, accountRefId),
                      );
                    }}
                    onDisconnect={(providerId, accountRefId) => {
                      void runPaAction(providerId, (id) =>
                        disconnectDesktopPersonalProvider(id, accountRefId),
                      );
                    }}
                  />
                  {livePersonalProviders !== null &&
                    livePersonalProviders.some((p) => p.status === 'connected') && (
                      <PersonalGenerationStudio
                        projectId={projectId ?? 'active-editor-project'}
                        approvedRootId={libraryDirectory}
                        providers={livePersonalProviders}
                        privacyMode={draftPolicy.privacyMode}
                        onRevealLibraryAsset={onRevealLibraryAsset}
                        onPlaceOnTimeline={onPlaceOnTimeline}
                      />
                    )}
                </div>
              </div>
            )}

            {activeSection === 'agent-safety' && (
              <div className="unified-settings-section" data-settings-section="agent-safety">
                <div className="unified-settings-section-head">
                  <h3>Agent Safety &amp; Limits</h3>
                  <span className="unified-settings-scope-badge">
                    Max {safetyProjection.budgetCeilings.maxExchanges} steps · Compact at{' '}
                    {safetyProjection.compactionTriggerPercent}%
                  </span>
                </div>

                <div className="unified-settings-card">
                  <div className="unified-settings-pair">
                    <div className="unified-settings-field">
                      <label htmlFor="unified-settings-mode">Execution mode</label>
                      <AccessibleSelect
                        id="unified-settings-mode"
                        ariaLabel="Execution mode"
                        value={draftPolicy.executionMode}
                        options={EXECUTION_MODE_OPTIONS}
                        onChange={(nextMode) => {
                          const next = applyQualifiedSafetyPreferencePatch(draftPolicy, {
                            executionMode: nextMode as AgentPolicyPreferences['executionMode'],
                          });
                          setDraftPolicy(next);
                          if (draftStoreRef.current !== null) {
                            setDraftSnap(
                              draftStoreRef.current.updateSectionDraft('agent-safety', {
                                executionMode: next.executionMode,
                              }),
                            );
                          }
                        }}
                      />
                    </div>
                    <div className="unified-settings-field">
                      <label htmlFor="unified-settings-cost">Approval threshold (USD)</label>
                      <input
                        id="unified-settings-cost"
                        type="number"
                        min={0}
                        max={100}
                        step={0.1}
                        value={draftPolicy.maxCostPerRunUsd}
                        onChange={(event) => {
                          const parsed = Number(event.target.value);
                          const next = applyQualifiedSafetyPreferencePatch(draftPolicy, {
                            maxCostPerRunUsd: Number.isFinite(parsed) ? parsed : 0,
                          });
                          setDraftPolicy(next);
                          if (draftStoreRef.current !== null) {
                            setDraftSnap(
                              draftStoreRef.current.updateSectionDraft('agent-safety', {
                                maxCostPerRunUsd: next.maxCostPerRunUsd,
                              }),
                            );
                          }
                        }}
                      />
                    </div>
                  </div>

                  <label className="unified-settings-checkbox-row">
                    <input
                      type="checkbox"
                      checked={draftPolicy.privacyMode === 'local-only'}
                      onChange={(event) => {
                        const next = applyQualifiedSafetyPreferencePatch(draftPolicy, {
                          privacyMode: event.target.checked ? 'local-only' : 'ask-before-remote',
                        });
                        setDraftPolicy(next);
                        if (draftStoreRef.current !== null) {
                          setDraftSnap(
                            draftStoreRef.current.updateSectionDraft('agent-safety', {
                              privacyMode: next.privacyMode,
                            }),
                          );
                        }
                      }}
                    />
                    <span>Local-only privacy mode (blocks remote model and media transfers)</span>
                  </label>

                  <div className="unified-runtime-meta">
                    <span>
                      Default budget: {safetyProjection.budget.maxExchanges} exchanges ·{' '}
                      {safetyProjection.budget.maxToolCalls} tools ·{' '}
                      {safetyProjection.budget.maxOutputTokensPerResponse.toLocaleString()} output
                      tokens
                    </span>
                    <span>
                      Permission classes:{' '}
                      {safetyProjection.permissionClasses
                        .map((cls) =>
                          cls
                            .split(/[-_]+/)
                            .filter(Boolean)
                            .map((part) => `${part[0]!.toUpperCase()}${part.slice(1)}`)
                            .join(' '),
                        )
                        .join(', ')}
                    </span>
                  </div>
                </div>
              </div>
            )}

            {activeSection === 'media-stock' && (
              <div
                className="unified-settings-section"
                data-settings-section="media-stock"
                data-settings-subsection={resolvedRoute.subSection ?? 'folders'}
              >
                <div className="unified-settings-section-head">
                  <h3>Media &amp; Stock APIs</h3>
                  <div className="unified-settings-head-actions">
                    <span className="unified-settings-scope-badge">
                      {resolvedRoute.subSection === 'stock' ? 'Stock keys' : 'Library storage'}
                    </span>
                    {onOpenLibraryStorage !== undefined && (
                      <button
                        type="button"
                        className="button-secondary button-sm"
                        onClick={() =>
                          onOpenLibraryStorage(
                            resolvedRoute.subSection === 'stock' ? 'stock' : 'folders',
                          )
                        }
                      >
                        Manage storage &amp; keys
                      </button>
                    )}
                  </div>
                </div>

                <div className="unified-settings-card">
                  <p className="unified-settings-card-title">Primary library folder</p>
                  <div className="unified-settings-field">
                    <label htmlFor="unified-library-dir">Library path</label>
                    <input
                      id="unified-library-dir"
                      type="text"
                      dir="auto"
                      readOnly
                      value={libraryDirectory ?? 'Default local library folder'}
                    />
                  </div>
                </div>

                <div className="unified-settings-card">
                  <p className="unified-settings-card-title">Stock providers</p>
                  {stockProviders.length === 0 ? (
                    <span className="unified-runtime-reason">
                      No stock providers configured yet. Keys remain in the desktop vault.
                    </span>
                  ) : (
                    <div className="unified-runtime-list">
                      {stockProviders.map((provider) => (
                        <div key={provider.id} className="unified-runtime-row">
                          <span className="unified-runtime-name">{provider.label}</span>
                          <span className="unified-runtime-status">
                            {provider.configured ? 'Configured' : 'Not configured'}
                          </span>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              </div>
            )}

            {activeSection === 'local-runtimes' && (
              <div className="unified-settings-section" data-settings-section="local-runtimes">
                <div className="unified-settings-section-head">
                  <h3>Local Models &amp; Runtimes</h3>
                  <div className="unified-settings-head-actions">
                    <span className="unified-settings-scope-badge">On-device &amp; LAN</span>
                    <button
                      type="button"
                      className="button-secondary button-sm"
                      data-testid="local-runtimes-jump-runway-kling"
                      onClick={() => setActiveSection('ai-models')}
                    >
                      Runway &amp; Kling accounts
                    </button>
                  </div>
                </div>
                {resolvedRoute.pendingTaskIntent !== undefined && (
                  <div
                    className="unified-settings-intent-banner"
                    data-pending-task-intent={resolvedRoute.pendingTaskIntent}
                    dir="auto"
                  >
                    Pending task: {resolvedRoute.pendingTaskIntent}
                  </div>
                )}
                <LocalBridgesSection onSlotsChanged={onSlotsChanged} />
                <LocalRuntimesSection
                  embedded
                  authority={runtimeAuthority}
                  jobTracker={runtimeJobTracker}
                  focusedRuntimeId={resolvedRoute.runtimeId}
                  onJobCancelled={onRuntimeJobCancelled}
                />
              </div>
            )}

            {activeSection === 'diagnostics' && (
              <div className="unified-settings-section" data-settings-section="diagnostics">
                <div className="unified-settings-section-head">
                  <h3>Diagnostics &amp; Media Check</h3>
                  <span className="unified-settings-scope-badge">Explicit permission scope</span>
                </div>

                <div className="unified-runtime-list" role="list" aria-label="Diagnostic checks">
                  {diagnostics.map((check) => (
                    <div
                      key={check.id}
                      role="listitem"
                      className="unified-runtime-row"
                      data-diagnostic-id={check.id}
                    >
                      <div className="unified-runtime-info">
                        <span className="unified-runtime-name">
                          {formatDiagnosticOutcome(check)}
                        </span>
                        <span className="unified-runtime-reason">
                          Scope: {humanDiagnosticScopeLabel(check.scope)}
                        </span>
                      </div>
                      <button
                        type="button"
                        className="button-secondary button-sm"
                        disabled={onRunDiagnostic === undefined}
                        onClick={() => onRunDiagnostic?.(check.id)}
                      >
                        Run check
                      </button>
                    </div>
                  ))}
                </div>
              </div>
            )}
          </div>
        </div>

        <footer className="unified-settings-footer">
          <span className="unified-runtime-reason">
            {draftSnap.isDirty
              ? `Unsaved changes in ${draftSnap.dirtySections.map(unifiedSettingsSectionLabel).join(', ')}`
              : 'All settings saved'}
          </span>
          <div className="unified-settings-footer-actions">
            <button
              type="button"
              className="button-secondary"
              data-testid="unified-settings-cancel"
              onClick={handleCancel}
            >
              Cancel
            </button>
            <button
              type="button"
              className="button-primary"
              data-testid="unified-settings-save"
              onClick={handleSave}
            >
              Save &amp; Done
            </button>
          </div>
        </footer>
      </section>
    </div>
  );
}
