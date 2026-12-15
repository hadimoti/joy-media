// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest';
import { motionHistoryKeyDown } from './motion-history-shortcut.js';

describe('Motion Studio history shortcuts', () => {
  it('owns Ctrl and Meta history from a focused checkbox without invoking the workspace', () => {
    const undo = vi.fn();
    const redo = vi.fn();
    const workspace = vi.fn();
    const checkbox = document.createElement('input');
    checkbox.type = 'checkbox';
    document.body.append(checkbox);
    const handler = (event: KeyboardEvent) => motionHistoryKeyDown(event, undo, redo);
    window.addEventListener('keydown', handler, true);
    window.addEventListener('keydown', workspace);
    try {
      for (const options of [
        { key: 'z', ctrlKey: true },
        { key: 'z', metaKey: true },
        { key: 'y', ctrlKey: true },
        { key: 'Z', ctrlKey: true, shiftKey: true },
        { key: 'Z', metaKey: true, shiftKey: true },
      ]) {
        const event = new KeyboardEvent('keydown', { ...options, bubbles: true, cancelable: true });
        checkbox.dispatchEvent(event);
        expect(event.defaultPrevented).toBe(true);
      }
      expect(undo).toHaveBeenCalledTimes(2);
      expect(redo).toHaveBeenCalledTimes(3);
      expect(workspace).not.toHaveBeenCalled();
    } finally {
      window.removeEventListener('keydown', handler, true);
      window.removeEventListener('keydown', workspace);
      checkbox.remove();
    }
  });

  it('preserves editable targets, composition and modified shortcuts', () => {
    const undo = vi.fn();
    const redo = vi.fn();
    const handler = (event: KeyboardEvent) => motionHistoryKeyDown(event, undo, redo);
    window.addEventListener('keydown', handler, true);
    const input = document.createElement('input');
    const editable = document.createElement('div');
    editable.setAttribute('contenteditable', 'true');
    const child = document.createElement('span');
    editable.append(child);
    const button = document.createElement('button');
    document.body.append(input, editable, button);
    try {
      for (const [target, init] of [
        [input, { key: 'z', ctrlKey: true }],
        [child, { key: 'z', ctrlKey: true }],
        [button, { key: 'z', ctrlKey: true, isComposing: true }],
        [button, { key: 'z', ctrlKey: true, altKey: true }],
      ] as const) {
        const event = new KeyboardEvent('keydown', { ...init, bubbles: true, cancelable: true });
        target.dispatchEvent(event);
        expect(event.defaultPrevented).toBe(false);
      }
      expect(undo).not.toHaveBeenCalled();
      expect(redo).not.toHaveBeenCalled();
    } finally {
      window.removeEventListener('keydown', handler, true);
      input.remove();
      editable.remove();
      button.remove();
    }
  });
});
