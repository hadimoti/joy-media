import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  decodeExportAudioWindow,
  decodeStrictExportAudioWindow,
  openStrictExportAudioWindowSession,
} from './export-audio-window.js';

interface CopyOptions {
  readonly planeIndex: number;
  readonly frameOffset?: number;
  readonly frameCount?: number;
}

/** A fake source of 60 s at 1 kHz, read in 100-frame samples like a real decoder would. */
const fake = vi.hoisted(() => {
  const state = {
    rate: 1_000,
    totalFrames: 60_000,
    framesPerSample: 100,
    track: undefined as { sampleRate: number; numberOfChannels: number } | null | undefined,
    requested: [] as Array<readonly [number, number]>,
    yielded: 0,
    closed: 0,
    disposed: 0,
    opened: 0,
    durationReads: 0,
    sinks: 0,
    onYield: undefined as ((count: number) => void) | undefined,
    skipStarts: [] as number[],
    silent: false,
    sampleRateOverride: undefined as number | undefined,
    async *samples(startSec: number, endSec: number) {
      const startFrame = startSec * state.rate;
      const endFrame = Math.min(endSec * state.rate, state.totalFrames);
      for (
        let start = Math.floor(startFrame / state.framesPerSample) * state.framesPerSample;
        start < endFrame;
        start += state.framesPerSample
      ) {
        // Like a real sink, a sample that only starts before the request is still returned.
        if (start + state.framesPerSample <= startFrame) continue;
        if (state.skipStarts.includes(start)) continue;
        state.yielded += 1;
        state.onYield?.(state.yielded);
        yield {
          timestamp: start / state.rate,
          sampleRate: state.sampleRateOverride ?? state.rate,
          numberOfFrames: state.framesPerSample,
          numberOfChannels: state.track?.numberOfChannels ?? 2,
          copyTo(destination: Float32Array, options: CopyOptions) {
            const from = options.frameOffset ?? 0;
            const count = options.frameCount ?? state.framesPerSample;
            for (let index = 0; index < count; index++) {
              const frame = start + from + index;
              destination[index] = state.silent ? 0 : options.planeIndex === 0 ? frame : -frame;
            }
          },
          close() {
            state.closed += 1;
          },
        };
      }
    },
  };
  return state;
});

vi.mock('mediabunny', () => ({
  ALL_FORMATS: [],
  BlobSource: class {},
  Input: class {
    constructor() {
      fake.opened++;
    }
    async getPrimaryAudioTrack() {
      return fake.track === null
        ? null
        : {
            ...fake.track,
            computeDuration: async () => {
              fake.durationReads++;
              return fake.totalFrames / fake.rate;
            },
          };
    }
    dispose() {
      fake.disposed += 1;
    }
  },
  AudioSampleSink: class {
    constructor() {
      fake.sinks++;
    }
    samples(startSec: number, endSec: number) {
      fake.requested.push([startSec, endSec]);
      return fake.samples(startSec, endSec);
    }
  },
}));

type Clip = { sourceInUs: number; durationUs: number; playbackRate?: number; reversed?: boolean };

function decode(clip: Clip, signal: AbortSignal = new AbortController().signal) {
  return decodeExportAudioWindow({
    blob: new Blob([]),
    clip,
    outputSampleRate: fake.rate,
    label: 'Narration.wav',
    signal,
  });
}

