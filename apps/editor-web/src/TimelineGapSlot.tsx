import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type MouseEvent,
} from 'react';
import { POINTER_FOCUS_ATTRIBUTE } from './focus-modality.js';
import { gapSelectionKey, type TimelineGap } from './timeline-gaps.js';
import './TimelineGapSlot.css';

export interface TimelineGapSlotProps {
  readonly trackId: string;
  readonly trackLabel: string;
  readonly gap: TimelineGap;
  readonly leftPx: number;
  readonly widthPx: number;
  readonly selected: boolean;
  readonly locked?: boolean;
  readonly onSelect: (gapKey: string | undefined) => void;
  readonly onRippleDeleteGap?: (trackId: string, gap: TimelineGap) => void;
}

/**
 * Quiet functional timeline gap interval (5E.2-02):
 * - Visually silent at rest (zero idle "Gap" text, zero striped hatching).
 * - Reveals a subtle interval affordance on hover, pointer click, keyboard focus, or context menu.
 * - Delete / Backspace / context-menu Ripple Delete Gap dispatches once per validated edit
 *   (repeat/re-entry guarded so no duplicate history entry can fire).
 */
export function TimelineGapSlot({
  trackId,
  trackLabel,
  gap,
  leftPx,
  widthPx,
  selected,
  locked = false,
  onSelect,
  onRippleDeleteGap,
}: TimelineGapSlotProps) {
  const [contextMenuOpen, setContextMenuOpen] = useState(false);
  const deleteDispatchedRef = useRef(false);
  const key = gapSelectionKey(trackId, gap);

  useEffect(() => {
    deleteDispatchedRef.current = false;
    if (!selected) setContextMenuOpen(false);
  }, [key, selected]);

  const durationLabel = `${(gap.durationUs / 1_000_000).toFixed(1)}s`;
  const startLabel = `${(gap.startUs / 1_000_000).toFixed(1)}s`;
  const endLabel = `${(gap.endUs / 1_000_000).toFixed(1)}s`;

  const triggerRippleDelete = useCallback(() => {
    if (locked || onRippleDeleteGap === undefined || deleteDispatchedRef.current) return;
    deleteDispatchedRef.current = true;
    setContextMenuOpen(false);
    onSelect(undefined);
    onRippleDeleteGap(trackId, gap);
  }, [gap, locked, onRippleDeleteGap, onSelect, trackId]);

  const handleClick = (event: MouseEvent<HTMLDivElement>) => {
    event.stopPropagation();
    setContextMenuOpen(false);
    onSelect(selected ? undefined : key);
  };

  const handleContextMenu = (event: MouseEvent<HTMLDivElement>) => {
    event.preventDefault();
    event.stopPropagation();
    onSelect(key);
    setContextMenuOpen(true);
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'Escape') {
      if (selected || contextMenuOpen) {
        event.preventDefault();
        event.stopPropagation();
        setContextMenuOpen(false);
        onSelect(undefined);
      }
      return;
    }
    if (event.key === 'Enter' || event.key === ' ') {
      if (event.key === ' ' && event.currentTarget.hasAttribute(POINTER_FOCUS_ATTRIBUTE)) {
        // 7A-09: pointer-clicked gap + Space yields to global transport play/pause.
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      onSelect(selected ? undefined : key);
      return;
    }
    if ((event.key === 'Delete' || event.key === 'Backspace') && !event.repeat) {
      event.preventDefault();
      event.stopPropagation();
      triggerRippleDelete();
    }
  };

  return (
    <div
      role="button"
      tabIndex={0}
      className={`timeline-gap-slot${selected ? ' is-selected' : ''}${contextMenuOpen ? ' has-menu' : ''}`}
      data-timeline-gap="true"
      data-gap-quiet="true"
      data-gap-selected={selected ? 'true' : 'false'}
      data-gap-start-us={gap.startUs}
      data-gap-end-us={gap.endUs}
      aria-selected={selected}
      aria-roledescription="timeline gap"
      aria-label={`Empty span in ${trackLabel}, ${durationLabel}, ${startLabel}–${endLabel}${locked ? ', track locked' : ', press Delete to ripple delete gap'}`}
      style={{ left: `${leftPx}px`, width: `${widthPx}px` }}
      onClick={handleClick}
      onContextMenu={handleContextMenu}
      onKeyDown={handleKeyDown}
    >
      {contextMenuOpen && (
        <div
          className="timeline-gap-context-menu"
          role="menu"
          aria-label="Gap actions"
          onClick={(event) => event.stopPropagation()}
        >
          <button
            type="button"
            role="menuitem"
            className="timeline-gap-context-action"
            disabled={locked || onRippleDeleteGap === undefined}
            onClick={triggerRippleDelete}
          >
            Ripple Delete Gap
          </button>
        </div>
      )}
    </div>
  );
}
