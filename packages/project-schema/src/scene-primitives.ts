/**
 * Parametric 3D primitive mesh generators, immutable SceneDocumentV1 authoring
 * operations (creation, rename, cycle-safe parenting, TRS, PBR materials, lights),
 * and hierarchical world-transform matrix evaluation.
 *
 * Pure ES2022 + dependency-free (browser-safe & Node-safe).
 */

import {
  buildHumanoidArchetypeScene,
  isHumanoidArchetypeId,
  type HumanoidDetailTier,
} from './humanoid-archetypes.js';
import {
  isValidSceneId,
  MALFORMED_UNICODE,
  type SceneMaterialV1,
  type SceneMeshGeometryV1,
  type SceneVector3,
} from './scene-validators.js';
import type { SceneDocumentV1, SceneNodeV1 } from './v1.js';
import { validateSceneDocumentV1 } from './v1.js';

export interface SceneCubePrimitiveSpec {
  readonly kind: 'cube';
  readonly width: number;
  readonly height: number;
  readonly depth: number;
}

export interface SceneCylinderPrimitiveSpec {
  readonly kind: 'cylinder';
  readonly radiusTop: number;
  readonly radiusBottom: number;
  readonly height: number;
  readonly radialSegments: number;
}

export interface ScenePlanePrimitiveSpec {
  readonly kind: 'plane';
  readonly width: number;
  readonly height: number;
}

export interface SceneSpherePrimitiveSpec {
  readonly kind: 'sphere';
  readonly radius: number;
  readonly widthSegments: number;
  readonly heightSegments: number;
}

export type ScenePrimitiveSpecV1 =
  | SceneCubePrimitiveSpec
  | SceneCylinderPrimitiveSpec
  | ScenePlanePrimitiveSpec
  | SceneSpherePrimitiveSpec;

export interface ScenePrimitiveMeshV1 extends SceneMeshGeometryV1 {
  readonly primitive: ScenePrimitiveSpecV1;
}

function assertPositiveFinite(value: number, label: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    throw new RangeError(`${label} must be a finite number > 0 (got ${String(value)}).`);
  }
  return value;
}

function assertNonNegativeFinite(value: number, label: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    throw new RangeError(`${label} must be a finite number >= 0 (got ${String(value)}).`);
  }
  return value;
}

function assertSegmentCount(value: number, min: number, max: number, label: string): number {
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new RangeError(
      `${label} must be an integer between ${min} and ${max} (got ${String(value)}).`,
    );
  }
  return value;
}

/** Validate a primitive spec when stored on SceneMeshGeometryV1. */
export function validateScenePrimitiveSpecV1(value: unknown): value is ScenePrimitiveSpecV1 {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const spec = value as Record<string, unknown>;
  switch (spec.kind) {
    case 'cube':
      return (
        typeof spec.width === 'number' &&
        Number.isFinite(spec.width) &&
        spec.width > 0 &&
        typeof spec.height === 'number' &&
        Number.isFinite(spec.height) &&
        spec.height > 0 &&
        typeof spec.depth === 'number' &&
        Number.isFinite(spec.depth) &&
        spec.depth > 0
      );
    case 'cylinder':
      return (
        typeof spec.radiusTop === 'number' &&
        Number.isFinite(spec.radiusTop) &&
        spec.radiusTop >= 0 &&
        typeof spec.radiusBottom === 'number' &&
        Number.isFinite(spec.radiusBottom) &&
        spec.radiusBottom >= 0 &&
        spec.radiusTop + spec.radiusBottom > 0 &&
        typeof spec.height === 'number' &&
        Number.isFinite(spec.height) &&
        spec.height > 0 &&
        typeof spec.radialSegments === 'number' &&
        Number.isSafeInteger(spec.radialSegments) &&
        spec.radialSegments >= 3 &&
        spec.radialSegments <= 128
      );
    case 'plane':
      return (
        typeof spec.width === 'number' &&
        Number.isFinite(spec.width) &&
        spec.width > 0 &&
        typeof spec.height === 'number' &&
        Number.isFinite(spec.height) &&
        spec.height > 0
      );
    case 'sphere':
      return (
        typeof spec.radius === 'number' &&
        Number.isFinite(spec.radius) &&
        spec.radius > 0 &&
        typeof spec.widthSegments === 'number' &&
        Number.isSafeInteger(spec.widthSegments) &&
        spec.widthSegments >= 3 &&
        spec.widthSegments <= 128 &&
        typeof spec.heightSegments === 'number' &&
        Number.isSafeInteger(spec.heightSegments) &&
        spec.heightSegments >= 2 &&
        spec.heightSegments <= 64
      );
    default:
      return false;
  }
}

