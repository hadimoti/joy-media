// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_MONITOR_VIEW_OPTIONS } from './monitor-view-options.js';
import { MonitorViewMenu } from './MonitorViewMenu.js';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const here = dirname(fileURLToPath(import.meta.url));
const cssPath = resolve(here, 'monitor-chrome.css');

let root: Root | undefined;
let container: HTMLDivElement | undefined;

afterEach(async () => {
  await act(async () => root?.unmount());
  container?.remove();
  root = undefined;
  container = undefined;
  vi.restoreAllMocks();
});

describe('MonitorViewMenu consolidated black View & Playback popover (3B-06)', () => {
  it('shows non-default trigger indicator without permanent labels and exposes Auto/Full/Half/Quarter quality + truthful Proxy status', async () => {
    const onChange = vi.fn();
    const onQualityChange = vi.fn();

    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);

    // 1. Default state: no modified indicator dot, clean aria-label.
    await act(async () => {
      root!.render(
        <MonitorViewMenu
          options={DEFAULT_MONITOR_VIEW_OPTIONS}
          onChange={onChange}
          previewQuality="auto"
          onPreviewQualityChange={onQualityChange}
          proxyPlayback={false}
        />,
      );
    });
    const trigger = container.querySelector<HTMLButtonElement>('.monitor-view-trigger')!;
    expect(trigger.dataset.viewModified).toBe('false');
    expect(trigger.querySelector('.monitor-view-indicator-dot')).toBeNull();
    expect(trigger.textContent?.trim()).toBe('');

    // 2. Non-default state (Grid + Half quality + Proxy): dot present, descriptive aria-label, still zero visible text!
    await act(async () => {
      root!.render(
        <MonitorViewMenu
          options={{ ...DEFAULT_MONITOR_VIEW_OPTIONS, grid: true }}
          onChange={onChange}
          previewQuality="half"
          onPreviewQualityChange={onQualityChange}
          proxyPlayback
        />,
      );
    });
    expect(trigger.dataset.viewModified).toBe('true');
    expect(trigger.querySelector('.monitor-view-indicator-dot')).not.toBeNull();
    expect(trigger.textContent?.trim()).toBe('');
    expect(trigger.getAttribute('aria-label')).toBe('View options for Program Monitor');
    expect(trigger.getAttribute('aria-description')).toContain('Grid');
    expect(trigger.getAttribute('aria-description')).toContain('Half');
    expect(trigger.getAttribute('aria-description')).toContain('Proxy');
    expect(trigger.getAttribute('title')).toContain('Grid');

    // Open popover and select Quarter quality + confirm Proxy status note + Escape focus return.
    await act(async () => trigger.click());
    const dialog = document.querySelector<HTMLElement>(
      '[role="dialog"][aria-label="Monitor view"]',
    )!;
    expect(dialog).not.toBeNull();
    expect(dialog.querySelector('[data-proxy-active="true"]')?.textContent).toContain(
      'On (Canvas)',
    );

    const quarterBtn = dialog.querySelector<HTMLButtonElement>(
      '[data-monitor-quality-option="quarter"]',
    )!;
    await act(async () => quarterBtn.click());
    expect(onQualityChange).toHaveBeenCalledWith('quarter');

    await act(async () => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    expect(document.querySelector('[role="dialog"][aria-label="Monitor view"]')).toBeNull();
    expect(document.activeElement).toBe(trigger);
  });

  it('uses opaque solid-black popover styling and guarded focus-visible outlines', () => {
    const css = readFileSync(cssPath, 'utf8');
    expect(css).toMatch(
      /\.monitor-view-menu\s*\{[^}]*background:\s*var\(--joy-bg-input,\s*#000000\);/s,
    );
    expect(css).toContain('.monitor-view-menu button:focus-visible:not([data-joy-pointer-focus])');
  });
});
