import { applyTransaction } from '@joy-media/commands';
import { createHash } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { AnimationClip, NumberKeyframeTrack, Object3D } from 'three';
import { resolveObjectIdForSelection } from './sticker-bindings.js';
import { readTimelineElementKindMap } from './timeline-element-kind.js';
import { buildTimelineElementsShowcase } from './timeline-elements-showcase.js';
import { EditorSession } from './editor-session.js';
import { OpfsOriginalAssetCache } from './opfs-original-asset-cache.js';
import type { OpfsDirectoryHandle } from './opfs-asset-cache.js';
import { StickerImageCache } from './sticker-image-cache.js';
import {
  addThreeDRenderLayer,
  buildThreeDRenderLayerInsertion,
  claimThreeDRenderMemory,
  readThreeDSceneState,
  readThreeDSceneStates,
  THREE_D_PLUGIN_KEY,
  writeThreeDRenderOriginal,
} from './three-d-render-layer.js';
import { createThreeDSceneStepper } from './three-d-scene-stepper.js';
import {
  addEditableSceneClipWithUndo,
  createEditableSceneClipStepper,
  mutateEditableSceneDocumentWithUndo,
  updateLinkedSceneClipWithUndo,
} from './scene-clip-runtime.js';

function sceneFixture(sceneId = 'scene-orbit') {
  return {
    version: 1 as const,
    sceneId,
    sourceRefs: ['allocation/0-product.glb'],
    camera: { position: [1, 2, 6] as const, target: [0, 0, 0] as const },
    model: {
      position: [0, 0, 0] as const,
      rotation: [0, 0, 0] as const,
      scale: [1, 1, 1] as const,
    },
    light: { intensity: 1, color: '#ffffff' },
    material: { colors: [] },
    futureSettings: { nested: ['preserve', 42] },
  };
}

function sessionFixture() {
  const seed = buildTimelineElementsShowcase();
  const storage = new Map<string, string>();
  const futureTimeline = {
    schemaVersion: 2 as const,
    items: [
      {
        id: 'future-item',
        compositionId: 'root',
        trackId: 'Video 1',
        elementKind: 'video' as const,
        startUs: 0,
        durationUs: 1_000_000,
        source: { kind: 'asset' as const, id: 'asset-intro' },
        withinTrackOrder: 0,
        futureItemField: { preserve: true },
      },
    ],
    futureTimelineField: { preserve: true },
  };
  const visual = {
    ...seed.visual,
    pluginData: {
      ...seed.visual.pluginData,
      'future.plugin': { retained: true },
      'joy.clipObjects': { futureBinding: { preserve: ['unknown'] } },
      'joy.timelineElementKinds': { futureClip: 'future-kind' },
    },
    universalTimeline: futureTimeline,
    futureProjectField: { preserve: true },
  };
  return new EditorSession(
    {
      getItem: (key) => storage.get(key) ?? null,
      setItem: (key, value) => {
        storage.set(key, value);
      },
      removeItem: (key) => {
        storage.delete(key);
      },
    },
    seed.timeline,
    visual,
  );
}

