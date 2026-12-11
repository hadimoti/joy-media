// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { describe, expect, it, vi } from 'vitest';
import {
  VisualObjectProjectHistory,
  type VisualObjectTransaction,
} from '@joy-media/property-system';
import { INITIAL_EDITOR_PROJECT } from './editor-project.js';
import { StoryboardEditor } from './StoryboardEditor.js';

const a = { id: 'a', caption: 'First', durationUs: 10, extra: 'keep' };
const b = { id: 'b', caption: 'Second', durationUs: 20, extra: 'other' };

describe('StoryboardEditor concurrent edits', () => {
  it('saves asset selection with drafts as one undoable card edit', () => {
    (
      globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }
    ).IS_REACT_ACT_ENVIRONMENT = true;
    const assets = {
      image: { id: 'image', kind: 'image' as const, displayName: 'Still' },
      video: { id: 'video', kind: 'video' as const, displayName: 'Take' },
    };
    const storyboard = { version: 1 as const, future: 'board', cards: [a, b] };
    const history = new VisualObjectProjectHistory({
      ...INITIAL_EDITOR_PROJECT,
      assets,
      storyboard,
    });
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    const render = () =>
      root.render(
        <StoryboardEditor
          board={history.present.storyboard}
          assets={history.present.assets}
          onDispatch={(tx) => {
            history.apply(tx);
          }}
        />,
      );
    try {
      act(render);
      const caption = host.querySelector<HTMLTextAreaElement>('[aria-label="Caption for card 1"]')!;
      const duration = host.querySelector<HTMLInputElement>(
        '[aria-label="Duration in microseconds for card 1"]',
      )!;
      const select = host.querySelector<HTMLSelectElement>('[aria-label="Asset for card 1"]')!;
      act(() => {
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(
          caption,
          'Draft',
        );
        caption.dispatchEvent(new Event('change', { bubbles: true }));
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(
          duration,
          '33',
        );
        duration.dispatchEvent(new Event('change', { bubbles: true }));
        select.value = 'image';
        select.dispatchEvent(new Event('change', { bubbles: true }));
      });
      expect(caption.value).toBe('Draft');
      expect(duration.value).toBe('33');
      act(() => host.querySelector<HTMLButtonElement>('[aria-label="Save card 1"]')!.click());
      expect(history.present.storyboard).toEqual({
        version: 1,
        future: 'board',
        cards: [{ ...a, caption: 'Draft', durationUs: 33, assetId: 'image' }, b],
      });
      act(() => {
        history.undo();
        render();
      });
      expect(history.present.storyboard?.cards).toEqual([a, b]);
      act(() => {
        history.redo();
        render();
      });
      expect(history.present.storyboard?.cards[0]).toEqual({
        ...a,
        caption: 'Draft',
        durationUs: 33,
        assetId: 'image',
      });
      act(() => {
        select.value = '';
        select.dispatchEvent(new Event('change', { bubbles: true }));
      });
      act(() => host.querySelector<HTMLButtonElement>('[aria-label="Save card 1"]')!.click());
      expect(history.present.storyboard?.cards[0]).toEqual({
        ...a,
        caption: 'Draft',
        durationUs: 33,
      });
    } finally {
      act(() => root.unmount());
      host.remove();
    }
  });

  it('shows missing and unsupported references and excludes unsupported choices', () => {
    (
      globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }
    ).IS_REACT_ACT_ENVIRONMENT = true;
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    const assets = {
      sound: { id: 'sound', kind: 'audio' as const, displayName: 'Sound' },
      still: { id: 'still', kind: 'image' as const, displayName: 'Still' },
      'unresolved-import-image': {
        id: 'unresolved-import-image',
        kind: 'image' as const,
        displayName: 'Lost image',
        originalIdentity: { state: 'unresolved-import' as const },
      },
      'unresolved-import-other': {
        id: 'unresolved-import-other',
        kind: 'image' as const,
        displayName: 'Unresolved',
      },
    };
    try {
      act(() =>
        root.render(
          <StoryboardEditor
            board={{
              version: 1,
              cards: [
                { ...a, assetId: 'gone' },
                { ...b, assetId: 'sound' },
              ],
            }}
            assets={assets}
            onDispatch={() => {}}
          />,
        ),
      );
      expect(host.textContent).toMatch(/missing.*gone/i);
      expect(host.textContent).toMatch(/unsupported.*sound/i);
      const first = host.querySelector<HTMLSelectElement>('[aria-label="Asset for card 1"]')!;
      expect(Array.from(first.options).find((option) => option.value === 'still')?.disabled).toBe(
        false,
      );
      expect(Array.from(first.options).find((option) => option.value === 'sound')?.disabled).toBe(
        true,
      );
      expect(
        Array.from(first.options).find((option) => option.value === 'unresolved-import-image')
          ?.disabled,
      ).toBe(true);
      expect(
        Array.from(first.options).find((option) => option.value === 'unresolved-import-other')
          ?.disabled,
      ).toBe(true);
      expect(host.textContent).toMatch(/missing original.*lost image/i);
    } finally {
      act(() => root.unmount());
      host.remove();
    }
  });

  it('keeps asset and text drafts when a concurrent card edit conflicts', () => {
    (
      globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }
    ).IS_REACT_ACT_ENVIRONMENT = true;
    const assets = { image: { id: 'image', kind: 'image' as const, displayName: 'Still' } };
    const history = new VisualObjectProjectHistory({
      ...INITIAL_EDITOR_PROJECT,
      assets,
      storyboard: { version: 1, cards: [a, b] },
    });
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    const render = () =>
      root.render(
        <StoryboardEditor
          board={history.present.storyboard}
          assets={history.present.assets}
          onDispatch={(tx) => {
            history.apply(tx);
          }}
        />,
      );
    try {
      act(render);
      const select = host.querySelector<HTMLSelectElement>('[aria-label="Asset for card 1"]')!;
      const caption = host.querySelector<HTMLTextAreaElement>('[aria-label="Caption for card 1"]')!;
      act(() => {
        select.value = 'image';
        select.dispatchEvent(new Event('change', { bubbles: true }));
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(
          caption,
          'Draft',
        );
        caption.dispatchEvent(new Event('change', { bubbles: true }));
      });
      history.replacePresent({
        ...history.present,
        storyboard: { version: 1, cards: [{ ...a, caption: 'External' }, b] },
      });
      act(render);
      act(() => host.querySelector<HTMLButtonElement>('[aria-label="Save card 1"]')!.click());
      expect(history.present.storyboard?.cards).toEqual([{ ...a, caption: 'External' }, b]);
      expect(select.value).toBe('image');
      expect(caption.value).toBe('Draft');
      expect(host.querySelector('[role="alert"]')?.textContent).toMatch(/changed/i);
    } finally {
      act(() => root.unmount());
      host.remove();
    }
  });
  it('offers accessible add and remove actions on an absent or empty board with history', () => {
    (
      globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }
    ).IS_REACT_ACT_ENVIRONMENT = true;
    const history = new VisualObjectProjectHistory(INITIAL_EDITOR_PROJECT);
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    const dispatch = (transaction: VisualObjectTransaction) => {
      history.apply(transaction);
    };
    const render = () =>
      root.render(<StoryboardEditor board={history.present.storyboard} onDispatch={dispatch} />);
    try {
      act(render);
      const add = () =>
        Array.from(host.querySelectorAll('button')).find(
          (button) => button.textContent === 'Add storyboard card',
        )!;
      act(() => add().click());
      const card = history.present.storyboard!.cards[0]!;
      expect(card).toMatchObject({ caption: '', durationUs: 1_000_000 });
      expect(card).not.toHaveProperty('assetId');
      act(render);
      act(() => host.querySelector<HTMLButtonElement>('[aria-label="Remove card 1"]')!.click());
      expect(history.present.storyboard?.cards).toEqual([]);
      act(render);
      expect(add()).toBeTruthy();
      act(() => {
        history.undo();
        render();
      });
      expect(history.present.storyboard?.cards).toEqual([card]);
      act(() => {
        history.undo();
        render();
      });
      expect(Object.hasOwn(history.present, 'storyboard')).toBe(false);
      act(() => {
        history.redo();
        render();
      });
      expect(history.present.storyboard?.cards).toEqual([card]);
    } finally {
      act(() => root.unmount());
      host.remove();
    }
  });

  it('reports a stale removal without deleting a changed card', () => {
    (
      globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }
    ).IS_REACT_ACT_ENVIRONMENT = true;
    const history = new VisualObjectProjectHistory({
      ...INITIAL_EDITOR_PROJECT,
      storyboard: { version: 1, cards: [a] },
    });
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    try {
      act(() =>
        root.render(
          <StoryboardEditor
            board={history.present.storyboard}
            onDispatch={(transaction) => {
              history.apply(transaction);
            }}
          />,
        ),
      );
      const changedCard = { ...a, extra: 'changed' };
      history.replacePresent({
        ...history.present,
        storyboard: { version: 1, cards: [changedCard] },
      });
      act(() => host.querySelector<HTMLButtonElement>('[aria-label="Remove card 1"]')!.click());
      expect(history.present.storyboard?.cards[0]).toEqual({ ...a, extra: 'changed' });
      expect(host.querySelector('[role="alert"]')?.textContent).toMatch(/changed/);
    } finally {
      act(() => root.unmount());
      host.remove();
    }
  });

  it('saves a draft after another card changes and the cards are reordered', () => {
    (
      globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }
    ).IS_REACT_ACT_ENVIRONMENT = true;
    const history = new VisualObjectProjectHistory({
      ...INITIAL_EDITOR_PROJECT,
      storyboard: { version: 1, cards: [a, b] },
    });
    const dispatch = vi.fn((transaction: VisualObjectTransaction) => {
      history.apply(transaction);
    });
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    const render = () =>
      root.render(<StoryboardEditor board={history.present.storyboard} onDispatch={dispatch} />);
    try {
      act(render);
      const caption = host.querySelector<HTMLTextAreaElement>('[aria-label="Caption for card 1"]')!;
      act(() => {
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(
          caption,
          'Draft',
        );
        caption.dispatchEvent(new Event('change', { bubbles: true }));
      });
      history.replacePresent({
        ...history.present,
        storyboard: { version: 1, cards: [{ ...b, caption: 'Other edit' }, a] },
      });
      act(render);
      expect(
        host.querySelector<HTMLTextAreaElement>('[aria-label="Caption for card 2"]')?.value,
      ).toBe('Draft');
      act(() => host.querySelector<HTMLButtonElement>('[aria-label="Save card 2"]')!.click());
      expect(history.present.storyboard?.cards).toEqual([
        { ...b, caption: 'Other edit' },
        { ...a, caption: 'Draft' },
      ]);
    } finally {
      act(() => root.unmount());
      host.remove();
    }
  });

  it('preserves a dirty draft through an external change and reorder, rejects it, and can reload', () => {
    (
      globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }
    ).IS_REACT_ACT_ENVIRONMENT = true;
    const history = new VisualObjectProjectHistory({
      ...INITIAL_EDITOR_PROJECT,
      storyboard: { version: 1, cards: [a, b] },
    });
    const dispatch = vi.fn((transaction: VisualObjectTransaction) => {
      history.apply(transaction);
    });
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    const render = () =>
      root.render(<StoryboardEditor board={history.present.storyboard} onDispatch={dispatch} />);
    const input = (label: string) =>
      host.querySelector<HTMLInputElement | HTMLTextAreaElement>(`[aria-label="${label}"]`)!;
    const change = (label: string, value: string) => {
      const element = input(label);
      const proto =
        element instanceof HTMLTextAreaElement
          ? HTMLTextAreaElement.prototype
          : HTMLInputElement.prototype;
      Object.getOwnPropertyDescriptor(proto, 'value')!.set!.call(element, value);
      element.dispatchEvent(new Event('change', { bubbles: true }));
    };
    const button = (label: string) =>
      host.querySelector<HTMLButtonElement>(`[aria-label="${label}"]`)!;
    try {
      act(render);
      act(() => {
        change('Caption for card 1', 'My draft');
        change('Duration in microseconds for card 1', '33');
      });
      history.replacePresent({
        ...history.present,
        storyboard: { version: 1, cards: [b, { ...a, caption: 'External', durationUs: 40 }] },
      });
      act(render);
      expect(input('Caption for card 2').value).toBe('My draft');
      expect(input('Duration in microseconds for card 2').value).toBe('33');
      act(() => button('Save card 2').click());
      expect(history.present.storyboard?.cards).toEqual([
        b,
        { ...a, caption: 'External', durationUs: 40 },
      ]);
      expect(host.querySelector('[role="alert"]')?.textContent).toMatch(/changed|conflict/i);
      expect(input('Caption for card 2').value).toBe('My draft');
      act(() => button('Reload card 2').click());
      expect(input('Caption for card 2').value).toBe('External');
      expect(input('Duration in microseconds for card 2').value).toBe('40');
      act(() => change('Caption for card 2', 'Recovered'));
      act(() => button('Save card 2').click());
      expect(history.present.storyboard?.cards).toEqual([
        b,
        { ...a, caption: 'Recovered', durationUs: 40 },
      ]);
    } finally {
      act(() => root.unmount());
      host.remove();
    }
  });

  it('updates pristine fields and rejects an edit when the backing card changes before props refresh', () => {
    (
      globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }
    ).IS_REACT_ACT_ENVIRONMENT = true;
    const history = new VisualObjectProjectHistory({
      ...INITIAL_EDITOR_PROJECT,
      storyboard: { version: 1, cards: [a, b] },
    });
    const dispatch = vi.fn((transaction: VisualObjectTransaction) => {
      history.apply(transaction);
    });
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    const render = () =>
      root.render(<StoryboardEditor board={history.present.storyboard} onDispatch={dispatch} />);
    try {
      act(render);
      history.replacePresent({
        ...history.present,
        storyboard: { version: 1, cards: [{ ...a, caption: 'New' }, b] },
      });
      act(render);
      const caption = host.querySelector<HTMLTextAreaElement>('[aria-label="Caption for card 1"]')!;
      expect(caption.value).toBe('New');
      act(() => {
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(
          caption,
          'Draft',
        );
        caption.dispatchEvent(new Event('change', { bubbles: true }));
      });
      history.replacePresent({
        ...history.present,
        storyboard: { version: 1, cards: [{ ...a, caption: 'Raced' }, b] },
      });
      act(() => host.querySelector<HTMLButtonElement>('[aria-label="Save card 1"]')!.click());
      expect(history.present.storyboard?.cards).toEqual([{ ...a, caption: 'Raced' }, b]);
      expect(dispatch.mock.calls[0]?.[0].commands[0]).toMatchObject({
        payload: { expected: { caption: 'New', durationUs: 10 } },
      });
      expect(caption.value).toBe('Draft');
      expect(host.querySelector('[role="alert"]')).not.toBeNull();
    } finally {
      act(() => root.unmount());
      host.remove();
    }
  });
});
