/** Reading direction is a per-profile shell preference, not a content language. */
export type ShellDirection = 'ltr' | 'rtl';
export type ShellDirectionPreference = 'system' | ShellDirection;
/** Legacy values are retained when reading older profiles, but no longer change the shell. */
export function normalizeShellDirectionPreference(value: unknown): ShellDirectionPreference {
  return value === 'ltr' || value === 'rtl' ? value : 'system';
}

/** App chrome is always LTR; project content retains its own direction. */
export function resolveShellDirection(
  _preference: ShellDirectionPreference,
  _locale: string,
): ShellDirection {
  return 'ltr';
}

/** Horizontal menu traversal follows the visible inline reading order. */
export function horizontalMenuStep(key: string, direction: ShellDirection): -1 | 0 | 1 {
  if (key !== 'ArrowLeft' && key !== 'ArrowRight') return 0;
  return (key === 'ArrowRight') === (direction === 'ltr') ? 1 : -1;
}
