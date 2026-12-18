import { describe, expect, it } from 'vitest';
import type { VideoClip } from '@joy-media/project-schema';
import * as audio from './export-audio.js';

const clip: VideoClip = {
  id: 'synthetic',
  kind: 'video',
  assetId: 'source',
  startUs: 100_000,
  durationUs: 1_000_000,
  sourceInUs: 0,
  timeRemap: {
    version: 2,
    direction: 'forward',
    keyframes: [
      { timeUs: 0, sourceTimeUs: 250_000, interpolation: 'linear' },
      { timeUs: 500_000, sourceTimeUs: 750_000, interpolation: 'hold' },
      { timeUs: 750_000, sourceTimeUs: 1_000_000, interpolation: 'linear' },
    ],
  },
};

describe('synthetic remapped PCM', () => {
  it('samples linear and hold segments at the evaluator boundary', () => {
    const render = Reflect.get(audio, 'renderSyntheticRemappedAudio');
    expect(typeof render).toBe('function');
    expect([
      ...render(
        [Float32Array.from([0, 1, 2, 3, 4, 5])],
        4,
        4,
        clip,
        0,
        new AbortController().signal,
      )[0]!,
    ]).toEqual([...Float32Array.from([1.6, 2.6, 3, 4])]);
  });

  it('reads reverse samples from a window and respects the inclusive hold boundary', () => {
    const reverse: VideoClip = {
      ...clip,
      timeRemap: {
        version: 2,
        direction: 'reverse',
        keyframes: [
          { timeUs: 0, sourceTimeUs: 1_000_000, interpolation: 'linear' },
          { timeUs: 500_000, sourceTimeUs: 500_000, interpolation: 'hold' },
          { timeUs: 750_000, sourceTimeUs: 250_000, interpolation: 'linear' },
        ],
      },
    };
    const render = Reflect.get(audio, 'renderSyntheticRemappedAudio');
    expect([
      ...render(
        [Float32Array.from([1, 2, 3, 4, 5])],
        4,
        4,
        reverse,
        1,
        new AbortController().signal,
      )[0]!,
    ]).toEqual([...Float32Array.from([3.4, 2.4, 2, 1])]);
  });

  it('rejects cancellation and insufficient source windows', () => {
    const render = Reflect.get(audio, 'renderSyntheticRemappedAudio');
    const controller = new AbortController();
    controller.abort();
    expect(() => render([new Float32Array(6)], 4, 4, clip, 0, controller.signal)).toThrow();
    expect(() =>
      render([new Float32Array(1)], 4, 4, clip, 0, new AbortController().signal),
    ).toThrow(/window/i);
  });

  it('preserves fractional microseconds when interpolating source PCM', () => {
    const fractional: VideoClip = {
      ...clip,
      startUs: 0,
      durationUs: 3_000_000,
      timeRemap: {
        version: 2,
        direction: 'forward',
        keyframes: [
          { timeUs: 0, sourceTimeUs: 0, interpolation: 'linear' },
          { timeUs: 3_000_000, sourceTimeUs: 1_000_000, interpolation: 'linear' },
        ],
      },
    };
    const render = Reflect.get(audio, 'renderSyntheticRemappedAudio');
    expect([
      ...render(
        [Float32Array.from([0, 1, 2])],
        1,
        1,
        fractional,
        0,
        new AbortController().signal,
      )[0]!,
    ]).toEqual([...Float32Array.from([0, 1 / 3, 2 / 3])]);
  });

  it('rejects output beyond its fixed allocation bound', () => {
    const render = Reflect.get(audio, 'renderSyntheticRemappedAudio');
    expect(() =>
      render([new Float32Array(2)], 1, 1_000_001, clip, 0, new AbortController().signal),
    ).toThrow(/too long/i);
  });
});

it('derives the exact sampled window including interpolation and rejects an incomplete stereo window', async () => {
  const fractional: VideoClip = {
    ...clip,
    durationUs: 1_000_000,
    timeRemap: {
      version: 2,
      direction: 'reverse',
      keyframes: [
        { timeUs: 0, sourceTimeUs: 875_000, interpolation: 'linear' },
        { timeUs: 500_000, sourceTimeUs: 375_000, interpolation: 'hold' },
        { timeUs: 750_000, sourceTimeUs: 125_000, interpolation: 'linear' },
      ],
    },
  };
  const window = audio.remappedAudioSourceWindow(fractional, 4, 4);
  expect(window).toEqual({ startSample: 0, endSample: 4 });
  const channels = [Float32Array.from([0, 1, 2, 3]), Float32Array.from([0, 10, 20, 30])];
  const result = await audio.renderRemappedAudio(
    channels,
    4,
    4,
    fractional,
    window.startSample,
    new AbortController().signal,
  );
  expect([...result[0]!]).toEqual([...Float32Array.from([2.9, 1.9, 1.5, 0.5])]);
  expect([...result[1]!]).toEqual([29, 19, 15, 5]);
  await expect(
    audio.renderRemappedAudio(
      channels.map((c) => c.subarray(0, 3)),
      4,
      4,
      fractional,
      0,
      new AbortController().signal,
    ),
  ).rejects.toThrow(/window/i);
});

