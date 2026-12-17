/**
 * Effects browser panel — registry-driven catalog with search, categories,
 * favorites, and typed drag-and-drop. Dispatches effect commands through
 * EditorSession for undo/redo support.
 *
 * Every item lives in exactly one panel (T-V06): the twenty doubles that used
 * to sit in both the Filters and the Effects panel have one home each, and the
 * five that draw over the picture moved to Effects. See `library-homes.ts`.
 */

import { useState, useMemo, useCallback, useContext, useEffect, useId } from 'react';
import type { JoyProjectV1 } from '@joy-media/project-schema';
import { effectRegistry, registerBuiltins, type EffectDescriptor } from '@joy-media/visual-effects';
import { beginEditorPointerDrag } from './editor-pointer-dnd.js';
import { LibraryCard } from './LibraryCard.js';
import { LibraryRail, libraryTabPanelProps } from './LibraryRail.js';
import { PanelShell } from './PanelShell.js';
import { panelTabIconUrl } from './panel-tab-icons.js';
import { BoltIcon, LayersIcon, StarIcon, WarningIcon } from './icons.js';
import { effectCategoryIconUrl } from './effect-category-icons.js';
import { EditorPanelContext } from './editor-panel-context.js';
import { EffectPreviewMedia } from './EffectPreviewMedia.js';
import { readEffectFavorites, toggleEffectFavorite } from './effect-favorites.js';
import {
  allLibraryEffectIds,
  EFFECT_CATEGORIES,
  EFFECT_LIBRARY,
  effectEffectIds,
  filterEffectIds,
  matchesLibraryQuery,
  UNIFIED_EFFECT_CATEGORIES,
  UNIFIED_EFFECT_LIBRARY,
  unifiedEffectIds,
} from './library-homes.js';
import {
  librarySearch,
  pointLibraryAt,
  setLibraryQuery,
  useLibrarySearch,
} from './library-search.js';
import './library-panels.css';

/** The panel opens on Colour & Light, its first group. */
const DEFAULT_EFFECT_CATEGORY = 'colour-light';

const CATEGORIES: readonly { readonly id: string; readonly label: string }[] = [
  { id: 'favorites', label: 'Favorites' },
  ...EFFECT_CATEGORIES.map((category) => ({ id: category.id, label: category.label })),
];

const UNIFIED_CATEGORIES: readonly { readonly id: string; readonly label: string }[] = [
  { id: 'all', label: 'All' },
  { id: 'favorites', label: 'Favorites' },
  ...UNIFIED_EFFECT_CATEGORIES.map((category) => ({ id: category.id, label: category.label })),
];

function descriptorsFor(ids: readonly string[]): readonly EffectDescriptor[] {
  return ids.flatMap((id) => {
    const descriptor = effectRegistry.getEffect(id);
    return descriptor === undefined ? [] : [descriptor];
  });
}

function effectsInCategory(
  categoryId: string,
  favorites: ReadonlySet<string>,
  unified = false,
): readonly EffectDescriptor[] {
  if (unified) {
    if (categoryId === 'all') return descriptorsFor(unifiedEffectIds());
    if (categoryId === 'favorites')
      return descriptorsFor(unifiedEffectIds().filter((id) => favorites.has(id)));
    return descriptorsFor(
      UNIFIED_EFFECT_LIBRARY[categoryId as keyof typeof UNIFIED_EFFECT_LIBRARY] ?? [],
    );
  }
  if (categoryId === 'favorites')
    return descriptorsFor(effectEffectIds().filter((id) => favorites.has(id)));
  return descriptorsFor(EFFECT_LIBRARY[categoryId] ?? []);
}

interface EffectsPanelProps {
  readonly project: JoyProjectV1;
  readonly objectId: string | undefined;
  /** Catalog previews stay live even when this is false. */
  readonly canApplyEffects: boolean;
  readonly onDispatch: (transaction: {
    readonly type: 'effect.add';
    readonly payload: {
      readonly objectId: string;
      readonly effectId: string;
      readonly params?: Readonly<Record<string, unknown>>;
      readonly index?: number;
    };
  }) => void;
  readonly showToast: (message: string, kind: 'info' | 'success' | 'error') => void;
  readonly onCreateEffectLayer?: () => void;
  /** 2B-04/05/07: Unified 37-effect catalog (merges Effects + Filters, zero cross-tab redirects). */
  readonly unified?: boolean;
  /** 2B-06: Shared adjustment-layer insertion command. */
  readonly onCreateAdjustmentLayer?: () => void;
  /** 2B-05: Direct Inspector handoff after applying an effect. */
  readonly onOpenInspectorEffect?: (effectId: string) => void;
}

