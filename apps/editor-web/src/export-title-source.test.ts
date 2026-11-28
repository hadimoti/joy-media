import { describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { StickerImageCache, prepareExportStickerImageCache } from './sticker-image-cache.js';
import { buildReferenceSpikeProject } from '@joy-media/test-fixtures';
import type { SpikeProject } from '@joy-media/project-schema';
import { INITIAL_EDITOR_PROJECT } from './editor-project.js';
import { hiddenClipIds } from './timeline-hidden-clips.js';
import {
  exportHasDrawnTextOrShape,
  exportLacksVisualSource,
  exportHasVisibleOverlays,
  exportVisibleObjectsAt,
} from './export-missing-media.js';

// A title-only project has no video clip. Its title draws over the background, so the export must not refuse it
// with "No playable visual clips are available" (defect 211). A title is drawn only when a frame of the export is
// painted inside its clip: a clip outside the export length (review P1), or one that no frame falls in (review P2),
// does not count.
const SECOND_US = 1_000_000;
const FIVE_SECONDS = 5 * SECOND_US;
// A 5 s export at 30 fps has 150 frames. Frame i is painted at floor(i * 1e6 / 30) µs, so the last one is at 4 966 666 µs.
const FRAME_RATE = 30;
const FIVE_SECOND_FRAMES = 150;
const grid = { durationUs: FIVE_SECONDS, frameRate: FRAME_RATE, frameCount: FIVE_SECOND_FRAMES };

function timelineWith(
  clips: readonly { readonly id: string; readonly startUs: number; readonly durationUs: number }[],
) {
  return { tracks: [{ clips }] };
}

const title = { id: 'title', kind: 'text' };
const shape = { id: 'shape', kind: 'shape' };
const picture = { id: 'picture', kind: 'image' };
const scene = { id: 'scene', kind: 'html-scene' };

describe('exportHasDrawnTextOrShape (defect 211)', () => {
  const base = {
    visualObjects: { title },
    compositionSets: [
      { root: timelineWith([{ id: 'clip-title', startUs: 0, durationUs: FIVE_SECONDS }]) },
    ],
    hiddenClipIds: new Set<string>(),
    ...grid,
  };

  it('counts a title bound to a visible clip inside the export length', () => {
    expect(exportHasDrawnTextOrShape({ ...base, clipObjects: { 'clip-title': 'title' } })).toBe(
      true,
    );
  });

  it('counts a shape bound to a visible clip', () => {
    expect(
      exportHasDrawnTextOrShape({
        ...grid,
        visualObjects: { shape },
        compositionSets: [
          { root: timelineWith([{ id: 'clip-shape', startUs: 0, durationUs: FIVE_SECONDS }]) },
        ],
        hiddenClipIds: new Set<string>(),
        clipObjects: { 'clip-shape': 'shape' },
      }),
    ).toBe(true);
  });

  it('does not count a title whose only clip is hidden', () => {
    expect(
      exportHasDrawnTextOrShape({
        ...base,
        clipObjects: { 'clip-title': 'title' },
        hiddenClipIds: new Set(['clip-title']),
      }),
    ).toBe(false);
  });

  it('does not count a title whose bound clip no longer exists', () => {
    expect(exportHasDrawnTextOrShape({ ...base, clipObjects: { 'gone-clip': 'title' } })).toBe(
      false,
    );
  });

  it('counts an unbound title, because old projects draw unbound overlays', () => {
    expect(exportHasDrawnTextOrShape({ ...base, clipObjects: undefined })).toBe(true);
  });

  it('does not count pictures or html scenes (they have their own checks)', () => {
    expect(
      exportHasDrawnTextOrShape({
        ...grid,
        visualObjects: { picture, scene },
        clipObjects: undefined,
        compositionSets: [],
        hiddenClipIds: new Set<string>(),
      }),
    ).toBe(false);
  });

  it('does not count a title bound to a clip that starts after the export length (review P1)', () => {
    expect(
      exportHasDrawnTextOrShape({
        ...base,
        compositionSets: [
          {
            visual: timelineWith([
              { id: 'clip-title', startUs: 10 * SECOND_US, durationUs: 5 * SECOND_US },
            ]),
          },
        ],
        clipObjects: { 'clip-title': 'title' },
      }),
    ).toBe(false);
  });

  it('counts a title whose clip overlaps the end of the export length', () => {
    expect(
      exportHasDrawnTextOrShape({
        ...base,
        compositionSets: [
          {
            visual: timelineWith([
              { id: 'clip-title', startUs: 3 * SECOND_US, durationUs: 5 * SECOND_US },
            ]),
          },
        ],
        clipObjects: { 'clip-title': 'title' },
      }),
    ).toBe(true);
  });

  it('counts a title when one of its clip ranges is painted (review P2, round 2)', () => {
    // The title's clip is at 0-2 s in the visual project and at 10-12 s on the timeline. The 0-2 s range is painted.
    expect(
      exportHasDrawnTextOrShape({
        ...base,
        compositionSets: [
          {
            visual: timelineWith([{ id: 'clip-title', startUs: 0, durationUs: 2 * SECOND_US }]),
          },
          {
            root: timelineWith([
              { id: 'clip-title', startUs: 10 * SECOND_US, durationUs: 2 * SECOND_US },
            ]),
          },
        ],
        clipObjects: { 'clip-title': 'title' },
      }),
    ).toBe(true);
  });

  it('does not count a title active only between two frames of the export (review P2)', () => {
    // Active 4.99-5.00 s: the last frame is painted at 4.9667 s, so the export would show no title.
    expect(
      exportHasDrawnTextOrShape({
        ...base,
        compositionSets: [
          {
            visual: timelineWith([{ id: 'clip-title', startUs: 4_990_000, durationUs: 10_000 }]),
          },
        ],
        clipObjects: { 'clip-title': 'title' },
      }),
    ).toBe(false);
  });

  it('counts a title that a frame is painted inside (review P2)', () => {
    // Active 4.96-4.97 s: the frame painted at 4.9667 s falls inside it.
    expect(
      exportHasDrawnTextOrShape({
        ...base,
        compositionSets: [
          {
            visual: timelineWith([{ id: 'clip-title', startUs: 4_960_000, durationUs: 10_000 }]),
          },
        ],
        clipObjects: { 'clip-title': 'title' },
      }),
    ).toBe(true);
  });

  it('counts a title that starts exactly at a frame time (review P2 boundary)', () => {
    expect(
      exportHasDrawnTextOrShape({
        ...base,
        compositionSets: [
          { visual: timelineWith([{ id: 'clip-title', startUs: 4_966_666, durationUs: 1 }]) },
        ],
        clipObjects: { 'clip-title': 'title' },
      }),
    ).toBe(true);
  });

  it('does not count a title that ends exactly at a frame time (review P2 boundary)', () => {
    // The frame at 4.9667 s is the first one at or after the end, so it is not inside the title.
    expect(
      exportHasDrawnTextOrShape({
        ...base,
        compositionSets: [
          {
            visual: timelineWith([{ id: 'clip-title', startUs: 4_933_334, durationUs: 33_332 }]),
          },
        ],
        clipObjects: { 'clip-title': 'title' },
      }),
    ).toBe(false);
  });

  it('does not count a clip that ends exactly at time 0', () => {
    expect(
      exportHasDrawnTextOrShape({
        ...base,
        compositionSets: [
          {
            visual: timelineWith([
              { id: 'clip-title', startUs: -2 * SECOND_US, durationUs: 2 * SECOND_US },
            ]),
          },
        ],
        clipObjects: { 'clip-title': 'title' },
      }),
    ).toBe(false);
  });

  it('does not count a clip that starts exactly at the export length', () => {
    expect(
      exportHasDrawnTextOrShape({
        ...base,
        compositionSets: [
          {
            visual: timelineWith([
              { id: 'clip-title', startUs: FIVE_SECONDS, durationUs: 5 * SECOND_US },
            ]),
          },
        ],
        clipObjects: { 'clip-title': 'title' },
      }),
    ).toBe(false);
  });

  it('lets a title-only project past the no-visual-source guard', () => {
    const drawn = exportHasDrawnTextOrShape({ ...base, clipObjects: { 'clip-title': 'title' } });
    expect(exportLacksVisualSource(0, drawn, 0)).toBe(false);
  });

  it('still refuses a project with no visual source at all', () => {
    const drawn = exportHasDrawnTextOrShape({
      ...grid,
      visualObjects: {},
      clipObjects: undefined,
      compositionSets: [],
      hiddenClipIds: new Set<string>(),
    });
    expect(exportLacksVisualSource(0, drawn, 0)).toBe(true);
  });
});

it('refuses a hidden seed timeline with captions off despite inactive seed overlays', () => {
  const timeline = buildReferenceSpikeProject();
  const seedRoot = INITIAL_EDITOR_PROJECT.compositions[INITIAL_EDITOR_PROJECT.rootCompositionId]!;
  const project = {
    ...INITIAL_EDITOR_PROJECT,
    compositions: {
      ...INITIAL_EDITOR_PROJECT.compositions,
      [seedRoot.id]: {
        ...seedRoot,
        tracks: seedRoot.tracks.map((track) => ({ ...track, enabled: false })),
      },
    },
  };
  const root = timeline.compositions[timeline.rootCompositionId]!;
  const hiddenTimeline = {
    ...timeline,
    compositions: {
      ...timeline.compositions,
      [root.id]: { ...root, tracks: root.tracks.map((track) => ({ ...track, enabled: false })) },
    },
  };
  const hidden = new Set(['intro', 'product', 'outro']);
  const input = {
    project,
    timeline: hiddenTimeline,
    hiddenClipIds: hidden,
    durationUs: 30_000_000,
    frameRate: 30,
    frameCount: 900,
  };
  expect(exportHasVisibleOverlays(input)).toBe(false);
  expect(exportLacksVisualSource(0, exportHasVisibleOverlays(input), 0)).toBe(true);
  expect(
    exportVisibleObjectsAt(project, hiddenTimeline, 3_800_000, hidden).filter(
      (x) => x.kind === 'html-scene',
    ),
  ).toEqual([]);
  expect(
    exportVisibleObjectsAt(project, timeline, 3_800_000, new Set())
      .filter((x) => x.kind === 'html-scene')
      .map((x) => x.id),
  ).toEqual(['scene-title']);
});

it('uses frame-grid samples and respects explicit seed override and free scenes', () => {
  const original = buildReferenceSpikeProject();
  const root = original.compositions[original.rootCompositionId]!;
  const timeline = {
    ...original,
    compositions: {
      ...original.compositions,
      [root.id]: {
        ...root,
        tracks: [
          {
            ...root.tracks[0]!,
            clips: [{ ...root.tracks[0]!.clips[0]!, startUs: 1_000, durationUs: 1_000 }],
          },
        ],
      },
    },
  };
  const project = {
    ...INITIAL_EDITOR_PROJECT,
    visualObjects: { 'intro-title': INITIAL_EDITOR_PROJECT.visualObjects['intro-title']! },
  };
  expect(
    exportHasVisibleOverlays({
      project,
      timeline,
      hiddenClipIds: new Set(),
      durationUs: 1_000_000,
      frameRate: 30,
      frameCount: 30,
    }),
  ).toBe(false);
  const overridden = { ...project, pluginData: { 'joy.clipObjects': { intro: 'custom-title' } } };
  expect(exportVisibleObjectsAt(overridden, original, 3_800_000, new Set())).toEqual([]);
  const free = {
    ...overridden,
    visualObjects: {
      ...overridden.visualObjects,
      free: { ...INITIAL_EDITOR_PROJECT.visualObjects['scene-title']!, id: 'free' },
    },
  };
  expect(
    exportVisibleObjectsAt(free, original, 3_800_000, new Set()).map((object) => object.id),
  ).toEqual(['free']);
});

it('resolves nested seed clip visibility in root time', () => {
  const project = {
    ...INITIAL_EDITOR_PROJECT,
    visualObjects: { 'scene-title': INITIAL_EDITOR_PROJECT.visualObjects['scene-title']! },
  };
  const timeline = {
    rootCompositionId: 'root',
    compositions: {
      root: {
        tracks: [
          {
            id: 'v1',
            kind: 'video',
            enabled: true,
            order: 0,
            clips: [
              {
                id: 'parent',
                kind: 'composition',
                compositionId: 'child',
                startUs: 1_000_000,
                durationUs: 4_000_000,
                childOffsetUs: 0,
              },
            ],
          },
        ],
      },
      child: {
        tracks: [
          {
            id: 'v2',
            kind: 'video',
            enabled: true,
            order: 0,
            clips: [
              {
                id: 'intro',
                kind: 'video',
                assetId: 'asset-intro',
                sourceInUs: 0,
                startUs: 1_000_000,
                durationUs: 1_000_000,
              },
            ],
          },
        ],
      },
    },
  } as unknown as SpikeProject;
  expect(exportVisibleObjectsAt(project, timeline, 500_000, new Set())).toEqual([]);
  expect(exportVisibleObjectsAt(project, timeline, 2_500_000, new Set()).map((x) => x.id)).toEqual([
    'scene-title',
  ]);
  expect(exportVisibleObjectsAt(project, timeline, 3_000_000, new Set())).toEqual([]);
});

it('counts a visible decoded still, rejects a missing still and an empty timeline', () => {
  const timeline = buildReferenceSpikeProject();
  const root = timeline.compositions[timeline.rootCompositionId]!;
  const hiddenTimeline = {
    ...timeline,
    compositions: {
      ...timeline.compositions,
      [root.id]: {
        ...root,
        tracks: root.tracks.map((track) => ({ ...track, enabled: false })),
      },
    },
  };
  const image = { ...INITIAL_EDITOR_PROJECT.visualObjects['product-image']!, id: 'free-still' };
  const project = {
    ...INITIAL_EDITOR_PROJECT,
    id: 'unbound-still-project',
    visualObjects: { 'free-still': image },
  };
  const input = {
    project,
    timeline: hiddenTimeline,
    hiddenClipIds: new Set(['intro', 'product', 'outro']),
    durationUs: 1_000_000,
    frameRate: 30,
    frameCount: 30,
  };
  const drawn = exportHasVisibleOverlays({
    ...input,
    drawableImageIds: new Set(['free-still']),
    imageBitmaps: new Map([['free-still', { width: 1, height: 1 }]]),
  });
  expect(drawn).toBe(true);
  expect(exportLacksVisualSource(0, drawn, 0)).toBe(false);
  expect(exportHasVisibleOverlays({ ...input, drawableImageIds: new Set() })).toBe(false);
  expect(exportLacksVisualSource(0, false, 0)).toBe(true);
  expect(exportLacksVisualSource(0, false, 1)).toBe(false);
});

it('does not count a decoded animated image evicted before export inventory, but counts a retained still', async () => {
  const cache = new StickerImageCache(0);
  const gif = new Blob(
    [
      readFileSync(
        join(
          dirname(fileURLToPath(import.meta.url)),
          '../../../packages/test-fixtures/media/animated.gif',
        ),
      ),
    ],
    { type: 'image/gif' },
  );
  const animated = await cache.syncObject({
    objectId: 'animated',
    assetId: 'animated-asset',
    crop: { left: 0, top: 0, right: 0, bottom: 0 },
    animation: { frameCount: 4, cycleDurationUs: 1_000_000, loopCount: 0, hasAlpha: true },
    mimeType: 'image/gif',
    loadBlob: async () => gif,
  });
  expect(animated).toBeDefined();
  expect(cache.bitmaps().has('animated')).toBe(false);
  const image = { ...INITIAL_EDITOR_PROJECT.visualObjects['product-image']!, id: 'animated' };
  const project = {
    ...INITIAL_EDITOR_PROJECT,
    id: 'image-only',
    visualObjects: { animated: image },
  };
  const input = {
    project,
    timeline: buildReferenceSpikeProject(),
    hiddenClipIds: new Set<string>(),
    durationUs: 1_000_000,
    frameRate: 30,
    frameCount: 30,
    drawableImageIds: new Set(['animated']),
    imageBitmaps: cache.bitmaps(),
  };
  expect(exportHasVisibleOverlays(input)).toBe(false);

  vi.stubGlobal('createImageBitmap', async () => ({ width: 1, height: 1, close: () => undefined }));
  vi.stubGlobal('document', {
    createElement: () => ({
      width: 0,
      height: 0,
      getContext: () => ({
        clearRect: () => undefined,
        drawImage: () => undefined,
        getImageData: () => ({ width: 1, height: 1, data: new Uint8ClampedArray([0, 0, 0, 255]) }),
      }),
    }),
  });
  try {
    const still = await cache.syncObject({
      objectId: 'still',
      assetId: 'still-asset',
      crop: { left: 0, top: 0, right: 0, bottom: 0 },
      mimeType: 'image/png',
      loadBlob: async () => new Blob(['synthetic']),
    });
    expect(still).toBeDefined();
    expect(cache.bitmaps().has('still')).toBe(true);
    const stillProject = { ...project, visualObjects: { still: { ...image, id: 'still' } } };
    expect(
      exportHasVisibleOverlays({
        ...input,
        project: stillProject,
        drawableImageIds: new Set(['still']),
        imageBitmaps: cache.bitmaps(),
      }),
    ).toBe(true);
  } finally {
    vi.unstubAllGlobals();
    cache.clear();
  }
});

it('keeps an export-owned animated image after the live cache is cleared and releases it on completion', async () => {
  const gif = new Blob(
    [
      readFileSync(
        join(
          dirname(fileURLToPath(import.meta.url)),
          '../../../packages/test-fixtures/media/animated.gif',
        ),
      ),
    ],
    { type: 'image/gif' },
  );
  const live = new StickerImageCache();
  const options = {
    objectId: 'picture',
    assetId: 'asset',
    crop: { left: 0, top: 0, right: 0, bottom: 0 },
    animation: { frameCount: 4, cycleDurationUs: 1_000_000, loopCount: 0, hasAlpha: true } as const,
    mimeType: 'image/gif',
    loadBlob: async () => gif,
  };
  await live.syncObject(options);
  const prepared = await prepareExportStickerImageCache(async (cache) => {
    const bitmap = await cache.syncObject(options);
    return new Set(bitmap === undefined ? [] : ['picture']);
  });
  const before = prepared.cache.bitmaps(0).get('picture')!;
  const later = prepared.cache.bitmaps(300_000).get('picture')!;
  expect(before.data).not.toEqual(later.data);
  live.clear();
  expect(live.bitmaps().size).toBe(0);
  expect(prepared.cache.bitmaps(0).get('picture')!.data).toEqual(before.data);
  expect(prepared.cache.bitmaps(300_000).get('picture')!.data).toEqual(later.data);
  prepared.cache.clear();
  expect(prepared.cache.bitmaps().size).toBe(0);
});

it('releases the private image cache if preparation fails or is canceled', async () => {
  let captured: StickerImageCache | undefined;
  await expect(
    prepareExportStickerImageCache(async (cache) => {
      captured = cache;
      cache.rememberBlob('temporary', new Blob(['fixture']));
      throw new Error('canceled');
    }),
  ).rejects.toThrow('canceled');
  expect(captured?.hasBlob('temporary')).toBe(false);
});

it('keeps frozen export track visibility when the live timeline is changed', () => {
  const frozen = structuredClone(buildReferenceSpikeProject());
  const root = frozen.compositions[frozen.rootCompositionId]!;
  const live = {
    ...frozen,
    compositions: {
      ...frozen.compositions,
      [root.id]: {
        ...root,
        tracks: root.tracks.map((track) => ({ ...track, enabled: false })),
      },
    },
  };
  const frozenHidden = hiddenClipIds(frozen, INITIAL_EDITOR_PROJECT);
  const liveHidden = hiddenClipIds(live, INITIAL_EDITOR_PROJECT);
  expect(frozenHidden.has('intro')).toBe(false);
  expect(liveHidden.has('intro')).toBe(true);
  expect(
    exportVisibleObjectsAt(INITIAL_EDITOR_PROJECT, frozen, 3_800_000, frozenHidden).map(
      (object) => object.id,
    ),
  ).toContain('scene-title');
  expect(
    exportVisibleObjectsAt(INITIAL_EDITOR_PROJECT, live, 3_800_000, liveHidden).map(
      (object) => object.id,
    ),
  ).not.toContain('scene-title');
});
