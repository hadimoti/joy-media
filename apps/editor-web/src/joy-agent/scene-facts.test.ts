import { describe, expect, it } from 'vitest';
import {
  createEmptyEditorProject,
  type JoyProjectV1,
  type SceneDocumentV1,
  type SceneNodeV1,
  type SpikeProject,
} from '@joy-media/project-schema';
import {
  buildPagedSceneFacts,
  buildSceneFactById,
  evaluateScenePlacementSafety,
  SCENE_FACTS_DEFAULT_PAGE_SIZE,
  SCENE_FACTS_MAX_MATERIALS,
  SCENE_FACTS_MAX_OBJECTS,
} from './scene-facts.js';

function makeBaseProjects(): { visualProject: JoyProjectV1; timelineProject: SpikeProject } {
  const created = createEmptyEditorProject({
    projectId: 'scene-facts-test',
    title: 'Scene Facts Test',
    now: '2026-12-22T00:00:00Z',
    width: 1920,
    height: 1080,
    fps: 30,
    durationUs: 10_000_000,
  });
  return { visualProject: created.visual, timelineProject: created.timeline };
}

function makeRichScene(sceneId = 'scene-hero'): SceneDocumentV1 {
  const nodes: Record<string, SceneNodeV1> = {
    root: {
      id: 'root',
      parentId: null,
      name: 'Hero Rig',
      translation: [0, 0, 0],
      rotation: [0, 0, 0],
      scale: [1, 1, 1],
    },
    'hero-mesh': {
      id: 'hero-mesh',
      parentId: 'root',
      name: 'Product Body',
      translation: [0, 1, 0],
      rotation: [0, 0, 0],
      scale: [1, 1, 1],
      meshId: 'mesh-cube',
      materialId: 'mat-brass',
    },
    'cam-main': {
      id: 'cam-main',
      parentId: null,
      name: 'Main Camera',
      translation: [0, 2, 5],
      rotation: [0, 0, 0],
      scale: [1, 1, 1],
      camera: { verticalFovDeg: 45, near: 0.1, far: 500 },
    },
    'cam-close': {
      id: 'cam-close',
      parentId: null,
      name: 'Close-Up Camera',
      translation: [0, 1.5, 2],
      rotation: [0, 0, 0],
      scale: [1, 1, 1],
      camera: { verticalFovDeg: 32, near: 0.1, far: 250 },
    },
    'key-light': {
      id: 'key-light',
      parentId: null,
      name: 'Key Light',
      translation: [3, 5, 4],
      rotation: [0, 0, 0],
      scale: [1, 1, 1],
      light: { kind: 'directional', color: [1, 0.96, 0.9], intensity: 2.2 },
    },
  };

  return {
    version: 1,
    id: sceneId,
    activeCameraNodeId: 'cam-main',
    nodes,
    materials: {
      'mat-brass': {
        name: 'Brushed Brass',
        color: [0.85, 0.72, 0.35],
        baseColorTexture: 'textures/brass_albedo.png',
      },
      'mat-glass': {
        name: 'Smoked Glass',
        color: [0.1, 0.12, 0.15],
        alpha: 0.4,
      },
    },
    meshes: {
      'mesh-cube': {
        id: 'mesh-cube',
        name: 'Cube',
        // Simple 2x2x2 cube centered at local origin -> world y in [0, 2], height 2
        positions: [
          -1, -1, -1, 1, -1, -1, 1, 1, -1, -1, 1, -1, -1, -1, 1, 1, -1, 1, 1, 1, 1, -1, 1, 1,
        ],
        indices: [0, 1, 2, 0, 2, 3, 4, 5, 6, 4, 6, 7],
      },
    },
    animations: [
      {
        id: 'anim-reveal',
        name: 'Reveal Turn',
        durationSec: 2.5,
        tracks: [
          {
            targetKind: 'node',
            targetId: 'hero-mesh',
            property: 'rotation',
            timesSec: [0, 2.5],
            values: [0, 0, 0, 0, 3.14159, 0],
          },
        ],
      },
    ],
  };
}

