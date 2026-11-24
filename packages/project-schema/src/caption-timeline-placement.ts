import type { JoyProjectV1, SpikeProject, Track, VideoClip, VisualObjectV1 } from './index.js';
import {
  normalizeUniversalTimeline,
  UNIVERSAL_TIMELINE_SCHEMA_VERSION,
} from './universal-timeline.js';

export const CLASSIC_CAPTION_ASSET_ID = 'joy-caption-layer';
export const CLASSIC_CAPTION_KIND_MAP_KEY = 'joy.timelineElementKinds';
export const CLASSIC_CLIP_OBJECT_MAP_KEY = 'joy.clipObjects';

export interface ClassicCaptionTimelinePlacement {
  readonly timeline: SpikeProject;
  readonly project: JoyProjectV1;
  readonly track: Track;
  readonly clip: VideoClip;
  readonly controllerId: string;
}

/** Adds the schema-0 Classic lane and its schema-v1 caption/controller bindings together. */
export function addClassicCaptionTimelinePlacement(input: {
  readonly timeline: SpikeProject;
  readonly project: JoyProjectV1;
  readonly clipId: string;
  readonly documentId: string;
  readonly controllerId: string;
  readonly trackId: string;
  readonly startUs: number;
  readonly durationUs: number;
}): ClassicCaptionTimelinePlacement {
  const timelineComposition = input.timeline.compositions[input.timeline.rootCompositionId];
  const visualComposition = input.project.compositions[input.project.rootCompositionId];
  if (timelineComposition === undefined || visualComposition === undefined)
    throw new RangeError('caption placement requires both root compositions');
  if (timelineComposition.id !== visualComposition.id)
    throw new RangeError('caption placement requires matching root composition identities');
  if (!input.project.captionDocuments[input.documentId])
    throw new RangeError('caption placement requires a saved caption document');
  const visualClip = visualComposition.tracks
    .flatMap((candidate) => candidate.clips)
    .find((candidate) => candidate.id === input.clipId);
  if (
    visualClip?.kind !== 'caption' ||
    visualClip.captionDocumentId !== input.documentId ||
    visualClip.startUs !== input.startUs ||
    visualClip.durationUs !== input.durationUs
  )
    throw new RangeError('caption placement requires a matching visual caption clip');
  if (
    Object.values(input.timeline.compositions).some((composition) =>
      composition.tracks.some(
        (candidate) =>
          candidate.id === input.trackId ||
          candidate.clips.some((clip) => clip.id === input.clipId),
      ),
    ) ||
    input.project.visualObjects[input.controllerId] !== undefined
  )
    throw new RangeError('caption placement identifiers already exist');
  if (
    !Number.isSafeInteger(input.startUs) ||
    input.startUs < 0 ||
    !Number.isSafeInteger(input.durationUs) ||
    input.durationUs <= 0
  )
    throw new RangeError('caption placement time range is invalid');

  const deckRows = [...(input.project.timelineTrackDeck?.rows ?? [])];
  if (
    deckRows.some(
      (row) => row.compositionId === timelineComposition.id && row.trackId === input.trackId,
    )
  )
    throw new RangeError('caption placement identifiers already exist');
  const order =
    Math.max(
      -1,
      ...timelineComposition.tracks.map((track) => track.order),
      ...visualComposition.tracks.map((track) => track.order),
      ...deckRows
        .filter((row) => row.compositionId === timelineComposition.id)
        .map((row) => row.order),
    ) + 1;
  const assetId = CLASSIC_CAPTION_ASSET_ID;
  const clip: VideoClip = {
    id: input.clipId,
    kind: 'video',
    assetId,
    startUs: input.startUs,
    durationUs: input.durationUs,
    sourceInUs: 0,
  };
  const track: Track = {
    id: input.trackId,
    kind: 'video',
    family: 'visual',
    name: 'Captions',
    order,
    enabled: true,
    locked: false,
    clips: [clip],
  };
  const controller: VisualObjectV1 = {
    id: input.controllerId,
    kind: 'null',
    assetId,
    transform: {
      x: 0,
      y: 0,
      scaleX: 1,
      scaleY: 1,
      rotationDeg: 0,
      opacity: 1,
      crop: { left: 0, top: 0, right: 0, bottom: 0 },
    },
  };
  const baseItems = normalizeUniversalTimeline(input.project).document.items.filter(
    (item) => item.id !== input.clipId,
  );
  const trackItems = baseItems.filter(
    (item) => item.compositionId === timelineComposition.id && item.trackId === track.id,
  );
  const universalItem = {
    id: input.clipId,
    compositionId: timelineComposition.id,
    trackId: track.id,
    elementKind: 'caption' as const,
    startUs: input.startUs,
    durationUs: input.durationUs,
    source: { kind: 'caption' as const, id: input.documentId },
    withinTrackOrder:
      trackItems.reduce((highest, item) => Math.max(highest, item.withinTrackOrder), -1) + 1,
  };
  const pluginData = input.project.pluginData;
  const kindMap = stringRecord(pluginData[CLASSIC_CAPTION_KIND_MAP_KEY]);
  const clipObjectMap = stringRecord(pluginData[CLASSIC_CLIP_OBJECT_MAP_KEY]);
  // Preserve the editor's legacy inference for HTML scene clips that predate
  // explicit kind-map entries. The classic timeline reads this map on reopen.
  for (const [clipId, objectId] of Object.entries(clipObjectMap)) {
    if (
      kindMap[clipId] === undefined &&
      input.project.visualObjects[objectId]?.kind === 'html-scene'
    )
      kindMap[clipId] = 'html-scene';
  }
  const projectWithBindings: JoyProjectV1 = {
    ...input.project,
    assets: {
      ...input.project.assets,
      [assetId]: input.project.assets[assetId] ?? {
        id: assetId,
        kind: 'other',
        displayName: 'CC Captions',
      },
    },
    visualObjects: { ...input.project.visualObjects, [controller.id]: controller },
    pluginData: {
      ...pluginData,
      [CLASSIC_CAPTION_KIND_MAP_KEY]: { ...kindMap, [input.clipId]: 'caption' },
      [CLASSIC_CLIP_OBJECT_MAP_KEY]: { ...clipObjectMap, [input.clipId]: controller.id },
    },
    timelineTrackDeck: {
      schemaVersion: 1,
      rows: [
        ...deckRows,
        {
          compositionId: timelineComposition.id,
          trackId: track.id,
          family: 'visual',
          name: track.name ?? 'Captions',
          order,
          enabled: track.enabled,
          locked: track.locked === true,
        },
      ],
    },
    universalTimeline: {
      schemaVersion: UNIVERSAL_TIMELINE_SCHEMA_VERSION,
      items: [...baseItems, universalItem],
    },
    updatedAt: new Date().toISOString(),
  };
  return {
    timeline: {
      ...input.timeline,
      compositions: {
        ...input.timeline.compositions,
        [timelineComposition.id]: {
          ...timelineComposition,
          tracks: [...timelineComposition.tracks, track],
        },
      },
    },
    project: projectWithBindings,
    track,
    clip,
    controllerId: controller.id,
  };
}

function stringRecord(value: unknown): Record<string, string> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return {};
  return Object.fromEntries(
    Object.entries(value).filter(
      (entry): entry is [string, string] => typeof entry[1] === 'string',
    ),
  );
}
