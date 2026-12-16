import type { Clip, Rational, SpikeProject, TimeUs } from '@joy-media/project-schema';
import { frameIndexAtUs, frameStartUs, rational } from '@joy-media/project-schema';
import type { CommandTransaction, SpikeCommand, TransactionResult } from '@joy-media/commands';
import { applyTransaction } from '@joy-media/commands';

export {
  MAX_BOUNDED_LANE_WIDTH_PX,
  boundedTimeToViewportX,
  boundedViewportXToTime,
  createBoundedTimelineViewport,
  rateAwareMaxPixelsPerSecond,
  rebaseViewportPreservingAnchor,
  switchTimelineTimeView,
} from './bounded-viewport.js';
export type { BoundedTimelineViewport, TimelineViewSyncState } from './bounded-viewport.js';
export { exportOtioCuts, importOtioCuts } from './otio-cuts.js';
export type { OtioCutIssue, OtioCutResult } from './otio-cuts.js';
export {
  buildFidelityReport,
  dbToLinearGain,
  inferTextDirection,
  linearGainToDb,
  normalizeBundledMediaPath,
  resolveEffectiveGain,
} from './interchange-types.js';
export type {
  InterchangeFidelityCounts,
  InterchangeFidelityReport,
  InterchangeFormatId,
  InterchangeIssue,
  InterchangeIssueSeverity,
  InterchangeMarker,
  InterchangeMediaAsset,
  InterchangeRational,
  InterchangeTimelineClip,
  InterchangeTimelineDocument,
  InterchangeTimelineTrack,
  InterchangeTitleStyle,
  InterchangeTransform,
  InterchangeUnsupportedEffect,
} from './interchange-types.js';
export { exportOtioTimeline, importOtioTimeline } from './otio-interchange.js';
export type { OtioTimelineExportResult, OtioTimelineImportResult } from './otio-interchange.js';
export {
  exportCapcutDraft,
  exportJianyingDraft,
  importCapcutDraft,
  importJianyingDraft,
} from './capcut.js';
export type {
  CapcutDraftBundle,
  CapcutExportResult,
  CapcutImportResult,
  CapcutVariant,
} from './capcut.js';
export {
  interchangeTimelineToJoyProject,
  joyProjectToInterchangeTimeline,
} from './joy-interchange.js';
export type {
  JoyInterchangeProjectResult,
  JoyInterchangeToProjectOptions,
  JoyProjectBundleInput,
} from './joy-interchange.js';
export {
  applyRippleTrim,
  applyRollEdit,
  applySlideEdit,
  applySlipEdit,
  applyMulticamAngleSwitch,
  applyRationalClipRate,
  applyRationalFreezeFrame,
  multicamAngleAt,
  validateMulticamGroup,
} from './rational-edits.js';
export type {
  MulticamGroup,
  RationalEditTarget,
  RationalFreezeIds,
  RationalTrimEdge,
} from './rational-edits.js';

export const MIN_PIXELS_PER_SECOND = 5;
export const MAX_PIXELS_PER_SECOND = 200;

/** About one timecode per frame. Leave room below Chromium's layout width limit. */
export function frameZoomLimit(rate: Rational, durationUs: number): number {
  const scale = Math.ceil((112 * rate.num) / rate.den);
  return Math.max(
    MAX_PIXELS_PER_SECOND,
    Math.min(scale, Math.floor((16_000_000 * 1_000_000) / Math.max(1, durationUs))),
  );
}

/** Non-drop timecode. Fractional rates count actual frames, including across minutes. */
export function formatFrameLabel(timeUs: number, rate: Rational): string {
  const index = frameIndexAtUs(Math.max(0, Math.floor(timeUs)), rate);
  const base = Math.max(1, Math.round(rate.num / rate.den));
  const seconds = Math.floor(index / base);
  return (
    formatRulerLabel(seconds * 1_000_000) +
    ':' +
    String(index % base).padStart(Math.max(2, String(base - 1).length), '0')
  );
}
export const DEFAULT_FREEZE_HOLD_US = 1_000_000;