describe('buildPagedSceneFacts', () => {
  it('returns structured, bounded, path-free 3D scene facts without raw vertex arrays or file paths', () => {
    const { visualProject, timelineProject } = makeBaseProjects();
    const scene = makeRichScene('scene-hero');
    const visual: JoyProjectV1 = {
      ...visualProject,
      sceneDocuments: {
        'scene-hero': {
          ...scene,
          nodes: {
            ...scene.nodes,
            'ext-model': {
              id: 'ext-model',
              parentId: 'root',
              name: 'D:\\Users\\example\\secret\\model.glb',
              translation: [0, 0, 0],
              rotation: [0, 0, 0],
              scale: [1, 1, 1],
              model: 'models/hero.glb',
            },
          },
          materials: {
            ...scene.materials,
            'mat-secret': {
              name: '/Users/alice/private/texture.png',
              color: [1, 1, 1],
              texture: 'textures/secret.png',
            },
          },
        },
      },
      sceneClips: {
        'clip-1': {
          id: 'clip-1',
          sceneId: 'scene-hero',
          compositionId: visualProject.rootCompositionId,
          trackId: 't-video-1',
          startUs: 1_000_000,
          durationUs: 3_000_000,
          sourceInUs: 0,
          activeCameraNodeId: 'cam-main',
          playbackMode: 'clamp',
          take: { animationId: 'anim-reveal' },
        },
      },
    };

    const result = buildPagedSceneFacts({ visualProject: visual, timelineProject });
    expect(result.totalCount).toBe(1);
    expect(result.hasMore).toBe(false);
    expect(result.scenes).toHaveLength(1);

    const fact = result.scenes[0]!;
    expect(fact.sceneId).toBe('scene-hero');
    expect(fact.objectCount).toBe(6);
    expect(fact.cameras).toEqual([
      { id: 'cam-close', name: 'Close-Up Camera', active: false, fovDeg: 32 },
      { id: 'cam-main', name: 'Main Camera', active: true, fovDeg: 45 },
    ]);
    expect(fact.animations).toEqual([
      { id: 'anim-reveal', name: 'Reveal Turn', durationUs: 2_500_000, trackCount: 1 },
    ]);
    expect(fact.bounds).toEqual({
      min: [-1, 0, -1],
      max: [1, 2, 1],
      size: [2, 2, 2],
      height: 2,
      hasGeometry: true,
    });
    expect(fact.keyPoses).toEqual([
      { label: 'start', timeUs: 0, animationId: 'anim-reveal' },
      { label: 'mid', timeUs: 1_250_000, animationId: 'anim-reveal' },
      { label: 'end', timeUs: 2_500_000, animationId: 'anim-reveal' },
    ]);
    expect(fact.usages).toEqual([
      {
        clipId: 'clip-1',
        trackId: 't-video-1',
        startUs: 1_000_000,
        durationUs: 3_000_000,
        activeCameraNodeId: 'cam-main',
        animationId: 'anim-reveal',
        playbackMode: 'clamp',
      },
    ]);
    expect(fact.warnings).toEqual([]);

    // Path-free & vertex-free serialization check
    const serialized = JSON.stringify(result);
    expect(serialized).not.toContain('C:\\\\Users');
    expect(serialized).not.toContain('/Users/alice');
    expect(serialized).not.toContain('models/hero.glb');
    expect(serialized).not.toContain('textures/brass_albedo.png');
    expect(serialized).not.toContain('textures/secret.png');
    expect(serialized).not.toContain('positions');
    expect(serialized).not.toContain('indices');
  });

  it('bounds objects and materials to <= 12 entries and supports query filtering & pagination', () => {
    const { visualProject, timelineProject } = makeBaseProjects();
    const manyNodes: Record<string, SceneNodeV1> = {};
    for (let i = 0; i < 20; i += 1) {
      const id = `node-${String(i).padStart(2, '0')}`;
      manyNodes[id] = {
        id,
        parentId: i === 0 ? null : 'node-00',
        name: `Part ${i}`,
        translation: [i, 0, 0],
        rotation: [0, 0, 0],
        scale: [1, 1, 1],
      };
    }
    const manyMaterials: SceneDocumentV1['materials'] = {};
    for (let i = 0; i < 18; i += 1) {
      (manyMaterials as Record<string, { name: string; color: readonly [number, number, number] }>)[
        `mat-${String(i).padStart(2, '0')}`
      ] = {
        name: `Shader ${i}`,
        color: [0.5, 0.5, 0.5],
      };
    }

    const visual: JoyProjectV1 = {
      ...visualProject,
      sceneDocuments: {
        'scene-a': { version: 1, id: 'scene-a', nodes: manyNodes, materials: manyMaterials },
        'scene-b': makeRichScene('scene-b'),
        'scene-c': makeRichScene('scene-c'),
      },
    };

    const page1 = buildPagedSceneFacts({
      visualProject: visual,
      timelineProject,
      cursor: 0,
      pageSize: 2,
    });
    expect(page1.totalCount).toBe(3);
    expect(page1.scenes.map((s) => s.sceneId)).toEqual(['scene-a', 'scene-b']);
    expect(page1.hasMore).toBe(true);
    expect(page1.nextCursor).toBe(2);
    expect(page1.truncated).toBe(true);

    const sceneA = page1.scenes[0]!;
    expect(sceneA.objectCount).toBe(20);
    expect(sceneA.objects).toHaveLength(SCENE_FACTS_MAX_OBJECTS);
    expect(sceneA.materialCount).toBe(18);
    expect(sceneA.materials).toHaveLength(SCENE_FACTS_MAX_MATERIALS);
    expect(sceneA.warnings).toContain('no-saved-cameras');
    expect(sceneA.warnings).toContain('no-animation-takes');

    const page2 = buildPagedSceneFacts({
      visualProject: visual,
      timelineProject,
      cursor: page1.nextCursor,
      pageSize: 2,
    });
    expect(page2.scenes.map((s) => s.sceneId)).toEqual(['scene-c']);
    expect(page2.hasMore).toBe(false);
    expect(page2.nextCursor).toBeUndefined();

    const queried = buildPagedSceneFacts({
      visualProject: visual,
      timelineProject,
      query: 'Brushed Brass',
    });
    expect(queried.scenes.map((s) => s.sceneId)).toEqual(['scene-b', 'scene-c']);
  });

  it('emits shared-scene-multiple-clips and non-clamp-playback-on-finite-take warnings', () => {
    const { visualProject, timelineProject } = makeBaseProjects();
    const visual: JoyProjectV1 = {
      ...visualProject,
      sceneDocuments: { 'scene-shared': makeRichScene('scene-shared') },
      sceneClips: {
        'clip-a': {
          id: 'clip-a',
          sceneId: 'scene-shared',
          compositionId: visualProject.rootCompositionId,
          trackId: 't-v1',
          startUs: 0,
          durationUs: 2_000_000,
          sourceInUs: 0,
          playbackMode: 'loop',
          take: { animationId: 'anim-reveal' },
        },
        'clip-b': {
          id: 'clip-b',
          sceneId: 'scene-shared',
          compositionId: visualProject.rootCompositionId,
          trackId: 't-v1',
          startUs: 3_000_000,
          durationUs: 2_000_000,
          sourceInUs: 0,
          playbackMode: 'clamp',
          take: { animationId: 'anim-reveal' },
        },
      },
    };

    const facts = buildPagedSceneFacts({ visualProject: visual, timelineProject });
    const scene = facts.scenes[0]!;
    expect(scene.usages).toHaveLength(2);
    expect(scene.warnings).toContain('shared-scene-multiple-clips');
    expect(scene.warnings).toContain('non-clamp-playback-on-finite-take');
  });
});

