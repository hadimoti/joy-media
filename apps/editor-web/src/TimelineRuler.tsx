import { memo, useCallback, useEffect, useRef, useState, type RefObject } from 'react';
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

const TimelineRulerTicks = memo(function TimelineRulerTicks({
  ticks,
  widthPx,
  frameRate,
}: {
  readonly ticks: readonly TimelineRulerTick[];
  readonly widthPx: number;
  readonly frameRate: Rational | undefined;
}) {
  return (
    <>
      {ticks.map((tick, index) => {
        if (!tick.major) {
          return (
            <span
              key={index}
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
            key={index}
            className={`timeline-ruler-tick major${subSecondClass}${edgeClass}`}
            style={{ left: `${tick.xPx}px` }}
            aria-hidden="true"
          >
            <span className="timeline-ruler-tick-label">{label}</span>
          </span>
        );
      })}
    </>
  );
});

/** NLE scrub ruler — major/minor ticks + pointer seek (role=slider). */
export const TimelineRuler = memo(function TimelineRuler({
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
  const dragRectLeftRef = useRef<number | undefined>(undefined);
  const lastSentTimeUsRef = useRef<number | undefined>(undefined);
  const pendingClientXRef = useRef<number | undefined>(undefined);
  const rafIdRef = useRef<number | undefined>(undefined);
  const rafActiveRef = useRef(false);

  const cancelPendingSeekRaf = useCallback(() => {
    if (rafIdRef.current !== undefined) {
      cancelAnimationFrame(rafIdRef.current);
      rafIdRef.current = undefined;
    }
    rafActiveRef.current = false;
    pendingClientXRef.current = undefined;
  }, []);

  useEffect(() => cancelPendingSeekRaf, [cancelPendingSeekRaf]);

  const seekFromClientX = useCallback(
    (clientX: number, cachedRectLeft?: number) => {
      const el = rootRef.current;
      if (el === null && cachedRectLeft === undefined) return;
      const rectLeft = cachedRectLeft ?? el!.getBoundingClientRect().left;
      const localX = clientX - rectLeft;
      const timeUs = pixelToTime(localX, viewport);
      let nextTimeUs: number;
      if (!frameRate) {
        nextTimeUs = snapSeek(timeUs, durationUs);
      } else {
        const frame = frameIndexAtUs(timeUs, frameRate);
        const before = frameStartUs(frame, frameRate);
        const after = frameStartUs(frame + 1, frameRate);
        nextTimeUs = Math.min(durationUs, timeUs - before <= after - timeUs ? before : after);
      }
      if (nextTimeUs === lastSentTimeUsRef.current) return;
      lastSentTimeUsRef.current = nextTimeUs;
      onSeek(nextTimeUs);
    },
    [durationUs, onSeek, viewport, frameRate],
  );
  const seekFromClientXRef = useRef(seekFromClientX);
  seekFromClientXRef.current = seekFromClientX;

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
        try {
          event.currentTarget.setPointerCapture(event.pointerId);
        } catch {
          // Synthetic pointer events in unit tests may omit pointer capture support.
        }
        cancelPendingSeekRaf();
        const rectLeft = event.currentTarget.getBoundingClientRect().left;
        dragRectLeftRef.current = rectLeft;
        lastSentTimeUsRef.current = undefined;
        dragging.current = true;
        seekFromClientX(event.clientX, rectLeft);
      }}
      onPointerMove={(event) => {
        if (!dragging.current) return;
        const rectLeft =
          dragRectLeftRef.current ?? event.currentTarget.getBoundingClientRect().left;
        dragRectLeftRef.current = rectLeft;
        if (!rafActiveRef.current) {
          seekFromClientX(event.clientX, rectLeft);
          rafActiveRef.current = true;
          rafIdRef.current = requestAnimationFrame(() => {
            rafIdRef.current = undefined;
            rafActiveRef.current = false;
            const trailingX = pendingClientXRef.current;
            pendingClientXRef.current = undefined;
            if (trailingX !== undefined && dragging.current) {
              seekFromClientXRef.current(trailingX, dragRectLeftRef.current);
            }
          });
        } else {
          pendingClientXRef.current = event.clientX;
        }
      }}
      onPointerUp={() => {
        const trailingX = pendingClientXRef.current;
        const rectLeft = dragRectLeftRef.current;
        cancelPendingSeekRaf();
        if (dragging.current && trailingX !== undefined) {
          seekFromClientX(trailingX, rectLeft);
        }
        dragging.current = false;
        dragRectLeftRef.current = undefined;
      }}
      onPointerCancel={() => {
        cancelPendingSeekRaf();
        dragging.current = false;
        dragRectLeftRef.current = undefined;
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
      <TimelineRulerTicks ticks={ticks} widthPx={widthPx} frameRate={frameRate} />
    </div>
  );
});

export const TimelineTracksGrid = memo(function TimelineTracksGrid({
  ticks,
  widthPx,
  gridRef,
}: {
  readonly ticks: readonly TimelineRulerTick[];
  readonly widthPx: number;
  readonly gridRef?: RefObject<HTMLDivElement | null> | undefined;
}) {
  let slotIndex = 0;
  return (
    <div
      ref={gridRef}
      className="timeline-tracks-grid"
      style={{ width: widthPx }}
      aria-hidden="true"
    >
      {ticks.map((tick) => {
        if (!tick.major && (tick as PrecisionRulerTick).showGridLine === false) {
          return null;
        }
        const key = slotIndex;
        slotIndex += 1;
        return (
          <span
            key={key}
            className={tick.major ? 'timeline-grid-line major' : 'timeline-grid-line'}
            style={{ left: `${tick.xPx}px` }}
          />
        );
      })}
    </div>
  );
});
