import { useMemo, useState } from 'react';
import {
  BUILTIN_LOOK_PRESETS,
  clampLookIntensity,
  resolveLookApplyDecision,
  type LookGradeAssignment,
  type LookPresetDescriptor,
  type LookTargetScope,
} from './look-lut-controller.js';
import { builtInLookUrl, ProjectLookThumbnail } from './LookThumbnail.js';
import { UploadIcon } from './icons.js';
import './LooksPanel.css';

export interface LooksPanelProps {
  readonly targetScope: LookTargetScope;
  readonly selectedClipId?: string;
  readonly selectedClipLabel?: string;
  readonly revisionId: string;
  readonly activeLookId: string;
  readonly intensity: number;
  readonly bypassed?: boolean;
  readonly comparing?: boolean;
  /** Verified downscaled Monitor sample URL; falls back to the graded reference photograph. */
  readonly monitorSampleUrl?: string;
  readonly importedLuts?: readonly LookPresetDescriptor[];
  readonly onChangeTargetScope: (scope: LookTargetScope) => void;
  readonly onApplyLook: (assignment: LookGradeAssignment) => void;
  readonly onImportCubeLut?: () => void;
  readonly onOpenColorInspector?: () => void;
  readonly onToggleCompare?: () => void;
  readonly onToggleBypass?: () => void;
}

/**
 * Minimal Looks browser and intensity footer (2C-04):
 * - Verified downscaled Monitor sample or built-in empty-timeline tonal reference (never flat swatches).
 * - Explicit Clip | Output target ownership (deselecting a clip never silently applies to Output).
 * - Compact #000000 intensity input/slider footer, + Import .cube, and Grade in Inspector shortcut.
 */
