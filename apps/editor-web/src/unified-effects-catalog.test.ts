import { describe, expect, it } from 'vitest';
import {
  effectRegistry,
  listBuiltinEffects,
  registerBuiltins,
} from '@joy-media/visual-effects';
import { validateJoyProjectV1 } from '@joy-media/project-schema';
import { effectsByObjectIdAt } from './adjustment-render.js';
import {
  EFFECT_FAVORITES_KEY,
  readEffectFavorites,
  toggleEffectFavorite,
  type FavoritesStorage,
} from './effect-favorites.js';
import {
  UNIFIED_EFFECT_CATEGORIES,
  UNIFIED_EFFECT_LIBRARY,
  resolveEffectCompatibility,
  resolveUnifiedEffectCategoryId,
  searchUnifiedEffectsCatalog,
  unifiedEffectCategoryOf,
  unifiedEffectIds,
} from './library-homes.js';
import { buildTimelineElementsShowcase } from './timeline-elements-showcase.js';

function createStorage(initial?: Record<string, string>): FavoritesStorage & {
  readonly map: Map<string, string>;
} {
  const map = new Map<string, string>(Object.entries(initial ?? {}));
  return {
    map,
    getItem: (key) => map.get(key) ?? null,
    setItem: (key, value) => {
      map.set(key, value);
    },
    removeItem: (key) => {
      map.delete(key);
    },
  };
}

describe('unified effects/filters catalog (2B-04)', () => {
  it('equals the exact 37 registered builtin IDs with zero omissions/duplicates across the 6 unified categories', () => {
    registerBuiltins();
    const registeredIds = listBuiltinEffects()
      .map((d) => d.id)
      .sort();
    const mergedIds = unifiedEffectIds();

    expect(UNIFIED_EFFECT_CATEGORIES).toHaveLength(6);
    expect(UNIFIED_EFFECT_CATEGORIES.map((c) => [c.id, c.label, c.effectIds.length])).toEqual([
      ['blur-focus', 'Blur & Focus', 4],
      ['glow-light', 'Glow & Light', 4],
      ['color-tone', 'Color & Tone', 10],
      ['distort', 'Distort', 5],
      ['stylized', 'Stylized', 8],
      ['edge-mask', 'Edge & Mask', 6],
    ]);

    expect(mergedIds).toHaveLength(37);
    expect(new Set(mergedIds).size).toBe(37);
    expect([...mergedIds].sort()).toEqual(registeredIds);

    for (const category of UNIFIED_EFFECT_CATEGORIES) {
      expect(UNIFIED_EFFECT_LIBRARY[category.id]).toEqual(category.effectIds);
      for (const id of category.effectIds) {
        expect(unifiedEffectCategoryOf(id)?.id).toBe(category.id);
      }
    }
  });

  it('preserves saved favorites across former Filters and Effects items and keeps serialized project identity & routing unchanged', () => {
    registerBuiltins();
    // Saved favorites mixing former Filters ('gaussian-blur', 'sepia') and former Effects ('halftone', 'chroma-key')
    const storage = createStorage({
      [EFFECT_FAVORITES_KEY]: JSON.stringify([
        'gaussian-blur',
        'sepia',
        'halftone',
        'chroma-key',
      ]),
    });
    const hydrated = readEffectFavorites(storage, unifiedEffectIds());
    expect([...hydrated]).toEqual(['gaussian-blur', 'sepia', 'halftone', 'chroma-key']);

    // Toggling one favorite retains all other former-Filter and former-Effect favorites
    const updated = toggleEffectFavorite(storage, hydrated, 'bloom');
    expect(updated.has('bloom')).toBe(true);
    expect(updated.has('gaussian-blur')).toBe(true);
    expect(updated.has('halftone')).toBe(true);

    // Serialized project containing both former Filter and former Effect IDs validates and routes identically
    const { timeline, visual } = buildTimelineElementsShowcase();
    const obj = visual.visualObjects['showcase-overlay-object']!;
    const savedEffects = [
      { id: 'fx-1', effectId: 'gaussian-blur', enabled: true, params: { amount: 6 } },
      { id: 'fx-2', effectId: 'bloom', enabled: true, params: { threshold: 0.7 } },
      { id: 'fx-3', effectId: 'halftone', enabled: true, params: { cellSize: 8 } },
    ];
    const serialized = JSON.stringify({
      ...visual,
      visualObjects: {
        ...visual.visualObjects,
        'showcase-overlay-object': { ...obj, effects: savedEffects },
      },
    });
    const reopened = JSON.parse(serialized) as typeof visual;
    expect(validateJoyProjectV1(reopened)).toEqual(validateJoyProjectV1(visual));
    expect(effectsByObjectIdAt(reopened, timeline, 4_000_000)['showcase-overlay-object']).toEqual(
      savedEffects,
    );
  });

  it('searches all 37 items directly without cross-panel redirect and keeps missing/legacy IDs readable', () => {
    registerBuiltins();
    const descriptors = listBuiltinEffects();

    // Searching a former Filter ('gaussian') and a former Effect ('halftone') resolves in one unified catalog with zero redirect
    const blurSearch = searchUnifiedEffectsCatalog({
      descriptors,
      category: 'stylized',
      query: 'gaussian',
    });
    expect(blurSearch.redirectedToLegacyPanel).toBe(false);
    expect(blurSearch.items.map((item) => item.descriptor.id)).toEqual(['gaussian-blur']);
    expect(blurSearch.items[0]?.category.id).toBe('blur-focus');

    const halftoneSearch = searchUnifiedEffectsCatalog({
      descriptors,
      category: 'all',
      query: 'halftone',
    });
    expect(halftoneSearch.redirectedToLegacyPanel).toBe(false);
    expect(halftoneSearch.items.map((item) => item.descriptor.id)).toEqual(['halftone']);
    expect(halftoneSearch.items[0]?.category.id).toBe('stylized');

    // Legacy category slugs resolve cleanly to their unified 6-category home
    expect(resolveUnifiedEffectCategoryId('grain-texture')).toBe('stylized');
    expect(resolveUnifiedEffectCategoryId('light-glow')).toBe('glow-light');
    expect(resolveUnifiedEffectCategoryId('black-white')).toBe('color-tone');
    expect(resolveUnifiedEffectCategoryId('retro-screen')).toBe('stylized');
    expect(resolveUnifiedEffectCategoryId('edge-detail')).toBe('edge-mask');

    // Explicit compatibility handling for missing/legacy effect IDs
    const registered = resolveEffectCompatibility('vignette', (id) => effectRegistry.getEffect(id));
    expect(registered).toMatchObject({ status: 'registered', effectId: 'vignette' });

    const missing = resolveEffectCompatibility('legacy-film-scratch-v0', (id) =>
      effectRegistry.getEffect(id),
    );
    expect(missing).toEqual({
      status: 'legacy-unregistered',
      effectId: 'legacy-film-scratch-v0',
      displayLabel: 'Legacy Film Scratch V0 (Legacy)',
      preservedForProjectReadability: true,
    });
  });
});
