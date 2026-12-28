/**
 * Global smooth-fading overlay pill scrollbars (`#4`).
 *
 * Replaces all native OS scrollbars (no arrows, no reserved gutter, zero layout shift)
 * with a single `position: fixed` GPU-composited overlay layer that automatically
 * tracks any hovered or actively scrolled element across the entire app — including
 * Projects hub, Create sub-panels, Timeline, Jobs, Enhance, 3D Scene, Audio Mixer,
 * Joy Code transcript, textareas, and Settings dialogs — with zero wrapper changes.
 */

const MIN_AXIS_SIZE_PX = 48;
const MIN_THUMB_SIZE_PX = 28;
const TRACK_INSET_PX = 3;
const CORNER_CLEARANCE_PX = 9;
const SCROLL_LINGER_MS = 900;
const FADE_OUT_CLEANUP_MS = 380;
const SCROLL_OVERFLOW_PATTERN = /(auto|scroll|overlay)/;
const EXCLUDED_SELECTOR =
  '.joy-panel-tabs, .text-category-row, .panel-pill-strip, .app-menubar, .header-group, .joy-overlay-scrollbar-layer, [data-no-overlay-scrollbar]';

type Axis = 'x' | 'y';

interface AxisState {
  readonly track: HTMLDivElement;
  readonly thumb: HTMLDivElement;
  visible: boolean;
  maxScroll: number;
  trackLength: number;
  thumbSize: number;
  thumbOffset: number;
}

interface EntryLayoutCache {
  readonly canY: boolean;
  readonly canX: boolean;
  readonly clip: ClipRect | undefined;
  readonly rectLeft: number;
  readonly rectTop: number;
  readonly clientWidth: number;
  readonly clientHeight: number;
  readonly scrollWidth: number;
  readonly scrollHeight: number;
  readonly insetLeft: number;
  readonly topModal: HTMLElement | undefined;
  readonly measuredAtMs: number;
}

interface Entry {
  readonly element: HTMLElement;
  readonly y: AxisState;
  readonly x: AxisState;
  hovered: boolean;
  scrolling: boolean;
  draggingAxis: Axis | undefined;
  hideTimer: number | undefined;
  removeTimer: number | undefined;
  layoutCache: EntryLayoutCache | undefined;
}

interface DragState {
  readonly entry: Entry;
  readonly axis: Axis;
  readonly pointerId: number;
  readonly startClient: number;
  readonly startScroll: number;
  readonly maxScroll: number;
  readonly maxTravel: number;
}