export function EffectsPanel({
  project: _project,
  objectId,
  canApplyEffects,
  onDispatch,
  showToast,
  onCreateEffectLayer,
  unified = false,
  onCreateAdjustmentLayer,
  onOpenInspectorEffect,
}: EffectsPanelProps) {
  const editorContext = useContext(EditorPanelContext);
  const storage = editorContext?.storage;
  const { query, linkedId, linkedPanel, linkToken } = useLibrarySearch();
  const railPanelId = useId();
  const activeCategories = unified ? UNIFIED_CATEGORIES : CATEGORIES;
  const defaultCategory = unified ? 'all' : DEFAULT_EFFECT_CATEGORY;
  const [category, setCategory] = useState(defaultCategory);
  const [favorites, setFavorites] = useState<Set<string>>(new Set());
  const [builtinsReady, setBuiltinsReady] = useState(false);

  useEffect(() => {
    registerBuiltins();
    setBuiltinsReady(true);
  }, []);

  // Favourites belong to the item, so they are read from the shared list the
  // Filters panel writes. A favourite for an item that moved panels is still
  // that item: its registry id did not change.
  useEffect(() => {
    if (storage !== undefined) setFavorites(readEffectFavorites(storage, allLibraryEffectIds()));
  }, [storage]);

  // A link from the Filters panel opens this one: leave the Favorites view, so the
  // item the link points at is in the list (the search then applies to every effect).
  useEffect(() => {
    if (linkedPanel === 'effects' && linkToken !== undefined) setCategory(defaultCategory);
  }, [defaultCategory, linkedPanel, linkToken]);

  const searching = query.trim().length > 0;

  const filtered = useMemo(() => {
    if (!builtinsReady) return [];
    const scope = unified
      ? category === 'favorites'
        ? unifiedEffectIds().filter((id) => favorites.has(id))
        : searching || category === 'all'
          ? unifiedEffectIds()
          : (UNIFIED_EFFECT_LIBRARY[category as keyof typeof UNIFIED_EFFECT_LIBRARY] ?? [])
      : category === 'favorites'
        ? effectEffectIds().filter((id) => favorites.has(id))
        : searching
          ? effectEffectIds()
          : (EFFECT_LIBRARY[category] ?? []);
    const descriptors = descriptorsFor(scope);
    return searching
      ? descriptors.filter((descriptor) => matchesLibraryQuery(descriptor, query))
      : descriptors;
  }, [builtinsReady, category, favorites, query, searching, unified]);

  // The other panel's matches: suppressed in unified mode (2B-07: zero cross-tab redirects).
  const alsoInFilters = useMemo(() => {
    if (unified || !searching) return [];
    return descriptorsFor(filterEffectIds()).filter((descriptor) =>
      matchesLibraryQuery(descriptor, query),
    );
  }, [query, searching, unified]);

  const categoryCounts = useMemo(() => {
    const counts: Record<string, number> = {};
    if (!builtinsReady) return counts;
    for (const entry of activeCategories) {
      counts[entry.id] = effectsInCategory(entry.id, favorites, unified).length;
    }
    return counts;
  }, [activeCategories, builtinsReady, favorites, unified]);

  const toggleFavorite = useCallback(
    (effectId: string) => {
      setFavorites(toggleEffectFavorite(storage, favorites, effectId));
    },
    [favorites, storage],
  );

  const openInFilters = useCallback(
    (effectId: string) => {
      pointLibraryAt(effectId, 'filters');
      editorContext?.onEnhanceToolChange('filters');
    },
    [editorContext],
  );

  const handleAdd = useCallback(
    (effectId: string): boolean => {
      if (!canApplyEffects || !objectId) {
        showToast('Select one video clip to apply effects.', 'info');
        return false;
      }
      const descriptor = effectRegistry.getEffect(effectId);
      if (!descriptor) return false;
      const defaults: Record<string, unknown> = {};
      for (const p of descriptor.params) {
        defaults[p.key] = p.defaultValue;
      }
      onDispatch({
        type: 'effect.add' as const,
        payload: { objectId, effectId, params: defaults },
      });
      return true;
    },
    [canApplyEffects, objectId, onDispatch, showToast],
  );

  const emptyHint =
    category === 'favorites' && favorites.size === 0
      ? 'No effects in favorites yet.'
      : 'No effects match your search.';

  return (
    <PanelShell
      title="Effects"
      iconUrl={panelTabIconUrl('effects')}
      className="effects-panel library-panel"
      actions={
        <>
          {onCreateAdjustmentLayer !== undefined && (
            <button
              type="button"
              className="button-secondary button-sm"
              aria-label="Add Adjustment Layer"
              title="Add Adjustment Layer"
              data-testid="effects-add-adjustment-layer"
              onClick={onCreateAdjustmentLayer}
            >
              Adjust Layer
            </button>
          )}
          <button
            type="button"
            className="icon-button"
            aria-label="Add Effects layer"
            title="Add a parented Effects layer"
            disabled={onCreateEffectLayer === undefined}
            onClick={onCreateEffectLayer}
          >
            <LayersIcon />
          </button>
        </>
      }
      search={{
        inline: true,
        value: query,
        onChange: (next) => setLibraryQuery(next, librarySearch),
        placeholder: 'Search effects…',
      }}
    >
      {query.trim().length > 0 && (
        <p className="library-search-note">Searching for “{query.trim()}”</p>
      )}
      <div
        className="effects-panel-content library-browser"
        data-testid="enhance-effects-panel"
        data-unified-catalog={unified ? 'true' : 'false'}
      >
        <LibraryRail
          label="Effect categories"
          panelId={railPanelId}
          selectedId={category}
          onSelect={setCategory}
          items={activeCategories.map((entry) => {
            const iconUrl =
              entry.id === 'favorites' || entry.id === 'all'
                ? undefined
                : effectCategoryIconUrl(entry.id);
            return {
              id: entry.id,
              label: entry.label,
              icon:
                entry.id === 'favorites' ? (
                  <StarIcon />
                ) : entry.id === 'all' ? (
                  <LayersIcon />
                ) : undefined,
              ...(iconUrl === undefined ? {} : { iconUrl }),
              count: categoryCounts[entry.id] ?? 0,
            };
          })}
        />
        <div
          className="effects-panel-main library-browser-main"
          {...libraryTabPanelProps(railPanelId, category)}
        >
          <div
            className={`effects-grid library-card-grid${filtered.length === 0 ? ' is-empty' : ''}`}
          >
            {filtered.length === 0 ? (
              <p className="empty-hint">{emptyHint}</p>
            ) : (
              filtered.map((desc) => (
                <EffectCard
                  key={desc.id}
                  descriptor={desc}
                  isFavorite={favorites.has(desc.id)}
                  canApply={canApplyEffects}
                  linked={linkedId === desc.id}
                  hideCornerActions={unified}
                  onAdd={() => {
                    if (handleAdd(desc.id)) {
                      onOpenInspectorEffect?.(desc.id);
                    }
                  }}
                  onToggleFavorite={() => toggleFavorite(desc.id)}
                />
              ))
            )}
          </div>
          {alsoInFilters.length > 0 && (
            <p className="library-also">
              <span>Also in Filters:</span>
              {alsoInFilters.map((descriptor) => (
                <button
                  key={descriptor.id}
                  type="button"
                  className="library-also-link"
                  onClick={() => openInFilters(descriptor.id)}
                >
                  {descriptor.label}
                </button>
              ))}
            </p>
          )}
        </div>
      </div>
    </PanelShell>
  );
}

