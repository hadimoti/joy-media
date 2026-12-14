import { describe, expect, it } from 'vitest';
import type { SpikeProject } from './model.js';
import {
  createTimeRemapCursor,
  sampleTimeRemap,
  sourceTimeAtVideoClipTime,
  validateSpikeProject,
  validateTimeRemap,
  type TimeRemapV2,
} from './model.js';
import { rational } from './time.js';
import { validateSceneDocumentV1 } from './v1.js';
import {
  BIPED_HUMANOID_BONE_IDS,
  buildConsentedHumanoidRigFromRgba,
  MAX_BIPED_JOINTS,
  MAX_BIPED_RIGS,
  MAX_BIPED_VERTICES,
} from './biped-rig.js';
import {
  assertOffline3dBudgetPreflight,
  evaluateOffline3dBudgetPreflight,
  OFFLINE_3D_16GB_PROFILE,
  Offline3dBudgetError,
} from './offline-3d-budget.js';
import { exportSceneDocumentToGlb, importGlbToSceneDocument } from './scene-interchange.js';

function baseProject(): SpikeProject {
  return {
    schemaVersion: 0,
    id: 'proj-1',
    rootCompositionId: 'comp-root',
    compositions: {
      'comp-root': {
        id: 'comp-root',
        name: 'Root',
        width: 1080,
        height: 1920,
        frameRate: rational(30000, 1001),
        durationUs: 10_000_000,
        tracks: [
          {
            id: 'track-1',
            kind: 'video',
            order: 0,
            enabled: true,
            clips: [
              {
                kind: 'video',
                id: 'clip-a',
                startUs: 0,
                durationUs: 2_000_000,
                assetId: 'asset-a',
                sourceInUs: 10_000_000,
              },
            ],
          },
        ],
      },
    },
  };
}

