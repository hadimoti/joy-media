import type {
  AnimatablePropertyV1,
  AnimationCurveV1,
  JoyProjectV1,
  VisualObjectV1,
} from '@joy-media/project-schema';
import { ANIMATABLE_PROPERTIES } from '@joy-media/project-schema';
import { buildPresetChannels, resolveMotionPreset } from '@joy-media/motion-core';
import {
  applyVisualObjectProjectTransaction,
  compileVisualTransformAnimationEdit,
  isVisualTransformAnimationProperty,
  resolveVisualTransformAnimation,
  type VisualObjectCommand,
  type VisualObjectTransaction,
} from '@joy-media/property-system';

export type MotionPresetPhase = 'in' | 'out' | 'emphasis';

export type MotionCategoryTabId = 'all' | 'in' | 'out' | 'emphasis' | 'favorites';

export interface MotionDurationOption {
  readonly value: string;
  readonly label: string;
  /** `undefined` means use the preset's own natural duration. */
  readonly durationUs?: number;
}

export const MOTION_DURATION_OPTIONS: readonly MotionDurationOption[] = Object.freeze([
  { value: 'natural', label: 'Natural' },
  { value: '300000', label: '0.3s', durationUs: 300_000 },
  { value: '500000', label: '0.5s', durationUs: 500_000 },
  { value: '800000', label: '0.8s', durationUs: 800_000 },
  { value: '1000000', label: '1.0s', durationUs: 1_000_000 },
  { value: '1500000', label: '1.5s', durationUs: 1_500_000 },
  { value: '2000000', label: '2.0s', durationUs: 2_000_000 },
]);

export const MOTION_CATEGORY_TABS: readonly {
  readonly id: MotionCategoryTabId;
  readonly label: string;
}[] = Object.freeze([
  { id: 'all', label: 'All' },
  { id: 'in', label: 'In' },
  { id: 'out', label: 'Out' },
  { id: 'emphasis', label: 'Emphasis' },
  { id: 'favorites', label: 'Favorites' },
]);

export const MOTION_PRESET_DRAG_MIME = 'application/x-joy-motion-preset';

export interface MotionPresetDragPayload {
  readonly presetId: string;
  readonly durationUs?: number;
}

/** Classifies every built-in or user motion into In, Out, or Emphasis. */
export function classifyMotionPresetPhase(presetId: string): MotionPresetPhase {
  const lower = presetId.toLowerCase();
  if (lower.includes('-out') || lower.endsWith('out')) return 'out';
  if (lower.includes('rubber-band') || lower.includes('pulse') || lower.includes('shake')) {
    return 'emphasis';
  }
  return 'in';
}

/**
 * Merges incoming preset keyframes with an existing curve on the same property
 * so In and Out presets coexist without overwriting non-overlapping existing keys.
 * Keys inside the incoming preset's `[minTime, maxTime]` window are replaced cleanly;
 * keys strictly outside that window are preserved verbatim.
 */
export function mergeMotionPresetCurve(
  existing: AnimationCurveV1 | undefined,
  incoming: AnimationCurveV1,
): AnimationCurveV1 {
  if (existing === undefined || existing.keyframes.length === 0) {
    return incoming;
  }
  if (incoming.keyframes.length === 0) {
    return existing;
  }
  let windowMin = Number.POSITIVE_INFINITY;
  let windowMax = Number.NEGATIVE_INFINITY;
  for (const kf of incoming.keyframes) {
    if (kf.timeUs < windowMin) windowMin = kf.timeUs;
    if (kf.timeUs > windowMax) windowMax = kf.timeUs;
  }
  const preserved = existing.keyframes.filter(
    (kf) => kf.timeUs < windowMin || kf.timeUs > windowMax,
  );
  const merged = [...preserved, ...incoming.keyframes].sort((a, b) => a.timeUs - b.timeUs);
  // Deduplicate exact timestamp collisions preferring the newly applied keyframe.
  const deduped: typeof merged = [];
  for (const kf of merged) {
    const last = deduped[deduped.length - 1];
    if (last !== undefined && last.timeUs === kf.timeUs) {
      deduped[deduped.length - 1] = kf;
    } else {
      deduped.push(kf);
    }
  }
  return { keyframes: deduped };
}

