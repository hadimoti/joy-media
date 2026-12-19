import { useEffect, useRef } from 'react';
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
  readonly activeRunInFlight?: boolean | undefined;
  readonly onSelectForNextRun: (selection: QuickPickerSelectionCommit) => void;
  readonly onManageProviders: () => void;
  readonly onClose?: (() => void) | undefined;
}

export function JoyModelQuickPicker({
  open,
  options,
  activeProfileId,
  activeModelId,
  activeEffort,
  activeRunInFlight = false,
  onSelectForNextRun,
  onManageProviders,
  onClose,
}: JoyModelQuickPickerProps) {
  const popoverRef = useRef<HTMLDivElement | null>(null);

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

  const activeOption =
    options.find((opt) => opt.profileId === activeProfileId && opt.modelId === activeModelId) ??
    options[0];

  const supportedEfforts = activeOption?.supportedEfforts ?? [];

  return (
    <div
      ref={popoverRef}
      className="joy-model-picker-popover"
      role="menu"
      aria-label="Model and effort picker"
      data-testid="joy-model-quick-picker"
    >
      {activeRunInFlight && (
        <div className="joy-model-picker-banner" data-testid="next-run-only-banner">
          Active run stays locked; selection applies to next run.
        </div>
      )}

      {[...grouped.entries()].map(([providerGroupLabel, items]) => (
        <div key={providerGroupLabel} className="joy-model-picker-group">
          <div className="joy-model-picker-group-label">
            <ProviderLogo providerId={items[0]?.providerId} modelId={items[0]?.modelId} size={15} />
            <span>{providerGroupLabel}</span>
          </div>
          {items.map((item) => {
            const isActive = item.profileId === activeProfileId && item.modelId === activeModelId;
            const nextEffort =
              activeEffort !== undefined && item.supportedEfforts.includes(activeEffort)
                ? activeEffort
                : item.supportedEfforts[0];
            return (
              <button
                key={`${item.profileId}:${item.modelId}`}
                type="button"
                role="menuitemradio"
                aria-checked={isActive}
                data-active={isActive ? 'true' : 'false'}
                data-picker-provider-id={item.providerId}
                className="joy-model-picker-item"
                onClick={() =>
                  onSelectForNextRun(
                    Object.freeze({
                      profileId: item.profileId,
                      providerId: item.providerId,
                      modelId: item.modelId,
                      ...(nextEffort === undefined ? {} : { reasoningEffort: nextEffort }),
                      appliesTo: 'next-run' as const,
                    }),
                  )
                }
              >
                <span>{item.modelId}</span>
                <span>{item.profileName}</span>
              </button>
            );
          })}
        </div>
      ))}

      {activeOption !== undefined && supportedEfforts.length > 0 && (
        <div
          className="joy-model-picker-effort-bar"
          role="group"
          aria-label="Reasoning effort"
          data-testid="joy-model-picker-efforts"
        >
          {supportedEfforts.map((effort) => (
            <button
              key={effort}
              type="button"
              aria-pressed={activeEffort === effort}
              className="joy-model-picker-effort-btn"
              onClick={() =>
                onSelectForNextRun(
                  Object.freeze({
                    profileId: activeOption.profileId,
                    providerId: activeOption.providerId,
                    modelId: activeOption.modelId,
                    reasoningEffort: effort,
                    appliesTo: 'next-run' as const,
                  }),
                )
              }
            >
              {humanEffortLabel(effort)}
            </button>
          ))}
        </div>
      )}

      <button
        type="button"
        className="joy-model-picker-manage-btn"
        data-picker-action="manage-providers"
        onClick={onManageProviders}
      >
        Manage providers…
      </button>
    </div>
  );
}
