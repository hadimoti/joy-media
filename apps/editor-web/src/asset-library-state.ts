import type { BrowserAsset, BrowserDerivative } from './control-plane-client.js';

/** Primary library sections. There is deliberately no global "all assets" view. */
export type AssetCategory = BrowserAsset['kind'] | 'all' | '3d';
export type AssetCollectionId = 'browse' | `category:${string}`;
export type AssetAvailability = 'all' | BrowserDerivative['availability'] | 'none';
export type AssetSort = 'recent' | 'name' | 'size' | 'tags';
export type AssetViewMode = 'large' | 'medium' | 'list';

export interface AssetLibrarySource {
  readonly root?: string;
  readonly witness?: string;
}

const ASSET_COLLATOR = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });
const SEARCH_TEXT_CACHE = new WeakMap<BrowserAsset, string>();
const ITEM_KEY_CACHE = new WeakMap<AssetLibraryItem, string>();

export interface AssetLibraryItem {
  readonly asset: BrowserAsset;
  readonly derivatives: readonly BrowserDerivative[];
  /** Absent for an optimistic import whose catalog has not been read yet. */
  readonly source?: AssetLibrarySource;
}

function computeAssetSearchText(asset: BrowserAsset): string {
  const tags = (asset.tags ?? []).join(' ');
  return `${asset.displayName ?? ''} ${asset.sortName ?? ''} ${asset.id} ${asset.kind} ${asset.descriptor.mimeType} ${tags}`
    .normalize('NFC')
    .toLocaleLowerCase();
}

function getAssetSearchText(asset: BrowserAsset): string {
  const cached = SEARCH_TEXT_CACHE.get(asset);
  if (cached !== undefined) return cached;
  const computed = computeAssetSearchText(asset);
  SEARCH_TEXT_CACHE.set(asset, computed);
  return computed;
}

function computeAssetItemKey(source: AssetLibrarySource | undefined, assetId: string): string {
  return JSON.stringify([source?.root ?? null, assetId]);
}

export function indexAssetLibraryCatalogs(
  catalogs: readonly {
    readonly source: AssetLibrarySource;
    readonly assets: readonly BrowserAsset[];
  }[],
): readonly AssetLibraryItem[] {
  if (catalogs.length > 1) {
    const roots = new Set<string>();
    for (const { source } of catalogs) {
      const root = source.root;
      if (root === undefined || root.trim().length === 0 || roots.has(root)) {
        throw new Error('Multiple asset catalogs require distinct, known roots.');
      }
      roots.add(root);
    }
  }
  return catalogs.flatMap(({ source, assets }) =>
    assets.map((asset) => {
      const item: AssetLibraryItem = { asset, derivatives: [], source };
      SEARCH_TEXT_CACHE.set(asset, computeAssetSearchText(asset));
      ITEM_KEY_CACHE.set(item, computeAssetItemKey(source, asset.id));
      return item;
    }),
  );
}

export function assetLibraryItemKey(item: AssetLibraryItem): string {
  const cached = ITEM_KEY_CACHE.get(item);
  if (cached !== undefined) return cached;
  const key = computeAssetItemKey(item.source, item.asset.id);
  ITEM_KEY_CACHE.set(item, key);
  return key;
}

export function importedAssetRevealState(asset: BrowserAsset): {
  readonly assetSource: 'user';
  readonly category: AssetCategory;
  readonly collection: 'browse';
  readonly query: '';
  readonly availability: 'all';
  readonly sort: 'recent';
} {
  return {
    assetSource: 'user',
    category: asset.kind,
    collection: 'browse',
    query: '',
    availability: 'all',
    sort: 'recent',
  };
}

export function includeOwnedAsset(
  items: readonly AssetLibraryItem[],
  ownedAssetIds: ReadonlySet<string>,
  asset: BrowserAsset,
): {
  readonly items: readonly AssetLibraryItem[];
  readonly ownedAssetIds: ReadonlySet<string>;
} {
  // An import has no catalog receipt, so it cannot replace a root-bound entry.
  const catalogContainsId = items.some(
    (item) => item.source !== undefined && item.asset.id === asset.id,
  );
  const existing = items.findIndex(
    (item) => item.source === undefined && item.asset.id === asset.id,
  );
  const nextItems = catalogContainsId
    ? items
    : existing === -1
      ? [...items, { asset, derivatives: [] }]
      : items.map((item, index) => (index === existing ? { ...item, asset } : item));
  return {
    items: nextItems,
    ownedAssetIds: new Set([...ownedAssetIds, asset.id]),
  };
}

