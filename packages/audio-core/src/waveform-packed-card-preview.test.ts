import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import type { WaveformBucket } from './audio.js';
import {
  decodeWaveformPeakFile,
  derivePackedWaveformCardPreview,
  deriveWaveformCardPreview,
  encodeWaveformPeakFile,
  openPackedWaveformPeaks,
  WaveformPeakPyramidBuilder,
  type WaveformPeakIdentity,
} from './waveform-peak-file.js';

const HEADER_BYTES = 88;
const ENTRY_BYTES = 24;
const BINS = 128;
const RATES = [256, 64, 16, 4];

function fixture(sampleRate: number, sampleCount: number, channels = 3) {
  const identity: WaveformPeakIdentity = {
    sha256: '0123456789abcdef'.repeat(4),
    sampleRate,
    sampleCount,
    channels,
    sourceBytes: 12345,
    streamIndex: 2,
    decoderVersion: 4,
    durationUs: Math.ceil((sampleCount * 1_000_000) / sampleRate) + 99,
  };
  const builder = new WaveformPeakPyramidBuilder(identity);
  const wave = Array.from({ length: channels }, (_, channel) =>
    Float32Array.from({ length: sampleCount }, (_, at) => {
      if (at === 0 || at === sampleCount - 1) return channel === 1 ? -1 : 1;
      const sample = (((Math.imul(at + 13, 0x4ab6f9c1) >>> 9) % 3200) + 1) / 3201;
      return channel === 0 ? sample : channel === 1 ? -sample : sample - 0.53;
    }),
  );
  for (let frame = 0; frame < sampleCount; frame += 987) {
    builder.add(
      wave.map((lane) => lane.subarray(frame, frame + 987)),
      frame,
    );
  }
  return { bytes: builder.finish(), identity };
}

/** Separate reference using the v1 offsets and closed-form integer boundary equations. */
function reference(
  bytes: Uint8Array,
  identity: WaveformPeakIdentity,
  chosenRate: number,
): (WaveformBucket | undefined)[][] {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const pos = HEADER_BYTES + RATES.indexOf(chosenRate) * ENTRY_BYTES;
  const count = Number(view.getBigUint64(pos + 8, true));
  const start = Number(view.getBigUint64(pos + 16, true));
  const rate = BigInt(chosenRate);
  const boundary = (bucket: number) =>
    (BigInt(bucket) * BigInt(identity.sampleRate) + rate - 1n) / rate;
  const samples = BigInt(identity.sampleCount);
  const scale = (extremum: number) => extremum / (extremum < 0 ? 32768 : 32767);
  return Array.from({ length: identity.channels }, (_, channel) => {
    const bins = Array<WaveformBucket | undefined>(BINS).fill(undefined);
    for (let i = 0; i < count; i++) {
      const firstSample = boundary(i);
      if (firstSample >= samples || firstSample >= boundary(i + 1)) continue;
      const offset = start + (channel * count + i) * 4;
      const min = scale(view.getInt16(offset, true));
      const max = scale(view.getInt16(offset + 2, true));
      // Independent interval intersection, without integer division or rounding.
      const end = boundary(i + 1);
      for (let bin = 0; bin < BINS; bin++) {
        if (
          BigInt(bin) * samples >= end * BigInt(BINS) ||
          BigInt(bin + 1) * samples <= firstSample * BigInt(BINS)
        )
          continue;
        const prev = bins[bin];
        bins[bin] = prev
          ? { min: Math.min(prev.min, min), max: Math.max(prev.max, max) }
          : { min, max };
      }
    }
    return bins;
  });
}

function resign(bytes: Uint8Array): void {
  const digestOffset = bytes.byteLength - 32;
  bytes.set(createHash('sha256').update(bytes.subarray(0, digestOffset)).digest(), digestOffset);
}

