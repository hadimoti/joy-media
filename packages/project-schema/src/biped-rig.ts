import {
  assertOffline3dBudgetPreflight,
  type Offline3dBudgetPreflightResult,
} from './offline-3d-budget.js';
import { buildHumanoidArchetypeScene, type HumanoidDetailTier } from './humanoid-archetypes.js';
import type { SceneMeshGeometryV1, SceneVector3 } from './scene-validators.js';
import type { SceneDocumentV1 } from './v1.js';
import { validateSceneDocumentV1 } from './v1.js';

/** Schema limits, not estimates of host memory or GPU capacity. */
export const MAX_BIPED_RIGS = 8;
export const MAX_BIPED_JOINTS = 128;
export const MAX_BIPED_VERTICES = 100_000; // total across a scene
export const MAX_VERTEX_INFLUENCES = 4;
export const SKIN_WEIGHT_TOLERANCE = 1e-5;

const parents = {
  hips: null,
  spine: 'hips',
  head: 'spine',
  leftUpperArm: 'spine',
  leftLowerArm: 'leftUpperArm',
  leftHand: 'leftLowerArm',
  rightUpperArm: 'spine',
  rightLowerArm: 'rightUpperArm',
  rightHand: 'rightLowerArm',
  leftUpperLeg: 'hips',
  leftLowerLeg: 'leftUpperLeg',
  leftFoot: 'leftLowerLeg',
  rightUpperLeg: 'hips',
  rightLowerLeg: 'rightUpperLeg',
  rightFoot: 'rightLowerLeg',
} as const;

export type BipedJointRole = keyof typeof parents;

export const BIPED_HUMANOID_BONE_IDS = [
  'hips',
  'spine',
  'neck',
  'head',
  'leftShoulder',
  'leftElbow',
  'leftWrist',
  'rightShoulder',
  'rightElbow',
  'rightWrist',
  'leftHip',
  'leftKnee',
  'leftAnkle',
  'rightHip',
  'rightKnee',
  'rightAnkle',
] as const;

export type BipedHumanoidBoneId = (typeof BIPED_HUMANOID_BONE_IDS)[number];

export interface BipedJointV1 {
  readonly id: string;
  readonly parentId: string | null;
  readonly name?: string;
  readonly role?: BipedJointRole;
  /** Local rest transform, rotation in radians. */
  readonly translation: readonly [number, number, number];
  readonly rotation: readonly [number, number, number];
  readonly scale: readonly [number, number, number];
  /** Optional explicit 4x4 column-major inverse-bind matrix. */
  readonly inverseBindMatrix?: readonly number[];
}

export interface BipedRigV1 {
  readonly version: 1;
  readonly meshNodeId: string;
  readonly joints: readonly BipedJointV1[];
  /** One nonempty set per mesh vertex, in vertex order. */
  readonly weights: readonly (readonly { readonly jointId: string; readonly weight: number }[])[];
}

export interface SinglePngHumanoidConsentV1 {
  readonly imageConsentGranted: boolean;
  readonly consentScope: 'local-offline-character-rig';
  readonly consentActor?: string;
  readonly grantedAtIso?: string;
}

export interface HumanoidInferredSurfaceNoticeV1 {
  readonly estimatedUnseenSurfaces: true;
  readonly inferredSurfacesLabeled: true;
  readonly artistReviewRequired: true;
  readonly surfaceConfidence: 'estimated-unseen';
  readonly unseenSurfaceNotice: string;
  readonly inferredSurfaceRegions: readonly string[];
  readonly reviewStatus: 'pending-artist-review' | 'approved';
}

export interface ConsentedHumanoidRgbaInput {
  readonly width: number;
  readonly height: number;
  readonly rgba: Uint8Array | Uint8ClampedArray;
  readonly alphaThreshold: number;
  readonly maxInputPixels?: number;
  readonly sourceAssetId: string;
  readonly sceneId?: string;
  readonly consent: SinglePngHumanoidConsentV1;
  readonly seed?: number;
  readonly availableVramMiB?: number;
  readonly availableRamMiB?: number;
  readonly availableScratchDiskBytes?: number;
  readonly localWeightsAvailable?: boolean;
  readonly detailTier?: HumanoidDetailTier;
}

