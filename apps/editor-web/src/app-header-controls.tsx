import type { ReactNode } from 'react';
import {
  buildDailyHeaderControls,
  deriveHeaderProcessStatus,
  type DailyHeaderControlId,
  type DailyHeaderControlState,
} from './app-header-control-state.js';
import './app-header-controls.css';

export interface DailyHeaderControlHandlers {
  readonly onUndo: () => void;
  readonly onRedo: () => void;
  readonly onOpenCommandPalette: (trigger: HTMLButtonElement) => void;
  readonly onToggleWorkspaceMenu: (trigger: HTMLButtonElement) => void;
  readonly onToggleJoyCode: () => void;
  readonly onOpenExport: (trigger: HTMLButtonElement) => void;
  readonly onOpenSettings: (trigger: HTMLButtonElement) => void;
}

export interface DailyHeaderControlsProps {
  readonly state: DailyHeaderControlState;
  readonly handlers: DailyHeaderControlHandlers;
  readonly renderIcon?: (id: DailyHeaderControlId) => ReactNode;
}

function DefaultControlSvg({ id }: { readonly id: DailyHeaderControlId }) {
  const path =
    id === 'undo'
      ? 'M4 7h7a4 4 0 1 1 0 8H8M4 7l3-3M4 7l3 3'
      : id === 'redo'
        ? 'M12 7H5a4 4 0 1 0 0 8h3M12 7 9 4M12 7 9 10'
        : id === 'command-palette'
          ? 'M3 5h10M3 8h6M3 11h8'
          : id === 'workspace'
            ? 'M2.5 3.5h11v9h-11zM6.5 3.5v9M6.5 8h7'
            : id === 'joy-code'
              ? 'M5 5 2.5 8 5 11M11 5l2.5 3L11 11M9 4 7 12'
              : id === 'export'
                ? 'M8 2.5v8M5 5.5 8 2.5l3 3M3 12.5h10'
                : 'M8 5.5a2.5 2.5 0 1 0 0 5 2.5 2.5 0 0 0 0-5Zm0-3v1.5m0 8V13.5M2.5 8H4m8 0h1.5';
  return (
    <svg
      aria-hidden="true"
      focusable="false"
      viewBox="0 0 16 16"
      width="14"
      height="14"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d={path} />
    </svg>
  );
}

/**
 * Canonical daily-control header group (7B.2-06):
 * Undo, Redo, Command Palette, Workspace, JoyCode, Export, and Settings bound once
 * to their existing qualified controllers with truthful active-only process indicators.
 */
export function DailyHeaderControls({
  state,
  handlers,
  renderIcon,
}: DailyHeaderControlsProps) {
  const controls = buildDailyHeaderControls(state);
  const processStatus = deriveHeaderProcessStatus(state.processSnapshot);

  const invoke = (id: DailyHeaderControlId, trigger: HTMLButtonElement) => {
    switch (id) {
      case 'undo':
        handlers.onUndo();
        break;
      case 'redo':
        handlers.onRedo();
        break;
      case 'command-palette':
        handlers.onOpenCommandPalette(trigger);
        break;
      case 'workspace':
        handlers.onToggleWorkspaceMenu(trigger);
        break;
      case 'joy-code':
        handlers.onToggleJoyCode();
        break;
      case 'export':
        handlers.onOpenExport(trigger);
        break;
      case 'settings':
        handlers.onOpenSettings(trigger);
        break;
    }
  };

  return (
    <div
      className="daily-header-controls"
      role="group"
      aria-label="Daily header controls"
      data-process-severity={processStatus.severity}
    >
      {controls.map((spec) => {
        const isExport = spec.id === 'export';
        const isToggle =
          spec.id === 'joy-code' ||
          spec.id === 'workspace' ||
          spec.id === 'export' ||
          spec.id === 'settings';
        return (
          <button
            key={spec.id}
            type="button"
            className={`daily-header-btn${isExport ? ' daily-header-btn-export' : ''}`}
            data-header-control={spec.id}
            aria-label={spec.label}
            title={spec.tooltip}
            disabled={!spec.canRun}
            aria-pressed={spec.id === 'joy-code' ? spec.active : undefined}
            aria-expanded={
              spec.id === 'workspace' || spec.id === 'export' || spec.id === 'settings'
                ? spec.active
                : undefined
            }
            data-active={isToggle && spec.active ? 'true' : 'false'}
            onClick={(event) => invoke(spec.id, event.currentTarget)}
          >
            {renderIcon ? renderIcon(spec.id) : <DefaultControlSvg id={spec.id} />}
            {isExport && processStatus.showBadge && (
              <span
                className={`daily-header-process-badge is-${processStatus.severity}`}
                data-testid="daily-header-process-badge"
                aria-hidden="true"
              >
                {processStatus.badgeText}
              </span>
            )}
          </button>
        );
      })}
    </div>
  );
}
