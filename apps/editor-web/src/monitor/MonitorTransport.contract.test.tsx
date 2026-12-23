// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { act, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { emptySpikeProject } from '@joy-media/test-fixtures';
import { EditorPanelContext, type EditorPanelContextValue } from '../editor-panel-context.js';
import type { PopupControl } from '../popup-manager.js';
import { playbackStartForProject } from '../timeline-nested-playback.js';
import { monitorCropBridge } from './monitor-crop-bridge.js';
import { DEFAULT_MONITOR_VIEW_OPTIONS } from './monitor-view-options.js';
import { MonitorTransport } from './MonitorTransport.js';
import { useMonitorTransportControls } from './useMonitorTransportControls.js';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const here = dirname(fileURLToPath(import.meta.url));
const chromeCssPath = resolve(here, 'monitor-chrome.css');
const monitorPanelPath = resolve(here, 'MonitorPanel.tsx');

let root: Root | undefined;
let container: HTMLDivElement | undefined;
let headerHost: HTMLDivElement | undefined;

afterEach(async () => {
  await act(async () => root?.unmount());
  container?.remove();
  headerHost?.remove();
  root = undefined;
  container = undefined;
  headerHost = undefined;
  monitorCropBridge.reset();
});

function makeZoomDrawer(open = false): PopupControl {
  return {
    open,
    rootRef: () => undefined,
    show: vi.fn(),
    close: vi.fn(),
    toggle: vi.fn(),
  };
}

