import {
  buildCanonicalBipedMotionClip,
  computeBipedInverseBindMatrices,
  computeBipedJointWorldMatrices,
  invertJointMat4,
  validateBipedRigsV1,
  validateSceneClipV1,
  type BipedJointV1,
  type BipedRigV1,
  type SceneAnimationClipV1,
  type SceneAnimationInterpolationV1,
  type SceneClipPlaybackMode,
  type SceneClipV1,
  type SceneMeshGeometryV1,
  type SceneVector3,
} from '@joy-media/project-schema';

export type BipedMotionClipKind = 'walk' | 'idle' | 'gesture';

export interface BipedJointTransformEdit {
  readonly translation?: SceneVector3;
  readonly rotation?: SceneVector3;
  readonly scale?: SceneVector3;
}

export interface DeformedBipedMeshResult {
  readonly positions: readonly number[];
  readonly normals: readonly number[];
  readonly vertexCount: number;
}

/**
 * Update skeleton rest pose (`translation`, `rotation`, `scale`) on specified joints.
 * When `rebindInverseBind` is true, inverse-bind matrices are recomputed at the new rest pose;
 * when false (default), existing inverse-bind matrices are preserved so rest edits immediately deform bound skin.
 */
export function updateBipedRestPose(
  rig: BipedRigV1,
  jointEdits: Readonly<Record<string, BipedJointTransformEdit>>,
  options: {
    readonly rebindInverseBind?: boolean;
    readonly nodes?: Readonly<Record<string, unknown>>;
  } = {},
): BipedRigV1 {
  const originalIbms = computeBipedInverseBindMatrices(rig.joints);
  const editedJoints: BipedJointV1[] = rig.joints.map((joint) => {
    const edit = jointEdits[joint.id];
    const baseIbm = joint.inverseBindMatrix ?? originalIbms.get(joint.id)!;
    if (edit === undefined) {
      return options.rebindInverseBind === true
        ? { ...joint }
        : { ...joint, inverseBindMatrix: baseIbm };
    }
    return {
      ...joint,
      translation: edit.translation ? [...edit.translation] : joint.translation,
      rotation: edit.rotation ? [...edit.rotation] : joint.rotation,
      scale: edit.scale ? [...edit.scale] : joint.scale,
      ...(options.rebindInverseBind === true ? {} : { inverseBindMatrix: baseIbm }),
    };
  });

  const finalJoints: BipedJointV1[] =
    options.rebindInverseBind === true
      ? (() => {
          const rebound = computeBipedInverseBindMatrices(editedJoints);
          return editedJoints.map((j) => ({ ...j, inverseBindMatrix: rebound.get(j.id)! }));
        })()
      : editedJoints;

  const updated: BipedRigV1 = { ...rig, joints: finalJoints };
  if (options.nodes !== undefined && !validateBipedRigsV1([updated], options.nodes)) {
    throw new RangeError('Edited biped rest pose failed rig validation.');
  }
  return updated;
}

/**
 * Compute posed mesh-local joint world matrices by applying per-joint local overrides on top of rest transforms.
 */
export function computePosedBipedWorldMatrices(
  rig: BipedRigV1,
  poseOverrides: Readonly<Record<string, BipedJointTransformEdit>> = {},
): Map<string, Float64Array> {
  return computeBipedJointWorldMatrices(
    rig.joints.map((joint) => {
      const ov = poseOverrides[joint.id];
      if (ov === undefined) return joint;
      return {
        id: joint.id,
        parentId: joint.parentId,
        translation: ov.translation ?? joint.translation,
        rotation: ov.rotation ?? joint.rotation,
        scale: ov.scale ?? joint.scale,
      };
    }),
  );
}

/**
 * Evaluate Linear Blend Skinning (LBS) over a rigged mesh given posed mesh-local joint world matrices.
 */
