import type { ReactNode } from 'react';
import { navigatePanelTabs } from '../panel-tab-keyboard.js';

export interface PanelToolbarProps {
  readonly leadingActions?: ReactNode;
  readonly actions?: ReactNode;
  readonly children?: ReactNode;
  readonly className?: string;
}

/**
 * Shared 34px single-row panel toolbar (7A-08 / Rule 5).
 * Keeps leading actions, flexible search/center content, and compact 26px trailing
 * icon actions on one row without symmetric-header dead space.
 */
export function PanelToolbar({
  leadingActions,
  actions,
  children,
  className = '',
}: PanelToolbarProps) {
  return (
    <div className={`panel-toolbar ${className}`.trim()}>
      {leadingActions}
      {children}
      {actions}
    </div>
  );
}

export interface PanelPillItem {
  readonly id: string;
  readonly label: string;
  readonly count?: number;
  readonly disabled?: boolean;
  readonly ariaLabel?: string;
  readonly tooltip?: string;
}

export interface PanelPillStripProps {
  readonly ariaLabel: string;
  readonly items: readonly PanelPillItem[];
  readonly activeId: string;
  readonly onSelect: (id: string) => void;
  readonly className?: string;
}

/**
 * Shared 28px single-line horizontal scrollable category/filter pill strip (7A-08 / Rule 5).
 * Uses ARIA tablist/tab semantics with roving tabIndex and keyboard arrow/Home/End navigation.
 */
export function PanelPillStrip({
  ariaLabel,
  items,
  activeId,
  onSelect,
  className = '',
}: PanelPillStripProps) {
  const tabbable =
    items.find((item) => item.id === activeId && !item.disabled) ??
    items.find((item) => !item.disabled);
  return (
    <div
      className={`panel-pill-strip ${className}`.trim()}
      role="tablist"
      aria-label={ariaLabel}
      aria-orientation="horizontal"
    >
      {items.map((item) => {
        const selected = item.id === activeId;
        return (
          <button
            key={item.id}
            type="button"
            role="tab"
            className="panel-pill"
            aria-selected={selected}
            aria-label={item.ariaLabel ?? item.label}
            title={item.tooltip ?? item.label}
            disabled={item.disabled === true}
            tabIndex={item === tabbable ? 0 : -1}
            onKeyDown={navigatePanelTabs}
            onClick={() => {
              if (!item.disabled && item.id !== activeId) onSelect(item.id);
            }}
          >
            <span className="panel-pill-label">{item.label}</span>
            {item.count !== undefined && (
              <span className="panel-pill-count" aria-hidden="true">
                {item.count}
              </span>
            )}
          </button>
        );
      })}
    </div>
  );
}

export interface SingleScrollShellProps {
  readonly header?: ReactNode;
  readonly children: ReactNode;
  readonly className?: string;
  readonly viewportClassName?: string;
  readonly viewportId?: string;
}

/**
 * Shared single-scroller container grammar (7A-08 / Rule 5):
 * the outer host hides overflow with `scrollbar-gutter: auto` and zero duplicate padding,
 * while ONLY the inner viewport scrolls with `flex: 1 1 0; min-height: 0; overflow-y: auto;`.
 */
export function SingleScrollShell({
  header,
  children,
  className = '',
  viewportClassName = '',
  viewportId,
}: SingleScrollShellProps) {
  return (
    <div className={`joy-single-scroll-host ${className}`.trim()}>
      {header}
      <div
        id={viewportId}
        className={`joy-single-scroll-viewport ${viewportClassName}`.trim()}
      >
        {children}
      </div>
    </div>
  );
}
