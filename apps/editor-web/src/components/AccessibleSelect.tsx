import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent,
} from 'react';
import { createPortal } from 'react-dom';
import { ChevronDownIcon } from '../icons.js';
import { useNestedPopupLayer, type PopupCloseOptions } from '../popup-manager.js';

export interface AccessibleSelectOption<T extends string = string> {
  readonly value: T;
  readonly label: string;
  readonly disabled?: boolean;
}

export interface AccessibleSelectProps<T extends string = string> {
  readonly id?: string;
  readonly value: T;
  readonly options: readonly AccessibleSelectOption<T>[];
  readonly onChange: (value: T) => void;
  readonly ariaLabel?: string;
  readonly ariaLabelledBy?: string;
  readonly ariaDescribedBy?: string;
  readonly disabled?: boolean;
  readonly className?: string;
  readonly placeholder?: string;
  readonly portalContainer?: HTMLElement | null;
}

const TYPEAHEAD_TIMEOUT_MS = 500;
const PAGE_STEP = 5;

function findNextEnabledIndex<T extends string>(
  options: readonly AccessibleSelectOption<T>[],
  from: number,
  direction: 1 | -1,
): number {
  const count = options.length;
  if (count === 0) return -1;
  for (let step = 1; step <= count; step += 1) {
    const candidate = (from + direction * step + count) % count;
    if (!options[candidate]?.disabled) return candidate;
  }
  return -1;
}

function findEdgeEnabledIndex<T extends string>(
  options: readonly AccessibleSelectOption<T>[],
  edge: 'first' | 'last',
): number {
  if (edge === 'first') {
    return options.findIndex((option) => !option.disabled);
  }
  for (let index = options.length - 1; index >= 0; index -= 1) {
    if (!options[index]?.disabled) return index;
  }
  return -1;
}

function findTypeaheadIndex<T extends string>(
  options: readonly AccessibleSelectOption<T>[],
  query: string,
  currentIndex: number,
): number {
  if (options.length === 0 || query.length === 0) return -1;
  const repeatedChar = query.length > 1 && [...query].every((ch) => ch === query[0]);
  const needle = repeatedChar ? query[0]! : query;
  const start = repeatedChar || query.length === 1 ? currentIndex + 1 : Math.max(0, currentIndex);
  for (let offset = 0; offset < options.length; offset += 1) {
    const index = (start + offset + options.length) % options.length;
    const option = options[index];
    if (option === undefined || option.disabled) continue;
    if (option.label.trim().toLowerCase().startsWith(needle)) return index;
  }
  return -1;
}

/**
 * Shared accessible `#000000` select-only combobox and portaled listbox (7A-05 / Rule 1).
 * Preserves typeahead, keyboard navigation, disabled states, Escape without dismissing
 * enclosing popups, single-toggle activation, and focus return.
 */
