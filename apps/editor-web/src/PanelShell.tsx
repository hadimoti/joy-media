/**
 * The panel shell — DESIGN.md §3a / §3c.
 *
 * Header (centered title, actions at the inline end) → optional search →
 * centered tabs → scrolling body. Every panel renders through this so the
 * structure cannot drift per panel, which is exactly what happened when the
 * layout was a convention copied by hand.
 *
 * §3c: the shell is always mounted. A panel that needs a selection it does not
 * have passes `inactive` + `note` — it keeps its header, tabs and previews and
 * only the body goes quiet. It never swaps itself for a sentence.
 */

import {
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
  type ComponentType,
  type ReactNode,
} from 'react';
import './panel-feedback.css';
import { CloseIcon, SearchIcon } from './icons.js';
import {
  PanelIdentityContext,
  useAgentPanelPresence,
  useAgentSectionPresence,
} from './agent-presence.js';
import type { PanelId } from './workspace.js';
import { navigatePanelTabs } from './panel-tab-keyboard.js';
import { SlidingTabFrame } from './SlidingTabFrame.js';
import { PanelToolbar } from './components/PanelToolbar.js';

export interface PanelTabSpec {
  readonly id: string;
  readonly label: string;
  /** Optional 24×24 black-on-transparent mask, tinted with currentColor. */
  readonly iconUrl?: string;
  /** The tab's glyph from the shared outline set (T-D09). */
  readonly icon?: ComponentType;
  /** Tabs stay clickable while the body is inactive (§3c.5). */
  readonly disabled?: boolean;
  /** Optional migration/accessibility alias for a renamed tab. */
  readonly ariaLabel?: string;
  /** Optional numeric count shown after the tab label. */
  readonly count?: number;
  /** Optional formatted count text shown visually while keeping `count` numeric. */
  readonly countLabel?: string;
  /** Optional native tooltip for compact icon-only tabs. */
  readonly tooltip?: string;
}

export interface PanelShellProps {
  /** Accessible panel name. Visible dock labels already identify the panel. */
  readonly title: string;
  /** Durable Dockview ID; normally supplied by PanelIdentityContext. */
  readonly panelId?: PanelId | undefined;
  /** Same glyph as the panel's dockview tab — pass `panelTabIconUrl(id)`. */
  readonly iconUrl?: string | undefined;
  /** For the panels whose tab glyph is an inline SVG rather than a PNG mask. */
  readonly icon?: ReactNode;
  /** Extra class on the root, for the handful of genuinely panel-specific rules. */
  readonly className?: string | undefined;
  /** Icon buttons anchored to the header's inline start, across from `actions`. */
  readonly leadingActions?: ReactNode;
  /** Icon buttons for the header's inline end. Order: create · favourites · filter. */
  readonly actions?: ReactNode;
  /** Search collapses behind a toggle unless the panel requests an inline toolbar. */
  readonly search?:
    | {
        readonly value: string;
        readonly onChange: (next: string) => void;
        readonly placeholder?: string | undefined;
        readonly inline?: boolean;
      }
    | undefined;
  readonly tabs?: readonly PanelTabSpec[] | undefined;
  readonly activeTab?: string | undefined;
  readonly onTabChange?: ((id: string) => void) | undefined;
  /**
   * Put section tabs in the header center (replacing the title + icon) instead
   * of the usual row under the header. Title is still used for aria labels.
   */
  readonly tabsInHeader?: boolean | undefined;
  /** Dims and disables the body; the shell itself stays fully visible. */
  readonly inactive?: boolean | undefined;
  /** One short line under the tabs saying why (§3c.4). Usually paired with `inactive`. */
  readonly note?: string | { readonly error: string } | undefined;
  /** Dynamic status notes announce; passive hints stay quiet. */
  readonly noteMode?: 'status' | 'hint' | undefined;
  /** When given, the note shows a close icon in front of it that calls this (the user can dismiss it). */
  readonly onDismissNote?: (() => void) | undefined;
  /** Skip the centered title row (dock tab already names the panel). */
  readonly hideHeader?: boolean | undefined;
  readonly aboveBody?: ReactNode;
  readonly children: ReactNode;
}

