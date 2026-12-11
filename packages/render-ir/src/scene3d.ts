/**
 * Evaluated 3D scene IR and deterministic rational-time SceneClip evaluator.
 *
 * Pure ES2022, dependency-free so @joy-media/render-ir remains lightweight in
 * the `joy-render-contract` chunk and structurally compatible with @joy-media/project-schema.
 */

export type SceneVector3IR = readonly [number, number, number];

export interface RationalLike {
  readonly num: number;
  readonly den: number;
}

export type SceneAnimationInterpolationIR = 'linear' | 'step' | 'catmull-rom' | 'nlerp' | 'slerp';

export interface SceneJointLike {
  readonly id: string;
  readonly parentId: string | null;
  readonly translation: SceneVector3IR;
  readonly rotation: SceneVector3IR;
  readonly scale: SceneVector3IR;
  readonly inverseBindMatrix?: readonly number[];
}

export interface SceneSkinLike {
  readonly meshNodeId: string;
  readonly joints: readonly SceneJointLike[];
}

export interface SceneAnimationTrackLike {
  readonly targetKind: 'node' | 'joint';
  readonly targetId: string;
  readonly property: 'translation' | 'rotation' | 'scale';
  readonly interpolation?: SceneAnimationInterpolationIR;
  readonly timesSec: readonly number[];
  readonly values: readonly number[];
}

export interface SceneAnimationClipLike {
  readonly id: string;
  readonly durationSec: number;
  readonly tracks: readonly SceneAnimationTrackLike[];
}

export interface SceneNodeLike {
  readonly id: string;
  readonly parentId: string | null;
  readonly name: string;
  readonly translation: SceneVector3IR;
  readonly rotation: SceneVector3IR;
  readonly scale: SceneVector3IR;
  readonly camera?: {
    readonly verticalFovDeg: number;
    readonly near: number;
    readonly far: number;
  };
  readonly light?: {
    readonly kind: 'ambient' | 'point' | 'directional';
    readonly color: SceneVector3IR;
    readonly intensity: number;
  };
}

export interface SceneDocumentLike {
  readonly version: 1;
  readonly id: string;
  readonly activeCameraNodeId?: string | null;
  readonly nodes: Readonly<Record<string, SceneNodeLike>>;
  readonly rigs?: readonly SceneSkinLike[];
  readonly skeletons?: readonly SceneSkinLike[];
  readonly animations?: readonly SceneAnimationClipLike[];
}

export type SceneClipPlaybackModeIR = 'clamp' | 'hold' | 'loop';

export interface SceneClipTakeIR {
  readonly animationId: string;
  readonly loopDurationUs?: number;
}

export interface SceneClipTimingInput {
  readonly id: string;
  readonly startUs: number;
  readonly durationUs: number;
  readonly sourceInUs: number;
  readonly playbackRate?: number;
  readonly reversed?: boolean;
  readonly playbackMode?: SceneClipPlaybackModeIR;
  readonly loopDurationUs?: number;
  readonly take?: SceneClipTakeIR;
  readonly activeCameraNodeId?: string;
}

export interface SceneClipAncestorWindowIR {
  readonly startUs: number;
  readonly durationUs: number;
  readonly childOffsetUs: number;
  readonly childDurationUs?: number;
  readonly hidden?: boolean;
}

export interface EvaluateSceneDocumentOptions {
  readonly animationId?: string;
}

export interface SceneClipTimingEvaluation {
  readonly active: boolean;
  readonly sequenceTimeUs: number;
  readonly sourceTimeUs: number;
  readonly sourceTimeSec: number;
  readonly loopCycle: number;
}

export interface EvaluatedSceneNode3DIR {
  readonly nodeId: string;
  readonly parentId: string | null;
  readonly translation: SceneVector3IR;
  readonly rotationEuler: SceneVector3IR;
  readonly scale: SceneVector3IR;
  readonly worldMatrix: readonly number[];
  readonly worldPosition: SceneVector3IR;
}