describe('evaluateScenePlacementSafety', () => {
  it('validates sceneId, activeCameraNodeId, and take.animationId existence', () => {
    const { visualProject, timelineProject } = makeBaseProjects();
    const visual: JoyProjectV1 = {
      ...visualProject,
      sceneDocuments: { 'scene-hero': makeRichScene('scene-hero') },
    };
    const facts = buildPagedSceneFacts({ visualProject: visual, timelineProject });

    const missingScene = evaluateScenePlacementSafety(facts, { sceneId: 'scene-missing' });
    expect(missingScene.safe).toBe(false);
    expect(missingScene.errors.map((e) => e.code)).toContain('unknown-scene');

    const badCameraAndTake = evaluateScenePlacementSafety(facts, {
      sceneId: 'scene-hero',
      activeCameraNodeId: 'cam-nope',
      take: { animationId: 'anim-nope' },
    });
    expect(badCameraAndTake.safe).toBe(false);
    expect(badCameraAndTake.errors.map((e) => e.code)).toEqual([
      'unknown-camera',
      'unknown-animation-take',
    ]);

    const validClamp = evaluateScenePlacementSafety(facts, {
      sceneId: 'scene-hero',
      activeCameraNodeId: 'cam-close',
      take: { animationId: 'anim-reveal' },
      playbackMode: 'clamp',
    });
    expect(validClamp.safe).toBe(true);
    expect(validClamp.effectivePlaybackMode).toBe('clamp');
    expect(validClamp.playbackBehavior).toBe('settle-and-hold-end-pose');
    expect(validClamp.warnings).toEqual([]);
  });

  it('flags shared scene camera/lighting mutation risk when multiple clips share a scene', () => {
    const { visualProject, timelineProject } = makeBaseProjects();
    const visual: JoyProjectV1 = {
      ...visualProject,
      sceneDocuments: { 'scene-shared': makeRichScene('scene-shared') },
      sceneClips: {
        'clip-1': {
          id: 'clip-1',
          sceneId: 'scene-shared',
          compositionId: visualProject.rootCompositionId,
          trackId: 't-v1',
          startUs: 0,
          durationUs: 2_000_000,
          sourceInUs: 0,
          playbackMode: 'clamp',
        },
        'clip-2': {
          id: 'clip-2',
          sceneId: 'scene-shared',
          compositionId: visualProject.rootCompositionId,
          trackId: 't-v1',
          startUs: 2_000_000,
          durationUs: 2_000_000,
          sourceInUs: 0,
          playbackMode: 'clamp',
        },
      },
    };
    const facts = buildPagedSceneFacts({ visualProject: visual, timelineProject });

    const mutationCheck = evaluateScenePlacementSafety(facts, {
      sceneId: 'scene-shared',
      clipId: 'clip-1',
      modifiesSceneCamera: true,
      modifiesSceneLighting: true,
    });
    expect(mutationCheck.safe).toBe(true);
    expect(mutationCheck.requiresSharedSceneConfirmation).toBe(true);
    expect(mutationCheck.affectedClipIds).toEqual(['clip-1', 'clip-2']);
    expect(mutationCheck.warnings.map((w) => w.code)).toContain('shared-scene-mutation-risk');
  });

  it('reports exact playbackMode semantics for clamp, hold, and loop', () => {
    const { visualProject, timelineProject } = makeBaseProjects();
    const visual: JoyProjectV1 = {
      ...visualProject,
      sceneDocuments: { 'scene-hero': makeRichScene('scene-hero') },
    };
    const facts = buildPagedSceneFacts({ visualProject: visual, timelineProject });

    const holdCheck = evaluateScenePlacementSafety(facts, {
      sceneId: 'scene-hero',
      take: { animationId: 'anim-reveal' },
      playbackMode: 'hold',
    });
    expect(holdCheck.effectivePlaybackMode).toBe('hold');
    expect(holdCheck.playbackBehavior).toBe('freeze-start-pose');
    expect(holdCheck.warnings.map((w) => w.code)).toContain('playback-mode-hold-freezes-start');

    const loopCheck = evaluateScenePlacementSafety(facts, {
      sceneId: 'scene-hero',
      take: { animationId: 'anim-reveal' },
      playbackMode: 'loop',
    });
    expect(loopCheck.effectivePlaybackMode).toBe('loop');
    expect(loopCheck.playbackBehavior).toBe('repeat-loop');
    expect(loopCheck.warnings.map((w) => w.code)).toContain('playback-mode-loop-repeats-take');
  });

  it('authoritatively validates a 9th+ scene (s8) via buildSceneFactById independent of display pagination', () => {
    const { visualProject, timelineProject } = makeBaseProjects();
    const sceneDocuments: Record<string, SceneDocumentV1> = {};
    for (let i = 0; i < 9; i += 1) {
      const id = `s${i}`;
      sceneDocuments[id] = makeRichScene(id);
    }

    const visual: JoyProjectV1 = {
      ...visualProject,
      sceneDocuments,
      sceneClips: {
        'clip-s8-a': {
          id: 'clip-s8-a',
          sceneId: 's8',
          compositionId: visualProject.rootCompositionId,
          trackId: 't-v1',
          startUs: 0,
          durationUs: 2_000_000,
          sourceInUs: 0,
          activeCameraNodeId: 'cam-main',
          playbackMode: 'clamp',
          take: { animationId: 'anim-reveal' },
        },
        'clip-s8-b': {
          id: 'clip-s8-b',
          sceneId: 's8',
          compositionId: visualProject.rootCompositionId,
          trackId: 't-v1',
          startUs: 2_500_000,
          durationUs: 2_000_000,
          sourceInUs: 0,
          activeCameraNodeId: 'cam-close',
          playbackMode: 'clamp',
          take: { animationId: 'anim-reveal' },
        },
      },
    };

    // Display pagination defaults to 8 scenes and omits s8 from page 0.
    const defaultPage = buildPagedSceneFacts({ visualProject: visual, timelineProject });
    expect(defaultPage.totalCount).toBe(9);
    expect(defaultPage.scenes).toHaveLength(SCENE_FACTS_DEFAULT_PAGE_SIZE);
    expect(defaultPage.scenes.some((s) => s.sceneId === 's8')).toBe(false);

    // Authoritative lookup resolves s8 directly regardless of pageSize = 8.
    const s8Fact = buildSceneFactById({ visualProject: visual, timelineProject }, 's8');
    expect(s8Fact).toBeDefined();
    expect(s8Fact?.sceneId).toBe('s8');
    expect(s8Fact?.warnings).toContain('shared-scene-multiple-clips');

    const validS8 = evaluateScenePlacementSafety(s8Fact !== undefined ? [s8Fact] : [], {
      sceneId: 's8',
      activeCameraNodeId: 'cam-close',
      take: { animationId: 'anim-reveal' },
      playbackMode: 'clamp',
    });
    expect(validS8.safe).toBe(true);
    expect(validS8.errors).toEqual([]);
    expect(validS8.affectedClipIds).toEqual(['clip-s8-a', 'clip-s8-b']);
    expect(validS8.notes.map((n) => n.code)).toContain('shared-scene-multiple-clips');

    // Shared-scene mutation confirmation flag still triggers on s8.
    const sharedMutation = evaluateScenePlacementSafety(s8Fact !== undefined ? [s8Fact] : [], {
      sceneId: 's8',
      clipId: 'clip-s8-a',
      modifiesSceneCamera: true,
    });
    expect(sharedMutation.safe).toBe(true);
    expect(sharedMutation.requiresSharedSceneConfirmation).toBe(true);
    expect(sharedMutation.warnings.map((w) => w.code)).toContain('shared-scene-mutation-risk');

    // Missing scene, missing camera, missing take, and invalid playbackMode still fail.
    const missingFact = buildSceneFactById({ visualProject: visual, timelineProject }, 's9');
    expect(missingFact).toBeUndefined();
    const missingSafety = evaluateScenePlacementSafety(
      missingFact !== undefined ? [missingFact] : [],
      { sceneId: 's9' },
    );
    expect(missingSafety.safe).toBe(false);
    expect(missingSafety.errors.map((e) => e.code)).toContain('unknown-scene');

    const badS8Params = evaluateScenePlacementSafety(s8Fact !== undefined ? [s8Fact] : [], {
      sceneId: 's8',
      activeCameraNodeId: 'cam-missing',
      take: { animationId: 'anim-missing' },
      playbackMode: 'bounce' as never,
    });
    expect(badS8Params.safe).toBe(false);
    expect(badS8Params.errors.map((e) => e.code)).toEqual([
      'invalid-playback-mode',
      'unknown-camera',
      'unknown-animation-take',
    ]);
  });
});