export function AccessibleSelect<T extends string = string>({
  id,
  value,
  options,
  onChange,
  ariaLabel,
  ariaLabelledBy,
  ariaDescribedBy,
  disabled = false,
  className = '',
  placeholder = '',
  portalContainer,
}: AccessibleSelectProps<T>) {
  const generatedId = useId();
  const comboboxId = id ?? `${generatedId}-combobox`;
  const listboxId = `${generatedId}-listbox`;
  const layerId = `accessible-select:${generatedId}`;

  const [open, setOpen] = useState(false);
  const selectedIndex = useMemo(
    () => options.findIndex((option) => option.value === value),
    [options, value],
  );
  const [activeIndex, setActiveIndex] = useState<number>(() =>
    selectedIndex >= 0 && !options[selectedIndex]?.disabled
      ? selectedIndex
      : findEdgeEnabledIndex(options, 'first'),
  );
  const [listboxStyle, setListboxStyle] = useState<CSSProperties>();

  const rootRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const listboxRef = useRef<HTMLUListElement>(null);
  const typeaheadRef = useRef<{ buffer: string; timer: number | null }>({
    buffer: '',
    timer: null,
  });

  const clearTypeahead = useCallback(() => {
    typeaheadRef.current.buffer = '';
    if (typeaheadRef.current.timer !== null) {
      window.clearTimeout(typeaheadRef.current.timer);
      typeaheadRef.current.timer = null;
    }
  }, []);

  useEffect(() => clearTypeahead, [clearTypeahead]);

  const closeList = useCallback(
    (closeOptions?: PopupCloseOptions) => {
      clearTypeahead();
      setOpen(false);
      if (closeOptions?.restoreFocus !== false) {
        const trigger = triggerRef.current;
        if (trigger !== null && trigger.isConnected) {
          trigger.focus({ preventScroll: true });
        }
      }
    },
    [clearTypeahead],
  );

  // Close cleanly if the control becomes disabled while open.
  useEffect(() => {
    if (disabled && open) {
      clearTypeahead();
      setOpen(false);
    }
  }, [clearTypeahead, disabled, open]);

  const openList = useCallback(
    (preferredIndex?: number) => {
      if (disabled) return;
      const fallback =
        selectedIndex >= 0 && !options[selectedIndex]?.disabled
          ? selectedIndex
          : findEdgeEnabledIndex(options, 'first');
      const nextIndex =
        preferredIndex !== undefined &&
        preferredIndex >= 0 &&
        preferredIndex < options.length &&
        !options[preferredIndex]?.disabled
          ? preferredIndex
          : fallback;
      setActiveIndex(nextIndex);
      setOpen(true);
    },
    [disabled, options, selectedIndex],
  );

  const commitIndex = useCallback(
    (index: number) => {
      const option = options[index];
      if (option === undefined || option.disabled) return;
      if (option.value !== value) onChange(option.value);
      closeList({ restoreFocus: true });
    },
    [closeList, onChange, options, value],
  );

  useNestedPopupLayer({
    id: layerId,
    open,
    contains: (target) =>
      (rootRef.current?.contains(target) ?? false) ||
      (listboxRef.current?.contains(target) ?? false),
    onClose: closeList,
  });

  useLayoutEffect(() => {
    if (!open) {
      setListboxStyle(undefined);
      return;
    }
    const updatePosition = () => {
      const trigger = triggerRef.current;
      if (trigger === null) return;
      const bounds = trigger.getBoundingClientRect();
      const viewportWidth = window.innerWidth || 1024;
      const viewportHeight = window.innerHeight || 768;
      const width = Math.min(Math.max(bounds.width, 140), Math.max(0, viewportWidth - 16));
      const left = Math.max(8, Math.min(bounds.left, viewportWidth - width - 8));
      const roomBelow = Math.max(0, viewportHeight - bounds.bottom - 8);
      const roomAbove = Math.max(0, bounds.top - 8);
      const placeAbove = roomBelow < 180 && roomAbove > roomBelow;
      setListboxStyle({
        position: 'fixed',
        boxSizing: 'border-box',
        left,
        width,
        top: placeAbove ? 'auto' : bounds.bottom + 4,
        bottom: placeAbove ? viewportHeight - bounds.top + 4 : 'auto',
        maxHeight: Math.min(280, Math.max(80, placeAbove ? roomAbove : roomBelow)),
      });
    };
    updatePosition();
    window.addEventListener('resize', updatePosition);
    window.addEventListener('scroll', updatePosition, true);
    return () => {
      window.removeEventListener('resize', updatePosition);
      window.removeEventListener('scroll', updatePosition, true);
    };
  }, [open]);

  useEffect(() => {
    if (!open || activeIndex < 0) return;
    const activeOption = document.getElementById(`${generatedId}-opt-${activeIndex}`);
    if (typeof activeOption?.scrollIntoView === 'function') {
      activeOption.scrollIntoView({ block: 'nearest' });
    }
  }, [activeIndex, generatedId, open]);

  const handleTypeahead = (key: string) => {
    const state = typeaheadRef.current;
    if (state.timer !== null) window.clearTimeout(state.timer);
    state.buffer += key.toLowerCase();
    state.timer = window.setTimeout(() => {
      state.buffer = '';
      state.timer = null;
    }, TYPEAHEAD_TIMEOUT_MS);
    const current = open ? activeIndex : selectedIndex;
    const match = findTypeaheadIndex(options, state.buffer, current);
    if (match < 0) return;
    if (open) {
      setActiveIndex(match);
    } else {
      const option = options[match];
      if (option !== undefined && !option.disabled && option.value !== value) {
        onChange(option.value);
      }
    }
  };

  const onKeyDown = (event: KeyboardEvent<HTMLButtonElement>) => {
    if (disabled || event.nativeEvent.isComposing) return;
    const { key, altKey, ctrlKey, metaKey } = event;
    if (ctrlKey || metaKey) return;

    if (key === 'Escape') {
      if (!open) return;
      event.preventDefault();
      event.stopPropagation();
      closeList({ restoreFocus: true });
      return;
    }

    if (key === 'Tab') {
      if (open) closeList({ restoreFocus: false });
      return;
    }

    if (key === 'Enter' || (key === ' ' && typeaheadRef.current.buffer.length === 0)) {
      event.preventDefault();
      event.stopPropagation();
      if (!open) {
        openList();
      } else if (activeIndex >= 0) {
        commitIndex(activeIndex);
      } else {
        closeList({ restoreFocus: true });
      }
      return;
    }

    if (key === 'ArrowDown') {
      event.preventDefault();
      event.stopPropagation();
      if (!open) {
        if (altKey) {
          openList();
        } else {
          const next = findNextEnabledIndex(options, selectedIndex, 1);
          openList(next >= 0 ? next : undefined);
        }
      } else {
        const next = findNextEnabledIndex(options, activeIndex, 1);
        if (next >= 0) setActiveIndex(next);
      }
      return;
    }

    if (key === 'ArrowUp') {
      event.preventDefault();
      event.stopPropagation();
      if (!open) {
        if (altKey) {
          openList();
        } else {
          const prev = findNextEnabledIndex(
            options,
            selectedIndex >= 0 ? selectedIndex : options.length,
            -1,
          );
          openList(prev >= 0 ? prev : undefined);
        }
      } else if (altKey) {
        if (activeIndex >= 0) commitIndex(activeIndex);
        else closeList({ restoreFocus: true });
      } else {
        const prev = findNextEnabledIndex(
          options,
          activeIndex >= 0 ? activeIndex : options.length,
          -1,
        );
        if (prev >= 0) setActiveIndex(prev);
      }
      return;
    }

    if (key === 'Home') {
      event.preventDefault();
      event.stopPropagation();
      const first = findEdgeEnabledIndex(options, 'first');
      if (!open) openList(first);
      else if (first >= 0) setActiveIndex(first);
      return;
    }

    if (key === 'End') {
      event.preventDefault();
      event.stopPropagation();
      const last = findEdgeEnabledIndex(options, 'last');
      if (!open) openList(last);
      else if (last >= 0) setActiveIndex(last);
      return;
    }

    if (open && (key === 'PageDown' || key === 'PageUp')) {
      event.preventDefault();
      event.stopPropagation();
      const direction = key === 'PageDown' ? 1 : -1;
      let cursor = activeIndex >= 0 ? activeIndex : findEdgeEnabledIndex(options, 'first');
      let probe = cursor;
      let moved = 0;
      while (moved < PAGE_STEP) {
        probe += direction;
        if (probe < 0 || probe >= options.length) break;
        if (!options[probe]?.disabled) {
          cursor = probe;
          moved += 1;
        }
      }
      if (cursor >= 0 && !options[cursor]?.disabled) setActiveIndex(cursor);
      return;
    }

    if (!altKey && key.length === 1) {
      event.preventDefault();
      event.stopPropagation();
      handleTypeahead(key);
    }
  };

  const selectedLabel = selectedIndex >= 0 ? options[selectedIndex]!.label : placeholder;
  const activeOptionId =
    open && activeIndex >= 0 && options[activeIndex] !== undefined
      ? `${generatedId}-opt-${activeIndex}`
      : undefined;
  const optionLabels = useMemo(
    () => options.map((option) => option.label).join('\n'),
    [options],
  );
  const portalTarget =
    portalContainer ?? (typeof document !== 'undefined' ? document.body : null);

  return (
    <div ref={rootRef} className={`joy-accessible-select ${className}`.trim()}>
      <button
        ref={triggerRef}
        id={comboboxId}
        type="button"
        role="combobox"
        className="joy-accessible-select-trigger"
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={listboxId}
        aria-activedescendant={activeOptionId}
        aria-label={ariaLabel}
        aria-labelledby={ariaLabelledBy}
        aria-describedby={ariaDescribedBy}
        aria-disabled={disabled || undefined}
        disabled={disabled}
        data-value={value}
        data-select-options={optionLabels}
        onClick={() => {
          if (disabled) return;
          if (open) closeList({ restoreFocus: true });
          else openList();
        }}
        onKeyDown={onKeyDown}
      >
        <span className="joy-accessible-select-value" dir="auto">
          {selectedLabel}
        </span>
        <span className="joy-accessible-select-chevron" aria-hidden="true">
          <ChevronDownIcon />
        </span>
      </button>
      {open &&
        portalTarget !== null &&
        createPortal(
          <ul
            ref={listboxRef}
            id={listboxId}
            role="listbox"
            className="joy-accessible-select-listbox"
            aria-label={ariaLabel}
            aria-labelledby={ariaLabelledBy}
            style={listboxStyle}
            tabIndex={-1}
            onMouseDown={(event) => {
              // Keep focus on the combobox trigger while choosing an option with a pointer.
              event.preventDefault();
            }}
          >
            {options.map((option, index) => {
              const isSelected = option.value === value;
              const isActive = index === activeIndex;
              const isDisabled = option.disabled === true;
              return (
                <li
                  key={option.value}
                  id={`${generatedId}-opt-${index}`}
                  role="option"
                  className="joy-accessible-select-option"
                  aria-selected={isSelected}
                  aria-disabled={isDisabled || undefined}
                  data-active={isActive ? 'true' : undefined}
                  data-disabled={isDisabled ? 'true' : undefined}
                  onMouseEnter={() => {
                    if (!isDisabled) setActiveIndex(index);
                  }}
                  onClick={() => {
                    if (!isDisabled) commitIndex(index);
                  }}
                >
                  <span className="joy-accessible-select-option-label" dir="auto">
                    {option.label}
                  </span>
                  {isSelected && (
                    <span className="joy-accessible-select-check" aria-hidden="true">
                      ✓
                    </span>
                  )}
                </li>
              );
            })}
          </ul>,
          portalTarget,
        )}
    </div>
  );
}
