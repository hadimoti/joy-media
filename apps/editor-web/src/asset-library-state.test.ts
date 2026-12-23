import { describe, expect, it } from 'vitest';
import {
  ASSET_LIBRARY_FILTER_DISPOSITIONS,
  RETIRED_VPS_COLLECTION_BUCKETS,
  assetCollectionId,
  assetCollectionsForCategory,
  assetLibraryItemKey,
  filterAssetLibrary,
  includeOwnedAsset,
  indexAssetLibraryCatalogs,
  importedAssetRevealState,
  preferredDerivative,
  type AssetLibraryItem,
  type AssetLibrarySource,
} from './asset-library-state.js';
import { ASSET_LIBRARY_ICON_DISPOSITIONS } from './asset-library-icons.js';

describe('includeOwnedAsset', () => {
  const imported = {
    id: 'imported-1',
    projectId: 'project-1',
    kind: 'video' as const,
    displayName: 'fixture.mp4',
    sha256: 'f'.repeat(64),
    bytes: 42,
    descriptor: { mimeType: 'video/mp4' },
    createdAt: 30,
    cloudBacked: true,
  };

  it('includes a successful import in the user catalog immediately', () => {
    const result = includeOwnedAsset([], new Set(), imported);
    expect(result.ownedAssetIds.has(imported.id)).toBe(true);
    expect(result.items).toEqual([{ asset: imported, derivatives: [] }]);
  });

  it('preserves refreshed ownership while replacing the optimistic asset', () => {
    const immediate = includeOwnedAsset([], new Set(), { ...imported, tags: [] });
    const refreshed = includeOwnedAsset(immediate.items, immediate.ownedAssetIds, {
      ...imported,
      tags: ['category-clips'],
    });
    expect(refreshed.ownedAssetIds.has(imported.id)).toBe(true);
    expect(refreshed.items).toHaveLength(1);
    expect(refreshed.items[0]?.asset.tags).toEqual(['category-clips']);
  });

  it('does not replace a catalog entry with an import of unknown root', () => {
    const sources: readonly AssetLibrarySource[] = [
      { root: 'fixture-root-a', witness: 'witness-a' },
      {},
    ];
    for (const source of sources) {
      const catalog = indexAssetLibraryCatalogs([{ source, assets: [imported] }]);
      const result = includeOwnedAsset(catalog, new Set(), {
        ...imported,
        displayName: 'Different root.mp4',
      });

      expect(result.items).toEqual(catalog);
      expect(result.items[0]?.source).toBe(source);
      expect(result.items[0]?.asset.displayName).toBe('fixture.mp4');
    }
  });

  it('puts a new import first when revealing it from an alphabetically sorted library', () => {
    const earlier = Array.from({ length: 121 }, (_, index) => ({
      asset: {
        ...imported,
        id: `earlier-${index}`,
        displayName: `A ${String(index).padStart(3, '0')}.mp4`,
        createdAt: index,
      },
      derivatives: [],
    }));
    const included = includeOwnedAsset(earlier, new Set(earlier.map(({ asset }) => asset.id)), {
      ...imported,
      displayName: 'Z imported.mp4',
      createdAt: 122,
    });
    const reveal = importedAssetRevealState(imported);
    const rendered = filterAssetLibrary(
      included.items.filter(({ asset }) => included.ownedAssetIds.has(asset.id)),
      reveal.category,
      reveal.collection,
      reveal.query,
      reveal.availability,
      reveal.sort,
    );

    expect(reveal).toEqual({
      assetSource: 'user',
      category: 'video',
      collection: 'browse',
      query: '',
      availability: 'all',
      sort: 'recent',
    });
    expect(included.ownedAssetIds.has(imported.id)).toBe(true);
    expect(rendered[0]?.asset.id).toBe(imported.id);
  });
});

