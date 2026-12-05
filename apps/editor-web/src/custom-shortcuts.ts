import {
  resolveShortcut,
  type ShortcutAction,
  type ShortcutKeyEvent,
} from './keyboard-shortcuts.js';

/** Global editor commands; scoped Timeline and Monitor commands remain in the reference. */
export const CUSTOMIZABLE_SHORTCUTS = [
  ['playback.toggle', 'Toggle playback', 'Space'],
  ['history.undo', 'Undo', 'Ctrl+Z'],
  ['history.redo', 'Redo', 'Ctrl+Y / Ctrl+Shift+Z'],
  ['palette.toggle', 'Command palette', 'Ctrl+K'],
  ['clip.split', 'Split clip', 'S'],
  ['clip.delete', 'Delete clip', 'Delete / Backspace'],
  ['clip.duplicate', 'Duplicate clips', 'Ctrl+D'],
  ['clip.copy', 'Copy clips', 'Ctrl+C'],
  ['clip.cut', 'Cut clips', 'Ctrl+X'],
  ['clip.paste', 'Paste clips', 'Ctrl+V'],
  ['snapping.toggle', 'Toggle snapping', 'N'],
  ['playhead.back', 'Step back 1 second', 'Left'],
  ['playhead.forward', 'Step forward 1 second', 'Right'],
  ['playhead.backFine', 'Fine step back', 'Shift+Left'],
  ['playhead.forwardFine', 'Fine step forward', 'Shift+Right'],
  ['playhead.start', 'Go to start', 'Home'],
  ['playhead.end', 'Go to end', 'End'],
  ['playhead.frameBack', 'Previous frame', ','],
  ['playhead.frameForward', 'Next frame', '.'],
  ['jkl.reverse', 'Reverse playback', 'J'],
  ['jkl.stop', 'Stop playback', 'K'],
  ['jkl.forward', 'Forward playback', 'L'],
  ['playback.loop', 'Toggle loop', '\\'],
  ['range.in', 'Set in point', 'I'],
  ['range.out', 'Set out point', 'O'],
  ['range.clear', 'Clear in and out', 'Shift+X'],
  ['range.playInOut', 'Play in to out', '/'],
  ['monitor.fullscreen', 'Full-screen preview', 'F'],
  ['shortcuts.toggle', 'Toggle shortcuts', '?'],
] as const satisfies readonly (readonly [ShortcutAction, string, string])[];

export type CustomAction = (typeof CUSTOMIZABLE_SHORTCUTS)[number][0];
export type ShortcutOverrides = Partial<Record<CustomAction, string>>;
export const SHORTCUT_STORAGE_KEY = 'joy-editor-shortcut-overrides-v1';

/** Capture only letters/digits and Ctrl/Cmd/Shift combinations. This avoids browser,
 * native control and layout-dependent punctuation keys, and keeps scoped commands intact. */
export function shortcutFromEvent(event: ShortcutKeyEvent): string | undefined {
  if (
    event.altKey ||
    (event.ctrlKey && event.metaKey) ||
    !/^[a-z0-9]$/i.test(event.key) ||
    (event.shiftKey && /^[0-9]$/.test(event.key))
  )
    return undefined;
  return `${event.ctrlKey || event.metaKey ? 'Ctrl+' : ''}${event.shiftKey ? 'Shift+' : ''}${event.key.toUpperCase()}`;
}

function eventFromBinding(binding: string): ShortcutKeyEvent | undefined {
  if (!/^(Ctrl\+)?(Shift\+)?[A-Z0-9]$/.test(binding) || /Shift\+[0-9]$/.test(binding))
    return undefined;
  const key = binding.slice(-1).toLowerCase();
  const shiftKey = binding.includes('Shift+');
  return {
    key: shiftKey ? key.toUpperCase() : key,
    ctrlKey: binding.includes('Ctrl+'),
    metaKey: false,
    shiftKey,
    altKey: false,
  };
}

// Timeline owns these keys in its scope. The editor's global binding must not shadow them.
const SCOPED_BINDINGS = new Set([
  'V',
  'B',
  'M',
  'T',
  'A',
  'Shift+Z',
  'Shift+F',
  'Shift+R',
  'Ctrl+I',
]);

export function shortcutConflict(
  action: CustomAction,
  binding: string,
  overrides: ShortcutOverrides,
): string | undefined {
  const event = eventFromBinding(binding);
  if (!event) return 'Use a letter or number, optionally with Ctrl and Shift.';
  if (SCOPED_BINDINGS.has(binding)) return 'This shortcut is used by the Timeline.';
  const existingOverride = CUSTOMIZABLE_SHORTCUTS.find(
    ([id]) => id !== action && overrides[id] === binding,
  );
  if (existingOverride) return `Already assigned to ${existingOverride[1]}.`;
  const defaultAction = resolveShortcut(event);
  if (defaultAction && defaultAction !== action && !(defaultAction in overrides)) {
    const label = CUSTOMIZABLE_SHORTCUTS.find(([id]) => id === defaultAction)?.[1] ?? defaultAction;
    return `Already assigned to ${label}.`;
  }
  return undefined;
}

export function parseShortcutOverrides(raw: string | null): ShortcutOverrides {
  if (!raw) return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const entries = Object.entries(parsed);
    const validIds = new Set<string>(CUSTOMIZABLE_SHORTCUTS.map(([id]) => id));
    // Reject the whole map on malformed or conflicting data, rather than silently changing keys.
    if (entries.some(([id, value]) => !validIds.has(id) || typeof value !== 'string')) return {};
    const result = Object.fromEntries(entries) as ShortcutOverrides;
    if (
      entries.some(([id, value]) => shortcutConflict(id as CustomAction, value as string, result))
    )
      return {};
    return result;
  } catch {
    return {};
  }
}

export function resolveCustomShortcut(
  event: ShortcutKeyEvent,
  overrides: ShortcutOverrides,
): ShortcutAction | undefined {
  const binding = shortcutFromEvent(event);
  const custom = CUSTOMIZABLE_SHORTCUTS.find(
    ([id]) => binding !== undefined && overrides[id] === binding,
  );
  if (custom) return custom[0];
  const original = resolveShortcut(event);
  return original && original in overrides ? undefined : original;
}

/** Reset is safe only if no override has claimed any of the action's default keys. */
export function resetShortcut(
  action: CustomAction,
  overrides: ShortcutOverrides,
): ShortcutOverrides | undefined {
  const next = { ...overrides };
  delete next[action];
  for (const binding of Object.values(next)) {
    const event = eventFromBinding(binding);
    if (event && resolveShortcut(event) === action) return undefined;
  }
  return next;
}