export function deformBipedMeshLbs(
  mesh: Pick<SceneMeshGeometryV1, 'positions' | 'normals'>,
  rig: BipedRigV1,
  posedJointWorldMatrices: ReadonlyMap<string, Float64Array>,
): DeformedBipedMeshResult {
  const vertexCount = mesh.positions.length / 3;
  if (rig.weights.length !== vertexCount) {
    throw new RangeError(
      `Rig weight count (${rig.weights.length}) does not match mesh vertex count (${vertexCount}).`,
    );
  }
  const restWorld = computeBipedJointWorldMatrices(rig.joints);
  const skinMats = new Map<string, Float64Array>();
  for (const joint of rig.joints) {
    const ibm =
      joint.inverseBindMatrix !== undefined && joint.inverseBindMatrix.length === 16
        ? new Float64Array(joint.inverseBindMatrix)
        : invertJointMat4(restWorld.get(joint.id)!);
    const pw = posedJointWorldMatrices.get(joint.id) ?? restWorld.get(joint.id)!;
    const mat = new Float64Array(16);
    for (let col = 0; col < 4; col += 1) {
      for (let row = 0; row < 4; row += 1) {
        mat[col * 4 + row] =
          pw[0 * 4 + row]! * ibm[col * 4 + 0]! +
          pw[1 * 4 + row]! * ibm[col * 4 + 1]! +
          pw[2 * 4 + row]! * ibm[col * 4 + 2]! +
          pw[3 * 4 + row]! * ibm[col * 4 + 3]!;
      }
    }
    skinMats.set(joint.id, mat);
  }

  const outPos = new Array<number>(mesh.positions.length);
  const hasNormals = mesh.normals !== undefined && mesh.normals.length === mesh.positions.length;
  const outNorm = hasNormals ? new Array<number>(mesh.positions.length) : [];

  for (let v = 0; v < vertexCount; v += 1) {
    const vo = v * 3;
    const px = mesh.positions[vo]!;
    const py = mesh.positions[vo + 1]!;
    const pz = mesh.positions[vo + 2]!;
    const nx = hasNormals ? mesh.normals![vo]! : 0;
    const ny = hasNormals ? mesh.normals![vo + 1]! : 1;
    const nz = hasNormals ? mesh.normals![vo + 2]! : 0;

    let dx = 0,
      dy = 0,
      dz = 0;
    let dnx = 0,
      dny = 0,
      dnz = 0;
    for (const inf of rig.weights[v]!) {
      const m = skinMats.get(inf.jointId);
      if (m === undefined) continue;
      const w = inf.weight;
      dx += w * (m[0]! * px + m[4]! * py + m[8]! * pz + m[12]!);
      dy += w * (m[1]! * px + m[5]! * py + m[9]! * pz + m[13]!);
      dz += w * (m[2]! * px + m[6]! * py + m[10]! * pz + m[14]!);
      if (hasNormals) {
        dnx += w * (m[0]! * nx + m[4]! * ny + m[8]! * nz);
        dny += w * (m[1]! * nx + m[5]! * ny + m[9]! * nz);
        dnz += w * (m[2]! * nx + m[6]! * ny + m[10]! * nz);
      }
    }
    outPos[vo] = dx;
    outPos[vo + 1] = dy;
    outPos[vo + 2] = dz;
    if (hasNormals) {
      const nLen = Math.hypot(dnx, dny, dnz) || 1;
      outNorm[vo] = dnx / nLen;
      outNorm[vo + 1] = dny / nLen;
      outNorm[vo + 2] = dnz / nLen;
    }
  }

  return { positions: outPos, normals: outNorm, vertexCount };
}

/**
 * Build a deterministic, retargetable biped skeletal animation clip (`walk`, `idle`, `gesture`)
 * with 5+ keyframes per active joint and selectable interpolation mode.
 */
export function buildBipedMotionClip(
  kind: BipedMotionClipKind,
  options: {
    readonly id?: string;
    readonly name?: string;
    readonly durationSec?: number;
    readonly interpolation?: SceneAnimationInterpolationV1;
    readonly rig?: BipedRigV1;
  } = {},
): SceneAnimationClipV1 {
  return buildCanonicalBipedMotionClip(kind, options);
}

export function setSceneAnimationInterpolation(
  clip: SceneAnimationClipV1,
  interpolation: SceneAnimationInterpolationV1,
): SceneAnimationClipV1 {
  return {
    ...clip,
    tracks: clip.tracks.map((track) => ({ ...track, interpolation })),
  };
}

export function updateSceneAnimationTrackKeys(
  clip: SceneAnimationClipV1,
  targetKind: 'node' | 'joint',
  targetId: string,
  property: 'translation' | 'rotation' | 'scale',
  timesSec: readonly number[],
  values: readonly number[],
  interpolation?: SceneAnimationInterpolationV1,
): SceneAnimationClipV1 {
  if (timesSec.length === 0 || values.length !== timesSec.length * 3) {
    throw new RangeError('Invalid animation keyframe timesSec/values lengths.');
  }
  let replaced = false;
  const tracks = clip.tracks.map((track) => {
    if (
      track.targetKind === targetKind &&
      track.targetId === targetId &&
      track.property === property
    ) {
      replaced = true;
      return {
        ...track,
        ...(interpolation === undefined ? {} : { interpolation }),
        timesSec: [...timesSec],
        values: [...values],
      };
    }
    return track;
  });
  if (!replaced) {
    tracks.push({
      targetKind,
      targetId,
      property,
      ...(interpolation === undefined ? {} : { interpolation }),
      timesSec: [...timesSec],
      values: [...values],
    });
  }
  const maxKeyTime = timesSec[timesSec.length - 1]!;
  return {
    ...clip,
    durationSec: Math.max(clip.durationSec, maxKeyTime),
    tracks,
  };
}

export function retimeSceneClip(
  clip: SceneClipV1,
  updates: {
    readonly startUs?: number;
    readonly durationUs?: number;
    readonly sourceInUs?: number;
    readonly playbackRate?: number;
    readonly reversed?: boolean;
    readonly playbackMode?: SceneClipPlaybackMode;
    readonly loopDurationUs?: number;
  },
): SceneClipV1 {
  const next: SceneClipV1 = {
    ...clip,
    ...(updates.startUs === undefined ? {} : { startUs: updates.startUs }),
    ...(updates.durationUs === undefined ? {} : { durationUs: updates.durationUs }),
    ...(updates.sourceInUs === undefined ? {} : { sourceInUs: updates.sourceInUs }),
    ...(updates.playbackRate === undefined ? {} : { playbackRate: updates.playbackRate }),
    ...(updates.reversed === undefined ? {} : { reversed: updates.reversed }),
    ...(updates.playbackMode === undefined ? {} : { playbackMode: updates.playbackMode }),
    ...(updates.loopDurationUs === undefined ? {} : { loopDurationUs: updates.loopDurationUs }),
  };
  if (!validateSceneClipV1(next, next.id)) {
    throw new RangeError(`Retimed SceneClipV1 "${next.id}" failed validation.`);
  }
  return next;
}