export interface EvaluatedSceneCamera3DIR {
  readonly nodeId: string;
  readonly verticalFovDeg: number;
  readonly near: number;
  readonly far: number;
  readonly worldMatrix: readonly number[];
  readonly worldPosition: SceneVector3IR;
}

export interface EvaluatedSceneLight3DIR {
  readonly nodeId: string;
  readonly kind: 'ambient' | 'point' | 'directional';
  readonly color: SceneVector3IR;
  readonly intensity: number;
  readonly worldPosition: SceneVector3IR;
}

export interface EvaluatedSceneRig3DIR {
  readonly meshNodeId: string;
  readonly joints: Readonly<Record<string, EvaluatedSceneNode3DIR>>;
}

export interface EvaluatedScene3DIR {
  readonly version: 1;
  readonly sceneId: string;
  readonly evaluatedTimeSec: number;
  readonly nodes: Readonly<Record<string, EvaluatedSceneNode3DIR>>;
  readonly rigs: Readonly<Record<string, EvaluatedSceneRig3DIR>>;
  readonly activeCamera: EvaluatedSceneCamera3DIR | null;
  readonly lights: readonly EvaluatedSceneLight3DIR[];
}

export interface SceneClipFrameEvaluationResult {
  readonly timing: SceneClipTimingEvaluation;
  readonly evaluated: EvaluatedScene3DIR | null;
}

function assertValidFrameRate(frameRate: RationalLike): void {
  if (
    !Number.isSafeInteger(frameRate.num) ||
    frameRate.num <= 0 ||
    !Number.isSafeInteger(frameRate.den) ||
    frameRate.den <= 0
  ) {
    throw new RangeError(`Invalid rational frameRate ${frameRate.num}/${frameRate.den}`);
  }
}

function assertValidSceneClipTimingInput(clip: SceneClipTimingInput): number {
  if (!Number.isSafeInteger(clip.startUs) || clip.startUs < 0) {
    throw new RangeError(`Invalid clip startUs ${clip.startUs}`);
  }
  if (
    !Number.isSafeInteger(clip.durationUs) ||
    clip.durationUs <= 0 ||
    !Number.isSafeInteger(clip.startUs + clip.durationUs)
  ) {
    throw new RangeError(`Invalid clip durationUs ${clip.durationUs}`);
  }
  if (!Number.isSafeInteger(clip.sourceInUs) || clip.sourceInUs < 0) {
    throw new RangeError(`Invalid clip sourceInUs ${clip.sourceInUs}`);
  }
  const rate = clip.playbackRate ?? 1;
  if (!Number.isFinite(rate) || rate < 0) {
    throw new RangeError(`Invalid playbackRate ${rate}`);
  }
  return rate;
}

function selectSceneClipAnimations(
  scene: SceneDocumentLike,
  animationId?: string,
): readonly SceneAnimationClipLike[] {
  const animations = scene.animations ?? [];
  if (animationId === undefined) return animations;
  return animations.filter((anim) => anim.id === animationId);
}

