/** Motion Studio owns history while open; text controls keep their native undo. */
export function motionHistoryKeyDown(
  event: KeyboardEvent,
  undo: () => void,
  redo: () => void,
): void {
  if (
    event.defaultPrevented ||
    event.isComposing ||
    event.altKey ||
    !(event.ctrlKey || event.metaKey)
  )
    return;
  const key = event.key.toLowerCase();
  if (key !== 'z' && (key !== 'y' || event.shiftKey)) return;
  const target = event.target;
  if (target instanceof Element) {
    if (target.closest('textarea, select, [contenteditable]:not([contenteditable="false"])'))
      return;
    const input = target.closest('input');
    if (input && !['checkbox', 'radio', 'button', 'submit', 'reset'].includes(input.type)) return;
  }
  event.preventDefault();
  event.stopPropagation();
  if (key === 'y' || event.shiftKey) redo();
  else undo();
}
