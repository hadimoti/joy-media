import {
  applyDefaultSceneStaging,
  BUILTIN_MIT_SCENE_PRESET_IDS,
  buildBuiltinMitPresetGeometryScene,
  computeSceneWorldBounds,
  importGlbToSceneDocument,
  isHumanoidArchetypeId,
  isValidSceneId,
  normalizeUniversalTimeline,
  UNIVERSAL_TIMELINE_SCHEMA_VERSION,
  validateSceneDocumentV1,
  type BuiltinMitScenePresetId,
  type ClipV1,
  type GlbImportOptions,
  type GlbImportResult,
  type JoyProjectV1,
  type JsonValue,
  type SceneClipPlaybackMode,
  type SceneClipTakeV1,
  type SceneClipV1,
  type SceneDocumentV1,
  type SceneNodeV1,
  type SceneVector3,
  type SpikeProject,
  type Track,
  type TrackV1,
  type UniversalTimelineItem,
  type VisualObjectV1,
} from '@joy-media/project-schema';
import type { SpikeCommand } from './commands.js';
import { applyTransaction, type CommandTransaction } from './history.js';

export const SCENE_CLIP_OBJECTS_PLUGIN_KEY = 'joy.clipObjects';
export const SCENE_ELEMENT_KINDS_PLUGIN_KEY = 'joy.timelineElementKinds';

export const SCENE_PRESET_IDS = BUILTIN_MIT_SCENE_PRESET_IDS;

export type ScenePresetId = BuiltinMitScenePresetId;

export const SCENE_CAMERA_FRAMING_PRESETS = [
  'fit',
  'imported',
  'full-body-three-quarter',
  'medium-reaction',
] as const;

export type SceneCameraFramingPreset = (typeof SCENE_CAMERA_FRAMING_PRESETS)[number];

export type ScenePlacementCameraSpec =
  | SceneCameraFramingPreset
  | {
      readonly position: SceneVector3;
      readonly target: SceneVector3;
      readonly fovDeg?: number;
    };

export type ScenePlacementLightingSpec = 'three-point' | 'imported' | 'none';

export type ScenePlacementErrorCode =
  | 'SCENE_INVALID_DOCUMENT'
  | 'SCENE_NOT_FOUND'
  | 'SCENE_PRESET_UNKNOWN'
  | 'SCENE_ANIMATION_NOT_FOUND'
  | 'SCENE_TAKE_INVALID'
  | 'SCENE_CAMERA_INVALID'
  | 'SCENE_LIGHTING_INVALID'
  | 'SCENE_COMPOSITION_MISSING'
  | 'SCENE_TRACK_MISSING'
  | 'SCENE_TRACK_FAMILY_MISMATCH'
  | 'SCENE_TRACK_LOCKED'
  | 'SCENE_TIMING_INVALID'
  | 'SCENE_TRACK_COLLISION'
  | 'SCENE_ID_COLLISION';

export class ScenePlacementError extends Error {
  readonly code: ScenePlacementErrorCode;

  constructor(code: ScenePlacementErrorCode, message: string) {
    super(message);
    this.name = 'ScenePlacementError';
    this.code = code;
  }
}

export interface ScenePlacementStagingOptions {
  readonly camera?: ScenePlacementCameraSpec;
  readonly lighting?: ScenePlacementLightingSpec;
}

export interface CompileScenePlacementInput {
  readonly timeline: SpikeProject;
  readonly project: JoyProjectV1;
  readonly scene: SceneDocumentV1;
  readonly compositionId?: string;
  readonly targetTrack?: string;
  readonly newTrackId?: string;
  readonly newTrackName?: string;
  readonly startUs: number;
  readonly durationUs?: number;
  readonly sourceInUs?: number;
  readonly playbackMode?: SceneClipPlaybackMode;
  readonly loopDurationUs?: number;
  readonly activeCameraNodeId?: string;
  readonly linkedClipId?: string;
  readonly take?: SceneClipTakeV1;
  readonly clipId?: string;
  readonly objectId?: string;
  readonly assetId?: string;
  readonly token?: string;
  readonly label?: string;
  readonly updatedAt?: string;
}

export interface CompiledScenePlacement {
  readonly label: string;
  readonly compositionId: string;
  readonly sceneId: string;
  readonly clipId: string;
  readonly objectId: string;
  readonly assetId: string;
  readonly trackId: string;
  readonly trackOrder: number;
  readonly trackName: string;
  readonly isNewTrack: boolean;
  readonly scene: SceneDocumentV1;
  readonly sceneClip: SceneClipV1;
  readonly timeline: CommandTransaction;
  readonly project: JoyProjectV1;
}

export interface SceneImportAndPlaceInput {
  readonly timeline: SpikeProject;
  readonly project: JoyProjectV1;
  readonly imported?: GlbImportResult;
  readonly glbBytes?: Uint8Array;
  readonly glbImportOptions?: GlbImportOptions;
  readonly scene?: SceneDocumentV1;
  readonly sceneId?: string;
  readonly compositionId?: string;
  readonly targetTrack?: string;
  readonly newTrackId?: string;
  readonly newTrackName?: string;
  readonly startUs: number;
  readonly durationUs?: number;
  readonly sourceInUs?: number;
  readonly camera?: ScenePlacementCameraSpec;
  readonly lighting?: ScenePlacementLightingSpec;
  readonly take?: SceneClipTakeV1;
  readonly playbackMode?: SceneClipPlaybackMode;
  readonly loopDurationUs?: number;
  readonly activeCameraNodeId?: string;
  readonly linkedClipId?: string;
  readonly clipId?: string;
  readonly objectId?: string;
  readonly assetId?: string;
  readonly updatedAt?: string;
}

export interface ScenePlaceExistingInput {
  readonly timeline: SpikeProject;
  readonly project: JoyProjectV1;
  readonly sceneId: string;
  readonly compositionId?: string;
  readonly targetTrack?: string;
  readonly newTrackId?: string;
  readonly newTrackName?: string;
  readonly startUs: number;
  readonly durationUs?: number;
  readonly sourceInUs?: number;
  readonly camera?: ScenePlacementCameraSpec;
  readonly lighting?: ScenePlacementLightingSpec;
  readonly take?: SceneClipTakeV1;
  readonly playbackMode?: SceneClipPlaybackMode;
  readonly loopDurationUs?: number;
  readonly activeCameraNodeId?: string;
  readonly linkedClipId?: string;
  readonly clipId?: string;
  readonly objectId?: string;
  readonly assetId?: string;
  readonly updatedAt?: string;
}

