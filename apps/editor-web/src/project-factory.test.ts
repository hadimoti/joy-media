import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { REFERENCE_PROJECT } from '@joy-media/test-fixtures';
import { DEFAULT_COMPOSITION_SIZE, INITIAL_EDITOR_PROJECT } from './editor-project.js';
import { EditorSession } from './editor-session.js';
import type { ProjectCatalogEntry } from './project-catalog.js';
import { createBlankProjectDocuments, seedsForCatalogEntry } from './project-factory.js';
import { readProjectBundle } from './project-lifecycle.js';
import { SAMPLE_MEDIA } from './sample-media-cache.js';
import { namesShippedSample } from './shipped-samples.js';
import { TIMELINE_ELEMENTS_SHOWCASE } from './timeline-elements-showcase.js';

const NOW = '2026-11-13T09:00:00.000Z';

function rootOf(doc: { readonly compositions: Record<string, unknown> }, id: string) {
  return doc.compositions[id] as { width: number; height: number };
}

describe('createBlankProjectDocuments: the canvas the person chose', () => {
  it('gives a new project the 16:9 1920×1080 default when no format is passed', () => {
    const { timeline, visual } = createBlankProjectDocuments('p1', 'Default', NOW);

    expect(rootOf(visual, 'root')).toMatchObject({ width: 1920, height: 1080 });
    expect(rootOf(timeline, 'root')).toMatchObject({ width: 1920, height: 1080 });
    expect(visual.exportPreset).toBe('youtube-1080');
  });

  it.each([
    ['youtube-16-9', { width: 1920, height: 1080 }, 'youtube-1080'],
    ['reels-9-16', { width: 1080, height: 1920 }, 'reels-1080'],
    ['square-1-1', { width: 1080, height: 1080 }, 'square-1080'],
    ['feed-4-5', { width: 1080, height: 1350 }, 'instagram-feed-4x5'],
  ] as const)(
    'gives %s the canvas and preset it was chosen with, on both documents',
    (_id, canvas, presetId) => {
      const { timeline, visual } = createBlankProjectDocuments(
        'p2',
        'Chosen',
        NOW,
        canvas,
        presetId,
      );

      expect(rootOf(visual, 'root')).toMatchObject(canvas);
      expect(rootOf(timeline, 'root')).toMatchObject(canvas);
      expect(visual.exportPreset).toBe(presetId);
    },
  );

  it('uses a custom canvas as given, with the custom preset', () => {
    const { timeline, visual } = createBlankProjectDocuments(
      'p3',
      'Custom',
      NOW,
      { width: 1600, height: 900 },
      'custom',
    );

    expect(rootOf(visual, 'root')).toMatchObject({ width: 1600, height: 900 });
    expect(rootOf(timeline, 'root')).toMatchObject({ width: 1600, height: 900 });
    expect(visual.exportPreset).toBe('custom');
  });

  it('derives the preset from the canvas when none is passed', () => {
    const { visual } = createBlankProjectDocuments('p4', 'Derived', NOW, {
      width: 1080,
      height: 1350,
    });

    expect(visual.exportPreset).toBe('instagram-feed-4x5');
  });

  it('keeps the default size constant at 1920×1080', () => {
    expect(DEFAULT_COMPOSITION_SIZE).toEqual({ width: 1920, height: 1080 });
  });
});

