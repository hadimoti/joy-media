import { useEffect, useRef, useState } from 'react';
import type { IDockviewPanelHeaderProps } from 'dockview';
import { panelLabel, panelTabIconUrl, panelTabSvgIcon } from './panel-tab-icons.js';
import { useAgentPanelPresence } from './agent-presence.js';
import { JoyCodeProcessingIcon } from './JoyCodeProcessingIcon.js';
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
  const SvgIcon = panelTabSvgIcon(api.id);
  const iconUrl = panelTabIconUrl(api.id);
  const presence = useAgentPanelPresence(api.id as PanelId);
  const tabRef = useRef<HTMLDivElement>(null);
  const [namesItsTab, setNamesItsTab] = useState(false);

  useEffect(() => {
    const header = tabRef.current?.closest<HTMLElement>('.dv-tabs-and-actions-container');
    if (header === undefined || header === null) return;
    const measure = (): void => {
      const availableWidth = availableHeaderTabWidth(header);
      setNamesItsTab((alreadyLabelled) => stripHasRoomForLabels(availableWidth, alreadyLabelled));
    };
    measure();
    if (typeof ResizeObserver === 'undefined') return;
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
      title={label}
      aria-label={label}
      data-labelled={namesItsTab ? 'true' : undefined}
      data-panel-id={api.id}
      data-agent-active={presence.active ? 'true' : undefined}
      data-agent-phase={presence.active ? presence.phase : undefined}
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
      {/* The close button is the only way to close a tab (it is not in the group menu, and a click or a middle-click on the tab never closes it). */}
      {
        <button
          type="button"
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
