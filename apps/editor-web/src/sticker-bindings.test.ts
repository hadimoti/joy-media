import { EditorSession } from './editor-session.js';
import { TEXT_TEMPLATES } from './text-template-catalog.js';
import { insertTextTemplate } from './text-template-transaction.js';
import { describe, expect, it } from 'vitest';
import type { JoyProjectV1 } from '@joy-media/project-schema';
import { buildReferenceSpikeProject, REFERENCE_PROJECT } from '@joy-media/test-fixtures';
import { seedsForCatalogEntry } from './project-factory.js';
import { exportVisibleObjectsAt } from './export-missing-media.js';
import { videoClipSpecAt } from './media-observation/isolated-composition-capture.js';
import type { VideoClip } from '@joy-media/project-schema';
import { buildRenderFrameIR, isBoundObjectActive } from '@joy-media/visual-object-renderer';
import { INITIAL_EDITOR_PROJECT } from './editor-project.js';
import {
  bindClipToObject,
  readClipMediaKindMap,
  readClipObjectIdsMap,
  readClipObjectMap,
  seedVisibilityBindings,
  resolveObjectIdForSelection,
  writeClipMediaKind,
} from './sticker-bindings.js';

function emptyProject(): JoyProjectV1 {
  return {
    schemaVersion: 1,
    id: 'p',
    title: 't',
    createdAt: '1970-01-01T00:00:00.000Z',
    updatedAt: '1970-01-01T00:00:00.000Z',
    rootCompositionId: 'root',
    settings: { defaultLocale: 'en' },
    compositions: {
      root: {
        id: 'root',
        name: 'Root',
        width: 1920,
        height: 1080,
        pixelAspectRatio: { num: 1, den: 1 },
        frameRate: { num: 30, den: 1 },
        durationUs: 1_000_000,
        background: '#000',
        tracks: [],
      },
    },
    assets: {},
    variables: {},
    markers: [],
    visualObjects: {
      'sticker-1': {
        id: 'sticker-1',
        kind: 'image',
        assetId: 'img-a',
        transform: {
          x: 0,
          y: 0,
          scaleX: 1,
          scaleY: 1,
          rotationDeg: 0,
          opacity: 1,
          crop: { left: 0, top: 0, right: 0, bottom: 0 },
        },
      },
    },
    captionDocuments: {},
    pluginData: {},
  };
}

describe('sticker-bindings', () => {
  it('keeps seed intro mapping when pluginData is empty', () => {
    const map = readClipObjectMap(emptyProject());
    expect(map.intro).toBe('intro-title');
  });

  it('binds a new sticker clip over seed defaults', () => {
    const next = bindClipToObject(emptyProject(), 'clip-sticker-1', 'sticker-1');
    expect(resolveObjectIdForSelection(next, ['clip-sticker-1'])).toBe('sticker-1');
    expect(readClipObjectMap(next)['clip-sticker-1']).toBe('sticker-1');
  });

  it('persists the source kind for image clips that use the video schema', () => {
    const next = writeClipMediaKind(emptyProject(), 'clip-image-1', 'image');
    expect(readClipMediaKindMap(next)['clip-image-1']).toBe('image');
  });
});

describe('one clip, several objects', () => {
  it('seed clips keep every seed object; the first-object map is unchanged', () => {
    const ids = readClipObjectIdsMap(emptyProject());
    expect(ids.intro).toEqual(['intro-title', 'scene-title']);
    expect(ids.product).toEqual(['product-image', 'scene-lower-third']);
    expect(ids.outro).toEqual(['outro-shape']);
    const first = readClipObjectMap(emptyProject());
    expect(first.intro).toBe('intro-title');
    expect(first.product).toBe('product-image');
  });

  it('a user-bound clip draws its one object; rebinding a seed clip replaces its list', () => {
    let project = bindClipToObject(emptyProject(), 'clip-sticker-1', 'sticker-1');
    project = bindClipToObject(project, 'intro', 'sticker-1');
    const ids = readClipObjectIdsMap(project);
    expect(ids['clip-sticker-1']).toEqual(['sticker-1']);
    expect(ids.intro).toEqual(['sticker-1']);
    expect(ids.product).toEqual(['product-image', 'scene-lower-third']);
  });
});

const timeline = buildReferenceSpikeProject();

