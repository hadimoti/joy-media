// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { describe, expect, it, vi } from 'vitest';
import { buildRulerTicks } from '@joy-media/timeline-engine';
import { TimelineRuler, TimelineTracksGrid, useDevicePixelRatio } from './TimelineRuler.js';
import {
  buildPrecisionRulerTicks,
  MIN_GRID_MINOR_LINE_SPACING_PX,
  type PrecisionRulerTick,
} from './timeline-ruler-scale.js';

describe('TimelineRuler & TimelineTracksGrid precision rendering', () => {
  it('uses transport shortcuts in the overview, exact frame stepping at detail scale, and monitor timecode aria-valuetext', async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    const container = document.createElement('div');
    const root = createRoot(container);
    const seek = vi.fn();
    const rate = { num: 30000, den: 1001 };

    const display = async (
      pixelsPerSecond: number,
      playheadUs: number,
      ticks = buildPrecisionRulerTicks({
        durationUs: 2_000_000,
        frameRate: rate,
        pixelsPerSecond,
        devicePixelRatio: 1,
      }),
    ) => {
      await act(async () =>
        root.render(
          <TimelineRuler
            durationUs={2_000_000}
            playheadUs={playheadUs}
            viewport={{ originUs: 0, pixelsPerSecond }}
            widthPx={2 * pixelsPerSecond}
            frameRate={rate}
            ticks={ticks}
            onSeek={seek}
          />,
        ),
      );
    };

    const press = (key: string, shiftKey = false) =>
      container
        .querySelector('[role=slider]')!
        .dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, key, shiftKey }));

    try {
      await display(24, 0);
      expect(container.querySelector('[role=slider]')?.getAttribute('aria-valuetext')).toBe(
        '00:00:00:00',
      );
      press('ArrowRight');
      expect(seek).toHaveBeenLastCalledWith(1_000_000);
      press('ArrowRight', true);
      expect(seek).toHaveBeenLastCalledWith(100_000);

      // Detail scale (>= 120 px/s) renders compact MM:SS + Nf sub-second landmarks
      // and switches keyboard transport to exact rational frame stepping.
      await display(210, 0);
      const majorNodes = Array.from(container.querySelectorAll('.timeline-ruler-tick.major'));
      const labels = majorNodes.map(
        (el) => el.querySelector('.timeline-ruler-tick-label')?.textContent,
      );
      expect(labels.slice(0, 3)).toEqual(['00:00', '15f', '00:01']);
      expect(majorNodes[0]?.classList.contains('timeline-ruler-tick--origin')).toBe(true);
      expect(majorNodes[0]?.classList.contains('timeline-ruler-tick--subsecond')).toBe(false);
      expect(majorNodes[1]?.classList.contains('timeline-ruler-tick--subsecond')).toBe(true);
      expect(majorNodes[2]?.classList.contains('timeline-ruler-tick--subsecond')).toBe(false);

      // Legacy buildRulerTicks callers continue rendering clean compact labels via fallback.
      const legacyTicks = buildRulerTicks({
        durationUs: 2_000_000,
        frameRate: rate,
        pixelsPerSecond: 200,
        minMajorPx: 96,
      });
      await display(200, 0, legacyTicks as readonly PrecisionRulerTick[]);
      const legacyLabels = Array.from(
        container.querySelectorAll('.timeline-ruler-tick.major .timeline-ruler-tick-label'),
        (el) => el.textContent,
      );
      expect(legacyLabels.slice(0, 3)).toEqual(['00:00', '15f', '00:01']);

      // End tick keeps its 1px tooth at tick.xPx while right-aligning only its label span.
      const endTicks = buildPrecisionRulerTicks({
        durationUs: 30_000_000,
        frameRate: { num: 30, den: 1 },
        pixelsPerSecond: 30,
        devicePixelRatio: 1,
      });
      await act(async () =>
        root.render(
          <TimelineRuler
            durationUs={30_000_000}
            playheadUs={0}
            viewport={{ originUs: 0, pixelsPerSecond: 30 }}
            widthPx={900}
            frameRate={{ num: 30, den: 1 }}
            ticks={endTicks}
            onSeek={seek}
          />,
        ),
      );
      const lastMajor = Array.from(
        container.querySelectorAll<HTMLElement>('.timeline-ruler-tick.major'),
      ).at(-1);
      expect(lastMajor?.classList.contains('timeline-ruler-tick--end')).toBe(true);
      expect(lastMajor?.style.left).toBe(`${endTicks.filter((t) => t.major).at(-1)?.xPx}px`);

      // Frame stepping at high detail scale (3357 px/s on 29.97fps) + monitor timecode aria-valuetext.
      await display(3357, 100_100);
      expect(container.querySelector('[role=slider]')?.getAttribute('aria-valuetext')).toBe(
        '00:00:00:03',
      );
      press('ArrowLeft');
      expect(seek).toHaveBeenLastCalledWith(66_734);
      press('ArrowRight');
      expect(seek).toHaveBeenLastCalledWith(133_467);
      press('ArrowRight', true);
      expect(seek).toHaveBeenLastCalledWith(433_767);
    } finally {
      await act(async () => root.unmount());
      vi.unstubAllGlobals();
    }
  });

  it('aligns ruler teeth and filtered background grid lines to 0.000px across HiDPI scales without barcode clutter', async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    const container = document.createElement('div');
    const root = createRoot(container);
    const rate = { num: 30, den: 1 };

    try {
      for (const dpr of [1, 1.25, 1.5, 2, 3]) {
        // At 18 px/s, 1s minor ruler ticks are 18px apart (showGridLine=false) while
        // major grid lines are 180px apart (zero < 36px barcode lines in the track canvas).
        const ticks = buildPrecisionRulerTicks({
          durationUs: 60_000_000,
          frameRate: rate,
          pixelsPerSecond: 18,
          devicePixelRatio: dpr,
        });
        const widthPx = 60 * 18;

        await act(async () =>
          root.render(
            <>
              <TimelineRuler
                durationUs={60_000_000}
                playheadUs={0}
                viewport={{ originUs: 0, pixelsPerSecond: 18 }}
                widthPx={widthPx}
                frameRate={rate}
                ticks={ticks}
                onSeek={vi.fn()}
              />
              <TimelineTracksGrid ticks={ticks} widthPx={widthPx} />
            </>,
          ),
        );

        const rulerLefts = new Set(
          Array.from(container.querySelectorAll<HTMLElement>('.timeline-ruler-tick'), (el) => {
            const x = Number.parseFloat(el.style.left);
            expect(Math.abs(x * dpr - Math.round(x * dpr))).toBeLessThan(1e-9);
            return el.style.left;
          }),
        );
        const gridNodes = Array.from(
          container.querySelectorAll<HTMLElement>('.timeline-grid-line'),
        );

        // Filtered grid has far fewer lines than dense minor ruler ticks.
        expect(gridNodes.length).toBeGreaterThan(0);
        expect(gridNodes.length).toBeLessThan(rulerLefts.size);

        // Every grid line lands on the exact pixel of a ruler tick and respects >= 36px spacing.
        let prevX: number | undefined;
        for (const node of gridNodes) {
          expect(rulerLefts.has(node.style.left)).toBe(true);
          const x = Number.parseFloat(node.style.left);
          if (prevX !== undefined) {
            expect(x - prevX).toBeGreaterThanOrEqual(MIN_GRID_MINOR_LINE_SPACING_PX - 1 / dpr);
          }
          prevX = x;
        }
      }
    } finally {
      await act(async () => root.unmount());
      vi.unstubAllGlobals();
    }
  });

  it('tracks devicePixelRatio changes via matchMedia in useDevicePixelRatio', async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    const originalDpr = Object.getOwnPropertyDescriptor(window, 'devicePixelRatio');
    const originalMatchMedia = window.matchMedia;
    let currentDpr = 1;
    let listener: (() => void) | undefined;

    Object.defineProperty(window, 'devicePixelRatio', {
      configurable: true,
      get: () => currentDpr,
    });
    window.matchMedia = vi.fn().mockImplementation((query: string) => ({
      matches: true,
      media: query,
      addEventListener: (_type: string, cb: () => void) => {
        listener = cb;
      },
      removeEventListener: vi.fn(),
    }));

    const observed: number[] = [];
    function Probe() {
      const dpr = useDevicePixelRatio();
      observed.push(dpr);
      return <span data-dpr={dpr} />;
    }

    const container = document.createElement('div');
    const root = createRoot(container);
    try {
      await act(async () => root.render(<Probe />));
      expect(observed.at(-1)).toBe(1);
      expect(window.matchMedia).toHaveBeenCalledWith('(resolution: 1dppx)');

      currentDpr = 2;
      await act(async () => {
        listener?.();
      });
      expect(observed.at(-1)).toBe(2);
      expect(window.matchMedia).toHaveBeenCalledWith('(resolution: 2dppx)');
    } finally {
      await act(async () => root.unmount());
      if (originalDpr) Object.defineProperty(window, 'devicePixelRatio', originalDpr);
      window.matchMedia = originalMatchMedia;
      vi.unstubAllGlobals();
    }
  });

  it('caches ruler bounds on pointerdown, deduplicates snapped seeks, coalesces intra-frame pointermoves, and flushes on pointerup', async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    const rafCallbacks: FrameRequestCallback[] = [];
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
      rafCallbacks.push(cb);
      return rafCallbacks.length;
    });
    vi.stubGlobal('cancelAnimationFrame', vi.fn());

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    const onSeek = vi.fn();

    try {
      await act(async () =>
        root.render(
          <TimelineRuler
            durationUs={10_000_000}
            playheadUs={0}
            viewport={{ originUs: 0, pixelsPerSecond: 100 }}
            widthPx={1000}
            frameRate={{ num: 25, den: 1 }}
            ticks={[]}
            onSeek={onSeek}
          />,
        ),
      );

      const ruler = container.querySelector<HTMLElement>('.timeline-ruler')!;
      const rectSpy = vi.spyOn(ruler, 'getBoundingClientRect').mockReturnValue({
        left: 192,
        top: 0,
        right: 1192,
        bottom: 24,
        width: 1000,
        height: 24,
        x: 192,
        y: 0,
        toJSON: () => ({}),
      });

      const fire = (type: string, clientX: number) => {
        const ev = new MouseEvent(type, { bubbles: true, cancelable: true, clientX, button: 0 });
        Object.defineProperty(ev, 'pointerId', { value: 3 });
        ruler.dispatchEvent(ev);
      };

      // pointerdown reads getBoundingClientRect once and seeks immediately (100px => 1.0s).
      await act(async () => fire('pointerdown', 292));
      expect(rectSpy).toHaveBeenCalledTimes(1);
      expect(onSeek).toHaveBeenCalledTimes(1);
      expect(onSeek).toHaveBeenLastCalledWith(1_000_000);

      // Sub-pixel pointermove landing on the exact same 25fps frame (40ms = 4px) is deduplicated;
      // three rapid pointermoves in one animation frame coalesce without calling getBoundingClientRect.
      await act(async () => {
        fire('pointermove', 292.4); // same frame (1.0s) -> deduplicated, starts frame window
        fire('pointermove', 392); // queued for trailing rAF (2.0s)
        fire('pointermove', 492); // replaces queued trailing rAF (3.0s)
      });
      expect(rectSpy).toHaveBeenCalledTimes(1);
      expect(onSeek).toHaveBeenCalledTimes(1);

      // Flush animation frame -> emits only the latest coalesced position (3.0s).
      await act(async () => {
        rafCallbacks.shift()?.(16.6);
      });
      expect(onSeek).toHaveBeenCalledTimes(2);
      expect(onSeek).toHaveBeenLastCalledWith(3_000_000);

      // Another burst followed immediately by pointerup flushes trailing target synchronously.
      await act(async () => {
        fire('pointermove', 592); // leading edge -> 4.0s
        fire('pointermove', 692); // trailing pending -> 5.0s
        fire('pointerup', 692); // flushes 5.0s synchronously
      });
      expect(rectSpy).toHaveBeenCalledTimes(1);
      expect(onSeek).toHaveBeenCalledTimes(4);
      expect(onSeek).toHaveBeenLastCalledWith(5_000_000);
    } finally {
      await act(async () => root.unmount());
      container.remove();
      vi.restoreAllMocks();
      vi.unstubAllGlobals();
    }
  });
});
