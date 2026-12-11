import { describe, expect, it } from 'vitest';
import type { VisualObjectTransformV1, VisualObjectV1 } from '@joy-media/project-schema';
import { composeTransforms, parentChain, resolveWorldTransform } from './parenting.js';
import {
  BIPED_HUMANOID_BONE_IDS,
  buildConsentedHumanoidRigFromRgba,
  exportSceneDocumentToGlb,
  importGlbToSceneDocument,
  validateBipedRigsV1,
  validateSceneDocumentV1,
} from '@joy-media/project-schema';
import type { BipedJointRole, BipedRigV1, SceneClipV1 } from '@joy-media/project-schema';
import {
  buildBipedMotionClip,
  computePosedBipedWorldMatrices,
  deformBipedMeshLbs,
  rebalanceJointWeights,
  retimeSceneClip,
  setBipedVertexWeights,
  setSceneAnimationInterpolation,
  updateBipedRestPose,
  updateSceneAnimationTrackKeys,
} from './index.js';

const t = (over: Partial<VisualObjectTransformV1> = {}): VisualObjectTransformV1 => ({
  x: 0,
  y: 0,
  scaleX: 1,
  scaleY: 1,
  rotationDeg: 0,
  opacity: 1,
  crop: { left: 0, top: 0, right: 0, bottom: 0 },
  ...over,
});

const obj = (
  id: string,
  transform: VisualObjectTransformV1,
  parentId?: string,
): VisualObjectV1 => ({
  id,
  kind: 'null',
  transform,
  ...(parentId === undefined ? {} : { parentId }),
});

describe('composeTransforms', () => {
  it('adds parent translation to the child position', () => {
    const world = composeTransforms(t({ x: 100, y: 50 }), t({ x: 10, y: 20 }));
    expect(world).toMatchObject({ x: 110, y: 70 });
  });

  it('multiplies scale and scales the child offset by the parent scale', () => {
    const world = composeTransforms(t({ scaleX: 2, scaleY: 3 }), t({ x: 10, y: 10, scaleX: 1.5 }));
    expect(world.x).toBeCloseTo(20, 6);
    expect(world.y).toBeCloseTo(30, 6);
    expect(world.scaleX).toBeCloseTo(3, 6);
    expect(world.scaleY).toBeCloseTo(3, 6);
  });

  it('rotates the child offset by the parent rotation and sums the angles', () => {
    const world = composeTransforms(t({ rotationDeg: 90 }), t({ x: 10, y: 0, rotationDeg: 5 }));
    expect(world.x).toBeCloseTo(0, 6);
    expect(world.y).toBeCloseTo(10, 6);
    expect(world.rotationDeg).toBe(95);
  });

  it('multiplies opacity down the chain and keeps the child crop', () => {
    const world = composeTransforms(
      t({ opacity: 0.5 }),
      t({ opacity: 0.5, crop: { left: 3, top: 0, right: 0, bottom: 0 } }),
    );
    expect(world.opacity).toBe(0.25);
    expect(world.crop.left).toBe(3);
  });
});

describe('resolveWorldTransform', () => {
  const identity = (object: VisualObjectV1): VisualObjectTransformV1 => object.transform;

  it('returns the local transform for a root object', () => {
    const objects = { root: obj('root', t({ x: 5 })) };
    expect(resolveWorldTransform('root', objects, 0, identity).x).toBe(5);
  });

  it('inherits a null controller parent through the chain', () => {
    const objects = {
      controller: obj('controller', t({ x: 100 })),
      child: obj('child', t({ x: 10 }), 'controller'),
    };
    expect(resolveWorldTransform('child', objects, 0, identity).x).toBe(110);
  });

  it('composes a two-level grandparent chain', () => {
    const objects = {
      grandparent: obj('grandparent', t({ x: 1000 })),
      parent: obj('parent', t({ x: 100 }), 'grandparent'),
      child: obj('child', t({ x: 10 }), 'parent'),
    };
    expect(resolveWorldTransform('child', objects, 0, identity).x).toBe(1110);
  });

  it('breaks a cycle instead of looping forever', () => {
    const objects = {
      a: obj('a', t({ x: 1 }), 'b'),
      b: obj('b', t({ x: 2 }), 'a'),
    };
    // Chain from 'a' stops when it revisits, so evaluation terminates.
    expect(parentChain('a', objects).length).toBeLessThanOrEqual(2);
    expect(() => resolveWorldTransform('a', objects, 0, identity)).not.toThrow();
  });
});

