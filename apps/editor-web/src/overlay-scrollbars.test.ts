// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { installGlobalOverlayScrollbars } from './overlay-scrollbars.js';

const overlayScrollbarCssName = './overlay-scrollbars.css';
const overlayScrollbarCss = readFileSync(
  fileURLToPath(new URL(overlayScrollbarCssName, import.meta.url)),
  'utf8',
);

function defineBox(
  el: HTMLElement,
  dims: {
    left?: number;
    top?: number;
    width: number;
    height: number;
    scrollWidth?: number;
    scrollHeight?: number;
  },
) {
  Object.defineProperty(el, 'clientWidth', { configurable: true, value: dims.width });
  Object.defineProperty(el, 'clientHeight', { configurable: true, value: dims.height });
  Object.defineProperty(el, 'scrollWidth', {
    configurable: true,
    value: dims.scrollWidth ?? dims.width,
  });
  Object.defineProperty(el, 'scrollHeight', {
    configurable: true,
    value: dims.scrollHeight ?? dims.height,
  });
  Object.defineProperty(el, 'clientLeft', { configurable: true, value: 0 });
  Object.defineProperty(el, 'clientTop', { configurable: true, value: 0 });
  el.getBoundingClientRect = () =>
    ({
      left: dims.left ?? 0,
      top: dims.top ?? 0,
      width: dims.width,
      height: dims.height,
      right: (dims.left ?? 0) + dims.width,
      bottom: (dims.top ?? 0) + dims.height,
      x: dims.left ?? 0,
      y: dims.top ?? 0,
      toJSON: () => ({}),
    }) as DOMRect;
}

