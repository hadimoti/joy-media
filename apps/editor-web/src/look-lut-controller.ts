/**
 * Shared Look / LUT controller with explicit Clip vs Output ownership (2C-03).
 *
 * Guarantees that deselecting a clip during a pending Look/LUT edit NEVER silently
 * applies that edit to Output, keeps target/intensity/.cube/compare/bypass synchronized
 * with Color Inspector, and preserves revision-aware target transitions.
 */

export type LookTargetScope = 'clip' | 'output';

export interface LookPresetDescriptor {
  readonly id: string;
  readonly label: string;
  readonly kind: 'builtin' | 'cube-lut';
  readonly lutAssetId?: string;
  /** CSS filter approximation ONLY used when no Monitor sample canvas is supplied; never flat swatches. */
  readonly previewFilter: string;
}

export const BUILTIN_LOOK_PRESETS: readonly LookPresetDescriptor[] = [
  { id: 'none', label: 'None', kind: 'builtin', previewFilter: 'none' },
  {
    id: 'clean-contrast',
    label: 'Clean Contrast',
    kind: 'builtin',
    previewFilter: 'contrast(1.12) saturate(1.06)',
  },
  {
    id: 'soft-film',
    label: 'Soft Film',
    kind: 'builtin',
    previewFilter: 'contrast(0.95) saturate(0.9) sepia(0.08)',
  },
  {
    id: 'warm-cinema',
    label: 'Warm Cinema',
    kind: 'builtin',
    previewFilter: 'contrast(1.08) saturate(1.12) sepia(0.16)',
  },
  {
    id: 'cool-fade',
    label: 'Cool Fade',
    kind: 'builtin',
    previewFilter: 'contrast(0.94) saturate(0.86) hue-rotate(-10deg)',
  },
  {
    id: 'monochrome',
    label: 'Monochrome',
    kind: 'builtin',
    previewFilter: 'grayscale(1) contrast(1.14)',
  },
];

export interface LookGradeAssignment {
  readonly targetScope: LookTargetScope;
  readonly targetClipId?: string;
  readonly lookId: string;
  readonly intensity: number; // 0..1
  readonly bypassed: boolean;
  readonly comparing: boolean;
  readonly revisionId: string;
}

export interface PendingLookEdit {
  readonly startedScope: LookTargetScope;
  readonly startedClipId?: string;
  readonly startedRevisionId: string;
  readonly lookId: string;
  readonly intensity: number;
}

export type LookApplyDecision =
  | { readonly ok: true; readonly assignment: LookGradeAssignment }
  | {
      readonly ok: false;
      readonly reason: 'clip-deselected' | 'target-mismatch' | 'stale-revision';
    };

export function clampLookIntensity(value: number): number {
  if (!Number.isFinite(value)) return 1;
  return Math.max(0, Math.min(1, Math.round(value * 100) / 100));
}

/**
 * Explicit Clip vs Output target guard (2C-03):
 * If an edit started for a selected clip and that clip is deselected or swapped before commit,
 * refuse rather than silently retargeting the edit onto Output!
 */
export function resolveLookApplyDecision(
  pending: PendingLookEdit,
  live: {
    readonly activeScope: LookTargetScope;
    readonly selectedClipId?: string;
    readonly revisionId: string;
    readonly bypassed: boolean;
    readonly comparing: boolean;
  },
): LookApplyDecision {
  if (pending.startedRevisionId !== live.revisionId) {
    return { ok: false, reason: 'stale-revision' };
  }
  if (pending.startedScope !== live.activeScope) {
    return { ok: false, reason: 'target-mismatch' };
  }
  if (pending.startedScope === 'clip') {
    if (live.selectedClipId === undefined) {
      return { ok: false, reason: 'clip-deselected' };
    }
    if (pending.startedClipId !== undefined && pending.startedClipId !== live.selectedClipId) {
      return { ok: false, reason: 'target-mismatch' };
    }
  }
  return {
    ok: true,
    assignment: {
      targetScope: pending.startedScope,
      ...(pending.startedScope === 'clip' && live.selectedClipId !== undefined
        ? { targetClipId: live.selectedClipId }
        : {}),
      lookId: pending.lookId,
      intensity: clampLookIntensity(pending.intensity),
      bypassed: live.bypassed,
      comparing: live.comparing,
      revisionId: live.revisionId,
    },
  };
}

/** Parses a minimal `.cube` LUT file header/size truthfully so invalid files fail cleanly before import. */
export function validateCubeLutText(
  fileName: string,
  text: string,
):
  | { readonly ok: true; readonly title: string; readonly lutSize: number }
  | { readonly ok: false; readonly error: string } {
  if (!fileName.toLowerCase().endsWith('.cube')) {
    return { ok: false, error: 'Only .cube LUT files are supported.' };
  }
  const lines = text.split(/\r?\n/);
  let title = fileName.replace(/\.cube$/i, '');
  let lutSize = 0;
  let dataRows = 0;
  for (const raw of lines) {
    const line = raw.trim();
    if (line.length === 0 || line.startsWith('#')) continue;
    if (line.startsWith('TITLE ')) {
      title = line.slice(6).trim().replace(/^"|"$/g, '') || title;
      continue;
    }
    if (line.startsWith('LUT_3D_SIZE ')) {
      lutSize = Number.parseInt(line.slice(12).trim(), 10);
      continue;
    }
    const parts = line.split(/\s+/);
    if (parts.length === 3 && parts.every((p) => Number.isFinite(Number(p)))) {
      dataRows += 1;
    }
  }
  if (!Number.isInteger(lutSize) || lutSize < 2 || lutSize > 65) {
    return { ok: false, error: 'Invalid or unsupported LUT_3D_SIZE in .cube file.' };
  }
  if (dataRows < lutSize * lutSize * lutSize) {
    return {
      ok: false,
      error: `Incomplete .cube LUT data (${dataRows} rows for size ${lutSize}).`,
    };
  }
  return { ok: true, title, lutSize };
}
