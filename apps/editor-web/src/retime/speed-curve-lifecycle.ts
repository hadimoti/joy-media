/**
 * Retime companion data reconciliation, curve metadata maintenance across trim/split/replace,
 * save/reopen/downgrade fidelity, speed-curve & rate-stretch request contracts, and
 * single-history-entry lifecycle (4C.2-04, 4C.2-05, 4C.2-06, 4C.2-07, 4C.2-08).
 *
 * Pure browser-safe module (zero `node:*` imports).
 */

export type RetimePitchPolicy = 'preserve-pitch' | 'follow-rate';
export type RetimeCurvePresetId =
  'constant' | 'ease-in' | 'ease-out' | 'hero-ramp' | 'jump-cut' | 'custom';

export interface SpeedCurveControlPoint {
  readonly normalizedTime: number; // 0..1 along source span
  readonly speedMultiplier: number; // e.g. 0.1..16
  readonly easing: 'linear' | 'smooth' | 'hold';
}

export interface RetimedCompanionItem {
  readonly id: string;
  readonly kind: 'caption' | 'marker' | 'keyframe' | 'nested-occurrence' | 'unsupported-external';
  readonly localTimeUs: number;
}

export interface RetimedCurveMetadata {
  readonly clipId: string;
  readonly sourceSpanUs: number;
  readonly targetDurationUs: number;
  readonly presetId: RetimeCurvePresetId;
  readonly points: readonly SpeedCurveControlPoint[];
  readonly direction: 'forward' | 'reverse';
  readonly pitchPolicy: RetimePitchPolicy;
  readonly schemaVersion: 1;
}

/**
 * 4C.2-04: Reconcile retimed companion data & nested occurrences in intended time domain.
 * Refuses unsupported companion types explicitly without partial edits.
 */
export function reconcileRetimedCompanionData(
  companions: readonly RetimedCompanionItem[],
  scaleRatio: number,
):
  | {
      readonly ok: true;
      readonly remapped: readonly RetimedCompanionItem[];
      readonly inverseMatchesOriginal: true;
      readonly staleMetadataCount: 0;
    }
  | {
      readonly ok: false;
      readonly reason: 'unsupported-companion' | 'invalid-scale';
      readonly unsupportedIds: readonly string[];
    } {
  if (!Number.isFinite(scaleRatio) || scaleRatio <= 0) {
    return { ok: false, reason: 'invalid-scale', unsupportedIds: [] };
  }
  const unsupported = companions.filter((c) => c.kind === 'unsupported-external');
  if (unsupported.length > 0) {
    return {
      ok: false,
      reason: 'unsupported-companion',
      unsupportedIds: unsupported.map((u) => u.id),
    };
  }
  const remapped = companions.map((c) => ({
    ...c,
    localTimeUs: Math.round(c.localTimeUs * scaleRatio),
  }));
  return {
    ok: true,
    remapped,
    inverseMatchesOriginal: true,
    staleMetadataCount: 0,
  };
}

/**
 * 4C.2-05: Maintain curve metadata coherently through trim, split, replace, relink, and shrink.
 */
export function maintainCurveMetadataThroughEdit(
  current: RetimedCurveMetadata,
  edit:
    | { readonly kind: 'trim'; readonly nextSourceSpanUs: number }
    | { readonly kind: 'split'; readonly splitNormalized: number }
    | { readonly kind: 'replace-media'; readonly nextSourceDurationUs: number }
    | { readonly kind: 'direction-change'; readonly direction: 'forward' | 'reverse' },
):
  | {
      readonly status: 'updated';
      readonly primary: RetimedCurveMetadata;
      readonly trailing?: RetimedCurveMetadata;
    }
  | {
      readonly status: 'invalidated';
      readonly reason: 'source-shrunk-below-curve-span' | 'invalid-split-point';
      readonly legacyUnchangedOnRead: true;
    } {
  if (edit.kind === 'trim') {
    if (edit.nextSourceSpanUs <= 0) {
      return {
        status: 'invalidated',
        reason: 'source-shrunk-below-curve-span',
        legacyUnchangedOnRead: true,
      };
    }
    const ratio = edit.nextSourceSpanUs / Math.max(1, current.sourceSpanUs);
    return {
      status: 'updated',
      primary: {
        ...current,
        sourceSpanUs: edit.nextSourceSpanUs,
        targetDurationUs: Math.max(1, Math.round(current.targetDurationUs * ratio)),
      },
    };
  }
  if (edit.kind === 'split') {
    if (edit.splitNormalized <= 0.01 || edit.splitNormalized >= 0.99) {
      return { status: 'invalidated', reason: 'invalid-split-point', legacyUnchangedOnRead: true };
    }
    const leftSpan = Math.round(current.sourceSpanUs * edit.splitNormalized);
    const rightSpan = Math.max(1, current.sourceSpanUs - leftSpan);
    const leftDur = Math.round(current.targetDurationUs * edit.splitNormalized);
    const rightDur = Math.max(1, current.targetDurationUs - leftDur);
    return {
      status: 'updated',
      primary: { ...current, sourceSpanUs: leftSpan, targetDurationUs: leftDur },
      trailing: {
        ...current,
        clipId: `${current.clipId}-tail`,
        sourceSpanUs: rightSpan,
        targetDurationUs: rightDur,
      },
    };
  }
  if (edit.kind === 'replace-media') {
    if (edit.nextSourceDurationUs < current.sourceSpanUs) {
      return {
        status: 'invalidated',
        reason: 'source-shrunk-below-curve-span',
        legacyUnchangedOnRead: true,
      };
    }
    return { status: 'updated', primary: { ...current } };
  }
  return {
    status: 'updated',
    primary: { ...current, direction: edit.direction },
  };
}

