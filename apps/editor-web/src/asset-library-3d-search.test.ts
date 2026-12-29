import { describe, expect, it } from 'vitest';
import {
  buildIndexed3dModels,
  filterIndexed3dModels,
  type Searchable3dModelLike,
} from './asset-library-3d-search.js';

function formatDisplayTitle(model: Searchable3dModelLike): string {
  const raw = model.title.trim();
  const base = raw
    .replace(/\.(?:glb|gltf|obj|fbx|usd|usdz)$/iu, '')
    .replace(/[_-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return base || raw || model.id;
}

function legacyFilter3d(
  models3d: readonly Searchable3dModelLike[],
  category3d: string,
  deferredQuery: string,
  sort: string,
): Searchable3dModelLike[] {
  const searchTerms = deferredQuery
    .normalize('NFC')
    .trim()
    .toLocaleLowerCase()
    .split(/\s+/)
    .filter(Boolean);
  const list = models3d.filter((model) => {
    if (category3d !== 'all' && model.category !== category3d) return false;
    if (searchTerms.length === 0) return true;
    const displayTitle = formatDisplayTitle(model);
    const searchable =
      `${displayTitle} ${model.title} ${model.relativePath} ${model.category} ${model.subcategory ?? ''} ${model.pack ?? ''} ${model.source ?? ''} ${(model.tags ?? []).join(' ')}`
        .normalize('NFC')
        .toLocaleLowerCase();
    return searchTerms.every((term) => searchable.includes(term));
  });
  if (sort === 'size') return [...list].sort((a, b) => b.bytes - a.bytes);
  if (sort === 'tags')
    return [...list].sort(
      (a, b) =>
        a.category.localeCompare(b.category) ||
        formatDisplayTitle(a).localeCompare(formatDisplayTitle(b)),
    );
  return list;
}

describe('asset-library-3d-search', () => {
  const models: Searchable3dModelLike[] = [
    {
      id: 'm-1',
      category: 'vehicles',
      subcategory: 'sports',
      pack: 'city-pack',
      title: 'Red_Sports_Car.glb',
      relativePath: '3d/vehicles/Red_Sports_Car.glb',
      bytes: 500_000,
      source: 'polyhaven',
      tags: ['car', 'vehicle', 'fast'],
    },
    {
      id: 'm-2',
      category: 'statues',
      pack: 'obsidian',
      title: 'Café_Bust.glb'.normalize('NFD'),
      relativePath: '3d/statues/cafe_bust.glb',
      bytes: 1_200_000,
      tags: ['sculpture', 'ماشین'.normalize('NFC')],
    },
    {
      id: 'm-3',
      category: 'vehicles',
      title: 'Armored_Truck.glb',
      relativePath: '3d/vehicles/Armored_Truck.glb',
      bytes: 900_000,
      tags: ['truck', 'heavy'],
    },
  ];

  it('matches legacy filtering and sorting identically across queries, Unicode NFC/NFD, Persian, categories, and sort modes', () => {
    const indexed = buildIndexed3dModels(models, formatDisplayTitle);
    const cases: Array<[string, string, string]> = [
      ['all', '', 'name'],
      ['all', '', 'size'],
      ['all', '', 'tags'],
      ['all', 'car', 'name'],
      ['all', 'red fast', 'size'],
      ['vehicles', 'truck', 'tags'],
      ['all', 'café'.normalize('NFC'), 'name'],
      ['all', 'ماشین'.normalize('NFD'), 'name'],
      ['statues', 'obsidian', 'name'],
      ['all', 'nonexistent-query', 'name'],
    ];

    for (const [category, query, sort] of cases) {
      expect(filterIndexed3dModels(indexed, category, query, sort)).toEqual(
        legacyFilter3d(models, category, query, sort),
      );
    }
  });
});
