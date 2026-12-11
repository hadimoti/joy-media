import {
  decodeColorLutReference,
  colorLutReferenceIdentity,
  isColorGradeV2,
  isColorLutReferenceAvailable,
  validateSceneClipV1,
  validateSceneDocumentV1,
  type AssetRecordV1,
  type JoyProjectV1,
  type SceneClipV1,
  type SceneDocumentV1,
  type SpikeProject,
  type VideoClip,
} from '@joy-media/project-schema';
import {
  isControlTimelineElement,
  readTimelineElementKindMap,
  timelineElementKindForClip,
  type TimelineElementKind,
  type TimelineElementKindMap,
} from './timeline-element-kind.js';

function isPlainRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** True when `asset` is a synthetic live-3D scene placeholder rather than a real raster image/video file. */
export function isSyntheticScene3dAssetRecord(asset: AssetRecordV1 | undefined): boolean {
  if (asset === undefined) return false;
  if (asset.descriptor?.mimeType === 'application/vnd.joy.scene+json') return true;
  if (!asset.id.startsWith('scene3d-') && !asset.id.startsWith('scene-asset-')) return false;
  const mime = asset.descriptor?.mimeType;
  return (
    asset.sha256 === undefined &&
    asset.bytes === undefined &&
    !(typeof mime === 'string' && mime.startsWith('image/'))
  );
}

/** True when `asset` represents a backed raster image (including legacy baked 3D PNG renders). */
export function hasValidBakedSceneImageAsset(asset: AssetRecordV1 | undefined): boolean {
  if (asset === undefined || asset.kind !== 'image' || isSyntheticScene3dAssetRecord(asset)) {
    return false;
  }
  const mime = asset.descriptor?.mimeType;
  if (mime !== undefined && !mime.startsWith('image/')) return false;
  return true;
}

export class Scene3DBindingError extends Error {
  readonly code = 'SCENE3D_BROKEN_BINDING' as const;
  readonly clipId: string;
  readonly sceneId: string | undefined;

  constructor(clipId: string, sceneId: string | undefined, reason: string) {
    super(
      `3D scene clip "${clipId}" references ${
        sceneId === undefined
          ? 'missing sceneId'
          : `missing or invalid SceneDocumentV1 "${sceneId}"`
      } with no fallback baked image (${reason}).`,
    );
    this.name = 'Scene3DBindingError';
    this.clipId = clipId;
    this.sceneId = sceneId;
  }
}

export type Scene3dBindingClassification =
  | { readonly kind: 'not-scene3d' }
  | { readonly kind: 'html-scene'; readonly clipId: string; readonly objectId?: string }
  | {
      readonly kind: 'live-scene';
      readonly clipId: string;
      readonly sceneId: string;
      readonly sceneClip: SceneClipV1;
      readonly scene: SceneDocumentV1;
      readonly objectId?: string;
    }
  | {
      readonly kind: 'legacy-baked-image';
      readonly clipId: string;
      readonly sceneId?: string;
      readonly assetId: string;
      readonly objectId?: string;
    }
  | {
      readonly kind: 'broken';
      readonly clipId: string;
      readonly sceneId?: string;
      readonly reason: string;
    };

export interface Scene3dBindingClipRef {
  readonly id: string;
  readonly assetId?: string;
  readonly isTrackHidden?: true;
}

/**
 * Classify a timeline clip into:
 * 1. `live-scene` (valid `SceneClipV1` + valid `SceneDocumentV1`)
 * 2. `legacy-baked-image` (no live `SceneClipV1`, or legacy `joy.3d.v1` layer with a valid saved image asset)
 * 3. `broken` (missing/invalid `SceneDocumentV1` with no valid fallback baked image)
 * Also preserves `html-scene` (e.g. `showcase-scene3d`) and `not-scene3d`.
 */
