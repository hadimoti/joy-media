import { useMemo, useState } from 'react';
import {
  PanelPillStrip,
  PanelToolbar,
  SingleScrollShell,
  type PanelPillItem,
} from './components/PanelToolbar.js';
import { CONTENT_TEMPLATES } from './content-template-catalog.js';
import { FIRST_PARTY_SCENES } from '@joy-media/html-scene-runtime/first-party';
import { StarFilledIcon, StarIcon } from './icons.js';
import './TemplatesBrowser.css';

export interface TemplatesBrowserEntry {
  readonly id: string;
  readonly sceneId: string;
  readonly title: string;
  readonly category: string;
  readonly isUserSaved?: boolean;
  readonly thumbUrl?: string;
}

export interface TemplateDirectInsertReceipt {
  readonly templateId: string;
  readonly insertedTimelineItemId: string;
  readonly inspectorRoute: 'inspector.text-content' | 'inspector.scene';
  readonly undoRemovesOnlyInsertion: true;
  readonly skippedBlockingConfirm: true;
}

export interface TemplatesBrowserProps {
  readonly userTemplates?: readonly TemplatesBrowserEntry[];
  readonly favoriteIds?: ReadonlySet<string>;
  readonly onDirectInsert: (entry: TemplatesBrowserEntry) => TemplateDirectInsertReceipt | void;
  readonly onToggleFavorite?: (templateId: string) => void;
  readonly onSaveCopy?: (entry: TemplatesBrowserEntry) => void;
  readonly onDeleteUserTemplate?: (templateId: string) => void;
}

const SCENE_CATEGORY_BY_ID = new Map<string, string>(
  CONTENT_TEMPLATES.flatMap((tpl) =>
    tpl.actions.flatMap((action) =>
      action.kind === 'html-scene' ? ([[action.sceneId, tpl.category]] as const) : [],
    ),
  ),
);

/** Canonical scene catalog entries derived directly from `FIRST_PARTY_SCENES`. */
export function buildCanonicalTemplateEntries(): readonly TemplatesBrowserEntry[] {
  return FIRST_PARTY_SCENES.map((pkg) => ({
    id: pkg.id,
    sceneId: pkg.id,
    title: pkg.name,
    category: SCENE_CATEGORY_BY_ID.get(pkg.id) ?? 'Templates',
    isUserSaved: false,
  }));
}

/**
 * Single Templates browser and direct insertion UI (1B-08):
 * - One canonical `FIRST_PARTY_SCENES` browser with shared toolbar + horizontal category pills.
 * - Zero nested `LibraryRail`, zero duplicate category badges, zero blocking Add confirmation.
 * - Edge-to-edge 16:9 still/hover cards with keyboard-reachable Add/Favorite/Save/Delete actions.
 */
