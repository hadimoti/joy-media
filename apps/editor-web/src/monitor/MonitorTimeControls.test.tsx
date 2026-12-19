// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { EditorPanelContext, type EditorPanelContextValue } from '../editor-panel-context.js';
import { MonitorTimeControls } from './MonitorTimeControls.js';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

it('renders unmistakable Play/Pause toggle and distinct shuttle/step SVG controls', async () => {
  const stepFrame = vi.fn();
  const pressJkl = vi.fn();
  const togglePlayPause = vi.fn();
  const setInPoint = vi.fn();
  const setOutPoint = vi.fn();
  const clearMarks = vi.fn();
  const playInToOut = vi.fn();
  const toggleLoop = vi.fn();
  const makeContext = (playing: boolean, jklDirection: -1 | 0 | 1 = 0) =>
    ({
      monitorTransport: {
        frameRate: { num: 24, den: 1 },
        playing,
        marks: { inUs: 1_000_000, outUs: 2_000_000 },
        jkl: { direction: jklDirection, level: 0 },
        loop: false,
        stepFrame,
        pressJkl,
        togglePlayPause,
        setInPoint,
        setOutPoint,
        clearMarks,
        playInToOut,
        toggleLoop,
      },
      readPreviewMeterAnalyser: () => null,
    }) as unknown as EditorPanelContextValue;
  const container = document.createElement('div');
  const root = createRoot(container);
  await act(async () =>
    root.render(
      createElement(
        EditorPanelContext.Provider,
        { value: makeContext(false, 0) },
        createElement(MonitorTimeControls),
      ),
    ),
  );
  expect(container.querySelector('.monitor-time-marks')?.textContent).toBe(
    '00:00:01:00 00:00:02:00',
  );
  const names = [
    'Step back one frame',
    'Reverse, press again to go faster (J)',
    'Play (Space)',
    'Stop (K)',
    'Play forward, press again to go faster (L)',
    'Step forward one frame',
    'Set in point (I)',
    'Set out point (O)',
    'Clear in and out points (Shift+X)',
    'Play in to out (/)',
    'Loop on or off (\\)',
  ];
  const frameButtons = names
    .slice(0, 6)
    .map((name) =>
      Array.from(container.querySelectorAll('button')).find(
        (item) => item.getAttribute('aria-label') === name,
      ),
    );
  for (let i = 0; i < names.length; i += 1) {
    const name = names[i]!;
    const button = Array.from(container.querySelectorAll('button')).find(
      (item) => item.getAttribute('aria-label') === name,
    );
    expect(button, name).toBeDefined();
    expect(button?.querySelector('svg[aria-hidden="true"]'), name).not.toBeNull();
    await act(async () => button?.click());
  }
  // Every transport glyph in the Frame & speed group has a distinct SVG silhouette.
  const svgSignatures = frameButtons.map((btn) => btn?.querySelector('svg')?.innerHTML ?? '');
  expect(new Set(svgSignatures).size).toBe(6);

  expect(stepFrame.mock.calls).toEqual([[-1], [1]]);
  expect(togglePlayPause).toHaveBeenCalledOnce();
  expect(pressJkl.mock.calls).toEqual([['j'], ['k'], ['l']]);
  for (const action of [setInPoint, setOutPoint, clearMarks, playInToOut, toggleLoop])
    expect(action).toHaveBeenCalledOnce();
  // Master audio level metering now lives exclusively on the Timeline right-side volume meter rail.
  expect(container.querySelector('[role="meter"][aria-label="Audio level"]')).toBeNull();

  // When playing (or shuttling), Play (Space) switches to Pause (Space) with pressed state and distinct glyph.
  const playSvgHtml = frameButtons[2]?.querySelector('svg')?.innerHTML;
  await act(async () =>
    root.render(
      createElement(
        EditorPanelContext.Provider,
        { value: makeContext(true, 0) },
        createElement(MonitorTimeControls),
      ),
    ),
  );
  const pauseBtn = container.querySelector<HTMLButtonElement>('button[aria-label="Pause (Space)"]');
  expect(pauseBtn).not.toBeNull();
  expect(pauseBtn?.getAttribute('aria-pressed')).toBe('true');
  expect(pauseBtn?.querySelector('svg')?.innerHTML).not.toBe(playSvgHtml);

  // Active reverse shuttle (-1x) also exposes Pause (Space) so a single click pauses shuttle motion.
  await act(async () =>
    root.render(
      createElement(
        EditorPanelContext.Provider,
        { value: makeContext(false, -1) },
        createElement(MonitorTimeControls),
      ),
    ),
  );
  expect(
    container
      .querySelector<HTMLButtonElement>('button[aria-label="Pause (Space)"]')
      ?.getAttribute('aria-pressed'),
  ).toBe('true');

  await act(async () => root.unmount());
});
