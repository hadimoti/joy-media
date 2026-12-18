/**
 * One home for each library item (T-V06).
 *
 * The Filters and the Effects panels used to show the same twenty items in
 * both. The rule from the library audit (T-V01, signed off as "List A") puts
 * every id in exactly one panel:
 *
 * - A **Filter** changes the look of the picture: colour, softness, grain,
 *   glow. The pixels stay where they are.
 * - An **Effect** changes the shape, motion or marks of the picture, adds a
 *   glitch, or applies a basic tone tool (Brightness / Contrast, Curves) that
 *   needs its own parameters.
 *
 * The registry ids do not change, so an old project that uses a moved item
 * still renders exactly as it did. Only the panel that shows the item moves.
 *
 * The category names below are the panel's own; the registry keeps its own
 * `category` field for the effect machinery.
 */

import type { EffectDescriptor } from '@joy-media/visual-effects';

/** Which panel owns an item. */
export type LibraryPanelId = 'filters' | 'effects';

export type FilterCategoryId =
  'black-white' | 'blur-focus' | 'grain-texture' | 'light-glow' | 'tone-colour';

export type EffectCategoryId =
  | 'colour-light'
  | 'depth-shadow'
  | 'distort-move'
  | 'drawn-printed'
  | 'edge-detail'
  | 'retro-screen';

/** A group of items inside one panel. */
export interface LibraryCategory {
  readonly id: string;
  readonly label: string;
  readonly effectIds: readonly string[];
}

/** Filters — 15 items in 5 categories, sorted. */
export const FILTER_CATEGORIES: readonly LibraryCategory[] = [
  { id: 'black-white', label: 'Black & White', effectIds: ['monochrome', 'bayer-dither'] },
  {
    id: 'blur-focus',
    label: 'Blur & Focus',
    effectIds: ['gaussian-blur', 'zoom-blur', 'radial-blur', 'tilt-shift'],
  },
  { id: 'grain-texture', label: 'Grain & Texture', effectIds: ['noise', 'pixelate'] },
  { id: 'light-glow', label: 'Light & Glow', effectIds: ['bloom', 'glow'] },
  {
    id: 'tone-colour',
    label: 'Tone & Colour',
    effectIds: ['hue-saturation', 'vibrance', 'sepia', 'posterize', 'vignette'],
  },
];

/** Effects grouped into six categories. */
export const EFFECT_CATEGORIES: readonly LibraryCategory[] = [
  {
    id: 'colour-light',
    label: 'Colour & Light',
    effectIds: ['log100-input', 'brightness-contrast', 'color-overlay', 'curves'],
  },
  { id: 'depth-shadow', label: 'Depth & Shadow', effectIds: ['drop-shadow'] },
  {
    id: 'distort-move',
    label: 'Distort & Move',
    effectIds: ['bulge', 'twist', 'ripple', 'pixel-sort', 'scatter-mosaic'],
  },
  {
    id: 'drawn-printed',
    label: 'Drawn & Printed',
    effectIds: ['tone-geometry', 'halftone', 'contour-map', 'glyph-matrix'],
  },
  {
    id: 'edge-detail',
    label: 'Edge & Detail',
    effectIds: [
      'bezier-mask',
      'chroma-key',
      'edge-detect',
      'emboss',
      'rectangle-mask',
      'unsharp-mask',
    ],
  },
  { id: 'retro-screen', label: 'Retro & Screen', effectIds: ['crt', 'mosaic'] },
];

/** The filter ids by category (the shape the Filters panel used before). */
export const FILTER_LIBRARY: Readonly<Record<string, readonly string[]>> = Object.fromEntries(
  FILTER_CATEGORIES.map((category) => [category.id, category.effectIds]),
);

/** The effect ids by category. */
export const EFFECT_LIBRARY: Readonly<Record<string, readonly string[]>> = Object.fromEntries(
  EFFECT_CATEGORIES.map((category) => [category.id, category.effectIds]),
);

/**
 * The five doubles that move to Effects. Their registry ids do not change, so
 * a project that uses one of them keeps rendering exactly as before.
 */
export const MOVED_TO_EFFECTS: readonly string[] = [
  'halftone',
  'scatter-mosaic',
  'contour-map',
  'glyph-matrix',
  'pixel-sort',
];

const FILTER_IDS: readonly string[] = FILTER_CATEGORIES.flatMap((category) => category.effectIds);
const EFFECT_IDS: readonly string[] = EFFECT_CATEGORIES.flatMap((category) => category.effectIds);

/** Every id the Filters panel shows. */
export function filterEffectIds(): readonly string[] {
  return FILTER_IDS;
}

