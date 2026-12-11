import { describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import {
  canonicalBindingKey,
  colorPropertyBinding,
  type JoyProjectV1,
} from '@joy-media/project-schema';
import { EditorSession } from './editor-session.js';
import type { OriginalAssetDescriptor } from './opfs-original-asset-cache.js';
import { CLIP_OBJECTS_PLUGIN_KEY, IMAGE_MATTE_PLUGIN_KEY } from './sticker-bindings.js';
import { StickerImageCache } from './sticker-image-cache.js';
import { buildTimelineElementsShowcase } from './timeline-elements-showcase.js';
import {
  buildThreeDRenderLayerInsertion,
  addThreeDRenderLayer,
  prepareThreeDRenderLayerSave,
  THREE_D_CLIP_SCENES_PLUGIN_KEY,
  THREE_D_PLUGIN_KEY,
} from './three-d-render-layer.js';

const savedScene = {
  version: 1 as const,
  sceneId: 'scene-one',
  sourceRefs: ['scene-one/0-model.glb'],
  camera: {
    position: [1, 2, 6] as const,
    target: [0, 0, 0] as const,
    futureCamera: { keep: true },
  },
  model: {
    position: [0, 0, 0] as const,
    rotation: [0, 0, 0] as const,
    scale: [1, 1, 1] as const,
    futureModel: 'keep',
  },
  light: { intensity: 1, color: '#ffffff', futureLight: 7 },
  material: { colors: ['#123456'], futureMaterial: ['keep'] },
  futureScene: { keep: true },
};

const assetReferenceKinds = [
  'matte',
  'special matte key',
  'output LUT',
  'clip LUT',
  'special clip LUT key',
  'output LUT key',
  'clip LUT key',
] as const;
type AssetReferenceKind = (typeof assetReferenceKinds)[number];

function withAssetReference(
  project: JoyProjectV1,
  kind: AssetReferenceKind,
  assetId: string,
): JoyProjectV1 {
  if (kind === 'matte' || kind === 'special matte key') {
    return {
      ...project,
      pluginData: {
        ...project.pluginData,
        [IMAGE_MATTE_PLUGIN_KEY]: Object.fromEntries([
          [kind === 'matte' ? 'other-object' : '__proto__', assetId],
        ]),
      },
    };
  }
  const grade = {
    version: 2 as const,
    enabled: true,
    lut: { assetId, sha256: 'a'.repeat(64), intensity: 1 },
  };
  if (kind === 'output LUT') return { ...project, colorGrade: grade };
  if (kind === 'clip LUT' || kind === 'special clip LUT key')
    return {
      ...project,
      clipColorGrades: {
        ...project.clipColorGrades,
        ...Object.fromEntries([[kind === 'clip LUT' ? 'other-clip' : '__proto__', grade]]),
      },
    };
  const binding =
    kind === 'output LUT key'
      ? colorPropertyBinding('output', 'lut.reference')
      : colorPropertyBinding('clip', 'lut.reference', 'other-clip');
  return {
    ...project,
    propertyAnimations: {
      ...project.propertyAnimations,
      [canonicalBindingKey(binding)]: {
        binding,
        value: {
          kind: 'string',
          keys: [
            { timeUs: 0, value: 'builtin:none' },
            { timeUs: 1, value: `asset:${assetId}:${'b'.repeat(64)}` },
          ],
        },
      },
    },
  };
}

function fixture() {
  const seed = buildTimelineElementsShowcase();
  const records = new Map<string, string>();
  const visual = {
    ...seed.visual,
    futureProject: { keep: true },
    pluginData: {
      ...seed.visual.pluginData,
      'future.plugin': { keep: true },
    },
  };
  const session = new EditorSession(
    {
      getItem: (key) => records.get(key) ?? null,
      setItem: (key, value) => {
        records.set(key, value);
      },
      removeItem: (key) => {
        records.delete(key);
      },
    },
    seed.timeline,
    visual,
  );
  const insertion = buildThreeDRenderLayerInsertion({
    timeline: session.timelineProject,
    project: session.visualProject,
    playheadUs: 0,
    token: 'one',
    asset: {
      assetId: 'render-original',
      displayName: 'Original',
      bytes: 8,
      mimeType: 'image/png',
      scene: savedScene,
    },
  });
  const enrichedObject = {
    ...insertion.project.visualObjects[insertion.objectId]!,
    futureObject: { keep: true },
  };
  session.dispatchCompound(insertion.label, {
    timeline: insertion.timeline,
    document: {
      ...insertion.project,
      visualObjects: { ...insertion.project.visualObjects, [insertion.objectId]: enrichedObject },
    },
  });
  let selected: readonly string[] = [insertion.clipId];
  let ownerCurrent = true;
  const files = new Map<string, Blob>([['render-original', new Blob(['original'])]]);
  const imageCache = new StickerImageCache();
  imageCache.rememberBlob('render-original', files.get('render-original')!);
  const cache = {
    supportsGuardedWrite: () => true,
    putIfAbsent: async (descriptor: OriginalAssetDescriptor, blob: Blob) => {
      if (files.has(descriptor.assetId)) return false;
      files.set(descriptor.assetId, blob);
      return true;
    },
  };
  const prepare = () =>
    prepareThreeDRenderLayerSave({
      session,
      selectedClipIds: () => selected,
      ownerIsCurrent: () => ownerCurrent,
    });
  const edit = () => ({
    assetId: 'render-new',
    displayName: 'Edited render',
    blob: new Blob(['edited'], { type: 'image/png' }),
    scene: {
      ...savedScene,
      camera: {
        position: [3, 4, 5] as const,
        target: [0, 1, 0] as const,
        futureCamera: { keep: false },
      },
      light: { intensity: 2, color: '#abcdef', futureLight: 0 },
    },
  });
  return {
    session,
    insertion,
    files,
    cache,
    imageCache,
    prepare,
    edit,
    select: (ids: readonly string[]) => {
      selected = ids;
    },
    leave: () => {
      ownerCurrent = false;
    },
  };
}

describe('guarded same-layer 3D save prerequisite', () => {
  it('saves a fresh original and updates the same clip, object, and scene in one undoable step', async () => {
    const f = fixture();
    const visualBefore = structuredClone(f.session.visualProject);
    const timelineBefore = structuredClone(f.session.timelineProject);
    const originalClip = timelineBefore.compositions
      .root!.tracks.flatMap((track) => track.clips)
      .find((clip) => clip.id === f.insertion.clipId)!;
    const oldObject = visualBefore.visualObjects[f.insertion.objectId]!;

    await f.prepare().save({ asset: f.edit(), cache: f.cache, imageCache: f.imageCache });

    const clip = f.session.timelineProject.compositions
      .root!.tracks.flatMap((track) => track.clips)
      .find((item) => item.id === f.insertion.clipId);
    expect(clip).toEqual({ ...originalClip, assetId: 'render-new' });
    expect(f.session.visualProject.visualObjects[f.insertion.objectId]).toEqual({
      ...oldObject,
      assetId: 'render-new',
    });
    expect(f.session.visualProject.assets['render-original']).toEqual(
      visualBefore.assets['render-original'],
    );
    expect(f.session.visualProject.assets['render-new']).toMatchObject({
      id: 'render-new',
      kind: 'image',
      bytes: 6,
      descriptor: { mimeType: 'image/png' },
      sha256: createHash('sha256').update('edited').digest('hex'),
    });
    expect(f.session.visualProject.pluginData[THREE_D_PLUGIN_KEY]).toMatchObject({
      'scene-one': {
        sceneId: 'scene-one',
        sourceRefs: ['scene-one/0-model.glb'],
        camera: { position: [3, 4, 5], target: [0, 1, 0], futureCamera: { keep: true } },
        model: { futureModel: 'keep' },
        light: { intensity: 2, futureLight: 7 },
        material: { colors: ['#123456'], futureMaterial: ['keep'] },
        futureScene: { keep: true },
      },
    });
    expect(f.session.visualProject.pluginData['future.plugin']).toEqual({ keep: true });
    expect(f.session.visualProject).toMatchObject({ futureProject: { keep: true } });
    expect(await f.files.get('render-original')?.text()).toBe('original');
    expect(await f.files.get('render-new')?.text()).toBe('edited');

    f.session.undo();
    expect(f.session.visualProject).toEqual(visualBefore);
    expect(f.session.timelineProject).toEqual(timelineBefore);
    expect(await f.files.get('render-new')?.text()).toBe('edited');
    f.session.redo();
    expect(f.session.visualProject.visualObjects[f.insertion.objectId]).toMatchObject({
      assetId: 'render-new',
    });
  });

  it.each(['revision', 'binding', 'selection', 'owner'] as const)(
    'retains the written original without attaching it when %s changes during the write',
    async (change) => {
      const f = fixture();
      let release!: () => void;
      let entered!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const started = new Promise<void>((resolve) => {
        entered = resolve;
      });
      const cache = {
        ...f.cache,
        putIfAbsent: async (descriptor: OriginalAssetDescriptor, blob: Blob) => {
          entered();
          await gate;
          return f.cache.putIfAbsent(descriptor, blob);
        },
      };
      const saving = f.prepare().save({ asset: f.edit(), cache, imageCache: f.imageCache });
      await started;
      if (change === 'revision') {
        const original = structuredClone(f.session.visualProject);
        f.session.synchronizeVisualProject({
          ...f.session.visualProject,
          pluginData: {
            ...f.session.visualProject.pluginData,
            'concurrent.plugin': { keep: true },
          },
        });
        f.session.synchronizeVisualProject(original);
      }
      if (change === 'binding')
        f.session.synchronizeVisualProject({
          ...f.session.visualProject,
          pluginData: {
            ...f.session.visualProject.pluginData,
            [THREE_D_CLIP_SCENES_PLUGIN_KEY]: { [f.insertion.clipId]: 'other-scene' },
          },
        });
      if (change === 'selection') f.select(['another-clip']);
      if (change === 'owner') f.leave();
      const visualBefore = structuredClone(f.session.visualProject);
      const timelineBefore = structuredClone(f.session.timelineProject);
      release();
      await expect(saving).rejects.toThrow(/retained.*unattached/i);
      expect(f.session.visualProject).toEqual(visualBefore);
      expect(f.session.timelineProject).toEqual(timelineBefore);
      expect(await f.files.get('render-new')?.text()).toBe('edited');
      expect(await f.files.get('render-original')?.text()).toBe('original');
    },
  );

  it('does not write an original if selection changes during the canvas capture', async () => {
    const f = fixture();
    const prepared = f.prepare();
    f.select([]);
    await expect(
      prepared.save({ asset: f.edit(), cache: f.cache, imageCache: f.imageCache }),
    ).rejects.toThrow(/select one/i);
    expect(f.files.has('render-new')).toBe(false);
  });

  it('rejects project and original-cache ID collisions without overwriting either original', async () => {
    const f = fixture();
    f.files.set('already-stored', new Blob(['other original']));
    const visualBefore = structuredClone(f.session.visualProject);
    const timelineBefore = structuredClone(f.session.timelineProject);
    await expect(
      f.prepare().save({
        asset: { ...f.edit(), assetId: 'render-original' },
        cache: f.cache,
        imageCache: f.imageCache,
      }),
    ).rejects.toThrow(/already exists/i);
    await expect(
      f.prepare().save({
        asset: { ...f.edit(), assetId: 'already-stored' },
        cache: f.cache,
        imageCache: f.imageCache,
      }),
    ).rejects.toThrow(/already exists/i);
    f.imageCache.rememberBlob('already-in-memory', new Blob(['cached original']));
    await expect(
      f.prepare().save({
        asset: { ...f.edit(), assetId: 'already-in-memory' },
        cache: f.cache,
        imageCache: f.imageCache,
      }),
    ).rejects.toThrow(/already exists/i);
    await expect(
      f.prepare().save({
        asset: f.edit(),
        cache: { ...f.cache, supportsGuardedWrite: () => false },
        imageCache: f.imageCache,
      }),
    ).rejects.toThrow(/safe.*unavailable/i);
    expect(f.files.has('render-new')).toBe(false);
    expect(await f.imageCache.rememberedBlob('already-in-memory')?.text()).toBe('cached original');
    expect(f.files.has('already-in-memory')).toBe(false);
    expect(await f.files.get('render-original')?.text()).toBe('original');
    expect(await f.files.get('already-stored')?.text()).toBe('other original');
    expect(f.session.visualProject).toEqual(visualBefore);
    expect(f.session.timelineProject).toEqual(timelineBefore);
  });

  it('retains a newly written original if the image cache acquires its ID during the write', async () => {
    const f = fixture();
    let release!: () => void;
    let entered!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const started = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const cache = {
      ...f.cache,
      putIfAbsent: async (descriptor: OriginalAssetDescriptor, blob: Blob) => {
        entered();
        await gate;
        return f.cache.putIfAbsent(descriptor, blob);
      },
    };
    const before = structuredClone(f.session.visualProject);
    const saving = f.prepare().save({ asset: f.edit(), cache, imageCache: f.imageCache });
    await started;
    f.imageCache.rememberBlob('render-new', new Blob(['other cached image']));
    release();
    await expect(saving).rejects.toThrow(/retained.*unattached/i);
    expect(await f.files.get('render-new')?.text()).toBe('edited');
    expect(await f.imageCache.rememberedBlob('render-new')?.text()).toBe('other cached image');
    expect(f.session.visualProject).toEqual(before);
  });

  it('refuses changed source identity, unrestored material colors, and a shared scene', async () => {
    const f = fixture();
    await expect(
      f.prepare().save({
        asset: { ...f.edit(), scene: { ...savedScene, sourceRefs: ['other/model.glb'] } },
        cache: f.cache,
        imageCache: f.imageCache,
      }),
    ).rejects.toThrow(/source/i);
    await expect(
      f.prepare().save({
        asset: { ...f.edit(), scene: { ...savedScene, material: { colors: ['#ffffff'] } } },
        cache: f.cache,
        imageCache: f.imageCache,
      }),
    ).rejects.toThrow(/material/i);
    f.session.synchronizeVisualProject({
      ...f.session.visualProject,
      pluginData: {
        ...f.session.visualProject.pluginData,
        [THREE_D_CLIP_SCENES_PLUGIN_KEY]: { [f.insertion.clipId]: 'scene-one', other: 'scene-one' },
      },
    });
    expect(() => f.prepare()).toThrow(/shared/i);
    expect(f.files.has('render-new')).toBe(false);
  });

  it.each(['scene', 'object'] as const)(
    'refuses an opaque %s binding before storage',
    (binding) => {
      const f = fixture();
      const project = f.session.visualProject;
      const key = binding === 'scene' ? THREE_D_CLIP_SCENES_PLUGIN_KEY : CLIP_OBJECTS_PLUGIN_KEY;
      const opaque = { reference: binding === 'scene' ? 'scene-one' : f.insertion.objectId };
      const bindings = project.pluginData[key] as Record<string, string>;
      f.session.synchronizeVisualProject({
        ...project,
        pluginData: {
          ...project.pluginData,
          [key]: { ...bindings, other: opaque },
        },
      });
      const before = structuredClone(f.session.visualProject);

      expect(() => f.prepare()).toThrow(/ambiguous|unsupported/i);
      expect(f.files.has('render-new')).toBe(false);
      expect(f.session.visualProject).toEqual(before);
    },
  );

  it('refuses a shared object even when another binding has a special property name', () => {
    const f = fixture();
    const project = f.session.visualProject;
    const specialBinding = JSON.parse('{"__proto__":"scene3d-one"}') as Record<string, string>;
    f.session.synchronizeVisualProject({
      ...project,
      pluginData: {
        ...project.pluginData,
        [CLIP_OBJECTS_PLUGIN_KEY]: {
          ...(project.pluginData[CLIP_OBJECTS_PLUGIN_KEY] as Record<string, string>),
          ...specialBinding,
        },
      },
    });

    expect(() => f.prepare()).toThrow(/shared/i);
    expect(f.files.has('render-new')).toBe(false);
  });

  it('refuses a selected clip that also draws another seed object', () => {
    const f = fixture();
    const originalTimeline = f.session.timelineProject;
    const root = originalTimeline.compositions.root!;
    const timeline = {
      ...originalTimeline,
      compositions: {
        ...originalTimeline.compositions,
        root: {
          ...root,
          tracks: root.tracks.map((track) => ({
            ...track,
            clips: track.clips.map((clip) =>
              clip.id === f.insertion.clipId ? { ...clip, id: 'product' } : clip,
            ),
          })),
        },
      },
    };
    const project = f.session.visualProject;
    const object = project.visualObjects[f.insertion.objectId]!;
    const visual: JoyProjectV1 = {
      ...project,
      visualObjects: {
        ...project.visualObjects,
        'product-image': { ...object, id: 'product-image' },
      },
      pluginData: {
        ...project.pluginData,
        [CLIP_OBJECTS_PLUGIN_KEY]: {
          ...(project.pluginData[CLIP_OBJECTS_PLUGIN_KEY] as Record<string, string>),
          product: 'product-image',
        },
        [THREE_D_CLIP_SCENES_PLUGIN_KEY]: { product: 'scene-one' },
      },
      universalTimeline: {
        ...project.universalTimeline!,
        items: project.universalTimeline!.items.map((item) =>
          item.id === f.insertion.clipId
            ? { ...item, id: 'product', source: { kind: 'object' as const, id: 'product-image' } }
            : item,
        ),
      },
    };
    const session = {
      timelineProject: timeline,
      visualProject: visual,
      projectRevisionId: f.session.projectRevisionId,
      dispatchCompound: f.session.dispatchCompound.bind(f.session),
    };

    expect(() =>
      prepareThreeDRenderLayerSave({
        session,
        selectedClipIds: () => ['product'],
        ownerIsCurrent: () => true,
      }),
    ).toThrow(/ambiguous/i);
    expect(f.files.has('render-new')).toBe(false);
  });

  it.each(['authored clip', 'audio source'] as const)(
    'refuses a new render ID already referenced by an unrelated %s',
    async (reference) => {
      const f = fixture();
      const project = f.session.visualProject;
      const root = project.compositions[project.rootCompositionId]!;
      const next: JoyProjectV1 =
        reference === 'authored clip'
          ? {
              ...project,
              compositions: {
                ...project.compositions,
                [root.id]: {
                  ...root,
                  tracks: [
                    ...root.tracks,
                    {
                      id: 'other-track',
                      kind: 'video',
                      name: 'Other',
                      order: 100,
                      enabled: true,
                      locked: false,
                      clips: [
                        {
                          id: 'other-clip',
                          kind: 'video',
                          assetId: 'render-new',
                          startUs: 0,
                          durationUs: 1,
                          sourceInUs: 0,
                        },
                      ],
                    },
                  ],
                },
              },
            }
          : {
              ...project,
              audio: {
                ...(project.audio ?? { clips: {}, buses: [], effects: [] }),
                clips: {
                  ...project.audio?.clips,
                  other: { sourceAssetId: 'render-new', gain: 1, pan: 0, mute: false, solo: false },
                },
              },
            };
      f.session.synchronizeVisualProject(next);
      const before = structuredClone(f.session.visualProject);

      await expect(
        f.prepare().save({ asset: f.edit(), cache: f.cache, imageCache: f.imageCache }),
      ).rejects.toThrow(/already exists/i);
      expect(f.files.has('render-new')).toBe(false);
      expect(f.session.visualProject).toEqual(before);
    },
  );

  it.each(assetReferenceKinds)(
    'refuses a render ID reserved by a dangling %s before either 3D write',
    async (kind) => {
      const f = fixture();
      f.session.synchronizeVisualProject(
        withAssetReference(f.session.visualProject, kind, 'render-new'),
      );
      const visualBefore = structuredClone(f.session.visualProject);
      const timelineBefore = structuredClone(f.session.timelineProject);
      let originalWrites = 0;
      const cache = {
        ...f.cache,
        putIfAbsent: async (descriptor: OriginalAssetDescriptor, blob: Blob) => {
          originalWrites += 1;
          return f.cache.putIfAbsent(descriptor, blob);
        },
      };

      await expect(
        f.prepare().save({ asset: f.edit(), cache, imageCache: f.imageCache }),
      ).rejects.toThrow(/already exists/i);
      let insertWrites = 0;
      let insertDispatches = 0;
      await expect(
        addThreeDRenderLayer({
          session: f.session,
          playheadUs: 0,
          token: 'two',
          asset: {
            assetId: 'render-new',
            displayName: 'Another',
            bytes: 6,
            mimeType: 'image/png',
            scene: { ...savedScene, sceneId: 'scene-two' },
          },
          persist: async () => {
            insertWrites += 1;
            return { sha256: 'c'.repeat(64) };
          },
          beforeDispatch: () => {
            insertDispatches += 1;
          },
        }),
      ).rejects.toThrow(/already exists/i);

      expect(originalWrites).toBe(0);
      expect(insertWrites).toBe(0);
      expect(insertDispatches).toBe(0);
      expect(f.files.has('render-new')).toBe(false);
      expect(await f.files.get('render-original')?.text()).toBe('original');
      expect(f.session.visualProject).toEqual(visualBefore);
      expect(f.session.timelineProject).toEqual(timelineBefore);
    },
  );

  it('allows unrelated matte and LUT references and preserves them through a save', async () => {
    const f = fixture();
    let project = f.session.visualProject;
    for (const kind of assetReferenceKinds.filter((value) => value !== 'special matte key')) {
      project = withAssetReference(project, kind, 'different-asset');
    }
    f.session.synchronizeVisualProject(project);
    const before = structuredClone(f.session.visualProject);

    await f.prepare().save({ asset: f.edit(), cache: f.cache, imageCache: f.imageCache });

    expect(f.session.visualProject.pluginData[IMAGE_MATTE_PLUGIN_KEY]).toEqual(
      before.pluginData[IMAGE_MATTE_PLUGIN_KEY],
    );
    expect(f.session.visualProject.colorGrade).toEqual(before.colorGrade);
    expect(f.session.visualProject.clipColorGrades).toEqual(before.clipColorGrades);
    expect(f.session.visualProject.propertyAnimations).toEqual(before.propertyAnimations);
    expect(await f.files.get('render-new')?.text()).toBe('edited');
  });

  it.each(assetReferenceKinds)(
    'does not attach a render when a %s reference appears during its write',
    async (kind) => {
      const f = fixture();
      let entered!: () => void;
      let release!: () => void;
      const started = new Promise<void>((resolve) => {
        entered = resolve;
      });
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const cache = {
        ...f.cache,
        putIfAbsent: async (descriptor: OriginalAssetDescriptor, blob: Blob) => {
          entered();
          await gate;
          return f.cache.putIfAbsent(descriptor, blob);
        },
      };
      const saving = f.prepare().save({ asset: f.edit(), cache, imageCache: f.imageCache });
      await started;
      f.session.synchronizeVisualProject(
        withAssetReference(f.session.visualProject, kind, 'render-new'),
      );
      const visualBefore = structuredClone(f.session.visualProject);
      const timelineBefore = structuredClone(f.session.timelineProject);
      release();

      await expect(saving).rejects.toThrow(/retained.*unattached/i);
      expect(await f.files.get('render-new')?.text()).toBe('edited');
      expect(f.imageCache.hasBlob('render-new')).toBe(false);
      expect(f.session.visualProject).toEqual(visualBefore);
      expect(f.session.timelineProject).toEqual(timelineBefore);
    },
  );

  it.each(assetReferenceKinds)(
    'rechecks a newly added %s reference after 3D insertion persistence',
    async (kind) => {
      const f = fixture();
      const timelineBefore = structuredClone(f.session.timelineProject);
      let insertedBeforeDispatch = false;
      let persisted = false;
      let expectedVisual!: JoyProjectV1;
      await expect(
        addThreeDRenderLayer({
          session: f.session,
          playheadUs: 0,
          token: 'two',
          asset: {
            assetId: 'render-new',
            displayName: 'Another',
            bytes: 6,
            mimeType: 'image/png',
            scene: { ...savedScene, sceneId: 'scene-two' },
          },
          persist: async () => {
            persisted = true;
            f.session.synchronizeVisualProject(
              withAssetReference(f.session.visualProject, kind, 'render-new'),
            );
            expectedVisual = structuredClone(f.session.visualProject);
            return { sha256: 'c'.repeat(64) };
          },
          beforeDispatch: () => {
            insertedBeforeDispatch = true;
          },
        }),
      ).rejects.toThrow(/already exists/i);

      expect(persisted).toBe(true);
      expect(insertedBeforeDispatch).toBe(false);
      expect(f.session.visualProject).toEqual(expectedVisual);
      expect(f.session.timelineProject).toEqual(timelineBefore);
    },
  );

  it.each([
    { matte: null },
    { matte: 'future matte map' },
    { matte: ['future matte map'] },
    { matte: { other: { assetId: 'render-new' } } },
  ])('refuses opaque matte data before writing an original ($matte)', async ({ matte }) => {
    const f = fixture();
    f.session.synchronizeVisualProject({
      ...f.session.visualProject,
      pluginData: {
        ...f.session.visualProject.pluginData,
        [IMAGE_MATTE_PLUGIN_KEY]: matte,
      },
    });
    const before = structuredClone(f.session.visualProject);
    await expect(
      f.prepare().save({ asset: f.edit(), cache: f.cache, imageCache: f.imageCache }),
    ).rejects.toThrow(/unsupported|ambiguous/i);
    expect(f.files.has('render-new')).toBe(false);
    expect(f.session.visualProject).toEqual(before);
  });

  it('refuses an undecodable LUT animation reference before writing an original', async () => {
    const f = fixture();
    const binding = colorPropertyBinding('output', 'lut.reference');
    f.session.synchronizeVisualProject({
      ...f.session.visualProject,
      propertyAnimations: {
        ...f.session.visualProject.propertyAnimations,
        [canonicalBindingKey(binding)]: {
          binding,
          value: {
            kind: 'string',
            keys: [{ timeUs: 0, value: 'asset:render-new:unknown-hash-format' }],
          },
        },
      },
    });
    const before = structuredClone(f.session.visualProject);
    await expect(
      f.prepare().save({ asset: f.edit(), cache: f.cache, imageCache: f.imageCache }),
    ).rejects.toThrow(/unsupported|ambiguous/i);
    expect(f.files.has('render-new')).toBe(false);
    expect(f.session.visualProject).toEqual(before);
  });

  it.each([{ lut: null }, { lut: { assetId: { value: 'render-new' }, intensity: 1 } }])(
    'refuses an opaque static LUT reference before writing an original ($lut)',
    async ({ lut }) => {
      const f = fixture();
      const visual = {
        ...f.session.visualProject,
        colorGrade: { version: 2, enabled: true, lut },
      } as unknown as JoyProjectV1;
      const session = {
        timelineProject: f.session.timelineProject,
        visualProject: visual,
        projectRevisionId: f.session.projectRevisionId,
        dispatchCompound: f.session.dispatchCompound.bind(f.session),
      };
      const before = structuredClone(visual);

      await expect(
        prepareThreeDRenderLayerSave({
          session,
          selectedClipIds: () => [f.insertion.clipId],
          ownerIsCurrent: () => true,
        }).save({ asset: f.edit(), cache: f.cache, imageCache: f.imageCache }),
      ).rejects.toThrow(/unsupported|ambiguous/i);
      expect(f.files.has('render-new')).toBe(false);
      expect(visual).toEqual(before);
    },
  );
});
