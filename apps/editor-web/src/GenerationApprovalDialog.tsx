import React, { useEffect, useId, useState } from 'react';
import { CloseIcon } from './icons.js';
import './GenerationApprovalDialog.css';

export interface GenerationApprovalSummary {
  readonly approvalDigest: string;
  readonly providerLabel: string;
  readonly accountLabel: string;
  readonly destinationRootLabel: string;
  readonly modelLabel: string;
  readonly mediaKind: 'image' | 'video';
  readonly inputFileLabels: readonly string[];
  readonly count: number;
  readonly durationLabel?: string | undefined;
  readonly resolutionLabel?: string | undefined;
  readonly estimatedCostLabel: string | undefined;
  readonly priceKnown: boolean;
  readonly eligibleBalanceLabel?: string | undefined;
  readonly quoteAgeLabel: string;
  readonly cancellationChargeDisclosure: string;
}

export interface GenerationApprovalDialogProps {
  readonly open: boolean;
  readonly summary: GenerationApprovalSummary | undefined;
  readonly errorMessage?: string | undefined;
  readonly onApprove: (approvalDigest: string) => void;
  readonly onCancel: () => void;
}

/**
 * Immutable generation approval modal for Create and JOYCode (PA-U-02 / PA-U-04).
 *
 * - Binds the explicit upload/spend confirmation directly to `summary.approvalDigest`.
 * - Any change in account, destination, quote, payload, model, or retry changes the
 *   digest and resets user confirmation so stale approvals can never authorize spend.
 * - Unknown prices fail closed and keep Approve disabled.
 */
export function GenerationApprovalDialog({
  open,
  summary,
  errorMessage,
  onApprove,
  onCancel,
}: GenerationApprovalDialogProps) {
  const titleId = useId();
  const [confirmedDigest, setConfirmedDigest] = useState<string | null>(null);

  // Whenever the dialog closes or the immutable approval digest changes, require fresh explicit confirmation.
  useEffect(() => {
    setConfirmedDigest(null);
  }, [open, summary?.approvalDigest]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        onCancel();
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [open, onCancel]);

  if (!open || !summary) return null;

  const isConfirmed = confirmedDigest === summary.approvalDigest;
  const canApprove = summary.priceKnown && isConfirmed;

  return (
    <div className="pa-approval-backdrop" data-testid="pa-approval-backdrop">
      <section
        className="pa-approval-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        data-testid="pa-generation-approval-dialog"
        data-approval-digest={summary.approvalDigest}
      >
        <header className="pa-approval-header">
          <h2 id={titleId} className="pa-approval-title">
            Approve Generation &amp; Spend
          </h2>
          <button
            type="button"
            className="pa-approval-close"
            data-testid="pa-approval-close"
            aria-label="Cancel generation approval"
            title="Cancel generation approval"
            onClick={onCancel}
          >
            <CloseIcon />
          </button>
        </header>

        <div className="pa-approval-body">
          <div className="pa-approval-grid">
            <span className="pa-approval-term">Account</span>
            <span className="pa-approval-value" dir="auto" data-testid="pa-approval-account">
              {summary.providerLabel} · {summary.accountLabel}
            </span>

            <span className="pa-approval-term">Destination</span>
            <span className="pa-approval-value" dir="auto" data-testid="pa-approval-destination">
              {summary.destinationRootLabel}
            </span>

            <span className="pa-approval-term">Model</span>
            <span className="pa-approval-value" dir="auto" data-testid="pa-approval-model">
              {summary.modelLabel} ({summary.count} {summary.mediaKind}
              {summary.durationLabel ? ` · ${summary.durationLabel}` : ''}
              {summary.resolutionLabel ? ` · ${summary.resolutionLabel}` : ''})
            </span>

            <span className="pa-approval-term">Input files</span>
            <span className="pa-approval-value" dir="auto" data-testid="pa-approval-inputs">
              {summary.inputFileLabels.length === 0
                ? 'Prompt only (no local media upload)'
                : `${summary.inputFileLabels.length}: ${summary.inputFileLabels.join(', ')}`}
            </span>

            <span className="pa-approval-term">Estimate</span>
            <span className="pa-approval-value" data-testid="pa-approval-estimate">
              {summary.priceKnown && summary.estimatedCostLabel
                ? summary.estimatedCostLabel
                : 'Unknown (chargeable submission blocked)'}
            </span>

            <span className="pa-approval-term">Balance</span>
            <span className="pa-approval-value" data-testid="pa-approval-balance">
              {summary.eligibleBalanceLabel ?? 'Unknown'}
            </span>

            <span className="pa-approval-term">Quote age</span>
            <span className="pa-approval-value" data-testid="pa-approval-quote-age">
              {summary.quoteAgeLabel}
            </span>
          </div>

          <div className="pa-approval-warning" data-testid="pa-approval-cancel-disclosure">
            {summary.cancellationChargeDisclosure}
          </div>

          {!summary.priceKnown && (
            <div className="pa-approval-error" role="alert" data-testid="pa-approval-unknown-price">
              Chargeable generation requires a credible credit estimate or upper bound before
              submission.
            </div>
          )}

          {errorMessage && (
            <div className="pa-approval-error" role="alert" data-testid="pa-approval-error">
              {errorMessage}
            </div>
          )}

          <label className="pa-approval-confirm-label">
            <input
              type="checkbox"
              className="pa-approval-checkbox"
              data-testid="pa-approval-confirm-checkbox"
              checked={isConfirmed}
              disabled={!summary.priceKnown}
              onChange={(event) =>
                setConfirmedDigest(event.target.checked ? summary.approvalDigest : null)
              }
            />
            <span>
              Authorize upload and personal account spend for this exact request (changes require a
              new approval).
            </span>
          </label>
        </div>

        <footer className="pa-approval-footer">
          <button
            type="button"
            className="pa-approval-btn"
            data-testid="pa-approval-cancel"
            onClick={onCancel}
          >
            Cancel
          </button>
          <button
            type="button"
            className="pa-approval-btn"
            data-primary="true"
            data-testid="pa-approval-submit"
            disabled={!canApprove}
            onClick={() => {
              if (canApprove) onApprove(summary.approvalDigest);
            }}
          >
            Approve &amp; Submit
          </button>
        </footer>
      </section>
    </div>
  );
}