describe('validateSpikeProject', () => {
  it('accepts a valid project', () => {
    expect(validateSpikeProject(baseProject())).toEqual([]);
  });

  it('maps reversed clips from their timeline-start source time', () => {
    const clip = {
      kind: 'video' as const,
      id: 'reverse',
      startUs: 1_000_000,
      durationUs: 2_000_000,
      assetId: 'asset-a',
      sourceInUs: 9_000_000,
      reversed: true,
    };
    expect(sourceTimeAtVideoClipTime(clip, 1_000_000)).toBe(9_000_000);
    expect(sourceTimeAtVideoClipTime(clip, 1_500_000)).toBe(8_500_000);
  });

  it('samples a validated monotonic time-remap curve in clip-local time', () => {
    const clip = {
      kind: 'video' as const,
      id: 'remapped',
      startUs: 1_000_000,
      durationUs: 2_000_000,
      assetId: 'asset-a',
      sourceInUs: 10_000_000,
      timeRemap: {
        version: 2 as const,
        direction: 'forward' as const,
        keyframes: [
          { timeUs: 0, sourceTimeUs: 10_000_000, interpolation: 'linear' as const },
          { timeUs: 1_000_000, sourceTimeUs: 12_000_000, interpolation: 'linear' as const },
          { timeUs: 2_000_000, sourceTimeUs: 12_000_000, interpolation: 'hold' as const },
        ],
      },
    };
    expect(validateTimeRemap(clip.timeRemap, clip.durationUs)).toEqual([]);
    expect(sourceTimeAtVideoClipTime(clip, 1_500_000)).toBe(11_000_000);
    expect(sourceTimeAtVideoClipTime(clip, 2_000_000)).toBe(12_000_000);
  });

  it('rejects non-monotonic or non-zero-start remaps', () => {
    const remap = {
      version: 2 as const,
      direction: 'forward' as const,
      keyframes: [
        { timeUs: 100, sourceTimeUs: 10, interpolation: 'linear' as const },
        { timeUs: 200, sourceTimeUs: 5, interpolation: 'linear' as const },
      ],
    };
    expect(validateTimeRemap(remap, 1_000)).toEqual([
      'source times must be monotonic for forward remap',
      'first keyframe must start at clip-local time 0',
    ]);
  });

  it('flags a missing root composition', () => {
    const project = { ...baseProject(), rootCompositionId: 'nope' };
    const codes = validateSpikeProject(project).map((d) => d.code);
    expect(codes).toContain('PROJECT_SCHEMA_MISSING_ROOT');
  });

  it('flags zero-duration clips', () => {
    const project = baseProject();
    const mutated: SpikeProject = JSON.parse(JSON.stringify(project));
    (mutated.compositions['comp-root']!.tracks[0]!.clips[0] as any).durationUs = 0;
    const codes = validateSpikeProject(mutated).map((d) => d.code);
    expect(codes).toContain('PROJECT_SCHEMA_BAD_CLIP_RANGE');
  });

  it('rejects duplicate track and clip ids at the project boundary', () => {
    const project = baseProject();
    const mutated: SpikeProject = JSON.parse(JSON.stringify(project));
    const root = mutated.compositions['comp-root']!;
    const originalTrack = root.tracks[0]!;
    const originalClip = originalTrack.clips[0]!;
    (root.tracks as Array<unknown>).push({
      ...originalTrack,
      clips: [{ ...originalClip }, { ...originalClip }],
    });
    const codes = validateSpikeProject(mutated).map((diagnostic) => diagnostic.code);
    expect(codes).toContain('PROJECT_SCHEMA_DUPLICATE_TRACK_ID');
    expect(codes).toContain('PROJECT_SCHEMA_DUPLICATE_CLIP_ID');
  });

  it('accepts freeze (0) and in-range playback rates', () => {
    const project = baseProject();
    const mutated: SpikeProject = JSON.parse(JSON.stringify(project));
    (mutated.compositions['comp-root']!.tracks[0]!.clips[0] as any).playbackRate = 0;
    expect(validateSpikeProject(mutated)).toEqual([]);
    (mutated.compositions['comp-root']!.tracks[0]!.clips[0] as any).playbackRate = 2;
    expect(validateSpikeProject(mutated)).toEqual([]);
  });

  it('flags out-of-range playback rates', () => {
    const project = baseProject();
    const mutated: SpikeProject = JSON.parse(JSON.stringify(project));
    (mutated.compositions['comp-root']!.tracks[0]!.clips[0] as any).playbackRate = 0.05;
    const codes = validateSpikeProject(mutated).map((d) => d.code);
    expect(codes).toContain('PROJECT_SCHEMA_BAD_PLAYBACK_RATE');
  });

  it('flags references to unknown compositions', () => {
    const project = baseProject();
    const mutated: SpikeProject = JSON.parse(JSON.stringify(project));
    (mutated.compositions['comp-root']!.tracks[0] as any).clips.push({
      kind: 'composition',
      id: 'clip-nested',
      startUs: 2_000_000,
      durationUs: 1_000_000,
      compositionId: 'comp-missing',
      childOffsetUs: 0,
    });
    const codes = validateSpikeProject(mutated).map((d) => d.code);
    expect(codes).toContain('PROJECT_SCHEMA_MISSING_COMPOSITION');
  });

  it('detects composition cycles (§19.6 recursion detection)', () => {
    const project = baseProject();
    const mutated: SpikeProject = JSON.parse(JSON.stringify(project));
    const compositions = mutated.compositions as any;
    compositions['comp-a'] = {
      id: 'comp-a',
      name: 'A',
      width: 1080,
      height: 1920,
      frameRate: rational(30, 1),
      durationUs: 5_000_000,
      tracks: [
        {
          id: 'track-a',
          kind: 'video',
          order: 0,
          enabled: true,
          clips: [
            {
              kind: 'composition',
              id: 'clip-b-in-a',
              startUs: 0,
              durationUs: 1_000_000,
              compositionId: 'comp-b',
              childOffsetUs: 0,
            },
          ],
        },
      ],
    };
    compositions['comp-b'] = {
      id: 'comp-b',
      name: 'B',
      width: 1080,
      height: 1920,
      frameRate: rational(30, 1),
      durationUs: 5_000_000,
      tracks: [
        {
          id: 'track-b',
          kind: 'video',
          order: 0,
          enabled: true,
          clips: [
            {
              kind: 'composition',
              id: 'clip-a-in-b',
              startUs: 0,
              durationUs: 1_000_000,
              compositionId: 'comp-a',
              childOffsetUs: 0,
            },
          ],
        },
      ],
    };
    const codes = validateSpikeProject(mutated).map((d) => d.code);
    expect(codes).toContain('PROJECT_SCHEMA_COMPOSITION_CYCLE');
  });
});

