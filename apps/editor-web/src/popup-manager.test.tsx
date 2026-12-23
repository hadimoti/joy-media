// @vitest-environment jsdom
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { act, useEffect } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  POPUP_PORTAL_ATTRIBUTE,
  PopupProvider,
  useNestedPopupLayer,
  usePopup,
  usePopupManager,
  usePopupsClosedWhile,
  type PopupManager,
} from './popup-manager.js';
import { AppMenuBar } from './AppMenuBar.js';
import { WorkspaceSwitcher } from './WorkspaceSwitcher.js';
import { AgentPresenceProvider, createAgentPresenceStore } from './agent-presence.js';
import {
  POPUP_IDS,
  REGISTERED_POPUP_IDS,
  actionOverflowPopupId,
  appMenuPopupId,
} from './popup-ids.js';

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

// Every popup id the app registers: the static ids, one id per menu-bar group, and one
// panel-header overflow menu (its id is per instance; one instance stands for all).
const ALL_POPUP_IDS: readonly string[] = [
  ...REGISTERED_POPUP_IDS,
  actionOverflowPopupId('panel-sample'),
];

function PopupButton({ id }: { readonly id: string }) {
  const popup = usePopup(id);
  return (
    <div ref={popup.rootRef}>
      <button
        type="button"
        data-trigger={id}
        aria-haspopup="menu"
        aria-expanded={popup.open}
        onClick={(event) => popup.toggle(event.currentTarget)}
      >
        {id}
      </button>
      {popup.open && (
        <ul role="menu" data-menu={id}>
          <li>
            <button type="button" role="menuitem" data-item={id} onClick={() => popup.close()}>
              Item {id}
            </button>
          </li>
        </ul>
      )}
    </div>
  );
}

// A root that is detached and attached again on every render, as the old aspect-ratio selector did.
function InlineRootPopup() {
  const popup = usePopup(POPUP_IDS.canvasFormat);
  return (
    <div ref={(element) => popup.rootRef(element)}>
      <button
        type="button"
        data-trigger={POPUP_IDS.canvasFormat}
        onClick={(event) => popup.toggle(event.currentTarget)}
      >
        inline
      </button>
      {popup.open && (
        <ul role="menu" data-menu={POPUP_IDS.canvasFormat}>
          <li>
            <button type="button" role="menuitem">
              inline item
            </button>
          </li>
        </ul>
      )}
    </div>
  );
}

// A toolbar button outside the popup's root, like the command palette's toolbar button.
function ToolbarToggle() {
  const popup = usePopup(POPUP_IDS.commandPalette);
  return (
    <>
      <button
        type="button"
        data-trigger="toolbar"
        aria-haspopup="dialog"
        aria-expanded={popup.open}
        onClick={(event) => popup.toggle(event.currentTarget)}
      >
        Toolbar
      </button>
      {popup.open && (
        <section ref={popup.rootRef} role="dialog" aria-label="Palette" data-menu="palette">
          <input />
        </section>
      )}
    </>
  );
}

const EDIT_MENU_ID = appMenuPopupId('edit');

// Mirrors App.tsx: a toolbar button toggles the command palette, while Ctrl+K and an Edit
// menu item open it without the toolbar button as the opener.
function PaletteToolbar() {
  const manager = usePopupManager();
  const palette = usePopup(POPUP_IDS.commandPalette);
  const edit = usePopup(EDIT_MENU_ID);
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (!event.ctrlKey || event.key.toLowerCase() !== 'k') return;
      event.preventDefault();
      manager.toggle(POPUP_IDS.commandPalette);
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [manager]);
  return (
    <>
      <div ref={edit.rootRef}>
        <button
          type="button"
          data-trigger="edit"
          aria-haspopup="menu"
          aria-expanded={edit.open}
          onClick={(event) => edit.toggle(event.currentTarget)}
        >
          Edit
        </button>
        {edit.open && (
          <ul role="menu" data-menu={EDIT_MENU_ID}>
            <li>
              <button
                type="button"
                role="menuitem"
                data-item="palette"
                onClick={() => {
                  edit.close();
                  manager.open(POPUP_IDS.commandPalette);
                }}
              >
                Command palette
              </button>
            </li>
          </ul>
        )}
      </div>
      <button
        type="button"
        data-trigger="toolbar"
        data-popup-trigger={POPUP_IDS.commandPalette}
        aria-haspopup="dialog"
        aria-expanded={palette.open}
        onClick={(event) => palette.toggle(event.currentTarget)}
      >
        Palette
      </button>
      {palette.open && (
        <section
          ref={palette.rootRef}
          role="dialog"
          aria-label="Command palette"
          data-menu={POPUP_IDS.commandPalette}
        >
          <input />
        </section>
      )}
    </>
  );
}

