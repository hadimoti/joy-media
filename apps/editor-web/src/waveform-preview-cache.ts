import type { WaveformBucket } from '@joy-media/audio-core';
type Preview = readonly (readonly (WaveformBucket | undefined)[])[];

/** Bounded packed payload; byte accounting covers retained typed-array backing stores. */
export class WaveformPreviewCache {
  private readonly entries = new Map<
    string,
    { channels: readonly Float64Array[]; bytes: number }
  >();
  private used = 0;
  constructor(readonly maxBytes: number) {}
  get usedBytes(): number {
    return this.used;
  }
  get(key: string): Preview | undefined {
    const entry = this.entries.get(key);
    if (!entry) return undefined;
    return entry.channels.map((channel) =>
      Array.from({ length: channel.length / 2 }, (_, index) => {
        const min = channel[index * 2]!;
        return Number.isNaN(min) ? undefined : { min, max: channel[index * 2 + 1]! };
      }),
    );
  }
  put(key: string, preview: Preview): void {
    const bytes = preview.reduce((sum, channel) => sum + channel.length * 16, 0);
    if (!Number.isSafeInteger(bytes) || bytes <= 0 || bytes > this.maxBytes) return;
    const channels = preview.map((channel) => {
      const packed = new Float64Array(channel.length * 2);
      channel.forEach((peak, i) => {
        packed[i * 2] = peak?.min ?? NaN;
        packed[i * 2 + 1] = peak?.max ?? NaN;
      });
      return packed;
    });
    this.delete(key);
    while (this.used + bytes > this.maxBytes && this.entries.size)
      this.delete(this.entries.keys().next().value!);
    this.entries.set(key, { channels, bytes: channels.reduce((sum, c) => sum + c.byteLength, 0) });
    this.used += bytes;
  }
  delete(key: string): void {
    const old = this.entries.get(key);
    if (!old) return;
    this.entries.delete(key);
    this.used -= old.bytes;
  }
}
