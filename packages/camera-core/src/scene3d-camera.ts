/**
 * Shared keyframed 3D camera rig, perspective/orthographic projection matrices,
 * look-at / orbit math, rational-time evaluation, and world-to-NDC/screen-pixel
 * projection used by both the Three.js viewport and `@joy-media/renderer-headless`.
 */

import {
  validateSceneDocumentV1,
  type Rational,
  type SceneAnimationClipV1,
  type SceneAnimationTrackV1,
  type SceneClipPlaybackMode,
  type SceneDocumentV1,
  type SceneNodeV1,
  type SceneVector3,
} from '@joy-media/project-schema';

export const DEFAULT_CAMERA_SENSOR_HEIGHT_MM = 24;

export interface CameraProjectionInput {
  readonly projection?: 'perspective' | 'orthographic';
  readonly verticalFovDeg?: number;
  readonly focalLengthMm?: number;
  readonly sensorHeightMm?: number;
  readonly orthoHeight?: number;
  readonly near: number;
  readonly far: number;
}

export interface CameraKeyframe3D {
  readonly timeSec: number;
  readonly position: SceneVector3;
  readonly target?: SceneVector3;
  readonly rotationEuler?: SceneVector3;
  readonly interpolation?: 'linear' | 'step';
}

export interface SceneCameraClipTiming {
  readonly id?: string;
  readonly startUs: number;
  readonly durationUs: number;
  readonly sourceInUs: number;
  readonly playbackRate?: number;
  readonly reversed?: boolean;
  readonly playbackMode?: SceneClipPlaybackMode;
  readonly loopDurationUs?: number;
  readonly take?: {
    readonly animationId: string;
    readonly loopDurationUs?: number;
  };
}

export interface EvaluatedCameraRig3D {
  readonly active: boolean;
  readonly evaluatedTimeSec: number;
  readonly cameraNodeId: string;
  readonly projection: 'perspective' | 'orthographic';
  readonly verticalFovDeg: number;
  readonly focalLengthMm: number;
  readonly orthoHeight?: number;
  readonly aspect: number;
  readonly near: number;
  readonly far: number;
  readonly worldPosition: SceneVector3;
  readonly rotationEuler: SceneVector3;
  readonly worldMatrix: readonly number[];
  readonly viewMatrix: readonly number[];
  readonly projectionMatrix: readonly number[];
  readonly viewProjectionMatrix: readonly number[];
}

export interface ProjectedWorldPoint3D {
  readonly clip: readonly [number, number, number, number];
  readonly ndc: readonly [number, number, number];
  readonly screen: { readonly x: number; readonly y: number };
  readonly visible: boolean;
}

export function focalLengthMmToVerticalFovDeg(
  focalLengthMm: number,
  sensorHeightMm = DEFAULT_CAMERA_SENSOR_HEIGHT_MM,
): number {
  if (!Number.isFinite(focalLengthMm) || focalLengthMm <= 0) {
    throw new RangeError(`focalLengthMm must be > 0 (got ${focalLengthMm}).`);
  }
  if (!Number.isFinite(sensorHeightMm) || sensorHeightMm <= 0) {
    throw new RangeError(`sensorHeightMm must be > 0 (got ${sensorHeightMm}).`);
  }
  return (2 * Math.atan(sensorHeightMm / (2 * focalLengthMm)) * 180) / Math.PI;
}

export function verticalFovDegToFocalLengthMm(
  verticalFovDeg: number,
  sensorHeightMm = DEFAULT_CAMERA_SENSOR_HEIGHT_MM,
): number {
  if (!Number.isFinite(verticalFovDeg) || verticalFovDeg <= 0 || verticalFovDeg >= 180) {
    throw new RangeError(`verticalFovDeg must be in (0, 180) (got ${verticalFovDeg}).`);
  }
  if (!Number.isFinite(sensorHeightMm) || sensorHeightMm <= 0) {
    throw new RangeError(`sensorHeightMm must be > 0 (got ${sensorHeightMm}).`);
  }
  return sensorHeightMm / (2 * Math.tan((verticalFovDeg * Math.PI) / 360));
}