describe('checked packed waveform card projection', () => {
  it.each([
    [48_000, 188, 256],
    [1001, 2002, 256],
    [1001, 9009, 64],
    [1001, 33_037, 16],
    [3, 8, 256],
    [0xffffffff, 7, 256],
  ])('matches both references for %i Hz, %i samples, %i buckets/s', (rate, frames, chosen) => {
    const { bytes, identity } = fixture(rate, frames);
    const enclosing = new Uint8Array(bytes.length + 13);
    enclosing.set(bytes, 7);
    const view = enclosing.subarray(7, 7 + bytes.length);
    const packed = derivePackedWaveformCardPreview(view, identity);
    expect(packed).toStrictEqual(reference(view, identity, chosen));
    const decoded = decodeWaveformPeakFile(view, identity);
    expect(packed).toStrictEqual(deriveWaveformCardPreview(decoded));
    expect(encodeWaveformPeakFile(decoded)).toEqual(bytes);
    expect(view).toEqual(bytes);
  });

  it('rejects stale metadata, bad digest, incomplete files and oversized buffers', () => {
    const { bytes, identity } = fixture(256, 53);
    expect(() =>
      derivePackedWaveformCardPreview(bytes, { ...identity, durationUs: identity.durationUs + 1 }),
    ).toThrow(/jwpk/);
    expect(() => derivePackedWaveformCardPreview(bytes.subarray(0, -1), identity)).toThrow(/jwpk/);
    expect(() =>
      derivePackedWaveformCardPreview(new Uint8Array(64 * 1024 * 1024 + 1), identity),
    ).toThrow(/jwpk/);
    bytes[bytes.length - 1] = bytes[bytes.length - 1]! ^ 1;
    expect(() => derivePackedWaveformCardPreview(bytes, identity)).toThrow(/jwpk/);
  });

  it('checks invalid pairs in unselected levels and refuses malformed but correctly signed directories', () => {
    const { bytes, identity } = fixture(1001, 33_037);
    const invalidPair = bytes.slice();
    const view = new DataView(invalidPair.buffer);
    const fine = Number(view.getBigUint64(HEADER_BYTES + 16, true));
    view.setInt16(fine, 2, true);
    view.setInt16(fine + 2, -2, true);
    resign(invalidPair);
    expect(() => derivePackedWaveformCardPreview(invalidPair, identity)).toThrow(/jwpk/);

    const invalidDirectory = bytes.slice();
    const directory = new DataView(invalidDirectory.buffer);
    const cardOffset = HEADER_BYTES + 3 * ENTRY_BYTES + 16;
    directory.setBigUint64(cardOffset, directory.getBigUint64(cardOffset, true) - 4n, true);
    resign(invalidDirectory);
    expect(() => derivePackedWaveformCardPreview(invalidDirectory, identity)).toThrow(/jwpk/);
  });

  it('projects a ten-minute stereo file to 128 bounded display pairs per channel', () => {
    const { bytes, identity } = fixture(256, 256 * 600, 2);
    expect(bytes.byteLength).toBe(216 + 2 * 816_000);
    const packed = derivePackedWaveformCardPreview(bytes, identity);
    expect(packed).toStrictEqual(reference(bytes, identity, 4));
    expect(packed.map((channel) => channel.filter(Boolean).length)).toEqual([128, 128]);
    expect(packed[0]![0]!.max).toBe(1);
    expect(packed[1]!.at(-1)!.min).toBe(-1);
  });
});

it('projects exact PCM sample ownership and rejects bins outside a motion sweep', () => {
  const identity: WaveformPeakIdentity = {
    sha256: 'a'.repeat(64),
    sourceBytes: 100,
    streamIndex: 0,
    decoderVersion: 1,
    sampleRate: 8000,
    channels: 2,
    sampleCount: 34,
    durationUs: 9999,
  };
  const makeLane = (frame: number, value: number) => {
    const samples = new Float32Array(identity.sampleCount);
    samples[frame] = value;
    return samples;
  };
  const builder = new WaveformPeakPyramidBuilder(identity);
  builder.add([makeLane(31, -1), makeLane(33, 1)], 0);
  const peaks = openPackedWaveformPeaks(builder.finish(), identity);

  // The actual second bucket starts with sample 32 at 4ms, after its nominal 3.90625ms edge.
  expect(peaks.extrema({ startUs: 3875, endUs: 4000 })).toEqual({ min: -1, max: 0 });
  expect(peaks.extrema({ startUs: 4000, endUs: 4250 })).toEqual({ min: 0, max: 1 });
  expect(peaks.extrema({ startUs: 4001, endUs: 4100 })).toBeUndefined();
  expect(peaks.extrema({ startUs: 4250, endUs: identity.durationUs })).toBeUndefined();
  expect(peaks.extrema({ startUs: 0, endUs: 4250 })).toEqual({ min: -1, max: 1 });
  expect(peaks.extrema({ startUs: 3875, endUs: 4250 }, { startUs: 3875, endUs: 4250 })).toEqual({
    min: 0,
    max: 1,
  });
  expect(
    peaks.extrema({ startUs: 4125, endUs: 4250 }, { startUs: 4125, endUs: 4250 }),
  ).toBeUndefined();
});
