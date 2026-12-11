import { describe, expect, it } from 'vitest';
import {
  addPrimitiveNodeToScene,
  createDefaultEditableSceneDocument,
  type VisualObjectTransformV1,
  type VisualObjectV1,
} from '@joy-media/project-schema';
import {
  resolveWorldTransform,
  resolveWorldTransformWithExpressions,
} from '@joy-media/motion-core';
import {
  CameraSceneError,
  resolveCameraParams,
  resolveObjectTransformThroughCamera,
  resolveObjectTransformThroughCameraWithExpressions,
  worldDepth,
} from './scene.js';
import {
  buildCameraAnimationClip,
  buildCameraProjectionMatrix,
  buildLookAtWorldMatrix,
  buildOrthographicProjectionMatrix,
  buildPerspectiveProjectionMatrix,
  evaluateSceneCameraRigAtRationalFrame,
  evaluateSceneCameraRigAtSeconds,
  focalLengthMmToVerticalFovDeg,
  lookAtRotationEulerXyz,
  orbitCameraPose,
  projectWorldPoint,
  trsToColumnMajorMat4,
  upsertSceneCameraKeyframe,
  verticalFovDegToFocalLengthMm,
} from './scene3d-camera.js';

const baseTransform: VisualObjectTransformV1 = {
  x: 0,
  y: 0,
  scaleX: 1,
  scaleY: 1,
  rotationDeg: 0,
  opacity: 1,
  crop: { left: 0, top: 0, right: 0, bottom: 0 },
};

const compHeight = 1080;

function scene(): Record<string, VisualObjectV1> {
  return {
    rig: {
      id: 'rig',
      kind: 'null',
      transform: { ...baseTransform, positionZ: -50 },
    },
    'cam-1': {
      id: 'cam-1',
      kind: 'camera',
      transform: { ...baseTransform, positionZ: 0 },
      parentId: 'rig',
      camera: { fieldOfViewDeg: 54 },
    },
    near: { id: 'near', kind: 'text', transform: { ...baseTransform, x: 100, positionZ: 200 } },
    far: { id: 'far', kind: 'text', transform: { ...baseTransform, x: 100, positionZ: 2000 } },
  };
}

describe('worldDepth', () => {
  it('samples an animated parent rig deterministically and accepts the render resolver', () => {
    const objects = scene();
    objects.rig = {
      ...objects.rig!,
      animations: {
        positionZ: {
          keyframes: [
            { timeUs: 0, value: -100, interpolation: 'linear' },
            { timeUs: 1_000_000, value: 100, interpolation: 'linear' },
          ],
        },
      },
    };
    expect(worldDepth('cam-1', objects, 500_000)).toBeCloseTo(0);
    expect(worldDepth('cam-1', objects, 1_000_000)).toBeCloseTo(100);
    expect(worldDepth('cam-1', objects, 500_000)).toBeCloseTo(0);
    expect(
      worldDepth('cam-1', objects, 500_000, (node) => ({
        ...node.transform,
        positionZ: node.id === 'rig' ? 250 : 25,
      })),
    ).toBe(275);
    const middle = resolveObjectTransformThroughCamera(
      'near',
      'cam-1',
      objects,
      500_000,
      compHeight,
    );
    const end = resolveObjectTransformThroughCamera(
      'near',
      'cam-1',
      objects,
      1_000_000,
      compHeight,
    );
    expect(end.scaleX).toBeCloseTo(middle.scaleX * 2);
  });
  it('sums positionZ down the parent chain', () => {
    const objects = scene();
    expect(worldDepth('cam-1', objects, 0)).toBeCloseTo(-50, 6); // rig(-50) + cam(0)
    expect(worldDepth('near', objects, 0)).toBeCloseTo(200, 6); // no parent
  });

  it('defaults absent positionZ to 0', () => {
    const objects = { leaf: { id: 'leaf', kind: 'text' as const, transform: baseTransform } };
    expect(worldDepth('leaf', objects, 0)).toBe(0);
  });

  it('throws CameraSceneError for an unknown object', () => {
    expect(() => worldDepth('ghost', {}, 0)).toThrow(CameraSceneError);
  });
});

