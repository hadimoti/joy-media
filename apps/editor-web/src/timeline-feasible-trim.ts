import { clampMediaTrimBoundary, clampPairedMediaTrimBoundary } from '@joy-media/commands';
import {
  frameIndexAtUs,
  isUnresolvedImportAssetId,
  frameStartUs,
  resolveSpeedCurveEdit,
  sourceTimeAtTransitionLead,
  sourceTimeAtVideoClipTime,
  speedCurveDurationBounds,
  speedCurveOutputLimitUs,
  trimSpeedCurve,
  type AssetRecordV1,
  type Clip,
  type Rational,
  type AuthoredSpeedCurveV1,
} from '@joy-media/project-schema';

/** Only narrow the editor's transient bound. Never change the original asset or its siblings. */
export function occurrenceTrimAsset(
  clip: Clip,
  assets: Readonly<Record<string, AssetRecordV1>> | undefined,
  masks: Readonly<Record<string, string>> | undefined,
): AssetRecordV1 | undefined {
  if (clip.kind !== 'video') return;
  const asset = assets?.[clip.assetId];
  const id = masks?.[clip.id];
  if (typeof id !== 'string' || id === clip.assetId) return asset;
  const mask = assets?.[id];
  const duration = asset?.descriptor?.durationUs;
  const limit = mask?.descriptor?.durationUs;
  if (
    asset?.kind !== 'video' ||
    asset.id !== clip.assetId ||
    mask?.kind !== 'video' ||
    mask.id !== id ||
    mask.originalIdentity !== undefined ||
    isUnresolvedImportAssetId(id) ||
    !duration ||
    !Number.isSafeInteger(duration) ||
    duration <= 0 ||
    !limit ||
    !Number.isSafeInteger(limit) ||
    limit <= 0
  )
    return;
  return limit < duration
    ? { ...asset, descriptor: { ...asset.descriptor!, durationUs: limit } }
    : asset;
}

interface OrdinaryTrimRequest {
  readonly source?: 'authored' | 'unverified' | 'paired' | undefined;
  readonly clip: Clip;
  readonly asset?: AssetRecordV1 | undefined;
  readonly edge: 'start' | 'end';
  readonly requestedUs: number;
  readonly frameRate: Rational;
  readonly snapping: boolean;
  readonly previousEndUs?: number | undefined;
  readonly nextStartUs?: number | undefined;
  readonly childDurationUs?: number | undefined;
  /** If an active transition leads into this clip's start edge, protect those lead samples on start trims. */
  readonly incomingTransitionLeadUs?: number | undefined;
  /** Only the ordinary, revision-checked root clip gesture may opt in. */
  readonly allowAuthoredCurve?: boolean;
}

function oneFrameFrom(fixedUs: number, direction: -1 | 1, frameRate: Rational): number {
  const index = frameIndexAtUs(fixedUs, frameRate);
  if (index + direction >= 0 && frameStartUs(index, frameRate) === fixedUs) {
    return frameStartUs(index + direction, frameRate);
  }
  // Legacy edges between frame starts still need a full frame of duration.
  return fixedUs + direction * frameStartUs(1, frameRate);
}

function gridTowardsCurrent(timeUs: number, direction: number, frameRate: Rational): number {
  const index = frameIndexAtUs(timeUs, frameRate);
  const at = frameStartUs(index, frameRate);
  return direction < 0 && at !== timeUs ? frameStartUs(index + 1, frameRate) : at;
}

function verifiedCurve(
  clip: Clip,
  asset: AssetRecordV1 | undefined,
): AuthoredSpeedCurveV1 | undefined {
  if (clip.kind !== 'video' || !clip.timeRemap || !clip.speedCurve || !asset) return;
  const curve = clip.speedCurve;
  if (
    asset.id !== clip.assetId ||
    curve.assetId !== clip.assetId ||
    asset.kind !== curve.kind ||
    asset.sha256 !== curve.sha256 ||
    asset.bytes !== curve.bytes ||
    asset.originalIdentity !== undefined ||
    isUnresolvedImportAssetId(asset.id) ||
    asset.descriptor?.durationUs !== curve.placement.source.mediaDurationUs ||
    clip.durationUs !== curve.placement.durationUs ||
    curve.pitchMode !== 'follow-rate'
  )
    return;
  return curve;
}

