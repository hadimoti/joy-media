import type { ReactNode } from 'react';
import {
  DailyHeaderControls,
  type DailyHeaderControlHandlers,
} from './app-header-controls.js';
import type {
  DailyHeaderControlId,
  DailyHeaderControlState,
} from './app-header-control-state.js';
import { getIsolatedTokenAttributes, resolveUserContentDirection } from './workbench/copy-removal-ledger.js';
import './AppHeader.css';

export type HeaderPopupOwner =
  | 'none'
  | 'canvas-format'
  | 'workspace-menu'
  | 'command-palette'
  | 'export-dialog'
  | 'settings-dialog';

export interface AppHeaderProps {
  /** Editable or display project title; rendered with dir="auto" unless user authored explicit direction. */
  readonly projectTitle: string;
  readonly authoredTitleDirection?: 'ltr' | 'rtl' | 'auto';
  /** Optional custom menu / title slot (e.g., native File/Edit/Window menu bar + inline rename input). */
  readonly leftSlot?: ReactNode;
  /** Canonical Canvas Format trigger label (e.g., "1920×1080 · 30 fps"). */
  readonly canvasFormatLabel: string;
  readonly onOpenCanvasFormat: (trigger: HTMLButtonElement) => void;
  /** Which popup currently owns focus/open state so popups stay mutually exclusive without losing drafts. */
  readonly activePopup?: HeaderPopupOwner;
  /** Canonical daily right-group controls state & handlers (Undo/Redo/Cmd+K/Workspace/JoyCode/Export/Settings). */
  readonly dailyState: DailyHeaderControlState;
  readonly dailyHandlers: DailyHeaderControlHandlers;
  readonly renderDailyIcon?: (id: DailyHeaderControlId) => ReactNode;
  /** Optional platform window-control spacer/slot kept strictly separated from editor actions. */
  readonly windowControlsSlot?: ReactNode;
}

/**
 * Canonical 36px JOY Media v1.1.6 application header (`7B.2-03` & `7B.2-06`):
 * - Retains the single canonical Canvas Format trigger (lower Monitor duplicate retired).
 * - Keeps rare actions out of the primary strip (relocated to Window/Workspace/Help & Ctrl+K).
 * - Hosts the 7 daily right-group controls bound once with truthful active-only process state.
 * - Preserves 0af4b1cb dark chrome, 1px hairline border, dir="auto" user titles, and isolated LTR tokens.
 */
export function AppHeader({
  projectTitle,
  authoredTitleDirection,
  leftSlot,
  canvasFormatLabel,
  onOpenCanvasFormat,
  activePopup = 'none',
  dailyState,
  dailyHandlers,
  renderDailyIcon,
  windowControlsSlot,
}: AppHeaderProps) {
  const titleDir = resolveUserContentDirection(
    authoredTitleDirection === undefined
      ? { text: projectTitle }
      : { authoredDirection: authoredTitleDirection, text: projectTitle },
  );
  const formatToken = getIsolatedTokenAttributes('dimensions');

  return (
    <header
      className="joy-app-header"
      data-testid="joy-app-header"
      data-active-popup={activePopup}
      role="banner"
    >
      <div className="joy-app-header-left">
        {leftSlot}
        <span
          className="joy-app-header-title"
          data-testid="joy-app-header-title"
          dir={titleDir}
        >
          {projectTitle}
        </span>
      </div>

      <div className="joy-app-header-center">
        <button
          type="button"
          className="joy-app-header-format-btn"
          data-testid="header-canvas-format-trigger"
          data-header-canonical="canvas-format"
          aria-haspopup="dialog"
          aria-expanded={activePopup === 'canvas-format'}
          aria-label={`Canvas Format: ${canvasFormatLabel}`}
          title={`Canvas Format (${canvasFormatLabel})`}
          onClick={(event) => onOpenCanvasFormat(event.currentTarget)}
        >
          <span
            className="joy-app-header-format-token"
            dir={formatToken.dir}
            data-token-kind={formatToken.dataTokenKind}
          >
            {canvasFormatLabel}
          </span>
        </button>
      </div>

      <div className="joy-app-header-right">
        <DailyHeaderControls
          state={dailyState}
          handlers={dailyHandlers}
          {...(renderDailyIcon === undefined ? {} : { renderIcon: renderDailyIcon })}
        />
        {windowControlsSlot ? (
          <div
            className="joy-app-header-window-controls"
            data-testid="joy-app-header-window-controls"
          >
            {windowControlsSlot}
          </div>
        ) : null}
      </div>
    </header>
  );
}