describe('installGlobalOverlayScrollbars', () => {
  let dispose: (() => void) | undefined;

  afterEach(() => {
    dispose?.();
    dispose = undefined;
    document.body.innerHTML = '';
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('mounts once, reveals smooth overlay pill on hover, hides excluded tab strips, and disposes cleanly', () => {
    vi.useFakeTimers();
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => {
      cb(0);
      return 1;
    });
    vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(() => undefined);

    const panel = document.createElement('div');
    panel.style.overflowY = 'auto';
    defineBox(panel, { left: 0, top: 0, width: 320, height: 240, scrollHeight: 1200 });
    const child = document.createElement('div');
    panel.appendChild(child);

    const tabStrip = document.createElement('div');
    tabStrip.className = 'joy-panel-tabs';
    tabStrip.style.overflowX = 'auto';
    defineBox(tabStrip, { left: 0, top: 0, width: 200, height: 32, scrollWidth: 600 });

    document.body.append(panel, tabStrip);

    dispose = installGlobalOverlayScrollbars(document);
    const secondDispose = installGlobalOverlayScrollbars(document);
    expect(document.querySelectorAll('.joy-overlay-scrollbar-layer')).toHaveLength(1);
    secondDispose();

    // Hover over scrollable panel reveals vertical pill thumb.
    child.dispatchEvent(new MouseEvent('pointermove', { bubbles: true }));
    const yTrack = document.querySelector<HTMLDivElement>('.joy-overlay-sb--y');
    expect(yTrack?.classList.contains('is-visible')).toBe(true);

    // Moving pointer off removes .is-visible so CSS smoothly fades out, then cleans up DOM after fade.
    document.documentElement.dispatchEvent(new MouseEvent('pointerleave', { bubbles: false }));
    expect(document.querySelector('.joy-overlay-sb--y')?.classList.contains('is-visible')).toBe(
      false,
    );
    vi.advanceTimersByTime(420);
    expect(document.querySelector('.joy-overlay-sb--y')).toBeNull();

    // Excluded tab strip never spawns an overlay scrollbar.
    tabStrip.dispatchEvent(new MouseEvent('pointermove', { bubbles: true }));
    expect(document.querySelector('.joy-overlay-sb--x')).toBeNull();

    // Scroll event reveals pill, lingers briefly, fades out, and cleans up DOM.
    panel.dispatchEvent(new Event('scroll', { bubbles: false }));
    expect(document.querySelector('.joy-overlay-sb--y')?.classList.contains('is-visible')).toBe(
      true,
    );
    vi.advanceTimersByTime(1_000);
    expect(document.querySelector('.joy-overlay-sb--y')?.classList.contains('is-visible')).toBe(
      false,
    );
    vi.advanceTimersByTime(420);
    expect(document.querySelector('.joy-overlay-sb--y')).toBeNull();

    dispose();
    dispose = undefined;
    expect(document.querySelector('.joy-overlay-scrollbar-layer')).toBeNull();
  });

  it('hides background panel scrollbars while a modal dialog is open', () => {
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => {
      cb(0);
      return 1;
    });
    vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(() => undefined);

    const bgPanel = document.createElement('div');
    bgPanel.style.overflowY = 'auto';
    defineBox(bgPanel, { width: 320, height: 240, scrollHeight: 900 });
    const modal = document.createElement('div');
    modal.setAttribute('aria-modal', 'true');
    const modalBody = document.createElement('div');
    modalBody.style.overflowY = 'auto';
    defineBox(modalBody, { width: 500, height: 300, scrollHeight: 1000 });
    modal.appendChild(modalBody);
    document.body.append(bgPanel, modal);

    dispose = installGlobalOverlayScrollbars(document);

    bgPanel.dispatchEvent(new MouseEvent('pointermove', { bubbles: true }));
    expect(document.querySelector('.joy-overlay-sb--y')).toBeNull();

    modalBody.dispatchEvent(new MouseEvent('pointermove', { bubbles: true }));
    expect(document.querySelector('.joy-overlay-sb--y')?.classList.contains('is-visible')).toBe(
      true,
    );
  });

  it('insets horizontal scrollbar past sticky track headers, scales thumb by lane span, and locks thumb during drag without transition lag', () => {
    expect(overlayScrollbarCss).toMatch(
      /\.joy-overlay-sb\.is-dragging,\s*\.joy-overlay-sb\.is-dragging\s+\.joy-overlay-sb-thumb\s*\{\s*transition:\s*none\s*!important;/u,
    );

    vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => {
      cb(0);
      return 1;
    });
    vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(() => undefined);

    const frame = document.createElement('div');
    frame.className = 'timeline-tracks-frame';
    frame.style.overflow = 'hidden';
    defineBox(frame, { left: 10, top: 40, width: 992, height: 300 });

    const tracks = document.createElement('div');
    tracks.className = 'timeline-tracks';
    tracks.dataset['overlayScrollbarInsetLeft'] = '192';
    tracks.style.overflowX = 'auto';
    tracks.style.overflowY = 'auto';
    // Panel left = 10, width = 992 (192 gutter + 800 lane), scrollWidth = 1792 (192 gutter + 1600 lane), vertical also scrollable.
    defineBox(tracks, {
      left: 10,
      top: 40,
      width: 992,
      height: 300,
      scrollWidth: 1792,
      scrollHeight: 600,
    });
    frame.appendChild(tracks);
    document.body.appendChild(frame);

    dispose = installGlobalOverlayScrollbars(document);
    tracks.dispatchEvent(new MouseEvent('pointermove', { bubbles: true }));

    const xTrack = document.querySelector<HTMLDivElement>('.joy-overlay-sb--x')!;
    const xThumb = xTrack.querySelector<HTMLDivElement>('.joy-overlay-sb-thumb')!;
    expect(xTrack).not.toBeNull();
    expect(xTrack.classList.contains('is-visible')).toBe(true);
    expect(document.querySelectorAll('.joy-overlay-sb--x')).toHaveLength(1);

    // trackLeft = clip.left (10) + insetLeft (192) + TRACK_INSET_PX (3) = 205 (>= 10 + 192 + 3).
    expect(xTrack.style.transform).toBe('translate3d(205px, 328px, 0)');
    // trackLength = clip.right (1002) - CORNER_CLEARANCE_PX (9) - trackLeft (205) = 788.
    expect(xTrack.style.width).toBe('788px');
    // thumbSize uses (992 - 192) / (1792 - 192) = 800 / 1600 = 0.5 -> 394px (NOT 992/1792 * 788 = 436px).
    expect(xThumb.style.width).toBe('394px');

    // Dragging the thumb updates scrollLeft and thumb transform synchronously on pointermove.
    const down = new MouseEvent('pointerdown', {
      bubbles: true,
      cancelable: true,
      button: 0,
      clientX: 250,
    });
    Object.defineProperty(down, 'pointerId', { value: 11 });
    xThumb.dispatchEvent(down);
    expect(xTrack.classList.contains('is-dragging')).toBe(true);

    // Move halfway across maxTravel (788 - 394 = 394 -> +197px => scrollLeft = 400).
    const move = new MouseEvent('pointermove', {
      bubbles: true,
      cancelable: true,
      button: 0,
      clientX: 250 + 197,
    });
    Object.defineProperty(move, 'pointerId', { value: 11 });
    xTrack.dispatchEvent(move);
    expect(tracks.scrollLeft).toBeCloseTo(400, 3);
    expect(xThumb.style.transform).toBe('translate3d(197px, 0, 0)');

    const up = new MouseEvent('pointerup', {
      bubbles: true,
      cancelable: true,
      button: 0,
      clientX: 250 + 197,
    });
    Object.defineProperty(up, 'pointerId', { value: 11 });
    xTrack.dispatchEvent(up);
    expect(xTrack.classList.contains('is-dragging')).toBe(false);

    // Moving the pointer directly onto the overlay scrollbar track or thumb keeps hovered=true (zero hover flicker!)
    // AND creates 0 bogus Entry tracks for non-scrollable ancestors (.timeline-tracks-frame, body, html).
    xTrack.dispatchEvent(new MouseEvent('pointermove', { bubbles: true }));
    expect(xTrack.classList.contains('is-visible')).toBe(true);
    xThumb.dispatchEvent(new MouseEvent('pointermove', { bubbles: true }));
    expect(xTrack.classList.contains('is-visible')).toBe(true);
    expect(document.querySelectorAll('.joy-overlay-sb--x')).toHaveLength(1);
    expect(document.querySelectorAll('.joy-overlay-sb--y')).toHaveLength(1);

    // Consecutive scroll events reuse cached layout without re-walking getComputedStyle.
    const styleSpy = vi.spyOn(window, 'getComputedStyle');
    tracks.scrollLeft = 420;
    tracks.dispatchEvent(new Event('scroll', { bubbles: false }));
    tracks.scrollLeft = 460;
    tracks.dispatchEvent(new Event('scroll', { bubbles: false }));
    expect(styleSpy).not.toHaveBeenCalled();

    // Moving the scrollport on screen (e.g. splitter drag changing rect.top) invalidates layoutCache cleanly.
    defineBox(frame, { left: 10, top: 80, width: 992, height: 300 });
    defineBox(tracks, {
      left: 10,
      top: 80,
      width: 992,
      height: 300,
      scrollWidth: 1792,
      scrollHeight: 600,
    });
    tracks.scrollLeft = 480;
    tracks.dispatchEvent(new Event('scroll', { bubbles: false }));
    expect(xTrack.style.transform).toBe('translate3d(205px, 368px, 0)');
  });
});