export interface ConsentedHumanoidRigResult {
  readonly scene: SceneDocumentV1 & {
    readonly meshes: Readonly<Record<string, SceneMeshGeometryV1>>;
    readonly rigs: readonly [BipedRigV1];
    readonly reconstructionMetadata: Record<string, unknown>;
  };
  readonly meshId: string;
  readonly meshNodeId: string;
  readonly boneIds: readonly BipedHumanoidBoneId[];
  readonly vertexCount: number;
  readonly triangleCount: number;
  readonly preflight: Offline3dBudgetPreflightResult;
  readonly reconstructionMetadata: Record<string, unknown>;
}

interface BipedBoneTemplateSpec {
  readonly id: BipedHumanoidBoneId;
  readonly parentId: BipedHumanoidBoneId | null;
  readonly name: string;
  readonly role?: BipedJointRole;
  readonly translation: SceneVector3;
}

export const BIPED_HUMANOID_BONE_SPECS: readonly BipedBoneTemplateSpec[] = [
  { id: 'hips', parentId: null, name: 'Hips', role: 'hips', translation: [0, 0.92, 0] },
  { id: 'spine', parentId: 'hips', name: 'Spine', role: 'spine', translation: [0, 0.22, 0] },
  { id: 'neck', parentId: 'spine', name: 'Neck', translation: [0, 0.28, 0] },
  { id: 'head', parentId: 'neck', name: 'Head', role: 'head', translation: [0, 0.14, 0] },
  {
    id: 'leftShoulder',
    parentId: 'spine',
    name: 'Left Shoulder',
    role: 'leftUpperArm',
    translation: [0.22, 0.22, 0],
  },
  {
    id: 'leftElbow',
    parentId: 'leftShoulder',
    name: 'Left Elbow',
    role: 'leftLowerArm',
    translation: [0.24, -0.04, 0],
  },
  {
    id: 'leftWrist',
    parentId: 'leftElbow',
    name: 'Left Wrist',
    role: 'leftHand',
    translation: [0.22, -0.04, 0],
  },
  {
    id: 'rightShoulder',
    parentId: 'spine',
    name: 'Right Shoulder',
    role: 'rightUpperArm',
    translation: [-0.22, 0.22, 0],
  },
  {
    id: 'rightElbow',
    parentId: 'rightShoulder',
    name: 'Right Elbow',
    role: 'rightLowerArm',
    translation: [-0.24, -0.04, 0],
  },
  {
    id: 'rightWrist',
    parentId: 'rightElbow',
    name: 'Right Wrist',
    role: 'rightHand',
    translation: [-0.22, -0.04, 0],
  },
  {
    id: 'leftHip',
    parentId: 'hips',
    name: 'Left Hip',
    role: 'leftUpperLeg',
    translation: [0.11, -0.04, 0],
  },
  {
    id: 'leftKnee',
    parentId: 'leftHip',
    name: 'Left Knee',
    role: 'leftLowerLeg',
    translation: [0, -0.42, 0],
  },
  {
    id: 'leftAnkle',
    parentId: 'leftKnee',
    name: 'Left Ankle',
    role: 'leftFoot',
    translation: [0, -0.4, 0],
  },
  {
    id: 'rightHip',
    parentId: 'hips',
    name: 'Right Hip',
    role: 'rightUpperLeg',
    translation: [-0.11, -0.04, 0],
  },
  {
    id: 'rightKnee',
    parentId: 'rightHip',
    name: 'Right Knee',
    role: 'rightLowerLeg',
    translation: [0, -0.42, 0],
  },
  {
    id: 'rightAnkle',
    parentId: 'rightKnee',
    name: 'Right Ankle',
    role: 'rightFoot',
    translation: [0, -0.4, 0],
  },
];

