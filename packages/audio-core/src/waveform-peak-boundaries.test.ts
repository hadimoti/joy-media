import { describe, expect, it } from 'vitest';
import {
  encodeWaveformPeakFile,
  WaveformPeakPyramidBuilder,
  type WaveformPeakIdentity,
} from './waveform-peak-file.js';

// Slow oracle assigns each individual source frame to every level independently.
function reference(source: WaveformPeakIdentity, pcm: readonly Float32Array[]) {
  return {
    identity: source,
    levels: [256, 64, 16, 4].map((rate) => ({
      bucketsPerSecond: rate,
      channels: pcm.map((samples) => {
        const count = Math.ceil((source.sampleCount * rate) / source.sampleRate);
        const bins = Array.from({ length: count }, () => ({ min: Infinity, max: -Infinity }));
        samples.forEach((value, frame) => {
          const index = Number((BigInt(frame) * BigInt(rate)) / BigInt(source.sampleRate));
          const bin = bins[index]!;
          bin.min = Math.min(bin.min, value);
          bin.max = Math.max(bin.max, value);
        });
        return bins.map((bin) => (bin.min === Infinity ? { min: 0, max: 0 } : bin));
      }),
    })),
  };
}

describe('waveform builder source boundaries', () => {
  it.each([1009, 65521])('matches independent reduction at prime rate %i', (sampleRate) => {
    const sampleCount = 65_539;
    const source: WaveformPeakIdentity = {
      sha256: 'a1'.repeat(32),
      sourceBytes: 12345,
      streamIndex: 0,
      decoderVersion: 1,
      sampleRate,
      sampleCount,
      channels: 2,
      durationUs: Math.ceil((sampleCount * 1_000_000) / sampleRate),
    };
    const pcm = [
      Float32Array.from({ length: sampleCount }, (_, i) =>
        i === sampleCount - 1 ? 0.9375 : i === sampleCount - 2 ? 0.125 : ((i % 19) + 1) / 32,
      ),
      Float32Array.from({ length: sampleCount }, (_, i) =>
        i === sampleCount - 1 ? -0.8125 : i === sampleCount - 3 ? -0.25 : -((i % 13) + 1) / 16,
      ),
    ];
    const expected = encodeWaveformPeakFile(reference(source, pcm));
    // Split immediately around bucket boundaries and at the maximum chunk size.
    const cuts = [
      ...new Set([
        1,
        3,
        4,
        5,
        Math.ceil(sampleRate / 256) - 1,
        Math.ceil(sampleRate / 256),
        Math.ceil(sampleRate / 256) + 1,
        65_535,
        65_536,
        65_537,
        sampleCount - 2,
        sampleCount - 1,
        sampleCount,
      ]),
    ]
      .filter((n) => n > 0 && n <= sampleCount)
      .sort((a, b) => a - b);
    const builder = new WaveformPeakPyramidBuilder(source);
    let start = 0;
    for (const end of cuts) {
      builder.add(
        pcm.map((samples) => samples.subarray(start, end)),
        start,
      );
      start = end;
    }
    expect(builder.finish()).toEqual(expected);
  });
});
