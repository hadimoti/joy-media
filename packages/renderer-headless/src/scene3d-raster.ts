/**
 * Deterministic CPU/offline 3D SceneDocumentV1 rasterizer (`OF-070`, `SCENE-02-T3`).
 *
 * Uses the exact same `@joy-media/camera-core` camera rig & projection matrices
 * and `@joy-media/render-ir` rational scene evaluation as the interactive viewport.
 * Performs zero network calls and rejects non-portable/external URIs up front.
 */

import {
  evaluateSceneCameraRigAtSeconds,
  projectWorldPoint,
  type EvaluatedCameraRig3D,
  type SceneCameraClipTiming,
} from '@joy-media/camera-core';
import {
  classifySceneResourceUriRejection,
  computeBipedJointWorldMatrices,
  invertJointMat4,
  SCENE_TEXTURE_SLOTS,
  validateSceneDocumentV1,
  type Rational,
  type SceneDocumentV1,
  type SceneMaterialV1,
  type SceneVector3,
} from '@joy-media/project-schema';
import {
  evaluateNestedSceneClipAtRationalFrame,
  evaluateSceneDocumentAtSeconds,
  type EvaluatedScene3DIR,
  type EvaluatedSceneNode3DIR,
  type Rgba,
  type SceneClipAncestorWindowIR,
  type SceneClipTakeIR,
} from '@joy-media/render-ir';

export interface SceneTextureImage {
  readonly width: number;
  readonly height: number;
  readonly rgba: Uint8Array;
}

export interface RenderHeadlessScene3DClipOptions extends SceneCameraClipTiming {
  readonly take?: SceneClipTakeIR;
  readonly activeCameraNodeId?: string;
}

export interface RenderHeadlessScene3DOptions {
  readonly scene: SceneDocumentV1;
  readonly width: number;
  readonly height: number;
  readonly timeSec?: number;
  readonly clip?: RenderHeadlessScene3DClipOptions;
  readonly ancestors?: readonly SceneClipAncestorWindowIR[];
  readonly frameIndex?: number;
  readonly frameRate?: Rational;
  readonly activeCameraNodeId?: string | null;
  readonly background?: Rgba;
  readonly textures?: ReadonlyMap<string, SceneTextureImage>;
}

export interface ProjectedSceneNodeSample {
  readonly nodeId: string;
  readonly worldPosition: SceneVector3;
  readonly worldCentroid: SceneVector3;
  readonly screenCentroid: {
    readonly x: number;
    readonly y: number;
    readonly visible: boolean;
    readonly ndcZ: number;
  };
  readonly renderedPixelCount: number;
  readonly renderedPixelCentroid: { readonly x: number; readonly y: number } | null;
  readonly visibleTriangles: number;
}

export interface HeadlessScene3DRenderResult {
  readonly width: number;
  readonly height: number;
  readonly pixels: Uint8Array;
  readonly evaluatedTimeSec: number;
  readonly activeCameraNodeId: string;
  readonly cameraWorldPosition: SceneVector3;
  readonly viewMatrix: readonly number[];
  readonly projectionMatrix: readonly number[];
  readonly viewProjectionMatrix: readonly number[];
  readonly nodeSamples: Readonly<Record<string, ProjectedSceneNodeSample>>;
  readonly networkRequestsAttempted: 0;
}

const DEFAULT_BACKGROUND: Rgba = { r: 21, g: 21, b: 21, a: 255 };

function assertNoExternalOrUnsafeResourceRefs(scene: SceneDocumentV1): void {
  if (scene === null || typeof scene !== 'object') return;
  if (scene.nodes !== null && typeof scene.nodes === 'object') {
    for (const node of Object.values(scene.nodes)) {
      if (node !== null && typeof node === 'object' && typeof node.model === 'string') {
        const rejection = classifySceneResourceUriRejection(node.model);
        if (rejection !== null) {
          throw new RangeError(
            `Offline 3D renderer rejected unsafe/network model reference "${node.model}" on node "${node.id}" (${rejection}).`,
          );
        }
      }
    }
  }
  if (scene.materials !== null && typeof scene.materials === 'object') {
    for (const [matId, rawMaterial] of Object.entries(scene.materials)) {
      if (rawMaterial === null || typeof rawMaterial !== 'object') continue;
      const mat = rawMaterial as unknown as Record<string, unknown>;
      for (const slot of SCENE_TEXTURE_SLOTS) {
        const ref = mat[slot];
        if (typeof ref === 'string') {
          const rejection = classifySceneResourceUriRejection(ref);
          if (rejection !== null) {
            throw new RangeError(
              `Offline 3D renderer rejected unsafe/network texture reference "${ref}" on material "${matId}" (${rejection}).`,
            );
          }
        }
      }
    }
  }
}

function transformPointColMat4(
  m: readonly number[],
  p: readonly [number, number, number],
): [number, number, number] {
  return [
    m[0]! * p[0] + m[4]! * p[1] + m[8]! * p[2] + m[12]!,
    m[1]! * p[0] + m[5]! * p[1] + m[9]! * p[2] + m[13]!,
    m[2]! * p[0] + m[6]! * p[1] + m[10]! * p[2] + m[14]!,
  ];
}

function normalMatrix3x3FromWorldMat4(m: readonly number[]): readonly number[] {
  const a00 = m[0]!,
    a01 = m[1]!,
    a02 = m[2]!;
  const a10 = m[4]!,
    a11 = m[5]!,
    a12 = m[6]!;
  const a20 = m[8]!,
    a21 = m[9]!,
    a22 = m[10]!;
  const c00 = a11 * a22 - a12 * a21;
  const c01 = -(a10 * a22 - a12 * a20);
  const c02 = a10 * a21 - a11 * a20;
  const c10 = -(a01 * a22 - a02 * a21);
  const c11 = a00 * a22 - a02 * a20;
  const c12 = -(a00 * a21 - a01 * a20);
  const c20 = a01 * a12 - a02 * a11;
  const c21 = -(a00 * a12 - a02 * a10);
  const c22 = a00 * a11 - a01 * a10;
  const det = a00 * c00 + a10 * c10 + a20 * c20;
  if (!Number.isFinite(det) || Math.abs(det) < 1e-12) {
    return [1, 0, 0, 0, 1, 0, 0, 0, 1];
  }
  const invDet = 1 / det;
  // Transpose of cofactor / det -> columns of inverse-transpose:
  return [
    c00 * invDet,
    c10 * invDet,
    c20 * invDet,
    c01 * invDet,
    c11 * invDet,
    c21 * invDet,
    c02 * invDet,
    c12 * invDet,
    c22 * invDet,
  ];
}

