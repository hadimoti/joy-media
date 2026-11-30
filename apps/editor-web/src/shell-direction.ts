/** Reading direction is a per-profile shell preference, not a content language. */
export type ShellDirection = 'ltr' | 'rtl';
export type ShellDirectionPreference = 'system' | ShellDirection;
const RTL_SCRIPTS = new Set([
  'Arab',
  'Hebr',
  'Syrc',
  'Thaa',
  'Nkoo',
  'Adlm',
  'Rohg',
  'Mand',
  'Samr',
  'Mend',
  'Yezi',
  'Chrs',
  'Sogd',
  'Sogo',
  'Elym',
  'Hatr',
  'Hung',
  'Khar',
  'Lydi',
  'Mani',
  'Narb',
  'Nbat',
  'Orkh',
  'Palm',
  'Phli',
  'Phlp',
  'Phnx',
  'Prti',
  'Sarb',
]);

export function normalizeShellDirectionPreference(value: unknown): ShellDirectionPreference {
  return value === 'ltr' || value === 'rtl' ? value : 'system';
}

export function resolveShellDirection(
  preference: ShellDirectionPreference,
  locale: string,
): ShellDirection {
  if (preference !== 'system') return preference;
  try {
    const script = new Intl.Locale(locale).maximize().script;
    return script !== undefined && RTL_SCRIPTS.has(script) ? 'rtl' : 'ltr';
  } catch {
    return 'ltr';
  }
}

/** Horizontal menu traversal follows the visible inline reading order. */
export function horizontalMenuStep(key: string, direction: ShellDirection): -1 | 0 | 1 {
  if (key !== 'ArrowLeft' && key !== 'ArrowRight') return 0;
  return (key === 'ArrowRight') === (direction === 'ltr') ? 1 : -1;
}
