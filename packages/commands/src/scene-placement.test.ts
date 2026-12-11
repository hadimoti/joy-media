import { describe, expect, it } from 'vitest';
import {
  exportSceneDocumentToGlb,
  importGlbToSceneDocument,
  migrateV0ToV1,
  validateJoyProjectV1,
  validateSceneClipV1,
  type JoyProjectV1,
  type SpikeProject,
} from '@joy-media/project-schema';
import { emptySpikeProject, makeVideoClip, withClips } from '@joy-media/test-fixtures';
import {
  applyScenePlacementToBundle,
  buildPresetSceneDocument,
  compileSceneImportAndPlace,
  compileScenePlaceExisting,
  compileScenePlacePreset,
  ScenePlacementError,
  syncSceneClipsForTransaction,
} from './scene-placement.js';
import { applyRecordedTransaction, applyTransaction } from './history.js';

function createFixtureBundle(): { timeline: SpikeProject; visual: JoyProjectV1 } {
  const baseTimeline = emptySpikeProject({
    trackCount: 2,
    durationUs: 20_000_000,
    frameRate: { num: 30, den: 1 },
  });
  const rootId = baseTimeline.rootCompositionId;
  const rootComp = baseTimeline.compositions[rootId]!;
  const timeline: SpikeProject = {
    ...withClips(baseTimeline, 'track-0', [makeVideoClip('intro', 0, 4_000_000)]),
    compositions: {
      ...baseTimeline.compositions,
      [rootId]: {
        ...rootComp,
        tracks: [
          { ...rootComp.tracks[0]!, clips: [makeVideoClip('intro', 0, 4_000_000)] },
          { ...rootComp.tracks[1]!, id: 'track-locked', name: 'Locked', locked: true },
          {
            id: 'audio-1',
            kind: 'video',
            family: 'audio',
            name: 'Audio 1',
            order: 2,
            enabled: true,
            clips: [],
          },
        ],
      },
    },
  };

  const migrated = migrateV0ToV1(timeline).project;
  const visual: JoyProjectV1 = {
    ...migrated,
    id: 'test-scene-placement',
    title: 'Test Scene Placement',
  };

  return { timeline, visual };
}

