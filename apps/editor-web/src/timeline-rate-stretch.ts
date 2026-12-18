import {
  isUnresolvedImportAssetId,
  resolveSpeedCurveEdit,
  resolveSpeedCurveGrid,
  speedCurveOutputLimitUs,
  stretchSpeedCurve,
  type AssetRecordV1,
  type Composition,
  type Rational,
  type SpeedCurvePlacement,
  type SpikeProject,
  type Track,
  type VideoClip,
} from '@joy-media/project-schema';
import {
  applyTransaction,
  type CommandTransaction,
  type TrimMediaAssets,
} from '@joy-media/commands';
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

export type RateStretchEdge = 'start' | 'end';

export interface RateStretchSnapTargets {
  readonly playheadUs?: number | undefined;
  readonly beatTimesUs?: readonly number[] | undefined;
  /** Snap tolerance in microseconds (defaults to 1 frame). */
  readonly toleranceUs?: number | undefined;
}

export interface RateStretchHud {
  readonly edge: RateStretchEdge;
  readonly fixedEdgeUs: number;
  readonly resolvedStartUs: number;
  readonly resolvedEndUs: number;
  readonly resolvedDurationUs: number;
  readonly effectiveMultiplier: number;
  readonly snappedTo: 'playhead' | 'beat' | 'frame-grid';
}

export type RateStretchPreviewResult =
  | {
      readonly ok: true;
      readonly hud: RateStretchHud;
      readonly after: VideoClip;
      readonly transaction: CommandTransaction;
    }
  | {
      readonly ok: false;
      readonly code:
        | 'STALE_REVISION'
        | 'LOCKED_TRACK'
        | 'UNSUPPORTED_CLIP'
        | 'LINKED_CONSTRAINT_VIOLATION'
        | 'INFEASIBLE_DURATION';
      readonly reason: string;
    };

export interface RateStretchGestureInput {
  readonly timeline: SpikeProject;
  readonly compositionId: string;
  readonly trackId: string;
  readonly clipId: string;
  readonly capturedRevision: string;
  readonly currentRevision: string;
  readonly edge: RateStretchEdge;
  readonly requestedTimeUs: number;
  readonly assets: TrimMediaAssets;
  readonly snap?: RateStretchSnapTargets | undefined;
  /** Optional linked partner clips whose neighbor constraints must be intersected simultaneously. */
  readonly linkedPartnerBounds?:
    | readonly {
        readonly clip: VideoClip;
        readonly leftNeighborEndUs: number;
        readonly rightNeighborStartUs: number;
      }[]
    | undefined;
}

function applyStretchSnap(
  requestedTimeUs: number,
  frameRate: Rational,
  snap: RateStretchSnapTargets | undefined,
): { readonly timeUs: number; readonly snappedTo: 'playhead' | 'beat' | 'frame-grid' } {
  const defaultTol = Math.round((1_000_000 * frameRate.den) / frameRate.num);
  const tol = snap?.toleranceUs ?? defaultTol;
  if (snap?.playheadUs !== undefined && Math.abs(requestedTimeUs - snap.playheadUs) <= tol) {
    return { timeUs: snap.playheadUs, snappedTo: 'playhead' };
  }
  if (snap?.beatTimesUs) {
    let bestBeat: number | undefined;
    let bestDist = Infinity;
    for (const beat of snap.beatTimesUs) {
      const dist = Math.abs(requestedTimeUs - beat);
      if (dist <= tol && dist < bestDist) {
        bestDist = dist;
        bestBeat = beat;
      }
    }
    if (bestBeat !== undefined) {
      return { timeUs: bestBeat, snappedTo: 'beat' };
    }
  }
  return { timeUs: Math.round(requestedTimeUs), snappedTo: 'frame-grid' };
}

/**
 * Evaluate a left (`'start'`) or right (`'end'`) Rate Stretch gesture (4C.4-04):
 * - Fixes the opposite timeline edge (`end` fixed when dragging `start`; `start` fixed when dragging `end`).
 * - Retains the exact source interval (unlike normal trim which crops the retained domain).
 * - Intersects track neighbors + any linked partner constraints.
 * - Snaps to playhead/beats BEFORE computing the live HUD multiplier/duration so the HUD always
 *   reflects the exact resolved candidate.
 * - Fails closed with zero partial history on stale revision, locked track, or infeasible target.
 */