function evaluateSceneClipTimingFromRationalNumerator(
  clip: SceneClipTimingInput,
  rate: number,
  localUsNum: bigint,
  fpsNum: bigint,
  sequenceTimeUs: number,
  defaultLoopDurationSec?: number,
): SceneClipTimingEvaluation {
  const startNum = BigInt(clip.startUs) * fpsNum;
  const endNum = BigInt(clip.startUs + clip.durationUs) * fpsNum;

  if (localUsNum < startNum || localUsNum >= endNum) {
    return {
      active: false,
      sequenceTimeUs,
      sourceTimeUs: clip.sourceInUs,
      sourceTimeSec: clip.sourceInUs / 1_000_000,
      loopCycle: 0,
    };
  }

  const mode = clip.playbackMode ?? 'clamp';
  if (mode === 'hold' || rate === 0) {
    return {
      active: true,
      sequenceTimeUs,
      sourceTimeUs: clip.sourceInUs,
      sourceTimeSec: clip.sourceInUs / 1_000_000,
      loopCycle: 0,
    };
  }

  const elapsedSec = Number(localUsNum - startNum) / Number(fpsNum) / 1_000_000;
  const scaledDeltaSec = elapsedSec * rate;
  const baseSec = clip.sourceInUs / 1_000_000;
  const rawSourceSec =
    clip.reversed === true ? Math.max(0, baseSec - scaledDeltaSec) : baseSec + scaledDeltaSec;
  const effectiveLoopDurationUs = clip.take?.loopDurationUs ?? clip.loopDurationUs;

  if (mode === 'loop') {
    const loopDurationSec =
      effectiveLoopDurationUs !== undefined && effectiveLoopDurationUs > 0
        ? effectiveLoopDurationUs / 1_000_000
        : defaultLoopDurationSec !== undefined && defaultLoopDurationSec > 0
          ? defaultLoopDurationSec
          : clip.durationUs / 1_000_000;
    const loopCycle = Math.floor(rawSourceSec / loopDurationSec);
    const wrappedSec = rawSourceSec - loopCycle * loopDurationSec;
    return {
      active: true,
      sequenceTimeUs,
      sourceTimeUs: Math.round(wrappedSec * 1_000_000),
      sourceTimeSec: wrappedSec,
      loopCycle,
    };
  }

  const takeMaxSec =
    clip.take?.loopDurationUs !== undefined && clip.take.loopDurationUs > 0
      ? clip.take.loopDurationUs / 1_000_000
      : undefined;
  const maxSec =
    takeMaxSec !== undefined
      ? takeMaxSec
      : defaultLoopDurationSec !== undefined && defaultLoopDurationSec > 0
        ? defaultLoopDurationSec
        : undefined;
  const clampedSec =
    maxSec !== undefined ? Math.min(maxSec, Math.max(0, rawSourceSec)) : Math.max(0, rawSourceSec);
  return {
    active: true,
    sequenceTimeUs,
    sourceTimeUs: Math.round(clampedSec * 1_000_000),
    sourceTimeSec: clampedSec,
    loopCycle: 0,
  };
}

export function resolveSceneClipTimingAtRationalNumerator(
  clip: SceneClipTimingInput,
  rootUsNum: bigint,
  fpsNum: bigint,
  ancestors: readonly SceneClipAncestorWindowIR[] = [],
  defaultLoopDurationSec?: number,
): SceneClipTimingEvaluation {
  const rate = assertValidSceneClipTimingInput(clip);
  const sequenceTimeUs = Number(rootUsNum) / Number(fpsNum);
  let curUsNum = rootUsNum;

  for (const anc of ancestors) {
    if (!Number.isSafeInteger(anc.startUs) || anc.startUs < 0) {
      throw new RangeError(`Invalid ancestor composition startUs ${anc.startUs}`);
    }
    if (
      !Number.isSafeInteger(anc.durationUs) ||
      anc.durationUs <= 0 ||
      !Number.isSafeInteger(anc.startUs + anc.durationUs)
    ) {
      throw new RangeError(`Invalid ancestor composition durationUs ${anc.durationUs}`);
    }
    if (!Number.isSafeInteger(anc.childOffsetUs) || anc.childOffsetUs < 0) {
      throw new RangeError(`Invalid ancestor childOffsetUs ${anc.childOffsetUs}`);
    }
    if (anc.hidden === true) {
      return {
        active: false,
        sequenceTimeUs,
        sourceTimeUs: clip.sourceInUs,
        sourceTimeSec: clip.sourceInUs / 1_000_000,
        loopCycle: 0,
      };
    }
    const compStartNum = BigInt(anc.startUs) * fpsNum;
    const compEndNum = BigInt(anc.startUs + anc.durationUs) * fpsNum;
    if (curUsNum < compStartNum || curUsNum >= compEndNum) {
      return {
        active: false,
        sequenceTimeUs,
        sourceTimeUs: clip.sourceInUs,
        sourceTimeSec: clip.sourceInUs / 1_000_000,
        loopCycle: 0,
      };
    }
    // Apply parent -> child mapping once per composition boundary in rational arithmetic.
    curUsNum = BigInt(anc.childOffsetUs) * fpsNum + (curUsNum - compStartNum);
    if (anc.childDurationUs !== undefined) {
      if (!Number.isSafeInteger(anc.childDurationUs) || anc.childDurationUs <= 0) {
        throw new RangeError(`Invalid ancestor childDurationUs ${anc.childDurationUs}`);
      }
      const childEndNum = BigInt(anc.childDurationUs) * fpsNum;
      if (curUsNum < 0n || curUsNum >= childEndNum) {
        return {
          active: false,
          sequenceTimeUs,
          sourceTimeUs: clip.sourceInUs,
          sourceTimeSec: clip.sourceInUs / 1_000_000,
          loopCycle: 0,
        };
      }
    }
  }

  return evaluateSceneClipTimingFromRationalNumerator(
    clip,
    rate,
    curUsNum,
    fpsNum,
    sequenceTimeUs,
    defaultLoopDurationSec,
  );
}