function PanelSectionTab({
  tab,
  selected,
  panelId,
  onSelect,
  tabbable,
}: {
  readonly tab: PanelTabSpec;
  readonly selected: boolean;
  readonly tabbable: boolean;
  readonly panelId: PanelId | undefined;
  readonly onSelect: () => void;
}) {
  const presence = useAgentSectionPresence(panelId ?? 'agent', tab.id);
  const TabIcon = tab.icon;
  return (
    <button
      type="button"
      role="tab"
      className={`joy-panel-tab${panelId !== undefined && presence.active ? ' is-agent-active' : ''}`}
      data-panel-tab-id={tab.id}
      title={tab.tooltip}
      data-agent-active={panelId !== undefined && presence.active ? 'true' : undefined}
      data-agent-phase={panelId !== undefined && presence.active ? presence.phase : undefined}
      aria-selected={selected}
      aria-label={(tab.ariaLabel ?? tab.label) || tab.id}
      disabled={tab.disabled === true}
      tabIndex={tabbable ? 0 : -1}
      onClick={onSelect}
      onKeyDown={navigatePanelTabs}
    >
      {TabIcon !== undefined ? (
        <span className="joy-panel-tab-svg" aria-hidden="true">
          <TabIcon />
        </span>
      ) : tab.iconUrl !== undefined ? (
        <span
          className="joy-panel-tab-icon"
          style={{
            maskImage: `url(${tab.iconUrl})`,
            WebkitMaskImage: `url(${tab.iconUrl})`,
          }}
          aria-hidden="true"
        />
      ) : null}
      {tab.count !== undefined || tab.countLabel !== undefined || tab.tooltip !== undefined ? (
        <span className="joy-panel-tab-label">{tab.label}</span>
      ) : (
        tab.label
      )}
      {(tab.countLabel !== undefined || tab.count !== undefined) && (
        <span className="joy-panel-tab-count" aria-hidden="true">
          {tab.countLabel ?? tab.count}
        </span>
      )}
      {panelId !== undefined && panelId !== 'agent' && presence.active && (
        <span
          className="joy-panel-tab-agent-marker"
          aria-label={
            presence.awaitingApproval ? 'Agent needs approval' : `Agent ${presence.phase}`
          }
          title={presence.awaitingApproval ? 'Agent needs approval' : `Agent ${presence.phase}`}
        />
      )}
    </button>
  );
}