function feasibleCurvePlacement(
  curve: AuthoredSpeedCurveV1,
  edge: 'start' | 'end',
  offsetUs: number,
) {
  const prior = curve.placement;
  try {
    const next = trimSpeedCurve(
      prior,
      edge === 'start' ? offsetUs : 0,
      edge === 'end' ? offsetUs : prior.durationUs,
    );
    const { minUs, maxUs } = speedCurveDurationBounds(next);
    if (
      next.durationUs < minUs ||
      next.durationUs > maxUs ||
      next.durationUs > speedCurveOutputLimitUs(next, curve.audioSampleRate)
    )
      return;
    return next;
  } catch (error) {
    if (!(error instanceof RangeError)) throw error;
  }
}

function clampCurveEdge(
  curve: AuthoredSpeedCurveV1,
  edge: 'start' | 'end',
  startUs: number,
  currentUs: number,
  requestedUs: number,
): number {
  if (feasibleCurvePlacement(curve, edge, requestedUs - startUs)) return requestedUs;
  const direction = Math.sign(requestedUs - currentUs);
  let low = 0;
  let high = Math.abs(requestedUs - currentUs);
  // Restricting the current interval preserves its velocity; re-extension
  // can only add extrema and increase its duration.
  while (low < high) {
    const middle = low + Math.ceil((high - low) / 2);
    if (feasibleCurvePlacement(curve, edge, currentUs + direction * middle - startUs)) low = middle;
    else high = middle - 1;
  }
  return currentUs + direction * low;
}

/** A cap represents a media boundary, independent of neighbours and timeline origin.
 * Probe one further frame (one microsecond with snapping off) against the original
 * mapping, including during a drag. A negative probe is translated into timeline space. */
export function atMediaLimit(
  clip: Clip,
  asset: AssetRecordV1 | undefined,
  edge: 'start' | 'end',
  boundaryUs: number,
  frameRate: Rational,
  snapping: boolean,
  childDurationUs?: number,
): boolean {
  if (clip.kind === 'composition') {
    if (
      childDurationUs === undefined ||
      !Number.isSafeInteger(childDurationUs) ||
      childDurationUs <= 0
    )
      return false;
    const start = edge === 'start';
    const index = frameIndexAtUs(boundaryUs, frameRate);
    const probeUs = !snapping
      ? boundaryUs + (start ? -1 : 1)
      : !start
        ? frameStartUs(index + 1, frameRate)
        : frameStartUs(index, frameRate) !== boundaryUs
          ? frameStartUs(index, frameRate)
          : index > 0
            ? frameStartUs(index - 1, frameRate)
            : -frameStartUs(1, frameRate);
    if (start) return clip.childOffsetUs + (probeUs - clip.startUs) < 0;
    return clip.childOffsetUs + (probeUs - clip.startUs) > childDurationUs;
  }
  const duration = asset?.descriptor?.durationUs;
  const curve = verifiedCurve(clip, asset);
  if (
    clip.kind !== 'video' ||
    (clip.timeRemap !== undefined && !curve) ||
    clip.playbackRate === 0 ||
    !asset ||
    asset.id !== clip.assetId ||
    asset.originalIdentity !== undefined ||
    (asset.kind !== 'video' && asset.kind !== 'audio') ||
    duration === undefined ||
    !Number.isSafeInteger(duration) ||
    duration <= 0
  )
    return false;
  const start = edge === 'start';
  const index = frameIndexAtUs(boundaryUs, frameRate);
  const probeUs = !snapping
    ? boundaryUs + (start ? -1 : 1)
    : !start
      ? frameStartUs(index + 1, frameRate)
      : frameStartUs(index, frameRate) !== boundaryUs
        ? frameStartUs(index, frameRate)
        : index > 0
          ? frameStartUs(index - 1, frameRate)
          : -frameStartUs(1, frameRate);
  if (start ? probeUs >= clip.startUs : probeUs <= clip.startUs + clip.durationUs) return false;
  if (curve) return feasibleCurvePlacement(curve, edge, probeUs - clip.startUs) === undefined;
  const translated = probeUs < 0 ? { ...clip, startUs: clip.startUs - probeUs } : clip;
  const requestedUs = Math.max(0, probeUs);
  return clampPairedMediaTrimBoundary(translated, asset, edge, requestedUs) !== requestedUs;
}

