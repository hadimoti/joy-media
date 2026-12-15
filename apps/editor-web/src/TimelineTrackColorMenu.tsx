import { useEffect, useLayoutEffect, useRef, type KeyboardEvent } from 'react';
import { createPortal } from 'react-dom';
import type { TimelineTrackLabelColor } from '@joy-media/project-schema';

export const TRACK_LABEL_COLORS: readonly (TimelineTrackLabelColor | undefined)[] = [
  undefined,
  'violet',
  'iris',
  'caribbean',
  'lavender',
  'cerulean',
  'forest',
  'rose',
  'mango',
];

const COLOR_LABELS: Record<TimelineTrackLabelColor, string> = {
  violet: 'Violet',
  iris: 'Iris',
  caribbean: 'Caribbean',
  lavender: 'Lavender',
  cerulean: 'Cerulean',
  forest: 'Forest',
  rose: 'Rose',
  mango: 'Mango',
};

/**
 * The colour choices of a track: one small row of dots (the name is the tooltip and the accessible name). It is drawn
 * on the page, above every panel, at the button that opened it, so no track row or
 * panel can cover it. A click outside or Escape closes it.
 */
export function TimelineTrackColorMenu({
  current,
  trigger,
  onSelect,
  onClose,
}: {
  readonly current: TimelineTrackLabelColor | undefined;
  readonly trigger: HTMLButtonElement | null;
  readonly onSelect: (color?: TimelineTrackLabelColor) => void;
  readonly onClose: () => void;
}) {
  const menuRef = useRef<HTMLDivElement | null>(null);
  useLayoutEffect(() => {
    const menu = menuRef.current;
    if (menu === null || trigger === null) return;
    const anchor = trigger.getBoundingClientRect();
    const gap = 4;
    const below = anchor.bottom + gap;
    const top =
      below + menu.offsetHeight <= window.innerHeight - gap
        ? below
        : anchor.top - menu.offsetHeight - gap;
    menu.style.top = `${Math.max(gap, top)}px`;
    menu.style.left = `${Math.max(gap, Math.min(anchor.left, window.innerWidth - menu.offsetWidth - gap))}px`;
    menu.querySelector<HTMLButtonElement>('[aria-checked="true"]')?.focus({
      preventScroll: true,
    });
  }, [trigger]);

  const closeWithFocus = () => {
    onClose();
    trigger?.focus({ preventScroll: true });
  };

  const onMenuKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      closeWithFocus();
      return;
    }
    if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
    const buttons = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('button'));
    const index = buttons.findIndex((button) => button === document.activeElement);
    const direction = getComputedStyle(event.currentTarget).direction === 'rtl' ? -1 : 1;
    const delta = event.key === 'ArrowRight' ? direction : -direction;
    const next =
      event.key === 'Home'
        ? 0
        : event.key === 'End'
          ? buttons.length - 1
          : (index + buttons.length + delta) % buttons.length;
    event.preventDefault();
    event.stopPropagation();
    buttons[next]?.focus({ preventScroll: true });
  };

  useEffect(() => {
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target;
      if (target instanceof Element && menuRef.current?.contains(target) === true) return;
      // The button that opened the menu toggles it itself.
      if (target instanceof Element && target.closest('.timeline-track-kind-button') !== null)
        return;
      onClose();
    };
    document.addEventListener('pointerdown', onPointerDown, true);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown, true);
    };
  }, [onClose]);

  return createPortal(
    <div
      ref={menuRef}
      className="timeline-track-color-menu"
      role="menu"
      aria-label="Track color"
      onKeyDown={onMenuKeyDown}
      onBlur={(event) => {
        // A pointer press on the trigger moves focus before its click toggles the palette.
        if (event.relatedTarget !== trigger && !event.currentTarget.contains(event.relatedTarget))
          onClose();
      }}
    >
      {TRACK_LABEL_COLORS.map((color) => {
        const name = color === undefined ? 'Default' : COLOR_LABELS[color];
        return (
          <button
            key={color ?? 'default'}
            type="button"
            role="menuitemradio"
            aria-checked={current === color}
            aria-label={name}
            title={name}
            className="timeline-track-color-choice"
            onPointerDown={(event) => {
              event.preventDefault();
              event.stopPropagation();
            }}
            onPointerUp={(event) => {
              event.preventDefault();
              event.stopPropagation();
            }}
            onClick={(event) => {
              event.preventDefault();
              event.stopPropagation();
              closeWithFocus();
              onSelect(color);
            }}
          >
            <span
              className="timeline-track-color-swatch"
              data-color={color ?? 'default'}
              aria-hidden="true"
            />
          </button>
        );
      })}
    </div>,
    document.body,
  );
}