const record = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);
const id = (v: unknown): v is string =>
  typeof v === 'string' &&
  v.length > 0 &&
  v.length <= 256 &&
  !/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(v);
const vector = (v: unknown): boolean =>
  Array.isArray(v) &&
  v.length === 3 &&
  [v[0], v[1], v[2]].every((n: unknown) => typeof n === 'number' && Number.isFinite(n));
const mat4 = (v: unknown): boolean =>
  Array.isArray(v) &&
  v.length === 16 &&
  v.every((n: unknown) => typeof n === 'number' && Number.isFinite(n));

/** Checks structure and references without changing or stripping input. */
export function validateBipedRigsV1(
  value: unknown,
  nodes: Readonly<Record<string, unknown>>,
): boolean {
  if (!Array.isArray(value) || value.length > MAX_BIPED_RIGS) return false;
  let vertices = 0;
  const meshes = new Set<string>();
  for (const rig of value) {
    if (!record(rig) || rig.version !== 1 || !id(rig.meshNodeId)) return false;
    const mesh = nodes[rig.meshNodeId];
    if (
      !Object.hasOwn(nodes, rig.meshNodeId) ||
      meshes.has(rig.meshNodeId) ||
      !record(mesh) ||
      (typeof mesh.model !== 'string' && typeof mesh.meshId !== 'string') ||
      !Array.isArray(rig.joints) ||
      rig.joints.length === 0 ||
      rig.joints.length > MAX_BIPED_JOINTS ||
      !Array.isArray(rig.weights) ||
      rig.weights.length === 0
    )
      return false;
    meshes.add(rig.meshNodeId);
    vertices += rig.weights.length;
    if (vertices > MAX_BIPED_VERTICES) return false;
    const joints = new Map<string, Record<string, unknown>>();
    const roles = new Map<BipedJointRole, string>();
    for (const joint of rig.joints) {
      if (
        !record(joint) ||
        !id(joint.id) ||
        joints.has(joint.id) ||
        !(joint.parentId === null || id(joint.parentId)) ||
        !vector(joint.translation) ||
        !vector(joint.rotation) ||
        !vector(joint.scale)
      )
        return false;
      if (joint.name !== undefined && !id(joint.name)) return false;
      if (joint.inverseBindMatrix !== undefined && !mat4(joint.inverseBindMatrix)) return false;
      if (joint.role !== undefined) {
        if (typeof joint.role !== 'string' || !Object.hasOwn(parents, joint.role)) return false;
        const role = joint.role as BipedJointRole;
        if (roles.has(role)) return false;
        roles.set(role, joint.id);
      }
      joints.set(joint.id, joint);
    }
    if (roles.size !== Object.keys(parents).length) return false;
    let roots = 0;
    for (const joint of joints.values()) {
      if (joint.parentId === null) roots++;
      else if (!joints.has(joint.parentId as string)) return false;
    }
    if (roots !== 1 || joints.get(roles.get('hips')!)!.parentId !== null) return false;
    // Iterative traversal avoids recursion even for adversarial parent chains.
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
    for (const [role, expectedParent] of Object.entries(parents) as [
      BipedJointRole,
      BipedJointRole | null,
    ][]) {
      if (expectedParent === null) continue;
      let current = joints.get(roles.get(role)!)!.parentId as string | null;
      while (current !== null && current !== roles.get(expectedParent))
        current = joints.get(current)!.parentId as string | null;
      if (current === null) return false;
    }
    for (const influences of rig.weights) {
      if (
        !Array.isArray(influences) ||
        influences.length === 0 ||
        influences.length > MAX_VERTEX_INFLUENCES
      )
        return false;
      const used = new Set<string>();
      let sum = 0;
      for (const influence of influences) {
        if (
          !record(influence) ||
          !id(influence.jointId) ||
          !joints.has(influence.jointId) ||
          used.has(influence.jointId) ||
          typeof influence.weight !== 'number' ||
          !Number.isFinite(influence.weight) ||
          influence.weight <= 0 ||
          influence.weight > 1
        )
          return false;
        used.add(influence.jointId);
        sum += influence.weight;
      }
      if (Math.abs(sum - 1) > SKIN_WEIGHT_TOLERANCE) return false;
    }
  }
  return true;
}

