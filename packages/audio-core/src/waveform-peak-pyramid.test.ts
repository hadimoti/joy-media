import { describe, expect, it } from 'vitest';
import {
  decodeWaveformPeakFile,
  deriveWaveformCardPreview,
  encodeWaveformPeakFile,
  MAX_WAVEFORM_PEAK_CHUNK_FRAMES,
  WAVEFORM_CARD_PREVIEW_BINS,
  WaveformPeakPyramidBuilder,
  type WaveformPeakFile,
  type WaveformPeakIdentity,
} from './waveform-peak-file.js';

function identity(sampleRate: number, sampleCount: number, channels = 1): WaveformPeakIdentity {
  return {
    sha256: '1023abcd'.repeat(8),
    sourceBytes: 4096,
    streamIndex: 2,
    decoderVersion: 1,
    sampleRate,
    sampleCount,
    channels,
    durationUs: Math.ceil((sampleCount * 1_000_000) / sampleRate) + 10_000,
  };
}

function reference(source: WaveformPeakIdentity, pcm: readonly Float32Array[]): WaveformPeakFile {
  return {
    identity: source,
    levels: [256, 64, 16, 4].map((rate) => ({
      bucketsPerSecond: rate,
      channels: pcm.map((samples) => {
        const n = Math.ceil((source.sampleCount * rate) / source.sampleRate);
        const buckets = Array.from({ length: n }, () => ({
          min: Infinity,
          max: -Infinity,
        }));
        samples.forEach((value, frame) => {
          const bucket =
            buckets[Number((BigInt(frame) * BigInt(rate)) / BigInt(source.sampleRate))]!;
          bucket.min = Math.min(bucket.min, value);
          bucket.max = Math.max(bucket.max, value);
        });
        return buckets.map((bucket) => (bucket.min === Infinity ? { min: 0, max: 0 } : bucket));
      }),
    })),
  };
}

function build(
  source: WaveformPeakIdentity,
  pcm: readonly Float32Array[],
  chunkFrames: number,
): Uint8Array {
  const builder = new WaveformPeakPyramidBuilder(source);
  for (let frame = 0; frame < source.sampleCount; frame += chunkFrames) {
    builder.add(
      pcm.map((samples) => samples.subarray(frame, frame + chunkFrames)),
      frame,
    );
  }
  return builder.finish();
}

