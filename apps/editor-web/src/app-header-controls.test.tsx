// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DAILY_HEADER_CONTROL_ORDER,
  deriveHeaderProcessStatus,
} from './app-header-control-state.js';
import { DailyHeaderControls } from './app-header-controls.js';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const here = dirname(fileURLToPath(import.meta.url));
const cssPath = resolve(here, 'app-header-controls.css');

let root: Root | undefined;
let container: HTMLDivElement | undefined;

afterEach(async () => {
  await act(async () => root?.unmount());
  container?.remove();
  root = undefined;
  container = undefined;
});

describe('DailyHeaderControls & truthful process status (7B.2-06)', () => {
  it('invokes each canonical daily controller once, tracks JoyCode visibility truthfully, and hides idle badges', async () => {
    const handlers = {
      onUndo: vi.fn(),
      onRedo: vi.fn(),
      onOpenCommandPalette: vi.fn(),
      onToggleWorkspaceMenu: vi.fn(),
      onToggleJoyCode: vi.fn(),
      onOpenExport: vi.fn(),
      onOpenSettings: vi.fn(),
    };

    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);

    // 1. Idle state: zero decorative process badges, JoyCode visible = true.
    await act(async () => {
      root!.render(
        <DailyHeaderControls
          state={{
            canUndo: true,
            canRedo: false,
            joyCodeOpen: true,
            processSnapshot: { activeExportCount: 0, recentFailedCount: 0 },
          }}
          handlers={handlers}
        />,
      );
    });

    const buttons = [...container.querySelectorAll<HTMLButtonElement>('[data-header-control]')];
    expect(buttons.map((b) => b.dataset.headerControl)).toEqual(DAILY_HEADER_CONTROL_ORDER);
    expect(container.querySelector('[data-testid="daily-header-process-badge"]')).toBeNull();
    expect(
      container.querySelector('[data-header-control="joy-code"]')?.getAttribute('aria-pressed'),
    ).toBe('true');
    expect(
      (container.querySelector('[data-header-control="redo"]') as HTMLButtonElement).disabled,
    ).toBe(true);

    // Click every enabled control once and verify exact single invocation.
    for (const id of [
      'undo',
      'command-palette',
      'workspace',
      'joy-code',
      'export',
      'settings',
    ] as const) {
      await act(async () => {
        container!.querySelector<HTMLButtonElement>(`[data-header-control="${id}"]`)!.click();
      });
    }
    expect(handlers.onUndo).toHaveBeenCalledTimes(1);
    expect(handlers.onRedo).toHaveBeenCalledTimes(0);
    expect(handlers.onOpenCommandPalette).toHaveBeenCalledTimes(1);
    expect(handlers.onToggleWorkspaceMenu).toHaveBeenCalledTimes(1);
    expect(handlers.onToggleJoyCode).toHaveBeenCalledTimes(1);
    expect(handlers.onOpenExport).toHaveBeenCalledTimes(1);
    expect(handlers.onOpenSettings).toHaveBeenCalledTimes(1);

    // 2. Active export progress shows truthful percent badge & accessible label.
    await act(async () => {
      root!.render(
        <DailyHeaderControls
          state={{
            canUndo: true,
            canRedo: true,
            joyCodeOpen: false,
            exportDialogOpen: true,
            processSnapshot: { activeExportCount: 1, activeExportPercent: 64 },
          }}
          handlers={handlers}
        />,
      );
    });

    const badge = container.querySelector('[data-testid="daily-header-process-badge"]')!;
    expect(badge.textContent).toBe('64%');
    expect(
      container.querySelector('[data-header-control="export"]')?.getAttribute('aria-label'),
    ).toContain('Exporting 64%');
    expect(
      container.querySelector('[data-header-control="joy-code"]')?.getAttribute('aria-pressed'),
    ).toBe('false');
  });

  it('reports truthful error vs idle process status and guards :focus-visible CSS', () => {
    expect(deriveHeaderProcessStatus({ activeExportCount: 0 }).showBadge).toBe(false);
    const failed = deriveHeaderProcessStatus({ activeExportCount: 0, recentFailedCount: 2 });
    expect(failed.showBadge).toBe(true);
    expect(failed.severity).toBe('error');
    expect(failed.accessibleLabel).toContain('2 recent process failures');

    const css = readFileSync(cssPath, 'utf8');
    expect(css).toContain('.daily-header-btn:focus-visible:not([data-joy-pointer-focus])');
  });
});