export interface ScenePlacePresetInput {
  readonly timeline: SpikeProject;
  readonly project: JoyProjectV1;
  readonly presetId: ScenePresetId | string;
  readonly sceneId?: string;
  readonly compositionId?: string;
  readonly targetTrack?: string;
  readonly newTrackId?: string;
  readonly newTrackName?: string;
  readonly startUs: number;
  readonly durationUs?: number;
  readonly sourceInUs?: number;
  readonly camera?: ScenePlacementCameraSpec;
  readonly lighting?: ScenePlacementLightingSpec;
  readonly take?: SceneClipTakeV1;
  readonly playbackMode?: SceneClipPlaybackMode;
  readonly loopDurationUs?: number;
  readonly activeCameraNodeId?: string;
  readonly linkedClipId?: string;
  readonly clipId?: string;
  readonly objectId?: string;
  readonly assetId?: string;
  readonly updatedAt?: string;
}

function isTuple3(value: unknown): value is SceneVector3 {
  return (
    Array.isArray(value) &&
    value.length === 3 &&
    typeof value[0] === 'number' &&
    Number.isFinite(value[0]) &&
    typeof value[1] === 'number' &&
    Number.isFinite(value[1]) &&
    typeof value[2] === 'number' &&
    Number.isFinite(value[2])
  );
}

function pluginRecord(value: unknown): Record<string, JsonValue> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, JsonValue>)
    : {};
}

function computeLookAtEulerXyz(position: SceneVector3, target: SceneVector3): SceneVector3 {
  const zx = position[0] - target[0];
  const zy = position[1] - target[1];
  const zz = position[2] - target[2];
  const zLen = Math.hypot(zx, zy, zz) || 1;
  const nzX = zx / zLen;
  const nzY = zy / zLen;
  const nzZ = zz / zLen;
  let xx = nzZ;
  const xy = 0;
  let xz = -nzX;
  const xLen = Math.hypot(xx, xy, xz);
  if (xLen < 1e-6) {
    xx = 1;
    xz = 0;
  } else {
    xx /= xLen;
    xz /= xLen;
  }
  const yx = nzY * xz - nzZ * xy;
  const yy = nzZ * xx - nzX * xz;
  const yz = nzX * xy - nzY * xx;
  const m13 = nzX;
  const ey = Math.asin(Math.max(-1, Math.min(1, m13)));
  if (Math.abs(m13) < 0.9999999) {
    return [Math.atan2(-nzY, nzZ), ey, Math.atan2(-yx, xx)];
  }
  return [Math.atan2(yz, yy), ey, 0];
}

function nextUniqueKey(existing: Readonly<Record<string, unknown>>, base: string): string {
  if (!Object.hasOwn(existing, base)) return base;
  let index = 1;
  while (Object.hasOwn(existing, `${base}-${index}`)) {
    index += 1;
  }
  return `${base}-${index}`;
}

export function nextUniqueSceneId(
  sceneDocuments: Readonly<Record<string, SceneDocumentV1>> | undefined,
  base: string,
): string {
  const docs = sceneDocuments ?? {};
  if (!Object.hasOwn(docs, base)) return base;
  let index = 1;
  while (Object.hasOwn(docs, `${base}-${index}`)) {
    index += 1;
  }
  return `${base}-${index}`;
}

function validateCameraSpec(
  camera: unknown,
): asserts camera is ScenePlacementCameraSpec | undefined {
  if (
    camera === undefined ||
    camera === 'fit' ||
    camera === 'imported' ||
    camera === 'full-body-three-quarter' ||
    camera === 'medium-reaction'
  ) {
    return;
  }
  if (typeof camera !== 'object' || camera === null || Array.isArray(camera)) {
    throw new ScenePlacementError(
      'SCENE_CAMERA_INVALID',
      'Camera staging must be "fit", "imported", "full-body-three-quarter", "medium-reaction", or { position, target, fovDeg? }.',
    );
  }
  const rec = camera as Record<string, unknown>;
  if (!isTuple3(rec.position) || !isTuple3(rec.target)) {
    throw new ScenePlacementError(
      'SCENE_CAMERA_INVALID',
      'Explicit camera requires finite 3D position and target coordinates.',
    );
  }
  const dist = Math.hypot(
    rec.position[0] - rec.target[0],
    rec.position[1] - rec.target[1],
    rec.position[2] - rec.target[2],
  );
  if (!(dist > 1e-5)) {
    throw new ScenePlacementError(
      'SCENE_CAMERA_INVALID',
      'Explicit camera position and target must not be identical.',
    );
  }
  if (
    rec.fovDeg !== undefined &&
    (typeof rec.fovDeg !== 'number' ||
      !Number.isFinite(rec.fovDeg) ||
      rec.fovDeg <= 0 ||
      rec.fovDeg >= 180)
  ) {
    throw new ScenePlacementError(
      'SCENE_CAMERA_INVALID',
      'Explicit camera fovDeg must be between 0 and 180 degrees.',
    );
  }
}

function validateLightingSpec(
  lighting: unknown,
): asserts lighting is ScenePlacementLightingSpec | undefined {
  if (
    lighting !== undefined &&
    lighting !== 'three-point' &&
    lighting !== 'imported' &&
    lighting !== 'none'
  ) {
    throw new ScenePlacementError(
      'SCENE_LIGHTING_INVALID',
      `Unsupported lighting mode "${String(lighting)}". Expected "three-point", "imported", or "none".`,
    );
  }
}

