import { describe, expect, it } from 'vitest';
import { WaveformPeakAccumulator } from './audio.js';
import {
  encodeWaveformPeakFile,
  decodeWaveformPeakFile,
  type WaveformPeakFile,
} from './waveform-peak-file.js';
import { sha256Bytes } from './sha256.js';

const identity = {
  sha256: 'ab'.repeat(32),
  sourceBytes: 1234,
  streamIndex: 2,
  decoderVersion: 1,
  sampleRate: 256,
  channels: 2,
  sampleCount: 256,
  durationUs: 1_100_000,
};
function fixture(): WaveformPeakFile {
  const levels = [256, 64, 16, 4].map((rate) => ({
    bucketsPerSecond: rate,
    channels: [0, 1].map((channel) => {
      const accumulator = new WaveformPeakAccumulator(256, rate);
      accumulator.add(
        Float32Array.from({ length: 256 }, (_, i) => (i === 17 ? (channel ? -1 : 1) : 0)),
        0,
      );
      return accumulator.finish();
    }),
  }));
  return { identity, levels };
}
function resign(bytes: Uint8Array) {
  const digest = sha256Bytes(bytes.subarray(0, bytes.length - 32));
  for (let i = 0; i < 32; i++)
    bytes[bytes.length - 32 + i] = parseInt(digest.slice(i * 2, i * 2 + 2), 16);
}
describe('versioned jwpk', () => {
  it('round trips channel extrema, identity and distinct authoritative duration', () => {
    const bytes = encodeWaveformPeakFile(fixture());
    const decoded = decodeWaveformPeakFile(bytes, identity);
    expect(decoded.identity).toEqual(identity);
    expect(decoded.levels.map((l) => l.bucketsPerSecond)).toEqual([256, 64, 16, 4]);
    expect(decoded.levels[0]!.channels[0]![17]).toEqual({ min: 1, max: 1 });
    expect(decoded.levels[0]!.channels[1]![17]).toEqual({ min: -1, max: -1 });
    expect(bytes.length).toBe(88 + 96 + 32 + 340 * 2 * 4);
    const view = new DataView(bytes.buffer);
    const first = Number(view.getBigUint64(104, true));
    expect([...bytes.slice(first + 17 * 4, first + 17 * 4 + 4)]).toEqual([255, 127, 255, 127]);
  });
  it('matches the 816000 byte ten-minute per-channel payload budget', () => {
    expect((256 + 64 + 16 + 4) * 600 * 4).toBe(816000);
  });
  it('refuses stale identities and damaged bytes', () => {
    const bytes = encodeWaveformPeakFile(fixture());
    expect(() => decodeWaveformPeakFile(bytes, { ...identity, decoderVersion: 2 })).toThrow();
    expect(() => decodeWaveformPeakFile(bytes, { ...identity, durationUs: 1_000_000 })).toThrow();
    bytes[200] = bytes[200]! ^ 1;
    expect(() => decodeWaveformPeakFile(bytes, identity)).toThrow();
  });
  it.each([
    [4, 2],
    [14, 2],
    [80, 3],
    [88, 3],
    [92, 1],
    [96, 255],
    [104, 0],
  ])('rejects malformed offset/header at %i even with valid digest', (at, value) => {
    const bytes = encodeWaveformPeakFile(fixture());
    bytes[at] = value;
    resign(bytes);
    expect(() => decodeWaveformPeakFile(bytes, identity)).toThrow();
  });
  it('rejects truncation, impossible extrema and invalid level count', () => {
    const bytes = encodeWaveformPeakFile(fixture());
    expect(() => decodeWaveformPeakFile(bytes.subarray(0, bytes.length - 1), identity)).toThrow();
    const view = new DataView(bytes.buffer);
    const start = Number(view.getBigUint64(104, true));
    view.setInt16(start, 5, true);
    view.setInt16(start + 2, -5, true);
    resign(bytes);
    expect(() => decodeWaveformPeakFile(bytes, identity)).toThrow();
    expect(() =>
      encodeWaveformPeakFile({ ...fixture(), levels: fixture().levels.slice(1) }),
    ).toThrow();
  });
});
