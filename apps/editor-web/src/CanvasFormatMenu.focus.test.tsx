// @vitest-environment jsdom
import { act, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CANVAS_FORMAT_POPOVER_ID, CanvasFormatPopover } from './CanvasFormatMenu.js';
import { MonitorTransport, type MonitorTransportProps } from './monitor/MonitorTransport.js';
import { PopupProvider, usePopup } from './popup-manager.js';
import { DEFAULT_MONITOR_VIEW_OPTIONS } from './monitor/monitor-view-options.js';
import { POPUP_IDS } from './popup-ids.js';

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

/**
 * Mirrors App.tsx: the header Format button owns and opens the Format popover.
 */
interface FormatHarnessProps {
  readonly showStats?: boolean;
  readonly noHeader?: boolean;
  readonly onProxyPlaybackChange?: (enabled: boolean) => void;
  readonly onApplyCanvas?: () => void;
}

function FormatHarness({
  showStats = false,
  noHeader = false,
  onProxyPlaybackChange,
  onApplyCanvas = () => undefined,
}: FormatHarnessProps) {
  const formatMenu = usePopup(POPUP_IDS.canvasFormat);
  const [proxyPlayback, setProxyPlayback] = useState(false);
  const [zoomHeader, setZoomHeader] = useState<HTMLSpanElement | null>(null);
  const props: MonitorTransportProps = {
    zoomHeader,
    zoomDrawer: usePopup(POPUP_IDS.monitorZoom),
    zoomFit: true,
    zoom: 1,
    onZoomFit: () => undefined,
    onZoomSet: () => undefined,
    zoomLabel: 'Fit',
    fullscreen: false,
    toggleFullscreen: () => undefined,
    previewQuality: 'auto',
    setPreviewQuality: () => undefined,
    performanceStats: { fps: 24, droppedFrames: 2 },
    viewOptions: { ...DEFAULT_MONITOR_VIEW_OPTIONS, showPerformanceStats: showStats },
    onViewOptionsChange: () => undefined,
  };
  return (
    <>
      <div ref={formatMenu.rootRef} className="header-menu">
        <button
          type="button"
          className="header-format-btn"
          aria-label="Format: 16:9 1920?1080"
          aria-haspopup="dialog"
          aria-expanded={formatMenu.open}
          aria-controls={CANVAS_FORMAT_POPOVER_ID}
          data-popup-trigger={POPUP_IDS.canvasFormat}
          onClick={(event) => formatMenu.toggle(event.currentTarget)}
        >
          Format
        </button>
        {formatMenu.open && (
          <CanvasFormatPopover
            popup={formatMenu}
            width={1920}
            height={1080}
            presetId="youtube-1080"
            onApplyCanvas={onApplyCanvas}
            onApplyPreset={() => undefined}
            previewOptions={{
              proxyPlayback,
              onProxyPlaybackChange: (enabled) => {
                setProxyPlayback(enabled);
                onProxyPlaybackChange?.(enabled);
              },
            }}
          />
        )}
      </div>
      {!noHeader && <span className="monitor-header-scale" ref={setZoomHeader} />}
      <MonitorTransport {...props} />
    </>
  );
}

let root: Root | undefined;
let host: HTMLDivElement | undefined;

function mount(showStats = false, callbacks: Omit<FormatHarnessProps, 'showStats'> = {}) {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  act(() => {
    root?.render(
      <PopupProvider>
        <FormatHarness showStats={showStats} {...callbacks} />
      </PopupProvider>,
    );
  });
  return host;
}

function headerFormatButton(container: HTMLElement): HTMLButtonElement {
  const button = container.querySelector<HTMLButtonElement>('.header-format-btn');
  if (button === null) throw new Error('header Format button not rendered');
  return button;
}

function popover(container: HTMLElement): HTMLElement | null {
  return container.querySelector<HTMLElement>(`[id="${CANVAS_FORMAT_POPOVER_ID}"]`);
}

afterEach(() => {
  if (root !== undefined) act(() => root?.unmount());
  host?.remove();
  root = undefined;
  host = undefined;
});

it('moves the tools to the header once and restores focus on Escape', () => {
  const panel = mount(true);
  const header = panel.querySelector('.monitor-header-scale')!;
  const footer = panel.querySelector('.monitor-transport')!;
  expect(header.querySelectorAll('.monitor-transport-end')).toHaveLength(1);
  expect(panel.querySelectorAll('.monitor-transport-end')).toHaveLength(1);
  expect(footer.querySelector('.monitor-transport-end')).toBeNull();
  for (const selector of [
    'select[aria-label="Preview quality"]',
    '.monitor-performance-readout',
    'button[aria-label="Preview scale (Fit)"]',
  ]) {
    expect(header.querySelectorAll(selector)).toHaveLength(1);
    expect(footer.querySelector(selector)).toBeNull();
  }
  // Crop moved to the Timeline toolbar via monitorCropBridge so Monitor chrome does not duplicate it.
  expect(panel.querySelector('button[aria-label="Crop"]')).toBeNull();
  expect(header.querySelector('.monitor-view-root')).not.toBeNull();
  const selector = 'button[aria-label="Preview scale (Fit)"]';
  const trigger = panel.querySelector<HTMLButtonElement>(`.monitor-header-scale ${selector}`)!;
  expect(panel.querySelectorAll(selector)).toHaveLength(1);
  act(() => trigger.click());
  expect(panel.querySelector('#monitor-zoom-drawer')).not.toBeNull();
  expect(trigger.hasAttribute('data-guide')).toBe(false);
  act(() => {
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  });
  expect(panel.querySelector('#monitor-zoom-drawer')).toBeNull();
  expect(document.activeElement).toBe(trigger);
});