export interface TimelineViewport {
  readonly originUs: TimeUs;
  readonly pixelsPerSecond: number;
}
export function timeToPixel(timeUs: TimeUs, viewport: TimelineViewport): number {
  return ((timeUs - viewport.originUs) / 1_000_000) * viewport.pixelsPerSecond;
}
export function pixelToTime(pixel: number, viewport: TimelineViewport): TimeUs {
  return Math.max(
    0,
    Math.round(viewport.originUs + (pixel / viewport.pixelsPerSecond) * 1_000_000),
  );
}

/** CapCut-style fit: map full composition duration into the visible lane width. */
export function fitPixelsPerSecond(durationUs: number, widthPx: number, paddingPx = 24): number {
  const usable = Math.max(1, widthPx - paddingPx);
  const seconds = Math.max(1 / 1_000_000, durationUs / 1_000_000);
  const fitted = usable / seconds;
  // Fit is allowed below the manual zoom-slider minimum. Otherwise a long
  // video (for example 2h) can never fit in the viewport despite Fit being on.
  return Math.min(MAX_PIXELS_PER_SECOND, Math.max(1e-9, fitted));
}

export function clampPixelsPerSecond(value: number): number {
  if (!Number.isFinite(value)) return MIN_PIXELS_PER_SECOND;
  return Math.min(MAX_PIXELS_PER_SECOND, Math.max(MIN_PIXELS_PER_SECOND, value));
}

/** Nice major step candidates in microseconds (expanding with zoom-out). */
const RULER_MAJOR_US = [
  100_000, // 0.1s
  200_000,
  500_000,
  1_000_000, // 1s
  2_000_000,
  5_000_000,
  10_000_000,
  15_000_000,
  30_000_000,
  60_000_000, // 1m
  120_000_000,
  300_000_000, // 5m
  600_000_000,
  1_800_000_000, // 30m
  3_600_000_000, // 1h
  7_200_000_000, // 2h
  21_600_000_000, // 6h
  43_200_000_000, // 12h
  86_400_000_000, // 24h
] as const;

export interface RulerTick {
  readonly timeUs: TimeUs;
  readonly xPx: number;
  readonly major: boolean;
}

export interface BuildRulerTicksInput {
  readonly durationUs: TimeUs;
  readonly pixelsPerSecond: number;
  readonly originUs?: TimeUs;
  /** Minimum pixel gap between major ticks (default 80). */
  readonly minMajorPx?: number;
  readonly frameRate?: Rational;
  /** Pixel window relative to the lane origin, including horizontal scroll. */
  readonly visiblePx?: { readonly left: number; readonly width: number };
}

function pickMajorUs(pixelsPerSecond: number, minMajorPx: number): number {
  const pps = Math.max(1e-9, pixelsPerSecond);
  for (const majorUs of RULER_MAJOR_US) {
    const px = (majorUs / 1_000_000) * pps;
    if (px >= minMajorPx) return majorUs;
  }
  return RULER_MAJOR_US[RULER_MAJOR_US.length - 1]!;
}

function minorDivisor(majorUs: number): number {
  // Prefer /5; use /4 when major is a multiple of 2s but not 5/10/15…
  if (majorUs % 5_000_000 === 0) return 5;
  if (majorUs === 2_000_000 || majorUs === 200_000) return 4;
  return 5;
}

