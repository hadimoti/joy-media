import { compileScenePlacementTransaction, type CommandTransaction } from '@joy-media/commands';
import {
  validateSceneDocumentV1,
  type JoyProjectV1,
  type Rational,
  type SceneClipPlaybackMode,
  type SceneClipTakeV1,
  type SceneClipV1,
  type SceneDocumentV1,
  type SpikeProject,
} from '@joy-media/project-schema';
import {
  evaluateSceneClipAtRationalFrame,
  type SceneClipFrameEvaluationResult,
  type SceneClipTimingInput,
} from '@joy-media/render-ir';
import {
  AmbientLight,
  Bone,
  BufferGeometry,
  DirectionalLight,
  Float32BufferAttribute,
  Group,
  Matrix4,
  Mesh,
  MeshStandardMaterial,
  type Object3D,
  PerspectiveCamera,
  PointLight,
  Skeleton,
  SkinnedMesh,
  Uint16BufferAttribute,
} from 'three';
import type { EditorSession } from './editor-session.js';
import { upsertUniversalTimelineBinding } from './universal-placement.js';

export interface EditableSceneClipStepper {
  readonly seek: (clip: SceneClipTimingInput, frameIndex: number, frameRate: Rational) => boolean;
  readonly evaluateFrame: (
    clip: SceneClipTimingInput,
    frameIndex: number,
    frameRate: Rational,
  ) => SceneClipFrameEvaluationResult;
  readonly getObject: (id: string) => Object3D | undefined;
  readonly getJoint: (meshNodeId: string, jointId: string) => Bone | undefined;
  readonly getRoot: () => Object3D;
  readonly lastEvaluation: () => SceneClipFrameEvaluationResult | undefined;
  readonly dispose: () => void;
}

/**
 * Deterministic Three.js live scene driver stepped by rational sequence frame indices.
 * Every seek evaluates absolute rational source time without relying on prior state,
 * so out-of-order scrubbing (`t2 -> t0 -> t1`) matches forward evaluation identically.
 */