/** Every id the Effects panel shows. */
export function effectEffectIds(): readonly string[] {
  return EFFECT_IDS;
}

/** Every id in the library, in either panel. */
export function allLibraryEffectIds(): readonly string[] {
  return [...FILTER_IDS, ...EFFECT_IDS];
}

/** The panel an item lives in, or undefined when the id is not in the library. */
export function libraryHomeOf(effectId: string): LibraryPanelId | undefined {
  if (FILTER_IDS.includes(effectId)) return 'filters';
  if (EFFECT_IDS.includes(effectId)) return 'effects';
  return undefined;
}

/** The category an item sits in, in either panel. */
export function libraryCategoryOf(effectId: string): LibraryCategory | undefined {
  return [...FILTER_CATEGORIES, ...EFFECT_CATEGORIES].find((category) =>
    category.effectIds.includes(effectId),
  );
}

/** Does an item match what the owner typed? */
export function matchesLibraryQuery(descriptor: EffectDescriptor, query: string): boolean {
  const needle = query.trim().toLowerCase();
  if (needle.length === 0) return true;
  return (
    descriptor.label.toLowerCase().includes(needle) ||
    descriptor.id.toLowerCase().includes(needle) ||
    descriptor.description?.toLowerCase().includes(needle) === true ||
    descriptor.tags.some((tag) => tag.toLowerCase().includes(needle))
  );
}

/* ─── Unified 6-Category Merged Effects + Filters Catalog (2B-04) ─── */

export type UnifiedEffectCategoryId =
  'blur-focus' | 'glow-light' | 'color-tone' | 'distort' | 'stylized' | 'edge-mask';

export interface UnifiedEffectCategory {
  readonly id: UnifiedEffectCategoryId;
  readonly label: string;
  readonly effectIds: readonly string[];
}

/**
 * Single merged catalog of all 37 `@joy-media/visual-effects` IDs across 6 categories
 * (Part 2 §4.1 / 2B-04). Registry IDs are never renamed so serialized projects,
 * clip effects, and saved favorites keep exact identity and rendered output.
 */
export const UNIFIED_EFFECT_CATEGORIES: readonly UnifiedEffectCategory[] = Object.freeze([
  Object.freeze({
    id: 'blur-focus',
    label: 'Blur & Focus',
    effectIds: Object.freeze(['gaussian-blur', 'zoom-blur', 'radial-blur', 'tilt-shift']),
  }),
  Object.freeze({
    id: 'glow-light',
    label: 'Glow & Light',
    effectIds: Object.freeze(['bloom', 'glow', 'drop-shadow', 'color-overlay']),
  }),
  Object.freeze({
    id: 'color-tone',
    label: 'Color & Tone',
    effectIds: Object.freeze([
      'brightness-contrast',
      'curves',
      'hue-saturation',
      'vibrance',
      'vignette',
      'monochrome',
      'sepia',
      'posterize',
      'bayer-dither',
      'log100-input',
    ]),
  }),
  Object.freeze({
    id: 'distort',
    label: 'Distort',
    effectIds: Object.freeze(['bulge', 'twist', 'ripple', 'pixel-sort', 'scatter-mosaic']),
  }),
  Object.freeze({
    id: 'stylized',
    label: 'Stylized',
    effectIds: Object.freeze([
      'noise',
      'pixelate',
      'crt',
      'mosaic',
      'halftone',
      'tone-geometry',
      'contour-map',
      'glyph-matrix',
    ]),
  }),
  Object.freeze({
    id: 'edge-mask',
    label: 'Edge & Mask',
    effectIds: Object.freeze([
      'chroma-key',
      'unsharp-mask',
      'bezier-mask',
      'rectangle-mask',
      'edge-detect',
      'emboss',
    ]),
  }),
]);

export const UNIFIED_EFFECT_LIBRARY: Readonly<Record<UnifiedEffectCategoryId, readonly string[]>> =
  Object.freeze(
    Object.fromEntries(
      UNIFIED_EFFECT_CATEGORIES.map((category) => [category.id, category.effectIds]),
    ) as Record<UnifiedEffectCategoryId, readonly string[]>,
  );

const UNIFIED_EFFECT_IDS: readonly string[] = Object.freeze(
  UNIFIED_EFFECT_CATEGORIES.flatMap((category) => category.effectIds),
);