const items: readonly AssetLibraryItem[] = [
  {
    asset: {
      id: 'video-1',
      projectId: 'project-1',
      kind: 'video',
      displayName: 'Launch cut',
      sha256: 'a'.repeat(64),
      bytes: 200,
      descriptor: { mimeType: 'video/mp4' },
      tags: ['category-clips'],
      cloudBacked: true,
      createdAt: 20,
    },
    derivatives: [
      {
        id: 'local-1',
        projectId: 'project-1',
        assetId: 'video-1',
        kind: 'proxy',
        profile: 'mp4-720',
        sha256: 'b'.repeat(64),
        bytes: 100,
        descriptor: { mimeType: 'video/mp4' },
        availability: 'available-local',
        verifiedAt: 11,
      },
      {
        id: 'cloud-1',
        projectId: 'project-1',
        assetId: 'video-1',
        kind: 'proxy',
        profile: 'mp4-720',
        sha256: 'c'.repeat(64),
        bytes: 100,
        descriptor: { mimeType: 'video/mp4' },
        availability: 'available-cloud',
        verifiedAt: 10,
      },
    ],
  },
  {
    asset: {
      id: 'image-1',
      projectId: 'project-1',
      kind: 'image',
      displayName: 'Lower third',
      sha256: 'd'.repeat(64),
      bytes: 50,
      descriptor: { mimeType: 'image/png' },
      tags: ['category-logo', 'logo'],
      cloudBacked: false,
      createdAt: 10,
    },
    derivatives: [],
  },
  {
    asset: {
      id: 'image-2',
      projectId: 'project-1',
      kind: 'image',
      displayName: 'Imported alpha element',
      sha256: 'e'.repeat(64),
      bytes: 40,
      descriptor: { mimeType: 'image/png' },
      tags: ['joy-media-library', 'category-unknown', 'transparent'],
      cloudBacked: true,
      createdAt: 9,
    },
    derivatives: [],
  },
];

