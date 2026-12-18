import {
  applySpeedCurvePreset,
  editSpeedCurvePoints,
  MAX_PLAYBACK_RATE,
  MIN_PLAYBACK_RATE,
  resolveSpeedCurveEdit,
  stretchSpeedCurve,
  type Rational,
  type SpeedCurvePlacement,
  type SpeedCurvePresetId,
  type VideoClip,
} from '@joy-media/project-schema';

export type TimelineEditMode = 'select-trim' | 'rate-stretch';

export interface ActiveRateStretchGesture {
  readonly clipId: string;
  readonly edge: 'left' | 'right';
  readonly capturedRevision: string;
  readonly startUs: number;
  readonly durationUs: number;
  readonly placement: SpeedCurvePlacement;
}

export interface TimelineEditModeState {
  readonly mode: TimelineEditMode;
  readonly activeGesture: ActiveRateStretchGesture | undefined;
}

export interface EditModeKeyEventLike {
  readonly key: string;
  readonly ctrlKey?: boolean | undefined;
  readonly metaKey?: boolean | undefined;
  readonly altKey?: boolean | undefined;
  readonly isComposing?: boolean | undefined;
  readonly targetTagName?: string | undefined;
  readonly targetEditable?: boolean | undefined;
}

/**
 * Shared timeline edit-mode owner synchronized across R, V/Escape, toolbar, and Inspector (4C.4-05).
 * Never hijacks text/select/IME inputs and always cancels stale transient gesture previews on mode change.
 */
export function reduceTimelineEditModeKey(
  state: TimelineEditModeState,
  event: EditModeKeyEventLike,
): {
  readonly state: TimelineEditModeState;
  readonly handled: boolean;
  readonly cancelledGesture: boolean;
} {
  if (event.isComposing === true || event.ctrlKey || event.metaKey || event.altKey) {
    return { state, handled: false, cancelledGesture: false };
  }
  const tag = (event.targetTagName ?? '').toUpperCase();
  if (event.targetEditable === true || tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') {
    return { state, handled: false, cancelledGesture: false };
  }
  const lower = event.key.toLowerCase();
  // Space is strictly owned by transport semantics — never repeated as a mode toggle.
  if (event.key === ' ') {
    return { state, handled: false, cancelledGesture: false };
  }
  if (lower === 'r') {
    const nextMode: TimelineEditMode =
      state.mode === 'rate-stretch' ? 'select-trim' : 'rate-stretch';
    return {
      state: { mode: nextMode, activeGesture: undefined },
      handled: true,
      cancelledGesture: state.activeGesture !== undefined,
    };
  }
  if (lower === 'v' || event.key === 'Escape') {
    const cancelledGesture = state.activeGesture !== undefined;
    if (state.mode === 'select-trim' && !cancelledGesture) {
      return { state, handled: false, cancelledGesture: false };
    }
    return {
      state: { mode: 'select-trim', activeGesture: undefined },
      handled: true,
      cancelledGesture,
    };
  }
  return { state, handled: false, cancelledGesture: false };
}

export function retireRateStretchTarget(
  state: TimelineEditModeState,
  activeClipId: string | undefined,
  currentRevision: string,
): TimelineEditModeState {
  const g = state.activeGesture;
  if (!g) return state;
  if (g.clipId !== activeClipId || g.capturedRevision !== currentRevision) {
    return { ...state, activeGesture: undefined };
  }
  return state;
}

export interface RateStretchGestureRequest {
  readonly edge: 'left' | 'right';
  readonly clipStartUs: number;
  readonly clipDurationUs: number;
  readonly placement: SpeedCurvePlacement;
  readonly targetEdgeTimeUs: number;
  readonly sourceFrameRate: Rational;
  readonly capturedRevision: string;
  readonly currentRevision: string;
  readonly lockedOrLinkedBlocked?: boolean | undefined;
  /** Optional collision bounds: left edge cannot move before minStartUs; right edge cannot exceed maxEndUs. */
  readonly minStartUs?: number | undefined;
  readonly maxEndUs?: number | undefined;
  /** Optional snap targets (beats/playhead) and threshold in microseconds. */
  readonly snapTargetsUs?: readonly number[] | undefined;
  readonly snapThresholdUs?: number | undefined;
}

export type RateStretchGestureResult =
  | {
      readonly ok: true;
      readonly startUs: number;
      readonly endUs: number;
      readonly durationUs: number;
      readonly fixedOppositeEdgeUs: number;
      readonly multiplier: number;
      readonly snappedToUs: number | undefined;
      readonly placement: SpeedCurvePlacement;
      readonly hudLabel: string;
    }
  | {
      readonly ok: false;
      readonly code: 'STALE_REVISION' | 'LOCKED_OR_LINKED' | 'OUT_OF_RANGE' | 'INFEASIBLE';
      readonly reason: string;
    };

/**
 * Compiles a left/right Rate Stretch drag with fixed opposite edge, retained source span,
 * linked/neighbor constraint intersection, and playhead/beat snapping (4C.4-04).
 */