describe('buildThreeDRenderLayerInsertion', () => {
  it('creates one image-backed 3D track with durable timeline semantics', () => {
    const seed = buildTimelineElementsShowcase();
    const insertion = buildThreeDRenderLayerInsertion({
      timeline: seed.timeline,
      project: seed.visual,
      playheadUs: 29_000_000,
      token: 'test',
      asset: {
        assetId: 'render-3d-test',
        displayName: 'Product Orbit · 3D Render',
        bytes: 2048,
        mimeType: 'image/png',
        sha256: 'a'.repeat(64),
        scene: {
          version: 1,
          sceneId: 'scene-orbit',
          sourceRefs: ['product.glb', 'product.bin'],
          camera: { position: [1, 2, 6], target: [0, 0, 0] },
          model: { position: [0, 0, 0], rotation: [0, 0.5, 0], scale: [1, 1, 1] },
          light: { intensity: 1.2, color: '#ffffff' },
          material: { colors: ['#ff0000'] },
        },
      },
    });
    const timeline = applyTransaction(seed.timeline, insertion.timeline).project;
    const clip = timeline.compositions.root?.tracks.find((track) => track.id === '3D-test')
      ?.clips[0];

    expect(clip).toMatchObject({
      id: 'clip-scene3d-test',
      assetId: 'render-3d-test',
      startUs: 29_000_000,
      durationUs: 1_000_000,
    });
    expect(readTimelineElementKindMap(insertion.project)[clip!.id]).toBe('scene3d');
    expect(resolveObjectIdForSelection(insertion.project, [clip!.id])).toBe('scene3d-test');
    expect(insertion.project.visualObjects['scene3d-test']).toMatchObject({
      kind: 'image',
      assetId: 'render-3d-test',
    });
    expect(insertion.project.assets['render-3d-test']).toMatchObject({
      kind: 'image',
      bytes: 2048,
      sha256: 'a'.repeat(64),
      descriptor: { mimeType: 'image/png' },
    });
    expect(insertion.project.pluginData[THREE_D_PLUGIN_KEY]).toMatchObject({
      'scene-orbit': { version: 1, sourceRefs: ['product.glb', 'product.bin'] },
    });
    expect(readThreeDSceneState(insertion.project, 'scene-orbit')).toMatchObject({
      camera: { position: [1, 2, 6] },
      model: { rotation: [0, 0.5, 0] },
    });
    expect(readThreeDSceneState(insertion.project, 'missing')).toBeUndefined();
  });

  it('rejects malformed persisted scene state before viewer hydration', () => {
    const project = {
      pluginData: {
        [THREE_D_PLUGIN_KEY]: {
          broken: { version: 1, sceneId: 'broken', sourceRefs: [] },
        },
      },
    } as never;
    expect(readThreeDSceneState(project, 'broken')).toBeUndefined();
    expect(readThreeDSceneStates(project)).toEqual([]);
  });

  it('refuses opaque saved scene data instead of replacing it', () => {
    const seed = buildTimelineElementsShowcase();
    const project = {
      ...seed.visual,
      pluginData: {
        ...seed.visual.pluginData,
        [THREE_D_PLUGIN_KEY]: { 'scene-orbit': { futureOnly: { keep: true } } },
      },
    };
    const before = structuredClone(project);
    expect(() =>
      buildThreeDRenderLayerInsertion({
        timeline: seed.timeline,
        project,
        playheadUs: 0,
        token: 'new',
        asset: {
          assetId: 'new-render',
          displayName: 'Render',
          bytes: 1,
          mimeType: 'image/png',
          scene: sceneFixture(),
        },
      }),
    ).toThrow(/already.*import/i);
    expect(project).toEqual(before);
  });

  it('refuses a scene ID already present under a different saved key', () => {
    const seed = buildTimelineElementsShowcase();
    const project = {
      ...seed.visual,
      pluginData: {
        ...seed.visual.pluginData,
        [THREE_D_PLUGIN_KEY]: { 'legacy-key': sceneFixture() },
      },
    };
    const before = structuredClone(project);
    expect(() =>
      buildThreeDRenderLayerInsertion({
        timeline: seed.timeline,
        project,
        playheadUs: 0,
        token: 'new',
        asset: {
          assetId: 'new-render',
          displayName: 'Render',
          bytes: 1,
          mimeType: 'image/png',
          scene: sceneFixture(),
        },
      }),
    ).toThrow(/already.*import/i);
    expect(project).toEqual(before);
  });

  it('refuses a collision for a fallback scene ID or an existing opaque clip binding', () => {
    const seed = buildTimelineElementsShowcase();
    const asset = { assetId: 'new-render', displayName: 'Render', bytes: 1, mimeType: 'image/png' };
    const withScene = {
      ...seed.visual,
      pluginData: {
        ...seed.visual.pluginData,
        [THREE_D_PLUGIN_KEY]: { 'scene-new': { unknown: true } },
      },
    };
    expect(() =>
      buildThreeDRenderLayerInsertion({
        timeline: seed.timeline,
        project: withScene,
        playheadUs: 0,
        token: 'new',
        asset,
      }),
    ).toThrow(/already.*import/i);
    const withBinding = {
      ...seed.visual,
      pluginData: {
        ...seed.visual.pluginData,
        'joy.clipObjects': { 'clip-scene3d-new': { future: true } },
      },
    };
    expect(() =>
      buildThreeDRenderLayerInsertion({
        timeline: seed.timeline,
        project: withBinding,
        playheadUs: 0,
        token: 'new',
        asset: { ...asset, scene: sceneFixture('different') },
      }),
    ).toThrow(/layer ID already.*try/i);
    expect(withBinding.pluginData['joy.clipObjects']).toEqual({
      'clip-scene3d-new': { future: true },
    });
  });

  it.each([{ value: null }, { value: 'future format' }, { value: ['future format'] }])(
    'refuses an unsupported scene data container without changing it (%s)',
    ({ value }) => {
      const seed = buildTimelineElementsShowcase();
      const project = {
        ...seed.visual,
        pluginData: { ...seed.visual.pluginData, [THREE_D_PLUGIN_KEY]: value },
      };
      expect(() =>
        buildThreeDRenderLayerInsertion({
          timeline: seed.timeline,
          project,
          playheadUs: 0,
          token: 'new',
          asset: {
            assetId: 'new-render',
            displayName: 'Render',
            bytes: 1,
            mimeType: 'image/png',
            scene: sceneFixture(),
          },
        }),
      ).toThrow(/scene data.*unsupported/i);
      expect(project.pluginData[THREE_D_PLUGIN_KEY]).toEqual(value);
    },
  );
});

