import { describe, expect, it } from 'vitest';
import {
  decodeWaveformPeakFile,
  encodeWaveformPeakFile,
  type WaveformPeakFile,
} from './waveform-peak-file.js';

const rates = [256, 64, 16, 4];

function fixture(): WaveformPeakFile {
  const identity = {
    sha256: '12ab'.repeat(16),
    sourceBytes: 12345,
    streamIndex: 3,
    decoderVersion: 4,
    sampleRate: 1000,
    channels: 3,
    sampleCount: 1003,
    durationUs: 1_003_000,
  };
  let state = 0x12345678;
  const samples = Array.from({ length: identity.channels }, () =>
    Float32Array.from({ length: identity.sampleCount }, () => {
      state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
      return (state / 0xffffffff) * 2 - 1;
    }),
  );
  // A distinct final sample exercises the short final bucket at every level.
  samples[2]![1002] = 1;
  const levels = rates.map((rate) => {
    const count = Math.ceil((identity.sampleCount * rate) / identity.sampleRate);
    return {
      bucketsPerSecond: rate,
      channels: samples.map((channel) => {
        const buckets = Array.from({ length: count }, () => ({ min: Infinity, max: -Infinity }));
        channel.forEach((value, frame) => {
          const bucket = buckets[Math.floor((frame * rate) / identity.sampleRate)]!;
          bucket.min = Math.min(bucket.min, value);
          bucket.max = Math.max(bucket.max, value);
        });
        return buckets;
      }),
    };
  });
  return { identity, levels };
}

const quantize = (value: number) => Math.round(value * (value < 0 ? 32768 : 32767));

describe('jwpk independent boundaries', () => {
  it('encodes channel-major extrema and odd partial buckets with exact quantization', () => {
    const file = fixture();
    const bytes = encodeWaveformPeakFile(file);
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const decoded = decodeWaveformPeakFile(bytes, file.identity);
    let offset = 88 + 24 * 4;
    for (let level = 0; level < rates.length; level++) {
      const expected = file.levels[level]!;
      const count = Math.ceil(
        (file.identity.sampleCount * rates[level]!) / file.identity.sampleRate,
      );
      expect(view.getBigUint64(88 + level * 24 + 8, true)).toBe(BigInt(count));
      expect(view.getBigUint64(88 + level * 24 + 16, true)).toBe(BigInt(offset));
      for (let channel = 0; channel < file.identity.channels; channel++) {
        expect(expected.channels[channel]).toHaveLength(count);
        for (let bucket = 0; bucket < count; bucket++) {
          const p = expected.channels[channel]![bucket]!;
          expect(view.getInt16(offset, true)).toBe(quantize(p.min));
          expect(view.getInt16(offset + 2, true)).toBe(quantize(p.max));
          const actual = decoded.levels[level]!.channels[channel]![bucket]!;
          expect(Math.abs(actual.min - p.min)).toBeLessThanOrEqual(1 / 32767);
          expect(Math.abs(actual.max - p.max)).toBeLessThanOrEqual(1 / 32767);
          offset += 4;
        }
      }
      expect(decoded.levels[level]!.channels[2]!.at(-1)!.max).toBe(1);
    }
    expect(offset + 32).toBe(bytes.length);
  });

  it('rejects every changed identity field and preserves channel ordering', () => {
    const file = fixture();
    const bytes = encodeWaveformPeakFile(file);
    const alternatives = {
      sha256: '34cd'.repeat(16),
      sourceBytes: 12346,
      streamIndex: 4,
      decoderVersion: 5,
      sampleRate: 1001,
      channels: 2,
      sampleCount: 1004,
      durationUs: 1_003_001,
    };
    for (const [key, value] of Object.entries(alternatives)) {
      expect(() => decodeWaveformPeakFile(bytes, { ...file.identity, [key]: value })).toThrow();
    }
    const permuted: WaveformPeakFile = {
      ...file,
      levels: file.levels.map((level) => ({
        ...level,
        channels: [level.channels[2]!, level.channels[0]!, level.channels[1]!],
      })),
    };
    const decoded = decodeWaveformPeakFile(encodeWaveformPeakFile(permuted), file.identity);
    expect(decoded.levels[0]!.channels[0]!.at(-1)!.max).toBe(1);
    expect(decoded.levels[0]!.channels[1]!.at(-1)!.max).not.toBe(1);
  });

  it('rejects nonfinite, reversed and out-of-range extrema at encode time', () => {
    const file = fixture();
    for (const peak of [
      { min: NaN, max: 0 },
      { min: 0, max: Infinity },
      { min: -Infinity, max: 0 },
      { min: -1.001, max: 0 },
      { min: 0, max: 1.001 },
      { min: 0.1, max: -0.1 },
    ]) {
      const levels = file.levels.map((level, index) =>
        index
          ? level
          : {
              ...level,
              channels: level.channels.map((channel, c) =>
                c ? channel : [peak, ...channel.slice(1)],
              ),
            },
      );
      expect(() => encodeWaveformPeakFile({ ...file, levels })).toThrow();
    }
  });

  it('enforces the actual aggregate byte budget across levels and channels', () => {
    const identity = {
      ...fixture().identity,
      sampleRate: 256,
      sampleCount: 400_000,
      channels: 32,
    };
    const levels = rates.map((rate) => {
      const channel = Array.from(
        { length: Math.ceil((identity.sampleCount * rate) / identity.sampleRate) },
        () => ({ min: 0, max: 0 }),
      );
      return { bucketsPerSecond: rate, channels: Array.from({ length: 32 }, () => channel) };
    });
    const firstLevelBytes = levels[0]!.channels[0]!.length * 32 * 4;
    const totalBytes = levels.reduce((n, l) => n + l.channels[0]!.length * 32 * 4, 216);
    expect(firstLevelBytes).toBeLessThan(64 * 1024 * 1024);
    expect(totalBytes).toBeGreaterThan(64 * 1024 * 1024);
    expect(() => encodeWaveformPeakFile({ identity, levels })).toThrow(/jwpk/);
  });
});
