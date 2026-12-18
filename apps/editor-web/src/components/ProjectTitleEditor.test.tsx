// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ProjectTitleEditor } from './ProjectTitleEditor.js';
import { renameLocalProject } from '../project-lifecycle.js';
import {
  getCatalogProject,
  upsertCatalogProject,
  type ProjectCatalogEntry,
} from '../project-catalog.js';
import { EditorSession } from '../editor-session.js';
import { seedsForCatalogEntry } from '../project-factory.js';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const activeRoots: Array<{ root: Root; host: HTMLElement }> = [];

async function mount(element: React.ReactElement) {
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  activeRoots.push({ root, host });
  await act(async () => {
    root.render(element);
  });
  return { root, host };
}

function setInputValue(input: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
  setter.call(input, value);
  input.dispatchEvent(new Event('input', { bubbles: true }));
}

function createMemoryStorage() {
  const data = new Map<string, string>();
  return {
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => {
      data.set(key, value);
    },
    removeItem: (key: string) => {
      data.delete(key);
    },
  };
}

afterEach(async () => {
  while (activeRoots.length > 0) {
    const entry = activeRoots.pop()!;
    await act(async () => {
      entry.root.unmount();
    });
    entry.host.remove();
  }
  vi.restoreAllMocks();
});

describe('7B.2-02: inline project title editing and unsaved state', () => {
  it('uses a pure #000000 inline field in app.css with no-drag hit target', () => {
    const css = readFileSync(resolve(import.meta.dirname, '../app.css'), 'utf8');
    expect(css).toMatch(/\.app-header-title-input\s*\{[^}]*background:\s*#000000;/u);
    expect(css).toMatch(/\.app-header-title-input\s*\{[^}]*-webkit-app-region:\s*no-drag;/u);
    expect(css).toMatch(/\.app-header-title-unsaved-dot\s*\{/u);
  });

  it('commits EN and Persian FA RTL text on Enter, cancels on Escape, and returns focus to trigger', async () => {
    const onRename = vi.fn();
    const { root, host } = await mount(
      <ProjectTitleEditor
        projectId="proj-1"
        title="Launch Film"
        unsaved={false}
        onRename={onRename}
      />,
    );

    const trigger = host.querySelector<HTMLButtonElement>('.app-header-title-btn')!;
    expect(trigger.textContent).toContain('Launch Film');
    expect(trigger.getAttribute('dir')).toBe('auto');

    // Click to edit -> Escape cancels without calling onRename and returns focus to trigger.
    await act(async () => {
      trigger.click();
    });
    const input = host.querySelector<HTMLInputElement>('.app-header-title-input')!;
    expect(input).not.toBeNull();
    expect(input.getAttribute('dir')).toBe('auto');
    expect(document.activeElement).toBe(input);

    await act(async () => {
      setInputValue(input, 'Draft Should Cancel');
    });
    await act(async () => {
      input.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }),
      );
    });
    expect(onRename).not.toHaveBeenCalled();
    const restoredTrigger = host.querySelector<HTMLButtonElement>('.app-header-title-btn')!;
    expect(restoredTrigger.textContent).toContain('Launch Film');
    expect(document.activeElement).toBe(restoredTrigger);

    // Click again -> type Persian RTL + EN text -> Enter commits exact text and returns focus.
    await act(async () => {
      restoredTrigger.click();
    });
    const faInput = host.querySelector<HTMLInputElement>('.app-header-title-input')!;
    const bilingualTitle = 'فیلم معرفی JOY Media — نسخه ۲';
    await act(async () => {
      setInputValue(faInput, `  ${bilingualTitle}  `);
    });
    await act(async () => {
      faInput.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }),
      );
    });
    expect(onRename).toHaveBeenCalledTimes(1);
    expect(onRename).toHaveBeenCalledWith(bilingualTitle);

    // Rerender with persisted title -> displayed cleanly with restored focus.
    await act(async () => {
      root.render(
        <ProjectTitleEditor
          projectId="proj-1"
          title={bilingualTitle}
          unsaved={false}
          onRename={onRename}
        />,
      );
    });
    const finalTrigger = host.querySelector<HTMLButtonElement>('.app-header-title-btn')!;
    expect(finalTrigger.textContent).toContain(bilingualTitle);
    expect(document.activeElement).toBe(finalTrigger);
  });

  it('ignores Enter/Escape during IME composition', async () => {
    const onRename = vi.fn();
    const { host } = await mount(
      <ProjectTitleEditor projectId="proj-ime" title="Initial" onRename={onRename} />,
    );
    await act(async () => {
      host.querySelector<HTMLButtonElement>('.app-header-title-btn')!.click();
    });
    const input = host.querySelector<HTMLInputElement>('.app-header-title-input')!;
    await act(async () => {
      setInputValue(input, 'تست');
      input.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'Enter',
          isComposing: true,
          bubbles: true,
          cancelable: true,
        }),
      );
    });
    expect(onRename).not.toHaveBeenCalled();
    expect(host.querySelector('.app-header-title-input')).not.toBeNull();
  });

  it('resets edit draft and unsaved indicator across project switches without cross-project leakage', async () => {
    const onRename = vi.fn();
    const { root, host } = await mount(
      <ProjectTitleEditor
        projectId="proj-A"
        title="Project Alpha"
        unsaved={true}
        onRename={onRename}
      />,
    );
    expect(host.querySelector('[data-testid="project-title-unsaved-dot"]')).not.toBeNull();

    // Open inline editor on Project A and type an uncommitted draft.
    await act(async () => {
      host.querySelector<HTMLButtonElement>('.app-header-title-btn')!.click();
    });
    const input = host.querySelector<HTMLInputElement>('.app-header-title-input')!;
    await act(async () => {
      setInputValue(input, 'Unsaved Alpha Draft');
    });

    // Switch to clean Project B -> edit mode closes, Project A draft does NOT leak or commit!
    await act(async () => {
      root.render(
        <ProjectTitleEditor
          projectId="proj-B"
          title="Project Beta"
          unsaved={false}
          onRename={onRename}
        />,
      );
    });
    expect(onRename).not.toHaveBeenCalled();
    expect(host.querySelector('.app-header-title-input')).toBeNull();
    expect(host.querySelector('[data-testid="project-title-unsaved-dot"]')).toBeNull();
    expect(host.querySelector('.app-header-title-text')?.textContent).toBe('Project Beta');
  });

  it('persists inline rename through renameLocalProject without adding an alternate Undo entry', () => {
    const storage = createMemoryStorage();
    const entry: ProjectCatalogEntry = {
      id: 'proj-undo-1',
      title: 'Original Title',
      timelineProjectId: 'proj-undo-1',
      visualProjectId: 'proj-undo-1',
      createdAt: '2026-12-16T00:00:00.000Z',
      updatedAt: '2026-12-16T00:00:00.000Z',
    };
    upsertCatalogProject(storage, entry);
    const seeds = seedsForCatalogEntry(entry);
    const session = new EditorSession(storage, seeds.timeline, seeds.visual);
    const undoCountBefore = session.historyEntries.length;
    const canUndoBefore = session.canUndo;
    const revisionBefore = session.projectRevisionId;

    const updated = renameLocalProject(storage, entry, 'پروژه نهایی — Final Cut', session);

    expect(updated.title).toBe('پروژه نهایی — Final Cut');
    expect(session.visualProject.title).toBe('پروژه نهایی — Final Cut');
    expect(getCatalogProject(storage, entry.id)?.title).toBe('پروژه نهایی — Final Cut');
    expect(session.projectRevisionId).not.toBe(revisionBefore);
    // Established Undo semantics preserved: metadata rename does not push a creative Undo entry.
    expect(session.historyEntries.length).toBe(undoCountBefore);
    expect(session.canUndo).toBe(canUndoBefore);
  });
});
