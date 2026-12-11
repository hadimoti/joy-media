import {
  computeBipedInverseBindMatrices,
  computeBipedJointWorldMatrices,
  type BipedHumanoidBoneId,
  type BipedJointRole,
  type BipedJointV1,
  type BipedRigV1,
} from './biped-rig.js';
import type {
  SceneAnimationClipV1,
  SceneAnimationInterpolationV1,
  SceneAnimationTrackV1,
  SceneMeshGeometryV1,
  SceneVector3,
} from './scene-validators.js';
import { validateSceneDocumentV1, type SceneDocumentV1 } from './v1.js';

export const HUMANOID_ARCHETYPE_IDS = ['proportioned-human', 'stylized-character'] as const;

export type HumanoidArchetypeId = (typeof HUMANOID_ARCHETYPE_IDS)[number];

export type HumanoidDetailTier = 'standard' | 'low';

export function isHumanoidArchetypeId(value: string): value is HumanoidArchetypeId {
  return (HUMANOID_ARCHETYPE_IDS as readonly string[]).includes(value);
}

interface ArchetypePalette {
  readonly skin: SceneVector3;
  readonly hair: SceneVector3;
  readonly top: SceneVector3;
  readonly trim: SceneVector3;
  readonly trousers: SceneVector3;
  readonly footwear: SceneVector3;
  readonly sole: SceneVector3;
}

interface ArchetypeProfile {
  readonly id: HumanoidArchetypeId;
  readonly displayName: string;
  readonly totalHeight: number;
  readonly pelvisY: number;
  readonly saddleY: number;
  readonly spineLocalY: number;
  readonly neckLocalY: number;
  readonly headLocalY: number;
  readonly shoulderX: number;
  readonly shoulderLocalY: number;
  readonly shoulderLocalZ: number;
  readonly elbowDelta: SceneVector3;
  readonly wristDelta: SceneVector3;
  readonly handLength: number;
  readonly handWidthScale: number;
  readonly hipX: number;
  readonly hipLocalY: number;
  readonly kneeY: number;
  readonly ankleY: number;
  readonly headScaleX: number;
  readonly headScaleZ: number;
  readonly noseProjection: number;
  readonly browProjection: number;
  readonly chinProjection: number;
  readonly shoulderWidthScale: number;
  readonly waistWidthScale: number;
  readonly chestDepthScale: number;
  readonly collarFlare: number;
  readonly jacketHemY: number;
  readonly jacketHemFlare: number;
  readonly bootCuffY: number;
  readonly bootCuffFlare: number;
  readonly footHeelZ: number;
  readonly footToeZ: number;
  readonly footWidth: number;
  readonly palette: ArchetypePalette;
}

const ARCHETYPE_PROFILES: Readonly<Record<HumanoidArchetypeId, ArchetypeProfile>> = {
  'proportioned-human': {
    id: 'proportioned-human',
    displayName: 'Proportioned Human',
    totalHeight: 1.75,
    pelvisY: 0.94,
    saddleY: 0.845,
    spineLocalY: 0.21,
    neckLocalY: 0.34,
    headLocalY: 0.08,
    shoulderX: 0.175,
    shoulderLocalY: 0.25,
    shoulderLocalZ: -0.008,
    elbowDelta: [0.215, -0.145, -0.014],
    wristDelta: [0.205, -0.135, 0.028],
    handLength: 0.165,
    handWidthScale: 1.0,
    hipX: 0.095,
    hipLocalY: -0.03,
    kneeY: 0.5,
    ankleY: 0.085,
    headScaleX: 1.0,
    headScaleZ: 1.0,
    noseProjection: 0.032,
    browProjection: 0.013,
    chinProjection: 0.016,
    shoulderWidthScale: 1.0,
    waistWidthScale: 1.0,
    chestDepthScale: 1.0,
    collarFlare: 0.005,
    jacketHemY: 1.005,
    jacketHemFlare: 0.004,
    bootCuffY: 0.115,
    bootCuffFlare: 0.003,
    footHeelZ: -0.054,
    footToeZ: 0.19,
    footWidth: 0.048,
    palette: {
      skin: [0.74, 0.56, 0.45],
      hair: [0.18, 0.14, 0.12],
      top: [0.2, 0.29, 0.42],
      trim: [0.26, 0.36, 0.49],
      trousers: [0.14, 0.16, 0.2],
      footwear: [0.11, 0.09, 0.08],
      sole: [0.06, 0.06, 0.07],
    },
  },
  'stylized-character': {
    id: 'stylized-character',
    displayName: 'Stylized Character',
    totalHeight: 1.63,
    pelvisY: 0.87,
    saddleY: 0.785,
    spineLocalY: 0.18,
    neckLocalY: 0.28,
    headLocalY: 0.065,
    shoulderX: 0.19,
    shoulderLocalY: 0.215,
    shoulderLocalZ: -0.005,
    elbowDelta: [0.195, -0.13, -0.012],
    wristDelta: [0.185, -0.115, 0.026],
    handLength: 0.175,
    handWidthScale: 1.24,
    hipX: 0.096,
    hipLocalY: -0.03,
    kneeY: 0.46,
    ankleY: 0.09,
    headScaleX: 1.32,
    headScaleZ: 1.26,
    noseProjection: 0.044,
    browProjection: 0.018,
    chinProjection: 0.02,
    shoulderWidthScale: 1.12,
    waistWidthScale: 0.91,
    chestDepthScale: 1.08,
    collarFlare: 0.014,
    jacketHemY: 0.925,
    jacketHemFlare: 0.015,
    bootCuffY: 0.225,
    bootCuffFlare: 0.016,
    footHeelZ: -0.064,
    footToeZ: 0.22,
    footWidth: 0.06,
    palette: {
      skin: [0.78, 0.59, 0.47],
      hair: [0.24, 0.12, 0.08],
      top: [0.76, 0.3, 0.17],
      trim: [0.79, 0.72, 0.61],
      trousers: [0.17, 0.24, 0.3],
      footwear: [0.19, 0.13, 0.1],
      sole: [0.09, 0.09, 0.1],
    },
  },
};

type SkinWeight = { readonly jointId: string; readonly weight: number };

function normalizeSkinWeights(entries: readonly SkinWeight[]): readonly SkinWeight[] {
  const merged = new Map<string, number>();
  for (const e of entries) {
    if (!Number.isFinite(e.weight) || e.weight <= 0) continue;
    merged.set(e.jointId, (merged.get(e.jointId) ?? 0) + e.weight);
  }
  const sorted = [...merged.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, 4);
  const sum = sorted.reduce((acc, [, w]) => acc + w, 0);
  if (sum <= 0) return [{ jointId: 'hips', weight: 1 }];
  return sorted.map(([jointId, w]) => ({ jointId, weight: w / sum }));
}

function blendWeights(
  a: readonly SkinWeight[],
  b: readonly SkinWeight[],
  alpha: number,
): readonly SkinWeight[] {
  const t = Math.max(0, Math.min(1, alpha));
  return normalizeSkinWeights([
    ...a.map((e) => ({ jointId: e.jointId, weight: e.weight * (1 - t) })),
    ...b.map((e) => ({ jointId: e.jointId, weight: e.weight * t })),
  ]);
}

function buildArchetypeJoints(profile: ArchetypeProfile, widthScale = 1): BipedJointV1[] {
  const wx = Math.max(0.7, Math.min(1.35, widthScale));
  const kneeLocalY = profile.kneeY - (profile.pelvisY + profile.hipLocalY);
  const ankleLocalY = profile.ankleY - profile.kneeY;
  const specs: readonly {
    readonly id: BipedHumanoidBoneId;
    readonly parentId: BipedHumanoidBoneId | null;
    readonly name: string;
    readonly role?: BipedJointRole;
    readonly translation: SceneVector3;
  }[] = [
    {
      id: 'hips',
      parentId: null,
      name: 'Hips',
      role: 'hips',
      translation: [0, profile.pelvisY, 0],
    },
    {
      id: 'spine',
      parentId: 'hips',
      name: 'Spine',
      role: 'spine',
      translation: [0, profile.spineLocalY, 0],
    },
    { id: 'neck', parentId: 'spine', name: 'Neck', translation: [0, profile.neckLocalY, 0.008] },
    {
      id: 'head',
      parentId: 'neck',
      name: 'Head',
      role: 'head',
      translation: [0, profile.headLocalY, 0.008],
    },
    {
      id: 'leftShoulder',
      parentId: 'spine',
      name: 'Left Shoulder',
      role: 'leftUpperArm',
      translation: [profile.shoulderX * wx, profile.shoulderLocalY, profile.shoulderLocalZ],
    },
    {
      id: 'leftElbow',
      parentId: 'leftShoulder',
      name: 'Left Elbow',
      role: 'leftLowerArm',
      translation: [profile.elbowDelta[0] * wx, profile.elbowDelta[1], profile.elbowDelta[2]],
    },
    {
      id: 'leftWrist',
      parentId: 'leftElbow',
      name: 'Left Wrist',
      role: 'leftHand',
      translation: [profile.wristDelta[0] * wx, profile.wristDelta[1], profile.wristDelta[2]],
    },
    {
      id: 'rightShoulder',
      parentId: 'spine',
      name: 'Right Shoulder',
      role: 'rightUpperArm',
      translation: [-profile.shoulderX * wx, profile.shoulderLocalY, profile.shoulderLocalZ],
    },
    {
      id: 'rightElbow',
      parentId: 'rightShoulder',
      name: 'Right Elbow',
      role: 'rightLowerArm',
      translation: [-profile.elbowDelta[0] * wx, profile.elbowDelta[1], profile.elbowDelta[2]],
    },
    {
      id: 'rightWrist',
      parentId: 'rightElbow',
      name: 'Right Wrist',
      role: 'rightHand',
      translation: [-profile.wristDelta[0] * wx, profile.wristDelta[1], profile.wristDelta[2]],
    },
    {
      id: 'leftHip',
      parentId: 'hips',
      name: 'Left Hip',
      role: 'leftUpperLeg',
      translation: [profile.hipX * wx, profile.hipLocalY, 0],
    },
    {
      id: 'leftKnee',
      parentId: 'leftHip',
      name: 'Left Knee',
      role: 'leftLowerLeg',
      translation: [0, kneeLocalY, 0.006],
    },
    {
      id: 'leftAnkle',
      parentId: 'leftKnee',
      name: 'Left Ankle',
      role: 'leftFoot',
      translation: [0, ankleLocalY, -0.006],
    },
    {
      id: 'rightHip',
      parentId: 'hips',
      name: 'Right Hip',
      role: 'rightUpperLeg',
      translation: [-profile.hipX * wx, profile.hipLocalY, 0],
    },
    {
      id: 'rightKnee',
      parentId: 'rightHip',
      name: 'Right Knee',
      role: 'rightLowerLeg',
      translation: [0, kneeLocalY, 0.006],
    },
    {
      id: 'rightAnkle',
      parentId: 'rightKnee',
      name: 'Right Ankle',
      role: 'rightFoot',
      translation: [0, ankleLocalY, -0.006],
    },
  ];

  const raw: BipedJointV1[] = specs.map((spec) => ({
    id: spec.id,
    parentId: spec.parentId,
    name: spec.name,
    ...(spec.role === undefined ? {} : { role: spec.role }),
    translation: spec.translation,
    rotation: [0, 0, 0] as const,
    scale: [1, 1, 1] as const,
  }));
  const ibms = computeBipedInverseBindMatrices(raw);
  return raw.map((j) => ({ ...j, inverseBindMatrix: ibms.get(j.id)! }));
}

