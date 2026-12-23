import { useCallback, useRef } from 'react';
import {
  formatRulerLabel,
  formatFrameLabel,
  pixelToTime,
  type RulerTick,
  type TimelineViewport,
} from '@joy-media/timeline-engine';

import { frameIndexAtUs, frameStartUs, type Rational } from '@joy-media/project-schema';

const SEEK_SNAP_US = 100_000;

export interface TimelineRulerProps {
  readonly durationUs: number;
  readonly playheadUs: number;
  readonly viewport: TimelineViewport;
  readonly widthPx: number;
  readonly frameRate?: Rational;
  readonly ticks: readonly RulerTick[];
  readonly onSeek: (timeUs: number) => void;
  readonly onContextMenu?: (timeUs: number, clientX: number, clientY: number) => void;
}

function snapSeek(timeUs: number, durationUs: number): number {
  const snapped = Math.round(timeUs / SEEK_SNAP_US) * SEEK_SNAP_US;
  return Math.min(durationUs, Math.max(0, snapped));
}

/** NLE scrub ruler — major/minor ticks + pointer seek (role=slider). */
export function TimelineRuler({
  durationUs,
  playheadUs,
  viewport,
  widthPx,
  ticks,
  frameRate,
  onSeek,
  onContextMenu,
}: TimelineRulerProps) {
  const rootRef = useRef<HTMLDivElement>(null);
  const dragging = useRef(false);

  const seekFromClientX = useCallback(
    (clientX: number) => {
      const el = rootRef.current;
      if (el === null) return;
      const rect = el.getBoundingClientRect();
      const localX = clientX - rect.left;
      const timeUs = pixelToTime(localX, viewport);
      if (!frameRate) return onSeek(snapSeek(timeUs, durationUs));
      const frame = frameIndexAtUs(timeUs, frameRate);
      const before = frameStartUs(frame, frameRate);
      const after = frameStartUs(frame + 1, frameRate);
      onSeek(Math.min(durationUs, timeUs - before <= after - timeUs ? before : after));
    },
    [durationUs, onSeek, viewport, frameRate],
  );

  return (
    <div
      ref={rootRef}
      className="timeline-ruler"
      style={{ width: widthPx }}
      role="slider"
      tabIndex={0}
      // Space is not a slider key: with the playhead focused it plays and pauses like anywhere on the editor.
      data-editor-space-surface=""
      aria-label="Playhead"
      aria-valuemin={0}
      aria-valuemax={durationUs}
      aria-valuenow={playheadUs}
      aria-valuetext={
        frameRate ? formatFrameLabel(playheadUs, frameRate) : formatRulerLabel(playheadUs)
      }
      aria-keyshortcuts="ArrowLeft ArrowRight ArrowUp ArrowDown Shift+ArrowLeft Shift+ArrowRight Home End"
      onPointerDown={(event) => {
        event.currentTarget.setPointerCapture(event.pointerId);
        dragging.current = true;
        seekFromClientX(event.clientX);
      }}
      onPointerMove={(event) => {
        if (!dragging.current) return;
        seekFromClientX(event.clientX);
      }}
      onPointerUp={() => {
        dragging.current = false;
      }}
      onPointerCancel={() => {
        dragging.current = false;
      }}
      onKeyDown={(event) => {
        if (frameRate && ['ArrowLeft', 'ArrowDown', 'ArrowRight', 'ArrowUp'].includes(event.key)) {
          // Keep the editor's second / tenth-second transport at overview scale.
          // Frame stepping belongs to the detail scale, where frame labels are visible.
          if (
            viewport.pixelsPerSecond < 192 &&
            (event.key === 'ArrowLeft' || event.key === 'ArrowRight')
          ) {
            event.preventDefault();
            event.stopPropagation();
            const step = event.shiftKey ? 100_000 : 1_000_000;
            const delta = event.key === 'ArrowRight' ? step : -step;
            onSeek(Math.max(0, Math.min(durationUs, playheadUs + delta)));
            return;
          }
          event.preventDefault();
          event.stopPropagation();
          const forward = event.key === 'ArrowRight' || event.key === 'ArrowUp';
          const index = frameIndexAtUs(playheadUs, frameRate);
          const correction = !forward && frameStartUs(index, frameRate) < playheadUs ? 1 : 0;
          const delta = (forward ? 1 : -1) * (event.shiftKey ? 10 : 1);
          onSeek(
            Math.min(durationUs, frameStartUs(Math.max(0, index + correction + delta), frameRate)),
          );
          return;
        }
        const step = SEEK_SNAP_US * (event.shiftKey ? 10 : 1);
        if (event.key === 'ArrowLeft' || event.key === 'ArrowDown') {
          event.preventDefault();
          onSeek(snapSeek(playheadUs - step, durationUs));
        } else if (event.key === 'ArrowRight' || event.key === 'ArrowUp') {
          event.preventDefault();
          onSeek(snapSeek(playheadUs + step, durationUs));
        } else if (event.key === 'Home') {
          event.preventDefault();
          onSeek(0);
        } else if (event.key === 'End') {
          event.preventDefault();
          onSeek(durationUs);
        }
      }}
      onContextMenu={(event) => {
        if (onContextMenu) {
          event.preventDefault();
          event.stopPropagation();
          const el = event.currentTarget;
          const rect = el.getBoundingClientRect();
          const localX = event.clientX - rect.left;
          const timeUs = pixelToTime(localX, viewport);
          onContextMenu(timeUs, event.clientX, event.clientY);
        }
      }}
    >
      {ticks.map((tick) => (
        <span
          key={`${tick.timeUs}-${tick.major ? 'M' : 'm'}`}
          className={
            tick.major
              ? `timeline-ruler-tick major${tick.timeUs === 0 ? ' timeline-ruler-tick--origin' : tick.xPx >= widthPx - 40 ? ' timeline-ruler-tick--end' : ''}`
              : 'timeline-ruler-tick'
          }
          style={{ left: `${tick.xPx}px` }}
          aria-hidden="true"
        >
          {tick.major
            ? frameRate && viewport.pixelsPerSecond >= 192
              ? formatFrameLabel(tick.timeUs, frameRate)
              : formatRulerLabel(tick.timeUs) +
                (tick.timeUs % 1_000_000 === 0
                  ? ''
                  : '.' +
                    String(tick.timeUs % 1_000_000)
                      .padStart(6, '0')
                      .replace(/0+$/, ''))
            : null}
        </span>
      ))}
    </div>
  );
}

export function TimelineTracksGrid({
  ticks,
  widthPx,
}: {
  readonly ticks: readonly RulerTick[];
  readonly widthPx: number;
}) {
  return (
    <div className="timeline-tracks-grid" style={{ width: widthPx }} aria-hidden="true">
      {ticks.map((tick) => (
        <span
          key={`${tick.timeUs}-${tick.major ? 'M' : 'm'}`}
          className={tick.major ? 'timeline-grid-line major' : 'timeline-grid-line'}
          style={{ left: `${tick.xPx}px` }}
        />
      ))}
    </div>
  );
}