describe('production 3D render insertion', () => {
  it('refuses re-adding a scene before persisting media and preserves the original state', async () => {
    const session = sessionFixture();
    const media = new Map<string, string>();
    const firstAsset = {
      assetId: 'first-render',
      displayName: 'First',
      bytes: 5,
      mimeType: 'image/png',
      scene: sceneFixture(),
    };
    await addThreeDRenderLayer({
      session,
      playheadUs: 0,
      token: 'first',
      asset: firstAsset,
      persist: async () => {
        media.set('first-render', 'first');
        return { sha256: 'a'.repeat(64) };
      },
    });
    const visualBefore = structuredClone(session.visualProject);
    const timelineBefore = structuredClone(session.timelineProject);
    const persistAgain = vi.fn(async () => {
      media.set('second-render', 'second');
      return { sha256: 'b'.repeat(64) };
    });
    const beforeDispatch = vi.fn();

    await expect(
      addThreeDRenderLayer({
        session,
        playheadUs: 0,
        token: 'second',
        asset: {
          ...firstAsset,
          assetId: 'second-render',
          scene: { ...sceneFixture(), light: { intensity: 3, color: '#000000' } },
        },
        persist: persistAgain,
        beforeDispatch,
      }),
    ).rejects.toThrow(/already.*import/i);
    expect(persistAgain).not.toHaveBeenCalled();
    expect(beforeDispatch).not.toHaveBeenCalled();
    expect(session.visualProject).toEqual(visualBefore);
    expect(session.timelineProject).toEqual(timelineBefore);
    expect(session.visualProject.pluginData[THREE_D_PLUGIN_KEY]).toMatchObject({
      'scene-orbit': { futureSettings: { nested: ['preserve', 42] } },
    });
    expect(session.visualProject.pluginData['future.plugin']).toEqual({ retained: true });
    expect(session.visualProject.pluginData['joy.clipObjects']).toMatchObject({
      futureBinding: { preserve: ['unknown'] },
    });
    expect(session.visualProject.pluginData['joy.timelineElementKinds']).toMatchObject({
      futureClip: 'future-kind',
    });
    expect(session.visualProject.universalTimeline).toMatchObject({
      schemaVersion: 2,
      futureTimelineField: { preserve: true },
      items: [expect.objectContaining({ futureItemField: { preserve: true } }), expect.anything()],
    });
    expect(session.visualProject).toMatchObject({ futureProjectField: { preserve: true } });
    expect([...media.entries()]).toEqual([['first-render', 'first']]);

    const persistCollision = vi.fn(async () => ({ sha256: 'b'.repeat(64) }));
    await expect(
      addThreeDRenderLayer({
        session,
        playheadUs: 0,
        token: 'second',
        asset: { ...firstAsset, scene: sceneFixture('fresh-scene') },
        persist: persistCollision,
      }),
    ).rejects.toThrow(/media ID already.*try/i);
    expect(persistCollision).not.toHaveBeenCalled();

    await addThreeDRenderLayer({
      session,
      playheadUs: 0,
      token: 'second',
      asset: { ...firstAsset, assetId: 'second-render', scene: sceneFixture('fresh-scene') },
      persist: persistAgain,
    });
    expect(session.visualProject.pluginData[THREE_D_PLUGIN_KEY]).toMatchObject({
      'scene-orbit': { futureSettings: { nested: ['preserve', 42] } },
      'fresh-scene': { sceneId: 'fresh-scene' },
    });
    expect(session.visualProject.assets['first-render']).toEqual(
      visualBefore.assets['first-render'],
    );
    expect(session.visualProject.pluginData['joy.clipObjects']).toMatchObject({
      futureBinding: { preserve: ['unknown'] },
    });
    expect(session.visualProject.universalTimeline).toMatchObject({
      schemaVersion: 2,
      futureTimelineField: { preserve: true },
    });
    expect([...media.entries()]).toEqual([
      ['first-render', 'first'],
      ['second-render', 'second'],
    ]);
  });

  it('rechecks the current project after asynchronous media persistence', async () => {
    const session = sessionFixture();
    const media = new Map([['existing', 'original']]);
    const beforeDispatch = vi.fn();
    let release!: () => void;
    const pending = new Promise<void>((resolve) => {
      release = resolve;
    });
    const asset = {
      assetId: 'later-render',
      displayName: 'Later',
      bytes: 1,
      mimeType: 'image/png',
      scene: sceneFixture(),
    };
    const add = addThreeDRenderLayer({
      session,
      playheadUs: 0,
      token: 'later',
      asset,
      persist: async () => {
        await pending;
        media.set('later-render', 'new');
        return { sha256: 'a'.repeat(64) };
      },
      beforeDispatch,
    });
    const otherScene = { ...sceneFixture(), futureSettings: { nested: ['concurrent', 99] } };
    session.synchronizeVisualProject({
      ...session.visualProject,
      pluginData: {
        ...session.visualProject.pluginData,
        [THREE_D_PLUGIN_KEY]: { 'scene-orbit': otherScene },
      },
    });
    const before = structuredClone(session.visualProject);
    const timelineBefore = structuredClone(session.timelineProject);
    release();
    await expect(add).rejects.toThrow(/already.*import/i);
    expect(beforeDispatch).not.toHaveBeenCalled();
    expect(session.visualProject).toEqual(before);
    expect(session.timelineProject).toEqual(timelineBefore);
    expect([...media.entries()]).toEqual([
      ['existing', 'original'],
      ['later-render', 'new'],
    ]);
  });

  it('never replaces existing cached render bytes and fails closed without a shared lock', async () => {
    const files = new Map<string, Blob>([['taken.bin', new Blob(['original'])]]);
    const root: OpfsDirectoryHandle = {
      getDirectoryHandle: async () => root,
      getFileHandle: async (name, options) => {
        if (!files.has(name)) {
          if (!options?.create) throw new DOMException('missing', 'NotFoundError');
          files.set(name, new Blob());
        }
        return {
          getFile: async () => new File([files.get(name)!], name),
          createWritable: async () => {
            let pending = new Blob();
            return {
              write: async (value: Blob) => {
                pending = value;
              },
              close: async () => {
                files.set(name, pending);
              },
            };
          },
        };
      },
      removeEntry: async (name) => {
        files.delete(name);
      },
    };
    const cache = new OpfsOriginalAssetCache(root, { request: async (_name, fn) => fn() });
    const blob = new Blob(['replacement'], { type: 'image/png' });
    const descriptor = {
      assetId: 'taken',
      sha256: createHash('sha256').update('replacement').digest('hex'),
      bytes: blob.size,
      mimeType: 'image/png',
    };
    await expect(writeThreeDRenderOriginal(cache, descriptor, blob)).rejects.toThrow(
      /already.*try/i,
    );
    expect(await files.get('taken.bin')?.text()).toBe('original');
    await expect(
      writeThreeDRenderOriginal(
        new OpfsOriginalAssetCache(root, null),
        { ...descriptor, assetId: 'new' },
        blob,
      ),
    ).rejects.toThrow(/safe.*unavailable/i);
    expect(files.has('new.bin')).toBe(false);
    await writeThreeDRenderOriginal(cache, { ...descriptor, assetId: 'new' }, blob);
    expect(await files.get('new.bin')?.text()).toBe('replacement');
  });

  it('does not replace an existing in-memory image for a colliding media ID', () => {
    const cache = new StickerImageCache();
    const original = new Blob(['original']);
    cache.rememberBlob('taken', original);
    expect(() => claimThreeDRenderMemory(cache, 'taken', new Blob(['replacement']))).toThrow(
      /already.*try/i,
    );
    expect(cache.rememberedBlob('taken')).toBe(original);
  });
});

