export interface Searchable3dModelLike {
  readonly id: string;
  readonly category: string;
  readonly subcategory?: string;
  readonly pack?: string;
  readonly title: string;
  readonly relativePath: string;
  readonly bytes: number;
  readonly source?: string;
  readonly tags?: readonly string[];
}

export interface Indexed3dModel<T extends Searchable3dModelLike> {
  readonly model: T;
  readonly displayTitle: string;
  readonly searchable: string;
}

/**
 * Precompute normalized searchable strings and display titles once per `models3d`
 * load so per-keystroke filtering never rebuilds NFC-normalized strings across
 * 14,000+ models.
 */
export function buildIndexed3dModels<T extends Searchable3dModelLike>(
  models: readonly T[],
  formatDisplayTitle: (model: T) => string,
): readonly Indexed3dModel<T>[] {
  return models.map((model) => {
    const displayTitle = formatDisplayTitle(model);
    const searchable =
      `${displayTitle} ${model.title} ${model.relativePath} ${model.category} ${model.subcategory ?? ''} ${model.pack ?? ''} ${model.source ?? ''} ${(model.tags ?? []).join(' ')}`
        .normalize('NFC')
        .toLocaleLowerCase();
    return { model, displayTitle, searchable };
  });
}

/**
 * Filter and sort pre-indexed 3D models with exact behavioral parity to the
 * legacy per-keystroke scan (NFC normalization, multi-term AND, size/tags sort).
 */
export function filterIndexed3dModels<T extends Searchable3dModelLike>(
  indexed: readonly Indexed3dModel<T>[],
  category3d: string,
  query: string,
  sort: string,
): T[] {
  const searchTerms = query
    .normalize('NFC')
    .trim()
    .toLocaleLowerCase()
    .split(/\s+/)
    .filter(Boolean);
  const matched: Indexed3dModel<T>[] = [];
  for (let i = 0; i < indexed.length; i += 1) {
    const item = indexed[i]!;
    if (category3d !== 'all' && item.model.category !== category3d) continue;
    if (searchTerms.length > 0) {
      let allMatched = true;
      for (let t = 0; t < searchTerms.length; t += 1) {
        if (!item.searchable.includes(searchTerms[t]!)) {
          allMatched = false;
          break;
        }
      }
      if (!allMatched) continue;
    }
    matched.push(item);
  }
  if (sort === 'size') {
    matched.sort((a, b) => b.model.bytes - a.model.bytes);
  } else if (sort === 'tags') {
    matched.sort(
      (a, b) =>
        a.model.category.localeCompare(b.model.category) ||
        a.displayTitle.localeCompare(b.displayTitle),
    );
  }
  return matched.map((item) => item.model);
}