export function applyScenePlacementStaging(
  scene: SceneDocumentV1,
  options: ScenePlacementStagingOptions = {},
): SceneDocumentV1 {
  if (!validateSceneDocumentV1(scene)) {
    throw new ScenePlacementError('SCENE_INVALID_DOCUMENT', 'Scene document failed v1 validation.');
  }
  validateCameraSpec(options.camera);
  validateLightingSpec(options.lighting);

  if (options.camera === undefined || options.camera === 'fit' || options.camera === 'imported') {
    try {
      return applyDefaultSceneStaging(scene, {
        ...(options.camera === undefined ? {} : { camera: options.camera }),
        ...(options.lighting === undefined ? {} : { lighting: options.lighting }),
      });
    } catch (error) {
      throw new ScenePlacementError(
        'SCENE_INVALID_DOCUMENT',
        error instanceof Error ? error.message : String(error),
      );
    }
  }

  // Stage lighting first while keeping existing cameras untouched, then attach explicit camera.
  let staged: SceneDocumentV1;
  try {
    staged = applyDefaultSceneStaging(scene, {
      camera: 'imported',
      ...(options.lighting === undefined ? {} : { lighting: options.lighting }),
    });
  } catch (error) {
    throw new ScenePlacementError(
      'SCENE_INVALID_DOCUMENT',
      error instanceof Error ? error.message : String(error),
    );
  }

  const camSpec =
    options.camera === 'full-body-three-quarter' || options.camera === 'medium-reaction'
      ? resolveNamedCameraFramingSpec(staged, options.camera)
      : options.camera;
  const bounds = computeSceneWorldBounds(staged);
  const dist = Math.hypot(
    camSpec.position[0] - camSpec.target[0],
    camSpec.position[1] - camSpec.target[1],
    camSpec.position[2] - camSpec.target[2],
  );
  const near = Math.max(1e-4, Math.min(0.1, dist * 0.05));
  const far = Math.max(near * 200, dist + bounds.radius * 8, dist * 20, 100);
  const targetCameraId =
    staged.activeCameraNodeId !== undefined &&
    staged.activeCameraNodeId !== null &&
    Object.hasOwn(staged.nodes, staged.activeCameraNodeId) &&
    staged.nodes[staged.activeCameraNodeId]?.camera !== undefined
      ? staged.activeCameraNodeId
      : nextUniqueKey(staged.nodes, 'staged-camera');
  const existingCam = staged.nodes[targetCameraId];
  const cameraNode: SceneNodeV1 = {
    id: targetCameraId,
    parentId: existingCam?.parentId ?? null,
    name: existingCam?.name ?? 'Main Camera',
    translation: [...camSpec.position],
    rotation: computeLookAtEulerXyz(camSpec.position, camSpec.target),
    scale: [1, 1, 1],
    camera: {
      projection: 'perspective',
      verticalFovDeg: camSpec.fovDeg ?? 45,
      near,
      far,
      target: [...camSpec.target],
    },
  };
  const nextScene: SceneDocumentV1 = {
    ...staged,
    activeCameraNodeId: targetCameraId,
    nodes: {
      ...staged.nodes,
      [targetCameraId]: cameraNode,
    },
  };
  if (!validateSceneDocumentV1(nextScene)) {
    throw new ScenePlacementError(
      'SCENE_CAMERA_INVALID',
      'Explicit camera produced an invalid SceneDocumentV1.',
    );
  }
  return nextScene;
}

export function buildPresetSceneDocument(
  presetId: ScenePresetId | string,
  options: {
    readonly sceneId?: string;
    readonly camera?: ScenePlacementCameraSpec;
    readonly lighting?: ScenePlacementLightingSpec;
  } = {},
): SceneDocumentV1 {
  if (!(SCENE_PRESET_IDS as readonly string[]).includes(presetId)) {
    throw new ScenePlacementError(
      'SCENE_PRESET_UNKNOWN',
      `Unknown scene preset "${presetId}". Expected one of: ${SCENE_PRESET_IDS.join(', ')}.`,
    );
  }
  validateCameraSpec(options.camera);
  validateLightingSpec(options.lighting);

  const sceneId = options.sceneId ?? `preset-${presetId}`;
  if (!isValidSceneId(sceneId)) {
    throw new ScenePlacementError('SCENE_INVALID_DOCUMENT', `Invalid sceneId "${sceneId}".`);
  }

  const withAnimation = buildBuiltinMitPresetGeometryScene(presetId as ScenePresetId, { sceneId });

  // For humanoids with omitted/'imported' camera, use full-body-three-quarter so silhouette reads cleanly.
  const presetCamera: ScenePlacementCameraSpec =
    options.camera === undefined || options.camera === 'imported'
      ? isHumanoidArchetypeId(presetId)
        ? 'full-body-three-quarter'
        : 'fit'
      : options.camera;
  const presetLighting: ScenePlacementLightingSpec =
    options.lighting === undefined || options.lighting === 'imported'
      ? 'three-point'
      : options.lighting;

  return applyScenePlacementStaging(withAnimation, {
    camera: presetCamera,
    lighting: presetLighting,
  });
}

function resolveNamedCameraFramingSpec(
  scene: SceneDocumentV1,
  preset: 'full-body-three-quarter' | 'medium-reaction',
): { readonly position: SceneVector3; readonly target: SceneVector3; readonly fovDeg: number } {
  const bounds = computeSceneWorldBounds(scene);
  const height = Math.max(bounds.size[1], 0.4);
  const centerX = bounds.center[0];
  const centerZ = bounds.center[2];
  if (preset === 'medium-reaction') {
    const fovDeg = 34;
    const halfFovRad = (fovDeg * Math.PI) / 360;
    const target: SceneVector3 = [centerX, bounds.min[1] + height * 0.72, centerZ];
    const spanHeight = Math.max(height * 0.56, bounds.size[0] * 0.9, 0.35);
    const distance = ((spanHeight * 0.5) / Math.tan(halfFovRad)) * 1.18;
    const dirLen = Math.hypot(0.36, 0.08, 0.929);
    return {
      target,
      fovDeg,
      position: [
        target[0] + (0.36 / dirLen) * distance,
        target[1] + (0.08 / dirLen) * distance,
        target[2] + (0.929 / dirLen) * distance,
      ],
    };
  }
  const fovDeg = 38;
  const halfFovRad = (fovDeg * Math.PI) / 360;
  const target: SceneVector3 = [centerX, bounds.min[1] + height * 0.5, centerZ];
  const halfHeight = Math.max(height * 0.5, 0.25);
  const distance =
    Math.max(halfHeight / Math.tan(halfFovRad), (bounds.radius / Math.sin(halfFovRad)) * 0.92) *
    1.16;
  const dirLen = Math.hypot(0.46, 0.14, 0.876);
  return {
    target,
    fovDeg,
    position: [
      target[0] + (0.46 / dirLen) * distance,
      target[1] + (0.14 / dirLen) * distance,
      target[2] + (0.876 / dirLen) * distance,
    ],
  };
}

function validateTakeAgainstScene(
  scene: SceneDocumentV1,
  take: SceneClipTakeV1 | undefined,
): SceneClipTakeV1 | undefined {
  if (take === undefined) return undefined;
  if (typeof take !== 'object' || take === null || Array.isArray(take)) {
    throw new ScenePlacementError(
      'SCENE_TAKE_INVALID',
      'take must be { animationId, loopDurationUs? }.',
    );
  }
  if (!isValidSceneId(take.animationId)) {
    throw new ScenePlacementError(
      'SCENE_TAKE_INVALID',
      'take.animationId must be a non-empty valid scene identifier.',
    );
  }
  if (
    take.loopDurationUs !== undefined &&
    (typeof take.loopDurationUs !== 'number' ||
      !Number.isSafeInteger(take.loopDurationUs) ||
      take.loopDurationUs <= 0)
  ) {
    throw new ScenePlacementError(
      'SCENE_TAKE_INVALID',
      'take.loopDurationUs must be a positive integer number of microseconds.',
    );
  }
  const matched = (scene.animations ?? []).some((anim) => anim.id === take.animationId);
  if (!matched) {
    throw new ScenePlacementError(
      'SCENE_ANIMATION_NOT_FOUND',
      `Animation take "${take.animationId}" was not found on scene "${scene.id}".`,
    );
  }
  return {
    animationId: take.animationId,
    ...(take.loopDurationUs === undefined ? {} : { loopDurationUs: take.loopDurationUs }),
  };
}

