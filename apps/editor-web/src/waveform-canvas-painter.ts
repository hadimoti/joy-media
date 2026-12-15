import type { WaveformBucket } from '@joy-media/audio-core';
export type WaveformPreview = readonly (readonly (WaveformBucket | undefined)[])[];
/** Paints signed min/max in independent channels. Undefined buckets remain unpainted. */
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
  const played = Math.min(1, Math.max(0, progress)) * width,
    lane = height / preview.length;
  ctx.save();
  ctx.beginPath();
  ctx.rect(0, 0, width, height);
  ctx.clip();
  try {
    for (let channel = 0; channel < preview.length; channel++) {
      const peaks = preview[channel]!;
      const center = (channel + 0.5) * lane;
      for (let i = 0; i < bars; i++) {
        const from = Math.floor((i * peaks.length) / bars),
          to = Math.ceil(((i + 1) * peaks.length) / bars);
        let min = Infinity,
          max = -Infinity;
        for (let n = from; n < to; n++) {
          const peak = peaks[n];
          if (
            peak &&
            Number.isFinite(peak.min) &&
            Number.isFinite(peak.max) &&
            peak.min <= peak.max
          ) {
            min = Math.min(min, peak.min);
            max = Math.max(max, peak.max);
          }
        }
        if (min === Infinity) continue;
        min = Math.max(-1, Math.min(1, min));
        max = Math.max(-1, Math.min(1, max));
        const x = (i * width) / bars,
          w = width / bars - Math.min(1 / dpr, width / bars / 4);
        const top = center - max * lane * 0.41,
          bottom = center - min * lane * 0.41,
          h = Math.max(1 / dpr, bottom - top);
        const active = Math.max(0, Math.min(w, played - x));
        if (active > 0) {
          ctx.fillStyle = '#34d399';
          ctx.fillRect(x, top, active, h);
        }
        if (w > active) {
          ctx.fillStyle = '#60a5fa';
          ctx.fillRect(x + active, top, w - active, h);
        }
      }
    }
  } finally {
    ctx.restore();
  }
}
