import type { CommandTransaction } from '@joy-media/commands';
import {
  normalizeUniversalTimeline,
  type JoyProjectV1,
  type SpikeProject,
} from '@joy-media/project-schema';
import {
  bindClipToObject,
  CLIP_OBJECTS_PLUGIN_KEY,
  MATERIALIZED_SEED_SCENES_KEY,
} from './sticker-bindings.js';
import { nextProfessionalTrackId } from './timeline-track-family.js';
import { upsertUniversalTimelineBinding } from './universal-placement.js';

const SCENES = {
  intro: {
    objectId: 'scene-title',
    primaryId: 'intro-title',
    packageId: 'joy.firstparty.title',
    clipName: 'Intro title',
    label: 'Make intro title editable',
  },
  product: {
    objectId: 'scene-lower-third',
    primaryId: 'product-image',
    packageId: 'joy.firstparty.lower-third',
    clipName: 'Product lower third',
    label: 'Make product title editable',
  },
} as const;

/** A single explicit, undoable conversion; refuses ambiguous or already-authored bindings. */
export function planSeedSceneClip(
  project: JoyProjectV1,
  timeline: SpikeProject,
  parentClipId: string,
):
  | {
      readonly label: string;
      readonly clipId: string;
      readonly document: JoyProjectV1;
      readonly timeline: CommandTransaction;
    }
  | undefined {
  if (project.id !== 'local-editor-project' || !(parentClipId in SCENES)) return undefined;
  const info = SCENES[parentClipId as keyof typeof SCENES];
  const scene = project.visualObjects[info.objectId];
  if (scene?.kind !== 'html-scene' || scene.scenePackageId !== info.packageId) return undefined;
  const rawMarker = project.pluginData[MATERIALIZED_SEED_SCENES_KEY];
  if (
    rawMarker !== undefined &&
    (rawMarker === null || typeof rawMarker !== 'object' || Array.isArray(rawMarker))
  )
    return undefined;
  const marker = (rawMarker ?? {}) as Record<string, unknown>;
  if (
    marker[parentClipId] !== undefined ||
    Object.keys(marker).some((key) => !['intro', 'product'].includes(key) || marker[key] !== true)
  )
    return undefined;
  const raw = project.pluginData[CLIP_OBJECTS_PLUGIN_KEY];
  if (raw !== undefined && (raw === null || typeof raw !== 'object' || Array.isArray(raw)))
    return undefined;
  const bindings = (raw ?? {}) as Record<string, unknown>;
  if (bindings[parentClipId] !== undefined && bindings[parentClipId] !== info.primaryId)
    return undefined;
  if (Object.values(bindings).includes(info.objectId)) return undefined;
  if (
    normalizeUniversalTimeline(project).document.items.some(
      (item) => item.source.kind === 'object' && item.source.id === info.objectId,
    )
  )
    return undefined;
  const root = timeline.compositions[timeline.rootCompositionId];
  if (root === undefined) return undefined;
  const matches = Object.values(timeline.compositions).flatMap((composition) =>
    composition.tracks.flatMap((track) =>
      track.clips
        .filter((clip) => clip.id === parentClipId)
        .map((clip) => ({ composition, track, clip })),
    ),
  );
  if (matches.length !== 1) return undefined;
  const { composition, track, clip } = matches[0]!;
  if (
    composition.id !== root.id ||
    clip.kind !== 'video' ||
    !track.enabled ||
    track.locked ||
    clip.durationUs <= 0
  )
    return undefined;
  const clipId = `seed-title-${parentClipId}`;
  const allIds = Object.values(timeline.compositions).flatMap((composition) =>
    composition.tracks.flatMap((track) => track.clips.map((clip) => clip.id)),
  );
  if (
    allIds.includes(clipId) ||
    normalizeUniversalTimeline(project).document.items.some((item) => item.id === clipId)
  )
    return undefined;
  const trackId = nextProfessionalTrackId(root.tracks, 'visual');
  const order = root.tracks.reduce((max, candidate) => Math.max(max, candidate.order), -1) + 1;
  const label = info.label;
  const sceneAssetId = `html-scene:${info.packageId}`;
  const sceneAsset = project.assets[sceneAssetId];
  if (sceneAsset !== undefined && sceneAsset.kind !== 'other') return undefined;
  const next = bindClipToObject(project, clipId, info.objectId);
  const document = upsertUniversalTimelineBinding(
    {
      ...next,
      assets:
        sceneAsset === undefined
          ? {
              ...next.assets,
              [sceneAssetId]: { id: sceneAssetId, kind: 'other', displayName: info.clipName },
            }
          : next.assets,
      pluginData: {
        ...next.pluginData,
        [MATERIALIZED_SEED_SCENES_KEY]: {
          ...(marker.intro === true ? { intro: true } : {}),
          ...(marker.product === true ? { product: true } : {}),
          [parentClipId]: true,
        },
      },
    },
    {
      id: clipId,
      compositionId: root.id,
      trackId,
      elementKind: 'html-scene',
      startUs: clip.startUs,
      durationUs: clip.durationUs,
      source: { kind: 'object', id: info.objectId },
      sourceInUs: 0,
    },
  );
  const transaction: CommandTransaction = {
    label,
    commands: [
      {
        type: 'timeline.addTrack',
        payload: {
          compositionId: root.id,
          track: { id: trackId, kind: 'video', family: 'visual', order, enabled: true, clips: [] },
        },
      },
      {
        type: 'timeline.insertClip',
        payload: {
          compositionId: root.id,
          trackId,
          clip: {
            id: clipId,
            kind: 'video',
            assetId: sceneAssetId,
            startUs: clip.startUs,
            durationUs: clip.durationUs,
            sourceInUs: 0,
          },
        },
      },
    ],
  };
  return { label, clipId, document, timeline: transaction };
}
