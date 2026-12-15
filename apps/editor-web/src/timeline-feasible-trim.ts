import { clampMediaTrimBoundary, clampPairedMediaTrimBoundary } from '@joy-media/commands';
import {
  frameIndexAtUs,
  isUnresolvedImportAssetId,
  frameStartUs,
  type AssetRecordV1,
  type Clip,
  type Rational,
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
): boolean {
  const duration = asset?.descriptor?.durationUs;
  if (
    clip.kind !== 'video' ||
    clip.timeRemap !== undefined ||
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
}: OrdinaryTrimRequest): number {
  const start = clip.startUs;
  const end = start + clip.durationUs;
  const current = edge === 'start' ? start : end;
  if (
    !Number.isSafeInteger(requestedUs) ||
    requestedUs === current ||
    (clip.kind === 'video' && clip.timeRemap !== undefined)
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
  const limit = (timeUs: number) =>
    source === undefined
      ? clampMediaTrimBoundary(clip, media, edge, timeUs)
      : clampPairedMediaTrimBoundary(
          clip,
          asset,
          edge,
          timeUs,
          source === 'authored',
          source === 'unverified',
        );
  let candidate = limit(Math.min(maximum, Math.max(minimum, requestedUs)));
  if (!advances(candidate)) return current;
  // Pointer requests have already picked a grid point. A legal keyboard
  // nudge is exactly 100 ms / 1 s, even at fractional frame rates.
  if (!snapping || candidate === requestedUs) return candidate;

  // Recheck each snapped boundary against the actual source mapping. Fractional
  // rates can make a nearby exact frame fail even when the unsnapped edge fits.
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const snapped = gridTowardsCurrent(candidate, direction, frameRate);
    if (!advances(snapped)) return current;
    candidate = limit(snapped);
    if (candidate === snapped) return snapped;
    if (!advances(candidate) || (candidate - snapped) * direction >= 0) return current;
  }
  return current;
}