function jointTrsMat4(t: SceneVector3, r: SceneVector3, s: SceneVector3): Float64Array {
  const [rx, ry, rz] = r;
  const c1 = Math.cos(rx / 2),
    c2 = Math.cos(ry / 2),
    c3 = Math.cos(rz / 2);
  const s1 = Math.sin(rx / 2),
    s2 = Math.sin(ry / 2),
    s3 = Math.sin(rz / 2);
  const qx = s1 * c2 * c3 + c1 * s2 * s3;
  const qy = c1 * s2 * c3 - s1 * c2 * s3;
  const qz = c1 * c2 * s3 + s1 * s2 * c3;
  const qw = c1 * c2 * c3 - s1 * s2 * s3;
  const x2 = qx + qx,
    y2 = qy + qy,
    z2 = qz + qz;
  const xx = qx * x2,
    xy = qx * y2,
    xz = qx * z2;
  const yy = qy * y2,
    yz = qy * z2,
    zz = qz * z2;
  const wx = qw * x2,
    wy = qw * y2,
    wz = qw * z2;
  const [sx, sy, sz] = s;
  return new Float64Array([
    (1 - (yy + zz)) * sx,
    (xy + wz) * sx,
    (xz - wy) * sx,
    0,
    (xy - wz) * sy,
    (1 - (xx + zz)) * sy,
    (yz + wx) * sy,
    0,
    (xz + wy) * sz,
    (yz - wx) * sz,
    (1 - (xx + yy)) * sz,
    0,
    t[0],
    t[1],
    t[2],
    1,
  ]);
}

function mulMat4(a: Float64Array, b: Float64Array): Float64Array {
  const out = new Float64Array(16);
  for (let col = 0; col < 4; col += 1) {
    for (let row = 0; row < 4; row += 1) {
      out[col * 4 + row] =
        a[0 * 4 + row]! * b[col * 4 + 0]! +
        a[1 * 4 + row]! * b[col * 4 + 1]! +
        a[2 * 4 + row]! * b[col * 4 + 2]! +
        a[3 * 4 + row]! * b[col * 4 + 3]!;
    }
  }
  return out;
}

