import type { JoyProjectV1, Track, TrackV1, TimelineTrackFamily } from '@joy-media/project-schema';
import type { CommandTransaction } from '@joy-media/commands';
import type { TimelineElementKind, TimelineElementKindMap } from './timeline-element-kind.js';
import { timelineElementKindForClip } from './timeline-element-kind.js';

export type ProfessionalTrackFamily = TimelineTrackFamily;

interface TimelinePlaybackTrack {
  readonly classic: Track | undefined;
  readonly creative: TrackV1 | undefined;
  readonly family: TimelineTrackFamily;
  readonly enabled: boolean;
  readonly solo: boolean;
}

/** Audio is the only timeline family that cannot be visually composited. */
export function trackFamilyForElement(kind: TimelineElementKind): ProfessionalTrackFamily {
  return kind === 'audio' ? 'audio' : 'visual';
}

/**
 * Legacy documents have no family. Derive a stable view without reading a
 * human track name; ambiguous mixed legacy rows stay visual so no renderable
 * item disappears. New rows always persist an explicit family.
 */
export function timelineTrackFamily(
  track: Pick<Track, 'family' | 'clips'>,
  elementKinds: TimelineElementKindMap = {},
): ProfessionalTrackFamily {
  if (track.family !== undefined) return track.family;
  const kinds = track.clips.map((clip) => timelineElementKindForClip(clip, elementKinds));
  return kinds.length > 0 && kinds.every((kind) => trackFamilyForElement(kind) === 'audio')
    ? 'audio'
    : 'visual';
}

/** A saved Classic Hide used to leave its Deck row visible. Honor disabled
 * Classic tracks while preserving Deck authority over the Creative fallback. */
export function effectiveTrackEnabled(sources: {
  readonly classic?: Pick<Track, 'enabled'> | undefined;
  readonly creative?: Pick<TrackV1, 'enabled'> | undefined;
  readonly deck?: { readonly enabled: boolean } | undefined;
}): boolean {
  return (
    sources.classic?.enabled !== false &&
    (sources.deck?.enabled ?? sources.classic?.enabled ?? sources.creative?.enabled ?? true)
  );
}

/** Resolve playback state across the Deck, Creative and Classic track projections. */
export function timelinePlaybackTracks(
  compositionId: string,
  classicTracks: readonly Track[],
  authority?: JoyProjectV1,
): readonly TimelinePlaybackTrack[] {
  const classicById = new Map(classicTracks.map((track) => [track.id, track]));
  const creativeById = new Map(
    (authority?.compositions?.[compositionId]?.tracks ?? []).map((track) => [track.id, track]),
  );
  const deckById = new Map(
    (authority?.timelineTrackDeck?.rows ?? [])
      .filter((row) => row.compositionId === compositionId)
      .map((row) => [row.trackId, row]),
  );
  const trackIds = new Set([...classicById.keys(), ...creativeById.keys(), ...deckById.keys()]);
  return [...trackIds].map((id) => {
    const classic = classicById.get(id);
    const creative = creativeById.get(id);
    const deck = deckById.get(id);
    const family: TimelineTrackFamily =
      deck?.family ??
      creative?.family ??
      (creative?.kind === 'audio' ? 'audio' : undefined) ??
      (classic === undefined ? 'visual' : timelineTrackFamily(classic));
    return {
      classic,
      creative,
      family,
      enabled: effectiveTrackEnabled({ classic, creative, deck }),
      solo: deck?.solo ?? creative?.solo ?? classic?.solo ?? false,
    };
  });
}

export function canPlaceTimelineElement(
  kind: TimelineElementKind,
  track: Pick<Track, 'family' | 'clips'>,
  elementKinds: TimelineElementKindMap = {},
): boolean {
  return trackFamilyForElement(kind) === timelineTrackFamily(track, elementKinds);
}

/**
 * UI invariant: the first visual row is the top composited layer and all audio
 * rows follow the visual stack. Existing renderer order is bottom-to-top for
 * visual layers (descending `Track.order`: V2 above V1), while audio rows follow
 * top-to-bottom NLE order (ascending `Track.order`: A1=0 above A2=1).
 */