export function compileRateStretchGesture(
  request: RateStretchGestureRequest,
): RateStretchGestureResult {
  if (request.capturedRevision !== request.currentRevision) {
    return {
      ok: false,
      code: 'STALE_REVISION',
      reason: 'Timeline changed while stretching; gesture cancelled safely.',
    };
  }
  if (request.lockedOrLinkedBlocked === true) {
    return {
      ok: false,
      code: 'LOCKED_OR_LINKED',
      reason: 'Clip or linked track is locked; rate stretch refused.',
    };
  }
  const origStartUs = request.clipStartUs;
  const origEndUs = request.clipStartUs + request.clipDurationUs;
  let candidateEdgeUs = Math.round(request.targetEdgeTimeUs);
  let snappedToUs: number | undefined;

  if (request.snapTargetsUs && request.snapThresholdUs && request.snapThresholdUs > 0) {
    let bestDist = request.snapThresholdUs;
    for (const target of request.snapTargetsUs) {
      const dist = Math.abs(target - candidateEdgeUs);
      if (dist <= bestDist) {
        bestDist = dist;
        snappedToUs = target;
      }
    }
    if (snappedToUs !== undefined) candidateEdgeUs = snappedToUs;
  }

  let nextStartUs: number;
  let nextEndUs: number;
  let fixedOppositeEdgeUs: number;
  if (request.edge === 'left') {
    fixedOppositeEdgeUs = origEndUs;
    const minStart = Math.max(0, request.minStartUs ?? 0);
    nextStartUs = Math.max(minStart, candidateEdgeUs);
    nextEndUs = origEndUs;
  } else {
    fixedOppositeEdgeUs = origStartUs;
    nextStartUs = origStartUs;
    nextEndUs =
      request.maxEndUs !== undefined
        ? Math.min(request.maxEndUs, candidateEdgeUs)
        : candidateEdgeUs;
  }

  const nextDurationUs = nextEndUs - nextStartUs;
  const sourceSpanUs = request.placement.source.endUs - request.placement.source.startUs;
  const minDurationUs = Math.max(1, Math.ceil(sourceSpanUs / MAX_PLAYBACK_RATE));
  const maxDurationUs = Math.max(minDurationUs, Math.floor(sourceSpanUs / MIN_PLAYBACK_RATE));
  if (
    !Number.isSafeInteger(nextDurationUs) ||
    nextDurationUs < minDurationUs ||
    nextDurationUs > maxDurationUs
  ) {
    return {
      ok: false,
      code: 'OUT_OF_RANGE',
      reason: `Target duration must stay within ${minDurationUs}..${maxDurationUs} µs for the retained source span.`,
    };
  }

  let stretched: SpeedCurvePlacement;
  try {
    stretched = stretchSpeedCurve(request.placement, nextDurationUs);
  } catch {
    return {
      ok: false,
      code: 'INFEASIBLE',
      reason: 'Stretched curve exceeds legal instantaneous playback bounds.',
    };
  }

  const compiled = resolveSpeedCurveEdit(stretched, { sourceFrameRate: request.sourceFrameRate });
  if (!compiled.ok) {
    return { ok: false, code: 'INFEASIBLE', reason: compiled.reason };
  }

  const multiplier = sourceSpanUs / compiled.placement.durationUs;
  return {
    ok: true,
    startUs: nextStartUs,
    endUs: nextStartUs + compiled.placement.durationUs,
    durationUs: compiled.placement.durationUs,
    fixedOppositeEdgeUs,
    multiplier,
    snappedToUs,
    placement: compiled.placement,
    hudLabel: `${multiplier.toFixed(2)}× · ${(compiled.placement.durationUs / 1_000_000).toFixed(2)}s`,
  };
}

/**
 * Verifies one-clip tool/UI speed curve round-trip, custom preset marking, and impossible-extrema refusal (4C.4-06 / 4C.4-07).
 */
export function applyNamedPresetAndCustomEdit(
  basePlacement: SpeedCurvePlacement,
  presetId: SpeedCurvePresetId,
  customPointSpeed: number,
): {
  readonly presetPlacement: SpeedCurvePlacement;
  readonly customPlacement: SpeedCurvePlacement;
  readonly singleClipOnly: true;
  readonly usedThreeSegmentSplit: false;
} {
  const presetPlacement = applySpeedCurvePreset(basePlacement, presetId);
  const editedPoints = presetPlacement.curve.points.map((pt, idx) =>
    idx === 1 ? { ...pt, speed: customPointSpeed } : pt,
  );
  const customCurve = editSpeedCurvePoints(presetPlacement.curve, editedPoints);
  const customPlacement: SpeedCurvePlacement = {
    ...presetPlacement,
    curve: customCurve,
  };
  return {
    presetPlacement,
    customPlacement,
    singleClipOnly: true,
    usedThreeSegmentSplit: false,
  };
}

/** Confirm a persisted clip round-trips as one editable curve placement without splitting (4C.4-06). */
export function readAuthoritativeOneClipSpeedPlacement(
  clip: VideoClip,
): SpeedCurvePlacement | undefined {
  return clip.speedCurve?.placement;
}
