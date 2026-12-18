export interface SegmentTimelineRange {
  readonly timelineStartUs: number;
  readonly timelineEndUs: number;
  readonly sourceStartUs: number;
  readonly speedRatio?: number;
}

export interface CaptionOccurrenceRef {
  readonly occurrencePath: readonly string[];
  readonly clipId: string;
  readonly sourceCueId: string;
  readonly cueSourceStartUs: number;
  readonly cueSourceEndUs: number;
  readonly segmentTimelineRange: SegmentTimelineRange;
  readonly text: string;
  readonly language: string;
}

export interface CaptionStyleHandoffState {
  readonly occurrencePath: readonly string[];
  readonly clipId: string;
  readonly sourceCueId: string;
  readonly language: string;
  readonly draftText: string;
  readonly selectedIds: readonly string[];
  readonly timeCursorUs: number;
  readonly destination: 'inspector.caption-style';
}

/**
 * Resolves the exact root timeline seek position for a caption cue inside a repeated or
 * nested occurrence using its authoritative `segmentTimelineRange` (`4D-06`).
 */
export function resolveCaptionOccurrenceSeekUs(occurrence: CaptionOccurrenceRef): number {
  const { segmentTimelineRange, cueSourceStartUs } = occurrence;
  const speed =
    segmentTimelineRange.speedRatio !== undefined &&
    Number.isFinite(segmentTimelineRange.speedRatio) &&
    segmentTimelineRange.speedRatio > 0
      ? segmentTimelineRange.speedRatio
      : 1;
  const sourceDeltaUs = Math.max(0, cueSourceStartUs - segmentTimelineRange.sourceStartUs);
  const mapped = segmentTimelineRange.timelineStartUs + Math.round(sourceDeltaUs / speed);
  return Math.min(
    segmentTimelineRange.timelineEndUs,
    Math.max(segmentTimelineRange.timelineStartUs, mapped),
  );
}

function sameOccurrencePath(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((segment, index) => segment === b[index]);
}

/**
 * Resolves a caption cue strictly by `(occurrencePath, clipId, sourceCueId)` (`4D-06`).
 * Refuses to substitute an identical-text cue from another repeated or nested occurrence.
 */
export function resolveCaptionCueByOccurrence(
  cues: readonly CaptionOccurrenceRef[],
  query: {
    readonly occurrencePath: readonly string[];
    readonly clipId: string;
    readonly sourceCueId: string;
  },
): CaptionOccurrenceRef | undefined {
  return cues.find(
    (cue) =>
      cue.clipId === query.clipId &&
      cue.sourceCueId === query.sourceCueId &&
      sameOccurrencePath(cue.occurrencePath, query.occurrencePath),
  );
}

/**
 * Builds the Style-in-Inspector handoff packet from the CC receiver while retaining
 * exact occurrence identity, language, unsaved draft text, selection, and time cursor (`4D-06`).
 */
export function buildCaptionStyleHandoff(params: {
  readonly occurrence: CaptionOccurrenceRef;
  readonly draftText: string;
  readonly selectedIds: readonly string[];
  readonly timeCursorUs?: number;
}): CaptionStyleHandoffState {
  const timeCursorUs = params.timeCursorUs ?? resolveCaptionOccurrenceSeekUs(params.occurrence);
  return Object.freeze({
    occurrencePath: Object.freeze([...params.occurrence.occurrencePath]),
    clipId: params.occurrence.clipId,
    sourceCueId: params.occurrence.sourceCueId,
    language: params.occurrence.language,
    draftText: params.draftText,
    selectedIds: Object.freeze([...params.selectedIds]),
    timeCursorUs,
    destination: 'inspector.caption-style',
  });
}