describe('checked waveform peak pyramid', () => {
  it.each([
    [3, 8],
    [255, 258],
    [256, 257],
    [257, 258],
    [1000, 1003],
    [44_100, 11_029],
    [48_000, 188],
    [0xffffffff, 7],
  ])('matches an independent source-rate reduction for %i Hz, %i frames', (rate, frames) => {
    const source = identity(rate, frames, 4);
    const impulse = Float32Array.from({ length: frames }, (_, frame) =>
      frame === frames - 1 ? 1 : (frame % 23) / 32 + 0.125,
    );
    const pcm = [
      new Float32Array(frames),
      impulse,
      impulse.map((value) => -value),
      Float32Array.from({ length: frames }, (_, frame) => ((frame % 11) - 5) / 8),
    ];
    const expected = encodeWaveformPeakFile(reference(source, pcm));
    const chunked = build(source, pcm, 17);
    expect(chunked).toEqual(expected);
    expect(build(source, pcm, frames)).toEqual(expected);
    const decoded = decodeWaveformPeakFile(chunked, source);
    expect(decoded.identity).toEqual(source);
    for (const level of decoded.levels) {
      expect(level.channels[0]!.every(({ min, max }) => min === 0 && max === 0)).toBe(true);
      const lastSound = Math.floor(((frames - 1) * level.bucketsPerSecond) / rate);
      expect(level.channels[1]![lastSound]!.max).toBe(1);
      expect(level.channels[1]![lastSound]!.min).toBeGreaterThan(0);
      expect(level.channels[2]![lastSound]!.min).toBe(-1);
      expect(level.channels[2]![lastSound]!.max).toBeLessThan(0);
    }
  });

  it('keeps the extrema either side of integer bucket boundaries and flushes the tail', () => {
    const source = identity(48_000, 376);
    const pcm = new Float32Array(source.sampleCount);
    pcm[187] = -1;
    pcm[188] = 1;
    pcm[375] = -1;
    const file = decodeWaveformPeakFile(build(source, [pcm], 188), source);
    expect(file.levels[0]!.channels[0]).toEqual([
      { min: -1, max: 0 },
      { min: 0, max: 1 },
      { min: -1, max: -1 },
    ]);
    expect(file.levels[1]!.channels[0]).toEqual([{ min: -1, max: 1 }]);
  });

  it('derives 128 card slots without modifying source duration, channels, or exact peaks', () => {
    const source = identity(256, 10_281, 2);
    const left = new Float32Array(source.sampleCount);
    left[7] = 1;
    left[source.sampleCount - 1] = -1;
    const bytes = build(source, [left, left.map((sample) => -sample)], 53);
    const file = decodeWaveformPeakFile(bytes, source);
    const preview = deriveWaveformCardPreview(file);
    expect(preview.map((channel) => channel.length)).toEqual([128, 128]);
    expect(preview[0]![0]).toEqual({ min: 0, max: 1 });
    expect(preview[1]![0]).toEqual({ min: -1, max: 0 });
    expect(preview[0]![WAVEFORM_CARD_PREVIEW_BINS - 1]).toEqual({
      min: -1,
      max: 0,
    });
    expect(file.identity.durationUs).toBe(source.durationUs);
    expect(file.identity.sampleCount).toBe(source.sampleCount);
    expect(file.levels[0]!.channels[0]![7]).toEqual({ min: 1, max: 1 });
    expect(encodeWaveformPeakFile(file)).toEqual(bytes);

    const short = identity(48_000, 1);
    const previewShort = deriveWaveformCardPreview(
      decodeWaveformPeakFile(build(short, [Float32Array.of(1)], 1), short),
    );
    expect(previewShort[0]).toHaveLength(128);
    // One source sample spans the whole clip. Each display interval overlaps it.
    expect(previewShort[0]).toEqual(Array.from({ length: 128 }, () => ({ min: 1, max: 1 })));
  });

  it('refuses gaps, overlap, unequal channel lengths, overruns, and incomplete files', () => {
    const source = identity(1000, 4, 2);
    const builder = new WaveformPeakPyramidBuilder(source);
    const pcm = [Float32Array.of(0, 1), Float32Array.of(0, -1)];
    expect(() => builder.add([pcm[0]!], 0)).toThrow(/jwpk/);
    expect(() => builder.add([pcm[0]!, Float32Array.of(0)], 0)).toThrow(/jwpk/);
    expect(() => builder.add(pcm, 1)).toThrow(/jwpk/);
    builder.add(pcm, 0);
    expect(() => builder.add(pcm, 1)).toThrow(/jwpk/);
    expect(() => builder.add([new Float32Array(3), new Float32Array(3)], 2)).toThrow(/jwpk/);
    expect(() => builder.finish()).toThrow(/jwpk/);
    builder.add(pcm, 2);
    expect(decodeWaveformPeakFile(builder.finish(), source).identity).toEqual(source);
    expect(() => builder.finish()).toThrow(/jwpk/);
  });

  it.each([NaN, Infinity, -Infinity, -1.01, 1.01])(
    'retires a build after malformed PCM sample %s',
    (value) => {
      const builder = new WaveformPeakPyramidBuilder(identity(256, 2));
      expect(() => builder.add([Float32Array.of(1, value)], 0)).toThrow(/jwpk/);
      expect(() => builder.add([Float32Array.of(1, 0)], 0)).toThrow(/jwpk/);
      expect(() => builder.finish()).toThrow(/jwpk/);
    },
  );

  it('cannot finish a cancelled source even after its final samples were admitted', () => {
    const controller = new AbortController();
    const builder = new WaveformPeakPyramidBuilder(identity(256, 1), controller.signal);
    builder.add([Float32Array.of(1)], 0);
    controller.abort();
    expect(() => builder.finish()).toThrow(expect.objectContaining({ name: 'AbortError' }));
  });

  it('bounds admitted chunks and the total file before decoding samples', () => {
    const frames = MAX_WAVEFORM_PEAK_CHUNK_FRAMES + 1;
    const builder = new WaveformPeakPyramidBuilder(identity(48_000, frames));
    expect(() => builder.add([new Float32Array(frames)], 0)).toThrow(/jwpk/);
    expect(() => new WaveformPeakPyramidBuilder(identity(256, 400_000, 32))).toThrow(/jwpk/);
    expect(() => new WaveformPeakPyramidBuilder(identity(1, Number.MAX_SAFE_INTEGER))).toThrow(
      /jwpk/,
    );
  });

  it('builds ten minutes of PCM from reusable buffers within the specified packed size', () => {
    const source = identity(8_000, 8_000 * 600, 2);
    const builder = new WaveformPeakPyramidBuilder(source);
    const scratch = new Float32Array(MAX_WAVEFORM_PEAK_CHUNK_FRAMES);
    for (let start = 0; start < source.sampleCount; start += scratch.length) {
      const mono = scratch.subarray(0, Math.min(scratch.length, source.sampleCount - start));
      builder.add([mono, mono], start);
    }
    expect(builder.finish().byteLength).toBe(216 + 2 * 816_000);
  });
});