export function TemplatesBrowser({
  userTemplates = [],
  favoriteIds = new Set<string>(),
  onDirectInsert,
  onToggleFavorite,
  onSaveCopy,
  onDeleteUserTemplate,
}: TemplatesBrowserProps) {
  const [query, setQuery] = useState('');
  const [activeCategory, setActiveCategory] = useState<string>('all');
  const [favoritesOnly, setFavoritesOnly] = useState(false);
  const [hoveredId, setHoveredId] = useState<string | undefined>(undefined);

  const allEntries = useMemo<readonly TemplatesBrowserEntry[]>(
    () => [...buildCanonicalTemplateEntries(), ...userTemplates],
    [userTemplates],
  );

  const categoryPills = useMemo<readonly PanelPillItem[]>(() => {
    const counts = new Map<string, number>();
    for (const entry of allEntries) {
      counts.set(entry.category, (counts.get(entry.category) ?? 0) + 1);
    }
    const pills: PanelPillItem[] = [{ id: 'all', label: 'All', count: allEntries.length }];
    for (const [category, count] of counts) {
      pills.push({ id: category, label: category, count });
    }
    return pills;
  }, [allEntries]);

  const visibleEntries = useMemo(() => {
    const q = query.trim().toLowerCase();
    return allEntries.filter((entry) => {
      if (favoritesOnly && !favoriteIds.has(entry.id)) return false;
      if (activeCategory !== 'all' && entry.category !== activeCategory) return false;
      if (q.length > 0 && !entry.title.toLowerCase().includes(q) && !entry.category.toLowerCase().includes(q)) {
        return false;
      }
      return true;
    });
  }, [activeCategory, allEntries, favoriteIds, favoritesOnly, query]);

  const header = (
    <div className="templates-browser-header">
      <PanelToolbar className="templates-browser-toolbar">
        <input
          type="search"
          className="templates-browser-search"
          aria-label="Search templates"
          placeholder="Search templates..."
          value={query}
          onChange={(event) => setQuery(event.target.value)}
        />
        <button
          type="button"
          className="templates-browser-fav-toggle"
          aria-label="Filter favorite templates"
          title="Filter favorite templates"
          aria-pressed={favoritesOnly}
          onClick={() => setFavoritesOnly((prev) => !prev)}
        >
          {favoritesOnly ? <StarFilledIcon /> : <StarIcon />}
        </button>
      </PanelToolbar>
      <PanelPillStrip
        ariaLabel="Template categories"
        items={categoryPills}
        activeId={activeCategory}
        onSelect={setActiveCategory}
      />
    </div>
  );

  return (
    <SingleScrollShell
      className="templates-browser"
      viewportClassName="templates-browser-viewport"
      header={header}
    >
      <div className="templates-browser-grid" data-templates-browser="canonical">
        {visibleEntries.map((entry) => {
          const isFav = favoriteIds.has(entry.id);
          const isHovering = hoveredId === entry.id;
          return (
            <div
              key={entry.id}
              className="templates-browser-card"
              data-template-id={entry.id}
              data-scene-id={entry.sceneId}
              data-hover-preview={isHovering ? 'live' : 'still'}
              onMouseEnter={() => setHoveredId(entry.id)}
              onMouseLeave={() => setHoveredId((curr) => (curr === entry.id ? undefined : curr))}
            >
              <button
                type="button"
                className="templates-browser-preview-btn"
                aria-label={`Insert ${entry.title}`}
                data-preview-aspect="16:9"
                onClick={() => onDirectInsert(entry)}
              >
                {entry.thumbUrl !== undefined ? (
                  <img
                    src={entry.thumbUrl}
                    alt={entry.title}
                    className="templates-browser-thumb"
                  />
                ) : (
                  <span className="templates-browser-thumb-placeholder" aria-hidden="true">
                    {entry.title}
                  </span>
                )}
              </button>

              <div className="templates-browser-card-footer">
                <span className="templates-browser-card-title" dir="auto" title={entry.title}>
                  {entry.title}
                </span>
                <div className="templates-browser-card-actions">
                  <button
                    type="button"
                    className="templates-browser-action-btn"
                    aria-label={`Add ${entry.title}`}
                    onClick={() => onDirectInsert(entry)}
                  >
                    +
                  </button>
                  {onToggleFavorite !== undefined && (
                    <button
                      type="button"
                      className="templates-browser-action-btn"
                      aria-label={isFav ? `Unfavorite ${entry.title}` : `Favorite ${entry.title}`}
                      title={isFav ? `Unfavorite ${entry.title}` : `Favorite ${entry.title}`}
                      aria-pressed={isFav}
                      onClick={() => onToggleFavorite(entry.id)}
                    >
                      {isFav ? <StarFilledIcon /> : <StarIcon />}
                    </button>
                  )}
                  {onSaveCopy !== undefined && (
                    <button
                      type="button"
                      className="templates-browser-action-btn"
                      aria-label={`Save ${entry.title} copy`}
                      onClick={() => onSaveCopy(entry)}
                    >
                      Save
                    </button>
                  )}
                  {entry.isUserSaved === true && onDeleteUserTemplate !== undefined && (
                    <button
                      type="button"
                      className="templates-browser-action-btn"
                      aria-label={`Delete ${entry.title}`}
                      onClick={() => onDeleteUserTemplate(entry.id)}
                    >
                      Del
                    </button>
                  )}
                </div>
              </div>
            </div>
          );
        })}
      </div>
    </SingleScrollShell>
  );
}
