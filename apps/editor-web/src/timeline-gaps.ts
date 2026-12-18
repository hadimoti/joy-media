export interface TimelineGap {
  readonly startUs: number;
  readonly endUs: number;
  readonly durationUs: number;
}

export interface TimelineClipSpan {
  readonly startUs: number;
  readonly durationUs: number;
}

export interface TimelineGapSelection extends TimelineGap {
  readonly trackId: string;
}

export interface RippleDeleteGapMove {
  readonly clipId: string;
  readonly fromStartUs: number;
  readonly toStartUs: number;
}

export interface RippleDeleteGapPlan {
  readonly trackId: string;
  readonly gap: TimelineGap;
  readonly deltaUs: number;
  readonly moves: readonly RippleDeleteGapMove[];
}

export function gapSelectionKey(
  trackId: string,
  gap: Pick<TimelineGap, 'startUs' | 'endUs'>,
): string {
  return `${trackId}:${gap.startUs}-${gap.endUs}`;
}

/**
 * Computes the single validated Ripple Delete Gap move plan for clips at or after `gap.endUs`
 * on an unlocked track. Returns `undefined` when locked or when no trailing clip can shift.
 */
export function buildRippleDeleteGapPlan(
  trackId: string,
  clips: readonly { readonly id: string; readonly startUs: number; readonly durationUs: number }[],
  gap: TimelineGap,
  options: { readonly locked?: boolean } = {},
): RippleDeleteGapPlan | undefined {
  if (
    options.locked === true ||
    !Number.isSafeInteger(gap.startUs) ||
    !Number.isSafeInteger(gap.endUs) ||
    !Number.isSafeInteger(gap.durationUs) ||
    gap.durationUs <= 0 ||
    gap.endUs !== gap.startUs + gap.durationUs
  ) {
    return undefined;
  }
  const trailing = clips
    .filter((clip) => Number.isSafeInteger(clip.startUs) && clip.startUs >= gap.endUs)
    .sort((a, b) => a.startUs - b.startUs);
  if (trailing.length === 0) return undefined;
  const moves: RippleDeleteGapMove[] = trailing.map((clip) => ({
    clipId: clip.id,
    fromStartUs: clip.startUs,
    toStartUs: Math.max(0, clip.startUs - gap.durationUs),
  }));
  return {
    trackId,
    gap,
    deltaUs: -gap.durationUs,
    moves,
  };
}

/** Return meaningful interior gaps between clips on one track. */
export function timelineGapsForClips(
  clips: readonly TimelineClipSpan[],
  minimumGapUs = 100_000,
): TimelineGap[] {
  const ordered = clips
    .filter(
      (clip) =>
        Number.isFinite(clip.startUs) && Number.isFinite(clip.durationUs) && clip.durationUs > 0,
    )
    .map((clip) => ({ startUs: Math.max(0, clip.startUs), endUs: clip.startUs + clip.durationUs }))
    .sort((a, b) => a.startUs - b.startUs || a.endUs - b.endUs);

  const gaps: TimelineGap[] = [];
  if (ordered.length < 2) return gaps;

  let previousEndUs = ordered[0]!.endUs;
  for (const clip of ordered.slice(1)) {
    const startUs = Math.max(0, clip.startUs);
    if (startUs - previousEndUs >= minimumGapUs) {
      gaps.push({
        startUs: previousEndUs,
        endUs: startUs,
        durationUs: startUs - previousEndUs,
      });
    }
    previousEndUs = Math.max(previousEndUs, clip.endUs);
  }
  return gaps;
}
