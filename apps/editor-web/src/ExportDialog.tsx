import { useEffect, useId, useMemo, useRef, useState } from 'react';
import type { ExportPresetId } from '@joy-media/project-schema';
import { AccessibleSelect } from './components/AccessibleSelect.js';
import {
  buildQualifiedCodecOptions,
  buildQualifiedFrameRateOptions,
  buildQualifiedPresetOptions,
} from './export-delivery-capabilities.js';
import {
  DEFAULT_EXPORT_DELIVERY_DEFAULTS,
  approveExportDraft,
  createExportDraft,
  describeExportDraftTimingAndGeometry,
  recordExportDraftFailure,
  updateExportDraft,
  type ExportCodecCapabilities,
  type ExportDeliveryCodec,
  type ExportDeliveryDefaults,
  type ExportDeliveryFrameRateChoice,
  type ExportDraft,
  type ExportRangeMode,
  type ExportStageContext,
  type FrozenExportApproval,
} from './export-draft.js';
import { deterministicExportBatchFilename } from './export-range-authority.js';
import { CloseIcon } from './icons.js';
import './ExportDialog.css';

export interface ExportDialogSubmitResult {
  readonly ok: boolean;
  readonly error?: string;
}

export interface ExportDialogProps {
  readonly open: boolean;
  readonly stage: ExportStageContext;
  readonly capabilities: ExportCodecCapabilities;
  readonly defaults?: ExportDeliveryDefaults;
  readonly busy?: boolean;
  readonly onCancel: () => void;
  /**
   * Called ONLY with a validated, deeply frozen approval snapshot.
   * Return `{ ok: false, error }` on downstream failure to keep the user's draft intact.
   */
  readonly onApprove: (
    approval: FrozenExportApproval,
  ) => ExportDialogSubmitResult | Promise<ExportDialogSubmitResult>;
}

function formatDurationUs(durationUs: number): string {
  const safeSec = Math.max(0, durationUs / 1_000_000);
  const mins = Math.floor(safeSec / 60);
  const secs = (safeSec % 60).toFixed(2).padStart(5, '0');
  return `${String(mins).padStart(2, '0')}:${secs}`;
}

function formatFpsShort(fps: number): string {
  return Number.isInteger(fps) ? `${fps} fps` : `${fps.toFixed(2)} fps`;
}

/**
 * Dedicated independent Export Dialog (`7B.1-01`–`7B.1-04` / Rules 1–6).
 *
 * - Owns its own typed `ExportDraft` isolated from canvas geometry, defaults, and document history.
 * - Exposes only end-to-end qualified targets (MP4 / Still PNG), codecs (H.264 + verified HEVC/VP9),
 *   explicit delivery FPS overrides, exclusive Full/In-Out/Selected ranges, and −23 LUFS normalization.
 * - Freezes approved settings + SHA-256 fingerprint on submission; preserves draft on failure;
 *   discards edits cleanly on Cancel.
 */