it('yields to the event loop and cancels during a bounded render', async () => {
  const long: VideoClip = {
    ...clip,
    durationUs: 200_000_000,
    timeRemap: {
      version: 2,
      direction: 'forward',
      keyframes: [{ timeUs: 0, sourceTimeUs: 0, interpolation: 'hold' }],
    },
  };
  const controller = new AbortController();
  const rendering = audio.renderRemappedAudio(
    [new Float32Array([1])],
    1,
    1000,
    long,
    0,
    controller.signal,
  );
  setTimeout(() => controller.abort(), 0);
  await expect(rendering).rejects.toMatchObject({ name: 'AbortError' });
});

it('rejects windows beyond the bounded source allocation', () => {
  const wide: VideoClip = {
    ...clip,
    timeRemap: {
      version: 2,
      direction: 'forward',
      keyframes: [
        { timeUs: 0, sourceTimeUs: 0, interpolation: 'linear' },
        { timeUs: 750_000, sourceTimeUs: 2_000_000_000, interpolation: 'linear' },
      ],
    },
  };
  expect(() => audio.remappedAudioSourceWindow(wide, 1000, 4)).toThrow(/window.*(long|bound)/i);
});

it('uses sampled extrema, including a held endpoint without a spare neighbour', async () => {
  const held: VideoClip = {
    ...clip,
    startUs: 0,
    timeRemap: {
      version: 2,
      direction: 'forward',
      keyframes: [
        { timeUs: 0, sourceTimeUs: 500_000, interpolation: 'hold' },
        { timeUs: 750_000, sourceTimeUs: 1_000_000, interpolation: 'linear' },
      ],
    },
  };
  const window = audio.remappedAudioSourceWindow(held, 4, 4);
  expect(window).toEqual({ startSample: 2, endSample: 3 });
  expect([
    ...(
      await audio.renderRemappedAudio(
        [new Float32Array([7])],
        4,
        4,
        held,
        2,
        new AbortController().signal,
      )
    )[0]!,
  ]).toEqual([7, 7, 7, 7]);
});

it('uses different source and output sample rates without rounding away a neighbour', async () => {
  const held: VideoClip = {
    ...clip,
    durationUs: 1000,
    timeRemap: {
      version: 2,
      direction: 'forward',
      keyframes: [{ timeUs: 0, sourceTimeUs: 10, interpolation: 'hold' }],
    },
  };
  expect(audio.remappedAudioSourceWindow(held, 44_100, 48_000)).toEqual({
    startSample: 0,
    endSample: 2,
  });
  const result = await audio.renderRemappedAudio(
    [new Float32Array([0, 1])],
    44_100,
    48_000,
    held,
    0,
    new AbortController().signal,
  );
  expect(result[0]).toHaveLength(48);
  expect(result[0]![47]).toBeCloseTo(0.441);
});

it.each([44_100, 48_000, 96_000])(
  'retains exactly the same fractional samples across a large root translation at %d Hz',
  (rate) => {
    const short: VideoClip = {
      ...clip,
      startUs: 3,
      durationUs: 1000,
      timeRemap: {
        version: 2,
        direction: 'forward',
        keyframes: [
          { timeUs: 0, sourceTimeUs: 0, interpolation: 'linear' },
          { timeUs: 1000, sourceTimeUs: 2000, interpolation: 'linear' },
        ],
      },
    };
    const translated = { ...short, startUs: 8_000_000_000_000_003 };
    const source = [Float32Array.from({ length: 256 }, (_, sample) => sample)];
    const signal = new AbortController().signal;
    expect(audio.remappedAudioSourceWindow(translated, rate, rate)).toEqual(
      audio.remappedAudioSourceWindow(short, rate, rate),
    );
    expect(audio.renderSyntheticRemappedAudio(source, rate, rate, translated, 0, signal)).toEqual(
      audio.renderSyntheticRemappedAudio(source, rate, rate, short, 0, signal),
    );
  },
);

it('retains the right knot of a hold and jumps only once the exact knot has passed', async () => {
  const held: VideoClip = {
    ...clip,
    startUs: 0,
    durationUs: 1000,
    timeRemap: {
      version: 2,
      direction: 'forward',
      keyframes: [
        { timeUs: 0, sourceTimeUs: 0, interpolation: 'hold' },
        { timeUs: 501, sourceTimeUs: 1000, interpolation: 'hold' },
      ],
    },
  };
  expect(
    await audio.renderRemappedAudio(
      [Float32Array.of(7, 11)],
      1000,
      2_000_000,
      held,
      0,
      new AbortController().signal,
      { frames: { firstFrame: 1001, endFrame: 1005 } },
    ),
  ).toEqual([Float32Array.of(7, 7, 11, 11)]);
});