describe('seedsForCatalogEntry: the sample projects keep their own sizes', () => {
  const entry = (overrides: Partial<ProjectCatalogEntry>): ProjectCatalogEntry => ({
    id: 'entry',
    title: 'Entry',
    createdAt: NOW,
    updatedAt: NOW,
    timelineProjectId: 'entry',
    visualProjectId: 'entry',
    ...overrides,
  });

  it('seeds the Local editor project sample at 1080×1920', () => {
    const seeds = seedsForCatalogEntry(
      entry({ id: INITIAL_EDITOR_PROJECT.id, visualProjectId: INITIAL_EDITOR_PROJECT.id }),
    );

    expect(rootOf(seeds.visual, 'root')).toMatchObject({ width: 1080, height: 1920 });
  });

  it('seeds the timeline elements sample at 1080×1920', () => {
    const seeds = seedsForCatalogEntry(
      entry({
        id: TIMELINE_ELEMENTS_SHOWCASE.id,
        timelineProjectId: TIMELINE_ELEMENTS_SHOWCASE.id,
      }),
    );

    expect(rootOf(seeds.timeline, 'root')).toMatchObject({ width: 1080, height: 1920 });
  });

  it('seeds a blank project on the open path at the old 1080×1920, with no export preset', () => {
    const seeds = seedsForCatalogEntry(
      entry({ id: 'blank-old', timelineProjectId: 'blank-old', visualProjectId: 'blank-old' }),
    );

    expect(rootOf(seeds.timeline, 'root')).toMatchObject({ width: 1080, height: 1920 });
    expect(rootOf(seeds.visual, 'root')).toMatchObject({ width: 1080, height: 1920 });
    expect(seeds.visual.exportPreset).toBeUndefined();
  });

  it('keeps the reference project on its own timeline id', () => {
    const seeds = seedsForCatalogEntry(
      entry({
        timelineProjectId: REFERENCE_PROJECT.id,
        visualProjectId: INITIAL_EDITOR_PROJECT.id,
      }),
    );

    expect(seeds.timeline.id).toBe(REFERENCE_PROJECT.id);
  });

  it('reopens saved documents under their catalog bindings when all three IDs differ', () => {
    const values = new Map<string, string>();
    const storage = {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => values.set(key, value),
    };
    const catalogEntry = entry({
      id: 'catalog-project',
      timelineProjectId: 'saved-timeline',
      visualProjectId: 'saved-visual',
    });
    const seeds = createBlankProjectDocuments('saved-timeline', 'Saved edit', NOW);
    new EditorSession(storage, seeds.timeline, { ...seeds.visual, id: 'saved-visual' });

    const bundle = readProjectBundle(storage, catalogEntry);

    expect(bundle.timeline).toEqual(seeds.timeline);
    expect(bundle.visual).toEqual({ ...seeds.visual, id: 'saved-visual' });
    expect(bundle.lookInstances.id).toBe('saved-timeline');
  });

  it('uses the separate visual ID when the timeline is the showcase', () => {
    const seeds = seedsForCatalogEntry(
      entry({
        timelineProjectId: TIMELINE_ELEMENTS_SHOWCASE.id,
        visualProjectId: 'showcase-visual',
      }),
    );

    expect(seeds.timeline.id).toBe(TIMELINE_ELEMENTS_SHOWCASE.id);
    expect(seeds.visual.id).toBe('showcase-visual');
  });

  it('seeds sharper intro and product clips while keeping legacy sample identities', () => {
    const seeds = seedsForCatalogEntry(
      entry({ id: INITIAL_EDITOR_PROJECT.id, visualProjectId: INITIAL_EDITOR_PROJECT.id }),
    );
    const clips = Object.values(seeds.timeline.compositions)
      .flatMap((composition) => composition.tracks.flatMap((track) => track.clips))
      .filter((clip) => clip.kind === 'video');
    expect(clips.map((clip) => [clip.id, clip.assetId])).toEqual([
      ['intro', 'asset-intro-sharp'],
      ['product', 'asset-product-sharp'],
      ['outro', 'asset-outro'],
    ]);
    for (const id of ['asset-intro-sharp', 'asset-product-sharp']) {
      const asset = seeds.visual.assets[id]!;
      const sample = namesShippedSample(asset)!;
      const file = readFileSync(new URL(`../public${sample.url}`, import.meta.url));
      expect(file.byteLength).toBe(asset.bytes);
      expect(createHash('sha256').update(file).digest('hex')).toBe(asset.sha256);
      expect(SAMPLE_MEDIA.find((item) => item.assetId === id)?.fileName).toBe(
        sample.url.split('/').at(-1),
      );
    }
    expect(namesShippedSample(INITIAL_EDITOR_PROJECT.assets['asset-intro'])?.url).toBe(
      '/media/reference/asset-intro.mp4',
    );
    expect(namesShippedSample(INITIAL_EDITOR_PROJECT.assets['asset-product'])?.url).toBe(
      '/media/reference/asset-product.mp4',
    );
  });

  it('seeds the Local editor sample without the clips whose media ships nowhere', () => {
    const seeds = seedsForCatalogEntry(
      entry({ id: INITIAL_EDITOR_PROJECT.id, visualProjectId: INITIAL_EDITOR_PROJECT.id }),
    );
    const shipped = new Set(SAMPLE_MEDIA.map((media) => media.assetId));
    const videoClips = Object.values(seeds.timeline.compositions)
      .flatMap((composition) => composition.tracks.flatMap((track) => track.clips))
      .filter((clip) => clip.kind === 'video');

    expect(videoClips.map((clip) => clip.id)).toEqual(['intro', 'product', 'outro']);
    for (const clip of videoClips) expect(shipped.has(clip.assetId)).toBe(true);
    expect(Object.keys(seeds.visual.visualObjects)).toEqual(
      expect.arrayContaining(['intro-title', 'product-image', 'outro-shape', 'scene-title']),
    );
    expect(seeds.visual.id).toBe(INITIAL_EDITOR_PROJECT.id);
    expect(seeds.visual.title).toBe('Entry');
  });
});