export interface BuildMotionPresetTransactionOptions {
  readonly project: JoyProjectV1 | undefined;
  readonly object: VisualObjectV1 | undefined;
  readonly presetId: string;
  readonly playheadUs: number;
  readonly naturalDurationUs?: number;
  readonly chosenDurationUs?: number;
  readonly clipStartUs?: number;
  readonly clipDurationUs?: number;
  readonly compositionDurationUs: number;
  readonly targetLocked?: boolean;
  readonly lockReason?: string;
  readonly expectedRevisionId?: string;
  readonly liveRevisionId?: string;
  /** When true (default), preserves non-overlapping keys on the same property so In + Out coexist. */
  readonly mergeExisting?: boolean;
}

export type MotionPresetTransactionResult =
  | {
      readonly ok: true;
      readonly transaction: VisualObjectTransaction;
      readonly phase: MotionPresetPhase;
      readonly startUs: number;
      readonly durationUs: number;
      readonly affectedProperties: readonly AnimatablePropertyV1[];
    }
  | {
      readonly ok: false;
      readonly reason:
        'no-selection' | 'locked' | 'stale-target' | 'unknown-preset' | 'compile-failed';
      readonly message: string;
    };

function existingCurveForProperty(
  object: VisualObjectV1,
  project: JoyProjectV1 | undefined,
  property: AnimatablePropertyV1,
): AnimationCurveV1 | undefined {
  if (project !== undefined && isVisualTransformAnimationProperty(property)) {
    return resolveVisualTransformAnimation(project, object.id, property).curve;
  }
  return object.animations?.[property];
}

/**
 * Compiles one undoable VisualObjectTransaction applying a motion preset through
 * the shared binding-aware animation authority (`compileVisualTransformAnimationEdit`).
 *
 * - Coexists In & Out presets on the same property without wiping existing keys.
 * - Uses chosen duration or the preset's natural duration (clamped to clip span when known).
 * - Refuses empty selection, locked targets, or stale revisions without retargeting.
 */
export function buildMotionPresetTransaction(
  options: BuildMotionPresetTransactionOptions,
): MotionPresetTransactionResult {
  const {
    project,
    object,
    presetId,
    playheadUs,
    naturalDurationUs = 1_000_000,
    chosenDurationUs,
    clipStartUs,
    clipDurationUs,
    compositionDurationUs,
    targetLocked = false,
    lockReason,
    expectedRevisionId,
    liveRevisionId,
    mergeExisting = true,
  } = options;

  if (object === undefined || object.id === '') {
    return {
      ok: false,
      reason: 'no-selection',
      message: 'Select a visual clip to apply a motion preset.',
    };
  }
  if (targetLocked || lockReason !== undefined) {
    return {
      ok: false,
      reason: 'locked',
      message: lockReason ?? 'Unlock the target track or clip before applying motion.',
    };
  }
  if (
    expectedRevisionId !== undefined &&
    liveRevisionId !== undefined &&
    expectedRevisionId !== liveRevisionId
  ) {
    return {
      ok: false,
      reason: 'stale-target',
      message: 'The project changed before the motion preset could be applied.',
    };
  }
  if (project !== undefined && project.visualObjects[object.id] === undefined) {
    return {
      ok: false,
      reason: 'stale-target',
      message: 'The target clip is no longer present in the project.',
    };
  }

  const preset = resolveMotionPreset(presetId);
  if (preset === undefined) {
    return {
      ok: false,
      reason: 'unknown-preset',
      message: `Unknown motion preset "${presetId}".`,
    };
  }

  const phase = classifyMotionPresetPhase(presetId);
  const rawDurationUs = Math.max(100_000, Math.round(chosenDurationUs ?? naturalDurationUs));
  const maxAvailableSpan =
    clipDurationUs !== undefined && clipDurationUs > 0
      ? clipDurationUs
      : Math.max(rawDurationUs, compositionDurationUs);
  const durationUs = Math.min(rawDurationUs, Math.max(100_000, Math.round(maxAvailableSpan)));

  let startUs: number;
  if (phase === 'out') {
    const endUs =
      clipStartUs !== undefined && clipDurationUs !== undefined && clipDurationUs > 0
        ? clipStartUs + clipDurationUs
        : Math.max(durationUs, compositionDurationUs);
    startUs = Math.max(clipStartUs ?? 0, Math.round(endUs - durationUs));
  } else if (phase === 'in' && clipStartUs !== undefined) {
    startUs = Math.max(0, Math.round(clipStartUs));
  } else if (clipStartUs !== undefined && clipDurationUs !== undefined && clipDurationUs > 0) {
    const minStart = Math.max(0, Math.round(clipStartUs));
    const maxStart = Math.max(minStart, Math.round(clipStartUs + clipDurationUs - durationUs));
    startUs = Math.min(maxStart, Math.max(minStart, Math.round(playheadUs)));
  } else {
    startUs = Math.max(0, Math.round(playheadUs));
  }

  try {
    const latestObject = project?.visualObjects[object.id] ?? object;
    const built = buildPresetChannels(presetId, {
      startUs,
      durationUs,
      base: latestObject.transform,
    });
    const label = `Apply ${preset.name}`;
    const commands: VisualObjectCommand[] = [];
    const affectedProperties: AnimatablePropertyV1[] = [];
    let workingProject = project;

    for (const [property, incomingCurve] of Object.entries(built)) {
      if (incomingCurve === undefined) continue;
      const animProp = property as AnimatablePropertyV1;
      const existing = existingCurveForProperty(latestObject, workingProject, animProp);
      const nextCurve = mergeExisting
        ? mergeMotionPresetCurve(existing, incomingCurve)
        : incomingCurve;
      const nextCommands: readonly VisualObjectCommand[] =
        workingProject !== undefined && isVisualTransformAnimationProperty(animProp)
          ? compileVisualTransformAnimationEdit(workingProject, object.id, animProp, {
              kind: 'replace',
              curve: nextCurve,
            }).commands
          : [
              {
                type: 'object.replaceAnimation',
                payload: {
                  objectId: object.id,
                  property: animProp,
                  curve: nextCurve,
                },
              },
            ];
      if (nextCommands.length === 0) continue;
      if (workingProject !== undefined) {
        workingProject = applyVisualObjectProjectTransaction(workingProject, {
          label,
          commands: nextCommands,
        });
      }
      commands.push(...nextCommands);
      affectedProperties.push(animProp);
    }

    if (commands.length === 0) {
      return {
        ok: false,
        reason: 'compile-failed',
        message: 'No animatable channels were produced for this motion preset.',
      };
    }

    return {
      ok: true,
      transaction: { label, commands },
      phase,
      startUs,
      durationUs,
      affectedProperties,
    };
  } catch (error) {
    return {
      ok: false,
      reason: 'compile-failed',
      message: error instanceof Error ? error.message : 'This motion could not be applied.',
    };
  }
}