export function buildPerspectiveProjectionMatrix(options: {
  readonly verticalFovDeg: number;
  readonly aspect: number;
  readonly near: number;
  readonly far: number;
}): readonly number[] {
  const { verticalFovDeg, aspect, near, far } = options;
  if (!Number.isFinite(verticalFovDeg) || verticalFovDeg <= 0 || verticalFovDeg >= 180) {
    throw new RangeError(`Invalid verticalFovDeg ${verticalFovDeg}.`);
  }
  if (!Number.isFinite(aspect) || aspect <= 0) {
    throw new RangeError(`Invalid aspect ${aspect}.`);
  }
  if (!Number.isFinite(near) || near <= 0 || !Number.isFinite(far) || far <= near) {
    throw new RangeError(`Invalid near/far clipping planes (${near}, ${far}).`);
  }
  const f = 1 / Math.tan((verticalFovDeg * Math.PI) / 360);
  const nf = 1 / (near - far);
  return [
    f / aspect,
    0,
    0,
    0,
    0,
    f,
    0,
    0,
    0,
    0,
    (far + near) * nf,
    -1,
    0,
    0,
    2 * far * near * nf,
    0,
  ];
}

export function buildOrthographicProjectionMatrix(options: {
  readonly orthoHeight: number;
  readonly aspect: number;
  readonly near: number;
  readonly far: number;
}): readonly number[] {
  const { orthoHeight, aspect, near, far } = options;
  if (!Number.isFinite(orthoHeight) || orthoHeight <= 0) {
    throw new RangeError(`Invalid orthoHeight ${orthoHeight}.`);
  }
  if (!Number.isFinite(aspect) || aspect <= 0) {
    throw new RangeError(`Invalid aspect ${aspect}.`);
  }
  if (!Number.isFinite(near) || near <= 0 || !Number.isFinite(far) || far <= near) {
    throw new RangeError(`Invalid near/far clipping planes (${near}, ${far}).`);
  }
  const top = orthoHeight / 2;
  const right = top * aspect;
  const fn = 1 / (far - near);
  return [1 / right, 0, 0, 0, 0, 1 / top, 0, 0, 0, 0, -2 * fn, 0, 0, 0, -(far + near) * fn, 1];
}

export function resolveEffectiveVerticalFovDeg(camera: CameraProjectionInput): number {
  if (
    camera.verticalFovDeg !== undefined &&
    Number.isFinite(camera.verticalFovDeg) &&
    camera.verticalFovDeg > 0 &&
    camera.verticalFovDeg < 180
  ) {
    return camera.verticalFovDeg;
  }
  if (camera.focalLengthMm !== undefined) {
    return focalLengthMmToVerticalFovDeg(
      camera.focalLengthMm,
      camera.sensorHeightMm ?? DEFAULT_CAMERA_SENSOR_HEIGHT_MM,
    );
  }
  return 50;
}

export function buildCameraProjectionMatrix(
  camera: CameraProjectionInput,
  aspect: number,
): readonly number[] {
  if (camera.projection === 'orthographic') {
    return buildOrthographicProjectionMatrix({
      orthoHeight: camera.orthoHeight ?? 5,
      aspect,
      near: camera.near,
      far: camera.far,
    });
  }
  return buildPerspectiveProjectionMatrix({
    verticalFovDeg: resolveEffectiveVerticalFovDeg(camera),
    aspect,
    near: camera.near,
    far: camera.far,
  });
}

function normalizeVec3(v: SceneVector3, fallback: SceneVector3): SceneVector3 {
  const len = Math.hypot(v[0], v[1], v[2]);
  if (!Number.isFinite(len) || len < 1e-12) return fallback;
  return [v[0] / len, v[1] / len, v[2] / len];
}

