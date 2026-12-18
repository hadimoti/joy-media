import { createHash } from 'node:crypto';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { derivePackedWaveformCardPreview, extractWavWaveformPeaks } from '@joy-media/audio-core';
import type { VideoClip } from '@joy-media/project-schema';
import { decodeTimelineFineWaveform } from './timeline-fine-waveform.js';
import {
  clearTimelineMediaCaches,
  decodeTimelineWaveform,
  getCachedWaveformPeaks,
  getWaveformSourceDurationUs,
  TimelineMediaCacheScope,
} from './timeline-media-cache.js';

// Node lacks Web Audio's planar buffer; Mediabunny still decodes the real WAV PCM.
beforeAll(() =>
  vi.stubGlobal(
    'AudioBuffer',
    class {
      readonly numberOfChannels: number;
      readonly length: number;
      readonly sampleRate: number;
      readonly lanes: Float32Array[];
      constructor(options: { numberOfChannels: number; length: number; sampleRate: number }) {
        this.numberOfChannels = options.numberOfChannels;
        this.length = options.length;
        this.sampleRate = options.sampleRate;
        this.lanes = Array.from(
          { length: options.numberOfChannels },
          () => new Float32Array(options.length),
        );
      }
      copyToChannel(source: Float32Array, channel: number) {
        this.lanes[channel]!.set(source);
      }
      getChannelData(channel: number) {
        return this.lanes[channel]!;
      }
    },
  ),
);
afterAll(() => vi.unstubAllGlobals());
const rate = 8000,
  frames = 16001,
  bins = 80;