function EffectCard({
  descriptor,
  isFavorite,
  canApply,
  linked,
  hideCornerActions = false,
  onAdd,
  onToggleFavorite,
}: {
  readonly descriptor: EffectDescriptor;
  readonly isFavorite: boolean;
  readonly canApply: boolean;
  readonly linked: boolean;
  readonly hideCornerActions?: boolean;
  readonly onAdd: () => void;
  readonly onToggleFavorite: () => void;
}) {
  const unavailableReasonId = `effect-unavailable-${descriptor.id}`;
  const unavailableReason = canApply
    ? undefined
    : 'Select a video clip to apply this effect, or drag it onto a timeline clip.';
  const weightLabel =
    descriptor.cost === 'high' ? 'Very heavy' : descriptor.cost === 'medium' ? 'Heavy' : undefined;

  return (
    <LibraryCard
      id={descriptor.id}
      name={descriptor.label}
      description={descriptor.description ?? descriptor.category}
      preview={<EffectPreviewMedia effectId={descriptor.id} label={descriptor.label} />}
      isFavorite={isFavorite}
      onToggleFavorite={onToggleFavorite}
      onAdd={onAdd}
      addAriaLabel={`Add ${descriptor.label}`}
      hideActions={hideCornerActions}
      disabled={!canApply}
      {...(unavailableReason === undefined ? {} : { disabledTitle: unavailableReason })}
      active={false}
      linked={linked}
      className="effect-card"
      title={`${descriptor.label}${descriptor.description ? ` — ${descriptor.description}` : ''} (Cost: ${descriptor.cost}). Drag onto a timeline clip or the Monitor.${unavailableReason === undefined ? '' : ` ${unavailableReason}`}`}
      {...(unavailableReason === undefined ? {} : { ariaDescribedBy: unavailableReasonId })}
      ariaKeyShortcuts="Enter Space"
      {...(hideCornerActions && canApply ? { onClick: onAdd } : {})}
      onPointerDown={(event) => {
        beginEditorPointerDrag(event.nativeEvent, event.currentTarget, {
          kind: 'effect',
          effectId: descriptor.id,
        });
      }}
      {...(canApply ? { onDoubleClick: onAdd } : {})}
      onKeyDown={(event) => {
        if (event.target !== event.currentTarget) return;
        if (event.key !== 'Enter' && event.key !== ' ') return;
        event.preventDefault();
        onAdd();
      }}
      badges={
        <>
          {weightLabel !== undefined && (
            <span
              className="library-card-badge library-card-weight-badge"
              data-cost={descriptor.cost}
              title="May slow the preview on long clips"
            >
              {weightLabel === 'Very heavy' ? <WarningIcon /> : <BoltIcon />}
              <span>{weightLabel}</span>
            </span>
          )}
          {!descriptor.backend.pixiPreview && (
            <span
              className="library-card-badge library-card-preview-only"
              title="Preview may differ from export"
            >
              Preview only
            </span>
          )}
        </>
      }
      status={
        unavailableReason === undefined ? undefined : (
          <>
            <span id={unavailableReasonId} className="sr-only">
              {unavailableReason}
            </span>
          </>
        )
      }
    />
  );
}
