import type {
  JoyProjectV1,
  SpikeProject,
  VisualObjectV1,
  JsonValue,
  SceneDocumentV1,
} from '@joy-media/project-schema';
import type { CommandTransaction } from '@joy-media/commands';
import {
  decodeColorLutReference,
  rational,
  validateSceneDocumentV1,
  validateUniversalTimelineDocument,
  type Rational,
  type VideoClip,
} from '@joy-media/project-schema';
import { AnimationMixer, type AnimationClip, type Object3D } from 'three';
import {
  bindClipToObject,
  CLIP_OBJECTS_PLUGIN_KEY,
  IMAGE_MATTE_PLUGIN_KEY,
  readClipObjectIdsMap,
} from './sticker-bindings.js';
import {
  TIMELINE_ELEMENT_KIND_PLUGIN_KEY,
  withTimelineElementKinds,
} from './timeline-element-kind.js';
import { upsertUniversalTimelineBinding } from './universal-placement.js';
import type { EditorSession } from './editor-session.js';
import type {
  OpfsOriginalAssetCache,
  OriginalAssetDescriptor,
} from './opfs-original-asset-cache.js';
import type { StickerImageCache } from './sticker-image-cache.js';
import { sha256OfBlob } from './blob-sha256.js';

export const THREE_D_PLUGIN_KEY = 'joy.3d.v1';
export const THREE_D_CLIP_SCENES_PLUGIN_KEY = 'joy.3d.clipScenes.v1';

/**
 * An isolated, absolute-time sampler for a scene's looping animations. The
 * existing timeline still displays an image; a live renderer must own and
 * dispose this sampler and render the root after a successful seek.
 */
export function createThreeDSceneStepper(root: Object3D, animations: readonly AnimationClip[]) {
  const mixer = new AnimationMixer(root);
  const actions = animations.map((animation) => mixer.clipAction(animation));
  return {
    seek(clip: VideoClip, frameIndex: number, frameRate: Rational): boolean {
      rational(frameRate.num, frameRate.den);
      for (const [label, value] of Object.entries({
        frameIndex,
        startUs: clip.startUs,
        durationUs: clip.durationUs,
        sourceInUs: clip.sourceInUs,
      })) {
        if (!Number.isSafeInteger(value) || value < 0) throw new RangeError(`Invalid ${label}`);
      }
      if (clip.durationUs === 0 || !Number.isSafeInteger(clip.startUs + clip.durationUs)) {
        throw new RangeError('Invalid clip range');
      }
      if (
        (clip.playbackRate !== undefined && clip.playbackRate !== 1) ||
        clip.reversed ||
        clip.timeRemap !== undefined
      ) {
        throw new RangeError('Scene stepping supports only forward 1x clips');
      }
      // Compare exact rational sequence time with the end-exclusive clip range.
      const den = BigInt(frameRate.num);
      const sequenceUsNumerator = BigInt(frameIndex) * 1_000_000n * BigInt(frameRate.den);
      const start = BigInt(clip.startUs) * den;
      const end = BigInt(clip.startUs + clip.durationUs) * den;
      if (sequenceUsNumerator < start || sequenceUsNumerator >= end) return false;
      const sourceUsNumerator = sequenceUsNumerator - start + BigInt(clip.sourceInUs) * den;
      const seconds = Number(sourceUsNumerator) / Number(den) / 1_000_000;
      // Reset action state as well as mixer time, so seeks after loops are independent.
      actions.forEach((action) => action.reset().play());
      mixer.setTime(seconds);
      return true;
    },
    dispose(): void {
      mixer.stopAllAction();
      mixer.uncacheRoot(root);
    },
  };
}

function pluginRecord(value: unknown): Record<string, JsonValue> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, JsonValue>)
    : {};
}

function isSceneId(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.trim().length > 0 &&
    value.length <= 256 &&
    !/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(value)
  );
}

export interface ThreeDSceneStateV1 {
  readonly version: 1;
  readonly sceneId: string;
  readonly sourceRefs: readonly string[];
  readonly camera: {
    readonly position: readonly [number, number, number];
    readonly target: readonly [number, number, number];
  };
  readonly model: {
    readonly position: readonly [number, number, number];
    readonly rotation: readonly [number, number, number];
    readonly scale: readonly [number, number, number];
  };
  readonly light: { readonly intensity: number; readonly color: string };
  readonly material: { readonly colors: readonly string[] };
}

export function readThreeDSceneState(
  project: Pick<JoyProjectV1, 'pluginData'>,
  sceneId: string,
): ThreeDSceneStateV1 | undefined {
  if (!isSceneId(sceneId)) return undefined;
  const scenes = pluginRecord(project.pluginData[THREE_D_PLUGIN_KEY]);
  if (!Object.hasOwn(scenes, sceneId)) return undefined;
  const value = scenes[sceneId];
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;
  return isThreeDSceneState(value, sceneId) ? (value as unknown as ThreeDSceneStateV1) : undefined;
}

