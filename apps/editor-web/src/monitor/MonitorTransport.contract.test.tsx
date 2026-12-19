// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { EditorPanelContext, type EditorPanelContextValue } from '../editor-panel-context.js';
import type { PopupControl } from '../popup-manager.js';
import { DEFAULT_MONITOR_VIEW_OPTIONS } from './monitor-view-options.js';
import { MonitorTransport } from './MonitorTransport.js';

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
  it('places Preview quality, Crop, View, and Scale magnifier in the Monitor header while keeping footer transport centered without duplicates', async () => {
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
            cropMode={false}
            cropAvailable
            onCropToggle={vi.fn()}
          />
        </EditorPanelContext.Provider>,
      );
    });

    // Header owns Preview quality, Crop, View, and Preview scale magnifier (absent from footer).
    expect(headerHost.querySelector('[aria-label="Preview quality"]')).not.toBeNull();
    expect(headerHost.querySelector('[aria-label="Crop"] svg')).not.toBeNull();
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
});