describe('local seed visual visibility', () => {
  it('renders each seed pair only within the matching clip and leaves a free object alone', () => {
    const project = {
      ...INITIAL_EDITOR_PROJECT,
      visualObjects: {
        ...INITIAL_EDITOR_PROJECT.visualObjects,
        'legacy-free': {
          ...INITIAL_EDITOR_PROJECT.visualObjects['intro-title']!,
          id: 'legacy-free',
        },
      },
    };
    const wanted = [
      [3_800_000, ['intro-title', 'scene-title']],
      [15_000_000, ['product-image', 'scene-lower-third']],
      [25_000_000, ['outro-shape']],
    ] as const;
    for (const [time, expected] of wanted) {
      const active = Object.values(project.visualObjects).filter((object) =>
        isBoundObjectActive(
          project,
          object.id,
          time,
          new Set(),
          timeline,
          undefined,
          seedVisibilityBindings(project),
        ),
      );
      const frame = buildRenderFrameIR(
        'root',
        time,
        1080,
        1920,
        active.map((object) => ({ object, transform: object.transform })),
      );
      const ids = frame.nodes.map((node) => node.id);
      for (const id of Object.keys(INITIAL_EDITOR_PROJECT.visualObjects)) {
        expect(ids.includes(id)).toBe((expected as readonly string[]).includes(id));
      }
      expect(ids).toContain('legacy-free');
    }
  });

  it('honors an explicit clip override without reviving displaced seed objects', () => {
    const project = {
      ...INITIAL_EDITOR_PROJECT,
      pluginData: { 'joy.clipObjects': { product: 'custom-object' } },
    };
    const binding = seedVisibilityBindings(project);
    expect(
      isBoundObjectActive(
        project,
        'custom-object',
        15_000_000,
        new Set(),
        timeline,
        undefined,
        binding,
      ),
    ).toBe(true);
    expect(
      isBoundObjectActive(
        project,
        'custom-object',
        3_800_000,
        new Set(),
        timeline,
        undefined,
        binding,
      ),
    ).toBe(false);
    expect(
      isBoundObjectActive(
        project,
        'product-image',
        15_000_000,
        new Set(),
        timeline,
        undefined,
        binding,
      ),
    ).toBe(false);
    expect(
      isBoundObjectActive(
        project,
        'scene-lower-third',
        15_000_000,
        new Set(),
        timeline,
        undefined,
        binding,
      ),
    ).toBe(false);
    expect(
      isBoundObjectActive(
        project,
        'free-object',
        3_800_000,
        new Set(),
        timeline,
        undefined,
        binding,
      ),
    ).toBe(true);
    expect(seedVisibilityBindings({ ...project, id: 'another-project' })).toBeUndefined();
  });
});

