import './media-catalog-layout.css';

export type MediaCatalogViewMode = 'grid' | 'list';
export type MediaCardKind = 'video' | 'image' | 'audio' | '3d' | 'html-scene';

export interface MediaCatalogCardItem {
  readonly itemKey: string;
  readonly assetId: string;
  readonly kind: MediaCardKind;
  readonly displayName: string;
  readonly durationUs?: number;
  readonly thumbnailUrl?: string;
  /** True strictly when real alpha transparency is verified on the source media. */
  readonly hasAlpha?: boolean;
  readonly offline?: boolean;
  readonly selected?: boolean;
}

export interface BoundedMediaWindow {
  readonly startIndex: number;
  readonly endIndex: number;
  readonly totalHeightPx: number;
  readonly offsetTopPx: number;
}

/**
 * Computes responsive 1/2/3-column matte grid count from actual container width.
 */
export function computeMediaGridColumns(containerWidthPx: number): 1 | 2 | 3 {
  if (!Number.isFinite(containerWidthPx) || containerWidthPx < 300) return 1;
  if (containerWidthPx < 480) return 2;
  return 3;
}

/**
 * Bounds mounted cards/rows for large personal catalogs with zero trailing dead scrollbar space.
 */
export function computeBoundedMediaWindow(options: {
  readonly itemCount: number;
  readonly columns: number;
  readonly rowHeightPx: number;
  readonly scrollTopPx: number;
  readonly viewportHeightPx: number;
  readonly overscanRows?: number;
}): BoundedMediaWindow {
  const { itemCount, columns, rowHeightPx, scrollTopPx, viewportHeightPx } = options;
  const cols = Math.max(1, Math.floor(columns));
  const rowH = Math.max(1, rowHeightPx);
  const overscan = Math.max(0, Math.floor(options.overscanRows ?? 2));
  if (itemCount <= 0) {
    return { startIndex: 0, endIndex: 0, totalHeightPx: 0, offsetTopPx: 0 };
  }
  const totalRows = Math.ceil(itemCount / cols);
  const totalHeightPx = totalRows * rowH;
  const firstVisibleRow = Math.max(0, Math.floor(Math.max(0, scrollTopPx) / rowH) - overscan);
  const visibleRowCount = Math.ceil(Math.max(rowH, viewportHeightPx) / rowH) + overscan * 2;
  const endRow = Math.min(totalRows, firstVisibleRow + visibleRowCount);
  return {
    startIndex: firstVisibleRow * cols,
    endIndex: Math.min(itemCount, endRow * cols),
    totalHeightPx,
    offsetTopPx: firstVisibleRow * rowH,
  };
}

export function formatMediaDuration(durationUs: number | undefined): string | undefined {
  if (durationUs === undefined || !Number.isFinite(durationUs) || durationUs <= 0) return undefined;
  const totalSec = Math.max(0, Math.round(durationUs / 1_000_000));
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  return `${mins}:${String(secs).padStart(2, '0')}`;
}

export interface MediaCatalogGridProps {
  readonly items: readonly MediaCatalogCardItem[];
  readonly viewMode: MediaCatalogViewMode;
  readonly containerWidthPx: number;
  readonly bulkSelectActive?: boolean;
  readonly onToggleSelect: (itemKey: string) => void;
  readonly onAdd: (itemKey: string) => void;
}

/**
 * Matte Media card and list layouts (1B-05):
 * - Responsive 1/2/3-column matte 16:9 visual cards while preserving the verified 5:4 audio preview ratio.
 * - Cover fit for opaque photos/video; contain + checkerboard strictly for real alpha assets (`hasAlpha: true`).
 * - Persistent bulk selection ticks, readable names/durations/offline badge, non-shifting overlay actions.
 */
export function MediaCatalogGrid({
  items,
  viewMode,
  containerWidthPx,
  bulkSelectActive = false,
  onToggleSelect,
  onAdd,
}: MediaCatalogGridProps) {
  const columns = viewMode === 'list' ? 1 : computeMediaGridColumns(containerWidthPx);

  return (
    <div
      className={`media-catalog-surface media-catalog-surface--${viewMode}`}
      data-media-view-mode={viewMode}
      data-media-columns={columns}
      style={
        viewMode === 'grid'
          ? { gridTemplateColumns: `repeat(${columns}, minmax(0, 1fr))` }
          : undefined
      }
      role="list"
      aria-label="Media catalog"
    >
      {items.map((item) => {
        const durationText = formatMediaDuration(item.durationUs);
        const isAlpha = item.hasAlpha === true;
        const isAudio = item.kind === 'audio';
        const showTick = bulkSelectActive || item.selected === true;
        return (
          <div
            key={item.itemKey}
            role="listitem"
            className={`media-matte-card media-matte-card--${viewMode}${item.selected ? ' is-selected' : ''}${item.offline ? ' is-offline' : ''}`}
            data-item-key={item.itemKey}
            data-media-kind={item.kind}
            data-has-alpha={isAlpha ? 'true' : 'false'}
            data-offline={item.offline ? 'true' : 'false'}
          >
            <div
              className={`media-matte-preview${isAudio ? ' media-matte-preview--audio-5-4' : ''}${isAlpha ? ' has-alpha-checkerboard' : ''}`}
              data-preview-aspect={isAudio ? '5:4' : '16:9'}
            >
              {item.thumbnailUrl !== undefined && !isAudio ? (
                <img
                  src={item.thumbnailUrl}
                  alt={item.displayName}
                  className={isAlpha ? 'media-matte-img--contain' : 'media-matte-img--cover'}
                  data-object-fit={isAlpha ? 'contain' : 'cover'}
                />
              ) : (
                <div className="media-matte-placeholder" aria-hidden="true">
                  {isAudio ? 'Audio' : item.kind.toUpperCase()}
                </div>
              )}

              {showTick && (
                <button
                  type="button"
                  className="media-matte-select-tick"
                  aria-label={`Select ${item.displayName}`}
                  aria-pressed={item.selected === true}
                  onClick={() => onToggleSelect(item.itemKey)}
                >
                  {item.selected === true ? '✓' : ''}
                </button>
              )}

              {durationText !== undefined && (
                <span className="media-matte-duration" data-media-duration="true">
                  {durationText}
                </span>
              )}

              {item.offline === true && (
                <span className="media-matte-offline-badge" data-media-offline-badge="true">
                  Offline
                </span>
              )}

              <div className="media-matte-actions-overlay">
                <button
                  type="button"
                  className="media-matte-add-btn"
                  aria-label={`Add ${item.displayName} to timeline`}
                  disabled={item.offline === true}
                  onClick={() => onAdd(item.itemKey)}
                >
                  +
                </button>
              </div>
            </div>

            <div className="media-matte-meta">
              <span className="media-matte-name" dir="auto" title={item.displayName}>
                {item.displayName}
              </span>
              {viewMode === 'list' && durationText !== undefined && (
                <span className="media-matte-list-duration">{durationText}</span>
              )}
            </div>
          </div>
        );
      })}
    </div>
  );
}
