// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { EditorPanelContext, type EditorPanelContextValue } from '../editor-panel-context.js';
import { MonitorTimeControls } from './MonitorTimeControls.js';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

it('renders named SVG controls and preserves their actions and meter', async () => {
  const stepFrame = vi.fn();
  const pressJkl = vi.fn();
  const setInPoint = vi.fn();
  const setOutPoint = vi.fn();
  const clearMarks = vi.fn();
  const playInToOut = vi.fn();
  const toggleLoop = vi.fn();
  const context = {
    monitorTransport: {
      frameRate: { num: 24, den: 1 },
      marks: { inUs: 1_000_000, outUs: 2_000_000 },
      jkl: { direction: 0 },
      loop: false,
      stepFrame,
      pressJkl,
      setInPoint,
      setOutPoint,
      clearMarks,
      playInToOut,
      toggleLoop,
    },
    readPreviewMeterAnalyser: () => null,
  } as unknown as EditorPanelContextValue;
  const container = document.createElement('div');
  const root = createRoot(container);
  await act(async () =>
    root.render(
      createElement(
        EditorPanelContext.Provider,
        { value: context },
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
    'Stop (K)',
    'Play forward, press again to go faster (L)',
    'Step forward one frame',
    'Set in point (I)',
    'Set out point (O)',
    'Clear in and out points (Shift+X)',
    'Play in to out (/)',
    'Loop on or off (\\)',
  ];
  for (const name of names) {
    const button = Array.from(container.querySelectorAll('button')).find(
      (item) => item.getAttribute('aria-label') === name,
    );
    expect(button, name).toBeDefined();
    expect(button?.querySelector('svg[aria-hidden="true"]'), name).not.toBeNull();
    await act(async () => button?.click());
  }
  expect(stepFrame.mock.calls).toEqual([[-1], [1]]);
  expect(pressJkl.mock.calls).toEqual([['j'], ['k'], ['l']]);
  for (const action of [setInPoint, setOutPoint, clearMarks, playInToOut, toggleLoop])
    expect(action).toHaveBeenCalledOnce();
  // Master audio level metering now lives exclusively on the Timeline right-side volume meter rail.
  expect(container.querySelector('[role="meter"][aria-label="Audio level"]')).toBeNull();
  await act(async () => root.unmount());
});
