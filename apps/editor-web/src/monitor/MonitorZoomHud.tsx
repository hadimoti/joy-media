import { useEffect, useState } from 'react';
import { formatZoomPercent } from './monitor-view-state.js';

export const MONITOR_ZOOM_HUD_FADE_MS = 1500;

export interface MonitorZoomHudProps {
  /** When fitted, the transient zoom HUD renders nothing. */
  readonly fit: boolean;
  /** Current zoom ratio (1 = 100%). */
  readonly zoom: number;
  /** Restores Fit zoom on activation. */
  readonly onFit: () => void;
  readonly fadeAfterMs?: number;
}

/**
 * Transient Monitor Zoom HUD (3B-07):
 * - Hidden completely when `fit === true`.
 * - Reports exact zoom percent, fades after `1500ms` of zoom inactivity (instantly
 *   opaque on hover/focus), respects `prefers-reduced-motion: reduce`, and returns
 *   to Fit on click/Enter/Space without obstructing canvas editing or adding a selection frame.
 */
export function MonitorZoomHud({
  fit,
  zoom,
  onFit,
  fadeAfterMs = MONITOR_ZOOM_HUD_FADE_MS,
}: MonitorZoomHudProps) {
  const [faded, setFaded] = useState(false);

  useEffect(() => {
    if (fit) {
      setFaded(false);
      return undefined;
    }
    setFaded(false);
    const timer = window.setTimeout(() => setFaded(true), Math.max(0, fadeAfterMs));
    return () => window.clearTimeout(timer);
  }, [fit, zoom, fadeAfterMs]);

  if (fit) return null;

  const zoomLabel = formatZoomPercent(zoom);
  return (
    <div className="monitor-zoom-hud-layer">
      <button
        type="button"
        className="monitor-zoom-hud"
        data-testid="monitor-zoom-hud"
        data-hud-faded={faded ? 'true' : 'false'}
        aria-label={`Zoom ${zoomLabel}, return to Fit`}
        title={`Zoom ${zoomLabel} — click or press Ctrl+0 to return to Fit`}
        onPointerDown={(event) => event.stopPropagation()}
        onDoubleClick={(event) => event.stopPropagation()}
        onClick={(event) => {
          event.stopPropagation();
          onFit();
        }}
      >
        <bdi dir="ltr">{zoomLabel}</bdi>
        <span aria-hidden="true">·</span>
        <span>Fit</span>
      </button>
    </div>
  );
}