describe('three dimensional scene stepping', () => {
  it('samples actual Three.js animation at rational frame times independent of seek order', () => {
    const root = new Object3D();
    const animation = new AnimationClip('move', 10, [
      new NumberKeyframeTrack('.position[x]', [0, 10], [0, 10]),
    ]);
    const stepper = createThreeDSceneStepper(root, [animation]);
    const clip = {
      id: 'scene',
      kind: 'video' as const,
      assetId: 'image',
      startUs: 1_000_000,
      durationUs: 2_000_000,
      sourceInUs: 250_000,
    };
    const rate = { num: 30_000, den: 1001 };
    expect(stepper.seek(clip, 30, rate)).toBe(true);
    expect(root.position.x).toBeCloseTo(0.251, 6);
    expect(stepper.seek(clip, 60, rate)).toBe(true);
    expect(root.position.x).toBeCloseTo(1.252, 6);
    expect(stepper.seek(clip, 30, rate)).toBe(true);
    expect(root.position.x).toBeCloseTo(0.251, 6);
    expect(stepper.seek(clip, 29, rate)).toBe(false);
    expect(stepper.seek(clip, 90, rate)).toBe(false);
    expect(root.position.x).toBeCloseTo(0.251, 6);
    const longClip = { ...clip, durationUs: 30_000_000 };
    expect(stepper.seek(longClip, 360, rate)).toBe(true);
    expect(root.position.x).toBeCloseTo(1.262, 6);
    expect(stepper.seek(longClip, 30, rate)).toBe(true);
    expect(root.position.x).toBeCloseTo(0.251, 6);
    stepper.dispose();
  });

  it('uses end-exclusive exact boundaries and rejects unsupported or invalid timing', () => {
    const root = new Object3D();
    const stepper = createThreeDSceneStepper(root, []);
    const clip = {
      id: 'scene',
      kind: 'video' as const,
      assetId: 'image',
      startUs: 0,
      durationUs: 1_000_000,
      sourceInUs: 0,
    };
    expect(stepper.seek(clip, 23, { num: 24, den: 1 })).toBe(true);
    expect(stepper.seek(clip, 24, { num: 24, den: 1 })).toBe(false);
    expect(() => stepper.seek({ ...clip, playbackRate: 2 }, 0, { num: 24, den: 1 })).toThrow();
    expect(() => stepper.seek({ ...clip, reversed: true }, 0, { num: 24, den: 1 })).toThrow();
    expect(() => stepper.seek(clip, -1, { num: 24, den: 1 })).toThrow();
    expect(() => stepper.seek(clip, 0, { num: 0, den: 1 })).toThrow();
    stepper.dispose();
  });
});

