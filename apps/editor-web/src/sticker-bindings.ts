/**
 * Durable Spike clip id → VisualObject id map for stickers/overlays.
 * Replaces the seed-only TIMELINE_OBJECT_IDS hardcode for user-created stickers
 * while keeping seed mappings as defaults when pluginData is empty.
 */

import type { JoyProjectV1, JsonValue, SpikeProject } from '@joy-media/project-schema';
import { buildReferenceSpikeProject } from '@joy-media/test-fixtures';
import { INITIAL_EDITOR_PROJECT, TIMELINE_OBJECT_IDS } from './editor-project.js';

export const CLIP_OBJECTS_PLUGIN_KEY = 'joy.clipObjects';
export const IMAGE_MATTE_PLUGIN_KEY = 'joy.imageMatte';
export const CLIP_MEDIA_KINDS_PLUGIN_KEY = 'joy.clipMediaKinds';

export type ClipObjectMap = Readonly<Record<string, string>>;
export type ImageMatteMap = Readonly<Record<string, string>>;
export type ClipMediaKindMap = Readonly<Record<string, 'video' | 'audio' | 'image'>>;

export function readClipObjectMap(project: JoyProjectV1): ClipObjectMap {
  const raw = project.pluginData[CLIP_OBJECTS_PLUGIN_KEY];
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ...seedClipObjectFlat() };
  }
  const fromPlugin: Record<string, string> = {};
  for (const [clipId, objectId] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof objectId === 'string' && objectId.length > 0) fromPlugin[clipId] = objectId;
  }
  return { ...seedClipObjectFlat(), ...fromPlugin };
}

/** Clip id to every visual object id the clip draws, in order (one clip, many objects). */
export type ClipObjectIdsMap = Readonly<Record<string, readonly string[]>>;

/**
 * The one-to-many view of the clip bindings. A seed clip keeps all of its seed
 * objects (`intro` draws `intro-title` and `scene-title`); a clip bound in
 * pluginData to an object other than its first seed object draws that one
 * object. `readClipObjectMap` stays the first-object view the rest of the
 * editor uses; this does not change it.
 */
export function readClipObjectIdsMap(project: JoyProjectV1): ClipObjectIdsMap {
  const seedFirst = seedClipObjectFlat();
  const out: Record<string, readonly string[]> = {};
  for (const [clipId, objectId] of Object.entries(readClipObjectMap(project))) {
    const seedObjectIds = TIMELINE_OBJECT_IDS[clipId];
    out[clipId] =
      seedObjectIds !== undefined && seedFirst[clipId] === objectId
        ? [...seedObjectIds]
        : [objectId];
  }
  return out;
}

// The original Local sample used an image placeholder before the real video was shipped.
// Match the whole untouched seed, rather than deleting or changing any saved object.
const referenceTimeline = buildReferenceSpikeProject();
const legacySampleTimeline = {
  ...referenceTimeline,
  compositions: Object.fromEntries(
    Object.entries(referenceTimeline.compositions).map(([id, composition]) => [
      id,
      {
        ...composition,
        tracks: composition.tracks.map((track) => ({
          ...track,
          clips: track.clips.filter(
            (clip) =>
              clip.kind !== 'video' ||
              ['asset-intro', 'asset-product', 'asset-outro'].includes(clip.assetId),
          ),
        })),
      },
    ]),
  ),
};
const defaultSampleAudio = {
  clips: Object.fromEntries(
    ['intro', 'product', 'outro'].map((id) => [id, { gain: 1, pan: 0, mute: false, solo: false }]),
  ),
  buses: [{ id: 'master', name: 'Master', gain: 1, pan: 0, mute: false, solo: false, inputs: [] }],
  effects: [],
};
function canonicalJson(value: unknown): string {
  return JSON.stringify(value, (_key, item: unknown) => {
    if (item === null || typeof item !== 'object' || Array.isArray(item)) return item;
    return Object.fromEntries(
      Object.entries(item).sort(([left], [right]) => left.localeCompare(right)),
    );
  });
}
function withoutSampleEphemera(project: JoyProjectV1): unknown {
  const { updatedAt: _updatedAt, audio: _audio, ...stable } = project;
  return stable;
}
const legacyVisualSignature = canonicalJson(withoutSampleEphemera(INITIAL_EDITOR_PROJECT));
const legacyTimelineSignature = canonicalJson(legacySampleTimeline);
const sharpSampleVisual = {
  ...INITIAL_EDITOR_PROJECT,
  assets: {
    ...INITIAL_EDITOR_PROJECT.assets,
    'asset-intro-sharp': {
      ...INITIAL_EDITOR_PROJECT.assets['asset-intro']!,
      id: 'asset-intro-sharp',
      sha256: '226eb7a8b17a03c04b4ec8286893366dab93989cb6bfd4fdc6cf0d434f1fadf8',
      bytes: 2_413_161,
    },
    'asset-product-sharp': {
      ...INITIAL_EDITOR_PROJECT.assets['asset-product']!,
      id: 'asset-product-sharp',
      sha256: 'f1377aaf1fbadbec5129d521228e428d9d4222f87055960d326ee2703279f57d',
      bytes: 2_587_002,
    },
  },
};
const sharpSampleTimeline = {
  ...legacySampleTimeline,
  compositions: Object.fromEntries(
    Object.entries(legacySampleTimeline.compositions).map(([id, composition]) => [
      id,
      {
        ...composition,
        tracks: composition.tracks.map((track) => ({
          ...track,
          clips: track.clips.map((clip) =>
            clip.kind === 'video' && (clip.id === 'intro' || clip.id === 'product')
              ? { ...clip, assetId: `asset-${clip.id}-sharp` }
              : clip,
          ),
        })),
      },
    ]),
  ),
};
const sharpVisualSignature = canonicalJson(withoutSampleEphemera(sharpSampleVisual));
const sharpTimelineSignature = canonicalJson(sharpSampleTimeline);