describe('SceneClipV1.take and unified scene placement compiler', () => {
  it('validates optional SceneClipV1.take against SceneDocumentV1 animations while keeping absent take valid', () => {
    const presetScene = buildPresetSceneDocument('studio-pedestal', { sceneId: 'scene-pedestal' });
    const docs = { [presetScene.id]: presetScene };

    expect(
      validateSceneClipV1(
        {
          id: 'clip-legacy',
          sceneId: presetScene.id,
          compositionId: 'root',
          trackId: '3D-1',
          startUs: 0,
          durationUs: 3_000_000,
          sourceInUs: 0,
        },
        'clip-legacy',
        docs,
      ),
    ).toBe(true);

    expect(
      validateSceneClipV1(
        {
          id: 'clip-take-ok',
          sceneId: presetScene.id,
          compositionId: 'root',
          trackId: '3D-1',
          startUs: 0,
          durationUs: 3_000_000,
          sourceInUs: 0,
          take: { animationId: 'turntable', loopDurationUs: 4_000_000 },
        },
        'clip-take-ok',
        docs,
      ),
    ).toBe(true);

    expect(
      validateSceneClipV1(
        {
          id: 'clip-take-missing',
          sceneId: presetScene.id,
          compositionId: 'root',
          trackId: '3D-1',
          startUs: 0,
          durationUs: 3_000_000,
          sourceInUs: 0,
          take: { animationId: 'nonexistent-anim' },
        },
        'clip-take-missing',
        docs,
      ),
    ).toBe(false);

    expect(
      validateSceneClipV1(
        {
          id: 'clip-take-bad-loop',
          sceneId: presetScene.id,
          compositionId: 'root',
          trackId: '3D-1',
          startUs: 0,
          durationUs: 3_000_000,
          sourceInUs: 0,
          take: { animationId: 'turntable', loopDurationUs: 0 },
        },
        'clip-take-bad-loop',
        docs,
      ),
    ).toBe(false);
  });

  it('compiles scene.importAndPlace from GLB with fused camera/lighting/take staging onto a new visual track and supports placeScene reuse', () => {
    const rawPreset = buildPresetSceneDocument('default-cube', { sceneId: 'source-cube' });
    const glbBytes = exportSceneDocumentToGlb(rawPreset);
    const imported = importGlbToSceneDocument(glbBytes, {
      sceneId: 'hero-glb',
      staging: { camera: 'fit', lighting: 'three-point' },
    });

    const bundle = createFixtureBundle();
    const compiled = compileSceneImportAndPlace({
      timeline: bundle.timeline,
      project: bundle.visual,
      imported,
      sceneId: 'hero-glb',
      targetTrack: 'new-visual-track',
      startUs: 1_000_000,
      durationUs: 5_000_000,
      camera: { position: [2.5, 2.0, 4.5], target: [0, 0.5, 0], fovDeg: 40 },
      lighting: 'three-point',
      take: { animationId: 'turntable', loopDurationUs: 4_000_000 },
    });

    const placedBundle = applyScenePlacementToBundle(bundle, compiled);
    expect(validateJoyProjectV1(placedBundle.visual)).toEqual([]);
    expect(placedBundle.visual.sceneDocuments?.['hero-glb']).toBeDefined();
    expect(placedBundle.visual.sceneClips?.[compiled.clipId]).toMatchObject({
      sceneId: 'hero-glb',
      trackId: compiled.trackId,
      startUs: 1_000_000,
      durationUs: 5_000_000,
      loopDurationUs: 4_000_000,
      take: { animationId: 'turntable', loopDurationUs: 4_000_000 },
    });
    const camId = placedBundle.visual.sceneDocuments!['hero-glb']!.activeCameraNodeId!;
    expect(
      placedBundle.visual.sceneDocuments!['hero-glb']!.nodes[camId]?.camera?.verticalFovDeg,
    ).toBe(40);
    expect(placedBundle.visual.pluginData['joy.timelineElementKinds']).toMatchObject({
      [compiled.clipId]: 'scene3d',
    });

    // Place a second clip referencing the already-saved scene without re-importing GLB
    const placedExisting = compileScenePlaceExisting({
      timeline: placedBundle.timeline,
      project: placedBundle.visual,
      sceneId: 'hero-glb',
      targetTrack: compiled.trackId,
      startUs: 7_000_000,
      durationUs: 3_000_000,
      take: { animationId: 'turntable' },
    });
    const secondBundle = applyScenePlacementToBundle(placedBundle, placedExisting);
    expect(validateJoyProjectV1(secondBundle.visual)).toEqual([]);
    expect(Object.keys(secondBundle.visual.sceneClips ?? {})).toHaveLength(2);
    expect(
      secondBundle.timeline.compositions[bundle.timeline.rootCompositionId]!.tracks.find(
        (t) => t.id === compiled.trackId,
      )!.clips,
    ).toHaveLength(2);
  });

  it('builds deterministic MIT presets with fused staging and take in one commit', () => {
    const bundle = createFixtureBundle();
    const compiled = compileScenePlacePreset({
      timeline: bundle.timeline,
      project: bundle.visual,
      presetId: 'product-stage',
      targetTrack: 'new-visual-track',
      startUs: 2_000_000,
      durationUs: 6_000_000,
      camera: 'fit',
      lighting: 'three-point',
      take: { animationId: 'turntable', loopDurationUs: 4_000_000 },
    });
    const next = applyScenePlacementToBundle(bundle, compiled);
    expect(validateJoyProjectV1(next.visual)).toEqual([]);
    const scene = next.visual.sceneDocuments?.[compiled.sceneId];
    expect(scene).toBeDefined();
    if (!scene) throw new Error('expected scene document');
    expect(scene.animations?.map((a) => a.id)).toContain('turntable');
    expect(scene.activeCameraNodeId).toBeDefined();
    expect(
      Object.values(scene.nodes).filter((n) => n.light !== undefined).length,
    ).toBeGreaterThanOrEqual(3);
  });

  it('rejects missing, audio, locked, out-of-bounds, colliding track targets and unknown animation takes', () => {
    const bundle = createFixtureBundle();
    const baseCall = {
      timeline: bundle.timeline,
      project: bundle.visual,
      presetId: 'default-cube' as const,
      startUs: 5_000_000,
      durationUs: 2_000_000,
    };

    expect(() =>
      compileScenePlacePreset({ ...baseCall, targetTrack: 'does-not-exist' }),
    ).toThrowError(expect.objectContaining({ code: 'SCENE_TRACK_MISSING' }));

    expect(() => compileScenePlacePreset({ ...baseCall, targetTrack: 'audio-1' })).toThrowError(
      expect.objectContaining({ code: 'SCENE_TRACK_FAMILY_MISMATCH' }),
    );

    expect(() =>
      compileScenePlacePreset({ ...baseCall, targetTrack: 'track-locked' }),
    ).toThrowError(expect.objectContaining({ code: 'SCENE_TRACK_LOCKED' }));

    expect(() =>
      compileScenePlacePreset({
        ...baseCall,
        targetTrack: 'track-0',
        startUs: 1_000_000,
        durationUs: 4_000_000,
      }),
    ).toThrowError(expect.objectContaining({ code: 'SCENE_TRACK_COLLISION' }));

    expect(() =>
      compileScenePlacePreset({ ...baseCall, targetTrack: 'track-0', startUs: -1 }),
    ).toThrowError(expect.objectContaining({ code: 'SCENE_TIMING_INVALID' }));

    expect(() =>
      compileScenePlacePreset({
        ...baseCall,
        targetTrack: 'track-0',
        startUs: 5_000_000,
        durationUs: 0,
      }),
    ).toThrowError(expect.objectContaining({ code: 'SCENE_TIMING_INVALID' }));

    expect(() =>
      compileScenePlacePreset({
        ...baseCall,
        targetTrack: 'track-0',
        startUs: 15_000_000,
        durationUs: 10_000_000,
      }),
    ).toThrowError(expect.objectContaining({ code: 'SCENE_TIMING_INVALID' }));

    expect(() =>
      compileScenePlacePreset({ ...baseCall, take: { animationId: 'missing-take' } }),
    ).toThrowError(expect.objectContaining({ code: 'SCENE_ANIMATION_NOT_FOUND' }));

    expect(() => compileScenePlacePreset({ ...baseCall, presetId: 'unknown-preset' })).toThrowError(
      ScenePlacementError,
    );
  });

  it('keeps sceneClips consistent across move, trim, duplicate, split, remove, and undo', () => {
    const bundle = createFixtureBundle();
    const compiled = compileScenePlacePreset({
      timeline: bundle.timeline,
      project: bundle.visual,
      presetId: 'studio-pedestal',
      targetTrack: 'new-visual-track',
      startUs: 1_000_000,
      durationUs: 6_000_000,
      take: { animationId: 'turntable', loopDurationUs: 2_000_000 },
    });
    const placed = applyScenePlacementToBundle(bundle, compiled);
    const compId = compiled.compositionId;

    const moveTx = {
      label: 'Move scene clip',
      commands: [
        {
          type: 'timeline.moveClip' as const,
          payload: {
            compositionId: compId,
            trackId: compiled.trackId,
            clipId: compiled.clipId,
            newStartUs: 2_000_000,
          },
        },
      ],
    };
    const movedTimeline = applyTransaction(placed.timeline, moveTx);
    const afterMove = syncSceneClipsForTransaction(placed.visual, moveTx, movedTimeline.project);
    expect(afterMove.sceneClips?.[compiled.clipId]?.startUs).toBe(2_000_000);

    const trimTx = {
      label: 'Trim end',
      commands: [
        {
          type: 'timeline.trimClipEnd' as const,
          payload: {
            compositionId: compId,
            trackId: compiled.trackId,
            clipId: compiled.clipId,
            newEndUs: 6_000_000,
          },
        },
      ],
    };
    const trimmedTimeline = applyTransaction(movedTimeline.project, trimTx);
    const afterTrim = syncSceneClipsForTransaction(afterMove, trimTx, trimmedTimeline.project);
    expect(afterTrim.sceneClips?.[compiled.clipId]?.durationUs).toBe(4_000_000);

    const dupTx = {
      label: 'Duplicate',
      commands: [
        {
          type: 'timeline.duplicateClip' as const,
          payload: {
            compositionId: compId,
            trackId: compiled.trackId,
            clipId: compiled.clipId,
            newClipId: 'clip-dup',
            newStartUs: 8_000_000,
          },
        },
      ],
    };
    const dupTimeline = applyTransaction(trimmedTimeline.project, dupTx);
    const afterDup = syncSceneClipsForTransaction(afterTrim, dupTx, dupTimeline.project);
    expect(afterDup.sceneClips?.['clip-dup']).toMatchObject({
      id: 'clip-dup',
      sceneId: compiled.sceneId,
      startUs: 8_000_000,
      durationUs: 4_000_000,
      take: { animationId: 'turntable', loopDurationUs: 2_000_000 },
    });

    const splitTx = {
      label: 'Split',
      commands: [
        {
          type: 'timeline.splitClip' as const,
          payload: {
            compositionId: compId,
            trackId: compiled.trackId,
            clipId: compiled.clipId,
            atUs: 4_000_000,
            newClipId: 'clip-split',
          },
        },
      ],
    };
    const splitTimeline = applyTransaction(dupTimeline.project, splitTx);
    const afterSplit = syncSceneClipsForTransaction(afterDup, splitTx, splitTimeline.project);
    expect(afterSplit.sceneClips?.[compiled.clipId]?.durationUs).toBe(2_000_000);
    expect(afterSplit.sceneClips?.['clip-split']).toMatchObject({
      id: 'clip-split',
      startUs: 4_000_000,
      durationUs: 2_000_000,
      sourceInUs: 2_000_000,
      take: { animationId: 'turntable', loopDurationUs: 2_000_000 },
    });

    const removeTx = {
      label: 'Remove split tail',
      commands: [
        {
          type: 'timeline.removeClip' as const,
          payload: { compositionId: compId, trackId: compiled.trackId, clipId: 'clip-split' },
        },
      ],
    };
    const removedTimeline = applyTransaction(splitTimeline.project, removeTx);
    const afterRemove = syncSceneClipsForTransaction(afterSplit, removeTx, removedTimeline.project);
    expect(afterRemove.sceneClips?.['clip-split']).toBeUndefined();

    // Verify Undo on timeline history restores exact pre-move timeline state cleanly
    const undone = applyRecordedTransaction(movedTimeline.project, movedTimeline.record, 'undo');
    expect(
      undone.compositions[compId]!.tracks.find((t) => t.id === compiled.trackId)!.clips[0]!.startUs,
    ).toBe(1_000_000);
  });

  it('rejects any take.animationId on a static GLB scene where animations is undefined', () => {
    const bundle = createFixtureBundle();
    const { animations: _omitAnimations, ...staticDoc } = buildPresetSceneDocument('default-cube', {
      sceneId: 'static-glb',
    });
    const glbBytes = exportSceneDocumentToGlb(staticDoc);
    const importedStatic = importGlbToSceneDocument(glbBytes, { sceneId: 'static-glb' });
    expect(importedStatic.scene.animations).toBeUndefined();

    expect(() =>
      compileSceneImportAndPlace({
        timeline: bundle.timeline,
        project: bundle.visual,
        imported: importedStatic,
        targetTrack: 'new-visual-track',
        startUs: 0,
        durationUs: 3_000_000,
        take: { animationId: 'nonexistent-take' },
      }),
    ).toThrowError(expect.objectContaining({ code: 'SCENE_ANIMATION_NOT_FOUND' }));

    const staticPlaced = compileSceneImportAndPlace({
      timeline: bundle.timeline,
      project: bundle.visual,
      imported: importedStatic,
      targetTrack: 'new-visual-track',
      startUs: 0,
      durationUs: 3_000_000,
    });
    const nextBundle = applyScenePlacementToBundle(bundle, staticPlaced);

    expect(() =>
      compileScenePlaceExisting({
        timeline: nextBundle.timeline,
        project: nextBundle.visual,
        sceneId: staticPlaced.sceneId,
        targetTrack: 'new-visual-track',
        startUs: 0,
        durationUs: 3_000_000,
        take: { animationId: 'turntable' },
      }),
    ).toThrowError(expect.objectContaining({ code: 'SCENE_ANIMATION_NOT_FOUND' }));
  });

  it('builds deterministic multi-node multi-material wayfinder-beacon and miniature-stage-set MIT presets', () => {
    for (const presetId of ['wayfinder-beacon', 'miniature-stage-set'] as const) {
      const bundle = createFixtureBundle();
      const placed = compileScenePlacePreset({
        timeline: bundle.timeline,
        project: bundle.visual,
        presetId,
        targetTrack: 'new-visual-track',
        startUs: 0,
        durationUs: 4_000_000,
        take: { animationId: 'turntable', loopDurationUs: 4_000_000 },
      });
      const nextBundle = applyScenePlacementToBundle(bundle, placed);
      const scene = nextBundle.visual.sceneDocuments![placed.sceneId]!;
      expect(Object.keys(scene.nodes).length).toBeGreaterThanOrEqual(4);
      expect(Object.keys(scene.materials ?? {}).length).toBeGreaterThanOrEqual(3);
      expect(Object.keys(scene.meshes ?? {}).length).toBeGreaterThanOrEqual(4);
      const roundtrip = importGlbToSceneDocument(exportSceneDocumentToGlb(scene), {
        sceneId: placed.sceneId,
      });
      expect(Object.keys(roundtrip.scene.nodes).length).toBe(Object.keys(scene.nodes).length);
    }
  });

  it('places proportioned-human and stylized-character presets with default idle take and named camera framings', () => {
    for (const presetId of ['proportioned-human', 'stylized-character'] as const) {
      const bundle = createFixtureBundle();
      const placedDefault = compileScenePlacePreset({
        timeline: bundle.timeline,
        project: bundle.visual,
        presetId,
        targetTrack: 'new-visual-track',
        startUs: 0,
        durationUs: 3_000_000,
      });
      const defaultBundle = applyScenePlacementToBundle(bundle, placedDefault);
      const defaultClip = defaultBundle.visual.sceneClips![placedDefault.clipId]!;
      const defaultScene = defaultBundle.visual.sceneDocuments![placedDefault.sceneId]!;
      expect(defaultClip.take?.animationId).toBe('idle');
      expect(defaultScene.rigs?.[0]?.joints).toHaveLength(16);
      expect(defaultScene.animations?.map((a) => a.id)).toEqual(['idle', 'walk', 'gesture']);

      const placedReaction = compileScenePlacePreset({
        timeline: defaultBundle.timeline,
        project: defaultBundle.visual,
        presetId,
        targetTrack: 'new-visual-track',
        startUs: 3_000_000,
        durationUs: 2_000_000,
        camera: 'medium-reaction',
        take: { animationId: 'gesture', loopDurationUs: 1_800_000 },
      });
      const reactionBundle = applyScenePlacementToBundle(defaultBundle, placedReaction);
      const reactionScene = reactionBundle.visual.sceneDocuments![placedReaction.sceneId]!;
      const camDefault = defaultScene.nodes[defaultScene.activeCameraNodeId!]!;
      const camReaction = reactionScene.nodes[reactionScene.activeCameraNodeId!]!;
      // Medium reaction shot frames closer to the upper torso/face than full-body-three-quarter
      expect(camReaction.translation[1]).toBeGreaterThan(camDefault.translation[1]);
      expect(Math.hypot(camReaction.translation[0], camReaction.translation[2])).toBeLessThan(
        Math.hypot(camDefault.translation[0], camDefault.translation[2]),
      );
    }
  });
});
