import {
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type FocusEvent,
  type KeyboardEvent,
  type ReactNode,
} from 'react';
import {
  assetLibraryItemKey,
  type AssetLibraryItem,
  type AssetViewMode,
} from './asset-library-state.js';

const OVERSCAN_ROWS = 1;
const INITIAL_LAYOUT = { viewportHeight: 480, columns: 1, rowHeight: 128, gap: 0 };
const CARD_SELECTOR = '[data-asset-index]';
const FOCUSABLE = 'button:not([disabled]), input:not([disabled]), a[href], [tabindex="0"]';

function cardFocusables(card: HTMLElement): HTMLElement[] {
  const descendants = Array.from(card.querySelectorAll<HTMLElement>(FOCUSABLE));
  return card.matches(FOCUSABLE) ? [card, ...descendants] : descendants;
}

export function VirtualAssetGrid({
  items,
  viewMode,
  resetKey,
  renderItem,
}: {
  readonly items: readonly AssetLibraryItem[];
  readonly viewMode: AssetViewMode;
  readonly resetKey: string;
  readonly renderItem: (item: AssetLibraryItem, index: number) => ReactNode;
}) {
  const viewportRef = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLUListElement>(null);
  const pendingFocus = useRef<{ index: number; backwards: boolean } | null>(null);
  const previousLayout = useRef<{ columns: number; pitch: number } | null>(null);
  const [focusedKey, setFocusedKey] = useState<string>();
  const [{ viewportHeight, columns, rowHeight, gap }, setLayout] = useState(INITIAL_LAYOUT);
  const [scrollTop, setScrollTop] = useState(0);
  const rowPitch = rowHeight + gap;
  const rowCount = Math.ceil(items.length / columns);
  const firstRow = Math.max(0, Math.floor(scrollTop / rowPitch) - OVERSCAN_ROWS);
  const start = Math.min(Math.max(0, rowCount - 1), firstRow);
  const end = Math.min(
    rowCount,
    Math.ceil((scrollTop + viewportHeight) / rowPitch) + OVERSCAN_ROWS,
  );
  const focusedIndex = useMemo(
    () =>
      focusedKey === undefined
        ? -1
        : items.findIndex((item) => assetLibraryItemKey(item) === focusedKey),
    [focusedKey, items],
  );
  const focusedRow = focusedIndex < 0 ? -1 : Math.floor(focusedIndex / columns);

  useLayoutEffect(() => {
    const viewport = viewportRef.current;
    if (viewport === null) return;
    viewport.scrollTop = 0;
    setScrollTop(0);
  }, [resetKey]);

  useLayoutEffect(() => {
    const viewport = viewportRef.current;
    const list = listRef.current;
    if (viewport === null || list === null) return;
    const measure = () => {
      if (viewport.clientHeight === 0 || viewport.clientWidth === 0) return;
      const style = window.getComputedStyle(list);
      const card = list.querySelector<HTMLElement>(CARD_SELECTOR);
      const next = {
        viewportHeight: viewport.clientHeight,
        columns: style.gridTemplateColumns.trim().split(/\s+/u).length,
        rowHeight: card?.getBoundingClientRect().height || INITIAL_LAYOUT.rowHeight,
        gap: Number.parseFloat(style.rowGap) || 0,
      };
      setLayout((current) =>
        current.viewportHeight === next.viewportHeight &&
        current.columns === next.columns &&
        current.rowHeight === next.rowHeight &&
        current.gap === next.gap
          ? current
          : next,
      );
      setScrollTop(viewport.scrollTop);
    };
    const observer =
      typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(measure);
    observer?.observe(viewport);
    observer?.observe(list);
    measure();
    return () => observer?.disconnect();
  }, [viewMode]);

  useLayoutEffect(() => {
    const previous = previousLayout.current;
    previousLayout.current = { columns, pitch: rowPitch };
    const viewport = viewportRef.current;
    if (previous === null || viewport === null || viewport.scrollTop === 0) return;
    const topRow = Math.floor(viewport.scrollTop / previous.pitch);
    const anchorIndex = topRow * previous.columns;
    const offsetWithinRow = (viewport.scrollTop % previous.pitch) / previous.pitch;
    viewport.scrollTop = (Math.floor(anchorIndex / columns) + offsetWithinRow) * rowPitch;
    setScrollTop(viewport.scrollTop);
  }, [columns, rowPitch]);

  useLayoutEffect(() => {
    const next = pendingFocus.current;
    if (next === null) return;
    const card = listRef.current?.querySelector<HTMLElement>(`[data-asset-index="${next.index}"]`);
    if (!card) return;
    pendingFocus.current = null;
    const focusables = cardFocusables(card);
    (focusables[next.backwards ? focusables.length - 1 : 0] ?? card).focus();
  });

  function handleFocus(event: FocusEvent<HTMLUListElement>) {
    const card = (event.target as HTMLElement).closest<HTMLElement>(CARD_SELECTOR);
    const item = items[Number(card?.dataset.assetIndex)];
    setFocusedKey(item === undefined ? undefined : assetLibraryItemKey(item));
  }

  function handleTab(event: KeyboardEvent<HTMLUListElement>) {
    if (event.key !== 'Tab' || event.altKey || event.ctrlKey || event.metaKey) return;
    const active = event.target as HTMLElement;
    const card = active.closest<HTMLElement>(CARD_SELECTOR);
    if (!card) return;
    const focusables = cardFocusables(card);
    const backwards = event.shiftKey;
    const edge = focusables[backwards ? 0 : focusables.length - 1] ?? card;
    if (active !== edge) return;
    const index = Number(card.dataset.assetIndex) + (backwards ? -1 : 1);
    if (index < 0 || index >= items.length) return;
    if (event.currentTarget.querySelector(`[data-asset-index="${index}"]`)) return;
    const viewport = viewportRef.current;
    if (viewport === null) return;
    event.preventDefault();
    pendingFocus.current = { index, backwards };
    viewport.scrollTop = Math.floor(index / columns) * rowPitch;
    setScrollTop(viewport.scrollTop);
  }

  // Keep the focused row mounted during pointer scrolling without mounting the intervening rows.
  const rows: readonly (readonly [number, number])[] =
    focusedRow < 0 || (focusedRow >= start && focusedRow < end)
      ? [[start, end]]
      : focusedRow < start
        ? [
            [focusedRow, focusedRow + 1],
            [start, end],
          ]
        : [
            [start, end],
            [focusedRow, focusedRow + 1],
          ];
  const cards: ReactNode[] = [];
  function addSpacer(from: number, to: number) {
    if (from >= to) return;
    cards.push(
      <li
        key={`spacer-${from}`}
        aria-hidden="true"
        role="presentation"
        className="asset-grid-spacer"
        style={{ height: (to - from) * rowPitch - gap }}
      />,
    );
  }
  let previousEnd = 0;
  for (const [from, to] of rows) {
    addSpacer(previousEnd, from);
    for (let index = from * columns; index < Math.min(to * columns, items.length); index++) {
      const item = items[index];
      if (item !== undefined) cards.push(renderItem(item, index));
    }
    previousEnd = to;
  }
  addSpacer(previousEnd, rowCount);

  return (
    <div
      ref={viewportRef}
      className="asset-grid-viewport"
      role="region"
      aria-label="Local media library"
      tabIndex={0}
      onScroll={(event) => setScrollTop(event.currentTarget.scrollTop)}
    >
      <ul
        ref={listRef}
        className={`asset-grid asset-grid--virtual asset-grid--${viewMode}`}
        role="list"
        aria-label="Assets"
        onFocusCapture={handleFocus}
        onBlurCapture={(event) => {
          if (!event.currentTarget.contains(event.relatedTarget)) setFocusedKey(undefined);
        }}
        onKeyDown={handleTab}
      >
        {cards}
      </ul>
    </div>
  );
}
