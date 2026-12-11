import type { JoyProjectV1, SpikeProject, Track, VideoClip, VisualObjectV1 } from './index.js';
import { normalizeUniversalTimeline } from './universal-timeline.js';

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
  const visualClips = Object.values(input.project.compositions).flatMap((composition) =>
    composition.tracks.flatMap((candidate) =>
      candidate.clips.filter((clip) => clip.id === input.clipId),
    ),
  );
  const visualClip = visualComposition.tracks
    .flatMap((candidate) => candidate.clips)
    .find((candidate) => candidate.id === input.clipId);
  if (
    visualClips.length !== 1 ||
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
    Object.prototype.hasOwnProperty.call(input.project.visualObjects, input.controllerId) ||
    Object.values(input.project.compositions).some((composition) =>
      composition.tracks.some((track) => track.id === input.trackId),
    ) ||
    input.project.universalTimeline?.items.some(
      (item) => item.id === input.clipId || item.trackId === input.trackId,
    ) ||
    !isOptionalRecord(input.project.pluginData[CLASSIC_CAPTION_KIND_MAP_KEY]) ||
    !isOptionalRecord(input.project.pluginData[CLASSIC_CLIP_OBJECT_MAP_KEY]) ||
    hasRecordKey(input.project.pluginData[CLASSIC_CAPTION_KIND_MAP_KEY], input.clipId) ||
    hasRecordKey(input.project.pluginData[CLASSIC_CLIP_OBJECT_MAP_KEY], input.clipId)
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
  if (deckRows.some((row) => row.trackId === input.trackId))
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
  const baseDocument = normalizeUniversalTimeline(input.project).document;
  // Legacy projection includes the visual clip supplied by the caller. Persisted
  // documents, by contrast, must never have an existing item removed.
  if (
    input.project.universalTimeline === undefined &&
    baseDocument.items.filter((item) => item.id === input.clipId).length !== 1
  )
    throw new RangeError('caption placement identifiers already exist');
  const baseItems =
    input.project.universalTimeline === undefined
      ? baseDocument.items.filter((item) => item.id !== input.clipId)
      : baseDocument.items;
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
      [CLASSIC_CAPTION_KIND_MAP_KEY]: {
        ...kindMap,
        ...jsonRecord(pluginData[CLASSIC_CAPTION_KIND_MAP_KEY]),
        [input.clipId]: 'caption',
      },
      [CLASSIC_CLIP_OBJECT_MAP_KEY]: {
        ...jsonRecord(pluginData[CLASSIC_CLIP_OBJECT_MAP_KEY]),
        [input.clipId]: controller.id,
      },
    },
    timelineTrackDeck: {
      ...input.project.timelineTrackDeck,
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
      ...baseDocument,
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

function hasRecordKey(value: unknown, key: string): boolean {
  return (
    value !== null &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    Object.prototype.hasOwnProperty.call(value, key)
  );
}

function isOptionalRecord(value: unknown): boolean {
  return (
    value === undefined || (value !== null && typeof value === 'object' && !Array.isArray(value))
  );
}

function jsonRecord(
  value: JoyProjectV1['pluginData'][string] | undefined,
): JoyProjectV1['pluginData'] {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as JoyProjectV1['pluginData'])
    : {};
}

function stringRecord(value: unknown): Record<string, string> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return {};
  return Object.fromEntries(
    Object.entries(value).filter(
      (entry): entry is [string, string] => typeof entry[1] === 'string',
    ),
  );
}