export function createEditableSceneClipStepper(
  sceneDoc: SceneDocumentV1,
  options: { readonly root?: Object3D; readonly activeCameraNodeId?: string | null } = {},
): EditableSceneClipStepper {
  if (!validateSceneDocumentV1(sceneDoc)) {
    throw new RangeError(
      `Invalid SceneDocumentV1 "${String((sceneDoc as { id?: unknown })?.id)}".`,
    );
  }

  const root = options.root ?? new Group();
  root.name = sceneDoc.id;

  const nodeObjects = new Map<string, Object3D>();
  const jointObjects = new Map<string, Bone>();
  const createdGeometries: BufferGeometry[] = [];
  const createdMaterials: MeshStandardMaterial[] = [];
  const createdSkeletons: Skeleton[] = [];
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

  const materialCache = new Map<string, MeshStandardMaterial>();
  for (const [matId, mat] of Object.entries(sceneDoc.materials)) {
    const threeMat = new MeshStandardMaterial({
      color:
        (Math.round(mat.color[0] * 255) << 16) |
        (Math.round(mat.color[1] * 255) << 8) |
        Math.round(mat.color[2] * 255),
      metalness: mat.metallicFactor ?? 0,
      roughness: mat.roughnessFactor ?? 1,
      opacity: mat.alpha ?? 1,
      transparent: (mat.alpha ?? 1) < 1 || mat.alphaMode === 'blend',
    });
    threeMat.name = mat.name ?? matId;
    materialCache.set(matId, threeMat);
    createdMaterials.push(threeMat);
  }

  const findExisting = (id: string): Object3D | undefined =>
    root.getObjectByProperty('name', id) ?? undefined;

  for (const node of Object.values(sceneDoc.nodes)) {
    let obj = options.root !== undefined ? findExisting(node.id) : undefined;
    if (obj === undefined) {
      if (node.meshId !== undefined && sceneDoc.meshes?.[node.meshId] !== undefined) {
        const geomDef = sceneDoc.meshes[node.meshId]!;
        const geometry = new BufferGeometry();
        geometry.setAttribute('position', new Float32BufferAttribute(geomDef.positions, 3));
        if (geomDef.normals !== undefined) {
          geometry.setAttribute('normal', new Float32BufferAttribute(geomDef.normals, 3));
        }
        if (geomDef.uvs !== undefined) {
          geometry.setAttribute('uv', new Float32BufferAttribute(geomDef.uvs, 2));
        }
        const hasColors =
          geomDef.colors !== undefined && geomDef.colors.length === geomDef.positions.length;
        if (hasColors) {
          geometry.setAttribute('color', new Float32BufferAttribute(geomDef.colors!, 3));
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
          geometry.setAttribute('skinIndex', new Uint16BufferAttribute(skinIdx, 4));
          geometry.setAttribute('skinWeight', new Float32BufferAttribute(skinWt, 4));
        }
        createdGeometries.push(geometry);
        const baseMat =
          node.materialId !== undefined ? materialCache.get(node.materialId) : undefined;
        let resolvedMat = baseMat;
        if (resolvedMat === undefined) {
          resolvedMat = new MeshStandardMaterial({ color: 0xffffff, vertexColors: hasColors });
          createdMaterials.push(resolvedMat);
        } else if (hasColors && !resolvedMat.vertexColors) {
          resolvedMat = resolvedMat.clone();
          resolvedMat.vertexColors = true;
          createdMaterials.push(resolvedMat);
        }
        obj = isSkinned ? new SkinnedMesh(geometry, resolvedMat) : new Mesh(geometry, resolvedMat);
      } else if (node.camera !== undefined) {
        obj = new PerspectiveCamera(
          node.camera.verticalFovDeg,
          16 / 9,
          node.camera.near,
          node.camera.far,
        );
      } else if (node.light !== undefined) {
        const colorHex =
          (Math.round(node.light.color[0] * 255) << 16) |
          (Math.round(node.light.color[1] * 255) << 8) |
          Math.round(node.light.color[2] * 255);
        if (node.light.kind === 'ambient') {
          obj = new AmbientLight(colorHex, node.light.intensity);
        } else if (node.light.kind === 'point') {
          obj = new PointLight(colorHex, node.light.intensity);
        } else {
          obj = new DirectionalLight(colorHex, node.light.intensity);
        }
      } else {
        obj = new Group();
      }
      obj.name = node.id;
      obj.userData.joyNodeId = node.id;
    }
    obj.position.set(node.translation[0], node.translation[1], node.translation[2]);
    obj.rotation.set(node.rotation[0], node.rotation[1], node.rotation[2], 'XYZ');
    obj.scale.set(node.scale[0], node.scale[1], node.scale[2]);
    nodeObjects.set(node.id, obj);
  }

  for (const node of Object.values(sceneDoc.nodes)) {
    const obj = nodeObjects.get(node.id)!;
    if (node.parentId === null) {
      if (obj.parent !== root) root.add(obj);
    } else {
      const parentObj = nodeObjects.get(node.parentId);
      if (parentObj !== undefined && obj.parent !== parentObj) parentObj.add(obj);
    }
  }

  for (const skin of allSkins) {
    const meshObj = nodeObjects.get(skin.meshNodeId) ?? root;
    const localBones = new Map<string, Bone>();
    const orderedBones: Bone[] = [];
    const boneInverses: Matrix4[] = [];
    let hasExplicitInverses = true;
    for (const joint of skin.joints) {
      const bone = new Bone();
      bone.name = joint.id;
      bone.userData.joyJointId = joint.id;
      bone.position.set(joint.translation[0], joint.translation[1], joint.translation[2]);
      bone.rotation.set(joint.rotation[0], joint.rotation[1], joint.rotation[2], 'XYZ');
      bone.scale.set(joint.scale[0], joint.scale[1], joint.scale[2]);
      localBones.set(joint.id, bone);
      orderedBones.push(bone);
      if (joint.inverseBindMatrix !== undefined && joint.inverseBindMatrix.length === 16) {
        boneInverses.push(new Matrix4().fromArray(joint.inverseBindMatrix));
      } else {
        hasExplicitInverses = false;
      }
      jointObjects.set(`${skin.meshNodeId}::${joint.id}`, bone);
    }
    for (const joint of skin.joints) {
      const bone = localBones.get(joint.id)!;
      if (joint.parentId === null) {
        meshObj.add(bone);
      } else {
        localBones.get(joint.parentId)?.add(bone);
      }
    }
    if (meshObj instanceof SkinnedMesh) {
      if (!hasExplicitInverses) {
        root.updateMatrixWorld(true);
      }
      const skeleton = hasExplicitInverses
        ? new Skeleton(orderedBones, boneInverses)
        : new Skeleton(orderedBones);
      meshObj.bind(skeleton, new Matrix4());
      createdSkeletons.push(skeleton);
    }
  }

  root.updateMatrixWorld(true);
  for (const skeleton of createdSkeletons) {
    skeleton.update();
  }
  let lastResult: SceneClipFrameEvaluationResult | undefined;

  const applyEvaluation = (result: SceneClipFrameEvaluationResult): boolean => {
    if (!result.timing.active || result.evaluated === null) return false;
    lastResult = result;
    for (const [nodeId, nodeState] of Object.entries(result.evaluated.nodes)) {
      const obj = nodeObjects.get(nodeId);
      if (obj === undefined) continue;
      obj.position.set(
        nodeState.translation[0],
        nodeState.translation[1],
        nodeState.translation[2],
      );
      obj.rotation.set(
        nodeState.rotationEuler[0],
        nodeState.rotationEuler[1],
        nodeState.rotationEuler[2],
        'XYZ',
      );
      obj.scale.set(nodeState.scale[0], nodeState.scale[1], nodeState.scale[2]);
    }
    for (const [meshNodeId, rig] of Object.entries(result.evaluated.rigs)) {
      for (const [jointId, jointState] of Object.entries(rig.joints)) {
        const bone = jointObjects.get(`${meshNodeId}::${jointId}`);
        if (bone === undefined) continue;
        bone.position.set(
          jointState.translation[0],
          jointState.translation[1],
          jointState.translation[2],
        );
        bone.rotation.set(
          jointState.rotationEuler[0],
          jointState.rotationEuler[1],
          jointState.rotationEuler[2],
          'XYZ',
        );
        bone.scale.set(jointState.scale[0], jointState.scale[1], jointState.scale[2]);
      }
    }
    root.updateMatrixWorld(true);
    for (const skeleton of createdSkeletons) {
      skeleton.update();
    }
    return true;
  };

  return {
    seek(clip, frameIndex, frameRate): boolean {
      const result = evaluateSceneClipAtRationalFrame(sceneDoc, clip, frameIndex, frameRate, {
        ...(options.activeCameraNodeId === undefined
          ? {}
          : { activeCameraNodeId: options.activeCameraNodeId }),
      });
      return applyEvaluation(result);
    },
    evaluateFrame(clip, frameIndex, frameRate): SceneClipFrameEvaluationResult {
      const result = evaluateSceneClipAtRationalFrame(sceneDoc, clip, frameIndex, frameRate, {
        ...(options.activeCameraNodeId === undefined
          ? {}
          : { activeCameraNodeId: options.activeCameraNodeId }),
      });
      applyEvaluation(result);
      return result;
    },
    getObject: (id) => nodeObjects.get(id),
    getJoint: (meshNodeId, jointId) => jointObjects.get(`${meshNodeId}::${jointId}`),
    getRoot: () => root,
    lastEvaluation: () => lastResult,
    dispose(): void {
      for (const skeleton of createdSkeletons) skeleton.dispose();
      for (const geometry of createdGeometries) geometry.dispose();
      for (const material of createdMaterials) material.dispose();
      nodeObjects.clear();
      jointObjects.clear();
    },
  };
}

