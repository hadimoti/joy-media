// @vitest-environment jsdom
import { act, type ReactElement } from 'react';
import { ProfileSettingsError } from '@joy-media/project-persistence';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  EDITOR_UI_PREFERENCES_KEY,
  loadEditorUiPreferences,
  type UiPreferenceStorage,
} from '../ui-preferences.js';
import { DEFAULT_MONITOR_VIEW_OPTIONS, type MonitorViewOptions } from './monitor-view-options.js';
import { MonitorViewMenu, useMonitorViewOptions } from './MonitorViewMenu.js';

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | undefined;
let container: HTMLDivElement | undefined;

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  root = undefined;
  container = undefined;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function storage(seed: Record<string, string> = {}) {
  const values = new Map(Object.entries(seed));
  return {
    values,
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => values.set(key, value),
    removeItem: (key: string) => values.delete(key),
  };
}

function mount(element: ReactElement) {
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  act(() => root?.render(element));
}

function openMenu() {
  const trigger = container?.querySelector<HTMLButtonElement>('[data-guide="View"]');
  expect(trigger).toBeTruthy();
  act(() => trigger?.click());
  return document.querySelector<HTMLElement>('[role="dialog"][aria-label="Monitor view"]');
}

function button(label: string): HTMLButtonElement {
  const found = Array.from(document.querySelectorAll<HTMLButtonElement>('button')).find(
    (candidate) => candidate.textContent?.trim().startsWith(label),
  );
  if (found === undefined) throw new Error(`No button "${label}"`);
  return found;
}

