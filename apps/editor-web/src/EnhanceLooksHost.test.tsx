// @vitest-environment jsdom
import { act, StrictMode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createEmptyEditorProject } from '@joy-media/project-schema';
import { createColorGradeBypassStore } from './color-grade-bypass.js';
import { EnhanceLooksHost } from './EnhanceLooksHost.js';

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const BASE_OPTS = {
  projectId: 'p-looks-host',
  title: 'Looks Host Test',
  now: '2026-12-23T00:00:00.000Z',
  width: 1920,
  height: 1080,
  fps: 30,
};

let root: Root | undefined;
let container: HTMLDivElement | undefined;

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  root = undefined;
  container = undefined;
});

async function flushLazyPanel(rootEl: HTMLElement): Promise<void> {
  await import('./LooksPanel.js');
  for (let i = 0; i < 20; i += 1) {
    if (rootEl.querySelector('[data-testid="enhance-looks-panel"]') !== null) return;
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
    });
  }
}

describe('EnhanceLooksHost', () => {
  it('toggles Compare non-destructively via colorGradeBypass under StrictMode without mutating project state or committed Bypass, and resets on unmount', async () => {
    const project = {
      ...createEmptyEditorProject(BASE_OPTS).visual,
      clipColorGrades: {
        'clip-1': {
          version: 2 as const,
          enabled: false, // Already committed Bypass=true
          lut: { builtIn: 'monochrome' as const, intensity: 1 },
        },
      },
    };
    const compareStore = createColorGradeBypassStore();
    const onApplied = vi.fn();
    const onToggleBypass = vi.fn();
    const onOpenColorInspector = vi.fn();

    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);

    await act(async () => {
      root!.render(
        <StrictMode>
          <EnhanceLooksHost
            project={project}
            revisionId="rev-1"
            selectedClipId="clip-1"
            selectedClipLabel="qa-clip-a.mp4"
            onApplied={onApplied}
            onToggleBypass={onToggleBypass}
            onOpenColorInspector={onOpenColorInspector}
            compareStore={compareStore}
          />
        </StrictMode>,
      );
    });
    await flushLazyPanel(container);

    const compareBtn = Array.from(container.querySelectorAll('button')).find(
      (b) => b.textContent?.trim() === 'Compare',
    );
    const bypassBtn = Array.from(container.querySelectorAll('button')).find(
      (b) => b.textContent?.trim() === 'Bypassed',
    );
    expect(compareBtn).toBeDefined();
    expect(bypassBtn).toBeDefined();
    expect(bypassBtn?.getAttribute('aria-pressed')).toBe('true');
    expect(compareStore.get()).toBe(false);

    // Toggle Compare ON: updates compareStore only, never mutates project or calls onToggleBypass.
    await act(async () => {
      compareBtn!.click();
    });
    expect(compareStore.get()).toBe(true);
    expect(onToggleBypass).not.toHaveBeenCalled();
    expect(onApplied).not.toHaveBeenCalled();
    expect(bypassBtn?.getAttribute('aria-pressed')).toBe('true');

    // Toggle Compare OFF: restores compareStore to false, still preserves committed Bypass=true.
    await act(async () => {
      compareBtn!.click();
    });
    expect(compareStore.get()).toBe(false);
    expect(onToggleBypass).not.toHaveBeenCalled();
    expect(bypassBtn?.getAttribute('aria-pressed')).toBe('true');

    // Toggle Compare ON again and unmount: compareStore automatically resets to false.
    await act(async () => {
      compareBtn!.click();
    });
    expect(compareStore.get()).toBe(true);
    await act(async () => {
      root!.unmount();
    });
    root = undefined;
    expect(compareStore.get()).toBe(false);
    expect(onToggleBypass).not.toHaveBeenCalled();
  });

  it('commits explicit Bypass toggle separately from Compare', async () => {
    const project = {
      ...createEmptyEditorProject(BASE_OPTS).visual,
      clipColorGrades: {
        'clip-1': {
          version: 2 as const,
          enabled: true,
          lut: { builtIn: 'warm-cinema' as const, intensity: 0.9 },
        },
      },
    };
    const compareStore = createColorGradeBypassStore();
    const onToggleBypass = vi.fn();

    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);

    await act(async () => {
      root!.render(
        <StrictMode>
          <EnhanceLooksHost
            project={project}
            revisionId="rev-2"
            selectedClipId="clip-1"
            onApplied={vi.fn()}
            onToggleBypass={onToggleBypass}
            onOpenColorInspector={vi.fn()}
            compareStore={compareStore}
          />
        </StrictMode>,
      );
    });
    await flushLazyPanel(container);

    const bypassBtn = Array.from(container.querySelectorAll('button')).find(
      (b) => b.textContent?.trim() === 'Bypass',
    );
    expect(bypassBtn).toBeDefined();
    await act(async () => {
      bypassBtn!.click();
    });
    expect(onToggleBypass).toHaveBeenCalledTimes(1);
    expect(onToggleBypass).toHaveBeenCalledWith('clip', true);
    expect(compareStore.get()).toBe(false);
  });
});
