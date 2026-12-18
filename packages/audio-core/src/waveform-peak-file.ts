import type { WaveformBucket } from './audio.js';
import { quantizeWaveformPeak } from './peaks.js';
import { sha256Bytes } from './sha256.js';

// v1: fixed header and directory, channel-major int16 LE pairs, then SHA-256
// of every preceding byte. Identity is supplied by the already verified source owner.
const HEADER = 88;
const ENTRY = 24;
const RATES = [256, 64, 16, 4] as const;
const DATA = HEADER + ENTRY * RATES.length;
const DIGEST = 32;
const MAX_BYTES = 64 * 1024 * 1024;
export const MAX_WAVEFORM_PEAK_CHUNK_FRAMES = 65_536;
export const WAVEFORM_CARD_PREVIEW_BINS = 128;

export interface WaveformPeakIdentity {
  readonly sha256: string;
  readonly sourceBytes: number;
  readonly streamIndex: number;
  readonly decoderVersion: number;
  readonly sampleRate: number;
  readonly channels: number;
  readonly sampleCount: number;
  readonly durationUs: number;
}
export interface WaveformPeakLevel {
  readonly bucketsPerSecond: number;
  readonly channels: readonly (readonly WaveformBucket[])[];
}
export interface WaveformPeakFile {
  readonly identity: WaveformPeakIdentity;
  readonly levels: readonly WaveformPeakLevel[];
}
function fail(): never {
  throw new RangeError('Invalid or stale jwpk file');
}
function int(value: number, min: number, max = Number.MAX_SAFE_INTEGER) {
  if (!Number.isSafeInteger(value) || value < min || value > max) fail();
}
function validateIdentity(i: WaveformPeakIdentity) {
  if (!/^[0-9a-f]{64}$/.test(i.sha256)) fail();
  int(i.sourceBytes, 1);
  int(i.streamIndex, 0, 0xffffffff);
  int(i.decoderVersion, 1, 0xffffffff);
  int(i.sampleRate, 1, 0xffffffff);
  int(i.channels, 1, 32);
  int(i.sampleCount, 1);
  int(i.durationUs, 1);
}
function count(i: WaveformPeakIdentity, rate: number): number {
  const n =
    (BigInt(i.sampleCount) * BigInt(rate) + BigInt(i.sampleRate) - 1n) / BigInt(i.sampleRate);
  if (n > BigInt(Number.MAX_SAFE_INTEGER)) fail();
  return Number(n);
}
function u64(v: DataView, offset: number): number {
  const n = v.getBigUint64(offset, true);
  if (n > BigInt(Number.MAX_SAFE_INTEGER)) fail();
  return Number(n);
}
function hexBytes(hex: string): Uint8Array {
  return Uint8Array.from({ length: hex.length / 2 }, (_, n) =>
    parseInt(hex.slice(n * 2, n * 2 + 2), 16),
  );
}
function toHex(bytes: Uint8Array): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

interface PeakLevelLayout {
  readonly rate: number;
  readonly count: number;
  readonly offset: number;
}

function peakFileLayout(i: WaveformPeakIdentity) {
  validateIdentity(i);
  let end = DATA;
  const levels = RATES.map((rate): PeakLevelLayout => {
    const n = count(i, rate);
    const offset = end;
    end += n * i.channels * 4;
    if (!Number.isSafeInteger(end) || end + DIGEST > MAX_BYTES) fail();
    return { rate, count: n, offset };
  });
  return { levels, totalBytes: end + DIGEST };
}

function allocatePeakFile(i: WaveformPeakIdentity, layout: ReturnType<typeof peakFileLayout>) {
  const bytes = new Uint8Array(layout.totalBytes);
  const v = new DataView(bytes.buffer);
  bytes.set([0x4a, 0x57, 0x50, 0x4b]);
  v.setUint16(4, 1, true);
  v.setUint16(6, HEADER, true);
  v.setUint32(8, i.sampleRate, true);
  v.setUint16(12, i.channels, true);
  v.setUint16(14, 1, true); // preserve channels
  v.setUint32(16, i.streamIndex, true);
  v.setUint32(20, i.decoderVersion, true);
  v.setBigUint64(24, BigInt(i.sourceBytes), true);
  v.setBigUint64(32, BigInt(i.sampleCount), true);
  v.setBigUint64(40, BigInt(i.durationUs), true);
  bytes.set(hexBytes(i.sha256), 48);
  v.setUint32(80, RATES.length, true);
  v.setUint32(84, 0, true);
  for (let k = 0; k < layout.levels.length; k++) {
    const level = layout.levels[k]!;
    const pos = HEADER + k * ENTRY;
    v.setUint32(pos, level.rate, true);
    v.setUint32(pos + 4, 0, true);
    v.setBigUint64(pos + 8, BigInt(level.count), true);
    v.setBigUint64(pos + 16, BigInt(level.offset), true);
  }
  return { bytes, view: v };
}