export interface AssetLibraryCollection {
  readonly id: AssetCollectionId;
  readonly label: string;
  readonly count: number;
}

const CATEGORY_PREFIX = 'category-';

const COLLECTION_LABELS: Readonly<Record<string, string>> = {
  elements: 'Creative elements',
  'creative-elements': 'Creative elements',
  review: 'Needs review',
  logo: 'Brand marks',
  arrow: 'Arrows',
  background: 'Backgrounds',
  cursor: 'Cursors',
  effects: 'Effects',
  icon: 'Icons',
  illustration: 'Illustrations',
  pattern: 'Patterns',
  photo: 'Photos',
  shape: 'Shapes',
  sprite: 'Sprites',
  text: 'Text',
  texture: 'Textures',
  transition: 'Transitions',
  ui: 'UI graphics',
  clips: 'Clips',
  tracks: 'Tracks',
  sfx: 'Sound effects',
  ambience: 'Ambience',
  music: 'Music',
  voice: 'Voice',
};

const COLLECTION_ORDER = [
  'elements',
  'review',
  'logo',
  'arrow',
  'effects',
  'icon',
  'illustration',
  'pattern',
  'photo',
  'shape',
  'text',
  'transition',
  'ui',
  'clips',
  'tracks',
] as const;

/**
 * The importer writes category-* tags. Older or locally imported media still
 * receives a useful deterministic home, so every media item can be browsed.
 */
export function assetCollectionId(asset: BrowserAsset): AssetCollectionId {
  const tags = asset.tags ?? [];
  const taggedCategory = tags.find(
    (tag) => tag.startsWith(CATEGORY_PREFIX) && tag !== 'category-unknown',
  );
  if (taggedCategory !== undefined)
    return `category:${taggedCategory.slice(CATEGORY_PREFIX.length)}`;

  // Do not silently present incomplete import metadata as a creative element.
  if (tags.includes('category-unknown')) return 'category:review';
  if (tags.includes('logo')) return 'category:logo';
  if (tags.includes('arrow')) return 'category:arrow';
  if (asset.kind === 'video') return 'category:clips';
  if (asset.kind === 'audio') return 'category:tracks';
  return 'category:elements';
}

export function assetCollectionsForCategory(
  items: readonly AssetLibraryItem[],
  category: AssetCategory,
): readonly AssetLibraryCollection[] {
  const matching = items.filter(({ asset }) => category === 'all' || asset.kind === category);
  const counts = new Map<AssetCollectionId, number>();
  for (const { asset } of matching) {
    const id = assetCollectionId(asset);
    counts.set(id, (counts.get(id) ?? 0) + 1);
  }

  const ordered = [...counts.entries()].sort(([left], [right]) => {
    const leftSlug = left.slice('category:'.length);
    const rightSlug = right.slice('category:'.length);
    const leftIndex = COLLECTION_ORDER.indexOf(leftSlug as (typeof COLLECTION_ORDER)[number]);
    const rightIndex = COLLECTION_ORDER.indexOf(rightSlug as (typeof COLLECTION_ORDER)[number]);
    if (leftIndex !== rightIndex) {
      return (
        (leftIndex === -1 ? Number.MAX_SAFE_INTEGER : leftIndex) -
        (rightIndex === -1 ? Number.MAX_SAFE_INTEGER : rightIndex)
      );
    }
    return ASSET_COLLATOR.compare(assetCollectionLabel(left), assetCollectionLabel(right));
  });

  return [
    { id: 'browse', label: 'Browse', count: matching.length },
    ...ordered.map(([id, count]) => ({ id, label: assetCollectionLabel(id), count })),
  ];
}