export function readThreeDSceneStates(
  project: Pick<JoyProjectV1, 'pluginData'>,
): readonly ThreeDSceneStateV1[] {
  return Object.values(pluginRecord(project.pluginData[THREE_D_PLUGIN_KEY]))
    .filter((value): value is JsonValue => isThreeDSceneState(value))
    .map((value) => value as unknown as ThreeDSceneStateV1);
}

/** Only an explicit clip binding may select a scene; the legacy fallback needs one candidate. */
export function resolveThreeDSceneForSelection(
  project: Pick<JoyProjectV1, 'pluginData'>,
  selectedClipIds: readonly string[],
): ThreeDSceneStateV1 | undefined {
  const rawBindings = project.pluginData[THREE_D_CLIP_SCENES_PLUGIN_KEY];
  if (
    rawBindings !== undefined &&
    (rawBindings === null || typeof rawBindings !== 'object' || Array.isArray(rawBindings))
  ) {
    return undefined;
  }
  if (selectedClipIds.length === 1) {
    const bindings = pluginRecord(rawBindings);
    const clipId = selectedClipIds[0]!;
    if (!Object.hasOwn(bindings, clipId)) return undefined;
    const sceneId = bindings[clipId];
    return isSceneId(sceneId) ? readThreeDSceneState(project, sceneId) : undefined;
  }
  if (selectedClipIds.length !== 0) return undefined;
  const sceneIds = Object.keys(pluginRecord(project.pluginData[THREE_D_PLUGIN_KEY]));
  return sceneIds.length === 1 ? readThreeDSceneState(project, sceneIds[0]!) : undefined;
}

function isTuple3(value: unknown): value is readonly [number, number, number] {
  return (
    Array.isArray(value) &&
    value.length === 3 &&
    value.every((entry) => typeof entry === 'number' && Number.isFinite(entry))
  );
}

function isThreeDSceneState(value: JsonValue, sceneId?: string): boolean {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const candidate = value as Partial<ThreeDSceneStateV1>;
  return (
    candidate.version === 1 &&
    isSceneId(candidate.sceneId) &&
    (sceneId === undefined || candidate.sceneId === sceneId) &&
    Array.isArray(candidate.sourceRefs) &&
    candidate.sourceRefs.every((ref) => typeof ref === 'string') &&
    typeof candidate.camera === 'object' &&
    candidate.camera !== null &&
    isTuple3(candidate.camera.position) &&
    isTuple3(candidate.camera.target) &&
    typeof candidate.model === 'object' &&
    candidate.model !== null &&
    isTuple3(candidate.model.position) &&
    isTuple3(candidate.model.rotation) &&
    isTuple3(candidate.model.scale) &&
    typeof candidate.light === 'object' &&
    candidate.light !== null &&
    typeof candidate.light.intensity === 'number' &&
    Number.isFinite(candidate.light.intensity) &&
    typeof candidate.light.color === 'string' &&
    typeof candidate.material === 'object' &&
    candidate.material !== null &&
    Array.isArray(candidate.material.colors) &&
    candidate.material.colors.every((color) => typeof color === 'string')
  );
}

export interface ThreeDRenderLayerInsertion {
  readonly label: string;
  readonly clipId: string;
  readonly objectId: string;
  readonly timeline: CommandTransaction;
  readonly project: JoyProjectV1;
}

type ThreeDRenderLayerInput = {
  readonly timeline: SpikeProject;
  readonly project: JoyProjectV1;
  readonly playheadUs: number;
  readonly token: string;
  readonly asset: {
    readonly assetId: string;
    readonly displayName: string;
    readonly bytes: number;
    readonly mimeType: string;
    readonly sha256?: string;
    readonly scene?: ThreeDSceneStateV1;
    readonly sceneDocument?: SceneDocumentV1;
    readonly sourceClipId?: string;
  };
};

/** Add remains an insertion. A PNG-backed edit forks the authored scene so the
 * source clip keeps its original editable state as well as its original PNG. */
