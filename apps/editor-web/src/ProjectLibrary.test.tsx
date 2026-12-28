// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { BrowserKeyValueStore } from '@joy-media/project-persistence';
import { PopupProvider, usePopupManager } from './popup-manager.js';
import { POPUP_IDS } from './popup-ids.js';
import {
  PROJECT_CATALOG_KEY,
  getCatalogProject,
  trashCatalogProject,
  type ProjectCatalogEntry,
} from './project-catalog.js';
import { ProjectLibrary } from './ProjectLibrary.js';

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const NOW = '2026-11-01T10:00:00.000Z';

function memoryStore(): BrowserKeyValueStore {
  const values = new Map<string, string>();
  values.set(
    PROJECT_CATALOG_KEY,
    JSON.stringify({
      version: 4,
      projects: {
        alpha: {
          id: 'alpha',
          title: 'Alpha',
          createdAt: NOW,
          updatedAt: NOW,
          timelineProjectId: 'alpha-timeline',
          visualProjectId: 'alpha-visual',
        },
      },
    }),
  );
  return {
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => values.set(key, value),
  };
}

const noop = () => undefined;

// Shows the id of the one open popup, as the app's header and the manager see it.
function ManagerProbe() {
  const { openId } = usePopupManager();
  return <output data-testid="open-id">{openId ?? 'none'}</output>;
}

function Screen({
  storage,
  showLibrary,
  onTrash = noop,
}: {
  readonly storage: BrowserKeyValueStore;
  readonly showLibrary: boolean;
  readonly onTrash?: (entry: ProjectCatalogEntry) => void | Promise<void>;
}) {
  return (
    <PopupProvider>
      {showLibrary && (
        <ProjectLibrary
          storage={storage}
          onOpen={noop}
          onCreate={noop}
          onRename={noop}
          onDuplicate={noop}
          onTrash={onTrash}
          onRestore={noop}
          onPurge={noop}
        />
      )}
      <ManagerProbe />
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
  delete (window as Window & { joyDesktop?: unknown }).joyDesktop;
});

it('reconciles a native CLI trashed state into the Library without dropping catalog rows', async () => {
  const storage = memoryStore();
  const other = {
    id: 'other-project',
    title: 'Other',
    createdAt: NOW,
    updatedAt: NOW,
    timelineProjectId: 'other-timeline',
    visualProjectId: 'other-visual',
  };
  const catalog = JSON.parse(storage.getItem(PROJECT_CATALOG_KEY) ?? '{}') as {
    version: number;
    projects: Record<string, unknown>;
  };
  catalog.projects['other-project'] = other;
  storage.setItem(PROJECT_CATALOG_KEY, JSON.stringify(catalog));
  const invoked: string[] = [];
  Object.defineProperty(window, 'joyDesktop', {
    configurable: true,
    value: {
      channels: ['desktop.media.project.lifecycle.get'],
      async invoke(channel: string, payload: { projectId: string }) {
        invoked.push(`${channel}:${payload.projectId}`);
        return {
          version: 1,
          projectId: payload.projectId,
          kind: 'found',
          state: payload.projectId === 'alpha' ? 'trashed' : 'active',
          generation: payload.projectId === 'alpha' ? 3 : 0,
          headRevision: `head-${payload.projectId}`,
        };
      },
    },
  });
  await render(<Screen storage={storage} showLibrary />);
  await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
  expect(getCatalogProject(storage, 'alpha')?.trashedAt).toBeDefined();
  expect(getCatalogProject(storage, 'other-project')).toEqual(other);
  expect(invoked).toEqual([
    'desktop.media.project.lifecycle.get:alpha',
    'desktop.media.project.lifecycle.get:other-project',
  ]);
});

it('ignores a delayed pre-trash active snapshot after a local lifecycle action starts', async () => {
  const storage = memoryStore();
  let resolveOld!: (value: unknown) => void;
  let getCount = 0;
  Object.defineProperty(window, 'joyDesktop', {
    configurable: true,
    value: {
      channels: ['desktop.media.project.lifecycle.get'],
      invoke(channel: string, payload: { projectId: string }) {
        if (!channel.endsWith('.get')) throw new Error('unexpected lifecycle mutation');
        getCount += 1;
        if (getCount === 1) return new Promise((resolve) => (resolveOld = resolve));
        return Promise.resolve({
          version: 1,
          projectId: payload.projectId,
          kind: 'found',
          state: 'trashed',
          generation: 3,
          headRevision: 'head-current',
        });
      },
    },
  });
  await render(
    <Screen storage={storage} showLibrary onTrash={() => trashCatalogProject(storage, 'alpha')} />,
  );
  await click(actionsTrigger());
  const move = [
    ...(container?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]') ?? []),
  ].find((button) => button.textContent?.includes('Move to Trash'));
  if (move === undefined) throw new Error('missing Move to Trash action');
  await click(move);
  const confirm = [...(container?.querySelectorAll<HTMLButtonElement>('button') ?? [])].find(
    (button) => button.textContent?.includes('Move to Trash'),
  );
  if (confirm === undefined) throw new Error('missing Move to Trash confirmation');
  await click(confirm);
  await act(async () =>
    resolveOld({
      version: 1,
      projectId: 'alpha',
      kind: 'found',
      state: 'active',
      generation: 2,
      headRevision: 'head-old',
    }),
  );
  await flushMicrotasks();
  expect(getCatalogProject(storage, 'alpha')?.trashedAt).toBeDefined();
});

