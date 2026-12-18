import type { VideoClip } from '@joy-media/project-schema';

export type TrimEdgeKind = 'start' | 'end';
export type TrimCapIndicator = 'none' | 'start-limit' | 'end-limit';

export interface SynchronizedTrimResult {
  readonly edge: TrimEdgeKind;
  readonly requestedTimeUs: number;
  readonly resolvedTimeUs: number;
  readonly committedStartUs: number;
  readonly committedDurationUs: number;
  readonly ghostStartUs: number;
  readonly ghostDurationUs: number;
  readonly capIndicator: TrimCapIndicator;
  readonly isNoOp: boolean;
  readonly tooltip: string;
}

/**
 * Single authoritative trim solver shared by pointer ghost, tooltip, cap indicator,
 * keyboard inward/outward edge trim, and committed timeline state (`5A-06`).
 * Handles both forward and reverse playback directions with identical feasibility bounds.
 */
export function resolveSynchronizedTrimEdge(options: {
  readonly clip: Pick<
    VideoClip,
    'startUs' | 'durationUs' | 'sourceInUs' | 'playbackRate' | 'reversed'
  >;
  readonly sourceDurationUs?: number | undefined;
  readonly edge: TrimEdgeKind;
  readonly requestedTimeUs: number;
  readonly minDurationUs?: number | undefined;
  readonly isFiniteMedia?: boolean | undefined;
}): SynchronizedTrimResult {
  const {
    clip,
    sourceDurationUs,
    edge,
    requestedTimeUs,
    minDurationUs = 33_333,
    isFiniteMedia = true,
  } = options;
  const rate = Math.max(0.05, Math.abs(clip.playbackRate ?? 1));
  const reversed = clip.reversed === true;
  const clipEndUs = clip.startUs + clip.durationUs;
  const safeReq = Math.max(0, Math.round(requestedTimeUs));

  let minStartUs = 0;
  let maxEndUs = Number.MAX_SAFE_INTEGER;

  if (isFiniteMedia && sourceDurationUs !== undefined && sourceDurationUs > 0) {
    if (!reversed) {
      // Forward: start edge can extend left by available head (sourceInUs / rate);
      // end edge can extend right by remaining tail ((sourceDurationUs - sourceInUs) / rate).
      const maxExtendLeftUs = Math.floor(Math.max(0, clip.sourceInUs) / rate);
      minStartUs = Math.max(0, clip.startUs - maxExtendLeftUs);
      const maxSpanFromCurrentInUs = Math.floor(
        Math.max(0, sourceDurationUs - clip.sourceInUs) / rate,
      );
      maxEndUs = clip.startUs + maxSpanFromCurrentInUs;
    } else {
      // Reverse: start edge extends left into higher source time (sourceDurationUs - sourceInUs);
      // end edge extends right down toward source 0 (sourceInUs).
      const maxExtendLeftUs = Math.floor(Math.max(0, sourceDurationUs - clip.sourceInUs) / rate);
      minStartUs = Math.max(0, clip.startUs - maxExtendLeftUs);
      const maxSpanToZeroUs = Math.floor(Math.max(0, clip.sourceInUs) / rate);
      maxEndUs = clip.startUs + maxSpanToZeroUs;
    }
  }

  let resolvedTimeUs: number;
  let committedStartUs = clip.startUs;
  let committedDurationUs = clip.durationUs;
  let capIndicator: TrimCapIndicator = 'none';

  if (edge === 'start') {
    const maxStartUs = Math.max(minStartUs, clipEndUs - minDurationUs);
    if (safeReq < minStartUs) {
      resolvedTimeUs = minStartUs;
      capIndicator = 'start-limit';
    } else if (safeReq > maxStartUs) {
      resolvedTimeUs = maxStartUs;
      capIndicator = 'end-limit';
    } else {
      resolvedTimeUs = safeReq;
    }
    committedStartUs = resolvedTimeUs;
    committedDurationUs = Math.max(minDurationUs, clipEndUs - resolvedTimeUs);
  } else {
    const minEndUs = clip.startUs + minDurationUs;
    if (safeReq > maxEndUs) {
      resolvedTimeUs = maxEndUs;
      capIndicator = 'end-limit';
    } else if (safeReq < minEndUs) {
      resolvedTimeUs = minEndUs;
      capIndicator = 'start-limit';
    } else {
      resolvedTimeUs = safeReq;
    }
    committedStartUs = clip.startUs;
    committedDurationUs = Math.max(minDurationUs, resolvedTimeUs - clip.startUs);
  }

  const isNoOp = committedStartUs === clip.startUs && committedDurationUs === clip.durationUs;
  const tooltip =
    capIndicator === 'start-limit'
      ? reversed
        ? 'Source end limit reached (reverse)'
        : 'Source start limit reached'
      : capIndicator === 'end-limit'
        ? reversed
          ? 'Source start limit reached (reverse)'
          : 'Source end limit reached'
        : `${(committedDurationUs / 1_000_000).toFixed(2)}s`;

  return Object.freeze({
    edge,
    requestedTimeUs: safeReq,
    resolvedTimeUs,
    committedStartUs,
    committedDurationUs,
    ghostStartUs: committedStartUs,
    ghostDurationUs: committedDurationUs,
    capIndicator,
    isNoOp,
    tooltip,
  });
}

