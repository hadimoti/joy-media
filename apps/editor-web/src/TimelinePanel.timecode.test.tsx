// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { emptySpikeProject } from '@joy-media/test-fixtures';
import { EditorPanelContext, type EditorPanelContextValue } from './editor-panel-context.js';
import { TimelinePanel } from './TimelinePanel.js';
import { MonitorTimeControls } from './monitor/MonitorTimeControls.js';
import { JKL_IDLE } from './monitor/monitor-transport-model.js';
import type { MonitorTransportControls } from './monitor/useMonitorTransportControls.js';

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;
const standaloneSeek = vi.fn<(timeUs: number) => void>();
const noop = () => undefined;

function transport(overrides: Partial<MonitorTransportControls> = {}): MonitorTransportControls {
  return {
    frameRate: { num: 30, den: 1 },
    playheadUs: 1_500_000,
    durationUs: 10_000_000,
    playing: false,
    marks: {},
    loop: false,
    rangeRun: false,
    jkl: JKL_IDLE,
    togglePlayPause: vi.fn(),
    stepFrame: vi.fn(),
    pressJkl: vi.fn(),
    toggleLoop: vi.fn(),
    setInPoint: vi.fn(),
    setOutPoint: vi.fn(),
    clearMarks: vi.fn(),
    playInToOut: vi.fn(),
    seekTo: vi.fn(),
    ...overrides,
  };
}

async function render(
  controls?: MonitorTransportControls,
  playheadUs = 9_000_000,
): Promise<HTMLInputElement> {
  const base = emptySpikeProject({ trackCount: 1, durationUs: 10_000_000 });
  const composition = base.compositions[base.rootCompositionId]!;
  const project = {
    ...base,
    compositions: {
      ...base.compositions,
      [base.rootCompositionId]: { ...composition, frameRate: { num: 30_000, den: 1001 } },
      nested: {
        ...composition,
        id: 'nested',
        name: 'Nested',
        frameRate: { num: 24, den: 1 },
        durationUs: 2_000_000,
        tracks: [],
      },
    },
  };
  const context =
    controls === undefined
      ? undefined
      : ({
          monitorTransport: controls,
          readPreviewMeterAnalyser: () => null,
        } as unknown as EditorPanelContextValue);
  await act(async () => {
    root.render(
      <EditorPanelContext.Provider value={context}>
        <TimelinePanel
          project={project}
          activeCompositionId="nested"
          playheadUs={playheadUs}
          playing={false}
          selectedIds={[]}
          viewport={{ originUs: 0, pixelsPerSecond: 20 }}
          onViewportChange={noop}
          autoFit={false}
          onAutoFitChange={noop}
          onTogglePlayback={noop}
          onSeek={standaloneSeek}
          onToggleSelection={noop}
          onClearSelection={noop}
          onDispatch={noop}
        />
        {controls !== undefined && <MonitorTimeControls />}
      </EditorPanelContext.Provider>,
    );
  });
  const field = container.querySelector<HTMLInputElement>(
    '.timeline-scrub-gutter input[aria-label="Timecode"]',
  );
  expect(field).not.toBeNull();
  return field!;
}