function query<T extends Element>(selector: string): T | null {
  return container?.querySelector<T>(selector) ?? null;
}

function actionsTrigger(): HTMLButtonElement {
  const found = query<HTMLButtonElement>('button[aria-label="Project actions for Alpha"]');
  if (found === null) throw new Error('missing project actions trigger');
  return found;
}

function projectMenu(): Element | null {
  return query('[role="menu"][aria-label="Actions for Alpha"]');
}

function openIdText(): string | null | undefined {
  return query('[data-testid="open-id"]')?.textContent;
}

// A real click sends pointerdown before focus and click.
async function click(element: HTMLElement) {
  await act(async () => {
    element.dispatchEvent(new Event('pointerdown', { bubbles: true }));
    element.focus();
    element.click();
  });
}

async function flushMicrotasks() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

describe('ProjectLibrary project menu on the popup manager', () => {
  it('opening the project menu makes it the one open popup', async () => {
    await render(<Screen storage={memoryStore()} showLibrary />);

    await click(actionsTrigger());

    expect(projectMenu()).not.toBeNull();
    expect(openIdText()).toBe(POPUP_IDS.projectMenu);
    expect(actionsTrigger().getAttribute('aria-expanded')).toBe('true');
  });

  it('unmounting the library while its menu is open leaves no stale open id', async () => {
    const storage = memoryStore();
    await render(<Screen storage={storage} showLibrary />);

    await click(actionsTrigger());
    expect(openIdText()).toBe(POPUP_IDS.projectMenu);

    await rerender(<Screen storage={storage} showLibrary={false} />);
    await flushMicrotasks();

    expect(openIdText()).toBe('none');

    await rerender(<Screen storage={storage} showLibrary />);
    await flushMicrotasks();

    expect(projectMenu()).toBeNull();
    expect(openIdText()).toBe('none');
    expect(actionsTrigger().getAttribute('aria-expanded')).toBe('false');
  });

  it('after remounting, the project menu opens again from its trigger', async () => {
    const storage = memoryStore();
    await render(<Screen storage={storage} showLibrary />);

    await click(actionsTrigger());
    await rerender(<Screen storage={storage} showLibrary={false} />);
    await flushMicrotasks();
    await rerender(<Screen storage={storage} showLibrary />);
    await flushMicrotasks();

    await click(actionsTrigger());

    expect(projectMenu()).not.toBeNull();
    expect(openIdText()).toBe(POPUP_IDS.projectMenu);
  });
});

it('opens a native picked project by its verified identity and ignores cancellation', async () => {
  const invoke = vi
    .fn()
    .mockResolvedValueOnce({ kind: 'cancelled' })
    .mockResolvedValueOnce({ kind: 'opened', projectId: 'external-folder-id' });
  Object.defineProperty(window, 'joyDesktop', {
    configurable: true,
    value: {
      channels: ['desktop.media.project.folder.pick'],
      invoke: (channel: string, payload: unknown) =>
        channel === 'desktop.media.project.folder.pick'
          ? invoke(channel, payload)
          : Promise.resolve(undefined),
    },
  });
  const onOpenSaved = vi.fn();
  await render(
    <PopupProvider>
      <ProjectLibrary
        storage={memoryStore()}
        onOpen={noop}
        onOpenSaved={onOpenSaved}
        onCreate={noop}
        onRename={noop}
        onDuplicate={noop}
        onTrash={noop}
        onRestore={noop}
        onPurge={noop}
      />
    </PopupProvider>,
  );
  const browse = Array.from(container!.querySelectorAll('button')).find(
    (button) => button.textContent?.trim() === 'Open project folder',
  )!;
  await click(browse);
  expect(onOpenSaved).not.toHaveBeenCalled();
  await click(browse);
  expect(invoke).toHaveBeenCalledWith('desktop.media.project.folder.pick', { kind: 'open' });
  expect(onOpenSaved).toHaveBeenCalledExactlyOnceWith(
    'external-folder-id',
    expect.any(AbortSignal),
  );
});

