// @vitest-environment jsdom
import { act, useLayoutEffect, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  MonitorTextInlineEditor,
  MonitorTextDraftControls,
  monitorTextSourceMatches,
  useMonitorTextDraft,
  type MonitorTextDraft,
} from './MonitorTextInlineEditor.js';
import type { VisualObjectV1 } from '@joy-media/project-schema';

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | undefined;
let container: HTMLElement | undefined;

afterEach(async () => {
  if (root !== undefined) await act(async () => root?.unmount());
  container?.remove();
  root = undefined;
  container = undefined;
});

const object: VisualObjectV1 = {
  id: 'title-1',
  kind: 'text',
  text: 'hello',
  textDocument: { version: 1, blocks: [{ id: 'title-block', runs: [{ text: 'hello' }] }] },
  textStyle: {
    fontFamily: 'Vazirmatn Variable',
    fontSizePx: 48,
    fontWeight: 700,
    italic: false,
    lineHeight: 1.15,
    tracking: 0,
    direction: 'rtl',
    align: 'end',
    fill: { kind: 'solid', color: '#fff' },
    blendMode: 'normal',
    opacity: 1,
  },
  transform: {
    x: 0,
    y: 0,
    scaleX: 1,
    scaleY: 1,
    rotationDeg: 0,
    opacity: 1,
    crop: { left: 0, top: 0, right: 0, bottom: 0 },
  },
};

const overlay = {
  elementId: 'title-1',
  clipId: 'clip-1',
  localToCanvas: [120, 0, 0, 48, 32, 24],
  corners: [
    { x: 32, y: 24 },
    { x: 152, y: 24 },
    { x: 152, y: 72 },
    { x: 32, y: 72 },
  ],
  handles: [],
  topCenter: { x: 92, y: 24 },
} as const;

function input(editor: HTMLTextAreaElement, value: string) {
  Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(editor, value);
  act(() => editor.dispatchEvent(new Event('input', { bubbles: true })));
}

function mount(accept = true) {
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  const onCommit = vi.fn((_draft: MonitorTextDraft) => accept);
  const otherTitle: VisualObjectV1 = { ...object, id: 'other-title' };
  let pendingGuard: (() => boolean) | undefined;
  function Workspace() {
    const controller = useMonitorTextDraft(onCommit);
    const { begin, hasPendingDraft } = controller;
    useLayoutEffect(() => {
      pendingGuard = hasPendingDraft;
    }, [hasPendingDraft]);
    const [selected, setSelected] = useState(true);
    useLayoutEffect(() => {
      begin(object);
    }, [begin]);
    return (
      <>
        {controller.draft !== undefined && <MonitorTextDraftControls controller={controller} />}
        <button data-other-clip="" onClick={() => setSelected(false)}>
          Other clip
        </button>
        <button data-original-clip="" onClick={() => setSelected(true)}>
          Original clip
        </button>
        <button data-other-title="" onClick={() => controller.begin(otherTitle)}>
          Other title
        </button>
        <button data-navigate="" onClick={() => controller.protectNavigation()}>
          Projects
        </button>
        {selected && controller.draft !== undefined && (
          <MonitorTextInlineEditor
            object={object}
            overlay={overlay}
            view={{ zoom: 1, panX: 0, panY: 0 }}
            controller={controller}
          />
        )}
      </>
    );
  }
  act(() => root?.render(<Workspace />));
  const find = <T extends HTMLElement>(selector: string) => container!.querySelector<T>(selector)!;
  const click = (selector: string) => act(() => find<HTMLButtonElement>(selector).click());
  return {
    editor: find<HTMLTextAreaElement>('[data-monitor-text-editor]'),
    onCommit,
    find,
    click,
    pending: () => pendingGuard?.(),
  };
}

