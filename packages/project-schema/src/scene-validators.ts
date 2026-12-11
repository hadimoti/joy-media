/**
 * Pure, dependency-free validators and portable path guards for versioned 3D
 * scene documents, inline meshes, PBR materials, skeletons, animations, and
 * timeline SceneClips.
 */

import type { BipedJointRole } from './biped-rig.js';
import { validateScenePrimitiveSpecV1, type ScenePrimitiveSpecV1 } from './scene-primitives.js';

export type SceneVector3 = readonly [number, number, number];

export type SceneTextureSlot =
  | 'texture'
  | 'baseColorTexture'
  | 'metallicRoughnessTexture'
  | 'normalTexture'
  | 'occlusionTexture'
  | 'emissiveTexture';

export const SCENE_TEXTURE_SLOTS: readonly SceneTextureSlot[] = [
  'texture',
  'baseColorTexture',
  'metallicRoughnessTexture',
  'normalTexture',
  'occlusionTexture',
  'emissiveTexture',
];

export interface SceneMeshGeometryV1 {
  readonly id: string;
  readonly name?: string;
  readonly positions: readonly number[];
  readonly normals?: readonly number[];
  readonly uvs?: readonly number[];
  readonly colors?: readonly number[];
  readonly indices?: readonly number[];
  readonly primitiveMode?: 'triangles';
  readonly primitive?: ScenePrimitiveSpecV1;
}

export interface SceneMaterialV1 {
  readonly color: SceneVector3;
  readonly texture?: string;
  readonly name?: string;
  readonly alpha?: number;
  readonly alphaMode?: 'opaque' | 'mask' | 'blend';
  readonly metallicFactor?: number;
  readonly roughnessFactor?: number;
  readonly emissiveFactor?: SceneVector3;
  readonly baseColorTexture?: string;
  readonly metallicRoughnessTexture?: string;
  readonly normalTexture?: string;
  readonly occlusionTexture?: string;
  readonly emissiveTexture?: string;
  readonly doubleSided?: boolean;
}

export interface SceneSkeletonJointV1 {
  readonly id: string;
  readonly parentId: string | null;
  readonly name?: string;
  readonly role?: BipedJointRole;
  readonly translation: SceneVector3;
  readonly rotation: SceneVector3;
  readonly scale: SceneVector3;
  readonly inverseBindMatrix?: readonly number[];
}

export interface SceneSkeletonV1 {
  readonly version: 1;
  readonly id: string;
  readonly meshNodeId: string;
  readonly joints: readonly SceneSkeletonJointV1[];
  readonly weights: readonly (readonly { readonly jointId: string; readonly weight: number }[])[];
}

export type SceneAnimationInterpolationV1 = 'linear' | 'step' | 'catmull-rom' | 'nlerp' | 'slerp';

export interface SceneAnimationTrackV1 {
  readonly targetKind: 'node' | 'joint';
  readonly targetId: string;
  readonly property: 'translation' | 'rotation' | 'scale';
  readonly interpolation?: SceneAnimationInterpolationV1;
  readonly timesSec: readonly number[];
  readonly values: readonly number[];
}

export interface SceneAnimationClipV1 {
  readonly id: string;
  readonly name?: string;
  readonly durationSec: number;
  readonly tracks: readonly SceneAnimationTrackV1[];
}

export type SceneClipPlaybackMode = 'clamp' | 'hold' | 'loop';

export interface SceneClipTakeV1 {
  readonly animationId: string;
  readonly loopDurationUs?: number;
}

export interface SceneClipV1 {
  readonly id: string;
  readonly sceneId: string;
  readonly compositionId: string;
  readonly trackId: string;
  readonly startUs: number;
  readonly durationUs: number;
  readonly sourceInUs: number;
  readonly playbackRate?: number;
  readonly reversed?: boolean;
  readonly playbackMode?: SceneClipPlaybackMode;
  readonly loopDurationUs?: number;
  readonly activeCameraNodeId?: string;
  readonly linkedClipId?: string;
  readonly take?: SceneClipTakeV1;
}

