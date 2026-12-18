import type { EditorUiPreferencesV2 } from './ui-preferences.js';
import type { AssetCollectionId, AssetSort } from './asset-library-state.js';

type AssetPreferences = EditorUiPreferencesV2['assetLibrary'];
/** Unknown future values are retained in storage; use safe session defaults. */
export function initialAssetLibraryView(saved: AssetPreferences): {
  collection: AssetCollectionId;
  sort: AssetSort;
} {
  const stored = saved.collectionByCategory[saved.category];
  const collection: AssetCollectionId =
    typeof stored === 'string' &&
    (stored === 'browse' || (stored.startsWith('category:') && stored.length > 9))
      ? (stored as AssetCollectionId)
      : 'browse';
  const sort: AssetSort =
    saved.sort === 'recent' ||
    saved.sort === 'name' ||
    saved.sort === 'size' ||
    saved.sort === 'tags'
      ? saved.sort
      : 'name';
  return { collection, sort };
}
/** Location, origin and kind are independent; never infer a library root from legacy cloud. */
export function readAssetScope(saved: AssetPreferences) {
  const location =
    saved.location === 'project' || saved.location === 'library' || saved.location === 'stock'
      ? saved.location
      : 'library';
  const contentOrigin =
    saved.contentOrigin === 'user' ||
    saved.contentOrigin === 'cloud' ||
    saved.contentOrigin === 'all'
      ? saved.contentOrigin
      : 'all';
  const mediaKind =
    saved.mediaKind === 'all' ||
    saved.mediaKind === 'video' ||
    saved.mediaKind === 'audio' ||
    saved.mediaKind === 'image' ||
    saved.mediaKind === '3d'
      ? saved.mediaKind
      : saved.category;
  return { location, contentOrigin, mediaKind } as const;
}