beforeEach(() => {
  fake.track = { sampleRate: fake.rate, numberOfChannels: 2 };
  fake.requested = [];
  fake.yielded = 0;
  fake.closed = 0;
  fake.disposed = 0;
  fake.opened = 0;
  fake.durationReads = 0;
  fake.sinks = 0;
  fake.onYield = undefined;
  fake.skipStarts = [];
  fake.silent = false;
  fake.sampleRateOverride = undefined;
  fake.totalFrames = 60_000;
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('decodeExportAudioWindow', () => {
  it('refuses oversized source PCM before opening a sink and disposes the input', async () => {
    await expect(
      decodeExportAudioWindow({
        blob: new Blob([]),
        clip: { sourceInUs: 0, durationUs: 1_000_000, playbackRate: 4 },
        outputSampleRate: fake.rate,
        maxSourceBytes: 16_000,
        label: 'Fast.wav',
        signal: new AbortController().signal,
      }),
    ).rejects.toThrow(/offline PCM budget/);
    expect(fake.sinks).toBe(0);
    expect(fake.disposed).toBe(1);
  });

  it('resolves undefined, without reading samples, when the source has no audio track', async () => {
    fake.track = null;
    expect(await decode({ sourceInUs: 0, durationUs: 1_000_000 })).toBeUndefined();
    expect(fake.requested).toEqual([]);
    expect(fake.disposed).toBe(1);
  });

  it('refuses a source with more than two channels, with the message the export has always used', async () => {
    fake.track = { sampleRate: fake.rate, numberOfChannels: 3 };
    await expect(decode({ sourceInUs: 0, durationUs: 1_000_000 })).rejects.toThrow(
      'Export currently supports mono or stereo source audio',
    );
    expect(fake.requested).toEqual([]);
    expect(fake.disposed).toBe(1);
  });

  it('decodes only the window the clip plays, with each sample at its own source position', async () => {
    const result = await decode({ sourceInUs: 10_000_000, durationUs: 5_000_000 });
    // The clip reads source samples 10_000 to 15_000; the window adds two on each side.
    expect(result?.firstSample).toBe(9_998);
    expect(result?.sampleRate).toBe(fake.rate);
    expect(fake.requested).toHaveLength(1);
    expect(fake.requested[0]![0]).toBeCloseTo(9.998, 9);
    expect(fake.requested[0]![1]).toBeCloseTo(15.002, 9);
    const [left, right] = result!.channels;
    expect(left!.length).toBe(5_004);
    expect(right!.length).toBe(5_004);
    left!.forEach((value, index) => expect(value).toBe(9_998 + index));
    right!.forEach((value, index) => expect(value).toBe(-(9_998 + index)));
    expect(fake.closed).toBe(fake.yielded);
    expect(fake.disposed).toBe(1);
  });

  it('sizes its arrays to the window, not to the source', async () => {
    const result = await decode({ sourceInUs: 0, durationUs: 1_000_000 });
    expect(result!.channels[0]!.length).toBe(1_002);
    expect(result!.channels[0]!.length).toBeLessThan(fake.totalFrames);
    expect(fake.closed).toBe(fake.yielded);
  });

  it('refuses decoded audio with a different sample rate and closes resources', async () => {
    fake.onYield = (count) => {
      if (count === 2) fake.sampleRateOverride = 2_000;
    };
    await expect(decode({ sourceInUs: 0, durationUs: 1_000_000 })).rejects.toThrow(
      'Export audio changed its sample rate part way through the file',
    );
    expect(fake.yielded).toBe(2);
    expect(fake.closed).toBe(2);
    expect(fake.disposed).toBe(1);
  });

  it('stops between samples when the export is cancelled, and still closes the input', async () => {
    const controller = new AbortController();
    fake.onYield = (count) => {
      if (count === 2) controller.abort();
    };
    const error = await decode(
      { sourceInUs: 10_000_000, durationUs: 5_000_000 },
      controller.signal,
    ).then(
      () => undefined,
      (caught: unknown) => caught,
    );
    expect(error).toBeInstanceOf(DOMException);
    expect((error as DOMException).name).toBe('AbortError');
    expect(fake.yielded).toBe(2);
    expect(fake.disposed).toBe(1);
  });

  it('refuses a window longer than one hour, names the source, and reads nothing', async () => {
    await expect(decode({ sourceInUs: 0, durationUs: 3_600_500_000 })).rejects.toThrow(
      'Export audio window too long: 3601 s for Narration.wav',
    );
    expect(fake.requested).toEqual([]);
    expect(fake.disposed).toBe(1);
  });
});

describe('strict decoded audio coverage', () => {
  const strict = (startSample: number, endSample: number, signal = new AbortController().signal) =>
    decodeStrictExportAudioWindow({
      blob: new Blob([]),
      sourceWindow: () => ({ startSample, endSample }),
      label: 'fixture',
      signal,
    });

  it('counts silent decoded samples as covered at exact packet boundaries', async () => {
    fake.silent = true;
    const result = await strict(99, 201);
    expect(result.status).toBe('complete');
    if (result.status !== 'complete') throw new Error('expected complete');
    expect(result.firstSample).toBe(99);
    expect(result.channels[0]).toEqual(new Float32Array(102));
    expect(fake.requested).toEqual([[0.099, 0.201]]);
    expect(fake.closed).toBe(fake.yielded);
  });

  it('reports an internal gap and the demuxed EOF separately', async () => {
    fake.totalFrames = 300;
    fake.skipStarts = [100];
    const result = await strict(50, 350);
    expect(result.status).toBe('incomplete');
    if (result.status !== 'incomplete') throw new Error('expected incomplete');
    expect(result.missing).toEqual([
      { startSample: 100, endSample: 200, reason: 'gap' },
      { startSample: 300, endSample: 350, reason: 'eof' },
    ]);
    expect(result.channels[0]![49]).toBe(99);
    expect(result.channels[0]![50]).toBe(0);
    expect(result.channels[0]![150]).toBe(200);
  });

  it('distinguishes missing audio tracks and wholly incomplete windows', async () => {
    fake.track = null;
    expect(await strict(0, 100)).toEqual({ status: 'no-audio' });
    fake.track = { sampleRate: fake.rate, numberOfChannels: 2 };
    fake.totalFrames = 100;
    expect(await strict(100, 101)).toMatchObject({
      status: 'incomplete',
      missing: [{ startSample: 100, endSample: 101, reason: 'eof' }],
    });
  });

  it('rejects invalid ranges and cancellation, closing decoded samples and input', async () => {
    await expect(strict(3, 3)).rejects.toThrow('Invalid strict export audio window');
    const controller = new AbortController();
    fake.onYield = () => controller.abort();
    await expect(strict(0, 300, controller.signal)).rejects.toMatchObject({ name: 'AbortError' });
    expect(fake.closed).toBe(fake.yielded);
    expect(fake.disposed).toBe(2);
  });
});

describe('reusable strict window decoder', () => {
  it('uses one input, one sink and one duration probe while rejecting overlap and oversized reads', async () => {
    const session = await openStrictExportAudioWindowSession({
      blob: new Blob([]),
      label: 'fixture.wav',
      signal: new AbortController().signal,
    });
    if (session.status !== 'ready') throw new Error('expected a decoder');
    expect(session.sampleRate).toBe(fake.rate);
    await expect(session.read({ startSample: 0, endSample: 1_000_001 })).rejects.toThrow(
      'Export audio window exceeds 1000000 frames for fixture.wav',
    );
    expect(fake.durationReads).toBe(0);
    expect(fake.requested).toEqual([]);
    const late = session.read({ startSample: 700, endSample: 801 });
    await expect(session.read({ startSample: 99, endSample: 105 })).rejects.toThrow(/sequential/);
    await expect(late).resolves.toMatchObject({ status: 'complete', firstSample: 700 });
    expect(await session.read({ startSample: 99, endSample: 105 })).toMatchObject({
      status: 'complete',
      firstSample: 99,
    });
    expect(fake.requested).toEqual([
      [0.7, 0.801],
      [0.099, 0.105],
    ]);
    expect(fake.opened).toBe(1);
    expect(fake.sinks).toBe(1);
    expect(fake.durationReads).toBe(1);
    expect(fake.closed).toBe(fake.yielded);
    expect(fake.disposed).toBe(0);
    session.dispose();
    session.dispose();
    expect(fake.disposed).toBe(1);
  });

  it('disposes immediately on abort during sample yield and still closes that sample', async () => {
    const controller = new AbortController();
    const session = await openStrictExportAudioWindowSession({
      blob: new Blob([]),
      label: 'fixture',
      signal: controller.signal,
    });
    if (session.status !== 'ready') throw new Error('expected a decoder');
    fake.onYield = () => {
      controller.abort();
      expect(fake.disposed).toBe(1);
    };
    await expect(session.read({ startSample: 0, endSample: 200 })).rejects.toMatchObject({
      name: 'AbortError',
    });
    expect(fake.closed).toBe(1);
    expect(fake.yielded).toBe(1);
    session.dispose();
    expect(fake.disposed).toBe(1);
  });
});