export function ExportDialog({
  open,
  stage,
  capabilities,
  defaults = DEFAULT_EXPORT_DELIVERY_DEFAULTS,
  busy = false,
  onCancel,
  onApprove,
}: ExportDialogProps) {
  const titleId = useId();
  const presetLabelId = useId();
  const codecLabelId = useId();
  const fpsLabelId = useId();
  const rangeLabelId = useId();
  const outputInputId = useId();
  const closeRef = useRef<HTMLButtonElement>(null);
  const returnFocusRef = useRef<HTMLElement | null>(null);
  const submittingRef = useRef(false);

  const [draft, setDraft] = useState<ExportDraft>(() => createExportDraft(stage, defaults));
  const [submitting, setSubmitting] = useState(false);

  // Re-initialize a fresh draft from untouched defaults each time the dialog opens,
  // and restore focus to the opener when the dialog closes or unmounts.
  useEffect(() => {
    if (!open) return;
    returnFocusRef.current =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;
    submittingRef.current = false;
    setDraft(createExportDraft(stage, defaults));
    setSubmitting(false);
    closeRef.current?.focus();
    return () => {
      const target = returnFocusRef.current;
      returnFocusRef.current = null;
      if (target !== null && target.isConnected) {
        target.focus();
      }
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- intentionally reset only on open/project identity change
  }, [open, stage.projectId, stage.rootCompositionId]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented || submitting || busy) return;
      event.preventDefault();
      onCancel();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [busy, onCancel, open, submitting]);

  const presetOptions = useMemo(() => buildQualifiedPresetOptions(), []);
  const codecOptions = useMemo(
    () => buildQualifiedCodecOptions(capabilities, stage.canvas),
    [capabilities, stage.canvas],
  );
  const fpsOptions = useMemo(
    () => buildQualifiedFrameRateOptions(draft.presetId, stage.sequenceFrameRate),
    [draft.presetId, stage.sequenceFrameRate],
  );
  const timingView = useMemo(
    () => describeExportDraftTimingAndGeometry(draft, stage),
    [draft, stage],
  );

  if (!open) return null;

  const isDisabled = busy || submitting;
  const hasMarks =
    stage.markedRange !== undefined &&
    stage.markedRange.endUs > stage.markedRange.startUs &&
    stage.markedRange.endUs <= stage.sequenceDurationUs;
  const selectedCount = stage.selectedRanges?.length ?? 0;

  const activeDurationUs =
    draft.targetKind === 'still-png'
      ? 0
      : draft.rangeMode === 'in-out' && stage.markedRange !== undefined
        ? stage.markedRange.endUs - stage.markedRange.startUs
        : draft.rangeMode === 'selected' && selectedCount > 0
          ? stage.selectedRanges!.reduce((sum, r) => sum + (r.endUs - r.startUs), 0)
          : stage.sequenceDurationUs;

  const batchPreview =
    draft.targetKind === 'mp4' && draft.rangeMode === 'selected' && selectedCount > 1
      ? `${deterministicExportBatchFilename(draft.filenameStem, 0, selectedCount, 'mp4').filename} … ${deterministicExportBatchFilename(draft.filenameStem, selectedCount - 1, selectedCount, 'mp4').filename} (${selectedCount} files)`
      : undefined;

  const handleSubmit = async () => {
    if (isDisabled || submittingRef.current) return;
    const approved = approveExportDraft(draft, stage, capabilities);
    if (!approved.ok) {
      setDraft(approved.preservedDraft);
      return;
    }
    submittingRef.current = true;
    setSubmitting(true);
    try {
      const outcome = await onApprove(approved.approval);
      if (!outcome.ok) {
        setDraft((current) =>
          recordExportDraftFailure(current, outcome.error ?? 'Export could not be started.'),
        );
      }
    } catch (error) {
      setDraft((current) =>
        recordExportDraftFailure(
          current,
          error instanceof Error ? error.message : 'Export could not be started.',
        ),
      );
    } finally {
      submittingRef.current = false;
      setSubmitting(false);
    }
  };

  return (
    <div
      className="export-dialog-backdrop"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget && !isDisabled) onCancel();
      }}
    >
      <section
        className="export-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        data-export-draft-id={draft.draftId}
        data-export-target={draft.targetKind}
        data-export-preset={draft.presetId}
        data-export-range={draft.rangeMode}
      >
        <header className="export-dialog-header">
          <h2 id={titleId} className="export-dialog-title">
            Export
          </h2>
          <button
            ref={closeRef}
            type="button"
            className="export-dialog-close"
            aria-label="Close export dialog"
            title="Close export dialog"
            disabled={isDisabled}
            onClick={onCancel}
          >
            <CloseIcon />
          </button>
        </header>

        <div className="export-dialog-body">
          <div className="export-dialog-segmented" role="tablist" aria-label="Export target">
            <button
              type="button"
              role="tab"
              className="export-dialog-segment"
              data-testid="export-dialog-target-mp4"
              aria-selected={draft.targetKind === 'mp4'}
              disabled={isDisabled}
              onClick={() => setDraft((c) => updateExportDraft(c, { targetKind: 'mp4' }))}
            >
              Video (MP4)
            </button>
            <button
              type="button"
              role="tab"
              className="export-dialog-segment"
              data-testid="export-dialog-target-still"
              aria-selected={draft.targetKind === 'still-png'}
              disabled={isDisabled}
              onClick={() => setDraft((c) => updateExportDraft(c, { targetKind: 'still-png' }))}
            >
              Still Frame (PNG)
            </button>
          </div>

          {draft.targetKind === 'mp4' && (
            <>
              <div className="export-dialog-field">
                <span id={presetLabelId} className="export-dialog-label">
                  Preset
                </span>
                <AccessibleSelect<ExportPresetId>
                  value={draft.presetId}
                  options={presetOptions}
                  ariaLabelledBy={presetLabelId}
                  disabled={isDisabled}
                  onChange={(presetId) => setDraft((c) => updateExportDraft(c, { presetId }))}
                />
              </div>

              <div className="export-dialog-row-2">
                <div className="export-dialog-field">
                  <span id={codecLabelId} className="export-dialog-label">
                    Codec
                  </span>
                  <AccessibleSelect<ExportDeliveryCodec>
                    value={draft.videoCodec}
                    options={codecOptions}
                    ariaLabelledBy={codecLabelId}
                    disabled={isDisabled}
                    onChange={(videoCodec) => setDraft((c) => updateExportDraft(c, { videoCodec }))}
                  />
                </div>

                <div className="export-dialog-field">
                  <span id={fpsLabelId} className="export-dialog-label">
                    Delivery FPS
                  </span>
                  <AccessibleSelect<ExportDeliveryFrameRateChoice>
                    value={draft.frameRateChoice}
                    options={fpsOptions}
                    ariaLabelledBy={fpsLabelId}
                    disabled={isDisabled}
                    onChange={(frameRateChoice) =>
                      setDraft((c) => updateExportDraft(c, { frameRateChoice }))
                    }
                  />
                </div>
              </div>

              <div className="export-dialog-field">
                <span id={rangeLabelId} className="export-dialog-label">
                  Range
                </span>
                <div
                  className="export-dialog-segmented"
                  role="radiogroup"
                  aria-labelledby={rangeLabelId}
                >
                  {(
                    [
                      { id: 'full', label: 'Full Timeline' },
                      {
                        id: 'in-out',
                        label: hasMarks ? 'In/Out Range' : 'In/Out Range (Unset)',
                      },
                      {
                        id: 'selected',
                        label: selectedCount > 0 ? `Selected (${selectedCount})` : 'Selected Clips',
                      },
                    ] as const satisfies readonly {
                      readonly id: ExportRangeMode;
                      readonly label: string;
                    }[]
                  ).map((mode) => {
                    const unavailableReason =
                      mode.id === 'in-out' && !hasMarks
                        ? 'Set In and Out points on the timeline first'
                        : mode.id === 'selected' && selectedCount === 0
                          ? 'Select one or more clips on the timeline first'
                          : undefined;
                    return (
                      <button
                        key={mode.id}
                        type="button"
                        role="radio"
                        className="export-dialog-segment"
                        data-testid={`export-dialog-range-${mode.id}`}
                        aria-checked={draft.rangeMode === mode.id}
                        disabled={isDisabled || unavailableReason !== undefined}
                        title={unavailableReason}
                        onClick={() =>
                          setDraft((c) => updateExportDraft(c, { rangeMode: mode.id }))
                        }
                      >
                        {mode.label}
                      </button>
                    );
                  })}
                </div>
              </div>

              <label
                className="export-dialog-checkbox-row"
                title="EBU R128 broadcast loudness target (−23 LUFS)"
              >
                <input
                  type="checkbox"
                  className="export-dialog-checkbox"
                  data-testid="export-dialog-normalize"
                  checked={draft.audioNormalization === 'ebu-r128'}
                  disabled={isDisabled}
                  onChange={(event) => {
                    const checked = event.currentTarget.checked;
                    setDraft((c) =>
                      updateExportDraft(c, {
                        audioNormalization: checked ? 'ebu-r128' : 'off',
                      }),
                    );
                  }}
                />
                <span>Normalize audio (−23 LUFS)</span>
              </label>
            </>
          )}

          <div className="export-dialog-field">
            <label htmlFor={outputInputId} className="export-dialog-label">
              Output
            </label>
            <div className="export-dialog-output-row">
              <input
                id={outputInputId}
                type="text"
                dir="auto"
                className="export-dialog-input"
                value={draft.filenameStem}
                disabled={isDisabled}
                onChange={(event) => {
                  const filenameStem = event.currentTarget.value;
                  setDraft((c) => updateExportDraft(c, { filenameStem }));
                }}
              />
              <span className="export-dialog-ext">
                {draft.targetKind === 'still-png' ? '.png' : '.mp4'}
              </span>
            </div>
            {batchPreview !== undefined && (
              <p className="export-dialog-batch-preview" data-testid="export-batch-preview">
                {batchPreview}
              </p>
            )}
          </div>

          <div className="export-dialog-specs" data-testid="export-stage-specs">
            <span>
              Canvas {timingView.canvasWidth}×{timingView.canvasHeight} (
              {timingView.canvasAspectLabel})
            </span>
            <span>Seq {formatFpsShort(timingView.sequenceFps)}</span>
            {draft.targetKind === 'mp4' && (
              <span>Delivery {formatFpsShort(timingView.deliveryFps)}</span>
            )}
            {timingView.monitorGuideLabel !== undefined && (
              <span>Guide {timingView.monitorGuideLabel}</span>
            )}
          </div>

          {draft.lastError !== undefined && (
            <p className="export-dialog-error" role="alert">
              {draft.lastError}
            </p>
          )}
        </div>

        <footer className="export-dialog-footer">
          <span className="export-dialog-summary" data-testid="export-dialog-summary">
            {draft.targetKind === 'still-png'
              ? `${timingView.canvasWidth}×${timingView.canvasHeight} · Frame ${formatDurationUs(stage.playheadTimeUs)}`
              : `${timingView.canvasWidth}×${timingView.canvasHeight} · ${formatFpsShort(timingView.deliveryFps)} · ${formatDurationUs(activeDurationUs)}`}
          </span>
          <div className="export-dialog-actions">
            <button
              type="button"
              className="export-dialog-btn"
              disabled={isDisabled}
              onClick={onCancel}
            >
              Cancel
            </button>
            <button
              type="button"
              className="export-dialog-btn export-dialog-btn--primary"
              data-testid="export-dialog-submit"
              aria-label={
                draft.targetKind === 'still-png' ? 'Start PNG export' : 'Start MP4 export'
              }
              disabled={isDisabled}
              onClick={() => void handleSubmit()}
            >
              {draft.targetKind === 'still-png' ? 'Export PNG' : 'Export MP4'}
            </button>
          </div>
        </footer>
      </section>
    </div>
  );
}
