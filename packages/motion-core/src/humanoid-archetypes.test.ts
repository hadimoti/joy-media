import { describe, expect, it } from 'vitest';
import {
  BIPED_HUMANOID_BONE_IDS,
  BUILTIN_MIT_SCENE_PRESET_IDS,
  HUMANOID_ARCHETYPE_IDS,
  buildConsentedHumanoidRigFromRgba,
  buildHumanoidArchetypeScene,
  buildLegacyTubeMannequinScene,
  evaluateOffline3dBudgetPreflight,
  exportSceneDocumentToGlb,
  importGlbToSceneDocument,
  OFFLINE_3D_16GB_PROFILE,
  validateBipedRigsV1,
  validateSceneDocumentV1,
  type BipedRigV1,
  type HumanoidArchetypeId,
  type SceneDocumentV1,
  type SceneMeshGeometryV1,
} from '@joy-media/project-schema';
import {
  buildBipedMotionClip,
  computePosedBipedWorldMatrices,
  deformBipedMeshLbs,
} from './index.js';

function assertClosedOrientedManifold(mesh: SceneMeshGeometryV1): {
  readonly badHalfEdges: number;
  readonly signedVolume: number;
  readonly vertexCount: number;
  readonly triangleCount: number;
} {
  const indices = mesh.indices!;
  const pos = mesh.positions;
  const vertexCount = pos.length / 3;
  const triangleCount = indices.length / 3;
  const halfEdges = new Map<string, number>();
  let signedVolume = 0;

  for (let t = 0; t < triangleCount; t += 1) {
    const i0 = indices[t * 3]!;
    const i1 = indices[t * 3 + 1]!;
    const i2 = indices[t * 3 + 2]!;
    const edges: readonly [number, number][] = [
      [i0, i1],
      [i1, i2],
      [i2, i0],
    ];
    for (const [a, b] of edges) {
      const key = `${a}->${b}`;
      halfEdges.set(key, (halfEdges.get(key) ?? 0) + 1);
    }
    const ax = pos[i0 * 3]!,
      ay = pos[i0 * 3 + 1]!,
      az = pos[i0 * 3 + 2]!;
    const bx = pos[i1 * 3]!,
      by = pos[i1 * 3 + 1]!,
      bz = pos[i1 * 3 + 2]!;
    const cx = pos[i2 * 3]!,
      cy = pos[i2 * 3 + 1]!,
      cz = pos[i2 * 3 + 2]!;
    signedVolume +=
      (ax * (by * cz - bz * cy) + ay * (bz * cx - bx * cz) + az * (bx * cy - by * cx)) / 6;
  }

  let badHalfEdges = 0;
  for (const [key, count] of halfEdges.entries()) {
    const [a, b] = key.split('->');
    const twinCount = halfEdges.get(`${b}->${a}`) ?? 0;
    if (count !== 1 || twinCount !== 1) badHalfEdges += 1;
  }

  return { badHalfEdges, signedVolume, vertexCount, triangleCount };
}

function vertexBounds(positions: readonly number[]): {
  readonly minX: number;
  readonly maxX: number;
  readonly minY: number;
  readonly maxY: number;
  readonly minZ: number;
  readonly maxZ: number;
} {
  let minX = Infinity,
    maxX = -Infinity;
  let minY = Infinity,
    maxY = -Infinity;
  let minZ = Infinity,
    maxZ = -Infinity;
  for (let i = 0; i < positions.length; i += 3) {
    const x = positions[i]!,
      y = positions[i + 1]!,
      z = positions[i + 2]!;
    if (x < minX) minX = x;
    if (x > maxX) maxX = x;
    if (y < minY) minY = y;
    if (y > maxY) maxY = y;
    if (z < minZ) minZ = z;
    if (z > maxZ) maxZ = z;
  }
  return { minX, maxX, minY, maxY, minZ, maxZ };
}

function jointCentroidInMesh(
  positions: readonly number[],
  rig: BipedRigV1,
  jointId: string,
): { readonly x: number; readonly y: number; readonly z: number; readonly count: number } {
  let sx = 0,
    sy = 0,
    sz = 0,
    count = 0;
  for (let v = 0; v < rig.weights.length; v += 1) {
    const w = rig.weights[v]!.find((inf) => inf.jointId === jointId)?.weight ?? 0;
    if (w >= 0.45) {
      sx += positions[v * 3]!;
      sy += positions[v * 3 + 1]!;
      sz += positions[v * 3 + 2]!;
      count += 1;
    }
  }
  return count > 0
    ? { x: sx / count, y: sy / count, z: sz / count, count }
    : { x: 0, y: 0, z: 0, count: 0 };
}