export function classifyScene3dClipBinding(
  clip: Scene3dBindingClipRef,
  project: Pick<
    JoyProjectV1,
    'assets' | 'visualObjects' | 'pluginData' | 'sceneClips' | 'sceneDocuments'
  >,
  elementKinds?: TimelineElementKindMap,
): Scene3dBindingClassification {
  const kinds = elementKinds ?? readTimelineElementKindMap(project);
  const clipObjects = isPlainRecord(project.pluginData['joy.clipObjects'])
    ? project.pluginData['joy.clipObjects']
    : undefined;
  const legacyClipScenes = isPlainRecord(project.pluginData['joy.3d.clipScenes.v1'])
    ? project.pluginData['joy.3d.clipScenes.v1']
    : undefined;
  const rawObjectId = clipObjects?.[clip.id];
  const objectId =
    typeof rawObjectId === 'string' && rawObjectId.length > 0 ? rawObjectId : undefined;
  const visualObject = objectId === undefined ? undefined : project.visualObjects[objectId];
  const rawLegacySceneId = legacyClipScenes?.[clip.id];
  const legacySceneId =
    typeof rawLegacySceneId === 'string' && rawLegacySceneId.length > 0
      ? rawLegacySceneId
      : undefined;

  const liveSceneClip = project.sceneClips?.[clip.id];
  const clipElementKind =
    kinds[clip.id] ??
    timelineElementKindForClip(
      { id: clip.id, assetId: clip.assetId ?? visualObject?.assetId ?? '' } as VideoClip,
      kinds,
    );

  const isScene3dRelevant =
    clipElementKind === 'scene3d' || liveSceneClip !== undefined || legacySceneId !== undefined;
  if (!isScene3dRelevant) {
    return { kind: 'not-scene3d' };
  }

  if (liveSceneClip === undefined && visualObject?.kind === 'html-scene') {
    return { kind: 'html-scene', clipId: clip.id, ...(objectId === undefined ? {} : { objectId }) };
  }

  const assetId = clip.assetId ?? visualObject?.assetId;
  const asset = assetId === undefined ? undefined : project.assets[assetId];

  if (liveSceneClip !== undefined) {
    const clipValid = validateSceneClipV1(liveSceneClip, liveSceneClip.id);
    const sceneDoc = project.sceneDocuments?.[liveSceneClip.sceneId];
    if (clipValid && sceneDoc !== undefined && validateSceneDocumentV1(sceneDoc)) {
      return {
        kind: 'live-scene',
        clipId: clip.id,
        sceneId: sceneDoc.id,
        sceneClip: liveSceneClip,
        scene: sceneDoc,
        ...(objectId === undefined ? {} : { objectId }),
      };
    }
    if (hasValidBakedSceneImageAsset(asset)) {
      return {
        kind: 'legacy-baked-image',
        clipId: clip.id,
        sceneId: liveSceneClip.sceneId,
        assetId: asset!.id,
        ...(objectId === undefined ? {} : { objectId }),
      };
    }
    return {
      kind: 'broken',
      clipId: clip.id,
      sceneId: liveSceneClip.sceneId,
      reason: !clipValid
        ? 'SceneClipV1 failed v1 validation'
        : sceneDoc === undefined
          ? 'SceneDocumentV1 not found'
          : 'SceneDocumentV1 failed v1 validation',
    };
  }

  if (hasValidBakedSceneImageAsset(asset)) {
    return {
      kind: 'legacy-baked-image',
      clipId: clip.id,
      ...(legacySceneId === undefined ? {} : { sceneId: legacySceneId }),
      assetId: asset!.id,
      ...(objectId === undefined ? {} : { objectId }),
    };
  }

  return {
    kind: 'broken',
    clipId: clip.id,
    ...(legacySceneId === undefined ? {} : { sceneId: legacySceneId }),
    reason: 'Missing valid SceneClipV1/SceneDocumentV1 and missing fallback baked image asset',
  };
}

/**
 * Validates every `scene3d` / `SceneClipV1` binding referenced by active timeline clips
 * (or authored in `project.sceneClips`), failing closed with `Scene3DBindingError` on broken bindings.
 */
export function assertScene3dBindingsValid(
  project: Pick<
    JoyProjectV1,
    | 'assets'
    | 'visualObjects'
    | 'pluginData'
    | 'sceneClips'
    | 'sceneDocuments'
    | 'timelineTrackDeck'
  >,
  timeline: Pick<SpikeProject, 'compositions'>,
  flattenedClips: readonly Scene3dBindingClipRef[],
): ReadonlyMap<string, Scene3dBindingClassification> {
  const kinds = readTimelineElementKindMap(project);
  const classifications = new Map<string, Scene3dBindingClassification>();
  const checkedIds = new Set<string>();

  for (const clip of flattenedClips) {
    checkedIds.add(clip.id);
    if (clip.isTrackHidden === true) continue;
    const result = classifyScene3dClipBinding(clip, project, kinds);
    classifications.set(clip.id, result);
    if (result.kind === 'broken') {
      throw new Scene3DBindingError(result.clipId, result.sceneId, result.reason);
    }
  }

  for (const [clipId, sceneClip] of Object.entries(project.sceneClips ?? {})) {
    if (checkedIds.has(clipId)) continue;
    const comp = timeline.compositions[sceneClip.compositionId];
    const track = comp?.tracks.find((entry) => entry.id === sceneClip.trackId);
    const deckRow = project.timelineTrackDeck?.rows.find(
      (row) => row.compositionId === sceneClip.compositionId && row.trackId === sceneClip.trackId,
    );
    const trackDisabled = track?.enabled === false || deckRow?.enabled === false;
    if (trackDisabled) continue;
    const result = classifyScene3dClipBinding({ id: clipId }, project, kinds);
    classifications.set(clipId, result);
    if (result.kind === 'broken') {
      throw new Scene3DBindingError(result.clipId, result.sceneId, result.reason);
    }
  }

  return classifications;
}

/**
 * Visual media accepted by the browser export pipeline before it is decoded.
 * Image assets cover both stills and animated formats such as GIF/WebP/APNG.
 * Synthetic live-3D scene assets are excluded when `asset` is provided because
 * they are rendered through `scene-frame-surface` rather than image decoding.
 */