function resolveThreeDRenderSnapshot({
  timeline,
  project,
  token,
  asset,
}: Pick<ThreeDRenderLayerInput, 'timeline' | 'project' | 'token' | 'asset'>): {
  readonly sceneId: string;
  readonly sceneDocument?: SceneDocumentV1;
} {
  const sourceId = asset.scene?.sceneId ?? 'scene-' + token;
  const document = asset.sceneDocument;
  if (document !== undefined && (document.id !== sourceId || !validateSceneDocumentV1(document)))
    throw new Error('The authored 3D scene is invalid.');
  if (asset.sourceClipId === undefined) {
    return { sceneId: sourceId, ...(document === undefined ? {} : { sceneDocument: document }) };
  }

  const clipId = asset.sourceClipId;
  const saved = resolveThreeDSceneForSelection(project, [clipId]);
  const authored = project.sceneDocuments?.[sourceId];
  const objectIds = readClipObjectIdsMap(project)[clipId];
  const object = objectIds?.length === 1 ? project.visualObjects[objectIds[0]!] : undefined;
  const clips = Object.values(timeline.compositions).flatMap((composition) =>
    composition.tracks.flatMap((track) => track.clips.filter((clip) => clip.id === clipId)),
  );
  if (
    document === undefined ||
    authored?.id !== sourceId ||
    !validateSceneDocumentV1(authored) ||
    saved?.sceneId !== sourceId ||
    project.sceneClips?.[clipId] !== undefined ||
    object?.kind !== 'image' ||
    object.assetId === undefined ||
    project.assets[object.assetId]?.kind !== 'image' ||
    clips.length !== 1 ||
    clips[0]?.kind !== 'video' ||
    clips[0].assetId !== object.assetId
  ) {
    throw new Error('The selected 3D render no longer has the same authored image binding.');
  }
  const sceneId = 'scene-' + token;
  if (!isSceneId(sceneId) || Object.hasOwn(project.sceneDocuments ?? {}, sceneId))
    throw new Error('Could not allocate a new 3D scene ID. Try adding the render again.');
  return { sceneId, sceneDocument: { ...document, id: sceneId } };
}

function assertThreeDRenderLayerAvailable({
  timeline,
  project,
  token,
  asset,
}: ThreeDRenderLayerInput): ReturnType<typeof resolveThreeDRenderSnapshot> {
  const composition = timeline.compositions[timeline.rootCompositionId];
  if (composition === undefined || composition.durationUs <= 0) {
    throw new Error('The main timeline is unavailable.');
  }
  const savedScenes = project.pluginData[THREE_D_PLUGIN_KEY];
  if (
    savedScenes !== undefined &&
    (savedScenes === null || typeof savedScenes !== 'object' || Array.isArray(savedScenes))
  ) {
    throw new Error(
      '3D scene data has an unsupported format. Open another project or restore a compatible copy.',
    );
  }
  const sourceId = asset.scene?.sceneId ?? 'scene-' + token;
  if (
    !isSceneId(sourceId) ||
    (asset.scene !== undefined &&
      !isThreeDSceneState(asset.scene as unknown as JsonValue, sourceId))
  ) {
    throw new Error('The 3D scene data is invalid. Import the model again.');
  }
  const snapshot = resolveThreeDRenderSnapshot({ timeline, project, token, asset });
  const { sceneId } = snapshot;
  const savedSceneEntries = pluginRecord(savedScenes);
  if (
    Object.prototype.hasOwnProperty.call(savedSceneEntries, sceneId) ||
    Object.values(savedSceneEntries).some((value) => pluginRecord(value).sceneId === sceneId)
  ) {
    throw new Error(
      'This 3D scene is already in the project. Import the model again to add a separate render.',
    );
  }
  if (Object.prototype.hasOwnProperty.call(project.assets, asset.assetId)) {
    throw new Error('This 3D render media ID already exists. Try adding the render again.');
  }
  assertNoMatteOrLutAssetReference(project, asset.assetId);
  const objectId = `scene3d-${token}`;
  const clipId = `clip-${objectId}`;
  const trackId = `3D-${token}`;
  for (const key of [
    CLIP_OBJECTS_PLUGIN_KEY,
    TIMELINE_ELEMENT_KIND_PLUGIN_KEY,
    THREE_D_CLIP_SCENES_PLUGIN_KEY,
  ]) {
    const value = project.pluginData[key];
    if (
      value !== undefined &&
      (value === null || typeof value !== 'object' || Array.isArray(value))
    ) {
      throw new Error(
        'Timeline binding data has an unsupported format. Open another project or restore a compatible copy.',
      );
    }
    if (Object.prototype.hasOwnProperty.call(pluginRecord(value), clipId)) {
      throw new Error('This 3D layer ID already exists. Try adding the render again.');
    }
  }
  if (
    project.universalTimeline !== undefined &&
    validateUniversalTimelineDocument(project.universalTimeline).length > 0
  ) {
    throw new Error(
      'Timeline binding data has an unsupported format. Open another project or restore a compatible copy.',
    );
  }
  if (
    Object.prototype.hasOwnProperty.call(project.visualObjects, objectId) ||
    project.universalTimeline?.items.some((item) => item.id === clipId) ||
    Object.values(timeline.compositions).some((entry) =>
      entry.tracks.some(
        (track) => track.id === trackId || track.clips.some((clip) => clip.id === clipId),
      ),
    )
  ) {
    throw new Error('This 3D layer ID already exists. Try adding the render again.');
  }
  return snapshot;
}