function transformNormal3x3(
  nMat: readonly number[],
  n: readonly [number, number, number],
): [number, number, number] {
  const x = nMat[0]! * n[0] + nMat[3]! * n[1] + nMat[6]! * n[2];
  const y = nMat[1]! * n[0] + nMat[4]! * n[1] + nMat[7]! * n[2];
  const z = nMat[2]! * n[0] + nMat[5]! * n[1] + nMat[8]! * n[2];
  const len = Math.hypot(x, y, z) || 1;
  return [x / len, y / len, z / len];
}

function clipPointMat4(
  m: readonly number[],
  p: readonly [number, number, number],
): [number, number, number, number] {
  return [
    m[0]! * p[0] + m[4]! * p[1] + m[8]! * p[2] + m[12]!,
    m[1]! * p[0] + m[5]! * p[1] + m[9]! * p[2] + m[13]!,
    m[2]! * p[0] + m[6]! * p[1] + m[10]! * p[2] + m[14]!,
    m[3]! * p[0] + m[7]! * p[1] + m[11]! * p[2] + m[15]!,
  ];
}

function clamp01(value: number): number {
  return Math.max(0, Math.min(1, value));
}

function linearToSrgbByte(linear: number): number {
  const clamped = clamp01(linear);
  const srgb = clamped <= 0.0031308 ? clamped * 12.92 : 1.055 * Math.pow(clamped, 1 / 2.4) - 0.055;
  return Math.round(clamp01(srgb) * 255);
}

function srgbByteToLinear(byte: number): number {
  const c = clamp01(byte / 255);
  return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
}

const B64_LOOKUP = (() => {
  const table = new Int16Array(128).fill(-1);
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  for (let i = 0; i < chars.length; i += 1) {
    table[chars.charCodeAt(i)] = i;
  }
  return table;
})();

function decodeBase64Pure(b64: string): Uint8Array | undefined {
  const clean = b64.trim();
  if (clean.length === 0 || clean.length % 4 !== 0) return undefined;
  const padding = clean.endsWith('==') ? 2 : clean.endsWith('=') ? 1 : 0;
  const out = new Uint8Array((clean.length / 4) * 3 - padding);
  let cursor = 0;
  for (let i = 0; i < clean.length; i += 4) {
    const c0 = clean.charCodeAt(i);
    const c1 = clean.charCodeAt(i + 1);
    const c2 = clean.charCodeAt(i + 2);
    const c3 = clean.charCodeAt(i + 3);
    const v0 = c0 < 128 ? B64_LOOKUP[c0]! : -1;
    const v1 = c1 < 128 ? B64_LOOKUP[c1]! : -1;
    const v2 = c2 === 61 ? 0 : c2 < 128 ? B64_LOOKUP[c2]! : -1;
    const v3 = c3 === 61 ? 0 : c3 < 128 ? B64_LOOKUP[c3]! : -1;
    if (v0 < 0 || v1 < 0 || v2 < 0 || v3 < 0) return undefined;
    const triplet = (v0 << 18) | (v1 << 12) | (v2 << 6) | v3;
    out[cursor++] = (triplet >> 16) & 0xff;
    if (c2 !== 61) out[cursor++] = (triplet >> 8) & 0xff;
    if (c3 !== 61) out[cursor++] = triplet & 0xff;
  }
  return out;
}

function buildResolvedTextureMap(
  scene: SceneDocumentV1,
  explicit?: ReadonlyMap<string, SceneTextureImage>,
): Map<string, SceneTextureImage> {
  const map = new Map<string, SceneTextureImage>();
  const embedded = (scene as unknown as { embeddedTextures?: unknown }).embeddedTextures;
  if (embedded !== null && typeof embedded === 'object' && !Array.isArray(embedded)) {
    for (const [key, entry] of Object.entries(embedded as Record<string, unknown>)) {
      if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) continue;
      const rec = entry as Record<string, unknown>;
      if (
        typeof rec.width === 'number' &&
        Number.isSafeInteger(rec.width) &&
        rec.width > 0 &&
        typeof rec.height === 'number' &&
        Number.isSafeInteger(rec.height) &&
        rec.height > 0 &&
        typeof rec.rgbaBase64 === 'string'
      ) {
        const rgba = decodeBase64Pure(rec.rgbaBase64);
        if (rgba !== undefined && rgba.byteLength === rec.width * rec.height * 4) {
          map.set(key, { width: rec.width, height: rec.height, rgba });
        }
      }
    }
  }
  if (explicit !== undefined) {
    for (const [key, img] of explicit.entries()) {
      if (img.width > 0 && img.height > 0 && img.rgba.byteLength >= img.width * img.height * 4) {
        map.set(key, img);
      }
    }
  }
  return map;
}

