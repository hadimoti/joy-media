import { useEffect, useRef, useState, type Dispatch, type SetStateAction } from 'react';
import { createPortal } from 'react-dom';
import type { PopupControl } from '../popup-manager.js';
import { previewQualityLabel, type PreviewQuality } from '../preview-quality.js';
import { CropIcon, CloseIcon, FullscreenIcon, MonitorIcon, ZoomInIcon } from '../icons.js';
import type { MonitorPerformanceStats } from './monitor-performance.js';
import { MonitorViewMenu } from './MonitorViewMenu.js';
import { MonitorTimeControls } from './MonitorTimeControls.js';
import { MONITOR_FULLSCREEN_EVENT } from './monitor-transport-model.js';
import type { MonitorViewOptions } from './monitor-view-options.js';
import { MONITOR_ZOOM_PRESETS, formatZoomPercent, parseZoomPercent } from './monitor-view-state.js';
import './monitor-chrome.css';

/** Props are the monitor's own state and setters, passed through unchanged. */
export interface MonitorTransportProps {
  readonly zoomHeader?: HTMLElement | null;
  readonly zoomDrawer: PopupControl;
  /** True while the view follows the panel size. */
  readonly zoomFit: boolean;
  /** The zoom shown now (1 = 100 %), also while Fit. */
  readonly zoom: number;
  readonly onZoomFit: () => void;
  readonly onZoomSet: (zoom: number) => void;
  readonly zoomLabel: string;
  readonly fullscreen: boolean;
  readonly toggleFullscreen: () => void;
  readonly previewQuality: PreviewQuality;
  readonly setPreviewQuality: Dispatch<SetStateAction<PreviewQuality>>;
  readonly performanceStats: MonitorPerformanceStats;
  /** The Monitor View options (safe areas, guides, background, preview overlay). */
  readonly viewOptions: MonitorViewOptions;
  readonly onViewOptionsChange: (next: MonitorViewOptions) => void;
  readonly cropMode?: boolean;
  readonly cropAvailable?: boolean;
  readonly onCropToggle?: () => void;
  readonly pointMode?: boolean;
  readonly onPointToggle?: () => void;
}