/** Build major/minor ruler ticks for the visible timeline span. */
export function buildRulerTicks(input: BuildRulerTicksInput): readonly RulerTick[] {
  const durationUs = Math.max(0, input.durationUs);
  const originUs = input.originUs ?? 0;
  const minMajorPx = input.minMajorPx ?? 80;
  const pps = Math.max(1e-9, input.pixelsPerSecond);
  const rate = input.frameRate;
  const left = Math.max(0, (input.visiblePx?.left ?? 0) - 160);
  const right =
    input.visiblePx === undefined ? Infinity : input.visiblePx.left + input.visiblePx.width + 160;
  const from = originUs + Math.floor((left / pps) * 1_000_000);
  const until = originUs + Math.min(durationUs, Math.ceil((right / pps) * 1_000_000));
  const viewport: TimelineViewport = { originUs, pixelsPerSecond: pps };
  if (rate && pps >= minMajorPx * 2) {
    const framePx = (pps * rate.den) / rate.num;
    const stride = Math.max(1, Math.ceil(5 / framePx));
    const labelEvery = stride * Math.max(1, Math.ceil(minMajorPx / (stride * framePx)));
    const first = Math.ceil(frameIndexAtUs(from, rate) / stride) * stride;
    const last = frameIndexAtUs(until, rate);
    const ticks: RulerTick[] = [];
    for (let frame = first; frame <= last; frame += stride) {
      const t = frameStartUs(frame, rate);
      if (t >= originUs)
        ticks.push({ timeUs: t, xPx: timeToPixel(t, viewport), major: frame % labelEvery === 0 });
    }
    return ticks;
  }
  const majorUs = pickMajorUs(pps, minMajorPx);
  const minorUs = Math.max(1, Math.round(majorUs / minorDivisor(majorUs)));

  const endUs = until;
  const firstIndex = Math.ceil(from / minorUs);
  const lastIndex = Math.floor(endUs / minorUs);
  const ticks: RulerTick[] = [];

  for (let i = firstIndex; i <= lastIndex; i++) {
    const t = i * minorUs;
    if (t < originUs || t > endUs) continue;
    ticks.push({
      timeUs: t as TimeUs,
      xPx: timeToPixel(t as TimeUs, viewport),
      major: t % majorUs === 0,
    });
  }

  // Ensure origin is present when missing (e.g. not on the minor grid).
  if (left === 0 && (ticks.length === 0 || ticks[0]!.timeUs !== originUs)) {
    ticks.unshift({
      timeUs: originUs as TimeUs,
      xPx: timeToPixel(originUs as TimeUs, viewport),
      major: originUs % majorUs === 0,
    });
  }

  return ticks;
}

/** Compact ruler label: `M:SS` or `H:MM:SS` when ≥ 1 hour. */
export function formatRulerLabel(timeUs: TimeUs): string {
  const totalSec = Math.max(0, Math.floor(timeUs / 1_000_000));
  const h = Math.floor(totalSec / 3600);
  const m = Math.floor((totalSec % 3600) / 60);
  const s = totalSec % 60;
  if (h > 0) {
    return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  }
  return `${m}:${String(s).padStart(2, '0')}`;
}

export interface TimedClip {
  readonly id: string;
  readonly startUs: TimeUs;
  readonly durationUs: TimeUs;
}

/** Earliest start ≥ clip end that fits `clip.durationUs` without overlapping siblings. */
export function placeDuplicateAfter(clip: TimedClip, trackClips: readonly TimedClip[]): TimeUs {
  let candidate = clip.startUs + clip.durationUs;
  const others = [...trackClips]
    .filter((item) => item.id !== clip.id)
    .sort((a, b) => a.startUs - b.startUs);
  for (const other of others) {
    const otherEnd = other.startUs + other.durationUs;
    if (candidate + clip.durationUs <= other.startUs) break;
    if (candidate < otherEnd) candidate = otherEnd;
  }
  return candidate;
}

/** Returns the closest magnetic candidate inside the screen-space threshold. */
export function snapTime(
  proposedUs: TimeUs,
  candidates: readonly TimeUs[],
  viewport: TimelineViewport,
  thresholdPx = 8,
): TimeUs {
  if (candidates.length === 0) return proposedUs;
  const thresholdUs = (thresholdPx / viewport.pixelsPerSecond) * 1_000_000;
  let nearest: TimeUs;
  if (candidates.length >= 32) {
    const sorted = [...candidates].sort((a, b) => a - b);
    let lo = 0;
    let hi = sorted.length - 1;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (sorted[mid]! < proposedUs) lo = mid + 1;
      else hi = mid;
    }
    const a = lo > 0 ? sorted[lo - 1]! : sorted[lo]!;
    const b = sorted[lo]!;
    const c = lo + 1 < sorted.length ? sorted[lo + 1]! : b;
    let best = b;
    if (Math.abs(a - proposedUs) < Math.abs(best - proposedUs)) best = a;
    if (Math.abs(c - proposedUs) < Math.abs(best - proposedUs)) best = c;
    nearest = best;
  } else {
    let best: TimeUs | undefined;
    for (const candidate of candidates) {
      if (best === undefined || Math.abs(candidate - proposedUs) < Math.abs(best - proposedUs)) {
        best = candidate;
      }
    }
    nearest = best!;
  }
  return Math.abs(nearest - proposedUs) <= thresholdUs ? nearest : proposedUs;
}

