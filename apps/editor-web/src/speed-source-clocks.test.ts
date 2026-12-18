import { afterEach, describe, expect, it, vi } from 'vitest';

const fixture = vi.hoisted(() => ({
  video: null as null | {
    canDecode: () => Promise<boolean>;
    computeDuration: () => Promise<number>;
  },
  audio: null as null | {
    canDecode: () => Promise<boolean>;
    sampleRate: number;
    numberOfChannels: number;
  },
  packets: [] as { timestamp: number; duration: number }[],
  disposed: vi.fn(),
}));
vi.mock('mediabunny', () => ({
  ALL_FORMATS: [],
  BlobSource: class {},
  Input: class {
    getPrimaryVideoTrack() {
      return Promise.resolve(fixture.video);
    }
    getPrimaryAudioTrack() {
      return Promise.resolve(fixture.audio);
    }
    dispose() {
      fixture.disposed();
    }
  },
  EncodedPacketSink: class {
    async *packets() {
      for (const packet of fixture.packets) yield packet;
    }
  },
}));
import { probeSpeedSourceClocks } from './speed-source-clocks.js';

function video(duration = 1) {
  return { canDecode: async () => true, computeDuration: async () => duration };
}
afterEach(() => {
  fixture.video = null;
  fixture.audio = null;
  fixture.packets = [];
  fixture.disposed.mockReset();
});

describe('speed source clock probe', () => {
  it('uses the fastest presentation interval and the actual audio sample clock', async () => {
    fixture.video = video();
    fixture.audio = { canDecode: async () => true, sampleRate: 44_100, numberOfChannels: 2 };
    fixture.packets = [
      { timestamp: 0.08, duration: 0.04 },
      { timestamp: 0, duration: 0.04 },
      { timestamp: 0.04, duration: 0.04 },
      { timestamp: 0.1, duration: 0.02 },
    ];
    const result = await probeSpeedSourceClocks(new Blob(), new AbortController().signal);
    expect(result.audioSampleRate).toBe(44_100);
    expect(result.sourceFrameRate.num / result.sourceFrameRate.den).toBeGreaterThanOrEqual(50);
    expect(fixture.disposed).toHaveBeenCalledOnce();
  });

  it('omits audio only when the primary audio track is absent', async () => {
    fixture.video = video();
    fixture.packets = [
      { timestamp: 0, duration: 0.04 },
      { timestamp: 0.04, duration: 0.04 },
    ];
    expect(await probeSpeedSourceClocks(new Blob(), new AbortController().signal)).toEqual({
      sourceFrameRate: { num: 1_000_000, den: 40_000 },
    });
  });

  it('accepts a source that spans exactly 120 seconds', async () => {
    fixture.video = video(120);
    const interval = 1 / 64;
    fixture.packets = Array.from({ length: 120 * 64 }, (_, index) => ({
      timestamp: index * interval,
      duration: interval,
    }));
    expect(await probeSpeedSourceClocks(new Blob(), new AbortController().signal)).toEqual({
      sourceFrameRate: { num: 1_000_000, den: 15_625 },
    });
    expect(fixture.disposed).toHaveBeenCalledOnce();
  });

  it('refuses a 90-second 120 fps original above the 10,000-packet budget', async () => {
    fixture.video = video(90);
    fixture.packets = Array.from({ length: 90 * 120 }, (_, index) => ({
      timestamp: index / 120,
      duration: 1 / 120,
    }));
    await expect(probeSpeedSourceClocks(new Blob(), new AbortController().signal)).rejects.toThrow(
      'Video packet timing exceeds the probe budget.',
    );
    expect(fixture.disposed).toHaveBeenCalledOnce();
  });

  it.each([
    'missing video',
    'unsupported video',
    'long',
    'unsupported audio',
    'bad audio',
    'surround audio',
    'duplicate',
    'missing duration',
    'insufficient',
  ] as const)('fails closed for %s and disposes input', async (kind) => {
    fixture.video = kind === 'missing video' ? null : video(kind === 'long' ? 120.01 : 1);
    if (kind === 'unsupported video') fixture.video = { ...video(), canDecode: async () => false };
    if (kind === 'unsupported audio')
      fixture.audio = { canDecode: async () => false, sampleRate: 48_000, numberOfChannels: 2 };
    if (kind === 'bad audio')
      fixture.audio = { canDecode: async () => true, sampleRate: 0, numberOfChannels: 2 };
    if (kind === 'surround audio')
      fixture.audio = { canDecode: async () => true, sampleRate: 48_000, numberOfChannels: 6 };
    fixture.packets = [
      { timestamp: 0, duration: 0.04 },
      {
        timestamp: kind === 'duplicate' ? 0 : 0.04,
        duration: kind === 'missing duration' ? 0 : 0.04,
      },
    ];
    if (kind === 'insufficient') fixture.packets.pop();
    await expect(
      probeSpeedSourceClocks(new Blob(), new AbortController().signal),
    ).rejects.toThrow();
    expect(fixture.disposed).toHaveBeenCalledOnce();
  });

  it('aborts a pending video probe and disposes input', async () => {
    fixture.video = { canDecode: () => new Promise(() => {}), computeDuration: async () => 1 };
    const controller = new AbortController();
    const pending = probeSpeedSourceClocks(new Blob(), controller.signal);
    await Promise.resolve();
    controller.abort();
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    expect(fixture.disposed).toHaveBeenCalledOnce();
  });
});