function DialogGuard({ open }: { readonly open: boolean }) {
  usePopupsClosedWhile(open);
  return open ? <section role="dialog" aria-modal="true" data-dialog="on" /> : null;
}

function Harness({
  dialogOpen = false,
  omit,
}: {
  readonly dialogOpen?: boolean;
  readonly omit?: string;
}) {
  return (
    <PopupProvider>
      {ALL_POPUP_IDS.filter((id) => id !== omit).map((id) => (
        <PopupButton key={id} id={id} />
      ))}
      <button type="button" data-testid="other-button">
        Other button
      </button>
      <input data-testid="text-input" />
      <p data-testid="plain-background">Background</p>
      <DialogGuard open={dialogOpen} />
    </PopupProvider>
  );
}

let container: HTMLDivElement | undefined;
let root: Root | undefined;

async function render(element: React.ReactElement) {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => root?.render(element));
}

async function rerender(element: React.ReactElement) {
  await act(async () => root?.render(element));
}

afterEach(async () => {
  await act(async () => root?.unmount());
  container?.remove();
  root = undefined;
  container = undefined;
});

function query<T extends Element>(selector: string): T {
  const found = container?.querySelector<T>(selector);
  if (found === null || found === undefined) throw new Error(`missing ${selector}`);
  return found;
}

function trigger(id: string): HTMLButtonElement {
  return query<HTMLButtonElement>(`[data-trigger="${id}"]`);
}

function menu(id: string): Element | null {
  return container?.querySelector(`[data-menu="${id}"]`) ?? null;
}

function openMenuCount(): number {
  return container?.querySelectorAll('[role="menu"], [data-menu="palette"]').length ?? 0;
}

// A real click sends pointerdown (which closes other popups) before focus and click.
async function click(element: HTMLElement) {
  await act(async () => {
    element.dispatchEvent(new Event('pointerdown', { bubbles: true }));
    element.focus();
    element.click();
  });
}

async function pointerDown(element: HTMLElement) {
  await act(async () => {
    element.dispatchEvent(new Event('pointerdown', { bubbles: true }));
  });
}

async function pressKey(element: HTMLElement, key: string) {
  await act(async () => {
    element.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true }));
  });
}

async function flushTimers() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