function subVec3(a: SceneVector3, b: SceneVector3): SceneVector3 {
  return [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
}

function addVec3(a: SceneVector3, b: SceneVector3): SceneVector3 {
  return [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
}

function scaleVec3(v: SceneVector3, s: number): SceneVector3 {
  return [v[0] * s, v[1] * s, v[2] * s];
}

function crossVec3(a: SceneVector3, b: SceneVector3): SceneVector3 {
  return [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
}

function normalizeVec3(v: SceneVector3, fallback: SceneVector3 = [0, 1, 0]): SceneVector3 {
  const len = Math.hypot(v[0], v[1], v[2]);
  return len > 1e-8 ? [v[0] / len, v[1] / len, v[2] / len] : fallback;
}

function lerpNum(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}

function lerpVec3(a: SceneVector3, b: SceneVector3, t: number): SceneVector3 {
  return [lerpNum(a[0], b[0], t), lerpNum(a[1], b[1], t), lerpNum(a[2], b[2], t)];
}

/**
 * Build an original MIT watertight welded anatomical or stylized biped humanoid
 * `SceneDocumentV1` with 16 canonical `BipedRigV1` bones, blended skin weights,
 * smooth area-weighted normals, vertex colors, and 3 motion takes (`idle`, `walk`, `gesture`).
 */
export function buildHumanoidArchetypeScene(
  archetypeId: HumanoidArchetypeId,
  options: {
    readonly sceneId?: string;
    readonly detailTier?: HumanoidDetailTier;
    readonly widthScale?: number;
    readonly overrideColors?: {
      readonly head?: SceneVector3;
      readonly torso?: SceneVector3;
      readonly limb?: SceneVector3;
    };
  } = {},
): SceneDocumentV1 {
  const baseProfile = ARCHETYPE_PROFILES[archetypeId];
  const detailTier = options.detailTier ?? 'standard';
  const wx = Math.max(0.7, Math.min(1.35, options.widthScale ?? 1));
  const palette: ArchetypePalette = {
    ...baseProfile.palette,
    ...(options.overrideColors?.head === undefined ? {} : { skin: options.overrideColors.head }),
    ...(options.overrideColors?.torso === undefined ? {} : { top: options.overrideColors.torso }),
    ...(options.overrideColors?.limb === undefined
      ? {}
      : { trousers: options.overrideColors.limb }),
  };

  const joints = buildArchetypeJoints(baseProfile, wx);
  const worldMats = computeBipedJointWorldMatrices(joints);
  const jPos = (id: BipedHumanoidBoneId): SceneVector3 => {
    const m = worldMats.get(id)!;
    return [m[12]!, m[13]!, m[14]!];
  };

  const isStd = detailTier === 'standard';
  const nTorso = isStd ? 20 : 12;
  const halfTorso = nTorso / 2;
  const armSpanCols = isStd ? 3 : 2;
  const armSpanRows = isStd ? 3 : 2;
  const saddleBridgeCount = isStd ? 5 : 3;

  const positions: number[] = [];
  const uvs: number[] = [];
  const colors: number[] = [];
  const weights: (readonly SkinWeight[])[] = [];
  const indices: number[] = [];

  const pushVertex = (
    pos: SceneVector3,
    uv: readonly [number, number],
    col: SceneVector3,
    w: readonly SkinWeight[],
  ): number => {
    const idx = positions.length / 3;
    positions.push(pos[0], pos[1], pos[2]);
    uvs.push(uv[0], uv[1]);
    colors.push(col[0], col[1], col[2]);
    weights.push(normalizeSkinWeights(w));
    return idx;
  };

  const emitQuad = (a: number, b: number, c: number, d: number): void => {
    indices.push(a, b, c, a, c, d);
  };

  const emitStrip = (lower: readonly number[], upper: readonly number[]): void => {
    const len = lower.length;
    for (let k = 0; k < len; k += 1) {
      const kNext = (k + 1) % len;
      emitQuad(lower[k]!, lower[kNext]!, upper[kNext]!, upper[k]!);
    }
  };

  const emitCap = (ring: readonly number[], apex: number, flip = false): void => {
    const len = ring.length;
    for (let k = 0; k < len; k += 1) {
      const kNext = (k + 1) % len;
      if (flip) indices.push(apex, ring[kNext]!, ring[k]!);
      else indices.push(apex, ring[k]!, ring[kNext]!);
    }
  };

  // Angle mapping around torso/head: front-concentrated slightly for crisp face/nose features on head
  const trunkAngles = (faceConcentration: number): readonly number[] => {
    const out: number[] = [];
    for (let k = 0; k < nTorso; k += 1) {
      const baseTheta = (k / nTorso) * Math.PI * 2;
      // Keep cardinal symmetry at 0, half/2, half, 3*half/2
      const warped = baseTheta - faceConcentration * Math.sin(baseTheta * 2);
      out.push(warped);
    }
    return out;
  };

  interface TrunkRingSpec {
    readonly y: number;
    readonly zOff: number;
    readonly rx: number;
    readonly rzFront: number;
    readonly rzBack: number;
    readonly color: SceneVector3;
    readonly weights: readonly SkinWeight[];
    readonly vCoord: number;
    readonly kind?: 'pelvis' | 'chest' | 'neck' | 'jaw' | 'mouth' | 'nose' | 'brow' | 'cranium';
  }

  const p = baseProfile;
  const hY = (frac: number): number =>
    p.pelvisY +
    p.spineLocalY +
    p.neckLocalY +
    p.headLocalY +
    frac * (p.totalHeight - (p.pelvisY + p.spineLocalY + p.neckLocalY + p.headLocalY));
  const armBottomY = p.pelvisY + p.spineLocalY + p.shoulderLocalY - 0.135;
  const armTopY = p.pelvisY + p.spineLocalY + p.shoulderLocalY + 0.045;
  const trunkW = (spineW: number, neckW = 0, headW = 0): readonly SkinWeight[] => [
    { jointId: 'hips', weight: Math.max(0, 1 - spineW - neckW - headW) },
    { jointId: 'spine', weight: spineW },
    { jointId: 'neck', weight: neckW },
    { jointId: 'head', weight: headW },
  ];

  const trunkSpecs: TrunkRingSpec[] = [
    // Pelvis -> Waist -> Chest
    {
      y: p.saddleY + 0.015,
      zOff: -0.005,
      rx: 0.156 * wx,
      rzFront: 0.102,
      rzBack: 0.128,
      color: palette.trousers,
      weights: trunkW(0.05),
      vCoord: 0.45,
      kind: 'pelvis',
    },
    {
      y: p.pelvisY - 0.015,
      zOff: -0.008,
      rx: 0.162 * wx,
      rzFront: 0.108,
      rzBack: 0.136,
      color: palette.trousers,
      weights: trunkW(0.1),
      vCoord: 0.48,
      kind: 'pelvis',
    },
    {
      y: p.jacketHemY - 0.012,
      zOff: -0.003,
      rx: 0.152 * wx,
      rzFront: 0.105,
      rzBack: 0.114,
      color: palette.trousers,
      weights: trunkW(0.25),
      vCoord: 0.51,
    },
    {
      y: p.jacketHemY,
      zOff: -0.002,
      rx: (0.152 + p.jacketHemFlare) * wx,
      rzFront: 0.108 + p.jacketHemFlare,
      rzBack: 0.116 + p.jacketHemFlare,
      color: palette.top,
      weights: trunkW(0.35),
      vCoord: 0.52,
    },
    {
      y: p.pelvisY + 0.135,
      zOff: 0.0,
      rx: 0.138 * wx * p.waistWidthScale,
      rzFront: 0.098,
      rzBack: 0.092,
      color: palette.top,
      weights: trunkW(0.75),
      vCoord: 0.57,
    },
    {
      y: p.pelvisY + p.spineLocalY + 0.055,
      zOff: 0.004,
      rx: 0.156 * wx * p.shoulderWidthScale,
      rzFront: 0.116 * p.chestDepthScale,
      rzBack: 0.105,
      color: palette.top,
      weights: trunkW(0.95),
      vCoord: 0.62,
      kind: 'chest',
    },
  ];

  // Arm-socket span rows (armSpanRows + 1 = 4 rings in standard, 3 rings in low)
  const armRowStartIdx = trunkSpecs.length;
  for (let r = 0; r <= armSpanRows; r += 1) {
    const t = r / armSpanRows;
    const y = lerpNum(armBottomY, armTopY, t);
    const flare = Math.sin(t * Math.PI);
    trunkSpecs.push({
      y,
      zOff: lerpNum(0.006, 0.002, t),
      rx: lerpNum(0.164, 0.148, t) * wx * p.shoulderWidthScale + flare * 0.012,
      rzFront: lerpNum(0.122, 0.092, t) * p.chestDepthScale + flare * 0.008,
      rzBack: lerpNum(0.11, 0.094, t) + flare * 0.006,
      color: palette.top,
      weights: trunkW(lerpNum(0.95, 0.85, t), lerpNum(0, 0.15, t)),
      vCoord: lerpNum(0.66, 0.74, t),
      kind: 'chest',
    });
  }

  // Collar + Neck + Head + Cranium
  trunkSpecs.push(
    {
      y: armTopY + 0.025,
      zOff: 0.008,
      rx: 0.088 * wx,
      rzFront: 0.072,
      rzBack: 0.074,
      color: palette.trim,
      weights: trunkW(0.55, 0.45),
      vCoord: 0.76,
    },
    {
      y: armTopY + 0.038,
      zOff: 0.011,
      rx: (0.068 + p.collarFlare) * wx,
      rzFront: 0.064 + p.collarFlare,
      rzBack: 0.066 + p.collarFlare,
      color: palette.trim,
      weights: trunkW(0.42, 0.58),
      vCoord: 0.77,
    },
    {
      y: armTopY + 0.05,
      zOff: 0.014,
      rx: 0.052,
      rzFront: 0.052,
      rzBack: 0.054,
      color: palette.skin,
      weights: trunkW(0.15, 0.85),
      vCoord: 0.79,
      kind: 'neck',
    },
    {
      y: hY(-0.08),
      zOff: 0.017,
      rx: 0.051,
      rzFront: 0.054,
      rzBack: 0.053,
      color: palette.skin,
      weights: trunkW(0, 0.65, 0.35),
      vCoord: 0.82,
      kind: 'neck',
    },
    {
      y: hY(0.02),
      zOff: 0.017,
      rx: 0.068 * p.headScaleX,
      rzFront: 0.086 * p.headScaleZ,
      rzBack: 0.074 * p.headScaleZ,
      color: palette.skin,
      weights: trunkW(0, 0.2, 0.8),
      vCoord: 0.85,
      kind: 'jaw',
    },
    {
      y: hY(0.16),
      zOff: 0.018,
      rx: 0.074 * p.headScaleX,
      rzFront: 0.095 * p.headScaleZ,
      rzBack: 0.086 * p.headScaleZ,
      color: palette.skin,
      weights: trunkW(0, 0, 1),
      vCoord: 0.87,
      kind: 'jaw',
    },
    {
      y: hY(0.32),
      zOff: 0.016,
      rx: 0.079 * p.headScaleX,
      rzFront: 0.094 * p.headScaleZ,
      rzBack: 0.096 * p.headScaleZ,
      color: palette.skin,
      weights: trunkW(0, 0, 1),
      vCoord: 0.89,
      kind: 'mouth',
    },
    {
      y: hY(0.47),
      zOff: 0.013,
      rx: 0.081 * p.headScaleX,
      rzFront: 0.094 * p.headScaleZ,
      rzBack: 0.103 * p.headScaleZ,
      color: palette.skin,
      weights: trunkW(0, 0, 1),
      vCoord: 0.91,
      kind: 'nose',
    },
    {
      y: hY(0.64),
      zOff: 0.01,
      rx: 0.082 * p.headScaleX,
      rzFront: 0.098 * p.headScaleZ,
      rzBack: 0.106 * p.headScaleZ,
      color: palette.skin,
      weights: trunkW(0, 0, 1),
      vCoord: 0.93,
      kind: 'brow',
    },
    {
      y: hY(0.79),
      zOff: 0.006,
      rx: 0.08 * p.headScaleX,
      rzFront: 0.094 * p.headScaleZ,
      rzBack: 0.103 * p.headScaleZ,
      color: palette.hair,
      weights: trunkW(0, 0, 1),
      vCoord: 0.95,
      kind: 'cranium',
    },
    {
      y: hY(0.91),
      zOff: 0.002,
      rx: 0.064 * p.headScaleX,
      rzFront: 0.076 * p.headScaleZ,
      rzBack: 0.084 * p.headScaleZ,
      color: palette.hair,
      weights: trunkW(0, 0, 1),
      vCoord: 0.97,
      kind: 'cranium',
    },
    {
      y: hY(0.975),
      zOff: 0.0,
      rx: 0.034 * p.headScaleX,
      rzFront: 0.041 * p.headScaleZ,
      rzBack: 0.044 * p.headScaleZ,
      color: palette.hair,
      weights: trunkW(0, 0, 1),
      vCoord: 0.99,
      kind: 'cranium',
    },
  );

  // Build trunk vertices
  const trunkRings: number[][] = [];
  const baseAngles = trunkAngles(isStd ? 0.18 : 0.1);
  for (let r = 0; r < trunkSpecs.length; r += 1) {
    const spec = trunkSpecs[r]!;
    const ring: number[] = [];
    const angles =
      spec.kind === 'nose' ||
      spec.kind === 'brow' ||
      spec.kind === 'mouth' ||
      spec.kind === 'jaw' ||
      spec.kind === 'cranium'
        ? trunkAngles(isStd ? 0.26 : 0.14)
        : baseAngles;

    for (let k = 0; k < nTorso; k += 1) {
      const a = angles[k]!;
      const sinA = Math.sin(a);
      const cosA = Math.cos(a);
      const x = spec.rx * sinA;
      let z = spec.zOff + (cosA >= 0 ? spec.rzFront * cosA : spec.rzBack * cosA);
      let y = spec.y;
      let col = spec.color;

      // Sculpted anatomical/stylized landmarks
      if (spec.kind === 'chest' && cosA > 0.35) {
        // Subtle pectoral plane & centerline contour
        z +=
          0.012 *
          Math.sin(Math.min(1, cosA) * Math.PI * 0.5) *
          (1 - 0.3 * Math.exp(-Math.pow(sinA / 0.18, 2)));
      }
      if (spec.kind === 'pelvis' && cosA < -0.25) {
        // Posterior glute curve
        z -= 0.014 * Math.pow(-cosA, 1.5) * (0.65 + 0.35 * Math.sin(Math.abs(sinA) * Math.PI));
      }
      if (spec.kind === 'jaw') {
        if (cosA > 0.72) z += p.chinProjection * Math.pow((cosA - 0.72) / 0.28, 1.4);
        if (cosA < -0.2) col = palette.hair; // hairline at nape
      }
      if (spec.kind === 'mouth') {
        if (cosA > 0.85) z += 0.008 * Math.pow((cosA - 0.85) / 0.15, 1.2);
        if (cosA < -0.15) col = palette.hair;
      }
      if (spec.kind === 'nose') {
        // Unmistakable nose bridge/tip projection at front center + recessed eye/cheek hollows flanking it
        const noseBand = Math.exp(-Math.pow(sinA / 0.18, 2)) * Math.max(0, cosA);
        const eyeSocket =
          Math.exp(-Math.pow((Math.abs(sinA) - 0.38) / 0.16, 2)) * Math.max(0, cosA);
        z += p.noseProjection * Math.pow(noseBand, 1.5) - 0.007 * eyeSocket;
        if (cosA < -0.08) col = palette.hair;
      }
      if (spec.kind === 'brow') {
        const browRidge = Math.max(0, cosA) * (1 - 0.2 * Math.exp(-Math.pow(sinA / 0.18, 2)));
        z += p.browProjection * Math.pow(browRidge, 1.6);
        if (cosA < 0.25) col = palette.hair;
        else if (cosA > 0.3 && Math.abs(sinA) < 0.72) col = palette.skin;
      }
      if (spec.kind === 'cranium') {
        // Slight stylized hair volume ridge on forehead/top
        if (archetypeId === 'stylized-character' && cosA > 0.5) {
          z += 0.008 * cosA;
          y += 0.006 * cosA;
        }
        col = palette.hair;
      }

      // Blend shoulder weight smoothly around arm socket boundary vertices
      let vWeights = spec.weights;
      if (r >= armRowStartIdx && r <= armRowStartIdx + armSpanRows) {
        const leftStart = Math.round(nTorso * 0.25) - Math.floor(armSpanCols / 2);
        const leftEnd = leftStart + armSpanCols;
        const rightStart = nTorso - leftEnd;
        const rightEnd = nTorso - leftStart;
        const tRow = (r - armRowStartIdx) / armSpanRows;
        const midWeight = Math.sin(tRow * Math.PI) * 0.45 + 0.18;
        if (k >= leftStart && k <= leftEnd) {
          const edgeDist = Math.min(k - leftStart, leftEnd - k);
          const shW =
            edgeDist === 0 && (r === armRowStartIdx || r === armRowStartIdx + armSpanRows)
              ? 0.22
              : midWeight;
          vWeights = blendWeights(spec.weights, [{ jointId: 'leftShoulder', weight: 1 }], shW);
        } else if (k >= rightStart && k <= rightEnd) {
          const edgeDist = Math.min(k - rightStart, rightEnd - k);
          const shW =
            edgeDist === 0 && (r === armRowStartIdx || r === armRowStartIdx + armSpanRows)
              ? 0.22
              : midWeight;
          vWeights = blendWeights(spec.weights, [{ jointId: 'rightShoulder', weight: 1 }], shW);
        }
      }

      ring.push(pushVertex([x, y, z], [k / nTorso, spec.vCoord], col, vWeights));
    }
    trunkRings.push(ring);
  }

  // Emit trunk quads, omitting the exact left & right arm-socket windows
  const leftArmColStart = Math.round(nTorso * 0.25) - Math.floor(armSpanCols / 2);
  const leftArmColEnd = leftArmColStart + armSpanCols;
  const rightArmColStart = nTorso - leftArmColEnd;
  const rightArmColEnd = nTorso - leftArmColStart;
  const armRowEndIdx = armRowStartIdx + armSpanRows;

  for (let r = 0; r < trunkRings.length - 1; r += 1) {
    const r0 = trunkRings[r]!;
    const r1 = trunkRings[r + 1]!;
    const inArmRows = r >= armRowStartIdx && r < armRowEndIdx;
    for (let k = 0; k < nTorso; k += 1) {
      if (inArmRows) {
        const inLeft = k >= leftArmColStart && k < leftArmColEnd;
        const inRight = k >= rightArmColStart && k < rightArmColEnd;
        if (inLeft || inRight) continue;
      }
      const kNext = (k + 1) % nTorso;
      emitQuad(r0[k]!, r0[kNext]!, r1[kNext]!, r1[k]!);
    }
  }
  const crownApex = pushVertex([0, p.totalHeight, 0.0], [0.5, 1], palette.hair, [
    { jointId: 'head', weight: 1 },
  ]);
  emitCap(trunkRings[trunkRings.length - 1]!, crownApex, false);

  // Extract boundary loop around omitted armhole window (exact 1-to-1 twin edges!)
  const extractArmLoop = (
    colStart: number,
    colEnd: number,
  ): {
    readonly loopIndices: readonly number[];
    readonly boundaryDirections: readonly { readonly f: number; readonly u: number }[];
  } => {
    const loopIndices: number[] = [];
    const dirs: { readonly f: number; readonly u: number }[] = [];
    // Bottom: r = armRowStartIdx, colStart -> colEnd
    for (let c = colStart; c <= colEnd; c += 1) loopIndices.push(trunkRings[armRowStartIdx]![c]!);
    // Back/right edge: c = colEnd, r = armRowStartIdx+1 .. armRowEndIdx
    for (let r = armRowStartIdx + 1; r <= armRowEndIdx; r += 1)
      loopIndices.push(trunkRings[r]![colEnd]!);
    // Top: r = armRowEndIdx, colEnd-1 .. colStart
    for (let c = colEnd - 1; c >= colStart; c -= 1) loopIndices.push(trunkRings[armRowEndIdx]![c]!);
    // Front/left edge: c = colStart, r = armRowEndIdx-1 .. armRowStartIdx+1
    for (let r = armRowEndIdx - 1; r >= armRowStartIdx + 1; r -= 1)
      loopIndices.push(trunkRings[r]![colStart]!);

    // Compute exact normalized (forward +Z, up +Y) unit circle direction per loop vertex
    let sumY = 0;
    let sumZ = 0;
    for (const vIdx of loopIndices) {
      sumY += positions[vIdx * 3 + 1]!;
      sumZ += positions[vIdx * 3 + 2]!;
    }
    const cy = sumY / loopIndices.length;
    const cz = sumZ / loopIndices.length;
    for (const vIdx of loopIndices) {
      const dz = positions[vIdx * 3 + 2]! - cz;
      const dy = positions[vIdx * 3 + 1]! - cy;
      const len = Math.hypot(dz, dy) || 1;
      dirs.push({ f: dz / len, u: dy / len });
    }
    return { loopIndices, boundaryDirections: dirs };
  };

  const buildArm = (side: 'left' | 'right'): void => {
    const shId = side === 'left' ? 'leftShoulder' : 'rightShoulder';
    const elId = side === 'left' ? 'leftElbow' : 'rightElbow';
    const wrId = side === 'left' ? 'leftWrist' : 'rightWrist';
    const shPos = jPos(shId);
    const elPos = jPos(elId);
    const wrPos = jPos(wrId);

    const upperDir = normalizeVec3(subVec3(elPos, shPos));
    const foreDir = normalizeVec3(subVec3(wrPos, elPos));
    const handDir = normalizeVec3(addVec3(scaleVec3(foreDir, 0.85), [0, -0.25, 0.14]));
    const handTip = addVec3(wrPos, scaleVec3(handDir, p.handLength));

    const colStart = side === 'left' ? leftArmColStart : rightArmColStart;
    const colEnd = side === 'left' ? leftArmColEnd : rightArmColEnd;
    const { loopIndices: socketLoop, boundaryDirections: dirs } = extractArmLoop(colStart, colEnd);

    const makeFrame = (
      tangent: SceneVector3,
    ): { readonly fwd: SceneVector3; readonly up: SceneVector3 } => {
      // Tangent points out along arm; keep forward (+Z) & up perpendicular without spin
      const fwdRaw = crossVec3([0, 1, 0], tangent);
      const fwd = side === 'left' ? normalizeVec3([0, 0, 1]) : normalizeVec3([0, 0, 1]);
      // Orthogonalize forward against tangent
      const dotFT = fwd[0] * tangent[0] + fwd[1] * tangent[1] + fwd[2] * tangent[2];
      const fOrth = normalizeVec3(
        [fwd[0] - dotFT * tangent[0], fwd[1] - dotFT * tangent[1], fwd[2] - dotFT * tangent[2]],
        normalizeVec3(fwdRaw, [0, 0, 1]),
      );
      const upRaw = side === 'left' ? crossVec3(fOrth, tangent) : crossVec3(tangent, fOrth);
      return { fwd: fOrth, up: normalizeVec3(upRaw, [0, 1, 0]) };
    };

    interface ArmRingSpec {
      readonly center: SceneVector3;
      readonly tangent: SceneVector3;
      readonly rf: number;
      readonly ru: number;
      readonly col: SceneVector3;
      readonly w: readonly SkinWeight[];
      readonly handThumb?: number;
      readonly thumbShiftY?: number;
    }

    const elbowPre = addVec3(elPos, scaleVec3(upperDir, -0.036));
    const elbowPost = addVec3(elPos, scaleVec3(foreDir, 0.036));

    const armRingsSpec: ArmRingSpec[] = [
      // Deltoid cap
      {
        center: lerpVec3(shPos, elPos, 0.14),
        tangent: upperDir,
        rf: 0.072,
        ru: 0.074,
        col: palette.top,
        w: [
          { jointId: shId, weight: 0.85 },
          { jointId: 'spine', weight: 0.15 },
        ],
      },
      // Upper arm mid
      {
        center: lerpVec3(shPos, elPos, 0.52),
        tangent: upperDir,
        rf: 0.056,
        ru: 0.058,
        col: palette.top,
        w: [{ jointId: shId, weight: 1 }],
      },
      // 3-ring Elbow articulation loop
      {
        center: elbowPre,
        tangent: upperDir,
        rf: 0.048,
        ru: 0.05,
        col: palette.top,
        w: [
          { jointId: shId, weight: 0.84 },
          { jointId: elId, weight: 0.16 },
        ],
      },
      {
        center: elPos,
        tangent: normalizeVec3(addVec3(upperDir, foreDir)),
        rf: 0.046,
        ru: 0.047,
        col: palette.top,
        w: [
          { jointId: shId, weight: 0.5 },
          { jointId: elId, weight: 0.5 },
        ],
      },
      {
        center: elbowPost,
        tangent: foreDir,
        rf: 0.048,
        ru: 0.051,
        col: palette.top,
        w: [
          { jointId: shId, weight: 0.16 },
          { jointId: elId, weight: 0.84 },
        ],
      },
      // Forearm muscular taper
      ...(isStd
        ? [
            {
              center: lerpVec3(elPos, wrPos, 0.42),
              tangent: foreDir,
              rf: 0.046,
              ru: 0.048,
              col: palette.top,
              w: [{ jointId: elId, weight: 1 }] as const,
            },
          ]
        : []),
      // Sleeve cuff step (3D lip + crisp transition to skin!)
      {
        center: lerpVec3(elPos, wrPos, 0.78),
        tangent: foreDir,
        rf: 0.042 + p.collarFlare * 0.4,
        ru: 0.041 + p.collarFlare * 0.4,
        col: palette.trim,
        w: [
          { jointId: elId, weight: 0.9 },
          { jointId: wrId, weight: 0.1 },
        ],
      },
      {
        center: addVec3(lerpVec3(elPos, wrPos, 0.83), scaleVec3(foreDir, 0.004)),
        tangent: foreDir,
        rf: 0.036,
        ru: 0.032,
        col: palette.skin,
        w: [
          { jointId: elId, weight: 0.75 },
          { jointId: wrId, weight: 0.25 },
        ],
      },
      // Wrist
      {
        center: wrPos,
        tangent: normalizeVec3(addVec3(foreDir, handDir)),
        rf: 0.034 * p.handWidthScale,
        ru: 0.024 * p.handWidthScale,
        col: palette.skin,
        w: [
          { jointId: elId, weight: 0.3 },
          { jointId: wrId, weight: 0.7 },
        ],
      },
      // Palm base + thumb knuckle flare
      {
        center: lerpVec3(wrPos, handTip, 0.28),
        tangent: handDir,
        rf: 0.046 * p.handWidthScale,
        ru: 0.02 * p.handWidthScale,
        col: palette.skin,
        w: [{ jointId: wrId, weight: 1 }],
        handThumb: 0.026 * p.handWidthScale,
        thumbShiftY: -0.008,
      },
      // Mid-palm / thumb web
      {
        center: lerpVec3(wrPos, handTip, 0.54),
        tangent: handDir,
        rf: 0.045 * p.handWidthScale,
        ru: 0.017 * p.handWidthScale,
        col: palette.skin,
        w: [{ jointId: wrId, weight: 1 }],
        handThumb: 0.018 * p.handWidthScale,
        thumbShiftY: -0.006,
      },
      // Fingers base & mid
      {
        center: lerpVec3(wrPos, handTip, 0.78),
        tangent: handDir,
        rf: 0.038 * p.handWidthScale,
        ru: 0.014 * p.handWidthScale,
        col: palette.skin,
        w: [{ jointId: wrId, weight: 1 }],
      },
      {
        center: lerpVec3(wrPos, handTip, 0.94),
        tangent: handDir,
        rf: 0.024 * p.handWidthScale,
        ru: 0.01 * p.handWidthScale,
        col: palette.skin,
        w: [{ jointId: wrId, weight: 1 }],
      },
    ];

    let prevRing = [...socketLoop];
    armRingsSpec.forEach((spec, idx) => {
      const { fwd, up } = makeFrame(spec.tangent);
      const ring: number[] = [];
      for (let k = 0; k < dirs.length; k += 1) {
        const d = dirs[k]!;
        let fOff = d.f * spec.rf;
        let uOff = d.u * spec.ru;
        if (spec.handThumb !== undefined && d.f > 0.35) {
          const thumbPulse = Math.pow((d.f - 0.35) / 0.65, 1.3);
          fOff += spec.handThumb * thumbPulse;
          uOff += (spec.thumbShiftY ?? 0) * thumbPulse;
        }
        const pos = addVec3(spec.center, addVec3(scaleVec3(fwd, fOff), scaleVec3(up, uOff)));
        ring.push(
          pushVertex(
            pos,
            [k / dirs.length, 0.2 + (idx / armRingsSpec.length) * 0.6],
            spec.col,
            spec.w,
          ),
        );
      }
      emitStrip(prevRing, ring);
      prevRing = ring;
    });

    const tipVert = pushVertex(handTip, [0.5, 0.95], palette.skin, [{ jointId: wrId, weight: 1 }]);
    emitCap(prevRing, tipVert, false);
  };

  buildArm('left');
  buildArm('right');

  // Pelvis-to-Legs watertight saddle bridge along x = 0 between torso bottom front (0) and back (halfTorso)
  const pelvisRing = trunkRings[0]!;
  const frontV = pelvisRing[0]!;
  const backV = pelvisRing[halfTorso]!;
  const frontZ = positions[frontV * 3 + 2]!;
  const backZ = positions[backV * 3 + 2]!;
  const bridgeVerts: number[] = [];
  for (let b = 1; b <= saddleBridgeCount; b += 1) {
    const t = b / (saddleBridgeCount + 1);
    const z = lerpNum(frontZ, backZ, t);
    const y = p.saddleY - Math.sin(t * Math.PI) * 0.015;
    bridgeVerts.push(
      pushVertex([0, y, z], [0.5, 0.44], palette.trousers, [{ jointId: 'hips', weight: 1 }]),
    );
  }

  // Left leg boundary loop: [half, half-1, ..., 0, s1..sM] (twin opposite of torso outer + shared saddle)
  const leftLegTop: number[] = [];
  for (let k = halfTorso; k >= 0; k -= 1) leftLegTop.push(pelvisRing[k]!);
  for (let b = 0; b < bridgeVerts.length; b += 1) leftLegTop.push(bridgeVerts[b]!);

  // Right leg boundary loop: [0, N-1, ..., half, sM..s1] (exact twin opposite of right torso + left saddle)
  const rightLegTop: number[] = [];
  rightLegTop.push(pelvisRing[0]!);
  for (let k = nTorso - 1; k >= halfTorso; k -= 1) rightLegTop.push(pelvisRing[k]!);
  for (let b = bridgeVerts.length - 1; b >= 0; b -= 1) rightLegTop.push(bridgeVerts[b]!);

  const buildLeg = (side: 'left' | 'right', topLoop: readonly number[]): void => {
    const hipId = side === 'left' ? 'leftHip' : 'rightHip';
    const kneeId = side === 'left' ? 'leftKnee' : 'rightKnee';
    const ankleId = side === 'left' ? 'leftAnkle' : 'rightAnkle';
    const sign = side === 'left' ? 1 : -1;
    const hipPos = jPos(hipId);
    const kneePos = jPos(kneeId);
    const anklePos = jPos(ankleId);

    // Precompute polar angles around hipX for each vertex of topLoop so left & right legs transition with zero twist
    const frontAtZero = side === 'right';
    const topAngles: number[] = topLoop.map((vIdx) => {
      const dx = positions[vIdx * 3]! - hipPos[0];
      const dz = positions[vIdx * 3 + 2]! - hipPos[2];
      // Left: 0 = back (-Z), +PI/2 = outer (+X), +-PI = front (+Z)
      // Right: 0 = front (+Z), +PI/2 = outer (-X), +-PI = back (-Z)
      return Math.atan2(dx * sign, frontAtZero ? dz : -dz);
    });
    const uniformAngles: number[] = [];
    for (let k = 0; k < topLoop.length; k += 1) {
      const frac =
        k <= halfTorso
          ? (k / halfTorso) * Math.PI
          : Math.PI + ((k - halfTorso) / (topLoop.length - halfTorso)) * Math.PI;
      uniformAngles.push(frac);
    }

    const emitLegRing = (
      centerX: number,
      y: number,
      centerZ: number,
      rx: number,
      rzFront: number,
      rzBack: number,
      col: SceneVector3,
      w: readonly SkinWeight[],
      angleBlend: number,
      tiltZ = 0,
      vCoord = 0.5,
    ): number[] => {
      const ring: number[] = [];
      for (let k = 0; k < topLoop.length; k += 1) {
        let dA = uniformAngles[k]! - topAngles[k]!;
        while (dA > Math.PI) dA -= Math.PI * 2;
        while (dA < -Math.PI) dA += Math.PI * 2;
        const a = topAngles[k]! + dA * angleBlend;
        const sinA = Math.sin(a);
        const cosA = Math.cos(a);
        const fwdDot = frontAtZero ? cosA : -cosA; // +1 at front (+Z), -1 at back (-Z)
        const px = centerX + sign * rx * sinA;
        const zLocal = fwdDot >= 0 ? rzFront * fwdDot : rzBack * fwdDot;
        const py = y + tiltZ * zLocal;
        ring.push(pushVertex([px, py, centerZ + zLocal], [k / topLoop.length, vCoord], col, w));
      }
      return ring;
    };

    const rings: number[][] = [[...topLoop]];
    const legRings: {
      readonly cx: number;
      readonly y: number;
      readonly cz: number;
      readonly rx: number;
      readonly rzF: number;
      readonly rzB: number;
      readonly col: SceneVector3;
      readonly w: readonly SkinWeight[];
      readonly blend: number;
      readonly tiltZ?: number;
      readonly vCoord: number;
    }[] = [
      // Upper thigh blend below saddle
      {
        cx: hipPos[0],
        y: p.saddleY - 0.055,
        cz: 0.0,
        rx: 0.08 * wx,
        rzF: 0.084,
        rzB: 0.088,
        col: palette.trousers,
        w: [
          { jointId: hipId, weight: 0.82 },
          { jointId: 'hips', weight: 0.18 },
        ],
        blend: 0.65,
        vCoord: 0.42,
      },
      // Mid-thigh
      {
        cx: hipPos[0],
        y: lerpNum(p.saddleY - 0.06, p.kneeY, 0.48),
        cz: 0.005,
        rx: 0.072 * wx,
        rzF: 0.074,
        rzB: 0.074,
        col: palette.trousers,
        w: [{ jointId: hipId, weight: 1 }],
        blend: 1.0,
        vCoord: 0.36,
      },
      // 3-ring Knee articulation loop
      {
        cx: kneePos[0],
        y: p.kneeY + 0.042,
        cz: kneePos[2] + 0.004,
        rx: 0.058,
        rzF: 0.06,
        rzB: 0.056,
        col: palette.trousers,
        w: [
          { jointId: hipId, weight: 0.84 },
          { jointId: kneeId, weight: 0.16 },
        ],
        blend: 1.0,
        vCoord: 0.31,
      },
      {
        cx: kneePos[0],
        y: p.kneeY,
        cz: kneePos[2] + 0.008,
        rx: 0.054,
        rzF: 0.057,
        rzB: 0.052,
        col: palette.trousers,
        w: [
          { jointId: hipId, weight: 0.5 },
          { jointId: kneeId, weight: 0.5 },
        ],
        blend: 1.0,
        vCoord: 0.29,
      },
      {
        cx: kneePos[0],
        y: p.kneeY - 0.042,
        cz: kneePos[2] + 0.002,
        rx: 0.055,
        rzF: 0.054,
        rzB: 0.056,
        col: palette.trousers,
        w: [
          { jointId: hipId, weight: 0.16 },
          { jointId: kneeId, weight: 0.84 },
        ],
        blend: 1.0,
        vCoord: 0.27,
      },
      // Calf belly (posterior gastrocnemius curve)
      {
        cx: lerpNum(kneePos[0], anklePos[0], 0.35),
        y: lerpNum(p.kneeY, p.ankleY, 0.35),
        cz: -0.006,
        rx: 0.056,
        rzF: 0.05,
        rzB: 0.068,
        col: palette.trousers,
        w: [{ jointId: kneeId, weight: 1 }],
        blend: 1.0,
        vCoord: 0.22,
      },
      // Boot / trouser cuff step
      {
        cx: anklePos[0],
        y: p.bootCuffY + 0.012,
        cz: -0.002,
        rx: 0.043,
        rzF: 0.043,
        rzB: 0.044,
        col: palette.trousers,
        w: [
          { jointId: kneeId, weight: 0.86 },
          { jointId: ankleId, weight: 0.14 },
        ],
        blend: 1.0,
        vCoord: 0.16,
      },
      {
        cx: anklePos[0],
        y: p.bootCuffY,
        cz: 0.0,
        rx: 0.044 + p.bootCuffFlare,
        rzF: 0.045 + p.bootCuffFlare,
        rzB: 0.045 + p.bootCuffFlare,
        col: palette.footwear,
        w: [
          { jointId: kneeId, weight: 0.78 },
          { jointId: ankleId, weight: 0.22 },
        ],
        blend: 1.0,
        vCoord: 0.14,
      },
      // Ankle neck
      {
        cx: anklePos[0],
        y: p.ankleY,
        cz: 0.004,
        rx: p.footWidth * 0.84,
        rzF: 0.046,
        rzB: 0.046,
        col: palette.footwear,
        w: [
          { jointId: kneeId, weight: 0.32 },
          { jointId: ankleId, weight: 0.68 },
        ],
        blend: 1.0,
        vCoord: 0.11,
      },
      // Sculpted Foot: Posterior Heel + Arch/Instep sweep forward to Toe Box at y = 0.000
      {
        cx: anklePos[0],
        y: 0.048,
        cz: 0.028,
        rx: p.footWidth * 0.96,
        rzF: 0.082,
        rzB: Math.abs(p.footHeelZ) + 0.024,
        col: palette.footwear,
        w: [{ jointId: ankleId, weight: 1 }],
        blend: 1.0,
        tiltZ: -0.22,
        vCoord: 0.08,
      },
      {
        cx: anklePos[0],
        y: 0.022,
        cz: 0.062,
        rx: p.footWidth,
        rzF: p.footToeZ - 0.082,
        rzB: 0.062 + Math.abs(p.footHeelZ),
        col: palette.sole,
        w: [{ jointId: ankleId, weight: 1 }],
        blend: 1.0,
        tiltZ: -0.05,
        vCoord: 0.05,
      },
      // Flat ground-planted sole edge (y = 0.000)
      {
        cx: anklePos[0],
        y: 0.0,
        cz: 0.072,
        rx: p.footWidth * 0.96,
        rzF: p.footToeZ - 0.076,
        rzB: 0.072 + Math.abs(p.footHeelZ),
        col: palette.sole,
        w: [{ jointId: ankleId, weight: 1 }],
        blend: 1.0,
        vCoord: 0.02,
      },
    ];

    for (const lr of legRings) {
      const nextRing = emitLegRing(
        lr.cx,
        lr.y,
        lr.cz,
        lr.rx,
        lr.rzF,
        lr.rzB,
        lr.col,
        lr.w,
        lr.blend,
        lr.tiltZ ?? 0,
        lr.vCoord,
      );
      emitStrip(rings[rings.length - 1]!, nextRing);
      rings.push(nextRing);
    }

    // Clamp entire foot sole flat at y >= 0 and close sole cleanly
    const soleCenter = pushVertex([anklePos[0], 0.0, 0.065], [0.5, 0], palette.sole, [
      { jointId: ankleId, weight: 1 },
    ]);
    emitCap(rings[rings.length - 1]!, soleCenter, false);
  };

  buildLeg('left', leftLegTop);
  buildLeg('right', rightLegTop);

  // Compact out any unreferenced interior grid vertices (e.g. inside omitted armhole patches)
  const remap = new Int32Array(positions.length / 3).fill(-1);
  const cPositions: number[] = [];
  const cUvs: number[] = [];
  const cColors: number[] = [];
  const cWeights: (readonly SkinWeight[])[] = [];
  const cIndices: number[] = new Array(indices.length);
  let nextCompact = 0;
  for (let i = 0; i < indices.length; i += 1) {
    const oldIdx = indices[i]!;
    let mapped = remap[oldIdx]!;
    if (mapped < 0) {
      mapped = nextCompact++;
      remap[oldIdx] = mapped;
      cPositions.push(
        positions[oldIdx * 3]!,
        positions[oldIdx * 3 + 1]!,
        positions[oldIdx * 3 + 2]!,
      );
      cUvs.push(uvs[oldIdx * 2]!, uvs[oldIdx * 2 + 1]!);
      cColors.push(colors[oldIdx * 3]!, colors[oldIdx * 3 + 1]!, colors[oldIdx * 3 + 2]!);
      cWeights.push(weights[oldIdx]!);
    }
    cIndices[i] = mapped;
  }

  // Compute smooth area-weighted vertex normals across the welded manifold mesh
  const normals = computeSmoothAreaWeightedNormals(cPositions, cIndices);

  const meshId = `${archetypeId}-mesh`;
  const meshNodeId = `${archetypeId}-node`;
  const sceneId = options.sceneId ?? `preset-${archetypeId}`;
  const materialId = `${archetypeId}-mat`;

  const mesh: SceneMeshGeometryV1 = {
    id: meshId,
    name: `${p.displayName} Mesh`,
    positions: cPositions,
    normals,
    uvs: cUvs,
    colors: cColors,
    indices: cIndices,
    primitiveMode: 'triangles',
  };

  const rig: BipedRigV1 = {
    version: 1,
    meshNodeId,
    joints,
    weights: cWeights,
  };

  const animations: SceneAnimationClipV1[] = [
    buildCanonicalBipedMotionClip('idle', { id: 'idle', name: 'Idle', rig }),
    buildCanonicalBipedMotionClip('walk', { id: 'walk', name: 'Walk', rig }),
    buildCanonicalBipedMotionClip('gesture', { id: 'gesture', name: 'Gesture', rig }),
  ];

  const scene: SceneDocumentV1 = {
    version: 1,
    id: sceneId,
    activeCameraNodeId: 'main-camera',
    nodes: {
      'main-camera': {
        id: 'main-camera',
        parentId: null,
        name: 'Character Camera',
        translation: [1.35, 1.18, 2.55],
        rotation: [-0.08, 0.48, 0.04],
        scale: [1, 1, 1],
        camera: {
          projection: 'perspective',
          verticalFovDeg: 38,
          near: 0.05,
          far: 100,
          target: [0, p.totalHeight * 0.5, 0],
        },
      },
      'ambient-light': {
        id: 'ambient-light',
        parentId: null,
        name: 'Studio Ambient',
        translation: [0, 0, 0],
        rotation: [0, 0, 0],
        scale: [1, 1, 1],
        light: { kind: 'ambient', color: [1, 1, 1], intensity: 0.42 },
      },
      'key-light': {
        id: 'key-light',
        parentId: null,
        name: 'Key Light',
        translation: [3.2, 4.8, 4.4],
        rotation: [0, 0, 0],
        scale: [1, 1, 1],
        light: { kind: 'directional', color: [1, 0.97, 0.92], intensity: 1.35 },
      },
      'fill-light': {
        id: 'fill-light',
        parentId: null,
        name: 'Fill Light',
        translation: [-4.2, 2.4, 3.6],
        rotation: [0, 0, 0],
        scale: [1, 1, 1],
        light: { kind: 'directional', color: [0.85, 0.92, 1], intensity: 0.55 },
      },
      'rim-light': {
        id: 'rim-light',
        parentId: null,
        name: 'Rim Light',
        translation: [-1.8, 3.8, -5.2],
        rotation: [0, 0, 0],
        scale: [1, 1, 1],
        light: { kind: 'directional', color: [0.96, 0.98, 1], intensity: 0.72 },
      },
      [meshNodeId]: {
        id: meshNodeId,
        parentId: null,
        name: p.displayName,
        translation: [0, 0, 0],
        rotation: [0, 0, 0],
        scale: [1, 1, 1],
        meshId,
        materialId,
      },
    },
    materials: {
      [materialId]: {
        name: `${p.displayName} Material`,
        color: [1, 1, 1],
        metallicFactor: 0.05,
        roughnessFactor: 0.58,
        emissiveFactor: [0, 0, 0],
      },
    },
    meshes: { [meshId]: mesh },
    rigs: [rig],
    animations,
  };

  if (!validateSceneDocumentV1(scene)) {
    throw new RangeError(
      `Built humanoid archetype scene "${archetypeId}" failed SceneDocumentV1 validation.`,
    );
  }
  return scene;
}

export function computeSmoothAreaWeightedNormals(
  positions: readonly number[],
  indices: readonly number[],
): number[] {
  const normals = new Array<number>(positions.length).fill(0);
  for (let t = 0; t + 2 < indices.length; t += 3) {
    const i0 = indices[t]! * 3;
    const i1 = indices[t + 1]! * 3;
    const i2 = indices[t + 2]! * 3;
    const ax = positions[i0]!,
      ay = positions[i0 + 1]!,
      az = positions[i0 + 2]!;
    const e1x = positions[i1]! - ax,
      e1y = positions[i1 + 1]! - ay,
      e1z = positions[i1 + 2]! - az;
    const e2x = positions[i2]! - ax,
      e2y = positions[i2 + 1]! - ay,
      e2z = positions[i2 + 2]! - az;
    const nx = e1y * e2z - e1z * e2y;
    const ny = e1z * e2x - e1x * e2z;
    const nz = e1x * e2y - e1y * e2x;
    normals[i0] = normals[i0]! + nx;
    normals[i0 + 1] = normals[i0 + 1]! + ny;
    normals[i0 + 2] = normals[i0 + 2]! + nz;
    normals[i1] = normals[i1]! + nx;
    normals[i1 + 1] = normals[i1 + 1]! + ny;
    normals[i1 + 2] = normals[i1 + 2]! + nz;
    normals[i2] = normals[i2]! + nx;
    normals[i2 + 1] = normals[i2 + 1]! + ny;
    normals[i2 + 2] = normals[i2 + 2]! + nz;
  }
  for (let v = 0; v < positions.length; v += 3) {
    const len = Math.hypot(normals[v]!, normals[v + 1]!, normals[v + 2]!);
    if (len > 1e-10) {
      normals[v] = normals[v]! / len;
      normals[v + 1] = normals[v + 1]! / len;
      normals[v + 2] = normals[v + 2]! / len;
    } else {
      normals[v] = 0;
      normals[v + 1] = 1;
      normals[v + 2] = 0;
    }
  }
  return normals;
}

function resolveJointIdForRole(
  rig: BipedRigV1 | undefined,
  idOrRole: string,
  fallbackRole?: string,
): string | undefined {
  if (rig === undefined) return idOrRole;
  const byId = rig.joints.find((j) => j.id === idOrRole);
  if (byId !== undefined) return byId.id;
  if (fallbackRole !== undefined) {
    const byRole = rig.joints.find((j) => j.role === fallbackRole);
    if (byRole !== undefined) return byRole.id;
  }
  return undefined;
}

/**
 * Pure canonical motion clip generator (`walk`, `idle`, `gesture`) supporting
 * both natural A-pose humanoids and legacy rigs without T-pose arm artifacts.
 */
export function buildCanonicalBipedMotionClip(
  kind: 'walk' | 'idle' | 'gesture',
  options: {
    readonly id?: string;
    readonly name?: string;
    readonly durationSec?: number;
    readonly interpolation?: SceneAnimationInterpolationV1;
    readonly rig?: BipedRigV1;
  } = {},
): SceneAnimationClipV1 {
  const durationSec =
    options.durationSec ?? (kind === 'idle' ? 2.4 : kind === 'gesture' ? 1.8 : 1.6);
  if (!Number.isFinite(durationSec) || durationSec <= 0) {
    throw new RangeError(`Invalid motion clip durationSec ${durationSec}`);
  }
  const interpolation: SceneAnimationInterpolationV1 = options.interpolation ?? 'linear';
  const tracks: SceneAnimationTrackV1[] = [];

  // Calibrate natural arm-at-sides Z drop from the rig's rest shoulder->elbow vector
  const lElbow = options.rig?.joints.find((j) => j.id === 'leftElbow' || j.role === 'leftLowerArm');
  const restArmAngleRad =
    lElbow !== undefined && Math.abs(lElbow.translation[0]) > 1e-5
      ? Math.atan2(lElbow.translation[1], Math.abs(lElbow.translation[0]))
      : -0.58;
  const targetSideAngleRad = -1.24; // ~ -71 deg from horizontal (arms resting cleanly beside body)
  const armDropZ = Math.min(-0.2, targetSideAngleRad - restArmAngleRad);

  const addRot = (
    id: string,
    fallbackRole: string | undefined,
    timesSec: readonly number[],
    keys: readonly SceneVector3[],
  ): void => {
    const targetId = resolveJointIdForRole(options.rig, id, fallbackRole);
    if (targetId === undefined) return;
    tracks.push({
      targetKind: 'joint',
      targetId,
      property: 'rotation',
      interpolation,
      timesSec,
      values: keys.flatMap((k) => [k[0], k[1], k[2]]),
    });
  };

  if (kind === 'walk') {
    const timesSec = [0, 0.125, 0.25, 0.375, 0.5, 0.625, 0.75, 0.875, 1].map((f) =>
      Number((f * durationSec).toFixed(6)),
    );
    const hipsId = resolveJointIdForRole(options.rig, 'hips', 'hips');
    if (hipsId !== undefined) {
      const baseY = options.rig?.joints.find((j) => j.id === hipsId)?.translation[1] ?? 0.94;
      const yKeys = [
        baseY - 0.025,
        baseY - 0.04,
        baseY + 0.032,
        baseY + 0.014,
        baseY - 0.025,
        baseY - 0.04,
        baseY + 0.032,
        baseY + 0.014,
        baseY - 0.025,
      ];
      tracks.push({
        targetKind: 'joint',
        targetId: hipsId,
        property: 'translation',
        interpolation,
        timesSec,
        values: yKeys.flatMap((y) => [0, y, 0]),
      });
    }
    addRot('hips', 'hips', timesSec, [
      [0.03, 0.05, -0.02],
      [0.04, 0.02, 0.02],
      [0.02, 0, 0.03],
      [0.03, -0.03, 0.01],
      [0.03, -0.05, 0.02],
      [0.04, -0.02, -0.02],
      [0.02, 0, -0.03],
      [0.03, 0.03, -0.01],
      [0.03, 0.05, -0.02],
    ]);
    addRot('spine', 'spine', timesSec, [
      [0.04, -0.09, 0.02],
      [0.05, -0.05, -0.02],
      [0.03, 0, -0.03],
      [0.04, 0.05, -0.01],
      [0.04, 0.09, -0.02],
      [0.05, 0.05, 0.02],
      [0.03, 0, 0.03],
      [0.04, -0.05, 0.01],
      [0.04, -0.09, 0.02],
    ]);
    addRot('head', 'head', timesSec, [
      [-0.02, 0.05, 0],
      [-0.02, 0.03, 0],
      [-0.01, 0, 0],
      [-0.02, -0.03, 0],
      [-0.02, -0.05, 0],
      [-0.02, -0.03, 0],
      [-0.01, 0, 0],
      [-0.02, 0.03, 0],
      [-0.02, 0.05, 0],
    ]);
    // Left Arm counter-swing (+X back at t=0, -X forward at t=0.5)
    addRot('leftShoulder', 'leftUpperArm', timesSec, [
      [0.36, 0, armDropZ],
      [0.18, 0, armDropZ],
      [0, 0, armDropZ - 0.04],
      [-0.22, 0, armDropZ],
      [-0.42, 0, armDropZ],
      [-0.22, 0, armDropZ],
      [0, 0, armDropZ - 0.04],
      [0.18, 0, armDropZ],
      [0.36, 0, armDropZ],
    ]);
    addRot('leftElbow', 'leftLowerArm', timesSec, [
      [0, -0.22, 0],
      [0, -0.26, 0],
      [0, -0.38, 0],
      [0, -0.52, 0],
      [0, -0.58, 0],
      [0, -0.45, 0],
      [0, -0.34, 0],
      [0, -0.25, 0],
      [0, -0.22, 0],
    ]);
    // Right Arm counter-swing (-X forward at t=0, +X back at t=0.5)
    addRot('rightShoulder', 'rightUpperArm', timesSec, [
      [-0.42, 0, -armDropZ],
      [-0.22, 0, -armDropZ],
      [0, 0, -(armDropZ - 0.04)],
      [0.18, 0, -armDropZ],
      [0.36, 0, -armDropZ],
      [0.18, 0, -armDropZ],
      [0, 0, -(armDropZ - 0.04)],
      [-0.22, 0, -armDropZ],
      [-0.42, 0, -armDropZ],
    ]);
    addRot('rightElbow', 'rightLowerArm', timesSec, [
      [0, 0.58, 0],
      [0, 0.45, 0],
      [0, 0.34, 0],
      [0, 0.25, 0],
      [0, 0.22, 0],
      [0, 0.26, 0],
      [0, 0.38, 0],
      [0, 0.52, 0],
      [0, 0.58, 0],
    ]);
    // Left Leg stride (t=0 contact forward -X, t=0.5 push-off back +X, t=0.75 passing knee lift)
    addRot('leftHip', 'leftUpperLeg', timesSec, [
      [-0.5, 0, 0],
      [-0.32, 0, 0],
      [0, 0, 0],
      [0.24, 0, 0],
      [0.44, 0, 0],
      [0.22, 0, 0],
      [-0.18, 0, 0],
      [-0.46, 0, 0],
      [-0.5, 0, 0],
    ]);
    addRot('leftKnee', 'leftLowerLeg', timesSec, [
      [0.08, 0, 0],
      [0.26, 0, 0],
      [0.06, 0, 0],
      [0.12, 0, 0],
      [0.28, 0, 0],
      [0.68, 0, 0],
      [0.86, 0, 0],
      [0.28, 0, 0],
      [0.08, 0, 0],
    ]);
    addRot('leftAnkle', 'leftFoot', timesSec, [
      [-0.16, 0, 0],
      [0.04, 0, 0],
      [0, 0, 0],
      [0.12, 0, 0],
      [0.34, 0, 0],
      [0.18, 0, 0],
      [0.02, 0, 0],
      [-0.12, 0, 0],
      [-0.16, 0, 0],
    ]);
    // Right Leg stride (exact half-cycle offset from Left Leg)
    addRot('rightHip', 'rightUpperLeg', timesSec, [
      [0.44, 0, 0],
      [0.22, 0, 0],
      [-0.18, 0, 0],
      [-0.46, 0, 0],
      [-0.5, 0, 0],
      [-0.32, 0, 0],
      [0, 0, 0],
      [0.24, 0, 0],
      [0.44, 0, 0],
    ]);
    addRot('rightKnee', 'rightLowerLeg', timesSec, [
      [0.28, 0, 0],
      [0.68, 0, 0],
      [0.86, 0, 0],
      [0.28, 0, 0],
      [0.08, 0, 0],
      [0.26, 0, 0],
      [0.06, 0, 0],
      [0.12, 0, 0],
      [0.28, 0, 0],
    ]);
    addRot('rightAnkle', 'rightFoot', timesSec, [
      [0.34, 0, 0],
      [0.18, 0, 0],
      [0.02, 0, 0],
      [-0.12, 0, 0],
      [-0.16, 0, 0],
      [0.04, 0, 0],
      [0, 0, 0],
      [0.12, 0, 0],
      [0.34, 0, 0],
    ]);
  } else if (kind === 'idle') {
    const timesSec = [0, 0.25, 0.5, 0.75, 1].map((f) => Number((f * durationSec).toFixed(6)));
    addRot('hips', 'hips', timesSec, [
      [0, 0.02, 0],
      [0, 0.05, 0.02],
      [0, 0.01, 0],
      [0, -0.04, -0.02],
      [0, 0.02, 0],
    ]);
    addRot('spine', 'spine', timesSec, [
      [0.02, -0.02, 0],
      [0.05, 0.03, -0.01],
      [0.03, 0.04, 0],
      [0, -0.03, 0.01],
      [0.02, -0.02, 0],
    ]);
    addRot('head', 'head', timesSec, [
      [0, -0.04, 0],
      [0.03, 0.06, 0.01],
      [0.01, 0.1, 0],
      [-0.02, -0.02, -0.01],
      [0, -0.04, 0],
    ]);
    addRot('leftShoulder', 'leftUpperArm', timesSec, [
      [0.04, 0, armDropZ],
      [0.07, 0, armDropZ + 0.03],
      [0.03, 0, armDropZ],
      [-0.02, 0, armDropZ - 0.03],
      [0.04, 0, armDropZ],
    ]);
    addRot('leftElbow', 'leftLowerArm', timesSec, [
      [0, -0.22, 0],
      [0, -0.26, 0],
      [0, -0.24, 0],
      [0, -0.2, 0],
      [0, -0.22, 0],
    ]);
    addRot('rightShoulder', 'rightUpperArm', timesSec, [
      [0.04, 0, -armDropZ],
      [0, 0, -(armDropZ - 0.03)],
      [0.03, 0, -armDropZ],
      [0.07, 0, -(armDropZ + 0.03)],
      [0.04, 0, -armDropZ],
    ]);
    addRot('rightElbow', 'rightLowerArm', timesSec, [
      [0, 0.22, 0],
      [0, 0.2, 0],
      [0, 0.24, 0],
      [0, 0.26, 0],
      [0, 0.22, 0],
    ]);
    addRot('leftHip', 'leftUpperLeg', timesSec, [
      [-0.03, 0.03, 0.02],
      [-0.04, 0.03, 0.01],
      [-0.03, 0.03, 0.02],
      [-0.02, 0.03, 0.03],
      [-0.03, 0.03, 0.02],
    ]);
    addRot('leftKnee', 'leftLowerLeg', timesSec, [
      [0.05, 0, 0],
      [0.06, 0, 0],
      [0.05, 0, 0],
      [0.04, 0, 0],
      [0.05, 0, 0],
    ]);
    addRot('rightHip', 'rightUpperLeg', timesSec, [
      [-0.02, -0.03, -0.02],
      [-0.02, -0.03, -0.03],
      [-0.03, -0.03, -0.02],
      [-0.04, -0.03, -0.01],
      [-0.02, -0.03, -0.02],
    ]);
    addRot('rightKnee', 'rightLowerLeg', timesSec, [
      [0.04, 0, 0],
      [0.04, 0, 0],
      [0.05, 0, 0],
      [0.06, 0, 0],
      [0.04, 0, 0],
    ]);
  } else {
    // Expressive reach / gesture forward-right & upward with torso poise and counter-balance
    const timesSec = [0, 0.25, 0.5, 0.75, 1].map((f) => Number((f * durationSec).toFixed(6)));
    addRot('hips', 'hips', timesSec, [
      [0, 0, 0],
      [0.02, -0.08, 0],
      [0.03, -0.14, 0],
      [0.02, -0.08, 0],
      [0, 0, 0],
    ]);
    addRot('spine', 'spine', timesSec, [
      [0.02, 0, 0],
      [0.05, -0.12, 0.03],
      [0.07, -0.18, 0.05],
      [0.04, -0.1, 0.02],
      [0.02, 0, 0],
    ]);
    addRot('head', 'head', timesSec, [
      [0, 0, 0],
      [-0.05, -0.12, 0],
      [-0.08, -0.18, 0.02],
      [-0.04, -0.1, 0],
      [0, 0, 0],
    ]);
    addRot('leftShoulder', 'leftUpperArm', timesSec, [
      [0.04, 0, armDropZ],
      [0.14, 0, armDropZ + 0.05],
      [0.2, 0, armDropZ + 0.08],
      [0.12, 0, armDropZ + 0.04],
      [0.04, 0, armDropZ],
    ]);
    addRot('leftElbow', 'leftLowerArm', timesSec, [
      [0, -0.2, 0],
      [0, -0.32, 0],
      [0, -0.4, 0],
      [0, -0.3, 0],
      [0, -0.2, 0],
    ]);
    addRot('rightShoulder', 'rightUpperArm', timesSec, [
      [0.04, 0, -armDropZ],
      [-0.64, 0.78, 0.16],
      [-0.86, 0.96, 0.12],
      [-0.62, 0.74, 0.16],
      [0.04, 0, -armDropZ],
    ]);
    addRot('rightElbow', 'rightLowerArm', timesSec, [
      [0, 0.22, 0],
      [0, 0.52, -0.08],
      [0, 0.28, -0.04],
      [0, 0.56, -0.08],
      [0, 0.22, 0],
    ]);
    addRot('rightWrist', 'rightHand', timesSec, [
      [0, 0, 0],
      [-0.1, 0.08, -0.08],
      [-0.04, -0.06, 0.06],
      [-0.08, 0.08, -0.06],
      [0, 0, 0],
    ]);
  }

  return {
    id: options.id ?? `clip-${kind}`,
    name: options.name ?? `Biped ${kind[0]!.toUpperCase()}${kind.slice(1)}`,
    durationSec,
    tracks,
  };
}

/**
 * Retained legacy ~480-vertex 8-sided capsule-tube mannequin fixture helper.
 * Used strictly for backwards compatibility with older fixtures and the S6
 * same-camera legacy-vs-new silhouette comparison witness.
 */
export function buildLegacyTubeMannequinScene(
  options: {
    readonly sceneId?: string;
    readonly widthScale?: number;
    readonly headColor?: SceneVector3;
    readonly torsoColor?: SceneVector3;
    readonly limbColor?: SceneVector3;
    readonly seed?: number;
  } = {},
): {
  readonly scene: SceneDocumentV1;
  readonly meshId: string;
  readonly meshNodeId: string;
  readonly vertexCount: number;
  readonly triangleCount: number;
} {
  const wx = options.widthScale ?? 1;
  const seedPhase = (((options.seed ?? 101) % 97) / 97 - 0.5) * 0.02;
  const rawSpecs: readonly {
    readonly id: BipedHumanoidBoneId;
    readonly parentId: BipedHumanoidBoneId | null;
    readonly name: string;
    readonly role?: BipedJointRole;
    readonly translation: SceneVector3;
  }[] = [
    { id: 'hips', parentId: null, name: 'Hips', role: 'hips', translation: [0, 0.92, 0] },
    { id: 'spine', parentId: 'hips', name: 'Spine', role: 'spine', translation: [0, 0.22, 0] },
    { id: 'neck', parentId: 'spine', name: 'Neck', translation: [0, 0.28, 0] },
    { id: 'head', parentId: 'neck', name: 'Head', role: 'head', translation: [0, 0.14, 0] },
    {
      id: 'leftShoulder',
      parentId: 'spine',
      name: 'Left Shoulder',
      role: 'leftUpperArm',
      translation: [0.22 * wx, 0.22, 0],
    },
    {
      id: 'leftElbow',
      parentId: 'leftShoulder',
      name: 'Left Elbow',
      role: 'leftLowerArm',
      translation: [0.24, -0.04, 0],
    },
    {
      id: 'leftWrist',
      parentId: 'leftElbow',
      name: 'Left Wrist',
      role: 'leftHand',
      translation: [0.22, -0.04, 0],
    },
    {
      id: 'rightShoulder',
      parentId: 'spine',
      name: 'Right Shoulder',
      role: 'rightUpperArm',
      translation: [-0.22 * wx, 0.22, 0],
    },
    {
      id: 'rightElbow',
      parentId: 'rightShoulder',
      name: 'Right Elbow',
      role: 'rightLowerArm',
      translation: [-0.24, -0.04, 0],
    },
    {
      id: 'rightWrist',
      parentId: 'rightElbow',
      name: 'Right Wrist',
      role: 'rightHand',
      translation: [-0.22, -0.04, 0],
    },
    {
      id: 'leftHip',
      parentId: 'hips',
      name: 'Left Hip',
      role: 'leftUpperLeg',
      translation: [0.11 * wx, -0.04, 0],
    },
    {
      id: 'leftKnee',
      parentId: 'leftHip',
      name: 'Left Knee',
      role: 'leftLowerLeg',
      translation: [0, -0.42, 0],
    },
    {
      id: 'leftAnkle',
      parentId: 'leftKnee',
      name: 'Left Ankle',
      role: 'leftFoot',
      translation: [0, -0.4, 0],
    },
    {
      id: 'rightHip',
      parentId: 'hips',
      name: 'Right Hip',
      role: 'rightUpperLeg',
      translation: [-0.11 * wx, -0.04, 0],
    },
    {
      id: 'rightKnee',
      parentId: 'rightHip',
      name: 'Right Knee',
      role: 'rightLowerLeg',
      translation: [0, -0.42, 0],
    },
    {
      id: 'rightAnkle',
      parentId: 'rightKnee',
      name: 'Right Ankle',
      role: 'rightFoot',
      translation: [0, -0.4, 0],
    },
  ];
  const rawJoints: BipedJointV1[] = rawSpecs.map((s) => ({
    ...s,
    rotation: [0, 0, 0] as const,
    scale: [1, 1, 1] as const,
  }));
  const ibms = computeBipedInverseBindMatrices(rawJoints);
  const joints: BipedJointV1[] = rawJoints.map((j) => ({
    ...j,
    inverseBindMatrix: ibms.get(j.id)!,
  }));
  const worldMats = computeBipedJointWorldMatrices(joints);
  const worldPos = (jId: BipedHumanoidBoneId): SceneVector3 => {
    const m = worldMats.get(jId)!;
    return [m[12]!, m[13]!, m[14]!];
  };

  const headRgb = options.headColor ?? [0.88, 0.72, 0.62];
  const torsoRgb = options.torsoColor ?? [0.24, 0.48, 0.82];
  const limbRgb = options.limbColor ?? [0.22, 0.28, 0.38];

  const positions: number[] = [];
  const normals: number[] = [];
  const uvs: number[] = [];
  const colors: number[] = [];
  const indices: number[] = [];
  const weights: (readonly SkinWeight[])[] = [];

  const pushVert = (
    pos: SceneVector3,
    norm: SceneVector3,
    uv: readonly [number, number],
    col: SceneVector3,
    w: readonly SkinWeight[],
  ): number => {
    const idx = positions.length / 3;
    positions.push(pos[0], pos[1], pos[2]);
    normals.push(norm[0], norm[1], norm[2]);
    uvs.push(uv[0], uv[1]);
    colors.push(col[0], col[1], col[2]);
    weights.push(w);
    return idx;
  };

  const addLimbSegment = (
    start: SceneVector3,
    end: SceneVector3,
    rStart: number,
    rEnd: number,
    col: SceneVector3,
    wStart: readonly SkinWeight[],
    wMid: readonly SkinWeight[],
    wEnd: readonly SkinWeight[],
    sides = 8,
  ): void => {
    const dx = end[0] - start[0],
      dy = end[1] - start[1],
      dz = end[2] - start[2];
    const len = Math.hypot(dx, dy, dz) || 1;
    const axis: SceneVector3 = [dx / len, dy / len, dz / len];
    const ref: SceneVector3 = Math.abs(axis[1]) < 0.9 ? [0, 1, 0] : [0, 0, 1];
    const uAxis = normalizeVec3(crossVec3(ref, axis));
    const vAxis = crossVec3(axis, uAxis);
    const ringDefs = [
      { t: 0, r: rStart, w: wStart },
      { t: 0.5, r: (rStart + rEnd) * 0.52, w: wMid },
      { t: 1, r: rEnd, w: wEnd },
    ];
    const rings: number[][] = [];
    for (const rd of ringDefs) {
      const cx = start[0] + dx * rd.t;
      const cy = start[1] + dy * rd.t;
      const cz = start[2] + dz * rd.t;
      const ring: number[] = [];
      for (let s = 0; s < sides; s += 1) {
        const a = (s / sides) * Math.PI * 2;
        const ca = Math.cos(a),
          sa = Math.sin(a);
        const nx = uAxis[0] * ca + vAxis[0] * sa;
        const ny = uAxis[1] * ca + vAxis[1] * sa;
        const nz = uAxis[2] * ca + vAxis[2] * sa;
        ring.push(
          pushVert(
            [cx + nx * rd.r, cy + ny * rd.r, cz + nz * rd.r],
            [nx, ny, nz],
            [s / sides, rd.t],
            col,
            rd.w,
          ),
        );
      }
      rings.push(ring);
    }
    for (let r = 0; r < rings.length - 1; r += 1) {
      const r0 = rings[r]!;
      const r1 = rings[r + 1]!;
      for (let s = 0; s < sides; s += 1) {
        const sNext = (s + 1) % sides;
        indices.push(r0[s]!, r1[s]!, r1[sNext]!, r0[s]!, r1[sNext]!, r0[sNext]!);
      }
    }
    const capStart = pushVert(start, [-axis[0], -axis[1], -axis[2]], [0.5, 0], col, wStart);
    const capEnd = pushVert(end, axis, [0.5, 1], col, wEnd);
    for (let s = 0; s < sides; s += 1) {
      const sNext = (s + 1) % sides;
      indices.push(capStart, rings[0]![sNext]!, rings[0]![s]!);
      indices.push(capEnd, rings[2]![s]!, rings[2]![sNext]!);
    }
  };

  addLimbSegment(
    [0, 0.86, 0],
    worldPos('spine'),
    0.16 * wx,
    0.17 * wx,
    torsoRgb,
    [
      { jointId: 'hips', weight: 0.85 },
      { jointId: 'spine', weight: 0.15 },
    ],
    [
      { jointId: 'hips', weight: 0.45 },
      { jointId: 'spine', weight: 0.55 },
    ],
    [
      { jointId: 'spine', weight: 0.9 },
      { jointId: 'hips', weight: 0.1 },
    ],
  );
  addLimbSegment(
    worldPos('spine'),
    worldPos('neck'),
    0.17 * wx,
    0.08 * wx,
    torsoRgb,
    [
      { jointId: 'spine', weight: 0.9 },
      { jointId: 'neck', weight: 0.1 },
    ],
    [
      { jointId: 'spine', weight: 0.7 },
      { jointId: 'neck', weight: 0.3 },
    ],
    [
      { jointId: 'neck', weight: 0.75 },
      { jointId: 'spine', weight: 0.25 },
    ],
  );
  addLimbSegment(
    worldPos('neck'),
    [0, 1.72 + seedPhase, 0],
    0.075,
    0.115,
    headRgb,
    [
      { jointId: 'neck', weight: 0.6 },
      { jointId: 'head', weight: 0.4 },
    ],
    [
      { jointId: 'head', weight: 0.9 },
      { jointId: 'neck', weight: 0.1 },
    ],
    [{ jointId: 'head', weight: 1 }],
  );
  for (const side of ['left', 'right'] as const) {
    const sh = side === 'left' ? 'leftShoulder' : 'rightShoulder';
    const el = side === 'left' ? 'leftElbow' : 'rightElbow';
    const wr = side === 'left' ? 'leftWrist' : 'rightWrist';
    const sign = side === 'left' ? 1 : -1;
    addLimbSegment(
      worldPos(sh),
      worldPos(el),
      0.068,
      0.056,
      torsoRgb,
      [
        { jointId: sh, weight: 0.8 },
        { jointId: 'spine', weight: 0.2 },
      ],
      [
        { jointId: sh, weight: 0.75 },
        { jointId: el, weight: 0.25 },
      ],
      [
        { jointId: sh, weight: 0.45 },
        { jointId: el, weight: 0.55 },
      ],
    );
    addLimbSegment(
      worldPos(el),
      worldPos(wr),
      0.055,
      0.045,
      headRgb,
      [
        { jointId: el, weight: 0.8 },
        { jointId: sh, weight: 0.2 },
      ],
      [
        { jointId: el, weight: 0.85 },
        { jointId: wr, weight: 0.15 },
      ],
      [
        { jointId: el, weight: 0.5 },
        { jointId: wr, weight: 0.5 },
      ],
    );
    const wPos = worldPos(wr);
    addLimbSegment(
      wPos,
      [wPos[0] + sign * 0.11, wPos[1] - 0.02, 0],
      0.045,
      0.032,
      headRgb,
      [
        { jointId: wr, weight: 0.85 },
        { jointId: el, weight: 0.15 },
      ],
      [{ jointId: wr, weight: 1 }],
      [{ jointId: wr, weight: 1 }],
    );
    const hp = side === 'left' ? 'leftHip' : 'rightHip';
    const kn = side === 'left' ? 'leftKnee' : 'rightKnee';
    const an = side === 'left' ? 'leftAnkle' : 'rightAnkle';
    addLimbSegment(
      worldPos(hp),
      worldPos(kn),
      0.085,
      0.066,
      limbRgb,
      [
        { jointId: hp, weight: 0.8 },
        { jointId: 'hips', weight: 0.2 },
      ],
      [
        { jointId: hp, weight: 0.78 },
        { jointId: kn, weight: 0.22 },
      ],
      [
        { jointId: hp, weight: 0.45 },
        { jointId: kn, weight: 0.55 },
      ],
    );
    addLimbSegment(
      worldPos(kn),
      worldPos(an),
      0.064,
      0.048,
      limbRgb,
      [
        { jointId: kn, weight: 0.8 },
        { jointId: hp, weight: 0.2 },
      ],
      [
        { jointId: kn, weight: 0.85 },
        { jointId: an, weight: 0.15 },
      ],
      [
        { jointId: kn, weight: 0.5 },
        { jointId: an, weight: 0.5 },
      ],
    );
    const aPos = worldPos(an);
    addLimbSegment(
      aPos,
      [aPos[0], 0.02, 0.14],
      0.052,
      0.042,
      limbRgb,
      [
        { jointId: an, weight: 0.85 },
        { jointId: kn, weight: 0.15 },
      ],
      [{ jointId: an, weight: 1 }],
      [{ jointId: an, weight: 1 }],
    );
  }

  const meshId = 'humanoid-mesh';
  const meshNodeId = 'humanoid-node';
  const sceneId = options.sceneId ?? 'legacy-mannequin';
  const scene: SceneDocumentV1 = {
    version: 1,
    id: sceneId,
    activeCameraNodeId: 'main-camera',
    nodes: {
      'main-camera': {
        id: 'main-camera',
        parentId: null,
        name: 'Character Camera',
        translation: [0, 0.95, 3.2],
        rotation: [0, 0, 0],
        scale: [1, 1, 1],
        camera: {
          projection: 'perspective',
          verticalFovDeg: 40,
          near: 0.05,
          far: 100,
          target: [0, 0.9, 0],
        },
      },
      'ambient-light': {
        id: 'ambient-light',
        parentId: null,
        name: 'Studio Ambient',
        translation: [0, 0, 0],
        rotation: [0, 0, 0],
        scale: [1, 1, 1],
        light: { kind: 'ambient', color: [1, 1, 1], intensity: 0.45 },
      },
      'key-light': {
        id: 'key-light',
        parentId: null,
        name: 'Character Key Light',
        translation: [2.5, 4.0, 4.5],
        rotation: [0, 0, 0],
        scale: [1, 1, 1],
        light: { kind: 'directional', color: [1, 0.98, 0.94], intensity: 1.35 },
      },
      [meshNodeId]: {
        id: meshNodeId,
        parentId: null,
        name: 'Humanoid Character',
        translation: [0, 0, 0],
        rotation: [0, 0, 0],
        scale: [1, 1, 1],
        meshId,
        materialId: 'humanoid-mat',
      },
    },
    materials: {
      'humanoid-mat': {
        name: 'Character PBR',
        color: [1, 1, 1],
        metallicFactor: 0.08,
        roughnessFactor: 0.62,
        emissiveFactor: [0, 0, 0],
      },
    },
    meshes: {
      [meshId]: {
        id: meshId,
        name: 'Legacy Mannequin Mesh',
        positions,
        normals,
        uvs,
        colors,
        indices,
        primitiveMode: 'triangles',
      },
    },
    rigs: [{ version: 1, meshNodeId, joints, weights }],
  };

  return {
    scene,
    meshId,
    meshNodeId,
    vertexCount: positions.length / 3,
    triangleCount: indices.length / 3,
  };
}