/** Never replace an original, including one belonging to another project. */
export async function writeThreeDRenderOriginal(
  cache: Pick<OpfsOriginalAssetCache, 'supportsGuardedWrite' | 'putIfAbsent'>,
  descriptor: OriginalAssetDescriptor,
  blob: Blob,
): Promise<void> {
  if (!cache.supportsGuardedWrite()) {
    throw new Error('Safe 3D render storage is unavailable. Enable local storage and try again.');
  }
  if (!(await cache.putIfAbsent(descriptor, blob))) {
    throw new Error('This 3D render media ID already exists. Try adding the render again.');
  }
}

export function claimThreeDRenderMemory(
  cache: Pick<StickerImageCache, 'hasBlob' | 'rememberBlob'>,
  assetId: string,
  blob: Blob,
): void {
  if (cache.hasBlob(assetId)) {
    throw new Error('This 3D render media ID already exists. Try adding the render again.');
  }
  cache.rememberBlob(assetId, blob);
}

type ThreeDRenderSaveSession = Pick<
  EditorSession,
  'projectRevisionId' | 'timelineProject' | 'visualProject' | 'dispatchCompound'
>;

type ThreeDRenderSaveTarget = {
  readonly clipId: string;
  readonly objectId: string;
  readonly scene: ThreeDSceneStateV1;
  readonly compositionId: string;
  readonly trackId: string;
};

/** Resolve only an explicit, unshared image-backed binding that can be edited in place. */
function threeDRenderSaveTarget(
  timeline: SpikeProject,
  project: JoyProjectV1,
  selected: readonly string[],
): ThreeDRenderSaveTarget {
  if (selected.length !== 1) throw new Error('Select one bound 3D layer to save.');
  const clipId = selected[0]!;
  const scene = resolveThreeDSceneForSelection(project, selected);
  const rawObjects = project.pluginData[CLIP_OBJECTS_PLUGIN_KEY];
  const objectBindings = pluginRecord(rawObjects);
  const sceneBindings = pluginRecord(project.pluginData[THREE_D_CLIP_SCENES_PLUGIN_KEY]);
  // Unknown binding shapes could refer to this target; filtering them would hide sharing.
  if (
    Object.values(objectBindings).some((value) => typeof value !== 'string' || !value.trim()) ||
    Object.values(sceneBindings).some((value) => !isSceneId(value))
  ) {
    throw new Error('The 3D layer has ambiguous or unsupported timeline bindings.');
  }
  const objectId = Object.hasOwn(objectBindings, clipId) ? objectBindings[clipId] : undefined;
  if (scene === undefined || typeof objectId !== 'string' || objectId.length === 0)
    throw new Error('The selected 3D layer has no supported explicit binding.');
  if (scene.sourceRefs.length === 0 || scene.sourceRefs.some((ref) => ref.trim().length === 0))
    throw new Error('The selected 3D scene has no restorable source identity.');
  const object = Object.hasOwn(project.visualObjects, objectId)
    ? project.visualObjects[objectId]
    : undefined;
  const matches = Object.values(timeline.compositions).flatMap((composition) =>
    composition.tracks.flatMap((track) =>
      track.clips
        .filter((clip) => clip.id === clipId)
        .map((clip) => ({ composition, track, clip })),
    ),
  );
  const match = matches[0];
  if (matches.length !== 1 || match === undefined)
    throw new Error('The selected 3D layer has no unique timeline clip.');
  if (
    match.track.locked === true ||
    project.timelineTrackDeck?.rows.some(
      (row) =>
        row.compositionId === match.composition.id && row.trackId === match.track.id && row.locked,
    ) ||
    match.clip.kind !== 'video' ||
    object?.kind !== 'image' ||
    object.id !== objectId ||
    typeof object.assetId !== 'string' ||
    match.clip.assetId !== object.assetId ||
    project.assets[object.assetId]?.kind !== 'image'
  ) {
    throw new Error('The selected 3D layer is locked or its image binding is inconsistent.');
  }
  const scenes = pluginRecord(project.pluginData[THREE_D_PLUGIN_KEY]);
  const clipObjects = readClipObjectIdsMap(project);
  const selectedObjects = clipObjects[clipId];
  if (selectedObjects?.length !== 1 || selectedObjects[0] !== objectId) {
    throw new Error('The selected 3D layer has ambiguous image bindings.');
  }
  if (
    Object.entries(sceneBindings).some(([id, value]) => id !== clipId && value === scene.sceneId) ||
    Object.entries(scenes).some(
      ([id, value]) => id !== scene.sceneId && pluginRecord(value).sceneId === scene.sceneId,
    ) ||
    // Read raw entries too: the compatibility reader can filter special keys.
    Object.entries(objectBindings).some(([id, value]) => id !== clipId && value === objectId) ||
    Object.entries(clipObjects).some(([id, objects]) => id !== clipId && objects.includes(objectId))
  ) {
    throw new Error('This 3D scene or image object is shared with another layer.');
  }
  const universal = project.universalTimeline;
  if (universal === undefined || validateUniversalTimelineDocument(universal).length > 0)
    throw new Error('The selected 3D layer has no supported timeline binding.');
  const item = universal.items.find((entry) => entry.id === clipId);
  if (
    item === undefined ||
    item.compositionId !== match.composition.id ||
    item.trackId !== match.track.id ||
    item.elementKind !== 'image' ||
    item.source.kind !== 'object' ||
    item.source.id !== objectId
  ) {
    throw new Error('The selected 3D layer has an inconsistent timeline binding.');
  }
  if (
    universal.items.some(
      (entry) =>
        entry.id !== clipId && entry.source.kind === 'object' && entry.source.id === objectId,
    )
  ) {
    throw new Error('This 3D image object is shared with another layer.');
  }
  // This prerequisite updates the Spike clip and object-backed universal item.
  // A second authored clip projection needs its own coordinated update first.
  if (
    Object.values(project.compositions).some((composition) =>
      composition.tracks.some((track) => track.clips.some((clip) => clip.id === clipId)),
    )
  ) {
    throw new Error('The selected 3D layer has an additional clip projection.');
  }
  return { clipId, objectId, scene, compositionId: match.composition.id, trackId: match.track.id };
}