export function PanelShell({
  title,
  className,
  leadingActions,
  actions,
  search,
  tabs,
  activeTab,
  onTabChange,
  tabsInHeader = false,
  inactive = false,
  note,
  aboveBody,
  noteMode = 'status',
  onDismissNote,
  hideHeader = false,
  panelId,
  children,
}: PanelShellProps) {
  const identityPanelId = useContext(PanelIdentityContext);
  const effectivePanelId = panelId ?? identityPanelId;
  const panelPresence = useAgentPanelPresence(effectivePanelId ?? 'agent');
  const [searchOpen, setSearchOpen] = useState(false);
  const searchInputRef = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (searchOpen) searchInputRef.current?.focus();
  }, [searchOpen]);

  const closeSearch = useCallback(() => {
    search?.onChange('');
    setSearchOpen(false);
  }, [search]);

  const searchFieldId = `${title.toLowerCase().replace(/\s+/g, '-')}-panel-search`;
  const tabbableTab =
    tabs?.find((tab) => tab.id === activeTab && !tab.disabled) ??
    tabs?.find((tab) => !tab.disabled);
  const tabButtons =
    tabs !== undefined && tabs.length > 0
      ? tabs.map((tab) => (
          <PanelSectionTab
            key={tab.id}
            tab={tab}
            selected={activeTab === tab.id}
            tabbable={tab === tabbableTab}
            panelId={effectivePanelId}
            onSelect={() => {
              if (tab.id !== activeTab) onTabChange?.(tab.id);
            }}
          />
        ))
      : null;

  const inlineSearch = search?.inline && !hideHeader && !tabsInHeader;
  const searchField = search !== undefined && (
    <div className="joy-panel-search" id={`${searchFieldId}-wrap`}>
      <input
        id={searchFieldId}
        ref={searchInputRef}
        type="search"
        role="searchbox"
        placeholder={search.placeholder ?? 'Search…'}
        aria-label={`Search ${title}`}
        aria-controls={`${searchFieldId}-results`}
        data-release-observer-search={title === 'Effects' ? 'true' : undefined}
        value={search.value}
        onChange={(event) => search.onChange(event.currentTarget.value)}
        onKeyDown={(event) => {
          if (event.key === 'Escape' && !event.nativeEvent.isComposing) closeSearch();
        }}
      />
    </div>
  );
  const hasHeaderActions =
    leadingActions !== undefined || actions !== undefined || search !== undefined;

  return (
    <article
      className={`${className === undefined ? 'joy-panel-root' : `joy-panel-root ${className}`}${effectivePanelId !== undefined && effectivePanelId !== 'agent' && panelPresence.active ? ' is-agent-active' : ''}`}
      aria-label={title}
      data-agent-active={
        effectivePanelId !== undefined && panelPresence.active ? 'true' : undefined
      }
      data-agent-phase={
        effectivePanelId !== undefined && panelPresence.active ? panelPresence.phase : undefined
      }
    >
      {inlineSearch ? (
        <PanelToolbar>
          {leadingActions}
          {searchField}
          {actions}
        </PanelToolbar>
      ) : (
        !hideHeader &&
        (tabsInHeader || hasHeaderActions) && (
          <div className="joy-panel-header">
            {leadingActions !== undefined && (
              <div className="joy-panel-leading-actions">{leadingActions}</div>
            )}
            {tabsInHeader && tabButtons !== null ? (
              <div
                className="joy-panel-tabs joy-panel-tabs-in-header"
                role="tablist"
                aria-label={`${title} sections`}
                aria-orientation="horizontal"
              >
                <SlidingTabFrame activeKey={activeTab} />
                {tabButtons}
              </div>
            ) : !tabsInHeader ? (
              <span className="sr-only">{title}</span>
            ) : null}
            <div className="joy-panel-actions">
              {actions}
              {search !== undefined && (
                <button
                  type="button"
                  className="icon-button"
                  aria-label={searchOpen ? `Close ${title} search` : `Search ${title}`}
                  title={searchOpen ? 'Close search' : 'Search'}
                  aria-expanded={searchOpen}
                  aria-controls={searchFieldId}
                  onClick={() => (searchOpen ? closeSearch() : setSearchOpen(true))}
                >
                  <SearchIcon />
                </button>
              )}
            </div>
          </div>
        )
      )}

      {!inlineSearch && searchOpen && searchField}

      {!tabsInHeader && tabButtons !== null && (
        <div
          className="joy-panel-tabs"
          role="tablist"
          aria-label={`${title} sections`}
          aria-orientation="horizontal"
        >
          <SlidingTabFrame activeKey={activeTab} />
          {tabButtons}
        </div>
      )}

      {aboveBody}
      {note !== undefined && (
        <p
          className={noteMode === 'hint' ? 'joy-panel-hint' : 'joy-panel-note'}
          data-tone={typeof note === 'object' && noteMode === 'status' ? 'error' : undefined}
          role={noteMode === 'hint' ? undefined : 'status'}
          aria-live={noteMode === 'hint' ? undefined : 'polite'}
        >
          {onDismissNote !== undefined && (
            <button
              type="button"
              className="joy-panel-note-close"
              aria-label="Dismiss message"
              title="Dismiss"
              onClick={onDismissNote}
            >
              <CloseIcon />
            </button>
          )}
          <span className="joy-panel-note-text">
            {typeof note === 'string' ? note : note.error}
          </span>
        </p>
      )}

      <div
        id={search !== undefined ? `${searchFieldId}-results` : undefined}
        className={inactive ? 'joy-panel-body is-inactive' : 'joy-panel-body'}
        aria-disabled={inactive ? true : undefined}
      >
        {children}
      </div>
    </article>
  );
}