export interface EditableSceneClipInsertionInput {
  readonly timeline: SpikeProject;
  readonly project: JoyProjectV1;
  readonly scene: SceneDocumentV1;
  readonly playheadUs: number;
  readonly token: string;
  readonly targetTrack?: string;
  readonly durationUs?: number;
  readonly sourceInUs?: number;
  readonly playbackMode?: SceneClipPlaybackMode;
  readonly loopDurationUs?: number;
  readonly activeCameraNodeId?: string;
  readonly linkedClipId?: string;
  readonly take?: SceneClipTakeV1;
}

export interface EditableSceneClipInsertion {
  readonly label: string;
  readonly clipId: string;
  readonly objectId: string;
  readonly assetId: string;
  readonly trackId: string;
  readonly sceneClip: SceneClipV1;
  readonly timeline: CommandTransaction;
  readonly project: JoyProjectV1;
}

export function buildEditableSceneClipInsertion(
  input: EditableSceneClipInsertionInput,
): EditableSceneClipInsertion {
  if (!validateSceneDocumentV1(input.scene)) {
    throw new RangeError('Cannot attach an invalid SceneDocumentV1 to the timeline.');
  }
  const composition = input.timeline.compositions[input.timeline.rootCompositionId];
  if (composition === undefined || composition.durationUs <= 0) {
    throw new Error('The main timeline is unavailable.');
  }
  const startUs = Math.min(Math.max(0, input.playheadUs), Math.max(0, composition.durationUs - 1));
  const durationUs = input.durationUs ?? Math.min(5_000_000, composition.durationUs - startUs);
  const compiled = compileScenePlacementTransaction({
    timeline: input.timeline,
    project: input.project,
    scene: input.scene,
    targetTrack: input.targetTrack ?? 'new-visual-track',
    startUs,
    durationUs,
    sourceInUs: input.sourceInUs ?? 0,
    token: input.token,
    ...(input.playbackMode === undefined ? {} : { playbackMode: input.playbackMode }),
    ...(input.loopDurationUs === undefined ? {} : { loopDurationUs: input.loopDurationUs }),
    ...(input.activeCameraNodeId === undefined
      ? {}
      : { activeCameraNodeId: input.activeCameraNodeId }),
    ...(input.linkedClipId === undefined ? {} : { linkedClipId: input.linkedClipId }),
    ...(input.take === undefined ? {} : { take: input.take }),
  });

  return {
    label: compiled.label,
    clipId: compiled.clipId,
    objectId: compiled.objectId,
    assetId: compiled.assetId,
    trackId: compiled.trackId,
    sceneClip: compiled.sceneClip,
    timeline: compiled.timeline,
    project: compiled.project,
  };
}

