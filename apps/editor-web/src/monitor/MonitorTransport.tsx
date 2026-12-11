import { useEffect, useRef, useState, type Dispatch, type SetStateAction } from 'react';
import type { ExportPresetId } from '@joy-media/project-schema';
import type { PopupControl } from '../popup-manager.js';
import { POPUP_IDS } from '../popup-ids.js';
import { canvasFormatReadout, canvasShapeLabel } from '../canvas-format.js';
import { CANVAS_FORMAT_POPOVER_ID } from '../CanvasFormatMenu.js';
import {
  previewDimensions,
  previewQualityLabel,
  type FixedPreviewQuality,
  type PreviewQuality,
} from '../preview-quality.js';
import {
  AspectRatioIcon,
  CloseIcon,
  FullscreenIcon,
  PauseIcon,
  PlayIcon,
  SkipBackIcon,
  SkipForwardIcon,
  ZoomInIcon,
} from '../icons.js';
import type { MonitorPerformanceStats } from './monitor-performance.js';
import { MonitorViewMenu } from './MonitorViewMenu.js';
import { MonitorTimeControls } from './MonitorTimeControls.js';
import { MONITOR_FULLSCREEN_EVENT } from './monitor-transport-model.js';
import type { MonitorViewOptions } from './monitor-view-options.js';
import { MONITOR_ZOOM_PRESETS, formatZoomPercent, parseZoomPercent } from './monitor-view-state.js';

/** Props are the monitor's own state and setters, passed through unchanged. */
export interface MonitorTransportProps {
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
  readonly playing: boolean;
  readonly playheadUs: number;
  readonly durationUs: number;
  readonly hasTimelineContent: boolean;
  readonly seek: (timeUs: number) => void;
  readonly togglePlayback: () => void;
  readonly proxyPlayback?: boolean;
  readonly onProxyPlaybackChange?: (enabled: boolean) => void;
  readonly previewQuality: PreviewQuality;
  readonly activePreviewQuality: FixedPreviewQuality;
  readonly setPreviewQuality: Dispatch<SetStateAction<PreviewQuality>>;
  readonly performanceStats: MonitorPerformanceStats;
  /** The Format popup, owned by the App header, which also renders the popover. */
  readonly formatMenu: PopupControl;
  readonly width: number;
  readonly height: number;
  /** Export preset in effect for this canvas, for the read-out. */
  readonly canvasPresetId: ExportPresetId;
  /** The Monitor View options (safe areas, guides, background, preview overlay). */
  readonly viewOptions: MonitorViewOptions;
  readonly onViewOptionsChange: (next: MonitorViewOptions) => void;
  readonly cropMode?: boolean;
  readonly cropAvailable?: boolean;
  readonly onCropToggle?: () => void;
}