function collectUsedIds(
  timeline: SpikeProject,
  project: JoyProjectV1,
  compositionId: string,
): {
  readonly tracks: Set<string>;
  readonly clips: Set<string>;
  readonly objects: Set<string>;
  readonly assets: Set<string>;
  readonly maxOrder: number;
} {
  const tracks = new Set<string>();
  const clips = new Set<string>();
  let maxOrder = -1;

  for (const comp of Object.values(timeline.compositions)) {
    for (const track of comp.tracks) {
      if (comp.id === compositionId) {
        tracks.add(track.id);
        maxOrder = Math.max(maxOrder, track.order);
      }
      for (const clip of track.clips) clips.add(clip.id);
    }
  }
  for (const comp of Object.values(project.compositions)) {
    for (const track of comp.tracks) {
      if (comp.id === compositionId) {
        tracks.add(track.id);
        maxOrder = Math.max(maxOrder, track.order);
      }
      for (const clip of track.clips) clips.add(clip.id);
    }
  }
  for (const row of project.timelineTrackDeck?.rows ?? []) {
    if (row.compositionId === compositionId) {
      tracks.add(row.trackId);
      maxOrder = Math.max(maxOrder, row.order);
    }
  }
  for (const item of normalizeUniversalTimeline(project).document.items) {
    clips.add(item.id);
  }
  const objects = new Set<string>(Object.keys(project.visualObjects));
  const assets = new Set<string>(Object.keys(project.assets));
  for (const clipId of Object.keys(project.sceneClips ?? {})) {
    clips.add(clipId);
  }
  return { tracks, clips, objects, assets, maxOrder };
}

function nextUniqueFromSet(used: ReadonlySet<string>, base: string): string {
  if (!used.has(base)) return base;
  let index = 1;
  while (used.has(`${base}-${index}`)) {
    index += 1;
  }
  return `${base}-${index}`;
}

