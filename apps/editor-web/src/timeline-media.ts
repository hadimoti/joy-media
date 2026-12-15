import { sourceTimeAtVideoClipTime, type VideoClip } from '@joy-media/project-schema';
import { sourceTimeAtRootTimelineRemap } from './timeline-nested-playback.js';

const MAX_FILMSTRIP_FRAMES = 24;
/** A filmstrip tile is a small picture: 26 px wide and 2 px apart (the 28 px frame spacing), after the kind icon. */
export const FILMSTRIP_TILE_PX = 26;
export const FILMSTRIP_GAP_PX = 2;
export const FILMSTRIP_LEAD_PX = 30;
export const FILMSTRIP_TRAIL_PX = 4;
/** Both clip surfaces use border-box sizing and a 1px border before the inset. */
const CLIP_BORDER_PX = 1;
const FILMSTRIP_PITCH_PX = FILMSTRIP_TILE_PX + FILMSTRIP_GAP_PX;

/** Whole tiles that fit in a clip of this width; a part that does not fit is hidden, never cut. */
export function visibleFilmstripTiles(widthPx: number, borderPx = CLIP_BORDER_PX): number {
  if (!Number.isFinite(widthPx)) return 0;
  const room = widthPx - 2 * borderPx - FILMSTRIP_LEAD_PX - FILMSTRIP_TRAIL_PX + FILMSTRIP_GAP_PX;
  return Math.max(0, Math.min(MAX_FILMSTRIP_FRAMES, Math.floor(room / FILMSTRIP_PITCH_PX)));
}

export interface FilmstripScheduleOptions {
  readonly sourceInUs: number;
  readonly durationUs: number;
  readonly pixelsPerSecond: number;
  readonly playbackRate?: number;
  readonly reversed?: boolean;
  readonly timeRemap?: VideoClip['timeRemap'];
  /** Preserves nested occurrence metadata when available. */
  readonly mappingClip?: VideoClip;
}

export interface TimelineElementMediaSource extends Omit<
  FilmstripScheduleOptions,
  'pixelsPerSecond'
> {
  readonly assetId: string;
}

/** Resolve a local output sample using the playback sampler, including nested occurrences. */
export function sampleTimelineMediaSource(
  media: Omit<FilmstripScheduleOptions, 'pixelsPerSecond'>,
  localUs: number,
): number {
  if (media.mappingClip !== undefined)
    return sourceTimeAtRootTimelineRemap(media.mappingClip, media.mappingClip.startUs + localUs);
  return sourceTimeAtVideoClipTime(
    {
      startUs: 0,
      sourceInUs: media.sourceInUs,
      ...(media.playbackRate === undefined ? {} : { playbackRate: media.playbackRate }),
      ...(media.reversed === undefined ? {} : { reversed: media.reversed }),
      ...(media.timeRemap === undefined ? {} : { timeRemap: media.timeRemap }),
    },
    localUs,
  );
}

/** Convert the center of each whole tile to the same integer time used for timeline seeks. */
export function scheduleFilmstripFrameTimes(
  {
    sourceInUs,
    durationUs,
    pixelsPerSecond,
    playbackRate = 1,
    reversed = false,
    timeRemap,
    mappingClip,
  }: FilmstripScheduleOptions,
  tileCount = visibleFilmstripTiles((durationUs * pixelsPerSecond) / 1_000_000),
  borderPx = CLIP_BORDER_PX,
): readonly number[] {
  if (
    !Number.isFinite(sourceInUs) ||
    sourceInUs < 0 ||
    !Number.isFinite(durationUs) ||
    durationUs < 1 ||
    !Number.isFinite(pixelsPerSecond) ||
    pixelsPerSecond <= 0 ||
    !Number.isFinite(playbackRate) ||
    playbackRate < 0 ||
    !Number.isFinite(tileCount)
  )
    return [];

  const count = Math.max(0, Math.min(MAX_FILMSTRIP_FRAMES, Math.floor(tileCount)));
  const mapping = {
    startUs: 0,
    sourceInUs,
    playbackRate,
    reversed,
    ...(timeRemap === undefined ? {} : { timeRemap }),
    ...(mappingClip === undefined ? {} : { mappingClip }),
    durationUs,
  };
  return Array.from({ length: count }, (_, index) => {
    const centerPx =
      borderPx + FILMSTRIP_LEAD_PX + FILMSTRIP_TILE_PX / 2 + index * FILMSTRIP_PITCH_PX;
    const localUs = Math.min(durationUs - 1, Math.round((centerPx / pixelsPerSecond) * 1_000_000));
    return Math.max(0, sampleTimelineMediaSource(mapping, localUs));
  });
}

/**
 * The part of a whole-file waveform that a trimmed clip plays: its source in-point to its source
 * out-point, flipped for a reversed clip. Without a known source length the peaks are returned as they are.
 */
export function sliceWaveformPeaks<T>(
  peaks: readonly T[],
  sourceDurationUs: number | undefined,
  options: Pick<
    FilmstripScheduleOptions,
    'sourceInUs' | 'durationUs' | 'playbackRate' | 'reversed'
  >,
): readonly T[] {
  if (sourceDurationUs === undefined || sourceDurationUs <= 0 || peaks.length === 0) return peaks;
  const rate = options.playbackRate ?? 1;
  const span = options.durationUs * (rate > 0 ? rate : 0);
  // A reversed clip plays from its in-point backwards.
  const fromUs = options.reversed === true ? options.sourceInUs - span : options.sourceInUs;
  const toUs = options.reversed === true ? options.sourceInUs : options.sourceInUs + span;
  const first = Math.max(
    0,
    Math.min(peaks.length - 1, Math.floor((fromUs / sourceDurationUs) * peaks.length)),
  );
  const last = Math.max(
    first + 1,
    Math.min(peaks.length, Math.ceil((toUs / sourceDurationUs) * peaks.length)),
  );
  const part = peaks.slice(first, last);
  return options.reversed === true ? [...part].reverse() : part;
}
