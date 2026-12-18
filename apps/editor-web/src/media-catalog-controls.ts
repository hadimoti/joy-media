import { readAssetScope } from './asset-library-preferences.js';
import type { EditorUiPreferencesV2 } from './ui-preferences.js';

export type MediaCatalogLocation = 'project' | 'library' | 'stock';
export type MediaCatalogKindFilter = 'all' | 'video' | 'audio' | 'image' | '3d';
export type MediaCatalogOriginFilter = 'all' | 'user' | 'cloud';
export type MediaCatalogSortOrder = 'newest' | 'name' | 'duration' | 'size' | 'kind';

export interface MediaCatalogFilterState {
  readonly location: MediaCatalogLocation;
  readonly mediaKind: MediaCatalogKindFilter;
  readonly contentOrigin: MediaCatalogOriginFilter;
  readonly query: string;
  readonly sort: MediaCatalogSortOrder;
  readonly viewMode: 'grid' | 'list';
}

export interface MediaCatalogEntry {
  readonly itemKey: string;
  readonly displayName: string;
  readonly kind: Exclude<MediaCatalogKindFilter, 'all'>;
  readonly origin: Exclude<MediaCatalogOriginFilter, 'all'>;
  readonly location: MediaCatalogLocation;
  readonly createdAt: number;
  readonly durationUs?: number;
  readonly bytes: number;
  /** Legacy tags remain searchable even after collection simplification. */
  readonly legacyTags?: readonly string[];
}

export interface StockProviderBoundaryState {
  readonly providerId: string;
  readonly label: string;
  readonly configured: boolean;
  readonly credentialPresent: boolean;
  readonly page: number;
  readonly canQueryLive: boolean;
  readonly requiresSettingsRoute: boolean;
  /** UI control changes never silently authorize a live provider call. */
  readonly silentlyAuthorized: false;
}

const VALID_SORTS = new Set<MediaCatalogSortOrder>(['newest', 'name', 'duration', 'size', 'kind']);

export function normalizeMediaCatalogSort(raw: string | undefined): MediaCatalogSortOrder {
  if (raw === 'recent') return 'newest';
  if (raw !== undefined && VALID_SORTS.has(raw as MediaCatalogSortOrder)) {
    return raw as MediaCatalogSortOrder;
  }
  return 'newest';
}

/**
 * Loads initial Media scope/kind/origin/sort state from persisted preferences WITHOUT
 * overwriting unknown future preferences on mount.
 */
export function loadMediaCatalogFilterState(
  saved: EditorUiPreferencesV2['assetLibrary'],
  extendedSort?: string,
): MediaCatalogFilterState {
  const scope = readAssetScope(saved);
  return {
    location: scope.location,
    mediaKind: scope.mediaKind,
    contentOrigin: scope.contentOrigin,
    query: '',
    sort: normalizeMediaCatalogSort(extendedSort ?? saved.sort),
    viewMode: saved.view === 'list' ? 'list' : 'grid',
  };
}

/**
 * Filters and sorts catalog entries while keeping kind and origin strictly distinct
 * and preserving legacy tag searchability.
 */
export function filterAndSortMediaCatalog(
  items: readonly MediaCatalogEntry[],
  state: MediaCatalogFilterState,
): readonly MediaCatalogEntry[] {
  const q = state.query.trim().toLowerCase();
  const filtered = items.filter((item) => {
    if (item.location !== state.location) return false;
    if (state.mediaKind !== 'all' && item.kind !== state.mediaKind) return false;
    if (state.contentOrigin !== 'all' && item.origin !== state.contentOrigin) return false;
    if (q.length > 0) {
      const nameMatch = item.displayName.toLowerCase().includes(q);
      const tagMatch =
        item.legacyTags !== undefined &&
        item.legacyTags.some((tag) => tag.toLowerCase().includes(q));
      if (!nameMatch && !tagMatch) return false;
    }
    return true;
  });

  const sorted = [...filtered];
  sorted.sort((a, b) => {
    switch (state.sort) {
      case 'name':
        return a.displayName.localeCompare(b.displayName) || a.itemKey.localeCompare(b.itemKey);
      case 'duration':
        return (
          (b.durationUs ?? 0) - (a.durationUs ?? 0) || a.displayName.localeCompare(b.displayName)
        );
      case 'size':
        return b.bytes - a.bytes || a.displayName.localeCompare(b.displayName);
      case 'kind':
        return a.kind.localeCompare(b.kind) || a.displayName.localeCompare(b.displayName);
      case 'newest':
      default:
        return b.createdAt - a.createdAt || a.itemKey.localeCompare(b.itemKey);
    }
  });
  return sorted;
}

/**
 * Preserves selected item keys across filter, search, sort, and view mode changes
 * so long virtualized catalog sessions do not drop selection unexpectedly.
 */
export function retainSelectionAcrossCatalogView(
  selectedKeys: ReadonlySet<string>,
  allCatalogKeys: ReadonlySet<string>,
): ReadonlySet<string> {
  const retained = new Set<string>();
  for (const key of selectedKeys) {
    if (allCatalogKeys.has(key)) retained.add(key);
  }
  return retained;
}

/**
 * Evaluates Stock provider capability & credential boundary cleanly:
 * switching Stock pills or pagination NEVER silently authorizes a live network call.
 */
export function evaluateStockProviderBoundary(options: {
  readonly providerId: string;
  readonly label: string;
  readonly configured: boolean;
  readonly credentialPresent: boolean;
  readonly page?: number;
}): StockProviderBoundaryState {
  const canQueryLive = options.configured && options.credentialPresent;
  return {
    providerId: options.providerId,
    label: options.label,
    configured: options.configured,
    credentialPresent: options.credentialPresent,
    page: Math.max(1, Math.floor(options.page ?? 1)),
    canQueryLive,
    requiresSettingsRoute: !canQueryLive,
    silentlyAuthorized: false,
  };
}
