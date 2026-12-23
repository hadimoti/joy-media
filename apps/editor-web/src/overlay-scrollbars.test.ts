// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { installGlobalOverlayScrollbars } from './overlay-scrollbars.js';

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
});
