import { describe, expect, it } from 'vitest';
import {
  evaluateStockProviderBoundary,
  filterAndSortMediaCatalog,
  loadMediaCatalogFilterState,
  retainSelectionAcrossCatalogView,
  type MediaCatalogEntry,
} from './media-catalog-controls.js';
import type { EditorUiPreferencesV2 } from './ui-preferences.js';

describe('1B-06: Bind scope, kind, origin, search and sort controls', () => {
  it('keeps kind and origin distinct, searches legacy tags, persists sort order, and retains selection across large catalog view changes', () => {
    const saved: EditorUiPreferencesV2['assetLibrary'] = {
      source: 'user',
      category: 'video',
      collectionByCategory: { video: 'browse' },
      sort: 'size',
      view: 'list',
      location: 'library',
      contentOrigin: 'user',
      mediaKind: 'video',
    };
    const initial = loadMediaCatalogFilterState(saved, 'duration');
    expect(initial).toEqual({
      location: 'library',
      mediaKind: 'video',
      contentOrigin: 'user',
      query: '',
      sort: 'duration',
      viewMode: 'list',
    });

    const catalog: MediaCatalogEntry[] = [
      {
        itemKey: 'lib-1',
        displayName: 'B-Roll Sunset',
        kind: 'video',
        origin: 'user',
        location: 'library',
        createdAt: 1000,
        durationUs: 5_000_000,
        bytes: 10_000,
        legacyTags: ['golden-hour', 'aerial'],
      },
      {
        itemKey: 'lib-2',
        displayName: 'Cloud Stock Clip',
        kind: 'video',
        origin: 'cloud',
        location: 'library',
        createdAt: 2000,
        durationUs: 15_000_000,
        bytes: 20_000,
        legacyTags: ['golden-hour'],
      },
      {
        itemKey: 'lib-3',
        displayName: 'Narration',
        kind: 'audio',
        origin: 'user',
        location: 'library',
        createdAt: 3000,
        durationUs: 8_000_000,
        bytes: 4_000,
        legacyTags: ['voice'],
      },
    ];

    // Kind + origin remain distinct; legacy tag search matches without requiring collection tabs.
    const matched = filterAndSortMediaCatalog(catalog, {
      ...initial,
      query: 'golden-hour',
    });
    expect(matched.map((item) => item.itemKey)).toEqual(['lib-1']);

    // Switching origin to 'all' reveals both video items ordered by duration descending.
    const allOrigins = filterAndSortMediaCatalog(catalog, {
      ...initial,
      contentOrigin: 'all',
      sort: 'duration',
    });
    expect(allOrigins.map((item) => item.itemKey)).toEqual(['lib-2', 'lib-1']);

    // Selection survives across 1,500-item catalog filter/view transitions.
    const allKeys = new Set(Array.from({ length: 1_500 }, (_, i) => `item-${i}`));
    const selected = new Set(['item-10', 'item-999', 'deleted-key']);
    const retained = retainSelectionAcrossCatalogView(selected, allKeys);
    expect([...retained]).toEqual(['item-10', 'item-999']);
  });

  it('enforces Stock provider capability & credential boundaries without silently authorizing live provider calls', () => {
    const unconfigured = evaluateStockProviderBoundary({
      providerId: 'pexels',
      label: 'Pexels',
      configured: false,
      credentialPresent: false,
      page: 2,
    });
    expect(unconfigured).toMatchObject({
      canQueryLive: false,
      requiresSettingsRoute: true,
      silentlyAuthorized: false,
      page: 2,
    });

    const configured = evaluateStockProviderBoundary({
      providerId: 'pexels',
      label: 'Pexels',
      configured: true,
      credentialPresent: true,
      page: 1,
    });
    expect(configured.canQueryLive).toBe(true);
    expect(configured.silentlyAuthorized).toBe(false);
  });
});
