import {
  formatAttachmentBytes,
  formatAttachmentDuration,
  type UnifiedAttachmentRecord,
} from '../attachment-intake.js';
import './JoyAttachmentChips.css';

export interface JoyAttachmentChipsProps {
  readonly items: readonly UnifiedAttachmentRecord[];
  readonly disabled?: boolean | undefined;
  readonly onRemove?: ((assetId: string) => void) | undefined;
}

export function JoyAttachmentChips({ items, disabled = false, onRemove }: JoyAttachmentChipsProps) {
  if (items.length === 0) return null;

  return (
    <ul
      className="joy-attachment-chips joy-code-attachments"
      aria-label="Attached media"
      data-testid="joy-attachment-chips"
    >
      {items.map((item) => {
        const duration = formatAttachmentDuration(item.durationUs);
        const size = item.bytes > 0 ? formatAttachmentBytes(item.bytes) : undefined;
        const subParts = [
          item.kind === 'markdown' ? 'Untrusted text' : item.kind,
          ...(duration !== undefined ? [duration] : []),
          ...(size !== undefined ? [size] : []),
        ];
        return (
          <li
            key={item.id}
            className="joy-attachment-chip"
            data-attachment-kind={item.kind}
            data-attachment-source={item.source}
            data-attachment-trust={item.trustLevel}
          >
            <span className="joy-attachment-chip-thumb" aria-hidden="true">
              {item.thumbnailUrl !== undefined &&
              (item.kind === 'image' || item.kind === 'video') ? (
                <img src={item.thumbnailUrl} alt="" />
              ) : item.kind === 'audio' ? (
                <svg width="15" height="15" viewBox="0 0 16 16" fill="none">
                  <path
                    d="M6.5 12V4.5L13 3.2V10.7"
                    stroke="currentColor"
                    strokeWidth="1.4"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                  />
                  <circle cx="4.8" cy="12" r="1.7" stroke="currentColor" strokeWidth="1.3" />
                  <circle cx="11.3" cy="10.7" r="1.7" stroke="currentColor" strokeWidth="1.3" />
                </svg>
              ) : item.kind === 'markdown' ? (
                <svg width="14" height="14" viewBox="0 0 16 16" fill="none">
                  <rect
                    x="2.5"
                    y="2"
                    width="11"
                    height="12"
                    rx="1.5"
                    stroke="currentColor"
                    strokeWidth="1.3"
                  />
                  <path
                    d="M5 6H11M5 8.8H11M5 11.4H8.5"
                    stroke="currentColor"
                    strokeWidth="1.2"
                    strokeLinecap="round"
                  />
                </svg>
              ) : (
                <svg width="14" height="14" viewBox="0 0 16 16" fill="none">
                  <rect
                    x="2"
                    y="3"
                    width="12"
                    height="10"
                    rx="1.5"
                    stroke="currentColor"
                    strokeWidth="1.3"
                  />
                  <path
                    d="M4.5 10.5L7 8L9 10L11 8.5L12.5 10.5"
                    stroke="currentColor"
                    strokeWidth="1.2"
                    strokeLinejoin="round"
                  />
                </svg>
              )}
            </span>

            <span className="joy-attachment-chip-meta">
              <strong className="joy-attachment-chip-name" dir="auto" title={item.assetId}>
                {item.displayName}
              </strong>
              <span className="joy-attachment-chip-sub">{subParts.join(' · ')}</span>
            </span>

            {onRemove !== undefined && (
              <button
                type="button"
                className="joy-attachment-chip-remove"
                aria-label={`Detach ${item.displayName}`}
                title={`Detach ${item.displayName}`}
                disabled={disabled}
                onClick={() => onRemove(item.assetId)}
              >
                <svg width="10" height="10" viewBox="0 0 12 12" fill="none" aria-hidden="true">
                  <path
                    d="M3 3L9 9M9 3L3 9"
                    stroke="currentColor"
                    strokeWidth="1.4"
                    strokeLinecap="round"
                  />
                </svg>
              </button>
            )}
          </li>
        );
      })}
    </ul>
  );
}
