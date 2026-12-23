import type {
  ColorGradeV1,
  ColorGradeV2,
  ColorLutReference,
  JoyProjectV1,
} from '@joy-media/project-schema';
import {
  createIdentityColorGrade,
  IDENTITY_COLOR_ADJUSTMENTS,
  IDENTITY_COLOR_WHEELS,
} from '@joy-media/project-schema';
import {
  clampLookIntensity,
  type LookGradeAssignment,
  type LookTargetScope,
} from './look-lut-controller.js';

type BuiltInLookLutId = NonNullable<ColorLutReference['builtIn']>;

const BUILTIN_LOOK_LUT_IDS: ReadonlySet<string> = new Set<BuiltInLookLutId>([
  'none',
  'clean-contrast',
  'soft-film',
  'warm-cinema',
  'cool-fade',
  'monochrome',
]);

export function normalizeColorGradeV2(
  value: ColorGradeV1 | ColorGradeV2 | undefined,
): ColorGradeV2 {
  if (value !== undefined && 'version' in value) return value;
  const legacy = value ?? { lift: 0, gamma: 1, gain: 1, saturation: 1, lutId: 'none' as const };
  return {
    ...createIdentityColorGrade(),
    wheels: {
      ...IDENTITY_COLOR_WHEELS,
      lift: { ...IDENTITY_COLOR_WHEELS.lift, master: legacy.lift },
      gamma: { ...IDENTITY_COLOR_WHEELS.gamma, master: legacy.gamma - 1 },
      gain: { ...IDENTITY_COLOR_WHEELS.gain, master: legacy.gain - 1 },
    },
    adjust: { ...IDENTITY_COLOR_ADJUSTMENTS, saturation: legacy.saturation },
    lut: { builtIn: legacy.lutId === 'contrast' ? 'clean-contrast' : 'none', intensity: 1 },
  };
}

export function readEnhanceLookState(
  project: JoyProjectV1,
  targetScope: LookTargetScope,
  selectedClipId?: string,
): {
  readonly activeLookId: string;
  readonly intensity: number;
  readonly bypassed: boolean;
} {
  const source =
    targetScope === 'clip'
      ? selectedClipId !== undefined
        ? project.clipColorGrades?.[selectedClipId]
        : undefined
      : project.colorGrade;
  const grade = normalizeColorGradeV2(source);
  const activeLookId = grade.lut?.builtIn ?? 'none';
  const intensity = clampLookIntensity(grade.lut?.intensity ?? 1);
  return {
    activeLookId,
    intensity,
    bypassed: !grade.enabled,
  };
}

export function buildGradeForLookAssignment(
  project: JoyProjectV1,
  assignment: LookGradeAssignment,
):
  | {
      readonly target:
        { readonly scope: 'clip'; readonly clipId: string } | { readonly scope: 'output' };
      readonly grade: ColorGradeV2;
    }
  | undefined {
  if (!BUILTIN_LOOK_LUT_IDS.has(assignment.lookId)) return undefined;
  const builtIn = assignment.lookId as BuiltInLookLutId;
  if (assignment.targetScope === 'clip') {
    if (assignment.targetClipId === undefined) return undefined;
    const base = normalizeColorGradeV2(project.clipColorGrades?.[assignment.targetClipId]);
    return {
      target: { scope: 'clip', clipId: assignment.targetClipId },
      grade: {
        ...base,
        enabled: !assignment.bypassed,
        lut: { builtIn, intensity: clampLookIntensity(assignment.intensity) },
      },
    };
  }
  const base = normalizeColorGradeV2(project.colorGrade);
  return {
    target: { scope: 'output' },
    grade: {
      ...base,
      enabled: !assignment.bypassed,
      lut: { builtIn, intensity: clampLookIntensity(assignment.intensity) },
    },
  };
}

export function buildGradeForLookBypassToggle(
  project: JoyProjectV1,
  targetScope: LookTargetScope,
  nextBypassed: boolean,
  selectedClipId?: string,
):
  | {
      readonly target:
        { readonly scope: 'clip'; readonly clipId: string } | { readonly scope: 'output' };
      readonly grade: ColorGradeV2;
    }
  | undefined {
  if (targetScope === 'clip') {
    if (selectedClipId === undefined) return undefined;
    const base = normalizeColorGradeV2(project.clipColorGrades?.[selectedClipId]);
    return {
      target: { scope: 'clip', clipId: selectedClipId },
      grade: { ...base, enabled: !nextBypassed },
    };
  }
  const base = normalizeColorGradeV2(project.colorGrade);
  return {
    target: { scope: 'output' },
    grade: { ...base, enabled: !nextBypassed },
  };
}