export interface NestedOccurrenceSampleRequest {
  readonly occurrenceId: string;
  readonly compositionId: string;
  readonly parentOffsetUs: number;
  readonly childWindowStartUs: number;
  readonly childWindowEndUs: number;
  readonly sourceKind: 'video' | 'audio' | 'still' | 'text' | 'shape' | 'nested-composition';
  readonly verifiedSourceDurationUs?: number | undefined;
  readonly hasCyclicNesting?: boolean | undefined;
  readonly hasUnsupportedLinkGroup?: boolean | undefined;
  /** Actual requested sample windows on both sides of an adjacent cut transition (`5A-09-C02`). */
  readonly leftTransitionSamplesUs?: readonly number[] | undefined;
  readonly rightTransitionSamplesUs?: readonly number[] | undefined;
  readonly leftVerifiedDurationUs?: number | undefined;
  readonly rightVerifiedDurationUs?: number | undefined;
}

export type NestedAndTransitionBoundsResult =
  | {
      readonly ok: true;
      readonly occurrenceId: string;
      readonly unbounded: boolean;
      readonly legalWindowStartUs: number;
      readonly legalWindowEndUs: number;
      readonly transitionLeftSamplesValid: boolean;
      readonly transitionRightSamplesValid: boolean;
    }
  | {
      readonly ok: false;
      readonly occurrenceId: string;
      readonly code:
        | 'CYCLIC_NESTING_REFUSED'
        | 'UNSUPPORTED_LINK_REFUSED'
        | 'OUT_OF_SOURCE_BOUNDS'
        | 'TRANSITION_HANDLE_EXCEEDED';
      readonly reason: string;
    };

/**
 * Resolves nested composition occurrences and actual transition sample requests (`5A-09`):
 * - Evaluates both transition sides from actual requested sample timestamps (NOT a blanket half-duration estimate).
 * - Keeps still/text/shape layers independent of finite-media rules.
 * - Explicitly refuses cyclic nesting or unsupported link groups.
 */
export function resolveNestedAndTransitionSampleBounds(
  req: NestedOccurrenceSampleRequest,
): NestedAndTransitionBoundsResult {
  if (req.hasCyclicNesting === true) {
    return {
      ok: false,
      occurrenceId: req.occurrenceId,
      code: 'CYCLIC_NESTING_REFUSED',
      reason: `Cyclic nested composition "${req.compositionId}" cannot be trimmed.`,
    };
  }
  if (req.hasUnsupportedLinkGroup === true) {
    return {
      ok: false,
      occurrenceId: req.occurrenceId,
      code: 'UNSUPPORTED_LINK_REFUSED',
      reason: `Unsupported linked-member ownership on occurrence "${req.occurrenceId}".`,
    };
  }

  // Still / authored layers remain independent of finite-media rules (5A-09-C03)
  if (req.sourceKind === 'still' || req.sourceKind === 'text' || req.sourceKind === 'shape') {
    return Object.freeze({
      ok: true,
      occurrenceId: req.occurrenceId,
      unbounded: true,
      legalWindowStartUs: req.parentOffsetUs + Math.max(0, req.childWindowStartUs),
      legalWindowEndUs: req.parentOffsetUs + Math.max(req.childWindowStartUs, req.childWindowEndUs),
      transitionLeftSamplesValid: true,
      transitionRightSamplesValid: true,
    });
  }

  // Finite media / nested composition source bounds (5A-09-C01)
  if (
    req.verifiedSourceDurationUs !== undefined &&
    (req.childWindowStartUs < 0 || req.childWindowEndUs > req.verifiedSourceDurationUs)
  ) {
    return {
      ok: false,
      occurrenceId: req.occurrenceId,
      code: 'OUT_OF_SOURCE_BOUNDS',
      reason: `Occurrence "${req.occurrenceId}" requests [${req.childWindowStartUs}, ${req.childWindowEndUs}] outside verified source [0, ${req.verifiedSourceDurationUs}].`,
    };
  }

  // Evaluate both transition sides from actual requested sample timestamps (5A-09-C02)
  const leftSamples = req.leftTransitionSamplesUs ?? [];
  const rightSamples = req.rightTransitionSamplesUs ?? [];
  if (req.leftVerifiedDurationUs !== undefined) {
    for (const sampleUs of leftSamples) {
      if (sampleUs < 0 || sampleUs > req.leftVerifiedDurationUs) {
        return {
          ok: false,
          occurrenceId: req.occurrenceId,
          code: 'TRANSITION_HANDLE_EXCEEDED',
          reason: `Left transition sample ${sampleUs}us exceeds verified source [0, ${req.leftVerifiedDurationUs}us].`,
        };
      }
    }
  }
  if (req.rightVerifiedDurationUs !== undefined) {
    for (const sampleUs of rightSamples) {
      if (sampleUs < 0 || sampleUs > req.rightVerifiedDurationUs) {
        return {
          ok: false,
          occurrenceId: req.occurrenceId,
          code: 'TRANSITION_HANDLE_EXCEEDED',
          reason: `Right transition sample ${sampleUs}us exceeds verified source [0, ${req.rightVerifiedDurationUs}us].`,
        };
      }
    }
  }

  return Object.freeze({
    ok: true,
    occurrenceId: req.occurrenceId,
    unbounded: false,
    legalWindowStartUs: req.parentOffsetUs + req.childWindowStartUs,
    legalWindowEndUs: req.parentOffsetUs + req.childWindowEndUs,
    transitionLeftSamplesValid: true,
    transitionRightSamplesValid: true,
  });
}