export function LooksPanel({
  targetScope,
  selectedClipId,
  selectedClipLabel,
  revisionId,
  activeLookId,
  intensity,
  bypassed = false,
  comparing = false,
  monitorSampleUrl,
  importedLuts = [],
  onChangeTargetScope,
  onApplyLook,
  onImportCubeLut,
  onOpenColorInspector,
  onToggleCompare,
  onToggleBypass,
}: LooksPanelProps) {
  const [query, setQuery] = useState('');
  const [notice, setNotice] = useState<string | undefined>(undefined);
  const allLooks = useMemo(() => [...BUILTIN_LOOK_PRESETS, ...importedLuts], [importedLuts]);
  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (q.length === 0) return allLooks;
    return allLooks.filter((look) => look.label.toLowerCase().includes(q));
  }, [allLooks, query]);

  const commitLook = (lookId: string, nextIntensity: number) => {
    const decision = resolveLookApplyDecision(
      {
        startedScope: targetScope,
        ...(targetScope === 'clip' && selectedClipId !== undefined
          ? { startedClipId: selectedClipId }
          : {}),
        startedRevisionId: revisionId,
        lookId,
        intensity: nextIntensity,
      },
      {
        activeScope: targetScope,
        ...(selectedClipId === undefined ? {} : { selectedClipId }),
        revisionId,
        bypassed,
        comparing,
      },
    );
    if (!decision.ok) {
      setNotice(
        decision.reason === 'clip-deselected'
          ? 'Select a clip or switch target to Output to apply this look.'
          : 'Target changed before applying look.',
      );
      return;
    }
    setNotice(undefined);
    onApplyLook(decision.assignment);
  };

  const intensityPercent = Math.round(clampLookIntensity(intensity) * 100);

  return (
    <section
      className="joy-looks-panel"
      aria-label="Looks browser"
      data-testid="enhance-looks-panel"
      data-target-scope={targetScope}
      data-active-look={activeLookId}
      data-intensity={intensityPercent}
      data-has-monitor-sample={monitorSampleUrl !== undefined ? 'true' : 'false'}
      data-bypassed={bypassed ? 'true' : 'false'}
      data-comparing={comparing ? 'true' : 'false'}
    >
      <div className="joy-looks-toolbar">
        <div className="joy-looks-scope-group" role="group" aria-label="Look target scope">
          <button
            type="button"
            className={`joy-looks-scope-btn${targetScope === 'clip' ? ' is-active' : ''}`}
            aria-pressed={targetScope === 'clip'}
            onClick={() => onChangeTargetScope('clip')}
          >
            Clip
          </button>
          <button
            type="button"
            className={`joy-looks-scope-btn${targetScope === 'output' ? ' is-active' : ''}`}
            aria-pressed={targetScope === 'output'}
            onClick={() => onChangeTargetScope('output')}
          >
            Output
          </button>
        </div>
        <input
          type="search"
          className="joy-looks-search"
          aria-label="Search looks"
          placeholder="Search looks"
          value={query}
          onChange={(event) => setQuery(event.currentTarget.value)}
        />
        {onImportCubeLut !== undefined && (
          <button
            type="button"
            className="joy-looks-import-btn"
            aria-label="Import .cube LUT"
            title="Import .cube LUT"
            onClick={onImportCubeLut}
          >
            <UploadIcon />
            <span>Import .cube</span>
          </button>
        )}
      </div>

      {notice !== undefined && (
        <p className="joy-looks-notice" role="status">
          {notice}
        </p>
      )}

      <div className="joy-looks-grid" role="list" aria-label="Available looks">
        {filtered.map((look) => {
          const isActive = look.id === activeLookId;
          return (
            <button
              key={look.id}
              type="button"
              role="listitem"
              className={`joy-look-card${isActive ? ' is-active' : ''}`}
              aria-pressed={isActive}
              data-look-id={look.id}
              onClick={() => commitLook(look.id, intensity)}
            >
              <span
                className={`joy-look-preview${monitorSampleUrl === undefined ? ' is-reference' : ''}`}
                style={monitorSampleUrl ? { filter: look.previewFilter } : undefined}
              >
                {monitorSampleUrl !== undefined || look.kind === 'builtin' ? (
                  <img
                    src={monitorSampleUrl ?? builtInLookUrl(look.id)}
                    alt=""
                    className="joy-look-preview-img"
                    loading="lazy"
                    decoding="async"
                    draggable={false}
                  />
                ) : (
                  <ProjectLookThumbnail assetId={look.lutAssetId ?? look.id} />
                )}
              </span>
              <span className="joy-look-label">{look.label}</span>
            </button>
          );
        })}
      </div>

      <footer className="joy-looks-footer">
        <div className="joy-looks-intensity-row">
          <label className="joy-looks-intensity-label" htmlFor="joy-looks-intensity-input">
            Intensity ({targetScope === 'clip' ? (selectedClipLabel ?? 'Clip') : 'Output'})
          </label>
          <input
            type="range"
            className="joy-looks-slider"
            aria-label="Look intensity slider"
            min={0}
            max={100}
            step={1}
            value={intensityPercent}
            onChange={(event) => commitLook(activeLookId, Number(event.currentTarget.value) / 100)}
          />
          <input
            id="joy-looks-intensity-input"
            type="number"
            className="joy-looks-number"
            aria-label="Look intensity percent"
            min={0}
            max={100}
            step={1}
            value={intensityPercent}
            onChange={(event) => commitLook(activeLookId, Number(event.currentTarget.value) / 100)}
          />
        </div>
        <div className="joy-looks-footer-actions">
          {onToggleCompare !== undefined && (
            <button
              type="button"
              className={`joy-looks-scope-btn${comparing ? ' is-active' : ''}`}
              aria-pressed={comparing}
              onClick={onToggleCompare}
            >
              Compare
            </button>
          )}
          {onToggleBypass !== undefined && (
            <button
              type="button"
              className={`joy-looks-scope-btn${bypassed ? ' is-active' : ''}`}
              aria-pressed={bypassed}
              onClick={onToggleBypass}
            >
              {bypassed ? 'Bypassed' : 'Bypass'}
            </button>
          )}
          {onOpenColorInspector !== undefined && (
            <button type="button" className="joy-looks-grade-btn" onClick={onOpenColorInspector}>
              Grade in Inspector
            </button>
          )}
        </div>
      </footer>
    </section>
  );
}