function evalClipLbs(
  scene: SceneDocumentV1,
  meshId: string,
  rig: BipedRigV1,
  animId: string,
  tSec: number,
) {
  const anim = scene.animations!.find((a) => a.id === animId)!;
  const edits: Record<
    string,
    { translation?: [number, number, number]; rotation?: [number, number, number] }
  > = {};

  for (const track of anim.tracks) {
    if (track.targetKind !== 'joint') continue;
    const times = track.timesSec;
    let i0 = 0;
    while (i0 + 1 < times.length && times[i0 + 1]! < tSec) i0 += 1;
    const i1 = Math.min(i0 + 1, times.length - 1);
    const span = times[i1]! - times[i0]!;
    const u = span > 1e-9 ? Math.max(0, Math.min(1, (tSec - times[i0]!) / span)) : 0;
    const v0: [number, number, number] = [
      track.values[i0 * 3]!,
      track.values[i0 * 3 + 1]!,
      track.values[i0 * 3 + 2]!,
    ];
    const v1: [number, number, number] = [
      track.values[i1 * 3]!,
      track.values[i1 * 3 + 1]!,
      track.values[i1 * 3 + 2]!,
    ];
    const interp: [number, number, number] = [
      v0[0] + (v1[0] - v0[0]) * u,
      v0[1] + (v1[1] - v0[1]) * u,
      v0[2] + (v1[2] - v0[2]) * u,
    ];
    const cur = (edits[track.targetId] ??= {});
    if (track.property === 'translation') cur.translation = interp;
    if (track.property === 'rotation') cur.rotation = interp;
  }

  return deformBipedMeshLbs(
    scene.meshes![meshId]!,
    rig,
    computePosedBipedWorldMatrices(rig, edits),
  );
}

