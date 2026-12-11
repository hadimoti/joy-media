/**
 * Versioned 3D scene interchange, legacy joy.3d.v1 migration, portable resource
 * resolution, missing-texture loss reporting, and glTF 2.0 / GLB binary round-trip.
 *
 * Pure ES2022 + dependency-free (browser-safe & Node-safe).
 */

import {
  computeBipedJointWorldMatrices,
  invertJointMat4,
  validateBipedRigsV1,
  type BipedJointV1,
  type BipedRigV1,
} from './biped-rig.js';
import { GLB_INTAKE_CEILINGS } from './offline-3d-budget.js';
import { computeSceneWorldMatrices, validateScenePrimitiveSpecV1 } from './scene-primitives.js';
import {
  isPortableSceneAssetPath,
  isValidSceneId,
  SCENE_TEXTURE_SLOTS,
  validateSceneSkeletonsV1,
  type SceneAnimationClipV1,
  type SceneAnimationInterpolationV1,
  type SceneAnimationTrackV1,
  type SceneClipV1,
  type SceneMaterialV1,
  type SceneMeshGeometryV1,
  type SceneSkeletonJointV1,
  type SceneSkeletonV1,
  type SceneTextureSlot,
  type SceneVector3,
} from './scene-validators.js';
import type { CompositionV1, JoyProjectV1, JsonValue, SceneDocumentV1, SceneNodeV1 } from './v1.js';
import { validateSceneDocumentV1 } from './v1.js';

export interface LegacyThreeDSceneStateInput {
  readonly version: 1;
  readonly sceneId: string;
  readonly sourceRefs: readonly string[];
  readonly camera: {
    readonly position: SceneVector3;
    readonly target: SceneVector3;
  };
  readonly model: {
    readonly position: SceneVector3;
    readonly rotation: SceneVector3;
    readonly scale: SceneVector3;
  };
  readonly light: {
    readonly intensity: number;
    readonly color: string;
  };
  readonly material: {
    readonly colors: readonly string[];
  };
}

export interface SceneMissingTextureLoss {
  readonly materialId: string;
  readonly slot: SceneTextureSlot;
  readonly expectedRelativePath: string;
  readonly affectedNodeIds: readonly string[];
  readonly fallbackApplied: 'solid-base-color' | 'default-pbr-scalar';
  readonly relinkAction: string;
  readonly message: string;
}

export interface SceneInvalidResourceRef {
  readonly ownerKind: 'material' | 'node';
  readonly ownerId: string;
  readonly slot?: SceneTextureSlot;
  readonly reference: string;
  readonly reason:
    'non-portable-path' | 'traversal' | 'external-url' | 'cross-project-escape' | 'symlink-escape';
}

export interface SceneResolvedTextureEntry {
  readonly materialId: string;
  readonly slot: SceneTextureSlot;
  readonly relativePath: string;
  readonly resolvedLocation: string;
  readonly bytes?: number;
}

export interface SceneResourceResolutionReport {
  readonly ok: boolean;
  readonly sceneId: string;
  readonly resolvedTextures: readonly SceneResolvedTextureEntry[];
  readonly missingTextures: readonly SceneMissingTextureLoss[];
  readonly invalidReferences: readonly SceneInvalidResourceRef[];
  readonly sceneValid: boolean;
}

export interface SceneMigrationReport {
  readonly project: JoyProjectV1;
  readonly migratedSceneIds: readonly string[];
  readonly migratedClipIds: readonly string[];
  readonly warnings: readonly string[];
}

export interface GlbExportOptions {
  readonly textureBytes?: ReadonlyMap<string, Uint8Array>;
  readonly embedTextures?: boolean;
  readonly bufferUri?: string;
  readonly embedBufferDataUri?: boolean;
}

export interface GlbAccessorSummary {
  readonly index: number;
  readonly componentType: number;
  readonly type: string;
  readonly count: number;
  readonly byteOffset: number;
  readonly byteLength: number;
  readonly min?: readonly number[];
  readonly max?: readonly number[];
}

export interface ParsedGlbPackage {
  readonly header: {
    readonly magic: number;
    readonly version: number;
    readonly byteLength: number;
  };
  readonly gltf: Readonly<Record<string, unknown>>;
  readonly binChunk: Uint8Array;
  readonly accessorsSummary: readonly GlbAccessorSummary[];
  readonly imageUris: readonly string[];
  readonly validationIssues: readonly string[];
}

export interface GlbIntakeCaps {
  readonly maxGlbBytes?: number;
  readonly maxNodes?: number;
  readonly maxHierarchyDepth?: number;
  readonly maxPrimitivesPerMesh?: number;
  readonly maxAggregateVertices?: number;
  readonly maxAggregateTriangles?: number;
  readonly maxEmbeddedImageBytes?: number;
  readonly maxTotalEmbeddedImageBytes?: number;
  readonly maxWorkingMemoryBytes?: number;
}

export interface GlbSceneStagingOptions {
  readonly camera?: 'imported' | 'fit';
  readonly lighting?: 'imported' | 'three-point' | 'none';
}

export interface ExtractedGlbImageBlob {
  readonly imageIndex: number;
  readonly name?: string;
  readonly mimeType: 'image/png' | 'image/jpeg';
  readonly byteLength: number;
  readonly sha256: string;
  readonly relativePath: string;
  readonly bytes: Uint8Array;
}

export interface GlbIntakePreflightResult {
  readonly ok: true;
  readonly glbBytes: number;
  readonly nodeCount: number;
  readonly maxHierarchyDepth: number;
  readonly meshCount: number;
  readonly primitiveCount: number;
  readonly aggregateVertices: number;
  readonly aggregateTriangles: number;
  readonly embeddedImageCount: number;
  readonly totalEmbeddedImageBytes: number;
  readonly allocationEstimateBytes: number;
  readonly effectiveCaps: Required<GlbIntakeCaps>;
}

export interface SceneWorldBoundsV1 {
  readonly min: SceneVector3;
  readonly max: SceneVector3;
  readonly center: SceneVector3;
  readonly size: SceneVector3;
  readonly radius: number;
  readonly hasGeometry: boolean;
}

export interface GlbImportOptions {
  readonly sceneId?: string;
  readonly availableResources?:
    | ReadonlyMap<
        string,
        { readonly bytes?: number; readonly resolvedLocation?: string } | Uint8Array
      >
    | ReadonlySet<string>
    | readonly string[];
  readonly projectPrefix?: string;
  readonly intakeCaps?: GlbIntakeCaps;
  readonly staging?: GlbSceneStagingOptions;
}

export interface GlbImportResult {
  readonly scene: SceneDocumentV1;
  readonly resourceReport: SceneResourceResolutionReport;
  readonly parsedGlb: ParsedGlbPackage;
  readonly embeddedImages: readonly ExtractedGlbImageBlob[];
  readonly allocationEstimateBytes: number;
  readonly stagingApplied: {
    readonly fittedCameraNodeId?: string;
    readonly createdLights: readonly string[];
  };
}

const HEX_COLOR = /^#([\da-f]{2})([\da-f]{2})([\da-f]{2})$/iu;
const GLB_MAGIC = 0x46546c67;
const GLB_VERSION = 2;
const GLB_CHUNK_JSON = 0x4e4f534a;
const GLB_CHUNK_BIN = 0x004e4942;

const COMPONENT_BYTE = 5120;
const COMPONENT_UNSIGNED_BYTE = 5121;
const COMPONENT_SHORT = 5122;
const COMPONENT_UNSIGNED_SHORT = 5123;
const COMPONENT_UNSIGNED_INT = 5125;
const COMPONENT_FLOAT = 5126;