interface ClipRect {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

function createAxisElements(doc: Document, axis: Axis): AxisState {
  const track = doc.createElement('div');
  track.className = `joy-overlay-sb joy-overlay-sb--${axis}`;
  track.dataset['axis'] = axis;
  const thumb = doc.createElement('div');
  thumb.className = 'joy-overlay-sb-thumb';
  track.appendChild(thumb);
  return {
    track,
    thumb,
    visible: false,
    maxScroll: 0,
    trackLength: 0,
    thumbSize: 0,
    thumbOffset: 0,
  };
}

function isModalElement(el: Element): boolean {
  if (el.getAttribute('aria-modal') === 'true') return true;
  if (el.tagName === 'DIALOG' && el.hasAttribute('open')) return true;
  return false;
}

function getTopModal(doc: Document): HTMLElement | undefined {
  const modals = doc.querySelectorAll<HTMLElement>('[aria-modal="true"], dialog[open]');
  for (let i = modals.length - 1; i >= 0; i -= 1) {
    const candidate = modals[i]!;
    if (candidate.isConnected && isModalElement(candidate)) {
      const style = doc.defaultView?.getComputedStyle(candidate);
      if (style && style.display !== 'none' && style.visibility !== 'hidden') {
        return candidate;
      }
    }
  }
  return undefined;
}

function isExcluded(el: HTMLElement): boolean {
  if (el.matches(EXCLUDED_SELECTOR)) return true;
  if (el.closest('.joy-overlay-scrollbar-layer')) return true;
  return false;
}

function readAxisInsetStartPx(el: HTMLElement, axis: Axis): number {
  if (axis !== 'x') return 0;
  const raw = el.dataset['overlayScrollbarInsetLeft'];
  if (raw === undefined) return 0;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed > 0 ? Math.round(parsed) : 0;
}

function isScrollableOnAxis(el: HTMLElement, win: Window, axis: Axis): boolean {
  const style = win.getComputedStyle(el);
  if (style.display === 'none' || style.visibility === 'hidden') return false;
  if (axis === 'y') {
    const overflows =
      el === el.ownerDocument.documentElement || el === el.ownerDocument.body
        ? style.overflowY !== 'hidden' && style.overflowY !== 'clip'
        : SCROLL_OVERFLOW_PATTERN.test(style.overflowY);
    return (
      overflows && el.clientHeight >= MIN_AXIS_SIZE_PX && el.scrollHeight > el.clientHeight + 2
    );
  }
  const overflows =
    el === el.ownerDocument.documentElement || el === el.ownerDocument.body
      ? style.overflowX !== 'hidden' && style.overflowX !== 'clip'
      : SCROLL_OVERFLOW_PATTERN.test(style.overflowX);
  return overflows && el.clientWidth >= MIN_AXIS_SIZE_PX && el.scrollWidth > el.clientWidth + 2;
}

function getVisibleClipRect(el: HTMLElement, win: Window): ClipRect | undefined {
  const doc = el.ownerDocument;
  const isRoot = el === doc.documentElement || el === doc.body;
  const rect = isRoot
    ? { left: 0, top: 0, right: win.innerWidth, bottom: win.innerHeight }
    : (() => {
        const raw = el.getBoundingClientRect();
        return {
          left: raw.left + el.clientLeft,
          top: raw.top + el.clientTop,
          right: raw.left + el.clientLeft + el.clientWidth,
          bottom: raw.top + el.clientTop + el.clientHeight,
        };
      })();

  if (rect.right <= rect.left || rect.bottom <= rect.top) return undefined;

  let left = Math.max(0, rect.left);
  let top = Math.max(0, rect.top);
  let right = Math.min(win.innerWidth, rect.right);
  let bottom = Math.min(win.innerHeight, rect.bottom);

  if (!isRoot) {
    let parent = el.parentElement;
    while (parent && parent !== doc.body && parent !== doc.documentElement) {
      const style = win.getComputedStyle(parent);
      const clipsX = /(hidden|clip|auto|scroll|overlay)/.test(style.overflowX);
      const clipsY = /(hidden|clip|auto|scroll|overlay)/.test(style.overflowY);
      if (clipsX || clipsY) {
        const pRect = parent.getBoundingClientRect();
        if (clipsX) {
          left = Math.max(left, pRect.left + parent.clientLeft);
          right = Math.min(right, pRect.left + parent.clientLeft + parent.clientWidth);
        }
        if (clipsY) {
          top = Math.max(top, pRect.top + parent.clientTop);
          bottom = Math.min(bottom, pRect.top + parent.clientTop + parent.clientHeight);
        }
      }
      parent = parent.parentElement;
    }
  }

  if (right - left < 24 || bottom - top < 24) return undefined;
  return { left, top, right, bottom };
}

function resolveScrollElement(doc: Document, target: EventTarget | null): HTMLElement | undefined {
  if (target === doc || target === doc.defaultView) {
    const se = doc.scrollingElement;
    return se instanceof HTMLElement ? se : doc.documentElement;
  }
  return target instanceof HTMLElement ? target : undefined;
}

export function installGlobalOverlayScrollbars(doc: Document = document): () => void {
  const win = doc.defaultView;
  if (!win || doc.querySelector('.joy-overlay-scrollbar-layer')) {
    return () => undefined;
  }

  const layer = doc.createElement('div');
  layer.className = 'joy-overlay-scrollbar-layer';
  layer.setAttribute('aria-hidden', 'true');
  layer.dataset['joyOverlayScrollbars'] = 'true';
  (doc.body ?? doc.documentElement).appendChild(layer);

  const entries = new Map<HTMLElement, Entry>();
  let drag: DragState | undefined;
  let rafId = 0;
  let lastPointerTarget: EventTarget | null = null;
  let pendingHoverTarget: EventTarget | null | undefined;
  let pendingWheelTarget: EventTarget | null | undefined;
  let disposed = false;

  const resizeObserver =
    typeof ResizeObserver === 'function'
      ? new ResizeObserver((observed) => {
          for (const item of observed) {
            if (item.target instanceof HTMLElement) {
              const entry = entries.get(item.target);
              if (entry !== undefined) entry.layoutCache = undefined;
            }
          }
          scheduleSync();
        })
      : undefined;

  const setAxisVisible = (axis: AxisState, visible: boolean) => {
    if (axis.visible === visible) return;
    axis.visible = visible;
    axis.track.classList.toggle('is-visible', visible);
  };

  const removeEntry = (entry: Entry) => {
    if (entry.hideTimer !== undefined) {
      win.clearTimeout(entry.hideTimer);
      entry.hideTimer = undefined;
    }
    if (entry.removeTimer !== undefined) {
      win.clearTimeout(entry.removeTimer);
      entry.removeTimer = undefined;
    }
    if (drag?.entry === entry) {
      drag = undefined;
    }
    resizeObserver?.unobserve(entry.element);
    entry.y.track.remove();
    entry.x.track.remove();
    entries.delete(entry.element);
  };

  const cancelRemoveTimer = (entry: Entry) => {
    if (entry.removeTimer !== undefined) {
      win.clearTimeout(entry.removeTimer);
      entry.removeTimer = undefined;
    }
  };

  const scheduleRemoveAfterFade = (entry: Entry) => {
    if (entry.removeTimer !== undefined) return;
    entry.removeTimer = win.setTimeout(() => {
      entry.removeTimer = undefined;
      if (
        !entry.hovered &&
        !entry.scrolling &&
        entry.draggingAxis === undefined &&
        !entry.y.visible &&
        !entry.x.visible
      ) {
        removeEntry(entry);
      }
    }, FADE_OUT_CLEANUP_MS);
  };

  const attachTrackListeners = (entry: Entry, axis: Axis) => {
    const state = axis === 'y' ? entry.y : entry.x;

    state.track.addEventListener('pointerdown', (event: PointerEvent) => {
      if (event.button !== 0 || !state.visible) return;
      event.preventDefault();
      event.stopPropagation();

      const el = entry.element;
      const isThumb = event.target === state.thumb;
      const maxScroll = state.maxScroll;
      const maxTravel = Math.max(1, state.trackLength - state.thumbSize);

      if (!isThumb) {
        const trackRect = state.track.getBoundingClientRect();
        const clickPos =
          axis === 'y' ? event.clientY - trackRect.top : event.clientX - trackRect.left;
        const desiredThumbOffset = Math.max(0, Math.min(maxTravel, clickPos - state.thumbSize / 2));
        const nextScroll = (desiredThumbOffset / maxTravel) * maxScroll;
        if (axis === 'y') el.scrollTop = nextScroll;
        else el.scrollLeft = nextScroll;
      }

      entry.draggingAxis = axis;
      state.track.classList.add('is-dragging');
      try {
        state.track.setPointerCapture(event.pointerId);
      } catch {
        // Synthetic pointer events in tests may not support capture.
      }
      drag = {
        entry,
        axis,
        pointerId: event.pointerId,
        startClient: axis === 'y' ? event.clientY : event.clientX,
        startScroll: axis === 'y' ? el.scrollTop : el.scrollLeft,
        maxScroll,
        maxTravel,
      };
      scheduleSync();
    });

    state.track.addEventListener('pointermove', (event: PointerEvent) => {
      if (
        !drag ||
        drag.entry !== entry ||
        drag.axis !== axis ||
        drag.pointerId !== event.pointerId
      ) {
        return;
      }
      event.preventDefault();
      const el = entry.element;
      const liveMaxScroll = Math.max(
        1,
        axis === 'y' ? el.scrollHeight - el.clientHeight : el.scrollWidth - el.clientWidth,
      );
      const liveMaxTravel =
        state.trackLength > 0 ? Math.max(1, state.trackLength - state.thumbSize) : drag.maxTravel;
      const delta = (axis === 'y' ? event.clientY : event.clientX) - drag.startClient;
      const next = Math.max(
        0,
        Math.min(liveMaxScroll, drag.startScroll + (delta / liveMaxTravel) * liveMaxScroll),
      );
      if (axis === 'y') el.scrollTop = next;
      else el.scrollLeft = next;
      const actualScroll = axis === 'y' ? el.scrollTop : el.scrollLeft;
      const dpr = Math.max(1, win.devicePixelRatio || 1);
      const actualMaxTravel = Math.max(0, state.trackLength - state.thumbSize);
      const ratio = Math.max(0, Math.min(1, actualScroll / liveMaxScroll));
      const thumbOffset = Math.round(ratio * actualMaxTravel * dpr) / dpr;
      state.maxScroll = liveMaxScroll;
      state.thumbOffset = thumbOffset;
      state.thumb.style.transform =
        axis === 'y'
          ? `translate3d(0, ${thumbOffset}px, 0)`
          : `translate3d(${thumbOffset}px, 0, 0)`;
      scheduleSync();
    });

    const endDrag = (event: PointerEvent) => {
      if (
        !drag ||
        drag.entry !== entry ||
        drag.axis !== axis ||
        drag.pointerId !== event.pointerId
      ) {
        return;
      }
      try {
        state.track.releasePointerCapture(event.pointerId);
      } catch {
        // Ignore if capture was already released.
      }
      state.track.classList.remove('is-dragging');
      entry.draggingAxis = undefined;
      drag = undefined;
      scheduleSync();
    };

    state.track.addEventListener('pointerup', endDrag);
    state.track.addEventListener('pointercancel', endDrag);
  };

  const getOrCreateEntry = (el: HTMLElement): Entry => {
    const existing = entries.get(el);
    if (existing) return existing;
    const entry: Entry = {
      element: el,
      y: createAxisElements(doc, 'y'),
      x: createAxisElements(doc, 'x'),
      hovered: false,
      scrolling: false,
      draggingAxis: undefined,
      hideTimer: undefined,
      removeTimer: undefined,
      layoutCache: undefined,
    };
    attachTrackListeners(entry, 'y');
    attachTrackListeners(entry, 'x');
    layer.appendChild(entry.y.track);
    layer.appendChild(entry.x.track);
    resizeObserver?.observe(el);
    entries.set(el, entry);
    return entry;
  };

  const bumpScrolling = (entry: Entry) => {
    entry.scrolling = true;
    if (entry.hideTimer !== undefined) {
      win.clearTimeout(entry.hideTimer);
    }
    entry.hideTimer = win.setTimeout(() => {
      entry.hideTimer = undefined;
      entry.scrolling = false;
      scheduleSync();
    }, SCROLL_LINGER_MS);
  };

  const findActiveEntryForTarget = (target: EventTarget | null): Entry | undefined => {
    if (!(target instanceof Node)) return undefined;
    let current: HTMLElement | null = target instanceof HTMLElement ? target : target.parentElement;
    while (current) {
      const existing = entries.get(current);
      if (
        existing !== undefined &&
        (existing.hovered || existing.scrolling || existing.draggingAxis !== undefined)
      ) {
        return existing;
      }
      current = current.parentElement;
    }
    return undefined;
  };

  const syncAll = () => {
    rafId = 0;
    if (disposed) return;

    if (pendingHoverTarget !== undefined) {
      const target = pendingHoverTarget;
      pendingHoverTarget = undefined;
      updateHoveredChain(target);
    }
    if (pendingWheelTarget !== undefined) {
      const target = pendingWheelTarget;
      pendingWheelTarget = undefined;
      if (target instanceof Node) {
        let current: HTMLElement | null =
          target instanceof HTMLElement ? target : target.parentElement;
        while (current) {
          if (!isExcluded(current)) {
            if (
              entries.has(current) ||
              isScrollableOnAxis(current, win, 'y') ||
              isScrollableOnAxis(current, win, 'x')
            ) {
              bumpScrolling(getOrCreateEntry(current));
            }
          }
          current = current.parentElement;
        }
      }
    }

    const topModal = getTopModal(doc);
    const nowMs = typeof performance !== 'undefined' ? performance.now() : Date.now();

    for (const entry of Array.from(entries.values())) {
      const el = entry.element;
      if (!el.isConnected || isExcluded(el)) {
        removeEntry(entry);
        continue;
      }

      const isRoot = el === doc.documentElement || el === doc.body;
      const rawRect = isRoot ? undefined : el.getBoundingClientRect();
      const rectLeft = rawRect === undefined ? 0 : rawRect.left;
      const rectTop = rawRect === undefined ? 0 : rawRect.top;
      const rawInsetLeft = readAxisInsetStartPx(el, 'x');
      const cached = entry.layoutCache;
      const geometryReusable =
        cached !== undefined &&
        cached.topModal === topModal &&
        cached.rectLeft === rectLeft &&
        cached.rectTop === rectTop &&
        cached.clientWidth === el.clientWidth &&
        cached.clientHeight === el.clientHeight &&
        cached.insetLeft === rawInsetLeft &&
        (entry.draggingAxis !== undefined || nowMs - cached.measuredAtMs < 250);
      const cacheReusable =
        geometryReusable &&
        cached.scrollWidth === el.scrollWidth &&
        cached.scrollHeight === el.scrollHeight;

      let canY: boolean;
      let canX: boolean;
      let clip: ClipRect | undefined;
      if (cacheReusable) {
        canY = cached.canY;
        canX = cached.canX;
        clip = cached.clip;
      } else {
        const blockedByModal = topModal !== undefined && !topModal.contains(el);
        canY = !blockedByModal && isScrollableOnAxis(el, win, 'y');
        canX = !blockedByModal && isScrollableOnAxis(el, win, 'x');
        clip =
          canY || canX
            ? geometryReusable && cached.clip !== undefined
              ? cached.clip
              : getVisibleClipRect(el, win)
            : undefined;
        entry.layoutCache = {
          canY,
          canX,
          clip,
          rectLeft,
          rectTop,
          clientWidth: el.clientWidth,
          clientHeight: el.clientHeight,
          scrollWidth: el.scrollWidth,
          scrollHeight: el.scrollHeight,
          insetLeft: rawInsetLeft,
          topModal,
          measuredAtMs: nowMs,
        };
      }

      if (!canY && !canX) {
        setAxisVisible(entry.y, false);
        setAxisVisible(entry.x, false);
        if (!entry.hovered && !entry.scrolling && entry.draggingAxis === undefined) {
          removeEntry(entry);
        }
        continue;
      }

      if (!clip) {
        setAxisVisible(entry.y, false);
        setAxisVisible(entry.x, false);
        continue;
      }

      const wantVisible = entry.hovered || entry.scrolling || entry.draggingAxis !== undefined;
      const scrollTop = isRoot ? win.scrollY : el.scrollTop;
      const scrollLeft = isRoot ? win.scrollX : el.scrollLeft;
      const dpr = Math.max(1, win.devicePixelRatio || 1);

      if (canY) {
        const trackTop = clip.top + TRACK_INSET_PX;
        const cornerGap = canX ? CORNER_CLEARANCE_PX : TRACK_INSET_PX;
        const trackLength = Math.max(0, clip.bottom - cornerGap - trackTop);
        const maxScroll = Math.max(1, el.scrollHeight - el.clientHeight);
        const thumbSize = Math.min(
          trackLength,
          Math.max(
            MIN_THUMB_SIZE_PX,
            Math.round((el.clientHeight / el.scrollHeight) * trackLength),
          ),
        );
        const maxTravel = Math.max(0, trackLength - thumbSize);
        const ratio = Math.max(0, Math.min(1, scrollTop / maxScroll));
        const thumbOffset = Math.round(ratio * maxTravel * dpr) / dpr;

        entry.y.maxScroll = maxScroll;
        entry.y.trackLength = trackLength;
        entry.y.thumbSize = thumbSize;
        entry.y.thumbOffset = thumbOffset;
        entry.y.track.style.transform = `translate3d(${Math.round(clip.right - 12)}px, ${Math.round(trackTop)}px, 0)`;
        entry.y.track.style.height = `${Math.round(trackLength)}px`;
        entry.y.thumb.style.height = `${Math.round(thumbSize)}px`;
        entry.y.thumb.style.transform = `translate3d(0, ${thumbOffset}px, 0)`;
        setAxisVisible(entry.y, wantVisible && trackLength >= MIN_THUMB_SIZE_PX);
      } else {
        setAxisVisible(entry.y, false);
      }

      if (canX) {
        const maxInset = Math.max(0, clip.right - clip.left - MIN_AXIS_SIZE_PX);
        const insetLeft = Math.min(maxInset, readAxisInsetStartPx(el, 'x'));
        const trackLeft = clip.left + insetLeft + TRACK_INSET_PX;
        const cornerGap = canY ? CORNER_CLEARANCE_PX : TRACK_INSET_PX;
        const trackLength = Math.max(0, clip.right - cornerGap - trackLeft);
        const maxScroll = Math.max(1, el.scrollWidth - el.clientWidth);
        const viewSpan = Math.max(1, el.clientWidth - insetLeft);
        const contentSpan = Math.max(viewSpan, el.scrollWidth - insetLeft);
        const thumbSize = Math.min(
          trackLength,
          Math.max(MIN_THUMB_SIZE_PX, Math.round((viewSpan / contentSpan) * trackLength)),
        );
        const maxTravel = Math.max(0, trackLength - thumbSize);
        const ratio = Math.max(0, Math.min(1, scrollLeft / maxScroll));
        const thumbOffset = Math.round(ratio * maxTravel * dpr) / dpr;

        entry.x.maxScroll = maxScroll;
        entry.x.trackLength = trackLength;
        entry.x.thumbSize = thumbSize;
        entry.x.thumbOffset = thumbOffset;
        entry.x.track.style.transform = `translate3d(${Math.round(trackLeft)}px, ${Math.round(clip.bottom - 12)}px, 0)`;
        entry.x.track.style.width = `${Math.round(trackLength)}px`;
        entry.x.thumb.style.width = `${Math.round(thumbSize)}px`;
        entry.x.thumb.style.transform = `translate3d(${thumbOffset}px, 0, 0)`;
        setAxisVisible(entry.x, wantVisible && trackLength >= MIN_THUMB_SIZE_PX);
      } else {
        setAxisVisible(entry.x, false);
      }

      if (wantVisible) {
        cancelRemoveTimer(entry);
      } else if (!entry.y.visible && !entry.x.visible) {
        if (entry.hideTimer === undefined && entry.draggingAxis === undefined) {
          scheduleRemoveAfterFade(entry);
        }
      }
    }
  };

  function scheduleSync() {
    if (disposed || rafId !== 0) return;
    rafId = -1;
    const id = win!.requestAnimationFrame(syncAll);
    if (rafId === -1) rafId = id;
  }

  const updateHoveredChain = (target: EventTarget | null) => {
    lastPointerTarget = target;
    const hoveredSet = new Set<HTMLElement>();
    const topModal = getTopModal(doc);

    if (target instanceof Node) {
      if (layer.contains(target)) {
        for (const entry of entries.values()) {
          if (entry.x.track.contains(target) || entry.y.track.contains(target)) {
            let current: HTMLElement | null = entry.element;
            while (current) {
              if (
                !isExcluded(current) &&
                (topModal === undefined || topModal.contains(current)) &&
                (current === entry.element ||
                  entries.has(current) ||
                  isScrollableOnAxis(current, win, 'y') ||
                  isScrollableOnAxis(current, win, 'x'))
              ) {
                hoveredSet.add(current);
              }
              current = current.parentElement;
            }
          }
        }
      } else {
        let current: HTMLElement | null =
          target instanceof HTMLElement ? target : target.parentElement;
        while (current) {
          if (!isExcluded(current) && (topModal === undefined || topModal.contains(current))) {
            if (isScrollableOnAxis(current, win, 'y') || isScrollableOnAxis(current, win, 'x')) {
              hoveredSet.add(current);
            }
          }
          current = current.parentElement;
        }
      }
    }

    for (const el of hoveredSet) {
      const entry = getOrCreateEntry(el);
      entry.hovered = true;
    }
    for (const entry of entries.values()) {
      if (!hoveredSet.has(entry.element) && entry.draggingAxis === undefined) {
        entry.hovered = false;
      }
    }
  };

  const onPointerMove = (event: PointerEvent) => {
    if (drag || event.target === lastPointerTarget) return;
    lastPointerTarget = event.target;
    pendingHoverTarget = event.target;
    scheduleSync();
  };

  const onPointerLeave = () => {
    if (drag) return;
    lastPointerTarget = null;
    pendingHoverTarget = undefined;
    for (const entry of entries.values()) {
      if (entry.draggingAxis === undefined) {
        entry.hovered = false;
      }
    }
    scheduleSync();
  };

  const onScroll = (event: Event) => {
    const el = resolveScrollElement(doc, event.target);
    if (!el || isExcluded(el)) return;
    for (const other of entries.values()) {
      if (other.element !== el && el.contains(other.element)) {
        other.layoutCache = undefined;
      }
    }
    const existing = entries.get(el);
    if (existing !== undefined) {
      bumpScrolling(existing);
      scheduleSync();
      return;
    }
    if (!isScrollableOnAxis(el, win, 'y') && !isScrollableOnAxis(el, win, 'x')) return;
    const entry = getOrCreateEntry(el);
    bumpScrolling(entry);
    scheduleSync();
  };

  const onWheel = (event: WheelEvent) => {
    const active = findActiveEntryForTarget(event.target);
    if (active !== undefined) {
      bumpScrolling(active);
      scheduleSync();
      return;
    }
    pendingHoverTarget = event.target;
    pendingWheelTarget = event.target;
    scheduleSync();
  };

  const onResize = () => {
    for (const entry of entries.values()) {
      entry.layoutCache = undefined;
    }
    if (lastPointerTarget !== null) {
      updateHoveredChain(lastPointerTarget);
    }
    scheduleSync();
  };

  doc.addEventListener('pointermove', onPointerMove, { capture: true, passive: true });
  doc.documentElement.addEventListener('pointerleave', onPointerLeave, { passive: true });
  doc.addEventListener('scroll', onScroll, { capture: true, passive: true });
  doc.addEventListener('wheel', onWheel, { capture: true, passive: true });
  win.addEventListener('resize', onResize, { passive: true });

  return () => {
    disposed = true;
    if (rafId !== 0) {
      win.cancelAnimationFrame(rafId);
      rafId = 0;
    }
    doc.removeEventListener('pointermove', onPointerMove, { capture: true });
    doc.documentElement.removeEventListener('pointerleave', onPointerLeave);
    doc.removeEventListener('scroll', onScroll, { capture: true });
    doc.removeEventListener('wheel', onWheel, { capture: true });
    win.removeEventListener('resize', onResize);
    resizeObserver?.disconnect();
    for (const entry of Array.from(entries.values())) {
      removeEntry(entry);
    }
    layer.remove();
  };
}