describe('resolveCameraParams', () => {
  it('resolves world position/roll/FOV, composing the camera under its parent rig', () => {
    const objects = scene();
    const params = resolveCameraParams('cam-1', objects, 0);
    expect(params.z).toBeCloseTo(-50, 6);
    expect(params.fieldOfViewDeg).toBe(54);
    expect(params.x).toBe(0);
    expect(params.rollDeg).toBe(0);
  });

  it('rejects a non-camera object and a camera missing params', () => {
    const objects = scene();
    expect(() => resolveCameraParams('near', objects, 0)).toThrow(CameraSceneError);
    const cameraWithoutParams: VisualObjectV1 = {
      id: 'cam-1',
      kind: 'camera',
      transform: objects['cam-1']!.transform,
      parentId: 'rig',
    };
    const broken = { ...objects, 'cam-1': cameraWithoutParams };
    expect(() => resolveCameraParams('cam-1', broken, 0)).toThrow(CameraSceneError);
  });
});

describe('resolveObjectTransformThroughCamera', () => {
  it('with no cameraId, is identical to plain parent-chain world resolution (no-regression guarantee)', () => {
    const objects = scene();
    const plain = resolveWorldTransform('near', objects, 0);
    const throughUndefinedCamera = resolveObjectTransformThroughCamera(
      'near',
      undefined,
      objects,
      0,
      compHeight,
    );
    expect(throughUndefinedCamera).toEqual(plain);
  });

  it('projects a nearer layer with more parallax shift than a farther one under the same camera', () => {
    const objects = scene();
    const near = resolveObjectTransformThroughCamera('near', 'cam-1', objects, 0, compHeight);
    const far = resolveObjectTransformThroughCamera('far', 'cam-1', objects, 0, compHeight);
    // Same world x offset (100) from the camera, but different depth: the nearer
    // layer must be foreshortened less (bigger |x|) than the farther one.
    expect(Math.abs(near.x)).toBeGreaterThan(Math.abs(far.x));
    expect(near.scaleX).toBeGreaterThan(far.scaleX);
  });
});

describe('resolveObjectTransformThroughCameraWithExpressions (WP-10.5 combined evidence)', () => {
  function expressionScene(): Record<string, VisualObjectV1> {
    return {
      rig: { id: 'rig', kind: 'null', transform: { ...baseTransform, positionZ: 0 } },
      'cam-1': {
        id: 'cam-1',
        kind: 'camera',
        // Expression-driven dolly: the camera's own depth moves over time.
        transform: { ...baseTransform, positionZ: 0 },
        expressions: { positionZ: '-500 + sin(time) * 200' },
        parentId: 'rig',
        camera: { fieldOfViewDeg: 54 },
      },
      near: {
        id: 'near',
        kind: 'text',
        transform: { ...baseTransform, x: 100, positionZ: 200, opacity: 1 },
        // The layer being projected also carries its own expression.
        expressions: { opacity: 'clamp(time, 0, 1)' },
      },
      far: { id: 'far', kind: 'text', transform: { ...baseTransform, x: 100, positionZ: 2000 } },
    };
  }

  it('with no cameraId, is identical to resolveWorldTransformWithExpressions alone (no-regression guarantee)', () => {
    const objects = expressionScene();
    const plain = resolveWorldTransformWithExpressions('near', objects, 0);
    const throughUndefinedCamera = resolveObjectTransformThroughCameraWithExpressions(
      'near',
      undefined,
      objects,
      0,
      compHeight,
    );
    expect(throughUndefinedCamera).toEqual(plain);
  });

  it('honors an expression-driven camera dolly together with a layer expression, simultaneously', () => {
    const objects = expressionScene();
    // At time=0: opacity expression clamp(0,0,1) = 0.
    const atZero = resolveObjectTransformThroughCameraWithExpressions(
      'near',
      'cam-1',
      objects,
      0,
      compHeight,
    );
    expect(atZero.transform.opacity).toBe(0);
    expect(atZero.diagnostics).toEqual([]);

    // At time=0.5s: opacity expression clamp(0.5,0,1) = 0.5, and the dolly has
    // moved (sin(0.5) != sin(0)), so scale differs from time=0 too — both the
    // layer's own expression AND the camera's expression are live simultaneously.
    const atHalf = resolveObjectTransformThroughCameraWithExpressions(
      'near',
      'cam-1',
      objects,
      500_000,
      compHeight,
    );
    expect(atHalf.transform.opacity).toBeCloseTo(0.5, 6);
    expect(atHalf.transform.scaleX).not.toBeCloseTo(atZero.transform.scaleX, 6);
    expect(atHalf.diagnostics).toEqual([]);
  });

  it('still produces parallax (dolly-zoom) across depth-offset layers with an expression-driven camera', () => {
    const objects = expressionScene();
    const near = resolveObjectTransformThroughCameraWithExpressions(
      'near',
      'cam-1',
      objects,
      500_000,
      compHeight,
    );
    const far = resolveObjectTransformThroughCameraWithExpressions(
      'far',
      'cam-1',
      objects,
      500_000,
      compHeight,
    );
    expect(near.transform.scaleX).toBeGreaterThan(far.transform.scaleX);
  });

  it('aggregates diagnostics from the object, its ancestors, and the camera chain together', () => {
    const objects = expressionScene();
    const broken: Record<string, VisualObjectV1> = {
      ...objects,
      near: { ...objects['near']!, expressions: { opacity: 'mystery' } },
      'cam-1': { ...objects['cam-1']!, expressions: { positionZ: 'also_mystery' } },
    };
    const result = resolveObjectTransformThroughCameraWithExpressions(
      'near',
      'cam-1',
      broken,
      0,
      compHeight,
    );
    const objectIds = result.diagnostics.map((diagnostic) => diagnostic.objectId);
    expect(objectIds).toContain('near');
    expect(objectIds).toContain('cam-1');
  });
});