function isRec(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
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

function parseHexColorRgb(hex: string): SceneVector3 {
  const match = HEX_COLOR.exec(hex.trim());
  if (match === null) return [1, 1, 1];
  return [
    Number.parseInt(match[1]!, 16) / 255,
    Number.parseInt(match[2]!, 16) / 255,
    Number.parseInt(match[3]!, 16) / 255,
  ];
}

function lookAtEulerXyz(position: SceneVector3, target: SceneVector3): SceneVector3 {
  const zx = position[0] - target[0];
  const zy = position[1] - target[1];
  const zz = position[2] - target[2];
  const zLen = Math.hypot(zx, zy, zz);
  if (zLen === 0) return [0, 0, 0];
  const nzX = zx / zLen;
  const nzY = zy / zLen;
  const nzZ = zz / zLen;
  let xx = nzZ;
  let xy = 0;
  let xz = -nzX;
  const xLen = Math.hypot(xx, xy, xz);
  if (xLen < 1e-6) {
    xx = 1;
    xy = 0;
    xz = 0;
  } else {
    xx /= xLen;
    xz /= xLen;
  }
  const yx = nzY * xz - nzZ * xy;
  const yy = nzZ * xx - nzX * xz;
  const yz = nzX * xy - nzY * xx;
  const ey = Math.asin(Math.max(-1, Math.min(1, nzX)));
  if (Math.abs(nzX) < 0.9999999) {
    return [Math.atan2(-nzY, nzZ), ey, Math.atan2(-yx, xx)];
  }
  return [Math.atan2(yz, yy), ey, 0];
}

function sanitizeLegacyModelRef(ref: string): string | undefined {
  const normalized = ref.replaceAll('\\', '/').replace(/^\.\//, '');
  if (/\.(?:glb|gltf)$/i.test(normalized) && isPortableSceneAssetPath(normalized)) {
    return normalized;
  }
  return undefined;
}

export function convertLegacyThreeDSceneStateToSceneDocument(
  legacy: LegacyThreeDSceneStateInput,
): SceneDocumentV1 & { readonly legacyOrigin: JsonValue } {
  if (
    !isRec(legacy) ||
    legacy.version !== 1 ||
    !isValidSceneId(legacy.sceneId) ||
    !Array.isArray(legacy.sourceRefs) ||
    !isRec(legacy.camera) ||
    !isTuple3(legacy.camera.position) ||
    !isTuple3(legacy.camera.target) ||
    !isRec(legacy.model) ||
    !isTuple3(legacy.model.position) ||
    !isTuple3(legacy.model.rotation) ||
    !isTuple3(legacy.model.scale) ||
    !isRec(legacy.light) ||
    typeof legacy.light.intensity !== 'number' ||
    !Number.isFinite(legacy.light.intensity) ||
    typeof legacy.light.color !== 'string' ||
    !isRec(legacy.material) ||
    !Array.isArray(legacy.material.colors)
  ) {
    throw new RangeError('Invalid legacy joy.3d.v1 scene state.');
  }

  const materials: Record<string, SceneMaterialV1> = {};
  legacy.material.colors.forEach((hex, index) => {
    materials[`material-${index}`] = {
      name: `Material ${index + 1}`,
      color: parseHexColorRgb(hex),
      metallicFactor: 0,
      roughnessFactor: 1,
    };
  });
  const firstModelRef = legacy.sourceRefs
    .map(sanitizeLegacyModelRef)
    .find((candidate): candidate is string => candidate !== undefined);
  const firstMaterialId = Object.keys(materials)[0];
  const modelNode: SceneNodeV1 = {
    id: 'model',
    parentId: null,
    name: 'Model',
    translation: [...legacy.model.position],
    rotation: [...legacy.model.rotation],
    scale: [...legacy.model.scale],
    ...(firstModelRef === undefined ? {} : { model: firstModelRef }),
    ...(firstMaterialId === undefined ? {} : { materialId: firstMaterialId }),
  };
  const cameraNode: SceneNodeV1 = {
    id: 'camera',
    parentId: null,
    name: 'Camera',
    translation: [...legacy.camera.position],
    rotation: lookAtEulerXyz(legacy.camera.position, legacy.camera.target),
    scale: [1, 1, 1],
    camera: { verticalFovDeg: 50, near: 0.1, far: 1000 },
  };
  const lightNode: SceneNodeV1 = {
    id: 'light',
    parentId: null,
    name: 'Directional Light',
    translation: [5, 8, 5],
    rotation: [0, 0, 0],
    scale: [1, 1, 1],
    light: {
      kind: 'directional',
      color: parseHexColorRgb(legacy.light.color),
      intensity: Math.max(0, legacy.light.intensity),
    },
  };
  const doc: SceneDocumentV1 & { readonly legacyOrigin: JsonValue } = {
    version: 1,
    id: legacy.sceneId,
    activeCameraNodeId: 'camera',
    nodes: { model: modelNode, camera: cameraNode, light: lightNode },
    materials,
    legacyOrigin: {
      sourceFormat: 'joy.3d.v1',
      sourceRefs: [...legacy.sourceRefs],
      cameraTarget: [...legacy.camera.target],
    },
  };
  if (!validateSceneDocumentV1(doc)) {
    throw new Error(`Legacy scene "${legacy.sceneId}" could not be converted to SceneDocumentV1.`);
  }
  return doc;
}

export function migrateProjectLegacyThreeDScenes(project: JoyProjectV1): SceneMigrationReport {
  const rawScenes = project.pluginData['joy.3d.v1'];
  const rawBindings = project.pluginData['joy.3d.clipScenes.v1'];
  const sceneDocuments: Record<string, SceneDocumentV1> = { ...(project.sceneDocuments ?? {}) };
  const sceneClips: Record<string, SceneClipV1> = { ...(project.sceneClips ?? {}) };
  const migratedSceneIds: string[] = [];
  const migratedClipIds: string[] = [];
  const warnings: string[] = [];

  if (isRec(rawScenes)) {
    for (const [key, value] of Object.entries(rawScenes)) {
      if (Object.hasOwn(sceneDocuments, key)) continue;
      if (!isRec(value) || value.sceneId !== key) {
        warnings.push(`Skipped malformed legacy scene "${key}".`);
        continue;
      }
      try {
        sceneDocuments[key] = convertLegacyThreeDSceneStateToSceneDocument(
          value as unknown as LegacyThreeDSceneStateInput,
        );
        migratedSceneIds.push(key);
      } catch (error) {
        warnings.push(
          `Skipped legacy scene "${key}": ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
  }

  if (isRec(rawBindings)) {
    for (const [clipId, sceneId] of Object.entries(rawBindings)) {
      if (Object.hasOwn(sceneClips, clipId)) continue;
      if (typeof sceneId !== 'string' || !Object.hasOwn(sceneDocuments, sceneId)) {
        warnings.push(`Skipped legacy scene binding "${clipId}" -> "${String(sceneId)}".`);
        continue;
      }
      const placement = findClipPlacement(project.compositions, clipId);
      if (placement === undefined) {
        warnings.push(`Skipped legacy scene binding "${clipId}" because no timeline clip exists.`);
        continue;
      }
      sceneClips[clipId] = {
        id: clipId,
        sceneId,
        compositionId: placement.compositionId,
        trackId: placement.trackId,
        startUs: placement.startUs,
        durationUs: placement.durationUs,
        sourceInUs: placement.sourceInUs,
        playbackMode: 'clamp',
      };
      migratedClipIds.push(clipId);
    }
  }

  const nextProject: JoyProjectV1 = {
    ...project,
    ...(Object.keys(sceneDocuments).length > 0 ? { sceneDocuments } : {}),
    ...(Object.keys(sceneClips).length > 0 ? { sceneClips } : {}),
  };
  return { project: nextProject, migratedSceneIds, migratedClipIds, warnings };
}

function findClipPlacement(
  compositions: Readonly<Record<string, CompositionV1>>,
  clipId: string,
):
  | {
      compositionId: string;
      trackId: string;
      startUs: number;
      durationUs: number;
      sourceInUs: number;
    }
  | undefined {
  for (const composition of Object.values(compositions)) {
    for (const track of composition.tracks) {
      for (const clip of track.clips) {
        if (clip.id === clipId) {
          return {
            compositionId: composition.id,
            trackId: track.id,
            startUs: clip.startUs,
            durationUs: clip.durationUs,
            sourceInUs: clip.kind === 'video' ? clip.sourceInUs : 0,
          };
        }
      }
    }
  }
  return undefined;
}

export function classifySceneResourceUriRejection(
  rawReference: string,
): 'non-portable-path' | 'traversal' | 'external-url' | 'cross-project-escape' | null {
  if (/^(?:https?|wss?|ftp|file):/i.test(rawReference) || rawReference.startsWith('//')) {
    return 'external-url';
  }
  let decoded = rawReference;
  try {
    decoded = decodeURIComponent(rawReference);
  } catch {
    return 'non-portable-path';
  }
  if (
    decoded
      .replaceAll('\\', '/')
      .split('/')
      .some((segment) => segment === '..')
  ) {
    return 'traversal';
  }
  if (!isPortableSceneAssetPath(rawReference)) {
    return 'non-portable-path';
  }
  return null;
}

export function resolveSceneResources(
  scene: SceneDocumentV1,
  availableResources:
    | ReadonlyMap<
        string,
        { readonly bytes?: number; readonly resolvedLocation?: string } | Uint8Array
      >
    | ReadonlySet<string>
    | readonly string[],
  options: { readonly projectPrefix?: string } = {},
): SceneResourceResolutionReport {
  const resourceMap = new Map<
    string,
    { readonly bytes?: number; readonly resolvedLocation: string }
  >();
  if (Array.isArray(availableResources) || availableResources instanceof Set) {
    for (const key of availableResources as Iterable<string>) {
      const normalized = normalizeLookupKey(key, options.projectPrefix);
      if (normalized === undefined) continue;
      resourceMap.set(normalized, { resolvedLocation: normalized });
    }
  } else {
    const map = availableResources as ReadonlyMap<
      string,
      { readonly bytes?: number; readonly resolvedLocation?: string } | Uint8Array
    >;
    for (const [key, value] of map.entries()) {
      const normalized = normalizeLookupKey(key, options.projectPrefix);
      if (normalized === undefined) continue;
      if (value instanceof Uint8Array) {
        resourceMap.set(normalized, { bytes: value.byteLength, resolvedLocation: normalized });
      } else {
        resourceMap.set(normalized, {
          ...(value.bytes === undefined ? {} : { bytes: value.bytes }),
          resolvedLocation: value.resolvedLocation ?? normalized,
        });
      }
    }
  }

  const nodesByMaterial = new Map<string, string[]>();
  const invalidReferences: SceneInvalidResourceRef[] = [];

  for (const node of Object.values(scene.nodes)) {
    if (node.materialId !== undefined) {
      const list = nodesByMaterial.get(node.materialId) ?? [];
      list.push(node.id);
      nodesByMaterial.set(node.materialId, list);
    }
    if (node.model !== undefined) {
      const rejection = classifySceneResourceUriRejection(node.model);
      if (rejection !== null) {
        invalidReferences.push({
          ownerKind: 'node',
          ownerId: node.id,
          reference: node.model,
          reason: rejection,
        });
      }
    }
  }

  const resolvedTextures: SceneResolvedTextureEntry[] = [];
  const missingTextures: SceneMissingTextureLoss[] = [];

  for (const [materialId, rawMaterial] of Object.entries(scene.materials)) {
    const material = rawMaterial as unknown as Record<string, unknown>;
    const affectedNodeIds = (nodesByMaterial.get(materialId) ?? []).slice().sort();
    for (const slot of SCENE_TEXTURE_SLOTS) {
      const ref = material[slot];
      if (typeof ref !== 'string') continue;
      if (slot === 'texture' && material.baseColorTexture === ref) continue;
      const rejection = classifySceneResourceUriRejection(ref);
      if (rejection !== null) {
        invalidReferences.push({
          ownerKind: 'material',
          ownerId: materialId,
          slot,
          reference: ref,
          reason: rejection,
        });
        continue;
      }
      const resolved = resourceMap.get(ref);
      if (resolved === undefined) {
        const fallbackApplied =
          slot === 'texture' || slot === 'baseColorTexture'
            ? 'solid-base-color'
            : 'default-pbr-scalar';
        missingTextures.push({
          materialId,
          slot,
          expectedRelativePath: ref,
          affectedNodeIds,
          fallbackApplied,
          relinkAction: `Restore or relink texture "${ref}" inside project root for material "${materialId}" in scene "${scene.id}".`,
          message: `Missing texture "${ref}" for material "${materialId}" (${slot}); applied ${fallbackApplied} fallback.`,
        });
      } else {
        resolvedTextures.push({
          materialId,
          slot,
          relativePath: ref,
          resolvedLocation: resolved.resolvedLocation,
          ...(resolved.bytes === undefined ? {} : { bytes: resolved.bytes }),
        });
      }
    }
  }

  return {
    ok: missingTextures.length === 0 && invalidReferences.length === 0,
    sceneId: scene.id,
    resolvedTextures,
    missingTextures,
    invalidReferences,
    sceneValid: validateSceneDocumentV1(scene),
  };
}

function normalizeLookupKey(raw: string, projectPrefix?: string): string | undefined {
  let clean = raw.replaceAll('\\', '/').replace(/^\.\//, '');
  if (projectPrefix !== undefined && projectPrefix.length > 0) {
    const prefix = projectPrefix.replaceAll('\\', '/').replace(/\/+$/, '') + '/';
    if (!clean.startsWith(prefix)) return undefined;
    clean = clean.slice(prefix.length);
  }
  return isPortableSceneAssetPath(clean) ? clean : undefined;
}

// ============================================================================
// Quaternion / Euler XYZ / Matrix Math (glTF 2.0 <-> JOY SceneDocumentV1)
// ============================================================================

export function eulerXyzToQuaternion(
  euler: SceneVector3,
): readonly [number, number, number, number] {
  const [x, y, z] = euler;
  const c1 = Math.cos(x / 2);
  const c2 = Math.cos(y / 2);
  const c3 = Math.cos(z / 2);
  const s1 = Math.sin(x / 2);
  const s2 = Math.sin(y / 2);
  const s3 = Math.sin(z / 2);
  return [
    s1 * c2 * c3 + c1 * s2 * s3,
    c1 * s2 * c3 - s1 * c2 * s3,
    c1 * c2 * s3 + s1 * s2 * c3,
    c1 * c2 * c3 - s1 * s2 * s3,
  ];
}

export function quaternionToEulerXyz(
  quat: readonly [number, number, number, number],
): SceneVector3 {
  const len = Math.hypot(quat[0], quat[1], quat[2], quat[3]) || 1;
  const x = quat[0] / len;
  const y = quat[1] / len;
  const z = quat[2] / len;
  const w = quat[3] / len;

  const xx = x * x;
  const yy = y * y;
  const zz = z * z;
  const xy = x * y;
  const xz = x * z;
  const yz = y * z;
  const wx = w * x;
  const wy = w * y;
  const wz = w * z;

  const m11 = 1 - 2 * (yy + zz);
  const m12 = 2 * (xy - wz);
  const m13 = 2 * (xz + wy);
  const m22 = 1 - 2 * (xx + zz);
  const m23 = 2 * (yz - wx);
  const m32 = 2 * (yz + wx);
  const m33 = 1 - 2 * (xx + yy);

  const clamped = Math.max(-1, Math.min(1, m13));
  const ey = Math.asin(clamped);
  let ex: number;
  let ez: number;
  if (Math.abs(m13) < 0.9999999) {
    ex = Math.atan2(-m23, m33);
    ez = Math.atan2(-m12, m11);
  } else {
    ex = Math.atan2(m32, m22);
    ez = 0;
  }
  return [ex, ey, ez];
}

// ============================================================================
// glTF 2.0 / GLB Binary Export
// ============================================================================

class BinaryAccumulator {
  private chunks: Uint8Array[] = [];
  private offset = 0;

  get byteLength(): number {
    return this.offset;
  }

  append(bytes: Uint8Array): { readonly byteOffset: number; readonly byteLength: number } {
    const pad = (4 - (this.offset % 4)) % 4;
    if (pad > 0) {
      this.chunks.push(new Uint8Array(pad));
      this.offset += pad;
    }
    const byteOffset = this.offset;
    this.chunks.push(bytes);
    this.offset += bytes.byteLength;
    return { byteOffset, byteLength: bytes.byteLength };
  }

  toUint8Array(): Uint8Array {
    const pad = (4 - (this.offset % 4)) % 4;
    const total = this.offset + pad;
    const out = new Uint8Array(total);
    let cursor = 0;
    for (const chunk of this.chunks) {
      out.set(chunk, cursor);
      cursor += chunk.byteLength;
    }
    return out;
  }
}

function f32Bytes(values: readonly number[]): Uint8Array {
  const buf = new ArrayBuffer(values.length * 4);
  const view = new DataView(buf);
  for (let i = 0; i < values.length; i += 1) {
    view.setFloat32(i * 4, values[i]!, true);
  }
  return new Uint8Array(buf);
}

function u16Bytes(values: readonly number[]): Uint8Array {
  const buf = new ArrayBuffer(values.length * 2);
  const view = new DataView(buf);
  for (let i = 0; i < values.length; i += 1) {
    view.setUint16(i * 2, values[i]!, true);
  }
  return new Uint8Array(buf);
}

function u32Bytes(values: readonly number[]): Uint8Array {
  const buf = new ArrayBuffer(values.length * 4);
  const view = new DataView(buf);
  for (let i = 0; i < values.length; i += 1) {
    view.setUint32(i * 4, values[i]!, true);
  }
  return new Uint8Array(buf);
}

function computeVec3Bounds(values: readonly number[]): {
  readonly min: [number, number, number];
  readonly max: [number, number, number];
} {
  const min: [number, number, number] = [values[0]!, values[1]!, values[2]!];
  const max: [number, number, number] = [values[0]!, values[1]!, values[2]!];
  for (let i = 3; i < values.length; i += 3) {
    const x = values[i]!,
      y = values[i + 1]!,
      z = values[i + 2]!;
    if (x < min[0]) min[0] = x;
    if (y < min[1]) min[1] = y;
    if (z < min[2]) min[2] = z;
    if (x > max[0]) max[0] = x;
    if (y > max[1]) max[1] = y;
    if (z > max[2]) max[2] = z;
  }
  return { min, max };
}

type UnifiedSkinSource = {
  readonly kind: 'biped' | 'skeleton';
  readonly id?: string;
  readonly meshNodeId: string;
  readonly joints: readonly (BipedJointV1 | SceneSkeletonJointV1)[];
  readonly weights: readonly (readonly { readonly jointId: string; readonly weight: number }[])[];
};

export function exportSceneDocumentToGltf(
  scene: SceneDocumentV1,
  options: GlbExportOptions = {},
): { readonly gltf: Record<string, unknown>; readonly bin: Uint8Array } {
  if (!validateSceneDocumentV1(scene)) {
    throw new RangeError(
      `Cannot export invalid SceneDocumentV1 "${String((scene as { id?: unknown })?.id)}".`,
    );
  }

  const binAcc = new BinaryAccumulator();
  const bufferViews: Record<string, unknown>[] = [];
  const accessors: Record<string, unknown>[] = [];

  const pushViewAndAccessor = (
    bytes: Uint8Array,
    componentType: number,
    type: string,
    count: number,
    target?: number,
    min?: readonly number[],
    max?: readonly number[],
  ): number => {
    const { byteOffset, byteLength } = binAcc.append(bytes);
    const bvIndex = bufferViews.length;
    bufferViews.push({
      buffer: 0,
      byteOffset,
      byteLength,
      ...(target === undefined ? {} : { target }),
    });
    const accIndex = accessors.length;
    accessors.push({
      bufferView: bvIndex,
      byteOffset: 0,
      componentType,
      count,
      type,
      ...(min === undefined ? {} : { min: [...min] }),
      ...(max === undefined ? {} : { max: [...max] }),
    });
    return accIndex;
  };

  // 1. Images, Samplers, Textures, Materials
  const images: Record<string, unknown>[] = [];
  const textures: Record<string, unknown>[] = [];
  const imageIndexByPath = new Map<string, number>();

  const ensureTexture = (relativePath: string): { index: number } => {
    let imgIdx = imageIndexByPath.get(relativePath);
    if (imgIdx === undefined) {
      imgIdx = images.length;
      const embedded =
        options.embedTextures === true ? options.textureBytes?.get(relativePath) : undefined;
      if (embedded !== undefined) {
        const { byteOffset, byteLength } = binAcc.append(embedded);
        const bvIndex = bufferViews.length;
        bufferViews.push({ buffer: 0, byteOffset, byteLength });
        images.push({
          name: relativePath,
          bufferView: bvIndex,
          mimeType:
            relativePath.toLowerCase().endsWith('.jpg') ||
            relativePath.toLowerCase().endsWith('.jpeg')
              ? 'image/jpeg'
              : 'image/png',
          extras: { joyRelativePath: relativePath },
        });
      } else {
        images.push({
          name: relativePath,
          uri: relativePath,
          extras: { joyRelativePath: relativePath },
        });
      }
      imageIndexByPath.set(relativePath, imgIdx);
    }
    const texIndex = textures.length;
    textures.push({ sampler: 0, source: imgIdx });
    return { index: texIndex };
  };

  const materialEntries = Object.entries(scene.materials);
  const materialIndexById = new Map<string, number>();
  const gltfMaterials: Record<string, unknown>[] = [];
  for (const [matId, rawMat] of materialEntries) {
    const mat = rawMat as SceneMaterialV1;
    const matIndex = gltfMaterials.length;
    materialIndexById.set(matId, matIndex);
    const baseTexPath = mat.baseColorTexture ?? mat.texture;
    const pbr: Record<string, unknown> = {
      baseColorFactor: [mat.color[0], mat.color[1], mat.color[2], mat.alpha ?? 1],
      metallicFactor: mat.metallicFactor ?? 0,
      roughnessFactor: mat.roughnessFactor ?? 1,
    };
    if (baseTexPath !== undefined) pbr.baseColorTexture = ensureTexture(baseTexPath);
    if (mat.metallicRoughnessTexture !== undefined) {
      pbr.metallicRoughnessTexture = ensureTexture(mat.metallicRoughnessTexture);
    }
    gltfMaterials.push({
      name: mat.name ?? matId,
      pbrMetallicRoughness: pbr,
      ...(mat.alphaMode === undefined ? {} : { alphaMode: mat.alphaMode.toUpperCase() }),
      ...(mat.doubleSided === undefined ? {} : { doubleSided: mat.doubleSided }),
      ...(mat.emissiveFactor === undefined ? {} : { emissiveFactor: [...mat.emissiveFactor] }),
      ...(mat.normalTexture === undefined
        ? {}
        : { normalTexture: ensureTexture(mat.normalTexture) }),
      ...(mat.occlusionTexture === undefined
        ? {}
        : { occlusionTexture: ensureTexture(mat.occlusionTexture) }),
      ...(mat.emissiveTexture === undefined
        ? {}
        : { emissiveTexture: ensureTexture(mat.emissiveTexture) }),
      extras: {
        joyMaterialId: matId,
        ...(mat.texture === undefined ? {} : { joyTexture: mat.texture }),
      },
    });
  }

  // 2. Meshes & Unified Rig/Skeleton Bindings
  const allSkins: UnifiedSkinSource[] = [
    ...(scene.rigs ?? []).map((rig) => ({
      kind: 'biped' as const,
      meshNodeId: rig.meshNodeId,
      joints: rig.joints,
      weights: rig.weights,
    })),
    ...(scene.skeletons ?? []).map((skel) => ({
      kind: 'skeleton' as const,
      id: skel.id,
      meshNodeId: skel.meshNodeId,
      joints: skel.joints,
      weights: skel.weights,
    })),
  ];
  const skinByMeshNodeId = new Map<string, UnifiedSkinSource>();
  for (const skin of allSkins) skinByMeshNodeId.set(skin.meshNodeId, skin);

  const gltfMeshes: Record<string, unknown>[] = [];
  const meshIndexByKey = new Map<string, number>();

  const buildGltfMesh = (
    meshId: string,
    materialId: string | undefined,
    skin: UnifiedSkinSource | undefined,
  ): number => {
    const cacheKey = `${meshId}::${materialId ?? ''}::${skin?.meshNodeId ?? ''}`;
    const cached = meshIndexByKey.get(cacheKey);
    if (cached !== undefined) return cached;
    const geom = scene.meshes?.[meshId];
    if (geom === undefined) throw new RangeError(`Mesh "${meshId}" is missing from scene.meshes.`);
    const vertexCount = geom.positions.length / 3;
    const bounds = computeVec3Bounds(geom.positions);
    const attributes: Record<string, number> = {
      POSITION: pushViewAndAccessor(
        f32Bytes(geom.positions),
        COMPONENT_FLOAT,
        'VEC3',
        vertexCount,
        34962,
        bounds.min,
        bounds.max,
      ),
    };
    if (geom.normals !== undefined) {
      attributes.NORMAL = pushViewAndAccessor(
        f32Bytes(geom.normals),
        COMPONENT_FLOAT,
        'VEC3',
        vertexCount,
        34962,
      );
    }
    if (geom.uvs !== undefined) {
      attributes.TEXCOORD_0 = pushViewAndAccessor(
        f32Bytes(geom.uvs),
        COMPONENT_FLOAT,
        'VEC2',
        vertexCount,
        34962,
      );
    }
    if (geom.colors !== undefined) {
      attributes.COLOR_0 = pushViewAndAccessor(
        f32Bytes(geom.colors),
        COMPONENT_FLOAT,
        'VEC3',
        vertexCount,
        34962,
      );
    }
    if (skin !== undefined && skin.weights.length === vertexCount) {
      const jointIndexById = new Map(skin.joints.map((j, idx) => [j.id, idx]));
      const jointsArray = new Array<number>(vertexCount * 4).fill(0);
      const weightsArray = new Array<number>(vertexCount * 4).fill(0);
      for (let v = 0; v < vertexCount; v += 1) {
        const influences = skin.weights[v]!;
        let sum = 0;
        for (let k = 0; k < Math.min(4, influences.length); k += 1) {
          const inf = influences[k]!;
          jointsArray[v * 4 + k] = jointIndexById.get(inf.jointId) ?? 0;
          weightsArray[v * 4 + k] = inf.weight;
          sum += inf.weight;
        }
        if (sum > 0 && Math.abs(sum - 1) > 1e-6) {
          for (let k = 0; k < 4; k += 1) weightsArray[v * 4 + k] = weightsArray[v * 4 + k]! / sum;
        }
      }
      attributes.JOINTS_0 = pushViewAndAccessor(
        u16Bytes(jointsArray),
        COMPONENT_UNSIGNED_SHORT,
        'VEC4',
        vertexCount,
        34962,
      );
      attributes.WEIGHTS_0 = pushViewAndAccessor(
        f32Bytes(weightsArray),
        COMPONENT_FLOAT,
        'VEC4',
        vertexCount,
        34962,
      );
    }
    let indicesAccessor: number | undefined;
    if (geom.indices !== undefined) {
      indicesAccessor =
        vertexCount <= 65535
          ? pushViewAndAccessor(
              u16Bytes(geom.indices),
              COMPONENT_UNSIGNED_SHORT,
              'SCALAR',
              geom.indices.length,
              34963,
            )
          : pushViewAndAccessor(
              u32Bytes(geom.indices),
              COMPONENT_UNSIGNED_INT,
              'SCALAR',
              geom.indices.length,
              34963,
            );
    }
    const meshIndex = gltfMeshes.length;
    gltfMeshes.push({
      name: geom.name ?? meshId,
      primitives: [
        {
          attributes,
          ...(indicesAccessor === undefined ? {} : { indices: indicesAccessor }),
          ...(materialId === undefined || !materialIndexById.has(materialId)
            ? {}
            : { material: materialIndexById.get(materialId) }),
          mode: 4,
        },
      ],
      extras: {
        joyMeshId: meshId,
        ...(geom.primitive === undefined ? {} : { joyPrimitive: geom.primitive }),
      },
    });
    meshIndexByKey.set(cacheKey, meshIndex);
    return meshIndex;
  };

  // 3. Nodes, Cameras, Lights, Skins
  const gltfNodes: Record<string, unknown>[] = [];
  const gltfCameras: Record<string, unknown>[] = [];
  const gltfLights: Record<string, unknown>[] = [];
  const gltfSkins: Record<string, unknown>[] = [];

  const nodeEntries = Object.values(scene.nodes);
  const nodeIndexById = new Map<string, number>();
  for (const node of nodeEntries) {
    nodeIndexById.set(node.id, gltfNodes.length);
    const nodeRecord = node as unknown as Record<string, unknown>;
    const gltfNode: Record<string, unknown> = {
      name: node.name,
      translation: [...node.translation],
      rotation: [...eulerXyzToQuaternion(node.rotation)],
      scale: [...node.scale],
      extras: {
        joyNodeId: node.id,
        ...(node.model === undefined ? {} : { joyModelRef: node.model }),
        ...(node.materialId === undefined ? {} : { joyMaterialId: node.materialId }),
        ...(node.light?.kind === 'ambient'
          ? { joyAmbientLight: { color: [...node.light.color], intensity: node.light.intensity } }
          : {}),
        ...(nodeRecord.reconstructionMetadata === undefined
          ? {}
          : { joyReconstructionMetadata: nodeRecord.reconstructionMetadata }),
      },
    };
    if (node.meshId !== undefined && scene.meshes?.[node.meshId] !== undefined) {
      gltfNode.mesh = buildGltfMesh(node.meshId, node.materialId, skinByMeshNodeId.get(node.id));
    }
    if (node.camera !== undefined) {
      const camIdx = gltfCameras.length;
      const aspectRatio = 16 / 9;
      if (node.camera.projection === 'orthographic') {
        const orthoHeight = node.camera.orthoHeight ?? 5;
        gltfCameras.push({
          name: node.name,
          type: 'orthographic',
          orthographic: {
            xmag: (orthoHeight * aspectRatio) / 2,
            ymag: orthoHeight / 2,
            znear: node.camera.near,
            zfar: node.camera.far,
          },
          extras: {
            joyVerticalFovDeg: node.camera.verticalFovDeg,
            joyOrthoHeight: orthoHeight,
            ...(node.camera.focalLengthMm === undefined
              ? {}
              : { joyFocalLengthMm: node.camera.focalLengthMm }),
            ...(node.camera.sensorHeightMm === undefined
              ? {}
              : { joySensorHeightMm: node.camera.sensorHeightMm }),
            ...(node.camera.target === undefined
              ? {}
              : { joyCameraTarget: [...node.camera.target] }),
          },
        });
      } else {
        gltfCameras.push({
          name: node.name,
          type: 'perspective',
          perspective: {
            aspectRatio,
            yfov: (node.camera.verticalFovDeg * Math.PI) / 180,
            znear: node.camera.near,
            zfar: node.camera.far,
          },
          ...(node.camera.focalLengthMm !== undefined ||
          node.camera.sensorHeightMm !== undefined ||
          node.camera.target !== undefined
            ? {
                extras: {
                  ...(node.camera.focalLengthMm === undefined
                    ? {}
                    : { joyFocalLengthMm: node.camera.focalLengthMm }),
                  ...(node.camera.sensorHeightMm === undefined
                    ? {}
                    : { joySensorHeightMm: node.camera.sensorHeightMm }),
                  ...(node.camera.target === undefined
                    ? {}
                    : { joyCameraTarget: [...node.camera.target] }),
                },
              }
            : {}),
        });
      }
      gltfNode.camera = camIdx;
    }
    if (node.light !== undefined && node.light.kind !== 'ambient') {
      const lightIdx = gltfLights.length;
      gltfLights.push({
        name: node.name,
        type: node.light.kind,
        color: [...node.light.color],
        intensity: node.light.intensity,
      });
      gltfNode.extensions = { KHR_lights_punctual: { light: lightIdx } };
    }
    gltfNodes.push(gltfNode);
  }

  const childrenByIndex = new Map<number, number[]>();
  const rootNodeIndices: number[] = [];
  for (const node of nodeEntries) {
    const idx = nodeIndexById.get(node.id)!;
    if (node.parentId === null) {
      rootNodeIndices.push(idx);
    } else {
      const pIdx = nodeIndexById.get(node.parentId)!;
      const arr = childrenByIndex.get(pIdx) ?? [];
      arr.push(idx);
      childrenByIndex.set(pIdx, arr);
    }
  }

  const jointNodeIndexByKey = new Map<string, number>();
  const jointNodeIndicesByJointId = new Map<string, number[]>();
  for (const skin of allSkins) {
    const jointWorld = computeBipedJointWorldMatrices(skin.joints);
    const skinJointNodeIndices: number[] = [];
    const ibmFloats: number[] = [];
    let rootJointIdx: number | undefined;
    for (const joint of skin.joints) {
      const jNodeIdx = gltfNodes.length;
      jointNodeIndexByKey.set(`${skin.meshNodeId}::${joint.id}`, jNodeIdx);
      jointNodeIndexByKey.set(joint.id, jNodeIdx);
      const idList = jointNodeIndicesByJointId.get(joint.id) ?? [];
      idList.push(jNodeIdx);
      jointNodeIndicesByJointId.set(joint.id, idList);
      skinJointNodeIndices.push(jNodeIdx);
      if (joint.parentId === null) rootJointIdx = jNodeIdx;
      const explicitIbm =
        'inverseBindMatrix' in joint &&
        Array.isArray(joint.inverseBindMatrix) &&
        joint.inverseBindMatrix.length === 16
          ? joint.inverseBindMatrix
          : undefined;
      if (explicitIbm !== undefined) {
        for (let i = 0; i < 16; i += 1) ibmFloats.push(explicitIbm[i]!);
      } else {
        const invBind = invertJointMat4(jointWorld.get(joint.id)!);
        for (let i = 0; i < 16; i += 1) ibmFloats.push(invBind[i]!);
      }
      const jointName = 'name' in joint && typeof joint.name === 'string' ? joint.name : joint.id;
      gltfNodes.push({
        name: jointName,
        translation: [...joint.translation],
        rotation: [...eulerXyzToQuaternion(joint.rotation)],
        scale: [...joint.scale],
        extras: {
          joyJointId: joint.id,
          ...(joint.role === undefined ? {} : { joyJointRole: joint.role }),
          ...(explicitIbm === undefined ? {} : { joyHasInverseBindMatrix: true }),
          joyRigMeshNodeId: skin.meshNodeId,
        },
      });
    }
    for (const joint of skin.joints) {
      const jIdx = jointNodeIndexByKey.get(`${skin.meshNodeId}::${joint.id}`)!;
      if (joint.parentId === null) {
        const meshParentIdx = nodeIndexById.get(skin.meshNodeId);
        if (meshParentIdx !== undefined) {
          const arr = childrenByIndex.get(meshParentIdx) ?? [];
          arr.push(jIdx);
          childrenByIndex.set(meshParentIdx, arr);
        } else {
          rootNodeIndices.push(jIdx);
        }
      } else {
        const pIdx = jointNodeIndexByKey.get(`${skin.meshNodeId}::${joint.parentId}`)!;
        const arr = childrenByIndex.get(pIdx) ?? [];
        arr.push(jIdx);
        childrenByIndex.set(pIdx, arr);
      }
    }
    const ibmAccessor = pushViewAndAccessor(
      f32Bytes(ibmFloats),
      COMPONENT_FLOAT,
      'MAT4',
      skin.joints.length,
    );
    const skinIndex = gltfSkins.length;
    gltfSkins.push({
      name: skin.id ?? `${skin.meshNodeId}-skin`,
      inverseBindMatrices: ibmAccessor,
      ...(rootJointIdx === undefined ? {} : { skeleton: rootJointIdx }),
      joints: skinJointNodeIndices,
      extras: {
        joyMeshNodeId: skin.meshNodeId,
        joySkinKind: skin.kind,
        ...(skin.id === undefined ? {} : { joySkeletonId: skin.id }),
      },
    });
    const meshNodeIdx = nodeIndexById.get(skin.meshNodeId);
    if (meshNodeIdx !== undefined) {
      gltfNodes[meshNodeIdx]!.skin = skinIndex;
    }
  }

  for (const [parentIdx, childList] of childrenByIndex.entries()) {
    if (childList.length > 0) gltfNodes[parentIdx]!.children = childList;
  }

  // 4. Animations
  const gltfAnimations: Record<string, unknown>[] = [];
  for (const clip of scene.animations ?? []) {
    const samplers: Record<string, unknown>[] = [];
    const channels: Record<string, unknown>[] = [];
    for (const track of clip.tracks) {
      const targetNodeIndices =
        track.targetKind === 'node'
          ? nodeIndexById.has(track.targetId)
            ? [nodeIndexById.get(track.targetId)!]
            : []
          : (jointNodeIndicesByJointId.get(track.targetId) ?? []);
      if (targetNodeIndices.length === 0) continue;
      const minTime = track.timesSec[0]!;
      const maxTime = track.timesSec[track.timesSec.length - 1]!;
      const inputAcc = pushViewAndAccessor(
        f32Bytes(track.timesSec),
        COMPONENT_FLOAT,
        'SCALAR',
        track.timesSec.length,
        undefined,
        [minTime],
        [maxTime],
      );
      let outputAcc: number;
      if (track.property === 'rotation') {
        const quats: number[] = [];
        for (let i = 0; i < track.values.length; i += 3) {
          const q = eulerXyzToQuaternion([
            track.values[i]!,
            track.values[i + 1]!,
            track.values[i + 2]!,
          ]);
          quats.push(q[0], q[1], q[2], q[3]);
        }
        outputAcc = pushViewAndAccessor(
          f32Bytes(quats),
          COMPONENT_FLOAT,
          'VEC4',
          track.timesSec.length,
        );
      } else {
        outputAcc = pushViewAndAccessor(
          f32Bytes(track.values),
          COMPONENT_FLOAT,
          'VEC3',
          track.timesSec.length,
        );
      }
      const samplerIndex = samplers.length;
      samplers.push({
        input: inputAcc,
        interpolation: track.interpolation === 'step' ? 'STEP' : 'LINEAR',
        output: outputAcc,
        ...(track.interpolation !== undefined &&
        track.interpolation !== 'linear' &&
        track.interpolation !== 'step'
          ? { extras: { joyInterpolation: track.interpolation } }
          : {}),
      });
      for (const targetNodeIdx of targetNodeIndices) {
        channels.push({
          sampler: samplerIndex,
          target: { node: targetNodeIdx, path: track.property },
        });
      }
    }
    if (channels.length > 0) {
      gltfAnimations.push({
        name: clip.name ?? clip.id,
        samplers,
        channels,
        extras: { joyAnimationId: clip.id, joyDurationSec: clip.durationSec },
      });
    }
  }

  const bin = binAcc.toUint8Array();
  const sceneRecord = scene as unknown as Record<string, unknown>;
  const gltf: Record<string, unknown> = {
    asset: { version: '2.0', generator: 'JOY Media Scene Interchange v1' },
    scene: 0,
    scenes: [{ name: scene.id, nodes: rootNodeIndices }],
    nodes: gltfNodes,
    ...(gltfMeshes.length > 0 ? { meshes: gltfMeshes } : {}),
    ...(gltfMaterials.length > 0 ? { materials: gltfMaterials } : {}),
    ...(textures.length > 0
      ? { samplers: [{ magFilter: 9729, minFilter: 9987 }], textures, images }
      : {}),
    ...(gltfCameras.length > 0 ? { cameras: gltfCameras } : {}),
    ...(gltfSkins.length > 0 ? { skins: gltfSkins } : {}),
    ...(gltfAnimations.length > 0 ? { animations: gltfAnimations } : {}),
    ...(gltfLights.length > 0
      ? {
          extensionsUsed: ['KHR_lights_punctual'],
          extensions: { KHR_lights_punctual: { lights: gltfLights } },
        }
      : {}),
    ...(bufferViews.length > 0 ? { bufferViews } : {}),
    ...(accessors.length > 0 ? { accessors } : {}),
    ...(bin.byteLength > 0
      ? {
          buffers: [
            {
              ...(options.embedBufferDataUri === true
                ? { uri: `data:application/octet-stream;base64,${encodeBytesToBase64(bin)}` }
                : options.bufferUri !== undefined
                  ? { uri: options.bufferUri }
                  : {}),
              byteLength: bin.byteLength,
            },
          ],
        }
      : {}),
    extras: {
      joySceneId: scene.id,
      ...(scene.activeCameraNodeId === undefined
        ? {}
        : { joyActiveCameraNodeId: scene.activeCameraNodeId }),
      ...(sceneRecord.reconstructionMetadata === undefined
        ? {}
        : { joyReconstructionMetadata: sceneRecord.reconstructionMetadata }),
    },
  };
  return { gltf, bin };
}

const B64_CHARS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

function encodeBytesToBase64(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length; i += 3) {
    const b0 = bytes[i]!;
    const has1 = i + 1 < bytes.length;
    const has2 = i + 2 < bytes.length;
    const b1 = has1 ? bytes[i + 1]! : 0;
    const b2 = has2 ? bytes[i + 2]! : 0;
    const triplet = (b0 << 16) | (b1 << 8) | b2;
    out += B64_CHARS[(triplet >> 18) & 63]!;
    out += B64_CHARS[(triplet >> 12) & 63]!;
    out += has1 ? B64_CHARS[(triplet >> 6) & 63]! : '=';
    out += has2 ? B64_CHARS[triplet & 63]! : '=';
  }
  return out;
}

function decodeBase64DataUri(
  uri: string,
  maxDecodedBytes = GLB_INTAKE_CEILINGS.maxGlbBytes,
): Uint8Array | undefined {
  const trimmed = uri.trim();
  const maxEncodedLen = Math.ceil(maxDecodedBytes / 3) * 4 + 128;
  if (trimmed.length > maxEncodedLen) return undefined;
  const match =
    /^data:(?:application\/octet-stream|model\/gltf-buffer);base64,([A-Za-z0-9+/=]+)$/u.exec(
      trimmed,
    );
  if (match === null) return undefined;
  const clean = match[1]!;
  if (clean.length === 0 || clean.length % 4 !== 0) return undefined;
  const padding = clean.endsWith('==') ? 2 : clean.endsWith('=') ? 1 : 0;
  const decodedLength = (clean.length / 4) * 3 - padding;
  if (decodedLength < 0 || decodedLength > maxDecodedBytes) return undefined;
  const out = new Uint8Array(decodedLength);
  let cursor = 0;
  for (let i = 0; i < clean.length; i += 4) {
    const v0 = B64_CHARS.indexOf(clean[i]!);
    const v1 = B64_CHARS.indexOf(clean[i + 1]!);
    const c2 = clean[i + 2]!;
    const c3 = clean[i + 3]!;
    const v2 = c2 === '=' ? 0 : B64_CHARS.indexOf(c2);
    const v3 = c3 === '=' ? 0 : B64_CHARS.indexOf(c3);
    if (v0 < 0 || v1 < 0 || v2 < 0 || v3 < 0) return undefined;
    const triplet = (v0 << 18) | (v1 << 12) | (v2 << 6) | v3;
    out[cursor++] = (triplet >> 16) & 0xff;
    if (c2 !== '=') out[cursor++] = (triplet >> 8) & 0xff;
    if (c3 !== '=') out[cursor++] = triplet & 0xff;
  }
  return out;
}

const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

function rotr32(x: number, n: number): number {
  return (x >>> n) | (x << (32 - n));
}

/** Pure ES2022 FIPS-180-4 SHA-256 hex digest (browser-safe & Node-safe). */
export function sha256Hex(bytes: Uint8Array): string {
  const len = bytes.byteLength;
  const bitLenHi = Math.floor((len * 8) / 0x100000000);
  const bitLenLo = (len * 8) >>> 0;
  const paddedLen = Math.ceil((len + 9) / 64) * 64;
  const padded = new Uint8Array(paddedLen);
  padded.set(bytes, 0);
  padded[len] = 0x80;
  const view = new DataView(padded.buffer);
  view.setUint32(paddedLen - 8, bitLenHi, false);
  view.setUint32(paddedLen - 4, bitLenLo, false);

  let h0 = 0x6a09e667;
  let h1 = 0xbb67ae85;
  let h2 = 0x3c6ef372;
  let h3 = 0xa54ff53a;
  let h4 = 0x510e527f;
  let h5 = 0x9b05688c;
  let h6 = 0x1f83d9ab;
  let h7 = 0x5be0cd19;
  const w = new Uint32Array(64);

  for (let offset = 0; offset < paddedLen; offset += 64) {
    for (let i = 0; i < 16; i += 1) {
      w[i] = view.getUint32(offset + i * 4, false);
    }
    for (let i = 16; i < 64; i += 1) {
      const w15 = w[i - 15]!;
      const w2 = w[i - 2]!;
      const s0 = rotr32(w15, 7) ^ rotr32(w15, 18) ^ (w15 >>> 3);
      const s1 = rotr32(w2, 17) ^ rotr32(w2, 19) ^ (w2 >>> 10);
      w[i] = (w[i - 16]! + s0 + w[i - 7]! + s1) >>> 0;
    }

    let a = h0;
    let b = h1;
    let c = h2;
    let d = h3;
    let e = h4;
    let f = h5;
    let g = h6;
    let h = h7;

    for (let i = 0; i < 64; i += 1) {
      const S1 = rotr32(e, 6) ^ rotr32(e, 11) ^ rotr32(e, 25);
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + S1 + ch + SHA256_K[i]! + w[i]!) >>> 0;
      const S0 = rotr32(a, 2) ^ rotr32(a, 13) ^ rotr32(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) >>> 0;

      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }

    h0 = (h0 + a) >>> 0;
    h1 = (h1 + b) >>> 0;
    h2 = (h2 + c) >>> 0;
    h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0;
    h5 = (h5 + f) >>> 0;
    h6 = (h6 + g) >>> 0;
    h7 = (h7 + h) >>> 0;
  }

  return [h0, h1, h2, h3, h4, h5, h6, h7]
    .map((word) => word.toString(16).padStart(8, '0'))
    .join('');
}

export function exportSceneDocumentToStandaloneGltf(
  scene: SceneDocumentV1,
  options: GlbExportOptions = {},
): { readonly gltf: Record<string, unknown>; readonly gltfText: string; readonly bin: Uint8Array } {
  const { gltf, bin } = exportSceneDocumentToGltf(scene, {
    ...options,
    embedBufferDataUri: options.bufferUri === undefined && options.embedBufferDataUri !== false,
  });
  return {
    gltf,
    gltfText: JSON.stringify(gltf, null, 2),
    bin,
  };
}

export function exportSceneDocumentToGlb(
  scene: SceneDocumentV1,
  options: GlbExportOptions = {},
): Uint8Array {
  const { gltf, bin } = exportSceneDocumentToGltf(scene, options);
  const jsonText = JSON.stringify(gltf);
  const rawJson = new TextEncoder().encode(jsonText);
  const jsonPad = (4 - (rawJson.byteLength % 4)) % 4;
  const jsonChunkLen = rawJson.byteLength + jsonPad;

  const hasBin = bin.byteLength > 0;
  const totalLength = 12 + 8 + jsonChunkLen + (hasBin ? 8 + bin.byteLength : 0);
  const out = new Uint8Array(totalLength);
  const view = new DataView(out.buffer);

  view.setUint32(0, GLB_MAGIC, true);
  view.setUint32(4, GLB_VERSION, true);
  view.setUint32(8, totalLength, true);

  let cursor = 12;
  view.setUint32(cursor, jsonChunkLen, true);
  view.setUint32(cursor + 4, GLB_CHUNK_JSON, true);
  out.set(rawJson, cursor + 8);
  for (let i = 0; i < jsonPad; i += 1) out[cursor + 8 + rawJson.byteLength + i] = 0x20;
  cursor += 8 + jsonChunkLen;

  if (hasBin) {
    view.setUint32(cursor, bin.byteLength, true);
    view.setUint32(cursor + 4, GLB_CHUNK_BIN, true);
    out.set(bin, cursor + 8);
  }
  return out;
}

// ============================================================================
// Independent glTF 2.0 / GLB Binary Reader & Re-Importer
// ============================================================================

const ACCESSOR_COMPONENTS: Readonly<Record<string, number>> = {
  SCALAR: 1,
  VEC2: 2,
  VEC3: 3,
  VEC4: 4,
  MAT2: 4,
  MAT3: 9,
  MAT4: 16,
};

const COMPONENT_SIZES: Readonly<Record<number, number>> = {
  [COMPONENT_BYTE]: 1,
  [COMPONENT_UNSIGNED_BYTE]: 1,
  [COMPONENT_SHORT]: 2,
  [COMPONENT_UNSIGNED_SHORT]: 2,
  [COMPONENT_UNSIGNED_INT]: 4,
  [COMPONENT_FLOAT]: 4,
};

const SUPPORTED_REQUIRED_GLTF_EXTENSIONS = new Set<string>(['KHR_lights_punctual']);
const MALFORMED_UNICODE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

function assertValidCapOverride(value: number | undefined, ceiling: number, label: string): number {
  if (value === undefined) return ceiling;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0) {
    throw new RangeError(`Invalid GLB intake cap "${label}": ${String(value)}.`);
  }
  return Math.min(value, ceiling);
}

function resolveEffectiveGlbIntakeCaps(caps?: GlbIntakeCaps): Required<GlbIntakeCaps> {
  return {
    maxGlbBytes: assertValidCapOverride(
      caps?.maxGlbBytes,
      GLB_INTAKE_CEILINGS.maxGlbBytes,
      'maxGlbBytes',
    ),
    maxNodes: assertValidCapOverride(caps?.maxNodes, GLB_INTAKE_CEILINGS.maxNodes, 'maxNodes'),
    maxHierarchyDepth: assertValidCapOverride(
      caps?.maxHierarchyDepth,
      GLB_INTAKE_CEILINGS.maxHierarchyDepth,
      'maxHierarchyDepth',
    ),
    maxPrimitivesPerMesh: assertValidCapOverride(
      caps?.maxPrimitivesPerMesh,
      GLB_INTAKE_CEILINGS.maxPrimitivesPerMesh,
      'maxPrimitivesPerMesh',
    ),
    maxAggregateVertices: assertValidCapOverride(
      caps?.maxAggregateVertices,
      GLB_INTAKE_CEILINGS.maxAggregateVertices,
      'maxAggregateVertices',
    ),
    maxAggregateTriangles: assertValidCapOverride(
      caps?.maxAggregateTriangles,
      GLB_INTAKE_CEILINGS.maxAggregateTriangles,
      'maxAggregateTriangles',
    ),
    maxEmbeddedImageBytes: assertValidCapOverride(
      caps?.maxEmbeddedImageBytes,
      GLB_INTAKE_CEILINGS.maxEmbeddedImageBytes,
      'maxEmbeddedImageBytes',
    ),
    maxTotalEmbeddedImageBytes: assertValidCapOverride(
      caps?.maxTotalEmbeddedImageBytes,
      GLB_INTAKE_CEILINGS.maxTotalEmbeddedImageBytes,
      'maxTotalEmbeddedImageBytes',
    ),
    maxWorkingMemoryBytes: assertValidCapOverride(
      caps?.maxWorkingMemoryBytes,
      GLB_INTAKE_CEILINGS.maxWorkingMemoryBytes,
      'maxWorkingMemoryBytes',
    ),
  };
}

/**
 * Decompose a column-major 4x4 affine TRS matrix (`glTF node.matrix`) into
 * translation, Euler XYZ radians, and non-zero scale. Rejects non-finite,
 * projective, singular, or strongly sheared matrices cleanly.
 */
export function decomposeGltfMatrix4ToTrs(matrix: readonly number[]): {
  readonly translation: SceneVector3;
  readonly rotation: SceneVector3;
  readonly scale: SceneVector3;
} {
  if (
    !Array.isArray(matrix) ||
    matrix.length !== 16 ||
    !matrix.every((v) => typeof v === 'number' && Number.isFinite(v))
  ) {
    throw new RangeError('glTF node.matrix must be a 16-element array of finite numbers.');
  }
  if (
    Math.abs(matrix[3]!) > 1e-5 ||
    Math.abs(matrix[7]!) > 1e-5 ||
    Math.abs(matrix[11]!) > 1e-5 ||
    Math.abs(matrix[15]! - 1) > 1e-5
  ) {
    throw new RangeError('glTF node.matrix must be affine with bottom row [0, 0, 0, 1].');
  }
  const c0x = matrix[0]!,
    c0y = matrix[1]!,
    c0z = matrix[2]!;
  const c1x = matrix[4]!,
    c1y = matrix[5]!,
    c1z = matrix[6]!;
  const c2x = matrix[8]!,
    c2y = matrix[9]!,
    c2z = matrix[10]!;
  const det =
    c0x * (c1y * c2z - c1z * c2y) - c0y * (c1x * c2z - c1z * c2x) + c0z * (c1x * c2y - c1y * c2x);
  if (!Number.isFinite(det) || Math.abs(det) < 1e-12) {
    throw new RangeError('glTF node.matrix is singular or degenerate.');
  }

  let sx = Math.hypot(c0x, c0y, c0z);
  const sy = Math.hypot(c1x, c1y, c1z);
  const sz = Math.hypot(c2x, c2y, c2z);
  if (sx < 1e-8 || sy < 1e-8 || sz < 1e-8) {
    throw new RangeError('glTF node.matrix has zero or degenerate scale.');
  }
  if (det < 0) sx = -sx;

  const r0x = c0x / sx,
    r0y = c0y / sx,
    r0z = c0z / sx;
  const r1x = c1x / sy,
    r1y = c1y / sy,
    r1z = c1z / sy;
  const r2x = c2x / sz,
    r2y = c2y / sz,
    r2z = c2z / sz;

  const dot01 = Math.abs(r0x * r1x + r0y * r1y + r0z * r1z);
  const dot02 = Math.abs(r0x * r2x + r0y * r2y + r0z * r2z);
  const dot12 = Math.abs(r1x * r2x + r1y * r2y + r1z * r2z);
  if (dot01 > 1e-3 || dot02 > 1e-3 || dot12 > 1e-3) {
    throw new RangeError('glTF node.matrix contains unsupported shear.');
  }

  const m11 = r0x,
    m12 = r1x,
    m13 = r2x;
  const m22 = r1y,
    m23 = r2y;
  const m32 = r1z,
    m33 = r2z;
  const ey = Math.asin(Math.max(-1, Math.min(1, m13)));
  let ex: number;
  let ez: number;
  if (Math.abs(m13) < 0.9999999) {
    ex = Math.atan2(-m23, m33);
    ez = Math.atan2(-m12, m11);
  } else {
    ex = Math.atan2(m32, m22);
    ez = 0;
  }

  return {
    translation: [matrix[12]!, matrix[13]!, matrix[14]!],
    rotation: [ex, ey, ez],
    scale: [sx, sy, sz],
  };
}

function inspectEmbeddedImageHeader(
  binChunk: Uint8Array,
  offset: number,
  length: number,
  declaredMimeType?: unknown,
): { readonly mimeType: 'image/png' | 'image/jpeg'; readonly ext: 'png' | 'jpg' } {
  const isPngMagic =
    length >= 8 &&
    binChunk[offset] === 0x89 &&
    binChunk[offset + 1] === 0x50 &&
    binChunk[offset + 2] === 0x4e &&
    binChunk[offset + 3] === 0x47 &&
    binChunk[offset + 4] === 0x0d &&
    binChunk[offset + 5] === 0x0a &&
    binChunk[offset + 6] === 0x1a &&
    binChunk[offset + 7] === 0x0a;
  const isJpegMagic =
    length >= 4 &&
    binChunk[offset] === 0xff &&
    binChunk[offset + 1] === 0xd8 &&
    binChunk[offset + 2] === 0xff;

  if (declaredMimeType !== undefined) {
    if (declaredMimeType === 'image/png') {
      if (!isPngMagic)
        throw new RangeError(
          'Embedded PNG image failed magic header check (89 50 4E 47 0D 0A 1A 0A).',
        );
      return { mimeType: 'image/png', ext: 'png' };
    }
    if (declaredMimeType === 'image/jpeg') {
      if (!isJpegMagic)
        throw new RangeError('Embedded JPEG image failed magic header check (FF D8 FF).');
      return { mimeType: 'image/jpeg', ext: 'jpg' };
    }
    throw new RangeError(`Unsupported embedded image mimeType "${String(declaredMimeType)}".`);
  }

  if (isPngMagic) return { mimeType: 'image/png', ext: 'png' };
  if (isJpegMagic) return { mimeType: 'image/jpeg', ext: 'jpg' };
  throw new RangeError('Embedded bufferView image is neither a valid PNG nor JPEG.');
}

function readScalarIndexFromBin(view: DataView, offset: number, componentType: number): number {
  switch (componentType) {
    case COMPONENT_UNSIGNED_BYTE:
      return view.getUint8(offset);
    case COMPONENT_UNSIGNED_SHORT:
      return view.getUint16(offset, true);
    case COMPONENT_UNSIGNED_INT:
      return view.getUint32(offset, true);
    default:
      return -1;
  }
}

function readComponentFromBin(
  view: DataView,
  offset: number,
  componentType: number,
  normalized: boolean,
): number {
  switch (componentType) {
    case COMPONENT_FLOAT:
      return view.getFloat32(offset, true);
    case COMPONENT_UNSIGNED_SHORT: {
      const val = view.getUint16(offset, true);
      return normalized ? val / 65535 : val;
    }
    case COMPONENT_UNSIGNED_INT:
      return view.getUint32(offset, true);
    case COMPONENT_UNSIGNED_BYTE: {
      const val = view.getUint8(offset);
      return normalized ? val / 255 : val;
    }
    case COMPONENT_SHORT: {
      const val = view.getInt16(offset, true);
      return normalized ? Math.max(val / 32767, -1) : val;
    }
    case COMPONENT_BYTE: {
      const val = view.getInt8(offset);
      return normalized ? Math.max(val / 127, -1) : val;
    }
    default:
      return Number.NaN;
  }
}

function parseGlbHeaderAndChunks(
  bytes: Uint8Array,
  maxGlbBytes: number,
): {
  readonly header: {
    readonly magic: number;
    readonly version: number;
    readonly byteLength: number;
  };
  readonly gltf: Record<string, unknown>;
  readonly binChunk: Uint8Array;
} {
  if (!(bytes instanceof Uint8Array)) {
    throw new RangeError('Invalid GLB binary: input must be a Uint8Array.');
  }
  if (bytes.byteLength > maxGlbBytes) {
    throw new RangeError(
      `GLB byte length ${bytes.byteLength} exceeds maxGlbBytes cap ${maxGlbBytes}.`,
    );
  }
  if (bytes.byteLength < 20) {
    throw new RangeError('Invalid GLB binary: file smaller than minimum 20-byte header.');
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const magic = view.getUint32(0, true);
  const version = view.getUint32(4, true);
  const totalLength = view.getUint32(8, true);
  if (magic !== GLB_MAGIC) {
    throw new RangeError(
      `Invalid GLB magic 0x${magic.toString(16)}; expected 0x46546c67 ("glTF").`,
    );
  }
  if (version !== GLB_VERSION) {
    throw new RangeError(`Unsupported GLB version ${version}; expected 2.`);
  }
  if (totalLength !== bytes.byteLength) {
    throw new RangeError(
      `GLB length header ${totalLength} does not match buffer size ${bytes.byteLength}.`,
    );
  }

  let cursor = 12;
  let gltf: Record<string, unknown> | undefined;
  let binChunk: Uint8Array = new Uint8Array(0);
  let seenBin = false;
  while (cursor < bytes.byteLength) {
    if (cursor + 8 > bytes.byteLength) throw new RangeError('Truncated GLB chunk header.');
    const chunkLength = view.getUint32(cursor, true);
    const chunkType = view.getUint32(cursor + 4, true);
    cursor += 8;
    if (chunkLength % 4 !== 0 || cursor + chunkLength > bytes.byteLength) {
      throw new RangeError('Invalid GLB chunk length or alignment.');
    }
    const payload = bytes.subarray(cursor, cursor + chunkLength);
    cursor += chunkLength;
    if (gltf === undefined) {
      if (chunkType !== GLB_CHUNK_JSON || chunkLength === 0)
        throw new RangeError('First GLB chunk must be non-empty JSON.');
      const decoded = new TextDecoder('utf-8', { fatal: true }).decode(payload);
      const parsed: unknown = JSON.parse(decoded);
      if (!isRec(parsed)) throw new RangeError('GLB JSON chunk must be an object.');
      gltf = parsed;
    } else if (chunkType === GLB_CHUNK_JSON) {
      throw new RangeError('Duplicate GLB JSON chunk.');
    } else if (chunkType === GLB_CHUNK_BIN) {
      if (seenBin) throw new RangeError('Duplicate GLB BIN chunk.');
      binChunk = payload;
      seenBin = true;
    }
  }
  if (gltf === undefined) throw new RangeError('Missing GLB JSON chunk.');
  return {
    header: { magic, version, byteLength: totalLength },
    gltf,
    binChunk,
  };
}

interface CheckedBufferViewMeta {
  readonly byteOffset: number;
  readonly byteLength: number;
  readonly byteStride: number | undefined;
}

interface CheckedAccessorMeta {
  readonly index: number;
  readonly bvIndex: number;
  readonly componentType: number;
  readonly type: string;
  readonly compCount: number;
  readonly compSize: number;
  readonly count: number;
  readonly normalized: boolean;
  readonly byteOffset: number;
  readonly stride: number;
  readonly byteLength: number;
}

function preflightGltfIntakeInternal(
  gltf: Readonly<Record<string, unknown>>,
  binChunk: Uint8Array,
  glbByteLength: number,
  options: GlbImportOptions = {},
): GlbIntakePreflightResult {
  const effectiveCaps = resolveEffectiveGlbIntakeCaps(options.intakeCaps);

  if (!isRec(gltf)) {
    throw new RangeError('glTF root must be an object.');
  }
  if (options.sceneId !== undefined && !isValidSceneId(options.sceneId)) {
    throw new RangeError(`Invalid sceneId "${options.sceneId}".`);
  }
  const asset = isRec(gltf.asset) ? gltf.asset : undefined;
  if (asset?.version !== '2.0') {
    throw new RangeError('glTF preflight failed: gltf.asset.version must be "2.0".');
  }

  // Required extensions check (fail closed on unknown mandatory extensions)
  if (gltf.extensionsRequired !== undefined) {
    if (!Array.isArray(gltf.extensionsRequired)) {
      throw new RangeError('glTF preflight failed: extensionsRequired must be an array.');
    }
    const unsupported = gltf.extensionsRequired.filter(
      (ext) => typeof ext !== 'string' || !SUPPORTED_REQUIRED_GLTF_EXTENSIONS.has(ext),
    );
    if (unsupported.length > 0) {
      throw new RangeError(
        `Unsupported required glTF extension(s): ${unsupported.map(String).join(', ')}.`,
      );
    }
  }
  if (gltf.extensionsUsed !== undefined && !Array.isArray(gltf.extensionsUsed)) {
    throw new RangeError('glTF preflight failed: extensionsUsed must be an array.');
  }

  // Buffers validation (no external URLs/traversal or unbounded data URIs)
  if (gltf.buffers !== undefined) {
    if (!Array.isArray(gltf.buffers) || gltf.buffers.length > 1) {
      throw new RangeError('glTF preflight failed: at most one binary buffer is supported.');
    }
    for (let i = 0; i < gltf.buffers.length; i += 1) {
      const buf = gltf.buffers[i];
      if (!isRec(buf))
        throw new RangeError(`glTF preflight failed: buffers[${i}] must be an object.`);
      if (
        typeof buf.byteLength !== 'number' ||
        !Number.isSafeInteger(buf.byteLength) ||
        buf.byteLength < 0 ||
        buf.byteLength > effectiveCaps.maxGlbBytes
      ) {
        throw new RangeError(`glTF preflight failed: buffers[${i}].byteLength out of bounds.`);
      }
      if (buf.byteLength > binChunk.byteLength) {
        throw new RangeError(
          `glTF preflight failed: buffers[${i}].byteLength (${buf.byteLength}) exceeds BIN bytes (${binChunk.byteLength}).`,
        );
      }
      if (buf.uri !== undefined) {
        if (typeof buf.uri !== 'string') {
          throw new RangeError(`glTF preflight failed: buffers[${i}].uri must be a string.`);
        }
        const trimmed = buf.uri.trim();
        if (trimmed.startsWith('data:')) {
          if (decodeBase64DataUri(trimmed, effectiveCaps.maxGlbBytes) === undefined) {
            throw new RangeError(
              `glTF preflight failed: buffers[${i}].uri is an invalid or oversized data URI.`,
            );
          }
        } else {
          const rejection = classifySceneResourceUriRejection(buf.uri);
          if (rejection !== null) {
            throw new RangeError(
              `glTF preflight failed: buffers[${i}].uri "${buf.uri}" rejected (${rejection}).`,
            );
          }
        }
      }
    }
  }

  // BufferViews
  const rawBufferViews = gltf.bufferViews === undefined ? [] : gltf.bufferViews;
  if (!Array.isArray(rawBufferViews) || rawBufferViews.length > 4096) {
    throw new RangeError(
      'glTF preflight failed: bufferViews must be an array of at most 4096 entries.',
    );
  }
  const checkedBufferViews: CheckedBufferViewMeta[] = [];
  for (let i = 0; i < rawBufferViews.length; i += 1) {
    const bv = rawBufferViews[i];
    if (!isRec(bv))
      throw new RangeError(`glTF preflight failed: bufferViews[${i}] must be an object.`);
    if (bv.buffer !== undefined && bv.buffer !== 0) {
      throw new RangeError(`glTF preflight failed: bufferViews[${i}].buffer must be 0.`);
    }
    const byteOffset = bv.byteOffset === undefined ? 0 : bv.byteOffset;
    const byteLength = bv.byteLength;
    if (
      typeof byteOffset !== 'number' ||
      !Number.isSafeInteger(byteOffset) ||
      byteOffset < 0 ||
      typeof byteLength !== 'number' ||
      !Number.isSafeInteger(byteLength) ||
      byteLength < 0 ||
      BigInt(byteOffset) + BigInt(byteLength) > BigInt(binChunk.byteLength)
    ) {
      throw new RangeError(`glTF preflight failed: bufferViews[${i}] exceeds BIN chunk bounds.`);
    }
    let byteStride: number | undefined;
    if (bv.byteStride !== undefined) {
      if (
        typeof bv.byteStride !== 'number' ||
        !Number.isSafeInteger(bv.byteStride) ||
        bv.byteStride < 4 ||
        bv.byteStride > 255
      ) {
        throw new RangeError(`glTF preflight failed: bufferViews[${i}].byteStride is invalid.`);
      }
      byteStride = bv.byteStride;
    }
    checkedBufferViews.push({ byteOffset, byteLength, byteStride });
  }

  // Accessors (checked BEFORE any array allocations using BigInt span math)
  const rawAccessors = gltf.accessors === undefined ? [] : gltf.accessors;
  if (!Array.isArray(rawAccessors) || rawAccessors.length > 8192) {
    throw new RangeError(
      'glTF preflight failed: accessors must be an array of at most 8192 entries.',
    );
  }
  const checkedAccessors: CheckedAccessorMeta[] = [];
  for (let i = 0; i < rawAccessors.length; i += 1) {
    const acc = rawAccessors[i];
    if (!isRec(acc))
      throw new RangeError(`glTF preflight failed: accessors[${i}] must be an object.`);
    if (acc.sparse !== undefined) {
      throw new RangeError(`glTF preflight failed: accessors[${i}].sparse is not supported.`);
    }
    const componentType = typeof acc.componentType === 'number' ? acc.componentType : -1;
    const type = typeof acc.type === 'string' ? acc.type : '';
    const count = typeof acc.count === 'number' ? acc.count : -1;
    const compSize = COMPONENT_SIZES[componentType];
    const compCount = ACCESSOR_COMPONENTS[type];
    if (
      compSize === undefined ||
      compCount === undefined ||
      !Number.isSafeInteger(count) ||
      count < 0
    ) {
      throw new RangeError(
        `glTF preflight failed: accessors[${i}] has invalid componentType/type/count.`,
      );
    }
    const bvIdx = acc.bufferView;
    if (
      typeof bvIdx !== 'number' ||
      !Number.isSafeInteger(bvIdx) ||
      bvIdx < 0 ||
      bvIdx >= checkedBufferViews.length
    ) {
      throw new RangeError(`glTF preflight failed: accessors[${i}] references missing bufferView.`);
    }
    const bv = checkedBufferViews[bvIdx]!;
    const accByteOffset = acc.byteOffset === undefined ? 0 : acc.byteOffset;
    if (
      typeof accByteOffset !== 'number' ||
      !Number.isSafeInteger(accByteOffset) ||
      accByteOffset < 0
    ) {
      throw new RangeError(`glTF preflight failed: accessors[${i}].byteOffset is invalid.`);
    }
    const elemSize = compCount * compSize;
    const stride = bv.byteStride !== undefined ? bv.byteStride : elemSize;
    if (bv.byteStride !== undefined && bv.byteStride < elemSize) {
      throw new RangeError(
        `glTF preflight failed: accessors[${i}] bufferView byteStride ${bv.byteStride} < element size ${elemSize}.`,
      );
    }
    const spanBytesBig =
      count === 0 ? 0n : (BigInt(count) - 1n) * BigInt(stride) + BigInt(elemSize);
    if (
      BigInt(accByteOffset) > BigInt(bv.byteLength) ||
      BigInt(accByteOffset) + spanBytesBig > BigInt(bv.byteLength) ||
      BigInt(bv.byteOffset) + BigInt(accByteOffset) + spanBytesBig > BigInt(binChunk.byteLength)
    ) {
      throw new RangeError(
        `glTF preflight failed: accessors[${i}] (count=${count}) exceeds bufferView byte bounds.`,
      );
    }
    if (
      acc.min !== undefined &&
      (!Array.isArray(acc.min) ||
        acc.min.length !== compCount ||
        !acc.min.every((v) => typeof v === 'number' && Number.isFinite(v)))
    ) {
      throw new RangeError(`glTF preflight failed: accessors[${i}].min is invalid.`);
    }
    if (
      acc.max !== undefined &&
      (!Array.isArray(acc.max) ||
        acc.max.length !== compCount ||
        !acc.max.every((v) => typeof v === 'number' && Number.isFinite(v)))
    ) {
      throw new RangeError(`glTF preflight failed: accessors[${i}].max is invalid.`);
    }
    checkedAccessors.push({
      index: i,
      bvIndex: bvIdx,
      componentType,
      type,
      compCount,
      compSize,
      count,
      normalized: acc.normalized === true,
      byteOffset: bv.byteOffset + accByteOffset,
      stride,
      byteLength: Number(spanBytesBig),
    });
  }

  // Images (URI safety + embedded bufferView byte caps + PNG/JPEG magic header verification)
  const rawImages = gltf.images === undefined ? [] : gltf.images;
  if (!Array.isArray(rawImages) || rawImages.length > 512) {
    throw new RangeError('glTF preflight failed: images must be an array of at most 512 entries.');
  }
  let embeddedImageCount = 0;
  let totalEmbeddedImageBytes = 0;
  for (let i = 0; i < rawImages.length; i += 1) {
    const img = rawImages[i];
    if (!isRec(img)) throw new RangeError(`glTF preflight failed: images[${i}] must be an object.`);
    if (
      img.name !== undefined &&
      (typeof img.name !== 'string' || MALFORMED_UNICODE.test(img.name))
    ) {
      throw new RangeError(`glTF preflight failed: images[${i}].name is invalid.`);
    }
    const imgExtras = isRec(img.extras) ? img.extras : undefined;
    if (typeof imgExtras?.joyRelativePath === 'string') {
      const relRejection = classifySceneResourceUriRejection(imgExtras.joyRelativePath);
      if (relRejection !== null) {
        throw new RangeError(
          `glTF preflight failed: images[${i}].extras.joyRelativePath rejected (${relRejection}).`,
        );
      }
    }
    if (img.uri !== undefined && img.bufferView !== undefined) {
      throw new RangeError(
        `glTF preflight failed: images[${i}] cannot specify both uri and bufferView.`,
      );
    }
    if (img.uri !== undefined) {
      if (typeof img.uri !== 'string') {
        throw new RangeError(`glTF preflight failed: images[${i}].uri must be a string.`);
      }
      const rejection = classifySceneResourceUriRejection(img.uri);
      if (rejection !== null) {
        throw new RangeError(
          `glTF preflight failed: images[${i}].uri "${img.uri}" rejected (${rejection}).`,
        );
      }
    }
    if (img.bufferView !== undefined) {
      const bvIdx = img.bufferView;
      if (
        typeof bvIdx !== 'number' ||
        !Number.isSafeInteger(bvIdx) ||
        bvIdx < 0 ||
        bvIdx >= checkedBufferViews.length
      ) {
        throw new RangeError(`glTF preflight failed: images[${i}] references missing bufferView.`);
      }
      const bv = checkedBufferViews[bvIdx]!;
      if (bv.byteLength > effectiveCaps.maxEmbeddedImageBytes) {
        throw new RangeError(
          `glTF preflight failed: images[${i}] (${bv.byteLength} bytes) exceeds maxEmbeddedImageBytes cap (${effectiveCaps.maxEmbeddedImageBytes}).`,
        );
      }
      totalEmbeddedImageBytes += bv.byteLength;
      if (totalEmbeddedImageBytes > effectiveCaps.maxTotalEmbeddedImageBytes) {
        throw new RangeError(
          `glTF preflight failed: aggregate embedded images (${totalEmbeddedImageBytes} bytes) exceed maxTotalEmbeddedImageBytes cap (${effectiveCaps.maxTotalEmbeddedImageBytes}).`,
        );
      }
      inspectEmbeddedImageHeader(binChunk, bv.byteOffset, bv.byteLength, img.mimeType);
      embeddedImageCount += 1;
    }
  }

  // Textures & Materials validation
  const rawTextures = gltf.textures === undefined ? [] : gltf.textures;
  if (!Array.isArray(rawTextures) || rawTextures.length > 1024) {
    throw new RangeError('glTF preflight failed: textures must be an array.');
  }
  for (let t = 0; t < rawTextures.length; t += 1) {
    const tex = rawTextures[t];
    if (!isRec(tex))
      throw new RangeError(`glTF preflight failed: textures[${t}] must be an object.`);
    if (
      tex.source !== undefined &&
      (typeof tex.source !== 'number' ||
        !Number.isSafeInteger(tex.source) ||
        tex.source < 0 ||
        tex.source >= rawImages.length)
    ) {
      throw new RangeError(`glTF preflight failed: textures[${t}].source out of range.`);
    }
  }

  const rawMaterials = gltf.materials === undefined ? [] : gltf.materials;
  if (!Array.isArray(rawMaterials) || rawMaterials.length > 1000) {
    throw new RangeError(
      'glTF preflight failed: materials must be an array of at most 1000 entries.',
    );
  }
  for (let i = 0; i < rawMaterials.length; i += 1) {
    const gm = rawMaterials[i];
    if (!isRec(gm))
      throw new RangeError(`glTF preflight failed: materials[${i}] must be an object.`);
    if (gm.name !== undefined && (typeof gm.name !== 'string' || MALFORMED_UNICODE.test(gm.name))) {
      throw new RangeError(`glTF preflight failed: materials[${i}].name is invalid.`);
    }
    const mExtras = isRec(gm.extras) ? gm.extras : undefined;
    if (typeof mExtras?.joyTexture === 'string') {
      const rej = classifySceneResourceUriRejection(mExtras.joyTexture);
      if (rej !== null) {
        throw new RangeError(
          `glTF preflight failed: materials[${i}].extras.joyTexture rejected (${rej}).`,
        );
      }
    }
    const pbr = isRec(gm.pbrMetallicRoughness) ? gm.pbrMetallicRoughness : undefined;
    const texRefs: [string, unknown][] = [
      ['pbrMetallicRoughness.baseColorTexture', pbr?.baseColorTexture],
      ['pbrMetallicRoughness.metallicRoughnessTexture', pbr?.metallicRoughnessTexture],
      ['normalTexture', gm.normalTexture],
      ['occlusionTexture', gm.occlusionTexture],
      ['emissiveTexture', gm.emissiveTexture],
    ];
    for (const [slotLabel, ref] of texRefs) {
      if (ref === undefined) continue;
      if (
        !isRec(ref) ||
        typeof ref.index !== 'number' ||
        !Number.isSafeInteger(ref.index) ||
        ref.index < 0 ||
        ref.index >= rawTextures.length
      ) {
        throw new RangeError(
          `glTF preflight failed: materials[${i}].${slotLabel} has invalid texture index.`,
        );
      }
    }
  }

  // Meshes, primitive modes, vertex/triangle caps & zero-alloc index bounds
  const rawMeshes = gltf.meshes === undefined ? [] : gltf.meshes;
  if (!Array.isArray(rawMeshes) || rawMeshes.length > 256) {
    throw new RangeError('glTF preflight failed: meshes must be an array of at most 256 entries.');
  }
  const binView = new DataView(binChunk.buffer, binChunk.byteOffset, binChunk.byteLength);
  let aggregateVertices = 0;
  let aggregateTriangles = 0;
  let totalPrimitives = 0;
  let aggregateSkinnedVertices = 0;

  for (let mIdx = 0; mIdx < rawMeshes.length; mIdx += 1) {
    const gm = rawMeshes[mIdx];
    if (!isRec(gm) || !Array.isArray(gm.primitives) || gm.primitives.length === 0) {
      throw new RangeError(
        `glTF preflight failed: meshes[${mIdx}] must contain at least 1 primitive.`,
      );
    }
    if (gm.name !== undefined && (typeof gm.name !== 'string' || MALFORMED_UNICODE.test(gm.name))) {
      throw new RangeError(`glTF preflight failed: meshes[${mIdx}].name is invalid.`);
    }
    if (gm.primitives.length > effectiveCaps.maxPrimitivesPerMesh) {
      throw new RangeError(
        `glTF preflight failed: meshes[${mIdx}] primitive count (${gm.primitives.length}) exceeds maxPrimitivesPerMesh (${effectiveCaps.maxPrimitivesPerMesh}).`,
      );
    }
    for (let pIdx = 0; pIdx < gm.primitives.length; pIdx += 1) {
      totalPrimitives += 1;
      if (totalPrimitives > GLB_INTAKE_CEILINGS.maxAggregatePrimitives) {
        throw new RangeError(
          `glTF preflight failed: aggregate primitive count (${totalPrimitives}) exceeds cap (${GLB_INTAKE_CEILINGS.maxAggregatePrimitives}).`,
        );
      }
      const prim = gm.primitives[pIdx];
      if (!isRec(prim) || !isRec(prim.attributes)) {
        throw new RangeError(
          `glTF preflight failed: meshes[${mIdx}].primitives[${pIdx}] must be an object with attributes.`,
        );
      }
      if (prim.mode !== undefined && prim.mode !== 4) {
        throw new RangeError(
          `glTF preflight failed: meshes[${mIdx}].primitives[${pIdx}] mode ${String(prim.mode)} unsupported (only TRIANGLES mode=4 is allowed).`,
        );
      }
      if (prim.material !== undefined) {
        if (
          typeof prim.material !== 'number' ||
          !Number.isSafeInteger(prim.material) ||
          prim.material < 0 ||
          prim.material >= rawMaterials.length
        ) {
          throw new RangeError(
            `glTF preflight failed: meshes[${mIdx}].primitives[${pIdx}].material out of range.`,
          );
        }
      }
      const posAccIdx = prim.attributes.POSITION;
      if (
        typeof posAccIdx !== 'number' ||
        !Number.isSafeInteger(posAccIdx) ||
        posAccIdx < 0 ||
        posAccIdx >= checkedAccessors.length
      ) {
        throw new RangeError(
          `glTF preflight failed: meshes[${mIdx}].primitives[${pIdx}] missing valid POSITION accessor.`,
        );
      }
      const posAcc = checkedAccessors[posAccIdx]!;
      if (posAcc.type !== 'VEC3' || posAcc.componentType !== COMPONENT_FLOAT || posAcc.count < 3) {
        throw new RangeError(
          `glTF preflight failed: meshes[${mIdx}].primitives[${pIdx}] POSITION must be VEC3 FLOAT with count >= 3.`,
        );
      }
      const vertexCount = posAcc.count;
      aggregateVertices += vertexCount;
      if (aggregateVertices > effectiveCaps.maxAggregateVertices) {
        throw new RangeError(
          `glTF preflight failed: aggregate vertex count (${aggregateVertices}) exceeds maxAggregateVertices (${effectiveCaps.maxAggregateVertices}).`,
        );
      }

      // Check POSITION finiteness directly on BIN without array allocation
      for (let v = 0; v < vertexCount; v += 1) {
        const off = posAcc.byteOffset + v * posAcc.stride;
        if (
          !Number.isFinite(binView.getFloat32(off, true)) ||
          !Number.isFinite(binView.getFloat32(off + 4, true)) ||
          !Number.isFinite(binView.getFloat32(off + 8, true))
        ) {
          throw new RangeError(
            `glTF preflight failed: meshes[${mIdx}].primitives[${pIdx}] POSITION vertex ${v} is non-finite.`,
          );
        }
      }

      // Validate optional vertex attributes
      if (prim.attributes.NORMAL !== undefined) {
        const idx = prim.attributes.NORMAL;
        const acc = typeof idx === 'number' ? checkedAccessors[idx] : undefined;
        if (
          acc === undefined ||
          acc.type !== 'VEC3' ||
          acc.componentType !== COMPONENT_FLOAT ||
          acc.count !== vertexCount
        ) {
          throw new RangeError(
            `glTF preflight failed: meshes[${mIdx}].primitives[${pIdx}] invalid NORMAL accessor.`,
          );
        }
      }
      if (prim.attributes.TEXCOORD_0 !== undefined) {
        const idx = prim.attributes.TEXCOORD_0;
        const acc = typeof idx === 'number' ? checkedAccessors[idx] : undefined;
        if (
          acc === undefined ||
          acc.type !== 'VEC2' ||
          acc.count !== vertexCount ||
          (acc.componentType !== COMPONENT_FLOAT &&
            acc.componentType !== COMPONENT_UNSIGNED_BYTE &&
            acc.componentType !== COMPONENT_UNSIGNED_SHORT)
        ) {
          throw new RangeError(
            `glTF preflight failed: meshes[${mIdx}].primitives[${pIdx}] invalid TEXCOORD_0 accessor.`,
          );
        }
      }
      if (prim.attributes.COLOR_0 !== undefined) {
        const idx = prim.attributes.COLOR_0;
        const acc = typeof idx === 'number' ? checkedAccessors[idx] : undefined;
        if (
          acc === undefined ||
          (acc.type !== 'VEC3' && acc.type !== 'VEC4') ||
          acc.count !== vertexCount
        ) {
          throw new RangeError(
            `glTF preflight failed: meshes[${mIdx}].primitives[${pIdx}] invalid COLOR_0 accessor.`,
          );
        }
      }
      if (prim.attributes.JOINTS_0 !== undefined) {
        const idx = prim.attributes.JOINTS_0;
        const acc = typeof idx === 'number' ? checkedAccessors[idx] : undefined;
        if (
          acc === undefined ||
          acc.type !== 'VEC4' ||
          acc.count !== vertexCount ||
          (acc.componentType !== COMPONENT_UNSIGNED_BYTE &&
            acc.componentType !== COMPONENT_UNSIGNED_SHORT)
        ) {
          throw new RangeError(
            `glTF preflight failed: meshes[${mIdx}].primitives[${pIdx}] invalid JOINTS_0 accessor.`,
          );
        }
      }
      if (prim.attributes.WEIGHTS_0 !== undefined) {
        const idx = prim.attributes.WEIGHTS_0;
        const acc = typeof idx === 'number' ? checkedAccessors[idx] : undefined;
        if (
          acc === undefined ||
          acc.type !== 'VEC4' ||
          acc.count !== vertexCount ||
          (acc.componentType !== COMPONENT_FLOAT &&
            acc.componentType !== COMPONENT_UNSIGNED_BYTE &&
            acc.componentType !== COMPONENT_UNSIGNED_SHORT)
        ) {
          throw new RangeError(
            `glTF preflight failed: meshes[${mIdx}].primitives[${pIdx}] invalid WEIGHTS_0 accessor.`,
          );
        }
        aggregateSkinnedVertices += vertexCount;
        for (let v = 0; v < vertexCount; v += 1) {
          const base = acc.byteOffset + v * acc.stride;
          let sum = 0;
          for (let c = 0; c < 4; c += 1) {
            const w = readComponentFromBin(
              binView,
              base + c * acc.compSize,
              acc.componentType,
              acc.normalized,
            );
            if (!Number.isFinite(w) || w < 0) {
              throw new RangeError(
                `glTF preflight failed: meshes[${mIdx}].primitives[${pIdx}] WEIGHTS_0 vertex ${v} invalid.`,
              );
            }
            sum += w;
          }
          if (Math.abs(sum - 1) > 1e-4) {
            throw new RangeError(
              `glTF preflight failed: meshes[${mIdx}].primitives[${pIdx}] vertex ${v} WEIGHTS_0 sum ${sum} != 1.0.`,
            );
          }
        }
      }

      // Triangle count & zero-alloc index bounds check
      if (prim.indices !== undefined) {
        const idxAccIdx = prim.indices;
        const idxAcc =
          typeof idxAccIdx === 'number' && Number.isSafeInteger(idxAccIdx)
            ? checkedAccessors[idxAccIdx]
            : undefined;
        if (
          idxAcc === undefined ||
          idxAcc.type !== 'SCALAR' ||
          (idxAcc.componentType !== COMPONENT_UNSIGNED_BYTE &&
            idxAcc.componentType !== COMPONENT_UNSIGNED_SHORT &&
            idxAcc.componentType !== COMPONENT_UNSIGNED_INT) ||
          idxAcc.count < 3 ||
          idxAcc.count % 3 !== 0
        ) {
          throw new RangeError(
            `glTF preflight failed: meshes[${mIdx}].primitives[${pIdx}] invalid indices accessor.`,
          );
        }
        const triCount = idxAcc.count / 3;
        aggregateTriangles += triCount;
        if (aggregateTriangles > effectiveCaps.maxAggregateTriangles) {
          throw new RangeError(
            `glTF preflight failed: aggregate triangle count (${aggregateTriangles}) exceeds maxAggregateTriangles (${effectiveCaps.maxAggregateTriangles}).`,
          );
        }
        for (let k = 0; k < idxAcc.count; k += 1) {
          const val = readScalarIndexFromBin(
            binView,
            idxAcc.byteOffset + k * idxAcc.stride,
            idxAcc.componentType,
          );
          if (val < 0 || val >= vertexCount) {
            throw new RangeError(
              `glTF preflight failed: meshes[${mIdx}].primitives[${pIdx}] index ${val} at position ${k} out of range [0, ${vertexCount}).`,
            );
          }
        }
      } else {
        if (vertexCount % 3 !== 0) {
          throw new RangeError(
            `glTF preflight failed: meshes[${mIdx}].primitives[${pIdx}] non-indexed vertex count ${vertexCount} not divisible by 3.`,
          );
        }
        const triCount = vertexCount / 3;
        aggregateTriangles += triCount;
        if (aggregateTriangles > effectiveCaps.maxAggregateTriangles) {
          throw new RangeError(
            `glTF preflight failed: aggregate triangle count (${aggregateTriangles}) exceeds maxAggregateTriangles (${effectiveCaps.maxAggregateTriangles}).`,
          );
        }
      }
    }
  }

  // Nodes: node count cap, children bounds, single-parent & cycle/depth check, matrix decomposition
  const rawNodes = gltf.nodes === undefined ? [] : gltf.nodes;
  if (!Array.isArray(rawNodes)) {
    throw new RangeError('glTF preflight failed: nodes must be an array.');
  }
  if (rawNodes.length > effectiveCaps.maxNodes) {
    throw new RangeError(
      `glTF preflight failed: node count (${rawNodes.length}) exceeds maxNodes (${effectiveCaps.maxNodes}).`,
    );
  }
  const rawCameras = Array.isArray(gltf.cameras) ? gltf.cameras : [];
  const rawSkins = Array.isArray(gltf.skins) ? gltf.skins : [];
  const parentByNode = new Map<number, number>();
  for (let i = 0; i < rawNodes.length; i += 1) {
    const gn = rawNodes[i];
    if (!isRec(gn)) throw new RangeError(`glTF preflight failed: nodes[${i}] must be an object.`);
    if (gn.name !== undefined && (typeof gn.name !== 'string' || MALFORMED_UNICODE.test(gn.name))) {
      throw new RangeError(`glTF preflight failed: nodes[${i}].name is invalid.`);
    }
    const nExtras = isRec(gn.extras) ? gn.extras : undefined;
    if (typeof nExtras?.joyModelRef === 'string') {
      const rej = classifySceneResourceUriRejection(nExtras.joyModelRef);
      if (rej !== null) {
        throw new RangeError(
          `glTF preflight failed: nodes[${i}].extras.joyModelRef rejected (${rej}).`,
        );
      }
    }
    if (gn.matrix !== undefined) {
      if (gn.translation !== undefined || gn.rotation !== undefined || gn.scale !== undefined) {
        throw new RangeError(
          `glTF preflight failed: nodes[${i}] cannot define both matrix and TRS properties.`,
        );
      }
      decomposeGltfMatrix4ToTrs(gn.matrix as readonly number[]);
    }
    if (
      gn.mesh !== undefined &&
      (typeof gn.mesh !== 'number' ||
        !Number.isSafeInteger(gn.mesh) ||
        gn.mesh < 0 ||
        gn.mesh >= rawMeshes.length)
    ) {
      throw new RangeError(`glTF preflight failed: nodes[${i}].mesh out of range.`);
    }
    if (
      gn.camera !== undefined &&
      (typeof gn.camera !== 'number' ||
        !Number.isSafeInteger(gn.camera) ||
        gn.camera < 0 ||
        gn.camera >= rawCameras.length)
    ) {
      throw new RangeError(`glTF preflight failed: nodes[${i}].camera out of range.`);
    }
    if (
      gn.skin !== undefined &&
      (typeof gn.skin !== 'number' ||
        !Number.isSafeInteger(gn.skin) ||
        gn.skin < 0 ||
        gn.skin >= rawSkins.length)
    ) {
      throw new RangeError(`glTF preflight failed: nodes[${i}].skin out of range.`);
    }
    if (gn.children !== undefined) {
      if (!Array.isArray(gn.children))
        throw new RangeError(`glTF preflight failed: nodes[${i}].children must be an array.`);
      for (const c of gn.children) {
        if (typeof c !== 'number' || !Number.isSafeInteger(c) || c < 0 || c >= rawNodes.length) {
          throw new RangeError(
            `glTF preflight failed: nodes[${i}].children contains invalid node index.`,
          );
        }
        if (c === i) {
          throw new RangeError(`glTF preflight failed: node ${i} cannot parent itself (cycle).`);
        }
        if (parentByNode.has(c)) {
          throw new RangeError(`glTF preflight failed: node ${c} has multiple parents.`);
        }
        parentByNode.set(c, i);
      }
    }
  }

  let maxHierarchyDepth = rawNodes.length > 0 ? 1 : 0;
  for (let i = 0; i < rawNodes.length; i += 1) {
    const path = new Set<number>();
    let cur: number | undefined = i;
    let depth = 0;
    while (cur !== undefined) {
      if (path.has(cur)) {
        throw new RangeError(
          `glTF preflight failed: node hierarchy contains a parent cycle at node ${cur}.`,
        );
      }
      path.add(cur);
      depth += 1;
      if (depth > effectiveCaps.maxHierarchyDepth) {
        throw new RangeError(
          `glTF preflight failed: node hierarchy depth (${depth}) exceeds maxHierarchyDepth (${effectiveCaps.maxHierarchyDepth}).`,
        );
      }
      cur = parentByNode.get(cur);
    }
    if (depth > maxHierarchyDepth) maxHierarchyDepth = depth;
  }

  // Skins & Animations bounds
  let totalJoints = 0;
  if (gltf.skins !== undefined) {
    if (!Array.isArray(gltf.skins) || gltf.skins.length > GLB_INTAKE_CEILINGS.maxSkins) {
      throw new RangeError(
        `glTF preflight failed: skin count exceeds ${GLB_INTAKE_CEILINGS.maxSkins}.`,
      );
    }
    for (let sIdx = 0; sIdx < gltf.skins.length; sIdx += 1) {
      const skin = gltf.skins[sIdx];
      if (
        !isRec(skin) ||
        !Array.isArray(skin.joints) ||
        skin.joints.length === 0 ||
        skin.joints.length > GLB_INTAKE_CEILINGS.maxJointsPerSkin
      ) {
        throw new RangeError(
          `glTF preflight failed: skins[${sIdx}] joints missing or exceeds ${GLB_INTAKE_CEILINGS.maxJointsPerSkin}.`,
        );
      }
      for (const j of skin.joints) {
        if (typeof j !== 'number' || !Number.isSafeInteger(j) || j < 0 || j >= rawNodes.length) {
          throw new RangeError(
            `glTF preflight failed: skins[${sIdx}] references invalid joint node.`,
          );
        }
      }
      totalJoints += skin.joints.length;
      if (skin.inverseBindMatrices !== undefined) {
        const ibmAcc =
          typeof skin.inverseBindMatrices === 'number'
            ? checkedAccessors[skin.inverseBindMatrices]
            : undefined;
        if (
          ibmAcc === undefined ||
          ibmAcc.type !== 'MAT4' ||
          ibmAcc.componentType !== COMPONENT_FLOAT ||
          ibmAcc.count < skin.joints.length
        ) {
          throw new RangeError(
            `glTF preflight failed: skins[${sIdx}].inverseBindMatrices is invalid.`,
          );
        }
      }
    }
    let projectedSkinnedPrimitives = 0;
    for (const rawNode of rawNodes) {
      if (!isRec(rawNode) || typeof rawNode.skin !== 'number' || typeof rawNode.mesh !== 'number')
        continue;
      const gm = rawMeshes[rawNode.mesh];
      if (isRec(gm) && Array.isArray(gm.primitives)) {
        projectedSkinnedPrimitives += gm.primitives.length;
      }
    }
    if (projectedSkinnedPrimitives > GLB_INTAKE_CEILINGS.maxSkins) {
      throw new RangeError(
        `glTF preflight failed: skinned primitive bindings (${projectedSkinnedPrimitives}) exceed cap (${GLB_INTAKE_CEILINGS.maxSkins}).`,
      );
    }
  }

  let totalAnimationKeys = 0;
  if (gltf.animations !== undefined) {
    if (
      !Array.isArray(gltf.animations) ||
      gltf.animations.length > GLB_INTAKE_CEILINGS.maxAnimations
    ) {
      throw new RangeError(
        `glTF preflight failed: animation count exceeds ${GLB_INTAKE_CEILINGS.maxAnimations}.`,
      );
    }
    for (let aIdx = 0; aIdx < gltf.animations.length; aIdx += 1) {
      const ga = gltf.animations[aIdx];
      if (!isRec(ga) || !Array.isArray(ga.samplers) || !Array.isArray(ga.channels)) {
        throw new RangeError(
          `glTF preflight failed: animations[${aIdx}] must define samplers and channels.`,
        );
      }
      for (const sampler of ga.samplers) {
        if (
          !isRec(sampler) ||
          typeof sampler.input !== 'number' ||
          typeof sampler.output !== 'number'
        ) {
          throw new RangeError(
            `glTF preflight failed: animations[${aIdx}] sampler missing input/output.`,
          );
        }
        const inAcc = checkedAccessors[sampler.input];
        const outAcc = checkedAccessors[sampler.output];
        if (inAcc === undefined || outAcc === undefined || inAcc.type !== 'SCALAR') {
          throw new RangeError(
            `glTF preflight failed: animations[${aIdx}] sampler references invalid accessors.`,
          );
        }
        if (inAcc.count > GLB_INTAKE_CEILINGS.maxAnimationKeysPerTrack) {
          throw new RangeError(
            `glTF preflight failed: animations[${aIdx}] sampler key count ${inAcc.count} exceeds limit.`,
          );
        }
        totalAnimationKeys += inAcc.count;
      }
    }
  }

  const estimatedMeshBytes = aggregateVertices * (3 + 3 + 2 + 4) * 8 + aggregateTriangles * 3 * 8;
  const estimatedSkinBytes = totalJoints * 16 * 8 + aggregateSkinnedVertices * 4 * 24;
  const estimatedAnimationBytes = totalAnimationKeys * 4 * 8;
  const allocationEstimateBytes =
    glbByteLength +
    totalEmbeddedImageBytes * 2 +
    estimatedMeshBytes +
    estimatedSkinBytes +
    estimatedAnimationBytes;

  if (allocationEstimateBytes > effectiveCaps.maxWorkingMemoryBytes) {
    throw new RangeError(
      `glTF preflight failed: estimated working memory (${allocationEstimateBytes} bytes) exceeds maxWorkingMemoryBytes cap (${effectiveCaps.maxWorkingMemoryBytes}).`,
    );
  }

  return {
    ok: true,
    glbBytes: glbByteLength,
    nodeCount: rawNodes.length,
    maxHierarchyDepth,
    meshCount: rawMeshes.length,
    primitiveCount: totalPrimitives,
    aggregateVertices,
    aggregateTriangles,
    embeddedImageCount,
    totalEmbeddedImageBytes,
    allocationEstimateBytes,
    effectiveCaps,
  };
}

/**
 * Bounded pre-allocation GLB preflight check. Verifies header/chunks, extensions,
 * URI safety, accessor byte spans, triangle index bounds, hierarchy cycles/depth,
 * image magic bytes, and memory/geometry caps BEFORE allocating geometry arrays.
 */
export function preflightGlbIntake(
  bytes: Uint8Array,
  options: GlbImportOptions = {},
): GlbIntakePreflightResult {
  const effectiveCaps = resolveEffectiveGlbIntakeCaps(options.intakeCaps);
  const { gltf, binChunk } = parseGlbHeaderAndChunks(bytes, effectiveCaps.maxGlbBytes);
  return preflightGltfIntakeInternal(gltf, binChunk, bytes.byteLength, options);
}

/**
 * Bounded pre-allocation glTF JSON + binary preflight check.
 */
export function preflightGltfIntake(
  gltf: Readonly<Record<string, unknown>>,
  binChunk: Uint8Array = new Uint8Array(0),
  options: GlbImportOptions = {},
): GlbIntakePreflightResult {
  const effectiveCaps = resolveEffectiveGlbIntakeCaps(options.intakeCaps);
  let effectiveBin = binChunk;
  if (effectiveBin.byteLength === 0 && Array.isArray(gltf.buffers) && isRec(gltf.buffers[0])) {
    const firstUri = gltf.buffers[0].uri;
    if (typeof firstUri === 'string' && firstUri.trim().startsWith('data:')) {
      const decoded = decodeBase64DataUri(firstUri, effectiveCaps.maxGlbBytes);
      if (decoded === undefined) {
        throw new RangeError(
          'glTF preflight failed: buffers[0].uri is an invalid or oversized data URI.',
        );
      }
      effectiveBin = decoded;
    }
  }
  return preflightGltfIntakeInternal(gltf, effectiveBin, effectiveBin.byteLength, options);
}

export function parseGlbBinary(bytes: Uint8Array): ParsedGlbPackage {
  const { header, gltf, binChunk } = parseGlbHeaderAndChunks(
    bytes,
    GLB_INTAKE_CEILINGS.maxGlbBytes,
  );
  const { accessorsSummary, imageUris, validationIssues } = validateParsedGltfStructure(
    gltf,
    binChunk,
  );
  return {
    header,
    gltf,
    binChunk,
    accessorsSummary,
    imageUris,
    validationIssues,
  };
}

export function validateParsedGltfStructure(
  gltf: Readonly<Record<string, unknown>>,
  binChunk: Uint8Array,
): {
  readonly accessorsSummary: readonly GlbAccessorSummary[];
  readonly imageUris: readonly string[];
  readonly validationIssues: readonly string[];
} {
  const issues: string[] = [];
  const asset = isRec(gltf.asset) ? gltf.asset : undefined;
  if (asset?.version !== '2.0') issues.push('gltf.asset.version must be "2.0"');

  if (gltf.extensionsRequired !== undefined) {
    if (!Array.isArray(gltf.extensionsRequired)) {
      issues.push('extensionsRequired must be an array');
    } else {
      for (const ext of gltf.extensionsRequired) {
        if (typeof ext !== 'string' || !SUPPORTED_REQUIRED_GLTF_EXTENSIONS.has(ext)) {
          issues.push(`unsupported required extension "${String(ext)}"`);
        }
      }
    }
  }

  const bufferViews = Array.isArray(gltf.bufferViews) ? gltf.bufferViews : [];
  const accessors = Array.isArray(gltf.accessors) ? gltf.accessors : [];
  const accessorsSummary: GlbAccessorSummary[] = [];
  const validAccessors = new Map<number, CheckedAccessorMeta>();

  for (let i = 0; i < bufferViews.length; i += 1) {
    const bv = bufferViews[i];
    if (!isRec(bv)) {
      issues.push(`bufferViews[${i}] is not an object`);
      continue;
    }
    const byteOffset = typeof bv.byteOffset === 'number' ? bv.byteOffset : 0;
    const byteLength = typeof bv.byteLength === 'number' ? bv.byteLength : -1;
    if (
      !Number.isSafeInteger(byteOffset) ||
      byteOffset < 0 ||
      !Number.isSafeInteger(byteLength) ||
      byteLength < 0 ||
      BigInt(byteOffset) + BigInt(byteLength) > BigInt(binChunk.byteLength)
    ) {
      issues.push(`bufferViews[${i}] exceeds BIN chunk bounds`);
    }
  }

  for (let i = 0; i < accessors.length; i += 1) {
    const acc = accessors[i];
    if (!isRec(acc)) {
      issues.push(`accessors[${i}] is not an object`);
      continue;
    }
    const componentType = Number(acc.componentType);
    const type = String(acc.type);
    const count = Number(acc.count);
    const compSize = COMPONENT_SIZES[componentType];
    const compCount = ACCESSOR_COMPONENTS[type];
    if (
      compSize === undefined ||
      compCount === undefined ||
      !Number.isSafeInteger(count) ||
      count < 0
    ) {
      issues.push(`accessors[${i}] has invalid componentType/type/count`);
      continue;
    }
    const accByteOffset = typeof acc.byteOffset === 'number' ? acc.byteOffset : 0;
    const bvIdx = acc.bufferView;
    if (
      typeof bvIdx !== 'number' ||
      !Number.isSafeInteger(bvIdx) ||
      bvIdx < 0 ||
      bvIdx >= bufferViews.length
    ) {
      issues.push(`accessors[${i}] references missing bufferView`);
      continue;
    }
    const bv = bufferViews[bvIdx];
    const bvLen = isRec(bv) && typeof bv.byteLength === 'number' ? bv.byteLength : 0;
    const bvOff = isRec(bv) && typeof bv.byteOffset === 'number' ? bv.byteOffset : 0;
    const bvStride =
      isRec(bv) && typeof bv.byteStride === 'number' && bv.byteStride > 0
        ? bv.byteStride
        : undefined;
    const elemSize = compCount * compSize;
    const stride = bvStride !== undefined ? bvStride : elemSize;
    if (bvStride !== undefined && bvStride < elemSize) {
      issues.push(`accessors[${i}] bufferView byteStride smaller than element size`);
      continue;
    }
    const spanBytesBig =
      count === 0 ? 0n : (BigInt(count) - 1n) * BigInt(stride) + BigInt(elemSize);
    const outOfBounds =
      !Number.isSafeInteger(accByteOffset) ||
      accByteOffset < 0 ||
      !Number.isSafeInteger(bvOff) ||
      bvOff < 0 ||
      !Number.isSafeInteger(bvLen) ||
      bvLen < 0 ||
      BigInt(accByteOffset) + spanBytesBig > BigInt(bvLen) ||
      BigInt(bvOff) + BigInt(accByteOffset) + spanBytesBig > BigInt(binChunk.byteLength);
    if (outOfBounds) {
      issues.push(`accessors[${i}] exceeds bufferView byte bounds`);
    } else if (count <= GLB_INTAKE_CEILINGS.maxAggregateTriangles * 3) {
      validAccessors.set(i, {
        index: i,
        bvIndex: bvIdx,
        componentType,
        type,
        compCount,
        compSize,
        count,
        normalized: acc.normalized === true,
        byteOffset: bvOff + accByteOffset,
        stride,
        byteLength: Number(spanBytesBig),
      });
    }
    if (acc.min !== undefined && (!Array.isArray(acc.min) || acc.min.length !== compCount)) {
      issues.push(`accessors[${i}].min length mismatch`);
    }
    if (acc.max !== undefined && (!Array.isArray(acc.max) || acc.max.length !== compCount)) {
      issues.push(`accessors[${i}].max length mismatch`);
    }
    accessorsSummary.push({
      index: i,
      componentType,
      type,
      count,
      byteOffset: bvOff + accByteOffset,
      byteLength: Number(
        spanBytesBig <= BigInt(Number.MAX_SAFE_INTEGER)
          ? spanBytesBig
          : BigInt(Number.MAX_SAFE_INTEGER),
      ),
      ...(Array.isArray(acc.min) ? { min: acc.min as number[] } : {}),
      ...(Array.isArray(acc.max) ? { max: acc.max as number[] } : {}),
    });
  }

  const binView = new DataView(binChunk.buffer, binChunk.byteOffset, binChunk.byteLength);
  const meshes = Array.isArray(gltf.meshes) ? gltf.meshes : [];
  for (let mIdx = 0; mIdx < meshes.length; mIdx += 1) {
    const mesh = meshes[mIdx];
    if (!isRec(mesh) || !Array.isArray(mesh.primitives)) continue;
    for (let pIdx = 0; pIdx < mesh.primitives.length; pIdx += 1) {
      const prim = mesh.primitives[pIdx];
      if (!isRec(prim)) continue;
      if (prim.mode !== undefined && prim.mode !== 4) {
        issues.push(`meshes[${mIdx}].primitives[${pIdx}] unsupported mode ${String(prim.mode)}`);
      }
      if (!isRec(prim.attributes)) continue;
      const posAccIdx = prim.attributes.POSITION;
      const posAcc = typeof posAccIdx === 'number' ? validAccessors.get(posAccIdx) : undefined;
      if (typeof prim.indices === 'number' && posAcc !== undefined) {
        const idxAcc = validAccessors.get(prim.indices);
        if (idxAcc !== undefined && idxAcc.type === 'SCALAR') {
          for (let k = 0; k < idxAcc.count; k += 1) {
            const val = readScalarIndexFromBin(
              binView,
              idxAcc.byteOffset + k * idxAcc.stride,
              idxAcc.componentType,
            );
            if (val < 0 || val >= posAcc.count) {
              issues.push(
                `meshes[${mIdx}].primitives[${pIdx}] index ${val} out of range [0, ${posAcc.count})`,
              );
              break;
            }
          }
        }
      }
      const weightsAccIdx = prim.attributes.WEIGHTS_0;
      if (typeof weightsAccIdx !== 'number') continue;
      const weightsAcc = validAccessors.get(weightsAccIdx);
      if (
        weightsAcc === undefined ||
        weightsAcc.type !== 'VEC4' ||
        weightsAcc.count > GLB_INTAKE_CEILINGS.maxAggregateVertices
      ) {
        issues.push(`meshes[${mIdx}] WEIGHTS_0 unreadable`);
        continue;
      }
      for (let v = 0; v < weightsAcc.count; v += 1) {
        const base = weightsAcc.byteOffset + v * weightsAcc.stride;
        const sum =
          readComponentFromBin(binView, base, weightsAcc.componentType, weightsAcc.normalized) +
          readComponentFromBin(
            binView,
            base + weightsAcc.compSize,
            weightsAcc.componentType,
            weightsAcc.normalized,
          ) +
          readComponentFromBin(
            binView,
            base + weightsAcc.compSize * 2,
            weightsAcc.componentType,
            weightsAcc.normalized,
          ) +
          readComponentFromBin(
            binView,
            base + weightsAcc.compSize * 3,
            weightsAcc.componentType,
            weightsAcc.normalized,
          );
        if (!Number.isFinite(sum) || Math.abs(sum - 1) > 1e-4) {
          issues.push(`meshes[${mIdx}] vertex ${v} WEIGHTS_0 sum ${sum} != 1.0`);
          break;
        }
      }
    }
  }

  const imageUris: string[] = [];
  const images = Array.isArray(gltf.images) ? gltf.images : [];
  for (let i = 0; i < images.length; i += 1) {
    const img = images[i];
    if (!isRec(img)) continue;
    if (typeof img.uri === 'string') {
      imageUris.push(img.uri);
      const rejection = classifySceneResourceUriRejection(img.uri);
      if (rejection !== null) {
        issues.push(`images[${i}].uri "${img.uri}" rejected (${rejection})`);
      }
    }
  }

  const buffers = Array.isArray(gltf.buffers) ? gltf.buffers : [];
  for (let i = 0; i < buffers.length; i += 1) {
    const buf = buffers[i];
    if (!isRec(buf) || typeof buf.uri !== 'string') continue;
    if (
      /^data:(?:application\/octet-stream|model\/gltf-buffer);base64,[A-Za-z0-9+/=]+$/u.test(
        buf.uri.trim(),
      )
    ) {
      continue;
    }
    const rejection = classifySceneResourceUriRejection(buf.uri);
    if (rejection !== null) {
      issues.push(`buffers[${i}].uri "${buf.uri}" rejected (${rejection})`);
    }
  }

  return { accessorsSummary, imageUris, validationIssues: issues };
}

function readAccessorNumbers(
  gltf: Readonly<Record<string, unknown>>,
  binChunk: Uint8Array,
  accessorIndex: number,
): number[] | undefined {
  const accessors = Array.isArray(gltf.accessors) ? gltf.accessors : [];
  const bufferViews = Array.isArray(gltf.bufferViews) ? gltf.bufferViews : [];
  const acc = accessors[accessorIndex];
  if (!isRec(acc)) return undefined;
  const bvIdx = acc.bufferView;
  if (typeof bvIdx !== 'number') return undefined;
  const bv = bufferViews[bvIdx];
  if (!isRec(bv)) return undefined;
  const componentType = Number(acc.componentType);
  const compCount = ACCESSOR_COMPONENTS[String(acc.type)];
  const compSize = COMPONENT_SIZES[componentType];
  const count = Number(acc.count);
  const normalized = acc.normalized === true;
  if (
    compCount === undefined ||
    compSize === undefined ||
    !Number.isSafeInteger(count) ||
    count < 0
  )
    return undefined;
  const bvOffset = typeof bv.byteOffset === 'number' ? bv.byteOffset : 0;
  const accOffset = typeof acc.byteOffset === 'number' ? acc.byteOffset : 0;
  const elemSize = compCount * compSize;
  const stride = typeof bv.byteStride === 'number' && bv.byteStride > 0 ? bv.byteStride : elemSize;
  if (stride < elemSize) return undefined;
  const baseOffset = bvOffset + accOffset;
  const spanBytes = count > 0 ? BigInt(count - 1) * BigInt(stride) + BigInt(elemSize) : 0n;
  if (BigInt(baseOffset) + spanBytes > BigInt(binChunk.byteLength)) {
    return undefined;
  }

  const view = new DataView(binChunk.buffer, binChunk.byteOffset, binChunk.byteLength);
  const out = new Array<number>(count * compCount);
  let cursor = 0;
  for (let i = 0; i < count; i += 1) {
    const itemOff = baseOffset + i * stride;
    for (let c = 0; c < compCount; c += 1) {
      const val = readComponentFromBin(view, itemOff + c * compSize, componentType, normalized);
      if (!Number.isFinite(val)) return undefined;
      out[cursor++] = val;
    }
  }
  return out;
}

function nextUniqueSceneId(
  existing: Readonly<Record<string, unknown>>,
  base: string,
  extraReserved?: ReadonlySet<string>,
): string {
  if (!Object.hasOwn(existing, base) && !(extraReserved?.has(base) ?? false)) return base;
  let index = 1;
  while (
    Object.hasOwn(existing, `${base}-${index}`) ||
    (extraReserved?.has(`${base}-${index}`) ?? false)
  ) {
    index += 1;
  }
  return `${base}-${index}`;
}

/** Compute transformed world-space AABB, center, size, and bounding radius of a `SceneDocumentV1`. */
export function computeSceneWorldBounds(scene: SceneDocumentV1): SceneWorldBoundsV1 {
  if (!validateSceneDocumentV1(scene)) {
    throw new RangeError(
      `Cannot compute world bounds for invalid SceneDocumentV1 "${String((scene as { id?: unknown })?.id)}".`,
    );
  }
  const evaluated = computeSceneWorldMatrices(scene);
  let minX = Number.POSITIVE_INFINITY;
  let minY = Number.POSITIVE_INFINITY;
  let minZ = Number.POSITIVE_INFINITY;
  let maxX = Number.NEGATIVE_INFINITY;
  let maxY = Number.NEGATIVE_INFINITY;
  let maxZ = Number.NEGATIVE_INFINITY;
  let hasGeometry = false;

  for (const node of Object.values(scene.nodes)) {
    if (node.meshId === undefined) continue;
    const geom = scene.meshes?.[node.meshId];
    if (geom === undefined || geom.positions.length < 3) continue;
    const m = evaluated[node.id]!.worldMatrix;
    const pos = geom.positions;
    for (let i = 0; i + 2 < pos.length; i += 3) {
      const x = pos[i]!;
      const y = pos[i + 1]!;
      const z = pos[i + 2]!;
      const wx = m[0]! * x + m[4]! * y + m[8]! * z + m[12]!;
      const wy = m[1]! * x + m[5]! * y + m[9]! * z + m[13]!;
      const wz = m[2]! * x + m[6]! * y + m[10]! * z + m[14]!;
      if (wx < minX) minX = wx;
      if (wy < minY) minY = wy;
      if (wz < minZ) minZ = wz;
      if (wx > maxX) maxX = wx;
      if (wy > maxY) maxY = wy;
      if (wz > maxZ) maxZ = wz;
      hasGeometry = true;
    }
  }

  if (!hasGeometry) {
    for (const node of Object.values(scene.nodes)) {
      if (node.camera !== undefined || node.light !== undefined) continue;
      const wp = evaluated[node.id]!.worldPosition;
      if (wp[0] < minX) minX = wp[0];
      if (wp[1] < minY) minY = wp[1];
      if (wp[2] < minZ) minZ = wp[2];
      if (wp[0] > maxX) maxX = wp[0];
      if (wp[1] > maxY) maxY = wp[1];
      if (wp[2] > maxZ) maxZ = wp[2];
    }
    if (!Number.isFinite(minX)) {
      minX = -0.5;
      minY = -0.5;
      minZ = -0.5;
      maxX = 0.5;
      maxY = 0.5;
      maxZ = 0.5;
    }
  }

  const center: SceneVector3 = [(minX + maxX) / 2, (minY + maxY) / 2, (minZ + maxZ) / 2];
  const size: SceneVector3 = [maxX - minX, maxY - minY, maxZ - minZ];
  const radius = Math.max(Math.hypot(size[0], size[1], size[2]) / 2, 1e-4);
  return {
    min: [minX, minY, minZ],
    max: [maxX, maxY, maxZ],
    center,
    size,
    radius,
    hasGeometry,
  };
}

function stageSceneDocumentInternal(
  scene: SceneDocumentV1,
  options: GlbSceneStagingOptions = {},
): {
  readonly scene: SceneDocumentV1;
  readonly fittedCameraNodeId?: string;
  readonly createdLights: readonly string[];
} {
  if (!validateSceneDocumentV1(scene)) {
    throw new RangeError(
      `Cannot stage invalid SceneDocumentV1 "${String((scene as { id?: unknown })?.id)}".`,
    );
  }

  const nextNodes: Record<string, SceneNodeV1> = { ...scene.nodes };
  const cameraNodes = Object.values(nextNodes).filter((n) => n.camera !== undefined);
  const lightNodes = Object.values(nextNodes).filter((n) => n.light !== undefined);

  let nextActiveCameraNodeId = scene.activeCameraNodeId ?? undefined;
  let fittedCameraNodeId: string | undefined;

  const shouldFitCamera =
    options.camera === 'fit' || (options.camera !== 'imported' && cameraNodes.length === 0);

  if (shouldFitCamera) {
    const bounds = computeSceneWorldBounds(scene);
    const fovDeg = 45;
    const halfFovRad = (fovDeg * Math.PI) / 360;
    const halfHeight = Math.max(bounds.size[1] / 2, 1e-4);
    const halfHorizontal = Math.max(Math.hypot(bounds.size[0], bounds.size[2]) / 2, 1e-4);
    const distance =
      Math.max(
        bounds.radius / Math.sin(halfFovRad),
        halfHeight / Math.tan(halfFovRad),
        halfHorizontal / Math.tan(halfFovRad),
      ) * 1.3;
    const dirLen = Math.hypot(0.45, 0.3, 0.84);
    const dir: SceneVector3 = [0.45 / dirLen, 0.3 / dirLen, 0.84 / dirLen];
    const camPos: SceneVector3 = [
      bounds.center[0] + dir[0] * distance,
      bounds.center[1] + dir[1] * distance,
      bounds.center[2] + dir[2] * distance,
    ];
    const near = Math.max(1e-4, Math.min(0.1, (distance - bounds.radius) * 0.1));
    const far = Math.max(near * 200, distance + bounds.radius * 8, 100);
    const camId = nextUniqueSceneId(
      nextNodes,
      Object.hasOwn(nextNodes, 'main-camera') ? 'fit-camera' : 'main-camera',
    );
    nextNodes[camId] = {
      id: camId,
      parentId: null,
      name: 'Main Camera',
      translation: camPos,
      rotation: lookAtEulerXyz(camPos, bounds.center),
      scale: [1, 1, 1],
      camera: {
        projection: 'perspective',
        verticalFovDeg: fovDeg,
        near,
        far,
        target: [...bounds.center],
      },
    };
    nextActiveCameraNodeId = camId;
    fittedCameraNodeId = camId;
  } else if (
    (nextActiveCameraNodeId === undefined ||
      nextNodes[nextActiveCameraNodeId]?.camera === undefined) &&
    cameraNodes.length > 0
  ) {
    nextActiveCameraNodeId = cameraNodes[0]!.id;
  }

  const createdLights: string[] = [];
  const shouldAddThreePoint =
    options.lighting === 'three-point' ||
    (options.lighting !== 'imported' && options.lighting !== 'none' && lightNodes.length === 0);

  if (shouldAddThreePoint && (options.lighting === 'three-point' || lightNodes.length === 0)) {
    const specs: readonly {
      readonly baseId: string;
      readonly name: string;
      readonly translation: SceneVector3;
      readonly light: NonNullable<SceneNodeV1['light']>;
    }[] = [
      {
        baseId: 'ambient-light',
        name: 'Ambient Light',
        translation: [0, 0, 0],
        light: { kind: 'ambient', color: [1, 1, 1], intensity: 0.35 },
      },
      {
        baseId: 'key-light',
        name: 'Key Light',
        translation: [4, 6, 5],
        light: { kind: 'directional', color: [1, 0.96, 0.92], intensity: 1.35 },
      },
      {
        baseId: 'fill-light',
        name: 'Fill Light',
        translation: [-5, 2.5, 4],
        light: { kind: 'directional', color: [0.85, 0.92, 1], intensity: 0.55 },
      },
      {
        baseId: 'rim-light',
        name: 'Rim Light',
        translation: [-2, 4, -6],
        light: { kind: 'directional', color: [0.95, 0.97, 1], intensity: 0.75 },
      },
    ];
    for (const spec of specs) {
      if (
        options.lighting === 'three-point' &&
        Object.hasOwn(nextNodes, spec.baseId) &&
        nextNodes[spec.baseId]?.light !== undefined
      ) {
        continue;
      }
      const lightId = nextUniqueSceneId(nextNodes, spec.baseId);
      nextNodes[lightId] = {
        id: lightId,
        parentId: null,
        name: spec.name,
        translation: [...spec.translation],
        rotation: [0, 0, 0],
        scale: [1, 1, 1],
        light: { ...spec.light, color: [...spec.light.color] },
      };
      createdLights.push(lightId);
    }
  }

  const nextScene: SceneDocumentV1 = {
    ...scene,
    ...(nextActiveCameraNodeId === undefined ? {} : { activeCameraNodeId: nextActiveCameraNodeId }),
    nodes: nextNodes,
  };
  if (!validateSceneDocumentV1(nextScene)) {
    throw new RangeError(`Staging produced an invalid SceneDocumentV1 "${scene.id}".`);
  }
  return {
    scene: nextScene,
    ...(fittedCameraNodeId === undefined ? {} : { fittedCameraNodeId }),
    createdLights,
  };
}

/**
 * Deterministically stage a `SceneDocumentV1` with a world-bounds-fitting
 * camera and/or a 3-point key/fill/rim + ambient light rig while preserving
 * existing cameras/lights by default.
 */
export function applyDefaultSceneStaging(
  scene: SceneDocumentV1,
  options: GlbSceneStagingOptions = {},
): SceneDocumentV1 {
  return stageSceneDocumentInternal(scene, options).scene;
}

export function importGltfToSceneDocument(
  gltf: Readonly<Record<string, unknown>>,
  binChunk: Uint8Array = new Uint8Array(0),
  options: GlbImportOptions = {},
): Omit<GlbImportResult, 'parsedGlb'> {
  const effectiveCaps = resolveEffectiveGlbIntakeCaps(options.intakeCaps);
  let effectiveBin = binChunk;
  if (effectiveBin.byteLength === 0 && Array.isArray(gltf.buffers) && isRec(gltf.buffers[0])) {
    const firstUri = gltf.buffers[0].uri;
    if (typeof firstUri === 'string' && firstUri.trim().startsWith('data:')) {
      const decoded = decodeBase64DataUri(firstUri, effectiveCaps.maxGlbBytes);
      if (decoded === undefined) {
        throw new RangeError(
          'glTF/GLB validation failed: buffers[0].uri is an invalid or oversized data URI.',
        );
      }
      effectiveBin = decoded;
    }
  }

  const preflight = preflightGltfIntakeInternal(
    gltf,
    effectiveBin,
    effectiveBin.byteLength,
    options,
  );

  const extras = isRec(gltf.extras) ? gltf.extras : {};
  const sceneId =
    options.sceneId ??
    (typeof extras.joySceneId === 'string' && isValidSceneId(extras.joySceneId)
      ? extras.joySceneId
      : 'imported-scene');

  // Embedded bufferView image extraction + texture path mapping
  const images = Array.isArray(gltf.images) ? gltf.images : [];
  const bufferViews = Array.isArray(gltf.bufferViews) ? gltf.bufferViews : [];
  const embeddedImages: ExtractedGlbImageBlob[] = [];
  const imagePathByIndex = new Map<number, string>();

  for (let i = 0; i < images.length; i += 1) {
    const img = images[i];
    if (!isRec(img)) continue;
    const imgExtras = isRec(img.extras) ? img.extras : undefined;
    if (typeof img.bufferView === 'number') {
      const bv = bufferViews[img.bufferView];
      if (!isRec(bv)) continue;
      const bvOff = typeof bv.byteOffset === 'number' ? bv.byteOffset : 0;
      const bvLen = typeof bv.byteLength === 'number' ? bv.byteLength : 0;
      const { mimeType, ext } = inspectEmbeddedImageHeader(
        effectiveBin,
        bvOff,
        bvLen,
        img.mimeType,
      );
      const imgBytes = effectiveBin.slice(bvOff, bvOff + bvLen);
      const sha256 = sha256Hex(imgBytes);
      const relativePath =
        typeof imgExtras?.joyRelativePath === 'string' &&
        isPortableSceneAssetPath(imgExtras.joyRelativePath)
          ? imgExtras.joyRelativePath
          : `assets/textures/glb-${sha256}.${ext}`;
      embeddedImages.push({
        imageIndex: i,
        ...(typeof img.name === 'string' && img.name.trim().length > 0 ? { name: img.name } : {}),
        mimeType,
        byteLength: imgBytes.byteLength,
        sha256,
        relativePath,
        bytes: imgBytes,
      });
      imagePathByIndex.set(i, relativePath);
    } else {
      const candidatePath =
        typeof img.uri === 'string'
          ? img.uri
          : typeof imgExtras?.joyRelativePath === 'string'
            ? imgExtras.joyRelativePath
            : undefined;
      if (candidatePath !== undefined && isPortableSceneAssetPath(candidatePath)) {
        imagePathByIndex.set(i, candidatePath);
      }
    }
  }

  const textures = Array.isArray(gltf.textures) ? gltf.textures : [];
  const texturePathByTexIdx = new Map<number, string>();
  for (let t = 0; t < textures.length; t += 1) {
    const tex = textures[t];
    if (!isRec(tex) || typeof tex.source !== 'number') continue;
    const resolvedPath = imagePathByIndex.get(tex.source);
    if (resolvedPath !== undefined) {
      texturePathByTexIdx.set(t, resolvedPath);
    }
  }

  // Materials
  const gltfMaterials = Array.isArray(gltf.materials) ? gltf.materials : [];
  const materials: Record<string, SceneMaterialV1> = {};
  const materialIdByIndex = new Map<number, string>();
  for (let i = 0; i < gltfMaterials.length; i += 1) {
    const gm = gltfMaterials[i];
    if (!isRec(gm)) continue;
    const mExtras = isRec(gm.extras) ? gm.extras : {};
    const matId =
      typeof mExtras.joyMaterialId === 'string' &&
      isValidSceneId(mExtras.joyMaterialId) &&
      !Object.hasOwn(materials, mExtras.joyMaterialId)
        ? mExtras.joyMaterialId
        : nextUniqueSceneId(materials, `material-${i}`);
    materialIdByIndex.set(i, matId);
    const pbr = isRec(gm.pbrMetallicRoughness) ? gm.pbrMetallicRoughness : {};
    const bcf =
      Array.isArray(pbr.baseColorFactor) && pbr.baseColorFactor.length >= 3
        ? pbr.baseColorFactor
        : [1, 1, 1, 1];
    const baseTexIdx =
      isRec(pbr.baseColorTexture) && typeof pbr.baseColorTexture.index === 'number'
        ? pbr.baseColorTexture.index
        : undefined;
    const mrTexIdx =
      isRec(pbr.metallicRoughnessTexture) && typeof pbr.metallicRoughnessTexture.index === 'number'
        ? pbr.metallicRoughnessTexture.index
        : undefined;
    const normTexIdx =
      isRec(gm.normalTexture) && typeof gm.normalTexture.index === 'number'
        ? gm.normalTexture.index
        : undefined;
    const occTexIdx =
      isRec(gm.occlusionTexture) && typeof gm.occlusionTexture.index === 'number'
        ? gm.occlusionTexture.index
        : undefined;
    const emTexIdx =
      isRec(gm.emissiveTexture) && typeof gm.emissiveTexture.index === 'number'
        ? gm.emissiveTexture.index
        : undefined;
    const baseTexPath = baseTexIdx === undefined ? undefined : texturePathByTexIdx.get(baseTexIdx);
    const legacyTex =
      typeof mExtras.joyTexture === 'string' && isPortableSceneAssetPath(mExtras.joyTexture)
        ? mExtras.joyTexture
        : undefined;
    const alphaModeRaw = typeof gm.alphaMode === 'string' ? gm.alphaMode.toLowerCase() : undefined;
    const alphaMode =
      alphaModeRaw === 'opaque' || alphaModeRaw === 'mask' || alphaModeRaw === 'blend'
        ? alphaModeRaw
        : undefined;
    const alphaVal =
      typeof bcf[3] === 'number' && Number.isFinite(bcf[3])
        ? Math.max(0, Math.min(1, bcf[3]))
        : undefined;
    const metallicVal =
      typeof pbr.metallicFactor === 'number' && Number.isFinite(pbr.metallicFactor)
        ? Math.max(0, Math.min(1, pbr.metallicFactor))
        : undefined;
    const roughnessVal =
      typeof pbr.roughnessFactor === 'number' && Number.isFinite(pbr.roughnessFactor)
        ? Math.max(0, Math.min(1, pbr.roughnessFactor))
        : undefined;

    materials[matId] = {
      ...(typeof gm.name === 'string' && gm.name.trim().length > 0 ? { name: gm.name } : {}),
      color: [Number(bcf[0] ?? 1), Number(bcf[1] ?? 1), Number(bcf[2] ?? 1)],
      ...(alphaVal === undefined ? {} : { alpha: alphaVal }),
      ...(alphaMode === undefined ? {} : { alphaMode }),
      ...(metallicVal === undefined ? {} : { metallicFactor: metallicVal }),
      ...(roughnessVal === undefined ? {} : { roughnessFactor: roughnessVal }),
      ...(isTuple3(gm.emissiveFactor)
        ? {
            emissiveFactor: [
              Math.max(0, gm.emissiveFactor[0]),
              Math.max(0, gm.emissiveFactor[1]),
              Math.max(0, gm.emissiveFactor[2]),
            ] as const,
          }
        : {}),
      ...(typeof gm.doubleSided === 'boolean' ? { doubleSided: gm.doubleSided } : {}),
      ...(legacyTex !== undefined
        ? { texture: legacyTex }
        : baseTexPath !== undefined
          ? { texture: baseTexPath }
          : {}),
      ...(baseTexPath !== undefined ? { baseColorTexture: baseTexPath } : {}),
      ...(mrTexIdx !== undefined && texturePathByTexIdx.has(mrTexIdx)
        ? { metallicRoughnessTexture: texturePathByTexIdx.get(mrTexIdx)! }
        : {}),
      ...(normTexIdx !== undefined && texturePathByTexIdx.has(normTexIdx)
        ? { normalTexture: texturePathByTexIdx.get(normTexIdx)! }
        : {}),
      ...(occTexIdx !== undefined && texturePathByTexIdx.has(occTexIdx)
        ? { occlusionTexture: texturePathByTexIdx.get(occTexIdx)! }
        : {}),
      ...(emTexIdx !== undefined && texturePathByTexIdx.has(emTexIdx)
        ? { emissiveTexture: texturePathByTexIdx.get(emTexIdx)! }
        : {}),
    };
  }

  // Meshes & multi-primitive descriptors
  interface ImportedPrimitiveSlot {
    readonly meshId: string;
    readonly materialId?: string;
    readonly primitiveIndex: number;
  }
  const gltfMeshes = Array.isArray(gltf.meshes) ? gltf.meshes : [];
  const meshes: Record<string, SceneMeshGeometryV1> = {};
  const meshPrimitivesByIndex = new Map<number, ImportedPrimitiveSlot[]>();

  for (let i = 0; i < gltfMeshes.length; i += 1) {
    const gm = gltfMeshes[i];
    if (!isRec(gm) || !Array.isArray(gm.primitives) || gm.primitives.length === 0) continue;
    const mExtras = isRec(gm.extras) ? gm.extras : {};
    const baseMeshId =
      typeof mExtras.joyMeshId === 'string' &&
      isValidSceneId(mExtras.joyMeshId) &&
      !Object.hasOwn(meshes, mExtras.joyMeshId)
        ? mExtras.joyMeshId
        : nextUniqueSceneId(meshes, `mesh-${i}`);
    const primSlots: ImportedPrimitiveSlot[] = [];

    for (let pIdx = 0; pIdx < gm.primitives.length; pIdx += 1) {
      const prim = gm.primitives[pIdx];
      if (!isRec(prim) || !isRec(prim.attributes) || typeof prim.attributes.POSITION !== 'number')
        continue;
      const positions = readAccessorNumbers(gltf, effectiveBin, prim.attributes.POSITION);
      if (positions === undefined) continue;
      const vertexCount = positions.length / 3;
      const normals =
        typeof prim.attributes.NORMAL === 'number'
          ? readAccessorNumbers(gltf, effectiveBin, prim.attributes.NORMAL)
          : undefined;
      const uvs =
        typeof prim.attributes.TEXCOORD_0 === 'number'
          ? readAccessorNumbers(gltf, effectiveBin, prim.attributes.TEXCOORD_0)
          : undefined;
      let colors: number[] | undefined;
      if (typeof prim.attributes.COLOR_0 === 'number') {
        const rawColors = readAccessorNumbers(gltf, effectiveBin, prim.attributes.COLOR_0);
        if (rawColors !== undefined) {
          if (rawColors.length === positions.length) {
            colors = rawColors;
          } else if (rawColors.length === vertexCount * 4) {
            colors = new Array<number>(positions.length);
            for (let v = 0; v < vertexCount; v += 1) {
              colors[v * 3] = rawColors[v * 4]!;
              colors[v * 3 + 1] = rawColors[v * 4 + 1]!;
              colors[v * 3 + 2] = rawColors[v * 4 + 2]!;
            }
          }
        }
      }
      const indices =
        typeof prim.indices === 'number'
          ? readAccessorNumbers(gltf, effectiveBin, prim.indices)
          : undefined;
      const meshId =
        pIdx === 0 ? baseMeshId : nextUniqueSceneId(meshes, `${baseMeshId}-prim-${pIdx}`);
      const meshName =
        typeof gm.name === 'string' && gm.name.trim().length > 0
          ? gm.primitives.length > 1
            ? `${gm.name} · Part ${pIdx + 1}`
            : gm.name
          : undefined;
      meshes[meshId] = {
        id: meshId,
        ...(meshName === undefined ? {} : { name: meshName }),
        positions,
        ...(normals === undefined ? {} : { normals }),
        ...(uvs === undefined ? {} : { uvs }),
        ...(colors !== undefined && colors.length === positions.length ? { colors } : {}),
        ...(indices === undefined ? {} : { indices }),
        primitiveMode: 'triangles',
        ...(pIdx === 0 && validateScenePrimitiveSpecV1(mExtras.joyPrimitive)
          ? { primitive: mExtras.joyPrimitive }
          : {}),
      };
      const materialId =
        typeof prim.material === 'number' ? materialIdByIndex.get(prim.material) : undefined;
      primSlots.push({
        meshId,
        ...(materialId === undefined ? {} : { materialId }),
        primitiveIndex: pIdx,
      });
    }
    if (primSlots.length > 0) {
      meshPrimitivesByIndex.set(i, primSlots);
    }
  }

  // Nodes
  const gltfNodes = Array.isArray(gltf.nodes) ? gltf.nodes : [];
  const gltfSkins = Array.isArray(gltf.skins) ? gltf.skins : [];
  const gltfCameras = Array.isArray(gltf.cameras) ? gltf.cameras : [];
  const gltfExt =
    isRec(gltf.extensions) && isRec(gltf.extensions.KHR_lights_punctual)
      ? gltf.extensions.KHR_lights_punctual
      : undefined;
  const gltfLights = gltfExt && Array.isArray(gltfExt.lights) ? gltfExt.lights : [];

  const jointNodeIndices = new Set<number>();
  for (const skin of gltfSkins) {
    if (isRec(skin) && Array.isArray(skin.joints)) {
      for (const j of skin.joints) {
        if (typeof j === 'number') jointNodeIndices.add(j);
      }
    }
  }

  const parentIndexByNodeIndex = new Map<number, number>();
  for (let i = 0; i < gltfNodes.length; i += 1) {
    const gn = gltfNodes[i];
    if (!isRec(gn) || !Array.isArray(gn.children)) continue;
    for (const c of gn.children) {
      if (typeof c === 'number') parentIndexByNodeIndex.set(c, i);
    }
  }

  const nodeIdByIndex = new Map<number, string>();
  const reservedNodeIds = new Set<string>();
  const nodes: Record<string, SceneNodeV1> = {};
  for (let i = 0; i < gltfNodes.length; i += 1) {
    if (jointNodeIndices.has(i)) continue;
    const gn = gltfNodes[i];
    if (!isRec(gn)) continue;
    const nExtras = isRec(gn.extras) ? gn.extras : {};
    const nodeId =
      typeof nExtras.joyNodeId === 'string' &&
      isValidSceneId(nExtras.joyNodeId) &&
      !reservedNodeIds.has(nExtras.joyNodeId)
        ? nExtras.joyNodeId
        : nextUniqueSceneId(nodes, `node-${i}`, reservedNodeIds);
    reservedNodeIds.add(nodeId);
    nodeIdByIndex.set(i, nodeId);
  }

  const splitMeshNodesByNodeIndex = new Map<
    number,
    readonly { readonly nodeId: string; readonly primitiveIndex: number }[]
  >();

  for (let i = 0; i < gltfNodes.length; i += 1) {
    if (jointNodeIndices.has(i)) continue;
    const gn = gltfNodes[i];
    const nodeId = nodeIdByIndex.get(i);
    if (!isRec(gn) || nodeId === undefined) continue;
    const nExtras = isRec(gn.extras) ? gn.extras : {};
    const parentIdx = parentIndexByNodeIndex.get(i);
    const parentId = parentIdx === undefined ? null : (nodeIdByIndex.get(parentIdx) ?? null);
    let translation: SceneVector3;
    let rotation: SceneVector3;
    let scale: SceneVector3;
    if (Array.isArray(gn.matrix)) {
      const trs = decomposeGltfMatrix4ToTrs(gn.matrix as readonly number[]);
      translation = trs.translation;
      rotation = trs.rotation;
      scale = trs.scale;
    } else {
      translation = isTuple3(gn.translation) ? gn.translation : [0, 0, 0];
      rotation =
        Array.isArray(gn.rotation) && gn.rotation.length === 4
          ? quaternionToEulerXyz([
              Number(gn.rotation[0] ?? 0),
              Number(gn.rotation[1] ?? 0),
              Number(gn.rotation[2] ?? 0),
              Number(gn.rotation[3] ?? 1),
            ])
          : [0, 0, 0];
      scale = isTuple3(gn.scale) ? gn.scale : [1, 1, 1];
    }

    const primSlots = typeof gn.mesh === 'number' ? meshPrimitivesByIndex.get(gn.mesh) : undefined;
    const primaryPrim = primSlots?.[0];
    const modelRef =
      typeof nExtras.joyModelRef === 'string' && isPortableSceneAssetPath(nExtras.joyModelRef)
        ? nExtras.joyModelRef
        : undefined;
    const matRef =
      primaryPrim?.materialId ??
      (typeof nExtras.joyMaterialId === 'string' && Object.hasOwn(materials, nExtras.joyMaterialId)
        ? nExtras.joyMaterialId
        : undefined);

    let camera: SceneNodeV1['camera'];
    if (typeof gn.camera === 'number') {
      const cam = gltfCameras[gn.camera];
      if (isRec(cam)) {
        const cExtras = isRec(cam.extras) ? cam.extras : {};
        const extraTarget = isTuple3(cExtras.joyCameraTarget) ? cExtras.joyCameraTarget : undefined;
        const extraFocal =
          typeof cExtras.joyFocalLengthMm === 'number' &&
          Number.isFinite(cExtras.joyFocalLengthMm) &&
          cExtras.joyFocalLengthMm > 0
            ? cExtras.joyFocalLengthMm
            : undefined;
        const extraSensor =
          typeof cExtras.joySensorHeightMm === 'number' &&
          Number.isFinite(cExtras.joySensorHeightMm) &&
          cExtras.joySensorHeightMm > 0
            ? cExtras.joySensorHeightMm
            : undefined;
        if (cam.type === 'orthographic' && isRec(cam.orthographic)) {
          const o = cam.orthographic;
          const ymag = typeof o.ymag === 'number' && o.ymag > 0 ? o.ymag : 2.5;
          const znear = typeof o.znear === 'number' && o.znear > 0 ? o.znear : 0.1;
          const zfar = typeof o.zfar === 'number' && o.zfar > znear ? o.zfar : 1000;
          const vFov =
            typeof cExtras.joyVerticalFovDeg === 'number' &&
            Number.isFinite(cExtras.joyVerticalFovDeg) &&
            cExtras.joyVerticalFovDeg > 0 &&
            cExtras.joyVerticalFovDeg < 180
              ? cExtras.joyVerticalFovDeg
              : 50;
          const orthoHeight =
            typeof cExtras.joyOrthoHeight === 'number' &&
            Number.isFinite(cExtras.joyOrthoHeight) &&
            cExtras.joyOrthoHeight > 0
              ? cExtras.joyOrthoHeight
              : ymag * 2;
          camera = {
            projection: 'orthographic',
            verticalFovDeg: vFov,
            orthoHeight,
            near: znear,
            far: zfar,
            ...(extraFocal === undefined ? {} : { focalLengthMm: extraFocal }),
            ...(extraSensor === undefined ? {} : { sensorHeightMm: extraSensor }),
            ...(extraTarget === undefined ? {} : { target: extraTarget }),
          };
        } else if (isRec(cam.perspective)) {
          const p = cam.perspective;
          const yfov = typeof p.yfov === 'number' ? p.yfov : (50 * Math.PI) / 180;
          const znear = typeof p.znear === 'number' && p.znear > 0 ? p.znear : 0.1;
          const zfar = typeof p.zfar === 'number' && p.zfar > znear ? p.zfar : 1000;
          camera = {
            projection: 'perspective',
            verticalFovDeg: (yfov * 180) / Math.PI,
            near: znear,
            far: zfar,
            ...(extraFocal === undefined ? {} : { focalLengthMm: extraFocal }),
            ...(extraSensor === undefined ? {} : { sensorHeightMm: extraSensor }),
            ...(extraTarget === undefined ? {} : { target: extraTarget }),
          };
        }
      }
    }

    let light: SceneNodeV1['light'];
    if (
      isRec(nExtras.joyAmbientLight) &&
      isTuple3(nExtras.joyAmbientLight.color) &&
      typeof nExtras.joyAmbientLight.intensity === 'number'
    ) {
      light = {
        kind: 'ambient',
        color: nExtras.joyAmbientLight.color,
        intensity: nExtras.joyAmbientLight.intensity,
      };
    } else if (
      isRec(gn.extensions) &&
      isRec(gn.extensions.KHR_lights_punctual) &&
      typeof gn.extensions.KHR_lights_punctual.light === 'number'
    ) {
      const gl = gltfLights[gn.extensions.KHR_lights_punctual.light];
      if (isRec(gl) && (gl.type === 'directional' || gl.type === 'point')) {
        light = {
          kind: gl.type,
          color: isTuple3(gl.color) ? gl.color : [1, 1, 1],
          intensity: typeof gl.intensity === 'number' ? gl.intensity : 1,
        };
      }
    }

    const baseNodeName =
      typeof gn.name === 'string' && gn.name.trim().length > 0 ? gn.name : nodeId;
    nodes[nodeId] = {
      id: nodeId,
      parentId,
      name: baseNodeName,
      translation,
      rotation,
      scale,
      ...(modelRef === undefined ? {} : { model: modelRef }),
      ...(primaryPrim === undefined ? {} : { meshId: primaryPrim.meshId }),
      ...(matRef === undefined ? {} : { materialId: matRef }),
      ...(camera === undefined ? {} : { camera }),
      ...(light === undefined ? {} : { light }),
      ...(nExtras.joyReconstructionMetadata === undefined
        ? {}
        : { reconstructionMetadata: nExtras.joyReconstructionMetadata }),
    };

    if (primSlots !== undefined) {
      const mappedNodes: { readonly nodeId: string; readonly primitiveIndex: number }[] = [
        { nodeId, primitiveIndex: primaryPrim!.primitiveIndex },
      ];
      for (let p = 1; p < primSlots.length; p += 1) {
        const slot = primSlots[p]!;
        const childNodeId = nextUniqueSceneId(nodes, `${nodeId}-prim-${p}`, reservedNodeIds);
        reservedNodeIds.add(childNodeId);
        nodes[childNodeId] = {
          id: childNodeId,
          parentId: nodeId,
          name: `${baseNodeName} · Part ${p + 1}`,
          translation: [0, 0, 0],
          rotation: [0, 0, 0],
          scale: [1, 1, 1],
          meshId: slot.meshId,
          ...(slot.materialId === undefined ? {} : { materialId: slot.materialId }),
        };
        mappedNodes.push({ nodeId: childNodeId, primitiveIndex: slot.primitiveIndex });
      }
      splitMeshNodesByNodeIndex.set(i, mappedNodes);
    }
  }

  // Skins -> BipedRigsV1 (when valid biped) or SceneSkeletonV1[] (supporting multi-primitive skinned meshes)
  const rigs: BipedRigV1[] = [];
  const skeletons: SceneSkeletonV1[] = [];
  const jointIdByNodeIndex = new Map<number, string>();
  const usedGlobalJointIds = new Set<string>();

  for (let sIdx = 0; sIdx < gltfSkins.length; sIdx += 1) {
    const skin = gltfSkins[sIdx];
    if (!isRec(skin) || !Array.isArray(skin.joints)) continue;
    const sExtras = isRec(skin.extras) ? skin.extras : {};

    const targetNodeIndices: number[] = [];
    for (let i = 0; i < gltfNodes.length; i += 1) {
      const gn = gltfNodes[i];
      if (isRec(gn) && gn.skin === sIdx) targetNodeIndices.push(i);
    }
    if (targetNodeIndices.length === 0 && typeof sExtras.joyMeshNodeId === 'string') {
      for (const [nIdx, nId] of nodeIdByIndex.entries()) {
        if (nId === sExtras.joyMeshNodeId) targetNodeIndices.push(nIdx);
      }
    }
    if (targetNodeIndices.length === 0) continue;

    const orderedJointIdxList = skin.joints.filter((x): x is number => typeof x === 'number');
    const skinNodeSet = new Set<number>(orderedJointIdxList);
    const ibmValues =
      typeof skin.inverseBindMatrices === 'number'
        ? readAccessorNumbers(gltf, effectiveBin, skin.inverseBindMatrices)
        : undefined;
    const ibmSlotByNodeIndex = new Map<number, number>();
    orderedJointIdxList.forEach((jIdx, slot) => ibmSlotByNodeIndex.set(jIdx, slot));

    const joints: (SceneSkeletonJointV1 & { readonly inverseBindMatrix?: readonly number[] })[] =
      [];
    const localJointIds = new Set<string>();
    for (const jNodeIdx of skinNodeSet) {
      const gn = gltfNodes[jNodeIdx];
      if (!isRec(gn)) continue;
      const existingJointId = jointIdByNodeIndex.get(jNodeIdx);
      if (existingJointId !== undefined && !localJointIds.has(existingJointId)) {
        localJointIds.add(existingJointId);
        continue;
      }
      const jExtras = isRec(gn.extras) ? gn.extras : {};
      let candidateId =
        typeof jExtras.joyJointId === 'string' && isValidSceneId(jExtras.joyJointId)
          ? jExtras.joyJointId
          : typeof gn.name === 'string' && gn.name.trim().length > 0 && isValidSceneId(gn.name)
            ? gn.name
            : `joint-${jNodeIdx}`;
      if (
        localJointIds.has(candidateId) ||
        (usedGlobalJointIds.has(candidateId) && typeof jExtras.joyJointId !== 'string')
      ) {
        candidateId = `${candidateId}-${jNodeIdx}`;
      }
      localJointIds.add(candidateId);
      usedGlobalJointIds.add(candidateId);
      jointIdByNodeIndex.set(jNodeIdx, candidateId);
    }
    for (const jNodeIdx of skinNodeSet) {
      const gn = gltfNodes[jNodeIdx];
      if (!isRec(gn)) continue;
      const jExtras = isRec(gn.extras) ? gn.extras : {};
      const jointId = jointIdByNodeIndex.get(jNodeIdx)!;
      const parentIdx = parentIndexByNodeIndex.get(jNodeIdx);
      const parentId =
        parentIdx !== undefined && skinNodeSet.has(parentIdx)
          ? (jointIdByNodeIndex.get(parentIdx) ?? null)
          : null;
      const role =
        typeof jExtras.joyJointRole === 'string'
          ? (jExtras.joyJointRole as BipedJointV1['role'])
          : undefined;
      const ibmSlot = ibmSlotByNodeIndex.get(jNodeIdx);
      const isExternalJoint = jExtras.joyJointId === undefined;
      const explicitIbm =
        (jExtras.joyHasInverseBindMatrix === true || isExternalJoint) &&
        ibmSlot !== undefined &&
        ibmValues !== undefined &&
        ibmValues.length >= (ibmSlot + 1) * 16
          ? ibmValues.slice(ibmSlot * 16, ibmSlot * 16 + 16)
          : undefined;
      let jTrans: SceneVector3;
      let jRot: SceneVector3;
      let jScale: SceneVector3;
      if (Array.isArray(gn.matrix)) {
        const trs = decomposeGltfMatrix4ToTrs(gn.matrix as readonly number[]);
        jTrans = trs.translation;
        jRot = trs.rotation;
        jScale = trs.scale;
      } else {
        jTrans = isTuple3(gn.translation) ? gn.translation : [0, 0, 0];
        jRot =
          Array.isArray(gn.rotation) && gn.rotation.length === 4
            ? quaternionToEulerXyz([
                Number(gn.rotation[0] ?? 0),
                Number(gn.rotation[1] ?? 0),
                Number(gn.rotation[2] ?? 0),
                Number(gn.rotation[3] ?? 1),
              ])
            : [0, 0, 0];
        jScale = isTuple3(gn.scale) ? gn.scale : [1, 1, 1];
      }
      joints.push({
        id: jointId,
        parentId,
        ...(typeof gn.name === 'string' && gn.name.trim().length > 0 ? { name: gn.name } : {}),
        ...(role === undefined ? {} : { role }),
        translation: jTrans,
        rotation: jRot,
        scale: jScale,
        ...(explicitIbm === undefined ? {} : { inverseBindMatrix: explicitIbm }),
      });
    }

    const orderedJointIds = orderedJointIdxList.map((jIdx) => jointIdByNodeIndex.get(jIdx)!);

    for (const meshNodeIdx of targetNodeIndices) {
      const gn = gltfNodes[meshNodeIdx];
      if (!isRec(gn) || typeof gn.mesh !== 'number' || !isRec(gltfMeshes[gn.mesh])) continue;
      const gltfPrimitives = (gltfMeshes[gn.mesh] as Record<string, unknown>)
        .primitives as unknown[];
      const mappedNodes = splitMeshNodesByNodeIndex.get(meshNodeIdx) ?? [];

      for (const mapped of mappedNodes) {
        const prim = gltfPrimitives?.[mapped.primitiveIndex];
        const targetNodeId =
          mapped.primitiveIndex === 0 &&
          typeof sExtras.joyMeshNodeId === 'string' &&
          Object.hasOwn(nodes, sExtras.joyMeshNodeId)
            ? sExtras.joyMeshNodeId
            : mapped.nodeId;
        const jointsAttr =
          isRec(prim) && isRec(prim.attributes) && typeof prim.attributes.JOINTS_0 === 'number'
            ? readAccessorNumbers(gltf, effectiveBin, prim.attributes.JOINTS_0)
            : undefined;
        const weightsAttr =
          isRec(prim) && isRec(prim.attributes) && typeof prim.attributes.WEIGHTS_0 === 'number'
            ? readAccessorNumbers(gltf, effectiveBin, prim.attributes.WEIGHTS_0)
            : undefined;
        if (
          jointsAttr === undefined ||
          weightsAttr === undefined ||
          jointsAttr.length !== weightsAttr.length
        ) {
          continue;
        }
        const vertexWeights: { readonly jointId: string; readonly weight: number }[][] = [];
        for (let v = 0; v < weightsAttr.length; v += 4) {
          const merged = new Map<string, number>();
          for (let k = 0; k < 4; k += 1) {
            const w = weightsAttr[v + k]!;
            if (w <= 0) continue;
            const jSlot = jointsAttr[v + k]!;
            const jId = orderedJointIds[jSlot];
            if (jId === undefined) continue;
            merged.set(jId, (merged.get(jId) ?? 0) + w);
          }
          const entries = [...merged.entries()];
          const wSum = entries.reduce((acc, [, w]) => acc + w, 0);
          if (wSum > 0 && Math.abs(wSum - 1) > 1e-6) {
            vertexWeights.push(
              entries.map(([jointId, weight]) => ({ jointId, weight: weight / wSum })),
            );
          } else {
            vertexWeights.push(entries.map(([jointId, weight]) => ({ jointId, weight })));
          }
        }
        const candidateBiped: BipedRigV1 = {
          version: 1,
          meshNodeId: targetNodeId,
          joints: joints.map((j) => ({
            id: j.id,
            parentId: j.parentId,
            ...(j.name === undefined ? {} : { name: j.name }),
            ...(j.role === undefined ? {} : { role: j.role }),
            translation: j.translation,
            rotation: j.rotation,
            scale: j.scale,
            ...(j.inverseBindMatrix === undefined
              ? {}
              : { inverseBindMatrix: j.inverseBindMatrix }),
          })),
          weights: vertexWeights,
        };
        if (
          mapped.primitiveIndex === 0 &&
          sExtras.joySkinKind !== 'skeleton' &&
          validateBipedRigsV1([candidateBiped], nodes)
        ) {
          rigs.push(candidateBiped);
        } else {
          const baseSkelId =
            typeof sExtras.joySkeletonId === 'string' && isValidSceneId(sExtras.joySkeletonId)
              ? sExtras.joySkeletonId
              : `skeleton-${sIdx}`;
          const candidateId =
            mapped.primitiveIndex === 0
              ? baseSkelId
              : `${baseSkelId}-prim-${mapped.primitiveIndex}`;
          const skelId = !skeletons.some((s) => s.id === candidateId)
            ? candidateId
            : `${baseSkelId}-${skeletons.length}`;
          const candidateSkel: SceneSkeletonV1 = {
            version: 1,
            id: skelId,
            meshNodeId: targetNodeId,
            joints,
            weights: vertexWeights,
          };
          if (validateSceneSkeletonsV1([candidateSkel], nodes)) {
            skeletons.push(candidateSkel);
          }
        }
      }
    }
  }

  // Animations
  const gltfAnimations = Array.isArray(gltf.animations) ? gltf.animations : [];
  const animations: SceneAnimationClipV1[] = [];
  for (let aIdx = 0; aIdx < gltfAnimations.length; aIdx += 1) {
    const ga = gltfAnimations[aIdx];
    if (!isRec(ga) || !Array.isArray(ga.samplers) || !Array.isArray(ga.channels)) continue;
    const aExtras = isRec(ga.extras) ? ga.extras : {};
    const clipId =
      typeof aExtras.joyAnimationId === 'string' &&
      isValidSceneId(aExtras.joyAnimationId) &&
      !animations.some((c) => c.id === aExtras.joyAnimationId)
        ? aExtras.joyAnimationId
        : `anim-${aIdx}`;
    const tracks: SceneAnimationTrackV1[] = [];
    const seenTrackTargets = new Set<string>();
    let maxTime = 0;
    for (const ch of ga.channels) {
      if (!isRec(ch) || !isRec(ch.target) || typeof ch.sampler !== 'number') continue;
      const sampler = ga.samplers[ch.sampler];
      if (
        !isRec(sampler) ||
        typeof sampler.input !== 'number' ||
        typeof sampler.output !== 'number'
      )
        continue;
      const targetNodeIdx = ch.target.node;
      const path = ch.target.path;
      if (
        typeof targetNodeIdx !== 'number' ||
        (path !== 'translation' && path !== 'rotation' && path !== 'scale')
      ) {
        continue;
      }
      const isJoint = jointIdByNodeIndex.has(targetNodeIdx);
      const targetId = isJoint
        ? jointIdByNodeIndex.get(targetNodeIdx)
        : nodeIdByIndex.get(targetNodeIdx);
      if (targetId === undefined) continue;
      const trackDedupKey = `${isJoint ? 'joint' : 'node'}::${targetId}::${path}`;
      if (seenTrackTargets.has(trackDedupKey)) continue;

      const rawTimesSec = readAccessorNumbers(gltf, effectiveBin, sampler.input);
      const rawValuesAll = readAccessorNumbers(gltf, effectiveBin, sampler.output);
      if (rawTimesSec === undefined || rawValuesAll === undefined || rawTimesSec.length === 0)
        continue;

      const stridePerKey = path === 'rotation' ? 4 : 3;
      const isCubicSpline = sampler.interpolation === 'CUBICSPLINE';
      let sampledRawValues = rawValuesAll;
      if (isCubicSpline && rawValuesAll.length === rawTimesSec.length * 3 * stridePerKey) {
        sampledRawValues = new Array<number>(rawTimesSec.length * stridePerKey);
        for (let k = 0; k < rawTimesSec.length; k += 1) {
          const valBase = (k * 3 + 1) * stridePerKey;
          for (let c = 0; c < stridePerKey; c += 1) {
            sampledRawValues[k * stridePerKey + c] = rawValuesAll[valBase + c]!;
          }
        }
      } else if (rawValuesAll.length !== rawTimesSec.length * stridePerKey) {
        continue;
      }

      // Filter strictly non-negative, strictly increasing timestamps
      const timesSec: number[] = [];
      const values: number[] = [];
      for (let k = 0; k < rawTimesSec.length; k += 1) {
        const t = rawTimesSec[k]!;
        if (!Number.isFinite(t) || t < 0) continue;
        if (timesSec.length > 0 && t <= timesSec[timesSec.length - 1]!) continue;
        timesSec.push(t);
        const o = k * stridePerKey;
        if (path === 'rotation') {
          const e = quaternionToEulerXyz([
            sampledRawValues[o]!,
            sampledRawValues[o + 1]!,
            sampledRawValues[o + 2]!,
            sampledRawValues[o + 3]!,
          ]);
          values.push(e[0], e[1], e[2]);
        } else {
          values.push(sampledRawValues[o]!, sampledRawValues[o + 1]!, sampledRawValues[o + 2]!);
        }
      }
      if (timesSec.length === 0) continue;
      maxTime = Math.max(maxTime, timesSec[timesSec.length - 1]!);

      const samplerExtras = isRec(sampler.extras) ? sampler.extras : {};
      const extraInterpolation = samplerExtras.joyInterpolation;
      const interpolation: SceneAnimationInterpolationV1 =
        extraInterpolation === 'catmull-rom' ||
        extraInterpolation === 'nlerp' ||
        extraInterpolation === 'slerp' ||
        extraInterpolation === 'step' ||
        extraInterpolation === 'linear'
          ? extraInterpolation
          : sampler.interpolation === 'STEP'
            ? 'step'
            : isCubicSpline
              ? 'catmull-rom'
              : 'linear';
      tracks.push({
        targetKind: isJoint ? 'joint' : 'node',
        targetId,
        property: path,
        interpolation,
        timesSec,
        values,
      });
      seenTrackTargets.add(trackDedupKey);
    }
    if (tracks.length > 0) {
      const durationSec =
        typeof aExtras.joyDurationSec === 'number' && aExtras.joyDurationSec > 0
          ? aExtras.joyDurationSec
          : Math.max(0.001, maxTime);
      animations.push({
        id: clipId,
        ...(typeof ga.name === 'string' && ga.name.trim().length > 0 ? { name: ga.name } : {}),
        durationSec,
        tracks,
      });
    }
  }

  const activeCameraNodeId =
    typeof extras.joyActiveCameraNodeId === 'string' &&
    nodes[extras.joyActiveCameraNodeId]?.camera !== undefined
      ? extras.joyActiveCameraNodeId
      : undefined;

  const rawScene: SceneDocumentV1 = {
    version: 1,
    id: sceneId,
    ...(activeCameraNodeId === undefined ? {} : { activeCameraNodeId }),
    nodes,
    materials,
    ...(Object.keys(meshes).length > 0 ? { meshes } : {}),
    ...(rigs.length > 0 ? { rigs } : {}),
    ...(skeletons.length > 0 ? { skeletons } : {}),
    ...(animations.length > 0 ? { animations } : {}),
    ...(extras.joyReconstructionMetadata === undefined
      ? {}
      : { reconstructionMetadata: extras.joyReconstructionMetadata }),
  };

  const staged = stageSceneDocumentInternal(rawScene, options.staging);
  const scene = staged.scene;

  if (!validateSceneDocumentV1(scene)) {
    throw new RangeError(`Re-imported glTF scene "${sceneId}" failed SceneDocumentV1 validation.`);
  }

  // Merge embedded extracted images into resource resolution so embedded textures count as resolved
  const mergedResources = new Map<
    string,
    { readonly bytes?: number; readonly resolvedLocation?: string } | Uint8Array
  >();
  const prefixClean =
    options.projectPrefix !== undefined && options.projectPrefix.length > 0
      ? options.projectPrefix.replaceAll('\\', '/').replace(/\/+$/, '') + '/'
      : '';
  if (options.availableResources !== undefined) {
    if (Array.isArray(options.availableResources) || options.availableResources instanceof Set) {
      for (const key of options.availableResources as Iterable<string>) {
        mergedResources.set(key, { resolvedLocation: key });
      }
    } else {
      for (const [key, val] of (
        options.availableResources as ReadonlyMap<
          string,
          { readonly bytes?: number; readonly resolvedLocation?: string } | Uint8Array
        >
      ).entries()) {
        mergedResources.set(key, val);
      }
    }
  }
  for (const img of embeddedImages) {
    const key = prefixClean.length > 0 ? `${prefixClean}${img.relativePath}` : img.relativePath;
    if (!mergedResources.has(key)) {
      mergedResources.set(key, { bytes: img.byteLength, resolvedLocation: img.relativePath });
    }
  }

  const resourceReport = resolveSceneResources(scene, mergedResources, {
    ...(options.projectPrefix === undefined ? {} : { projectPrefix: options.projectPrefix }),
  });

  return {
    scene,
    resourceReport,
    embeddedImages,
    allocationEstimateBytes: preflight.allocationEstimateBytes,
    stagingApplied: {
      ...(staged.fittedCameraNodeId === undefined
        ? {}
        : { fittedCameraNodeId: staged.fittedCameraNodeId }),
      createdLights: staged.createdLights,
    },
  };
}

export function importGlbToSceneDocument(
  bytes: Uint8Array,
  options: GlbImportOptions = {},
): GlbImportResult {
  const effectiveCaps = resolveEffectiveGlbIntakeCaps(options.intakeCaps);
  const { header, gltf, binChunk } = parseGlbHeaderAndChunks(bytes, effectiveCaps.maxGlbBytes);
  const preflight = preflightGltfIntakeInternal(gltf, binChunk, bytes.byteLength, options);
  const validation = validateParsedGltfStructure(gltf, binChunk);
  if (validation.validationIssues.length > 0) {
    throw new RangeError(`glTF/GLB validation failed: ${validation.validationIssues.join('; ')}`);
  }
  const parsedGlb: ParsedGlbPackage = {
    header,
    gltf,
    binChunk,
    accessorsSummary: validation.accessorsSummary,
    imageUris: validation.imageUris,
    validationIssues: validation.validationIssues,
  };
  const imported = importGltfToSceneDocument(parsedGlb.gltf, parsedGlb.binChunk, options);
  return {
    ...imported,
    allocationEstimateBytes: Math.max(
      imported.allocationEstimateBytes,
      preflight.allocationEstimateBytes,
    ),
    parsedGlb,
  };
}
