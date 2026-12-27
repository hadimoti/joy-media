import { useCallback, useEffect, useRef, useState } from 'react';
import { pixelToTime, type RulerTick, type TimelineViewport } from '@joy-media/timeline-engine';
import { frameIndexAtUs, frameStartUs, type Rational } from '@joy-media/project-schema';
import { formatMonitorTimecode } from './monitor/monitor-timecode.js';
import {
  formatPrecisionRulerLabel,
  readDevicePixelRatio,
  type PrecisionRulerTick,
} from './timeline-ruler-scale.js';
import './TimelineRuler.css';

const SEEK_SNAP_US = 100_000;
const DETAIL_KEYBOARD_STEP_PPS = 120;
const END_LABEL_THRESHOLD_PX = 48;

export type TimelineRulerTick = RulerTick | PrecisionRulerTick;

export interface TimelineRulerProps {
  readonly durationUs: number;
  readonly playheadUs: number;
  readonly viewport: TimelineViewport;
  readonly widthPx: number;
  readonly frameRate?: Rational;
  readonly ticks: readonly TimelineRulerTick[];
  readonly onSeek: (timeUs: number) => void;
  readonly onContextMenu?: (timeUs: number, clientX: number, clientY: number) => void;
}

/** Subscribe to window DPR changes so moving between 1x and HiDPI displays re-snaps ticks. */
export function useDevicePixelRatio(): number {
  const [dpr, setDpr] = useState<number>(() => readDevicePixelRatio());

  useEffect(() => {
    const current = readDevicePixelRatio();
    if (current !== dpr) {
      setDpr(current);
      return;
    }
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return;

    let mediaQuery: MediaQueryList;
    try {
      mediaQuery = window.matchMedia(`(resolution: ${dpr}dppx)`);
    } catch {
      return;
    }

    const handleChange = () => {
      const next = readDevicePixelRatio();
      setDpr((prev) => (prev === next ? prev : next));
    };

    if (typeof mediaQuery.addEventListener === 'function') {
      mediaQuery.addEventListener('change', handleChange, { once: true });
      return () => mediaQuery.removeEventListener('change', handleChange);
    }
    if (typeof mediaQuery.addListener === 'function') {
      mediaQuery.addListener(handleChange);
      return () => mediaQuery.removeListener(handleChange);
    }
    return;
  }, [dpr]);

  return dpr;
}

function snapSeek(timeUs: number, durationUs: number): number {
  const snapped = Math.round(timeUs / SEEK_SNAP_US) * SEEK_SNAP_US;
  return Math.min(durationUs, Math.max(0, snapped));
}

function resolveMajorTickPresentation(
  tick: TimelineRulerTick,
  frameRate: Rational | undefined,
): { readonly label: string; readonly subSecond: boolean } {
  const precision = tick as PrecisionRulerTick;
  if (precision.label !== undefined) {
    return {
      label: precision.label,
      subSecond: precision.subSecondMajor === true,
    };
  }
  const label = formatPrecisionRulerLabel(tick.timeUs, frameRate, precision.frameIndex);
  const subSecond =
    precision.subSecondMajor !== undefined
      ? precision.subSecondMajor
      : frameRate !== undefined
        ? label.endsWith('f')
        : tick.timeUs % 1_000_000 !== 0;
  return { label, subSecond };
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
        frameRate
          ? formatMonitorTimecode(playheadUs, frameRate)
          : formatPrecisionRulerLabel(playheadUs)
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
            viewport.pixelsPerSecond < DETAIL_KEYBOARD_STEP_PPS &&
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
      {ticks.map((tick) => {
        if (!tick.major) {
          return (
            <span
              key={`${tick.timeUs}-m`}
              className="timeline-ruler-tick"
              style={{ left: `${tick.xPx}px` }}
              aria-hidden="true"
            />
          );
        }
        const { label, subSecond } = resolveMajorTickPresentation(tick, frameRate);
        const edgeClass =
          tick.timeUs === 0
            ? ' timeline-ruler-tick--origin'
            : tick.xPx >= widthPx - END_LABEL_THRESHOLD_PX
              ? ' timeline-ruler-tick--end'
              : '';
        const subSecondClass = subSecond ? ' timeline-ruler-tick--subsecond' : '';
        return (
          <span
            key={`${tick.timeUs}-M`}
            className={`timeline-ruler-tick major${subSecondClass}${edgeClass}`}
            style={{ left: `${tick.xPx}px` }}
            aria-hidden="true"
          >
            <span className="timeline-ruler-tick-label">{label}</span>
          </span>
        );
      })}
    </div>
  );
}

export function TimelineTracksGrid({
  ticks,
  widthPx,
}: {
  readonly ticks: readonly TimelineRulerTick[];
  readonly widthPx: number;
}) {
  return (
    <div className="timeline-tracks-grid" style={{ width: widthPx }} aria-hidden="true">
      {ticks.map((tick) => {
        if (!tick.major && (tick as PrecisionRulerTick).showGridLine === false) {
          return null;
        }
        return (
          <span
            key={`${tick.timeUs}-${tick.major ? 'M' : 'm'}`}
            className={tick.major ? 'timeline-grid-line major' : 'timeline-grid-line'}
            style={{ left: `${tick.xPx}px` }}
          />
        );
      })}
    </div>
  );
}