function sampleTextureBilinear(
  tex: SceneTextureImage,
  u: number,
  v: number,
): readonly [number, number, number, number] {
  const uc = clamp01(u);
  const vc = clamp01(1 - v);
  const fx = uc * (tex.width - 1);
  const fy = vc * (tex.height - 1);
  const x0 = Math.floor(fx);
  const y0 = Math.floor(fy);
  const x1 = Math.min(tex.width - 1, x0 + 1);
  const y1 = Math.min(tex.height - 1, y0 + 1);
  const tx = fx - x0;
  const ty = fy - y0;
  const o00 = (y0 * tex.width + x0) * 4;
  const o10 = (y0 * tex.width + x1) * 4;
  const o01 = (y1 * tex.width + x0) * 4;
  const o11 = (y1 * tex.width + x1) * 4;
  const w00 = (1 - tx) * (1 - ty);
  const w10 = tx * (1 - ty);
  const w01 = (1 - tx) * ty;
  const w11 = tx * ty;
  return [
    tex.rgba[o00]! * w00 + tex.rgba[o10]! * w10 + tex.rgba[o01]! * w01 + tex.rgba[o11]! * w11,
    tex.rgba[o00 + 1]! * w00 +
      tex.rgba[o10 + 1]! * w10 +
      tex.rgba[o01 + 1]! * w01 +
      tex.rgba[o11 + 1]! * w11,
    tex.rgba[o00 + 2]! * w00 +
      tex.rgba[o10 + 2]! * w10 +
      tex.rgba[o01 + 2]! * w01 +
      tex.rgba[o11 + 2]! * w11,
    tex.rgba[o00 + 3]! * w00 +
      tex.rgba[o10 + 3]! * w10 +
      tex.rgba[o01 + 3]! * w01 +
      tex.rgba[o11 + 3]! * w11,
  ];
}

function applyClipTakeToScene(
  scene: SceneDocumentV1,
  clip?: RenderHeadlessScene3DClipOptions,
): SceneDocumentV1 {
  if (clip?.take === undefined) return scene;
  const filteredAnimations = (scene.animations ?? []).filter(
    (anim) => anim.id === clip.take!.animationId,
  );
  return {
    ...scene,
    animations: filteredAnimations,
  };
}

function evaluateSceneAndCamera(options: RenderHeadlessScene3DOptions): {
  readonly evaluated: EvaluatedScene3DIR;
  readonly cameraRig: EvaluatedCameraRig3D;
} {
  const aspect = options.width / options.height;
  const effectiveScene = applyClipTakeToScene(options.scene, options.clip);
  const resolvedActiveCameraNodeId =
    options.activeCameraNodeId !== undefined
      ? options.activeCameraNodeId
      : options.clip?.activeCameraNodeId;

  if (options.frameIndex !== undefined && options.frameRate !== undefined) {
    if (options.clip !== undefined) {
      const clipEval = evaluateNestedSceneClipAtRationalFrame(
        effectiveScene,
        { ...options.clip, id: options.clip.id ?? 'scene-clip' },
        options.frameIndex,
        options.frameRate,
        {
          ...(resolvedActiveCameraNodeId === undefined
            ? {}
            : { activeCameraNodeId: resolvedActiveCameraNodeId }),
          ...(options.ancestors === undefined ? {} : { ancestors: options.ancestors }),
        },
      );
      const rawCameraRig = evaluateSceneCameraRigAtSeconds(
        effectiveScene,
        clipEval.timing.sourceTimeSec,
        {
          aspect,
          ...(resolvedActiveCameraNodeId === undefined
            ? {}
            : { activeCameraNodeId: resolvedActiveCameraNodeId }),
        },
      );
      const cameraRig = clipEval.timing.active ? rawCameraRig : { ...rawCameraRig, active: false };
      if (clipEval.evaluated === null) {
        const fallback = evaluateSceneDocumentAtSeconds(
          effectiveScene,
          clipEval.timing.sourceTimeSec,
          resolvedActiveCameraNodeId ?? effectiveScene.activeCameraNodeId,
          options.clip.take === undefined
            ? undefined
            : { animationId: options.clip.take.animationId },
        );
        return { evaluated: fallback, cameraRig };
      }
      return { evaluated: clipEval.evaluated, cameraRig };
    }
    const fpsNum = BigInt(options.frameRate.num);
    const fpsDen = BigInt(options.frameRate.den);
    const timeSec =
      Number(BigInt(options.frameIndex) * 1_000_000n * fpsDen) / Number(fpsNum) / 1_000_000;
    const cameraRig = evaluateSceneCameraRigAtSeconds(effectiveScene, timeSec, {
      aspect,
      ...(resolvedActiveCameraNodeId === undefined
        ? {}
        : { activeCameraNodeId: resolvedActiveCameraNodeId }),
    });
    const evaluated = evaluateSceneDocumentAtSeconds(
      effectiveScene,
      cameraRig.evaluatedTimeSec,
      cameraRig.cameraNodeId,
    );
    return { evaluated, cameraRig };
  }

  const timeSec = options.timeSec ?? 0;
  const cameraRig = evaluateSceneCameraRigAtSeconds(effectiveScene, timeSec, {
    aspect,
    ...(resolvedActiveCameraNodeId === undefined
      ? {}
      : { activeCameraNodeId: resolvedActiveCameraNodeId }),
  });
  const evaluated = evaluateSceneDocumentAtSeconds(
    effectiveScene,
    timeSec,
    cameraRig.cameraNodeId,
    options.clip?.take === undefined ? undefined : { animationId: options.clip.take.animationId },
  );
  return { evaluated, cameraRig };
}

interface SkinBinding {
  readonly meshNodeId: string;
  readonly joints: readonly {
    readonly id: string;
    readonly parentId: string | null;
    readonly translation: SceneVector3;
    readonly rotation: SceneVector3;
    readonly scale: SceneVector3;
    readonly inverseBindMatrix?: readonly number[];
  }[];
  readonly weights: readonly (readonly { readonly jointId: string; readonly weight: number }[])[];
}

function buildSkinsByMeshNodeId(scene: SceneDocumentV1): Map<string, SkinBinding> {
  const skinsByMeshNodeId = new Map<string, SkinBinding>();
  for (const rig of scene.rigs ?? []) skinsByMeshNodeId.set(rig.meshNodeId, rig);
  for (const skel of scene.skeletons ?? []) skinsByMeshNodeId.set(skel.meshNodeId, skel);
  return skinsByMeshNodeId;
}