/** Monitor-only tools; shared playback and editable timecode live in Timeline. */
export function MonitorTransport({
  zoomHeader,
  zoomDrawer,
  zoomFit,
  zoom,
  onZoomFit,
  onZoomSet,
  zoomLabel,
  fullscreen,
  toggleFullscreen,
  previewQuality,
  setPreviewQuality,
  performanceStats,
  viewOptions,
  onViewOptionsChange,
  cropMode = false,
  cropAvailable = false,
  onCropToggle = () => undefined,
  pointMode = false,
  onPointToggle,
}: MonitorTransportProps) {
  const zoomText = formatZoomPercent(zoom);
  const [typedZoom, setTypedZoom] = useState(zoomText);
  useEffect(() => setTypedZoom(zoomText), [zoomText]);
  const commitTypedZoom = () => {
    const parsed = parseZoomPercent(typedZoom);
    if (parsed === undefined) {
      setTypedZoom(zoomText);
      return;
    }
    setTypedZoom(formatZoomPercent(parsed));
    onZoomSet(parsed);
  };
  // F (and the palette) asks for the full-screen preview through a window event.
  const toggleFullscreenRef = useRef(toggleFullscreen);
  toggleFullscreenRef.current = toggleFullscreen;
  useEffect(() => {
    const onRequest = () => toggleFullscreenRef.current();
    window.addEventListener(MONITOR_FULLSCREEN_EVENT, onRequest);
    return () => window.removeEventListener(MONITOR_FULLSCREEN_EVENT, onRequest);
  }, []);
  const scaleButton = (
    <button
      type="button"
      className="monitor-transport-btn"
      data-testid="monitor-scale-trigger"
      title={`Preview scale ${zoomLabel}: Ctrl+plus and Ctrl+minus zoom, Ctrl+0 fits`}
      aria-label={`Preview scale (${zoomLabel})`}
      aria-expanded={zoomDrawer.open}
      aria-controls="monitor-zoom-drawer"
      aria-pressed={zoomDrawer.open}
      data-guide={zoomDrawer.open ? undefined : 'Scale'}
      onClick={(event) => zoomDrawer.toggle(event.currentTarget)}
    >
      <ZoomInIcon />
    </button>
  );
  const transportEnd = (
    <div className="monitor-transport-end">
      <label className="monitor-preview-control" title="Preview quality">
        <MonitorIcon />
        <select
          aria-label="Preview quality"
          title="Preview quality"
          value={previewQuality}
          onChange={(event) => setPreviewQuality(event.target.value as PreviewQuality)}
        >
          {(['auto', 'full', 'half', 'quarter'] as const).map((quality) => {
            return (
              <option
                key={quality}
                value={quality}
                title={
                  quality === 'quarter'
                    ? 'Quarter uses fewer pixels for speed, so the picture looks softer.'
                    : undefined
                }
              >
                {previewQualityLabel(quality)}
              </option>
            );
          })}
        </select>
      </label>
      <button
        type="button"
        className="monitor-transport-btn monitor-crop-toggle"
        aria-label="Crop"
        aria-pressed={cropMode}
        disabled={!cropAvailable && !cropMode}
        title={cropMode ? 'Leave crop mode (Esc)' : 'Crop the selected picture'}
        onClick={onCropToggle}
      >
        <CropIcon />
      </button>
      {onPointToggle !== undefined && (
        <button
          type="button"
          className="monitor-transport-btn monitor-point-toggle"
          data-testid="monitor-point-toggle"
          aria-label="Point region to Joy Code"
          aria-pressed={pointMode}
          title={
            pointMode
              ? 'Cancel Point-to-Agent selection (Esc)'
              : 'Point a Program Monitor region to Joy Code'
          }
          onClick={onPointToggle}
        >
          <svg width="15" height="15" viewBox="0 0 16 16" fill="none" aria-hidden="true">
            <rect
              x="2.2"
              y="2.2"
              width="11.6"
              height="11.6"
              rx="2"
              stroke="currentColor"
              strokeWidth="1.35"
              strokeDasharray="2.5 2"
            />
            <path
              d="M8 5.2V10.8M5.2 8H10.8"
              stroke="currentColor"
              strokeWidth="1.35"
              strokeLinecap="round"
            />
          </svg>
        </button>
      )}
      <MonitorViewMenu
        options={viewOptions}
        onChange={onViewOptionsChange}
        previewQuality={previewQuality}
        onPreviewQualityChange={setPreviewQuality}
      />
      {viewOptions.showPerformanceStats && (
        <span
          className="monitor-performance-readout"
          aria-label={`Preview performance: ${performanceStats.fps} frames per second; ${performanceStats.droppedFrames} dropped frames`}
          title="Rendered frame rate and dropped frames during playback"
        >
          {performanceStats.fps} FPS · {performanceStats.droppedFrames} dropped
        </span>
      )}
      {scaleButton}
    </div>
  );
  return (
    <>
      {zoomDrawer.open && (
        <div
          ref={zoomDrawer.rootRef}
          className="monitor-zoom-drawer"
          id="monitor-zoom-drawer"
          role="dialog"
          aria-label="Preview scale"
        >
          <div className="monitor-zoom-drawer-head">
            <strong>Zoom</strong>
            <button
              type="button"
              className="monitor-transport-btn"
              aria-label="Close scale options"
              title="Close"
              onClick={() => zoomDrawer.close()}
            >
              <CloseIcon />
            </button>
          </div>
          <div className="monitor-zoom-group" role="group" aria-label="Preview zoom">
            <button
              type="button"
              className="monitor-zoom-chip"
              aria-pressed={zoomFit}
              aria-label="Zoom Fit"
              title="Fit the whole frame (Ctrl+0)"
              onClick={() => {
                onZoomFit();
                zoomDrawer.close();
              }}
            >
              Fit
            </button>
            {MONITOR_ZOOM_PRESETS.map((preset) => {
              const label = formatZoomPercent(preset);
              return (
                <button
                  key={preset}
                  type="button"
                  className="monitor-zoom-chip"
                  aria-pressed={!zoomFit && Math.abs(zoom - preset) < 1e-6}
                  aria-label={`Zoom ${label}`}
                  title={preset === 1 ? `Zoom ${label} (Ctrl+1)` : `Zoom ${label}`}
                  onClick={() => {
                    onZoomSet(preset);
                    zoomDrawer.close();
                  }}
                >
                  {label}
                </button>
              );
            })}
            <input
              className="monitor-zoom-input"
              type="text"
              inputMode="decimal"
              aria-label="Zoom percent"
              title="Type a zoom from 10% to 800%. Ctrl+plus and Ctrl+minus also zoom."
              value={typedZoom}
              onChange={(event) => setTypedZoom(event.target.value)}
              onBlur={commitTypedZoom}
              onKeyDown={(event) => {
                if (event.key === 'Enter') {
                  event.preventDefault();
                  commitTypedZoom();
                }
              }}
            />
            <button
              type="button"
              className="monitor-transport-btn"
              aria-pressed={fullscreen}
              aria-label="Fullscreen preview"
              title="Fullscreen preview (F, Esc leaves)"
              data-guide="Full"
              onClick={() => {
                toggleFullscreen();
                zoomDrawer.close();
              }}
            >
              <FullscreenIcon />
            </button>
          </div>
        </div>
      )}
      <div className="monitor-transport">
        <MonitorTimeControls />
        {zoomHeader ? createPortal(transportEnd, zoomHeader) : transportEnd}
      </div>
    </>
  );
}