export function evaluateSceneClipTiming(
  clip: SceneClipTimingInput,
  frameIndex: number,
  frameRate: RationalLike,
  defaultLoopDurationSec?: number,
): SceneClipTimingEvaluation {
  assertValidFrameRate(frameRate);
  if (!Number.isSafeInteger(frameIndex) || frameIndex < 0) {
    throw new RangeError(`Invalid frameIndex ${frameIndex}`);
  }
  const fpsNum = BigInt(frameRate.num);
  const fpsDen = BigInt(frameRate.den);
  const seqUsNum = BigInt(frameIndex) * 1_000_000n * fpsDen;
  return resolveSceneClipTimingAtRationalNumerator(
    clip,
    seqUsNum,
    fpsNum,
    [],
    defaultLoopDurationSec,
  );
}

function eulerToQuat(euler: SceneVector3IR): readonly [number, number, number, number] {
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

function quatToEuler(quat: readonly [number, number, number, number]): SceneVector3IR {
  const len = Math.hypot(quat[0], quat[1], quat[2], quat[3]) || 1;
  const x = quat[0] / len;
  const y = quat[1] / len;
  const z = quat[2] / len;
  const w = quat[3] / len;
  const xx = x * x,
    yy = y * y,
    zz = z * z;
  const xy = x * y,
    xz = x * z,
    yz = y * z;
  const wx = w * x,
    wy = w * y,
    wz = w * z;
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
  let bx = b[0],
    by = b[1],
    bz = b[2],
    bw = b[3];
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

function nlerpQuat(
  a: readonly [number, number, number, number],
  b: readonly [number, number, number, number],
  t: number,
): readonly [number, number, number, number] {
  let bx = b[0],
    by = b[1],
    bz = b[2],
    bw = b[3];
  if (a[0] * bx + a[1] * by + a[2] * bz + a[3] * bw < 0) {
    bx = -bx;
    by = -by;
    bz = -bz;
    bw = -bw;
  }
  const rx = a[0] * (1 - t) + bx * t;
  const ry = a[1] * (1 - t) + by * t;
  const rz = a[2] * (1 - t) + bz * t;
  const rw = a[3] * (1 - t) + bw * t;
  const len = Math.hypot(rx, ry, rz, rw) || 1;
  return [rx / len, ry / len, rz / len, rw / len];
}

function catmullRomScalar(p0: number, p1: number, p2: number, p3: number, t: number): number {
  const t2 = t * t;
  const t3 = t2 * t;
  return (
    0.5 *
    (2 * p1 +
      (-p0 + p2) * t +
      (2 * p0 - 5 * p1 + 4 * p2 - p3) * t2 +
      (-p0 + 3 * p1 - 3 * p2 + p3) * t3)
  );
}

function vec3At(values: readonly number[], keyIndex: number): SceneVector3IR {
  const clamped = Math.max(0, Math.min(Math.floor(values.length / 3) - 1, keyIndex));
  const o = clamped * 3;
  return [values[o]!, values[o + 1]!, values[o + 2]!];
}

function alignQuat(
  ref: readonly [number, number, number, number],
  q: readonly [number, number, number, number],
): readonly [number, number, number, number] {
  return ref[0] * q[0] + ref[1] * q[1] + ref[2] * q[2] + ref[3] * q[3] < 0
    ? [-q[0], -q[1], -q[2], -q[3]]
    : q;
}

function sampleTrackAtSeconds(track: SceneAnimationTrackLike, timeSec: number): SceneVector3IR {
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
  const a = vec3At(values, leftIdx);
  if (track.interpolation === 'step') return a;
  const t0 = times[leftIdx]!;
  const t1 = times[leftIdx + 1]!;
  const alpha = t1 === t0 ? 0 : (timeSec - t0) / (t1 - t0);
  const b = vec3At(values, leftIdx + 1);
  if (track.interpolation === 'catmull-rom') {
    const p0 = vec3At(values, leftIdx - 1);
    const p3 = vec3At(values, leftIdx + 2);
    if (track.property === 'rotation') {
      const q1 = eulerToQuat(a);
      const q0 = alignQuat(q1, eulerToQuat(p0));
      const q2 = alignQuat(q1, eulerToQuat(b));
      const q3 = alignQuat(q2, eulerToQuat(p3));
      const cx = catmullRomScalar(q0[0], q1[0], q2[0], q3[0], alpha);
      const cy = catmullRomScalar(q0[1], q1[1], q2[1], q3[1], alpha);
      const cz = catmullRomScalar(q0[2], q1[2], q2[2], q3[2], alpha);
      const cw = catmullRomScalar(q0[3], q1[3], q2[3], q3[3], alpha);
      const len = Math.hypot(cx, cy, cz, cw) || 1;
      return quatToEuler([cx / len, cy / len, cz / len, cw / len]);
    }
    return [
      catmullRomScalar(p0[0], a[0], b[0], p3[0], alpha),
      catmullRomScalar(p0[1], a[1], b[1], p3[1], alpha),
      catmullRomScalar(p0[2], a[2], b[2], p3[2], alpha),
    ];
  }
  if (track.property === 'rotation') {
    if (track.interpolation === 'nlerp') {
      return quatToEuler(nlerpQuat(eulerToQuat(a), eulerToQuat(b), alpha));
    }
    return quatToEuler(slerpQuat(eulerToQuat(a), eulerToQuat(b), alpha));
  }
  return [a[0] + (b[0] - a[0]) * alpha, a[1] + (b[1] - a[1]) * alpha, a[2] + (b[2] - a[2]) * alpha];
}

function trsMat4(t: SceneVector3IR, rEuler: SceneVector3IR, s: SceneVector3IR): number[] {
  const [qx, qy, qz, qw] = eulerToQuat(rEuler);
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
  const sx = s[0],
    sy = s[1],
    sz = s[2];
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

function mulMat4(a: readonly number[], b: readonly number[]): number[] {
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

export function evaluateSceneDocumentAtSeconds(
  scene: SceneDocumentLike,
  timeSec: number,
  activeCameraNodeId?: string | null,
  options: EvaluateSceneDocumentOptions = {},
): EvaluatedScene3DIR {
  if (!Number.isFinite(timeSec) || timeSec < 0) {
    throw new RangeError(`Invalid scene evaluation timeSec ${timeSec}`);
  }

  const nodeOverrides = new Map<
    string,
    { translation?: SceneVector3IR; rotation?: SceneVector3IR; scale?: SceneVector3IR }
  >();
  const jointOverrides = new Map<
    string,
    { translation?: SceneVector3IR; rotation?: SceneVector3IR; scale?: SceneVector3IR }
  >();

  for (const clip of selectSceneClipAnimations(scene, options.animationId)) {
    for (const track of clip.tracks) {
      const sampled = sampleTrackAtSeconds(track, timeSec);
      const map = track.targetKind === 'joint' ? jointOverrides : nodeOverrides;
      const prev = map.get(track.targetId) ?? {};
      map.set(track.targetId, { ...prev, [track.property]: sampled });
    }
  }

  const nodes: Record<string, EvaluatedSceneNode3DIR> = {};
  const resolveNode = (id: string): EvaluatedSceneNode3DIR => {
    const existing = nodes[id];
    if (existing !== undefined) return existing;
    const chain: SceneNodeLike[] = [];
    let cur: SceneNodeLike | undefined = scene.nodes[id];
    while (cur !== undefined && nodes[cur.id] === undefined) {
      chain.push(cur);
      cur = cur.parentId === null ? undefined : scene.nodes[cur.parentId];
    }
    for (let i = chain.length - 1; i >= 0; i -= 1) {
      const node = chain[i]!;
      const ov = nodeOverrides.get(node.id);
      const translation = ov?.translation ?? node.translation;
      const rotationEuler = ov?.rotation ?? node.rotation;
      const scale = ov?.scale ?? node.scale;
      const local = trsMat4(translation, rotationEuler, scale);
      const worldMatrix =
        node.parentId === null ? local : mulMat4(nodes[node.parentId]!.worldMatrix, local);
      nodes[node.id] = {
        nodeId: node.id,
        parentId: node.parentId,
        translation,
        rotationEuler,
        scale,
        worldMatrix,
        worldPosition: [worldMatrix[12]!, worldMatrix[13]!, worldMatrix[14]!],
      };
    }
    return nodes[id]!;
  };

  for (const id of Object.keys(scene.nodes)) resolveNode(id);

  // Evaluate rigs and general skeletons
  const rigs: Record<string, EvaluatedSceneRig3DIR> = {};
  const allSkins: {
    readonly meshNodeId: string;
    readonly joints: readonly SceneJointLike[];
  }[] = [
    ...(scene.rigs ?? []).map((r) => ({ meshNodeId: r.meshNodeId, joints: r.joints })),
    ...(scene.skeletons ?? []).map((s) => ({ meshNodeId: s.meshNodeId, joints: s.joints })),
  ];

  for (const skin of allSkins) {
    const meshNodeWorld = nodes[skin.meshNodeId]?.worldMatrix ?? [
      1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1,
    ];
    const jointMap = new Map(skin.joints.map((j) => [j.id, j]));
    const evalJoints: Record<string, EvaluatedSceneNode3DIR> = {};
    const resolveJoint = (jId: string): EvaluatedSceneNode3DIR => {
      const existing = evalJoints[jId];
      if (existing !== undefined) return existing;
      const chain: SceneJointLike[] = [];
      let cur = jointMap.get(jId);
      while (cur !== undefined && evalJoints[cur.id] === undefined) {
        chain.push(cur);
        cur = cur.parentId === null ? undefined : jointMap.get(cur.parentId);
      }
      for (let i = chain.length - 1; i >= 0; i -= 1) {
        const joint = chain[i]!;
        const ov = jointOverrides.get(joint.id);
        const translation = ov?.translation ?? joint.translation;
        const rotationEuler = ov?.rotation ?? joint.rotation;
        const scale = ov?.scale ?? joint.scale;
        const local = trsMat4(translation, rotationEuler, scale);
        const parentMatrix =
          joint.parentId === null ? meshNodeWorld : evalJoints[joint.parentId]!.worldMatrix;
        const worldMatrix = mulMat4(parentMatrix, local);
        evalJoints[joint.id] = {
          nodeId: joint.id,
          parentId: joint.parentId,
          translation,
          rotationEuler,
          scale,
          worldMatrix,
          worldPosition: [worldMatrix[12]!, worldMatrix[13]!, worldMatrix[14]!],
        };
      }
      return evalJoints[jId]!;
    };
    for (const j of skin.joints) resolveJoint(j.id);
    rigs[skin.meshNodeId] = { meshNodeId: skin.meshNodeId, joints: evalJoints };
  }

  const chosenCamId =
    activeCameraNodeId !== undefined
      ? activeCameraNodeId
      : scene.activeCameraNodeId !== undefined
        ? scene.activeCameraNodeId
        : (Object.values(scene.nodes).find((n) => n.camera !== undefined)?.id ?? null);

  let activeCamera: EvaluatedSceneCamera3DIR | null = null;
  if (chosenCamId !== null) {
    const camNode = scene.nodes[chosenCamId];
    const evalCam = nodes[chosenCamId];
    if (camNode?.camera !== undefined && evalCam !== undefined) {
      activeCamera = {
        nodeId: chosenCamId,
        verticalFovDeg: camNode.camera.verticalFovDeg,
        near: camNode.camera.near,
        far: camNode.camera.far,
        worldMatrix: evalCam.worldMatrix,
        worldPosition: evalCam.worldPosition,
      };
    }
  }

  const lights: EvaluatedSceneLight3DIR[] = [];
  for (const node of Object.values(scene.nodes)) {
    if (node.light === undefined) continue;
    lights.push({
      nodeId: node.id,
      kind: node.light.kind,
      color: node.light.color,
      intensity: node.light.intensity,
      worldPosition: nodes[node.id]!.worldPosition,
    });
  }

  return {
    version: 1,
    sceneId: scene.id,
    evaluatedTimeSec: timeSec,
    nodes,
    rigs,
    activeCamera,
    lights,
  };
}

export function evaluateNestedSceneClipAtRationalFrame(
  scene: SceneDocumentLike,
  clip: SceneClipTimingInput,
  frameIndex: number,
  frameRate: RationalLike,
  options: {
    readonly activeCameraNodeId?: string | null;
    readonly ancestors?: readonly SceneClipAncestorWindowIR[];
  } = {},
): SceneClipFrameEvaluationResult {
  assertValidFrameRate(frameRate);
  if (!Number.isSafeInteger(frameIndex) || frameIndex < 0) {
    throw new RangeError(`Invalid frameIndex ${frameIndex}`);
  }
  const selectedAnimations = selectSceneClipAnimations(scene, clip.take?.animationId);
  const defaultLoopDurationSec = selectedAnimations[0]?.durationSec;
  const fpsNum = BigInt(frameRate.num);
  const fpsDen = BigInt(frameRate.den);
  const seqUsNum = BigInt(frameIndex) * 1_000_000n * fpsDen;
  const timing = resolveSceneClipTimingAtRationalNumerator(
    clip,
    seqUsNum,
    fpsNum,
    options.ancestors ?? [],
    defaultLoopDurationSec,
  );
  if (!timing.active) {
    return { timing, evaluated: null };
  }
  const resolvedCameraNodeId =
    options.activeCameraNodeId !== undefined
      ? options.activeCameraNodeId
      : clip.activeCameraNodeId !== undefined
        ? clip.activeCameraNodeId
        : scene.activeCameraNodeId;
  const evaluated = evaluateSceneDocumentAtSeconds(
    scene,
    timing.sourceTimeSec,
    resolvedCameraNodeId,
    clip.take === undefined ? undefined : { animationId: clip.take.animationId },
  );
  return { timing, evaluated };
}

export function evaluateSceneClipAtRationalFrame(
  scene: SceneDocumentLike,
  clip: SceneClipTimingInput,
  frameIndex: number,
  frameRate: RationalLike,
  options: { readonly activeCameraNodeId?: string | null } = {},
): SceneClipFrameEvaluationResult {
  return evaluateNestedSceneClipAtRationalFrame(scene, clip, frameIndex, frameRate, options);
}

export function evaluateSceneClipAtTimeUs(
  scene: SceneDocumentLike,
  clip: SceneClipTimingInput,
  timeUs: number,
  options: {
    readonly activeCameraNodeId?: string | null;
    readonly ancestors?: readonly SceneClipAncestorWindowIR[];
  } = {},
): SceneClipFrameEvaluationResult {
  if (!Number.isSafeInteger(timeUs) || timeUs < 0) {
    throw new RangeError(`Invalid timeUs ${timeUs}`);
  }
  return evaluateNestedSceneClipAtRationalFrame(
    scene,
    clip,
    timeUs,
    { num: 1_000_000, den: 1 },
    options,
  );
}
