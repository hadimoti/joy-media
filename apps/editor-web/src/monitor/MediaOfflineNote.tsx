interface OfflineProps {
  readonly name?: string | undefined;
  readonly missingCount?: number | undefined;
  readonly onReview?: (() => void) | undefined;
}

/** Keep recovery reachable when a missing project font also obscures the picture. */
export function MonitorFeedback({
  fontUnavailable,
  ...media
}: OfflineProps & { readonly fontUnavailable: boolean }) {
  const offline =
    media.name !== undefined || (media.missingCount ?? 0) > 0 ? (
      <MediaOfflineNote {...media} />
    ) : null;
  if (!fontUnavailable) return offline;
  return (
    <div className="monitor-feedback">
      <div className="monitor-font-unavailable" role="status">
        Project font unavailable. Save the project or restore its font to preview this title.
      </div>
      {offline}
    </div>
  );
}

/** Keep the picture and handles usable outside the media recovery button. */
export function MediaOfflineNote({ name, missingCount = 0, onReview }: OfflineProps) {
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