export interface DragPreview {
  readonly clipId: string;
  readonly originalStartUs: TimeUs;
  readonly proposedStartUs: TimeUs;
  readonly snappedStartUs: TimeUs;
}
/** Pointer movement stays ephemeral; only the final semantic command is durable. */
export function previewMove(
  clipId: string,
  originalStartUs: TimeUs,
  proposedStartUs: TimeUs,
  candidates: readonly TimeUs[],
  viewport: TimelineViewport,
): DragPreview {
  return {
    clipId,
    originalStartUs,
    proposedStartUs,
    snappedStartUs: snapTime(proposedStartUs, candidates, viewport),
  };
}
export function commitMove(
  compositionId: string,
  trackId: string,
  preview: DragPreview,
): SpikeCommand {
  return {
    type: 'timeline.moveClip',
    payload: { compositionId, trackId, clipId: preview.clipId, newStartUs: preview.snappedStartUs },
  };
}
export function visibleRange(
  viewport: TimelineViewport,
  widthPx: number,
): { readonly startUs: TimeUs; readonly endUs: TimeUs } {
  return { startUs: viewport.originUs, endUs: pixelToTime(widthPx, viewport) };
}

export interface TimelineSelection {
  readonly clipIds: readonly string[];
}

/**
 * The selection operation requested by a concrete editor gesture.
 *
 * Keeping this separate from the UI is important: a normal click replaces a
 * selection, whereas the platform modifier is the only gesture that toggles a
 * second clip into it.  The old timeline only exposed `toggleSelection`, which
 * made a normal click accumulate clips by accident.
 */
export type TimelineSelectionOperation = 'replace' | 'toggle' | 'clear';

/** Apply one atomic, de-duplicated selection gesture. */
export function applyTimelineSelection(
  selection: TimelineSelection,
  operation: TimelineSelectionOperation,
  clipIds: readonly string[] = [],
): TimelineSelection {
  const nextIds = [...new Set(clipIds)];
  if (operation === 'clear') return { clipIds: [] };
  if (operation === 'replace') return { clipIds: nextIds };

  const selected = new Set(selection.clipIds);
  for (const clipId of nextIds) {
    if (selected.has(clipId)) selected.delete(clipId);
    else selected.add(clipId);
  }
  return { clipIds: [...selected] };
}

export function toggleSelection(selection: TimelineSelection, clipId: string): TimelineSelection {
  return applyTimelineSelection(selection, 'toggle', [clipId]);
}
export function trimCommand(
  compositionId: string,
  trackId: string,
  clipId: string,
  edge: 'start' | 'end',
  timeUs: TimeUs,
): SpikeCommand {
  return edge === 'start'
    ? {
        type: 'timeline.trimClipStart',
        payload: { compositionId, trackId, clipId, newStartUs: timeUs },
      }
    : {
        type: 'timeline.trimClipEnd',
        payload: { compositionId, trackId, clipId, newEndUs: timeUs },
      };
}

/** Apply an inward, frame-indexed trim to a normal-speed video and its embedded audio. */
export function applyFrameTrim(
  project: SpikeProject,
  compositionId: string,
  trackId: string,
  clipId: string,
  edge: 'start' | 'end',
  frameIndex: number,
): TransactionResult {
  const composition = project.compositions[compositionId];
  const track = composition?.tracks.find((item) => item.id === trackId);
  const clip = track?.clips.find((item) => item.id === clipId);
  if (composition === undefined || track === undefined || clip === undefined) {
    throw new RangeError('unknown trim target');
  }
  if (track.locked === true) throw new RangeError('cannot trim a locked track');
  if (
    clip.kind !== 'video' ||
    (clip.playbackRate !== undefined && clip.playbackRate !== 1) ||
    clip.reversed === true ||
    clip.timeRemap !== undefined
  ) {
    throw new RangeError('frame trim requires a forward normal-speed video');
  }
  const timeUs = frameStartUs(
    frameIndex,
    rational(composition.frameRate.num, composition.frameRate.den),
  );
  const endUs = clip.startUs + clip.durationUs;
  if (timeUs <= clip.startUs || timeUs >= endUs) {
    throw new RangeError('frame trim must be strictly inside the clip');
  }
  return applyTransaction(project, {
    label: 'Frame trim',
    commands: [trimCommand(compositionId, trackId, clipId, edge, timeUs)],
  });
}

