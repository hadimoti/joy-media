import { describe, expect, it, vi } from 'vitest';
import {
  evaluateSceneClipAtRationalFrame,
  evaluateSceneDocumentAtSeconds,
  type EffectInstanceIR,
} from '@joy-media/render-ir';
import {
  addPrimitiveNodeToScene,
  buildConsentedHumanoidRigFromRgba,
  createDefaultEditableSceneDocument,
  exportSceneDocumentToGlb,
  exportSceneDocumentToStandaloneGltf,
  importGlbToSceneDocument,
  importGltfToSceneDocument,
  parseGlbBinary,
  reparentSceneNode,
  updateSceneLight,
  updateSceneNodeTransform,
  type SceneClipV1,
} from '@joy-media/project-schema';
import { buildCameraAnimationClip } from '@joy-media/camera-core';
import { applyHeadlessEffects, renderHeadlessScene3D } from './index.js';

const CREATIVE_EFFECTS: readonly EffectInstanceIR[] = [
  {
    id: 'mono',
    kind: 'monochrome',
    enabled: true,
    params: { threshold: 0.5, softness: 0.04, contrast: 0.2, invert: 0 },
  },
  {
    id: 'dither',
    kind: 'bayer-dither',
    enabled: true,
    params: { cellSize: 2, levels: 2, strength: 1, colorMode: 0, invert: 0 },
  },
  {
    id: 'halftone',
    kind: 'halftone',
    enabled: true,
    params: { cellSize: 8, angle: 22.5, dotScale: 1, shape: 0, colorMode: 0, invert: 0 },
  },
  {
    id: 'contour',
    kind: 'contour-map',
    enabled: true,
    params: { spacing: 9, thickness: 0.16, edgeBoost: 0.75, detail: 1, invert: 0 },
  },
  {
    id: 'glyph',
    kind: 'glyph-matrix',
    enabled: true,
    params: {
      cellWidth: 8,
      cellHeight: 12,
      density: 1,
      contrast: 0.3,
      style: 1,
      flow: 0.4,
      foregroundR: 110,
      foregroundG: 255,
      foregroundB: 155,
      colorMode: 0,
      invert: 0,
    },
  },
  {
    id: 'scatter',
    kind: 'scatter-mosaic',
    enabled: true,
    params: { cellSize: 7, scatter: 0.75, levels: 6, colorMode: 1, seed: 3 },
  },
  {
    id: 'geometry',
    kind: 'tone-geometry',
    enabled: true,
    params: { cellSize: 9, scale: 1, angle: 18, shape: 1, colorMode: 0, invert: 0 },
  },
  {
    id: 'sort',
    kind: 'pixel-sort',
    enabled: true,
    params: {
      direction: 1,
      lowThreshold: 0.18,
      highThreshold: 0.9,
      length: 28,
      intensity: 1,
      colorMode: 1,
    },
  },
];

describe('creative pixel and black-and-white effects', () => {
  for (const effect of CREATIVE_EFFECTS) {
    it(`${effect.kind} is applied and deterministic`, () => {
      const original = createGradient(32, 24);
      const first = new Uint8Array(original);
      const second = new Uint8Array(original);

      expect(applyHeadlessEffects(first, 32, 24, [effect])).toEqual([
        { instanceId: effect.id, effectId: effect.kind, status: 'applied' },
      ]);
      applyHeadlessEffects(second, 32, 24, [effect]);

      expect(first).not.toEqual(original);
      expect(first).toEqual(second);
    });
  }

  it('applies seeded noise deterministically while preserving alpha', () => {
    const original = createGradient(32, 24);
    const first = new Uint8Array(original);
    const second = new Uint8Array(original);
    const otherSeed = new Uint8Array(original);
    const effect: EffectInstanceIR = {
      id: 'noise',
      kind: 'noise',
      enabled: true,
      params: { amount: 0.35, seed: 17 },
    };

    expect(applyHeadlessEffects(first, 32, 24, [effect])).toEqual([
      { instanceId: 'noise', effectId: 'noise', status: 'applied' },
    ]);
    applyHeadlessEffects(second, 32, 24, [effect]);
    applyHeadlessEffects(otherSeed, 32, 24, [
      { ...effect, params: { ...effect.params, seed: 18 } },
    ]);

    expect(first).not.toEqual(original);
    expect(first).toEqual(second);
    expect(first).not.toEqual(otherSeed);
    for (let index = 3; index < first.length; index += 4) {
      expect(first[index]).toBe(original[index]);
    }
  });
});

