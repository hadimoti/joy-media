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

const EFFORT_SORT_ORDER: Readonly<Record<string, number>> = {
  off: 0,
  low: 1,
  medium: 2,
  high: 3,
  xhigh: 4,
  max: 5,
};

function embeddedEffortToReasoningEffort(label: string): AgentReasoningEffort | undefined {
  switch (label.toLowerCase()) {
    case 'off':
      return 'off';
    case 'low':
      return 'low';
    case 'medium':
      return 'medium';
    case 'high':
      return 'high';
    case 'xhigh':
    case 'max':
      return 'high';
    default:
      return undefined;
  }
}

interface GroupedEffortChoice {
  readonly key: string;
  readonly label: string;
  readonly option: QuickPickerModelOption;
  readonly reasoningEffort?: AgentReasoningEffort | undefined;
}

interface GroupedQuickPickerRow {
  readonly rowKey: string;
  readonly baseLabel: string;
  readonly representative: QuickPickerModelOption;
  readonly isActive: boolean;
  readonly activeChoiceKey?: string | undefined;
  readonly displayedEffort?: string | undefined;
  readonly effortChoices: readonly GroupedEffortChoice[];
}

function buildGroupedRows(
  items: readonly QuickPickerModelOption[],
  activeProfileId: string | null | undefined,
  activeModelId: string | null | undefined,
  activeEffort: AgentReasoningEffort | undefined,
): readonly GroupedQuickPickerRow[] {
  const buckets = new Map<
    string,
    {
      readonly rowKey: string;
      readonly baseLabel: string;
      readonly variants: Array<{
        readonly option: QuickPickerModelOption;
        readonly embeddedEffortLabel?: string | undefined;
      }>;
    }
  >();

  for (const item of items) {
    const parsed = splitEmbeddedEffortLabel(item.displayLabel ?? item.modelId);
    const groupKey =
      parsed.embeddedEffortLabel !== undefined
        ? `${item.profileId}::base::${parsed.baseLabel.toLowerCase()}`
        : `single::${optionKey(item)}`;
    const existing = buckets.get(groupKey);
    if (existing !== undefined) {
      existing.variants.push({ option: item, embeddedEffortLabel: parsed.embeddedEffortLabel });
    } else {
      buckets.set(groupKey, {
        rowKey: groupKey,
        baseLabel: parsed.baseLabel,
        variants: [{ option: item, embeddedEffortLabel: parsed.embeddedEffortLabel }],
      });
    }
  }

  const rows: GroupedQuickPickerRow[] = [];
  for (const bucket of buckets.values()) {
    const activeVariant = bucket.variants.find((v) =>
      matchesActiveOption(v.option, activeProfileId, activeModelId),
    );
    const isActive = activeVariant !== undefined;

    if (bucket.variants.length > 1) {
      const sortedVariants = [...bucket.variants].sort((a, b) => {
        const rankA = EFFORT_SORT_ORDER[(a.embeddedEffortLabel ?? '').toLowerCase()] ?? 99;
        const rankB = EFFORT_SORT_ORDER[(b.embeddedEffortLabel ?? '').toLowerCase()] ?? 99;
        return rankA - rankB;
      });
      const defaultVariant =
        activeVariant ??
        sortedVariants.find((v) => (v.embeddedEffortLabel ?? '').toLowerCase() === 'high') ??
        sortedVariants[0]!;
      const effortChoices: GroupedEffortChoice[] = sortedVariants.map((variant) => {
        const label = variant.embeddedEffortLabel ?? 'Default';
        const mappedEffort = embeddedEffortToReasoningEffort(label);
        return {
          key: optionKey(variant.option),
          label,
          option: variant.option,
          ...(mappedEffort === undefined ? {} : { reasoningEffort: mappedEffort }),
        };
      });
      rows.push({
        rowKey: bucket.rowKey,
        baseLabel: bucket.baseLabel,
        representative: defaultVariant.option,
        isActive,
        activeChoiceKey: optionKey(defaultVariant.option),
        displayedEffort: defaultVariant.embeddedEffortLabel,
        effortChoices,
      });
      continue;
    }

    const single = bucket.variants[0]!;
    const item = single.option;
    const rowEffort = resolveOptionEffort(item, isActive, activeEffort);
    const displayedEffort =
      single.embeddedEffortLabel ??
      (rowEffort !== undefined ? humanEffortLabel(rowEffort) : undefined);
    const effortChoices: GroupedEffortChoice[] =
      single.embeddedEffortLabel !== undefined
        ? [
            {
              key: optionKey(item),
              label: single.embeddedEffortLabel,
              option: item,
              ...(embeddedEffortToReasoningEffort(single.embeddedEffortLabel) === undefined
                ? {}
                : { reasoningEffort: embeddedEffortToReasoningEffort(single.embeddedEffortLabel) }),
            },
          ]
        : item.supportedEfforts.map((effort) => ({
            key: `${optionKey(item)}::${effort}`,
            label: humanEffortLabel(effort),
            option: item,
            reasoningEffort: effort,
          }));
    const activeChoiceKey =
      single.embeddedEffortLabel !== undefined
        ? optionKey(item)
        : rowEffort !== undefined
          ? `${optionKey(item)}::${rowEffort}`
          : undefined;
    rows.push({
      rowKey: bucket.rowKey,
      baseLabel: bucket.baseLabel,
      representative: item,
      isActive,
      activeChoiceKey,
      displayedEffort,
      effortChoices,
    });
  }
  return rows;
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
  const flyoutRef = useRef<HTMLDivElement | null>(null);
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
      const rawTop =
        popRect.height > 0 && btnRect.height > 0
          ? Math.round(btnRect.top - popRect.top - 6)
          : targetBtn.offsetTop - 6;
      const flyoutHeight = flyoutRef.current?.getBoundingClientRect().height ?? 168;
      const maxTop =
        popRect.height > 0 ? Math.max(0, Math.round(popRect.height - flyoutHeight - 6)) : rawTop;
      setFlyoutTopPx(Math.max(0, Math.min(maxTop, rawTop)));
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

  const grouped = new Map<string, readonly GroupedQuickPickerRow[]>();
  const rawGrouped = new Map<string, QuickPickerModelOption[]>();
  for (const option of options) {
    const label = option.providerLabel ?? humanProviderDisplayLabel(option.providerId);
    const list = rawGrouped.get(label) ?? [];
    list.push(option);
    rawGrouped.set(label, list);
  }
  const allRows: GroupedQuickPickerRow[] = [];
  for (const [label, list] of rawGrouped.entries()) {
    const rows = buildGroupedRows(list, activeProfileId, activeModelId, activeEffort);
    grouped.set(label, rows);
    allRows.push(...rows);
  }
  const showGroupHeadings = grouped.size > 1;

  const flyoutRow =
    flyoutTargetKey !== undefined
      ? allRows.find((row) => row.rowKey === flyoutTargetKey)
      : undefined;
  const flyoutChoices = flyoutRow?.effortChoices ?? [];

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
      <div className="joy-model-picker-header" onMouseEnter={() => setFlyoutTargetKey(undefined)}>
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
        {[...grouped.entries()].map(([providerGroupLabel, rows]) => (
          <div key={providerGroupLabel} className="joy-model-picker-group">
            {showGroupHeadings || rows[0]?.representative.profileName ? (
              <div className="joy-model-picker-group-label">
                <span>
                  {rows[0]?.representative.profileName && !showGroupHeadings
                    ? rows[0].representative.profileName
                    : providerGroupLabel}
                </span>
              </div>
            ) : (
              <span className="sr-only">
                {providerGroupLabel}
                {rows[0]?.representative.profileName
                  ? ` ${rows[0].representative.profileName}`
                  : ''}
              </span>
            )}
            {rows.map((row) => {
              const item = row.representative;
              const hasEffortFlyout =
                row.effortChoices.length > 1 ||
                (row.effortChoices.length === 1 && item.supportedEfforts.length > 0);
              const isFlyoutTarget = flyoutRow !== undefined && flyoutRow.rowKey === row.rowKey;
              const activeChoice = row.effortChoices.find((c) => c.key === row.activeChoiceKey);
              const commitEffort = activeChoice?.reasoningEffort;
              return (
                <button
                  key={row.rowKey}
                  ref={(el) => {
                    if (el) rowRefs.current.set(row.rowKey, el);
                    else rowRefs.current.delete(row.rowKey);
                  }}
                  type="button"
                  role="menuitemradio"
                  aria-checked={row.isActive}
                  data-active={row.isActive ? 'true' : 'false'}
                  data-flyout-open={isFlyoutTarget ? 'true' : 'false'}
                  data-picker-provider-id={item.providerId}
                  className="joy-model-picker-item"
                  onMouseEnter={() => setFlyoutTargetKey(hasEffortFlyout ? row.rowKey : undefined)}
                  onFocus={() => setFlyoutTargetKey(hasEffortFlyout ? row.rowKey : undefined)}
                  onKeyDown={(event) => {
                    if (event.key === 'ArrowRight' && hasEffortFlyout) {
                      event.preventDefault();
                      setFlyoutTargetKey(row.rowKey);
                      requestAnimationFrame(() => {
                        const firstBtn = flyoutRef.current?.querySelector<HTMLButtonElement>(
                          '.joy-model-picker-effort-btn',
                        );
                        firstBtn?.focus();
                      });
                    }
                  }}
                  onClick={() =>
                    onSelectForNextRun(
                      Object.freeze({
                        profileId: item.profileId,
                        providerId: item.providerId,
                        modelId: item.modelId,
                        ...(commitEffort === undefined ? {} : { reasoningEffort: commitEffort }),
                        appliesTo: 'next-run' as const,
                      }),
                    )
                  }
                >
                  <span className="joy-model-picker-item-main">
                    <ProviderLogo providerId={item.providerId} modelId={item.modelId} size={15} />
                    <span className="joy-model-picker-item-title">{row.baseLabel}</span>
                    {row.displayedEffort !== undefined && (
                      <span className="joy-model-picker-item-effort">{row.displayedEffort}</span>
                    )}
                  </span>
                  {hasEffortFlyout && (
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

      {flyoutRow !== undefined &&
        (flyoutChoices.length > 1 ||
          (flyoutChoices.length === 1 && flyoutRow.representative.supportedEfforts.length > 0)) && (
          <div
            ref={flyoutRef}
            className="joy-model-picker-effort-flyout"
            role="group"
            aria-label="Thinking effort"
            data-testid="joy-model-picker-efforts"
            data-flyout-side={flyoutSide}
            style={{ top: `${flyoutTopPx}px` }}
            onKeyDown={(event) => {
              if (event.key === 'ArrowLeft') {
                event.preventDefault();
                rowRefs.current.get(flyoutRow.rowKey)?.focus();
              }
            }}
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
            {flyoutChoices.map((choice) => {
              const selected = flyoutRow.activeChoiceKey === choice.key;
              return (
                <button
                  key={choice.key}
                  type="button"
                  aria-pressed={selected}
                  data-effort-selected={selected ? 'true' : 'false'}
                  className="joy-model-picker-effort-btn"
                  onClick={() =>
                    onSelectForNextRun(
                      Object.freeze({
                        profileId: choice.option.profileId,
                        providerId: choice.option.providerId,
                        modelId: choice.option.modelId,
                        ...(choice.reasoningEffort === undefined
                          ? {}
                          : { reasoningEffort: choice.reasoningEffort }),
                        appliesTo: 'next-run' as const,
                      }),
                    )
                  }
                >
                  <span>{choice.label}</span>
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

      <div className="joy-model-picker-footer" onMouseEnter={() => setFlyoutTargetKey(undefined)}>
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
