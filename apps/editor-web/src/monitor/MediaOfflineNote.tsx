/** Keep the picture and handles usable outside the media recovery button. */
export function MediaOfflineNote({
  name,
  missingCount = 0,
  onReview,
}: {
  readonly name?: string | undefined;
  readonly missingCount?: number | undefined;
  readonly onReview?: (() => void) | undefined;
}) {
  return (
    <div className="monitor-media-offline" data-monitor-media-offline="">
      <div className="monitor-media-offline-status" role="status">
        <strong>
          {name === undefined
            ? `${missingCount} ${missingCount === 1 ? 'asset' : 'assets'} offline`
            : 'Media offline'}
        </strong>
        {name !== undefined && <span dir="ltr">{name}</span>}
      </div>
      {onReview !== undefined && (
        <button type="button" onClick={onReview}>
          Review missing media
        </button>
      )}
    </div>
  );
}