describe('one popup open at a time', () => {
  const pairs = ALL_POPUP_IDS.flatMap((first) =>
    ALL_POPUP_IDS.filter((second) => second !== first).map((second) => [first, second] as const),
  );

  it.each(pairs)('opening %s then %s closes %s', async (first, second) => {
    await render(<Harness />);

    await click(trigger(first));
    expect(menu(first)).not.toBeNull();

    await click(trigger(second));
    expect(menu(first)).toBeNull();
    expect(menu(second)).not.toBeNull();
    expect(trigger(first).getAttribute('aria-expanded')).toBe('false');
    expect(trigger(second).getAttribute('aria-expanded')).toBe('true');
    expect(openMenuCount()).toBe(1);
  });

  it('never has two popups open after a run through every trigger', async () => {
    await render(<Harness />);

    for (const id of [...ALL_POPUP_IDS, ...ALL_POPUP_IDS]) {
      await click(trigger(id));
      expect(openMenuCount()).toBeLessThanOrEqual(1);
    }
  });

  it.each(ALL_POPUP_IDS)(
    '%s closes on its trigger a second time and focus returns to it',
    async (id) => {
      await render(<Harness />);

      await click(trigger(id));
      expect(menu(id)).not.toBeNull();
      await click(trigger(id));
      expect(menu(id)).toBeNull();
      expect(document.activeElement).toBe(trigger(id));
    },
  );

  it.each(ALL_POPUP_IDS)('%s: Escape closes it and returns focus to its trigger', async (id) => {
    await render(<Harness />);

    await click(trigger(id));
    const item = query<HTMLButtonElement>(`[data-item="${id}"]`);
    await act(async () => item.focus());
    await pressKey(item, 'Escape');

    expect(menu(id)).toBeNull();
    expect(document.activeElement).toBe(trigger(id));
  });

  it.each(ALL_POPUP_IDS)(
    '%s: an outside click on plain background closes it and returns focus to its trigger',
    async (id) => {
      await render(<Harness />);

      await click(trigger(id));
      const background = query<HTMLElement>('[data-testid="plain-background"]');
      await pointerDown(background);
      await flushTimers();

      expect(menu(id)).toBeNull();
      expect(document.activeElement).toBe(trigger(id));
    },
  );

  it('does not steal focus after an outside dismissal when focus moves before deferred restoration', async () => {
    await render(<Harness />);
    const id = ALL_POPUP_IDS[0]!;
    await click(trigger(id));
    const item = query<HTMLButtonElement>(`[data-item="${id}"]`);
    const other = query<HTMLButtonElement>('[data-testid="other-button"]');
    await act(async () => item.focus());
    vi.useFakeTimers();
    try {
      await pointerDown(query<HTMLElement>('[data-testid="plain-background"]'));
      await act(async () => other.focus());
      await act(async () => {
        vi.runAllTimers();
      });
    } finally {
      vi.useRealTimers();
    }
    expect(document.activeElement).toBe(other);
  });

  it.each(ALL_POPUP_IDS)(
    '%s: an outside click on another focusable control closes it and keeps that control focused',
    async (id) => {
      await render(<Harness />);

      await click(trigger(id));
      const other = query<HTMLButtonElement>('[data-testid="other-button"]');
      await act(async () => {
        other.dispatchEvent(new Event('pointerdown', { bubbles: true }));
        other.focus();
      });
      await flushTimers();

      expect(menu(id)).toBeNull();
      expect(document.activeElement).toBe(other);
    },
  );

  it.each(ALL_POPUP_IDS)(
    '%s: an outside click into a text field closes it and leaves the text field focused',
    async (id) => {
      await render(<Harness />);

      await click(trigger(id));
      const input = query<HTMLInputElement>('[data-testid="text-input"]');
      await act(async () => {
        input.dispatchEvent(new Event('pointerdown', { bubbles: true }));
        input.focus();
      });
      await flushTimers();

      expect(menu(id)).toBeNull();
      expect(document.activeElement).toBe(input);
    },
  );

  it.each(ALL_POPUP_IDS)(
    '%s: choosing an item closes it and returns focus to its trigger',
    async (id) => {
      await render(<Harness />);

      await click(trigger(id));
      await click(query<HTMLButtonElement>(`[data-item="${id}"]`));

      expect(menu(id)).toBeNull();
      expect(document.activeElement).toBe(trigger(id));
    },
  );

  it.each(ALL_POPUP_IDS)('%s: a dialog that opens closes it', async (id) => {
    await render(<Harness />);

    await click(trigger(id));
    expect(menu(id)).not.toBeNull();

    await rerender(<Harness dialogOpen />);

    expect(menu(id)).toBeNull();
    expect(openMenuCount()).toBe(0);
    expect(query('[data-dialog="on"]')).not.toBeNull();
  });

  it('a popup whose root unmounts while open is closed, so it opens again on remount', async () => {
    await render(<Harness />);

    await click(trigger(POPUP_IDS.workspaceSwitcher));
    expect(menu(POPUP_IDS.workspaceSwitcher)).not.toBeNull();

    await rerender(<Harness omit={POPUP_IDS.workspaceSwitcher} />);
    await rerender(<Harness />);

    expect(menu(POPUP_IDS.workspaceSwitcher)).toBeNull();
    expect(trigger(POPUP_IDS.workspaceSwitcher).getAttribute('aria-expanded')).toBe('false');

    await click(trigger(POPUP_IDS.workspaceSwitcher));
    expect(menu(POPUP_IDS.workspaceSwitcher)).not.toBeNull();
  });

  it('a root that detaches and re-attaches on every render keeps its popup open', async () => {
    await render(<InlineRootPopup />);

    await click(trigger(POPUP_IDS.canvasFormat));
    expect(menu(POPUP_IDS.canvasFormat)).not.toBeNull();

    await rerender(<InlineRootPopup />);
    await rerender(<InlineRootPopup />);

    expect(menu(POPUP_IDS.canvasFormat)).not.toBeNull();
  });

  it('a click on the opener of a popup whose root is outside it closes the popup once', async () => {
    await render(<ToolbarToggle />);

    await click(trigger('toolbar'));
    expect(menu('palette')).not.toBeNull();

    // The pointer goes down on the opener first: the popup must stay open for the click.
    await pointerDown(trigger('toolbar'));
    expect(menu('palette')).not.toBeNull();

    await click(trigger('toolbar'));
    expect(menu('palette')).toBeNull();
    expect(document.activeElement).toBe(trigger('toolbar'));

    await click(trigger('toolbar'));
    expect(menu('palette')).not.toBeNull();
  });
});

