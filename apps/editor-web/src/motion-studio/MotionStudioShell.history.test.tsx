// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { describe, expect, it, vi } from 'vitest';
import { resolveCustomShortcut, type ShortcutOverrides } from '../custom-shortcuts.js';
import { isEditableTarget } from '../keyboard-shortcuts.js';
import { MotionStudioShell } from './MotionStudioShell.js';

vi.mock('./MotionStudioTimeline.js', () => ({ MotionStudioTimeline: () => null }));

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

describe('mounted Motion Studio history', () => {
  it.each([
    {
      label: 'default history bindings',
      overrides: {},
      undoKey: { key: 'z', ctrlKey: true },
      redoKey: { key: 'Z', metaKey: true, shiftKey: true },
    },
    {
      label: 'Settings history bindings',
      overrides: {
        'history.undo': 'Ctrl+U',
        'history.redo': 'U',
      } satisfies ShortcutOverrides,
      undoKey: { key: 'u', ctrlKey: true },
      redoKey: { key: 'u' },
    },
  ])('owns $label until the overlay closes', async ({ overrides, undoKey, redoKey }) => {
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    const entries = new Map<string, string>();
    const storage = {
      getItem: (key: string) => entries.get(key) ?? null,
      setItem: (key: string, value: string) => void entries.set(key, value),
      removeItem: (key: string) => void entries.delete(key),
    };
    const parentHistory = vi.fn();
    const parentKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing || isEditableTarget(event.target)) return;
      const action = resolveCustomShortcut(event, overrides);
      if (action === 'history.undo' || action === 'history.redo') parentHistory(action);
    };
    window.addEventListener('keydown', parentKeyDown);
    const button = (label: string) =>
      host.querySelector<HTMLButtonElement>(`[aria-label="${label}"]`)!;
    const press = async (target: EventTarget, input: KeyboardEventInit) => {
      const event = new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...input });
      await act(async () => {
        if (target instanceof HTMLElement) target.focus();
        target.dispatchEvent(event);
      });
      return event;
    };
    try {
      await act(async () =>
        root.render(
          <MotionStudioShell
            sceneId="motion-history-fixture"
            storage={storage}
            shortcutOverrides={overrides}
            onClose={() => root.render(null)}
          />,
        ),
      );
      await act(async () => button('Add rectangle').click());
      expect(host.querySelector('.ms-layer-row')).not.toBeNull();
      expect(button('Undo').disabled).toBe(false);
      expect(button('Redo').disabled).toBe(true);

      expect(
        (await press(button('Add rectangle'), { ...undoKey, isComposing: true })).defaultPrevented,
      ).toBe(false);
      expect(button('Undo').disabled).toBe(false);
      const undoEvent = await press(button('Add rectangle'), undoKey);
      expect(parentHistory).not.toHaveBeenCalled();
      expect(undoEvent.defaultPrevented).toBe(true);
      expect(button('Undo').disabled).toBe(true);
      expect(button('Redo').disabled).toBe(false);
      expect(host.querySelector('.ms-layer-row')).toBeNull();
      expect((await press(button('Add rectangle'), redoKey)).defaultPrevented).toBe(true);
      expect(button('Undo').disabled).toBe(false);
      expect(button('Redo').disabled).toBe(true);
      expect(host.querySelector('.ms-layer-row')).not.toBeNull();
      if ('history.undo' in overrides) {
        expect(
          (await press(button('Add rectangle'), { key: 'z', ctrlKey: true })).defaultPrevented,
        ).toBe(false);
        expect(button('Undo').disabled).toBe(false);
      }

      const editor = host.querySelector<HTMLInputElement>(
        '[aria-label="Inspector"] input[type="number"]',
      )!;
      expect(editor).not.toBeNull();
      expect((await press(editor, undoKey)).defaultPrevented).toBe(false);
      expect(button('Undo').disabled).toBe(false);
      expect(parentHistory).not.toHaveBeenCalled();

      await act(async () => button('Back to editor').click());
      expect(host.querySelector('.motion-studio-overlay')).toBeNull();
      await press(document.body, undoKey);
      expect(parentHistory).toHaveBeenCalledExactlyOnceWith('history.undo');
    } finally {
      window.removeEventListener('keydown', parentKeyDown);
      await act(async () => root.unmount());
      host.remove();
    }
  });
});