export function isExportVisualTimelineClip(
  elementKind: TimelineElementKind,
  assetKind: AssetRecordV1['kind'] | undefined,
  asset?: AssetRecordV1,
): boolean {
  if (elementKind === 'scene3d' && isSyntheticScene3dAssetRecord(asset)) {
    return false;
  }
  return (
    !isControlTimelineElement(elementKind) &&
    elementKind !== 'html-scene' &&
    elementKind !== 'audio' &&
    (assetKind === undefined || assetKind === 'video' || assetKind === 'image')
  );
}

/**
 * Media that establishes the exported program's end time. Controller layers
 * (captions, effects, filters, motion, and adjustments) can outlive authored
 * media so they must not silently pad a short edit with blank frames. Audio and
 * live 3D SceneClip entries still contribute program content duration even when
 * not decoded as generic image/video files.
 */
export function isExportDurationTimelineClip(
  elementKind: TimelineElementKind,
  assetKind: AssetRecordV1['kind'] | undefined,
  asset?: AssetRecordV1,
  hasLiveSceneClip = false,
): boolean {
  return (
    isExportVisualTimelineClip(elementKind, assetKind, asset) ||
    (elementKind === 'scene3d' && assetKind !== 'lut') ||
    hasLiveSceneClip ||
    elementKind === 'text' ||
    elementKind === 'html-scene' ||
    elementKind === 'audio' ||
    assetKind === 'audio'
  );
}

/**
 * A prepared export record can be rendered from a detached video, a decoded
 * still image, or a decoded animated-image source. Keep this predicate shared
 * so image media is not accidentally filtered out before captureExportClip().
 */
export interface PreparedExportMediaLike {
  readonly [key: string]: unknown;
  readonly video?: unknown;
  readonly frameSource?: unknown;
  readonly stillFrame?: unknown;
  readonly animatedFrameSource?: unknown;
}

export function hasRenderableExportMedia(media: PreparedExportMediaLike): boolean {
  return (
    media.video !== undefined ||
    media.frameSource !== undefined ||
    media.stillFrame !== undefined ||
    media.animatedFrameSource !== undefined
  );
}

export interface ExportVisualClipLike {
  readonly id: string;
  readonly startUs: number;
  readonly durationUs: number;
  readonly isTrackHidden?: true;
}

/**
 * Resolve the prepared visual that owns the export frame at `timeUs`.
 *
 * Preview playback deliberately resolves only HTML-video media. Export also
 * pre-decodes still and animated images, so reusing the preview resolver would
 * silently skip that deterministic image source and fall back to a cache owned
 * by the monitor. Stable priority preserves timeline order for equal layers.
 */
export function activePreparedExportClipAt<T extends ExportVisualClipLike>(
  clips: readonly T[],
  timeUs: number,
  mediaByKey: ReadonlyMap<string, PreparedExportMediaLike>,
  priorityForClip: (clip: T) => number = () => 0,
  keyForClip: (clip: T) => string = (clip) => clip.id,
): T | undefined {
  return activePreparedExportClipsAt(clips, timeUs, mediaByKey, priorityForClip, keyForClip)[0];
}

/** Every simultaneous visual is needed for transforms, opacity and transitions. */
export function activePreparedExportClipsAt<T extends ExportVisualClipLike>(
  clips: readonly T[],
  timeUs: number,
  mediaByKey: ReadonlyMap<string, PreparedExportMediaLike>,
  priorityForClip: (clip: T) => number = () => 0,
  keyForClip: (clip: T) => string = (clip) => clip.id,
): readonly T[] {
  return clips
    .filter(
      (clip) =>
        clip.isTrackHidden !== true &&
        timeUs >= clip.startUs &&
        timeUs < clip.startUs + clip.durationUs &&
        hasRenderableExportMedia(mediaByKey.get(keyForClip(clip)) ?? {}),
    )
    .sort((left, right) => priorityForClip(left) - priorityForClip(right));
}

/** Returns unavailable custom LUT references so export can warn before rendering. */
export function missingColorLutExportDependencies(project: JoyProjectV1): readonly string[] {
  const missing = new Set<string>();
  const inspectGrade = (grade: JoyProjectV1['colorGrade']) => {
    if (!isColorGradeV2(grade) || grade.lut === undefined) return;
    const reference = colorLutReferenceIdentity(grade.lut);
    if (!isColorLutReferenceAvailable(reference, project.assets))
      missing.add(reference.assetId ?? 'custom LUT');
  };
  inspectGrade(project.colorGrade);
  for (const grade of Object.values(project.clipColorGrades ?? {})) inspectGrade(grade);
  for (const animation of Object.values(project.propertyAnimations ?? {})) {
    if (
      (animation.binding.ownerKind !== 'color-output' &&
        animation.binding.ownerKind !== 'color-clip') ||
      animation.binding.propertyId !== 'lut.reference' ||
      animation.value.kind !== 'string'
    )
      continue;
    for (const key of animation.value.keys) {
      if (typeof key.value !== 'string') {
        missing.add('invalid LUT hold key');
        continue;
      }
      const reference = decodeColorLutReference(key.value);
      if (reference === undefined || !isColorLutReferenceAvailable(reference, project.assets))
        missing.add(reference?.assetId ?? key.value);
    }
  }
  return [...missing].sort();
}
