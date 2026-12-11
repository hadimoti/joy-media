// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import {
  parseShortcutOverrides,
  resetShortcut,
  resolveCustomShortcut,
  shortcutConflict,
  shortcutFromEvent,
} from './custom-shortcuts.js';
import { isEditableTarget } from './keyboard-shortcuts.js';

const key = (key: string, mods: Partial<KeyboardEvent> = {}) => ({
  key,
  ctrlKey: false,
  metaKey: false,
  shiftKey: false,
  altKey: false,
  ...mods,
});

describe('custom editor shortcuts', () => {
  it('rebinds actual resolution and removes all old aliases until reset', () => {
    const overrides = { 'history.redo': 'Ctrl+Q' } as const;
    expect(resolveCustomShortcut(key('q', { ctrlKey: true }), overrides)).toBe('history.redo');
    expect(resolveCustomShortcut(key('y', { ctrlKey: true }), overrides)).toBeUndefined();
    expect(
      resolveCustomShortcut(key('Z', { ctrlKey: true, shiftKey: true }), overrides),
    ).toBeUndefined();
    expect(
      resolveCustomShortcut(key('y', { ctrlKey: true }), resetShortcut('history.redo', overrides)!),
    ).toBe('history.redo');
  });
  it('reports collisions with defaults, overrides and scoped Timeline keys', () => {
    expect(shortcutConflict('clip.split', 'Ctrl+Z', {})).toMatch(/Undo/);
    expect(shortcutConflict('clip.split', 'Q', { 'history.undo': 'Q' })).toMatch(/Undo/);
    expect(shortcutConflict('clip.split', 'V', {})).toMatch(/Timeline/);
    expect(shortcutConflict('clip.split', 'Q', {})).toBeUndefined();
    expect(
      resetShortcut('history.undo', { 'history.undo': 'Q', 'clip.split': 'Ctrl+Z' }),
    ).toBeUndefined();
  });
  it('rejects malformed or conflicting persisted data and restores valid maps', () => {
    expect(parseShortcutOverrides('{')).toEqual({});
    expect(parseShortcutOverrides('{"clip.split":"Ctrl+Z"}')).toEqual({});
    expect(parseShortcutOverrides('{"__proto__":"Q"}')).toEqual({});
    expect(parseShortcutOverrides('{"clip.split":"Q"}')).toEqual({ 'clip.split': 'Q' });
    expect(shortcutFromEvent(key('q', { metaKey: true, shiftKey: true }))).toBe('Ctrl+Shift+Q');
    expect(shortcutFromEvent(key('q', { altKey: true }))).toBeUndefined();
    expect(shortcutFromEvent(key('1', { ctrlKey: true, shiftKey: true }))).toBeUndefined();
    const rejected = parseShortcutOverrides('{"palette.toggle":"Ctrl+Shift+1"}');
    expect(rejected).toEqual({});
    expect(resolveCustomShortcut(key('k', { ctrlKey: true }), rejected)).toBe('palette.toggle');
  });
  it('preserves editable target detection for custom dispatch', () => {
    expect(isEditableTarget(document.createElement('input'))).toBe(true);
    expect(isEditableTarget(document.createElement('textarea'))).toBe(true);
  });
});
