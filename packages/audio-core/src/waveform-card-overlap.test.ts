import { it, expect } from 'vitest';
import {
  WaveformPeakPyramidBuilder,
  derivePackedWaveformCardPreview,
  deriveWaveformCardPreview,
  decodeWaveformPeakFile,
} from './waveform-peak-file.js';
it('retains a boundary impulse in every overlapping time bin and keeps stereo distinct', () => {
  const identity = {
    sha256: 'ab'.repeat(32),
    sourceBytes: 4000,
    streamIndex: 0,
    decoderVersion: 1,
    sampleRate: 256,
    channels: 2,
    sampleCount: 1000,
    durationUs: 3906250,
  };
  const left = new Float32Array(1000),
    right = new Float32Array(1000);
  left[47] = 1;
  right[47] = -1;
  const builder = new WaveformPeakPyramidBuilder(identity);
  builder.add([left, right], 0);
  const bytes = builder.finish();
  const bins = derivePackedWaveformCardPreview(bytes, identity);
  expect(bins).toEqual(deriveWaveformCardPreview(decodeWaveformPeakFile(bytes, identity)));
  expect(bins[0]![6]?.max).toBe(1);
  expect(bins[1]![6]?.min).toBe(-1);
  expect(bins[0]![127]).toEqual({ min: 0, max: 0 });
});
it('covers the entire source interval for a coarse short-source peak', () => {
  const identity = {
    sha256: 'cd'.repeat(32),
    sourceBytes: 4,
    streamIndex: 0,
    decoderVersion: 1,
    sampleRate: 48000,
    channels: 1,
    sampleCount: 4,
    durationUs: 84,
  };
  const builder = new WaveformPeakPyramidBuilder(identity);
  builder.add([Float32Array.of(0, 0, 1, 0)], 0);
  const bins = derivePackedWaveformCardPreview(builder.finish(), identity)[0]!;
  expect(bins[0]?.max).toBe(1);
  expect(bins[127]?.max).toBe(1);
});
it('projects 80 direct bins with packed and decoded parity, bounded bin counts and a fine-level impulse', () => {
  const identity = {
    sha256: 'ef'.repeat(32),
    sourceBytes: 4000,
    streamIndex: 0,
    decoderVersion: 1,
    sampleRate: 256,
    channels: 2,
    sampleCount: 1000,
    durationUs: 3906250,
  };
  const left = new Float32Array(1000),
    right = new Float32Array(1000);
  left[47] = 1;
  right[47] = -1;
  const builder = new WaveformPeakPyramidBuilder(identity);
  builder.add([left, right], 0);
  const bytes = builder.finish();
  const result = derivePackedWaveformCardPreview(bytes, identity, 80);
  expect(result.map((c) => c.length)).toEqual([80, 80]);
  expect(result).toEqual(deriveWaveformCardPreview(decodeWaveformPeakFile(bytes, identity), 80));
  expect(result[0]![3]?.max).toBe(1);
  expect(result[1]![3]?.min).toBe(-1);
  expect(result[0]![79]).toEqual({ min: 0, max: 0 });
  for (const invalid of [0, 4097, 1.5, NaN])
    expect(() => derivePackedWaveformCardPreview(bytes, identity, invalid)).toThrow();
});