describe('setBipedVertexWeights', () => {
  const hierarchy: [BipedJointRole, BipedJointRole | null][] = [
    ['hips', null],
    ['spine', 'hips'],
    ['head', 'spine'],
    ['leftUpperArm', 'spine'],
    ['leftLowerArm', 'leftUpperArm'],
    ['leftHand', 'leftLowerArm'],
    ['rightUpperArm', 'spine'],
    ['rightLowerArm', 'rightUpperArm'],
    ['rightHand', 'rightLowerArm'],
    ['leftUpperLeg', 'hips'],
    ['leftLowerLeg', 'leftUpperLeg'],
    ['leftFoot', 'leftLowerLeg'],
    ['rightUpperLeg', 'hips'],
    ['rightLowerLeg', 'rightUpperLeg'],
    ['rightFoot', 'rightLowerLeg'],
  ];
  const rig: BipedRigV1 = {
    version: 1,
    meshNodeId: 'mesh',
    joints: hierarchy.map(([role, parentId]) => ({
      id: role,
      role,
      parentId,
      translation: [0, 0, 0],
      rotation: [0, 0, 0],
      scale: [1, 1, 1],
    })),
    weights: [[{ jointId: 'hips', weight: 1 }], [{ jointId: 'head', weight: 1 }]],
  };
  const nodes = { mesh: { model: 'synthetic' } };

  it('normalizes a replacement while preserving the input and other vertices', () => {
    const edited = setBipedVertexWeights(rig, 0, [
      { jointId: 'hips', weight: 3 },
      { jointId: 'spine', weight: 1 },
    ]);
    expect(edited.weights[0]).toEqual([
      { jointId: 'hips', weight: 0.75 },
      { jointId: 'spine', weight: 0.25 },
    ]);
    expect(edited.weights[1]).toEqual(rig.weights[1]);
    expect(rig.weights[0]).toEqual([{ jointId: 'hips', weight: 1 }]);
    expect(validateBipedRigsV1([edited], nodes)).toBe(true);
  });

  it('handles large finite values without overflow', () => {
    const edited = setBipedVertexWeights(rig, 0, [
      { jointId: 'hips', weight: Number.MAX_VALUE },
      { jointId: 'spine', weight: Number.MAX_VALUE },
    ]);
    expect(edited.weights[0]?.map((entry) => entry.weight)).toEqual([0.5, 0.5]);
    expect(validateBipedRigsV1([edited], nodes)).toBe(true);
  });

  it('rejects invalid indices and influences without changing the rig', () => {
    for (const index of [-1, 2, 0.5, NaN]) {
      expect(() => setBipedVertexWeights(rig, index, [{ jointId: 'hips', weight: 1 }])).toThrow();
    }
    for (const entries of [
      [],
      [{ jointId: 'missing', weight: 1 }],
      [
        { jointId: 'hips', weight: 1 },
        { jointId: 'hips', weight: 1 },
      ],
      [{ jointId: 'hips', weight: 0 }],
      [{ jointId: 'hips', weight: Infinity }],
      [{ jointId: 'hips', weight: NaN }],
      [
        { jointId: 'hips', weight: Number.MAX_VALUE },
        { jointId: 'spine', weight: Number.MIN_VALUE },
      ],
      hierarchy.slice(0, 5).map(([jointId]) => ({ jointId, weight: 1 })),
    ])
      expect(() => setBipedVertexWeights(rig, 0, entries)).toThrow();
    expect(rig.weights[0]).toEqual([{ jointId: 'hips', weight: 1 }]);
  });
});