export function invertJointMat4(m: Float64Array): Float64Array {
  const a00 = m[0]!,
    a01 = m[1]!,
    a02 = m[2]!,
    a03 = m[3]!;
  const a10 = m[4]!,
    a11 = m[5]!,
    a12 = m[6]!,
    a13 = m[7]!;
  const a20 = m[8]!,
    a21 = m[9]!,
    a22 = m[10]!,
    a23 = m[11]!;
  const a30 = m[12]!,
    a31 = m[13]!,
    a32 = m[14]!,
    a33 = m[15]!;
  const b00 = a00 * a11 - a01 * a10,
    b01 = a00 * a12 - a02 * a10,
    b02 = a00 * a13 - a03 * a10;
  const b03 = a01 * a12 - a02 * a11,
    b04 = a01 * a13 - a03 * a11,
    b05 = a02 * a13 - a03 * a12;
  const b06 = a20 * a31 - a21 * a30,
    b07 = a20 * a32 - a22 * a30,
    b08 = a20 * a33 - a23 * a30;
  const b09 = a21 * a32 - a22 * a31,
    b10 = a21 * a33 - a23 * a31,
    b11 = a22 * a33 - a23 * a32;
  let det = b00 * b11 - b01 * b10 + b02 * b09 + b03 * b08 - b04 * b07 + b05 * b06;
  if (!Number.isFinite(det) || Math.abs(det) < 1e-12) {
    return new Float64Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
  }
  det = 1 / det;
  return new Float64Array([
    (a11 * b11 - a12 * b10 + a13 * b09) * det,
    (a02 * b10 - a01 * b11 - a03 * b09) * det,
    (a31 * b05 - a32 * b04 + a33 * b03) * det,
    (a22 * b04 - a21 * b05 - a23 * b03) * det,
    (a12 * b08 - a10 * b11 - a13 * b07) * det,
    (a00 * b11 - a02 * b08 + a03 * b07) * det,
    (a32 * b02 - a30 * b05 - a33 * b01) * det,
    (a20 * b05 - a22 * b02 + a23 * b01) * det,
    (a10 * b10 - a11 * b08 + a13 * b06) * det,
    (a01 * b08 - a00 * b10 - a03 * b06) * det,
    (a30 * b04 - a31 * b02 + a33 * b00) * det,
    (a21 * b02 - a20 * b04 - a23 * b00) * det,
    (a11 * b07 - a10 * b09 - a12 * b06) * det,
    (a00 * b09 - a01 * b07 + a02 * b06) * det,
    (a31 * b01 - a30 * b03 - a32 * b00) * det,
    (a20 * b03 - a21 * b01 + a22 * b00) * det,
  ]);
}

export function computeBipedJointWorldMatrices(
  joints: readonly Pick<BipedJointV1, 'id' | 'parentId' | 'translation' | 'rotation' | 'scale'>[],
): Map<string, Float64Array> {
  const byId = new Map(joints.map((j) => [j.id, j]));
  const world = new Map<string, Float64Array>();
  const resolve = (jointId: string): Float64Array => {
    const cached = world.get(jointId);
    if (cached !== undefined) return cached;
    const stack: (typeof joints)[number][] = [];
    let cur = byId.get(jointId);
    while (cur !== undefined && !world.has(cur.id)) {
      stack.push(cur);
      cur = cur.parentId === null ? undefined : byId.get(cur.parentId);
    }
    for (let i = stack.length - 1; i >= 0; i -= 1) {
      const j = stack[i]!;
      const local = jointTrsMat4(j.translation, j.rotation, j.scale);
      const m = j.parentId === null ? local : mulMat4(world.get(j.parentId)!, local);
      world.set(j.id, m);
    }
    return world.get(jointId)!;
  };
  for (const joint of joints) resolve(joint.id);
  return world;
}

export function computeBipedInverseBindMatrices(
  joints: readonly Pick<BipedJointV1, 'id' | 'parentId' | 'translation' | 'rotation' | 'scale'>[],
): Map<string, readonly number[]> {
  const world = computeBipedJointWorldMatrices(joints);
  const out = new Map<string, readonly number[]>();
  for (const joint of joints) {
    out.set(joint.id, Array.from(invertJointMat4(world.get(joint.id)!)));
  }
  return out;
}

export function createDefaultBipedJoints(
  options: { readonly widthScale?: number; readonly heightScale?: number } = {},
): BipedJointV1[] {
  const wx = options.widthScale ?? 1;
  const hy = options.heightScale ?? 1;
  const raw: BipedJointV1[] = BIPED_HUMANOID_BONE_SPECS.map((spec) => ({
    id: spec.id,
    parentId: spec.parentId,
    name: spec.name,
    ...(spec.role === undefined ? {} : { role: spec.role }),
    translation: [spec.translation[0] * wx, spec.translation[1] * hy, spec.translation[2]] as const,
    rotation: [0, 0, 0] as const,
    scale: [1, 1, 1] as const,
  }));
  const ibms = computeBipedInverseBindMatrices(raw);
  return raw.map((j) => ({ ...j, inverseBindMatrix: ibms.get(j.id)! }));
}

