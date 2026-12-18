import { useEffect, useRef, useState, type FormEvent } from 'react';
import type { ExportPresetId } from '@joy-media/project-schema';
import { validateH264ExportDimensions } from '@joy-media/job-protocol';
import {
  CANVAS_RESOLUTION_TIERS,
  CANVAS_SHAPES,
  canvasFormatReadout,
  canvasOnlyReadout,
  canvasShapeForSize,
  scaleCanvasDimensionsForTier,
  type CanvasShape,
} from './canvas-format.js';
import { EXPORT_PRESETS, EXPORT_PRESET_MENU_IDS } from './export-presets.js';
import { CloseIcon, HighBitrateIcon, ReelsIcon, YoutubeIcon } from './icons.js';
import type { PopupControl } from './popup-manager.js';
import './CanvasFormatMenu.css';

export const CANVAS_FORMAT_POPOVER_ID = 'canvas-format-popover';
const CANVAS_HEADING_ID = 'canvas-format-heading-canvas';
const PRESET_HEADING_ID = 'canvas-format-heading-preset';
const EXPORT_OPTIONS_HEADING_ID = 'canvas-format-heading-export-options';

type ExportVideoFormat = 'h264' | 'hevc' | 'vp9';

export interface CanvasFormatPopoverProps {
  /** The `canvas-format` popup. Escape, an outside click and a choice close it. */
  readonly popup: PopupControl;
  readonly width: number;
  readonly height: number;
  /** The export preset in effect for this canvas (already reconciled on load). */
  readonly presetId: ExportPresetId;
  readonly onApplyCanvas: (width: number, height: number, label: string) => void;
  readonly onApplyPreset: (presetId: ExportPresetId) => void;
  readonly previewOptions?: {
    readonly proxyPlayback: boolean;
    readonly onProxyPlaybackChange: (enabled: boolean) => void;
  };
  /** 3C-01/3C-02: Separate canvas format authoring from ExportDialog delivery controls. */
  readonly canvasOnly?: boolean;
  /** Canonical sequence frame-rate label (never a delivery-FPS override). */
  readonly sequenceFpsLabel?: string;
  readonly exportOptions?: {
    readonly exporting: boolean;
    readonly normalizeAudio: boolean;
    readonly videoFormat: ExportVideoFormat;
    readonly codecVerifierAvailable: Readonly<Record<'hevc' | 'vp9', boolean>>;
    readonly onNormalizeAudioChange: (value: boolean) => void;
    readonly onVideoFormatChange: (value: ExportVideoFormat) => void;
    readonly frameRateChoice?: 'preset' | 'project' | 'ntsc';
    readonly onFrameRateChoiceChange?: (value: 'preset' | 'project' | 'ntsc') => void;
    readonly markedRange?: boolean;
    readonly onMarkedRangeChange?: (value: boolean) => void;
    readonly selectedRanges?: boolean;
    readonly onSelectedRangesChange?: (value: boolean) => void;
  };
}

/**
 * The Format popover: one place for the canvas (shape, width, height) and the
 * export preset. It is rendered only while its popup is open. The header button
 * and the monitor read-out both open it through the same popup id.
 */