/** Build an indexed cube mesh centered at origin with outward normals and UVs. */
export function createCubePrimitiveGeometry(
  id: string,
  options: {
    readonly width: number;
    readonly height: number;
    readonly depth: number;
    readonly name?: string;
  },
): ScenePrimitiveMeshV1 {
  if (!isValidSceneId(id)) throw new RangeError(`Invalid mesh id "${id}".`);
  const width = assertPositiveFinite(options.width, 'width');
  const height = assertPositiveFinite(options.height, 'height');
  const depth = assertPositiveFinite(options.depth, 'depth');

  const hx = width / 2;
  const hy = height / 2;
  const hz = depth / 2;

  // 6 faces, 4 vertices each (CCW outward winding)
  const faces: readonly {
    readonly n: SceneVector3;
    readonly corners: readonly [SceneVector3, SceneVector3, SceneVector3, SceneVector3];
  }[] = [
    // +Z front
    {
      n: [0, 0, 1],
      corners: [
        [-hx, -hy, hz],
        [hx, -hy, hz],
        [hx, hy, hz],
        [-hx, hy, hz],
      ],
    },
    // -Z back
    {
      n: [0, 0, -1],
      corners: [
        [hx, -hy, -hz],
        [-hx, -hy, -hz],
        [-hx, hy, -hz],
        [hx, hy, -hz],
      ],
    },
    // +X right
    {
      n: [1, 0, 0],
      corners: [
        [hx, -hy, hz],
        [hx, -hy, -hz],
        [hx, hy, -hz],
        [hx, hy, hz],
      ],
    },
    // -X left
    {
      n: [-1, 0, 0],
      corners: [
        [-hx, -hy, -hz],
        [-hx, -hy, hz],
        [-hx, hy, hz],
        [-hx, hy, -hz],
      ],
    },
    // +Y top
    {
      n: [0, 1, 0],
      corners: [
        [-hx, hy, hz],
        [hx, hy, hz],
        [hx, hy, -hz],
        [-hx, hy, -hz],
      ],
    },
    // -Y bottom
    {
      n: [0, -1, 0],
      corners: [
        [-hx, -hy, -hz],
        [hx, -hy, -hz],
        [hx, -hy, hz],
        [-hx, -hy, hz],
      ],
    },
  ];

  const positions: number[] = [];
  const normals: number[] = [];
  const uvs: number[] = [];
  const indices: number[] = [];
  const faceUvs: readonly [number, number][] = [
    [0, 0],
    [1, 0],
    [1, 1],
    [0, 1],
  ];

  faces.forEach((face, faceIndex) => {
    const base = faceIndex * 4;
    for (let i = 0; i < 4; i += 1) {
      const p = face.corners[i]!;
      const uv = faceUvs[i]!;
      positions.push(p[0], p[1], p[2]);
      normals.push(face.n[0], face.n[1], face.n[2]);
      uvs.push(uv[0], uv[1]);
    }
    indices.push(base, base + 1, base + 2, base, base + 2, base + 3);
  });

  return {
    id,
    name: options.name ?? 'Cube',
    positions,
    normals,
    uvs,
    indices,
    primitiveMode: 'triangles',
    primitive: { kind: 'cube', width, height, depth },
  };
}

/** Build an indexed cylinder/cone frustum mesh centered on Y axis with outward normals and UVs. */
export function createCylinderPrimitiveGeometry(
  id: string,
  options: {
    readonly radiusTop: number;
    readonly radiusBottom: number;
    readonly height: number;
    readonly radialSegments?: number;
    readonly name?: string;
  },
): ScenePrimitiveMeshV1 {
  if (!isValidSceneId(id)) throw new RangeError(`Invalid mesh id "${id}".`);
  const radiusTop = assertNonNegativeFinite(options.radiusTop, 'radiusTop');
  const radiusBottom = assertNonNegativeFinite(options.radiusBottom, 'radiusBottom');
  if (radiusTop + radiusBottom <= 0) {
    throw new RangeError('At least one of radiusTop or radiusBottom must be > 0.');
  }
  const height = assertPositiveFinite(options.height, 'height');
  const radialSegments = assertSegmentCount(options.radialSegments ?? 24, 3, 128, 'radialSegments');

  const positions: number[] = [];
  const normals: number[] = [];
  const uvs: number[] = [];
  const indices: number[] = [];

  const halfHeight = height / 2;
  const slope = (radiusBottom - radiusTop) / height;

  // Side wall: (radialSegments + 1) columns x 2 rows (top, bottom)
  const sideStart = 0;
  for (let row = 0; row <= 1; row += 1) {
    const v = 1 - row;
    const y = row === 0 ? halfHeight : -halfHeight;
    const radius = row === 0 ? radiusTop : radiusBottom;
    for (let seg = 0; seg <= radialSegments; seg += 1) {
      const u = seg / radialSegments;
      const theta = u * Math.PI * 2;
      const sinTheta = Math.sin(theta);
      const cosTheta = Math.cos(theta);
      positions.push(radius * sinTheta, y, radius * cosTheta);
      const nx = sinTheta;
      const ny = slope;
      const nz = cosTheta;
      const len = Math.hypot(nx, ny, nz) || 1;
      normals.push(nx / len, ny / len, nz / len);
      uvs.push(u, v);
    }
  }
  const stride = radialSegments + 1;
  for (let seg = 0; seg < radialSegments; seg += 1) {
    const a = sideStart + seg;
    const b = sideStart + stride + seg;
    const c = sideStart + stride + seg + 1;
    const d = sideStart + seg + 1;
    indices.push(a, b, d, b, c, d);
  }

  const addCap = (top: boolean, radius: number): void => {
    if (radius <= 0) return;
    const y = top ? halfHeight : -halfHeight;
    const ny = top ? 1 : -1;
    const centerIdx = positions.length / 3;
    positions.push(0, y, 0);
    normals.push(0, ny, 0);
    uvs.push(0.5, 0.5);

    const ringStart = positions.length / 3;
    for (let seg = 0; seg <= radialSegments; seg += 1) {
      const theta = (seg / radialSegments) * Math.PI * 2;
      const sinTheta = Math.sin(theta);
      const cosTheta = Math.cos(theta);
      positions.push(radius * sinTheta, y, radius * cosTheta);
      normals.push(0, ny, 0);
      uvs.push(sinTheta * 0.5 + 0.5, cosTheta * 0.5 + 0.5);
    }
    for (let seg = 0; seg < radialSegments; seg += 1) {
      const curr = ringStart + seg;
      const next = ringStart + seg + 1;
      if (top) {
        indices.push(centerIdx, curr, next);
      } else {
        indices.push(centerIdx, next, curr);
      }
    }
  };

  addCap(true, radiusTop);
  addCap(false, radiusBottom);

  return {
    id,
    name: options.name ?? 'Cylinder',
    positions,
    normals,
    uvs,
    indices,
    primitiveMode: 'triangles',
    primitive: { kind: 'cylinder', radiusTop, radiusBottom, height, radialSegments },
  };
}