describe('asset library state', () => {
  it('indexes and filters matching IDs from different roots without merging their witnesses', () => {
    const firstSource = { root: 'fixture-root-a', witness: 'witness-a' };
    const secondSource = { root: 'fixture-root-b', witness: 'witness-b' };
    const video = { ...items[0]!.asset, id: 'shared-id', displayName: 'Blue video' };
    const image = { ...items[1]!.asset, id: 'shared-id', displayName: 'Blue image' };
    const catalogs = Object.freeze([
      Object.freeze({ source: Object.freeze(firstSource), assets: Object.freeze([video]) }),
      Object.freeze({ source: Object.freeze(secondSource), assets: Object.freeze([image]) }),
    ]);

    const indexed = indexAssetLibraryCatalogs(catalogs);
    const results = filterAssetLibrary(indexed, 'all', 'browse', 'blue', 'all', 'name');

    expect(results).toHaveLength(2);
    expect(results.map((item) => item.source)).toEqual([secondSource, firstSource]);
    expect(new Set(results.map(assetLibraryItemKey)).size).toBe(2);
    expect(filterAssetLibrary(indexed, 'video', 'browse', 'blue', 'all', 'name')).toEqual([
      indexed[0],
    ]);
    expect(catalogs[0]?.assets).toEqual([video]);
    expect(catalogs[1]?.assets).toEqual([image]);
  });

  it('keeps root-qualified keys distinct when paths and IDs contain delimiters', () => {
    const asset = items[0]!.asset;
    const indexed = indexAssetLibraryCatalogs([
      { source: { root: 'a:b', witness: 'first' }, assets: [{ ...asset, id: 'c' }] },
      { source: { root: 'a', witness: 'second' }, assets: [{ ...asset, id: 'b:c' }] },
    ]);
    const unbound = indexAssetLibraryCatalogs([{ source: {}, assets: [{ ...asset, id: 'c' }] }]);

    expect(new Set([...indexed, ...unbound].map(assetLibraryItemKey)).size).toBe(3);
    expect(unbound[0]?.source?.witness).toBeUndefined();
  });

  it('rejects multiple snapshots when any root is unknown or repeated', () => {
    const asset = items[0]!.asset;
    expect(() =>
      indexAssetLibraryCatalogs([
        { source: { root: 'fixture-root', witness: 'first' }, assets: [asset] },
        { source: {}, assets: [asset] },
      ]),
    ).toThrow('Multiple asset catalogs require distinct, known roots.');
    expect(() =>
      indexAssetLibraryCatalogs([
        { source: { root: 'fixture-root', witness: 'first' }, assets: [asset] },
        { source: { root: 'fixture-root', witness: 'second' }, assets: [asset] },
      ]),
    ).toThrow('Multiple asset catalogs require distinct, known roots.');
  });

  it('finds the declared media kind even when the MIME type is generic', () => {
    const video = Object.freeze({
      ...items[0]!,
      asset: Object.freeze({
        ...items[0]!.asset,
        id: 'asset-a',
        displayName: 'Launch cut',
        descriptor: Object.freeze({ mimeType: 'application/octet-stream' }),
        tags: Object.freeze(['category-clips']),
      }),
    });
    const image = Object.freeze({
      ...items[1]!,
      asset: Object.freeze({
        ...items[1]!.asset,
        id: 'asset-b',
        displayName: 'Launch still',
        descriptor: Object.freeze({ mimeType: 'application/octet-stream' }),
      }),
    });
    const catalog = Object.freeze([video, image]);

    expect(filterAssetLibrary(catalog, 'all', 'browse', 'launch VIDEO', 'all', 'name')).toEqual([
      video,
    ]);
    expect(filterAssetLibrary(catalog, 'image', 'browse', 'launch video', 'all', 'name')).toEqual(
      [],
    );
    expect(catalog).toEqual([video, image]);
  });

  it('matches all search terms across names, tags and media types in any order', () => {
    expect(filterAssetLibrary(items, 'image', 'browse', 'PNG  logo lower', 'all', 'name')).toEqual([
      items[1],
    ]);
    expect(filterAssetLibrary(items, 'video', 'browse', 'logo png', 'all', 'name')).toEqual([]);
    expect(filterAssetLibrary(items, 'image', 'browse', 'logo missing', 'all', 'name')).toEqual([]);
  });

  it('matches canonically equivalent Unicode in synthetic asset names', () => {
    const accented = [{ ...items[1]!, asset: { ...items[1]!.asset, displayName: 'Café' } }];
    expect(filterAssetLibrary(accented, 'image', 'browse', 'CAFE\u0301', 'all', 'name')).toEqual(
      accented,
    );
  });

  it('combines media type, collection, search, availability, and sort without changing catalog records', () => {
    expect(
      filterAssetLibrary(items, 'video', 'category:clips', 'launch', 'available-cloud', 'recent'),
    ).toEqual([items[0]]);
    expect(filterAssetLibrary(items, 'image', 'category:logo', '', 'none', 'name')).toEqual([
      items[1],
    ]);
  });

  it('provides a browse collection plus semantic collections for current and future media', () => {
    expect(assetCollectionId(items[1]!.asset)).toBe('category:logo');
    expect(assetCollectionId(items[2]!.asset)).toBe('category:review');
    expect(assetCollectionsForCategory(items, 'image')).toEqual([
      { id: 'browse', label: 'Browse', count: 2 },
      { id: 'category:review', label: 'Needs review', count: 1 },
      { id: 'category:logo', label: 'Brand marks', count: 1 },
    ]);
    expect(assetCollectionsForCategory(items, 'video')).toEqual([
      { id: 'browse', label: 'Browse', count: 1 },
      { id: 'category:clips', label: 'Clips', count: 1 },
    ]);
  });

  it('prefers verified cloud playback over a newer local cache record', () => {
    expect(preferredDerivative(items[0]!.derivatives)?.id).toBe('cloud-1');
  });

  it('publishes explicit retained/retired dispositions for 1A-04 while preserving legacy tag search', () => {
    expect(RETIRED_VPS_COLLECTION_BUCKETS).toHaveLength(15);
    expect(ASSET_LIBRARY_FILTER_DISPOSITIONS.retired.vpsBucketNavigation).toEqual(
      RETIRED_VPS_COLLECTION_BUCKETS,
    );
    expect(ASSET_LIBRARY_FILTER_DISPOSITIONS.retired.availabilityFilterUi).toEqual([
      'available-local',
      'pending',
      'evicted',
      'invalid',
      'none',
    ]);
    expect(ASSET_LIBRARY_FILTER_DISPOSITIONS.retained.legacyTagSearch).toBe(true);
    expect(ASSET_LIBRARY_FILTER_DISPOSITIONS.retained.mediaKindCategories).toEqual([
      'all',
      'image',
      'video',
      'audio',
      '3d',
    ]);
    expect(
      ASSET_LIBRARY_ICON_DISPOSITIONS.filter((d) => d.disposition === 'retained').map((d) => d.id),
    ).toEqual(['all', 'image', 'video', 'audio', '3d']);
    expect(ASSET_LIBRARY_ICON_DISPOSITIONS.filter((d) => d.disposition === 'retired')).toHaveLength(
      15,
    );
    // Searching legacy `category-*` tags continues to find assets in default browse mode.
    expect(filterAssetLibrary(items, 'image', 'browse', 'category-logo', 'all', 'name')).toEqual([
      items[1],
    ]);
  });
});
