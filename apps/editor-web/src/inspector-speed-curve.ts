import {
  createSpeedCurvePlacement,
  resolveSpeedCurveEdit,
  type JoyProjectV1,
  type VideoClip,
  type SpeedCurvePlacement,
  type AuthoredSpeedCurveV1,
} from '@joy-media/project-schema';
import type { CommandTransaction } from '@joy-media/commands';

type Asset = JoyProjectV1['assets'][string];

export function editableSpeedPlacement(clip: VideoClip, asset: Asset | undefined) {
  const duration = asset?.descriptor?.durationUs;
  if (
    !asset ||
    asset.kind !== 'video' ||
    !duration ||
    asset.originalIdentity !== undefined ||
    asset.id !== clip.assetId ||
    !asset.sha256 ||
    !asset.bytes ||
    asset.bytes > 128 * 1024 * 1024 ||
    duration > 60_000_000 ||
    clip.durationUs > 60_000_000 ||
    clip.speedCurve?.pitchMode === 'preserve'
  )
    return;
  if (clip.speedCurve) return clip.speedCurve.placement;
  const startUs = clip.reversed ? clip.sourceInUs - clip.durationUs + 1 : clip.sourceInUs;
  if (
    clip.timeRemap ||
    (clip.playbackRate ?? 1) !== 1 ||
    startUs < 0 ||
    startUs + clip.durationUs > duration
  )
    return;
  return createSpeedCurvePlacement(
    {
      version: 1,
      preservePitch: false,
      points: [
        { at: 0, speed: 1, easing: 'linear' },
        { at: 1, speed: 1, easing: 'linear' },
      ],
    },
    {
      startUs,
      endUs: startUs + clip.durationUs,
      mediaDurationUs: duration,
      direction: clip.reversed ? 'reverse' : 'forward',
    },
    clip.durationUs,
  );
}

export function canRestoreConstant(p: SpeedCurvePlacement) {
  return (
    p.domain.start === 0 && p.domain.end === 1 && p.source.endUs - p.source.startUs === p.durationUs
  );
}

export function restoreInspectorConstant(
  compositionId: string,
  trackId: string,
  before: VideoClip,
): CommandTransaction {
  const { speedCurve, timeRemap, ...rest } = before;
  if (!speedCurve || !timeRemap || !canRestoreConstant(speedCurve.placement))
    throw new Error('The retained source range cannot be represented at constant speed.');
  const { source } = speedCurve.placement;
  const reverse = source.direction === 'reverse';
  const after = {
    ...rest,
    sourceInUs: reverse ? source.endUs - 1 : source.startUs,
    ...(reverse ? { reversed: true } : {}),
  };
  return {
    label: 'Restore constant speed',
    commands: [
      {
        type: 'timeline.retimeClip',
        payload: { compositionId, trackId, clipId: before.id, before, after },
      },
    ],
  };
}

export function prepareInspectorCurve(
  compositionId: string,
  trackId: string,
  before: VideoClip,
  asset: Asset,
  placement: SpeedCurvePlacement,
  clocks: Required<Pick<AuthoredSpeedCurveV1, 'sourceFrameRate'>> &
    Pick<AuthoredSpeedCurveV1, 'audioSampleRate'>,
): CommandTransaction | undefined {
  const base = editableSpeedPlacement(before, asset);
  if (
    !base ||
    !asset.sha256 ||
    !asset.bytes ||
    placement.curve.preservePitch ||
    placement.durationUs !== base.durationUs ||
    placement.source.startUs !== base.source.startUs ||
    placement.source.endUs !== base.source.endUs ||
    placement.source.mediaDurationUs !== base.source.mediaDurationUs ||
    placement.domain.start !== base.domain.start ||
    placement.domain.end !== base.domain.end
  )
    throw new Error('The selected source range changed.');
  if (JSON.stringify(base) === JSON.stringify(placement)) return;
  if (
    clocks.audioSampleRate !== undefined &&
    ((base.source.endUs - base.source.startUs) * clocks.audioSampleRate > 999_998 * 1_000_000 ||
      base.durationUs * 96_000 > 1_000_000 * 1_000_000)
  )
    throw new Error('This clip exceeds the supported audio window. Trim it before editing speed.');
  const deadline = performance.now() + 100;
  const edit = resolveSpeedCurveEdit(placement, {
    ...clocks,
    timeBudgetExpired: () => performance.now() > deadline,
  });
  if (!edit.ok) throw new Error(edit.reason);
  const { reversed: _reverse, playbackRate: _rate, ...untimed } = before;
  const after: VideoClip = {
    ...untimed,
    sourceInUs: edit.remap.keyframes[0]!.sourceTimeUs,
    timeRemap: edit.remap,
    speedCurve: {
      version: 1,
      placement: edit.placement,
      pitchMode: 'follow-rate',
      effectiveSpeedScale: edit.effectiveSpeedScale,
      assetId: before.assetId,
      kind: 'video',
      sha256: asset.sha256,
      bytes: asset.bytes,
      ...clocks,
    },
  };
  return {
    label: 'Edit speed curve',
    commands: [
      {
        type: 'timeline.retimeClip',
        payload: {
          compositionId,
          trackId,
          clipId: before.id,
          before,
          after,
        },
      },
    ],
  };
}