describe('Monitor View menu', () => {
  it('opens as a named dialog with the switches, background and preview overlay', () => {
    mount(<MonitorViewMenu options={DEFAULT_MONITOR_VIEW_OPTIONS} onChange={() => undefined} />);
    const trigger = container?.querySelector('[data-guide="View"]');
    expect(trigger?.getAttribute('aria-label')).toBe('View options for Program Monitor');
    expect(trigger?.textContent?.trim()).toBe('');
    expect(trigger?.querySelector('svg[aria-hidden="true"][focusable="false"]')).not.toBeNull();
    expect(container?.querySelector('[role="dialog"]')).toBeNull();
    const dialog = openMenu();
    expect(dialog).not.toBeNull();
    expect(dialog?.querySelectorAll('[role="switch"]')).toHaveLength(8);
    expect(dialog?.querySelector('[role="radiogroup"][aria-label="Background"]')).not.toBeNull();
    expect(
      dialog?.querySelector(
        '[role="radiogroup"][aria-label="Preview overlay (does not change your project)"]',
      ),
    ).not.toBeNull();
    expect(dialog?.textContent).not.toContain('Preview — view only');
  });

  it('reports each switch change with the rest of the options unchanged', () => {
    const onChange = vi.fn<(next: MonitorViewOptions) => void>();
    mount(<MonitorViewMenu options={DEFAULT_MONITOR_VIEW_OPTIONS} onChange={onChange} />);
    openMenu();
    act(() => button('Grid').click());
    expect(onChange).toHaveBeenLastCalledWith({ ...DEFAULT_MONITOR_VIEW_OPTIONS, grid: true });
    act(() => button('Title safe area').click());
    expect(onChange).toHaveBeenLastCalledWith({
      ...DEFAULT_MONITOR_VIEW_OPTIONS,
      titleSafe: true,
    });
  });

  it('shows a switch that is on as checked', () => {
    mount(
      <MonitorViewMenu
        options={{ ...DEFAULT_MONITOR_VIEW_OPTIONS, centreMarks: true }}
        onChange={() => undefined}
      />,
    );
    openMenu();
    expect(button('Centre marks').getAttribute('aria-checked')).toBe('true');
    expect(button('Grid').getAttribute('aria-checked')).toBe('false');
  });

  it('offers the frame-rate and dropped-frames readout as a View switch', () => {
    const onChange = vi.fn<(next: MonitorViewOptions) => void>();
    mount(<MonitorViewMenu options={DEFAULT_MONITOR_VIEW_OPTIONS} onChange={onChange} />);
    openMenu();
    act(() => button('Frame rate and dropped frames').click());
    expect(onChange).toHaveBeenLastCalledWith({
      ...DEFAULT_MONITOR_VIEW_OPTIONS,
      showPerformanceStats: true,
    });
  });

  it('chooses the background and the preview overlay as one-of-several', () => {
    const onChange = vi.fn<(next: MonitorViewOptions) => void>();
    mount(<MonitorViewMenu options={DEFAULT_MONITOR_VIEW_OPTIONS} onChange={onChange} />);
    openMenu();
    act(() => button('Black').click());
    expect(onChange).toHaveBeenLastCalledWith({
      ...DEFAULT_MONITOR_VIEW_OPTIONS,
      background: 'black',
    });
    act(() => button('16:9').click());
    expect(onChange).toHaveBeenLastCalledWith({
      ...DEFAULT_MONITOR_VIEW_OPTIONS,
      previewAspect: '16:9',
    });
  });

  it('keeps portal controls inside the popup, cycles keyboard focus and restores its opener', () => {
    const onChange = vi.fn<(next: MonitorViewOptions) => void>();
    mount(<MonitorViewMenu options={DEFAULT_MONITOR_VIEW_OPTIONS} onChange={onChange} />);
    const trigger = container!.querySelector<HTMLButtonElement>('[data-guide="View"]')!;
    const dialog = openMenu()!;
    expect(dialog.parentElement).toBe(document.body);
    expect(document.activeElement).toBe(button('Title safe area'));
    const grid = button('Grid');
    act(() => {
      grid.dispatchEvent(new Event('pointerdown', { bubbles: true }));
      grid.click();
    });
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(dialog.isConnected).toBe(true);

    const first = button('Title safe area');
    const last = button('16:9');
    act(() => {
      first.focus();
      first.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'Tab',
          shiftKey: true,
          bubbles: true,
          cancelable: true,
        }),
      );
    });
    expect(document.activeElement).toBe(last);
    act(() =>
      last.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'Tab',
          bubbles: true,
          cancelable: true,
        }),
      ),
    );
    expect(document.activeElement).toBe(first);
    act(() =>
      document.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'Escape',
          bubbles: true,
        }),
      ),
    );
    expect(dialog.isConnected).toBe(false);
    expect(document.activeElement).toBe(trigger);
    expect(trigger.getAttribute('aria-expanded')).toBe('false');

    const reopened = openMenu()!;
    act(() => document.body.dispatchEvent(new Event('pointerdown', { bubbles: true })));
    expect(reopened.isConnected).toBe(false);
  });

  it('bounds the drawer to a resized Monitor body and narrow viewport, then disconnects', () => {
    let panelTop = 180;
    let notifyResize: (() => void) | undefined;
    const disconnect = vi.fn();
    vi.stubGlobal(
      'ResizeObserver',
      class {
        constructor(callback: () => void) {
          notifyResize = callback;
        }
        observe = vi.fn();
        disconnect = disconnect;
      },
    );
    vi.stubGlobal('innerWidth', 1200);
    vi.stubGlobal('innerHeight', 800);
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (
      this: HTMLElement,
    ) {
      if (this.classList.contains('monitor-panel'))
        return new DOMRect(700, panelTop, 400, 600 - panelTop);
      if (this.classList.contains('monitor-view-trigger')) return new DOMRect(950, 600, 28, 28);
      return new DOMRect();
    });
    mount(
      <div className="monitor-panel">
        <MonitorViewMenu options={DEFAULT_MONITOR_VIEW_OPTIONS} onChange={() => undefined} />
      </div>,
    );
    const dialog = openMenu()!;
    expect(dialog.style.width).toBe('248px');
    expect(dialog.style.left).toBe('730px');
    expect(dialog.style.bottom).toBe('204px');
    expect(dialog.style.maxHeight).toBe('min(20rem, 408px)');

    act(() => button('Grid').focus());
    panelTop = 500;
    act(() => notifyResize?.());
    expect(dialog.style.maxHeight).toBe('min(20rem, 88px)');
    expect(document.activeElement).toBe(button('Grid'));
    vi.stubGlobal('innerWidth', 220);
    act(() => window.dispatchEvent(new Event('resize')));
    expect(dialog.style.width).toBe('204px');
    expect(dialog.style.left).toBe('8px');
    act(() =>
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })),
    );
    expect(disconnect).toHaveBeenCalledTimes(1);
  });

  it('opens below the header tools and clamps to the narrow viewport without stealing focus', () => {
    vi.stubGlobal('innerWidth', 220);
    vi.stubGlobal('innerHeight', 168);
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (
      this: HTMLElement,
    ) {
      if (this.classList.contains('monitor-header-scale')) return new DOMRect(90, 34, 128, 28);
      if (this.classList.contains('monitor-view-trigger')) return new DOMRect(196, 36, 22, 22);
      return new DOMRect();
    });
    mount(
      <div className="monitor-header-scale">
        <MonitorViewMenu options={DEFAULT_MONITOR_VIEW_OPTIONS} onChange={() => undefined} />
      </div>,
    );
    const dialog = openMenu()!;
    expect(dialog.parentElement).toBe(document.body);
    expect(dialog.style.top).toBe('66px');
    expect(dialog.style.bottom).toBe('');
    expect(dialog.style.width).toBe('204px');
    expect(dialog.style.left).toBe('8px');
    expect(dialog.style.maxHeight).toBe('min(20rem, 94px)');
    expect(document.activeElement).toBe(button('Title safe area'));
    act(() => button('Grid').focus());

    vi.stubGlobal('innerHeight', 138);
    act(() => window.dispatchEvent(new Event('resize')));
    expect(dialog.style.maxHeight).toBe('min(20rem, 64px)');
    expect(document.activeElement).toBe(button('Grid'));
  });

  it('keeps the fullscreen fallback popup inside the fullscreen panel', () => {
    mount(
      <div className="monitor-panel">
        <MonitorViewMenu options={DEFAULT_MONITOR_VIEW_OPTIONS} onChange={() => undefined} />
      </div>,
    );
    const panel = container!.querySelector('.monitor-panel')!;
    const trigger = panel.querySelector('[data-guide="View"]');
    Object.defineProperty(document, 'fullscreenElement', { configurable: true, value: panel });
    try {
      const dialog = openMenu()!;
      expect(dialog.parentElement).toBe(panel);
      expect(dialog.style.top).toBe('');
      expect(dialog.style.bottom).not.toBe('');
      act(() =>
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })),
      );
      expect(dialog.isConnected).toBe(false);
      expect(document.activeElement).toBe(trigger);
    } finally {
      Reflect.deleteProperty(document, 'fullscreenElement');
    }
  });

  it('disables Clear guides when there are none', () => {
    mount(<MonitorViewMenu options={DEFAULT_MONITOR_VIEW_OPTIONS} onChange={() => undefined} />);
    openMenu();
    expect(button('Clear guides').disabled).toBe(true);
  });
});