export function sortTracksForTimelineDisplay(
  tracks: readonly Track[],
  elementKinds: TimelineElementKindMap = {},
): readonly Track[] {
  return [...tracks].sort((left, right) => {
    const leftFamily = timelineTrackFamily(left, elementKinds);
    const rightFamily = timelineTrackFamily(right, elementKinds);
    if (leftFamily !== rightFamily) return leftFamily === 'visual' ? -1 : 1;
    if (leftFamily === 'audio') {
      return left.order - right.order || left.id.localeCompare(right.id);
    }
    return right.order - left.order || left.id.localeCompare(right.id);
  });
}

export function professionalTrackCode(family: ProfessionalTrackFamily, index: number): string {
  return `${family === 'audio' ? 'A' : 'V'}${Math.max(1, index)}`;
}

/** Allocate a durable track identifier without reusing a removed row's ID. */
export function nextProfessionalTrackId(
  tracks: readonly Pick<Track, 'id'>[],
  family: ProfessionalTrackFamily,
): string {
  const prefix = family === 'audio' ? 'A' : 'V';
  const used = new Set(tracks.map((track) => track.id));
  // React can batch multiple add-track actions against one immutable array.
  // Reserve IDs for that render so two actions cannot both emit V3/A2.
  const key = tracks as object;
  const reserved = trackIdReservations.get(key) ?? new Set<string>();
  trackIdReservations.set(key, reserved);
  let nextIndex =
    tracks.reduce((highest, track) => {
      const match = new RegExp(`^${prefix}(\\d+)$`).exec(track.id);
      return match === null ? highest : Math.max(highest, Number(match[1]));
    }, 0) + 1;
  let candidate = `${prefix}${nextIndex}`;
  while (used.has(candidate) || reserved.has(candidate)) candidate = `${prefix}${++nextIndex}`;
  reserved.add(candidate);
  return candidate;
}

const trackIdReservations = new WeakMap<object, Set<string>>();

export function professionalTrackName(
  family: ProfessionalTrackFamily,
  index: number,
  explicitName?: string,
): string {
  const name = explicitName?.trim();
  if (name !== undefined && name.length > 0) return name;
  return `${family === 'audio' ? 'Audio' : 'Visual'} ${Math.max(1, index)}`;
}

/**
 * The human label of one row for the Inspector (T-D16, row 7): the row's own
 * name, else its track code (V1, A1). Never the row id. The code uses the same
 * display order and family count as the Timeline panel.
 */
const REDUNDANT_DEFAULT_TRACK_NAME_RE =
  /^(?:v|a|cc|s|video|visual|audio|caption|captions|script|track)\s*\d+$/i;

function stripConflictingFamilyLanePrefix(
  name: string,
  family: ProfessionalTrackFamily,
  code: string,
): string {
  const familyPrefixRe =
    family === 'audio'
      ? /^(?:a|audio|track)\s*\d+(?:\s*[-–—:·|/]\s*|\s+(?=(?:a|audio|track)\s*\d+\b))/iu
      : /^(?:v|video|visual|track)\s*\d+(?:\s*[-–—:·|/]\s*|\s+(?=(?:v|video|visual|track)\s*\d+\b))/iu;
  const exactCodeSpaceRe = new RegExp(`^${code}\\s+`, 'iu');
  let cleaned = name.trim();
  for (let pass = 0; pass < 4; pass += 1) {
    const afterFamily = cleaned.replace(familyPrefixRe, '').trim();
    if (afterFamily !== cleaned) {
      cleaned = afterFamily;
      continue;
    }
    const afterExact = cleaned.replace(exactCodeSpaceRe, '').trim();
    if (afterExact !== cleaned) {
      cleaned = afterExact;
      continue;
    }
    break;
  }
  return cleaned;
}

