import { afterEach, expect, it, vi } from 'vitest';
import {
  decodeSourcePeaks,
  decodeTimelineWaveform,
  getWaveformSourceDurationUs,
} from './timeline-media-cache.js';
vi.mock('mediabunny', () => ({
  ALL_FORMATS: [],
  BlobSource: class {},
  Input: class {
    dispose() {}
    async getPrimaryAudioTrack() {
      return null;
    }
  },
  AudioBufferSink: class {},
}));
function flac(frames = 8, channels = 2, rate = 48000) {
  const b = new Uint8Array(42);
  b.set([0x66, 0x4c, 0x61, 0x43, 0x80, 0, 0, 34]);
  const clock =
    (BigInt(rate) << 44n) | (BigInt(channels - 1) << 41n) | (15n << 36n) | BigInt(frames);
  new DataView(b.buffer).setBigUint64(18, clock, false);
  return new Blob([b], { type: 'audio/flac' });
}
afterEach(() => vi.unstubAllGlobals());
it('uses the exact FLAC clock and preserves independent channels and timeline extrema', async () => {
  class Decoder {
    constructor(
      readonly channels: number,
      readonly length: number,
      readonly sampleRate: number,
    ) {}
    async decodeAudioData() {
      return {
        sampleRate: 48000,
        numberOfChannels: 2,
        length: 8,
        getChannelData: (n: number) =>
          n === 0
            ? Float32Array.of(0, 0, 1, 0, 0, 0, 0, 0)
            : Float32Array.of(0, 0, -1, 0, 0, 0, 0, 0),
      };
    }
  }
  vi.stubGlobal('OfflineAudioContext', Decoder);
  const blob = flac();
  const card = await decodeSourcePeaks(blob, true);
  expect(card).toHaveLength(2);
  expect(card![0]!.some((p) => p.max === 1)).toBe(true);
  expect(card![1]!.some((p) => p.min === -1)).toBe(true);
  const timeline = await decodeTimelineWaveform(blob);
  expect(timeline?.some((p) => p.min === -1 && p.max === 1)).toBe(true);
  expect(getWaveformSourceDurationUs(timeline!)).toBe(167);
});
it('refuses oversized decoded allocations, clock mismatch and malformed headers', async () => {
  const decoder = vi.fn(function () {
    return { decodeAudioData: async () => ({ sampleRate: 44100, numberOfChannels: 2, length: 8 }) };
  });
  vi.stubGlobal('OfflineAudioContext', decoder);
  expect(await decodeSourcePeaks(flac(4_194_305), true)).toBeUndefined();
  expect(decoder).not.toHaveBeenCalled();
  expect(await decodeSourcePeaks(flac(), true)).toBeUndefined();
  expect(await decodeSourcePeaks(new Blob([new Uint8Array(42)]), true)).toBeUndefined();
});
it('discards a late decode after cancellation', async () => {
  let finish!: (x: unknown) => void;
  vi.stubGlobal(
    'OfflineAudioContext',
    class {
      decodeAudioData() {
        return new Promise((r) => (finish = r));
      }
    },
  );
  const controller = new AbortController();
  const task = decodeSourcePeaks(flac(), true, controller.signal);
  await vi.waitFor(() => expect(finish).toBeDefined());
  controller.abort();
  const settled = vi.fn();
  void task.then(settled);
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(settled).not.toHaveBeenCalled();
  finish({
    sampleRate: 48000,
    numberOfChannels: 2,
    length: 8,
    getChannelData: () => new Float32Array(8),
  });
  expect(await task).toBeUndefined();
});