describe('Monitor transport SVG actions & 3D stage chrome (3B-04 / 3C-06)', () => {
  it('places Preview quality, View, and Scale magnifier in the Monitor header while keeping footer transport centered without duplicating Crop', async () => {
    container = document.createElement('div');
    const header = document.createElement('div');
    header.className = 'panel-header-actions';
    headerHost = header;
    document.body.append(header, container);
    root = createRoot(container);

    const context = {
      monitorTransport: {
        frameRate: { num: 30, den: 1 },
        marks: { inUs: 1_000_000, outUs: 5_000_000 },
        jkl: { direction: 0 },
        loop: false,
        stepFrame: vi.fn(),
        pressJkl: vi.fn(),
        setInPoint: vi.fn(),
        setOutPoint: vi.fn(),
        clearMarks: vi.fn(),
        playInToOut: vi.fn(),
        toggleLoop: vi.fn(),
      },
      readPreviewMeterAnalyser: () => null,
    } as unknown as EditorPanelContextValue;

    await act(async () => {
      root!.render(
        <EditorPanelContext.Provider value={context}>
          <MonitorTransport
            zoomHeader={header}
            zoomDrawer={makeZoomDrawer(false)}
            zoomFit
            zoom={1}
            onZoomFit={vi.fn()}
            onZoomSet={vi.fn()}
            zoomLabel="Fit"
            fullscreen={false}
            toggleFullscreen={vi.fn()}
            previewQuality="auto"
            setPreviewQuality={vi.fn()}
            performanceStats={{ fps: 30, droppedFrames: 0 }}
            viewOptions={DEFAULT_MONITOR_VIEW_OPTIONS}
            onViewOptionsChange={vi.fn()}
          />
        </EditorPanelContext.Provider>,
      );
    });

    // Header owns Preview quality, View, and Preview scale magnifier (Crop moved to Timeline toolbar).
    expect(headerHost.querySelector('[aria-label="Preview quality"]')).not.toBeNull();
    expect(headerHost.querySelector('[aria-label="Crop"]')).toBeNull();
    expect(headerHost.querySelector('.monitor-view-trigger svg')).not.toBeNull();
    expect(headerHost.querySelector('[aria-label="Preview scale (Fit)"] svg')).not.toBeNull();

    const footer = container.querySelector('.monitor-transport')!;
    expect(footer.querySelector('[aria-label="Preview scale (Fit)"]')).toBeNull();
    expect(footer.querySelector('[aria-label="Preview quality"]')).toBeNull();
    // Primary Play/Pause toggle lives in the centered transport bar; no Monitor timecode input or lower Format button.
    expect(footer.querySelector('[aria-label="Play (Space)"]')).not.toBeNull();
    expect(footer.querySelector('[aria-label="Stop (K)"]')).not.toBeNull();
    expect(footer.querySelector('input')).toBeNull();
    expect(footer.textContent).not.toMatch(/16:9|Format/i);

    // Populated In/Out marks present while empty shuttle speed indicator stays hidden.
    expect(footer.querySelector('.monitor-time-marks')?.textContent?.trim()).toBe(
      '00:00:01:00 00:00:05:00',
    );
    expect((footer.querySelector('.monitor-time-speed') as HTMLElement).hidden).toBe(true);
  });

  it('replaces Return to Program text button with compact 12px SVG icon chrome (3C-06)', () => {
    const monitorSrc = readFileSync(monitorPanelPath, 'utf8');
    const chromeCss = readFileSync(chromeCssPath, 'utf8');

    expect(monitorSrc).toContain('className="icon-button monitor-scene-return-btn"');
    expect(monitorSrc).toContain('aria-label="Return to Program"');
    expect(monitorSrc).toContain('<span className="sr-only">Return to Program</span>');

    expect(chromeCss).toContain('height: 30px');
    expect(chromeCss).toContain('width: 26px');
    expect(chromeCss).toContain('flex-wrap: nowrap');
    expect(chromeCss).toContain('var(--joy-bg-input, #000000)');
    expect(chromeCss).toContain(':focus-visible:not([data-joy-pointer-focus])');
  });

  it('keeps MonitorTransport Play safe on an empty timeline while allowing playable compositions to toggle Play/Pause', async () => {
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);

    const emptyProject = emptySpikeProject({ trackCount: 1, durationUs: 30_000_000 });
    const onUnsupported = vi.fn();
    const emptyToggleSpy = vi.fn();

    function Harness({ allowPlayback }: { readonly allowPlayback: boolean }) {
      const [playing, setPlaying] = useState(false);
      const [playheadUs, setPlayheadUs] = useState(0);
      const monitorTransport = useMonitorTransportControls({
        playheadUs,
        playing,
        durationUs: 30_000_000,
        frameRate: { num: 30, den: 1 },
        seek: setPlayheadUs,
        togglePlayback: () => {
          emptyToggleSpy();
          if (playing) {
            setPlaying(false);
            return;
          }
          if (!allowPlayback) {
            const startUs = playbackStartForProject(
              emptyProject,
              undefined,
              playheadUs,
              onUnsupported,
            );
            if (startUs === undefined) {
              setPlaying(false);
              return;
            }
          }
          setPlaying(true);
        },
      });
      const context = {
        monitorTransport,
        readPreviewMeterAnalyser: () => null,
      } as unknown as EditorPanelContextValue;
      return (
        <EditorPanelContext.Provider value={context}>
          <MonitorTransport
            zoomDrawer={makeZoomDrawer(false)}
            zoomFit
            zoom={1}
            onZoomFit={vi.fn()}
            onZoomSet={vi.fn()}
            zoomLabel="Fit"
            fullscreen={false}
            toggleFullscreen={vi.fn()}
            previewQuality="auto"
            setPreviewQuality={vi.fn()}
            performanceStats={{ fps: 30, droppedFrames: 0 }}
            viewOptions={DEFAULT_MONITOR_VIEW_OPTIONS}
            onViewOptionsChange={vi.fn()}
          />
        </EditorPanelContext.Provider>
      );
    }

    // Empty timeline: playbackStartForProject returns undefined, so clicking Play stays stopped.
    await act(async () => {
      root!.render(<Harness allowPlayback={false} />);
    });
    const emptyPlayBtn = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Play (Space)"]',
    );
    expect(emptyPlayBtn).not.toBeNull();
    expect(emptyPlayBtn?.getAttribute('aria-pressed')).toBe('false');
    await act(async () => {
      emptyPlayBtn?.click();
    });
    expect(emptyToggleSpy).toHaveBeenCalledTimes(1);
    expect(onUnsupported).not.toHaveBeenCalled();
    expect(container.querySelector('button[aria-label="Pause (Space)"]')).toBeNull();
    expect(
      container
        .querySelector<HTMLButtonElement>('button[aria-label="Play (Space)"]')
        ?.getAttribute('aria-pressed'),
    ).toBe('false');

    // Playable composition: clicking Play enters active playback and clicking Pause stops it.
    await act(async () => {
      root!.render(<Harness allowPlayback />);
    });
    const playableBtn = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Play (Space)"]',
    );
    expect(playableBtn).not.toBeNull();
    await act(async () => {
      playableBtn?.click();
    });
    const pauseBtn = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Pause (Space)"]',
    );
    expect(pauseBtn).not.toBeNull();
    expect(pauseBtn?.getAttribute('aria-pressed')).toBe('true');

    await act(async () => {
      pauseBtn?.click();
    });
    expect(
      container
        .querySelector<HTMLButtonElement>('button[aria-label="Play (Space)"]')
        ?.getAttribute('aria-pressed'),
    ).toBe('false');
  });

  it('keeps crop availability and active-mode state on monitorCropBridge without a duplicate Crop button in MonitorTransport', () => {
    const listener = vi.fn();
    const unsubscribe = monitorCropBridge.subscribe(listener);
    const toggle = vi.fn();

    monitorCropBridge.publish({ cropMode: false, cropAvailable: true, toggle });
    expect(monitorCropBridge.getSnapshot()).toEqual({
      cropMode: false,
      cropAvailable: true,
      toggle,
    });
    monitorCropBridge.getSnapshot().toggle?.();
    expect(toggle).toHaveBeenCalledTimes(1);

    monitorCropBridge.publish({ cropMode: true, cropAvailable: true, toggle });
    expect(monitorCropBridge.getSnapshot().cropMode).toBe(true);
    expect(listener).toHaveBeenCalledTimes(2);

    monitorCropBridge.reset();
    expect(monitorCropBridge.getSnapshot()).toEqual({
      cropMode: false,
      cropAvailable: false,
      toggle: undefined,
    });
    unsubscribe();
  });
});
