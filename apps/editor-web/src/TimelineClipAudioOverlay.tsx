import { useState, type KeyboardEvent } from 'react';
import './TimelineClipAudioOverlay.css';

export const MIN_RUBBERBAND_GAIN_DB = -60;
export const MAX_RUBBERBAND_GAIN_DB = 12;

export interface ClipAudioOverlayCommit {
  readonly clipId: string;
  readonly kind: 'gain' | 'fadeIn' | 'fadeOut';
  readonly value: number;
}

export interface TimelineClipAudioOverlayProps {
  readonly clipId: string;
  readonly clipDurationUs: number;
  readonly clipWidthPx: number;
  readonly gainDb: number;
  readonly fadeInUs: number;
  readonly fadeOutUs: number;
  readonly locked?: boolean | undefined;
  /** Authoritative commit callback dispatching one undoable audio command per gesture. */
  readonly onCommit: (edit: ClipAudioOverlayCommit) => void;
}

function clampGainDb(db: number): number {
  return Math.max(MIN_RUBBERBAND_GAIN_DB, Math.min(MAX_RUBBERBAND_GAIN_DB, Math.round(db * 2) / 2));
}

function clampFadeUs(valueUs: number, clipDurationUs: number, otherFadeUs: number): number {
  const maxFade = Math.max(0, clipDurationUs - otherFadeUs);
  return Math.max(0, Math.min(maxFade, Math.round(valueUs)));
}

/** Map gainDb in [-60, +12] to vertical percentage (10% = +12dB, 90% = -60dB). */
export function gainDbToPercentY(gainDb: number): number {
  const clamped = clampGainDb(gainDb);
  const ratio = (clamped - MIN_RUBBERBAND_GAIN_DB) / (MAX_RUBBERBAND_GAIN_DB - MIN_RUBBERBAND_GAIN_DB);
  return 90 - ratio * 80;
}

/**
 * Compact hover/focus volume rubberband & fade handles with transient preview,
 * Escape cancel, and single-history-entry commit via authoritative clip audio commands (5B-09).
 */
