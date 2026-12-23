import { useEffect, useRef, useState } from 'react';
import type { IDockviewPanelHeaderProps } from 'dockview';
import {
  compoundTimelineBadge,
  panelLabel,
  panelTabIconUrl,
  panelTabSvgIcon,
} from './panel-tab-icons.js';
import { useAgentPanelPresence } from './agent-presence.js';
import { JoyCodeProcessingIcon } from './JoyCodeProcessingIcon.js';
import { navigatePanelTabs } from './panel-tab-keyboard.js';
import type { PanelId } from './workspace.js';

/**
 * How wide Dockview's actual tab list has to be before every tab carries its
 * name. Header action slots are outside that list and must not count as room.
 */
export const LABELLED_TAB_STRIP_WIDTH = 480;
export const TAB_LABEL_HYSTERESIS_PX = 24;
const TAB_HEADER_ACTION_SLOTS =
  '.dv-pre-actions-container, .dv-left-actions-container, .dv-right-actions-container';

/** Does a tab strip of this width have room for a name on every tab? */
export function stripHasRoomForLabels(widthPx: number, alreadyLabelled = false): boolean {
  const threshold = alreadyLabelled
    ? LABELLED_TAB_STRIP_WIDTH - TAB_LABEL_HYSTERESIS_PX
    : LABELLED_TAB_STRIP_WIDTH;
  return widthPx >= threshold;
}

function availableHeaderTabWidth(header: HTMLElement): number {
  const reservedSlots = header.querySelectorAll<HTMLElement>(TAB_HEADER_ACTION_SLOTS);
  const reservedWidth = Array.from(reservedSlots).reduce(
    (total, slot) => total + slot.getBoundingClientRect().width,
    0,
  );
  return header.clientWidth - reservedWidth;
}

function CloseGlyph() {
  return (
    <svg viewBox="0 0 16 16" width="10" height="10" aria-hidden="true" focusable="false">
      <path
        d="M3 3l10 10M13 3L3 13"
        stroke="currentColor"
        strokeWidth="1.6"
        strokeLinecap="round"
      />
    </svg>
  );
}

/**
 * The dock tab. It shows its glyph, and its name too when there is room:
 * the active tab always names itself, and every tab names itself once the
 * strip is wide enough to carry the names. Below that the tab stays
 * icon-only, with its tooltip and its accessible name still there.
 */
