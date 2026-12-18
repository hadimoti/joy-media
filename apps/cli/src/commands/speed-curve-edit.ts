import { isDeepStrictEqual } from 'node:util';
import { CommandError, prepareSavedSpeedCurve } from '@joy-media/commands';
import { validateSpeedCurveRequest, type SpeedCurveRequest } from '@joy-media/project-schema';
import type { ProjectHead } from '@joy-media/project-persistence/desktop';
import type { CliFlags } from '../cli.js';
import { CommandFailure } from '../utils/project-loader.js';
import type { OriginalResolver } from './appearance-lut.js';

type SpeedEditKind = 'timeline.setSpeedCurve' | 'timeline.rateStretchClip';
type SpeedGrid = ReturnType<typeof prepareSavedSpeedCurve>['grid'];

export interface SpeedEditOperation {
  readonly kind: SpeedEditKind;
  readonly request: SpeedCurveRequest;
  readonly grid: SpeedGrid;
}

export const SPEED_EDIT_OPTIONS = [
  'points',
  'target-duration',
  'keep-pitch',
  'edge',
  'target-time',
];

export function isSpeedEditKind(value: unknown): value is SpeedEditKind {
  return value === 'timeline.setSpeedCurve' || value === 'timeline.rateStretchClip';
}

export function isSpeedEdit(operation: {
  readonly kind: unknown;
}): operation is SpeedEditOperation {
  return isSpeedEditKind(operation.kind);
}

function checked(head: ProjectHead, request: unknown, kind: SpeedEditKind) {
  try {
    return prepareSavedSpeedCurve(head, request, kind);
  } catch (error) {
    if (error instanceof RangeError || error instanceof CommandError)
      throw new CommandFailure('EDIT_SPEED_CURVE_REJECTED', error.message, 2);
    throw error;
  }
}

function invalid(message: string): never {
  throw new CommandFailure('EDIT_SPEED_CURVE_ARGUMENT_INVALID', message, 2);
}

function microseconds(value: string): number {
  if (!/^(?:\d+(?:\.\d+)?|\.\d+)$/u.test(value))
    invalid('Use non-negative seconds for the target.');
  return Math.round(Number(value) * 1_000_000);
}

function pointList(value: string): unknown {
  if (value.length > 32_768) invalid('The point list exceeds its bounded size.');
  try {
    return JSON.parse(value);
  } catch {
    return invalid('Provide a JSON array with --points.');
  }
}

export function prepareSpeedEdit(
  head: ProjectHead,
  kind: SpeedEditKind,
  args: readonly string[],
  flags: CliFlags,
): SpeedEditOperation {
  const {
    track: trackId,
    clip: clipId,
    preset,
    points,
    targetDuration,
    keepPitch,
    edge,
    targetTime,
  } = flags;
  if (args.length !== 2 || !trackId || !clipId) invalid('Supply --track <id> and --clip <id>.');
  if (keepPitch !== undefined && keepPitch !== 'false')
    invalid('Only --keep-pitch false is supported for saved speed edits.');

  const timeline = head.bundle.timeline;
  const compositionId = timeline.rootCompositionId;
  const placement = timeline.compositions[compositionId]?.tracks
    .find((track) => track.id === trackId)
    ?.clips.find((clip) => clip.id === clipId);
  if (placement?.kind !== 'video' || !placement.speedCurve)
    invalid('Select a video clip with an authored speed curve.');

  let shape: unknown;
  let target: unknown;
  if (kind === 'timeline.setSpeedCurve') {
    if (
      (preset === undefined) === (points === undefined) ||
      edge !== undefined ||
      targetTime !== undefined
    )
      invalid('Supply one of --preset or --points and optionally --target-duration.');
    shape = points === undefined ? { preset } : { points: pointList(points) };
    target = {
      durationUs:
        targetDuration === undefined ? placement.durationUs : microseconds(targetDuration),
    };
  } else {
    if (preset !== undefined || points !== undefined)
      invalid('Rate Stretch retains the saved curve shape.');
    shape = { points: placement.speedCurve.placement.curve.points };
    if (targetDuration !== undefined && edge === undefined && targetTime === undefined) {
      target = { durationUs: microseconds(targetDuration) };
    } else if (
      targetDuration === undefined &&
      (edge === 'start' || edge === 'end') &&
      targetTime !== undefined
    ) {
      target = { edge, timeUs: microseconds(targetTime) };
    } else {
      invalid('Supply --target-duration or both --edge and --target-time.');
    }
  }

  const validated = validateSpeedCurveRequest({
    compositionId,
    trackId,
    clipId,
    baseRevision: head.revision,
    preservePitch: false,
    shape,
    target,
  });
  if (!validated.ok) invalid(validated.reason);
  const request = validated.request;
  return { kind, request, grid: checked(head, request, kind).grid };
}

export function readSpeedEdit(value: Record<string, unknown>): SpeedEditOperation | undefined {
  if (!isSpeedEditKind(value.kind) || Object.keys(value).length !== 3) return undefined;
  const validated = validateSpeedCurveRequest(value.request);
  if (!validated.ok || validated.request.preservePitch) return undefined;
  if (value.kind === 'timeline.setSpeedCurve' && !('durationUs' in validated.request.target))
    return undefined;
  if (value.kind === 'timeline.rateStretchClip' && !('points' in validated.request.shape))
    return undefined;
  if (value.grid === null || typeof value.grid !== 'object' || Object.keys(value.grid).length !== 5)
    return undefined;
  const { startUs, endUs, durationUs, minUs, maxUs } = value.grid as SpeedGrid;
  if (
    ![startUs, endUs, durationUs, minUs, maxUs].every(Number.isSafeInteger) ||
    startUs < 0 ||
    minUs <= 0 ||
    durationUs < minUs ||
    durationUs > maxUs ||
    endUs - startUs !== durationUs
  )
    return undefined;
  return {
    kind: value.kind,
    request: validated.request,
    grid: { startUs, endUs, durationUs, minUs, maxUs },
  };
}

export function compileSpeedEdit(
  head: ProjectHead,
  operation: SpeedEditOperation,
  resolveOriginal?: OriginalResolver,
) {
  if (!resolveOriginal)
    throw new CommandFailure(
      'PROJECT_FOLDER_REQUIRED',
      'Speed edits require a catalog-bound project folder.',
    );
  const result = checked(head, operation.request, operation.kind);
  if (!isDeepStrictEqual(result.grid, operation.grid))
    throw new CommandFailure(
      'EDIT_PLAN_INVALID',
      'The saved timeline does not match the reviewed speed targets.',
      2,
    );
  const metadata = result.transaction.commands[0]!.payload.before.speedCurve!;
  const asset = head.bundle.visual.assets[metadata.assetId];
  if (!asset)
    throw new CommandFailure(
      'EDIT_SPEED_CURVE_REJECTED',
      'The saved speed source is unavailable.',
      2,
    );
  const original = resolveOriginal('', asset);
  if (
    original.status !== 'ready' ||
    original.sha256 !== metadata.sha256 ||
    original.bytes !== metadata.bytes
  )
    throw new CommandFailure(
      'EDIT_SPEED_CURVE_REJECTED',
      'The saved speed source changed or is unavailable.',
      2,
    );
  return { ...head.bundle, timeline: result.timeline, visual: result.visual };
}
