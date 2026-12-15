import { resolveCustomShortcut, type ShortcutOverrides } from '../custom-shortcuts.js';

/** Motion Studio owns history while open; text controls keep their native undo. */
export function motionHistoryKeyDown(
  event: KeyboardEvent,
  undo: () => void,
  redo: () => void,
  shortcutOverrides: ShortcutOverrides = {},
): void {
  if (event.defaultPrevented || event.isComposing) return;
  const action = resolveCustomShortcut(event, shortcutOverrides);
  if (action !== 'history.undo' && action !== 'history.redo') return;
  const target = event.target;
  if (target instanceof Element) {
    if (target.closest('textarea, select, [contenteditable]:not([contenteditable="false"])'))
      return;
    const input = target.closest('input');
    if (input && !['checkbox', 'radio', 'button', 'submit', 'reset'].includes(input.type)) return;
  }
  event.preventDefault();
  event.stopPropagation();
  if (action === 'history.redo') redo();
  else undo();
}