function sealPeakFile(bytes: Uint8Array): Uint8Array {
  const offset = bytes.length - DIGEST;
  bytes.set(hexBytes(sha256Bytes(bytes.subarray(0, offset))), offset);
  return bytes;
}

function writePeak(view: DataView, offset: number, min: number, max: number): void {
  view.setInt16(offset, min, true);
  view.setInt16(offset + 2, max, true);
}

export function encodeWaveformPeakFile(file: WaveformPeakFile): Uint8Array {
  const layout = peakFileLayout(file.identity);
  if (file.levels.length !== RATES.length) fail();
  for (const [k, level] of file.levels.entries()) {
    if (
      level.bucketsPerSecond !== layout.levels[k]!.rate ||
      level.channels.length !== file.identity.channels ||
      level.channels.some((channel) => channel.length !== layout.levels[k]!.count)
    )
      fail();
    for (const channel of level.channels)
      for (const p of channel)
        if (
          !Number.isFinite(p.min) ||
          !Number.isFinite(p.max) ||
          p.min < -1 ||
          p.max > 1 ||
          p.min > p.max
        )
          fail();
  }
  const { bytes, view } = allocatePeakFile(file.identity, layout);
  let offset = DATA;
  for (const level of file.levels)
    for (const channel of level.channels)
      for (const p of channel) {
        writePeak(view, offset, quantizeWaveformPeak(p.min), quantizeWaveformPeak(p.max));
        offset += 4;
      }
  return sealPeakFile(bytes);
}

// A sample belongs to the bucket containing its start time. Dividing first
// keeps the integer products exact even for the widest allowed sample rate.
function sampleBoundary(bucket: number, rate: number, sampleRate: number): number {
  const seconds = Math.floor(bucket / rate);
  return seconds * sampleRate + Math.ceil(((bucket % rate) * sampleRate) / rate);
}

function peakOffset(level: PeakLevelLayout, channel: number, bucket: number): number {
  return level.offset + (channel * level.count + bucket) * 4;
}

/**
 * Builds one checked v1 file from source-rate, normalized planar PCM. The caller
 * supplies the verified identity and exact frame count and streams equal-length
 * channel chunks in order. Only packed output is retained between chunks.
 */
export class WaveformPeakPyramidBuilder {
  readonly #identity: WaveformPeakIdentity;
  readonly #levels: readonly PeakLevelLayout[];
  #target: ReturnType<typeof allocatePeakFile> | undefined;
  #frames = 0;

