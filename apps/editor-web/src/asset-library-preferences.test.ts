import { describe, expect, it } from 'vitest';
import { initialAssetLibraryView, readAssetScope } from './asset-library-preferences.js';
import {
  DEFAULT_EDITOR_UI_PREFERENCES,
  EDITOR_UI_PREFERENCES_KEY,
  loadEditorUiPreferences,
  updateEditorUiPreferences,
} from './ui-preferences.js';

describe('Media preference compatibility', () => {
  it('hydrates old sort and collection without conflating cloud and local roots', () => {
    const old = {
      ...DEFAULT_EDITOR_UI_PREFERENCES.assetLibrary,
      source: 'cloud' as const,
      category: 'audio' as const,
      sort: 'recent',
      collectionByCategory: { audio: 'category:tracks' },
    };
    expect(initialAssetLibraryView(old)).toEqual({
      collection: 'category:tracks',
      sort: 'recent',
    });
    expect(readAssetScope(old)).toEqual({
      location: 'library',
      contentOrigin: 'all',
      mediaKind: 'audio',
    });
    expect(
      readAssetScope({
        ...old,
        location: 'library',
        contentOrigin: 'cloud',
        mediaKind: '3d',
      }),
    ).toEqual({ location: 'library', contentOrigin: 'cloud', mediaKind: '3d' });
  });
  it('retains unrelated and unknown fields across two updates', () => {
    const saved = {
      ...DEFAULT_EDITOR_UI_PREFERENCES,
      workspacePreset: 'custom',
      timelineSnapping: false,
      jobsFilter: 'done',
      audioStudio: { deviceId: 'device' },
      panelTabs: { a: 'b' },
      extension: { future: true },
      assetLibrary: {
        ...DEFAULT_EDITOR_UI_PREFERENCES.assetLibrary,
        source: 'cloud',
        sort: 'future-sort',
        location: 'future-location',
        mediaKind: 'future-kind',
        unknown: 'preserve',
      },
    };
    const values = new Map([[EDITOR_UI_PREFERENCES_KEY, JSON.stringify(saved)]]);
    const store = {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => void values.set(key, value),
    };
    const read = loadEditorUiPreferences(store);
    expect(initialAssetLibraryView(read.assetLibrary).sort).toBe('name');
    for (let i = 0; i < 2; i++)
      updateEditorUiPreferences(store, (current) => ({
        ...current,
        assetLibrary: { ...current.assetLibrary, view: 'list' },
      }));
    const result = JSON.parse(values.get(EDITOR_UI_PREFERENCES_KEY)!);
    expect(result).toMatchObject({
      workspacePreset: 'custom',
      timelineSnapping: false,
      jobsFilter: 'done',
      audioStudio: { deviceId: 'device' },
      panelTabs: { a: 'b' },
      extension: { future: true },
      assetLibrary: {
        source: 'cloud',
        sort: 'future-sort',
        location: 'future-location',
        mediaKind: 'future-kind',
        unknown: 'preserve',
        view: 'list',
      },
    });
  });
});