export function evaluateRateStretchGesture(
  input: RateStretchGestureInput,
): RateStretchPreviewResult {
  if (input.capturedRevision !== input.currentRevision) {
    return {
      ok: false,
      code: 'STALE_REVISION',
      reason: 'Project revision changed during Rate Stretch gesture.',
    };
  }
  const composition = input.timeline.compositions[input.compositionId];
  const track = composition?.tracks.find((t) => t.id === input.trackId);
  const clip = track?.clips.find((c) => c.id === input.clipId);
  if (!composition || !track || !clip || clip.kind !== 'video' || !clip.speedCurve) {
    return {
      ok: false,
      code: 'UNSUPPORTED_CLIP',
      reason: 'Rate Stretch requires a video clip with an authored speed curve.',
    };
  }
  if (track.locked === true) {
    return {
      ok: false,
      code: 'LOCKED_TRACK',
      reason: `Track "${track.id}" is locked.`,
    };
  }
  const metadata = clip.speedCurve;
  const asset: AssetRecordV1 | undefined = input.assets[clip.assetId];
  if (
    !asset ||
    asset.id !== clip.assetId ||
    asset.sha256 !== metadata.sha256 ||
    asset.bytes !== metadata.bytes ||
    asset.descriptor?.durationUs !== metadata.placement.source.mediaDurationUs
  ) {
    return {
      ok: false,
      code: 'UNSUPPORTED_CLIP',
      reason: 'Verified original source does not match the clip speed curve.',
    };
  }

  const clipEndUs = clip.startUs + clip.durationUs;
  const fixedEdge: 'start' | 'end' = input.edge === 'start' ? 'end' : 'start';
  const fixedEdgeUs = fixedEdge === 'end' ? clipEndUs : clip.startUs;

  // Compute primary clip neighbor bounds.
  let leftBoundUs = 0;
  let rightBoundUs = composition.durationUs;
  for (const other of track.clips) {
    if (other.id === clip.id) continue;
    const otherEnd = other.startUs + other.durationUs;
    if (otherEnd <= clip.startUs) leftBoundUs = Math.max(leftBoundUs, otherEnd);
    else if (other.startUs >= clipEndUs) rightBoundUs = Math.min(rightBoundUs, other.startUs);
  }
  let maxAvailableUs = fixedEdge === 'end' ? clipEndUs - leftBoundUs : rightBoundUs - clip.startUs;

  // Intersect linked partner constraints (if any) so linked clips never overlap their neighbors.
  const memberPlacements = [{ placement: metadata.placement }];
  for (const partner of input.linkedPartnerBounds ?? []) {
    if (!partner.clip.speedCurve) {
      return {
        ok: false,
        code: 'LINKED_CONSTRAINT_VIOLATION',
        reason: `Linked partner "${partner.clip.id}" lacks a compatible speed curve.`,
      };
    }
    const partnerEnd = partner.clip.startUs + partner.clip.durationUs;
    const partnerMax =
      fixedEdge === 'end'
        ? partnerEnd - partner.leftNeighborEndUs
        : partner.rightNeighborStartUs - partner.clip.startUs;
    maxAvailableUs = Math.min(maxAvailableUs, partnerMax);
    memberPlacements.push({ placement: partner.clip.speedCurve.placement });
  }

  const outputLimit = speedCurveOutputLimitUs(metadata.placement, metadata.audioSampleRate);
  maxAvailableUs = Math.min(maxAvailableUs, outputLimit);
  if (maxAvailableUs < 1) {
    return {
      ok: false,
      code: 'INFEASIBLE_DURATION',
      reason: 'No feasible space available for Rate Stretch.',
    };
  }

  const snapped = applyStretchSnap(input.requestedTimeUs, composition.frameRate, input.snap);
  const desiredDurationUs =
    fixedEdge === 'end' ? fixedEdgeUs - snapped.timeUs : snapped.timeUs - fixedEdgeUs;
  if (desiredDurationUs < 1) {
    return {
      ok: false,
      code: 'INFEASIBLE_DURATION',
      reason: 'Dragged edge cannot cross the fixed opposite edge.',
    };
  }

  const grid = resolveSpeedCurveGrid({
    members: memberPlacements,
    fixedEdge,
    fixedUs: fixedEdgeUs,
    frameRate: composition.frameRate,
    available: { minUs: 1, maxUs: maxAvailableUs },
    targetDurationUs: desiredDurationUs,
  });

  const edit = resolveSpeedCurveEdit(
    { ...metadata.placement, durationUs: grid.durationUs },
    {
      ...(metadata.sourceFrameRate === undefined
        ? {}
        : { sourceFrameRate: metadata.sourceFrameRate }),
      ...(metadata.audioSampleRate === undefined
        ? {}
        : { audioSampleRate: metadata.audioSampleRate }),
    },
  );
  if (!edit.ok) {
    return { ok: false, code: 'INFEASIBLE_DURATION', reason: edit.reason };
  }

  const after: VideoClip = {
    ...clip,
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

  const transaction: CommandTransaction = {
    label: `Rate stretch (${input.edge})`,
    commands: [
      {
        type: 'timeline.retimeClip',
        payload: {
          compositionId: input.compositionId,
          trackId: input.trackId,
          clipId: clip.id,
          before: clip,
          after,
        },
      },
    ],
  };

  // Dry-run command verification so infeasible overlaps never slip into HUD or history.
  try {
    applyTransaction(input.timeline, transaction, input.assets);
  } catch (error) {
    return {
      ok: false,
      code: 'INFEASIBLE_DURATION',
      reason: error instanceof Error ? error.message : 'Rate Stretch target rejected.',
    };
  }

  const sourceSpanUs = metadata.placement.source.endUs - metadata.placement.source.startUs;
  return {
    ok: true,
    hud: {
      edge: input.edge,
      fixedEdgeUs,
      resolvedStartUs: grid.startUs,
      resolvedEndUs: grid.endUs,
      resolvedDurationUs: grid.durationUs,
      effectiveMultiplier: sourceSpanUs / grid.durationUs,
      snappedTo: snapped.snappedTo,
    },
    after,
    transaction,
  };
}
