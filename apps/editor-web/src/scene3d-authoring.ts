/**
 * Viewport authoring bridge between `SceneDocumentV1` (`@joy-media/project-schema`),
 * shared 3D camera projection/rig (`@joy-media/camera-core`), rational evaluation
 * (`@joy-media/render-ir`), and Three.js scene objects for `JoyCode3DViewer`.
 *
 * Kept lazy inside the `JoyCode3DViewer` chunk so `editor-*.js` stays well
 * within its 640 KiB bundle budget.
 */

import {
  evaluateSceneCameraRigAtSeconds,
  focalLengthMmToVerticalFovDeg,
  lookAtRotationEulerXyz,
  verticalFovDegToFocalLengthMm,
} from '@joy-media/camera-core';
import {
  addPointLightToScene,
  addPrimitiveNodeToScene,
  computeSceneWorldMatrices,
  createDefaultEditableSceneDocument,
  exportSceneDocumentToGlb,
  exportSceneDocumentToStandaloneGltf,
  renameSceneNode,
  reparentSceneNode,
  updateSceneLight,
  updateSceneMaterial,
  updateSceneNodeTransform,
  validateSceneDocumentV1,
  type SceneDocumentV1,
  type SceneNodeV1,
  type ScenePrimitiveSpecV1,
  type SceneVector3,
} from '@joy-media/project-schema';
import { evaluateSceneDocumentAtSeconds } from '@joy-media/render-ir';
import * as THREE from 'three';

export {
  addPointLightToScene,
  addPrimitiveNodeToScene,
  computeSceneWorldMatrices,
  createDefaultEditableSceneDocument,
  exportSceneDocumentToGlb,
  exportSceneDocumentToStandaloneGltf,
  focalLengthMmToVerticalFovDeg,
  lookAtRotationEulerXyz,
  renameSceneNode,
  reparentSceneNode,
  updateSceneLight,
  updateSceneMaterial,
  updateSceneNodeTransform,
  validateSceneDocumentV1,
  verticalFovDegToFocalLengthMm,
};

export interface OutlinerEntry {
  readonly node: SceneNodeV1;
  readonly depth: number;
  readonly kindLabel: 'Mesh' | 'Camera' | 'Light' | 'Group';
}

export function unitRgbToHex(rgb: SceneVector3): string {
  const byte = (v: number) =>
    Math.max(0, Math.min(255, Math.round(v * 255)))
      .toString(16)
      .padStart(2, '0');
  return `#${byte(rgb[0])}${byte(rgb[1])}${byte(rgb[2])}`;
}

export function hexToUnitRgb(hex: string): SceneVector3 {
  const match = /^#?([\da-f]{2})([\da-f]{2})([\da-f]{2})$/iu.exec(hex.trim());
  if (match === null) return [1, 1, 1];
  return [
    Number.parseInt(match[1]!, 16) / 255,
    Number.parseInt(match[2]!, 16) / 255,
    Number.parseInt(match[3]!, 16) / 255,
  ];
}

function nodeKindLabel(node: SceneNodeV1): OutlinerEntry['kindLabel'] {
  if (node.meshId !== undefined || node.model !== undefined) return 'Mesh';
  if (node.camera !== undefined) return 'Camera';
  if (node.light !== undefined) return 'Light';
  return 'Group';
}

/** Build depth-first outliner entries from SceneDocumentV1. */
export function buildSceneOutliner(scene: SceneDocumentV1): readonly OutlinerEntry[] {
  const childrenByParent = new Map<string | null, SceneNodeV1[]>();
  for (const node of Object.values(scene.nodes)) {
    const key =
      node.parentId !== null && Object.hasOwn(scene.nodes, node.parentId) ? node.parentId : null;
    const list = childrenByParent.get(key) ?? [];
    list.push(node);
    childrenByParent.set(key, list);
  }
  for (const list of childrenByParent.values()) {
    list.sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
  }
  const out: OutlinerEntry[] = [];
  const visit = (parentId: string | null, depth: number): void => {
    for (const node of childrenByParent.get(parentId) ?? []) {
      out.push({ node, depth, kindLabel: nodeKindLabel(node) });
      visit(node.id, depth + 1);
    }
  };
  visit(null, 0);
  return out;
}

