/**
 * @joy-media/camera-core — depth-only 2.5D camera projection (WP-10.1, ADR-0015).
 *
 * A pure perspective camera composed on top of motion-core's parenting. No
 * yaw/pitch, no per-layer 3D tilt — see the package README and ADR-0015.
 * Dependency points inward (§9.1): camera-core → motion-core → project-schema.
 */

export const PACKAGE_NAME = '@joy-media/camera-core' as const;

export type { CameraParamsV1 } from '@joy-media/project-schema';

export type { CameraParams } from './projection.js';
export { focalLengthPx, projectThroughCamera } from './projection.js';

export type { CameraExpressionResolution, CameraParamsResolution } from './scene.js';
export {
  CameraSceneError,
  resolveCameraParams,
  resolveCameraParamsWithExpressions,
  resolveObjectTransformThroughCamera,
  resolveObjectTransformThroughCameraWithExpressions,
  worldDepth,
} from './scene.js';

export type {
  CameraProjectionInput,
  CameraKeyframe3D,
  SceneCameraClipTiming,
  EvaluatedCameraRig3D,
  ProjectedWorldPoint3D,
} from './scene3d-camera.js';
export {
  DEFAULT_CAMERA_SENSOR_HEIGHT_MM,
  focalLengthMmToVerticalFovDeg,
  verticalFovDegToFocalLengthMm,
  buildPerspectiveProjectionMatrix,
  buildOrthographicProjectionMatrix,
  resolveEffectiveVerticalFovDeg,
  buildCameraProjectionMatrix,
  buildLookAtWorldMatrix,
  lookAtRotationEulerXyz,
  orbitCameraPose,
  eulerXyzToQuat,
  quatToEulerXyz,
  trsToColumnMajorMat4,
  mulMat4,
  invertMat4,
  buildCameraAnimationClip,
  upsertSceneCameraKeyframe,
  evaluateSceneCameraRigAtSeconds,
  evaluateSceneCameraRigAtRationalFrame,
  projectWorldPoint,
} from './scene3d-camera.js';