/** Legacy filter/effect category slugs mapped to their unified 6-category home. */
const LEGACY_CATEGORY_TO_UNIFIED: Readonly<Record<string, UnifiedEffectCategoryId>> = Object.freeze(
  {
    'black-white': 'color-tone',
    'blur-focus': 'blur-focus',
    'grain-texture': 'stylized',
    'light-glow': 'glow-light',
    'tone-colour': 'color-tone',
    'colour-light': 'color-tone',
    'depth-shadow': 'glow-light',
    'distort-move': 'distort',
    'drawn-printed': 'stylized',
    'edge-detail': 'edge-mask',
    'retro-screen': 'stylized',
  },
);

/** Returns all 37 merged effect/filter IDs in deterministic unified order. */
export function unifiedEffectIds(): readonly string[] {
  return UNIFIED_EFFECT_IDS;
}

/** Resolves the unified 6-category home for any registered effect ID. */
export function unifiedEffectCategoryOf(effectId: string): UnifiedEffectCategory | undefined {
  return UNIFIED_EFFECT_CATEGORIES.find((category) => category.effectIds.includes(effectId));
}

/** Maps any current or legacy Filters/Effects category slug to its unified category ID. */
export function resolveUnifiedEffectCategoryId(
  categoryId: string,
): UnifiedEffectCategoryId | 'all' | 'favorites' {
  if (categoryId === 'all' || categoryId === 'favorites') return categoryId;
  if (UNIFIED_EFFECT_CATEGORIES.some((c) => c.id === categoryId)) {
    return categoryId as UnifiedEffectCategoryId;
  }
  return LEGACY_CATEGORY_TO_UNIFIED[categoryId] ?? 'all';
}

export type EffectCompatibilityRecord =
  | {
      readonly status: 'registered';
      readonly effectId: string;
      readonly category: UnifiedEffectCategory;
      readonly descriptor: EffectDescriptor;
    }
  | {
      readonly status: 'legacy-unregistered';
      readonly effectId: string;
      readonly displayLabel: string;
      readonly preservedForProjectReadability: true;
    };

/**
 * Resolves an effect ID from a saved project or favorites list with explicit compatibility
 * handling for missing/legacy IDs so serialized projects stay readable without crashing.
 */
export function resolveEffectCompatibility(
  effectId: string,
  lookupDescriptor: (id: string) => EffectDescriptor | undefined,
): EffectCompatibilityRecord {
  const descriptor = lookupDescriptor(effectId);
  const category = unifiedEffectCategoryOf(effectId);
  if (descriptor !== undefined && category !== undefined) {
    return Object.freeze({
      status: 'registered',
      effectId,
      category,
      descriptor,
    });
  }
  const readableLabel = effectId
    .replace(/[-_]+/g, ' ')
    .trim()
    .replace(/\b\w/g, (ch) => ch.toUpperCase());
  return Object.freeze({
    status: 'legacy-unregistered',
    effectId,
    displayLabel: readableLabel.length > 0 ? `${readableLabel} (Legacy)` : 'Legacy Effect',
    preservedForProjectReadability: true,
  });
}

export interface UnifiedEffectSearchResult {
  readonly items: readonly {
    readonly descriptor: EffectDescriptor;
    readonly category: UnifiedEffectCategory;
  }[];
  /** Always false: unified search never redirects between separate Effects and Filters panels. */
  readonly redirectedToLegacyPanel: false;
}

/**
 * Searches all 37 merged effects/filters directly in one catalog with zero cross-panel
 * redirection. Active query searches across all 6 categories (or within Favorites when selected).
 */
export function searchUnifiedEffectsCatalog(input: {
  readonly descriptors: readonly EffectDescriptor[];
  readonly category: UnifiedEffectCategoryId | 'all' | 'favorites';
  readonly query: string;
  readonly favorites?: ReadonlySet<string>;
}): UnifiedEffectSearchResult {
  const byId = new Map(input.descriptors.map((descriptor) => [descriptor.id, descriptor]));
  const needle = input.query.trim();
  const candidates: {
    readonly descriptor: EffectDescriptor;
    readonly category: UnifiedEffectCategory;
  }[] = [];

  for (const cat of UNIFIED_EFFECT_CATEGORIES) {
    if (
      needle.length === 0 &&
      input.category !== 'all' &&
      input.category !== 'favorites' &&
      cat.id !== input.category
    ) {
      continue;
    }
    for (const id of cat.effectIds) {
      if (input.category === 'favorites' && input.favorites?.has(id) !== true) continue;
      const descriptor = byId.get(id);
      if (descriptor === undefined) continue;
      if (!matchesLibraryQuery(descriptor, needle)) continue;
      candidates.push(Object.freeze({ descriptor, category: cat }));
    }
  }

  return Object.freeze({
    items: Object.freeze(candidates),
    redirectedToLegacyPanel: false,
  });
}