export function professionalTrackLabel(
  tracks: readonly Track[],
  trackId: string,
  elementKinds: TimelineElementKindMap = {},
): string | undefined {
  const sorted = sortTracksForTimelineDisplay(tracks, elementKinds);
  // Match buildStableTimelineTrackDisplay: visual tracks count bottom-up (V1 = bottommost),
  // audio tracks count top-down (A1 = topmost).
  let visualTotal = 0;
  for (const track of sorted) {
    if (timelineTrackFamily(track, elementKinds) === 'visual') visualTotal += 1;
  }
  let visualSeen = 0;
  let audioIndex = 0;
  for (const track of sorted) {
    const family = timelineTrackFamily(track, elementKinds);
    let numberInFamily: number;
    if (family === 'audio') {
      audioIndex += 1;
      numberInFamily = audioIndex;
    } else {
      numberInFamily = visualTotal - visualSeen;
      visualSeen += 1;
    }
    if (track.id !== trackId) continue;
    const code = professionalTrackCode(family, numberInFamily);
    const rawName = track.name?.trim();
    if (rawName === undefined || rawName.length === 0) return code;
    const cleaned = stripConflictingFamilyLanePrefix(rawName, family, code);
    return cleaned.length > 0 && !REDUNDANT_DEFAULT_TRACK_NAME_RE.test(cleaned) ? cleaned : code;
  }
  return undefined;
}

/**
 * Reorder one complete row within its family. The resulting composition-wide
 * order map is emitted as one batch command, so validation never observes
 * transient duplicate ranks and undo restores the whole deck in one step.
 */
export function buildTimelineTrackReorderTransaction(input: {
  readonly compositionId: string;
  readonly tracks: readonly Track[];
  readonly sourceTrackId: string;
  readonly targetTrackId: string;
  readonly elementKinds?: TimelineElementKindMap;
}): CommandTransaction | undefined {
  const elementKinds = input.elementKinds ?? {};
  const source = input.tracks.find((track) => track.id === input.sourceTrackId);
  const target = input.tracks.find((track) => track.id === input.targetTrackId);
  if (source === undefined || target === undefined || source.id === target.id) return undefined;
  const family = timelineTrackFamily(source, elementKinds);
  if (timelineTrackFamily(target, elementKinds) !== family) return undefined;

  const familyTracks = sortTracksForTimelineDisplay(input.tracks, elementKinds).filter(
    (track) => timelineTrackFamily(track, elementKinds) === family,
  );
  const sourceIndex = familyTracks.findIndex((track) => track.id === source.id);
  const targetIndex = familyTracks.findIndex((track) => track.id === target.id);
  if (sourceIndex < 0 || targetIndex < 0) return undefined;

  const next = familyTracks.filter((track) => track.id !== source.id);
  next.splice(targetIndex, 0, source);
  const reorderedFamily = next;
  const displayed = sortTracksForTimelineDisplay(input.tracks, elementKinds).filter(
    (track) => timelineTrackFamily(track, elementKinds) !== family,
  );
  const visualDisplay = family === 'visual' ? reorderedFamily : displayed;
  const audioDisplay = family === 'audio' ? reorderedFamily : displayed;
  // Track.order remains composition-wide contiguous from 0..N-1:
  // audio tracks occupy 0..audioCount-1 ascending (A1=0 top, A2=1 below) and
  // visual tracks occupy audioCount..N-1 descending (top visual = highest order).
  const orders = [
    ...visualDisplay.map((track, index) => ({
      trackId: track.id,
      newOrder: audioDisplay.length + visualDisplay.length - 1 - index,
    })),
    ...audioDisplay.map((track, index) => ({
      trackId: track.id,
      newOrder: index,
    })),
  ];
  if (
    orders.every(
      (entry) => input.tracks.find((track) => track.id === entry.trackId)?.order === entry.newOrder,
    )
  )
    return undefined;
  return {
    label: `Reorder ${family} layers`,
    commands: [
      {
        type: 'timeline.reorderTracks' as const,
        payload: { compositionId: input.compositionId, orders },
      },
    ],
  };
}