function sampleRegionRgb(
  rgba: Uint8Array | Uint8ClampedArray,
  width: number,
  height: number,
  alphaThreshold: number,
  xMinFrac: number,
  xMaxFrac: number,
  yMinFrac: number,
  yMaxFrac: number,
  fallback: SceneVector3,
): SceneVector3 {
  const x0 = Math.max(0, Math.floor(xMinFrac * width));
  const x1 = Math.min(width - 1, Math.floor(xMaxFrac * width));
  const y0 = Math.max(0, Math.floor(yMinFrac * height));
  const y1 = Math.min(height - 1, Math.floor(yMaxFrac * height));
  let rSum = 0,
    gSum = 0,
    bSum = 0,
    count = 0;
  for (let y = y0; y <= y1; y += 1) {
    for (let x = x0; x <= x1; x += 1) {
      const o = (y * width + x) * 4;
      if ((rgba[o + 3] ?? 0) >= alphaThreshold) {
        rSum += rgba[o]! / 255;
        gSum += rgba[o + 1]! / 255;
        bSum += rgba[o + 2]! / 255;
        count += 1;
      }
    }
  }
  return count > 0 ? [rSum / count, gSum / count, bSum / count] : fallback;
}

/**
 * Reconstruct an editable 16-bone biped humanoid `SceneDocumentV1` from a consented
 * single front-view RGBA PNG entirely offline (`OF-126`, `JOY-43`).
 */
