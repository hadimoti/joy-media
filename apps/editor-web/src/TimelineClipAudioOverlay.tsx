import { useRef, useState, type KeyboardEvent, type PointerEvent } from 'react';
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
  readonly clipLabel?: string | undefined;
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
  const ratio =
    (clamped - MIN_RUBBERBAND_GAIN_DB) / (MAX_RUBBERBAND_GAIN_DB - MIN_RUBBERBAND_GAIN_DB);
  return 90 - ratio * 80;
}

interface PointerDragState {
  readonly kind: 'gain' | 'fadeIn' | 'fadeOut';
  readonly pointerId: number;
  readonly startClientX: number;
  readonly startClientY: number;
  readonly startValue: number;
  readonly overlayHeightPx: number;
}

/**
 * Compact hover/focus volume rubberband & fade handles with pointer drag & keyboard
 * transient preview, Escape/pointercancel revert, and single-history-entry commit
 * via authoritative clip audio commands (5B-09).
 */
export function TimelineClipAudioOverlay({
  clipId,
  clipLabel,
  clipDurationUs,
  clipWidthPx,
  gainDb,
  fadeInUs,
  fadeOutUs,
  locked = false,
  onCommit,
}: TimelineClipAudioOverlayProps) {
  const overlayRef = useRef<HTMLDivElement | null>(null);
  const dragRef = useRef<PointerDragState | null>(null);
  const previewRef = useRef<ClipAudioOverlayCommit | undefined>(undefined);
  const [preview, setPreview] = useState<ClipAudioOverlayCommit | undefined>(undefined);

  const setPreviewSynced = (next: ClipAudioOverlayCommit | undefined) => {
    previewRef.current = next;
    setPreview(next);
  };

  const activeGainDb = preview?.kind === 'gain' ? preview.value : gainDb;
  const activeFadeInUs = preview?.kind === 'fadeIn' ? preview.value : fadeInUs;
  const activeFadeOutUs = preview?.kind === 'fadeOut' ? preview.value : fadeOutUs;

  const fadeInPct = clipDurationUs > 0 ? Math.min(100, (activeFadeInUs / clipDurationUs) * 100) : 0;
  const fadeOutPct =
    clipDurationUs > 0 ? Math.min(100, (activeFadeOutUs / clipDurationUs) * 100) : 0;
  const fadeStepUs = Math.max(50_000, Math.round(clipDurationUs / 40));

  const commitPreview = (next: ClipAudioOverlayCommit | undefined) => {
    dragRef.current = null;
    setPreviewSynced(undefined);
    if (next === undefined || locked) return;
    if (next.kind === 'gain' && next.value === gainDb) return;
    if (next.kind === 'fadeIn' && next.value === fadeInUs) return;
    if (next.kind === 'fadeOut' && next.value === fadeOutUs) return;
    onCommit(next);
  };

  const cancelPreview = () => {
    dragRef.current = null;
    setPreviewSynced(undefined);
  };

  const beginPointerDrag =
    (kind: 'gain' | 'fadeIn' | 'fadeOut') => (event: PointerEvent<HTMLButtonElement>) => {
      if (locked || event.button !== 0) return;
      event.stopPropagation();
      if (typeof event.currentTarget.setPointerCapture === 'function') {
        try {
          event.currentTarget.setPointerCapture(event.pointerId);
        } catch {
          // jsdom synthetic events may not have an active pointerId
        }
      }
      const rect = overlayRef.current?.getBoundingClientRect();
      const overlayHeightPx = rect && rect.height > 0 ? rect.height : 36;
      const startValue = kind === 'gain' ? gainDb : kind === 'fadeIn' ? fadeInUs : fadeOutUs;
      dragRef.current = {
        kind,
        pointerId: event.pointerId,
        startClientX: event.clientX,
        startClientY: event.clientY,
        startValue,
        overlayHeightPx,
      };
      setPreviewSynced({ clipId, kind, value: startValue });
    };

  const onPointerMove = (event: PointerEvent<HTMLButtonElement>) => {
    const drag = dragRef.current;
    if (drag === null || drag.pointerId !== event.pointerId) return;
    event.stopPropagation();
    if (drag.kind === 'gain') {
      const usableHeight = Math.max(12, drag.overlayHeightPx * 0.8);
      const deltaY = drag.startClientY - event.clientY;
      const deltaDb = (deltaY / usableHeight) * (MAX_RUBBERBAND_GAIN_DB - MIN_RUBBERBAND_GAIN_DB);
      setPreviewSynced({
        clipId,
        kind: 'gain',
        value: clampGainDb(drag.startValue + deltaDb),
      });
      return;
    }
    const safeWidth = Math.max(1, clipWidthPx);
    const deltaX =
      drag.kind === 'fadeIn'
        ? event.clientX - drag.startClientX
        : drag.startClientX - event.clientX;
    const deltaUs = (deltaX / safeWidth) * clipDurationUs;
    const other = drag.kind === 'fadeIn' ? fadeOutUs : fadeInUs;
    setPreviewSynced({
      clipId,
      kind: drag.kind,
      value: clampFadeUs(drag.startValue + deltaUs, clipDurationUs, other),
    });
  };

  const onPointerUp = (event: PointerEvent<HTMLButtonElement>) => {
    const drag = dragRef.current;
    if (drag === null || drag.pointerId !== event.pointerId) return;
    event.stopPropagation();
    commitPreview(previewRef.current);
  };

  const onPointerCancel = (event: PointerEvent<HTMLButtonElement>) => {
    const drag = dragRef.current;
    if (drag === null || drag.pointerId !== event.pointerId) return;
    event.stopPropagation();
    cancelPreview();
  };

  const onGainKeyDown = (event: KeyboardEvent<HTMLButtonElement>) => {
    if (locked) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      cancelPreview();
      return;
    }
    if (event.key === 'Enter') {
      event.preventDefault();
      commitPreview(previewRef.current);
      return;
    }
    if (event.key === 'ArrowUp' || event.key === 'ArrowDown') {
      event.preventDefault();
      const delta = event.key === 'ArrowUp' ? 1 : -1;
      const nextValue = clampGainDb(activeGainDb + delta);
      setPreviewSynced({ clipId, kind: 'gain', value: nextValue });
    }
  };

  const onFadeKeyDown =
    (which: 'fadeIn' | 'fadeOut') => (event: KeyboardEvent<HTMLButtonElement>) => {
      if (locked) return;
      if (event.key === 'Escape') {
        event.preventDefault();
        cancelPreview();
        return;
      }
      if (event.key === 'Enter') {
        event.preventDefault();
        commitPreview(previewRef.current);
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
        setPreviewSynced({ clipId, kind: which, value: nextValue });
      }
    };

  if (clipWidthPx < 24) return null;

  return (
    <div
      ref={overlayRef}
      className={`timeline-clip-audio-overlay${preview !== undefined ? ' is-active' : ''}`}
      data-testid={`clip-audio-overlay-${clipId}`}
      data-preview-active={preview !== undefined ? 'true' : 'false'}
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
        data-testid="clip-audio-gain-handle"
        aria-label={`Clip ${clipLabel?.trim() || clipId} volume rubberband ${activeGainDb.toFixed(1)} dB`}
        title={`Volume ${activeGainDb.toFixed(1)} dB (Drag or Arrow Up/Down, Enter commit, Esc cancel)`}
        disabled={locked}
        style={{ top: `${gainDbToPercentY(activeGainDb)}%` }}
        onPointerDown={beginPointerDrag('gain')}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerCancel={onPointerCancel}
        onLostPointerCapture={onPointerCancel}
        onKeyDown={onGainKeyDown}
        onBlur={() => {
          if (dragRef.current === null) commitPreview(previewRef.current);
        }}
      >
        <span className="timeline-clip-rubberband-line" aria-hidden="true" />
      </button>

      <button
        type="button"
        className="timeline-clip-fade-handle"
        data-testid="clip-audio-fade-in-handle"
        aria-label={`Clip ${clipLabel?.trim() || clipId} fade in ${(activeFadeInUs / 1_000_000).toFixed(2)}s`}
        title={`Fade in ${(activeFadeInUs / 1_000_000).toFixed(2)}s (Drag or Arrow Left/Right, Enter commit, Esc cancel)`}
        disabled={locked}
        style={{ left: `calc(${fadeInPct}% - 2px)` }}
        onPointerDown={beginPointerDrag('fadeIn')}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerCancel={onPointerCancel}
        onLostPointerCapture={onPointerCancel}
        onKeyDown={onFadeKeyDown('fadeIn')}
        onBlur={() => {
          if (dragRef.current === null) commitPreview(previewRef.current);
        }}
      />

      <button
        type="button"
        className="timeline-clip-fade-handle"
        data-testid="clip-audio-fade-out-handle"
        aria-label={`Clip ${clipLabel?.trim() || clipId} fade out ${(activeFadeOutUs / 1_000_000).toFixed(2)}s`}
        title={`Fade out ${(activeFadeOutUs / 1_000_000).toFixed(2)}s (Drag or Arrow Left/Right, Enter commit, Esc cancel)`}
        disabled={locked}
        style={{ right: `calc(${fadeOutPct}% - 2px)` }}
        onPointerDown={beginPointerDrag('fadeOut')}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerCancel={onPointerCancel}
        onLostPointerCapture={onPointerCancel}
        onKeyDown={onFadeKeyDown('fadeOut')}
        onBlur={() => {
          if (dragRef.current === null) commitPreview(previewRef.current);
        }}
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
