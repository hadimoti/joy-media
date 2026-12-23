// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { buildRulerTicks } from '@joy-media/timeline-engine';
import { TimelineRuler } from './TimelineRuler.js';

it('uses transport shortcuts in the overview and exact frame stepping at detail scale', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const container = document.createElement('div');
  const root = createRoot(container);
  const seek = vi.fn();
  const rate = { num: 30000, den: 1001 };
  const display = async (pixelsPerSecond: number, playheadUs: number) => {
    const ticks = buildRulerTicks({
      durationUs: 2_000_000,
      frameRate: rate,
      pixelsPerSecond,
      minMajorPx: 96,
    });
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
    press('ArrowRight');
    expect(seek).toHaveBeenLastCalledWith(1_000_000);
    press('ArrowRight', true);
    expect(seek).toHaveBeenLastCalledWith(100_000);
    await display(200, 0);
    const labels = Array.from(container.querySelectorAll('.major'), (el) => el.textContent);
    expect(labels.slice(0, 3)).toEqual(['0:00:00', '0:00:15', '0:01:00']);
    expect(new Set(labels).size).toBe(labels.length);
    await display(30, 0);
    const endTicks = buildRulerTicks({
      durationUs: 30_000_000,
      frameRate: { num: 30, den: 1 },
      pixelsPerSecond: 30,
      minMajorPx: 96,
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
    const lastMajor = Array.from(container.querySelectorAll('.timeline-ruler-tick.major')).at(-1);
    expect(lastMajor?.classList.contains('timeline-ruler-tick--end')).toBe(true);
    await display(3357, 100_100);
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