describe('biped humanoid LBS deformation, rest pose editing & retargetable clips (OF-126, JOY-36)', () => {
  function syntheticCharacterPng(width = 48, height = 72): Uint8Array {
    const rgba = new Uint8Array(width * height * 4);
    for (let y = 6; y < 68; y += 1) {
      for (let x = 14; x < 34; x += 1) {
        const o = (y * width + x) * 4;
        rgba[o] = y < 22 ? 225 : 40;
        rgba[o + 1] = y < 22 ? 185 : 110;
        rgba[o + 2] = y < 22 ? 160 : 210;
        rgba[o + 3] = 255;
      }
    }
    return rgba;
  }

  it('deforms shoulder, elbow, and knee vertices cleanly across 3 poses after weight correction and GLB round-trip', () => {
    const built = buildConsentedHumanoidRigFromRgba({
      width: 48,
      height: 72,
      rgba: syntheticCharacterPng(),
      alphaThreshold: 128,
      sourceAssetId: 'hero-png',
      consent: { imageConsentGranted: true, consentScope: 'local-offline-character-rig' },
    });
    const baseScene = built.scene;
    const baseRig = baseScene.rigs![0]!;
    const mesh = baseScene.meshes![built.meshId]!;
    expect(baseRig.joints.map((j) => j.id)).toEqual([...BIPED_HUMANOID_BONE_IDS]);

    // Find a vertex primarily influenced by leftElbow and correct its joint weights via rebalanceJointWeights
    const elbowVertexIdx = baseRig.weights.findIndex((w) =>
      w.some((inf) => inf.jointId === 'leftElbow'),
    );
    expect(elbowVertexIdx).toBeGreaterThanOrEqual(0);
    const reweightedRig = rebalanceJointWeights(baseRig, elbowVertexIdx, 'leftShoulder', 0.65);
    const weightSum = reweightedRig.weights[elbowVertexIdx]!.reduce((s, e) => s + e.weight, 0);
    expect(weightSum).toBeCloseTo(1, 6);

    const editedScene = { ...baseScene, rigs: [reweightedRig] };
    expect(validateSceneDocumentV1(editedScene)).toBe(true);
    const reopened = importGlbToSceneDocument(exportSceneDocumentToGlb(editedScene)).scene;
    const reopenedRig = reopened.rigs![0]!;
    const reopenedMesh = reopened.meshes![built.meshId]!;

    // Compare LBS deformation across 3 distinct poses: rest, arm-raised (shoulder+elbow), stride (knee+shoulder)
    const pose1 = deformBipedMeshLbs(
      reopenedMesh,
      reopenedRig,
      computePosedBipedWorldMatrices(reopenedRig, {}),
    );
    const pose2 = deformBipedMeshLbs(
      reopenedMesh,
      reopenedRig,
      computePosedBipedWorldMatrices(reopenedRig, {
        leftShoulder: { rotation: [0, 0, 0.9] },
        leftElbow: { rotation: [0, 0, 0.8] },
      }),
    );
    const pose3 = deformBipedMeshLbs(
      reopenedMesh,
      reopenedRig,
      computePosedBipedWorldMatrices(reopenedRig, {
        leftShoulder: { rotation: [0.5, 0, -0.3] },
        leftElbow: { rotation: [0.3, 0, 0.4] },
        leftKnee: { rotation: [-0.85, 0, 0] },
      }),
    );
    const diff12 = pose2.positions.reduce(
      (acc, v, i) => acc + Math.abs(v - pose1.positions[i]!),
      0,
    );
    const diff23 = pose3.positions.reduce(
      (acc, v, i) => acc + Math.abs(v - pose2.positions[i]!),
      0,
    );
    expect(diff12).toBeGreaterThan(10);
    expect(diff23).toBeGreaterThan(10);

    // Weight correction changes the deformed vertex position for the edited vertex
    const origPose2 = deformBipedMeshLbs(
      mesh,
      baseRig,
      computePosedBipedWorldMatrices(baseRig, {
        leftShoulder: { rotation: [0, 0, 0.9] },
        leftElbow: { rotation: [0, 0, 0.8] },
      }),
    );
    const vxDelta = Math.hypot(
      pose2.positions[elbowVertexIdx * 3]! - origPose2.positions[elbowVertexIdx * 3]!,
      pose2.positions[elbowVertexIdx * 3 + 1]! - origPose2.positions[elbowVertexIdx * 3 + 1]!,
      pose2.positions[elbowVertexIdx * 3 + 2]! - origPose2.positions[elbowVertexIdx * 3 + 2]!,
    );
    expect(vxDelta).toBeGreaterThan(1e-3);
  });

  it('edits rest pose, two joint weights, animation keys, interpolation, and clip retiming cleanly (JOY-36)', () => {
    const built = buildConsentedHumanoidRigFromRgba({
      width: 48,
      height: 72,
      rgba: syntheticCharacterPng(),
      alphaThreshold: 128,
      sourceAssetId: 'joy36-png',
      consent: { imageConsentGranted: true, consentScope: 'local-offline-character-rig' },
    });
    let rig = built.scene.rigs![0]!;
    const mesh = built.scene.meshes![built.meshId]!;

    // 1. Change skeleton rest pose (both rebind=false immediate shift and rebind=true inverse-bind update)
    const restShifted = updateBipedRestPose(rig, {
      leftShoulder: { translation: [0.28, 0.26, 0], rotation: [0, 0, 0.25] },
    });
    const shiftedLbs = deformBipedMeshLbs(
      mesh,
      restShifted,
      computePosedBipedWorldMatrices(restShifted),
    );
    const baseLbs = deformBipedMeshLbs(mesh, rig, computePosedBipedWorldMatrices(rig));
    expect(shiftedLbs.positions).not.toEqual(baseLbs.positions);

    const restRebound = updateBipedRestPose(
      rig,
      { leftShoulder: { translation: [0.28, 0.26, 0] } },
      { rebindInverseBind: true, nodes: built.scene.nodes },
    );
    expect(restRebound.joints.find((j) => j.id === 'leftShoulder')?.inverseBindMatrix).not.toEqual(
      rig.joints.find((j) => j.id === 'leftShoulder')?.inverseBindMatrix,
    );

    // 2. Edit two distinct joint weights while preserving exact sum === 1
    const vArm = restShifted.weights.findIndex((w) => w.some((inf) => inf.jointId === 'leftElbow'));
    const vLeg = restShifted.weights.findIndex((w) => w.some((inf) => inf.jointId === 'leftKnee'));
    rig = rebalanceJointWeights(restShifted, vArm, 'leftElbow', 0.72);
    rig = rebalanceJointWeights(rig, vLeg, 'leftKnee', 0.68);
    expect(rig.weights[vArm]!.reduce((s, e) => s + e.weight, 0)).toBeCloseTo(1, 6);
    expect(rig.weights[vLeg]!.reduce((s, e) => s + e.weight, 0)).toBeCloseTo(1, 6);

    // 3. Build walk/idle/gesture clips, edit keys, choose catmull-rom interpolation, and retime SceneClip
    const walk = buildBipedMotionClip('walk', { rig });
    const idle = buildBipedMotionClip('idle', { rig });
    const gesture = buildBipedMotionClip('gesture', { rig });
    expect(walk.tracks.length).toBeGreaterThan(5);
    expect(idle.tracks.length).toBeGreaterThan(2);
    expect(gesture.tracks.length).toBeGreaterThan(3);

    const keyEdited = updateSceneAnimationTrackKeys(
      walk,
      'joint',
      'leftKnee',
      'rotation',
      [0, 0.4, 0.8, 1.2, 1.6],
      [0.2, 0, 0, 1.1, 0, 0, 0.2, 0, 0, 0.7, 0, 0, 0.2, 0, 0],
    );
    const catmullClip = setSceneAnimationInterpolation(keyEdited, 'catmull-rom');
    expect(catmullClip.tracks.every((t) => t.interpolation === 'catmull-rom')).toBe(true);

    const animatedDoc = { ...built.scene, rigs: [rig], animations: [catmullClip] };
    const reopened = importGlbToSceneDocument(exportSceneDocumentToGlb(animatedDoc)).scene;
    expect(reopened.animations?.[0]?.tracks[0]?.interpolation).toBe('catmull-rom');

    const baseSceneClip: SceneClipV1 = {
      id: 'scene-clip-walk',
      sceneId: reopened.id,
      compositionId: 'comp-main',
      trackId: 'track-3d',
      startUs: 0,
      durationUs: 1_600_000,
      sourceInUs: 0,
      playbackRate: 1,
      playbackMode: 'loop',
    };
    const retimed = retimeSceneClip(baseSceneClip, { playbackRate: 2.0, durationUs: 800_000 });
    expect(retimed.playbackRate).toBe(2.0);
    expect(retimed.durationUs).toBe(800_000);
  });
});
