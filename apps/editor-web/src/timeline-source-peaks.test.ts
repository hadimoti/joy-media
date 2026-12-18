import { beforeEach, describe, expect, it, vi } from 'vitest';
import { decodeSourcePeaks, decodeTimelineWaveform } from './timeline-media-cache.js';

const fixture = vi.hoisted(() => ({
  gap: false,
  disposed: 0,
}));

vi.mock('mediabunny', () => ({
  ALL_FORMATS: [],
  BlobSource: class {
    constructor(_blob: Blob, _options: unknown) {}
  },
  Input: class {
    async getPrimaryAudioTrack() {
      return { canDecode: async () => true, getSampleRate: async () => 1000 };
    }
    async getFirstTimestamp() {
      return 0.125;
    }
    async getDurationFromMetadata() {
      return 1.125;
    }
    dispose() {
      fixture.disposed++;
    }
  },
  AudioBufferSink: class {
    constructor(_track: unknown) {}
    async *buffers() {
      for (const start of [0, 500]) {
        const channels = [new Float32Array(500), new Float32Array(500)];
        if (start === 0) {
          channels[0]![205] = 0.75;
          channels[1]![205] = -0.75;
        } else {
          channels[0]![205] = -0.5;
          channels[1]![205] = 0.5;
        }
        yield {
          timestamp: 0.125 + (start + (fixture.gap && start === 500 ? 1 : 0)) / 1000,
          buffer: {
            numberOfChannels: 2,
            length: 500,
            getChannelData: (channel: number) => channels[channel],
          },
        };
      }
    }
  },
}));

describe('source waveform peaks', () => {
  beforeEach(() => {
    fixture.gap = false;
    fixture.disposed = 0;
  });

  it('retains opposite stereo polarity and impulse positions with silent regions', async () => {
    const blob = new Blob(['fixture']);
    const signal = new AbortController().signal;
    const lanes = await decodeSourcePeaks(blob, true, signal);
    expect(lanes).toHaveLength(2);
    expect(lanes![0]).toHaveLength(80);
    expect(lanes![1]).toHaveLength(80);
    const first = Math.floor((205 * 80) / 1000);
    const second = Math.floor((705 * 80) / 1000);
    expect(lanes![0]![first]).toEqual({ min: 0, max: 0.75 });
    expect(lanes![1]![first]).toEqual({ min: -0.75, max: 0 });
    expect(lanes![0]![second]).toEqual({ min: -0.5, max: 0 });
    expect(lanes![1]![second]).toEqual({ min: 0, max: 0.5 });
    for (const lane of lanes!) {
      lane.forEach((peak, index) => {
        if (index !== first && index !== second) expect(peak).toEqual({ min: 0, max: 0 });
      });
    }
    const timeline = await decodeTimelineWaveform(blob, signal);
    expect(timeline).toHaveLength(512);
    expect(timeline![Math.floor((205 * 512) / 1000)]).toEqual({ min: -0.75, max: 0.75 });
    expect(timeline![Math.floor((705 * 512) / 1000)]).toEqual({ min: -0.5, max: 0.5 });
    expect(timeline![0]).toEqual({ min: 0, max: 0 });
    expect(fixture.disposed).toBe(2);
  });

  it('fails closed on a discontinuity in both paths', async () => {
    fixture.gap = true;
    const blob = new Blob(['fixture']);
    const signal = new AbortController().signal;
    expect(await decodeSourcePeaks(blob, true, signal)).toBeUndefined();
    expect(await decodeTimelineWaveform(blob, signal)).toBeUndefined();
    expect(fixture.disposed).toBe(2);
  });

  it('returns no peaks when already cancelled', async () => {
    const controller = new AbortController();
    controller.abort();
    expect(await decodeSourcePeaks(new Blob(), true, controller.signal)).toBeUndefined();
    expect(await decodeTimelineWaveform(new Blob(), controller.signal)).toBeUndefined();
    expect(fixture.disposed).toBe(0);
  });
});
