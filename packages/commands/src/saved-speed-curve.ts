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

export type SavedSpeedCurveMode = 'timeline.setSpeedCurve' | 'timeline.rateStretchClip';

export type SavedSpeedCurveRefusalCode =
  | 'INVALID_REQUEST'
  | 'STALE_REVISION'
  | 'LOCKED_OR_LINKED'
  | 'UNSUPPORTED'
  | 'OUT_OF_RANGE'
  | 'UNCHANGED';

export interface SavedSpeedCurvePreview {
  readonly mode: SavedSpeedCurveMode;
  readonly baseRevision: string;
  readonly compositionId: string;
  readonly trackId: string;
  readonly clipId: string;
  readonly preservePitch: boolean;
  readonly legalRangeUs: { readonly minUs: number; readonly maxUs: number };
  readonly resolvedStartUs: number;
  readonly resolvedDurationUs: number;
  readonly effectiveSpeedScale: number;
  /** Deterministic approved proposal identity derived from baseRevision + resolved timing. */
  readonly proposalId: string;
}

export type SavedSpeedCurvePreviewResult =
  | {
      readonly ok: true;
      readonly preview: SavedSpeedCurvePreview;
      readonly prepared: ReturnType<typeof prepareSavedSpeedCurve>;
    }
  | {
      readonly ok: false;
      readonly code: SavedSpeedCurveRefusalCode;
      readonly reason: string;
    };

/** Browser-safe deterministic 64-bit FNV-1a hex digest for stable proposal identity. */
function deterministicProposalId(input: string): string {
  const hi = 0xcbf29ce4n;
  const lo = 0x84222325n;
  let h = (hi << 32n) | lo;
  const prime = 0x100000001b3n;
  const mask = 0xffffffffffffffffn;
  for (let i = 0; i < input.length; i++) {
    h ^= BigInt(input.charCodeAt(i));
    h = (h * prime) & mask;
  }
  return `scprop_${h.toString(16).padStart(16, '0')}`;
}

/** Prepare against the actual saved head. The host still owns approval and revision CAS. */
export function prepareSavedSpeedCurve(
  head: {
    readonly revision: string;
    readonly bundle: { readonly timeline: SpikeProject; readonly visual: JoyProjectV1 };
  },
  input: unknown,
  mode: SavedSpeedCurveMode,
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
  const proposalId = deterministicProposalId(
    JSON.stringify({
      mode,
      baseRevision,
      compositionId,
      trackId,
      clipId,
      startUs: grid.startUs,
      durationUs: grid.durationUs,
      effectiveSpeedScale: edit.effectiveSpeedScale,
      preservePitch,
      points: curve.points,
    }),
  );
  const preview: SavedSpeedCurvePreview = {
    mode,
    baseRevision,
    compositionId,
    trackId,
    clipId,
    preservePitch,
    legalRangeUs: { minUs: grid.minUs, maxUs: grid.maxUs },
    resolvedStartUs: grid.startUs,
    resolvedDurationUs: grid.durationUs,
    effectiveSpeedScale: edit.effectiveSpeedScale,
    proposalId,
  };
  return { baseRevision, transaction, grid, preview, timeline: result.project, visual: projected };
}

/**
 * Unified non-throwing preview/refusal entrypoint for editor, agent-tools, and CLI adapters (4C.2-07).
 * Guarantees consistent refusal codes across every adapter.
 */
export function previewSavedSpeedCurve(
  head: {
    readonly revision: string;
    readonly bundle: { readonly timeline: SpikeProject; readonly visual: JoyProjectV1 };
  },
  input: unknown,
  mode: SavedSpeedCurveMode,
): SavedSpeedCurvePreviewResult {
  const validated = validateSpeedCurveRequest(input);
  if (!validated.ok) {
    return { ok: false, code: 'INVALID_REQUEST', reason: validated.reason };
  }
  if (validated.request.baseRevision !== head.revision) {
    return {
      ok: false,
      code: 'STALE_REVISION',
      reason: 'The saved project revision changed.',
    };
  }
  const { timeline } = head.bundle;
  const { compositionId, trackId, clipId } = validated.request;
  const track = timeline.compositions[compositionId]?.tracks.find((row) => row.id === trackId);
  if (
    track?.locked === true ||
    timeline.linkGroups?.some((g) => g.clipIds.includes(clipId)) === true
  ) {
    return {
      ok: false,
      code: 'LOCKED_OR_LINKED',
      reason: 'Select one unlocked, unlinked root video with a saved speed curve.',
    };
  }
  try {
    const prepared = prepareSavedSpeedCurve(head, input, mode);
    return { ok: true, preview: prepared.preview, prepared };
  } catch (error) {
    const reason = error instanceof Error ? error.message : 'Speed curve request refused.';
    const code: SavedSpeedCurveRefusalCode = reason.includes('exceeds the available range')
      ? 'OUT_OF_RANGE'
      : reason.includes('unchanged')
        ? 'UNCHANGED'
        : reason.includes('revision')
          ? 'STALE_REVISION'
          : 'UNSUPPORTED';
    return { ok: false, code, reason };
  }
}