function computeSkinMatrices(
  skin: SkinBinding,
  evalJoints: Readonly<Record<string, EvaluatedSceneNode3DIR>>,
): Map<string, Float64Array> {
  const restWorld = computeBipedJointWorldMatrices(skin.joints);
  const posedLocal = computeBipedJointWorldMatrices(
    skin.joints.map((j) => {
      const ev = evalJoints[j.id];
      return {
        id: j.id,
        parentId: j.parentId,
        translation: ev?.translation ?? j.translation,
        rotation: ev?.rotationEuler ?? j.rotation,
        scale: ev?.scale ?? j.scale,
      };
    }),
  );
  const skinMats = new Map<string, Float64Array>();
  for (const joint of skin.joints) {
    const ibm =
      joint.inverseBindMatrix !== undefined && joint.inverseBindMatrix.length === 16
        ? new Float64Array(joint.inverseBindMatrix)
        : invertJointMat4(restWorld.get(joint.id)!);
    const pw = posedLocal.get(joint.id)!;
    const out = new Float64Array(16);
    for (let col = 0; col < 4; col += 1) {
      for (let row = 0; row < 4; row += 1) {
        out[col * 4 + row] =
          pw[0 * 4 + row]! * ibm[col * 4 + 0]! +
          pw[1 * 4 + row]! * ibm[col * 4 + 1]! +
          pw[2 * 4 + row]! * ibm[col * 4 + 2]! +
          pw[3 * 4 + row]! * ibm[col * 4 + 3]!;
      }
    }
    skinMats.set(joint.id, out);
  }
  return skinMats;
}

function deformMeshNodeWorldGeometry(
  scene: SceneDocumentV1,
  evaluated: EvaluatedScene3DIR,
  nodeId: string,
  skinsByMeshNodeId: ReadonlyMap<string, SkinBinding>,
): {
  readonly worldPositions: readonly [number, number, number][];
  readonly worldNormals: readonly [number, number, number][];
  readonly worldCentroid: SceneVector3;
} {
  const node = scene.nodes[nodeId]!;
  const geom = scene.meshes![node.meshId!]!;
  const evalNode = evaluated.nodes[node.id]!;
  const vertexCount = geom.positions.length / 3;
  const worldPositions: [number, number, number][] = new Array(vertexCount);
  const worldNormals: [number, number, number][] = new Array(vertexCount);
  const nMat = normalMatrix3x3FromWorldMat4(evalNode.worldMatrix);
  const skin = skinsByMeshNodeId.get(node.id);
  const evalRig = evaluated.rigs[node.id];
  const skinMats =
    skin !== undefined && skin.weights.length === vertexCount && evalRig !== undefined
      ? computeSkinMatrices(skin, evalRig.joints)
      : undefined;

  let sumX = 0;
  let sumY = 0;
  let sumZ = 0;
  for (let v = 0; v < vertexCount; v += 1) {
    const vo = v * 3;
    let lx = geom.positions[vo]!;
    let ly = geom.positions[vo + 1]!;
    let lz = geom.positions[vo + 2]!;
    let lnx = geom.normals !== undefined ? geom.normals[vo]! : 0;
    let lny = geom.normals !== undefined ? geom.normals[vo + 1]! : 1;
    let lnz = geom.normals !== undefined ? geom.normals[vo + 2]! : 0;

    if (skinMats !== undefined && skin !== undefined) {
      const infs = skin.weights[v]!;
      let sx = 0,
        sy = 0,
        sz = 0;
      let snx = 0,
        sny = 0,
        snz = 0;
      for (const inf of infs) {
        const m = skinMats.get(inf.jointId);
        if (m === undefined) continue;
        const w = inf.weight;
        sx += w * (m[0]! * lx + m[4]! * ly + m[8]! * lz + m[12]!);
        sy += w * (m[1]! * lx + m[5]! * ly + m[9]! * lz + m[13]!);
        sz += w * (m[2]! * lx + m[6]! * ly + m[10]! * lz + m[14]!);
        if (geom.normals !== undefined) {
          snx += w * (m[0]! * lnx + m[4]! * lny + m[8]! * lnz);
          sny += w * (m[1]! * lnx + m[5]! * lny + m[9]! * lnz);
          snz += w * (m[2]! * lnx + m[6]! * lny + m[10]! * lnz);
        }
      }
      lx = sx;
      ly = sy;
      lz = sz;
      if (geom.normals !== undefined) {
        const nLen = Math.hypot(snx, sny, snz) || 1;
        lnx = snx / nLen;
        lny = sny / nLen;
        lnz = snz / nLen;
      }
    }

    const wp = transformPointColMat4(evalNode.worldMatrix, [lx, ly, lz]);
    worldPositions[v] = wp;
    sumX += wp[0];
    sumY += wp[1];
    sumZ += wp[2];
    worldNormals[v] =
      geom.normals !== undefined ? transformNormal3x3(nMat, [lnx, lny, lnz]) : [0, 1, 0];
  }

  const worldCentroid: SceneVector3 =
    vertexCount > 0
      ? [sumX / vertexCount, sumY / vertexCount, sumZ / vertexCount]
      : evalNode.worldPosition;
  return { worldPositions, worldNormals, worldCentroid };
}

export interface EvaluatedMeshNodeWorldGeometry {
  readonly nodeId: string;
  readonly meshId: string;
  readonly vertexCount: number;
  readonly worldPositions: Float64Array;
  readonly worldNormals: Float64Array;
  readonly worldCentroid: SceneVector3;
}

export interface EvaluateSceneWorldGeometryOptions {
  readonly scene: SceneDocumentV1;
  readonly timeSec?: number;
  readonly clip?: RenderHeadlessScene3DClipOptions;
  readonly ancestors?: readonly SceneClipAncestorWindowIR[];
  readonly frameIndex?: number;
  readonly frameRate?: Rational;
  readonly activeCameraNodeId?: string | null;
}

export interface EvaluatedSceneWorldGeometryResult {
  readonly evaluatedTimeSec: number;
  readonly evaluated: EvaluatedScene3DIR;
  readonly meshes: Readonly<Record<string, EvaluatedMeshNodeWorldGeometry>>;
}

/**
 * Evaluate deformed world-space vertex positions & normals for every mesh node in a scene
 * using the exact CPU LBS + hierarchy path consumed by `renderHeadlessScene3D`.
 */
