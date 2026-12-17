import { useLayoutEffect, useRef } from 'react';

/**
 * Animated subtle-yellow rounded frame stroke that glides smoothly between active
 * `[role="tab"][aria-selected="true"]` buttons inside its parent `[role="tablist"]`.
 *
 * Mount as a direct child of any `position: relative` tablist container.
 * Uses `offsetLeft`/`offsetTop`/`offsetWidth`/`offsetHeight` so it tracks accurately
 * even inside horizontally scrolled strips, snaps without animation on initial mount
 * or container resize, and respects `prefers-reduced-motion: reduce`.
 */
export function SlidingTabFrame({
  activeKey,
}: {
  readonly activeKey?: string | number | undefined;
}) {
  const frameRef = useRef<HTMLSpanElement>(null);
  const measuredOnceRef = useRef(false);

  useLayoutEffect(() => {
    const frame = frameRef.current;
    const container = frame?.parentElement;
    if (frame === null || container === null || container === undefined) return;

    let rafId = 0;

    const update = (animate: boolean) => {
      const active = container.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]');
      if (active === null || active.offsetWidth === 0 || active.offsetHeight === 0) {
        frame.classList.remove('is-ready');
        container.classList.remove('has-sliding-frame');
        return;
      }

      if (!animate) {
        frame.classList.remove('is-animated');
      } else if (measuredOnceRef.current) {
        frame.classList.add('is-animated');
      }

      frame.style.transform = `translate3d(${active.offsetLeft}px, ${active.offsetTop}px, 0)`;
      frame.style.width = `${active.offsetWidth}px`;
      frame.style.height = `${active.offsetHeight}px`;
      frame.classList.add('is-ready');
      container.classList.add('has-sliding-frame');

      if (!measuredOnceRef.current) {
        measuredOnceRef.current = true;
        if (typeof requestAnimationFrame === 'function') {
          rafId = requestAnimationFrame(() => {
            if (frameRef.current === frame) frame.classList.add('is-animated');
          });
        }
      }
    };

    update(measuredOnceRef.current);

    let ro: ResizeObserver | undefined;
    if (typeof ResizeObserver !== 'undefined') {
      ro = new ResizeObserver(() => update(false));
      ro.observe(container);
      const active = container.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]');
      if (active !== null) ro.observe(active);
    }

    return () => {
      if (rafId !== 0 && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(rafId);
      ro?.disconnect();
    };
  }, [activeKey]);

  return <span ref={frameRef} className="joy-tab-sliding-frame" aria-hidden="true" />;
}