describe('SCENE-02-T2: shared keyframed 3D camera projection & rig', () => {
  it('computes perspective, orthographic, and 35mm-equivalent focal length conversions accurately', () => {
    const fov50mm = focalLengthMmToVerticalFovDeg(50);
    expect(fov50mm).toBeCloseTo(26.9914665, 5);
    expect(verticalFovDegToFocalLengthMm(fov50mm)).toBeCloseTo(50, 5);

    const persp = buildPerspectiveProjectionMatrix({
      verticalFovDeg: 50,
      aspect: 16 / 9,
      near: 0.1,
      far: 100,
    });
    const f = 1 / Math.tan((50 * Math.PI) / 360);
    expect(persp[0]).toBeCloseTo(f / (16 / 9), 6);
    expect(persp[5]).toBeCloseTo(f, 6);
    expect(persp[11]).toBe(-1);
    expect(persp[15]).toBe(0);

    const ortho = buildOrthographicProjectionMatrix({
      orthoHeight: 10,
      aspect: 2,
      near: 0.5,
      far: 50,
    });
    expect(ortho[0]).toBeCloseTo(1 / 10, 6);
    expect(ortho[5]).toBeCloseTo(1 / 5, 6);
    expect(ortho[15]).toBe(1);
    expect(
      buildCameraProjectionMatrix(
        { projection: 'orthographic', orthoHeight: 10, near: 0.5, far: 50 },
        2,
      ),
    ).toEqual(ortho);
  });

  it('produces exact look-at and orbit poses whose -Z axis aims at the target', () => {
    const pose = orbitCameraPose({
      target: [1, 2, 0],
      azimuthRad: Math.PI / 4,
      elevationRad: Math.PI / 6,
      distance: 10,
    });
    const lookWorld = buildLookAtWorldMatrix(pose.position, pose.target);
    const eulerWorld = trsToColumnMajorMat4(pose.position, pose.rotationEuler, [1, 1, 1]);
    for (let i = 0; i < 16; i += 1) {
      expect(eulerWorld[i]).toBeCloseTo(lookWorld[i]!, 5);
    }
    // Local -Z is column 2 negated: [-(m[8]), -(m[9]), -(m[10])]
    const forward = [-eulerWorld[8]!, -eulerWorld[9]!, -eulerWorld[10]!] as const;
    const toTarget = [
      (pose.target[0] - pose.position[0]) / 10,
      (pose.target[1] - pose.position[1]) / 10,
      (pose.target[2] - pose.position[2]) / 10,
    ] as const;
    expect(forward[0]).toBeCloseTo(toTarget[0], 5);
    expect(forward[1]).toBeCloseTo(toTarget[1], 5);
    expect(forward[2]).toBeCloseTo(toTarget[2], 5);
  });

  it('evaluates parented keyframed camera paths deterministically at rational timestamps and projects world points', () => {
    let doc = createDefaultEditableSceneDocument('cam-rig-scene');
    const cubeRes = addPrimitiveNodeToScene(doc, {
      nodeId: 'cube-target',
      spec: { kind: 'cube', width: 2, height: 2, depth: 2 },
      translation: [2, 1, -3],
    });
    doc = cubeRes.scene;
    doc = {
      ...doc,
      nodes: {
        ...doc.nodes,
        'cam-dolly': {
          id: 'cam-dolly',
          parentId: null,
          name: 'DollyRig',
          translation: [0, 0, 0],
          rotation: [0, 0, 0],
          scale: [1, 1, 1],
        },
        'main-camera': {
          ...doc.nodes['main-camera']!,
          parentId: 'cam-dolly',
          translation: [0, 1, 6],
          rotation: lookAtRotationEulerXyz([0, 1, 6], [2, 1, -3]),
        },
      },
      animations: [
        buildCameraAnimationClip('cam-path', 'main-camera', [
          { timeSec: 0, position: [0, 1, 6], target: [2, 1, -3] },
          { timeSec: 2, position: [2, 1, 6], target: [2, 1, -3] },
        ]),
      ],
    };
    doc = upsertSceneCameraKeyframe(doc, 'main-camera', {
      timeSec: 1,
      position: [1, 1, 6],
      target: [2, 1, -3],
    });

    const rate = { num: 30_000, den: 1001 };
    const f0 = evaluateSceneCameraRigAtRationalFrame(doc, 0, rate, { aspect: 16 / 9 });
    const f30 = evaluateSceneCameraRigAtRationalFrame(doc, 30, rate, { aspect: 16 / 9 });
    const f60 = evaluateSceneCameraRigAtRationalFrame(doc, 60, rate, { aspect: 16 / 9 });

    // Out-of-order re-evaluation matches identically
    expect(evaluateSceneCameraRigAtRationalFrame(doc, 60, rate, { aspect: 16 / 9 })).toEqual(f60);
    expect(evaluateSceneCameraRigAtRationalFrame(doc, 0, rate, { aspect: 16 / 9 })).toEqual(f0);
    expect(evaluateSceneCameraRigAtSeconds(doc, 2, { aspect: 16 / 9 }).worldPosition).toEqual([
      2, 1, 6,
    ]);
    expect(f30.worldPosition[0]).toBeCloseTo(1.001, 3);
    expect(f60.worldPosition[0]).toBeCloseTo(2, 3);

    // At t=2s, camera is directly on X=2 looking along -Z toward [2, 1, -3], so cube-target projects to exact center!
    const projectedEnd = projectWorldPoint([2, 1, -3], f60.viewProjectionMatrix, {
      width: 1920,
      height: 1080,
    });
    expect(projectedEnd.visible).toBe(true);
    expect(projectedEnd.ndc[0]).toBeCloseTo(0, 4);
    expect(projectedEnd.ndc[1]).toBeCloseTo(0, 4);
    expect(projectedEnd.screen.x).toBeCloseTo(960, 1);
    expect(projectedEnd.screen.y).toBeCloseTo(540, 1);

    // At t=0s, camera is at X=0 looking toward [2, 1, -3], and origin [0, 0, 0] shifts right relative to target
    const projectedOrigin0 = projectWorldPoint([0, 0, 0], f0.viewProjectionMatrix, {
      width: 1920,
      height: 1080,
    });
    const projectedOriginEnd = projectWorldPoint([0, 0, 0], f60.viewProjectionMatrix, {
      width: 1920,
      height: 1080,
    });
    expect(projectedOriginEnd.screen.x).toBeLessThan(projectedOrigin0.screen.x);
  });
});
