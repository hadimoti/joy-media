import type { CliFlags } from '../cli.js';

/** Status is process-wide and read-only; accept only output-mode and machine-context flags. */
export function hasUnsupportedSpeechStatusFlags(flags: CliFlags): boolean {
  return Object.entries(flags).some(
    ([key, value]) => key !== 'json' && key !== 'machine' && value !== undefined && value !== false,
  );
}

/** Presets listing is process-wide and read-only; accept only output-mode, machine-context, and optional --language filter. */
export function hasUnsupportedSpeechPresetsFlags(flags: CliFlags): boolean {
  return Object.entries(flags).some(
    ([key, value]) =>
      key !== 'json' &&
      key !== 'machine' &&
      key !== 'language' &&
      value !== undefined &&
      value !== false,
  );
}
