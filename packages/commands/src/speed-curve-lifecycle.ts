import {
  isUnresolvedImportAssetId,
  isValidPlaybackRate,
  resolveSpeedCurveEdit,
  validateSpeedCurvePlacement,
  type AssetRecordV1,
  type VideoClip,
} from '@joy-media/project-schema';
import type { SpikeCommand, TrackTarget } from './commands.js';

export type AuthoredCurveCoherenceStatus =
  'none' | 'coherent' | 'descriptor-shrunk' | 'stale-identity' | 'unverified';

export interface AuthoredCurveCoherenceAssessment {
  readonly status: AuthoredCurveCoherenceStatus;
  readonly reason?: string;
}

export interface AuthoredCurveLifecyclePlan {
  readonly action: 'recompile' | 'invalidate';
  readonly command: SpikeCommand;
  readonly reason?: string;
}

export interface CurveClipTarget extends TrackTarget {
  readonly clipId: string;
}

/**
 * Pure read-only coherence check for authored speedCurve metadata (4C.2-05).
 * Never mutates legacy or stale documents on read.
 */
export function assessAuthoredCurveCoherence(
  clip: VideoClip,
  asset: AssetRecordV1 | undefined,
): AuthoredCurveCoherenceAssessment {
  const curve = clip.speedCurve;
  if (curve === undefined) return { status: 'none' };
  const [placementProblem] = validateSpeedCurvePlacement(curve.placement);
  if (placementProblem !== undefined) {
    return { status: 'stale-identity', reason: placementProblem };
  }
  if (
    curve.assetId !== clip.assetId ||
    clip.durationUs !== curve.placement.durationUs ||
    (clip.playbackRate !== undefined && clip.playbackRate !== 1) ||
    (clip.reversed !== undefined && clip.reversed !== false) ||
    clip.timeRemap === undefined ||
    clip.timeRemap.direction !== curve.placement.source.direction
  ) {
    return { status: 'stale-identity', reason: 'Authored speed curve conflicts with clip timing.' };
  }
  if (
    !asset ||
    asset.id !== clip.assetId ||
    asset.originalIdentity !== undefined ||
    isUnresolvedImportAssetId(clip.assetId) ||
    asset.descriptor?.durationUs === undefined ||
    !Number.isSafeInteger(asset.descriptor.durationUs) ||
    asset.descriptor.durationUs <= 0
  ) {
    return { status: 'unverified', reason: 'Authored speed curve asset is missing or unverified.' };
  }
  const actualDuration = asset.descriptor.durationUs;
  const recordedDuration = curve.placement.source.mediaDurationUs;
  if (actualDuration < recordedDuration) {
    return {
      status: 'descriptor-shrunk',
      reason: `Asset descriptor shrank from ${recordedDuration}us to ${actualDuration}us.`,
    };
  }
  if (
    asset.kind !== curve.kind ||
    asset.sha256 !== curve.sha256 ||
    asset.bytes !== curve.bytes ||
    actualDuration !== recordedDuration
  ) {
    return {
      status: 'stale-identity',
      reason: 'Asset identity or duration changed relative to recorded curve metadata.',
    };
  }
  return { status: 'coherent' };
}

function stripAuthoredCurve(
  clip: VideoClip,
  overrides: {
    readonly assetId?: string;
    readonly durationUs?: number;
    readonly sourceInUs?: number;
    readonly playbackRate?: number;
    readonly reversed?: boolean;
  } = {},
): VideoClip {
  const {
    speedCurve: _speedCurve,
    timeRemap: _timeRemap,
    playbackRate: _rate,
    reversed: _rev,
    ...rest
  } = clip;
  const nextRate = overrides.playbackRate;
  return {
    ...rest,
    assetId: overrides.assetId ?? clip.assetId,
    durationUs: overrides.durationUs ?? clip.durationUs,
    sourceInUs: overrides.sourceInUs ?? clip.sourceInUs,
    ...(nextRate !== undefined && nextRate !== 1 ? { playbackRate: nextRate } : {}),
    ...(overrides.reversed === true ? { reversed: true } : {}),
  };
}

function clampConstantRangeToMedia(
  clip: VideoClip,
  desiredDurationUs: number,
  desiredSourceInUs: number,
  rate: number,
  reversed: boolean,
  mediaDurationUs: number | undefined,
): { readonly durationUs: number; readonly sourceInUs: number } {
  let durationUs = Math.max(1, Math.round(desiredDurationUs));
  let sourceInUs = Math.max(0, Math.round(desiredSourceInUs));
  if (mediaDurationUs === undefined || mediaDurationUs <= 0) {
    return { durationUs, sourceInUs };
  }
  const maxSample = mediaDurationUs - 1;
  if (reversed) {
    sourceInUs = Math.min(sourceInUs, maxSample);
    const maxPlayable = Math.floor(sourceInUs / rate) + 1;
    durationUs = Math.max(1, Math.min(durationUs, maxPlayable));
  } else {
    sourceInUs = Math.min(sourceInUs, maxSample);
    const remaining = maxSample - sourceInUs;
    const maxPlayable = Math.floor(remaining / rate) + 1;
    durationUs = Math.max(1, Math.min(durationUs, maxPlayable));
  }
  return { durationUs, sourceInUs };
}