// Reads the component sources: every popup id a component passes to the manager must be
// in the registry. Calls through `usePopup`, `openPopup`, `closePopup` and `togglePopup`
// must use a listed literal or a registry reference.
const REGISTRY_REFERENCE = /^(POPUP_IDS\.\w+|appMenuPopupId\(|actionOverflowPopupId\()/;
const POPUP_CALL = /\b(?:usePopup|openPopup|closePopup|togglePopup)\(\s*/g;

function scanPopupCalls(source: string): { calls: number; problems: string[] } {
  const problems: string[] = [];
  let calls = 0;
  for (const match of source.matchAll(POPUP_CALL)) {
    calls += 1;
    const rest = source.slice((match.index ?? 0) + match[0].length);
    const quote = rest[0];
    if (quote === "'" || quote === '"' || quote === '`') {
      const end = rest.indexOf(quote, 1);
      const literal = end === -1 ? rest.slice(1) : rest.slice(1, end);
      if (literal.includes('${') || !REGISTERED_POPUP_IDS.includes(literal)) problems.push(literal);
    } else if (!REGISTRY_REFERENCE.test(rest)) {
      problems.push(rest.slice(0, 40));
    }
  }
  return { calls, problems };
}

function sourceFiles(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) return sourceFiles(path);
    const isComponent =
      /\.(ts|tsx)$/.test(entry.name) &&
      !/\.test\.|\.d\.ts$/.test(entry.name) &&
      entry.name !== 'popup-manager.tsx';
    return isComponent ? [path] : [];
  });
}

describe('popup registry', () => {
  const SOURCE_DIR = dirname(fileURLToPath(import.meta.url));

  it('lists every popup id a component registers', () => {
    let calls = 0;
    const problems: string[] = [];
    for (const file of sourceFiles(SOURCE_DIR)) {
      const scan = scanPopupCalls(readFileSync(file, 'utf8'));
      calls += scan.calls;
      problems.push(...scan.problems.map((problem) => `${relative(SOURCE_DIR, file)}: ${problem}`));
    }

    expect(problems).toEqual([]);
    // Guards against the scan matching nothing at all.
    expect(calls).toBeGreaterThan(10);
  });

  it('reports a popup id that a component registers without listing it', () => {
    expect(scanPopupCalls("usePopup('rogue-popup')").problems).toEqual(['rogue-popup']);
    expect(scanPopupCalls('closePopup(`action-overflow:${key}`)').problems).toHaveLength(1);
    expect(scanPopupCalls('openPopup(makeId())').problems).toHaveLength(1);
    expect(scanPopupCalls('usePopup(POPUP_IDS.commandPalette)').problems).toEqual([]);
    expect(scanPopupCalls("togglePopup('command-palette')").problems).toEqual([]);
  });
});