describe('ProjectLibrary New project asks for the format first', () => {
  function renderCreate(onCreate: (title: string, spec: unknown, token?: string) => void) {
    return render(
      <PopupProvider>
        <ProjectLibrary
          storage={memoryStore()}
          onOpen={noop}
          onCreate={onCreate}
          onRename={noop}
          onDuplicate={noop}
          onTrash={noop}
          onRestore={noop}
          onPurge={noop}
        />
      </PopupProvider>,
    );
  }

  async function openNewProjectForm() {
    const newButton = query<HTMLButtonElement>('button[aria-label="New project"]');
    if (newButton === null) throw new Error('missing New project button');
    await click(newButton);
  }

  function formatRadio(value: string): HTMLButtonElement {
    const radio = query<HTMLButtonElement>(`button[role="radio"][data-format-id="${value}"]`);
    if (radio === null) throw new Error(`missing format ${value}`);
    return radio;
  }

  function setInputValue(input: HTMLInputElement, value: string) {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  }

  async function typeName(value: string) {
    const input = query<HTMLInputElement>('input[placeholder="Project name"]');
    if (input === null) throw new Error('missing project name input');
    await act(async () => setInputValue(input, value));
  }

  async function submit() {
    const button = query<HTMLButtonElement>('button[aria-label="Create project"]');
    if (button === null) throw new Error('missing Create project button');
    await click(button);
  }

  it('passes a native location grant on create and preserves the choice when browsing is cancelled', async () => {
    const token = '11111111-1111-4111-8111-111111111111';
    const path = 'C:/jgp/v115-live-qa/Chosen';
    const invoke = vi
      .fn()
      .mockResolvedValueOnce({ kind: 'selected', token, path })
      .mockResolvedValueOnce({ kind: 'cancelled' });
    Object.defineProperty(window, 'joyDesktop', {
      configurable: true,
      value: {
        channels: ['desktop.media.project.folder.pick'],
        invoke: (channel: string, payload: unknown) =>
          channel === 'desktop.media.project.folder.pick'
            ? invoke(channel, payload)
            : Promise.resolve(undefined),
      },
    });
    const onCreate = vi.fn();
    await renderCreate(onCreate);
    await openNewProjectForm();
    const browse = query<HTMLButtonElement>('button[aria-label="Browse…"]')!;
    const location = query<HTMLButtonElement>('#new-project-location-input')!;
    expect(location.textContent).toBe('Default project folder');
    await click(browse);
    expect(location.textContent).toBe(path);
    await click(browse);
    expect(location.textContent).toBe(path);
    await typeName('Custom folder project');
    await submit();
    expect(invoke).toHaveBeenCalledWith('desktop.media.project.folder.pick', { kind: 'location' });
    expect(onCreate).toHaveBeenCalledExactlyOnceWith(
      'Custom folder project',
      expect.any(Object),
      token,
    );
  });

  it('shows the name and location row above the five formats with 16:9 selected in a modal dialog', async () => {
    await renderCreate(vi.fn());
    await openNewProjectForm();

    const dialog = query<HTMLFormElement>('form.project-library-create[role="dialog"]');
    expect(dialog).not.toBeNull();
    expect(dialog?.getAttribute('aria-modal')).toBe('true');

    const radios = Array.from(
      container?.querySelectorAll<HTMLButtonElement>('button[role="radio"][data-format-id]') ?? [],
    );
    expect(radios.map((btn) => btn.getAttribute('data-format-id'))).toEqual([
      'youtube-16-9',
      'reels-9-16',
      'square-1-1',
      'feed-4-5',
      'custom',
    ]);
    expect(formatRadio('youtube-16-9').getAttribute('aria-checked')).toBe('true');

    const nameInput = query<HTMLInputElement>('input[placeholder="Project name"]');
    if (nameInput === null) throw new Error('missing project name input');
    const firstFormat = formatRadio('youtube-16-9');
    expect(nameInput.compareDocumentPosition(firstFormat) & Node.DOCUMENT_POSITION_FOLLOWING).toBe(
      Node.DOCUMENT_POSITION_FOLLOWING,
    );
  });

  it('creates the project with the chosen format and name', async () => {
    const onCreate = vi.fn();
    await renderCreate(onCreate);
    await openNewProjectForm();

    await click(formatRadio('reels-9-16'));
    await typeName('Reel');
    await submit();

    expect(onCreate).toHaveBeenCalledTimes(1);
    expect(onCreate).toHaveBeenCalledWith('Reel', {
      canvas: { width: 1080, height: 1920 },
      presetId: 'reels-1080',
    });
  });

  it('creates a 16:9 project at 1920×1080 with the default selection', async () => {
    const onCreate = vi.fn();
    await renderCreate(onCreate);
    await openNewProjectForm();

    await typeName('Landscape');
    await submit();

    expect(onCreate).toHaveBeenCalledWith('Landscape', {
      canvas: { width: 1920, height: 1080 },
      presetId: 'youtube-1080',
    });
  });

  it('refuses a Custom size outside the limits and keeps the form open', async () => {
    const onCreate = vi.fn();
    await renderCreate(onCreate);
    await openNewProjectForm();

    await click(formatRadio('custom'));
    const width = query<HTMLInputElement>('.new-project-custom-size input');
    if (width === null) throw new Error('missing custom width');
    await act(async () => setInputValue(width, '4'));
    await typeName('Tiny');
    await submit();

    expect(onCreate).not.toHaveBeenCalled();
    expect(query('#project-create-error')?.textContent).toContain('16 to 7680');
    expect(query('input[placeholder="Project name"]')).not.toBeNull();
  });

  it('asks for a name after a valid format is chosen', async () => {
    const onCreate = vi.fn();
    await renderCreate(onCreate);
    await openNewProjectForm();

    await click(formatRadio('square-1-1'));
    await submit();

    expect(onCreate).not.toHaveBeenCalled();
    expect(query('#project-create-error')?.textContent).toBe(
      'Enter a project name before creating it.',
    );
  });

  it('exposes full-card accessible format radio inputs with decorative indicators and renders Location as a non-textfield picker trigger', async () => {
    const token = '22222222-2222-4222-8222-222222222222';
    const path = 'C:/jgp/custom-root';
    const invoke = vi.fn(async () => ({ kind: 'selected', token, path }));
    Object.defineProperty(window, 'joyDesktop', {
      configurable: true,
      value: {
        channels: ['desktop.media.project.folder.pick'],
        invoke,
      },
    });
    await renderCreate(vi.fn());
    await openNewProjectForm();

    const cards = Array.from(
      container?.querySelectorAll<HTMLButtonElement>('button.new-project-format[role="radio"]') ??
        [],
    );
    expect(cards).toHaveLength(5);
    for (const card of cards) {
      expect(card.querySelector('input[type="radio"]')).toBeNull();
      expect(card.querySelector('.new-project-format-indicator')?.getAttribute('aria-hidden')).toBe(
        'true',
      );
    }

    const reels = formatRadio('reels-9-16');
    expect(reels.getAttribute('aria-checked')).toBe('false');
    await click(reels);
    expect(reels.getAttribute('aria-checked')).toBe('true');
    expect(reels.classList.contains('is-selected')).toBe(true);

    const location = query<HTMLButtonElement>('#new-project-location-input');
    expect(location).not.toBeNull();
    expect(location?.tagName).toBe('BUTTON');
    expect(location?.type).toBe('button');
    const describedBy = location?.getAttribute('aria-describedby');
    expect(describedBy).toBeTruthy();
    expect(query(`#${describedBy}`)?.textContent).toContain('Browse…');
    expect(location?.textContent).toBe('Default project folder');

    await click(location!);
    expect(invoke).toHaveBeenCalledWith('desktop.media.project.folder.pick', { kind: 'location' });
    expect(location?.textContent).toBe(path);
    await click(query<HTMLButtonElement>('.new-project-reset-location-btn')!);
    expect(location?.textContent).toBe('Default project folder');
  });

  it('BUG-P14-JC-01: Format cards expose visible role="radio" buttons with aria-label, aria-describedby, aria-checked, zero hidden radio inputs, and keyboard Arrow/Space selection', async () => {
    await renderCreate(vi.fn());
    await openNewProjectForm();

    const radiogroup = query<HTMLElement>('.new-project-format-grid[role="radiogroup"]');
    expect(radiogroup).not.toBeNull();
    expect(radiogroup?.getAttribute('aria-labelledby')).toBe('new-project-format-legend');

    const youtube = formatRadio('youtube-16-9');
    const reels = formatRadio('reels-9-16');
    expect(youtube.getAttribute('aria-label')).toBe('YouTube 16:9');
    expect(reels.getAttribute('aria-label')).toBe('Reels and Shorts 9:16');
    expect(reels.getAttribute('aria-describedby')).toBe('new-project-format-detail-reels-9-16');
    expect(query('#new-project-format-detail-reels-9-16')?.textContent).toContain('1080×1920');
    expect(reels.querySelector('input[type="radio"]')).toBeNull();

    await act(async () => {
      youtube.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
    });
    expect(reels.getAttribute('aria-checked')).toBe('true');
    expect(youtube.getAttribute('aria-checked')).toBe('false');

    await act(async () => {
      youtube.dispatchEvent(new KeyboardEvent('keydown', { key: ' ', bubbles: true }));
    });
    expect(youtube.getAttribute('aria-checked')).toBe('true');
  });
});