export const RETIRED_VPS_COLLECTION_BUCKETS = Object.freeze([
  'elements',
  'review',
  'logo',
  'arrow',
  'effects',
  'icon',
  'illustration',
  'pattern',
  'photo',
  'shape',
  'text',
  'transition',
  'ui',
  'clips',
  'tracks',
] as const);

/**
 * Explicit 1A-04 catalog & filter disposition record:
 * obsolete VPS bucket navigation and cache-only availability filter UI are retired,
 * while original media, legacy searchable `category-*` tags, and derivative resolution remain retained.
 */
export const ASSET_LIBRARY_FILTER_DISPOSITIONS = Object.freeze({
  retired: Object.freeze({
    vpsBucketNavigation: RETIRED_VPS_COLLECTION_BUCKETS,
    availabilityFilterUi: Object.freeze([
      'available-local',
      'pending',
      'evicted',
      'invalid',
      'none',
    ] as const),
  }),
  retained: Object.freeze({
    legacyTagSearch: true,
    mediaKindCategories: Object.freeze(['all', 'image', 'video', 'audio', '3d'] as const),
    sortModes: Object.freeze(['recent', 'name', 'size', 'tags'] as const),
  }),
});

export function filterAssetLibrary(
  items: readonly AssetLibraryItem[],
  category: AssetCategory,
  collection: AssetCollectionId = 'browse',
  query = '',
  availability: AssetAvailability = 'all',
  sort: AssetSort = 'name',
): readonly AssetLibraryItem[] {
  const searchTerms = query
    .normalize('NFC')
    .trim()
    .toLocaleLowerCase()
    .split(/\s+/)
    .filter(Boolean);
  return [...items]
    .filter(({ asset }) => category === 'all' || asset.kind === category)
    .filter(({ asset }) => collection === 'browse' || assetCollectionId(asset) === collection)
    .filter((item) => {
      if (searchTerms.length === 0) return true;
      const searchable = getAssetSearchText(item.asset);
      return searchTerms.every((term) => searchable.includes(term));
    })
    .filter(({ derivatives }) => {
      if (availability === 'all') return true;
      if (availability === 'none') return derivatives.length === 0;
      return derivatives.some((derivative) => derivative.availability === availability);
    })
    .sort((left, right) => {
      if (sort === 'name') {
        const leftName = left.asset.sortName ?? left.asset.displayName ?? left.asset.id ?? '';
        const rightName = right.asset.sortName ?? right.asset.displayName ?? right.asset.id ?? '';
        return ASSET_COLLATOR.compare(leftName, rightName);
      }
      if (sort === 'size') return right.asset.bytes - left.asset.bytes;
      if (sort === 'tags') {
        const leftTags = (left.asset.tags ?? []).join(',');
        const rightTags = (right.asset.tags ?? []).join(',');
        const byTags = ASSET_COLLATOR.compare(leftTags, rightTags);
        if (byTags !== 0) return byTags;
        const leftDisplayName =
          left.asset.displayName ?? left.asset.sortName ?? left.asset.id ?? '';
        const rightDisplayName =
          right.asset.displayName ?? right.asset.sortName ?? right.asset.id ?? '';
        return ASSET_COLLATOR.compare(leftDisplayName, rightDisplayName);
      }
      return right.asset.createdAt - left.asset.createdAt;
    });
}

/** Prefer a cloud-verified derivative, then the most recently verified local one. */
export function preferredDerivative(
  derivatives: readonly BrowserDerivative[],
): BrowserDerivative | undefined {
  return [...derivatives]
    .filter(
      (derivative) =>
        derivative.availability === 'available-cloud' ||
        derivative.availability === 'available-local',
    )
    .sort((left, right) => {
      const availability =
        Number(right.availability === 'available-cloud') -
        Number(left.availability === 'available-cloud');
      return availability === 0 ? right.verifiedAt - left.verifiedAt : availability;
    })[0];
}

export function assetCollectionLabel(id: AssetCollectionId): string {
  if (id === 'browse') return 'Browse';
  const slug = id.slice('category:'.length);
  return (
    COLLECTION_LABELS[slug] ??
    slug.replace(/[-_]+/g, ' ').replace(/\b\w/g, (letter) => letter.toUpperCase())
  );
}