/** Real stereo PCM; the last sample is a partial 256-Hz peak bucket. */
function fixture(impulse = true) {
  const bytes = new Uint8Array(44 + frames * 4);
  const view = new DataView(bytes.buffer);
  for (const [offset, text] of [
    [0, 'RIFF'],
    [8, 'WAVE'],
    [12, 'fmt '],
    [36, 'data'],
  ] as const)
    for (let i = 0; i < text.length; i++) bytes[offset + i] = text.charCodeAt(i);
  view.setUint32(4, bytes.length - 8, true);
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 2, true);
  view.setUint32(24, rate, true);
  view.setUint32(28, rate * 4, true);
  view.setUint16(32, 4, true);
  view.setUint16(34, 16, true);
  view.setUint32(40, frames * 4, true);
  const left = new Float32Array(frames),
    right = new Float32Array(frames);
  if (impulse) {
    for (const [at, sample] of [
      [4000, 24576],
      [16000, 16384],
    ] as const) {
      view.setInt16(44 + at * 4, sample, true);
      view.setInt16(46 + at * 4, -sample, true);
      left[at] = sample / 32768;
      right[at] = -sample / 32768;
    }
  }
  return {
    bytes,
    channels: [left, right],
    blob: new Blob([bytes], { type: 'audio/wav' }),
    sha256: createHash('sha256').update(bytes).digest('hex'),
  };
}
async function packed(source: ReturnType<typeof fixture>) {
  async function* chunks() {
    for (let offset = 0; offset < source.bytes.length; offset += 997)
      yield source.bytes.subarray(offset, Math.min(source.bytes.length, offset + 997));
  }
  return extractWavWaveformPeaks(
    { sha256: source.sha256, sourceBytes: source.bytes.length },
    chunks(),
  );
}
/** Independent PCM oracle: the selected packed level here has 256 buckets per second. */
function expectedCard(channel: Float32Array) {
  const result = Array.from({ length: bins }, () => ({ min: Infinity, max: -Infinity }));
  for (let bucket = 0; bucket < Math.ceil((frames * 256) / rate); bucket++) {
    const first = Math.ceil((bucket * rate) / 256),
      end = Math.min(frames, Math.ceil(((bucket + 1) * rate) / 256));
    if (first === end) continue;
    let min = Infinity,
      max = -Infinity;
    for (let i = first; i < end; i++) {
      min = Math.min(min, channel[i]!);
      max = Math.max(max, channel[i]!);
    }
    for (let bar = 0; bar < bins; bar++) {
      if (bar * frames >= end * bins || (bar + 1) * frames <= first * bins) continue;
      result[bar]!.min = Math.min(result[bar]!.min, min);
      result[bar]!.max = Math.max(result[bar]!.max, max);
    }
  }
  return result;
}
afterEach(() => clearTimelineMediaCaches());
describe('same-source card and timeline waveform consumers', () => {
  it.each([true, false])(
    'tracks PCM truth for stereo source impulse=%s, including its partial tail',
    async (impulse) => {
      const source = fixture(impulse);
      const built = await packed(source);
      const card = derivePackedWaveformCardPreview(built.bytes, built.identity, bins);
      expect(built.identity).toMatchObject({
        sha256: source.sha256,
        sampleCount: frames,
        channels: 2,
        sampleRate: rate,
      });
      for (let channel = 0; channel < 2; channel++) {
        const expected = expectedCard(source.channels[channel]!);
        expect(card[channel]).toHaveLength(bins);
        for (let i = 0; i < bins; i++) {
          expect(card[channel]![i]!.min).toBeCloseTo(expected[i]!.min, 4);
          expect(card[channel]![i]!.max).toBeCloseTo(expected[i]!.max, 4);
        }
      }
      const timeline = await decodeTimelineWaveform(source.blob);
      expect(timeline).toBeDefined();
      expect(getWaveformSourceDurationUs(timeline!)).toBe(2_000_125);
      // Independently index the same source frames into the timeline's actual buckets.
      const truth = Array.from({ length: timeline!.length }, () => ({
        min: Infinity,
        max: -Infinity,
      }));
      for (let frame = 0; frame < frames; frame++) {
        const index = Math.floor((frame * truth.length) / frames);
        for (const channel of source.channels) {
          truth[index]!.min = Math.min(truth[index]!.min, channel[frame]!);
          truth[index]!.max = Math.max(truth[index]!.max, channel[frame]!);
        }
      }
      expect(timeline).toEqual(truth);
      const clip: VideoClip = {
        id: 'clip',
        assetId: 'original',
        kind: 'video',
        startUs: 0,
        durationUs: 2_000_125,
        sourceInUs: 0,
      };
      const fine = await decodeTimelineFineWaveform(
        source.blob,
        clip,
        { startUs: 499_000, endUs: 501_000 },
        16,
        new AbortController().signal,
      );
      expect(fine).toHaveLength(16);
      expect(fine!.some((p) => p?.min === -0.75 && p.max === 0.75)).toBe(impulse);
      if (impulse) expect(timeline!.at(-1)).toEqual({ min: -0.5, max: 0.5 });
    },
  );
  it('rejects a replaced packed identity and retires the old pending timeline generation', async () => {
    const old = fixture(true),
      next = fixture(false);
    const [oldPacked, newPacked] = await Promise.all([packed(old), packed(next)]);
    expect(() =>
      derivePackedWaveformCardPreview(oldPacked.bytes, newPacked.identity, bins),
    ).toThrow();
    const scope = new TimelineMediaCacheScope();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let started!: () => void;
    const waiting = new Promise<void>((resolve) => {
      started = resolve;
    });
    const previous = getCachedWaveformPeaks(scope, 'same-id', async (signal) => {
      started();
      await gate;
      return decodeTimelineWaveform(old.blob, signal);
    });
    await waiting;
    scope.invalidateAsset('same-id');
    const current = await getCachedWaveformPeaks(scope, 'same-id', (signal) =>
      decodeTimelineWaveform(next.blob, signal),
    );
    release();
    expect(await previous).toBeUndefined();
    expect(current).toBeDefined();
    expect(current!.every((p) => p.min === 0 && p.max === 0)).toBe(true);
    expect(
      await getCachedWaveformPeaks(scope, 'same-id', () => {
        throw Error('unexpected reload');
      }),
    ).toBe(current);
    expect(
      derivePackedWaveformCardPreview(newPacked.bytes, newPacked.identity, bins)
        .flat()
        .every((p) => p?.min === 0 && p.max === 0),
    ).toBe(true);
  });
});
