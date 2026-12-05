import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  buildTimelineElementsShowcase,
  TIMELINE_ELEMENTS_SHOWCASE,
} from './timeline-elements-showcase.js';
import { seedsForCatalogEntry } from './project-factory.js';
import { ProjectMediaResolver } from './project-media-resolver.js';
import { folderMediaPreview } from './folder-media-preview.js';

vi.mock('./folder-media-preview.js', () => ({ folderMediaPreview: vi.fn() }));
const folder = vi.mocked(folderMediaPreview);
const id = TIMELINE_ELEMENTS_SHOWCASE.id;
const legacy = () => buildTimelineElementsShowcase();
const resolver = (
  project = legacy().visual,
  editorProjectId: string = id,
  catalog: unknown[] = [],
) => {
  const projectId = 'project-opaque-binding';
  const get = vi.fn(async () => undefined);
  return {
    get,
    instance: new ProjectMediaResolver({
      project,
      projectId,
      editorProjectId,
      originalCache: { get },
      client: { assets: vi.fn(async () => catalog as never[]) },
    }),
  };
};

beforeEach(() => {
  folder.mockReset();
  folder.mockResolvedValue({ kind: 'unbound' });
});

describe('sharp Showcase samples', () => {
  it('seeds sharp identities for clips and controllers while retaining compatible clip IDs', () => {
    const seed = seedsForCatalogEntry({
      id,
      title: 'Showcase',
      createdAt: '2026-08-14T00:00:00.000Z',
      updatedAt: '2026-08-14T00:00:00.000Z',
      timelineProjectId: id,
      visualProjectId: id,
    });
    const clips = seed.timeline.compositions.root!.tracks.flatMap((track) => track.clips);
    for (const [clip, oldId, sharpId, object] of [
      ['showcase-intro', 'asset-intro', 'asset-intro-sharp', 'showcase-intro-controller'],
      ['showcase-product', 'asset-product', 'asset-product-sharp', 'showcase-product-controller'],
      ['showcase-b-roll-a', 'asset-product', 'asset-product-sharp', 'showcase-b-roll-a-controller'],
      ['showcase-b-roll-b', 'asset-intro', 'asset-intro-sharp', 'showcase-b-roll-b-controller'],
    ] as const) {
      expect(clips.find((c) => c.id === clip)).toMatchObject({ assetId: sharpId });
      expect(seed.visual.visualObjects[object]).toMatchObject({ assetId: sharpId });
      expect(seed.visual.assets[oldId]).toBeUndefined();
      expect(seed.visual.assets[sharpId]).toMatchObject({ id: sharpId });
    }
  });
  it('refreshes saved Showcase with a distinct opaque catalog binding before the legacy cache', async () => {
    const { instance, get } = resolver();
    await expect(instance.resolvePreview('asset-product')).resolves.toMatchObject({
      url: '/media/reference/asset-product-sharp.mp4',
      source: 'reference',
    });
    expect(get).not.toHaveBeenCalled();
    await expect(instance.resolve('asset-product')).resolves.toMatchObject({
      url: '/media/reference/asset-product.mp4',
      source: 'reference',
    });
  });
  it('uses one shared eligible lookup and invalidates pending streams on clear', async () => {
    let finish!: (value: Awaited<ReturnType<typeof folderMediaPreview>>) => void;
    folder.mockImplementation(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    const { instance } = resolver();
    const one = instance.resolvePreview('asset-product');
    const two = instance.resolvePreview('asset-product');
    await vi.waitFor(() => expect(folder).toHaveBeenCalledTimes(1));
    const first = expect(one).rejects.toThrow('invalidated');
    const second = expect(two).rejects.toThrow('invalidated');
    instance.clear();
    const release = vi.fn();
    finish({ kind: 'stream', url: 'blob:late', mimeType: 'video/mp4', release });
    await Promise.all([first, second]);
    expect(release).toHaveBeenCalledTimes(1);
    folder.mockResolvedValue({ kind: 'unbound' });
    await instance.resolvePreview('asset-product');
    await instance.resolvePreview('asset-product');
    expect(folder).toHaveBeenCalledTimes(2);
  });
  it('does not add a catalog lookup for ordinary media', async () => {
    const project = { ...legacy().visual, id: 'owner-project' };
    const assets = vi.fn(async () => []);
    const instance = new ProjectMediaResolver({
      project,
      projectId: 'owner-project',
      client: { assets },
      originalCache: { get: vi.fn(async () => undefined) },
    });
    await instance.resolvePreview('asset-product');
    expect(assets).toHaveBeenCalledTimes(1);
  });
  it('keeps a verified folder original ahead of the preview refresh', async () => {
    folder.mockResolvedValue({
      kind: 'stream',
      url: 'blob:original',
      mimeType: 'video/mp4',
      release: vi.fn(),
    });
    const { instance } = resolver();
    await expect(instance.resolvePreview('asset-product')).resolves.toMatchObject({
      url: 'blob:original',
      source: 'desktop',
    });
  });
  it('never refreshes a different project, changed record, or contradictory catalog', async () => {
    const other = resolver({ ...legacy().visual, id: 'owner-project' }, 'owner-project');
    await expect(other.instance.resolvePreview('asset-product')).resolves.toMatchObject({
      url: '/media/reference/asset-product.mp4',
    });
    await expect(
      resolver(legacy().visual, 'owner-project').instance.resolvePreview('asset-product'),
    ).resolves.toMatchObject({ url: '/media/reference/asset-product.mp4' });
    const original = legacy().visual;
    const relinked = {
      ...original,
      assets: {
        ...original.assets,
        'asset-product': { ...original.assets['asset-product']!, sha256: '0'.repeat(64) },
      },
    };
    await expect(resolver(relinked).instance.resolvePreview('asset-product')).rejects.toThrow();
    const owned = {
      ...original,
      assets: {
        ...original.assets,
        'asset-product': { ...original.assets['asset-product']!, userSource: 'linked' },
      },
    };
    await expect(resolver(owned).instance.resolvePreview('asset-product')).resolves.toMatchObject({
      url: '/media/reference/asset-product.mp4',
    });
    const wrongSize = {
      ...original,
      assets: {
        ...original.assets,
        'asset-product': { ...original.assets['asset-product']!, bytes: 1 },
      },
    };
    await expect(resolver(wrongSize).instance.resolvePreview('asset-product')).rejects.toThrow();
    const claim = {
      id: 'asset-product',
      sha256: '0'.repeat(64),
      bytes: 474001,
      kind: 'video',
      descriptor: { mimeType: 'video/mp4' },
    };
    await expect(
      resolver(original, id, [claim]).instance.resolvePreview('asset-product'),
    ).rejects.toThrow();
  });
});