/** Build an indexed XY plane mesh centered at origin facing +Z. */
export function createPlanePrimitiveGeometry(
  id: string,
  options: { readonly width: number; readonly height: number; readonly name?: string },
): ScenePrimitiveMeshV1 {
  if (!isValidSceneId(id)) throw new RangeError(`Invalid mesh id "${id}".`);
  const width = assertPositiveFinite(options.width, 'width');
  const height = assertPositiveFinite(options.height, 'height');
  const hx = width / 2;
  const hy = height / 2;
  return {
    id,
    name: options.name ?? 'Plane',
    positions: [-hx, -hy, 0, hx, -hy, 0, hx, hy, 0, -hx, hy, 0],
    normals: [0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1],
    uvs: [0, 0, 1, 0, 1, 1, 0, 1],
    indices: [0, 1, 2, 0, 2, 3],
    primitiveMode: 'triangles',
    primitive: { kind: 'plane', width, height },
  };
}

/** Build an indexed UV sphere mesh centered at origin. */
export function createSpherePrimitiveGeometry(
  id: string,
  options: {
    readonly radius: number;
    readonly widthSegments?: number;
    readonly heightSegments?: number;
    readonly name?: string;
  },
): ScenePrimitiveMeshV1 {
  if (!isValidSceneId(id)) throw new RangeError(`Invalid mesh id "${id}".`);
  const radius = assertPositiveFinite(options.radius, 'radius');
  const widthSegments = assertSegmentCount(options.widthSegments ?? 16, 3, 128, 'widthSegments');
  const heightSegments = assertSegmentCount(options.heightSegments ?? 12, 2, 64, 'heightSegments');

  const positions: number[] = [];
  const normals: number[] = [];
  const uvs: number[] = [];
  const indices: number[] = [];

  for (let iy = 0; iy <= heightSegments; iy += 1) {
    const v = iy / heightSegments;
    const phi = v * Math.PI;
    const sinPhi = Math.sin(phi);
    const cosPhi = Math.cos(phi);
    for (let ix = 0; ix <= widthSegments; ix += 1) {
      const u = ix / widthSegments;
      const theta = u * Math.PI * 2;
      const nx = -Math.cos(theta) * sinPhi;
      const ny = cosPhi;
      const nz = Math.sin(theta) * sinPhi;
      positions.push(radius * nx, radius * ny, radius * nz);
      normals.push(nx, ny, nz);
      uvs.push(u, 1 - v);
    }
  }

  const rowStride = widthSegments + 1;
  for (let iy = 0; iy < heightSegments; iy += 1) {
    for (let ix = 0; ix < widthSegments; ix += 1) {
      const a = iy * rowStride + ix + 1;
      const b = iy * rowStride + ix;
      const c = (iy + 1) * rowStride + ix;
      const d = (iy + 1) * rowStride + ix + 1;
      if (iy !== 0) indices.push(a, b, d);
      if (iy !== heightSegments - 1) indices.push(b, c, d);
    }
  }

  return {
    id,
    name: options.name ?? 'Sphere',
    positions,
    normals,
    uvs,
    indices,
    primitiveMode: 'triangles',
    primitive: { kind: 'sphere', radius, widthSegments, heightSegments },
  };
}

