import type { WaveformBucket } from '@joy-media/audio-core';
export type WaveformPreview = readonly (readonly (WaveformBucket | undefined)[])[];
/** Paints the largest channel magnitude as a continuous, bottom-anchored silhouette. */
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
  const played = Math.min(1, Math.max(0, progress)) * width;
  ctx.save();
  ctx.beginPath();
  ctx.rect(0, 0, width, height);
  ctx.clip();
  try {
    for (let i = 0; i < bars; i++) {
      let amplitude = 0;
      let seen = false;
      for (const peaks of preview) {
        const from = Math.floor((i * peaks.length) / bars);
        const to = Math.ceil(((i + 1) * peaks.length) / bars);
        for (let n = from; n < to; n++) {
          const peak = peaks[n];
          if (
            peak &&
            Number.isFinite(peak.min) &&
            Number.isFinite(peak.max) &&
            peak.min <= peak.max
          ) {
            seen = true;
            amplitude = Math.max(amplitude, Math.abs(peak.min), Math.abs(peak.max));
          }
        }
      }
      if (!seen) continue;
      const boundary = (index: number) =>
        Math.min(width, Math.round((index * width * dpr) / bars) / dpr);
      const x = boundary(i);
      const w = (i === bars - 1 ? width : boundary(i + 1)) - x;
      if (w <= 0) continue;
      const h = Math.min(height, Math.max(1 / dpr, Math.min(1, amplitude) * height));
      const y = height - h;
      const active = Math.max(0, Math.min(w, played - x));
      if (active > 0) {
        ctx.fillStyle = '#eeeeef';
        ctx.fillRect(x, y, active, h);
      }
      if (w > active) {
        ctx.fillStyle = '#c4c4c7';
        ctx.fillRect(x + active, y, w - active, h);
      }
    }
  } finally {
    ctx.restore();
  }
}