/** Reserve dangling matte and LUT IDs; refuse unsupported reference shapes. */
function assertNoMatteOrLutAssetReference(project: JoyProjectV1, id: string): void {
  const record = (value: unknown): Record<string, unknown> | undefined =>
    value !== null && typeof value === 'object' && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : undefined;
  const unsupported = (): never => {
    throw new Error('The project has unsupported matte or LUT references.');
  };
  const collision = (): never => {
    throw new Error('This 3D render media ID already exists. Try again with a different ID.');
  };

  const matte = project.pluginData[IMAGE_MATTE_PLUGIN_KEY];
  if (matte !== undefined) {
    const entries = record(matte);
    if (entries === undefined) unsupported();
    for (const reference of Object.values(entries!)) {
      if (typeof reference !== 'string' || reference.length === 0) unsupported();
      if (reference === id) collision();
    }
  }

  const checkGrade = (value: unknown): void => {
    if (value === undefined) return;
    const grade = record(value);
    if (grade === undefined) unsupported();
    const rawLut = grade!.lut;
    if (rawLut === undefined) return;
    const lut = record(rawLut);
    if (grade!.version !== 2 || lut === undefined) unsupported();
    const assetId = lut!.assetId;
    if (assetId !== undefined && (typeof assetId !== 'string' || assetId.length === 0))
      unsupported();
    if (assetId === id) collision();
  };
  checkGrade(project.colorGrade);
  if (project.clipColorGrades !== undefined) {
    const grades = record(project.clipColorGrades);
    if (grades === undefined) unsupported();
    for (const grade of Object.values(grades!)) checkGrade(grade);
  }

  if (project.propertyAnimations !== undefined) {
    const animations = record(project.propertyAnimations);
    if (animations === undefined) unsupported();
    for (const value of Object.values(animations!)) {
      const animation = record(value);
      const binding = record(animation?.binding);
      if (binding === undefined || typeof binding.propertyId !== 'string') unsupported();
      if (binding!.propertyId !== 'lut.reference') continue;
      const animationValue = record(animation?.value);
      if (animationValue?.kind !== 'string' || !Array.isArray(animationValue.keys)) unsupported();
      for (const key of animationValue!.keys as unknown[]) {
        const encoded = record(key)?.value;
        if (typeof encoded !== 'string') unsupported();
        const reference = decodeColorLutReference(encoded as string);
        if (reference === undefined) unsupported();
        if (reference!.assetId === id) collision();
      }
    }
  }
}

function assertFreshThreeDAssetId(timeline: SpikeProject, project: JoyProjectV1, id: string): void {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(id))
    throw new Error('The 3D render media ID is invalid.');
  assertNoMatteOrLutAssetReference(project, id);
  if (
    Object.hasOwn(project.assets, id) ||
    Object.values(project.visualObjects).some((object) => object.assetId === id) ||
    Object.values(timeline.compositions).some((composition) =>
      composition.tracks.some((track) =>
        track.clips.some((clip) => clip.kind === 'video' && clip.assetId === id),
      ),
    ) ||
    Object.values(project.compositions).some((composition) =>
      composition.tracks.some((track) =>
        track.clips.some((clip) => clip.kind === 'video' && clip.assetId === id),
      ),
    ) ||
    Object.values(project.audio?.clips ?? {}).some((clip) => clip.sourceAssetId === id) ||
    project.universalTimeline?.items.some(
      (item) => item.source.kind === 'asset' && item.source.id === id,
    )
  ) {
    throw new Error('This 3D render media ID already exists. Try saving again.');
  }
}

