import { SPEED_CURVE_PRESETS, type SpeedCurvePresetId } from './speed-curve-presets.js';
import {
  MAX_SPEED_CURVE_POINTS,
  validateSpeedCurveV1,
  type SpeedCurvePointV1,
  type SpeedCurvePlacement,
} from './speed-curve.js';

export const MAX_SPEED_CURVE_ORIGINAL_DURATION_US = 120_000_000;

/** The original is decoded in windows. Only the completed output PCM needs
 * to fit the million-frame mixer buffer at the highest supported output rate. */
export function speedCurveOutputLimitUs(
  { source }: SpeedCurvePlacement,
  audioSampleRate?: number,
): number {
  if (source.mediaDurationUs > MAX_SPEED_CURVE_ORIGINAL_DURATION_US) return 0;
  if (audioSampleRate === undefined) return 60_000_000;
  if (!Number.isSafeInteger(audioSampleRate) || audioSampleRate <= 0) return 0;
  return Math.floor((1_000_000 * 1_000_000) / 96_000);
}

export type SpeedCurveRequest = {
  readonly compositionId: string;
  readonly trackId: string;
  readonly clipId: string;
  readonly baseRevision: string;
  readonly preservePitch: boolean;
  readonly shape:
    { readonly preset: SpeedCurvePresetId } | { readonly points: readonly SpeedCurvePointV1[] };
  readonly target:
    { readonly durationUs: number } | { readonly edge: 'start' | 'end'; readonly timeUs: number };
};

export type SpeedCurveRequestValidation =
  | { readonly ok: true; readonly request: SpeedCurveRequest }
  | { readonly ok: false; readonly reason: string };

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
function keys(value: Record<string, unknown>, allowed: readonly string[]): boolean {
  return Object.keys(value).every((key) => allowed.includes(key));
}
function identifier(value: unknown): value is string {
  return (
    typeof value === 'string' && value.length > 0 && value.length <= 256 && value.trim() === value
  );
}
function time(value: unknown, min: number): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= min;
}

/** Validate authoring syntax only. Source, lock, occurrence and revision authority remain with the caller. */
export function validateSpeedCurveRequest(value: unknown): SpeedCurveRequestValidation {
  const fail = (reason: string): SpeedCurveRequestValidation => ({ ok: false, reason });
  if (
    !record(value) ||
    !keys(value, [
      'compositionId',
      'trackId',
      'clipId',
      'baseRevision',
      'preservePitch',
      'shape',
      'target',
    ])
  )
    return fail('Invalid request fields');
  const { compositionId, trackId, clipId, baseRevision, preservePitch, shape, target } = value;
  if (
    !identifier(compositionId) ||
    !identifier(trackId) ||
    !identifier(clipId) ||
    !identifier(baseRevision)
  )
    return fail('Invalid identity or base revision');
  if (typeof preservePitch !== 'boolean') return fail('Pitch policy is required');
  if (
    !record(shape) ||
    !keys(shape, ['preset', 'points']) ||
    Object.hasOwn(shape, 'preset') === Object.hasOwn(shape, 'points')
  )
    return fail('Provide exactly one preset or point list');
  let parsedShape: SpeedCurveRequest['shape'];
  if (Object.hasOwn(shape, 'preset')) {
    const preset = SPEED_CURVE_PRESETS.find((item) => item.id === shape.preset);
    if (!preset) return fail('Unknown preset');
    parsedShape = { preset: preset.id };
  } else {
    if (!Array.isArray(shape.points) || shape.points.length > MAX_SPEED_CURVE_POINTS)
      return fail('Invalid point fields');
    const points: SpeedCurvePointV1[] = [];
    for (const point of shape.points) {
      if (
        !record(point) ||
        !keys(point, ['at', 'speed', 'easing']) ||
        typeof point.at !== 'number' ||
        typeof point.speed !== 'number' ||
        (point.easing !== 'hold' && point.easing !== 'linear' && point.easing !== 'smooth')
      )
        return fail('Invalid point fields');
      points.push({ at: point.at, speed: point.speed, easing: point.easing });
    }
    if (validateSpeedCurveV1({ version: 1, preservePitch, points }).length)
      return fail('Invalid speed curve points');
    parsedShape = { points };
  }
  if (!record(target) || !keys(target, ['durationUs', 'edge', 'timeUs']))
    return fail('Invalid target fields');
  let parsedTarget: SpeedCurveRequest['target'];
  if (
    Object.hasOwn(target, 'durationUs') &&
    !Object.hasOwn(target, 'edge') &&
    !Object.hasOwn(target, 'timeUs') &&
    time(target.durationUs, 1)
  )
    parsedTarget = { durationUs: target.durationUs };
  else if (
    !Object.hasOwn(target, 'durationUs') &&
    (target.edge === 'start' || target.edge === 'end') &&
    time(target.timeUs, 0)
  )
    parsedTarget = { edge: target.edge, timeUs: target.timeUs };
  else return fail('Provide exactly one duration or edge target');
  return {
    ok: true,
    request: {
      compositionId,
      trackId,
      clipId,
      baseRevision,
      preservePitch,
      shape: parsedShape,
      target: parsedTarget,
    },
  };
}