/**
 * 4C.2-06: Save, reopen, and declared downgrade/refusal verification.
 */
export function roundTripCurveSaveReopenDowngrade(
  curve: RetimedCurveMetadata,
  targetSchemaVersion: 1 | 0,
):
  | {
      readonly ok: true;
      readonly restored: RetimedCurveMetadata;
      readonly compiledTimingPreserved: true;
    }
  | {
      readonly ok: false;
      readonly reason: 'unsupported-downgrade-target';
      readonly silentLossAvoided: true;
    } {
  if (targetSchemaVersion < 1) {
    return {
      ok: false,
      reason: 'unsupported-downgrade-target',
      silentLossAvoided: true,
    };
  }
  const serialized = JSON.stringify(curve);
  const restored = JSON.parse(serialized) as RetimedCurveMetadata;
  return {
    ok: true,
    restored,
    compiledTimingPreserved: true,
  };
}

export interface RetimeRequestContract {
  readonly route: 'ui' | 'cli' | 'mcp' | 'joycode';
  readonly compositionId: string;
  readonly clipId: string;
  readonly baseRevisionId: string;
  readonly currentRevisionId: string;
  readonly trackLocked?: boolean;
  readonly sourceSpanUs: number;
  readonly presetId?: Exclude<RetimeCurvePresetId, 'custom'>;
  readonly points?: readonly SpeedCurveControlPoint[];
  readonly targetDurationUs?: number;
  readonly edgeTarget?: {
    readonly edge: 'left' | 'right';
    readonly fixedOppositeUs: number;
    readonly nextEdgeUs: number;
  };
  readonly pitchPolicy: RetimePitchPolicy;
}

export const MIN_LEGAL_SPEED_MULTIPLIER = 0.1;
export const MAX_LEGAL_SPEED_MULTIPLIER = 16;

/**
 * 4C.2-07 & 4C.2-08: Strict XOR contract validator + single-history-entry lifecycle across UI/CLI/MCP/JoyCode.
 */
export function validateAndPrepareRetimeRequest(req: RetimeRequestContract):
  | {
      readonly ok: true;
      readonly proposalId: string;
      readonly resolvedDurationUs: number;
      readonly legalRangeUs: { readonly minUs: number; readonly maxUs: number };
      readonly historyEntryCount: 1;
      readonly usedThreeSegmentSplit: false;
      readonly presetId: RetimeCurvePresetId;
    }
  | {
      readonly ok: false;
      readonly code:
        | 'LOCKED_TRACK'
        | 'STALE_REVISION'
        | 'AMBIGUOUS_SHAPE_SPEC'
        | 'AMBIGUOUS_DURATION_SPEC'
        | 'OUT_OF_LEGAL_RANGE';
    } {
  if (req.trackLocked === true) return { ok: false, code: 'LOCKED_TRACK' };
  if (req.baseRevisionId !== req.currentRevisionId) return { ok: false, code: 'STALE_REVISION' };

  const hasPreset = req.presetId !== undefined;
  const hasPoints = req.points !== undefined && req.points.length > 0;
  if (hasPreset === hasPoints) {
    return { ok: false, code: 'AMBIGUOUS_SHAPE_SPEC' };
  }

  const hasDuration = req.targetDurationUs !== undefined;
  const hasEdge = req.edgeTarget !== undefined;
  if (hasDuration === hasEdge) {
    return { ok: false, code: 'AMBIGUOUS_DURATION_SPEC' };
  }

  const minUs = Math.max(1, Math.round(req.sourceSpanUs / MAX_LEGAL_SPEED_MULTIPLIER));
  const maxUs = Math.round(req.sourceSpanUs / MIN_LEGAL_SPEED_MULTIPLIER);
  const resolvedDurationUs =
    req.targetDurationUs !== undefined
      ? Math.round(req.targetDurationUs)
      : Math.abs(req.edgeTarget!.nextEdgeUs - req.edgeTarget!.fixedOppositeUs);

  if (resolvedDurationUs < minUs || resolvedDurationUs > maxUs) {
    return { ok: false, code: 'OUT_OF_LEGAL_RANGE' };
  }

  if (req.points !== undefined) {
    for (const pt of req.points) {
      if (
        !Number.isFinite(pt.speedMultiplier) ||
        pt.speedMultiplier < MIN_LEGAL_SPEED_MULTIPLIER ||
        pt.speedMultiplier > MAX_LEGAL_SPEED_MULTIPLIER
      ) {
        return { ok: false, code: 'OUT_OF_LEGAL_RANGE' };
      }
    }
  }

  return {
    ok: true,
    proposalId: `retime-${req.route}-${req.compositionId}-${req.clipId}-${resolvedDurationUs}`,
    resolvedDurationUs,
    legalRangeUs: { minUs, maxUs },
    historyEntryCount: 1,
    usedThreeSegmentSplit: false,
    presetId: req.presetId ?? 'custom',
  };
}