function crossVec3(a: SceneVector3, b: SceneVector3): SceneVector3 {
  return [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
}

/** Column-major camera-to-world matrix matching THREE.Matrix4.lookAt(eye, target, up). */
export function buildLookAtWorldMatrix(
  position: SceneVector3,
  target: SceneVector3,
  up: SceneVector3 = [0, 1, 0],
): readonly number[] {
  const zAxis = normalizeVec3(
    [position[0] - target[0], position[1] - target[1], position[2] - target[2]],
    [0, 0, 1],
  );
  const upNorm = normalizeVec3(up, [0, 1, 0]);
  let xAxis = crossVec3(upNorm, zAxis);
  if (Math.hypot(xAxis[0], xAxis[1], xAxis[2]) < 1e-6) {
    const tweakedZ: SceneVector3 =
      Math.abs(upNorm[2]) === 1
        ? [zAxis[0] + 0.0001, zAxis[1], zAxis[2]]
        : [zAxis[0], zAxis[1], zAxis[2] + 0.0001];
    xAxis = crossVec3(upNorm, normalizeVec3(tweakedZ, [0, 0, 1]));
  }
  xAxis = normalizeVec3(xAxis, [1, 0, 0]);
  const yAxis = normalizeVec3(crossVec3(zAxis, xAxis), [0, 1, 0]);

  return [
    xAxis[0],
    xAxis[1],
    xAxis[2],
    0,
    yAxis[0],
    yAxis[1],
    yAxis[2],
    0,
    zAxis[0],
    zAxis[1],
    zAxis[2],
    0,
    position[0],
    position[1],
    position[2],
    1,
  ];
}

/** Exact Euler XYZ matching THREE.Camera.lookAt(target). */
export function lookAtRotationEulerXyz(
  position: SceneVector3,
  target: SceneVector3,
  up: SceneVector3 = [0, 1, 0],
): SceneVector3 {
  const m = buildLookAtWorldMatrix(position, target, up);
  const m11 = m[0]!;
  const m12 = m[4]!;
  const m13 = m[8]!;
  const m22 = m[5]!;
  const m23 = m[9]!;
  const m32 = m[6]!;
  const m33 = m[10]!;
  const ey = Math.asin(Math.max(-1, Math.min(1, m13)));
  if (Math.abs(m13) < 0.9999999) {
    return [Math.atan2(-m23, m33), ey, Math.atan2(-m12, m11)];
  }
  return [Math.atan2(m32, m22), ey, 0];
}

/** Spherical orbit camera pose around `target` matching Three.js OrbitControls conventions. */
export function orbitCameraPose(options: {
  readonly target: SceneVector3;
  readonly azimuthRad: number;
  readonly elevationRad: number;
  readonly distance: number;
  readonly up?: SceneVector3;
}): {
  readonly position: SceneVector3;
  readonly target: SceneVector3;
  readonly rotationEuler: SceneVector3;
} {
  const { target, azimuthRad, elevationRad, distance } = options;
  if (!Number.isFinite(distance) || distance <= 0) {
    throw new RangeError(`Orbit distance must be > 0 (got ${distance}).`);
  }
  const clampedElev = Math.max(-Math.PI / 2 + 1e-4, Math.min(Math.PI / 2 - 1e-4, elevationRad));
  const cosElev = Math.cos(clampedElev);
  const position: SceneVector3 = [
    target[0] + distance * cosElev * Math.sin(azimuthRad),
    target[1] + distance * Math.sin(clampedElev),
    target[2] + distance * cosElev * Math.cos(azimuthRad),
  ];
  return {
    position,
    target: [...target],
    rotationEuler: lookAtRotationEulerXyz(position, target, options.up),
  };
}

export function eulerXyzToQuat(euler: SceneVector3): readonly [number, number, number, number] {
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

export function quatToEulerXyz(quat: readonly [number, number, number, number]): SceneVector3 {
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
  const ey = Math.asin(Math.max(-1, Math.min(1, m13)));
  if (Math.abs(m13) < 0.9999999) {
    return [Math.atan2(-m23, m33), ey, Math.atan2(-m12, m11)];
  }
  return [Math.atan2(m32, m22), ey, 0];
}

function slerpQuat(
  a: readonly [number, number, number, number],
  b: readonly [number, number, number, number],
  t: number,
): readonly [number, number, number, number] {
  let bx = b[0];
  let by = b[1];
  let bz = b[2];
  let bw = b[3];
  let cosHalfTheta = a[0] * bx + a[1] * by + a[2] * bz + a[3] * bw;
  if (cosHalfTheta < 0) {
    bx = -bx;
    by = -by;
    bz = -bz;
    bw = -bw;
    cosHalfTheta = -cosHalfTheta;
  }
  if (cosHalfTheta >= 1) return a;
  const sinHalfTheta = Math.sqrt(Math.max(0, 1 - cosHalfTheta * cosHalfTheta));
  if (sinHalfTheta < 1e-6) {
    return [0.5 * (a[0] + bx), 0.5 * (a[1] + by), 0.5 * (a[2] + bz), 0.5 * (a[3] + bw)];
  }
  const halfTheta = Math.atan2(sinHalfTheta, cosHalfTheta);
  const ratioA = Math.sin((1 - t) * halfTheta) / sinHalfTheta;
  const ratioB = Math.sin(t * halfTheta) / sinHalfTheta;
  return [
    a[0] * ratioA + bx * ratioB,
    a[1] * ratioA + by * ratioB,
    a[2] * ratioA + bz * ratioB,
    a[3] * ratioA + bw * ratioB,
  ];
}

export function trsToColumnMajorMat4(
  t: SceneVector3,
  rEuler: SceneVector3,
  s: SceneVector3,
): number[] {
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

export function mulMat4(a: readonly number[], b: readonly number[]): number[] {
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

export function invertMat4(m: readonly number[]): number[] {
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
  const b00 = a00 * a11 - a01 * a10;
  const b01 = a00 * a12 - a02 * a10;
  const b02 = a00 * a13 - a03 * a10;
  const b03 = a01 * a12 - a02 * a11;
  const b04 = a01 * a13 - a03 * a11;
  const b05 = a02 * a13 - a03 * a12;
  const b06 = a20 * a31 - a21 * a30;
  const b07 = a20 * a32 - a22 * a30;
  const b08 = a20 * a33 - a23 * a30;
  const b09 = a21 * a32 - a22 * a31;
  const b10 = a21 * a33 - a23 * a31;
  const b11 = a22 * a33 - a23 * a32;
  let det = b00 * b11 - b01 * b10 + b02 * b09 + b03 * b08 - b04 * b07 + b05 * b06;
  if (!Number.isFinite(det) || Math.abs(det) < 1e-12) {
    return [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
  }
  det = 1 / det;
  return [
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
  ];
}

function sampleTrackAtSeconds(track: SceneAnimationTrackV1, timeSec: number): SceneVector3 {
  const times = track.timesSec;
  const values = track.values;
  const last = times.length - 1;
  if (timeSec <= times[0]!) return [values[0]!, values[1]!, values[2]!];
  if (timeSec >= times[last]!) {
    const o = last * 3;
    return [values[o]!, values[o + 1]!, values[o + 2]!];
  }
  let leftIdx = 0;
  for (let i = 1; i <= last; i += 1) {
    if (timeSec <= times[i]!) {
      leftIdx = i - 1;
      break;
    }
  }
  const o0 = leftIdx * 3;
  const a: SceneVector3 = [values[o0]!, values[o0 + 1]!, values[o0 + 2]!];
  if (track.interpolation === 'step') return a;
  const t0 = times[leftIdx]!;
  const t1 = times[leftIdx + 1]!;
  const alpha = t1 === t0 ? 0 : (timeSec - t0) / (t1 - t0);
  const o1 = (leftIdx + 1) * 3;
  const b: SceneVector3 = [values[o1]!, values[o1 + 1]!, values[o1 + 2]!];
  if (track.property === 'rotation') {
    return quatToEulerXyz(slerpQuat(eulerXyzToQuat(a), eulerXyzToQuat(b), alpha));
  }
  return [a[0] + (b[0] - a[0]) * alpha, a[1] + (b[1] - a[1]) * alpha, a[2] + (b[2] - a[2]) * alpha];
}

/** Build a valid SceneAnimationClipV1 from camera path keyframes. */
export function buildCameraAnimationClip(
  clipId: string,
  cameraNodeId: string,
  keyframes: readonly CameraKeyframe3D[],
  options: {
    readonly name?: string;
    readonly durationSec?: number;
    readonly up?: SceneVector3;
  } = {},
): SceneAnimationClipV1 {
  if (keyframes.length === 0) {
    throw new RangeError('At least one camera keyframe is required.');
  }
  const sorted = keyframes.slice().sort((a, b) => a.timeSec - b.timeSec);
  const timesSec: number[] = [];
  const positions: number[] = [];
  const rotations: number[] = [];
  for (let i = 0; i < sorted.length; i += 1) {
    const kf = sorted[i]!;
    if (!Number.isFinite(kf.timeSec) || kf.timeSec < 0) {
      throw new RangeError(`Invalid keyframe timeSec ${kf.timeSec}.`);
    }
    if (i > 0 && kf.timeSec <= timesSec[i - 1]!) {
      throw new RangeError(`Duplicate or non-increasing camera keyframe timeSec ${kf.timeSec}.`);
    }
    timesSec.push(kf.timeSec);
    positions.push(kf.position[0], kf.position[1], kf.position[2]);
    const rot =
      kf.rotationEuler ??
      (kf.target !== undefined
        ? lookAtRotationEulerXyz(kf.position, kf.target, options.up)
        : [0, 0, 0]);
    rotations.push(rot[0], rot[1], rot[2]);
  }
  const interpolation = sorted.some((k) => k.interpolation === 'step') ? 'step' : 'linear';
  const durationSec = Math.max(0.001, timesSec[timesSec.length - 1]!, options.durationSec ?? 0);
  return {
    id: clipId,
    ...(options.name === undefined ? {} : { name: options.name }),
    durationSec,
    tracks: [
      {
        targetKind: 'node',
        targetId: cameraNodeId,
        property: 'translation',
        interpolation,
        timesSec,
        values: positions,
      },
      {
        targetKind: 'node',
        targetId: cameraNodeId,
        property: 'rotation',
        interpolation,
        timesSec,
        values: rotations,
      },
    ],
  };
}

/** Insert or update a camera keyframe at `keyframe.timeSec` in `SceneDocumentV1.animations`. */
export function upsertSceneCameraKeyframe(
  scene: SceneDocumentV1,
  cameraNodeId: string,
  keyframe: CameraKeyframe3D,
  options: { readonly clipId?: string; readonly up?: SceneVector3 } = {},
): SceneDocumentV1 {
  const camNode = scene.nodes[cameraNodeId];
  if (camNode === undefined || camNode.camera === undefined) {
    throw new RangeError(`Unknown camera node "${cameraNodeId}".`);
  }
  if (!Number.isFinite(keyframe.timeSec) || keyframe.timeSec < 0) {
    throw new RangeError(`Invalid keyframe timeSec ${keyframe.timeSec}.`);
  }

  const clipId = options.clipId ?? scene.animations?.[0]?.id ?? 'camera-path';
  const existingClips = scene.animations ?? [];
  const existingClip = existingClips.find((c) => c.id === clipId);
  const posTrack = existingClip?.tracks.find(
    (t) => t.targetKind === 'node' && t.targetId === cameraNodeId && t.property === 'translation',
  );
  const rotTrack = existingClip?.tracks.find(
    (t) => t.targetKind === 'node' && t.targetId === cameraNodeId && t.property === 'rotation',
  );

  const keyMap = new Map<number, CameraKeyframe3D>();
  if (posTrack !== undefined) {
    for (let i = 0; i < posTrack.timesSec.length; i += 1) {
      const t = posTrack.timesSec[i]!;
      const o = i * 3;
      const rot =
        rotTrack !== undefined && rotTrack.timesSec[i] === t
          ? ([rotTrack.values[o]!, rotTrack.values[o + 1]!, rotTrack.values[o + 2]!] as const)
          : camNode.rotation;
      keyMap.set(t, {
        timeSec: t,
        position: [posTrack.values[o]!, posTrack.values[o + 1]!, posTrack.values[o + 2]!],
        rotationEuler: rot,
        interpolation: posTrack.interpolation === 'step' ? 'step' : 'linear',
      });
    }
  }
  for (const existingTime of [...keyMap.keys()]) {
    if (Math.abs(existingTime - keyframe.timeSec) <= 1e-6) {
      keyMap.delete(existingTime);
    }
  }
  keyMap.set(keyframe.timeSec, keyframe);

  const cameraClip = buildCameraAnimationClip(clipId, cameraNodeId, [...keyMap.values()], {
    ...(existingClip?.name === undefined ? { name: 'Camera Path' } : { name: existingClip.name }),
    ...(existingClip?.durationSec === undefined ? {} : { durationSec: existingClip.durationSec }),
    ...(options.up === undefined ? {} : { up: options.up }),
  });

  const preservedOtherTracks =
    existingClip?.tracks.filter(
      (t) =>
        !(
          t.targetKind === 'node' &&
          t.targetId === cameraNodeId &&
          (t.property === 'translation' || t.property === 'rotation')
        ),
    ) ?? [];
  const mergedClip: SceneAnimationClipV1 = {
    ...cameraClip,
    tracks: [...preservedOtherTracks, ...cameraClip.tracks],
  };

  const nextAnimations = existingClip
    ? existingClips.map((c) => (c.id === clipId ? mergedClip : c))
    : [...existingClips, mergedClip];

  const nextScene: SceneDocumentV1 = {
    ...scene,
    animations: nextAnimations,
  };
  if (!validateSceneDocumentV1(nextScene)) {
    throw new RangeError('Upserting camera keyframe produced an invalid SceneDocumentV1.');
  }
  return nextScene;
}

export function evaluateSceneCameraRigAtSeconds(
  scene: SceneDocumentV1,
  timeSec: number,
  options: {
    readonly aspect: number;
    readonly activeCameraNodeId?: string | null;
    readonly animationId?: string;
  },
): EvaluatedCameraRig3D {
  if (!Number.isFinite(timeSec) || timeSec < 0) {
    throw new RangeError(`Invalid timeSec ${timeSec}.`);
  }
  if (!validateSceneDocumentV1(scene)) {
    throw new RangeError(`Invalid SceneDocumentV1 "${String(scene?.id)}".`);
  }

  const chosenCamId =
    options.activeCameraNodeId !== undefined && options.activeCameraNodeId !== null
      ? options.activeCameraNodeId
      : scene.activeCameraNodeId !== undefined && scene.activeCameraNodeId !== null
        ? scene.activeCameraNodeId
        : Object.values(scene.nodes).find((n) => n.camera !== undefined)?.id;
  if (chosenCamId === undefined) {
    throw new RangeError(`Scene "${scene.id}" has no camera node.`);
  }
  const camNode = scene.nodes[chosenCamId];
  if (camNode === undefined || camNode.camera === undefined) {
    throw new RangeError(`Camera node "${chosenCamId}" was not found or has no camera config.`);
  }

  const allAnimations = scene.animations ?? [];
  const activeAnimations =
    options.animationId !== undefined
      ? allAnimations.filter((clip) => clip.id === options.animationId)
      : allAnimations;
  const overrides = new Map<
    string,
    { translation?: SceneVector3; rotation?: SceneVector3; scale?: SceneVector3 }
  >();
  for (const clip of activeAnimations) {
    for (const track of clip.tracks) {
      if (track.targetKind !== 'node') continue;
      const sampled = sampleTrackAtSeconds(track, timeSec);
      const prev = overrides.get(track.targetId) ?? {};
      overrides.set(track.targetId, { ...prev, [track.property]: sampled });
    }
  }

  // Evaluate parent chain for chosen camera node
  const chain: SceneNodeV1[] = [];
  let cursor: SceneNodeV1 | undefined = camNode;
  while (cursor !== undefined) {
    chain.push(cursor);
    cursor = cursor.parentId === null ? undefined : scene.nodes[cursor.parentId];
  }

  let worldMatrix: number[] = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
  let camRotation: SceneVector3 = camNode.rotation;
  for (let i = chain.length - 1; i >= 0; i -= 1) {
    const node = chain[i]!;
    const ov = overrides.get(node.id);
    const t = ov?.translation ?? node.translation;
    const r = ov?.rotation ?? node.rotation;
    const s = ov?.scale ?? node.scale;
    if (node.id === chosenCamId) camRotation = r;
    worldMatrix = mulMat4(worldMatrix, trsToColumnMajorMat4(t, r, s));
  }

  const viewMatrix = invertMat4(worldMatrix);
  const projectionMatrix = buildCameraProjectionMatrix(camNode.camera, options.aspect);
  const viewProjectionMatrix = mulMat4(projectionMatrix, viewMatrix);
  const verticalFovDeg = resolveEffectiveVerticalFovDeg(camNode.camera);
  const focalLengthMm =
    camNode.camera.focalLengthMm ??
    verticalFovDegToFocalLengthMm(
      verticalFovDeg,
      camNode.camera.sensorHeightMm ?? DEFAULT_CAMERA_SENSOR_HEIGHT_MM,
    );

  return {
    active: true,
    evaluatedTimeSec: timeSec,
    cameraNodeId: chosenCamId,
    projection: camNode.camera.projection ?? 'perspective',
    verticalFovDeg,
    focalLengthMm,
    ...(camNode.camera.orthoHeight === undefined
      ? {}
      : { orthoHeight: camNode.camera.orthoHeight }),
    aspect: options.aspect,
    near: camNode.camera.near,
    far: camNode.camera.far,
    worldPosition: [worldMatrix[12]!, worldMatrix[13]!, worldMatrix[14]!],
    rotationEuler: camRotation,
    worldMatrix,
    viewMatrix,
    projectionMatrix,
    viewProjectionMatrix,
  };
}

export function evaluateSceneCameraRigAtRationalFrame(
  scene: SceneDocumentV1,
  frameIndex: number,
  frameRate: Rational,
  options: {
    readonly aspect: number;
    readonly activeCameraNodeId?: string | null;
    readonly clip?: SceneCameraClipTiming;
  },
): EvaluatedCameraRig3D {
  if (
    !Number.isSafeInteger(frameRate.num) ||
    frameRate.num <= 0 ||
    !Number.isSafeInteger(frameRate.den) ||
    frameRate.den <= 0
  ) {
    throw new RangeError(`Invalid rational frameRate ${frameRate.num}/${frameRate.den}.`);
  }
  if (!Number.isSafeInteger(frameIndex) || frameIndex < 0) {
    throw new RangeError(`Invalid frameIndex ${frameIndex}.`);
  }

  const fpsNum = BigInt(frameRate.num);
  const fpsDen = BigInt(frameRate.den);
  const seqUsNum = BigInt(frameIndex) * 1_000_000n * fpsDen;

  if (options.clip === undefined) {
    const timeSec = Number(seqUsNum) / Number(fpsNum) / 1_000_000;
    return evaluateSceneCameraRigAtSeconds(scene, timeSec, options);
  }

  const clip = options.clip;
  const startNum = BigInt(clip.startUs) * fpsNum;
  const endNum = BigInt(clip.startUs + clip.durationUs) * fpsNum;
  const takeAnimationId = clip.take?.animationId;
  const evalOpts =
    takeAnimationId === undefined ? options : { ...options, animationId: takeAnimationId };
  if (seqUsNum < startNum || seqUsNum >= endNum) {
    const held = evaluateSceneCameraRigAtSeconds(scene, clip.sourceInUs / 1_000_000, evalOpts);
    return { ...held, active: false };
  }

  const mode = clip.playbackMode ?? 'clamp';
  const rate = clip.playbackRate ?? 1;
  if (mode === 'hold' || rate === 0) {
    return evaluateSceneCameraRigAtSeconds(scene, clip.sourceInUs / 1_000_000, evalOpts);
  }

  const elapsedSec = Number(seqUsNum - startNum) / Number(fpsNum) / 1_000_000;
  const baseSec = clip.sourceInUs / 1_000_000;
  const rawSourceSec =
    clip.reversed === true ? Math.max(0, baseSec - elapsedSec * rate) : baseSec + elapsedSec * rate;

  let sourceSec = Math.max(0, rawSourceSec);
  const selectedAnim =
    takeAnimationId !== undefined
      ? scene.animations?.find((anim) => anim.id === takeAnimationId)
      : scene.animations?.[0];
  const defaultDurationSec = selectedAnim?.durationSec;
  if (mode === 'loop') {
    const explicitLoopUs = clip.take?.loopDurationUs ?? clip.loopDurationUs;
    const loopDurationSec =
      explicitLoopUs !== undefined && explicitLoopUs > 0
        ? explicitLoopUs / 1_000_000
        : defaultDurationSec !== undefined && defaultDurationSec > 0
          ? defaultDurationSec
          : clip.durationUs / 1_000_000;
    const cycle = Math.floor(sourceSec / loopDurationSec);
    sourceSec = sourceSec - cycle * loopDurationSec;
  } else if (defaultDurationSec !== undefined && defaultDurationSec > 0) {
    sourceSec = Math.min(defaultDurationSec, sourceSec);
  }

  return evaluateSceneCameraRigAtSeconds(scene, sourceSec, evalOpts);
}

/** Project a world-space point into clip, NDC, and top-left screen-pixel coordinates. */
export function projectWorldPoint(
  worldPoint: SceneVector3,
  viewProjectionMatrix: readonly number[],
  viewport: { readonly width: number; readonly height: number },
): ProjectedWorldPoint3D {
  const [x, y, z] = worldPoint;
  const m = viewProjectionMatrix;
  const cx = m[0]! * x + m[4]! * y + m[8]! * z + m[12]!;
  const cy = m[1]! * x + m[5]! * y + m[9]! * z + m[13]!;
  const cz = m[2]! * x + m[6]! * y + m[10]! * z + m[14]!;
  const cw = m[3]! * x + m[7]! * y + m[11]! * z + m[15]!;
  if (!Number.isFinite(cw) || Math.abs(cw) < 1e-8) {
    return {
      clip: [cx, cy, cz, cw],
      ndc: [0, 0, 0],
      screen: { x: viewport.width * 0.5, y: viewport.height * 0.5 },
      visible: false,
    };
  }
  const ndcX = cx / cw;
  const ndcY = cy / cw;
  const ndcZ = cz / cw;
  const screenX = (ndcX * 0.5 + 0.5) * viewport.width;
  const screenY = (0.5 - ndcY * 0.5) * viewport.height;
  const visible =
    cw > 0 && ndcX >= -1 && ndcX <= 1 && ndcY >= -1 && ndcY <= 1 && ndcZ >= -1 && ndcZ <= 1;
  return {
    clip: [cx, cy, cz, cw],
    ndc: [ndcX, ndcY, ndcZ],
    screen: { x: screenX, y: screenY },
    visible,
  };
}