describe('workspace-owned Monitor text draft', () => {
  it('discards on Escape and keeps right-to-left direction', () => {
    const { editor, onCommit, find } = mount();
    expect(editor.dir).toBe('rtl');
    input(editor, 'draft');
    expect(editor.value).toBe('draft');
    act(() => editor.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })));
    expect(onCommit).not.toHaveBeenCalled();
    expect(find('[data-monitor-draft-active]')).toBeNull();
  });

  it('Tab focuses Save without committing; explicit Save commits once', () => {
    const { editor, onCommit, find, click } = mount();
    input(editor, 'draft');
    act(() =>
      editor.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true }),
      ),
    );
    expect(document.activeElement).toBe(find('[data-monitor-draft-save]'));
    expect(onCommit).not.toHaveBeenCalled();
    click('[data-monitor-draft-save]');
    expect(onCommit).toHaveBeenCalledExactlyOnceWith({
      object,
      originalText: 'hello',
      text: 'draft',
    });
    expect(find('[data-monitor-draft-active]')).toBeNull();
  });

  it('Shift+Tab focuses Cancel; IME Escape does not discard', () => {
    const { editor, onCommit, find, click } = mount();
    act(() =>
      editor.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Escape', isComposing: true, bubbles: true }),
      ),
    );
    expect(find('[data-monitor-draft-active]')).not.toBeNull();
    act(() =>
      editor.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'Tab',
          shiftKey: true,
          bubbles: true,
          cancelable: true,
        }),
      ),
    );
    expect(document.activeElement).toBe(find('[data-monitor-draft-cancel]'));
    click('[data-monitor-draft-cancel]');
    expect(find('[data-monitor-draft-active]')).toBeNull();
    expect(onCommit).not.toHaveBeenCalled();
  });

  it('retains the draft on blur, selection removal, and remount; no focus theft', () => {
    const { editor, onCommit, find, click } = mount();
    input(editor, 'surviving draft');
    act(() => editor.blur());
    click('[data-other-clip]');
    expect(find('[data-monitor-text-editor]')).toBeNull();
    expect(onCommit).not.toHaveBeenCalled();
    expect(find('[data-monitor-draft-active]')).not.toBeNull();
    act(() => find<HTMLButtonElement>('[data-original-clip]').focus());
    click('[data-original-clip]');
    expect(find<HTMLTextAreaElement>('[data-monitor-text-editor]').value).toBe('surviving draft');
    expect(document.activeElement).toBe(find('[data-original-clip]'));
    click('[data-monitor-draft-save]');
    expect(onCommit).toHaveBeenCalledExactlyOnceWith({
      object,
      originalText: 'hello',
      text: 'surviving draft',
    });
  });

  it('preserves the original title if another edit is requested; alternate editor and failed save retain text', () => {
    const { editor, onCommit, find, click } = mount(false);
    input(editor, 'original draft');
    click('[data-other-clip]');
    click('[data-other-title]');
    expect(document.activeElement).toBe(find('[data-monitor-draft-save]'));
    click('[data-navigate]');
    expect(document.activeElement).toBe(find('[data-monitor-draft-save]'));
    const toggle = Array.from(container!.querySelectorAll('button')).find(
      (b) => b.textContent === 'Edit draft',
    )!;
    act(() => toggle.click());
    const alternate = find<HTMLTextAreaElement>('[aria-label="Monitor draft text"]');
    expect(alternate.value).toBe('original draft');
    input(alternate, 'edited outside Monitor');
    click('[data-monitor-draft-save]');
    expect(onCommit).toHaveBeenCalledExactlyOnceWith({
      object,
      originalText: 'hello',
      text: 'edited outside Monitor',
    });
    expect(find('[data-monitor-draft-active]')).not.toBeNull();
    expect(alternate.value).toBe('edited outside Monitor');
    click('[data-monitor-draft-cancel]');
    expect(find('[data-monitor-draft-active]')).toBeNull();
  });

  it('queries pending state without moving inline or alternate editor focus', () => {
    const { editor, onCommit, find, click, pending } = mount();
    input(editor, 'working draft');
    act(() => {
      editor.focus();
      editor.setSelectionRange(3, 3);
    });
    expect(pending()).toBe(true);
    expect(document.activeElement).toBe(editor);
    expect(editor.selectionStart).toBe(3);
    click('[data-other-clip]');
    const toggle = Array.from(container!.querySelectorAll('button')).find(
      (b) => b.textContent === 'Edit draft',
    )!;
    act(() => toggle.click());
    const alternate = find<HTMLTextAreaElement>('[data-monitor-draft-editor]');
    act(() => {
      alternate.focus();
      alternate.setSelectionRange(2, 4);
    });
    expect(pending()).toBe(true);
    expect(document.activeElement).toBe(alternate);
    expect([alternate.selectionStart, alternate.selectionEnd]).toEqual([2, 4]);
    expect(onCommit).not.toHaveBeenCalled();
    click('[data-monitor-draft-cancel]');
    expect(pending()).toBe(false);
  });
  it('detects concurrent text document edits while allowing unrelated transform changes', () => {
    const draft = { object, originalText: 'hello', text: 'draft' };
    expect(
      monitorTextSourceMatches(draft, { ...object, transform: { ...object.transform, x: 30 } }),
    ).toBe(true);
    expect(monitorTextSourceMatches(draft, { ...object, text: 'different' })).toBe(false);
    expect(monitorTextSourceMatches(draft, { ...object, id: 'other' })).toBe(false);
  });
});
