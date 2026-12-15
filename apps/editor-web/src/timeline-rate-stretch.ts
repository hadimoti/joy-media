import {
  isUnresolvedImportAssetId,
  resolveSpeedCurveGrid,
  speedCurveOutputLimitUs,
  stretchSpeedCurve,
  type AssetRecordV1,
  type Composition,
  type SpeedCurvePlacement,
  type Track,
  type VideoClip,
} from '@joy-media/project-schema';
import { editableSpeedPlacement } from './inspector-speed-curve.js';

export interface RateStretchResult {
  readonly startUs: number;
  readonly placement: SpeedCurvePlacement;
}

/** Resolve one moved edge against the original source, fixed edge and adjacent clips. */
export function resolveRateStretch(
  composition: Composition,
  track: Track,
  clip: VideoClip,
  asset: AssetRecordV1 | undefined,
  edge: 'start' | 'end',
  requestedUs: number,
): RateStretchResult | undefined {
  const endUs = clip.startUs + clip.durationUs;
  const oldBoundaryUs = edge === 'start' ? clip.startUs : endUs;
  if (!Number.isSafeInteger(requestedUs) || requestedUs === oldBoundaryUs || track.locked) return;
  if (!asset || isUnresolvedImportAssetId(asset.id)) return;
  const curve = clip.speedCurve;
  if (
    curve &&
    (curve.kind !== asset.kind ||
      curve.sha256 !== asset.sha256 ||
      curve.bytes !== asset.bytes ||
      curve.placement.source.mediaDurationUs !== asset.descriptor?.durationUs)
  )
    return;
  const placement = editableSpeedPlacement(clip, asset);
  if (!placement) return;

  let previousEndUs = 0;
  let nextStartUs = composition.durationUs;
  for (const neighbor of track.clips) {
    if (neighbor.id === clip.id) continue;
    const neighborEndUs = neighbor.startUs + neighbor.durationUs;
    if (neighborEndUs <= clip.startUs) previousEndUs = Math.max(previousEndUs, neighborEndUs);
    else if (neighbor.startUs >= endUs) nextStartUs = Math.min(nextStartUs, neighbor.startUs);
    else return;
  }
  if (endUs > composition.durationUs) return;

  const left = edge === 'start';
  const maxDurationUs = Math.min(
    left ? endUs - previousEndUs : nextStartUs - clip.startUs,
    speedCurveOutputLimitUs(placement, curve?.audioSampleRate),
  );
  if (maxDurationUs < 1) return;
  try {
    const grid = resolveSpeedCurveGrid({
      members: [{ placement }],
      frameRate: composition.frameRate,
      fixedEdge: left ? 'end' : 'start',
      fixedUs: left ? endUs : clip.startUs,
      available: { minUs: 1, maxUs: maxDurationUs },
      targetDurationUs: Math.max(1, left ? endUs - requestedUs : requestedUs - clip.startUs),
    });
    const moved = left ? grid.startUs : grid.endUs;
    // A legacy off-grid boundary can be nearer to a legal grid point in the
    // other direction. Treat that as a no-op, not an opposite drag.
    if ((moved - oldBoundaryUs) * Math.sign(requestedUs - oldBoundaryUs) <= 0) return;
    return { startUs: grid.startUs, placement: stretchSpeedCurve(placement, grid.durationUs) };
  } catch (error) {
    if (!(error instanceof RangeError)) throw error;
  }
}