describe('SCENE-02-T3: GLB/glTF export & deterministic headless 3D shot rendering (OF-070)', () => {
  function createAuthored3DShot() {
    let doc = createDefaultEditableSceneDocument('shot-scene02');
    const cube = addPrimitiveNodeToScene(doc, {
      nodeId: 'cube-parent',
      name: 'ParentCube',
      spec: { kind: 'cube', width: 1.6, height: 1.2, depth: 1.6 },
      translation: [0, 0, 0],
      color: [0.9, 0.25, 0.2],
      metallicFactor: 0.2,
      roughnessFactor: 0.4,
    });
    doc = cube.scene;
    const cyl = addPrimitiveNodeToScene(doc, {
      nodeId: 'cyl-child',
      name: 'ChildCylinder',
      spec: {
        kind: 'cylinder',
        radiusTop: 0.35,
        radiusBottom: 0.55,
        height: 1.5,
        radialSegments: 16,
      },
      parentId: cube.nodeId,
      translation: [1.8, 0.4, 0],
      color: [0.2, 0.65, 0.95],
      metallicFactor: 0.3,
      roughnessFactor: 0.35,
    });
    doc = cyl.scene;
    doc = reparentSceneNode(doc, cyl.nodeId, cube.nodeId);
    doc = {
      ...doc,
      animations: [
        buildCameraAnimationClip('cam-orbit-path', 'main-camera', [
          { timeSec: 0, position: [-2.5, 2.0, 6.0], target: [0.6, 0.2, 0] },
          { timeSec: 1, position: [0.6, 2.2, 6.0], target: [0.6, 0.2, 0] },
          { timeSec: 2, position: [3.2, 2.0, 5.5], target: [0.6, 0.2, 0] },
        ]),
      ],
    };
    return doc;
  }

  it('round-trips primitives, materials, lights, and camera keyframes cleanly through GLB and standalone glTF', () => {
    const doc = createAuthored3DShot();
    const glbBytes = exportSceneDocumentToGlb(doc);
    const parsedGlb = parseGlbBinary(glbBytes);
    expect(parsedGlb.validationIssues).toEqual([]);

    const reimportedGlb = importGlbToSceneDocument(glbBytes);
    expect(reimportedGlb.scene.nodes['cyl-child']?.parentId).toBe('cube-parent');
    expect(
      reimportedGlb.scene.meshes?.[reimportedGlb.scene.nodes['cube-parent']!.meshId!]?.primitive,
    ).toEqual({
      kind: 'cube',
      width: 1.6,
      height: 1.2,
      depth: 1.6,
    });
    expect(
      reimportedGlb.scene.meshes?.[reimportedGlb.scene.nodes['cyl-child']!.meshId!]?.primitive,
    ).toEqual({
      kind: 'cylinder',
      radiusTop: 0.35,
      radiusBottom: 0.55,
      height: 1.5,
      radialSegments: 16,
    });
    expect(reimportedGlb.scene.animations?.[0]?.tracks.length).toBe(2);

    const standalone = exportSceneDocumentToStandaloneGltf(doc);
    const parsedGltf = JSON.parse(standalone.gltfText) as Record<string, unknown>;
    const reimportedGltf = importGltfToSceneDocument(parsedGltf);
    expect(reimportedGltf.scene.id).toBe(doc.id);
    expect(reimportedGltf.scene.nodes['cyl-child']?.parentId).toBe('cube-parent');
  });

  it('scrubs and renders a deterministic 3D shot offline with zero network calls and verified pixel/light deltas', () => {
    const doc = createAuthored3DShot();
    const fetchSpy = vi.fn(() => {
      throw new Error('Network call attempted inside offline 3D renderer');
    });
    vi.stubGlobal('fetch', fetchSpy);

    const rate = { num: 24, den: 1 };
    const clip = { id: 'clip-shot', startUs: 0, durationUs: 2_000_000, sourceInUs: 0 };

    try {
      const f0 = renderHeadlessScene3D({
        scene: doc,
        width: 160,
        height: 90,
        frameIndex: 0,
        frameRate: rate,
        clip,
      });
      const fMid = renderHeadlessScene3D({
        scene: doc,
        width: 160,
        height: 90,
        frameIndex: 24,
        frameRate: rate,
        clip,
      });
      const fEnd = renderHeadlessScene3D({
        scene: doc,
        width: 160,
        height: 90,
        frameIndex: 47,
        frameRate: rate,
        clip,
      });

      // Out-of-order re-render must be byte-identical
      const fEndRepeat = renderHeadlessScene3D({
        scene: doc,
        width: 160,
        height: 90,
        frameIndex: 47,
        frameRate: rate,
        clip,
      });
      const f0Repeat = renderHeadlessScene3D({
        scene: doc,
        width: 160,
        height: 90,
        frameIndex: 0,
        frameRate: rate,
        clip,
      });
      const fMidRepeat = renderHeadlessScene3D({
        scene: doc,
        width: 160,
        height: 90,
        frameIndex: 24,
        frameRate: rate,
        clip,
      });

      expect(fetchSpy).not.toHaveBeenCalled();
      expect(f0.networkRequestsAttempted).toBe(0);
      expect(f0.pixels).toEqual(f0Repeat.pixels);
      expect(fMid.pixels).toEqual(fMidRepeat.pixels);
      expect(fEnd.pixels).toEqual(fEndRepeat.pixels);

      // Both primitive meshes rendered non-zero lit pixels and projected screen centroids align closely with painted pixel centroids
      for (const frame of [f0, fMid, fEnd]) {
        for (const nodeId of ['cube-parent', 'cyl-child']) {
          const sample = frame.nodeSamples[nodeId]!;
          expect(sample.visibleTriangles).toBeGreaterThan(0);
          expect(sample.renderedPixelCount).toBeGreaterThan(20);
          expect(sample.screenCentroid.visible).toBe(true);
          expect(Math.abs(sample.screenCentroid.x - sample.renderedPixelCentroid!.x)).toBeLessThan(
            12,
          );
          expect(Math.abs(sample.screenCentroid.y - sample.renderedPixelCentroid!.y)).toBeLessThan(
            12,
          );
        }
      }

      // Camera pan from left (-2.5) to right (+3.2) shifts object screen X centroids leftward
      expect(fEnd.nodeSamples['cube-parent']!.screenCentroid.x).toBeLessThan(
        f0.nodeSamples['cube-parent']!.screenCentroid.x,
      );
      expect(fEnd.nodeSamples['cube-parent']!.renderedPixelCentroid!.x).toBeLessThan(
        f0.nodeSamples['cube-parent']!.renderedPixelCentroid!.x,
      );
      expect(f0.pixels).not.toEqual(fEnd.pixels);

      // Light change produces measurable lit pixel difference while refusing external network URLs
      const brighterScene = updateSceneLight(doc, 'directional-light', {
        intensity: 2.8,
        color: [1, 0.9, 0.7],
      });
      const fMidBright = renderHeadlessScene3D({
        scene: brighterScene,
        width: 160,
        height: 90,
        frameIndex: 24,
        frameRate: rate,
        clip,
      });
      expect(fMidBright.pixels).not.toEqual(fMid.pixels);

      const badUrlScene = {
        ...doc,
        materials: {
          ...doc.materials,
          'bad-mat': { color: [1, 1, 1] as const, texture: 'https://blocked.invalid/tex.png' },
        },
      };
      expect(() => renderHeadlessScene3D({ scene: badUrlScene, width: 64, height: 64 })).toThrow(
        /network|external/i,
      );
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('renders UV-sampled PBR albedo & metallicRoughness textures with transparent background alpha', () => {
    const base = createDefaultEditableSceneDocument('textured-quad');
    const plane = addPrimitiveNodeToScene(base, {
      spec: { kind: 'plane', width: 2, height: 2 },
      nodeId: 'quad',
      meshId: 'quad-mesh',
      materialId: 'quad-mat',
      color: [1, 1, 1],
      metallicFactor: 1,
      roughnessFactor: 1,
    });
    let scene = updateSceneNodeTransform(plane.scene, 'main-camera', {
      translation: [0, 0, 3.2],
      rotation: [0, 0, 0],
    });
    scene = {
      ...scene,
      materials: {
        ...scene.materials,
        'quad-mat': {
          ...scene.materials['quad-mat']!,
          baseColorTexture: 'textures/test-albedo.png',
          metallicRoughnessTexture: 'textures/test-mr.png',
        },
      },
    };
    // 2x2 RGBA albedo texture: top-left red, top-right blue, bottom-left green, bottom-right gold
    const albedo = new Uint8Array([
      235, 30, 30, 255, 25, 90, 240, 255, 30, 210, 60, 255, 245, 200, 35, 255,
    ]);
    const mr = new Uint8Array([0, 65, 90, 255, 0, 65, 90, 255, 0, 170, 20, 255, 0, 170, 20, 255]);
    const textures = new Map([
      ['textures/test-albedo.png', { width: 2, height: 2, rgba: albedo }],
      ['textures/test-mr.png', { width: 2, height: 2, rgba: mr }],
    ]);
    const out = renderHeadlessScene3D({
      scene,
      width: 64,
      height: 64,
      background: { r: 0, g: 0, b: 0, a: 0 },
      textures,
    });
    expect(out.pixels[3]).toBe(0); // transparent corner background
    // Sample top-left quadrant of quad (red) vs top-right (blue)
    const tlOff = (24 * 64 + 24) * 4;
    const trOff = (24 * 64 + 40) * 4;
    expect(out.pixels[tlOff + 3]).toBe(255);
    expect(out.pixels[tlOff]!).toBeGreaterThan(out.pixels[tlOff + 2]!);
    expect(out.pixels[trOff + 2]!).toBeGreaterThan(out.pixels[trOff]!);
  });

  it('rasterizes deformed LBS biped silhouettes across poses, interpolation modes, and retimed SceneClips', () => {
    const rgba = new Uint8Array(48 * 72 * 4);
    for (let y = 6; y < 68; y += 1) {
      for (let x = 14; x < 34; x += 1) {
        const o = (y * 48 + x) * 4;
        rgba[o] = 220;
        rgba[o + 1] = 175;
        rgba[o + 2] = 95;
        rgba[o + 3] = 255;
      }
    }
    const built = buildConsentedHumanoidRigFromRgba({
      width: 48,
      height: 72,
      rgba,
      alphaThreshold: 128,
      sourceAssetId: 'raster-hero',
      consent: { imageConsentGranted: true, consentScope: 'local-offline-character-rig' },
    });

    const timesSec = [0, 0.4, 0.8, 1.2, 1.6];
    const makeAnim = (interpolation: 'step' | 'catmull-rom') => ({
      id: `walk-${interpolation}`,
      durationSec: 1.6,
      tracks: [
        {
          targetKind: 'joint' as const,
          targetId: 'leftShoulder',
          property: 'rotation' as const,
          interpolation,
          timesSec,
          values: [0, 0, -0.1, 0, 0, 0.85, 0, 0, -0.1, 0, 0, -0.5, 0, 0, -0.1],
        },
        {
          targetKind: 'joint' as const,
          targetId: 'leftElbow',
          property: 'rotation' as const,
          interpolation,
          timesSec,
          values: [0, 0, 0, 0, 0, 0.9, 0, 0, 0.1, 0, 0, 0.45, 0, 0, 0],
        },
        {
          targetKind: 'joint' as const,
          targetId: 'leftKnee',
          property: 'rotation' as const,
          interpolation,
          timesSec,
          values: [0, 0, 0, -0.85, 0, 0, 0.1, 0, 0, -0.45, 0, 0, 0, 0, 0],
        },
      ],
    });

    const docStep = importGlbToSceneDocument(
      exportSceneDocumentToGlb({ ...built.scene, animations: [makeAnim('step')] }),
    ).scene;
    const docCatmull = importGlbToSceneDocument(
      exportSceneDocumentToGlb({ ...built.scene, animations: [makeAnim('catmull-rom')] }),
    ).scene;

    const evalStep = evaluateSceneDocumentAtSeconds(docStep, 0.2);
    const evalCatmull = evaluateSceneDocumentAtSeconds(docCatmull, 0.2);
    expect(
      evalCatmull.rigs[built.meshNodeId]!.joints['leftKnee']!.rotationEuler[0],
    ).not.toBeCloseTo(evalStep.rigs[built.meshNodeId]!.joints['leftKnee']!.rotationEuler[0]!, 2);

    const rate = { num: 24, den: 1 };
    const clipBase: SceneClipV1 = {
      id: 'hero-clip',
      sceneId: docCatmull.id,
      compositionId: 'comp-1',
      trackId: 'track-1',
      startUs: 0,
      durationUs: 1_600_000,
      sourceInUs: 0,
      playbackRate: 1,
      playbackMode: 'loop',
    };
    const clipFast: SceneClipV1 = { ...clipBase, playbackRate: 2.0 };
    const renderRest = renderHeadlessScene3D({
      scene: docCatmull,
      width: 120,
      height: 120,
      frameIndex: 0,
      frameRate: rate,
      clip: clipBase,
    });
    const renderMidBase = renderHeadlessScene3D({
      scene: docCatmull,
      width: 120,
      height: 120,
      frameIndex: 6,
      frameRate: rate,
      clip: clipBase,
    });
    const renderMidFast = renderHeadlessScene3D({
      scene: docCatmull,
      width: 120,
      height: 120,
      frameIndex: 6,
      frameRate: rate,
      clip: clipFast,
    });
    const renderMidStep = renderHeadlessScene3D({
      scene: docStep,
      width: 120,
      height: 120,
      frameIndex: 5,
      frameRate: rate,
      clip: clipBase,
    });
    const renderMidCatmull = renderHeadlessScene3D({
      scene: docCatmull,
      width: 120,
      height: 120,
      frameIndex: 5,
      frameRate: rate,
      clip: clipBase,
    });

    expect(renderRest.nodeSamples[built.meshNodeId]!.renderedPixelCount).toBeGreaterThan(200);
    expect(renderMidBase.pixels).not.toEqual(renderRest.pixels);
    expect(renderMidFast.pixels).not.toEqual(renderMidBase.pixels);
    expect(renderMidCatmull.pixels).not.toEqual(renderMidStep.pixels);
    expect(
      evaluateSceneClipAtRationalFrame(docCatmull, clipFast, 6, rate).timing.sourceTimeSec,
    ).toBeCloseTo(0.5, 4);
  });

  it('honors SceneClipV1.take isolation, camera override, and halo-free transparent RGBA compositing', () => {
    let scene = createDefaultEditableSceneDocument('s3-take-transparent');
    const cubeAdded = addPrimitiveNodeToScene(scene, {
      spec: { kind: 'cube', width: 1.2, height: 1.2, depth: 1.2 },
      nodeId: 'hero-cube',
      name: 'HeroCube',
      color: [1, 1, 1],
      translation: [0, 0, 0],
    });
    scene = cubeAdded.scene;
    const glassAdded = addPrimitiveNodeToScene(scene, {
      spec: { kind: 'cube', width: 2.0, height: 2.0, depth: 0.1 },
      nodeId: 'glass-veil',
      name: 'GlassVeil',
      color: [1, 1, 1],
      translation: [1.5, 1.0, 2.5],
    });
    scene = glassAdded.scene;
    scene = {
      ...scene,
      materials: {
        ...scene.materials,
        [glassAdded.materialId]: {
          color: [1, 1, 1],
          alpha: 0.5,
          alphaMode: 'blend',
          emissiveFactor: [1, 1, 1],
          roughnessFactor: 1,
          doubleSided: false,
        },
      },
      nodes: {
        ...scene.nodes,
        'alt-camera': {
          id: 'alt-camera',
          parentId: null,
          name: 'AltCamera',
          translation: [2.2, 0.8, 3.2],
          rotation: [-0.2, 0.55, 0],
          scale: [1, 1, 1],
          camera: {
            projection: 'perspective',
            verticalFovDeg: 45,
            near: 0.05,
            far: 100,
            target: [0, 0, 0],
          },
        },
      },
      animations: [
        {
          id: 'anim-a',
          name: 'MoveX',
          durationSec: 2,
          tracks: [
            {
              targetKind: 'node',
              targetId: 'hero-cube',
              property: 'translation',
              interpolation: 'linear',
              timesSec: [0, 2],
              values: [0, 0, 0, 1.5, 0, 0],
            },
          ],
        },
        {
          id: 'anim-b',
          name: 'MoveY',
          durationSec: 2,
          tracks: [
            {
              targetKind: 'node',
              targetId: 'hero-cube',
              property: 'translation',
              interpolation: 'linear',
              timesSec: [0, 2],
              values: [0, 0, 0, 0, 1.4, 0],
            },
          ],
        },
      ],
    };

    const rate = { num: 24, den: 1 };
    const clipTakeB: SceneClipV1 = {
      id: 'clip-take-b',
      sceneId: scene.id,
      compositionId: 'comp-1',
      trackId: 'track-1',
      startUs: 0,
      durationUs: 2_000_000,
      sourceInUs: 0,
      playbackMode: 'loop',
      take: { animationId: 'anim-b', loopDurationUs: 1_000_000 },
      activeCameraNodeId: 'alt-camera',
    };

    const resTakeB = renderHeadlessScene3D({
      scene,
      width: 96,
      height: 96,
      frameIndex: 12,
      frameRate: rate,
      clip: clipTakeB,
    });
    expect(resTakeB.activeCameraNodeId).toBe('alt-camera');
    // At t = 0.5s with take anim-b, X remains 0 (anim-a was NOT applied), Y moved to 0.35.
    expect(resTakeB.nodeSamples['hero-cube']!.worldPosition[0]).toBeCloseTo(0, 5);
    expect(resTakeB.nodeSamples['hero-cube']!.worldPosition[1]).toBeCloseTo(0.35, 4);
    // At frame 24 (t = 1.0s), loopDurationUs=1_000_000 wraps anim-b back to 0!
    const resTakeBLoop = renderHeadlessScene3D({
      scene,
      width: 96,
      height: 96,
      frameIndex: 24,
      frameRate: rate,
      clip: clipTakeB,
    });
    expect(resTakeBLoop.nodeSamples['hero-cube']!.worldPosition[1]).toBeCloseTo(0, 5);

    // Opaque cube behind closer semi-transparent GlassVeil stays visible & straight RGBA avoids [21,21,21] halo.
    const defaultBgRender = renderHeadlessScene3D({
      scene,
      width: 64,
      height: 64,
      timeSec: 0,
    });
    expect(defaultBgRender.pixels.slice(0, 4)).toEqual(new Uint8Array([21, 21, 21, 255]));
    expect(defaultBgRender.nodeSamples['hero-cube']!.renderedPixelCount).toBeGreaterThan(20);

    const glassOnlyScene: typeof scene = {
      ...scene,
      nodes: {
        'main-camera': {
          ...scene.nodes['main-camera']!,
          translation: [0, 0, 3],
          rotation: [0, 0, 0],
          camera: {
            projection: 'perspective',
            verticalFovDeg: 45,
            near: 0.05,
            far: 100,
            target: [0, 0, 0],
          },
        },
        'ambient-light': scene.nodes['ambient-light']!,
        'directional-light': scene.nodes['directional-light']!,
        'glass-veil': {
          ...scene.nodes['glass-veil']!,
          translation: [0, 0, 0],
          rotation: [0, 0, 0],
        },
      },
      animations: [],
    };
    const transparentRender = renderHeadlessScene3D({
      scene: glassOnlyScene,
      width: 64,
      height: 64,
      timeSec: 0,
      background: { r: 0, g: 0, b: 0, a: 0 },
    });
    // Corner pixel stays pure transparent [0, 0, 0, 0].
    expect(transparentRender.pixels.slice(0, 4)).toEqual(new Uint8Array([0, 0, 0, 0]));
    // Center pixel hits front face directly: pure straight-RGBA white [255, 255, 255, ~128], zero dark-gray premultiplied tint!
    const centerOff = (32 * 64 + 32) * 4;
    expect(transparentRender.pixels[centerOff]!).toBeGreaterThanOrEqual(250);
    expect(transparentRender.pixels[centerOff + 1]!).toBeGreaterThanOrEqual(250);
    expect(transparentRender.pixels[centerOff + 2]!).toBeGreaterThanOrEqual(250);
    expect(transparentRender.pixels[centerOff + 3]!).toBeGreaterThanOrEqual(120);
    expect(transparentRender.pixels[centerOff + 3]!).toBeLessThanOrEqual(135);
  });
});

function createGradient(width: number, height: number): Uint8Array {
  const pixels = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const index = (y * width + x) * 4;
      pixels[index] = Math.round((x / (width - 1)) * 255);
      pixels[index + 1] = Math.round((y / (height - 1)) * 255);
      pixels[index + 2] = Math.round((((x * 3 + y * 5) % width) / (width - 1)) * 255);
      pixels[index + 3] = 255;
    }
  }
  return pixels;
}