describe('app menu bar on the popup manager', () => {
  const props = {
    canUndo: true,
    canRedo: true,
    hasSelection: true,
    supportsSpeed: true,
    exporting: false,
    onAction: vi.fn(),
    onToggleFollowAgentTarget: vi.fn(),
    onClearFollowAgentTarget: vi.fn(),
  };

  function menubarTrigger(label: string): HTMLButtonElement {
    const found = [
      ...(container?.querySelectorAll<HTMLButtonElement>('.app-menu-trigger') ?? []),
    ].find((button) => button.textContent === label);
    if (found === undefined) throw new Error(`missing menu ${label}`);
    return found;
  }

  it('follows only the selected run even when presence is cleared and replaced in one render', async () => {
    const store = createAgentPresenceStore();
    const onShowAgentTarget = vi.fn();
    const onClearFollowAgentTarget = vi.fn();
    const firstTarget = { panelId: 'timeline' as const };
    const nextTarget = { panelId: 'inspector' as const };
    function publish(runId: string, target: typeof firstTarget | typeof nextTarget) {
      store.beginRun(runId, 1);
      store.dispatch({
        protocolVersion: 1,
        runId,
        seq: 1,
        at: '2026-11-23T12:00:00.000Z',
        revision: 1,
        kind: 'activity',
        phase: 'thinking',
        targets: [target],
      });
    }

    publish('first', firstTarget);
    await render(
      <AgentPresenceProvider store={store}>
        <PopupProvider>
          <AppMenuBar
            {...props}
            followedAgentRunId="first"
            onShowAgentTarget={onShowAgentTarget}
            onClearFollowAgentTarget={onClearFollowAgentTarget}
          />
        </PopupProvider>
      </AgentPresenceProvider>,
    );
    expect(onShowAgentTarget).toHaveBeenCalledOnce();
    expect(onShowAgentTarget).toHaveBeenCalledWith(firstTarget, true);
    await click(menubarTrigger('Joy Code'));
    const follow = container?.querySelector('[role="menuitemcheckbox"]');
    expect(follow?.getAttribute('aria-checked')).toBe('true');

    await act(async () => {
      store.clear();
      publish('next', nextTarget);
    });
    expect(onShowAgentTarget).toHaveBeenCalledOnce();
    expect(onClearFollowAgentTarget).toHaveBeenCalledWith('first');
    expect(follow?.getAttribute('aria-checked')).toBe('false');
  });

  it('dispatches a replacement Follow target when clip and track IDs match while a popup is open', async () => {
    const store = createAgentPresenceStore();
    const onShowAgentTarget = vi.fn();
    const clip = { panelId: 'timeline', entity: { kind: 'clip', id: 'shared' } } as const;
    const track = { panelId: 'timeline', entity: { kind: 'track', id: 'shared' } } as const;
    store.beginRun('same-id', 1);
    const publish = (target: typeof clip | typeof track, seq: number) =>
      store.dispatch({
        protocolVersion: 1,
        runId: 'same-id',
        seq,
        at: '2026-11-23T12:00:00.000Z',
        revision: 1,
        kind: 'activity',
        phase: 'thinking',
        targets: [target],
      });
    publish(clip, 1);
    await render(
      <AgentPresenceProvider store={store}>
        <PopupProvider>
          <AppMenuBar
            {...props}
            followedAgentRunId="same-id"
            onShowAgentTarget={onShowAgentTarget}
          />
        </PopupProvider>
      </AgentPresenceProvider>,
    );
    expect(onShowAgentTarget).toHaveBeenLastCalledWith(clip, true);
    await click(menubarTrigger('Joy Code'));
    await act(async () => {
      publish(track, 2);
    });
    expect(onShowAgentTarget).toHaveBeenCalledTimes(2);
    expect(onShowAgentTarget).toHaveBeenLastCalledWith(track, true);
    await act(async () => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    expect(onShowAgentTarget).toHaveBeenCalledTimes(2);
  });

  it('opens the Creative Brief when its validated result fails', async () => {
    const store = createAgentPresenceStore();
    const onShowAgentTarget = vi.fn();
    const target = { panelId: 'agent', capability: 'creative-brief' } as const;
    store.beginRun('brief', 1);
    store.dispatch({
      protocolVersion: 1,
      runId: 'brief',
      seq: 1,
      at: '2026-11-23T12:00:00.000Z',
      revision: 1,
      kind: 'failed',
      phase: 'failed',
      targets: [target],
    });
    await render(
      <AgentPresenceProvider store={store}>
        <PopupProvider>
          <AppMenuBar {...props} onShowAgentTarget={onShowAgentTarget} />
        </PopupProvider>
      </AgentPresenceProvider>,
    );
    await click(menubarTrigger('Joy Code'));
    const action = [
      ...(container?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]') ?? []),
    ].find((item) => item.textContent?.startsWith('View error'));
    if (action === undefined) throw new Error('missing Creative Brief error action');
    await click(action);
    expect(onShowAgentTarget).toHaveBeenCalledWith(target);
  });

  it.each([
    ['File', 'Projects Library', 'file.projects'],
    ['File', 'Import Editable Project', 'file.projectImport'],
    ['Window', 'Focus next panel', 'window.focusNextPanel'],
    ['Window', 'Close Window', 'window.close'],
  ])('retains a deliberate focus handoff from %s > %s', async (group, label, actionId) => {
    const onAction = vi.fn(() => {
      container?.querySelector<HTMLButtonElement>('[data-draft-save]')?.focus();
      return 'preserve-focus' as const;
    });
    await render(
      <PopupProvider>
        <AppMenuBar {...props} onAction={onAction} />
        <button data-draft-save="">Save text</button>
      </PopupProvider>,
    );
    await click(menubarTrigger(group));
    const action = Array.from(
      container!.querySelectorAll<HTMLButtonElement>('[role="menuitem"]'),
    ).find((item) => item.querySelector('.app-menu-item-label')?.textContent?.startsWith(label));
    if (action === undefined) throw new Error('missing menu item ' + label);
    await act(async () => action.focus());
    await click(action);
    expect(onAction).toHaveBeenCalledExactlyOnceWith(actionId);
    expect(container?.querySelectorAll('[role="menu"]').length).toBe(0);
    expect(document.activeElement).toBe(container?.querySelector('[data-draft-save]'));
  });

  it('restores the opener for an ordinary action without a handoff', async () => {
    const onAction = vi.fn();
    await render(
      <PopupProvider>
        <AppMenuBar {...props} onAction={onAction} />
      </PopupProvider>,
    );
    await click(menubarTrigger('File'));
    const action = Array.from(
      container!.querySelectorAll<HTMLButtonElement>('[role="menuitem"]'),
    ).find((item) =>
      item
        .querySelector('.app-menu-item-label')
        ?.textContent?.startsWith('Export Editable Project'),
    );
    if (action === undefined) throw new Error('missing export menu item');
    await act(async () => action.focus());
    await click(action);
    expect(onAction).toHaveBeenCalledExactlyOnceWith('file.projectExport');
    expect(document.activeElement).toBe(menubarTrigger('File'));
  });

  it('hovering another menu moves the open menu and Escape returns focus to the menu that is open', async () => {
    await render(
      <PopupProvider>
        <AppMenuBar {...props} />
      </PopupProvider>,
    );

    await click(menubarTrigger('File'));
    expect(container?.querySelectorAll('[role="menu"]').length).toBe(1);
    expect(menubarTrigger('File').getAttribute('aria-expanded')).toBe('true');

    await act(async () => {
      menubarTrigger('Edit').dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
    });
    expect(menubarTrigger('File').getAttribute('aria-expanded')).toBe('false');
    expect(menubarTrigger('Edit').getAttribute('aria-expanded')).toBe('true');
    expect(container?.querySelectorAll('[role="menu"]').length).toBe(1);

    const editItem = container?.querySelector<HTMLButtonElement>('[role="menu"] [role="menuitem"]');
    if (editItem === null || editItem === undefined) throw new Error('missing menu item');
    await act(async () => editItem.focus());
    await pressKey(editItem, 'Escape');

    expect(container?.querySelectorAll('[role="menu"]').length).toBe(0);
    expect(document.activeElement).toBe(menubarTrigger('Edit'));
  });

  it('a click on the title a hover just opened keeps that menu open; the next click closes it (LTP-055)', async () => {
    await render(
      <PopupProvider>
        <AppMenuBar {...props} />
      </PopupProvider>,
    );

    await click(menubarTrigger('File'));
    await act(async () => {
      menubarTrigger('Edit').dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
    });
    await click(menubarTrigger('Edit'));
    expect(menubarTrigger('Edit').getAttribute('aria-expanded')).toBe('true');
    expect(menubarTrigger('File').getAttribute('aria-expanded')).toBe('false');
    expect(container?.querySelectorAll('[role="menu"]').length).toBe(1);

    await click(menubarTrigger('Edit'));
    expect(container?.querySelectorAll('[role="menu"]').length).toBe(0);
  });
});

describe('command palette toggled from its toolbar button', () => {
  const PALETTE = POPUP_IDS.commandPalette;

  async function pressCtrlK() {
    await act(async () => {
      document.body.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'k', ctrlKey: true, bubbles: true }),
      );
    });
  }

  it('a click on the toolbar button closes the palette that Ctrl+K opened, and the next click reopens it', async () => {
    await render(
      <PopupProvider>
        <PaletteToolbar />
      </PopupProvider>,
    );

    await pressCtrlK();
    expect(menu(PALETTE)).not.toBeNull();

    await click(trigger('toolbar'));
    expect(menu(PALETTE)).toBeNull();
    expect(trigger('toolbar').getAttribute('aria-expanded')).toBe('false');
    await flushTimers();
    expect(menu(PALETTE)).toBeNull();

    await click(trigger('toolbar'));
    expect(menu(PALETTE)).not.toBeNull();
  });

  it('a click on the toolbar button closes the palette that an Edit menu item opened, and the next click reopens it', async () => {
    await render(
      <PopupProvider>
        <PaletteToolbar />
      </PopupProvider>,
    );

    await click(trigger('edit'));
    await click(query<HTMLButtonElement>('[data-item="palette"]'));
    expect(menu(PALETTE)).not.toBeNull();

    await click(trigger('toolbar'));
    expect(menu(PALETTE)).toBeNull();
    await flushTimers();
    expect(menu(PALETTE)).toBeNull();

    await click(trigger('toolbar'));
    expect(menu(PALETTE)).not.toBeNull();
  });

  it('the toolbar exemption covers only the palette: a toolbar press still closes an open Edit menu', async () => {
    await render(
      <PopupProvider>
        <PaletteToolbar />
      </PopupProvider>,
    );

    await click(trigger('edit'));
    expect(menu(EDIT_MENU_ID)).not.toBeNull();

    await pointerDown(trigger('toolbar'));
    expect(menu(EDIT_MENU_ID)).toBeNull();
  });
});