export function CanvasFormatPopover({
  popup,
  width,
  height,
  presetId,
  onApplyCanvas,
  onApplyPreset,
  previewOptions,
  canvasOnly = false,
  sequenceFpsLabel,
  exportOptions,
}: CanvasFormatPopoverProps) {
  const readout = canvasOnly
    ? canvasOnlyReadout({ width, height }, sequenceFpsLabel)
    : canvasFormatReadout({ width, height }, presetId);
  const currentShape = canvasShapeForSize(width, height);
  const activeShortSide = Math.min(width, height);
  const [widthText, setWidthText] = useState(String(width));
  const [heightText, setHeightText] = useState(String(height));
  const [sizeError, setSizeError] = useState<string | undefined>(undefined);
  // The popover mounts only while open. Focus moves to its first control, so keyboard users
  // reach it from the monitor read-out or the header; closing returns focus to the opener.
  const firstControlRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    firstControlRef.current?.focus();
  }, []);
  // Shape choices and the preset list change the canvas while the popover is open,
  // so the typed sizes follow the document again.
  useEffect(() => {
    setWidthText(String(width));
    setHeightText(String(height));
    setSizeError(undefined);
  }, [width, height]);

  const commitSize = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const nextWidth = Number(widthText);
    const nextHeight = Number(heightText);
    if (!Number.isInteger(nextWidth) || !Number.isInteger(nextHeight)) {
      setSizeError('Width and height must be whole numbers of pixels.');
      return;
    }
    const check = validateH264ExportDimensions(nextWidth, nextHeight);
    if (!check.ok) {
      setSizeError(check.reason);
      return;
    }
    setSizeError(undefined);
    if (nextWidth === width && nextHeight === height) return;
    onApplyCanvas(nextWidth, nextHeight, `Change canvas to ${nextWidth}×${nextHeight}`);
  };

  // A shape or preset choice is one step, so the popover closes after it (typed sizes stay open).
  const chooseShape = (shape: CanvasShape) => {
    onApplyCanvas(shape.width, shape.height, `Change canvas aspect ratio to ${shape.label}`);
    popup.close();
  };
  const choosePreset = (id: ExportPresetId) => {
    onApplyPreset(id);
    popup.close();
  };

  return (
    <section
      className={`header-dropdown canvas-format-popover${canvasOnly ? ' canvas-format-popover--compact' : ''}`}
      id={CANVAS_FORMAT_POPOVER_ID}
      role="dialog"
      aria-label="Format"
      data-canvas-format-mode={canvasOnly ? 'canvas-only' : 'legacy'}
    >
      <div className="canvas-format-head">
        <div>
          <strong>Format</strong>
          <span className="canvas-format-readout">{readout}</span>
        </div>
        <button
          ref={firstControlRef}
          type="button"
          className="icon-button"
          aria-label="Close format options"
          title="Close"
          onClick={() => popup.close()}
        >
          <CloseIcon />
        </button>
      </div>

      {!canvasOnly && exportOptions !== undefined && (
        <section
          className="canvas-format-section canvas-export-options"
          aria-labelledby={EXPORT_OPTIONS_HEADING_ID}
        >
          <h3 id={EXPORT_OPTIONS_HEADING_ID}>Export options</h3>
          <p>Applies to the next new export. Retries keep their original settings.</p>
          {exportOptions.markedRange !== undefined &&
            exportOptions.onMarkedRangeChange !== undefined && (
              <label className="canvas-export-normalize">
                <input
                  type="checkbox"
                  checked={exportOptions.markedRange}
                  disabled={exportOptions.exporting}
                  onChange={(event) =>
                    exportOptions.onMarkedRangeChange?.(event.currentTarget.checked)
                  }
                />
                <span>Export Monitor In/Out range</span>
              </label>
            )}
          {exportOptions.selectedRanges !== undefined &&
            exportOptions.onSelectedRangesChange !== undefined && (
              <label className="canvas-export-normalize">
                <input
                  type="checkbox"
                  checked={exportOptions.selectedRanges}
                  disabled={exportOptions.exporting}
                  onChange={(event) =>
                    exportOptions.onSelectedRangesChange?.(event.currentTarget.checked)
                  }
                />
                <span>Export selected root clip ranges</span>
              </label>
            )}
          {exportOptions.frameRateChoice !== undefined &&
            exportOptions.onFrameRateChoiceChange !== undefined && (
              <label className="canvas-export-codec">
                <span>Frame rate</span>
                <select
                  value={exportOptions.frameRateChoice}
                  disabled={exportOptions.exporting}
                  onChange={(event) => {
                    const value = event.currentTarget.value;
                    if (value === 'preset' || value === 'project' || value === 'ntsc')
                      exportOptions.onFrameRateChoiceChange?.(value);
                  }}
                >
                  <option value="preset">Preset frame rate</option>
                  <option value="project">Project frame rate</option>
                  <option value="ntsc">29.97 fps (30000/1001)</option>
                </select>
              </label>
            )}
          <label className="canvas-export-codec">
            <span>Video codec</span>
            <select
              value={exportOptions.videoFormat}
              disabled={exportOptions.exporting}
              aria-describedby="canvas-export-codec-help"
              onChange={(event) => {
                const value = event.currentTarget.value;
                if (value === 'h264' || value === 'hevc' || value === 'vp9')
                  exportOptions.onVideoFormatChange(value);
              }}
            >
              <option value="h264">H.264 MP4</option>
              <option value="hevc" disabled={!exportOptions.codecVerifierAvailable.hevc}>
                HEVC MP4
              </option>
              <option value="vp9" disabled={!exportOptions.codecVerifierAvailable.vp9}>
                VP9 MP4
              </option>
            </select>
          </label>
          <p id="canvas-export-codec-help">
            Unavailable codecs cannot be verified on this device at this size.
          </p>
          {exportOptions.videoFormat !== 'h264' &&
            !exportOptions.codecVerifierAvailable[exportOptions.videoFormat] && (
              <p role="status">
                {exportOptions.videoFormat.toUpperCase()} verification is unavailable or still being
                checked for this size.
              </p>
            )}
          <label className="canvas-export-normalize">
            <input
              type="checkbox"
              checked={exportOptions.normalizeAudio}
              disabled={exportOptions.exporting}
              onChange={(event) =>
                exportOptions.onNormalizeAudioChange(event.currentTarget.checked)
              }
            />
            <span>Normalize audio (−23 LUFS target)</span>
          </label>
        </section>
      )}

      <section className="canvas-format-section" aria-labelledby={CANVAS_HEADING_ID}>
        <h3 id={CANVAS_HEADING_ID}>Canvas</h3>
        {previewOptions !== undefined && (
          <label
            className="canvas-preview-proxy"
            title="Use a lower-resolution copy for smoother playback when available."
          >
            <input
              type="checkbox"
              aria-label="Use proxy playback"
              checked={previewOptions.proxyPlayback}
              onChange={(event) =>
                previewOptions.onProxyPlaybackChange(event.currentTarget.checked)
              }
            />
            <span>Proxy playback</span>
          </label>
        )}
        <div className="canvas-format-shapes" role="group" aria-label="Canvas shape">
          {CANVAS_SHAPES.map((shape) => {
            const landscape = shape.width >= shape.height;
            return (
              <button
                key={shape.label}
                type="button"
                className="canvas-format-shape"
                data-testid="canvas-shape-tile"
                data-shape-label={shape.label}
                aria-pressed={currentShape?.label === shape.label}
                title={`${shape.label} · ${shape.width}×${shape.height}`}
                onClick={() => chooseShape(shape)}
              >
                <span
                  className="canvas-format-shape-picture"
                  aria-hidden="true"
                  style={{
                    aspectRatio: `${shape.width} / ${shape.height}`,
                    ...(landscape ? { width: '1.6rem' } : { height: '1.6rem' }),
                  }}
                />
                <span className="canvas-format-shape-label">{shape.label}</span>
              </button>
            );
          })}
        </div>
        {canvasOnly && (
          <div className="canvas-format-tiers" role="group" aria-label="Canvas resolution scale">
            {CANVAS_RESOLUTION_TIERS.map((tier) => {
              const target = scaleCanvasDimensionsForTier(width, height, tier);
              return (
                <button
                  key={tier.id}
                  type="button"
                  className="canvas-format-tier-chip"
                  data-testid="canvas-tier-chip"
                  data-tier-id={tier.id}
                  aria-pressed={activeShortSide === tier.shortSidePx}
                  title={`${tier.label} · ${target.width}×${target.height}`}
                  onClick={() => {
                    onApplyCanvas(
                      target.width,
                      target.height,
                      `Scale canvas to ${tier.label} (${target.width}×${target.height})`,
                    );
                    popup.close();
                  }}
                >
                  {tier.label}
                </button>
              );
            })}
          </div>
        )}
        {canvasOnly && sequenceFpsLabel !== undefined && (
          <div className="canvas-format-sequence-rate" data-testid="canvas-sequence-rate">
            <span>Sequence rate</span>
            <bdi>{sequenceFpsLabel}</bdi>
          </div>
        )}
        <form className="canvas-format-size" onSubmit={commitSize} aria-label="Canvas size">
          <label>
            <span>Width</span>
            <input
              type="number"
              inputMode="numeric"
              data-testid="canvas-width-input"
              min={2}
              step={2}
              value={widthText}
              onChange={(event) => setWidthText(event.target.value)}
            />
          </label>
          <label>
            <span>Height</span>
            <input
              type="number"
              inputMode="numeric"
              data-testid="canvas-height-input"
              min={2}
              step={2}
              value={heightText}
              onChange={(event) => setHeightText(event.target.value)}
            />
          </label>
          <button type="submit" className="canvas-format-apply" data-testid="canvas-apply-size">
            Apply size
          </button>
          {sizeError !== undefined && (
            <p className="canvas-format-error" role="alert">
              {sizeError}
            </p>
          )}
        </form>
      </section>

      {!canvasOnly && (
        <section className="canvas-format-section" aria-labelledby={PRESET_HEADING_ID}>
          <h3 id={PRESET_HEADING_ID}>Export preset</h3>
          <ul className="export-preset-list" role="menu" aria-label="Export preset">
            {EXPORT_PRESET_MENU_IDS.map((id) => (
              <li key={id} role="none">
                <button
                  type="button"
                  role="menuitemradio"
                  aria-checked={presetId === id}
                  onClick={() => choosePreset(id)}
                >
                  <span className="preset-icon-group" aria-hidden="true">
                    {id === 'youtube-1080' || id === 'landscape-4k' ? (
                      <YoutubeIcon />
                    ) : id === 'high-bitrate' ? (
                      <HighBitrateIcon />
                    ) : (
                      <ReelsIcon />
                    )}
                  </span>
                  <span className="export-preset-option-label">{EXPORT_PRESETS[id].label}</span>
                </button>
              </li>
            ))}
          </ul>
        </section>
      )}
    </section>
  );
}