describe('Monitor View options are saved per user', () => {
  function Harness({ store }: { readonly store: UiPreferenceStorage }) {
    const [options, setOptions] = useMonitorViewOptions(store);
    return (
      <>
        <span data-testid="saved-grid">{String(options.grid)}</span>
        <span data-testid="view-options">{JSON.stringify(options)}</span>
        <button
          data-testid="add-guide"
          onClick={() =>
            setOptions((current) => ({
              ...current,
              guides: [
                ...current.guides,
                { axis: 'x', position: (current.guides.length + 1) * 10 },
              ],
            }))
          }
        >
          Add guide
        </button>
        <button
          data-testid="move-guide"
          onClick={() =>
            setOptions((current) => ({
              ...current,
              guides: current.guides.map((guide, index) =>
                index === 0 ? { ...guide, position: guide.position + 5 } : guide,
              ),
            }))
          }
        >
          Move guide
        </button>
        <MonitorViewMenu options={options} onChange={setOptions} />
      </>
    );
  }

  function viewOptions(): MonitorViewOptions {
    return JSON.parse(container!.querySelector('[data-testid="view-options"]')!.textContent!);
  }

  function clickGuide(action: 'add' | 'move') {
    act(() =>
      container!.querySelector<HTMLButtonElement>('[data-testid="' + action + '-guide"]')!.click(),
    );
  }

  it('writes a switch to the preferences and reads it back after a reload', () => {
    const store = storage();
    mount(<Harness store={store} />);
    openMenu();
    act(() => button('Grid').click());
    expect(container?.querySelector('[data-testid="saved-grid"]')?.textContent).toBe('true');
    expect(loadEditorUiPreferences(store).monitorView?.grid).toBe(true);

    act(() => root?.unmount());
    container?.remove();
    mount(<Harness store={store} />);
    expect(container?.querySelector('[data-testid="saved-grid"]')?.textContent).toBe('true');
  });

  it('keeps the view working for the session when storage refuses to save', () => {
    const store = {
      getItem: () => null,
      setItem: () => {
        throw new Error('quota');
      },
      removeItem: () => undefined,
    };
    mount(<Harness store={store} />);
    openMenu();
    act(() => button('Rulers and guides').click());
    expect(container?.querySelector('[data-testid="saved-grid"]')?.textContent).toBe('false');
    expect(button('Rulers and guides').getAttribute('aria-checked')).toBe('true');
    act(() => button('Grid').click());
    expect(viewOptions()).toMatchObject({ rulers: true, grid: true });
  });

  it('keeps successive switches and guide edits cumulative when malformed profile bytes cannot be replaced', () => {
    const malformed = '{preserved malformed UI';
    const raw = storage({ [EDITOR_UI_PREFERENCES_KEY]: malformed });
    const store: UiPreferenceStorage = {
      getItem: raw.getItem,
      setItem: () => {
        throw new ProfileSettingsError(
          'PROFILE_INVALID',
          'Malformed profile bytes were preserved.',
        );
      },
    };
    mount(<Harness store={store} />);
    openMenu();
    act(() => button('Rulers and guides').click());
    act(() => button('Grid').click());
    clickGuide('add');
    clickGuide('add');
    clickGuide('move');
    expect(viewOptions()).toMatchObject({
      rulers: true,
      grid: true,
      guides: [
        { axis: 'x', position: 15 },
        { axis: 'x', position: 20 },
      ],
    });
    expect(raw.values.get(EDITOR_UI_PREFERENCES_KEY)).toBe(malformed);
  });

  it('can save cumulative session changes when storage starts accepting writes again', () => {
    const raw = storage();
    let refuse = true;
    const store: UiPreferenceStorage = {
      getItem: raw.getItem,
      setItem: (key, value) => {
        if (refuse) throw new Error('quota');
        raw.setItem(key, value);
      },
    };
    mount(<Harness store={store} />);
    openMenu();
    act(() => button('Rulers and guides').click());
    act(() => button('Grid').click());
    clickGuide('add');
    expect(raw.values.has(EDITOR_UI_PREFERENCES_KEY)).toBe(false);
    refuse = false;
    act(() => button('Title safe area').click());
    expect(loadEditorUiPreferences(raw).monitorView).toMatchObject({
      rulers: true,
      grid: true,
      titleSafe: true,
      guides: [{ axis: 'x', position: 10 }],
    });
  });

  it('still refuses a guide edit when persisted guides change during a session-only fallback', () => {
    const raw = storage();
    raw.setItem(
      EDITOR_UI_PREFERENCES_KEY,
      JSON.stringify({
        ...loadEditorUiPreferences(raw),
        monitorView: { ...DEFAULT_MONITOR_VIEW_OPTIONS, guides: [{ axis: 'x', position: 40 }] },
      }),
    );
    const writes = vi.fn(() => {
      throw new ProfileSettingsError('PROFILE_INVALID', 'Stored data is preserved.');
    });
    const store: UiPreferenceStorage = { getItem: raw.getItem, setItem: writes };
    mount(<Harness store={store} />);
    openMenu();
    act(() => button('Rulers and guides').click());
    const external = JSON.stringify({
      ...loadEditorUiPreferences(raw),
      monitorView: { ...DEFAULT_MONITOR_VIEW_OPTIONS, guides: [{ axis: 'x', position: 90 }] },
    });
    raw.setItem(EDITOR_UI_PREFERENCES_KEY, external);
    const beforeWrites = writes.mock.calls.length;
    clickGuide('move');
    expect(viewOptions().guides).toEqual([{ axis: 'x', position: 90 }]);
    expect(writes).toHaveBeenCalledTimes(beforeWrites);
    expect(raw.values.get(EDITOR_UI_PREFERENCES_KEY)).toBe(external);
  });

  it('keeps the preference key stable', () => {
    expect(EDITOR_UI_PREFERENCES_KEY).toBe('joy-media.editor-ui-preferences.v2');
  });
});