it('permits a positive occurrence with no output samples or decoded source window', () => {
  const empty: VideoClip = {
    ...clip,
    startUs: 1,
    durationUs: 1,
    timeRemap: {
      version: 2,
      direction: 'forward',
      keyframes: [{ timeUs: 0, sourceTimeUs: 0, interpolation: 'hold' }],
    },
  };
  expect(audio.remappedAudioOutputFrames(empty, 48_000)).toEqual({ firstFrame: 1, endFrame: 1 });
  expect(audio.remappedAudioSourceWindow(empty, 48_000, 48_000)).toEqual({
    startSample: 0,
    endSample: 0,
  });
  expect(
    audio.renderSyntheticRemappedAudio(
      [new Float32Array()],
      48_000,
      48_000,
      empty,
      0,
      new AbortController().signal,
    ),
  ).toEqual([new Float32Array()]);
});

it('projects a clipped nested occurrence from its original map and shares its exact decode window', () => {
  const rate = 48_000;
  const occurrence = { rootStartUs: 421_003, clipOffsetUs: 137_003, durationUs: 2000 };
  const rootRange = {
    startUs: clip.startUs + occurrence.clipOffsetUs,
    endUs: clip.startUs + occurrence.clipOffsetUs + occurrence.durationUs,
  };
  const source = [Float32Array.from({ length: 48_000 }, (_, i) => i)];
  const signal = new AbortController().signal;
  const expected = audio.renderSyntheticRemappedAudio(source, rate, rate, clip, 0, signal, {
    rootRange,
  });
  const { startSample, endSample } = audio.remappedAudioSourceWindow(clip, rate, rate, {
    occurrence,
  });
  expect({ startSample, endSample }).toEqual(
    audio.remappedAudioSourceWindow(clip, rate, rate, { rootRange }),
  );
  expect(
    audio.renderSyntheticRemappedAudio(
      source.map((channel) => channel.subarray(startSample, endSample)),
      rate,
      rate,
      clip,
      startSample,
      signal,
      { occurrence },
    ),
  ).toEqual(expected);
  expect(expected[0]).toHaveLength(96);
});

it('renders qualified follow-rate (880Hz) and preserve-pitch (440Hz) DSP over the shared TimeRemapV2 clock', () => {
  const sampleRate = 48_000;
  const sourceFrames = sampleRate * 2;
  const tone = Float32Array.from(
    { length: sourceFrames },
    (_, i) => Math.sin((2 * Math.PI * 440 * i) / sampleRate) * 0.7,
  );
  const twoXClip: VideoClip = {
    id: 'dsp-2x',
    kind: 'video',
    assetId: 'tone',
    startUs: 0,
    durationUs: 1_000_000,
    sourceInUs: 0,
    timeRemap: {
      version: 2,
      direction: 'forward',
      keyframes: [
        { timeUs: 0, sourceTimeUs: 0, interpolation: 'linear' },
        { timeUs: 1_000_000, sourceTimeUs: 2_000_000, interpolation: 'linear' },
      ],
    },
  };
  const freq = (buf: Float32Array) => {
    const start = Math.floor(buf.length * 0.2);
    const end = Math.floor(buf.length * 0.8);
    const xs: number[] = [];
    for (let i = start + 1; i < end; i++) {
      if (buf[i - 1]! <= 0 && buf[i]! > 0) xs.push(i - 1 + -buf[i - 1]! / (buf[i]! - buf[i - 1]!));
    }
    return ((xs.length - 1) * sampleRate) / (xs.at(-1)! - xs[0]!);
  };
  const signal = new AbortController().signal;
  const follow = audio.renderQualifiedRetimedAudio(
    [tone, tone],
    sampleRate,
    sampleRate,
    twoXClip,
    0,
    signal,
    { mode: 'follow-rate' },
  );
  const preserve = audio.renderQualifiedRetimedAudio(
    [tone, tone],
    sampleRate,
    sampleRate,
    twoXClip,
    0,
    signal,
    { mode: 'preserve-pitch' },
  );
  expect(follow[0]).toHaveLength(sampleRate);
  expect(preserve[0]).toHaveLength(sampleRate);
  expect(Math.abs(freq(follow[0]!) - 880) / 880).toBeLessThan(0.01);
  expect(Math.abs(freq(preserve[0]!) - 440) / 440).toBeLessThan(0.01);

  // Encoder single-pass contract (4C.3-10): declares alreadyRetimed=true & single decoder pass.
  const encoded = audio.renderRetimedAudioForEncoder(
    [tone, tone],
    sampleRate,
    sampleRate,
    twoXClip,
    0,
    signal,
    { adapter: 'desktop', mode: 'preserve-pitch' },
  );
  expect(encoded.alreadyRetimed).toBe(true);
  expect(encoded.encoderMustNotRetime).toBe(true);
  expect(encoded.decoderRestartCount).toBe(1);
  expect(encoded.contract.sampleCount).toBe(sampleRate);
  expect(encoded.contract.outputDurationUs).toBe(1_000_000);
});