export function splitCommand(
  compositionId: string,
  trackId: string,
  clipId: string,
  atUs: TimeUs,
  newClipId: string,
): SpikeCommand {
  return {
    type: 'timeline.splitClip',
    payload: { compositionId, trackId, clipId, atUs, newClipId },
  };
}
export function rippleDelete(
  compositionId: string,
  trackId: string,
  clips: readonly TimedClip[],
  clipId: string,
): CommandTransaction {
  const target = clips.find((clip) => clip.id === clipId);
  if (target === undefined) throw new RangeError(`unknown clip ${clipId}`);
  const commands: SpikeCommand[] = [
    { type: 'timeline.removeClip', payload: { compositionId, trackId, clipId } },
  ];
  for (const clip of clips
    .filter((item) => item.startUs >= target.startUs + target.durationUs)
    .sort((a, b) => a.startUs - b.startUs))
    commands.push({
      type: 'timeline.moveClip',
      payload: {
        compositionId,
        trackId,
        clipId: clip.id,
        newStartUs: clip.startUs - target.durationUs,
      },
    });
  return { label: 'Ripple delete', commands };
}

/**
 * Validate only the SpikeProject portion of an embedded A/V ripple delete.
 * This does not establish that media has embedded audio, or check external
 * timeline items, locks, render bindings, or changes after this snapshot.
 * Callers must check those separately and revalidate at the point of commit.
 * Throws on an unsupported target; never changes the project.
 */
export function validateEmbeddedAvFrameRippleDelete(
  project: SpikeProject,
  compositionId: string,
  trackId: string,
  clipId: string,
): void {
  const composition = project.compositions[compositionId];
  const track = composition?.tracks.find((item) => item.id === trackId);
  const target = track?.clips.find((item) => item.id === clipId);
  if (composition === undefined || track === undefined || target === undefined) {
    throw new RangeError('unknown ripple target');
  }
  if (
    new Set(composition.tracks.map((item) => item.id)).size !== composition.tracks.length ||
    composition.tracks.some(
      (item) => item.locked === true || (item !== track && item.clips.length > 0),
    ) ||
    !Number.isSafeInteger(composition.durationUs) ||
    composition.durationUs < 0 ||
    (track.family !== undefined && track.family !== 'visual') ||
    new Set(track.clips.map((clip) => clip.id)).size !== track.clips.length
  ) {
    throw new RangeError('ripple requires unlocked tracks and one populated visual track');
  }

  const rate = rational(composition.frameRate.num, composition.frameRate.den);
  const aligned = (timeUs: number): boolean =>
    Number.isSafeInteger(timeUs) &&
    timeUs >= 0 &&
    frameStartUs(frameIndexAtUs(timeUs, rate), rate) === timeUs;
  let previousEnd = 0;
  for (const clip of track.clips) {
    const end = clip.startUs + clip.durationUs;
    if (
      clip.kind !== 'video' ||
      (clip.playbackRate !== undefined && clip.playbackRate !== 1) ||
      clip.reversed === true ||
      clip.timeRemap !== undefined ||
      !Number.isSafeInteger(clip.durationUs) ||
      clip.durationUs <= 0 ||
      !aligned(clip.startUs) ||
      !aligned(end) ||
      clip.startUs < previousEnd ||
      end > composition.durationUs
    ) {
      throw new RangeError('ripple requires ordered, nonoverlapping frame-aligned video');
    }
    previousEnd = end;
  }

  const targetEnd = target.startUs + target.durationUs;
  for (const clip of track.clips) {
    if (
      clip.startUs >= targetEnd &&
      (!aligned(clip.startUs - target.durationUs) ||
        !aligned(clip.startUs + clip.durationUs - target.durationUs))
    ) {
      throw new RangeError('ripple would move a boundary off the frame grid');
    }
  }
}