async function typeValue(field: HTMLInputElement, value: string): Promise<void> {
  await act(async () => {
    field.focus();
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(field, value);
    field.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

async function press(field: HTMLInputElement, key: string): Promise<void> {
  await act(async () => {
    field.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
  });
}

beforeEach(() => {
  class ResizeObserverStub {
    observe() {}
    unobserve() {}
    disconnect() {}
  }
  vi.stubGlobal('ResizeObserver', ResizeObserverStub);
  standaloneSeek.mockClear();
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('Timeline transport timecode', () => {
  it('moves the existing field to Timeline and keeps shared Monitor time in a nested view', async () => {
    const controls = transport({ frameRate: { num: 30_000, den: 1001 }, playheadUs: 2_002_000 });
    const field = await render(controls);
    expect(field.classList.contains('monitor-timecode')).toBe(true);
    expect(field.value).toBe('00:00:02:00');
    expect(container.querySelector('.timeline-timecode')).toBeNull();
    expect(container.querySelector('.monitor-time-controls input')).toBeNull();
    expect(container.querySelector('.monitor-time-controls [role="meter"]')).toBeNull();
    const step = container.querySelector<HTMLButtonElement>(
      '.monitor-time-controls button[aria-label="Step back one frame"]',
    )!;
    await act(async () => step.click());
    expect(controls.stepFrame).toHaveBeenCalledExactlyOnceWith(-1);
    await typeValue(field, '31');
    await press(field, 'Enter');
    expect(controls.seekTo).toHaveBeenCalledExactlyOnceWith(1_034_367);
    expect(standaloneSeek).not.toHaveBeenCalled();
  });

  it('commits typed positions on Enter or blur without repeating an Enter seek', async () => {
    const controls = transport();
    const field = await render(controls);
    await typeValue(field, '00:00:02:15');
    await press(field, 'Enter');
    await act(async () => field.blur());
    expect(controls.seekTo).toHaveBeenCalledExactlyOnceWith(2_500_000);
    await typeValue(field, '00:02:00');
    await act(async () => field.blur());
    expect(controls.seekTo).toHaveBeenCalledTimes(2);
    expect(controls.seekTo).toHaveBeenLastCalledWith(2_000_000);
  });

  it('keeps the entered 11:15 frame after the seek settles and the field blurs', async () => {
    const controls = transport({ playheadUs: 11_499_999, durationUs: 15_000_000 });
    const field = await render(controls);
    expect(field.value).toBe('00:00:11:14');
    await typeValue(field, '00:00:11:15');
    await press(field, 'Enter');
    expect(controls.seekTo).toHaveBeenCalledExactlyOnceWith(11_500_000);
    await render({ ...controls, playheadUs: 11_500_000 });
    await act(async () => field.blur());
    expect(field.value).toBe('00:00:11:15');
    expect(controls.seekTo).toHaveBeenCalledTimes(1);
  });

  it('cancels a valid draft on Escape without its blur seeking to the discarded position', async () => {
    const controls = transport();
    const field = await render(controls);
    await typeValue(field, '90');
    await press(field, 'Escape');
    expect(controls.seekTo).not.toHaveBeenCalled();
    expect(field.value).toBe('00:00:01:15');
    expect(field.getAttribute('aria-invalid')).toBe('false');
    expect(document.activeElement).not.toBe(field);
  });

  it('rejects invalid timecode and restores the current value after leaving an invalid draft', async () => {
    const controls = transport();
    const field = await render(controls);
    await typeValue(field, '00:00:00:30');
    await press(field, 'Enter');
    expect(field.getAttribute('aria-invalid')).toBe('true');
    expect(controls.seekTo).not.toHaveBeenCalled();
    await act(async () => field.blur());
    expect(field.value).toBe('00:00:01:15');
    expect(field.getAttribute('aria-invalid')).toBe('false');
    await typeValue(field, '15');
    await act(async () => field.blur());
    expect(controls.seekTo).toHaveBeenCalledExactlyOnceWith(500_000);
  });

  it('keeps an editing draft through playhead updates and resumes the shared live display after cancel', async () => {
    const controls = transport();
    const field = await render(controls);
    await typeValue(field, '90');
    await render({ ...controls, playheadUs: 2_000_000 });
    expect(field.value).toBe('90');
    await press(field, 'Escape');
    expect(field.value).toBe('00:00:02:00');
    await render({ ...controls, playheadUs: 3_000_000 });
    expect(field.value).toBe('00:00:03:00');
    expect(controls.seekTo).not.toHaveBeenCalled();
  });

  it('uses the root rational frame rate and duration for a standalone Timeline fallback', async () => {
    const field = await render(undefined, 1_001_000);
    expect(field.value).toBe('00:00:01:00');
    await typeValue(field, '31');
    await press(field, 'Enter');
    expect(standaloneSeek).toHaveBeenCalledExactlyOnceWith(1_034_367);
    await typeValue(field, '999999');
    await press(field, 'Enter');
    expect(standaloneSeek).toHaveBeenLastCalledWith(10_000_000);
  });
});