export function evaluateSceneWorldGeometry(
  options: EvaluateSceneWorldGeometryOptions,
): EvaluatedSceneWorldGeometryResult {
  assertNoExternalOrUnsafeResourceRefs(options.scene);
  if (!validateSceneDocumentV1(options.scene)) {
    throw new RangeError(`Cannot evaluate invalid SceneDocumentV1 "${String(options.scene?.id)}".`);
  }
  const effectiveScene = applyClipTakeToScene(options.scene, options.clip);
  const { evaluated } = evaluateSceneAndCamera({
    ...options,
    width: 16,
    height: 9,
  });
  const skinsByMeshNodeId = buildSkinsByMeshNodeId(effectiveScene);
  const meshes: Record<string, EvaluatedMeshNodeWorldGeometry> = {};
  for (const node of Object.values(effectiveScene.nodes)) {
    if (node.meshId === undefined || effectiveScene.meshes?.[node.meshId] === undefined) continue;
    const deformed = deformMeshNodeWorldGeometry(
      effectiveScene,
      evaluated,
      node.id,
      skinsByMeshNodeId,
    );
    const vertexCount = deformed.worldPositions.length;
    const worldPositions = new Float64Array(vertexCount * 3);
    const worldNormals = new Float64Array(vertexCount * 3);
    for (let i = 0; i < vertexCount; i += 1) {
      const p = deformed.worldPositions[i]!;
      const n = deformed.worldNormals[i]!;
      worldPositions[i * 3] = p[0];
      worldPositions[i * 3 + 1] = p[1];
      worldPositions[i * 3 + 2] = p[2];
      worldNormals[i * 3] = n[0];
      worldNormals[i * 3 + 1] = n[1];
      worldNormals[i * 3 + 2] = n[2];
    }
    meshes[node.id] = {
      nodeId: node.id,
      meshId: node.meshId,
      vertexCount,
      worldPositions,
      worldNormals,
      worldCentroid: deformed.worldCentroid,
    };
  }
  return {
    evaluatedTimeSec: evaluated.evaluatedTimeSec,
    evaluated,
    meshes,
  };
}

/**
 * Render an editable `SceneDocumentV1` purely on CPU with deterministic Z-buffered
 * triangle rasterization, PBR-inspired lighting, and zero network egress.
 */