  constructor(
    identity: WaveformPeakIdentity,
    private readonly signal?: AbortSignal,
  ) {
    signal?.throwIfAborted();
    this.#identity = { ...identity };
    const layout = peakFileLayout(this.#identity);
    this.#levels = layout.levels;
    this.#target = allocatePeakFile(this.#identity, layout);
  }

  add(channels: readonly Float32Array[], sampleOffset: number): void {
    const { view } = this.#open();
    const identity = this.#identity;
    const length = channels[0]?.length ?? 0;
    const end = sampleOffset + length;
    if (
      sampleOffset !== this.#frames ||
      length < 1 ||
      length > MAX_WAVEFORM_PEAK_CHUNK_FRAMES ||
      channels.length !== identity.channels ||
      end > identity.sampleCount
    )
      fail();
    for (const channel of channels)
      if (!(channel instanceof Float32Array) || channel.length !== length) fail();

    const level = this.#levels[0]!;
    let frame = sampleOffset;
    while (frame < end) {
      const { sampleRate } = identity;
      const bucket =
        Math.floor(frame / sampleRate) * level.rate +
        Math.floor(((frame % sampleRate) * level.rate) / sampleRate);
      const stop = Math.min(end, sampleBoundary(bucket + 1, level.rate, sampleRate));
      const firstInBucket = frame === sampleBoundary(bucket, level.rate, sampleRate);
      for (let channel = 0; channel < channels.length; channel++) {
        const samples = channels[channel]!;
        let min = Infinity;
        let max = -Infinity;
        for (let n = frame - sampleOffset; n < stop - sampleOffset; n++) {
          const value = samples[n]!;
          if (!Number.isFinite(value) || value < -1 || value > 1) {
            this.#target = undefined;
            fail();
          }
          min = Math.min(min, value);
          max = Math.max(max, value);
        }
        const offset = peakOffset(level, channel, bucket);
        min = quantizeWaveformPeak(min);
        max = quantizeWaveformPeak(max);
        if (!firstInBucket) {
          min = Math.min(view.getInt16(offset, true), min);
          max = Math.max(view.getInt16(offset + 2, true), max);
        }
        writePeak(view, offset, min, max);
      }
      frame = stop;
    }
    this.#frames = end;
  }

  finish(): Uint8Array {
    const { bytes, view } = this.#open();
    if (this.#frames !== this.#identity.sampleCount) fail();
    for (let k = 1; k < this.#levels.length; k++)
      this.#aggregate(view, this.#levels[k - 1]!, this.#levels[k]!);
    this.#target = undefined;
    return sealPeakFile(bytes);
  }

  #open() {
    if (this.signal?.aborted) {
      this.#target = undefined;
      this.signal.throwIfAborted();
    }
    return this.#target ?? fail();
  }

  #aggregate(view: DataView, source: PeakLevelLayout, parent: PeakLevelLayout): void {
    const { channels, sampleRate, sampleCount } = this.#identity;
    for (let bucket = 0; bucket < parent.count; bucket++) {
      const end = Math.min(source.count, bucket * 4 + 4);
      for (let channel = 0; channel < channels; channel++) {
        let min = Infinity;
        let max = -Infinity;
        for (let child = bucket * 4; child < end; child++) {
          const start = sampleBoundary(child, source.rate, sampleRate);
          const stop = Math.min(sampleCount, sampleBoundary(child + 1, source.rate, sampleRate));
          // A bucket without a source sample has two zero slots in v1. Those
          // slots must stay out of extrema for a parent with real samples.
          if (start >= stop) continue;
          const offset = peakOffset(source, channel, child);
          min = Math.min(min, view.getInt16(offset, true));
          max = Math.max(max, view.getInt16(offset + 2, true));
        }
        if (min !== Infinity) writePeak(view, peakOffset(parent, channel, bucket), min, max);
      }
    }
  }
}

function validatePreviewBins(bins: number): void {
  if (!Number.isSafeInteger(bins) || bins < 1 || bins > 4096)
    throw new RangeError('Invalid waveform preview bin count');
}

function cardPreviewLevel(levels: readonly PeakLevelLayout[], bins: number): number {
  // Use the coarsest level with enough groups. Short sources use their finest level.
  let k = 0;
  for (let n = 1; n < levels.length; n++) if (levels[n]!.count >= bins) k = n;
  // One finer level improves time localization without unbounded extra scans.
  if (k > 0 && levels[k - 1]!.count <= Math.max(4096, bins * 8)) return k - 1;
  return k;
}

function visitCardBuckets(
  identity: WaveformPeakIdentity,
  level: PeakLevelLayout,
  bins: number,
  visit: (bucket: number, bin: number) => void,
): void {
  const sampleCount = BigInt(identity.sampleCount);
  for (let bucket = 0; bucket < level.count; bucket++) {
    const start = sampleBoundary(bucket, level.rate, identity.sampleRate);
    const stop = Math.min(
      identity.sampleCount,
      sampleBoundary(bucket + 1, level.rate, identity.sampleRate),
    );
    if (start >= stop) continue;
    const firstBin = Number((BigInt(start) * BigInt(bins)) / sampleCount);
    const lastBin = Number((BigInt(stop) * BigInt(bins) + sampleCount - 1n) / sampleCount - 1n);
    // Preserve extrema in each display interval intersecting this source bucket.
    for (let bin = firstBin; bin <= lastBin; bin++) visit(bucket, bin);
  }
}

/** Derives display bins from the checked file. Slots with no source evidence are undefined. */
export function deriveWaveformCardPreview(
  file: WaveformPeakFile,
  bins = WAVEFORM_CARD_PREVIEW_BINS,
): readonly (readonly (WaveformBucket | undefined)[])[] {
  validatePreviewBins(bins);
  const { identity } = file;
  const { levels } = peakFileLayout(identity);
  const k = cardPreviewLevel(levels, bins);
  const level = levels[k]!;
  const peaks = file.levels[k];
  if (
    peaks?.bucketsPerSecond !== level.rate ||
    peaks.channels.length !== identity.channels ||
    peaks.channels.some((channel) => channel.length !== level.count)
  )
    fail();
  const preview = peaks.channels.map(() => Array<WaveformBucket | undefined>(bins).fill(undefined));
  visitCardBuckets(identity, level, bins, (bucket, bin) => {
    for (let channel = 0; channel < identity.channels; channel++) {
      const p = peaks.channels[channel]![bucket]!;
      const current = preview[channel]![bin];
      preview[channel]![bin] =
        current === undefined
          ? { min: p.min, max: p.max }
          : {
              min: Math.min(current.min, p.min),
              max: Math.max(current.max, p.max),
            };
    }
  });
  return preview;
}

/** Validates the whole file and projects the card from packed extrema, with one result per populated bin. */
export function derivePackedWaveformCardPreview(
  bytes: Uint8Array,
  expected: WaveformPeakIdentity,
  bins = WAVEFORM_CARD_PREVIEW_BINS,
): readonly (readonly (WaveformBucket | undefined)[])[] {
  return openPackedWaveformPeaks(bytes, expected).cardPreview(bins);
}

function packedCardPreview(
  { identity, view, levels }: ReturnType<typeof checkedPackedPeaks>,
  bins: number,
): readonly (readonly (WaveformBucket | undefined)[])[] {
  validatePreviewBins(bins);
  const level = levels[cardPreviewLevel(levels, bins)]!;
  const size = identity.channels * bins;
  const minimums = new Int16Array(size).fill(32767);
  const maximums = new Int16Array(size).fill(-32768);
  visitCardBuckets(identity, level, bins, (bucket, bin) => {
    for (let channel = 0; channel < identity.channels; channel++) {
      const offset = peakOffset(level, channel, bucket);
      const index = channel * bins + bin;
      minimums[index] = Math.min(minimums[index]!, view.getInt16(offset, true));
      maximums[index] = Math.max(maximums[index]!, view.getInt16(offset + 2, true));
    }
  });
  return Array.from({ length: identity.channels }, (_, channel) =>
    Array.from({ length: bins }, (_, bin) => {
      const index = channel * bins + bin;
      const min = minimums[index]!;
      const max = maximums[index]!;
      return min > max ? undefined : decodePair(min, max);
    }),
  );
}

interface SourceInterval {
  readonly startUs: number;
  readonly endUs: number;
}

/** Open one checked peak record for both card and timeline projections. */
export function openPackedWaveformPeaks(bytes: Uint8Array, expected: WaveformPeakIdentity) {
  const packed = checkedPackedPeaks(bytes, expected);
  const { identity, view, levels } = packed;
  const finest = levels[0]!;
  const rate = BigInt(identity.sampleRate);
  const frameAt = (timeUs: number) =>
    Math.min(
      identity.sampleCount,
      Number((BigInt(Math.max(0, timeUs)) * rate + 999_999n) / 1_000_000n),
    );
  const bucketAt = (frame: number) => Number((BigInt(frame) * BigInt(finest.rate)) / rate);
  const bucketStart = (bucket: number) =>
    Math.min(identity.sampleCount, sampleBoundary(bucket, finest.rate, identity.sampleRate));

  return {
    identity: Object.freeze(identity),
    byteLength: bytes.byteLength,
    finestBucketUs: 1_000_000 / finest.rate,
    cardPreview: (bins = WAVEFORM_CARD_PREVIEW_BINS) => packedCardPreview(packed, bins),

    /** Combine channel extrema over measured samples. A sweep fence excludes bins touching a gap. */
    extrema(interval: SourceInterval, sweep?: SourceInterval): WaveformBucket | undefined {
      if (
        !Number.isSafeInteger(interval.startUs) ||
        !Number.isSafeInteger(interval.endUs) ||
        (sweep && (!Number.isSafeInteger(sweep.startUs) || !Number.isSafeInteger(sweep.endUs)))
      )
        return undefined;
      const start = frameAt(interval.startUs);
      const end = Math.min(identity.sampleCount, frameAt(interval.endUs));
      if (end <= start) return undefined;
      let first = bucketAt(start);
      let after = bucketAt(end - 1) + 1;
      if (sweep) {
        const sweepStart = frameAt(sweep.startUs);
        const sweepEnd = Math.min(identity.sampleCount, frameAt(sweep.endUs));
        if (sweepEnd <= sweepStart) return undefined;
        const firstSweepBucket = bucketAt(sweepStart);
        const lastSweepBucket = bucketAt(sweepEnd - 1);
        first = Math.max(
          first,
          firstSweepBucket + Number(bucketStart(firstSweepBucket) < sweepStart),
        );
        after = Math.min(
          after,
          lastSweepBucket + Number(bucketStart(lastSweepBucket + 1) <= sweepEnd),
        );
      }
      let min = Infinity;
      let max = -Infinity;
      for (let bucket = first; bucket < after;) {
        // Read coarser bins only when they cover exactly the selected finest buckets.
        let level = finest;
        let stride = 1;
        for (let i = levels.length - 1; i > 0; i--) {
          const candidate = levels[i]!;
          const bins = finest.rate / candidate.rate;
          if (bucket % bins === 0 && Math.min(finest.count, bucket + bins) <= after) {
            level = candidate;
            stride = bins;
            break;
          }
        }
        if (bucketStart(bucket) < bucketStart(bucket + stride)) {
          for (let channel = 0; channel < identity.channels; channel++) {
            const offset = peakOffset(level, channel, bucket / stride);
            min = Math.min(min, view.getInt16(offset, true));
            max = Math.max(max, view.getInt16(offset + 2, true));
          }
        }
        bucket += stride;
      }
      return min > max ? undefined : decodePair(min, max);
    },
  };
}

export type PackedWaveformPeaks = ReturnType<typeof openPackedWaveformPeaks>;

function decodePair(min: number, max: number): WaveformBucket {
  return { min: min / (min < 0 ? 32768 : 32767), max: max / (max < 0 ? 32768 : 32767) };
}

/** Decoding requires a caller-owned verified source identity, to reject stale cache generations. */
export function decodeWaveformPeakFile(
  bytes: Uint8Array,
  expected: WaveformPeakIdentity,
): WaveformPeakFile {
  const { identity, view, levels } = checkedPackedPeaks(bytes, expected);
  return {
    identity,
    levels: levels.map((level) => ({
      bucketsPerSecond: level.rate,
      channels: Array.from({ length: identity.channels }, (_, channel) =>
        Array.from({ length: level.count }, (_, bucket) => {
          const offset = peakOffset(level, channel, bucket);
          return decodePair(view.getInt16(offset, true), view.getInt16(offset + 2, true));
        }),
      ),
    })),
  };
}

/** Validate packed cache entries without allocating a JS object per bucket. */
export function validateWaveformPeakFile(bytes: Uint8Array, expected: WaveformPeakIdentity): void {
  checkedPackedPeaks(bytes, expected);
}

function checkedPackedPeaks(bytes: Uint8Array, expected: WaveformPeakIdentity) {
  validateIdentity(expected);
  if (bytes.length < DATA + DIGEST || bytes.length > MAX_BYTES) fail();
  const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (
    toHex(bytes.subarray(0, 4)) !== '4a57504b' ||
    v.getUint16(4, true) !== 1 ||
    v.getUint16(6, true) !== HEADER ||
    v.getUint16(14, true) !== 1 ||
    v.getUint32(80, true) !== 4 ||
    v.getUint32(84, true) !== 0
  )
    fail();
  const identity: WaveformPeakIdentity = {
    sha256: toHex(bytes.subarray(48, 80)),
    sourceBytes: u64(v, 24),
    sampleCount: u64(v, 32),
    durationUs: u64(v, 40),
    sampleRate: v.getUint32(8, true),
    channels: v.getUint16(12, true),
    streamIndex: v.getUint32(16, true),
    decoderVersion: v.getUint32(20, true),
  };
  if (
    (Object.keys(identity) as (keyof WaveformPeakIdentity)[]).some(
      (k) => identity[k] !== expected[k],
    )
  )
    fail();
  const { levels, totalBytes } = peakFileLayout(identity);
  if (totalBytes !== bytes.length) fail();
  for (let k = 0; k < levels.length; k++) {
    const pos = HEADER + k * ENTRY;
    const level = levels[k]!;
    if (
      v.getUint32(pos, true) !== level.rate ||
      v.getUint32(pos + 4, true) !== 0 ||
      u64(v, pos + 8) !== level.count ||
      u64(v, pos + 16) !== level.offset
    )
      fail();
  }
  const end = bytes.length - DIGEST;
  if (toHex(bytes.subarray(end)) !== sha256Bytes(bytes.subarray(0, end))) fail();
  for (let offset = DATA; offset < end; offset += 4) {
    if (v.getInt16(offset, true) > v.getInt16(offset + 2, true)) fail();
  }
  return { identity, view: v, levels };
}