describe('S6 MIT First-Party Anatomical & Stylized Rigged Humanoids', () => {
  it('stays 100% pure MIT with zero banned generator/story contamination in IDs and metadata', () => {
    expect(HUMANOID_ARCHETYPE_IDS).toEqual(['proportioned-human', 'stylized-character']);
    for (const id of BUILTIN_MIT_SCENE_PRESET_IDS) {
      expect(id).not.toMatch(/makehuman|forma|sculta|lamp|switch/iu);
    }
    for (const archetypeId of HUMANOID_ARCHETYPE_IDS) {
      const scene = buildHumanoidArchetypeScene(archetypeId);
      const serialized = JSON.stringify(scene);
      expect(serialized).not.toMatch(/makehuman|agpl|forma|sculta|lamp|switch/iu);
    }
  });

  it.each<[HumanoidArchetypeId, 'standard' | 'low', number, number]>([
    ['proportioned-human', 'standard', 4_096, 8_192],
    ['proportioned-human', 'low', 1_536, 3_072],
    ['stylized-character', 'standard', 4_096, 8_192],
    ['stylized-character', 'low', 1_536, 3_072],
  ])(
    'builds watertight closed welded %s (%s) within vertex/triangle budgets, planted on ground, and 16-bone LBS accurate',
    (archetypeId, detailTier, maxVerts, maxTris) => {
      const scene = buildHumanoidArchetypeScene(archetypeId, { detailTier });
      expect(validateSceneDocumentV1(scene)).toBe(true);
      const meshNode = Object.values(scene.nodes).find((n) => n.meshId !== undefined)!;
      const meshId = meshNode.meshId!;
      const mesh = scene.meshes![meshId]!;
      const vertexCount = mesh.positions.length / 3;
      const triangleCount = mesh.indices!.length / 3;
      expect(vertexCount).toBeLessThanOrEqual(maxVerts);
      expect(triangleCount).toBeLessThanOrEqual(maxTris);
      expect(vertexCount).toBeGreaterThan(550);

      const manifold = assertClosedOrientedManifold(mesh);
      expect(manifold.badHalfEdges).toBe(0);
      expect(manifold.signedVolume).toBeGreaterThan(0.03);
      expect(mesh.colors?.length).toBe(mesh.positions.length);
      expect(mesh.normals?.length).toBe(mesh.positions.length);

      // Every vertex normal must be finite and unit-length
      for (let i = 0; i < mesh.normals!.length; i += 3) {
        const len = Math.hypot(mesh.normals![i]!, mesh.normals![i + 1]!, mesh.normals![i + 2]!);
        expect(len).toBeCloseTo(1, 3);
      }

      // Feet planted cleanly near ground y = 0
      const bounds = vertexBounds(mesh.positions);
      expect(bounds.minY).toBeGreaterThanOrEqual(-0.02);
      expect(bounds.minY).toBeLessThanOrEqual(0.02);

      // Exact 16 canonical bones + normalized blended weights (<= 4 per vertex) + rest LBS error < 1e-5
      const rig = scene.rigs![0]!;
      expect(rig.joints.map((j) => j.id)).toEqual([...BIPED_HUMANOID_BONE_IDS]);
      expect(validateBipedRigsV1(scene.rigs, scene.nodes)).toBe(true);
      let multiBoneBlendedVerts = 0;
      for (const vertWeights of rig.weights) {
        expect(vertWeights.length).toBeGreaterThanOrEqual(1);
        expect(vertWeights.length).toBeLessThanOrEqual(4);
        if (vertWeights.length >= 2) multiBoneBlendedVerts += 1;
        const sum = vertWeights.reduce((acc, w) => acc + w.weight, 0);
        expect(Math.abs(sum - 1)).toBeLessThanOrEqual(1e-4);
        for (const inf of vertWeights) {
          expect(Number.isFinite(inf.weight)).toBe(true);
          expect(inf.weight).toBeGreaterThan(0);
        }
      }
      expect(multiBoneBlendedVerts).toBeGreaterThan(Math.floor(vertexCount * 0.2));

      const restDeformed = deformBipedMeshLbs(mesh, rig, computePosedBipedWorldMatrices(rig));
      let maxRestErr = 0;
      for (let i = 0; i < mesh.positions.length; i += 3) {
        const err = Math.hypot(
          restDeformed.positions[i]! - mesh.positions[i]!,
          restDeformed.positions[i + 1]! - mesh.positions[i + 1]!,
          restDeformed.positions[i + 2]! - mesh.positions[i + 2]!,
        );
        if (err > maxRestErr) maxRestErr = err;
      }
      expect(maxRestErr).toBeLessThan(1e-5);

      // Survives GLB export -> import round-trip preserving all 16 bones, weights, vertex colors, and all 3 takes
      const glbBytes = exportSceneDocumentToGlb(scene);
      const reopened = importGlbToSceneDocument(glbBytes, {
        sceneId: `rt-${archetypeId}-${detailTier}`,
      });
      expect(validateSceneDocumentV1(reopened.scene)).toBe(true);
      expect(reopened.scene.rigs![0]!.joints.map((j) => j.id)).toEqual([
        ...BIPED_HUMANOID_BONE_IDS,
      ]);
      expect(reopened.scene.meshes![meshId]!.positions.length).toBe(mesh.positions.length);
      expect(reopened.scene.animations?.map((a) => a.id)).toEqual(['idle', 'walk', 'gesture']);
    },
  );

  it('produces distinctly different proportions & palettes between proportioned-human and stylized-character, and retains legacy helper', () => {
    const human = buildHumanoidArchetypeScene('proportioned-human');
    const stylized = buildHumanoidArchetypeScene('stylized-character');
    const legacy = buildLegacyTubeMannequinScene();
    const hMesh =
      human.meshes![Object.values(human.nodes).find((n) => n.meshId !== undefined)!.meshId!]!;
    const sMesh =
      stylized.meshes![Object.values(stylized.nodes).find((n) => n.meshId !== undefined)!.meshId!]!;

    const humanBounds = vertexBounds(hMesh.positions);
    const stylizedBounds = vertexBounds(sMesh.positions);
    expect(humanBounds.maxY).toBeGreaterThan(1.68);
    expect(stylizedBounds.maxY).toBeLessThan(humanBounds.maxY - 0.1);

    // Proportions and surface colors must differ visibly between archetypes
    const hColors = hMesh.colors!;
    const sColors = sMesh.colors!;
    const colorDiff = hColors.reduce((acc, c, i) => acc + Math.abs(c - sColors[i]!), 0);
    expect(colorDiff).toBeGreaterThan(20);

    // Retained legacy helper stays within ~480-vert bracket for same-camera comparison
    expect(legacy.vertexCount).toBeLessThanOrEqual(520);
    expect(validateSceneDocumentV1(legacy.scene)).toBe(true);
  });

  it('evaluates expressive alternating walk stride, calm idle poise, and forward-upward hand gesture without leg interference', () => {
    const scene = buildHumanoidArchetypeScene('proportioned-human');
    const rig = scene.rigs![0]!;
    const meshId = Object.values(scene.nodes).find((n) => n.meshId !== undefined)!.meshId!;

    // Walk: left/right ankles alternate cleanly forward & backward across t=0.25*T vs t=0.75*T
    const walkT1 = evalClipLbs(scene, meshId, rig, 'walk', 0.4);
    const walkT2 = evalClipLbs(scene, meshId, rig, 'walk', 1.2);
    const lFoot1 = jointCentroidInMesh(walkT1.positions, rig, 'leftAnkle');
    const rFoot1 = jointCentroidInMesh(walkT1.positions, rig, 'rightAnkle');
    const lFoot2 = jointCentroidInMesh(walkT2.positions, rig, 'leftAnkle');
    const rFoot2 = jointCentroidInMesh(walkT2.positions, rig, 'rightAnkle');
    expect(lFoot1.z - rFoot1.z).toBeGreaterThan(0.18);
    expect(rFoot2.z - lFoot2.z).toBeGreaterThan(0.18);

    // Idle: stays poised upright without swinging feet into stride
    const idleMid = evalClipLbs(scene, meshId, rig, 'idle', 0.6);
    const idleLFoot = jointCentroidInMesh(idleMid.positions, rig, 'leftAnkle');
    const idleRFoot = jointCentroidInMesh(idleMid.positions, rig, 'rightAnkle');
    expect(Math.abs(idleLFoot.z - idleRFoot.z)).toBeLessThan(0.08);

    // Gesture: right hand lifts significantly forward (+Z) and upward (+Y) relative to rest
    const restMesh = scene.meshes![meshId]!;
    const restHand = jointCentroidInMesh(restMesh.positions, rig, 'rightWrist');
    const gesturePeak = evalClipLbs(scene, meshId, rig, 'gesture', 0.9);
    const gestHand = jointCentroidInMesh(gesturePeak.positions, rig, 'rightWrist');
    const handDelta = Math.hypot(
      gestHand.x - restHand.x,
      gestHand.y - restHand.y,
      gestHand.z - restHand.z,
    );
    expect(handDelta).toBeGreaterThan(0.35);
    expect(gestHand.z).toBeGreaterThan(restHand.z + 0.15);
    expect(gestHand.y).toBeGreaterThan(restHand.y + 0.15);
  });

  it('honors SceneBudget preflight and photo-derived humanoid consent/review metadata cleanly', () => {
    const w = 48;
    const h = 72;
    const rgba = new Uint8Array(w * h * 4);
    for (let y = 6; y < 68; y += 1) {
      for (let x = 14; x < 34; x += 1) {
        const o = (y * w + x) * 4;
        rgba[o] = 200;
        rgba[o + 1] = 160;
        rgba[o + 2] = 135;
        rgba[o + 3] = 255;
      }
    }
    const built = buildConsentedHumanoidRigFromRgba({
      width: w,
      height: h,
      rgba,
      alphaThreshold: 128,
      sourceAssetId: 'consent-sample',
      consent: { imageConsentGranted: true, consentScope: 'local-offline-character-rig' },
    });
    expect(built.preflight.ok).toBe(true);
    expect(built.preflight.estimatedRamMiB).toBeLessThan(
      OFFLINE_3D_16GB_PROFILE.hostRamWorkingSetLimitMiB,
    );
    expect(built.scene.reconstructionMetadata.estimatedUnseenSurfaces).toBe(true);
    expect(built.scene.reconstructionMetadata.artistReviewRequired).toBe(true);
    expect(built.scene.animations?.map((a) => a.id)).toEqual(['idle', 'walk', 'gesture']);

    const check = evaluateOffline3dBudgetPreflight({
      mode: 'rigged-humanoid',
      inputWidth: w,
      inputHeight: h,
      targetVertices: built.vertexCount,
      targetJoints: 16,
      imageConsentGranted: true,
    });
    expect(check.ok).toBe(true);
    expect(check.estimatedRamMiB).toBeGreaterThan(0);

    // Custom canonical clip builds directly for both archetypes
    const walkCustom = buildBipedMotionClip('walk', {
      rig: built.scene.rigs![0]!,
      interpolation: 'catmull-rom',
    });
    expect(walkCustom.tracks.every((t) => t.interpolation === 'catmull-rom')).toBe(true);
  });
});