const defaultSampleAudioSignature = canonicalJson(defaultSampleAudio);

function isUntouchedLocalSample(
  project: JoyProjectV1,
  timeline: SpikeProject | undefined,
): boolean {
  return (
    project.id === 'local-editor-project' &&
    timeline !== undefined &&
    (project.audio === undefined || canonicalJson(project.audio) === defaultSampleAudioSignature) &&
    ((canonicalJson(withoutSampleEphemera(project)) === legacyVisualSignature &&
      canonicalJson(timeline) === legacyTimelineSignature) ||
      (canonicalJson(withoutSampleEphemera(project)) === sharpVisualSignature &&
        canonicalJson(timeline) === sharpTimelineSignature))
  );
}

/** The default image placeholder must not transform the real product video. */
export function resolveVideoClipObjectId(
  project: JoyProjectV1,
  timeline: SpikeProject,
  clipId: string,
): string | undefined {
  if (clipId === 'product' && isUntouchedLocalSample(project, timeline)) return undefined;
  return resolveObjectIdForSelection(project, [clipId]);
}

/** Seed-only effective bindings, including displaced seed objects after explicit overrides. */
export function seedVisibilityBindings(project: JoyProjectV1, timeline?: SpikeProject) {
  if (project.id !== 'local-editor-project') return undefined;
  const byClip = readClipObjectIdsMap(project);
  const untouchedSample = isUntouchedLocalSample(project, timeline);
  return {
    byClip: untouchedSample
      ? { ...byClip, product: (byClip.product ?? []).filter((id) => id !== 'product-image') }
      : byClip,
    reservedObjectIds: new Set(Object.values(TIMELINE_OBJECT_IDS).flat()),
  };
}

export function writeClipObjectMap(project: JoyProjectV1, map: ClipObjectMap): JoyProjectV1 {
  const withoutSeed: Record<string, string> = {};
  const seed = seedClipObjectFlat();
  for (const [clipId, objectId] of Object.entries(map)) {
    if (seed[clipId] === objectId) continue;
    withoutSeed[clipId] = objectId;
  }
  return {
    ...project,
    pluginData: {
      ...project.pluginData,
      [CLIP_OBJECTS_PLUGIN_KEY]: withoutSeed as unknown as JsonValue,
    },
    updatedAt: new Date().toISOString(),
  };
}

export function bindClipToObject(
  project: JoyProjectV1,
  clipId: string,
  objectId: string,
): JoyProjectV1 {
  return writeClipObjectMap(project, { ...readClipObjectMap(project), [clipId]: objectId });
}

/**
 * Timeline clips use the video schema for still images too. Keep the source
 * media kind beside the clip so Inspector capabilities do not depend on the
 * asset record having been hydrated in the current browser session.
 */
export function readClipMediaKindMap(project: JoyProjectV1): ClipMediaKindMap {
  const raw = project.pluginData[CLIP_MEDIA_KINDS_PLUGIN_KEY];
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out: Record<string, 'video' | 'audio' | 'image'> = {};
  for (const [clipId, kind] of Object.entries(raw as Record<string, unknown>)) {
    if (kind === 'video' || kind === 'audio' || kind === 'image') out[clipId] = kind;
  }
  return out;
}

export function writeClipMediaKind(
  project: JoyProjectV1,
  clipId: string,
  kind: 'video' | 'audio' | 'image',
): JoyProjectV1 {
  return {
    ...project,
    pluginData: {
      ...project.pluginData,
      [CLIP_MEDIA_KINDS_PLUGIN_KEY]: {
        ...readClipMediaKindMap(project),
        [clipId]: kind,
      } as unknown as JsonValue,
    },
    updatedAt: new Date().toISOString(),
  };
}

export function resolveObjectIdForSelection(
  project: JoyProjectV1,
  selectedClipIds: readonly string[],
): string | undefined {
  const map = readClipObjectMap(project);
  for (const clipId of selectedClipIds) {
    const objectId = map[clipId];
    if (objectId !== undefined && project.visualObjects[objectId] !== undefined) return objectId;
  }
  return undefined;
}

export function readImageMatteMap(project: JoyProjectV1): ImageMatteMap {
  const raw = project.pluginData[IMAGE_MATTE_PLUGIN_KEY];
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out: Record<string, string> = {};
  for (const [objectId, matteAssetId] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof matteAssetId === 'string' && matteAssetId.length > 0) out[objectId] = matteAssetId;
  }
  return out;
}

export function writeImageMatte(
  project: JoyProjectV1,
  objectId: string,
  matteAssetId: string,
): JoyProjectV1 {
  return {
    ...project,
    pluginData: {
      ...project.pluginData,
      [IMAGE_MATTE_PLUGIN_KEY]: {
        ...readImageMatteMap(project),
        [objectId]: matteAssetId,
      } as unknown as JsonValue,
    },
    updatedAt: new Date().toISOString(),
  };
}

export function clearImageMatte(project: JoyProjectV1, objectId: string): JoyProjectV1 {
  const next = { ...readImageMatteMap(project) };
  delete next[objectId];
  return {
    ...project,
    pluginData: {
      ...project.pluginData,
      [IMAGE_MATTE_PLUGIN_KEY]: next as unknown as JsonValue,
    },
    updatedAt: new Date().toISOString(),
  };
}

function seedClipObjectFlat(): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [clipId, objectIds] of Object.entries(TIMELINE_OBJECT_IDS)) {
    const first = objectIds[0];
    if (first !== undefined) out[clipId] = first;
  }
  return out;
}