export function renderHeadlessScene3D(
  options: RenderHeadlessScene3DOptions,
): HeadlessScene3DRenderResult {
  if (
    !Number.isSafeInteger(options.width) ||
    options.width <= 0 ||
    !Number.isSafeInteger(options.height) ||
    options.height <= 0
  ) {
    throw new RangeError(`Invalid headless render dimensions ${options.width}x${options.height}.`);
  }
  assertNoExternalOrUnsafeResourceRefs(options.scene);
  if (!validateSceneDocumentV1(options.scene)) {
    throw new RangeError(`Cannot render invalid SceneDocumentV1 "${String(options.scene?.id)}".`);
  }

  const { width, height, scene } = options;
  const bg = options.background ?? DEFAULT_BACKGROUND;
  const pixels = new Uint8Array(width * height * 4);
  for (let i = 0; i < width * height; i += 1) {
    const o = i * 4;
    pixels[o] = bg.r;
    pixels[o + 1] = bg.g;
    pixels[o + 2] = bg.b;
    pixels[o + 3] = bg.a;
  }

  const { evaluated, cameraRig } = evaluateSceneAndCamera(options);
  const depthBuffer = new Float32Array(width * height);
  depthBuffer.fill(Number.POSITIVE_INFINITY);
  const ownerBuffer = new Int32Array(width * height);
  ownerBuffer.fill(-1);

  let ambientR = 0;
  let ambientG = 0;
  let ambientB = 0;
  const directionalLights: {
    readonly dir: [number, number, number];
    readonly color: SceneVector3;
    readonly intensity: number;
  }[] = [];
  const pointLights: {
    readonly pos: SceneVector3;
    readonly color: SceneVector3;
    readonly intensity: number;
  }[] = [];

  for (const light of evaluated.lights) {
    if (light.kind === 'ambient') {
      ambientR += light.color[0] * light.intensity;
      ambientG += light.color[1] * light.intensity;
      ambientB += light.color[2] * light.intensity;
    } else if (light.kind === 'directional') {
      const lx = light.worldPosition[0];
      const ly = light.worldPosition[1];
      const lz = light.worldPosition[2];
      const len = Math.hypot(lx, ly, lz);
      const dir: [number, number, number] = len > 1e-6 ? [lx / len, ly / len, lz / len] : [0, 1, 0];
      directionalLights.push({ dir, color: light.color, intensity: light.intensity });
    } else {
      pointLights.push({
        pos: light.worldPosition,
        color: light.color,
        intensity: light.intensity,
      });
    }
  }

  const defaultMaterial: SceneMaterialV1 = {
    color: [0.8, 0.8, 0.8],
    metallicFactor: 0,
    roughnessFactor: 0.7,
    emissiveFactor: [0, 0, 0],
    alpha: 1,
  };

  const rawMeshNodes = Object.values(scene.nodes).filter(
    (node) => node.meshId !== undefined && scene.meshes?.[node.meshId] !== undefined,
  );
  const isNodeBlended = (node: (typeof rawMeshNodes)[number]): boolean => {
    const mat =
      (node.materialId !== undefined ? scene.materials[node.materialId] : undefined) ??
      defaultMaterial;
    const matAlpha = clamp01(mat.alpha ?? 1);
    return (
      mat.alphaMode === 'blend' ||
      (mat.alphaMode !== 'mask' && mat.alphaMode !== 'opaque' && matAlpha < 0.999)
    );
  };
  const camPos = cameraRig.worldPosition;
  const distSqToCam = (nodeId: string): number => {
    const p = evaluated.nodes[nodeId]?.worldPosition;
    if (p === undefined) return 0;
    const dx = p[0] - camPos[0];
    const dy = p[1] - camPos[1];
    const dz = p[2] - camPos[2];
    return dx * dx + dy * dy + dz * dz;
  };
  const meshNodes = [...rawMeshNodes].sort((a, b) => {
    const ab = isNodeBlended(a) ? 1 : 0;
    const bb = isNodeBlended(b) ? 1 : 0;
    if (ab !== bb) return ab - bb;
    if (ab === 1) {
      const db = distSqToCam(b.id) - distSqToCam(a.id);
      if (Math.abs(db) > 1e-9) return db;
    }
    return a.id.localeCompare(b.id);
  });
  const resolvedTextures = buildResolvedTextureMap(scene, options.textures);

  const skinsByMeshNodeId = buildSkinsByMeshNodeId(scene);

  const nodeSamples: Record<string, ProjectedSceneNodeSample> = {};
  const nodeMeta: {
    readonly nodeId: string;
    readonly worldPosition: SceneVector3;
    readonly worldCentroid: SceneVector3;
    readonly screenCentroid: ProjectedSceneNodeSample['screenCentroid'];
    visibleTriangles: number;
  }[] = [];

  meshNodes.forEach((node, nodeSlot) => {
    const geom = scene.meshes![node.meshId!]!;
    const evalNode = evaluated.nodes[node.id]!;
    const mat =
      (node.materialId !== undefined ? scene.materials[node.materialId] : undefined) ??
      defaultMaterial;
    const matAlpha = clamp01(mat.alpha ?? 1);
    const isBlendedNode = isNodeBlended(node);
    const metallic = clamp01(mat.metallicFactor ?? 0);
    const roughness = clamp01(mat.roughnessFactor ?? 0.7);
    const emissive = mat.emissiveFactor ?? [0, 0, 0];
    const shininess = Math.max(2, Math.pow(2, 9 * (1 - roughness)));
    const doubleSided = mat.doubleSided === true;
    const baseTexPath = mat.baseColorTexture ?? mat.texture;
    const baseTex = baseTexPath !== undefined ? resolvedTextures.get(baseTexPath) : undefined;
    const mrTex =
      mat.metallicRoughnessTexture !== undefined
        ? resolvedTextures.get(mat.metallicRoughnessTexture)
        : undefined;
    const hasUvs = geom.uvs !== undefined;
    const hasColors = geom.colors !== undefined && geom.colors.length === geom.positions.length;

    const vertexCount = geom.positions.length / 3;
    const deformed = deformMeshNodeWorldGeometry(scene, evaluated, node.id, skinsByMeshNodeId);
    const { worldPositions, worldNormals, worldCentroid } = deformed;
    const clipPositions: [number, number, number, number][] = new Array(vertexCount);
    for (let v = 0; v < vertexCount; v += 1) {
      clipPositions[v] = clipPointMat4(cameraRig.viewProjectionMatrix, worldPositions[v]!);
    }
    const projectedCentroid = projectWorldPoint(worldCentroid, cameraRig.viewProjectionMatrix, {
      width,
      height,
    });
    const metaEntry = {
      nodeId: node.id,
      worldPosition: evalNode.worldPosition,
      worldCentroid,
      screenCentroid: {
        x: projectedCentroid.screen.x,
        y: projectedCentroid.screen.y,
        visible: projectedCentroid.visible,
        ndcZ: projectedCentroid.ndc[2],
      },
      visibleTriangles: 0,
    };
    nodeMeta.push(metaEntry);

    const triCount =
      geom.indices !== undefined ? geom.indices.length / 3 : Math.floor(vertexCount / 3);
    for (let t = 0; t < triCount; t += 1) {
      const i0 = geom.indices !== undefined ? geom.indices[t * 3]! : t * 3;
      const i1 = geom.indices !== undefined ? geom.indices[t * 3 + 1]! : t * 3 + 1;
      const i2 = geom.indices !== undefined ? geom.indices[t * 3 + 2]! : t * 3 + 2;

      const c0 = clipPositions[i0]!;
      const c1 = clipPositions[i1]!;
      const c2 = clipPositions[i2]!;
      if (c0[3] <= 1e-5 || c1[3] <= 1e-5 || c2[3] <= 1e-5) continue;

      const ndcX0 = c0[0] / c0[3],
        ndcY0 = c0[1] / c0[3],
        ndcZ0 = c0[2] / c0[3];
      const ndcX1 = c1[0] / c1[3],
        ndcY1 = c1[1] / c1[3],
        ndcZ1 = c1[2] / c1[3];
      const ndcX2 = c2[0] / c2[3],
        ndcY2 = c2[1] / c2[3],
        ndcZ2 = c2[2] / c2[3];

      const ndcArea = (ndcX1 - ndcX0) * (ndcY2 - ndcY0) - (ndcY1 - ndcY0) * (ndcX2 - ndcX0);
      if (Math.abs(ndcArea) < 1e-9) continue;
      if (!doubleSided && ndcArea < 0) continue;

      const sx0 = (ndcX0 * 0.5 + 0.5) * width;
      const sy0 = (0.5 - ndcY0 * 0.5) * height;
      const sx1 = (ndcX1 * 0.5 + 0.5) * width;
      const sy1 = (0.5 - ndcY1 * 0.5) * height;
      const sx2 = (ndcX2 * 0.5 + 0.5) * width;
      const sy2 = (0.5 - ndcY2 * 0.5) * height;

      const minPx = Math.max(0, Math.floor(Math.min(sx0, sx1, sx2)));
      const maxPx = Math.min(width - 1, Math.ceil(Math.max(sx0, sx1, sx2)));
      const minPy = Math.max(0, Math.floor(Math.min(sy0, sy1, sy2)));
      const maxPy = Math.min(height - 1, Math.ceil(Math.max(sy0, sy1, sy2)));
      if (minPx > maxPx || minPy > maxPy) continue;

      // Fallback flat normal if mesh lacked vertex normals
      const wp0 = worldPositions[i0]!;
      const wp1 = worldPositions[i1]!;
      const wp2 = worldPositions[i2]!;
      let faceNormal: [number, number, number] | undefined;
      if (geom.normals === undefined) {
        const ex1 = wp1[0] - wp0[0],
          ey1 = wp1[1] - wp0[1],
          ez1 = wp1[2] - wp0[2];
        const ex2 = wp2[0] - wp0[0],
          ey2 = wp2[1] - wp0[1],
          ez2 = wp2[2] - wp0[2];
        const fx = ey1 * ez2 - ez1 * ey2;
        const fy = ez1 * ex2 - ex1 * ez2;
        const fz = ex1 * ey2 - ey1 * ex2;
        const flen = Math.hypot(fx, fy, fz) || 1;
        faceNormal = [fx / flen, fy / flen, fz / flen];
      }
      const wn0 = faceNormal ?? worldNormals[i0]!;
      const wn1 = faceNormal ?? worldNormals[i1]!;
      const wn2 = faceNormal ?? worldNormals[i2]!;

      const invCw0 = 1 / c0[3];
      const invCw1 = 1 / c1[3];
      const invCw2 = 1 / c2[3];
      let triPainted = false;

      for (let py = minPy; py <= maxPy; py += 1) {
        const ndcPy = 1 - ((py + 0.5) / height) * 2;
        for (let px = minPx; px <= maxPx; px += 1) {
          const ndcPx = ((px + 0.5) / width) * 2 - 1;
          const b0 =
            ((ndcX1 - ndcPx) * (ndcY2 - ndcPy) - (ndcY1 - ndcPy) * (ndcX2 - ndcPx)) / ndcArea;
          const b1 =
            ((ndcX2 - ndcPx) * (ndcY0 - ndcPy) - (ndcY2 - ndcPy) * (ndcX0 - ndcPx)) / ndcArea;
          const b2 = 1 - b0 - b1;
          if (b0 < -1e-5 || b1 < -1e-5 || b2 < -1e-5) continue;

          const invW = b0 * invCw0 + b1 * invCw1 + b2 * invCw2;
          if (invW <= 1e-8) continue;
          const pw0 = (b0 * invCw0) / invW;
          const pw1 = (b1 * invCw1) / invW;
          const pw2 = (b2 * invCw2) / invW;

          const zNdc = pw0 * ndcZ0 + pw1 * ndcZ1 + pw2 * ndcZ2;
          if (zNdc < -1 || zNdc > 1) continue;
          const pixelIdx = py * width + px;
          if (zNdc >= depthBuffer[pixelIdx]!) continue;

          let uvU = 0;
          let uvV = 0;
          let sampledBaseTex: readonly [number, number, number, number] | undefined;
          let texAlpha = 1;
          if (hasUvs && (baseTex !== undefined || mrTex !== undefined)) {
            uvU = pw0 * geom.uvs![i0 * 2]! + pw1 * geom.uvs![i1 * 2]! + pw2 * geom.uvs![i2 * 2]!;
            uvV =
              pw0 * geom.uvs![i0 * 2 + 1]! +
              pw1 * geom.uvs![i1 * 2 + 1]! +
              pw2 * geom.uvs![i2 * 2 + 1]!;
            if (baseTex !== undefined) {
              sampledBaseTex = sampleTextureBilinear(baseTex, uvU, uvV);
              texAlpha = sampledBaseTex[3] / 255;
            }
          }
          const rawFragAlpha = mat.alphaMode === 'opaque' ? matAlpha : clamp01(matAlpha * texAlpha);
          if (mat.alphaMode === 'mask' && rawFragAlpha < 0.5) continue;
          const fragAlpha = mat.alphaMode === 'mask' ? 1 : rawFragAlpha;
          if (fragAlpha <= 1e-4) continue;

          if (!isBlendedNode) {
            depthBuffer[pixelIdx] = zNdc;
          }
          if (!isBlendedNode || ownerBuffer[pixelIdx] === -1) {
            ownerBuffer[pixelIdx] = nodeSlot;
          }
          triPainted = true;

          const fragX = pw0 * wp0[0] + pw1 * wp1[0] + pw2 * wp2[0];
          const fragY = pw0 * wp0[1] + pw1 * wp1[1] + pw2 * wp2[1];
          const fragZ = pw0 * wp0[2] + pw1 * wp1[2] + pw2 * wp2[2];

          let nx = pw0 * wn0[0] + pw1 * wn1[0] + pw2 * wn2[0];
          let ny = pw0 * wn0[1] + pw1 * wn1[1] + pw2 * wn2[1];
          let nz = pw0 * wn0[2] + pw1 * wn1[2] + pw2 * wn2[2];
          const nLen = Math.hypot(nx, ny, nz) || 1;
          nx /= nLen;
          ny /= nLen;
          nz /= nLen;

          let vx = cameraRig.worldPosition[0] - fragX;
          let vy = cameraRig.worldPosition[1] - fragY;
          let vz = cameraRig.worldPosition[2] - fragZ;
          const vLen = Math.hypot(vx, vy, vz) || 1;
          vx /= vLen;
          vy /= vLen;
          vz /= vLen;

          if (doubleSided && nx * vx + ny * vy + nz * vz < 0) {
            nx = -nx;
            ny = -ny;
            nz = -nz;
          }

          let baseR = mat.color[0];
          let baseG = mat.color[1];
          let baseB = mat.color[2];
          let localRoughness = roughness;
          let localMetallic = metallic;
          let localShininess = shininess;
          if (hasUvs && (sampledBaseTex !== undefined || mrTex !== undefined)) {
            if (sampledBaseTex !== undefined) {
              baseR *= srgbByteToLinear(sampledBaseTex[0]);
              baseG *= srgbByteToLinear(sampledBaseTex[1]);
              baseB *= srgbByteToLinear(sampledBaseTex[2]);
            }
            if (mrTex !== undefined) {
              const mr = sampleTextureBilinear(mrTex, uvU, uvV);
              localRoughness = clamp01(roughness * (mr[1] / 255));
              localMetallic = clamp01(metallic * (mr[2] / 255));
              localShininess = Math.max(2, Math.pow(2, 9 * (1 - localRoughness)));
            }
          } else if (hasColors) {
            const c0o = i0 * 3;
            const c1o = i1 * 3;
            const c2o = i2 * 3;
            baseR *= pw0 * geom.colors![c0o]! + pw1 * geom.colors![c1o]! + pw2 * geom.colors![c2o]!;
            baseG *=
              pw0 * geom.colors![c0o + 1]! +
              pw1 * geom.colors![c1o + 1]! +
              pw2 * geom.colors![c2o + 1]!;
            baseB *=
              pw0 * geom.colors![c0o + 2]! +
              pw1 * geom.colors![c1o + 2]! +
              pw2 * geom.colors![c2o + 2]!;
          }

          const diffuseTint = 1 - localMetallic * 0.75;
          let outR = baseR * diffuseTint * ambientR + emissive[0];
          let outG = baseG * diffuseTint * ambientG + emissive[1];
          let outB = baseB * diffuseTint * ambientB + emissive[2];

          const specBaseR = 0.04 * (1 - localMetallic) + baseR * localMetallic;
          const specBaseG = 0.04 * (1 - localMetallic) + baseG * localMetallic;
          const specBaseB = 0.04 * (1 - localMetallic) + baseB * localMetallic;
          const specNorm = (1 - localRoughness * 0.85) * 0.5;

          for (const dl of directionalLights) {
            const ndotl = Math.max(0, nx * dl.dir[0] + ny * dl.dir[1] + nz * dl.dir[2]);
            if (ndotl <= 0) continue;
            let hx = dl.dir[0] + vx;
            let hy = dl.dir[1] + vy;
            let hz = dl.dir[2] + vz;
            const hLen = Math.hypot(hx, hy, hz) || 1;
            hx /= hLen;
            hy /= hLen;
            hz /= hLen;
            const spec =
              Math.pow(Math.max(0, nx * hx + ny * hy + nz * hz), localShininess) * specNorm;
            outR += (baseR * diffuseTint * ndotl + specBaseR * spec) * dl.color[0] * dl.intensity;
            outG += (baseG * diffuseTint * ndotl + specBaseG * spec) * dl.color[1] * dl.intensity;
            outB += (baseB * diffuseTint * ndotl + specBaseB * spec) * dl.color[2] * dl.intensity;
          }

          for (const pl of pointLights) {
            const dx = pl.pos[0] - fragX;
            const dy = pl.pos[1] - fragY;
            const dz = pl.pos[2] - fragZ;
            const dist = Math.hypot(dx, dy, dz) || 1e-4;
            const lx = dx / dist;
            const ly = dy / dist;
            const lz = dz / dist;
            const ndotl = Math.max(0, nx * lx + ny * ly + nz * lz);
            if (ndotl <= 0) continue;
            const atten = 1 / (1 + 0.09 * dist + 0.032 * dist * dist);
            let hx = lx + vx;
            let hy = ly + vy;
            let hz = lz + vz;
            const hLen = Math.hypot(hx, hy, hz) || 1;
            hx /= hLen;
            hy /= hLen;
            hz /= hLen;
            const spec =
              Math.pow(Math.max(0, nx * hx + ny * hy + nz * hz), localShininess) * specNorm;
            outR +=
              (baseR * diffuseTint * ndotl + specBaseR * spec) * pl.color[0] * pl.intensity * atten;
            outG +=
              (baseG * diffuseTint * ndotl + specBaseG * spec) * pl.color[1] * pl.intensity * atten;
            outB +=
              (baseB * diffuseTint * ndotl + specBaseB * spec) * pl.color[2] * pl.intensity * atten;
          }

          const sr = linearToSrgbByte(outR);
          const sg = linearToSrgbByte(outG);
          const sb = linearToSrgbByte(outB);
          const pOff = pixelIdx * 4;
          if (fragAlpha >= 0.999) {
            pixels[pOff] = sr;
            pixels[pOff + 1] = sg;
            pixels[pOff + 2] = sb;
            pixels[pOff + 3] = 255;
          } else {
            // Porter-Duff Over in straight RGBA so transparent-background layers stay halo-free.
            const dstA = pixels[pOff + 3]! / 255;
            const outA = Math.min(1, fragAlpha + dstA * (1 - fragAlpha));
            if (outA <= 1e-5) {
              pixels[pOff] = 0;
              pixels[pOff + 1] = 0;
              pixels[pOff + 2] = 0;
              pixels[pOff + 3] = 0;
            } else {
              const dstWeight = dstA * (1 - fragAlpha);
              pixels[pOff] = Math.round((sr * fragAlpha + pixels[pOff]! * dstWeight) / outA);
              pixels[pOff + 1] = Math.round(
                (sg * fragAlpha + pixels[pOff + 1]! * dstWeight) / outA,
              );
              pixels[pOff + 2] = Math.round(
                (sb * fragAlpha + pixels[pOff + 2]! * dstWeight) / outA,
              );
              pixels[pOff + 3] = Math.round(outA * 255);
            }
          }
        }
      }
      if (triPainted) metaEntry.visibleTriangles += 1;
    }
  });

  const pixelCounts = new Int32Array(nodeMeta.length);
  const pixelSumX = new Float64Array(nodeMeta.length);
  const pixelSumY = new Float64Array(nodeMeta.length);
  for (let py = 0; py < height; py += 1) {
    for (let px = 0; px < width; px += 1) {
      const slot = ownerBuffer[py * width + px]!;
      if (slot >= 0) {
        pixelCounts[slot] = (pixelCounts[slot] ?? 0) + 1;
        pixelSumX[slot] = (pixelSumX[slot] ?? 0) + px + 0.5;
        pixelSumY[slot] = (pixelSumY[slot] ?? 0) + py + 0.5;
      }
    }
  }

  nodeMeta.forEach((entry, slot) => {
    const count = pixelCounts[slot]!;
    nodeSamples[entry.nodeId] = {
      nodeId: entry.nodeId,
      worldPosition: entry.worldPosition,
      worldCentroid: entry.worldCentroid,
      screenCentroid: entry.screenCentroid,
      renderedPixelCount: count,
      renderedPixelCentroid:
        count > 0 ? { x: pixelSumX[slot]! / count, y: pixelSumY[slot]! / count } : null,
      visibleTriangles: entry.visibleTriangles,
    };
  });

  return {
    width,
    height,
    pixels,
    evaluatedTimeSec: evaluated.evaluatedTimeSec,
    activeCameraNodeId: cameraRig.cameraNodeId,
    cameraWorldPosition: cameraRig.worldPosition,
    viewMatrix: cameraRig.viewMatrix,
    projectionMatrix: cameraRig.projectionMatrix,
    viewProjectionMatrix: cameraRig.viewProjectionMatrix,
    nodeSamples,
    networkRequestsAttempted: 0,
  };
}
