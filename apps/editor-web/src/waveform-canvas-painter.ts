import type { WaveformBucket } from '@joy-media/audio-core';
import { WAVEFORM_CANVAS_PALETTE } from './TimelineWaveformCanvas.js';

export type WaveformPreview = readonly (readonly (WaveformBucket | undefined)[])[];

/**
 * Maximum height fraction of the card media box occupied by peak amplitude,
 * matching the sleek lower-profile Timeline audio clip waveform silhouette so
 * top overlay controls (checkbox, duration pill) stay clear and legible.
 */
export const LIBRARY_WAVEFORM_MAX_HEIGHT_RATIO = 0.54;

export const LIBRARY_WAVEFORM_PALETTE = Object.freeze({
  baseline: WAVEFORM_CANVAS_PALETTE.baseline,
  fill: WAVEFORM_CANVAS_PALETTE.fill,
  contour: WAVEFORM_CANVAS_PALETTE.contour,
  playedFill: 'rgba(104, 196, 172, 0.56)',
  playedContour: 'rgba(182, 245, 226, 0.96)',
  playhead: 'rgba(255, 213, 104, 0.85)',
});

/**
 * Paints the aggregated channel envelope as a sleek, bottom-anchored continuous
 * filled area curve + crisp contour matching Timeline audio clips (lower height).
 */
export function paintWaveform(
  ctx: CanvasRenderingContext2D,
  preview: WaveformPreview,
  width: number,
  height: number,
  dpr: number,
  progress = 0,
  bars = 80,
): void {
  if (
    ![width, height, dpr, progress, bars].every(Number.isFinite) ||
    width <= 0 ||
    height <= 0 ||
    dpr <= 0 ||
    !Number.isInteger(bars) ||
    bars < 64 ||
    bars > 96 ||
    preview.length === 0
  )
    throw new RangeError('Invalid waveform canvas geometry');

  const sampleCount = Math.min(bars, Math.max(2, Math.floor(width / 2)));
  const playedX = Math.min(1, Math.max(0, progress)) * width;
  const baselineY = height - 0.5;
  const usableHeight = Math.max(0, (height - 2) * LIBRARY_WAVEFORM_MAX_HEIGHT_RATIO);

  const points: Array<{ readonly x: number; readonly y: number }> = [];
  let hasSignal = false;
  for (let i = 0; i < sampleCount; i++) {
    let amplitude = 0;
    for (const peaks of preview) {
      const from = Math.floor((i * peaks.length) / sampleCount);
      const to = Math.max(from + 1, Math.floor(((i + 1) * peaks.length) / sampleCount));
      for (let n = from; n < Math.min(to, peaks.length); n++) {
        const peak = peaks[n];
        if (
          peak &&
          Number.isFinite(peak.min) &&
          Number.isFinite(peak.max) &&
          peak.min <= peak.max
        ) {
          amplitude = Math.max(amplitude, Math.abs(peak.min), Math.abs(peak.max));
        }
      }
    }
    const clamped = Math.min(1, amplitude);
    if (clamped > 0) hasSignal = true;
    const x = sampleCount === 1 ? width / 2 : (i * width) / (sampleCount - 1);
    const y =
      clamped === 0
        ? baselineY
        : Math.min(baselineY, Math.max(0.5, baselineY - clamped * usableHeight));
    points.push({ x, y });
  }

  const drawCurve = (fillStyle: string, strokeStyle: string) => {
    ctx.beginPath();
    ctx.moveTo(0, baselineY);
    for (const pt of points) ctx.lineTo(pt.x, pt.y);
    ctx.lineTo(width, baselineY);
    ctx.closePath();
    ctx.fillStyle = fillStyle;
    ctx.fill();

    ctx.beginPath();
    for (let i = 0; i < points.length; i++) {
      const pt = points[i]!;
      if (i === 0) ctx.moveTo(pt.x, pt.y);
      else ctx.lineTo(pt.x, pt.y);
    }
    ctx.strokeStyle = strokeStyle;
    ctx.lineWidth = 1.25;
    ctx.lineJoin = 'round';
    ctx.stroke();
  };

  ctx.save();
  try {
    ctx.beginPath();
    ctx.rect(0, 0, width, height);
    ctx.clip();

    if (
      typeof ctx.moveTo !== 'function' ||
      typeof ctx.lineTo !== 'function' ||
      typeof ctx.fill !== 'function' ||
      typeof ctx.stroke !== 'function'
    ) {
      return;
    }

    // Subtle bottom baseline matching TimelineWaveformCanvas
    ctx.strokeStyle = LIBRARY_WAVEFORM_PALETTE.baseline;
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(0, baselineY);
    ctx.lineTo(width, baselineY);
    ctx.stroke();

    if (!hasSignal) return;

    // Base unplayed timeline-style teal-emerald area curve strictly in [playedX, width]
    if (playedX < width) {
      if (playedX > 0) {
        ctx.save();
        ctx.beginPath();
        ctx.rect(playedX, 0, width - playedX, height);
        ctx.clip();
        drawCurve(LIBRARY_WAVEFORM_PALETTE.fill, LIBRARY_WAVEFORM_PALETTE.contour);
        ctx.restore();
      } else {
        drawCurve(LIBRARY_WAVEFORM_PALETTE.fill, LIBRARY_WAVEFORM_PALETTE.contour);
      }
    }

    // Highlighted played portion + slim playhead accent strictly in [0, playedX] during audition
    if (playedX > 0) {
      ctx.save();
      ctx.beginPath();
      ctx.rect(0, 0, playedX, height);
      ctx.clip();
      drawCurve(LIBRARY_WAVEFORM_PALETTE.playedFill, LIBRARY_WAVEFORM_PALETTE.playedContour);
      ctx.restore();

      ctx.strokeStyle = LIBRARY_WAVEFORM_PALETTE.playhead;
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(playedX, Math.max(0.5, baselineY - usableHeight));
      ctx.lineTo(playedX, baselineY);
      ctx.stroke();
    }
  } finally {
    ctx.restore();
  }
}