/**
 * Ripple one visual track containing only normal-speed video with embedded audio.
 * Callers must also check any locks or timeline items stored outside SpikeProject.
 */
export function applyEmbeddedAvFrameRippleDelete(
  project: SpikeProject,
  compositionId: string,
  trackId: string,
  clipId: string,
): TransactionResult {
  validateEmbeddedAvFrameRippleDelete(project, compositionId, trackId, clipId);
  const track = project.compositions[compositionId]!.tracks.find((item) => item.id === trackId)!;
  return applyTransaction(project, rippleDelete(compositionId, trackId, track.clips, clipId));
}

export function duplicateClipCommand(
  compositionId: string,
  trackId: string,
  clip: TimedClip,
  trackClips: readonly TimedClip[],
  newClipId: string,
): SpikeCommand {
  return {
    type: 'timeline.duplicateClip',
    payload: {
      compositionId,
      trackId,
      clipId: clip.id,
      newClipId,
      newStartUs: placeDuplicateAfter(clip, trackClips),
    },
  };
}

export function freezeFrameCommand(
  compositionId: string,
  trackId: string,
  clipId: string,
  atUs: TimeUs,
  freezeClipId: string,
  rightClipId: string,
  holdUs: TimeUs = DEFAULT_FREEZE_HOLD_US,
): SpikeCommand {
  return {
    type: 'timeline.freezeFrame',
    payload: {
      compositionId,
      trackId,
      clipId,
      atUs,
      holdUs,
      freezeClipId,
      rightClipId,
    },
  };
}

/** Reverse is a semantic direction toggle, not a negative browser playback rate. */
export function toggleClipReverseCommand(
  compositionId: string,
  trackId: string,
  clipId: string,
): SpikeCommand {
  return {
    type: 'timeline.toggleClipReverse',
    payload: { compositionId, trackId, clipId },
  };
}

/**
 * Build the replayable intent for an editable compound clip. The command layer
 * validates that the ids form a contiguous selection and derives the child
 * composition from the actual clips at execution time.
 */
export function createCompoundCommand(
  compositionId: string,
  trackId: string,
  clipIds: readonly string[],
  compoundCompositionId: string,
  compoundClipId: string,
  name?: string,
): SpikeCommand {
  return {
    type: 'timeline.createCompound',
    payload: {
      compositionId,
      trackId,
      clipIds,
      compoundCompositionId,
      compoundClipId,
      ...(name === undefined ? {} : { name }),
    },
  };
}

export interface TimelineTrackView {
  readonly id: string;
  readonly heightPx: number;
  readonly locked: boolean;
  readonly visible: boolean;
  readonly solo: boolean;
  readonly muted?: boolean;
}
export function virtualTracks(
  tracks: readonly TimelineTrackView[],
  scrollTopPx: number,
  viewportHeightPx: number,
): readonly TimelineTrackView[] {
  let offset = 0;
  return tracks.filter((track) => {
    const top = offset;
    offset += track.heightPx;
    return top + track.heightPx >= scrollTopPx && top <= scrollTopPx + viewportHeightPx;
  });
}
export function toggleTrackFlag(
  track: TimelineTrackView,
  flag: 'locked' | 'visible' | 'solo' | 'muted',
): TimelineTrackView {
  return { ...track, [flag]: !track[flag] };
}

/** Clip rate badge label for the timeline UI (`2×`; freeze uses a snowflake). */
export function clipRateLabel(clip: Clip): string | undefined {
  if (clip.kind !== 'video') return undefined;
  const rate = clip.playbackRate;
  if (rate === undefined || rate === 1) return clip.reversed === true ? '↺' : undefined;
  if (rate === 0) return '❄';
  const rounded = Number.isInteger(rate) ? String(rate) : rate.toFixed(2).replace(/\.?0+$/, '');
  return `${clip.reversed === true ? '↺ ' : ''}${rounded}×`;
}