/**
 * Recompile an authored speed curve when flipping playback direction, or explicitly invalidate
 * stale metadata if the curve cannot be recompiled cleanly.
 */
export function planCurveDirectionChange(
  target: CurveClipTarget,
  clip: VideoClip,
  asset: AssetRecordV1 | undefined,
): AuthoredCurveLifecyclePlan {
  const curve = clip.speedCurve;
  if (curve === undefined) {
    return {
      action: 'invalidate',
      command: { type: 'timeline.toggleClipReverse', payload: target },
    };
  }
  const coherence = assessAuthoredCurveCoherence(clip, asset);
  const nextDirection = curve.placement.source.direction === 'reverse' ? 'forward' : 'reverse';
  if (coherence.status === 'coherent') {
    const flippedPlacement = {
      ...curve.placement,
      source: { ...curve.placement.source, direction: nextDirection as 'forward' | 'reverse' },
    };
    const compiled = resolveSpeedCurveEdit(flippedPlacement, {
      ...(curve.sourceFrameRate === undefined ? {} : { sourceFrameRate: curve.sourceFrameRate }),
      ...(curve.audioSampleRate === undefined ? {} : { audioSampleRate: curve.audioSampleRate }),
    });
    if (compiled.ok) {
      const after: VideoClip = {
        ...clip,
        durationUs: compiled.placement.durationUs,
        sourceInUs: compiled.remap.keyframes[0]!.sourceTimeUs,
        timeRemap: compiled.remap,
        speedCurve: {
          ...curve,
          placement: compiled.placement,
          effectiveSpeedScale: compiled.effectiveSpeedScale,
        },
      };
      return {
        action: 'recompile',
        command: {
          type: 'timeline.retimeClip',
          payload: { ...target, before: clip, after },
        },
      };
    }
  }
  const mediaDurationUs = asset?.kind === 'image' ? undefined : asset?.descriptor?.durationUs;
  const reversed = nextDirection === 'reverse';
  const clamped = clampConstantRangeToMedia(
    clip,
    clip.durationUs,
    reversed
      ? mediaDurationUs !== undefined
        ? Math.min(curve.placement.source.endUs - 1, mediaDurationUs - 1)
        : clip.sourceInUs
      : Math.min(curve.placement.source.startUs, (mediaDurationUs ?? Number.MAX_SAFE_INTEGER) - 1),
    1,
    reversed,
    mediaDurationUs,
  );
  const after = stripAuthoredCurve(clip, {
    durationUs: clamped.durationUs,
    sourceInUs: clamped.sourceInUs,
    reversed,
  });
  return {
    action: 'invalidate',
    reason:
      coherence.reason ?? 'Direction flip invalidated stale or unrepresentable curve metadata.',
    command: {
      type: 'timeline.retimeClip',
      payload: {
        ...target,
        before: clip,
        after,
        ...(coherence.status !== 'coherent' ? { reconcileStaleSource: true as const } : {}),
      },
    },
  };
}

/**
 * Explicitly invalidate authored speedCurve metadata when applying a constant playback rate,
 * leaving a clean constant-rate clip with exact Undo back to the curve.
 */
export function planCurveRateChange(
  target: CurveClipTarget,
  clip: VideoClip,
  playbackRate: number,
  asset: AssetRecordV1 | undefined,
): AuthoredCurveLifecyclePlan {
  if (!isValidPlaybackRate(playbackRate) || playbackRate === 0) {
    throw new RangeError('playbackRate must be in [0.1, 8] and non-zero');
  }
  const curve = clip.speedCurve;
  if (curve === undefined) {
    return {
      action: 'invalidate',
      command: {
        type: 'timeline.setClipRate',
        payload: { ...target, playbackRate },
      },
    };
  }
  const coherence = assessAuthoredCurveCoherence(clip, asset);
  const mediaDurationUs = asset?.kind === 'image' ? undefined : asset?.descriptor?.durationUs;
  const reversed = curve.placement.source.direction === 'reverse';
  const sourceSpan = Math.max(1, curve.placement.source.endUs - curve.placement.source.startUs);
  const desiredDurationUs = Math.max(1, Math.floor(sourceSpan / playbackRate + 1e-6));
  const initialSourceIn = reversed
    ? curve.placement.source.endUs - 1
    : curve.placement.source.startUs;
  const clamped = clampConstantRangeToMedia(
    clip,
    desiredDurationUs,
    initialSourceIn,
    playbackRate,
    reversed,
    mediaDurationUs,
  );
  const after = stripAuthoredCurve(clip, {
    durationUs: clamped.durationUs,
    sourceInUs: clamped.sourceInUs,
    playbackRate,
    reversed,
  });
  return {
    action: 'invalidate',
    reason: 'Constant playback rate replaces authored speed curve metadata.',
    command: {
      type: 'timeline.retimeClip',
      payload: {
        ...target,
        before: clip,
        after,
        ...(coherence.status !== 'coherent' ? { reconcileStaleSource: true as const } : {}),
      },
    },
  };
}

