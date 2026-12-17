import React from 'react';
import './GenerationJobRecoveryBar.css';

export type GenerationJobUiPhase =
  | 'queued'
  | 'submitting'
  | 'uncertain-send'
  | 'polling'
  | 'downloading'
  | 'importing'
  | 'completed'
  | 'cancelled'
  | 'failed';

export interface GenerationJobRecoveryView {
  readonly durableJobId: string;
  readonly label: string;
  readonly phase: GenerationJobUiPhase;
  /** Unknown progress stays strictly undefined (phase-only; never fabricated percentage). */
  readonly progressPercent?: number | undefined;
  /** Verified opaque Library asset ID; completion UI requires this to be present. */
  readonly libraryAssetId?: string | undefined;
  readonly canCancel: boolean;
  readonly canStopTracking: boolean;
  readonly canRetryDownload: boolean;
  readonly safeError?: string | undefined;
}

export interface GenerationJobRecoveryBarProps {
  readonly job: GenerationJobRecoveryView;
  readonly onCancelJob: (durableJobId: string) => void;
  readonly onStopTracking: (durableJobId: string) => void;
  readonly onRetryDownload: (durableJobId: string) => void;
  readonly onRevealInLibrary: (libraryAssetId: string) => void;
  readonly onPlaceOnTimeline?: ((libraryAssetId: string) => void) | undefined;
}

/**
 * Shared persistent generation job recovery controls for Jobs and JOYCode transcript (PA-U-03 / PA-U-04).
 *
 * - Never displays a job as completed without a verified opaque `libraryAssetId`.
 * - Download retry uses an authorized result ref and never regenerates media.
 * - Optional timeline placement is a separate revision-checked Undoable edit and explicitly
 *   discloses that Undo does not refund remote provider charges.
 */
export function GenerationJobRecoveryBar({
  job,
  onCancelJob,
  onStopTracking,
  onRetryDownload,
  onRevealInLibrary,
  onPlaceOnTimeline,
}: GenerationJobRecoveryBarProps) {
  const verifiedComplete =
    job.phase === 'completed' &&
    job.libraryAssetId !== undefined &&
    job.libraryAssetId.trim().length > 0;
  const displayedPhase =
    job.phase === 'completed' && !verifiedComplete ? 'importing' : job.phase;
  const phaseBadge =
    job.progressPercent !== undefined && Number.isFinite(job.progressPercent)
      ? `${displayedPhase} · ${Math.round(job.progressPercent)}%`
      : displayedPhase;

  return (
    <section
      className="pa-job-recovery"
      data-testid={`pa-job-recovery-${job.durableJobId}`}
      data-job-phase={displayedPhase}
      data-verified-complete={verifiedComplete ? 'true' : 'false'}
    >
      <div className="pa-job-recovery-head">
        <h4 className="pa-job-recovery-title" dir="auto">
          {job.label}
        </h4>
        <span className="pa-job-recovery-phase" data-testid="pa-job-phase-badge">
          {phaseBadge}
        </span>
      </div>

      {job.safeError && (
        <p className="pa-job-recovery-error" role="alert" dir="auto" data-testid="pa-job-error">
          {job.safeError}
        </p>
      )}

      <p className="pa-job-recovery-note" data-testid="pa-job-refund-disclosure">
        {verifiedComplete
          ? 'Saved to approved Library root. Placing on timeline is a separate Undoable edit; Undo does not refund provider charges.'
          : 'Cancelling or stopping tracking does not guarantee a provider refund for accepted remote work.'}
      </p>

      <div className="pa-job-recovery-actions">
        {job.canCancel && (
          <button
            type="button"
            className="pa-job-recovery-btn"
            data-testid="pa-job-cancel"
            onClick={() => onCancelJob(job.durableJobId)}
          >
            Cancel
          </button>
        )}
        {job.canStopTracking && (
          <button
            type="button"
            className="pa-job-recovery-btn"
            data-testid="pa-job-stop-tracking"
            onClick={() => onStopTracking(job.durableJobId)}
          >
            Stop Tracking
          </button>
        )}
        {job.canRetryDownload && (
          <button
            type="button"
            className="pa-job-recovery-btn"
            data-primary="true"
            data-testid="pa-job-retry-download"
            onClick={() => onRetryDownload(job.durableJobId)}
          >
            Retry Download
          </button>
        )}
        {verifiedComplete && job.libraryAssetId && (
          <>
            <button
              type="button"
              className="pa-job-recovery-btn"
              data-primary="true"
              data-testid="pa-job-reveal-library"
              onClick={() => onRevealInLibrary(job.libraryAssetId!)}
            >
              Reveal in Library
            </button>
            {onPlaceOnTimeline && (
              <button
                type="button"
                className="pa-job-recovery-btn"
                data-testid="pa-job-place-timeline"
                onClick={() => onPlaceOnTimeline(job.libraryAssetId!)}
              >
                Place on Timeline
              </button>
            )}
          </>
        )}
      </div>
    </section>
  );
}