function eulerXyzToQuat(euler: SceneVector3): readonly [number, number, number, number] {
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

function trsToColumnMajorMat4(t: SceneVector3, rEuler: SceneVector3, s: SceneVector3): number[] {
  const [qx, qy, qz, qw] = eulerXyzToQuat(rEuler);
  const x2 = qx + qx;
  const y2 = qy + qy;
  const z2 = qz + qz;
  const xx = qx * x2;
  const xy = qx * y2;
  const xz = qx * z2;
  const yy = qy * y2;
  const yz = qy * z2;
  const zz = qz * z2;
  const wx = qw * x2;
  const wy = qw * y2;
  const wz = qw * z2;
  const [sx, sy, sz] = s;
  return [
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
  ];
}

function mulColumnMajorMat4(a: readonly number[], b: readonly number[]): number[] {
  const out = new Array<number>(16).fill(0);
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

export interface EvaluatedNodeTransformV1 {
  readonly localMatrix: readonly number[];
  readonly worldMatrix: readonly number[];
  readonly worldPosition: SceneVector3;
}

/** Compute exact column-major local & hierarchical world transforms (`parentMatrix * localMatrix`). */
export function computeSceneWorldMatrices(
  scene: SceneDocumentV1,
): Readonly<Record<string, EvaluatedNodeTransformV1>> {
  if (!validateSceneDocumentV1(scene)) {
    throw new RangeError(`Cannot compute world matrices for invalid scene "${String(scene?.id)}".`);
  }
  const result: Record<string, EvaluatedNodeTransformV1> = {};
  const resolve = (nodeId: string): EvaluatedNodeTransformV1 => {
    const cached = result[nodeId];
    if (cached !== undefined) return cached;
    const chain: SceneNodeV1[] = [];
    let current: SceneNodeV1 | undefined = scene.nodes[nodeId];
    while (current !== undefined && result[current.id] === undefined) {
      chain.push(current);
      current = current.parentId === null ? undefined : scene.nodes[current.parentId];
    }
    for (let i = chain.length - 1; i >= 0; i -= 1) {
      const node = chain[i]!;
      const localMatrix = trsToColumnMajorMat4(node.translation, node.rotation, node.scale);
      const worldMatrix =
        node.parentId === null
          ? localMatrix
          : mulColumnMajorMat4(result[node.parentId]!.worldMatrix, localMatrix);
      result[node.id] = {
        localMatrix,
        worldMatrix,
        worldPosition: [worldMatrix[12]!, worldMatrix[13]!, worldMatrix[14]!],
      };
    }
    return result[nodeId]!;
  };
  for (const nodeId of Object.keys(scene.nodes)) {
    resolve(nodeId);
  }
  return result;
}

function lookAtEulerFromOrigin(position: SceneVector3, target: SceneVector3): SceneVector3 {
  const zx = position[0] - target[0];
  const zy = position[1] - target[1];
  const zz = position[2] - target[2];
  const zLen = Math.hypot(zx, zy, zz) || 1;
  const nzX = zx / zLen;
  const nzY = zy / zLen;
  const nzZ = zz / zLen;
  // up = [0, 1, 0], x = normalize(up x z)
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
  // y = z x x
  const yx = nzY * xz - nzZ * xy;
  const yy = nzZ * xx - nzX * xz;
  const yz = nzX * xy - nzY * xx;
  // Column-major rotation matrix R = [x, y, z]; extract Euler XYZ
  const m13 = nzX;
  const ey = Math.asin(Math.max(-1, Math.min(1, m13)));
  if (Math.abs(m13) < 0.9999999) {
    return [Math.atan2(-nzY, nzZ), ey, Math.atan2(-yx, xx)];
  }
  return [Math.atan2(yz, yy), ey, 0];
}

/** Create a clean, valid SceneDocumentV1 ready for viewport primitive authoring. */
export function createDefaultEditableSceneDocument(sceneId = 'scene-1'): SceneDocumentV1 {
  if (!isValidSceneId(sceneId)) {
    throw new RangeError(`Invalid scene id "${sceneId}".`);
  }
  const cameraPos: SceneVector3 = [3, 2, 5];
  const cameraTarget: SceneVector3 = [0, 0.5, 0];
  return {
    version: 1,
    id: sceneId,
    activeCameraNodeId: 'main-camera',
    nodes: {
      'main-camera': {
        id: 'main-camera',
        parentId: null,
        name: 'Main Camera',
        translation: cameraPos,
        rotation: lookAtEulerFromOrigin(cameraPos, cameraTarget),
        scale: [1, 1, 1],
        camera: {
          projection: 'perspective',
          verticalFovDeg: 50,
          near: 0.1,
          far: 1000,
          target: cameraTarget,
        },
      },
      'ambient-light': {
        id: 'ambient-light',
        parentId: null,
        name: 'Ambient Light',
        translation: [0, 0, 0],
        rotation: [0, 0, 0],
        scale: [1, 1, 1],
        light: { kind: 'ambient', color: [1, 1, 1], intensity: 0.6 },
      },
      'directional-light': {
        id: 'directional-light',
        parentId: null,
        name: 'Directional Light',
        translation: [5, 8, 5],
        rotation: [0, 0, 0],
        scale: [1, 1, 1],
        light: { kind: 'directional', color: [1, 1, 1], intensity: 1.2 },
      },
    },
    materials: {
      'default-pbr': {
        name: 'Default PBR',
        color: [0.8, 0.82, 0.86],
        metallicFactor: 0.1,
        roughnessFactor: 0.6,
        emissiveFactor: [0, 0, 0],
      },
    },
    meshes: {},
  };
}

function nextUniqueKey(existing: Readonly<Record<string, unknown>>, prefix: string): string {
  let index = 1;
  while (Object.hasOwn(existing, `${prefix}-${index}`)) {
    index += 1;
  }
  return `${prefix}-${index}`;
}

export function addPrimitiveNodeToScene(
  scene: SceneDocumentV1,
  options: {
    readonly spec: ScenePrimitiveSpecV1;
    readonly nodeId?: string;
    readonly meshId?: string;
    readonly materialId?: string;
    readonly name?: string;
    readonly parentId?: string | null;
    readonly translation?: SceneVector3;
    readonly rotation?: SceneVector3;
    readonly scale?: SceneVector3;
    readonly color?: SceneVector3;
    readonly metallicFactor?: number;
    readonly roughnessFactor?: number;
  },
): {
  readonly scene: SceneDocumentV1;
  readonly nodeId: string;
  readonly meshId: string;
  readonly materialId: string;
} {
  if (!validateSceneDocumentV1(scene)) {
    throw new RangeError('Cannot add primitive to invalid SceneDocumentV1.');
  }
  const parentId = options.parentId ?? null;
  if (parentId !== null && !Object.hasOwn(scene.nodes, parentId)) {
    throw new RangeError(`Parent node "${parentId}" does not exist.`);
  }
  const existingMeshes = scene.meshes ?? {};
  const nodeId = options.nodeId ?? nextUniqueKey(scene.nodes, options.spec.kind);
  const meshId = options.meshId ?? nextUniqueKey(existingMeshes, `${options.spec.kind}-mesh`);
  if (!isValidSceneId(nodeId) || Object.hasOwn(scene.nodes, nodeId)) {
    throw new RangeError(`Node id "${nodeId}" is invalid or already exists.`);
  }
  if (!isValidSceneId(meshId) || Object.hasOwn(existingMeshes, meshId)) {
    throw new RangeError(`Mesh id "${meshId}" is invalid or already exists.`);
  }

  let materialId = options.materialId;
  let nextMaterials = scene.materials;
  if (materialId === undefined || !Object.hasOwn(scene.materials, materialId)) {
    materialId = materialId ?? nextUniqueKey(scene.materials, `${options.spec.kind}-mat`);
    if (!isValidSceneId(materialId)) {
      throw new RangeError(`Material id "${materialId}" is invalid.`);
    }
    nextMaterials = {
      ...scene.materials,
      [materialId]: {
        name: `${options.name ?? options.spec.kind} Material`,
        color: options.color ?? [0.78, 0.82, 0.88],
        metallicFactor: options.metallicFactor ?? 0.1,
        roughnessFactor: options.roughnessFactor ?? 0.5,
        emissiveFactor: [0, 0, 0],
      },
    };
  }

  const defaultLabel =
    options.spec.kind === 'cube'
      ? 'Cube'
      : options.spec.kind === 'cylinder'
        ? 'Cylinder'
        : options.spec.kind === 'plane'
          ? 'Plane'
          : 'Sphere';
  const nodeName = options.name ?? `${defaultLabel} ${Object.keys(scene.nodes).length + 1}`;
  if (nodeName.trim().length === 0 || MALFORMED_UNICODE.test(nodeName)) {
    throw new RangeError('Node name must be non-empty valid Unicode.');
  }

  let mesh: ScenePrimitiveMeshV1;
  switch (options.spec.kind) {
    case 'cube':
      mesh = createCubePrimitiveGeometry(meshId, { ...options.spec, name: nodeName });
      break;
    case 'cylinder':
      mesh = createCylinderPrimitiveGeometry(meshId, { ...options.spec, name: nodeName });
      break;
    case 'plane':
      mesh = createPlanePrimitiveGeometry(meshId, { ...options.spec, name: nodeName });
      break;
    case 'sphere':
      mesh = createSpherePrimitiveGeometry(meshId, { ...options.spec, name: nodeName });
      break;
  }

  const nextNode: SceneNodeV1 = {
    id: nodeId,
    parentId,
    name: nodeName,
    translation: options.translation ? [...options.translation] : [0, 0, 0],
    rotation: options.rotation ? [...options.rotation] : [0, 0, 0],
    scale: options.scale ? [...options.scale] : [1, 1, 1],
    meshId,
    materialId,
  };

  const nextScene: SceneDocumentV1 = {
    ...scene,
    nodes: { ...scene.nodes, [nodeId]: nextNode },
    materials: nextMaterials,
    meshes: { ...existingMeshes, [meshId]: mesh },
  };
  if (!validateSceneDocumentV1(nextScene)) {
    throw new RangeError('Adding primitive produced an invalid SceneDocumentV1.');
  }
  return { scene: nextScene, nodeId, meshId, materialId };
}

export function renameSceneNode(
  scene: SceneDocumentV1,
  nodeId: string,
  name: string,
): SceneDocumentV1 {
  const node = scene.nodes[nodeId];
  if (node === undefined) throw new RangeError(`Unknown scene node "${nodeId}".`);
  const trimmed = name.trim();
  if (trimmed.length === 0 || MALFORMED_UNICODE.test(name)) {
    throw new RangeError('Node name cannot be empty or malformed Unicode.');
  }
  const nextScene: SceneDocumentV1 = {
    ...scene,
    nodes: {
      ...scene.nodes,
      [nodeId]: { ...node, name },
    },
  };
  if (!validateSceneDocumentV1(nextScene)) {
    throw new RangeError('Renaming node produced an invalid SceneDocumentV1.');
  }
  return nextScene;
}

/** Reparent a node in the hierarchy, rejecting missing parents, self-parenting, and cycles. */
export function reparentSceneNode(
  scene: SceneDocumentV1,
  nodeId: string,
  parentId: string | null,
): SceneDocumentV1 {
  const node = scene.nodes[nodeId];
  if (node === undefined) throw new RangeError(`Unknown scene node "${nodeId}".`);
  if (parentId !== null) {
    if (parentId === nodeId) {
      throw new RangeError(`Cannot parent node "${nodeId}" to itself.`);
    }
    if (!Object.hasOwn(scene.nodes, parentId)) {
      throw new RangeError(`Parent node "${parentId}" does not exist.`);
    }
    let cursor: string | null = parentId;
    const visited = new Set<string>();
    while (cursor !== null) {
      if (cursor === nodeId) {
        throw new RangeError(
          `Cannot parent "${nodeId}" under descendant "${parentId}" (cycle rejected).`,
        );
      }
      if (visited.has(cursor)) {
        throw new RangeError('Existing scene hierarchy contains a cycle.');
      }
      visited.add(cursor);
      cursor = scene.nodes[cursor]?.parentId ?? null;
    }
  }
  const nextScene: SceneDocumentV1 = {
    ...scene,
    nodes: {
      ...scene.nodes,
      [nodeId]: { ...node, parentId },
    },
  };
  if (!validateSceneDocumentV1(nextScene)) {
    throw new RangeError('Reparenting produced an invalid SceneDocumentV1.');
  }
  return nextScene;
}

export function updateSceneNodeTransform(
  scene: SceneDocumentV1,
  nodeId: string,
  patch: {
    readonly translation?: SceneVector3;
    readonly rotation?: SceneVector3;
    readonly scale?: SceneVector3;
  },
): SceneDocumentV1 {
  const node = scene.nodes[nodeId];
  if (node === undefined) throw new RangeError(`Unknown scene node "${nodeId}".`);
  const nextScene: SceneDocumentV1 = {
    ...scene,
    nodes: {
      ...scene.nodes,
      [nodeId]: {
        ...node,
        ...(patch.translation === undefined ? {} : { translation: [...patch.translation] }),
        ...(patch.rotation === undefined ? {} : { rotation: [...patch.rotation] }),
        ...(patch.scale === undefined ? {} : { scale: [...patch.scale] }),
      },
    },
  };
  if (!validateSceneDocumentV1(nextScene)) {
    throw new RangeError('Updating node transform produced an invalid SceneDocumentV1.');
  }
  return nextScene;
}

export function updateSceneMaterial(
  scene: SceneDocumentV1,
  materialId: string,
  patch: Partial<
    Pick<
      SceneMaterialV1,
      | 'name'
      | 'color'
      | 'alpha'
      | 'alphaMode'
      | 'metallicFactor'
      | 'roughnessFactor'
      | 'emissiveFactor'
      | 'doubleSided'
    >
  >,
): SceneDocumentV1 {
  const mat = scene.materials[materialId];
  if (mat === undefined) throw new RangeError(`Unknown scene material "${materialId}".`);
  const nextScene: SceneDocumentV1 = {
    ...scene,
    materials: {
      ...scene.materials,
      [materialId]: {
        ...mat,
        ...patch,
        ...(patch.color === undefined ? {} : { color: [...patch.color] }),
        ...(patch.emissiveFactor === undefined
          ? {}
          : { emissiveFactor: [...patch.emissiveFactor] }),
      },
    },
  };
  if (!validateSceneDocumentV1(nextScene)) {
    throw new RangeError('Updating material produced an invalid SceneDocumentV1.');
  }
  return nextScene;
}

export function updateSceneLight(
  scene: SceneDocumentV1,
  lightNodeId: string,
  patch: {
    readonly color?: SceneVector3;
    readonly intensity?: number;
    readonly translation?: SceneVector3;
  },
): SceneDocumentV1 {
  const node = scene.nodes[lightNodeId];
  if (node === undefined || node.light === undefined) {
    throw new RangeError(`Unknown light node "${lightNodeId}".`);
  }
  const nextScene: SceneDocumentV1 = {
    ...scene,
    nodes: {
      ...scene.nodes,
      [lightNodeId]: {
        ...node,
        ...(patch.translation === undefined ? {} : { translation: [...patch.translation] }),
        light: {
          ...node.light,
          ...(patch.color === undefined ? {} : { color: [...patch.color] }),
          ...(patch.intensity === undefined ? {} : { intensity: patch.intensity }),
        },
      },
    },
  };
  if (!validateSceneDocumentV1(nextScene)) {
    throw new RangeError('Updating light produced an invalid SceneDocumentV1.');
  }
  return nextScene;
}

export function addPointLightToScene(
  scene: SceneDocumentV1,
  options: {
    readonly nodeId?: string;
    readonly name?: string;
    readonly translation?: SceneVector3;
    readonly color?: SceneVector3;
    readonly intensity?: number;
  } = {},
): { readonly scene: SceneDocumentV1; readonly nodeId: string } {
  if (!validateSceneDocumentV1(scene)) {
    throw new RangeError('Cannot add light to invalid SceneDocumentV1.');
  }
  const nodeId = options.nodeId ?? nextUniqueKey(scene.nodes, 'point-light');
  if (!isValidSceneId(nodeId) || Object.hasOwn(scene.nodes, nodeId)) {
    throw new RangeError(`Light node id "${nodeId}" is invalid or already exists.`);
  }
  const nextScene: SceneDocumentV1 = {
    ...scene,
    nodes: {
      ...scene.nodes,
      [nodeId]: {
        id: nodeId,
        parentId: null,
        name: options.name ?? `Point Light ${Object.keys(scene.nodes).length + 1}`,
        translation: options.translation ? [...options.translation] : [2, 3, 2],
        rotation: [0, 0, 0],
        scale: [1, 1, 1],
        light: {
          kind: 'point',
          color: options.color ? [...options.color] : [1, 0.95, 0.85],
          intensity: options.intensity ?? 1.5,
        },
      },
    },
  };
  if (!validateSceneDocumentV1(nextScene)) {
    throw new RangeError('Adding point light produced an invalid SceneDocumentV1.');
  }
  return { scene: nextScene, nodeId };
}

export const BUILTIN_MIT_SCENE_PRESET_IDS = [
  'default-cube',
  'studio-pedestal',
  'product-stage',
  'wayfinder-beacon',
  'miniature-stage-set',
  'proportioned-human',
  'stylized-character',
] as const;

export type BuiltinMitScenePresetId = (typeof BUILTIN_MIT_SCENE_PRESET_IDS)[number];

export function isBuiltinMitScenePresetId(value: string): value is BuiltinMitScenePresetId {
  return (BUILTIN_MIT_SCENE_PRESET_IDS as readonly string[]).includes(value);
}

/**
 * Deterministic built-in MIT 3D prop, character, and miniature-set geometry builders.
 * Every preset validates under SceneDocumentV1 and exports cleanly to GLB v2
 * without third-party assets or network dependencies.
 */
export function buildBuiltinMitPresetGeometryScene(
  presetId: BuiltinMitScenePresetId,
  options: { readonly sceneId?: string; readonly detailTier?: HumanoidDetailTier } = {},
): SceneDocumentV1 {
  const sceneId = options.sceneId ?? `preset-${presetId}`;
  if (!isValidSceneId(sceneId)) {
    throw new RangeError(`Invalid scene id "${sceneId}".`);
  }
  if (isHumanoidArchetypeId(presetId)) {
    return buildHumanoidArchetypeScene(presetId, {
      sceneId,
      ...(options.detailTier === undefined ? {} : { detailTier: options.detailTier }),
    });
  }

  let base: SceneDocumentV1 = {
    version: 1,
    id: sceneId,
    nodes: {},
    materials: {},
    meshes: {},
  };
  let heroNodeId = 'hero';

  if (presetId === 'default-cube') {
    const added = addPrimitiveNodeToScene(base, {
      spec: { kind: 'cube', width: 1.2, height: 1.2, depth: 1.2 },
      nodeId: 'cube',
      meshId: 'cube-mesh',
      materialId: 'cube-mat',
      name: 'Hero Cube',
      translation: [0, 0.6, 0],
      color: [0.84, 0.87, 0.92],
      metallicFactor: 0.15,
      roughnessFactor: 0.45,
    });
    base = added.scene;
    heroNodeId = added.nodeId;
  } else if (presetId === 'studio-pedestal') {
    const pedestal = addPrimitiveNodeToScene(base, {
      spec: {
        kind: 'cylinder',
        radiusTop: 1.15,
        radiusBottom: 1.25,
        height: 0.5,
        radialSegments: 32,
      },
      nodeId: 'pedestal',
      meshId: 'pedestal-mesh',
      materialId: 'pedestal-mat',
      name: 'Studio Pedestal',
      translation: [0, 0.25, 0],
      color: [0.16, 0.17, 0.2],
      metallicFactor: 0.2,
      roughnessFactor: 0.65,
    });
    const subject = addPrimitiveNodeToScene(pedestal.scene, {
      spec: { kind: 'sphere', radius: 0.55, widthSegments: 24, heightSegments: 16 },
      nodeId: 'hero',
      meshId: 'hero-mesh',
      materialId: 'hero-mat',
      name: 'Hero Sphere',
      translation: [0, 1.08, 0],
      color: [0.88, 0.72, 0.45],
      metallicFactor: 0.75,
      roughnessFactor: 0.25,
    });
    base = subject.scene;
    heroNodeId = subject.nodeId;
  } else if (presetId === 'product-stage') {
    const stageFloor = addPrimitiveNodeToScene(base, {
      spec: { kind: 'plane', width: 6, height: 6 },
      nodeId: 'stage-floor',
      meshId: 'stage-floor-mesh',
      materialId: 'stage-floor-mat',
      name: 'Product Stage Floor',
      translation: [0, 0, 0],
      rotation: [-Math.PI / 2, 0, 0],
      color: [0.12, 0.13, 0.15],
      metallicFactor: 0.05,
      roughnessFactor: 0.85,
    });
    const plinth = addPrimitiveNodeToScene(stageFloor.scene, {
      spec: {
        kind: 'cylinder',
        radiusTop: 0.85,
        radiusBottom: 0.9,
        height: 0.18,
        radialSegments: 32,
      },
      nodeId: 'plinth',
      meshId: 'plinth-mesh',
      materialId: 'plinth-mat',
      name: 'Display Plinth',
      translation: [0, 0.09, 0],
      color: [0.22, 0.23, 0.26],
      metallicFactor: 0.35,
      roughnessFactor: 0.4,
    });
    const hero = addPrimitiveNodeToScene(plinth.scene, {
      spec: { kind: 'cube', width: 0.9, height: 1.25, depth: 0.9 },
      nodeId: 'hero',
      meshId: 'hero-mesh',
      materialId: 'hero-mat',
      name: 'Product Hero',
      translation: [0, 0.805, 0],
      rotation: [0, 0.45, 0],
      color: [0.92, 0.48, 0.26],
      metallicFactor: 0.3,
      roughnessFactor: 0.35,
    });
    base = hero.scene;
    heroNodeId = hero.nodeId;
  } else if (presetId === 'wayfinder-beacon') {
    const basePlinth = addPrimitiveNodeToScene(base, {
      spec: {
        kind: 'cylinder',
        radiusTop: 0.72,
        radiusBottom: 0.88,
        height: 0.24,
        radialSegments: 24,
      },
      nodeId: 'beacon-base',
      meshId: 'beacon-base-mesh',
      materialId: 'beacon-slate-mat',
      name: 'Wayfinder Base',
      translation: [0, 0.12, 0],
      color: [0.16, 0.18, 0.22],
      metallicFactor: 0.45,
      roughnessFactor: 0.55,
    });
    const mast = addPrimitiveNodeToScene(basePlinth.scene, {
      spec: {
        kind: 'cylinder',
        radiusTop: 0.16,
        radiusBottom: 0.22,
        height: 1.15,
        radialSegments: 20,
      },
      nodeId: 'beacon-mast',
      meshId: 'beacon-mast-mesh',
      materialId: 'beacon-alloy-mat',
      name: 'Column Mast',
      parentId: 'beacon-base',
      translation: [0, 0.695, 0],
      color: [0.68, 0.72, 0.78],
      metallicFactor: 0.82,
      roughnessFactor: 0.28,
    });
    const housing = addPrimitiveNodeToScene(mast.scene, {
      spec: { kind: 'cube', width: 0.54, height: 0.36, depth: 0.54 },
      nodeId: 'beacon-housing',
      meshId: 'beacon-housing-mesh',
      materialId: 'beacon-collar-mat',
      name: 'Optic Housing',
      parentId: 'beacon-mast',
      translation: [0, 0.72, 0],
      color: [0.22, 0.25, 0.31],
      metallicFactor: 0.55,
      roughnessFactor: 0.38,
    });
    const core = addPrimitiveNodeToScene(housing.scene, {
      spec: { kind: 'sphere', radius: 0.24, widthSegments: 20, heightSegments: 14 },
      nodeId: 'beacon-core',
      meshId: 'beacon-core-mesh',
      materialId: 'beacon-core-mat',
      name: 'Signal Core',
      parentId: 'beacon-housing',
      translation: [0, 0.22, 0],
      color: [0.2, 0.8, 0.88],
      metallicFactor: 0.2,
      roughnessFactor: 0.22,
    });
    const fin = addPrimitiveNodeToScene(core.scene, {
      spec: {
        kind: 'cylinder',
        radiusTop: 0.08,
        radiusBottom: 0.28,
        height: 0.22,
        radialSegments: 16,
      },
      nodeId: 'beacon-cap',
      meshId: 'beacon-cap-mesh',
      materialId: 'beacon-collar-mat',
      name: 'Beacon Crown',
      parentId: 'beacon-housing',
      translation: [0, 0.44, 0],
    });
    base = fin.scene;
    heroNodeId = 'beacon-base';
  } else {
    const deck = addPrimitiveNodeToScene(base, {
      spec: { kind: 'cube', width: 4.4, height: 0.16, depth: 3.2 },
      nodeId: 'stage-deck',
      meshId: 'stage-deck-mesh',
      materialId: 'stage-deck-mat',
      name: 'Miniature Stage Deck',
      translation: [0, 0.08, 0],
      color: [0.13, 0.14, 0.17],
      metallicFactor: 0.1,
      roughnessFactor: 0.82,
    });
    const backdrop = addPrimitiveNodeToScene(deck.scene, {
      spec: { kind: 'cube', width: 3.8, height: 1.9, depth: 0.18 },
      nodeId: 'stage-backdrop',
      meshId: 'stage-backdrop-mesh',
      materialId: 'stage-backdrop-mat',
      name: 'Backdrop Wall',
      parentId: 'stage-deck',
      translation: [0, 1.03, -1.25],
      color: [0.24, 0.31, 0.43],
      metallicFactor: 0.12,
      roughnessFactor: 0.72,
    });
    const leftPillar = addPrimitiveNodeToScene(backdrop.scene, {
      spec: {
        kind: 'cylinder',
        radiusTop: 0.18,
        radiusBottom: 0.2,
        height: 1.55,
        radialSegments: 18,
      },
      nodeId: 'stage-pillar-left',
      meshId: 'stage-pillar-left-mesh',
      materialId: 'stage-pillar-mat',
      name: 'Left Proscenium Pillar',
      parentId: 'stage-deck',
      translation: [-1.45, 0.855, -0.55],
      color: [0.64, 0.67, 0.74],
      metallicFactor: 0.45,
      roughnessFactor: 0.42,
    });
    const rightPillar = addPrimitiveNodeToScene(leftPillar.scene, {
      spec: {
        kind: 'cylinder',
        radiusTop: 0.18,
        radiusBottom: 0.2,
        height: 1.55,
        radialSegments: 18,
      },
      nodeId: 'stage-pillar-right',
      meshId: 'stage-pillar-right-mesh',
      materialId: 'stage-pillar-mat',
      name: 'Right Proscenium Pillar',
      parentId: 'stage-deck',
      translation: [1.45, 0.855, -0.55],
    });
    const disc = addPrimitiveNodeToScene(rightPillar.scene, {
      spec: {
        kind: 'cylinder',
        radiusTop: 0.82,
        radiusBottom: 0.88,
        height: 0.16,
        radialSegments: 28,
      },
      nodeId: 'stage-turntable',
      meshId: 'stage-turntable-mesh',
      materialId: 'stage-brass-mat',
      name: 'Center Turntable',
      parentId: 'stage-deck',
      translation: [0, 0.16, 0.15],
      color: [0.78, 0.58, 0.28],
      metallicFactor: 0.8,
      roughnessFactor: 0.3,
    });
    const prop = addPrimitiveNodeToScene(disc.scene, {
      spec: { kind: 'sphere', radius: 0.44, widthSegments: 24, heightSegments: 16 },
      nodeId: 'stage-hero-prop',
      meshId: 'stage-hero-prop-mesh',
      materialId: 'stage-terracotta-mat',
      name: 'Centerpiece Prop',
      parentId: 'stage-turntable',
      translation: [0, 0.52, 0],
      color: [0.89, 0.43, 0.25],
      metallicFactor: 0.28,
      roughnessFactor: 0.34,
    });
    base = prop.scene;
    heroNodeId = 'stage-turntable';
  }

  return {
    ...base,
    animations: [
      {
        id: 'turntable',
        name: 'Turntable',
        durationSec: 4,
        tracks: [
          {
            targetKind: 'node',
            targetId: heroNodeId,
            property: 'rotation',
            interpolation: 'linear',
            timesSec: [0, 2, 4],
            values: [0, 0, 0, 0, Math.PI, 0, 0, Math.PI * 2, 0],
          },
        ],
      },
    ],
  };
}
