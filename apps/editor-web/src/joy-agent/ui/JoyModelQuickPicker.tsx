import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { AgentReasoningEffort } from '@joy-media/provider-sdk';
import { humanEffortLabel, humanProviderDisplayLabel } from '../../settings-labels.js';
import { ProviderLogo } from './ProviderLogo.js';
import './JoyModelQuickPicker.css';

export interface QuickPickerModelOption {
  readonly profileId: string;
  readonly profileName: string;
  readonly providerId: string;
  readonly providerLabel?: string | undefined;
  readonly modelId: string;
  readonly displayLabel?: string | undefined;
  readonly currentEffort?: AgentReasoningEffort | undefined;
  readonly supportedEfforts: readonly AgentReasoningEffort[];
}

export interface QuickPickerSelectionCommit {
  readonly profileId: string;
  readonly providerId: string;
  readonly modelId: string;
  readonly reasoningEffort?: AgentReasoningEffort | undefined;
  /** Always applies strictly to the next run and NEVER mutates an active run binding (`6C-03`). */
  readonly appliesTo: 'next-run';
}

export interface JoyModelQuickPickerProps {
  readonly open: boolean;
  readonly options: readonly QuickPickerModelOption[];
  readonly activeProfileId?: string | null | undefined;
  readonly activeModelId?: string | null | undefined;
  readonly activeEffort?: AgentReasoningEffort | undefined;
  readonly activeHarnessLabel?: string | null | undefined;
  readonly activeRunInFlight?: boolean | undefined;
  readonly refreshingModels?: boolean | undefined;
  readonly onRefreshModels?: (() => void) | undefined;
  readonly onSelectForNextRun: (selection: QuickPickerSelectionCommit) => void;
  readonly onManageProviders: () => void;
  readonly onClose?: (() => void) | undefined;
}

export interface SplitEmbeddedEffortResult {
  readonly baseLabel: string;
  readonly embeddedEffortLabel?: string | undefined;
}

const EMBEDDED_EFFORT_SUFFIX_RE = /\s*\((Off|Low|Medium|High|XHigh|Max)\)\s*$/iu;

const NORMALIZED_EMBEDDED_EFFORT: Readonly<Record<string, string>> = {
  off: 'Off',
  low: 'Low',
  medium: 'Medium',
  high: 'High',
  xhigh: 'XHigh',
  max: 'Max',
};

/**
 * Splits a trailing effort tier embedded inside a model label (for example
 * `"Gemini Helium (High)"` -> `{ baseLabel: "Gemini Helium", embeddedEffortLabel: "High" }`)
 * so UI surfaces never render duplicate effort suffixes like `"Gemini Helium (High) High"`.
 */
export function splitEmbeddedEffortLabel(raw: string): SplitEmbeddedEffortResult {
  const trimmed = raw.trim();
  const match = EMBEDDED_EFFORT_SUFFIX_RE.exec(trimmed);
  if (match === null || match[1] === undefined) {
    return { baseLabel: trimmed };
  }
  const baseLabel = trimmed.slice(0, match.index).trim();
  const normalized = NORMALIZED_EMBEDDED_EFFORT[match[1].toLowerCase()] ?? match[1];
  return {
    baseLabel: baseLabel.length > 0 ? baseLabel : trimmed,
    embeddedEffortLabel: normalized,
  };
}

function optionKey(item: QuickPickerModelOption): string {
  return `${item.profileId}:${item.modelId}`;
}

function matchesActiveOption(
  item: QuickPickerModelOption,
  activeProfileId: string | null | undefined,
  activeModelId: string | null | undefined,
): boolean {
  if (item.profileId !== activeProfileId || !activeModelId) return false;
  const target = activeModelId.trim().toLowerCase();
  return (
    item.modelId.trim().toLowerCase() === target ||
    (item.displayLabel !== undefined && item.displayLabel.trim().toLowerCase() === target)
  );
}

function resolveOptionEffort(
  item: QuickPickerModelOption,
  isActive: boolean,
  activeEffort: AgentReasoningEffort | undefined,
): AgentReasoningEffort | undefined {
  if (item.supportedEfforts.length === 0) return undefined;
  if (isActive && activeEffort !== undefined && item.supportedEfforts.includes(activeEffort)) {
    return activeEffort;
  }
  if (item.currentEffort !== undefined && item.supportedEfforts.includes(item.currentEffort)) {
    return item.currentEffort;
  }
  if (activeEffort !== undefined && item.supportedEfforts.includes(activeEffort)) {
    return activeEffort;
  }
  return item.supportedEfforts[0];
}