type SceneSession = Pick<EditorSession, 'timelineProject' | 'visualProject' | 'dispatchCompound'>;

export function addEditableSceneClipWithUndo(
  session: SceneSession,
  options: Omit<EditableSceneClipInsertionInput, 'timeline' | 'project'>,
): EditableSceneClipInsertion {
  const expectedVisualProject = session.visualProject;
  const insertion = buildEditableSceneClipInsertion({
    ...options,
    timeline: session.timelineProject,
    project: expectedVisualProject,
  });
  session.dispatchCompound(insertion.label, {
    expectedVisualProject,
    timeline: insertion.timeline,
    document: insertion.project,
  });
  return insertion;
}

export function mutateEditableSceneDocumentWithUndo(
  session: SceneSession,
  options: {
    readonly sceneId: string;
    readonly label: string;
    readonly mutate: (current: SceneDocumentV1) => SceneDocumentV1;
  },
): SceneDocumentV1 {
  const expectedVisualProject = session.visualProject;
  const existing = expectedVisualProject.sceneDocuments?.[options.sceneId];
  if (existing === undefined) {
    throw new Error(`Editable SceneDocumentV1 "${options.sceneId}" was not found.`);
  }
  const cloned = structuredClone(existing);
  const nextScene = options.mutate(cloned);
  if (!validateSceneDocumentV1(nextScene) || nextScene.id !== options.sceneId) {
    throw new RangeError(
      `Scene mutation for "${options.sceneId}" produced an invalid SceneDocumentV1.`,
    );
  }
  const nextProject: JoyProjectV1 = {
    ...expectedVisualProject,
    updatedAt: new Date().toISOString(),
    sceneDocuments: {
      ...expectedVisualProject.sceneDocuments,
      [options.sceneId]: nextScene,
    },
  };
  session.dispatchCompound(options.label, {
    expectedVisualProject,
    document: nextProject,
  });
  return nextScene;
}

