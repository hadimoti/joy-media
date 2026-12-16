import type { WaveformBucket } from '@joy-media/audio-core';
type Preview = readonly (readonly (WaveformBucket | undefined)[])[];

export interface WaveformPreviewCacheStats {
  readonly hits: number;
  readonly misses: number;
  readonly evictions: number;
  readonly entries: number;
  readonly usedBytes: number;
  readonly maxBytes: number;
}

/** Bounded packed LRU payload; byte accounting covers retained typed-array backing stores. */
export class WaveformPreviewCache {
  private readonly entries = new Map<
    string,
    { channels: readonly Float64Array[]; bytes: number }
  >();
  private used = 0;
  private hits = 0;
  private misses = 0;
  private evictions = 0;
  constructor(readonly maxBytes: number) {}
  get usedBytes(): number {
    return this.used;
  }
  get size(): number {
    return this.entries.size;
  }
  stats(): WaveformPreviewCacheStats {
    return {
      hits: this.hits,
      misses: this.misses,
      evictions: this.evictions,
      entries: this.entries.size,
      usedBytes: this.used,
      maxBytes: this.maxBytes,
    };
  }
  get(key: string): Preview | undefined {
    const entry = this.entries.get(key);
    if (!entry) {
      this.misses += 1;
      return undefined;
    }
    this.hits += 1;
    // Refresh LRU recency so hot visible cards stay resident ahead of cold cards.
    this.entries.delete(key);
    this.entries.set(key, entry);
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
    while (this.used + bytes > this.maxBytes && this.entries.size) {
      this.delete(this.entries.keys().next().value!);
      this.evictions += 1;
    }
    const storedBytes = channels.reduce((sum, c) => sum + c.byteLength, 0);
    this.entries.set(key, { channels, bytes: storedBytes });
    this.used += storedBytes;
  }
  delete(key: string): void {
    const old = this.entries.get(key);
    if (!old) return;
    this.entries.delete(key);
    this.used -= old.bytes;
  }
  clear(): void {
    this.entries.clear();
    this.used = 0;
  }
}
