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
    ]).toEqual([1, 2, 3, 3]);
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
    ]).toEqual([4, 3, 2, 2]);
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

  it('uses rounded microseconds before interpolating source PCM', () => {
    const fractional: VideoClip = {
      ...clip,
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
    ]).toEqual([...Float32Array.from([0, 0.333333, 0.666667])]);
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
  expect(window).toEqual({ startSample: 1, endSample: 5 });
  const channels = [Float32Array.from([1, 2, 3, 4]), Float32Array.from([10, 20, 30, 40])];
  const result = await audio.renderRemappedAudio(
    channels,
    4,
    4,
    fractional,
    window.startSample,
    new AbortController().signal,
  );
  expect([...result[0]!]).toEqual([3.5, 2.5, 1.5, 1.5]);
  expect([...result[1]!]).toEqual([35, 25, 15, 15]);
  await expect(
    audio.renderRemappedAudio(
      channels.map((c) => c.subarray(0, 3)),
      4,
      4,
      fractional,
      1,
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