export function compileScenePlacementTransaction(
  input: CompileScenePlacementInput,
): CompiledScenePlacement {
  if (!validateSceneDocumentV1(input.scene)) {
    throw new ScenePlacementError(
      'SCENE_INVALID_DOCUMENT',
      'Cannot place an invalid SceneDocumentV1 onto the timeline.',
    );
  }
  const compositionId = input.compositionId ?? input.timeline.rootCompositionId;
  const composition = input.timeline.compositions[compositionId];
  if (composition === undefined || composition.durationUs <= 0) {
    throw new ScenePlacementError(
      'SCENE_COMPOSITION_MISSING',
      `Timeline composition "${compositionId}" is unavailable.`,
    );
  }

  const startUs = input.startUs;
  const durationUs =
    input.durationUs ?? Math.min(5_000_000, Math.max(0, composition.durationUs - startUs));
  const sourceInUs = input.sourceInUs ?? 0;

  if (
    typeof startUs !== 'number' ||
    !Number.isSafeInteger(startUs) ||
    startUs < 0 ||
    startUs >= composition.durationUs
  ) {
    throw new ScenePlacementError(
      'SCENE_TIMING_INVALID',
      `Placement startUs (${String(startUs)}) must be within [0, ${composition.durationUs}).`,
    );
  }
  if (
    typeof durationUs !== 'number' ||
    !Number.isSafeInteger(durationUs) ||
    durationUs <= 0 ||
    !Number.isSafeInteger(startUs + durationUs) ||
    startUs + durationUs > composition.durationUs
  ) {
    throw new ScenePlacementError(
      'SCENE_TIMING_INVALID',
      `Placement window [${startUs}, ${startUs + durationUs}) exceeds composition duration (${composition.durationUs}).`,
    );
  }
  if (typeof sourceInUs !== 'number' || !Number.isSafeInteger(sourceInUs) || sourceInUs < 0) {
    throw new ScenePlacementError(
      'SCENE_TIMING_INVALID',
      `sourceInUs (${String(sourceInUs)}) must be a non-negative integer.`,
    );
  }
  if (
    input.loopDurationUs !== undefined &&
    (typeof input.loopDurationUs !== 'number' ||
      !Number.isSafeInteger(input.loopDurationUs) ||
      input.loopDurationUs <= 0)
  ) {
    throw new ScenePlacementError(
      'SCENE_TIMING_INVALID',
      'loopDurationUs must be a positive safe integer.',
    );
  }

  const normalizedTake = validateTakeAgainstScene(input.scene, input.take);
  if (input.activeCameraNodeId !== undefined) {
    const camNode = input.scene.nodes[input.activeCameraNodeId];
    if (camNode?.camera === undefined) {
      throw new ScenePlacementError(
        'SCENE_CAMERA_INVALID',
        `activeCameraNodeId "${input.activeCameraNodeId}" does not reference a camera node in scene "${input.scene.id}".`,
      );
    }
  }

  const used = collectUsedIds(input.timeline, input.project, compositionId);
  const targetTrackSpec = input.targetTrack ?? 'new-visual-track';
  const isNewTrack = targetTrackSpec === 'new-visual-track';

  let trackId: string;
  let trackOrder: number;
  let trackName: string;

  if (isNewTrack) {
    if (input.newTrackId !== undefined) {
      if (!isValidSceneId(input.newTrackId)) {
        throw new ScenePlacementError(
          'SCENE_TRACK_MISSING',
          `Invalid new track id "${input.newTrackId}".`,
        );
      }
      if (used.tracks.has(input.newTrackId)) {
        throw new ScenePlacementError(
          'SCENE_ID_COLLISION',
          `Target track "${input.newTrackId}" already exists.`,
        );
      }
      trackId = input.newTrackId;
    } else if (input.token !== undefined) {
      trackId = `3D-${input.token}`;
      if (used.tracks.has(trackId)) {
        throw new ScenePlacementError('SCENE_ID_COLLISION', `Track "${trackId}" already exists.`);
      }
    } else {
      trackId = nextUniqueFromSet(used.tracks, `3D-${input.scene.id}`);
    }
    trackOrder = used.maxOrder + 1;
    trackName = input.newTrackName ?? `3D · ${input.scene.id}`;
  } else {
    if (!isValidSceneId(targetTrackSpec)) {
      throw new ScenePlacementError(
        'SCENE_TRACK_MISSING',
        `Invalid target track "${targetTrackSpec}".`,
      );
    }
    const timelineTrack = composition.tracks.find((candidate) => candidate.id === targetTrackSpec);
    if (timelineTrack === undefined) {
      throw new ScenePlacementError(
        'SCENE_TRACK_MISSING',
        `Track "${targetTrackSpec}" does not exist in composition "${compositionId}".`,
      );
    }
    const visualTrack = input.project.compositions[compositionId]?.tracks.find(
      (candidate) => candidate.id === targetTrackSpec,
    );
    const deckRow = input.project.timelineTrackDeck?.rows.find(
      (row) => row.compositionId === compositionId && row.trackId === targetTrackSpec,
    );

    const timelineKind = timelineTrack.kind as string;
    const visualKind = visualTrack?.kind as string | undefined;
    const timelineFamily = timelineTrack.family ?? (timelineKind === 'audio' ? 'audio' : 'visual');
    const visualFamily =
      visualTrack === undefined
        ? deckRow?.family
        : (visualTrack.family ?? (visualKind === 'audio' ? 'audio' : 'visual'));
    if (
      timelineKind === 'audio' ||
      timelineFamily !== 'visual' ||
      (visualFamily !== undefined && visualFamily !== 'visual') ||
      (deckRow !== undefined && deckRow.family !== 'visual')
    ) {
      throw new ScenePlacementError(
        'SCENE_TRACK_FAMILY_MISMATCH',
        `Track "${targetTrackSpec}" is not a visual track.`,
      );
    }

    if (timelineTrack.locked === true || visualTrack?.locked === true || deckRow?.locked === true) {
      throw new ScenePlacementError('SCENE_TRACK_LOCKED', `Track "${targetTrackSpec}" is locked.`);
    }

    const endUs = startUs + durationUs;
    const normalized = normalizeUniversalTimeline(input.project).document;
    const overlapsRange = (otherStart: number, otherDuration: number): boolean =>
      startUs < otherStart + otherDuration && otherStart < endUs;

    for (const existingClip of timelineTrack.clips) {
      if (overlapsRange(existingClip.startUs, existingClip.durationUs)) {
        throw new ScenePlacementError(
          'SCENE_TRACK_COLLISION',
          `Range [${startUs}, ${endUs}) overlaps clip "${existingClip.id}" on track "${targetTrackSpec}".`,
        );
      }
    }
    for (const existingVisualClip of visualTrack?.clips ?? []) {
      if (overlapsRange(existingVisualClip.startUs, existingVisualClip.durationUs)) {
        throw new ScenePlacementError(
          'SCENE_TRACK_COLLISION',
          `Range [${startUs}, ${endUs}) overlaps visual clip "${existingVisualClip.id}" on track "${targetTrackSpec}".`,
        );
      }
    }
    for (const item of normalized.items) {
      if (
        item.compositionId === compositionId &&
        item.trackId === targetTrackSpec &&
        overlapsRange(item.startUs, item.durationUs)
      ) {
        throw new ScenePlacementError(
          'SCENE_TRACK_COLLISION',
          `Range [${startUs}, ${endUs}) overlaps timeline item "${item.id}" on track "${targetTrackSpec}".`,
        );
      }
    }

    trackId = timelineTrack.id;
    trackOrder = timelineTrack.order;
    trackName = timelineTrack.name ?? `3D · ${input.scene.id}`;
  }

  let objectId: string;
  let clipId: string;
  let assetId: string;

  if (input.token !== undefined) {
    objectId = input.objectId ?? `scene3d-${input.token}`;
    clipId = input.clipId ?? `clip-${objectId}`;
    assetId = input.assetId ?? `scene-asset-${input.token}`;
  } else {
    objectId = input.objectId ?? nextUniqueFromSet(used.objects, `scene3d-${input.scene.id}`);
    clipId = input.clipId ?? nextUniqueFromSet(used.clips, `clip-${objectId}`);
    assetId = input.assetId ?? nextUniqueFromSet(used.assets, `scene-asset-${input.scene.id}`);
  }

  if (used.assets.has(assetId) || used.objects.has(objectId) || used.clips.has(clipId)) {
    throw new ScenePlacementError(
      'SCENE_ID_COLLISION',
      `SceneClip "${clipId}", object "${objectId}", or asset "${assetId}" already exists.`,
    );
  }

  const effectiveLoopDurationUs = input.loopDurationUs ?? normalizedTake?.loopDurationUs;
  const effectiveCameraNodeId =
    input.activeCameraNodeId ?? input.scene.activeCameraNodeId ?? undefined;
  const sceneClip: SceneClipV1 = {
    id: clipId,
    sceneId: input.scene.id,
    compositionId,
    trackId,
    startUs,
    durationUs,
    sourceInUs,
    ...(input.playbackMode === undefined ? {} : { playbackMode: input.playbackMode }),
    ...(effectiveLoopDurationUs === undefined ? {} : { loopDurationUs: effectiveLoopDurationUs }),
    ...(effectiveCameraNodeId === undefined ? {} : { activeCameraNodeId: effectiveCameraNodeId }),
    ...(input.linkedClipId === undefined ? {} : { linkedClipId: input.linkedClipId }),
    ...(normalizedTake === undefined ? {} : { take: normalizedTake }),
  };

  const clonedScene = structuredClone(input.scene);
  const updatedAt = input.updatedAt ?? new Date().toISOString();
  const nextObject: VisualObjectV1 = {
    id: objectId,
    kind: 'image',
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

  const normalized = normalizeUniversalTimeline(input.project).document;
  const withoutClip = normalized.items.filter((item) => item.id !== clipId);
  const withinTrackOrder =
    withoutClip
      .filter((item) => item.compositionId === compositionId && item.trackId === trackId)
      .reduce((highest, item) => Math.max(highest, item.withinTrackOrder), -1) + 1;
  const nextUniversalItem: UniversalTimelineItem = {
    id: clipId,
    compositionId,
    trackId,
    elementKind: 'scene3d',
    startUs,
    durationUs,
    source: { kind: 'object', id: objectId },
    sourceInUs,
    withinTrackOrder,
  };

  const existingClipObjects = pluginRecord(input.project.pluginData[SCENE_CLIP_OBJECTS_PLUGIN_KEY]);
  const existingElementKinds = pluginRecord(
    input.project.pluginData[SCENE_ELEMENT_KINDS_PLUGIN_KEY],
  );

  const nextProject: JoyProjectV1 = {
    ...input.project,
    updatedAt,
    assets: {
      ...input.project.assets,
      [assetId]: {
        id: assetId,
        kind: 'image',
        displayName: `3D Scene · ${clonedScene.id}`,
        descriptor: { mimeType: 'application/vnd.joy.scene+json' },
      },
    },
    visualObjects: {
      ...input.project.visualObjects,
      [objectId]: nextObject,
    },
    sceneDocuments: {
      ...(input.project.sceneDocuments ?? {}),
      [clonedScene.id]: clonedScene,
    },
    sceneClips: {
      ...(input.project.sceneClips ?? {}),
      [clipId]: sceneClip,
    },
    pluginData: {
      ...input.project.pluginData,
      [SCENE_CLIP_OBJECTS_PLUGIN_KEY]: {
        ...existingClipObjects,
        [clipId]: objectId,
      },
      [SCENE_ELEMENT_KINDS_PLUGIN_KEY]: {
        ...existingElementKinds,
        [clipId]: 'scene3d',
      },
    },
    universalTimeline: {
      schemaVersion: UNIVERSAL_TIMELINE_SCHEMA_VERSION,
      items: [...withoutClip, nextUniversalItem],
    },
  };

  const commands: SpikeCommand[] = [];
  if (isNewTrack) {
    const newTrack: Track = {
      id: trackId,
      kind: 'video',
      family: 'visual',
      name: trackName,
      order: trackOrder,
      enabled: true,
      clips: [],
    };
    commands.push({
      type: 'timeline.addTrack',
      payload: {
        compositionId,
        track: newTrack,
      },
    });
  }
  commands.push({
    type: 'timeline.insertClip',
    payload: {
      compositionId,
      trackId,
      clip: {
        id: clipId,
        kind: 'video',
        assetId,
        startUs,
        durationUs,
        sourceInUs,
      },
    },
  });

  const label = input.label ?? `Add SceneClip ${clonedScene.id}`;
  return {
    label,
    compositionId,
    sceneId: clonedScene.id,
    clipId,
    objectId,
    assetId,
    trackId,
    trackOrder,
    trackName,
    isNewTrack,
    scene: clonedScene,
    sceneClip,
    timeline: {
      label,
      commands,
    },
    project: nextProject,
  };
}

export function applyScenePlacementToBundle<
  TBundle extends { readonly timeline: SpikeProject; readonly visual: JoyProjectV1 },
>(bundle: TBundle, compilation: CompiledScenePlacement): TBundle {
  const timelineResult = applyTransaction(bundle.timeline, compilation.timeline);
  const visual = compilation.project;
  const creativeComp = visual.compositions[compilation.compositionId];
  let compositions = visual.compositions;

  if (creativeComp !== undefined) {
    const placedVisualClip: ClipV1 = {
      id: compilation.clipId,
      kind: 'video',
      assetId: compilation.assetId,
      startUs: compilation.sceneClip.startUs,
      durationUs: compilation.sceneClip.durationUs,
      sourceInUs: compilation.sceneClip.sourceInUs,
    };
    const existingVisualTrack = creativeComp.tracks.find(
      (track) => track.id === compilation.trackId,
    );
    const nextTracks: readonly TrackV1[] =
      existingVisualTrack === undefined
        ? [
            ...creativeComp.tracks,
            {
              id: compilation.trackId,
              kind: 'video',
              family: 'visual',
              name: compilation.trackName,
              order: compilation.trackOrder,
              enabled: true,
              locked: false,
              clips: [placedVisualClip],
            },
          ]
        : creativeComp.tracks.map((track) =>
            track.id === compilation.trackId
              ? {
                  ...track,
                  clips: [...track.clips, placedVisualClip].sort(
                    (left, right) => left.startUs - right.startUs,
                  ),
                }
              : track,
          );
    compositions = {
      ...visual.compositions,
      [compilation.compositionId]: {
        ...creativeComp,
        tracks: nextTracks,
      },
    };
  }

  let timelineTrackDeck = visual.timelineTrackDeck;
  if (compilation.isNewTrack && timelineTrackDeck !== undefined) {
    const hasRow = timelineTrackDeck.rows.some(
      (row) =>
        row.compositionId === compilation.compositionId && row.trackId === compilation.trackId,
    );
    if (!hasRow) {
      timelineTrackDeck = {
        ...timelineTrackDeck,
        rows: [
          ...timelineTrackDeck.rows,
          {
            compositionId: compilation.compositionId,
            trackId: compilation.trackId,
            family: 'visual',
            name: compilation.trackName,
            order: compilation.trackOrder,
            enabled: true,
            locked: false,
          },
        ],
      };
    }
  }

  return {
    ...bundle,
    timeline: timelineResult.project,
    visual: {
      ...visual,
      compositions,
      ...(timelineTrackDeck === undefined ? {} : { timelineTrackDeck }),
    },
  };
}

export function compileSceneImportAndPlace(
  input: SceneImportAndPlaceInput,
): CompiledScenePlacement {
  let rawScene: SceneDocumentV1;
  if (input.imported !== undefined) {
    rawScene = input.imported.scene;
  } else if (input.scene !== undefined) {
    rawScene = input.scene;
  } else if (input.glbBytes !== undefined) {
    try {
      rawScene = importGlbToSceneDocument(input.glbBytes, input.glbImportOptions).scene;
    } catch (error) {
      throw new ScenePlacementError(
        'SCENE_INVALID_DOCUMENT',
        error instanceof Error ? error.message : String(error),
      );
    }
  } else {
    throw new ScenePlacementError(
      'SCENE_INVALID_DOCUMENT',
      'scene.importAndPlace requires imported GLB result, glbBytes, or scene document.',
    );
  }

  const targetSceneId =
    input.sceneId ?? nextUniqueSceneId(input.project.sceneDocuments, rawScene.id || 'scene-glb');
  if (!isValidSceneId(targetSceneId)) {
    throw new ScenePlacementError('SCENE_INVALID_DOCUMENT', `Invalid sceneId "${targetSceneId}".`);
  }
  if (Object.hasOwn(input.project.sceneDocuments ?? {}, targetSceneId)) {
    throw new ScenePlacementError(
      'SCENE_ID_COLLISION',
      `Scene "${targetSceneId}" already exists in the project.`,
    );
  }

  const withId: SceneDocumentV1 =
    rawScene.id === targetSceneId ? rawScene : { ...rawScene, id: targetSceneId };
  const stagedScene = applyScenePlacementStaging(withId, {
    ...(input.camera === undefined ? {} : { camera: input.camera }),
    ...(input.lighting === undefined ? {} : { lighting: input.lighting }),
  });

  return compileScenePlacementTransaction({
    timeline: input.timeline,
    project: input.project,
    scene: stagedScene,
    ...(input.compositionId === undefined ? {} : { compositionId: input.compositionId }),
    ...(input.targetTrack === undefined ? {} : { targetTrack: input.targetTrack }),
    ...(input.newTrackId === undefined ? {} : { newTrackId: input.newTrackId }),
    ...(input.newTrackName === undefined ? {} : { newTrackName: input.newTrackName }),
    startUs: input.startUs,
    ...(input.durationUs === undefined ? {} : { durationUs: input.durationUs }),
    ...(input.sourceInUs === undefined ? {} : { sourceInUs: input.sourceInUs }),
    ...(input.playbackMode === undefined ? {} : { playbackMode: input.playbackMode }),
    ...(input.loopDurationUs === undefined ? {} : { loopDurationUs: input.loopDurationUs }),
    ...(input.activeCameraNodeId === undefined
      ? {}
      : { activeCameraNodeId: input.activeCameraNodeId }),
    ...(input.linkedClipId === undefined ? {} : { linkedClipId: input.linkedClipId }),
    ...(input.take === undefined ? {} : { take: input.take }),
    ...(input.clipId === undefined ? {} : { clipId: input.clipId }),
    ...(input.objectId === undefined ? {} : { objectId: input.objectId }),
    ...(input.assetId === undefined ? {} : { assetId: input.assetId }),
    ...(input.updatedAt === undefined ? {} : { updatedAt: input.updatedAt }),
    label: `Import & Place Scene ${targetSceneId}`,
  });
}

export function compileScenePlaceExisting(input: ScenePlaceExistingInput): CompiledScenePlacement {
  const existing = input.project.sceneDocuments?.[input.sceneId];
  if (existing === undefined) {
    throw new ScenePlacementError(
      'SCENE_NOT_FOUND',
      `Saved scene "${input.sceneId}" does not exist in project "${input.project.id}".`,
    );
  }
  const needsRestage =
    (input.camera !== undefined && input.camera !== 'imported') ||
    (input.lighting !== undefined && input.lighting !== 'imported');
  const nextScene = needsRestage
    ? applyScenePlacementStaging(existing, {
        ...(input.camera === undefined ? {} : { camera: input.camera }),
        ...(input.lighting === undefined ? {} : { lighting: input.lighting }),
      })
    : existing;

  return compileScenePlacementTransaction({
    timeline: input.timeline,
    project: input.project,
    scene: nextScene,
    ...(input.compositionId === undefined ? {} : { compositionId: input.compositionId }),
    ...(input.targetTrack === undefined ? {} : { targetTrack: input.targetTrack }),
    ...(input.newTrackId === undefined ? {} : { newTrackId: input.newTrackId }),
    ...(input.newTrackName === undefined ? {} : { newTrackName: input.newTrackName }),
    startUs: input.startUs,
    ...(input.durationUs === undefined ? {} : { durationUs: input.durationUs }),
    ...(input.sourceInUs === undefined ? {} : { sourceInUs: input.sourceInUs }),
    ...(input.playbackMode === undefined ? {} : { playbackMode: input.playbackMode }),
    ...(input.loopDurationUs === undefined ? {} : { loopDurationUs: input.loopDurationUs }),
    ...(input.activeCameraNodeId === undefined
      ? {}
      : { activeCameraNodeId: input.activeCameraNodeId }),
    ...(input.linkedClipId === undefined ? {} : { linkedClipId: input.linkedClipId }),
    ...(input.take === undefined ? {} : { take: input.take }),
    ...(input.clipId === undefined ? {} : { clipId: input.clipId }),
    ...(input.objectId === undefined ? {} : { objectId: input.objectId }),
    ...(input.assetId === undefined ? {} : { assetId: input.assetId }),
    ...(input.updatedAt === undefined ? {} : { updatedAt: input.updatedAt }),
    label: `Place Scene ${input.sceneId}`,
  });
}

export function compileScenePlacePreset(input: ScenePlacePresetInput): CompiledScenePlacement {
  const requestedSceneId =
    input.sceneId ?? nextUniqueSceneId(input.project.sceneDocuments, `preset-${input.presetId}`);
  if (Object.hasOwn(input.project.sceneDocuments ?? {}, requestedSceneId)) {
    throw new ScenePlacementError(
      'SCENE_ID_COLLISION',
      `Scene "${requestedSceneId}" already exists in the project.`,
    );
  }
  const scene = buildPresetSceneDocument(input.presetId, {
    sceneId: requestedSceneId,
    ...(input.camera === undefined ? {} : { camera: input.camera }),
    ...(input.lighting === undefined ? {} : { lighting: input.lighting }),
  });

  const defaultHumanoidTake: SceneClipTakeV1 | undefined =
    input.take === undefined &&
    (scene.rigs?.length ?? 0) > 0 &&
    scene.animations?.some((anim) => anim.id === 'idle')
      ? { animationId: 'idle' }
      : undefined;
  const effectiveTake = input.take ?? defaultHumanoidTake;

  return compileScenePlacementTransaction({
    timeline: input.timeline,
    project: input.project,
    scene,
    ...(input.compositionId === undefined ? {} : { compositionId: input.compositionId }),
    ...(input.targetTrack === undefined ? {} : { targetTrack: input.targetTrack }),
    ...(input.newTrackId === undefined ? {} : { newTrackId: input.newTrackId }),
    ...(input.newTrackName === undefined ? {} : { newTrackName: input.newTrackName }),
    startUs: input.startUs,
    ...(input.durationUs === undefined ? {} : { durationUs: input.durationUs }),
    ...(input.sourceInUs === undefined ? {} : { sourceInUs: input.sourceInUs }),
    ...(input.playbackMode === undefined ? {} : { playbackMode: input.playbackMode }),
    ...(input.loopDurationUs === undefined ? {} : { loopDurationUs: input.loopDurationUs }),
    ...(input.activeCameraNodeId === undefined
      ? {}
      : { activeCameraNodeId: input.activeCameraNodeId }),
    ...(input.linkedClipId === undefined ? {} : { linkedClipId: input.linkedClipId }),
    ...(effectiveTake === undefined ? {} : { take: effectiveTake }),
    ...(input.clipId === undefined ? {} : { clipId: input.clipId }),
    ...(input.objectId === undefined ? {} : { objectId: input.objectId }),
    ...(input.assetId === undefined ? {} : { assetId: input.assetId }),
    ...(input.updatedAt === undefined ? {} : { updatedAt: input.updatedAt }),
    label: `Place Preset ${input.presetId}`,
  });
}

function findTimelineClip(
  timeline: SpikeProject | undefined,
  compositionId: string,
  trackId: string,
  clipId: string,
) {
  return timeline?.compositions[compositionId]?.tracks
    .find((track) => track.id === trackId)
    ?.clips.find((clip) => clip.id === clipId);
}

/**
 * Keep `project.sceneClips` (including `take`, `activeCameraNodeId`, `playbackMode`,
 * and timing bindings) synchronized whenever normal timeline commands move, trim,
 * split, duplicate, remove, or re-time a 3D scene clip.
 */
export function syncSceneClipsForTransaction(
  project: JoyProjectV1,
  transaction: CommandTransaction,
  updatedTimeline?: SpikeProject,
): JoyProjectV1 {
  const existing = project.sceneClips;
  if (existing === undefined || Object.keys(existing).length === 0) return project;

  const next: Record<string, SceneClipV1> = { ...existing };
  let changed = false;

  for (const command of transaction.commands) {
    switch (command.type) {
      case 'timeline.moveClip': {
        const sc = next[command.payload.clipId];
        if (sc === undefined) break;
        next[sc.id] = { ...sc, startUs: command.payload.newStartUs };
        changed = true;
        break;
      }
      case 'timeline.moveElement': {
        const sc = next[command.payload.clipId];
        if (sc === undefined) break;
        next[sc.id] = {
          ...sc,
          trackId: command.payload.targetTrackId,
          startUs: command.payload.newStartUs,
        };
        changed = true;
        break;
      }
      case 'timeline.moveElements': {
        for (const move of command.payload.moves) {
          const sc = next[move.clipId];
          if (sc === undefined) continue;
          next[sc.id] = {
            ...sc,
            trackId: move.targetTrackId,
            startUs: move.newStartUs,
          };
          changed = true;
        }
        break;
      }
      case 'timeline.moveLinkedGroup': {
        for (const member of command.payload.expectedMembers) {
          const sc = next[member.clip.id];
          if (sc === undefined) continue;
          const live = findTimelineClip(
            updatedTimeline,
            command.payload.compositionId,
            member.trackId,
            member.clip.id,
          );
          next[sc.id] = {
            ...sc,
            startUs: live?.startUs ?? sc.startUs + command.payload.deltaUs,
          };
          changed = true;
        }
        break;
      }
      case 'timeline.trimClipStart': {
        const sc = next[command.payload.clipId];
        if (sc === undefined) break;
        const live = findTimelineClip(
          updatedTimeline,
          command.payload.compositionId,
          command.payload.trackId,
          command.payload.clipId,
        );
        if (live !== undefined) {
          next[sc.id] = {
            ...sc,
            startUs: live.startUs,
            durationUs: live.durationUs,
            sourceInUs: live.kind === 'video' ? live.sourceInUs : sc.sourceInUs,
          };
        } else {
          const deltaUs = command.payload.newStartUs - sc.startUs;
          const rate = sc.playbackRate ?? 1;
          const dir = sc.reversed === true ? -1 : 1;
          next[sc.id] = {
            ...sc,
            startUs: command.payload.newStartUs,
            durationUs: Math.max(1, sc.durationUs - deltaUs),
            sourceInUs: Math.max(0, sc.sourceInUs + Math.round(deltaUs * rate) * dir),
          };
        }
        changed = true;
        break;
      }
      case 'timeline.trimClipEnd': {
        const sc = next[command.payload.clipId];
        if (sc === undefined) break;
        const live = findTimelineClip(
          updatedTimeline,
          command.payload.compositionId,
          command.payload.trackId,
          command.payload.clipId,
        );
        next[sc.id] = {
          ...sc,
          durationUs: live?.durationUs ?? Math.max(1, command.payload.newEndUs - sc.startUs),
        };
        changed = true;
        break;
      }
      case 'timeline.setClipRate':
      case 'timeline.toggleClipReverse': {
        const sc = next[command.payload.clipId];
        if (sc === undefined) break;
        const live = findTimelineClip(
          updatedTimeline,
          command.payload.compositionId,
          command.payload.trackId,
          command.payload.clipId,
        );
        if (live !== undefined && live.kind === 'video') {
          const { playbackRate: _r, reversed: _rev, ...rest } = sc;
          next[sc.id] = {
            ...rest,
            startUs: live.startUs,
            durationUs: live.durationUs,
            sourceInUs: live.sourceInUs,
            ...(live.playbackRate === undefined ? {} : { playbackRate: live.playbackRate }),
            ...(live.reversed === undefined ? {} : { reversed: live.reversed }),
          };
          changed = true;
        }
        break;
      }
      case 'timeline.duplicateClip': {
        const sc = next[command.payload.clipId];
        if (sc === undefined) break;
        const copyLive = findTimelineClip(
          updatedTimeline,
          command.payload.compositionId,
          command.payload.trackId,
          command.payload.newClipId,
        );
        next[command.payload.newClipId] = {
          ...structuredClone(sc),
          id: command.payload.newClipId,
          startUs: copyLive?.startUs ?? command.payload.newStartUs ?? sc.startUs + sc.durationUs,
        };
        changed = true;
        break;
      }
      case 'timeline.splitClip': {
        const sc = next[command.payload.clipId];
        if (sc === undefined) break;
        const firstLive = findTimelineClip(
          updatedTimeline,
          command.payload.compositionId,
          command.payload.trackId,
          command.payload.clipId,
        );
        const secondLive = findTimelineClip(
          updatedTimeline,
          command.payload.compositionId,
          command.payload.trackId,
          command.payload.newClipId,
        );
        const firstDuration =
          firstLive?.durationUs ?? Math.max(1, command.payload.atUs - sc.startUs);
        const secondDuration = secondLive?.durationUs ?? Math.max(1, sc.durationUs - firstDuration);
        const secondStart = secondLive?.startUs ?? sc.startUs + firstDuration;
        const secondSourceIn =
          secondLive !== undefined && secondLive.kind === 'video'
            ? secondLive.sourceInUs
            : sc.sourceInUs +
              Math.round(firstDuration * (sc.playbackRate ?? 1)) * (sc.reversed === true ? -1 : 1);
        next[sc.id] = {
          ...sc,
          durationUs: firstDuration,
        };
        next[command.payload.newClipId] = {
          ...structuredClone(sc),
          id: command.payload.newClipId,
          startUs: secondStart,
          durationUs: secondDuration,
          sourceInUs: Math.max(0, secondSourceIn),
        };
        changed = true;
        break;
      }
      case 'timeline.removeClip': {
        if (Object.hasOwn(next, command.payload.clipId)) {
          delete next[command.payload.clipId];
          changed = true;
        }
        break;
      }
      case 'timeline.removeTrack': {
        for (const [clipId, sc] of Object.entries(next)) {
          if (
            sc.compositionId === command.payload.compositionId &&
            sc.trackId === command.payload.trackId
          ) {
            delete next[clipId];
            changed = true;
          }
        }
        break;
      }
      case 'timeline.joinClips': {
        const left = next[command.payload.firstClipId];
        const right = next[command.payload.secondClipId];
        if (left !== undefined) {
          const live = findTimelineClip(
            updatedTimeline,
            command.payload.compositionId,
            command.payload.trackId,
            command.payload.firstClipId,
          );
          next[left.id] = {
            ...left,
            durationUs: live?.durationUs ?? left.durationUs + (right?.durationUs ?? 0),
          };
          changed = true;
        }
        if (right !== undefined) {
          delete next[command.payload.secondClipId];
          changed = true;
        }
        break;
      }
      default:
        break;
    }
  }

  if (!changed) return project;
  return {
    ...project,
    sceneClips: next,
  };
}
