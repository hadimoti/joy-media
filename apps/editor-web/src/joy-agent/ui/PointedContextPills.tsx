import type { PointedContextRef } from '@joy-media/agent-tools';
import './PointedContextPills.css';

export interface PointedContextPillsProps {
  readonly refs: readonly PointedContextRef[];
  readonly hoveredOrdinal?: number | null | undefined;
  readonly disabled?: boolean | undefined;
  readonly onHoverOrdinal?: ((ordinal: number | null) => void) | undefined;
  readonly onRemoveOrdinal?: ((ordinal: number) => void) | undefined;
}

export function PointedContextPills({
  refs,
  hoveredOrdinal = null,
  disabled = false,
  onHoverOrdinal,
  onRemoveOrdinal,
}: PointedContextPillsProps) {
  if (refs.length === 0) return null;

  return (
    <ul
      className="joy-pointed-pills"
      aria-label="Pointed spatial and temporal context"
      data-testid="joy-pointed-context-pills"
    >
      {refs.map((ref) => {
        const isHovered = hoveredOrdinal === ref.ordinal;
        const thumbUrl = ref.kind === 'monitor-box' ? ref.cropThumbDataUrl : undefined;
        return (
          <li
            key={`${ref.kind}:${ref.ordinal}`}
            className={`joy-pointed-pill${isHovered ? ' is-hovered' : ''}`}
            data-pointed-kind={ref.kind}
            data-pointed-ordinal={ref.ordinal}
            onMouseEnter={() => onHoverOrdinal?.(ref.ordinal)}
            onMouseLeave={() => onHoverOrdinal?.(null)}
          >
            <span className="joy-pointed-pill-index" aria-hidden="true">
              [{ref.ordinal}]
            </span>
            {thumbUrl !== undefined && (
              <img className="joy-pointed-pill-thumb" src={thumbUrl} alt="" aria-hidden="true" />
            )}
            <span className="joy-pointed-pill-label" dir="auto" title={ref.label}>
              {ref.label}
            </span>
            {onRemoveOrdinal !== undefined && (
              <button
                type="button"
                className="joy-pointed-pill-remove"
                aria-label={`Remove context [${ref.ordinal}]`}
                title={`Remove [${ref.ordinal}]`}
                disabled={disabled}
                onClick={() => onRemoveOrdinal(ref.ordinal)}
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
