// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MONITOR_ZOOM_HUD_FADE_MS, MonitorZoomHud } from './MonitorZoomHud.js';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const here = dirname(fileURLToPath(import.meta.url));
const cssPath = resolve(here, 'monitor-chrome.css');

let root: Root | undefined;
let container: HTMLDivElement | undefined;

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(async () => {
  await act(async () => root?.unmount());
  container?.remove();
  root = undefined;
  container = undefined;
  vi.useRealTimers();
});

describe('MonitorZoomHud (3B-07)', () => {
  it('stays hidden when fitted, reports accurate zoom when zoomed, fades after 1500ms, and returns to Fit on activation', async () => {
    const onFit = vi.fn();
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);

    // 1. Fitted -> renders nothing.
    await act(async () => {
      root!.render(<MonitorZoomHud fit zoom={1} onFit={onFit} />);
    });
    expect(container.querySelector('[data-testid="monitor-zoom-hud"]')).toBeNull();

    // 2. Zoomed to 145% -> visible and unfaded initially, then fades after MONITOR_ZOOM_HUD_FADE_MS.
    const stageClick = vi.fn();
    const stagePointerDown = vi.fn();
    await act(async () => {
      root!.render(
        <div onClick={stageClick} onPointerDown={stagePointerDown}>
          <MonitorZoomHud fit={false} zoom={1.45} onFit={onFit} />
        </div>,
      );
    });
    const hud = container.querySelector<HTMLButtonElement>('[data-testid="monitor-zoom-hud"]')!;
    expect(hud).not.toBeNull();
    expect(hud.textContent).toContain('145%');
    expect(hud.textContent).toContain('Fit');
    expect(hud.dataset.hudFaded).toBe('false');

    await act(async () => {
      vi.advanceTimersByTime(MONITOR_ZOOM_HUD_FADE_MS);
    });
    expect(hud.dataset.hudFaded).toBe('true');

    // Clicking HUD triggers onFit without propagating to the canvas stage wrapper.
    await act(async () => {
      hud.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }));
      hud.click();
    });
    expect(onFit).toHaveBeenCalledOnce();
    expect(stageClick).not.toHaveBeenCalled();
    expect(stagePointerDown).not.toHaveBeenCalled();

    // Returning to fit removes HUD completely.
    await act(async () => {
      root!.render(<MonitorZoomHud fit zoom={1} onFit={onFit} />);
    });
    expect(container.querySelector('[data-testid="monitor-zoom-hud"]')).toBeNull();
  });

  it('uses non-obstructing pointer-events, reduced-motion safe CSS, and guarded :focus-visible', () => {
    const css = readFileSync(cssPath, 'utf8');
    expect(css).toContain('pointer-events: none;');
    expect(css).toContain('.monitor-zoom-hud[data-hud-faded=\'true\']');
    expect(css).toContain('@media (prefers-reduced-motion: reduce)');
    expect(css).toContain('.monitor-zoom-hud:focus-visible:not([data-joy-pointer-focus])');
  });
});