export function TimelineClipAudioOverlay({
  clipId,
  clipDurationUs,
  clipWidthPx,
  gainDb,
  fadeInUs,
  fadeOutUs,
  locked = false,
  onCommit,
}: TimelineClipAudioOverlayProps) {
  const [preview, setPreview] = useState<ClipAudioOverlayCommit | undefined>(undefined);

  const activeGainDb = preview?.kind === 'gain' ? preview.value : gainDb;
  const activeFadeInUs = preview?.kind === 'fadeIn' ? preview.value : fadeInUs;
  const activeFadeOutUs = preview?.kind === 'fadeOut' ? preview.value : fadeOutUs;

  const fadeInPct = clipDurationUs > 0 ? Math.min(100, (activeFadeInUs / clipDurationUs) * 100) : 0;
  const fadeOutPct =
    clipDurationUs > 0 ? Math.min(100, (activeFadeOutUs / clipDurationUs) * 100) : 0;
  const fadeStepUs = Math.max(50_000, Math.round(clipDurationUs / 40));

  const commitPreview = (next: ClipAudioOverlayCommit | undefined) => {
    setPreview(undefined);
    if (next === undefined || locked) return;
    if (next.kind === 'gain' && next.value === gainDb) return;
    if (next.kind === 'fadeIn' && next.value === fadeInUs) return;
    if (next.kind === 'fadeOut' && next.value === fadeOutUs) return;
    onCommit(next);
  };

  const onGainKeyDown = (event: KeyboardEvent<HTMLButtonElement>) => {
    if (locked) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      setPreview(undefined);
      return;
    }
    if (event.key === 'Enter') {
      event.preventDefault();
      commitPreview(preview);
      return;
    }
    if (event.key === 'ArrowUp' || event.key === 'ArrowDown') {
      event.preventDefault();
      const delta = event.key === 'ArrowUp' ? 1 : -1;
      const nextValue = clampGainDb(activeGainDb + delta);
      setPreview({ clipId, kind: 'gain', value: nextValue });
    }
  };

  const onFadeKeyDown =
    (which: 'fadeIn' | 'fadeOut') => (event: KeyboardEvent<HTMLButtonElement>) => {
      if (locked) return;
      if (event.key === 'Escape') {
        event.preventDefault();
        setPreview(undefined);
        return;
      }
      if (event.key === 'Enter') {
        event.preventDefault();
        commitPreview(preview);
        return;
      }
      if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
        event.preventDefault();
        const dir =
          which === 'fadeIn'
            ? event.key === 'ArrowRight'
              ? 1
              : -1
            : event.key === 'ArrowLeft'
              ? 1
              : -1;
        const current = which === 'fadeIn' ? activeFadeInUs : activeFadeOutUs;
        const other = which === 'fadeIn' ? activeFadeOutUs : activeFadeInUs;
        const nextValue = clampFadeUs(current + dir * fadeStepUs, clipDurationUs, other);
        setPreview({ clipId, kind: which, value: nextValue });
      }
    };

  if (clipWidthPx < 24) return null;

  return (
    <div
      className={`timeline-clip-audio-overlay${preview !== undefined ? ' is-active' : ''}`}
      data-testid={`clip-audio-overlay-${clipId}`}
      data-gain-db={activeGainDb}
      data-fade-in-us={activeFadeInUs}
      data-fade-out-us={activeFadeOutUs}
    >
      {fadeInPct > 0 && (
        <span
          className="timeline-clip-fade-shade is-in"
          style={{ width: `${fadeInPct}%` }}
          aria-hidden="true"
        />
      )}
      {fadeOutPct > 0 && (
        <span
          className="timeline-clip-fade-shade is-out"
          style={{ width: `${fadeOutPct}%` }}
          aria-hidden="true"
        />
      )}

      <button
        type="button"
        className="timeline-clip-rubberband-hit"
        aria-label={`Clip ${clipId} volume rubberband ${activeGainDb.toFixed(1)} dB`}
        title={`Volume ${activeGainDb.toFixed(1)} dB (Arrow Up/Down, Enter commit, Esc cancel)`}
        disabled={locked}
        style={{ top: `${gainDbToPercentY(activeGainDb)}%` }}
        onKeyDown={onGainKeyDown}
        onBlur={() => commitPreview(preview)}
      >
        <span className="timeline-clip-rubberband-line" aria-hidden="true" />
      </button>

      <button
        type="button"
        className="timeline-clip-fade-handle"
        aria-label={`Clip ${clipId} fade in ${(activeFadeInUs / 1_000_000).toFixed(2)}s`}
        title={`Fade in ${(activeFadeInUs / 1_000_000).toFixed(2)}s (Arrow Left/Right, Enter commit, Esc cancel)`}
        disabled={locked}
        style={{ left: `calc(${fadeInPct}% - 2px)` }}
        onKeyDown={onFadeKeyDown('fadeIn')}
        onBlur={() => commitPreview(preview)}
      />

      <button
        type="button"
        className="timeline-clip-fade-handle"
        aria-label={`Clip ${clipId} fade out ${(activeFadeOutUs / 1_000_000).toFixed(2)}s`}
        title={`Fade out ${(activeFadeOutUs / 1_000_000).toFixed(2)}s (Arrow Left/Right, Enter commit, Esc cancel)`}
        disabled={locked}
        style={{ right: `calc(${fadeOutPct}% - 2px)` }}
        onKeyDown={onFadeKeyDown('fadeOut')}
        onBlur={() => commitPreview(preview)}
      />

      {preview !== undefined && (
        <span className="timeline-clip-audio-readout" role="status">
          {preview.kind === 'gain'
            ? `${preview.value >= 0 ? '+' : ''}${preview.value.toFixed(1)} dB`
            : `${preview.kind === 'fadeIn' ? 'Fade In' : 'Fade Out'} ${(preview.value / 1_000_000).toFixed(2)}s`}
        </span>
      )}
    </div>
  );
}