describe('SCENE-01-T2: live SceneClip rational evaluation and Undo/Redo round-trips', () => {
  function editableSceneFixture() {
    return {
      version: 1 as const,
      id: 'scene-live-cube',
      activeCameraNodeId: 'cam-1',
      meshes: {
        tri: {
          id: 'tri',
          positions: [0, 0, 0, 1, 0, 0, 0, 1, 0],
          normals: [0, 0, 1, 0, 0, 1, 0, 0, 1],
          uvs: [0, 0, 1, 0, 0, 1],
          indices: [0, 1, 2],
          primitiveMode: 'triangles' as const,
        },
      },
      materials: {
        mat: {
          color: [0.2, 0.6, 0.9] as const,
          metallicFactor: 0.3,
          roughnessFactor: 0.5,
        },
      },
      nodes: {
        hero: {
          id: 'hero',
          parentId: null,
          name: 'HeroMesh',
          translation: [0, 0, 0] as const,
          rotation: [0, 0, 0] as const,
          scale: [1, 1, 1] as const,
          meshId: 'tri',
          materialId: 'mat',
        },
        child: {
          id: 'child',
          parentId: 'hero',
          name: 'ChildPivot',
          translation: [2, 0, 0] as const,
          rotation: [0, 0, 0] as const,
          scale: [1, 1, 1] as const,
        },
        'cam-1': {
          id: 'cam-1',
          parentId: null,
          name: 'MainCamera',
          translation: [0, 2, 10] as const,
          rotation: [0, 0, 0] as const,
          scale: [1, 1, 1] as const,
          camera: { verticalFovDeg: 45, near: 0.1, far: 200 },
        },
      },
      skeletons: [
        {
          version: 1 as const,
          id: 'skel-1',
          meshNodeId: 'hero',
          joints: [
            {
              id: 'j-root',
              parentId: null,
              translation: [0, 0, 0] as const,
              rotation: [0, 0, 0] as const,
              scale: [1, 1, 1] as const,
            },
            {
              id: 'j-arm',
              parentId: 'j-root',
              translation: [0, 1, 0] as const,
              rotation: [0, 0, 0] as const,
              scale: [1, 1, 1] as const,
            },
          ],
          weights: [
            [{ jointId: 'j-root', weight: 1 }],
            [
              { jointId: 'j-root', weight: 0.5 },
              { jointId: 'j-arm', weight: 0.5 },
            ],
            [{ jointId: 'j-arm', weight: 1 }],
          ],
        },
      ],
      animations: [
        {
          id: 'clip-anim',
          durationSec: 2,
          tracks: [
            {
              targetKind: 'node' as const,
              targetId: 'hero',
              property: 'translation' as const,
              interpolation: 'linear' as const,
              timesSec: [0, 2],
              values: [0, 0, 0, 4, 0, 0],
            },
            {
              targetKind: 'node' as const,
              targetId: 'cam-1',
              property: 'translation' as const,
              interpolation: 'linear' as const,
              timesSec: [0, 2],
              values: [0, 2, 10, 0, 6, 10],
            },
            {
              targetKind: 'joint' as const,
              targetId: 'j-arm',
              property: 'rotation' as const,
              interpolation: 'linear' as const,
              timesSec: [0, 2],
              values: [0, 0, 0, 0, 0, Math.PI],
            },
          ],
        },
      ],
    };
  }

  it('steps Three.js scene nodes, cameras, and bones identically when scrubbed out of order at NTSC rational rate', () => {
    const doc = editableSceneFixture();
    const stepper = createEditableSceneClipStepper(doc);
    const clip = {
      id: 'scene-clip-1',
      startUs: 1_000_000,
      durationUs: 4_000_000,
      sourceInUs: 250_000,
      playbackMode: 'loop' as const,
      loopDurationUs: 2_000_000,
    };
    const rate = { num: 30_000, den: 1001 };

    const captureAt = (frame: number) => {
      const ok = stepper.seek(clip, frame, rate);
      return {
        ok,
        heroX: stepper.getObject('hero')!.position.x,
        childWorldX: stepper.getObject('child')!.matrixWorld.elements[12]!,
        camY: stepper.getObject('cam-1')!.position.y,
        boneRotZ: stepper.getJoint('hero', 'j-arm')!.rotation.z,
      };
    };

    // Forward order t0 -> t1 -> t2
    const f30 = captureAt(30);
    const f60 = captureAt(60);
    const f110 = captureAt(110);

    // Out-of-order scrub t2 -> t0 -> t1 must match identically
    const o110 = captureAt(110);
    const o30 = captureAt(30);
    const o60 = captureAt(60);

    expect(f30.ok).toBe(true);
    expect(o30).toEqual(f30);
    expect(o60).toEqual(f60);
    expect(o110).toEqual(f110);
    expect(f30.childWorldX).toBeCloseTo(f30.heroX + 2, 6);
    expect(f60.camY).toBeGreaterThan(f30.camY);

    // Out-of-bounds frame returns false and leaves last deterministic state intact
    expect(stepper.seek(clip, 29, rate)).toBe(false);
    expect(stepper.getObject('hero')!.position.x).toBe(f60.heroX);
    stepper.dispose();
  });

  it('commits editable SceneDocument + linked SceneClip mutations with exact Undo and Redo snapshots', () => {
    const session = sessionFixture();
    const doc = editableSceneFixture();
    const insertion = addEditableSceneClipWithUndo(session, {
      scene: doc,
      playheadUs: 1_000_000,
      token: 'hero1',
      durationUs: 2_000_000,
      sourceInUs: 0,
      playbackMode: 'loop',
      loopDurationUs: 2_000_000,
    });

    expect(session.visualProject.sceneDocuments?.['scene-live-cube']).toEqual(doc);
    expect(session.visualProject.sceneClips?.[insertion.clipId]).toMatchObject({
      sceneId: 'scene-live-cube',
      startUs: 1_000_000,
      durationUs: 2_000_000,
      playbackMode: 'loop',
    });

    mutateEditableSceneDocumentWithUndo(session, {
      sceneId: 'scene-live-cube',
      label: 'Move hero node',
      mutate: (current) => ({
        ...current,
        nodes: {
          ...current.nodes,
          hero: { ...current.nodes.hero!, translation: [9, 1, -3] },
        },
      }),
    });
    expect(
      session.visualProject.sceneDocuments?.['scene-live-cube']?.nodes.hero?.translation,
    ).toEqual([9, 1, -3]);

    updateLinkedSceneClipWithUndo(session, {
      clipId: insertion.clipId,
      label: 'Retiming SceneClip',
      patch: {
        startUs: 1_500_000,
        durationUs: 3_000_000,
        playbackMode: 'hold',
      },
    });
    expect(session.visualProject.sceneClips?.[insertion.clipId]).toMatchObject({
      startUs: 1_500_000,
      durationUs: 3_000_000,
      playbackMode: 'hold',
    });
    const timelineClipAfterUpdate = session.timelineProject.compositions.root?.tracks
      .find((t) => t.id === insertion.trackId)
      ?.clips.find((c) => c.id === insertion.clipId);
    expect(timelineClipAfterUpdate).toMatchObject({ startUs: 1_500_000, durationUs: 3_000_000 });

    // Undo timing -> restores 1_000_000 / 2_000_000 / loop
    session.undo();
    expect(session.visualProject.sceneClips?.[insertion.clipId]).toMatchObject({
      startUs: 1_000_000,
      durationUs: 2_000_000,
      playbackMode: 'loop',
    });
    expect(
      session.timelineProject.compositions.root?.tracks
        .find((t) => t.id === insertion.trackId)
        ?.clips.find((c) => c.id === insertion.clipId),
    ).toMatchObject({ startUs: 1_000_000, durationUs: 2_000_000 });

    // Undo scene edit -> restores [0, 0, 0]
    session.undo();
    expect(
      session.visualProject.sceneDocuments?.['scene-live-cube']?.nodes.hero?.translation,
    ).toEqual([0, 0, 0]);

    // Undo insertion -> removes sceneDocument, sceneClip, and timeline track
    session.undo();
    expect(session.visualProject.sceneDocuments?.['scene-live-cube']).toBeUndefined();
    expect(session.visualProject.sceneClips?.[insertion.clipId]).toBeUndefined();
    expect(
      session.timelineProject.compositions.root?.tracks.some((t) => t.id === insertion.trackId),
    ).toBe(false);

    // Redo all 3 steps cleanly
    session.redo();
    session.redo();
    session.redo();
    expect(
      session.visualProject.sceneDocuments?.['scene-live-cube']?.nodes.hero?.translation,
    ).toEqual([9, 1, -3]);
    expect(session.visualProject.sceneClips?.[insertion.clipId]).toMatchObject({
      startUs: 1_500_000,
      durationUs: 3_000_000,
      playbackMode: 'hold',
    });
  });
});
