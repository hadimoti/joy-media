import type { ReactNode } from 'react';
import './JoyReceiptCard.css';

export type JoyReceiptVisualState = 'applied' | 'pending' | 'reverted' | 'unavailable';

export interface JoyReceiptCardProps {
  readonly state: JoyReceiptVisualState;
  readonly title: string;
  readonly statusLabelOverride?: string | undefined;
  readonly canUndo: boolean;
  readonly onUndo?: (() => void) | undefined;
  readonly detailsSlot?: ReactNode | undefined;
}

/**
 * Concise neutral-obsidian collapsible receipt accordion bound to verified edit
 * authority (`6D-05`). Eliminates raw UUID / green-stroke boilerplate while
 * reflecting exact `applied` / `pending` / `reverted` / `unavailable` readback states.
 */
export function JoyReceiptCard({
  state,
  title,
  statusLabelOverride,
  canUndo,
  onUndo,
  detailsSlot,
}: JoyReceiptCardProps) {
  const statusLabel =
    statusLabelOverride ??
    (state === 'reverted'
      ? 'Reverted'
      : state === 'pending'
        ? 'Pending'
        : 'Edit applied');

  return (
    <section
      className="joy-receipt-card joy-code-run-card joy-code-committed-card"
      aria-label="Committed Joy Code edit"
      data-testid="joy-receipt-card"
      data-receipt-state={state}
    >
      <div className="joy-receipt-card-head">
        <div className="joy-receipt-card-title">
          <strong className="joy-receipt-card-status" data-receipt-state={state}>
            {statusLabel}
          </strong>
          <span className="joy-receipt-card-summary" dir="auto">
            {title}
          </span>
        </div>
        <div className="joy-receipt-card-actions">
          {state !== 'reverted' && onUndo !== undefined && (
            <button
              type="button"
              className="joy-receipt-card-btn"
              data-receipt-action="undo"
              disabled={!canUndo}
              onClick={onUndo}
            >
              {state === 'pending' ? 'Pending…' : 'Undo'}
            </button>
          )}
        </div>
      </div>
      {detailsSlot !== undefined && (
        <details className="joy-receipt-card-disclosure">
          <summary className="joy-receipt-card-disclosure-toggle">Details</summary>
          <div className="joy-receipt-card-details">{detailsSlot}</div>
        </details>
      )}
    </section>
  );
}
