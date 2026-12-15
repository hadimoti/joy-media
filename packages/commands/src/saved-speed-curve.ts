import {
  editSpeedCurvePoints,
  projectUniversalRetime,
  resolveSpeedCurveEdit,
  resolveSpeedCurveGrid,
  speedCurveOutputLimitUs,
  validateSpikeProject,
  SPEED_CURVE_PRESETS,
  validateAuthoredSpeedSources,
  validateSpeedCurveRequest,
  type SpikeProject,
  type JoyProjectV1,
  type VideoClip,
} from '@joy-media/project-schema';
import { applyTransaction } from './history.js';

/** Prepare against the actual saved head. The host still owns approval and revision CAS. */
export function prepareSavedSpeedCurve(
  head: {
    readonly revision: string;
    readonly bundle: { readonly timeline: SpikeProject; readonly visual: JoyProjectV1 };
  },
  input: unknown,
  mode: 'timeline.setSpeedCurve' | 'timeline.rateStretchClip',
) {
  const validated = validateSpeedCurveRequest(input);
  if (mode !== 'timeline.setSpeedCurve' && mode !== 'timeline.rateStretchClip')
    throw new RangeError('Unknown speed edit.');
  if (!validated.ok) throw new RangeError(validated.reason);
  const { compositionId, trackId, clipId, baseRevision, shape, target, preservePitch } =
    validated.request;
  if (baseRevision !== head.revision) throw new RangeError('The saved project revision changed.');
  const { timeline, visual } = head.bundle;
  if (validateSpikeProject(timeline).length) throw new RangeError('Invalid saved timeline timing.');
  const composition = timeline.compositions[compositionId];
  const track = composition?.tracks.find((row) => row.id === trackId);
  const before = track?.clips.find((c) => c.id === clipId);
  if (
    !track ||
    !composition ||
    track.locked ||
    compositionId !== timeline.rootCompositionId ||
    compositionId !== visual.rootCompositionId ||
    before?.kind !== 'video' ||
    !before.speedCurve ||
    before.speedCurve.kind !== 'video' ||
    timeline.linkGroups?.some((g) => g.clipIds.includes(clipId)) ||
    Object.values(timeline.compositions).flatMap((c) =>
      c.tracks.flatMap((t) => t.clips.filter((x) => x.id === clipId)),
    ).length !== 1
  )
    throw new RangeError('Select one unlocked, unlinked root video with a saved speed curve.');
  const metadata = before.speedCurve;
  const original = metadata.placement;
  if (
    preservePitch ||
    original.curve.preservePitch ||
    !metadata.sourceFrameRate ||
    validateAuthoredSpeedSources(timeline, visual).length
  )
    throw new RangeError('The original timing or pitch policy is unsupported.');
  const stretch = mode === 'timeline.rateStretchClip';
  const preset =
    'preset' in shape ? SPEED_CURVE_PRESETS.find((p) => p.id === shape.preset) : undefined;
  const points = 'points' in shape ? shape.points : preset!.points;
  const unchanged =
    points.length === original.curve.points.length &&
    points.every((p, i) => {
      const old = original.curve.points[i]!;
      return old.at === p.at && old.speed === p.speed && old.easing === p.easing;
    });
  if (stretch && !unchanged) throw new RangeError('Rate Stretch must preserve the original shape.');
  if (!stretch && (original.domain.start !== 0 || original.domain.end !== 1))
    throw new RangeError('Keep the retained curve shape after trimming.');
  const curve = stretch
    ? original.curve
    : {
        ...editSpeedCurvePoints(original.curve, points),
        presetId: preset?.id ?? ('custom' as const),
      };
  const fixedEdge = 'edge' in target && target.edge === 'start' ? 'end' : 'start';
  const end = before.startUs + before.durationUs;
  const fixedUs = fixedEdge === 'end' ? end : before.startUs;
  const desired =
    'durationUs' in target
      ? target.durationUs
      : fixedEdge === 'end'
        ? end - target.timeUs
        : target.timeUs - before.startUs;
  let left = 0,
    right = composition.durationUs;
  for (const other of track.clips) {
    if (other === before) continue;
    if (other.startUs + other.durationUs <= before.startUs)
      left = Math.max(left, other.startUs + other.durationUs);
    else if (other.startUs >= end) right = Math.min(right, other.startUs);
    else throw new RangeError('The selected clip overlaps another clip.');
  }
  const maxUs = Math.min(
    fixedEdge === 'end' ? end - left : right - before.startUs,
    speedCurveOutputLimitUs(original, metadata.audioSampleRate),
  );
  const placement = { ...original, curve };
  const grid = resolveSpeedCurveGrid({
    members: [{ placement }],
    fixedEdge,
    fixedUs,
    frameRate: composition.frameRate,
    available: { minUs: 1, maxUs },
    targetDurationUs: desired,
  });
  if (desired < grid.minUs || desired > grid.maxUs)
    throw new RangeError('The requested duration exceeds the available range.');
  const edit = resolveSpeedCurveEdit(
    { ...placement, durationUs: grid.durationUs },
    {
      sourceFrameRate: metadata.sourceFrameRate,
      ...(metadata.audioSampleRate === undefined
        ? {}
        : { audioSampleRate: metadata.audioSampleRate }),
    },
  );
  if (!edit.ok) throw new RangeError(edit.reason);
  const after: VideoClip = {
    ...before,
    startUs: grid.startUs,
    durationUs: grid.durationUs,
    sourceInUs: edit.remap.keyframes[0]!.sourceTimeUs,
    timeRemap: edit.remap,
    speedCurve: {
      ...metadata,
      placement: edit.placement,
      effectiveSpeedScale: edit.effectiveSpeedScale,
    },
  };
  const payload = { compositionId, trackId, clipId, before, after };
  const projected = projectUniversalRetime(visual, payload);
  if (!projected) throw new RangeError('The saved timeline placement changed.');
  const transaction = {
    label: stretch ? 'Rate stretch' : 'Edit speed curve',
    commands: [{ type: 'timeline.retimeClip' as const, payload }],
  };
  const result = applyTransaction(timeline, transaction, visual.assets, undefined, {
    before: visual,
    after: projected,
  });
  if (result.project === timeline) throw new RangeError('The requested timing is unchanged.');
  return { baseRevision, transaction, grid, timeline: result.project, visual: projected };
}
