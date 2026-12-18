// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AppHeader } from './AppHeader.js';
import type { DailyHeaderControlState } from './app-header-control-state.js';

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | undefined;
let container: HTMLDivElement | undefined;

function makeDailyState(overrides: Partial<DailyHeaderControlState> = {}): DailyHeaderControlState {
  return {
    canUndo: true,
    canRedo: false,
    joyCodeOpen: true,
    workspaceMenuOpen: false,
    exportDialogOpen: false,
    settingsDialogOpen: false,
    processSnapshot: {
      activeExportCount: 0,
      activeBackgroundJobs: 0,
      recentFailedCount: 0,
      recentCompletedCount: 0,
    },
    ...overrides,
  };
}

describe('AppHeader canonical shell & daily controls (7B.2-03, 7B.2-06, 7A-11)', () => {
  afterEach(() => {
    if (root) {
      act(() => {
        root?.unmount();
      });
      root = undefined;
    }
    container?.remove();
    container = undefined;
  });

  it('mounts canonical Canvas Format trigger with isolated LTR token, dir="auto" Persian title, and all 7 daily controls without idle badges', () => {
    const onOpenCanvasFormat = vi.fn();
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
    document.body.appendChild(container);
    root = createRoot(container);

    act(() => {
      root?.render(
        <AppHeader
          projectTitle="پروژه تست ۷۶"
          canvasFormatLabel="1920×1080 · 30 fps"
          onOpenCanvasFormat={onOpenCanvasFormat}
          activePopup="none"
          dailyState={makeDailyState()}
          dailyHandlers={handlers}
        />,
      );
    });

    const title = container.querySelector('[data-testid="joy-app-header-title"]') as HTMLElement;
    expect(title.getAttribute('dir')).toBe('auto');
    expect(title.textContent).toBe('پروژه تست ۷۶');

    const formatBtn = container.querySelector(
      '[data-testid="header-canvas-format-trigger"]',
    ) as HTMLButtonElement;
    expect(formatBtn.getAttribute('data-header-canonical')).toBe('canvas-format');
    expect(formatBtn.querySelector('[data-token-kind="dimensions"]')?.getAttribute('dir')).toBe(
      'ltr',
    );
    act(() => {
      formatBtn.click();
    });
    expect(onOpenCanvasFormat).toHaveBeenCalledTimes(1);

    // All 7 daily controls present once; zero idle decorative badges.
    const dailyBtns = [...container.querySelectorAll('[data-header-control]')];
    expect(dailyBtns.map((b) => b.getAttribute('data-header-control'))).toEqual([
      'undo',
      'redo',
      'command-palette',
      'workspace',
      'joy-code',
      'export',
      'settings',
    ]);
    expect(container.querySelectorAll('.daily-header-badge')).toHaveLength(0);

    // Invoke Export & Settings once each -> single canonical controller invocation.
    act(() => {
      (container?.querySelector('[data-header-control="export"]') as HTMLButtonElement).click();
      (container?.querySelector('[data-header-control="settings"]') as HTMLButtonElement).click();
      (container?.querySelector('[data-header-control="joy-code"]') as HTMLButtonElement).click();
    });
    expect(handlers.onOpenExport).toHaveBeenCalledTimes(1);
    expect(handlers.onOpenSettings).toHaveBeenCalledTimes(1);
    expect(handlers.onToggleJoyCode).toHaveBeenCalledTimes(1);
  });

  it('shows truthful active process status ONLY when an export/job is running', () => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    act(() => {
      root?.render(
        <AppHeader
          projectTitle="QA Folder 76"
          canvasFormatLabel="1920×1080 · 30 fps"
          onOpenCanvasFormat={() => {}}
          activePopup="export-dialog"
          dailyState={makeDailyState({
            exportDialogOpen: true,
            processSnapshot: {
              activeExportCount: 1,
              activeExportPercent: 45,
              activeBackgroundJobs: 1,
              recentFailedCount: 0,
              recentCompletedCount: 0,
            },
          })}
          dailyHandlers={{
            onUndo: () => {},
            onRedo: () => {},
            onOpenCommandPalette: () => {},
            onToggleWorkspaceMenu: () => {},
            onToggleJoyCode: () => {},
            onOpenExport: () => {},
            onOpenSettings: () => {},
          }}
        />,
      );
    });

    const header = container.querySelector('[data-testid="joy-app-header"]') as HTMLElement;
    expect(header.getAttribute('data-active-popup')).toBe('export-dialog');
    const controlsGroup = container.querySelector('.daily-header-controls') as HTMLElement;
    expect(controlsGroup.getAttribute('data-process-severity')).toBe('active');
  });
});