/** Builds a single undoable transaction that clears all animated curves on the target object. */
export function buildClearMotionTransaction(options: {
  readonly project: JoyProjectV1 | undefined;
  readonly object: VisualObjectV1 | undefined;
  readonly targetLocked?: boolean;
  readonly lockReason?: string;
}):
  | { readonly ok: true; readonly transaction: VisualObjectTransaction }
  | {
      readonly ok: false;
      readonly reason: 'no-selection' | 'locked' | 'no-motion';
      readonly message: string;
    } {
  const { project, object, targetLocked = false, lockReason } = options;
  if (object === undefined || object.id === '') {
    return {
      ok: false,
      reason: 'no-selection',
      message: 'Select a visual clip to clear motion.',
    };
  }
  if (targetLocked || lockReason !== undefined) {
    return {
      ok: false,
      reason: 'locked',
      message: lockReason ?? 'Unlock the target track or clip before clearing motion.',
    };
  }

  const label = 'Clear motion';
  const commands: VisualObjectCommand[] = [];
  let workingProject = project;
  const latestObject = project?.visualObjects[object.id] ?? object;

  for (const property of ANIMATABLE_PROPERTIES) {
    const existing = existingCurveForProperty(latestObject, workingProject, property);
    if (existing === undefined || existing.keyframes.length === 0) continue;
    const nextCommands: readonly VisualObjectCommand[] =
      workingProject !== undefined && isVisualTransformAnimationProperty(property)
        ? compileVisualTransformAnimationEdit(workingProject, object.id, property, {
            kind: 'clear',
          }).commands
        : [
            {
              type: 'object.replaceAnimation',
              payload: {
                objectId: object.id,
                property,
              },
            },
          ];
    if (nextCommands.length === 0) continue;
    if (workingProject !== undefined) {
      workingProject = applyVisualObjectProjectTransaction(workingProject, {
        label,
        commands: nextCommands,
      });
    }
    commands.push(...nextCommands);
  }

  if (commands.length === 0) {
    return {
      ok: false,
      reason: 'no-motion',
      message: 'This clip has no motion keyframes to clear.',
    };
  }

  return { ok: true, transaction: { label, commands } };
}