describe('untouched Local editor sample overlay', () => {
  function seed() {
    return seedsForCatalogEntry({
      id: 'local-editor-project',
      title: 'Local editor project',
      createdAt: '1970-01-01T00:00:00.000Z',
      updatedAt: '1970-01-01T00:00:00.000Z',
      timelineProjectId: REFERENCE_PROJECT.id,
      visualProjectId: 'local-editor-project',
    });
  }
  it('hides only the untouched product-still overlay while retaining the lower third and project data', () => {
    const { timeline, visual } = seed();
    const before = JSON.stringify({ timeline, visual });
    const active = exportVisibleObjectsAt(visual, timeline, 15_000_000, new Set()).map(
      (object) => object.id,
    );
    expect(active).not.toContain('product-image');
    expect(active).toContain('scene-lower-third');
    expect(JSON.stringify({ timeline, visual })).toBe(before);
  });
  it('hides the placeholder for the exact sharp sample while preserving changed assets', () => {
    const { timeline, visual } = seed();
    const sharpVisual = {
      ...visual,
      assets: {
        ...visual.assets,
        'asset-intro-sharp': {
          ...visual.assets['asset-intro']!,
          id: 'asset-intro-sharp',
          sha256: '226eb7a8b17a03c04b4ec8286893366dab93989cb6bfd4fdc6cf0d434f1fadf8',
          bytes: 2_413_161,
        },
        'asset-product-sharp': {
          ...visual.assets['asset-product']!,
          id: 'asset-product-sharp',
          sha256: 'f1377aaf1fbadbec5129d521228e428d9d4222f87055960d326ee2703279f57d',
          bytes: 2_587_002,
        },
      },
    };
    const sharpTimeline = {
      ...timeline,
      compositions: Object.fromEntries(
        Object.entries(timeline.compositions).map(([id, composition]) => [
          id,
          {
            ...composition,
            tracks: composition.tracks.map((track) => ({
              ...track,
              clips: track.clips.map((clip) =>
                clip.kind === 'video' && (clip.id === 'intro' || clip.id === 'product')
                  ? { ...clip, assetId: `asset-${clip.id}-sharp` }
                  : clip,
              ),
            })),
          },
        ]),
      ),
    };
    expect(
      exportVisibleObjectsAt(sharpVisual, sharpTimeline, 15_000_000, new Set()).map(
        (object) => object.id,
      ),
    ).not.toContain('product-image');
    const changed = {
      ...sharpVisual,
      assets: {
        ...sharpVisual.assets,
        'asset-product-sharp': { ...sharpVisual.assets['asset-product-sharp'], bytes: 1 },
      },
    };
    expect(
      exportVisibleObjectsAt(changed, sharpTimeline, 15_000_000, new Set()).map(
        (object) => object.id,
      ),
    ).toContain('product-image');
  });
  it('suppresses only the untouched product placeholder after unrelated intro and audio edits', () => {
    const { timeline, visual } = seed();
    const intro = visual.visualObjects['intro-title']!;
    const scene = visual.visualObjects['scene-title']!;
    const edited = {
      ...visual,
      title: 'My edit',
      visualObjects: {
        ...visual.visualObjects,
        'intro-title': { ...intro, transform: { ...intro.transform, y: 13 } },
        'scene-title': { ...scene, transform: { ...scene.transform, x: 7 } },
      },
    };
    const original = JSON.stringify(edited);
    const active = exportVisibleObjectsAt(edited, timeline, 15_000_000, new Set()).map(
      (object) => object.id,
    );
    expect(active).not.toContain('product-image');
    expect(active).toContain('scene-lower-third');
    const clip = Object.values(timeline.compositions)
      .flatMap((c) => c.tracks.flatMap((t) => t.clips))
      .find((c) => c.id === 'product') as VideoClip;
    expect(videoClipSpecAt(edited, timeline, clip, 15_000_000, 1920).transform.translateX).toBe(0);
    expect(JSON.stringify(edited)).toBe(original);
  });
  it('does not apply the placeholder image offset to the sample product video', () => {
    const { timeline, visual } = seed();
    const clip = Object.values(timeline.compositions)
      .flatMap((composition) => composition.tracks.flatMap((track) => track.clips))
      .find((item) => item.id === 'product') as VideoClip;
    expect(videoClipSpecAt(visual, timeline, clip, 15_000_000, 1920).transform.translateX).toBe(0);
    const edited = {
      ...visual,
      visualObjects: {
        ...visual.visualObjects,
        'product-image': {
          ...visual.visualObjects['product-image']!,
          transform: { ...visual.visualObjects['product-image']!.transform, x: 401 },
        },
      },
    };
    expect(videoClipSpecAt(edited, timeline, clip, 15_000_000, 1920).transform.translateX).toBe(
      401,
    );
  });

  it('recognizes the saved untouched sample after default audio initialization without rewriting it', () => {
    const { timeline, visual } = seed();
    const audio = {
      clips: Object.fromEntries(
        ['intro', 'product', 'outro'].map((id) => [
          id,
          { gain: 1, pan: 0, mute: false, solo: false },
        ]),
      ),
      buses: [
        { id: 'master', name: 'Master', gain: 1, pan: 0, mute: false, solo: false, inputs: [] },
      ],
      effects: [],
    };
    const saved = { ...visual, updatedAt: '2026-11-28T13:36:09.974Z', audio };
    const before = JSON.stringify(saved);
    const active = exportVisibleObjectsAt(saved, timeline, 15_000_000, new Set()).map(
      (object) => object.id,
    );
    expect(active).not.toContain('product-image');
    expect(active).toContain('scene-lower-third');
    expect(JSON.stringify(saved)).toBe(before);
    const editedAudio = {
      ...saved,
      audio: {
        ...audio,
        clips: { ...audio.clips, intro: { gain: 0.5, pan: 0, mute: false, solo: false } },
      },
    };
    expect(
      exportVisibleObjectsAt(editedAudio, timeline, 15_000_000, new Set()).map(
        (object) => object.id,
      ),
    ).not.toContain('product-image');
  });

  it('keeps the seed product placeholder hidden after moving or trimming its video', () => {
    const { timeline, visual } = seed();
    const root = timeline.compositions[timeline.rootCompositionId]!;
    const product = root.tracks
      .flatMap((track) => track.clips)
      .find((clip) => clip.id === 'product') as VideoClip;
    for (const clip of [
      { ...product, startUs: 12_000_000, durationUs: 6_000_000, sourceInUs: 7_000_000 },
      { ...product, startUs: 17_000_000, durationUs: 2_000_000, sourceInUs: 8_000_000 },
    ]) {
      const edited = {
        ...timeline,
        compositions: {
          ...timeline.compositions,
          [root.id]: {
            ...root,
            tracks: [
              ...root.tracks.map((track) => ({
                ...track,
                clips: track.clips.filter((item) => item.id !== 'product'),
              })),
              {
                id: 'moved-video',
                kind: 'video' as const,
                order: 10,
                enabled: true,
                clips: [clip],
              },
            ],
          },
        },
      };
      const visible = exportVisibleObjectsAt(visual, edited, 15_000_000, new Set()).map(
        (object) => object.id,
      );
      expect(visible).not.toContain('product-image');
      expect(videoClipSpecAt(visual, edited, clip, 15_000_000, 1920).transform.translateX).toBe(0);
    }
  });
  it('keeps the placeholder hidden after actual Clean Title insertion materializes seed bindings', () => {
    const { timeline, visual } = seed();
    const values = new Map<string, string>();
    const session = new EditorSession(
      {
        getItem: (key) => values.get(key) ?? null,
        setItem: (key, value) => {
          values.set(key, value);
        },
      },
      timeline,
      visual,
    );
    const inserted = insertTextTemplate(session, TEXT_TEMPLATES[0]!, 2_200_000);
    expect(inserted).toBeDefined();
    expect(session.visualProject.pluginData['joy.clipObjects']).toMatchObject({
      intro: 'intro-title',
      product: 'product-image',
      outro: 'outro-shape',
      [inserted!.clipId]: inserted!.objectId,
    });
    const visible = exportVisibleObjectsAt(
      session.visualProject,
      session.timelineProject,
      15_000_000,
      new Set(),
    ).map((object) => object.id);
    expect(visible).not.toContain('product-image');
    const clip = Object.values(session.timelineProject.compositions)
      .flatMap((c) => c.tracks.flatMap((t) => t.clips))
      .find((c) => c.id === 'product') as VideoClip;
    expect(
      videoClipSpecAt(session.visualProject, session.timelineProject, clip, 15_000_000, 1920)
        .transform.translateX,
    ).toBe(0);
  });
  it('keeps a partial default map and shared product image explicit', () => {
    const { timeline, visual } = seed();
    for (const bindings of [
      { intro: 'intro-title', product: 'product-image' },
      {
        intro: 'intro-title',
        product: 'product-image',
        outro: 'outro-shape',
        other: 'product-image',
      },
      { intro: 'intro-title', product: 'custom', outro: 'outro-shape' },
    ]) {
      const project = {
        ...visual,
        pluginData: { ...visual.pluginData, 'joy.clipObjects': bindings },
      };
      expect(seedVisibilityBindings(project, timeline)!.byClip.product).toContain(bindings.product);
    }
  });
  it('keeps explicitly reused seed image and edited seed still visible', () => {
    const { timeline, visual } = seed();
    const variants = [
      {
        ...visual,
        pluginData: { ...visual.pluginData, 'joy.clipObjects': { 'other-clip': 'product-image' } },
      },
      {
        ...visual,
        visualObjects: {
          ...visual.visualObjects,
          'intro-title': { ...visual.visualObjects['intro-title']!, parentId: 'product-image' },
        },
      },
      {
        ...visual,
        assets: {
          ...visual.assets,
          'product-still': { ...visual.assets['product-still']!, bytes: 1 },
        },
      },
    ];
    for (const variant of variants) {
      expect(seedVisibilityBindings(variant, timeline)!.byClip.product).toContain('product-image');
    }
  });
  it('preserves the image after an author changes product data, clip placement, or bindings', () => {
    const { timeline, visual } = seed();
    const root = timeline.compositions[timeline.rootCompositionId]!;
    const changedTimeline = {
      ...timeline,
      compositions: {
        ...timeline.compositions,
        [root.id]: {
          ...root,
          tracks: root.tracks.map((track) => ({
            ...track,
            clips: track.clips.map((clip) =>
              clip.id === 'product' ? { ...clip, startUs: clip.startUs + 1 } : clip,
            ),
          })),
        },
      },
    };
    expect(
      exportVisibleObjectsAt(visual, changedTimeline, 15_000_000, new Set()).map(
        (object) => object.id,
      ),
    ).not.toContain('product-image');
    const changedSource = {
      ...timeline,
      compositions: {
        ...timeline.compositions,
        [root.id]: {
          ...root,
          tracks: root.tracks.map((track) => ({
            ...track,
            clips: track.clips.map((clip) =>
              clip.kind === 'video' && clip.id === 'product'
                ? { ...clip, assetId: 'asset-intro' }
                : clip,
            ),
          })),
        },
      },
    };
    expect(seedVisibilityBindings(visual, changedSource)!.byClip.product).toContain(
      'product-image',
    );
    const variants = [
      {
        visual: {
          ...visual,
          visualObjects: {
            ...visual.visualObjects,
            'product-image': {
              ...visual.visualObjects['product-image']!,
              transform: { ...visual.visualObjects['product-image']!.transform, x: 401 },
            },
          },
        },
        timeline,
      },
      {
        visual: { ...visual, pluginData: { 'joy.clipObjects': { product: 'product-image' } } },
        timeline,
      },
    ];
    for (const item of variants) {
      const ids = exportVisibleObjectsAt(item.visual, item.timeline, 15_000_000, new Set()).map(
        (object) => object.id,
      );
      expect(ids).toContain('product-image');
    }
  });
});
