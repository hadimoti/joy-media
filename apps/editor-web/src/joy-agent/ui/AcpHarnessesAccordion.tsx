import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { AcpAgentId, AcpWriteApprovalPolicy } from '@joy-media/joy-agent-engine';
import type { AgentReasoningEffort } from '@joy-media/provider-sdk';
import { ChevronDownIcon } from '../../icons.js';
import { ProviderLogo } from './ProviderLogo.js';
import './AcpHarnessesAccordion.css';

const SEARCHABLE_MODEL_THRESHOLD = 12;
const MAX_VISIBLE_MODEL_ROWS = 120;

interface AcpModelPickerProps {
  readonly agentName: string;
  readonly options: ReadonlyArray<{ readonly value: string; readonly name: string }>;
  readonly value: string;
  readonly onChange: (nextValue: string) => void;
}

function AcpModelPicker({ agentName, options, value, onChange }: AcpModelPickerProps) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const rootRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!open) return;
    inputRef.current?.focus();
    const handleOutside = (event: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(event.target as Node)) {
        setOpen(false);
      }
    };
    const handleKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.stopPropagation();
        setOpen(false);
      }
    };
    document.addEventListener('mousedown', handleOutside);
    document.addEventListener('keydown', handleKey, true);
    return () => {
      document.removeEventListener('mousedown', handleOutside);
      document.removeEventListener('keydown', handleKey, true);
    };
  }, [open]);

  const currentOption = options.find((opt) => opt.value === value);
  const trimmedQuery = query.trim().toLowerCase();
  const filtered = useMemo(() => {
    if (!trimmedQuery) return options;
    const tokens = trimmedQuery.split(/\s+/).filter(Boolean);
    return options.filter((opt) => {
      const hay = `${opt.name} ${opt.value}`.toLowerCase();
      return tokens.every((tok) => hay.includes(tok));
    });
  }, [options, trimmedQuery]);

  const visible = filtered.slice(0, MAX_VISIBLE_MODEL_ROWS);
  const remaining = filtered.length - visible.length;

  return (
    <div ref={rootRef} className={`joy-acp-model-picker${open ? ' is-open' : ''}`}>
      <button
        type="button"
        className="joy-acp-model-picker-trigger"
        aria-label={`${agentName} model`}
        aria-expanded={open}
        aria-haspopup="listbox"
        onClick={() => {
          setOpen((prev) => !prev);
          setQuery('');
        }}
      >
        <span className="joy-acp-model-picker-value" title={currentOption?.value ?? value}>
          {currentOption?.name ?? value}
        </span>
        <span className="joy-acp-model-picker-meta">
          <span className="joy-acp-model-count">{options.length} models</span>
          <span className="joy-acp-model-chevron" aria-hidden="true">
            <ChevronDownIcon />
          </span>
        </span>
      </button>

      {open && (
        <div className="joy-acp-model-drawer" role="dialog" aria-label={`${agentName} models`}>
          <div className="joy-acp-model-search-row">
            <input
              ref={inputRef}
              type="search"
              className="joy-acp-model-search-input"
              aria-label={`Search ${agentName} models`}
              placeholder={`Search ${options.length} models…`}
              value={query}
              onChange={(event) => setQuery(event.currentTarget.value)}
            />
          </div>
          <ul className="joy-acp-model-options" role="listbox" aria-label={`${agentName} models`}>
            {visible.length === 0 ? (
              <li className="joy-acp-model-empty">
                No models matching &ldquo;{query.trim()}&rdquo;
              </li>
            ) : (
              visible.map((opt) => {
                const selected = opt.value === value;
                const showSubId = opt.name !== opt.value;
                return (
                  <li key={opt.value} role="option" aria-selected={selected}>
                    <button
                      type="button"
                      className={`joy-acp-model-option-btn${selected ? ' is-selected' : ''}`}
                      onClick={() => {
                        onChange(opt.value);
                        setOpen(false);
                        setQuery('');
                      }}
                    >
                      <span className="joy-acp-model-option-labels">
                        <span className="joy-acp-model-option-name">{opt.name}</span>
                        {showSubId && <span className="joy-acp-model-option-id">{opt.value}</span>}
                      </span>
                      {selected && (
                        <span className="joy-acp-model-option-check" aria-hidden="true">
                          ✓
                        </span>
                      )}
                    </button>
                  </li>
                );
              })
            )}
          </ul>
          {(remaining > 0 || trimmedQuery.length > 0) && (
            <div className="joy-acp-model-footer">
              {remaining > 0
                ? `Showing ${visible.length} of ${filtered.length} models — type to filter`
                : `${filtered.length} matching model${filtered.length === 1 ? '' : 's'}`}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

export interface AcpAgentConfigOption {
  readonly id: string;
  readonly name: string;
  readonly category?: string | undefined;
  readonly currentValue: string;
  readonly options: ReadonlyArray<{ readonly value: string; readonly name: string }>;
}

export interface AcpInstalledAgentRemoteCapability {
  readonly supportsRemotePlanOnly: boolean;
  readonly exactResumeSupported: boolean;
  readonly historyContinuationSupported: boolean;
  readonly reason: string;
}

export interface AcpInstalledAgentInfo {
  readonly id: AcpAgentId;
  readonly name: string;
  readonly summary: string;
  readonly installed: boolean;
  readonly authReady: boolean;
  readonly authLabel?: string | undefined;
  readonly configOptions?: readonly AcpAgentConfigOption[] | undefined;
  readonly remoteCapability?: AcpInstalledAgentRemoteCapability | undefined;
}

export interface AcpSelectionState {
  readonly agentId: AcpAgentId;
  readonly agentName?: string | undefined;
  readonly modelOptionId?: string | undefined;
  readonly modelName?: string | undefined;
  readonly reasoningEffort?: AgentReasoningEffort | undefined;
  readonly modelEfforts?: Readonly<Record<string, AgentReasoningEffort>> | undefined;
  readonly writeApprovalPolicy: AcpWriteApprovalPolicy;
  readonly autoApprove?: boolean | undefined;
}

export const DEFAULT_QWEN_ACP_MODELS: ReadonlyArray<{
  readonly value: string;
  readonly name: string;
}> = [
  { value: 'qwen4-max', name: 'Qwen4-Max' },
  { value: 'qwen3.8-max', name: 'Qwen3.8-Max' },
  { value: 'qwen3.8-flash', name: 'Qwen3.8-Flash' },
];

export interface AcpHarnessesAccordionProps {
  readonly activeAcpAgentId?: AcpAgentId | undefined;
  readonly activeAcpSelection?: AcpSelectionState | null | undefined;
  readonly onSelectAcpAgent?: ((selection: AcpSelectionState) => void) | undefined;
  readonly onUpdateAcpSelection?: ((selection: AcpSelectionState) => void) | undefined;
  readonly onAgentsLoaded?: ((agents: readonly AcpInstalledAgentInfo[]) => void) | undefined;
}

const FEATURED_ORDER: readonly AcpAgentId[] = [
  'grok',
  'qwen',
  'claude',
  'codex',
  'antigravity',
  'minimax',
  'kimi',
  'opencode',
  'zcode',
  'deepseek',
  'kilo',
  'cursor',
  'gemini',
];

/** Sorts ACP harnesses so the active and ready agents appear first (V122-10). */
export function sortAcpAgents(
  agents: readonly AcpInstalledAgentInfo[],
  activeAgentId: AcpAgentId | null | undefined,
  showAll: boolean,
): readonly AcpInstalledAgentInfo[] {
  const order = new Map<string, number>(FEATURED_ORDER.map((id, idx) => [id, idx]));
  const readinessRank = (agent: AcpInstalledAgentInfo): number => {
    if (agent.id === activeAgentId) return -1;
    if (agent.installed && agent.authReady) return 0;
    if (agent.installed) return 1;
    return 2;
  };
  const list = [...agents].sort((a, b) => {
    const rankDiff = readinessRank(a) - readinessRank(b);
    if (rankDiff !== 0) return rankDiff;
    const aFeat = order.get(a.id) ?? 99;
    const bFeat = order.get(b.id) ?? 99;
    if (aFeat !== bFeat) return aFeat - bFeat;
    return a.name.localeCompare(b.name);
  });
  return showAll ? list : list.filter((item) => order.has(item.id) || item.installed);
}

function getDesktopAcpInvoke():
  ((channel: string, payload?: unknown) => Promise<unknown>) | undefined {
  if (typeof window === 'undefined') return undefined;
  const bridge = (
    window as unknown as {
      readonly joyDesktop?: {
        readonly channels?: readonly string[];
        readonly invoke?: (channel: string, payload?: unknown) => Promise<unknown>;
      };
    }
  ).joyDesktop;
  if (
    bridge === undefined ||
    typeof bridge.invoke !== 'function' ||
    (Array.isArray(bridge.channels) && !bridge.channels.includes('desktop.acp.list-agents'))
  ) {
    return undefined;
  }
  return bridge.invoke;
}

// Session-wide cache: remembers scanned local ACP CLIs until the app closes so reopening
// Joy Code Settings or toggling the accordion never re-runs slow CLI discovery automatically.
let sessionCachedAcpAgents: readonly AcpInstalledAgentInfo[] | null = null;
let sessionInFlightAcpScan: Promise<{
  readonly agents?: readonly AcpInstalledAgentInfo[];
  readonly error?: string;
}> | null = null;

export function resetAcpHarnessesCacheForTests(): void {
  sessionCachedAcpAgents = null;
  sessionInFlightAcpScan = null;
}

export function getCachedAcpInstalledAgents(): readonly AcpInstalledAgentInfo[] | null {
  return sessionCachedAcpAgents;
}

export async function loadAcpInstalledAgents(force = false): Promise<{
  readonly agents?: readonly AcpInstalledAgentInfo[];
  readonly error?: string;
}> {
  const invoke = getDesktopAcpInvoke();
  if (invoke === undefined) return {};
  if (!force && sessionCachedAcpAgents !== null) {
    return { agents: sessionCachedAcpAgents };
  }
  if (force || sessionInFlightAcpScan === null) {
    sessionInFlightAcpScan = (async () => {
      const result = (await invoke('desktop.acp.list-agents')) as
        | readonly AcpInstalledAgentInfo[]
        | { readonly ok?: boolean; readonly data?: unknown; readonly error?: string }
        | undefined;
      if (Array.isArray(result)) {
        sessionCachedAcpAgents = result as readonly AcpInstalledAgentInfo[];
        return { agents: sessionCachedAcpAgents };
      }
      if (result && typeof result === 'object') {
        const envelope = result as {
          readonly ok?: boolean;
          readonly data?: unknown;
          readonly error?: string;
        };
        if (envelope.ok === false) {
          return { error: envelope.error ?? 'Could not scan local ACP agents.' };
        }
        if (Array.isArray(envelope.data)) {
          sessionCachedAcpAgents = envelope.data as readonly AcpInstalledAgentInfo[];
          return { agents: sessionCachedAcpAgents };
        }
      }
      return {};
    })().finally(() => {
      sessionInFlightAcpScan = null;
    });
  }
  return sessionInFlightAcpScan;
}

export function AcpHarnessesAccordion({
  activeAcpAgentId,
  activeAcpSelection,
  onSelectAcpAgent,
  onUpdateAcpSelection,
  onAgentsLoaded,
}: AcpHarnessesAccordionProps) {
  const effectiveActiveAgentId = activeAcpSelection?.agentId ?? activeAcpAgentId;
  const [open, setOpen] = useState(false);
  const accordionRef = useRef<HTMLDivElement>(null);
  const [agents, setAgents] = useState<readonly AcpInstalledAgentInfo[]>(
    () => sessionCachedAcpAgents ?? [],
  );
  const [loading, setLoading] = useState(false);
  const [showAll, setShowAll] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [selectedModels, setSelectedModels] = useState<Readonly<Record<string, string>>>(() =>
    activeAcpSelection?.agentId && activeAcpSelection.modelOptionId
      ? { [activeAcpSelection.agentId]: activeAcpSelection.modelOptionId }
      : {},
  );
  const [writePolicy, setWritePolicy] = useState<AcpWriteApprovalPolicy>(
    () => activeAcpSelection?.writeApprovalPolicy ?? 'staged-proposal',
  );

  const desktopInvoke = getDesktopAcpInvoke();
  const onAgentsLoadedRef = useRef(onAgentsLoaded);
  onAgentsLoadedRef.current = onAgentsLoaded;

  const refreshAgents = useCallback(async (force = false) => {
    const invoke = getDesktopAcpInvoke();
    if (invoke === undefined) return;
    if (!force && sessionCachedAcpAgents !== null) {
      setAgents(sessionCachedAcpAgents);
      return;
    }
    setLoading(true);
    setNotice(null);
    try {
      if (force || sessionInFlightAcpScan === null) {
        sessionInFlightAcpScan = (async () => {
          const result = (await invoke('desktop.acp.list-agents')) as
            | readonly AcpInstalledAgentInfo[]
            | { readonly ok?: boolean; readonly data?: unknown; readonly error?: string }
            | undefined;
          if (Array.isArray(result)) {
            sessionCachedAcpAgents = result as readonly AcpInstalledAgentInfo[];
            return { agents: sessionCachedAcpAgents };
          }
          if (result && typeof result === 'object') {
            const envelope = result as {
              readonly ok?: boolean;
              readonly data?: unknown;
              readonly error?: string;
            };
            if (envelope.ok === false) {
              return { error: envelope.error ?? 'Could not scan local ACP agents.' };
            }
            if (Array.isArray(envelope.data)) {
              sessionCachedAcpAgents = envelope.data as readonly AcpInstalledAgentInfo[];
              return { agents: sessionCachedAcpAgents };
            }
          }
          return {};
        })().finally(() => {
          sessionInFlightAcpScan = null;
        });
      }
      const outcome = await sessionInFlightAcpScan;
      if (outcome.error !== undefined) {
        setNotice(outcome.error);
      } else if (outcome.agents !== undefined) {
        setAgents(outcome.agents);
        onAgentsLoadedRef.current?.(outcome.agents);
      }
    } catch (error) {
      setNotice(error instanceof Error ? error.message : 'Could not scan local ACP agents.');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!open || desktopInvoke === undefined) return;
    if (sessionCachedAcpAgents !== null) {
      setAgents(sessionCachedAcpAgents);
      onAgentsLoadedRef.current?.(sessionCachedAcpAgents);
      return;
    }
    void refreshAgents(false);
  }, [open, desktopInvoke, refreshAgents]);

  const sortedAgents = useMemo(
    () => sortAcpAgents(agents, effectiveActiveAgentId, showAll),
    [agents, effectiveActiveAgentId, showAll],
  );

  const installedCount = agents.filter((item) => item.installed).length;

  const handleSignIn = async (agentId: AcpAgentId) => {
    const invoke = getDesktopAcpInvoke();
    if (invoke === undefined) return;
    setNotice(null);
    try {
      const result = (await invoke('desktop.acp.sign-in', { agentId })) as
        | {
            readonly ok?: boolean;
            readonly error?: string;
            readonly data?: { readonly ok?: boolean; readonly error?: string };
          }
        | undefined;
      if (result?.ok === false) {
        setNotice(result.error ?? `Sign-in failed for ${agentId}.`);
      } else if (result?.data?.ok === false) {
        setNotice(result.data.error ?? `Sign-in failed for ${agentId}.`);
      } else {
        setNotice(`Opened ${agentId} sign-in flow.`);
        void refreshAgents(true);
      }
    } catch (error) {
      setNotice(error instanceof Error ? error.message : `Sign-in failed for ${agentId}.`);
    }
  };

  return (
    <div
      ref={accordionRef}
      className={`agent-settings-section joy-accordion-item joy-acp-accordion${open ? ' is-open' : ''}`}
      data-testid="joy-acp-harnesses-accordion"
    >
      <button
        type="button"
        className="button-secondary joy-accordion-trigger"
        aria-expanded={open}
        onClick={() =>
          setOpen((prev) => {
            const next = !prev;
            if (next) {
              requestAnimationFrame(() => {
                const el = accordionRef.current;
                if (el !== null && typeof el.scrollIntoView === 'function') {
                  el.scrollIntoView({ block: 'nearest' });
                }
              });
            }
            return next;
          })
        }
      >
        <div className="joy-accordion-trigger-title">
          <span className="joy-accordion-icon" aria-hidden="true">
            <svg width="14" height="14" viewBox="0 0 16 16" fill="none">
              <rect
                x="2"
                y="2.5"
                width="12"
                height="11"
                rx="2"
                stroke="currentColor"
                strokeWidth="1.35"
              />
              <path
                d="M5 6.5L7.2 8.5L5 10.5M8.5 10.5H11"
                stroke="currentColor"
                strokeWidth="1.35"
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            </svg>
          </span>
          <span>Local Coding Harnesses (ACP)</span>
        </div>
        <div className="joy-accordion-trigger-meta">
          <span
            className={`joy-accordion-tag${
              loading ? ' is-scanning' : installedCount > 0 ? ' is-success' : ''
            }`}
          >
            {desktopInvoke === undefined ? (
              'Desktop only'
            ) : loading ? (
              <span className="joy-acp-tag-scanning">
                <span className="joy-acp-spinner" aria-hidden="true" />
                <span>Scanning…</span>
              </span>
            ) : installedCount > 0 ? (
              `${installedCount} detected`
            ) : (
              'Scan local CLIs'
            )}
          </span>
          <span className="joy-accordion-chevron">
            <ChevronDownIcon />
          </span>
        </div>
      </button>

      {open && (
        <div className="joy-accordion-content joy-acp-content">
          {desktopInvoke === undefined ? (
            <p className="joy-acp-note">
              External ACP coding harnesses (Claude Code, Codex, Kimi, Qwen, Cursor, OpenCode) run
              locally inside JOY Media Desktop and connect automatically to the Live-Editor MCP
              bridge.
            </p>
          ) : (
            <>
              <div className="joy-acp-toolbar">
                <label className="joy-acp-policy-label">
                  <span>Write safety</span>
                  <select
                    className="joy-acp-select"
                    aria-label="ACP write approval policy"
                    value={writePolicy}
                    onChange={(event) => {
                      const nextPolicy = event.currentTarget.value as AcpWriteApprovalPolicy;
                      setWritePolicy(nextPolicy);
                      if (activeAcpSelection && onUpdateAcpSelection) {
                        onUpdateAcpSelection({
                          ...activeAcpSelection,
                          writeApprovalPolicy: nextPolicy,
                        });
                      }
                    }}
                  >
                    <option value="staged-proposal">Staged approval (Recommended)</option>
                    <option value="auto-apply-reversible">Auto-apply reversible edits</option>
                  </select>
                </label>

                <button
                  type="button"
                  className={`icon-button joy-acp-refresh-btn${loading ? ' is-spinning' : ''}`}
                  aria-label="Refresh installed ACP agents"
                  title="Refresh installed ACP agents"
                  disabled={loading}
                  onClick={() => void refreshAgents(true)}
                >
                  <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true">
                    <path
                      d="M13.2 8A5.2 5.2 0 1 1 11.7 4.3M13.2 2.8V5.6H10.4"
                      stroke="currentColor"
                      strokeWidth="1.4"
                      strokeLinecap="round"
                      strokeLinejoin="round"
                    />
                  </svg>
                </button>
              </div>

              {loading && (
                <div className="joy-acp-loading-bar" role="status" aria-live="polite">
                  <div className="joy-acp-loading-header">
                    <span className="joy-acp-spinner" aria-hidden="true" />
                    <span>Scanning installed local coding CLIs…</span>
                  </div>
                  <div className="joy-acp-progress-track" aria-hidden="true">
                    <div className="joy-acp-progress-indicator" />
                  </div>
                </div>
              )}

              {notice !== null && (
                <p className="joy-acp-notice" role="status">
                  {notice}
                </p>
              )}

              <ul className="joy-acp-list" aria-label="Local ACP coding agents">
                {sortedAgents.map((agent) => {
                  const modelOption = agent.configOptions?.find(
                    (opt) => opt.category === 'model' || opt.id === 'model',
                  );
                  const isActive = effectiveActiveAgentId === agent.id;
                  const chosenModel =
                    selectedModels[agent.id] ??
                    (isActive ? activeAcpSelection?.modelOptionId : undefined) ??
                    modelOption?.currentValue ??
                    undefined;
                  const chosenModelName =
                    modelOption?.options.find((opt) => opt.value === chosenModel)?.name ??
                    chosenModel;
                  return (
                    <li
                      key={agent.id}
                      className={`joy-acp-row${isActive ? ' is-active' : ''}`}
                      data-acp-agent-id={agent.id}
                    >
                      <div className="joy-acp-row-top">
                        <div className="joy-acp-row-identity">
                          <ProviderLogo providerId={agent.id} size={16} />
                          <span className="joy-acp-row-name">{agent.name}</span>
                          <span
                            className={`joy-acp-status-pill${
                              agent.installed && (agent.authReady || isActive)
                                ? ' is-ready'
                                : agent.installed
                                  ? ' is-installed'
                                  : ''
                            }`}
                          >
                            {agent.installed
                              ? agent.authReady || isActive
                                ? 'Ready'
                                : 'Installed'
                              : 'Not installed'}
                          </span>
                        </div>

                        <div className="joy-acp-row-actions">
                          {agent.installed && !agent.authReady && !isActive && (
                            <button
                              type="button"
                              className="button-secondary joy-acp-inline-btn"
                              aria-label={`Sign in to ${agent.name}`}
                              onClick={() => void handleSignIn(agent.id)}
                            >
                              Sign in
                            </button>
                          )}
                          {agent.installed && onSelectAcpAgent !== undefined && (
                            <button
                              type="button"
                              className="button-secondary joy-acp-inline-btn"
                              aria-label={
                                isActive ? `Deactivate ${agent.name}` : `Use ${agent.name}`
                              }
                              aria-pressed={isActive}
                              onClick={() =>
                                onSelectAcpAgent({
                                  agentId: agent.id,
                                  agentName: agent.name,
                                  ...(chosenModel !== undefined
                                    ? {
                                        modelOptionId: chosenModel,
                                        ...(chosenModelName !== undefined
                                          ? { modelName: chosenModelName }
                                          : {}),
                                      }
                                    : {}),
                                  writeApprovalPolicy: writePolicy,
                                })
                              }
                            >
                              {isActive ? 'Active' : 'Use'}
                            </button>
                          )}
                        </div>
                      </div>

                      {modelOption !== undefined && modelOption.options.length > 0 && (
                        <div className="joy-acp-model-row">
                          {modelOption.options.length > SEARCHABLE_MODEL_THRESHOLD ? (
                            <AcpModelPicker
                              agentName={agent.name}
                              options={modelOption.options}
                              value={chosenModel ?? ''}
                              onChange={(nextVal) => {
                                const nextName =
                                  modelOption.options.find((opt) => opt.value === nextVal)?.name ??
                                  nextVal;
                                setSelectedModels((prev) => ({ ...prev, [agent.id]: nextVal }));
                                if (isActive && onUpdateAcpSelection !== undefined) {
                                  onUpdateAcpSelection({
                                    ...(activeAcpSelection ?? {}),
                                    agentId: agent.id,
                                    agentName: agent.name,
                                    modelOptionId: nextVal,
                                    modelName: nextName,
                                    writeApprovalPolicy: writePolicy,
                                  });
                                }
                              }}
                            />
                          ) : (
                            <>
                              <select
                                className="joy-acp-select"
                                aria-label={`${agent.name} model`}
                                value={chosenModel ?? ''}
                                onChange={(event) => {
                                  const nextVal = event.currentTarget.value;
                                  const nextName =
                                    modelOption.options.find((opt) => opt.value === nextVal)
                                      ?.name ?? nextVal;
                                  setSelectedModels((prev) => ({ ...prev, [agent.id]: nextVal }));
                                  if (isActive && onUpdateAcpSelection !== undefined) {
                                    onUpdateAcpSelection({
                                      ...(activeAcpSelection ?? {}),
                                      agentId: agent.id,
                                      agentName: agent.name,
                                      modelOptionId: nextVal,
                                      modelName: nextName,
                                      writeApprovalPolicy: writePolicy,
                                    });
                                  }
                                }}
                              >
                                {modelOption.options.map((opt) => (
                                  <option key={opt.value} value={opt.value}>
                                    {opt.name}
                                  </option>
                                ))}
                              </select>
                              <span className="joy-acp-model-count" aria-hidden="true">
                                {modelOption.options.length}{' '}
                                {modelOption.options.length === 1 ? 'model' : 'models'}
                              </span>
                            </>
                          )}
                        </div>
                      )}
                    </li>
                  );
                })}
              </ul>

              {agents.length > sortedAgents.length && (
                <button
                  type="button"
                  className="joy-acp-toggle-all"
                  onClick={() => setShowAll((prev) => !prev)}
                >
                  {showAll ? 'Show featured harnesses' : `Show all ${agents.length} ACP harnesses`}
                </button>
              )}
            </>
          )}
        </div>
      )}
    </div>
  );
}