export function buildConsentedHumanoidRigFromRgba(
  input: ConsentedHumanoidRgbaInput,
): ConsentedHumanoidRigResult {
  const detailTier = input.detailTier ?? 'standard';
  const estimatedVertices = detailTier === 'low' ? 690 : 1138;
  const preflight = assertOffline3dBudgetPreflight({
    mode: 'rigged-humanoid',
    inputWidth: input.width,
    inputHeight: input.height,
    targetVertices: estimatedVertices,
    targetJoints: BIPED_HUMANOID_BONE_SPECS.length,
    textureAtlasEdge: 128,
    ...(input.maxInputPixels === undefined ? {} : { maxInputPixelsOverride: input.maxInputPixels }),
    ...(input.availableVramMiB === undefined ? {} : { availableVramMiB: input.availableVramMiB }),
    ...(input.availableRamMiB === undefined ? {} : { availableRamMiB: input.availableRamMiB }),
    ...(input.availableScratchDiskBytes === undefined
      ? {}
      : { availableScratchDiskBytes: input.availableScratchDiskBytes }),
    imageConsentGranted: input.consent?.imageConsentGranted === true,
    ...(input.localWeightsAvailable === undefined
      ? {}
      : { localWeightsAvailable: input.localWeightsAvailable }),
  });

  const { width, height, rgba, alphaThreshold } = input;
  const totalPixels = width * height;
  if (rgba.byteLength < totalPixels * 4) {
    throw new RangeError('RGBA buffer is smaller than width * height * 4.');
  }
  let minX = width,
    minY = height,
    maxX = -1,
    maxY = -1,
    fgCount = 0;
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      if ((rgba[(y * width + x) * 4 + 3] ?? 0) >= alphaThreshold) {
        fgCount += 1;
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
    }
  }
  if (fgCount === 0) {
    throw new RangeError('No foreground pixels exceed alphaThreshold in consented character PNG.');
  }

  const fgW = maxX - minX + 1;
  const fgH = maxY - minY + 1;
  const aspect = fgW / Math.max(1, fgH);
  const widthScale = Math.max(0.75, Math.min(1.25, aspect / 0.55));

  const headRgb = sampleRegionRgb(
    rgba,
    width,
    height,
    alphaThreshold,
    0.35,
    0.65,
    0.05,
    0.28,
    [0.88, 0.72, 0.62],
  );
  const torsoRgb = sampleRegionRgb(
    rgba,
    width,
    height,
    alphaThreshold,
    0.3,
    0.7,
    0.28,
    0.58,
    [0.24, 0.48, 0.82],
  );
  const limbRgb = sampleRegionRgb(
    rgba,
    width,
    height,
    alphaThreshold,
    0.1,
    0.9,
    0.58,
    0.96,
    [0.22, 0.28, 0.38],
  );

  const sceneId = input.sceneId ?? 'humanoid-scene';
  const generated = buildHumanoidArchetypeScene('proportioned-human', {
    sceneId,
    detailTier,
    widthScale,
    overrideColors: { head: headRgb, torso: torsoRgb, limb: limbRgb },
  });

  const meshId = 'humanoid-mesh';
  const meshNodeId = 'humanoid-node';
  const srcMeshId = 'proportioned-human-mesh';
  const srcNodeId = 'proportioned-human-node';
  const srcMatId = 'proportioned-human-mat';
  const srcMesh = generated.meshes![srcMeshId]!;
  const srcNode = generated.nodes[srcNodeId]!;
  const srcRig = generated.rigs![0]!;

  const mesh: SceneMeshGeometryV1 = {
    ...srcMesh,
    id: meshId,
    name: 'Consented Biped Humanoid Mesh',
  };

  const reconstructionMetadata: Record<string, unknown> = {
    schemaVersion: 1,
    mode: 'rigged-humanoid',
    sourceAssetId: input.sourceAssetId,
    imageConsentGranted: true,
    consentScope: input.consent.consentScope,
    ...(input.consent.consentActor === undefined
      ? {}
      : { consentActor: input.consent.consentActor }),
    ...(input.consent.grantedAtIso === undefined
      ? {}
      : { grantedAtIso: input.consent.grantedAtIso }),
    estimatedUnseenSurfaces: true,
    inferredSurfacesLabeled: true,
    artistReviewRequired: true,
    surfaceConfidence: 'estimated-unseen',
    reviewStatus: 'pending-artist-review',
    inferredSurfaceRegions: ['back', 'underarms', 'innerLimbs', 'sideProfile'],
    unseenSurfaceNotice:
      'Back, side profile, and occluded limb geometry/weights are single-view local estimates from the consented front PNG; artist review is required.',
    observedFrontRegion: {
      width,
      height,
      foregroundPixels: fgCount,
      bboxPixels: { minX, minY, maxX, maxY },
    },
    noCloudModelFallback: true,
    seed: input.seed ?? 101,
    preflightProfileId: preflight.profileId,
  };

  const { [srcNodeId]: _removedNode, ...otherNodes } = generated.nodes;
  const { [srcMatId]: srcMat } = generated.materials;
  const scene = {
    version: 1 as const,
    id: sceneId,
    activeCameraNodeId: generated.activeCameraNodeId ?? 'main-camera',
    nodes: {
      ...otherNodes,
      [meshNodeId]: {
        ...srcNode,
        id: meshNodeId,
        name: 'Humanoid Character',
        meshId,
        materialId: 'humanoid-mat',
        reconstructionMetadata,
      },
    },
    materials: {
      'humanoid-mat': {
        ...(srcMat ?? {
          color: [1, 1, 1] as const,
          metallicFactor: 0.08,
          roughnessFactor: 0.62,
          emissiveFactor: [0, 0, 0] as const,
        }),
        name: 'Character PBR',
      },
    },
    meshes: { [meshId]: mesh },
    rigs: [{ ...srcRig, meshNodeId }] as readonly [BipedRigV1],
    ...(generated.animations === undefined ? {} : { animations: generated.animations }),
    reconstructionMetadata,
  };

  if (!validateSceneDocumentV1(scene)) {
    throw new RangeError('Constructed consented humanoid SceneDocumentV1 failed validation.');
  }

  return {
    scene,
    meshId,
    meshNodeId,
    boneIds: [...BIPED_HUMANOID_BONE_IDS],
    vertexCount: mesh.positions.length / 3,
    triangleCount: (mesh.indices?.length ?? 0) / 3,
    preflight,
    reconstructionMetadata,
  };
}