/** Return valid parent node candidates for `nodeId` (excluding self and descendants). */
export function listValidParentNodes(
  scene: SceneDocumentV1,
  nodeId: string,
): readonly SceneNodeV1[] {
  const descendants = new Set<string>([nodeId]);
  let changed = true;
  while (changed) {
    changed = false;
    for (const node of Object.values(scene.nodes)) {
      if (node.parentId !== null && descendants.has(node.parentId) && !descendants.has(node.id)) {
        descendants.add(node.id);
        changed = true;
      }
    }
  }
  return Object.values(scene.nodes)
    .filter((node) => !descendants.has(node.id))
    .sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
}

export function disposeAuthoringGroup(group: THREE.Object3D): void {
  const geometries = new Set<THREE.BufferGeometry>();
  const materials = new Set<THREE.Material>();
  const skeletons = new Set<THREE.Skeleton>();
  group.traverse((child) => {
    if (child instanceof THREE.SkinnedMesh) {
      skeletons.add(child.skeleton);
    }
    if (child instanceof THREE.Mesh) {
      geometries.add(child.geometry);
      const mats = Array.isArray(child.material) ? child.material : [child.material];
      mats.forEach((m) => materials.add(m));
    }
  });
  skeletons.forEach((s) => s.dispose());
  geometries.forEach((g) => g.dispose());
  materials.forEach((m) => m.dispose());
  group.clear();
}

/**
 * Read exact world-space deformed vertex positions from a synced Three.js `Mesh` or
 * `SkinnedMesh` for automated viewport-vs-CPU LBS parity verification.
 */
export function readThreeMeshWorldPositions(obj: THREE.Object3D | undefined): Float64Array | null {
  if (!(obj instanceof THREE.Mesh)) return null;
  const posAttr = obj.geometry.getAttribute('position');
  if (posAttr === undefined) return null;
  obj.updateMatrixWorld(true);
  if (obj instanceof THREE.SkinnedMesh) {
    obj.skeleton.update();
  }
  const out = new Float64Array(posAttr.count * 3);
  const v = new THREE.Vector3();
  for (let i = 0; i < posAttr.count; i += 1) {
    if (obj instanceof THREE.SkinnedMesh) {
      obj.getVertexPosition(i, v);
    } else {
      v.fromBufferAttribute(posAttr, i);
    }
    v.applyMatrix4(obj.matrixWorld);
    out[i * 3] = v.x;
    out[i * 3 + 1] = v.y;
    out[i * 3 + 2] = v.z;
  }
  return out;
}

export interface SyncAuthoringSceneResult {
  readonly objectByNodeId: ReadonlyMap<string, THREE.Object3D>;
  readonly activeCameraRig: ReturnType<typeof evaluateSceneCameraRigAtSeconds> | null;
}

/**
 * Synchronize `SceneDocumentV1` hierarchy, meshes, PBR materials, lights, and
 * keyframed camera state at `timeSec` into the interactive Three.js scene graph.
 */