/** The bar under the monitor: zoom drawer, play controls, preview quality and format. */
export function MonitorTransport({
  zoomDrawer,
  zoomFit,
  zoom,
  onZoomFit,
  onZoomSet,
  zoomLabel,
  fullscreen,
  toggleFullscreen,
  playing,
  playheadUs,
  durationUs,
  hasTimelineContent,
  seek,
  togglePlayback,
  proxyPlayback = false,
  onProxyPlaybackChange = () => undefined,
  previewQuality,
  activePreviewQuality,
  setPreviewQuality,
  performanceStats,
  formatMenu,
  width,
  height,
  canvasPresetId,
  viewOptions,
  onViewOptionsChange,
  cropMode = false,
  cropAvailable = false,
  onCropToggle = () => undefined,
}: MonitorTransportProps) {
  const formatReadout = canvasFormatReadout({ width, height }, canvasPresetId);
  const formatShape = canvasShapeLabel(width, height);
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
  return (
    <div className="monitor-transport" ref={zoomDrawer.rootRef}>
      {zoomDrawer.open && (
        <div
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
      <div className="monitor-transport-controls">
        <button
          type="button"
          className="monitor-transport-btn"
          aria-label="Seek back 1s"
          title="Seek back 1s (←)"
          onClick={() => seek(Math.max(0, playheadUs - 1_000_000))}
        >
          <SkipBackIcon />
        </button>
        <button
          type="button"
          className="monitor-transport-btn"
          aria-label={playing ? 'Pause' : 'Play'}
          title={playing ? 'Pause (Space)' : 'Play (Space)'}
          onClick={togglePlayback}
          disabled={!hasTimelineContent}
        >
          {playing ? <PauseIcon /> : <PlayIcon />}
        </button>
        <button
          type="button"
          className="monitor-transport-btn"
          aria-label="Seek forward 1s"
          title="Seek forward 1s (→)"
          onClick={() => seek(Math.min(durationUs, playheadUs + 1_000_000))}
        >
          <SkipForwardIcon />
        </button>
        <MonitorTimeControls />
      </div>
      <div className="monitor-transport-end">
        <label className="monitor-proxy-toggle">
          <input
            type="checkbox"
            aria-label="Use proxy playback"
            checked={proxyPlayback}
            onChange={(event) => onProxyPlaybackChange(event.target.checked)}
          />
          <span>Proxy</span>
        </label>
        <label className="monitor-preview-control">
          <span>Preview quality</span>
          <select
            aria-label="Preview quality"
            value={previewQuality}
            onChange={(event) => setPreviewQuality(event.target.value as PreviewQuality)}
          >
            {(['auto', 'full', 'half', 'quarter'] as const).map((quality) => {
              const resolvedQuality = quality === 'auto' ? activePreviewQuality : quality;
              const dimensions = previewDimensions(width, height, resolvedQuality);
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
                  {previewQualityLabel(quality)} ({dimensions.width} × {dimensions.height})
                </option>
              );
            })}
          </select>
        </label>
        <button
          type="button"
          className="monitor-transport-btn monitor-crop-toggle"
          aria-pressed={cropMode}
          disabled={!cropAvailable && !cropMode}
          title={cropMode ? 'Leave crop mode (Esc)' : 'Crop the selected picture'}
          onClick={onCropToggle}
        >
          Crop
        </button>
        <MonitorViewMenu options={viewOptions} onChange={onViewOptionsChange} />
        {viewOptions.showPerformanceStats && (
          <span
            className="monitor-performance-readout"
            aria-label={`Preview performance: ${performanceStats.fps} frames per second; ${performanceStats.droppedFrames} dropped frames`}
            title="Rendered frame rate and dropped frames during playback"
          >
            {performanceStats.fps} FPS · {performanceStats.droppedFrames} dropped
          </span>
        )}
        <button
          type="button"
          className="monitor-transport-btn"
          title={`Preview scale ${zoomLabel}: Ctrl+plus and Ctrl+minus zoom, Ctrl+0 fits`}
          aria-label={`Preview scale (${zoomLabel})`}
          aria-expanded={zoomDrawer.open}
          aria-controls="monitor-zoom-drawer"
          aria-pressed={zoomDrawer.open}
          data-guide="Scale"
          onClick={(event) => zoomDrawer.toggle(event.currentTarget)}
        >
          <ZoomInIcon />
        </button>
        <button
          type="button"
          className="monitor-transport-btn monitor-format-readout"
          aria-label={`Canvas format: ${formatReadout}`}
          title={`Canvas format: ${formatReadout}. Click to change.`}
          aria-haspopup="dialog"
          aria-expanded={formatMenu.open}
          aria-controls={CANVAS_FORMAT_POPOVER_ID}
          aria-pressed={formatMenu.open}
          data-guide="Format"
          data-popup-trigger={POPUP_IDS.canvasFormat}
          onClick={(event) => formatMenu.toggle(event.currentTarget)}
        >
          <AspectRatioIcon />
          <span className="monitor-format-readout-shape" aria-hidden="true">
            {formatShape}
          </span>
        </button>
      </div>
    </div>
  );
}
