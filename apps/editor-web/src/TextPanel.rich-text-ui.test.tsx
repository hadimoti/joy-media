// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { describe, expect, it, vi } from 'vitest';
import { REFERENCE_PROJECT } from '@joy-media/test-fixtures';
import { DEFAULT_TEXT_STYLE_V1 } from '@joy-media/project-schema';
import { EditorSession } from './editor-session.js';
import { seedsForCatalogEntry } from './project-factory.js';
import { TextPanel } from './TextPanel.js';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe('TextPanel rich text draft guard', () => {
  async function withPanel(
    check: (panel: {
      container: HTMLDivElement;
      textarea: HTMLTextAreaElement;
      onProjectChange: ReturnType<typeof vi.fn>;
      project: EditorSession['visualProject'];
    }) => Promise<void>,
    rootDirection?: 'ltr' | 'rtl' | 'auto',
  ) {
    const seeds = seedsForCatalogEntry({
      id: 'synthetic-text-project',
      title: 'Synthetic',
      createdAt: '1970-01-01T00:00:00.000Z',
      updatedAt: '1970-01-01T00:00:00.000Z',
      timelineProjectId: REFERENCE_PROJECT.id,
      visualProjectId: 'synthetic-text-project',
    });
    const session = new EditorSession(
      { getItem: () => null, setItem: () => {} },
      seeds.timeline,
      seeds.visual,
    );
    const original = session.visualProject.visualObjects['intro-title']!;
    const textDocument = {
      version: 1 as const,
      blocks: [
        {
          id: 'styled-block',
          direction: 'rtl' as const,
          runs: [
            { text: 'سلام ', style: { highlightColor: '#ff0000' } },
            { text: 'JOY', style: { fontWeight: 700 } },
          ],
        },
        { id: 'second-block', runs: [{ text: 'Hello' }] },
      ],
    };
    const project = {
      ...session.visualProject,
      visualObjects: {
        ...session.visualProject.visualObjects,
        'intro-title': {
          ...original,
          text: 'سلام JOY\nHello',
          textDocument,
          ...(rootDirection === undefined
            ? {}
            : {
                textStyle: {
                  ...(original.textStyle ?? DEFAULT_TEXT_STYLE_V1),
                  direction: rootDirection,
                },
              }),
        },
      },
    };
    const onProjectChange = vi.fn();
    const container = document.createElement('div');
    document.body.append(container);
    const root = createRoot(container);
    try {
      await act(async () =>
        root.render(
          <TextPanel
            project={project}
            session={session}
            selectedIds={['intro-title']}
            playheadUs={0}
            onSelectClip={() => {}}
            onProjectChange={onProjectChange}
            onProjectRevision={() => {}}
          />,
        ),
      );
      const edit = Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find(
        (button) => button.textContent?.trim() === 'Edit',
      );
      expect(edit?.disabled).toBe(false);
      await act(async () => edit!.click());
      const textarea = container.querySelector<HTMLTextAreaElement>(
        'textarea[aria-label="Text content"]',
      );
      expect(textarea).not.toBeNull();
      await check({ container, textarea: textarea!, onProjectChange, project });
    } finally {
      await act(async () => root.unmount());
      container.remove();
    }
  }

  async function editAndBlur(textarea: HTMLTextAreaElement, draft: string) {
    await act(async () => {
      textarea.focus();
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(
        textarea,
        draft,
      );
      textarea.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => textarea.dispatchEvent(new FocusEvent('focusout', { bubbles: true })));
  }

  async function changeSelect(select: HTMLSelectElement, value: string) {
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')!.set!.call(
        select,
        value,
      );
      select.dispatchEvent(new Event('change', { bubbles: true }));
    });
  }

  it.each([
    ['insertion at a run boundary', 'سلام !JOY\nHello'],
    ['replacement across styled runs', 'سلY\nHello'],
  ])('retains the draft and reports %s without dispatching an update', async (_case, draft) => {
    await withPanel(async ({ container, textarea, onProjectChange, project }) => {
      const before = structuredClone(project.visualObjects['intro-title']);
      expect(textarea.value).toBe('سلام JOY\nHello');
      await editAndBlur(textarea, draft);
      expect(textarea.value).toBe(draft);
      expect(textarea.getAttribute('aria-invalid')).toBe('true');
      expect(container.querySelector('[role="alert"]')?.textContent).toContain(
        'crosses styled text boundaries',
      );
      expect(onProjectChange).not.toHaveBeenCalled();
      expect(project.visualObjects['intro-title']).toEqual(before);
    });
  });

  it('dispatches a unique single-run edit while preserving document and run metadata', async () => {
    await withPanel(async ({ container, textarea, onProjectChange, project }) => {
      const original = project.visualObjects['intro-title']!;
      const document = original.textDocument!;
      await editAndBlur(textarea, 'سلامی JOY\nHello');
      expect(container.querySelector('[role="alert"]')).toBeNull();
      expect(textarea.getAttribute('aria-invalid')).toBe('false');
      expect(onProjectChange).toHaveBeenCalledTimes(1);
      const updatedProject = onProjectChange.mock.calls[0]![0] as typeof project;
      expect(updatedProject.visualObjects['intro-title']).toEqual({
        ...original,
        text: 'سلامی JOY\nHello',
        textDocument: {
          ...document,
          blocks: [
            {
              ...document.blocks[0],
              runs: [
                { ...document.blocks[0]!.runs[0], text: 'سلامی ' },
                document.blocks[0]!.runs[1],
              ],
            },
            document.blocks[1],
          ],
        },
      });
      expect(updatedProject.visualObjects['intro-title']!.textDocument!.blocks[1]).toBe(
        document.blocks[1],
      );
      expect(project.visualObjects['intro-title']).toBe(original);
    });
  });

  it('EDIT-02-T3 edits font on only the selected RTL text span', async () => {
    await withPanel(async ({ container, onProjectChange, project }) => {
      const original = project.visualObjects['intro-title']!;
      const originalDocument = original.textDocument!;
      const spanSelect = container.querySelector<HTMLSelectElement>(
        'select[aria-label="Text span"]',
      );
      const fontSelect = container.querySelector<HTMLSelectElement>(
        'select[aria-label="Selected span font"]',
      );
      expect(spanSelect).not.toBeNull();
      expect(fontSelect).not.toBeNull();

      await changeSelect(spanSelect!, '0:1');
      await changeSelect(fontSelect!, 'Inter Variable');

      expect(onProjectChange).toHaveBeenCalledTimes(1);
      const updatedProject = onProjectChange.mock.calls[0]![0] as typeof project;
      const updated = updatedProject.visualObjects['intro-title']!;
      expect(updated.text).toBe('سلام JOY\nHello');
      expect(updated.textStyle!.direction).toBe('ltr');
      expect(updated.textDocument!.blocks[0]!.direction).toBe('rtl');
      expect(updated.textDocument!.blocks[0]!.runs[0]).toEqual(originalDocument.blocks[0]!.runs[0]);
      expect(updated.textDocument!.blocks[0]!.runs[1]).toMatchObject({
        text: 'JOY',
        style: { fontWeight: 700, fontFamily: 'Inter Variable' },
      });
      expect(updated.textDocument!.blocks[1]).toEqual(originalDocument.blocks[1]);
      expect(original.textDocument).toEqual(originalDocument);
    }, 'ltr');
  });

  it('EDIT-02-T3 applies accent only to the selected RTL text span', async () => {
    await withPanel(async ({ container, onProjectChange, project }) => {
      const original = project.visualObjects['intro-title']!;
      const originalDocument = original.textDocument!;
      const spanSelect = container.querySelector<HTMLSelectElement>(
        'select[aria-label="Text span"]',
      );
      expect(spanSelect).not.toBeNull();

      await changeSelect(spanSelect!, '0:1');
      const accent = container.querySelector<HTMLButtonElement>(
        'button[aria-label="Toggle selected span accent"]',
      );
      expect(accent).not.toBeNull();
      await act(async () => accent!.click());

      expect(onProjectChange).toHaveBeenCalledTimes(1);
      const updatedProject = onProjectChange.mock.calls[0]![0] as typeof project;
      const updated = updatedProject.visualObjects['intro-title']!;
      expect(updated.textStyle!.direction).toBe('ltr');
      expect(updated.textDocument!.blocks[0]!.direction).toBe('rtl');
      expect(updated.textDocument!.blocks[0]!.runs[0]).toEqual(originalDocument.blocks[0]!.runs[0]);
      expect(updated.textDocument!.blocks[0]!.runs[1]).toMatchObject({
        text: 'JOY',
        style: { fontWeight: 700, highlightColor: '#f6c453' },
      });
      expect(updated.textDocument!.blocks[1]).toEqual(originalDocument.blocks[1]);
      expect(original.textDocument).toEqual(originalDocument);
    }, 'ltr');
  });
});
