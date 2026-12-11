import { describe, expect, it } from 'vitest';
import type { RenderFrameIR } from './model.js';
import { flattenRenderNodes, validateRenderFrameIR } from './model.js';
import { evaluateSceneClipAtRationalFrame, evaluateSceneDocumentAtSeconds } from './scene3d.js';
import {
  convertLegacyThreeDSceneStateToSceneDocument,
  createEmptyEditorProject,
  exportSceneDocumentToGlb,
  exportSceneDocumentToGltf,
  importGlbToSceneDocument,
  importGltfToSceneDocument,
  isPortableSceneAssetPath,
  migrateProjectLegacyThreeDScenes,
  parseGlbBinary,
  resolveSceneAssetReference,
  resolveSceneResources,
  validateJoyProjectV1,
  validateSceneDocumentV1,
} from '../../project-schema/src/index.js';

const frame: RenderFrameIR = {
  version: 1,
  compositionId: 'root',
  timeUs: 0,
  viewport: { width: 4, height: 4, dpr: 1 },
  background: { r: 0, g: 0, b: 0, a: 255 },
  nodes: [
    {
      kind: 'sprite',
      id: 'image',
      zIndex: 0,
      opacity: 1,
      transform: { translateX: 0, translateY: 0, scaleX: 1, scaleY: 1 },
      width: 1,
      height: 1,
      color: { r: 255, g: 0, b: 0, a: 255 },
    },
  ],
};

describe('RenderFrameIR', () => {
  it('accepts the minimal evaluated frame', () => {
    expect(() => validateRenderFrameIR(frame)).not.toThrow();
  });

  it('rejects missing RGBA channels at the renderer boundary', () => {
    for (const channel of ['r', 'g', 'b', 'a'] as const) {
      const color: Record<string, number> = { r: 0, g: 1, b: 2, a: 255 };
      delete color[channel];
      expect(() =>
        validateRenderFrameIR({
          ...frame,
          background: color as unknown as RenderFrameIR['background'],
        }),
      ).toThrow(new RegExp(`background\\.${channel}`));
    }
  });

  it('rejects duplicated node identities at the renderer boundary', () => {
    expect(() =>
      validateRenderFrameIR({ ...frame, nodes: [...frame.nodes, frame.nodes[0]!] }),
    ).toThrow(/unique/);
  });

  it('flattens group transforms for renderer adapters while keeping overlays out of content IR', () => {
    const grouped: RenderFrameIR = {
      ...frame,
      nodes: [
        {
          kind: 'group',
          id: 'group',
          zIndex: 0,
          opacity: 0.5,
          transform: { translateX: 2, translateY: 3, scaleX: 2, scaleY: 2 },
          children: [
            {
              ...frame.nodes[0]!,
              transform: { translateX: 1, translateY: 1, scaleX: 1, scaleY: 1 },
            },
          ],
        },
      ],
    };
    validateRenderFrameIR(grouped);
    expect(flattenRenderNodes(grouped.nodes)).toMatchObject([
      {
        id: 'image',
        opacity: 0.5,
        transform: { translateX: 4, translateY: 5, scaleX: 2, scaleY: 2 },
      },
    ]);
  });
});

