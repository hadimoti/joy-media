import {
  useRef,
  useState,
  type CSSProperties,
  type PointerEvent as ReactPointerEvent,
} from 'react';
import type { NormalizedMonitorBox, PointedContextRef } from '@joy-media/agent-tools';
import './MonitorPointOverlay.css';

export interface MonitorPointOverlayProps {
  readonly active: boolean;
  readonly frameRect: CSSProperties;
  readonly refs: readonly PointedContextRef[];
  readonly hoveredOrdinal: number | null;
  readonly playheadUs: number;
  readonly onCaptureBox: (box: NormalizedMonitorBox) => void;
  readonly onCancel?: (() => void) | undefined;
}

function toPx(value: string | number | undefined): number {
  if (typeof value === 'number') return Number.isFinite(value) ? value : 0;
  if (typeof value === 'string') {
    const parsed = Number.parseFloat(value);
    return Number.isFinite(parsed) ? parsed : 0;
  }
  return 0;
}

interface DragRect {
  readonly x0: number;
  readonly y0: number;
  readonly x1: number;
  readonly y1: number;
}

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.min(1, Math.max(0, value));
}

export function MonitorPointOverlay({
  active,
  frameRect,
  refs,
  hoveredOrdinal,
  playheadUs,
  onCaptureBox,
  onCancel,
}: MonitorPointOverlayProps) {
  const layerRef = useRef<HTMLDivElement | null>(null);
  const [drag, setDrag] = useState<DragRect | null>(null);
  const rectLeft = toPx(frameRect.left);
  const rectTop = toPx(frameRect.top);
  const rectWidth = toPx(frameRect.width);
  const rectHeight = toPx(frameRect.height);

  const visibleBoxes = refs.filter(
    (ref): ref is Extract<PointedContextRef, { kind: 'monitor-box' }> =>
      ref.kind === 'monitor-box' &&
      (hoveredOrdinal === ref.ordinal || Math.abs(ref.timeUs - playheadUs) <= 50_000),
  );

  if (!active && visibleBoxes.length === 0) return null;

  const toNormalized = (clientX: number, clientY: number): { x: number; y: number } | null => {
    const el = layerRef.current;
    if (el === null || rectWidth <= 0 || rectHeight <= 0) return null;
    const rect = el.getBoundingClientRect();
    const localX = clientX - rect.left - rectLeft;
    const localY = clientY - rect.top - rectTop;
    return {
      x: clamp01(localX / rectWidth),
      y: clamp01(localY / rectHeight),
    };
  };

  const handlePointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (!active || event.button !== 0) return;
    const pt = toNormalized(event.clientX, event.clientY);
    if (pt === null) return;
    event.preventDefault();
    event.stopPropagation();
    try {
      event.currentTarget.setPointerCapture?.(event.pointerId);
    } catch {
      // Pointer capture is not available in all test and embedded browsers.
    }
    setDrag({ x0: pt.x, y0: pt.y, x1: pt.x, y1: pt.y });
  };

  const handlePointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (drag === null) return;
    const pt = toNormalized(event.clientX, event.clientY);
    if (pt === null) return;
    event.preventDefault();
    setDrag((prev) => (prev === null ? null : { ...prev, x1: pt.x, y1: pt.y }));
  };

  const handlePointerUp = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (drag === null) return;
    event.preventDefault();
    event.stopPropagation();
    const x = Math.min(drag.x0, drag.x1);
    const y = Math.min(drag.y0, drag.y1);
    const w = Math.max(0.02, Math.abs(drag.x1 - drag.x0));
    const h = Math.max(0.02, Math.abs(drag.y1 - drag.y0));
    setDrag(null);
    onCaptureBox({
      x: clamp01(x),
      y: clamp01(y),
      w: Math.min(1 - clamp01(x), w),
      h: Math.min(1 - clamp01(y), h),
    });
  };

  const handlePointerCancel = () => {
    setDrag(null);
  };

  return (
    <div
      ref={layerRef}
      className={`monitor-point-overlay${active ? ' is-active' : ''}`}
      data-testid="monitor-point-overlay"
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={handlePointerUp}
      onPointerCancel={handlePointerCancel}
      onLostPointerCapture={handlePointerCancel}
      onKeyDown={(event) => {
        if (event.key === 'Escape') {
          setDrag(null);
          onCancel?.();
        }
      }}
    >
      {visibleBoxes.map((ref) => {
        const left = rectLeft + ref.box.x * rectWidth;
        const top = rectTop + ref.box.y * rectHeight;
        const width = Math.max(12, ref.box.w * rectWidth);
        const height = Math.max(12, ref.box.h * rectHeight);
        const isHovered = hoveredOrdinal === ref.ordinal;
        return (
          <div
            key={ref.ordinal}
            className={`monitor-point-box${isHovered ? ' is-hovered' : ''}`}
            style={{ left, top, width, height }}
            data-pointed-box-ordinal={ref.ordinal}
          >
            <span className="monitor-point-badge">[{ref.ordinal}]</span>
          </div>
        );
      })}

      {drag !== null && (
        <div
          className="monitor-point-box is-draft"
          style={{
            left: rectLeft + Math.min(drag.x0, drag.x1) * rectWidth,
            top: rectTop + Math.min(drag.y0, drag.y1) * rectHeight,
            width: Math.max(4, Math.abs(drag.x1 - drag.x0) * rectWidth),
            height: Math.max(4, Math.abs(drag.y1 - drag.y0) * rectHeight),
          }}
        />
      )}
    </div>
  );
}
