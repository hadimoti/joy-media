import { useEffect } from 'react';

export interface DroppedImportProgressScope {
  readonly projectId: string;
  readonly conversationId: string;
  readonly draftEpoch: number;
}

export interface DroppedImportProgressState {
  readonly fileName: string;
  readonly current: number;
  readonly total: number;
  readonly percentage: number;
  readonly cancelling: boolean;
  readonly scope?: DroppedImportProgressScope;
}

export function DroppedImportProgress({
  progress,
  onCancel,
}: {
  readonly progress: DroppedImportProgressState;
  readonly onCancel: () => void;
}) {
  const percentage = Math.min(100, Math.max(0, progress.percentage));
  useEffect(() => {
    if (progress.cancelling) return undefined;
    const onWindowKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.key !== 'Escape') return;
      event.preventDefault();
      onCancel();
    };
    window.addEventListener('keydown', onWindowKeyDown);
    return () => window.removeEventListener('keydown', onWindowKeyDown);
  }, [onCancel, progress.cancelling]);
  return (
    <div
      className="dropped-import-progress"
      role="status"
      aria-live="polite"
      data-project-id={progress.scope?.projectId}
      data-conversation-id={progress.scope?.conversationId}
      data-draft-epoch={progress.scope?.draftEpoch}
      onKeyDown={(event) => {
        if (event.key === 'Escape' && !progress.cancelling) {
          event.preventDefault();
          onCancel();
        }
      }}
    >
      <span className="dropped-import-progress-name" dir="auto" title={progress.fileName}>
        {progress.fileName}
      </span>
      <span className="dropped-import-progress-count">
        {progress.current} of {progress.total} · {percentage}%
      </span>
      <progress
        aria-label={`Import progress for ${progress.fileName}`}
        max={100}
        value={percentage}
      />
      <button type="button" onClick={onCancel} disabled={progress.cancelling}>
        {progress.cancelling ? 'Cancelling…' : 'Cancel'}
      </button>
    </div>
  );
}