/**
 * Capture this fence before the asynchronous canvas capture. Guarded OPFS writes do not
 * prove the original store is authoritative for a project; that proof is still required
 * before wiring this prerequisite to a viewer or native-folder publication.
 */
export function prepareThreeDRenderLayerSave({
  session,
  selectedClipIds,
  ownerIsCurrent,
}: {
  readonly session: ThreeDRenderSaveSession;
  readonly selectedClipIds: () => readonly string[];
  readonly ownerIsCurrent: () => boolean;
}): {
  readonly save: (options: {
    readonly asset: {
      readonly assetId: string;
      readonly displayName: string;
      readonly blob: Blob;
      readonly scene: ThreeDSceneStateV1;
    };
    readonly cache: Pick<OpfsOriginalAssetCache, 'supportsGuardedWrite' | 'putIfAbsent'>;
    readonly imageCache: Pick<StickerImageCache, 'hasBlob' | 'rememberBlob'>;
  }) => Promise<void>;
} {
  if (!ownerIsCurrent()) throw new Error('The 3D project is no longer active.');
  const revision = session.projectRevisionId;
  const visualSnapshot = JSON.stringify(session.visualProject);
  const timelineSnapshot = JSON.stringify(session.timelineProject);
  const target = threeDRenderSaveTarget(
    session.timelineProject,
    session.visualProject,
    selectedClipIds(),
  );

  const assertCurrent = () => {
    if (
      !ownerIsCurrent() ||
      session.projectRevisionId !== revision ||
      JSON.stringify(session.visualProject) !== visualSnapshot ||
      JSON.stringify(session.timelineProject) !== timelineSnapshot
    )
      throw new Error('The project changed while saving the 3D render.');
    const current = threeDRenderSaveTarget(
      session.timelineProject,
      session.visualProject,
      selectedClipIds(),
    );
    if (
      current.clipId !== target.clipId ||
      current.objectId !== target.objectId ||
      current.scene.sceneId !== target.scene.sceneId ||
      current.compositionId !== target.compositionId ||
      current.trackId !== target.trackId
    )
      throw new Error('The selected 3D layer changed while saving.');
  };

  return {
    async save({ asset, cache, imageCache }) {
      assertCurrent();
      const { assetId, displayName, blob } = asset;
      if (
        blob.size < 1 ||
        blob.type !== 'image/png' ||
        !displayName.trim() ||
        displayName.length > 255 ||
        /[\\/]/.test(displayName)
      ) {
        throw new Error('The new 3D render is invalid.');
      }
      if (!isThreeDSceneState(asset.scene as unknown as JsonValue, target.scene.sceneId))
        throw new Error('The edited 3D scene or its source identity is invalid.');
      // Copy the captured edit before the first await so later viewer changes cannot alter it.
      const editedScene = JSON.parse(JSON.stringify(asset.scene)) as ThreeDSceneStateV1;
      if (JSON.stringify(editedScene.sourceRefs) !== JSON.stringify(target.scene.sourceRefs))
        throw new Error('The edited scene source identity changed; import it as a new scene.');
      // A changed flat palette cannot yet be bound to durable material identities.
      // Keep refusing differences until that mapping is verified for saving.
      if (
        JSON.stringify(editedScene.material.colors) !== JSON.stringify(target.scene.material.colors)
      )
        throw new Error('Saving changed 3D material colors is not available yet.');
      assertFreshThreeDAssetId(session.timelineProject, session.visualProject, assetId);
      if (imageCache.hasBlob(assetId))
        throw new Error('This 3D render media ID already exists. Try saving again.');
      const sha256 = await sha256OfBlob(blob);
      assertCurrent();
      assertFreshThreeDAssetId(session.timelineProject, session.visualProject, assetId);
      if (imageCache.hasBlob(assetId))
        throw new Error('This 3D render media ID already exists. Try saving again.');
      await writeThreeDRenderOriginal(
        cache,
        {
          assetId,
          sha256,
          bytes: blob.size,
          mimeType: 'image/png',
        },
        blob,
      );

      let dispatchStarted = false;
      try {
        assertCurrent();
        assertFreshThreeDAssetId(session.timelineProject, session.visualProject, assetId);
        const project = session.visualProject;
        const originalScene = target.scene;
        const nextScene = {
          ...originalScene,
          camera: {
            ...originalScene.camera,
            position: editedScene.camera.position,
            target: editedScene.camera.target,
          },
          model: {
            ...originalScene.model,
            position: editedScene.model.position,
            rotation: editedScene.model.rotation,
            scale: editedScene.model.scale,
          },
          light: {
            ...originalScene.light,
            intensity: editedScene.light.intensity,
            color: editedScene.light.color,
          },
          material: { ...originalScene.material, colors: editedScene.material.colors },
          // The source allocation and scene identity are not replaceable by an edit.
          sceneId: originalScene.sceneId,
          sourceRefs: originalScene.sourceRefs,
        };
        const object = project.visualObjects[target.objectId]!;
        if (object.kind !== 'image') throw new Error('The 3D image object changed.');
        const nextProject: JoyProjectV1 = {
          ...project,
          updatedAt: new Date().toISOString(),
          assets: {
            ...project.assets,
            [assetId]: {
              id: assetId,
              kind: 'image',
              displayName,
              sha256,
              bytes: blob.size,
              descriptor: { mimeType: 'image/png' },
            },
          },
          visualObjects: { ...project.visualObjects, [target.objectId]: { ...object, assetId } },
          pluginData: {
            ...project.pluginData,
            [THREE_D_PLUGIN_KEY]: {
              ...pluginRecord(project.pluginData[THREE_D_PLUGIN_KEY]),
              [target.scene.sceneId]: nextScene as unknown as JsonValue,
            },
          },
        };
        const label = `Save 3D scene ${displayName}`;
        claimThreeDRenderMemory(imageCache, assetId, blob);
        dispatchStarted = true;
        session.dispatchCompound(label, {
          expectedVisualProject: JSON.parse(visualSnapshot) as JoyProjectV1,
          document: nextProject,
          timeline: {
            label,
            commands: [
              {
                type: 'timeline.setClipAsset',
                payload: {
                  compositionId: target.compositionId,
                  trackId: target.trackId,
                  clipId: target.clipId,
                  assetId,
                },
              },
            ],
          },
        });
      } catch (reason) {
        const detail = reason instanceof Error ? reason.message : String(reason);
        throw new Error(
          dispatchStarted
            ? `${detail} Render ${assetId} retained; check project recovery before retrying.`
            : `${detail} Render ${assetId} retained unattached.`,
        );
      }
    },
  };
}