describe('biped scene rig validation', () => {
  function fixture() {
    const hierarchy: [string, string | null][] = [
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
    const joints = hierarchy.map(([id, parentId]) => ({
      id,
      parentId,
      role: id,
      translation: [0, 0, 0],
      rotation: [0, 0, 0],
      scale: [1, 1, 1],
      future: 'kept',
    }));
    return {
      version: 1,
      id: 'scene',
      future: { kept: true },
      materials: {},
      nodes: {
        mesh: {
          id: 'mesh',
          parentId: null,
          name: 'Mesh',
          model: 'mesh.glb',
          translation: [0, 0, 0],
          rotation: [0, 0, 0],
          scale: [1, 1, 1],
        },
      },
      rigs: [
        {
          version: 1,
          meshNodeId: 'mesh',
          joints,
          weights: [
            [
              { jointId: 'hips', weight: 0.4 },
              { jointId: 'spine', weight: 0.6 },
            ],
          ],
          future: 42,
        },
      ],
    };
  }

  it('accepts an optional rig and preserves unknown fields without mutation', () => {
    const scene = fixture();
    const original = structuredClone(scene);
    expect(validateSceneDocumentV1(scene)).toBe(true);
    expect(scene).toEqual(original);
    expect(validateSceneDocumentV1({ ...scene, rigs: undefined })).toBe(true);
  });

  it('rejects invalid weights, influences and mesh references', () => {
    for (const weights of [
      [[]],
      [[{ jointId: 'hips', weight: 0.5 }]],
      [[{ jointId: 'hips', weight: NaN }]],
      [
        [
          { jointId: 'hips', weight: -1 },
          { jointId: 'spine', weight: 2 },
        ],
      ],
      [[{ jointId: 'unknown', weight: 1 }]],
      [
        [
          { jointId: 'hips', weight: 0.5 },
          { jointId: 'hips', weight: 0.5 },
        ],
      ],
      [Array.from({ length: 5 }, () => ({ jointId: 'hips', weight: 0.2 }))],
    ]) {
      const scene = fixture();
      scene.rigs[0]!.weights = weights;
      expect(validateSceneDocumentV1(scene)).toBe(false);
    }
    const scene = fixture();
    scene.rigs[0]!.meshNodeId = 'missing';
    expect(validateSceneDocumentV1(scene)).toBe(false);
  });

  it('rejects malformed, disconnected, cyclic and anatomically misparented skeletons', () => {
    for (const mutate of [
      (s: ReturnType<typeof fixture>) => {
        s.rigs[0]!.joints[0]!.parentId = 'head';
      },
      (s: ReturnType<typeof fixture>) => {
        s.rigs[0]!.joints[1]!.parentId = 'head';
      },
      (s: ReturnType<typeof fixture>) => {
        s.rigs[0]!.joints[1]!.parentId = 'missing';
      },
      (s: ReturnType<typeof fixture>) => {
        s.rigs[0]!.joints[2]!.parentId = null;
      },
      (s: ReturnType<typeof fixture>) => {
        s.rigs[0]!.joints[3]!.parentId = 'leftFoot';
      },
      (s: ReturnType<typeof fixture>) => {
        s.rigs[0]!.joints[2]!.role = 'hips';
      },
      (s: ReturnType<typeof fixture>) => {
        s.rigs[0]!.joints[2]!.rotation[0] = Infinity;
      },
      (s: ReturnType<typeof fixture>) => {
        s.rigs[0]!.joints[2]!.id = 'hips';
      },
    ]) {
      const scene = fixture();
      mutate(scene);
      expect(validateSceneDocumentV1(scene)).toBe(false);
    }
  });

  it('bounds rigs, joints and total vertex weights before walking them', () => {
    const scene = fixture();
    const rig = scene.rigs[0]!;
    expect(validateSceneDocumentV1({ ...scene, rigs: Array(MAX_BIPED_RIGS + 1).fill(rig) })).toBe(
      false,
    );
    expect(
      validateSceneDocumentV1({
        ...scene,
        rigs: [{ ...rig, joints: Array(MAX_BIPED_JOINTS + 1).fill(rig.joints[0]) }],
      }),
    ).toBe(false);
    expect(
      validateSceneDocumentV1({
        ...scene,
        rigs: [{ ...rig, weights: Array(MAX_BIPED_VERTICES + 1).fill(rig.weights[0]) }],
      }),
    ).toBe(false);
    const other = { ...scene.nodes.mesh, id: 'other' };
    expect(
      validateSceneDocumentV1({
        ...scene,
        nodes: { ...scene.nodes, other },
        rigs: [
          { ...rig, weights: Array(MAX_BIPED_VERTICES).fill(rig.weights[0]) },
          { ...rig, meshNodeId: 'other' },
        ],
      }),
    ).toBe(false);
  });

  it('builds an offline 16-bone consented humanoid rig from PNG RGBA with artist review labels and GLB round-trip', () => {
    const width = 48;
    const height = 72;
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

    expect(() =>
      buildConsentedHumanoidRigFromRgba({
        width,
        height,
        rgba,
        alphaThreshold: 128,
        sourceAssetId: 'char-1',
        consent: { imageConsentGranted: false, consentScope: 'local-offline-character-rig' },
      }),
    ).toThrow(
      expect.objectContaining({ code: 'HUMANOID_CONSENT_REQUIRED', cloudFallbackAttempted: false }),
    );

    const result = buildConsentedHumanoidRigFromRgba({
      width,
      height,
      rgba,
      alphaThreshold: 128,
      sourceAssetId: 'char-1',
      sceneId: 'hero-char',
      consent: {
        imageConsentGranted: true,
        consentScope: 'local-offline-character-rig',
        consentActor: 'artist-local',
      },
      seed: 101,
    });
    expect(result.boneIds).toEqual(BIPED_HUMANOID_BONE_IDS);
    expect(result.scene.rigs?.[0]?.joints.map((j) => j.id)).toEqual([...BIPED_HUMANOID_BONE_IDS]);
    expect(result.reconstructionMetadata).toMatchObject({
      imageConsentGranted: true,
      estimatedUnseenSurfaces: true,
      inferredSurfacesLabeled: true,
      artistReviewRequired: true,
      noCloudModelFallback: true,
    });
    const withExtra = {
      ...result.scene,
      futureHumanoidExtra: { keepMe: true },
    };
    expect(validateSceneDocumentV1(withExtra)).toBe(true);
    const reimported = importGlbToSceneDocument(exportSceneDocumentToGlb(withExtra));
    expect(reimported.scene.rigs?.[0]?.joints.map((j) => j.id)).toEqual([
      ...BIPED_HUMANOID_BONE_IDS,
    ]);
  });

  it('enforces 16 GB RTX 5070 Ti class preflight budgets without cloud model fallback', () => {
    expect(OFFLINE_3D_16GB_PROFILE.noCloudModelFallback).toBe(true);
    expect(OFFLINE_3D_16GB_PROFILE.vramBudgetMiB).toBe(16_384);

    const okPreflight = evaluateOffline3dBudgetPreflight({
      mode: 'rigged-humanoid',
      inputWidth: 512,
      inputHeight: 512,
      availableVramMiB: 13_553,
      availableRamMiB: 12_000,
      imageConsentGranted: true,
    });
    expect(okPreflight.ok).toBe(true);
    expect(okPreflight.cloudFallbackAttempted).toBe(false);

    const exceeded = evaluateOffline3dBudgetPreflight({
      mode: 'rigged-humanoid',
      inputWidth: 4096,
      inputHeight: 4096,
      targetVertices: 150_000,
      availableVramMiB: 1024,
      imageConsentGranted: true,
    });
    expect(exceeded.ok).toBe(false);
    expect(exceeded.code).toBe('LOCAL_BUDGET_EXCEEDED_NO_CLOUD_FALLBACK');
    expect(exceeded.cloudFallbackAttempted).toBe(false);
    expect(exceeded.noCloudModelFallback).toBe(true);
    expect(exceeded.guidance.length).toBeGreaterThanOrEqual(2);
    expect(exceeded.recommendedLocalOverrides?.maxInputPixels).toBeLessThanOrEqual(1_048_576);

    expect(() =>
      assertOffline3dBudgetPreflight({
        mode: 'rigged-humanoid',
        inputWidth: 256,
        inputHeight: 256,
        imageConsentGranted: true,
        localWeightsAvailable: false,
      }),
    ).toThrowError(Offline3dBudgetError);
  });
});

describe('TimeRemapV2 legacy holds and monotonic cursor', () => {
  it.each(['forward', 'reverse'] as const)(
    'matches original %s sampling before, at and after knots',
    (direction) => {
      const convert = (source: number) => (direction === 'forward' ? source : 2000 - source);
      const remap: TimeRemapV2 = {
        version: 2,
        direction,
        keyframes: [
          { timeUs: 0, sourceTimeUs: convert(20), interpolation: 'hold' },
          { timeUs: 16, sourceTimeUs: convert(72), interpolation: 'linear' },
          { timeUs: 29, sourceTimeUs: convert(112), interpolation: 'hold' },
          { timeUs: 37, sourceTimeUs: convert(280), interpolation: 'hold' },
          { timeUs: 50, sourceTimeUs: convert(290), interpolation: 'linear' },
        ],
      };
      function legacy(timeUs: number): number {
        const first = remap.keyframes[0]!;
        if (timeUs <= first.timeUs) return first.sourceTimeUs;
        for (let index = 1; index < remap.keyframes.length; index += 1) {
          const right = remap.keyframes[index]!;
          const left = remap.keyframes[index - 1]!;
          if (timeUs > right.timeUs) continue;
          if (left.interpolation === 'hold') return left.sourceTimeUs;
          return Math.round(
            left.sourceTimeUs +
              (right.sourceTimeUs - left.sourceTimeUs) *
                ((timeUs - left.timeUs) / (right.timeUs - left.timeUs)),
          );
        }
        return remap.keyframes.at(-1)!.sourceTimeUs;
      }
      const cursor = createTimeRemapCursor(remap);
      const sorted = Array.from({ length: 225 }, (_, index) => (index - 20) / 2);
      for (const time of [...sorted, ...sorted.reverse(), 37, 37, 50, 51, 0]) {
        expect(sampleTimeRemap(remap, time)).toBe(legacy(time));
        expect(cursor(time)).toBe(legacy(time));
      }
      expect(sampleTimeRemap(remap, 16)).toBe(convert(20));
      expect(sampleTimeRemap(remap, 17)).not.toBe(convert(20));
      expect(sampleTimeRemap(remap, 50)).toBe(convert(280));
      expect(sampleTimeRemap(remap, 51)).toBe(convert(290));
    },
  );
});