/**
 * Recompile or explicitly invalidate authored speedCurve metadata on asset replacement,
 * relink (same assetId with new sha256/bytes), or descriptor shrink (4C.2-05).
 */
export function planCurveAssetReplacement(
  target: CurveClipTarget,
  clip: VideoClip,
  nextAsset: AssetRecordV1 | undefined,
): AuthoredCurveLifecyclePlan {
  const curve = clip.speedCurve;
  const nextAssetId = nextAsset?.id ?? clip.assetId;
  if (curve === undefined) {
    return {
      action: 'invalidate',
      command: {
        type: 'timeline.setClipAsset',
        payload: { ...target, assetId: nextAssetId },
      },
    };
  }

  const sameAsset = nextAssetId === clip.assetId;
  const verifiedDuration =
    nextAsset !== undefined &&
    nextAsset.originalIdentity === undefined &&
    !isUnresolvedImportAssetId(nextAsset.id) &&
    nextAsset.kind === curve.kind &&
    typeof nextAsset.sha256 === 'string' &&
    /^[a-f0-9]{64}$/u.test(nextAsset.sha256) &&
    typeof nextAsset.bytes === 'number' &&
    Number.isSafeInteger(nextAsset.bytes) &&
    nextAsset.bytes >= 1 &&
    typeof nextAsset.descriptor?.durationUs === 'number' &&
    Number.isSafeInteger(nextAsset.descriptor.durationUs) &&
    nextAsset.descriptor.durationUs > 0
      ? nextAsset.descriptor.durationUs
      : undefined;

  // Attempt recompilation whenever the new/relinked/shrunk verified asset still covers the curve's source window.
  if (
    verifiedDuration !== undefined &&
    nextAsset !== undefined &&
    curve.placement.source.endUs <= verifiedDuration
  ) {
    const nextPlacement = {
      ...curve.placement,
      source: { ...curve.placement.source, mediaDurationUs: verifiedDuration },
    };
    const compiled = resolveSpeedCurveEdit(nextPlacement, {
      ...(curve.sourceFrameRate === undefined ? {} : { sourceFrameRate: curve.sourceFrameRate }),
      ...(curve.audioSampleRate === undefined ? {} : { audioSampleRate: curve.audioSampleRate }),
    });
    if (compiled.ok) {
      const after: VideoClip = {
        ...clip,
        assetId: nextAsset.id,
        durationUs: compiled.placement.durationUs,
        sourceInUs: compiled.remap.keyframes[0]!.sourceTimeUs,
        timeRemap: compiled.remap,
        speedCurve: {
          ...curve,
          assetId: nextAsset.id,
          sha256: nextAsset.sha256!,
          bytes: nextAsset.bytes!,
          placement: compiled.placement,
          effectiveSpeedScale: compiled.effectiveSpeedScale,
        },
      };
      if (sameAsset) {
        return {
          action: 'recompile',
          command: {
            type: 'timeline.retimeClip',
            payload: { ...target, before: clip, after, reconcileStaleSource: true },
          },
        };
      }
      return {
        action: 'recompile',
        command: {
          type: 'timeline.setClipAsset',
          payload: {
            ...target,
            assetId: nextAsset.id,
            curveReconciliation: { before: clip, mode: 'recompile', after },
          },
        },
      };
    }
  }

  // Otherwise explicitly invalidate stale curve metadata and clamp timing so corrective edits remain possible.
  const mediaDurationUs =
    nextAsset?.kind === 'image' ? undefined : nextAsset?.descriptor?.durationUs;
  const reversed = curve.placement.source.direction === 'reverse';
  const clamped = clampConstantRangeToMedia(
    clip,
    clip.durationUs,
    reversed
      ? mediaDurationUs !== undefined
        ? Math.min(curve.placement.source.endUs - 1, mediaDurationUs - 1)
        : clip.sourceInUs
      : Math.min(curve.placement.source.startUs, (mediaDurationUs ?? Number.MAX_SAFE_INTEGER) - 1),
    1,
    reversed,
    mediaDurationUs,
  );
  const after = stripAuthoredCurve(clip, {
    assetId: nextAssetId,
    durationUs: clamped.durationUs,
    sourceInUs: clamped.sourceInUs,
    reversed,
  });
  const reason =
    verifiedDuration !== undefined && curve.placement.source.endUs > verifiedDuration
      ? `Descriptor shrank to ${verifiedDuration}us (< ${curve.placement.source.endUs}us required by curve); invalidated stale curve metadata.`
      : 'Replacement/relinked asset is incompatible with authored curve; invalidated stale curve metadata.';

  if (sameAsset) {
    return {
      action: 'invalidate',
      reason,
      command: {
        type: 'timeline.retimeClip',
        payload: { ...target, before: clip, after, reconcileStaleSource: true },
      },
    };
  }
  return {
    action: 'invalidate',
    reason,
    command: {
      type: 'timeline.setClipAsset',
      payload: {
        ...target,
        assetId: nextAssetId,
        curveReconciliation: { before: clip, mode: 'invalidate', after },
      },
    },
  };
}