export type SavedEditRouteName = 'pointer' | 'keyboard' | 'command' | 'agent' | 'cli';

export interface SavedEditRouteAttempt {
  readonly route: SavedEditRouteName;
  readonly expectedRevision: string;
  readonly currentRevision: string;
  readonly trackLocked: boolean;
  readonly clip: Pick<
    VideoClip,
    'startUs' | 'durationUs' | 'sourceInUs' | 'playbackRate' | 'reversed'
  >;
  readonly sourceDurationUs: number;
  readonly edge: TrimEdgeKind;
  readonly requestedTimeUs: number;
  /** Direct explicit routes (command/agent/cli) reject out-of-range requests instead of clamping silently. */
  readonly strictOutOfRangeRefusal?: boolean | undefined;
}

export type SavedEditRouteOutcome =
  | {
      readonly ok: true;
      readonly route: SavedEditRouteName;
      readonly nextRevision: string;
      readonly startUs: number;
      readonly durationUs: number;
      readonly historyIncrement: 0 | 1;
    }
  | {
      readonly ok: false;
      readonly route: SavedEditRouteName;
      readonly code: 'STALE_REVISION' | 'TRACK_LOCKED' | 'OUT_OF_RANGE';
      readonly revisionUnchanged: true;
      readonly historyIncrement: 0;
    };

/**
 * Authoritative saved-edit parity gate across pointer, keyboard, direct command,
 * agent, and CLI routes (`5A-10`).
 */
export function evaluateSavedEditRoute(attempt: SavedEditRouteAttempt): SavedEditRouteOutcome {
  if (attempt.expectedRevision !== attempt.currentRevision) {
    return {
      ok: false,
      route: attempt.route,
      code: 'STALE_REVISION',
      revisionUnchanged: true,
      historyIncrement: 0,
    };
  }
  if (attempt.trackLocked) {
    return {
      ok: false,
      route: attempt.route,
      code: 'TRACK_LOCKED',
      revisionUnchanged: true,
      historyIncrement: 0,
    };
  }

  const solved = resolveSynchronizedTrimEdge({
    clip: attempt.clip,
    sourceDurationUs: attempt.sourceDurationUs,
    edge: attempt.edge,
    requestedTimeUs: attempt.requestedTimeUs,
  });

  if (attempt.strictOutOfRangeRefusal === true && solved.capIndicator !== 'none') {
    return {
      ok: false,
      route: attempt.route,
      code: 'OUT_OF_RANGE',
      revisionUnchanged: true,
      historyIncrement: 0,
    };
  }

  return Object.freeze({
    ok: true,
    route: attempt.route,
    nextRevision: solved.isNoOp ? attempt.currentRevision : `${attempt.currentRevision}+1`,
    startUs: solved.committedStartUs,
    durationUs: solved.committedDurationUs,
    historyIncrement: solved.isNoOp ? 0 : 1,
  });
}