// A component that uses the popup manager must attach a root, because an outside click is
// measured against it. `usePopup` controls must attach `rootRef` (here or in the child
// they are passed to). `usePopupManager` users must call `registerRoot`.
const MANAGER_USE = /\buse(?:Popup|PopupManager)\(/;
const POPUP_CONTROL = /\b(?:const|let)\s+(\w+)\s*=\s*usePopup\(/g;
const ROOT_CALLBACK = /\b(?:const|let)\s+(\w+)\s*=\s*[\w.]*registerRoot\(/g;

function scanRootRegistration(source: string, attachedElsewhere: ReadonlySet<string>): string[] {
  if (!MANAGER_USE.test(source)) return [];
  const problems: string[] = [];
  const controls = [...source.matchAll(POPUP_CONTROL)].map((match) => match[1] ?? '');
  if (controls.length === 0 && !/\bregisterRoot\(/.test(source)) {
    problems.push('uses the popup manager but never registers a root');
  }
  for (const match of source.matchAll(ROOT_CALLBACK)) {
    // A callback that is created but never used as a ref (declaration only) detaches nothing.
    const name = match[1] ?? '';
    const uses = source.match(new RegExp(`\\b${name}\\b`, 'g'))?.length ?? 0;
    if (uses < 2) problems.push(`${name} is created but never attached`);
  }
  for (const name of controls) {
    if (new RegExp(`\\b${name}\\.rootRef\\b`).test(source)) continue;
    const passedOn = new RegExp(`\\{${name}\\}`).test(source);
    if (passedOn && attachedElsewhere.has(name)) continue;
    problems.push(`${name} never attaches its rootRef`);
  }
  return problems;
}

describe('popup roots', () => {
  const SOURCE_DIR = dirname(fileURLToPath(import.meta.url));
  const files = sourceFiles(SOURCE_DIR).map((file) => ({
    name: relative(SOURCE_DIR, file),
    source: readFileSync(file, 'utf8'),
  }));
  const attachedElsewhere = new Set(
    files.flatMap(({ source }) =>
      [...source.matchAll(/\b(\w+)\.rootRef\b/g)].map((m) => m[1] ?? ''),
    ),
  );

  it('every component that uses the popup manager registers a root for its popups', () => {
    const problems = files.flatMap(({ name, source }) =>
      scanRootRegistration(source, attachedElsewhere).map((problem) => `${name}: ${problem}`),
    );

    expect(problems).toEqual([]);
  });

  it('reports a component that uses the popup manager without a root', () => {
    expect(
      scanRootRegistration(
        'const { open } = usePopupManager();\nopen(POPUP_IDS.projectMenu);',
        new Set(),
      ),
    ).toHaveLength(1);
    expect(
      scanRootRegistration(
        'const { open, registerRoot } = usePopupManager();\nconst ref = registerRoot(POPUP_IDS.projectMenu);',
        new Set(),
      ),
    ).toEqual(['ref is created but never attached']);
    expect(
      scanRootRegistration(
        'const { open, registerRoot } = usePopupManager();\nconst ref = registerRoot(POPUP_IDS.projectMenu);\n<div ref={ref} />;',
        new Set(),
      ),
    ).toEqual([]);
    expect(scanRootRegistration('const p = usePopup(POPUP_IDS.exportPreset);', new Set())).toEqual([
      'p never attaches its rootRef',
    ]);
    expect(
      scanRootRegistration('const p = usePopup(POPUP_IDS.exportPreset);\nf({p});', new Set(['p'])),
    ).toEqual([]);
    expect(scanRootRegistration('const x = 1;', new Set())).toEqual([]);
  });
});

// Hands the shared manager out of the React tree, so a test can drive a root's ref callback
// directly and control the exact order of detach, close and open.
let latestManager: PopupManager | undefined;
function ManagerProbe() {
  latestManager = usePopupManager();
  return null;
}

describe('a deferred close after a root detaches', () => {
  const ID = POPUP_IDS.exportPreset;

  function manager(): PopupManager {
    if (latestManager === undefined) throw new Error('manager not rendered');
    return latestManager;
  }

  it('does not close a popup that was closed and reopened with the same id before the microtask ran', async () => {
    await render(
      <PopupProvider>
        <ManagerProbe />
      </PopupProvider>,
    );
    const ref = manager().registerRoot(ID);
    const root = document.createElement('div');

    await act(async () => {
      manager().open(ID);
      ref(root);
    });
    expect(manager().openId).toBe(ID);

    // All three calls run in one synchronous block, so the queued deferred close has not run yet.
    await act(async () => {
      ref(null);
      manager().close(ID, { restoreFocus: false });
      manager().open(ID);
    });
    await act(async () => {});

    expect(manager().openId).toBe(ID);
  });

  it('still closes an open popup whose root detaches and is not reattached', async () => {
    await render(
      <PopupProvider>
        <ManagerProbe />
      </PopupProvider>,
    );
    const ref = manager().registerRoot(ID);
    const root = document.createElement('div');

    await act(async () => {
      manager().open(ID);
      ref(root);
    });
    await act(async () => {
      ref(null);
    });
    await act(async () => {});

    expect(manager().openId).toBeNull();
  });
});

describe('7A-05 unified popup dismissal, draft guards, portals and nested layers', () => {
  it('ignores Escape when a child control or IME composition already handled it', async () => {
    const childCancel = vi.fn();
    function DraftPopup() {
      const popup = usePopup(POPUP_IDS.canvasFormat);
      return (
        <div ref={popup.rootRef}>
          <button
            type="button"
            data-trigger={POPUP_IDS.canvasFormat}
            onClick={(event) => popup.toggle(event.currentTarget)}
          >
            Format
          </button>
          {popup.open && (
            <div role="dialog" data-menu={POPUP_IDS.canvasFormat}>
              <input
                data-testid="draft-field"
                onKeyDown={(event) => {
                  if (event.key === 'Escape') {
                    event.preventDefault();
                    childCancel();
                  }
                }}
              />
            </div>
          )}
        </div>
      );
    }

    await render(
      <PopupProvider>
        <DraftPopup />
      </PopupProvider>,
    );
    await click(trigger(POPUP_IDS.canvasFormat));
    const input = query<HTMLInputElement>('[data-testid="draft-field"]');
    await act(async () => input.focus());

    // Child draft cancel calls preventDefault: outer popup must stay open.
    await act(async () => {
      input.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }),
      );
    });
    expect(childCancel).toHaveBeenCalledOnce();
    expect(menu(POPUP_IDS.canvasFormat)).not.toBeNull();

    // IME composing Escape must also leave popup open.
    await act(async () => {
      document.body.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, isComposing: true }),
      );
    });
    expect(menu(POPUP_IDS.canvasFormat)).not.toBeNull();
  });

  it('preserves WorkspaceSwitcher draft guards, portaled menu ownership, and single-toggle invocation', async () => {
    const onChange = vi.fn();
    const onReset = vi.fn();
    await render(
      <PopupProvider>
        <WorkspaceSwitcher value="edit" onChange={onChange} onReset={onReset} />
        <div data-monitor-draft-active="">
          <button type="button" data-monitor-draft-save="">
            Save draft
          </button>
        </div>
      </PopupProvider>,
    );
    const switcherTrigger = container!.querySelector<HTMLButtonElement>(
      '.workspace-switcher-trigger',
    )!;
    const saveDraft = container!.querySelector<HTMLButtonElement>('[data-monitor-draft-save]')!;

    // While an active monitor draft exists, clicking WorkspaceSwitcher redirects focus to Save without opening.
    await click(switcherTrigger);
    expect(document.querySelector('.workspace-switcher-menu')).toBeNull();
    expect(document.activeElement).toBe(saveDraft);

    // Clear the draft guard via rerender; semantic click toggles open ONCE, portaled menu carries portal attribute.
    await rerender(
      <PopupProvider>
        <WorkspaceSwitcher value="edit" onChange={onChange} onReset={onReset} />
      </PopupProvider>,
    );
    await act(async () => {
      switcherTrigger.click();
    });
    const portalMenu = document.querySelector<HTMLElement>('.workspace-switcher-menu');
    expect(portalMenu).not.toBeNull();
    expect(portalMenu?.getAttribute(POPUP_PORTAL_ATTRIBUTE)).toBe(POPUP_IDS.workspaceSwitcher);

    // Pointer down inside the portaled menu keeps it open.
    await pointerDown(portalMenu!);
    expect(document.querySelector('.workspace-switcher-menu')).not.toBeNull();

    // Second click on trigger closes once and restores focus.
    await click(switcherTrigger);
    expect(document.querySelector('.workspace-switcher-menu')).toBeNull();
    expect(document.activeElement).toBe(switcherTrigger);
  });

  it('dismisses only the top nested layer on Escape and leaves zero stale listeners across repeated mount/close cycles', async () => {
    const docAdd = vi.spyOn(document, 'addEventListener');
    const docRemove = vi.spyOn(document, 'removeEventListener');
    const layerClosed = vi.fn();

    function NestedPopupHost({ showLayer }: { readonly showLayer: boolean }) {
      const popup = usePopup(POPUP_IDS.canvasFormat);
      useNestedPopupLayer({
        id: 'nested-submenu',
        open: popup.open && showLayer,
        contains: () => false,
        onClose: layerClosed,
      });
      return (
        <div ref={popup.rootRef}>
          <button
            type="button"
            data-trigger={POPUP_IDS.canvasFormat}
            onClick={(event) => popup.toggle(event.currentTarget)}
          >
            Outer
          </button>
          {popup.open && <div data-menu={POPUP_IDS.canvasFormat}>Outer content</div>}
        </div>
      );
    }

    await render(
      <PopupProvider>
        <NestedPopupHost showLayer />
      </PopupProvider>,
    );
    await click(trigger(POPUP_IDS.canvasFormat));
    expect(menu(POPUP_IDS.canvasFormat)).not.toBeNull();

    // First Escape closes only the top nested layer, keeping outer popup open.
    await pressKey(document.body, 'Escape');
    expect(layerClosed).toHaveBeenCalledOnce();
    expect(menu(POPUP_IDS.canvasFormat)).not.toBeNull();

    // Unmount nested layer, then repeat open/close cycles and unmount whole provider.
    await rerender(
      <PopupProvider>
        <NestedPopupHost showLayer={false} />
      </PopupProvider>,
    );
    for (let i = 0; i < 4; i += 1) {
      await click(trigger(POPUP_IDS.canvasFormat));
      await pressKey(document.body, 'Escape');
    }
    await act(async () => root?.unmount());
    root = undefined;

    expect(docAdd.mock.calls.length).toBe(docRemove.mock.calls.length);
  });
});
