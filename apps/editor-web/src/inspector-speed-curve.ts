import {
  MAX_SPEED_CURVE_ORIGINAL_DURATION_US,
  createSpeedCurvePlacement,
  isValidPlaybackRate,
  resolveSpeedCurveEdit,
  readVideoMaskSourceMap,
  speedCurveOutputLimitUs,
  type JoyProjectV1,
  type VideoClip,
  type SpeedCurvePlacement,
  type AuthoredSpeedCurveV1,
} from '@joy-media/project-schema';
import type { CommandTransaction } from '@joy-media/commands';

type Asset = JoyProjectV1['assets'][string];

export function prepareAuthoredCurveSourceReplacement(
  visual: JoyProjectV1,
  compositionId: string,
  trackId: string,
  before: VideoClip,
  assetId: string,
): CommandTransaction {
  const speed = before.speedCurve;
  const original = visual.assets[before.assetId];
  const replacement = visual.assets[assetId];
  const durationUs = speed?.placement.source.mediaDurationUs;
  if (
    !speed ||
    speed.kind !== 'video' ||
    speed.pitchMode !== 'follow-rate' ||
    assetId === before.assetId ||
    original?.id !== before.assetId ||
    original.sha256 !== speed.sha256 ||
    original.bytes !== speed.bytes ||
    original.descriptor?.durationUs !== durationUs ||
    original.bytes > 128 * 1024 * 1024 ||
    replacement?.id !== assetId ||
    replacement.kind !== 'video' ||
    replacement.descriptor?.durationUs !== durationUs ||
    !replacement.sha256 ||
    !replacement.bytes ||
    replacement.bytes > 128 * 1024 * 1024 ||
    replacement.originalIdentity !== undefined ||
    Object.hasOwn(readVideoMaskSourceMap(visual), before.id) ||
    visual.audio?.clips[before.id]?.sourceAssetId !== undefined ||
    visual.transitions?.some((row) => row.leftClipId === before.id || row.rightClipId === before.id)
  )
    throw new Error(
      'Choose a saved video of the same original duration for this standalone speed curve.',
    );
  return {
    label: 'Replace speed curve source',
    commands: [
      {
        type: 'timeline.setClipAsset',
        payload: {
          compositionId,
          trackId,
          clipId: before.id,
          assetId,
          curveReplacement: { before, sha256: replacement.sha256, bytes: replacement.bytes },
        },
      },
    ],
  };
}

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
    duration > MAX_SPEED_CURVE_ORIGINAL_DURATION_US ||
    clip.durationUs > 60_000_000 ||
    clip.speedCurve?.pitchMode === 'preserve'
  )
    return;
  if (clip.speedCurve) return clip.speedCurve.placement;
  const rate = clip.playbackRate ?? 1;
  const span = clip.durationUs * rate;
  const startUs = clip.reversed ? clip.sourceInUs - span + 1 : clip.sourceInUs;
  if (
    clip.timeRemap ||
    !isValidPlaybackRate(rate) ||
    !Number.isSafeInteger(span) ||
    span <= 0 ||
    Math.round((clip.durationUs - 1) * rate) >= span ||
    startUs < 0 ||
    startUs + span > duration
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
      endUs: startUs + span,
      mediaDurationUs: duration,
      direction: clip.reversed ? 'reverse' : 'forward',
    },
    clip.durationUs,
  );
}

export function canRestoreConstant(p: SpeedCurvePlacement) {
  const span = p.source.endUs - p.source.startUs;
  const rate = span / p.durationUs;
  return (
    p.domain.start === 0 &&
    p.domain.end === 1 &&
    isValidPlaybackRate(rate) &&
    rate * p.durationUs === span &&
    Math.round((p.durationUs - 1) * rate) < span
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
  const rate = (source.endUs - source.startUs) / before.durationUs;
  const after = {
    ...rest,
    ...(rate === 1 ? {} : { playbackRate: rate }),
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
  stretchStartUs?: number,
): CommandTransaction | undefined {
  const base = editableSpeedPlacement(before, asset);
  const startUs = stretchStartUs ?? before.startUs;
  const stretch = stretchStartUs !== undefined;
  if (
    !base ||
    !asset.sha256 ||
    !asset.bytes ||
    placement.curve.preservePitch ||
    (!stretch && placement.durationUs !== base.durationUs) ||
    (stretch &&
      ((startUs !== before.startUs &&
        startUs + placement.durationUs !== before.startUs + before.durationUs) ||
        placement.source.direction !== base.source.direction ||
        JSON.stringify(placement.curve) !== JSON.stringify(base.curve))) ||
    placement.source.startUs !== base.source.startUs ||
    placement.source.endUs !== base.source.endUs ||
    placement.source.mediaDurationUs !== base.source.mediaDurationUs ||
    placement.domain.start !== base.domain.start ||
    placement.domain.end !== base.domain.end
  )
    throw new Error('The selected source range changed.');
  if (JSON.stringify(base) === JSON.stringify(placement)) return;
  const outputLimitUs = speedCurveOutputLimitUs(base, clocks.audioSampleRate);
  if (placement.durationUs > outputLimitUs) {
    if (outputLimitUs === 0) throw new Error('This source is not supported for speed editing.');
    const seconds = Math.floor(outputLimitUs / 1_000) / 1_000;
    throw new Error(
      `Shorten the output duration to at most ${seconds} seconds before editing speed.`,
    );
  }
  const deadline = performance.now() + 100;
  const edit = resolveSpeedCurveEdit(placement, {
    ...clocks,
    timeBudgetExpired: () => performance.now() > deadline,
  });
  if (!edit.ok) throw new Error(edit.reason);
  const { reversed: _reverse, playbackRate: _rate, ...untimed } = before;
  const after: VideoClip = {
    ...untimed,
    startUs,
    durationUs: placement.durationUs,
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
    label: stretch ? 'Rate stretch' : 'Edit speed curve',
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