it('keeps one tool group in the footer when the header is unavailable', () => {
  const panel = mount(false, { noHeader: true });
  expect(panel.querySelectorAll('.monitor-transport-end')).toHaveLength(1);
  expect(panel.querySelector('.monitor-transport .monitor-transport-end')).not.toBeNull();
});

describe('Format popover opened from the header Format button', () => {
  it('shows compact text-only Preview quality choices and removes renderer and GPU status controls', () => {
    const host = mount();
    const quality = host.querySelector<HTMLSelectElement>('select[aria-label="Preview quality"]');
    expect(quality).not.toBeNull();
    const label = quality?.closest('label');
    expect(label?.getAttribute('title')).toBe('Preview quality');
    expect(label?.textContent).not.toContain('Preview quality');
    const icon = label?.querySelector('svg');
    expect(icon?.getAttribute('aria-hidden')).toBe('true');
    expect(icon?.getAttribute('focusable')).toBe('false');
    expect(Array.from(quality?.options ?? []).map((option) => option.textContent)).toEqual([
      'Auto',
      'Full',
      'Half',
      'Quarter',
    ]);
    expect(quality?.querySelector('option[value="quarter"]')?.getAttribute('title')).toContain(
      'looks softer',
    );
    expect(host.querySelector('select[aria-label="Monitor preview renderer"]')).toBeNull();
    expect(host.textContent).not.toContain('Renderer');
    expect(host.querySelector('.monitor-preview-status')).toBeNull();
    expect(host.querySelector('.monitor-performance-readout')).toBeNull();
  });

  it('shows the FPS and dropped-frame readout when enabled in View', () => {
    const host = mount(true);
    expect(host.querySelector('.monitor-performance-readout')?.textContent).toBe(
      '24 FPS · 2 dropped',
    );
  });

  it('moves focus into the popover, onto its first control, when it opens', () => {
    const container = mount();
    const trigger = headerFormatButton(container);

    act(() => trigger.click());

    const dialog = popover(container);
    expect(dialog).not.toBeNull();
    expect(dialog?.getAttribute('role')).toBe('dialog');
    expect(dialog?.getAttribute('aria-label')).toBe('Format');
    expect(document.activeElement).toBe(dialog?.querySelector('button'));
    expect(dialog?.contains(document.activeElement)).toBe(true);
  });

  it('returns focus to the header Format button when Escape closes it', () => {
    const container = mount();
    const trigger = headerFormatButton(container);
    act(() => trigger.click());
    const focused = document.activeElement;
    if (!(focused instanceof HTMLElement)) throw new Error('nothing focused in the popover');

    act(() => {
      focused.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });

    expect(popover(container)).toBeNull();
    expect(document.activeElement).toBe(trigger);
  });

  it('returns focus to the header Format button after a canvas shape is chosen', () => {
    const container = mount();
    const trigger = headerFormatButton(container);
    act(() => trigger.click());
    const shape = popover(container)?.querySelector<HTMLButtonElement>('.canvas-format-shape');
    if (shape === null || shape === undefined) throw new Error('no canvas shape button');

    act(() => shape.click());

    expect(popover(container)).toBeNull();
    expect(document.activeElement).toBe(trigger);
  });
});

it('keeps Proxy in the Canvas card and preserves canvas drafts and state when toggled', () => {
  const onProxyPlaybackChange = vi.fn();
  const onApplyCanvas = vi.fn();
  const mounted = mount(false, { onProxyPlaybackChange, onApplyCanvas });
  const proxySelector = 'input[aria-label="Use proxy playback"]';
  expect(mounted.querySelector(proxySelector)).toBeNull();
  const trigger = headerFormatButton(mounted);
  act(() => trigger.click());
  const dialog = popover(mounted);
  const proxy = dialog?.querySelector<HTMLInputElement>(proxySelector);
  const width = dialog?.querySelector<HTMLInputElement>('.canvas-format-size input');
  if (proxy == null || width == null) throw new Error('Canvas controls missing');
  expect(mounted.querySelectorAll(proxySelector)).toHaveLength(1);
  expect(proxy.closest('form')).toBeNull();
  expect(proxy.checked).toBe(false);

  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(width, '1280');
    width.dispatchEvent(new Event('input', { bubbles: true }));
  });
  act(() => proxy.click());

  expect(onProxyPlaybackChange).toHaveBeenCalledExactlyOnceWith(true);
  expect(onApplyCanvas).not.toHaveBeenCalled();
  expect(popover(mounted)).toBe(dialog);
  expect(width.value).toBe('1280');
  expect(proxy.checked).toBe(true);
  act(() => {
    proxy.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  });
  expect(popover(mounted)).toBeNull();
  expect(document.activeElement).toBe(trigger);
  act(() => trigger.click());
  expect(popover(mounted)?.querySelector<HTMLInputElement>(proxySelector)?.checked).toBe(true);
  expect(onProxyPlaybackChange).toHaveBeenCalledTimes(1);
});