export function syncSceneDocumentToThree(options: {
  readonly sceneDoc: SceneDocumentV1;
  readonly authoringRoot: THREE.Group;
  readonly primaryAmbient: THREE.AmbientLight | null;
  readonly primaryDirectional: THREE.DirectionalLight | null;
  readonly perspectiveCamera: THREE.PerspectiveCamera | null;
  readonly orthographicCamera: THREE.OrthographicCamera | null;
  readonly aspect: number;
  readonly timeSec: number;
  readonly animationId?: string;
}): SyncAuthoringSceneResult {
  const {
    sceneDoc,
    authoringRoot,
    primaryAmbient,
    primaryDirectional,
    perspectiveCamera,
    orthographicCamera,
    aspect,
    timeSec,
    animationId,
  } = options;

  disposeAuthoringGroup(authoringRoot);
  const objectByNodeId = new Map<string, THREE.Object3D>();
  const evaluated = evaluateSceneDocumentAtSeconds(
    sceneDoc,
    timeSec,
    undefined,
    animationId !== undefined ? { animationId } : undefined,
  );
  const allSkins = [
    ...(sceneDoc.rigs ?? []).map((r) => ({
      meshNodeId: r.meshNodeId,
      joints: r.joints,
      weights: r.weights,
    })),
    ...(sceneDoc.skeletons ?? []).map((s) => ({
      meshNodeId: s.meshNodeId,
      joints: s.joints,
      weights: s.weights,
    })),
  ];
  const skinByMeshNodeId = new Map(allSkins.map((s) => [s.meshNodeId, s]));

  const materialCache = new Map<string, THREE.MeshStandardMaterial>();
  for (const [matId, mat] of Object.entries(sceneDoc.materials)) {
    const stdMat = new THREE.MeshStandardMaterial({
      color: new THREE.Color(mat.color[0], mat.color[1], mat.color[2]),
      metalness: mat.metallicFactor ?? 0,
      roughness: mat.roughnessFactor ?? 0.6,
      emissive: mat.emissiveFactor
        ? new THREE.Color(mat.emissiveFactor[0], mat.emissiveFactor[1], mat.emissiveFactor[2])
        : new THREE.Color(0, 0, 0),
      opacity: mat.alpha ?? 1,
      transparent: (mat.alpha ?? 1) < 1 || mat.alphaMode === 'blend',
      side: mat.doubleSided ? THREE.DoubleSide : THREE.FrontSide,
    });
    stdMat.name = mat.name ?? matId;
    materialCache.set(matId, stdMat);
  }

  let matchedAmbient = false;
  let matchedDirectional = false;

  for (const node of Object.values(sceneDoc.nodes)) {
    let obj: THREE.Object3D;
    if (node.meshId !== undefined && sceneDoc.meshes?.[node.meshId] !== undefined) {
      const geomDef = sceneDoc.meshes[node.meshId]!;
      const geometry = new THREE.BufferGeometry();
      geometry.setAttribute('position', new THREE.Float32BufferAttribute(geomDef.positions, 3));
      if (geomDef.normals !== undefined) {
        geometry.setAttribute('normal', new THREE.Float32BufferAttribute(geomDef.normals, 3));
      } else {
        geometry.computeVertexNormals();
      }
      if (geomDef.uvs !== undefined) {
        geometry.setAttribute('uv', new THREE.Float32BufferAttribute(geomDef.uvs, 2));
      }
      const hasColors =
        geomDef.colors !== undefined && geomDef.colors.length === geomDef.positions.length;
      if (hasColors) {
        geometry.setAttribute('color', new THREE.Float32BufferAttribute(geomDef.colors!, 3));
      }
      if (geomDef.indices !== undefined) {
        geometry.setIndex(Array.from(geomDef.indices));
      }
      const nodeSkin = skinByMeshNodeId.get(node.id);
      const vertexCount = geomDef.positions.length / 3;
      const isSkinned = nodeSkin !== undefined && nodeSkin.weights.length === vertexCount;
      if (isSkinned) {
        const jointIndexById = new Map(nodeSkin.joints.map((j, idx) => [j.id, idx]));
        const skinIdx = new Uint16Array(vertexCount * 4);
        const skinWt = new Float32Array(vertexCount * 4);
        for (let v = 0; v < vertexCount; v += 1) {
          const infs = nodeSkin.weights[v]!;
          let sum = 0;
          const limit = Math.min(4, infs.length);
          for (let k = 0; k < limit; k += 1) {
            const inf = infs[k]!;
            skinIdx[v * 4 + k] = jointIndexById.get(inf.jointId) ?? 0;
            skinWt[v * 4 + k] = inf.weight;
            sum += inf.weight;
          }
          if (sum > 0 && Math.abs(sum - 1) > 1e-6) {
            for (let k = 0; k < limit; k += 1) skinWt[v * 4 + k] = skinWt[v * 4 + k]! / sum;
          }
        }
        geometry.setAttribute('skinIndex', new THREE.Uint16BufferAttribute(skinIdx, 4));
        geometry.setAttribute('skinWeight', new THREE.Float32BufferAttribute(skinWt, 4));
      }
      geometry.computeBoundingSphere();
      geometry.computeBoundingBox();
      const mat =
        (node.materialId !== undefined ? materialCache.get(node.materialId) : undefined)?.clone() ??
        new THREE.MeshStandardMaterial({ color: 0xc8d0dc, metalness: 0.1, roughness: 0.5 });
      if (hasColors) mat.vertexColors = true;
      const mesh = isSkinned ? new THREE.SkinnedMesh(geometry, mat) : new THREE.Mesh(geometry, mat);
      mesh.castShadow = true;
      mesh.receiveShadow = true;
      obj = mesh;
    } else if (node.light !== undefined) {
      const l = node.light;
      if (l.kind === 'ambient' && !matchedAmbient && primaryAmbient !== null) {
        matchedAmbient = true;
        primaryAmbient.color.setRGB(l.color[0], l.color[1], l.color[2]);
        primaryAmbient.intensity = l.intensity;
        obj = new THREE.Group();
        obj.userData.joyLightProxy = node.id;
      } else if (l.kind === 'directional' && !matchedDirectional && primaryDirectional !== null) {
        matchedDirectional = true;
        primaryDirectional.color.setRGB(l.color[0], l.color[1], l.color[2]);
        primaryDirectional.intensity = l.intensity;
        const ev = evaluated.nodes[node.id];
        const pos = ev?.translation ?? node.translation;
        primaryDirectional.position.set(pos[0], pos[1], pos[2]);
        obj = new THREE.Group();
        obj.userData.joyLightProxy = node.id;
      } else if (l.kind === 'point') {
        const pt = new THREE.PointLight(
          new THREE.Color(l.color[0], l.color[1], l.color[2]),
          l.intensity,
        );
        obj = pt;
      } else {
        obj = new THREE.Group();
      }
    } else {
      obj = new THREE.Group();
    }

    const ev = evaluated.nodes[node.id];
    const t = ev?.translation ?? node.translation;
    const r = ev?.rotationEuler ?? node.rotation;
    const s = ev?.scale ?? node.scale;
    obj.name = node.name;
    obj.userData.joyNodeId = node.id;
    obj.position.set(t[0], t[1], t[2]);
    obj.rotation.set(r[0], r[1], r[2], 'XYZ');
    obj.scale.set(s[0], s[1], s[2]);
    objectByNodeId.set(node.id, obj);
  }

  for (const mat of materialCache.values()) {
    mat.dispose();
  }

  for (const node of Object.values(sceneDoc.nodes)) {
    const obj = objectByNodeId.get(node.id)!;
    if (node.parentId !== null && objectByNodeId.has(node.parentId)) {
      objectByNodeId.get(node.parentId)!.add(obj);
    } else {
      authoringRoot.add(obj);
    }
  }

  const createdSkeletons: THREE.Skeleton[] = [];
  for (const skin of allSkins) {
    const meshObj = objectByNodeId.get(skin.meshNodeId) ?? authoringRoot;
    const evalRigJoints = evaluated.rigs[skin.meshNodeId]?.joints;
    const localBones = new Map<string, THREE.Bone>();
    const orderedBones: THREE.Bone[] = [];
    const restInverses: THREE.Matrix4[] = [];
    let hasExplicitInverses = true;
    for (const joint of skin.joints) {
      const bone = new THREE.Bone();
      bone.name = joint.id;
      bone.userData.joyJointId = joint.id;
      bone.position.set(joint.translation[0], joint.translation[1], joint.translation[2]);
      bone.rotation.set(joint.rotation[0], joint.rotation[1], joint.rotation[2], 'XYZ');
      bone.scale.set(joint.scale[0], joint.scale[1], joint.scale[2]);
      localBones.set(joint.id, bone);
      orderedBones.push(bone);
      if (joint.inverseBindMatrix !== undefined && joint.inverseBindMatrix.length === 16) {
        restInverses.push(new THREE.Matrix4().fromArray(joint.inverseBindMatrix));
      } else {
        hasExplicitInverses = false;
      }
    }
    for (const joint of skin.joints) {
      const bone = localBones.get(joint.id)!;
      if (joint.parentId === null) {
        meshObj.add(bone);
      } else {
        localBones.get(joint.parentId)?.add(bone);
      }
    }
    if (!hasExplicitInverses) {
      authoringRoot.updateMatrixWorld(true);
    }
    if (meshObj instanceof THREE.SkinnedMesh) {
      const skeleton = hasExplicitInverses
        ? new THREE.Skeleton(orderedBones, restInverses)
        : new THREE.Skeleton(orderedBones);
      meshObj.bind(skeleton, new THREE.Matrix4());
      createdSkeletons.push(skeleton);
    }
    if (evalRigJoints !== undefined) {
      for (const joint of skin.joints) {
        const js = evalRigJoints[joint.id];
        const bone = localBones.get(joint.id);
        if (js === undefined || bone === undefined) continue;
        bone.position.set(js.translation[0], js.translation[1], js.translation[2]);
        bone.rotation.set(js.rotationEuler[0], js.rotationEuler[1], js.rotationEuler[2], 'XYZ');
        bone.scale.set(js.scale[0], js.scale[1], js.scale[2]);
      }
    }
  }
  authoringRoot.updateMatrixWorld(true);
  for (const skeleton of createdSkeletons) {
    skeleton.update();
  }

  let activeCameraRig: ReturnType<typeof evaluateSceneCameraRigAtSeconds> | null = null;
  try {
    activeCameraRig = evaluateSceneCameraRigAtSeconds(sceneDoc, timeSec, {
      aspect: Math.max(0.01, aspect),
      ...(animationId === undefined ? {} : { animationId }),
    });
    if (perspectiveCamera !== null) {
      perspectiveCamera.fov = activeCameraRig.verticalFovDeg;
      perspectiveCamera.aspect = activeCameraRig.aspect;
      perspectiveCamera.near = activeCameraRig.near;
      perspectiveCamera.far = activeCameraRig.far;
      perspectiveCamera.position.set(...activeCameraRig.worldPosition);
      perspectiveCamera.rotation.set(...activeCameraRig.rotationEuler, 'XYZ');
      perspectiveCamera.updateProjectionMatrix();
      perspectiveCamera.updateMatrixWorld(true);
    }
    if (orthographicCamera !== null) {
      const halfH = (activeCameraRig.orthoHeight ?? 5) / 2;
      const halfW = halfH * activeCameraRig.aspect;
      orthographicCamera.left = -halfW;
      orthographicCamera.right = halfW;
      orthographicCamera.top = halfH;
      orthographicCamera.bottom = -halfH;
      orthographicCamera.near = activeCameraRig.near;
      orthographicCamera.far = activeCameraRig.far;
      orthographicCamera.position.set(...activeCameraRig.worldPosition);
      orthographicCamera.rotation.set(...activeCameraRig.rotationEuler, 'XYZ');
      orthographicCamera.updateProjectionMatrix();
      orthographicCamera.updateMatrixWorld(true);
    }
  } catch {
    activeCameraRig = null;
  }

  return { objectByNodeId, activeCameraRig };
}

export function buildPrimitiveSpecSummary(spec: ScenePrimitiveSpecV1 | undefined): string {
  if (spec === undefined) return 'Mesh';
  switch (spec.kind) {
    case 'cube':
      return `Cube ${spec.width}×${spec.height}×${spec.depth}`;
    case 'cylinder':
      return `Cylinder r=${spec.radiusTop}/${spec.radiusBottom}, h=${spec.height} (${spec.radialSegments} seg)`;
    case 'plane':
      return `Plane ${spec.width}×${spec.height}`;
    case 'sphere':
      return `Sphere r=${spec.radius}`;
  }
}