/** Preflight before media persistence and recheck against the current document before dispatch. */
export async function addThreeDRenderLayer({
  session,
  playheadUs,
  token,
  asset,
  persist,
  beforeDispatch,
}: {
  readonly session: Pick<EditorSession, 'timelineProject' | 'visualProject' | 'dispatchCompound'>;
  readonly playheadUs: number;
  readonly token: string;
  readonly asset: ThreeDRenderLayerInput['asset'];
  readonly persist: () => Promise<{ readonly sha256: string }>;
  readonly beforeDispatch?: () => void;
}): Promise<ThreeDRenderLayerInsertion> {
  assertThreeDRenderLayerAvailable({
    timeline: session.timelineProject,
    project: session.visualProject,
    playheadUs,
    token,
    asset,
  });
  const persisted = await persist();
  const currentProject = session.visualProject;
  const insertion = buildThreeDRenderLayerInsertion({
    timeline: session.timelineProject,
    project: currentProject,
    playheadUs,
    token,
    asset: { ...asset, sha256: persisted.sha256 },
  });
  beforeDispatch?.();
  session.dispatchCompound(insertion.label, {
    expectedVisualProject: currentProject,
    timeline: insertion.timeline,
    document: insertion.project,
  });
  return insertion;
}

/** Build one undoable image-backed 3D render layer at the current playhead. */
export function buildThreeDRenderLayerInsertion({
  timeline,
  project,
  playheadUs,
  token,
  asset,
}: ThreeDRenderLayerInput): ThreeDRenderLayerInsertion {
  const { sceneId, sceneDocument } = assertThreeDRenderLayerAvailable({
    timeline,
    project,
    playheadUs,
    token,
    asset,
  });
  const composition = timeline.compositions[timeline.rootCompositionId]!;

  const objectId = `scene3d-${token}`;
  const clipId = `clip-${objectId}`;
  const trackId = `3D-${token}`;
  const order = composition.tracks.reduce((max, track) => Math.max(max, track.order), -1) + 1;
  const startUs = Math.min(Math.max(0, playheadUs), Math.max(0, composition.durationUs - 1));
  const durationUs = Math.min(5_000_000, composition.durationUs - startUs);
  const sceneCount = Object.values(project.visualObjects).filter(
    (object) => object.kind === 'image' && object.id.startsWith('scene3d-'),
  ).length;
  const nextObject: VisualObjectV1 = {
    id: objectId,
    kind: 'image',
    assetId: asset.assetId,
    transform: {
      x: 120 + sceneCount * 32,
      y: 120 + sceneCount * 32,
      scaleX: 1,
      scaleY: 1,
      rotationDeg: 0,
      opacity: 1,
      crop: { left: 0, top: 0, right: 0, bottom: 0 },
    },
  };
  const withAssetAndObject: JoyProjectV1 = {
    ...project,
    updatedAt: new Date().toISOString(),
    assets: {
      ...project.assets,
      [asset.assetId]: {
        id: asset.assetId,
        kind: 'image',
        displayName: asset.displayName,
        ...(asset.sha256 === undefined ? {} : { sha256: asset.sha256 }),
        bytes: asset.bytes,
        descriptor: { mimeType: asset.mimeType },
      },
    },
    visualObjects: { ...project.visualObjects, [objectId]: nextObject },
    ...(sceneDocument !== undefined && !Object.hasOwn(project.sceneDocuments ?? {}, sceneId)
      ? { sceneDocuments: { ...project.sceneDocuments, [sceneId]: sceneDocument } }
      : {}),
    pluginData: {
      ...project.pluginData,
      [THREE_D_PLUGIN_KEY]: {
        ...pluginRecord(project.pluginData[THREE_D_PLUGIN_KEY]),
        [sceneId]:
          asset.scene === undefined
            ? {
                version: 1,
                sceneId,
                sourceRefs: [asset.displayName],
                camera: { position: [0, 0, 6], target: [0, 0, 0] },
                model: { position: [0, 0, 0], rotation: [0, 0, 0], scale: [1, 1, 1] },
                light: { intensity: 1, color: '#ffffff' },
                material: { colors: [] },
              }
            : { ...asset.scene, sceneId },
      } as JsonValue,
      [THREE_D_CLIP_SCENES_PLUGIN_KEY]: {
        ...pluginRecord(project.pluginData[THREE_D_CLIP_SCENES_PLUGIN_KEY]),
        [clipId]: sceneId,
      },
    },
  };
  const withBindings = withTimelineElementKinds(
    bindClipToObject(withAssetAndObject, clipId, objectId),
    { [clipId]: 'scene3d' },
  );
  // The shared readers filter unknown entries. Restore every original entry
  // before adding our new binding so future data is never discarded.
  const preservingBindings: JoyProjectV1 = {
    ...withBindings,
    pluginData: {
      ...withBindings.pluginData,
      [CLIP_OBJECTS_PLUGIN_KEY]: {
        ...pluginRecord(withBindings.pluginData[CLIP_OBJECTS_PLUGIN_KEY]),
        ...pluginRecord(project.pluginData[CLIP_OBJECTS_PLUGIN_KEY]),
        [clipId]: objectId,
      },
      [TIMELINE_ELEMENT_KIND_PLUGIN_KEY]: {
        ...pluginRecord(withBindings.pluginData[TIMELINE_ELEMENT_KIND_PLUGIN_KEY]),
        ...pluginRecord(project.pluginData[TIMELINE_ELEMENT_KIND_PLUGIN_KEY]),
        [clipId]: 'scene3d',
      },
    },
  };
  const placed = upsertUniversalTimelineBinding(preservingBindings, {
    id: clipId,
    compositionId: composition.id,
    trackId,
    elementKind: 'image',
    startUs,
    durationUs,
    source: { kind: 'object', id: objectId },
  });
  const nextProject =
    project.universalTimeline === undefined
      ? placed
      : {
          ...placed,
          universalTimeline: {
            ...project.universalTimeline,
            items: placed.universalTimeline!.items,
          },
        };
  const label = `Add 3D render ${asset.displayName}`;

  return {
    label,
    clipId,
    objectId,
    timeline: {
      label,
      commands: [
        {
          type: 'timeline.addTrack',
          payload: {
            compositionId: composition.id,
            track: {
              id: trackId,
              kind: 'video',
              family: 'visual',
              name: '3D Scene',
              order,
              enabled: true,
              clips: [],
            },
          },
        },
        {
          type: 'timeline.insertClip',
          payload: {
            compositionId: composition.id,
            trackId,
            clip: {
              id: clipId,
              kind: 'video',
              assetId: asset.assetId,
              startUs,
              durationUs,
              sourceInUs: 0,
            },
          },
        },
      ],
    },
    project: nextProject,
  };
}

export type {
  EditableSceneClipStepper,
  EditableSceneClipInsertionInput,
  EditableSceneClipInsertion,
} from './scene-clip-runtime.js';
export {
  createEditableSceneClipStepper,
  buildEditableSceneClipInsertion,
  addEditableSceneClipWithUndo,
  mutateEditableSceneDocumentWithUndo,
  updateLinkedSceneClipWithUndo,
} from './scene-clip-runtime.js';