describe('editable scene document foundation', () => {
  const emptyProject = () =>
    createEmptyEditorProject({
      projectId: 'fixture',
      title: 'Fixture',
      now: '2026-01-01T00:00:00Z',
      width: 100,
      height: 100,
      fps: 30,
    }).visual;
  const scene = {
    version: 1,
    id: 'scene-a',
    nodes: {
      root: {
        id: 'root',
        name: 'Root',
        parentId: null,
        translation: [0, 0, 0],
        rotation: [0, 0, 0],
        scale: [1, 1, 1],
        model: 'models/ship.gltf',
        materialId: 'paint',
      },
      camera: {
        id: 'camera',
        name: 'Camera',
        parentId: 'root',
        translation: [0, 0, 5],
        rotation: [0, 0, 0],
        scale: [1, 1, 1],
        camera: { verticalFovDeg: 45, near: 0.1, far: 100 },
      },
      light: {
        id: 'light',
        name: 'Light',
        parentId: 'root',
        translation: [0, 1, 0],
        rotation: [0, 0, 0],
        scale: [1, 1, 1],
        light: { kind: 'point', color: [1, 1, 1], intensity: 2 },
      },
    },
    materials: {
      paint: { color: [1, 0, 0], texture: 'textures/paint.png', futureField: { preserved: true } },
    },
    futureField: { preserved: true },
  };
  it('round trips editable hierarchy and unknown fields through project JSON', () => {
    const project = {
      ...emptyProject(),
      sceneDocuments: { 'scene-a': scene },
      futureField: { kept: true },
    };
    const copy = JSON.parse(JSON.stringify(project)) as typeof project;
    expect(validateSceneDocumentV1(copy.sceneDocuments['scene-a'])).toBe(true);
    expect(validateJoyProjectV1(copy).filter((d) => d.code === 'PROJECT_SCHEMA_V1_SCENES')).toEqual(
      [],
    );
    expect(copy).toEqual(project);
    copy.sceneDocuments['scene-a'].nodes.root.translation[0] = 3;
    expect(validateSceneDocumentV1(copy.sceneDocuments['scene-a'])).toBe(true);
    expect(project.sceneDocuments['scene-a'].nodes.root.translation[0]).toBe(0);
  });
  it('rejects unsupported versions, broken links, cycles and malformed scene values', () => {
    expect(validateSceneDocumentV1({ ...scene, version: 2 })).toBe(false);
    expect(
      validateSceneDocumentV1({
        ...scene,
        nodes: { ...scene.nodes, root: { ...scene.nodes.root, parentId: 'camera' } },
      }),
    ).toBe(false);
    expect(
      validateSceneDocumentV1({
        ...scene,
        nodes: { ...scene.nodes, root: { ...scene.nodes.root, materialId: 'missing' } },
      }),
    ).toBe(false);
    expect(
      validateSceneDocumentV1({
        ...scene,
        nodes: {
          ...scene.nodes,
          camera: { ...scene.nodes.camera, camera: { verticalFovDeg: 45, near: 2, far: 1 } },
        },
      }),
    ).toBe(false);
    expect(
      validateSceneDocumentV1({
        ...scene,
        materials: { paint: { color: [1, 0, 0], texture: '../outside.png' } },
      }),
    ).toBe(false);
    expect(
      validateJoyProjectV1({ ...emptyProject(), sceneDocuments: { wrong: scene } }).some(
        (d) => d.code === 'PROJECT_SCHEMA_V1_SCENES',
      ),
    ).toBe(true);
  });
  it('resolves only canonical portable relative asset paths', () => {
    expect(resolveSceneAssetReference('models/ship.gltf', 'textures/albedo.png')).toBe(
      'models/textures/albedo.png',
    );
    for (const path of [
      '/a',
      '../a',
      'a/../b',
      'C:/a',
      'https://x/a',
      'a\\b',
      'a/%2e%2e/b',
      'a//b',
      'a/CON.png',
      'a/trailing.',
    ]) {
      expect(isPortableSceneAssetPath(path)).toBe(false);
      expect(() => resolveSceneAssetReference('models/ship.gltf', path)).toThrow();
    }
  });
});