export const MAX_SCENE_ID_LENGTH = 256;
export const MAX_SCENE_NODES = 10_000;
export const MAX_SCENE_MATERIALS = 1_000;
const MAX_MESHES = 256;
const MAX_MESH_FLOATS = 300_000;
const MAX_MESH_INDICES = 600_000;
const MAX_SKELETONS = 64;
const MAX_SKELETON_JOINTS = 256;
const MAX_SKELETON_VERTICES = 100_000;
const MAX_ANIMATION_CLIPS = 128;
const MAX_ANIMATION_TRACKS = 1024;
const MAX_ANIMATION_KEYS = 20_000;
const WEIGHT_TOLERANCE = 1e-4;

export const MALFORMED_UNICODE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

function isRec(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function isValidSceneId(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.trim().length > 0 &&
    value.length <= MAX_SCENE_ID_LENGTH &&
    !MALFORMED_UNICODE.test(value)
  );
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

function isFiniteNumberArray(value: unknown, maxLength: number): value is readonly number[] {
  return (
    Array.isArray(value) &&
    value.length <= maxLength &&
    value.every((entry) => typeof entry === 'number' && Number.isFinite(entry))
  );
}

/** Canonical portable project-relative paths only. This does not open a file or prove containment on disk. */
export function isPortableSceneAssetPath(path: unknown): path is string {
  if (
    typeof path !== 'string' ||
    path.length === 0 ||
    path.length > 1024 ||
    MALFORMED_UNICODE.test(path)
  ) {
    return false;
  }
  return path
    .split('/')
    .every(
      (part) =>
        part.length > 0 &&
        part.length <= 255 &&
        part !== '.' &&
        part !== '..' &&
        !/[\\%:<>"|?*]/.test(part) &&
        !Array.from(part).some(
          (character) => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127,
        ) &&
        !/[. ]$/.test(part) &&
        !/^(con|prn|aux|nul|conin\$|conout\$|com[1-9¹²³]|lpt[1-9¹²³]) *?(?:\.|$)/i.test(part),
    );
}

/** Resolve a glTF child URI relative to its model, without URL decoding or filesystem access. */
export function resolveSceneAssetReference(modelPath: string, reference: string): string {
  if (!isPortableSceneAssetPath(modelPath) || !isPortableSceneAssetPath(reference)) {
    throw new RangeError('Scene asset reference must be a portable relative path');
  }
  const slash = modelPath.lastIndexOf('/');
  const result = slash < 0 ? reference : `${modelPath.slice(0, slash + 1)}${reference}`;
  if (!isPortableSceneAssetPath(result)) throw new RangeError('Scene asset path is too long');
  return result;
}

export function validateSceneMeshesV1(meshes: unknown): boolean {
  if (!isRec(meshes)) return false;
  const entries = Object.entries(meshes);
  if (entries.length > MAX_MESHES) return false;
  for (const [key, mesh] of entries) {
    if (!isValidSceneId(key) || !isRec(mesh) || mesh.id !== key) return false;
    if (
      mesh.name !== undefined &&
      (typeof mesh.name !== 'string' || MALFORMED_UNICODE.test(mesh.name))
    ) {
      return false;
    }
    if (
      !isFiniteNumberArray(mesh.positions, MAX_MESH_FLOATS) ||
      mesh.positions.length < 9 ||
      mesh.positions.length % 3 !== 0
    ) {
      return false;
    }
    const vertexCount = mesh.positions.length / 3;
    if (mesh.normals !== undefined) {
      if (
        !isFiniteNumberArray(mesh.normals, MAX_MESH_FLOATS) ||
        mesh.normals.length !== mesh.positions.length
      ) {
        return false;
      }
    }
    if (mesh.uvs !== undefined) {
      if (!isFiniteNumberArray(mesh.uvs, MAX_MESH_FLOATS) || mesh.uvs.length !== vertexCount * 2) {
        return false;
      }
    }
    if (mesh.colors !== undefined) {
      if (
        !isFiniteNumberArray(mesh.colors, MAX_MESH_FLOATS) ||
        mesh.colors.length !== mesh.positions.length
      ) {
        return false;
      }
    }
    if (mesh.indices !== undefined) {
      if (
        !Array.isArray(mesh.indices) ||
        mesh.indices.length < 3 ||
        mesh.indices.length > MAX_MESH_INDICES ||
        mesh.indices.length % 3 !== 0 ||
        !mesh.indices.every((idx) => Number.isSafeInteger(idx) && idx >= 0 && idx < vertexCount)
      ) {
        return false;
      }
    }
    if (mesh.primitiveMode !== undefined && mesh.primitiveMode !== 'triangles') return false;
    if (mesh.primitive !== undefined && !validateScenePrimitiveSpecV1(mesh.primitive)) return false;
  }
  return true;
}

export function validateSceneMaterialExtensions(material: Record<string, unknown>): boolean {
  if (
    material.name !== undefined &&
    (typeof material.name !== 'string' || MALFORMED_UNICODE.test(material.name))
  ) {
    return false;
  }
  if (
    material.alpha !== undefined &&
    (typeof material.alpha !== 'number' ||
      !Number.isFinite(material.alpha) ||
      material.alpha < 0 ||
      material.alpha > 1)
  ) {
    return false;
  }
  if (
    material.alphaMode !== undefined &&
    material.alphaMode !== 'opaque' &&
    material.alphaMode !== 'mask' &&
    material.alphaMode !== 'blend'
  ) {
    return false;
  }
  if (
    material.metallicFactor !== undefined &&
    (typeof material.metallicFactor !== 'number' ||
      !Number.isFinite(material.metallicFactor) ||
      material.metallicFactor < 0 ||
      material.metallicFactor > 1)
  ) {
    return false;
  }
  if (
    material.roughnessFactor !== undefined &&
    (typeof material.roughnessFactor !== 'number' ||
      !Number.isFinite(material.roughnessFactor) ||
      material.roughnessFactor < 0 ||
      material.roughnessFactor > 1)
  ) {
    return false;
  }
  if (
    material.emissiveFactor !== undefined &&
    (!isTuple3(material.emissiveFactor) || material.emissiveFactor.some((v) => v < 0))
  ) {
    return false;
  }
  if (material.doubleSided !== undefined && typeof material.doubleSided !== 'boolean') {
    return false;
  }
  for (const slot of SCENE_TEXTURE_SLOTS) {
    if (material[slot] !== undefined && !isPortableSceneAssetPath(material[slot])) {
      return false;
    }
  }
  return true;
}

export function validateSceneSkeletonsV1(
  value: unknown,
  nodes: Readonly<Record<string, unknown>>,
): boolean {
  if (!Array.isArray(value) || value.length > MAX_SKELETONS) return false;
  let totalVertices = 0;
  const seenMeshNodes = new Set<string>();
  const seenIds = new Set<string>();
  for (const skeleton of value) {
    if (
      !isRec(skeleton) ||
      skeleton.version !== 1 ||
      !isValidSceneId(skeleton.id) ||
      seenIds.has(skeleton.id)
    ) {
      return false;
    }
    seenIds.add(skeleton.id);
    if (!isValidSceneId(skeleton.meshNodeId) || !Object.hasOwn(nodes, skeleton.meshNodeId))
      return false;
    const meshNode = nodes[skeleton.meshNodeId];
    if (
      seenMeshNodes.has(skeleton.meshNodeId) ||
      !isRec(meshNode) ||
      (typeof meshNode.model !== 'string' && typeof meshNode.meshId !== 'string')
    ) {
      return false;
    }
    seenMeshNodes.add(skeleton.meshNodeId);
    if (
      !Array.isArray(skeleton.joints) ||
      skeleton.joints.length === 0 ||
      skeleton.joints.length > MAX_SKELETON_JOINTS ||
      !Array.isArray(skeleton.weights) ||
      skeleton.weights.length === 0
    ) {
      return false;
    }
    totalVertices += skeleton.weights.length;
    if (totalVertices > MAX_SKELETON_VERTICES) return false;

    const joints = new Map<string, Record<string, unknown>>();
    for (const joint of skeleton.joints) {
      if (
        !isRec(joint) ||
        !isValidSceneId(joint.id) ||
        joints.has(joint.id) ||
        !(joint.parentId === null || isValidSceneId(joint.parentId)) ||
        !isTuple3(joint.translation) ||
        !isTuple3(joint.rotation) ||
        !isTuple3(joint.scale)
      ) {
        return false;
      }
      if (
        joint.name !== undefined &&
        (typeof joint.name !== 'string' || MALFORMED_UNICODE.test(joint.name))
      ) {
        return false;
      }
      if (
        joint.inverseBindMatrix !== undefined &&
        (!isFiniteNumberArray(joint.inverseBindMatrix, 16) || joint.inverseBindMatrix.length !== 16)
      ) {
        return false;
      }
      joints.set(joint.id, joint);
    }
    for (const joint of joints.values()) {
      if (joint.parentId !== null && !joints.has(joint.parentId as string)) return false;
    }
    const completed = new Set<string>();
    for (const jointId of joints.keys()) {
      const path = new Set<string>();
      let current: string | null = jointId;
      while (current !== null && !completed.has(current)) {
        if (path.has(current)) return false;
        path.add(current);
        current = joints.get(current)!.parentId as string | null;
      }
      for (const visited of path) completed.add(visited);
    }
    for (const influences of skeleton.weights) {
      if (!Array.isArray(influences) || influences.length === 0 || influences.length > 4)
        return false;
      const used = new Set<string>();
      let sum = 0;
      for (const inf of influences) {
        if (
          !isRec(inf) ||
          !isValidSceneId(inf.jointId) ||
          !joints.has(inf.jointId) ||
          used.has(inf.jointId) ||
          typeof inf.weight !== 'number' ||
          !Number.isFinite(inf.weight) ||
          inf.weight <= 0 ||
          inf.weight > 1
        ) {
          return false;
        }
        used.add(inf.jointId);
        sum += inf.weight;
      }
      if (Math.abs(sum - 1) > WEIGHT_TOLERANCE) return false;
    }
  }
  return true;
}

export function validateSceneAnimationsV1(
  animations: unknown,
  nodes: Readonly<Record<string, unknown>>,
  rigs: unknown,
  skeletons: unknown,
): boolean {
  if (!Array.isArray(animations) || animations.length > MAX_ANIMATION_CLIPS) return false;
  const jointIds = new Set<string>();
  for (const rigList of [rigs, skeletons]) {
    if (!Array.isArray(rigList)) continue;
    for (const rig of rigList) {
      if (!isRec(rig) || !Array.isArray(rig.joints)) continue;
      for (const joint of rig.joints) {
        if (isRec(joint) && typeof joint.id === 'string') jointIds.add(joint.id);
      }
    }
  }
  const clipIds = new Set<string>();
  for (const clip of animations) {
    if (!isRec(clip) || !isValidSceneId(clip.id) || clipIds.has(clip.id)) return false;
    clipIds.add(clip.id);
    if (
      clip.name !== undefined &&
      (typeof clip.name !== 'string' || MALFORMED_UNICODE.test(clip.name))
    ) {
      return false;
    }
    if (
      typeof clip.durationSec !== 'number' ||
      !Number.isFinite(clip.durationSec) ||
      clip.durationSec <= 0
    ) {
      return false;
    }
    if (!Array.isArray(clip.tracks) || clip.tracks.length > MAX_ANIMATION_TRACKS) return false;
    for (const track of clip.tracks) {
      if (!isRec(track)) return false;
      if (track.targetKind !== 'node' && track.targetKind !== 'joint') return false;
      if (!isValidSceneId(track.targetId)) return false;
      if (track.targetKind === 'node' && !Object.hasOwn(nodes, track.targetId)) return false;
      if (track.targetKind === 'joint' && !jointIds.has(track.targetId)) return false;
      if (
        track.property !== 'translation' &&
        track.property !== 'rotation' &&
        track.property !== 'scale'
      ) {
        return false;
      }
      if (
        track.interpolation !== undefined &&
        track.interpolation !== 'linear' &&
        track.interpolation !== 'step' &&
        track.interpolation !== 'catmull-rom' &&
        track.interpolation !== 'nlerp' &&
        track.interpolation !== 'slerp'
      ) {
        return false;
      }
      if (!isFiniteNumberArray(track.timesSec, MAX_ANIMATION_KEYS) || track.timesSec.length === 0) {
        return false;
      }
      let prevTime = -1;
      for (const time of track.timesSec) {
        if (time < 0 || time <= prevTime) return false;
        prevTime = time;
      }
      if (
        !isFiniteNumberArray(track.values, MAX_ANIMATION_KEYS * 3) ||
        track.values.length !== track.timesSec.length * 3
      ) {
        return false;
      }
    }
  }
  return true;
}

export function validateSceneClipV1(
  clip: unknown,
  key: string,
  sceneDocuments?: Readonly<Record<string, unknown>>,
): boolean {
  if (!isRec(clip) || clip.id !== key || !isValidSceneId(key)) return false;
  if (!isValidSceneId(clip.sceneId)) return false;
  if (sceneDocuments !== undefined && !Object.hasOwn(sceneDocuments, clip.sceneId)) return false;
  if (!isValidSceneId(clip.compositionId) || !isValidSceneId(clip.trackId)) return false;
  if (typeof clip.startUs !== 'number' || !Number.isSafeInteger(clip.startUs) || clip.startUs < 0) {
    return false;
  }
  if (
    typeof clip.durationUs !== 'number' ||
    !Number.isSafeInteger(clip.durationUs) ||
    clip.durationUs <= 0
  ) {
    return false;
  }
  if (!Number.isSafeInteger(clip.startUs + clip.durationUs)) return false;
  if (
    typeof clip.sourceInUs !== 'number' ||
    !Number.isSafeInteger(clip.sourceInUs) ||
    clip.sourceInUs < 0
  ) {
    return false;
  }
  if (
    clip.playbackRate !== undefined &&
    (typeof clip.playbackRate !== 'number' ||
      !Number.isFinite(clip.playbackRate) ||
      clip.playbackRate < 0 ||
      clip.playbackRate > 100)
  ) {
    return false;
  }
  if (clip.reversed !== undefined && typeof clip.reversed !== 'boolean') {
    return false;
  }
  if (
    clip.playbackMode !== undefined &&
    clip.playbackMode !== 'clamp' &&
    clip.playbackMode !== 'hold' &&
    clip.playbackMode !== 'loop'
  ) {
    return false;
  }
  if (
    clip.loopDurationUs !== undefined &&
    (typeof clip.loopDurationUs !== 'number' ||
      !Number.isSafeInteger(clip.loopDurationUs) ||
      clip.loopDurationUs <= 0)
  ) {
    return false;
  }
  if (clip.activeCameraNodeId !== undefined && !isValidSceneId(clip.activeCameraNodeId))
    return false;
  if (clip.linkedClipId !== undefined && !isValidSceneId(clip.linkedClipId)) return false;
  if (clip.take !== undefined) {
    const take = clip.take;
    if (!isRec(take)) return false;
    if (
      !Object.keys(take).every(
        (takeKey) => takeKey === 'animationId' || takeKey === 'loopDurationUs',
      )
    ) {
      return false;
    }
    if (!isValidSceneId(take.animationId)) return false;
    const animationId = take.animationId;
    if (
      take.loopDurationUs !== undefined &&
      (typeof take.loopDurationUs !== 'number' ||
        !Number.isSafeInteger(take.loopDurationUs) ||
        take.loopDurationUs <= 0)
    ) {
      return false;
    }
    if (sceneDocuments !== undefined) {
      const sceneDoc = sceneDocuments[clip.sceneId];
      if (isRec(sceneDoc)) {
        const animations = sceneDoc.animations === undefined ? [] : sceneDoc.animations;
        if (
          !Array.isArray(animations) ||
          !animations.some((anim) => isRec(anim) && anim.id === animationId)
        ) {
          return false;
        }
      }
    }
  }
  return true;
}