/** Resolve an ordinary edge request after the caller has checked edit authority. */
export function resolveOrdinaryTrim({
  source,
  clip,
  asset,
  edge,
  requestedUs,
  frameRate,
  snapping,
  previousEndUs,
  nextStartUs,
  childDurationUs,
  incomingTransitionLeadUs,
  allowAuthoredCurve,
}: OrdinaryTrimRequest): number {
  const start = clip.startUs;
  const end = start + clip.durationUs;
  const current = edge === 'start' ? start : end;
  const curve =
    allowAuthoredCurve && source !== 'unverified' ? verifiedCurve(clip, asset) : undefined;
  if (
    !Number.isSafeInteger(requestedUs) ||
    requestedUs === current ||
    (clip.kind === 'video' && clip.timeRemap !== undefined && !curve)
  )
    return current;

  const direction = Math.sign(requestedUs - current);
  let minimum =
    edge === 'start' ? Math.max(0, previousEndUs ?? 0) : oneFrameFrom(start, 1, frameRate);
  let maximum =
    edge === 'start' ? oneFrameFrom(end, -1, frameRate) : (nextStartUs ?? Number.MAX_SAFE_INTEGER);
  if (clip.kind === 'composition') {
    if (edge === 'start') {
      minimum = Math.max(minimum, start - clip.childOffsetUs);
    } else {
      const available = childDurationUs === undefined ? 0 : childDurationUs - clip.childOffsetUs;
      maximum = Math.min(maximum, Math.max(current, start + available));
    }
  }
  if (minimum > maximum) return current;

  const advances = (timeUs: number) =>
    timeUs >= minimum && timeUs <= maximum && (timeUs - current) * direction > 0;
  const media = clip.kind === 'video' && asset?.id === clip.assetId ? asset : undefined;
  const limit = (timeUs: number) => {
    const bounded = curve
      ? clampCurveEdge(curve, edge, start, current, timeUs)
      : source === undefined
        ? clampMediaTrimBoundary(clip, media, edge, timeUs)
        : clampPairedMediaTrimBoundary(
            clip,
            asset,
            edge,
            timeUs,
            source === 'authored',
            source === 'unverified',
          );
    // Protect actual incoming transition lead samples when extending start outward on bounded video/audio.
    if (
      edge === 'start' &&
      !curve &&
      clip.kind === 'video' &&
      incomingTransitionLeadUs !== undefined &&
      incomingTransitionLeadUs > 0 &&
      bounded < start &&
      media &&
      (media.kind === 'video' || media.kind === 'audio') &&
      media.descriptor?.durationUs !== undefined &&
      Number.isSafeInteger(media.descriptor.durationUs) &&
      media.descriptor.durationUs > 0
    ) {
      const mediaLimit = media.descriptor.durationUs;
      const leadFitsAt = (candidateStart: number): boolean => {
        const newSourceIn = sourceTimeAtVideoClipTime(clip, candidateStart);
        const shifted = { ...clip, startUs: candidateStart, sourceInUs: newSourceIn };
        const leadSample = sourceTimeAtTransitionLead(
          shifted,
          Math.min(candidateStart, incomingTransitionLeadUs),
        );
        return Number.isSafeInteger(leadSample) && leadSample >= 0 && leadSample < mediaLimit;
      };
      if (!leadFitsAt(bounded)) {
        let low = 0;
        let high = start - bounded;
        while (low < high) {
          const mid = low + Math.ceil((high - low) / 2);
          if (leadFitsAt(start - mid)) low = mid;
          else high = mid - 1;
        }
        return start - low;
      }
    }
    return bounded;
  };
  const accept = (timeUs: number) => {
    if (!curve) return timeUs;
    const placement = feasibleCurvePlacement(curve, edge, timeUs - start);
    if (!placement) return current;
    // The geometric bound is monotone. The integer remap budget need not
    // be, so a failed compile refuses this candidate instead of guessing.
    const { sourceFrameRate, audioSampleRate } = curve;
    return resolveSpeedCurveEdit(placement, {
      ...(sourceFrameRate === undefined ? {} : { sourceFrameRate }),
      ...(audioSampleRate === undefined ? {} : { audioSampleRate }),
    }).ok
      ? timeUs
      : current;
  };
  let candidate = limit(Math.min(maximum, Math.max(minimum, requestedUs)));
  if (!advances(candidate)) return current;
  // Pointer requests have already picked a grid point. A legal keyboard
  // nudge is exactly 100 ms / 1 s, even at fractional frame rates.
  if (!snapping || candidate === requestedUs) return accept(candidate);

  // Recheck each snapped boundary against the actual source mapping. Fractional
  // rates can make a nearby exact frame fail even when the unsnapped edge fits.
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const snapped = gridTowardsCurrent(candidate, direction, frameRate);
    if (!advances(snapped)) return current;
    candidate = limit(snapped);
    if (candidate === snapped) return accept(snapped);
    if (!advances(candidate) || (candidate - snapped) * direction >= 0) return current;
  }
  return current;
}