export function PanelTab({ api }: IDockviewPanelHeaderProps) {
  const label = panelLabel(api.id);
  const compoundBadge = compoundTimelineBadge(api.id);
  const accessibleLabel = compoundBadge !== undefined ? `${label} ${compoundBadge}` : label;
  const SvgIcon = panelTabSvgIcon(api.id);
  const iconUrl = panelTabIconUrl(api.id);
  const presence = useAgentPanelPresence(api.id as PanelId);
  const tabRef = useRef<HTMLDivElement>(null);
  const closeRef = useRef<HTMLButtonElement>(null);
  const [namesItsTab, setNamesItsTab] = useState(false);
  const [selected, setSelected] = useState(() => api.group?.activePanel?.id === api.id);

  useEffect(() => {
    const close = closeRef.current;
    if (!close) return;
    // Dockview listens on the native tab wrapper before React's delegated handler.
    const stopPointerDown = (event: PointerEvent): void => event.stopPropagation();
    close.addEventListener('pointerdown', stopPointerDown);
    return () => close.removeEventListener('pointerdown', stopPointerDown);
  }, []);

  useEffect(() => {
    if (!api.group?.element) return;
    let disposeActive: (() => void) | undefined;
    let observer: MutationObserver | undefined;
    const attach = (): boolean => {
      const { group } = api;
      const tab = tabRef.current?.closest<HTMLElement>('.dv-tab');
      const list = tab?.closest('.dv-tabs-container');
      if (!tab || !list || !group.element.contains(list)) return false;
      observer?.disconnect();
      tab.tabIndex = -1;
      list.setAttribute('role', 'tablist');
      list.setAttribute('aria-orientation', 'horizontal');
      const readSelected = (): void => setSelected(group.activePanel?.id === api.id);
      const active = group.api.onDidActivePanelChange(readSelected);
      disposeActive = () => active.dispose();
      readSelected();
      return true;
    };
    const bindGroup = (): void => {
      disposeActive?.();
      disposeActive = undefined;
      observer?.disconnect();
      if (attach()) return;
      // Preset switches can render the custom tab before Dockview attaches its wrapper.
      observer ??= new MutationObserver(attach);
      observer.observe(api.group.element, { childList: true, subtree: true });
    };
    bindGroup();
    const group = api.onDidGroupChange(bindGroup);
    return () => {
      observer?.disconnect();
      disposeActive?.();
      group.dispose();
    };
  }, [api]);

  useEffect(() => {
    const header = tabRef.current?.closest<HTMLElement>('.dv-tabs-and-actions-container');
    if (header === undefined || header === null) return;
    const measure = (): void => {
      const availableWidth = availableHeaderTabWidth(header);
      setNamesItsTab((alreadyLabelled) => stripHasRoomForLabels(availableWidth, alreadyLabelled));
    };
    if (typeof ResizeObserver === 'undefined') {
      measure();
      return;
    }
    // Let the first observation measure all tabs after the header is laid out.
    const observer = new ResizeObserver(measure);
    observer.observe(header);
    header
      .querySelectorAll<HTMLElement>(TAB_HEADER_ACTION_SLOTS)
      .forEach((slot) => observer.observe(slot));
    return () => observer.disconnect();
  }, []);

  return (
    <div
      ref={tabRef}
      className={`panel-tab${api.id !== 'agent' && presence.active ? ' is-agent-active' : ''}${api.id !== 'agent' && presence.awaitingApproval ? ' is-agent-awaiting' : ''}`}
      title={accessibleLabel}
      aria-label={accessibleLabel}
      data-labelled={namesItsTab ? 'true' : undefined}
      data-panel-id={api.id}
      data-agent-active={presence.active ? 'true' : undefined}
      data-agent-phase={presence.active ? presence.phase : undefined}
      onAuxClick={(event) => {
        if (event.button === 1) {
          event.preventDefault();
          event.stopPropagation();
        }
      }}
    >
      <button
        type="button"
        role="tab"
        className="panel-tab-activate"
        aria-label={accessibleLabel}
        aria-selected={selected}
        tabIndex={selected ? 0 : -1}
        onKeyDown={navigatePanelTabs}
        onClick={() => {
          const activeId = api.group?.activePanel?.id;
          const groupElement = api.group?.element;
          if (
            activeId !== undefined &&
            activeId !== api.id &&
            groupElement !== undefined &&
            groupElement.querySelector('[data-monitor-draft-active]') !== null
          ) {
            groupElement.querySelector<HTMLButtonElement>('[data-monitor-draft-save]')?.focus();
            return;
          }
          if (activeId !== api.id || !api.isGroupActive) api.setActive();
        }}
      >
        {api.id === 'agent' && (
          <span className="joy-code-processing-slot" aria-hidden="true">
            <JoyCodeProcessingIcon />
          </span>
        )}
        {api.id !== 'agent' &&
          (SvgIcon !== undefined ? (
            <span className="panel-tab-svg" aria-hidden>
              <SvgIcon />
            </span>
          ) : iconUrl !== undefined ? (
            <span
              className="panel-tab-icon"
              style={{
                WebkitMaskImage: `url(${iconUrl})`,
                maskImage: `url(${iconUrl})`,
              }}
              aria-hidden
            />
          ) : (
            <span className="panel-tab-fallback">{label}</span>
          ))}
        <span className="panel-tab-label">{label}</span>
        {compoundBadge !== undefined && (
          <span className="panel-tab-badge" aria-hidden="true">
            {compoundBadge}
          </span>
        )}
      </button>
      {/* The close button is the only way to close a tab (it is not in the group menu, and a click or a middle-click on the tab never closes it). */}
      {
        <button
          type="button"
          ref={closeRef}
          className="panel-tab-close"
          aria-label={api.id === 'agent' ? 'Close Joy Code panel' : `Close ${label} panel`}
          title={
            api.id === 'agent'
              ? presence.active
                ? 'Stop Joy Code before closing it'
                : 'Close Joy Code'
              : `Close ${label}`
          }
          disabled={api.id === 'agent' && presence.active}
          onAuxClick={(event) => event.stopPropagation()}
          onMouseDown={(event) => event.stopPropagation()}
          onPointerDown={(event) => event.stopPropagation()}
          onClick={(event) => {
            event.stopPropagation();
            api.close();
          }}
        >
          <CloseGlyph />
        </button>
      }
      {api.id !== 'agent' && presence.active && (
        <span
          className="panel-tab-agent-marker"
          aria-label={
            presence.awaitingApproval ? 'Agent needs approval' : `Agent ${presence.phase}`
          }
          title={presence.awaitingApproval ? 'Agent needs approval' : `Agent ${presence.phase}`}
        >
          <span aria-hidden="true" />
        </span>
      )}
    </div>
  );
}