export function updateLinkedSceneClipWithUndo(
  session: SceneSession,
  options: {
    readonly clipId: string;
    readonly label: string;
    readonly patch: {
      readonly startUs?: number;
      readonly durationUs?: number;
      readonly sourceInUs?: number;
      readonly playbackMode?: SceneClipPlaybackMode;
      readonly loopDurationUs?: number;
      readonly activeCameraNodeId?: string;
    };
  },
): SceneClipV1 {
  const expectedVisualProject = session.visualProject;
  const current = expectedVisualProject.sceneClips?.[options.clipId];
  if (current === undefined) {
    throw new Error(`SceneClip "${options.clipId}" was not found.`);
  }
  const composition = session.timelineProject.compositions[current.compositionId];
  const track = composition?.tracks.find((t) => t.id === current.trackId);
  const timelineClip = track?.clips.find((c) => c.id === options.clipId);
  if (composition === undefined || track === undefined || timelineClip === undefined) {
    throw new Error(
      `Timeline clip "${options.clipId}" was not found in composition "${current.compositionId}".`,
    );
  }

  const nextStartUs = options.patch.startUs ?? timelineClip.startUs;
  const nextDurationUs = options.patch.durationUs ?? timelineClip.durationUs;
  const nextSourceInUs =
    options.patch.sourceInUs ??
    (timelineClip.kind === 'video' ? timelineClip.sourceInUs : current.sourceInUs);
  const commands: CommandTransaction['commands'][number][] = [];

  if (nextStartUs !== timelineClip.startUs) {
    commands.push({
      type: 'timeline.moveClip',
      payload: {
        compositionId: current.compositionId,
        trackId: current.trackId,
        clipId: current.id,
        newStartUs: nextStartUs,
      },
    });
  }
  if (nextDurationUs !== timelineClip.durationUs) {
    commands.push({
      type: 'timeline.trimClipEnd',
      payload: {
        compositionId: current.compositionId,
        trackId: current.trackId,
        clipId: current.id,
        newEndUs: nextStartUs + nextDurationUs,
      },
    });
  }

  const nextSceneClip: SceneClipV1 = {
    ...current,
    startUs: nextStartUs,
    durationUs: nextDurationUs,
    sourceInUs: nextSourceInUs,
    ...(options.patch.playbackMode !== undefined
      ? { playbackMode: options.patch.playbackMode }
      : current.playbackMode !== undefined
        ? { playbackMode: current.playbackMode }
        : {}),
    ...(options.patch.loopDurationUs !== undefined
      ? { loopDurationUs: options.patch.loopDurationUs }
      : current.loopDurationUs !== undefined
        ? { loopDurationUs: current.loopDurationUs }
        : {}),
    ...(options.patch.activeCameraNodeId !== undefined
      ? { activeCameraNodeId: options.patch.activeCameraNodeId }
      : current.activeCameraNodeId !== undefined
        ? { activeCameraNodeId: current.activeCameraNodeId }
        : {}),
  };

  const universalItem = expectedVisualProject.universalTimeline?.items.find(
    (i) => i.id === current.id,
  );
  const nextProjectWithClip: JoyProjectV1 = {
    ...expectedVisualProject,
    updatedAt: new Date().toISOString(),
    sceneClips: {
      ...expectedVisualProject.sceneClips,
      [current.id]: nextSceneClip,
    },
  };
  const nextProject =
    universalItem === undefined
      ? nextProjectWithClip
      : upsertUniversalTimelineBinding(nextProjectWithClip, {
          ...universalItem,
          startUs: nextStartUs,
          durationUs: nextDurationUs,
          sourceInUs: nextSourceInUs,
        });

  session.dispatchCompound(options.label, {
    expectedVisualProject,
    document: nextProject,
    ...(commands.length > 0 ? { timeline: { label: options.label, commands } } : {}),
  });
  return nextSceneClip;
}