describe('SCENE-01-T1: GLB/glTF interchange, legacy conversion, loss reports & rational evaluation', () => {
  function richRiggedScene() {
    return {
      version: 1 as const,
      id: 'scene-robot-arm',
      activeCameraNodeId: 'cam-main',
      meshes: {
        'arm-mesh': {
          id: 'arm-mesh',
          name: 'ArmMesh',
          positions: [0, 0, 0, 1, 0, 0, 0, 2, 0],
          normals: [0, 0, 1, 0, 0, 1, 0, 0, 1],
          uvs: [0, 0, 1, 0, 0, 1],
          indices: [0, 1, 2],
          primitiveMode: 'triangles' as const,
        },
      },
      materials: {
        'pbr-metal': {
          name: 'BrushedSteel',
          color: [0.85, 0.25, 0.15] as const,
          alpha: 0.95,
          alphaMode: 'blend' as const,
          metallicFactor: 0.8,
          roughnessFactor: 0.25,
          emissiveFactor: [0.05, 0.02, 0] as const,
          baseColorTexture: 'textures/steel-albedo.png',
          normalTexture: 'textures/steel-normal.png',
          doubleSided: true,
        },
      },
      nodes: {
        'arm-node': {
          id: 'arm-node',
          parentId: null,
          name: 'ArmRoot',
          translation: [1, 0.5, -2] as const,
          rotation: [0, 0.25, 0] as const,
          scale: [1, 1, 1] as const,
          meshId: 'arm-mesh',
          materialId: 'pbr-metal',
        },
        'cam-main': {
          id: 'cam-main',
          parentId: null,
          name: 'MainCamera',
          translation: [0, 2, 8] as const,
          rotation: [-0.15, 0, 0] as const,
          scale: [1, 1, 1] as const,
          camera: { verticalFovDeg: 42, near: 0.1, far: 250 },
        },
        'key-light': {
          id: 'key-light',
          parentId: null,
          name: 'KeyLight',
          translation: [4, 6, 4] as const,
          rotation: [0, 0, 0] as const,
          scale: [1, 1, 1] as const,
          light: { kind: 'directional' as const, color: [1, 0.95, 0.9] as const, intensity: 2.5 },
        },
      },
      skeletons: [
        {
          version: 1 as const,
          id: 'arm-skel',
          meshNodeId: 'arm-node',
          joints: [
            {
              id: 'bone-base',
              parentId: null,
              name: 'BaseBone',
              translation: [0, 0, 0] as const,
              rotation: [0, 0, 0] as const,
              scale: [1, 1, 1] as const,
            },
            {
              id: 'bone-tip',
              parentId: 'bone-base',
              name: 'TipBone',
              translation: [0, 1, 0] as const,
              rotation: [0, 0, 0.3] as const,
              scale: [1, 1, 1] as const,
            },
          ],
          weights: [
            [{ jointId: 'bone-base', weight: 1 }],
            [
              { jointId: 'bone-base', weight: 0.5 },
              { jointId: 'bone-tip', weight: 0.5 },
            ],
            [{ jointId: 'bone-tip', weight: 1 }],
          ],
        },
      ],
      animations: [
        {
          id: 'swing',
          name: 'ArmSwing',
          durationSec: 2,
          tracks: [
            {
              targetKind: 'node' as const,
              targetId: 'arm-node',
              property: 'translation' as const,
              interpolation: 'linear' as const,
              timesSec: [0, 2],
              values: [1, 0.5, -2, 3, 0.5, -2],
            },
            {
              targetKind: 'joint' as const,
              targetId: 'bone-tip',
              property: 'rotation' as const,
              interpolation: 'linear' as const,
              timesSec: [0, 1, 2],
              values: [0, 0, 0, 0, 0, Math.PI / 2, 0, 0, 0],
            },
          ],
        },
      ],
    };
  }

  it('exports re-editable GLB with geometry, PBR materials, bones, weights & animation and parses cleanly', () => {
    const doc = richRiggedScene();
    expect(validateSceneDocumentV1(doc)).toBe(true);

    const glbBytes = exportSceneDocumentToGlb(doc);
    const view = new DataView(glbBytes.buffer, glbBytes.byteOffset, glbBytes.byteLength);
    expect(view.getUint32(0, true)).toBe(0x46546c67); // "glTF"
    expect(view.getUint32(4, true)).toBe(2);
    expect(view.getUint32(8, true)).toBe(glbBytes.byteLength);

    const parsed = parseGlbBinary(glbBytes);
    expect(parsed.validationIssues).toEqual([]);
    expect(parsed.imageUris).toEqual(['textures/steel-albedo.png', 'textures/steel-normal.png']);
    expect(
      parsed.accessorsSummary.some(
        (a) => a.type === 'VEC3' && a.count === 3 && a.min?.[0] === 0 && a.max?.[1] === 2,
      ),
    ).toBe(true);

    // Simulated machine 2 relocation with all relative textures present
    const machine2Files = new Map([
      [
        'textures/steel-albedo.png',
        { bytes: 128, resolvedLocation: '/mnt/workstation-b/proj/textures/steel-albedo.png' },
      ],
      [
        'textures/steel-normal.png',
        { bytes: 128, resolvedLocation: '/mnt/workstation-b/proj/textures/steel-normal.png' },
      ],
    ]);
    const imported = importGlbToSceneDocument(glbBytes, { availableResources: machine2Files });
    expect(imported.resourceReport.ok).toBe(true);
    expect(imported.resourceReport.missingTextures).toEqual([]);
    expect(imported.scene.id).toBe('scene-robot-arm');
    expect(imported.scene.meshes?.['arm-mesh']?.positions).toEqual(
      doc.meshes['arm-mesh'].positions,
    );
    expect(imported.scene.materials['pbr-metal']?.metallicFactor).toBeCloseTo(0.8, 5);
    expect(imported.scene.skeletons?.[0]?.joints).toHaveLength(2);
    expect(imported.scene.skeletons?.[0]?.weights[1]).toEqual([
      { jointId: 'bone-base', weight: 0.5 },
      { jointId: 'bone-tip', weight: 0.5 },
    ]);
    expect(imported.scene.animations?.[0]?.tracks).toHaveLength(2);

    // Re-edit the re-imported scene and re-export GLB
    const reEdited = {
      ...imported.scene,
      nodes: {
        ...imported.scene.nodes,
        'arm-node': { ...imported.scene.nodes['arm-node']!, translation: [5, 1, 0] as const },
      },
    };
    const reExported = importGlbToSceneDocument(exportSceneDocumentToGlb(reEdited), {
      availableResources: machine2Files,
    });
    expect(reExported.scene.nodes['arm-node']?.translation).toEqual([5, 1, 0]);

    // Also verify .gltf + .bin interchange round-trip
    const { gltf, bin } = exportSceneDocumentToGltf(doc);
    const gltfImported = importGltfToSceneDocument(gltf, bin, {
      availableResources: machine2Files,
    });
    expect(gltfImported.scene.id).toBe('scene-robot-arm');
    expect(gltfImported.resourceReport.ok).toBe(true);
  });

  it('emits an actionable missing-texture loss report on GLB re-import and rejects traversal/external URIs', () => {
    const doc = richRiggedScene();
    const glbBytes = exportSceneDocumentToGlb(doc);

    // Only albedo present; normal map missing on machine 2
    const partialFiles = new Set(['textures/steel-albedo.png']);
    const imported = importGlbToSceneDocument(glbBytes, { availableResources: partialFiles });
    expect(imported.scene.id).toBe('scene-robot-arm');
    expect(imported.resourceReport.ok).toBe(false);
    expect(imported.resourceReport.sceneValid).toBe(true);
    expect(imported.resourceReport.resolvedTextures).toHaveLength(1);
    expect(imported.resourceReport.missingTextures).toEqual([
      expect.objectContaining({
        materialId: 'pbr-metal',
        slot: 'normalTexture',
        expectedRelativePath: 'textures/steel-normal.png',
        affectedNodeIds: ['arm-node'],
        fallbackApplied: 'default-pbr-scalar',
        relinkAction: expect.stringContaining('textures/steel-normal.png'),
      }),
    ]);

    const unsafeReport = resolveSceneResources(
      {
        version: 1,
        id: 'unsafe-scene',
        nodes: {
          n1: {
            id: 'n1',
            parentId: null,
            name: 'N1',
            translation: [0, 0, 0],
            rotation: [0, 0, 0],
            scale: [1, 1, 1],
            materialId: 'm1',
          },
        },
        materials: {
          m1: {
            color: [1, 1, 1],
            texture: 'https://evil.invalid/tex.png',
            normalTexture: '../secret.png',
          },
        },
      },
      partialFiles,
    );
    expect(unsafeReport.ok).toBe(false);
    expect(unsafeReport.invalidReferences.map((r) => r.reason)).toEqual([
      'external-url',
      'traversal',
    ]);
  });

  it('converts legacy joy.3d.v1 scene state and project bindings without dropping unknown fields', () => {
    const baseProject = createEmptyEditorProject({
      projectId: 'legacy-3d',
      title: 'Legacy 3D',
      now: '2026-01-01T00:00:00Z',
      width: 1920,
      height: 1080,
      fps: 30,
    }).visual;
    const legacyState = {
      version: 1 as const,
      sceneId: 'scene-legacy',
      sourceRefs: ['models/hero.glb', 'textures/hero.png'],
      camera: { position: [0, 2, 6] as const, target: [0, 0, 0] as const },
      model: {
        position: [1, 2, 3] as const,
        rotation: [0, 0.5, 0] as const,
        scale: [2, 2, 2] as const,
      },
      light: { intensity: 1.5, color: '#ff8040' },
      material: { colors: ['#336699'] },
    };
    const converted = convertLegacyThreeDSceneStateToSceneDocument(legacyState);
    expect(validateSceneDocumentV1(converted)).toBe(true);
    expect(converted.nodes.model?.model).toBe('models/hero.glb');
    expect(converted.nodes.model?.translation).toEqual([1, 2, 3]);
    expect(converted.nodes.camera?.camera?.verticalFovDeg).toBe(50);

    const projectWithLegacy = {
      ...baseProject,
      futureKeep: { untouched: true },
      compositions: {
        ...baseProject.compositions,
        root: {
          ...baseProject.compositions.root!,
          tracks: [
            {
              id: 'track-3d',
              kind: 'video' as const,
              name: '3D',
              order: 0,
              enabled: true,
              locked: false,
              clips: [
                {
                  id: 'clip-legacy-1',
                  kind: 'video' as const,
                  assetId: 'render-1',
                  startUs: 1_000_000,
                  durationUs: 3_000_000,
                  sourceInUs: 500_000,
                },
              ],
            },
          ],
        },
      },
      pluginData: {
        ...baseProject.pluginData,
        'joy.3d.v1': { 'scene-legacy': legacyState },
        'joy.3d.clipScenes.v1': { 'clip-legacy-1': 'scene-legacy' },
        'custom.plugin': { keep: 123 },
      },
    };
    const migration = migrateProjectLegacyThreeDScenes(projectWithLegacy);
    expect(migration.migratedSceneIds).toEqual(['scene-legacy']);
    expect(migration.migratedClipIds).toEqual(['clip-legacy-1']);
    expect(migration.project.sceneDocuments?.['scene-legacy']).toBeDefined();
    expect(migration.project.sceneClips?.['clip-legacy-1']).toMatchObject({
      sceneId: 'scene-legacy',
      startUs: 1_000_000,
      durationUs: 3_000_000,
      sourceInUs: 500_000,
    });
    expect(migration.project.pluginData['custom.plugin']).toEqual({ keep: 123 });
    expect((migration.project as unknown as Record<string, unknown>).futureKeep).toEqual({
      untouched: true,
    });
    expect(validateJoyProjectV1(migration.project)).toEqual([]);
  });

  it('evaluates SceneClip deterministically at rational timestamps regardless of scrub order', () => {
    const doc = richRiggedScene();
    const rate = { num: 30_000, den: 1001 };
    const clip = {
      id: 'clip-arm',
      startUs: 1_000_000,
      durationUs: 4_000_000,
      sourceInUs: 500_000,
      playbackMode: 'loop' as const,
      loopDurationUs: 2_000_000,
    };

    const forwardFrames = [30, 45, 75, 110].map((frame) =>
      evaluateSceneClipAtRationalFrame(doc, clip, frame, rate),
    );
    const outOfOrder = [110, 30, 75, 45].map((frame) =>
      evaluateSceneClipAtRationalFrame(doc, clip, frame, rate),
    );

    expect(outOfOrder[1]).toEqual(forwardFrames[0]);
    expect(outOfOrder[3]).toEqual(forwardFrames[1]);
    expect(outOfOrder[2]).toEqual(forwardFrames[2]);
    expect(outOfOrder[0]).toEqual(forwardFrames[3]);

    // Check bone + node transforms changed over time and out-of-range frames return inactive
    expect(forwardFrames[0]!.timing.active).toBe(true);
    expect(forwardFrames[0]!.evaluated?.nodes['arm-node']?.worldPosition[0]).toBeCloseTo(1.501, 2);
    expect(evaluateSceneClipAtRationalFrame(doc, clip, 29, rate).timing.active).toBe(false);
    expect(evaluateSceneClipAtRationalFrame(doc, clip, 160, rate).timing.active).toBe(false);
    expect(
      evaluateSceneDocumentAtSeconds(doc, 1.0).rigs['arm-node']?.joints['bone-tip']
        ?.rotationEuler[2],
    ).toBeCloseTo(Math.PI / 2, 4);
  });
});