export function JoyModelQuickPicker({
  open,
  options,
  activeProfileId,
  activeModelId,
  activeEffort,
  activeHarnessLabel,
  activeRunInFlight = false,
  refreshingModels = false,
  onRefreshModels,
  onSelectForNextRun,
  onManageProviders,
  onClose,
}: JoyModelQuickPickerProps) {
  const popoverRef = useRef<HTMLDivElement | null>(null);
  const rowRefs = useRef<Map<string, HTMLButtonElement>>(new Map());

  const activeOption =
    options.find((opt) => matchesActiveOption(opt, activeProfileId, activeModelId)) ?? options[0];

  const [flyoutTargetKey, setFlyoutTargetKey] = useState<string | undefined>(undefined);
  const [flyoutTopPx, setFlyoutTopPx] = useState<number>(34);
  const [flyoutSide, setFlyoutSide] = useState<'right' | 'inward'>('right');

  useEffect(() => {
    // BUG-P13-JC-21: Keep the 2nd Thinking effort drawer closed on initial open;
    // reveal it only when the user explicitly hovers or keyboard-focuses a model row.
    setFlyoutTargetKey(undefined);
  }, [open]);

  useLayoutEffect(() => {
    if (!open) return;
    const popEl = popoverRef.current;
    if (!popEl) return;
    const targetBtn = flyoutTargetKey ? rowRefs.current.get(flyoutTargetKey) : undefined;
    if (targetBtn) {
      const popRect = popEl.getBoundingClientRect();
      const btnRect = targetBtn.getBoundingClientRect();
      if (popRect.height > 0 && btnRect.height > 0) {
        setFlyoutTopPx(Math.max(0, Math.round(btnRect.top - popRect.top - 6)));
      } else {
        setFlyoutTopPx(Math.max(0, targetBtn.offsetTop - 6));
      }
    }
    const hostPanel = popEl.closest('.joy-code-composer') ?? popEl.parentElement;
    const popRect = popEl.getBoundingClientRect();
    const rightLimit = hostPanel
      ? hostPanel.getBoundingClientRect().right
      : typeof window !== 'undefined'
        ? window.innerWidth
        : 0;
    if (rightLimit > 0 && popRect.width > 0 && popRect.right + 170 > rightLimit) {
      setFlyoutSide('inward');
    } else {
      setFlyoutSide('right');
    }
  }, [open, flyoutTargetKey, options.length]);

  useEffect(() => {
    if (!open || onClose === undefined) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.stopPropagation();
        onClose();
      }
    };
    const handlePointerDown = (event: MouseEvent) => {
      const target = event.target as HTMLElement | null;
      if (target === null) return;
      if (popoverRef.current?.contains(target)) return;
      if (target.closest('.joy-composer-model-trigger') !== null) return;
      onClose();
    };
    window.addEventListener('keydown', handleKeyDown);
    window.addEventListener('mousedown', handlePointerDown);
    return () => {
      window.removeEventListener('keydown', handleKeyDown);
      window.removeEventListener('mousedown', handlePointerDown);
    };
  }, [open, onClose]);

  if (!open) return null;

  const grouped = new Map<string, QuickPickerModelOption[]>();
  for (const option of options) {
    const label = option.providerLabel ?? humanProviderDisplayLabel(option.providerId);
    const list = grouped.get(label) ?? [];
    list.push(option);
    grouped.set(label, list);
  }
  const showGroupHeadings = grouped.size > 1;

  const flyoutOption =
    flyoutTargetKey !== undefined
      ? options.find((opt) => optionKey(opt) === flyoutTargetKey)
      : undefined;
  const flyoutIsActive =
    flyoutOption !== undefined && matchesActiveOption(flyoutOption, activeProfileId, activeModelId);
  const flyoutSelectedEffort =
    flyoutOption !== undefined
      ? resolveOptionEffort(flyoutOption, flyoutIsActive, activeEffort)
      : undefined;
  const supportedEfforts = flyoutOption?.supportedEfforts ?? [];

  const resolvedHeaderHarness =
    activeHarnessLabel?.trim() ||
    activeOption?.providerLabel?.trim() ||
    (grouped.size === 1 ? [...grouped.keys()][0] : undefined);

  return (
    <div
      ref={popoverRef}
      id="joy-model-quick-picker"
      className="joy-model-picker-popover"
      role="menu"
      aria-label="Model and effort picker"
      data-testid="joy-model-quick-picker"
      onMouseLeave={() => setFlyoutTargetKey(undefined)}
    >
      <div
        className="joy-model-picker-header"
        onMouseEnter={() => setFlyoutTargetKey(undefined)}
      >
        <span className="joy-model-picker-header-title">
          Model
          {resolvedHeaderHarness !== undefined && resolvedHeaderHarness.length > 0 && (
            <span className="joy-model-picker-header-harness"> · {resolvedHeaderHarness}</span>
          )}
        </span>
        <button
          type="button"
          className={`joy-model-picker-refresh-btn${refreshingModels ? ' is-spinning' : ''}`}
          aria-label="Refresh models"
          title="Refresh models"
          onClick={() => onRefreshModels?.()}
        >
          <svg
            className="joy-model-picker-refresh-icon"
            viewBox="0 0 16 16"
            fill="none"
            aria-hidden="true"
          >
            <path
              d="M13.25 8A5.25 5.25 0 1 1 11.7 4.28L13.25 5.75M13.25 2.75V5.75H10.25"
              stroke="currentColor"
              strokeWidth="1.35"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          </svg>
        </button>
      </div>

      {activeRunInFlight && (
        <div className="joy-model-picker-banner" data-testid="next-run-only-banner">
          Active run stays locked; selection applies to next run.
        </div>
      )}

      <div className="joy-model-picker-scroll">
        {options.length === 0 && (
          <p className="joy-model-picker-empty">
            No connected models yet. Choose Manage providers below to connect an AI provider or
            local coding agent.
          </p>
        )}
        {[...grouped.entries()].map(([providerGroupLabel, items]) => (
          <div key={providerGroupLabel} className="joy-model-picker-group">
            {showGroupHeadings || items[0]?.profileName ? (
              <div className="joy-model-picker-group-label">
                <span>
                  {items[0]?.profileName && !showGroupHeadings
                    ? items[0].profileName
                    : providerGroupLabel}
                </span>
              </div>
            ) : (
              <span className="sr-only">
                {providerGroupLabel}
                {items[0]?.profileName ? ` ${items[0].profileName}` : ''}
              </span>
            )}
            {items.map((item) => {
              const key = optionKey(item);
              const isActive = matchesActiveOption(item, activeProfileId, activeModelId);
              const isFlyoutTarget = flyoutOption !== undefined && optionKey(flyoutOption) === key;
              const rowEffort = resolveOptionEffort(item, isActive, activeEffort);
              const parsedLabel = splitEmbeddedEffortLabel(item.displayLabel ?? item.modelId);
              const displayedEffort =
                parsedLabel.embeddedEffortLabel ??
                (rowEffort !== undefined ? humanEffortLabel(rowEffort) : undefined);
              return (
                <button
                  key={key}
                  ref={(el) => {
                    if (el) rowRefs.current.set(key, el);
                    else rowRefs.current.delete(key);
                  }}
                  type="button"
                  role="menuitemradio"
                  aria-checked={isActive}
                  data-active={isActive ? 'true' : 'false'}
                  data-flyout-open={isFlyoutTarget ? 'true' : 'false'}
                  data-picker-provider-id={item.providerId}
                  className="joy-model-picker-item"
                  onMouseEnter={() =>
                    setFlyoutTargetKey(item.supportedEfforts.length > 0 ? key : undefined)
                  }
                  onFocus={() =>
                    setFlyoutTargetKey(item.supportedEfforts.length > 0 ? key : undefined)
                  }
                  onClick={() =>
                    onSelectForNextRun(
                      Object.freeze({
                        profileId: item.profileId,
                        providerId: item.providerId,
                        modelId: item.modelId,
                        ...(rowEffort === undefined ? {} : { reasoningEffort: rowEffort }),
                        appliesTo: 'next-run' as const,
                      }),
                    )
                  }
                >
                  <span className="joy-model-picker-item-main">
                    <ProviderLogo providerId={item.providerId} modelId={item.modelId} size={15} />
                    <span className="joy-model-picker-item-title">{parsedLabel.baseLabel}</span>
                    {displayedEffort !== undefined && (
                      <span className="joy-model-picker-item-effort">{displayedEffort}</span>
                    )}
                  </span>
                  {item.supportedEfforts.length > 0 && (
                    <svg
                      className="joy-model-picker-item-chevron"
                      viewBox="0 0 12 12"
                      fill="none"
                      aria-hidden="true"
                    >
                      <path
                        d="M4.5 2.75L7.75 6L4.5 9.25"
                        stroke="currentColor"
                        strokeWidth="1.3"
                        strokeLinecap="round"
                        strokeLinejoin="round"
                      />
                    </svg>
                  )}
                </button>
              );
            })}
          </div>
        ))}
      </div>

      {flyoutOption !== undefined && supportedEfforts.length > 0 && (
        <div
          className="joy-model-picker-effort-flyout"
          role="group"
          aria-label="Thinking effort"
          data-testid="joy-model-picker-efforts"
          data-flyout-side={flyoutSide}
          style={{ top: `${flyoutTopPx}px` }}
        >
          <div className="joy-model-picker-flyout-header">
            <span>Thinking effort</span>
            <span
              className="joy-model-picker-flyout-info"
              title="Controls how deeply the model reasons before responding"
              aria-hidden="true"
            >
              <svg viewBox="0 0 14 14" fill="none">
                <circle cx="7" cy="7" r="5.25" stroke="currentColor" strokeWidth="1.2" />
                <path
                  d="M7 6.3V9.6M7 4.45V4.55"
                  stroke="currentColor"
                  strokeWidth="1.3"
                  strokeLinecap="round"
                />
              </svg>
            </span>
          </div>
          {supportedEfforts.map((effort) => {
            const selected = flyoutSelectedEffort === effort;
            return (
              <button
                key={effort}
                type="button"
                aria-pressed={selected}
                data-effort-selected={selected ? 'true' : 'false'}
                className="joy-model-picker-effort-btn"
                onClick={() =>
                  onSelectForNextRun(
                    Object.freeze({
                      profileId: flyoutOption.profileId,
                      providerId: flyoutOption.providerId,
                      modelId: flyoutOption.modelId,
                      reasoningEffort: effort,
                      appliesTo: 'next-run' as const,
                    }),
                  )
                }
              >
                <span>{humanEffortLabel(effort)}</span>
                {selected && (
                  <svg
                    className="joy-model-picker-effort-check"
                    viewBox="0 0 14 14"
                    fill="none"
                    aria-hidden="true"
                  >
                    <path
                      d="M3 7.35L5.65 10L11 4.25"
                      stroke="currentColor"
                      strokeWidth="1.45"
                      strokeLinecap="round"
                      strokeLinejoin="round"
                    />
                  </svg>
                )}
              </button>
            );
          })}
        </div>
      )}

      <div
        className="joy-model-picker-footer"
        onMouseEnter={() => setFlyoutTargetKey(undefined)}
      >
        <button
          type="button"
          className="joy-model-picker-manage-btn"
          data-picker-action="manage-providers"
          onClick={onManageProviders}
        >
          <span className="joy-model-picker-manage-main">
            <svg
              className="joy-model-picker-manage-icon"
              viewBox="0 0 16 16"
              fill="none"
              aria-hidden="true"
            >
              <path
                d="M2.75 4.75H13.25M2.75 11.25H13.25"
                stroke="currentColor"
                strokeWidth="1.35"
                strokeLinecap="round"
              />
              <circle
                cx="6.25"
                cy="4.75"
                r="1.65"
                fill="var(--joy-bg-dropdown)"
                stroke="currentColor"
                strokeWidth="1.35"
              />
              <circle
                cx="9.75"
                cy="11.25"
                r="1.65"
                fill="var(--joy-bg-dropdown)"
                stroke="currentColor"
                strokeWidth="1.35"
              />
            </svg>
            <span>Manage providers</span>
          </span>
          <svg
            className="joy-model-picker-item-chevron"
            viewBox="0 0 12 12"
            fill="none"
            aria-hidden="true"
          >
            <path
              d="M4.5 2.75L7.75 6L4.5 9.25"
              stroke="currentColor"
              strokeWidth="1.3"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          </svg>
        </button>
      </div>
    </div>
  );
}
