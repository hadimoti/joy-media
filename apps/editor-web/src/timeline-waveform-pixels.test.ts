import { applyFade, applyGain, exportPcm16Wav } from '@joy-media/audio-core';
import { createSpeedCurvePlacement, type VideoClip } from '@joy-media/project-schema';
import { describe, expect, it, vi } from 'vitest';
import {
  prepareExportAudioChannels,
  remappedAudioOutputFrames,
  renderRemappedAudio,
} from './export-audio.js';
import { openStrictExportAudioWindowSession } from './export-audio-window.js';
import {
  MAX_WAVEFORM_PCM_FRAMES,
  measurePostmixWaveformPixels,
  predictClipWaveformPixels,
  type WaveformPixelWindow,
} from './timeline-waveform-pixels.js';

const sampleRate = 8_000;
const ordinary: VideoClip = {
  id: 'clip',
  assetId: 'original',
  kind: 'video',
  startUs: 137,
  durationUs: 1_000_000,
  sourceInUs: 0,
};
const held: VideoClip = {
  ...ordinary,
  startUs: 0,
  durationUs: 750_000,
  sourceInUs: 875_000,
  timeRemap: {
    version: 2,
    direction: 'reverse',
    keyframes: [
      { timeUs: 0, sourceTimeUs: 875_000, interpolation: 'hold' },
      { timeUs: 250_000, sourceTimeUs: 250_000, interpolation: 'linear' },
      { timeUs: 750_000, sourceTimeUs: 0, interpolation: 'linear' },
    ],
  },
};
const full = { startUs: 0, endUs: 750_000, sampleRate, pixels: 3 };
function prepareSource(channels: readonly Float32Array[], rate = sampleRate) {
  const read = vi.fn(
    async ({ startSample, endSample }: { startSample: number; endSample: number }) => ({
      status: 'complete' as const,
      sampleRate: rate,
      firstSample: startSample,
      channels: channels.map((c) => c.slice(startSample, endSample)),
    }),
  );
  return {
    status: 'ready' as const,
    sampleRate: rate,
    sampleCount: channels[0]!.length,
    read,
    dispose: vi.fn(),
  };
}

describe('output waveform pixels', () => {
  it('uses the real decoder and reverse/hold output PCM without reading the skipped source PCM', async () => {
    const signal = new AbortController().signal;
    const sourcePcm = Float32Array.from({ length: 8_000 }, (_, i) =>
      i === 7_000 ? 0.125 : i >= 2_001 ? 0.9375 : i >= 1_000 ? -0.5 : 0.25,
    );
    const wave = exportPcm16Wav(sourcePcm, sampleRate);
    const session = await openStrictExportAudioWindowSession({
      label: 'reverse jump WAV fixture',
      blob: new Blob([new Uint8Array(wave.bytes)], { type: 'audio/wav' }),
      signal,
    });
    if (session.status !== 'ready') throw new Error('Expected WAV audio');
    try {
      const original = await session.read({ startSample: 0, endSample: 8_000 });
      const read = vi.fn((range: Parameters<typeof session.read>[0]) => session.read(range));
      const actual = await predictClipWaveformPixels({
        clip: held,
        window: full,
        signal,
        source: { ...session, read, sampleCount: 8_000 },
      });
      expect(read.mock.calls.map(([range]) => range)).toEqual([
        { startSample: 7_000, endSample: 7_001 },
        { startSample: 0, endSample: 2_001 },
      ]);
      const pcm = await renderRemappedAudio(
        original.channels,
        sampleRate,
        sampleRate,
        held,
        0,
        signal,
      );
      const measured = measurePostmixWaveformPixels(full, { firstFrame: 0, channels: pcm });
      expect(actual).toEqual({ ...measured, basis: 'predicted-clip' });
      expect(actual).toMatchObject({
        kind: 'ready',
        pixels: [
          { min: 0.125, max: 0.125 },
          { min: -0.5, max: 0.125 },
          { min: -0.5, max: 0.25 },
        ],
      });
    } finally {
      session.dispose();
    }
  });

  it('uses the full clip fade endpoints at a fractional-root viewport cut, including overlapping fades', async () => {
    const signal = new AbortController().signal;
    const input = Float32Array.from({ length: 8_100 }, (_, i) => ((i % 43) - 21) / 32);
    const source = prepareSource([input]);
    const window: WaveformPixelWindow = {
      startUs: ordinary.startUs + 97_013,
      endUs: ordinary.startUs + 983_333,
      sampleRate,
      pixels: 17,
    };
    const config = { gain: 1.5, fadeInUs: 750_000, fadeOutUs: 750_000 };
    const occurrence = {
      rootStartUs: ordinary.startUs,
      clipOffsetUs: 0,
      durationUs: ordinary.durationUs,
    };
    const expectedPcm = prepareExportAudioChannels([input], sampleRate, sampleRate, ordinary, 0, {
      occurrence,
    })[0]!;
    const faded = applyGain(
      applyFade(expectedPcm, config.fadeInUs, config.fadeOutUs, sampleRate),
      config.gain,
    );
    const expected = measurePostmixWaveformPixels(window, {
      firstFrame: remappedAudioOutputFrames(ordinary, sampleRate).firstFrame,
      channels: [faded],
    });
    const output = await predictClipWaveformPixels({
      window,
      clip: ordinary,
      source,
      config,
      signal,
    });
    if (output.kind !== 'ready' || expected.kind !== 'ready')
      throw new Error('Expected covered PCM');
    expect(output.basis).toBe('predicted-clip');
    expect(output.pixels).toHaveLength(17);
    for (const [i, pixel] of output.pixels.entries()) {
      expect(pixel?.min).toBeCloseTo(expected.pixels[i]!.min, 7);
      expect(pixel?.max).toBeCloseTo(expected.pixels[i]!.max, 7);
    }
    expect(source.dispose).not.toHaveBeenCalled();
  });

  it('owns frames on rational pixel edges and reports measured stereo extrema independently of predictions', async () => {
    const window = { startUs: 1, endUs: 4, pixels: 4, sampleRate: 1_000_000 };
    const input = [new Float32Array([0.75, 0, 0.75]), new Float32Array([-0.75, 0, -0.75])];
    expect(measurePostmixWaveformPixels(window, { firstFrame: 1, channels: input })).toEqual({
      kind: 'ready',
      basis: 'measured-postmix',
      pixels: [
        { min: -0.75, max: 0.75, exceedsFullScale: false },
        { min: 0, max: 0, exceedsFullScale: false },
        { min: -0.75, max: 0.75, exceedsFullScale: false },
        undefined,
      ],
    });
    const predicted = await predictClipWaveformPixels({
      window,
      clip: { ...ordinary, startUs: 1, durationUs: 3 },
      source: prepareSource(input, window.sampleRate),
      signal: new AbortController().signal,
      config: { gain: 2 },
    });
    expect(predicted).toMatchObject({
      kind: 'ready',
      basis: 'predicted-clip',
      pixels: [
        { min: -1, max: 1, exceedsFullScale: true },
        { min: 0, max: 0, exceedsFullScale: false },
        { min: -1, max: 1, exceedsFullScale: true },
        undefined,
      ],
    });
  });

  it('preserves ordinary reverse speed and uses a verified tail to bound interpolation reads', async () => {
    const source = prepareSource([new Float32Array([0.75, -0.5, 0.125])]);
    const window = { startUs: 0, endUs: 250, sampleRate, pixels: 2 };
    const clip = {
      ...ordinary,
      startUs: 0,
      durationUs: 250,
      sourceInUs: 250,
      playbackRate: 2,
      reversed: true,
    };
    expect(
      await predictClipWaveformPixels({
        window,
        clip,
        source,
        signal: new AbortController().signal,
      }),
    ).toEqual({
      kind: 'ready',
      basis: 'predicted-clip',
      pixels: [
        { min: 0.125, max: 0.125, exceedsFullScale: false },
        { min: 0.75, max: 0.75, exceedsFullScale: false },
      ],
    });
    expect(source.read).toHaveBeenCalledExactlyOnceWith({ startSample: 0, endSample: 3 });
  });

  it('leaves time outside the clip empty and represents rate-zero freeze as silence', async () => {
    const source = prepareSource([new Float32Array(20).fill(1)]);
    const signal = new AbortController().signal;
    const window = { sampleRate, startUs: 0, endUs: 3_000, pixels: 3 };
    const clip = { ...ordinary, startUs: 1_000, durationUs: 1_000, playbackRate: 0 };
    expect(await predictClipWaveformPixels({ window, clip, source, signal })).toEqual({
      kind: 'ready',
      basis: 'predicted-clip',
      pixels: [undefined, { min: 0, max: 0, exceedsFullScale: false }, undefined],
    });
    expect(source.read).not.toHaveBeenCalled();
    expect(
      measurePostmixWaveformPixels(window, { firstFrame: 1, channels: [new Float32Array(24)] }),
    ).toEqual({ kind: 'unavailable', reason: 'coverage' });
  });

  it('refuses unsupported pitch preservation, replacement audio, and unproven source coverage', async () => {
    const signal = new AbortController().signal;
    const source = prepareSource([new Float32Array(1_000).fill(0.25)]);
    const placement = createSpeedCurvePlacement(
      {
        version: 1,
        preservePitch: true,
        points: [
          { at: 0, speed: 1, easing: 'hold' },
          { at: 1, speed: 1, easing: 'hold' },
        ],
      },
      { startUs: 0, endUs: 750_000, mediaDurationUs: 1_000_000, direction: 'forward' },
      750_000,
    );
    const preserve: VideoClip = {
      ...held,
      speedCurve: {
        version: 1,
        placement,
        pitchMode: 'preserve',
        effectiveSpeedScale: 1,
        assetId: 'original',
        kind: 'video',
        bytes: 42,
        sha256: 'a'.repeat(64),
        audioSampleRate: sampleRate,
      },
    };
    expect(
      await predictClipWaveformPixels({ window: full, clip: preserve, source, signal }),
    ).toEqual({ kind: 'unsupported', reason: 'pitch-preserving' });
    expect(
      await predictClipWaveformPixels({
        window: full,
        clip: held,
        source,
        signal,
        config: { sourceAssetId: 'other' },
      }),
    ).toEqual({ kind: 'unsupported', reason: 'replacement-audio' });
    expect(await predictClipWaveformPixels({ window: full, clip: held, source, signal })).toEqual({
      kind: 'unavailable',
      reason: 'coverage',
    });
    expect(source.read).not.toHaveBeenCalled();
  });

  it('preflights viewport and hold-fragmentation budgets and discards a late decode on abort', async () => {
    const controller = new AbortController();
    const signal = controller.signal;
    const source = prepareSource([new Float32Array(16_000)]);
    const beyondBudget = { ...full, endUs: (MAX_WAVEFORM_PCM_FRAMES + 1) * 125 };
    expect(
      await predictClipWaveformPixels({ window: beyondBudget, clip: ordinary, source, signal }),
    ).toEqual({ kind: 'unsupported', reason: 'budget' });
    const fragmented: VideoClip = {
      ...held,
      timeRemap: {
        version: 2,
        direction: 'forward',
        keyframes: Array.from({ length: 101 }, (_, i) => ({
          timeUs: i * 1_000,
          sourceTimeUs: i * 2_000,
          interpolation: 'hold',
        })),
      },
    };
    expect(
      await predictClipWaveformPixels({ window: full, clip: fragmented, source, signal }),
    ).toEqual({ kind: 'unsupported', reason: 'budget' });
    expect(source.read).not.toHaveBeenCalled();

    const delayedRead = vi.fn(async (range: { startSample: number; endSample: number }) => {
      controller.abort();
      return source.read(range);
    });
    await expect(
      predictClipWaveformPixels({
        window: full,
        clip: held,
        source: { ...source, read: delayedRead },
        signal,
      }),
    ).rejects.toMatchObject({ name: 'AbortError' });
    expect(delayedRead).toHaveBeenCalledOnce();
  });
});

it('pixel slices preserve the original rational grid across non-divisible boundaries', async () => {
  const channels = [
    Float32Array.from({ length: 8_100 }, (_, i) => ((i % 41) - 20) / 32),
    Float32Array.from({ length: 8_100 }, (_, i) => -((i % 41) - 20) / 32),
  ];
  const signal = new AbortController().signal;
  const window = {
    startUs: ordinary.startUs + 97,
    endUs: ordinary.startUs + 987_654,
    sampleRate,
    pixels: 17,
  };
  const full = await predictClipWaveformPixels({
    clip: ordinary,
    source: prepareSource(channels),
    signal,
    window,
  });
  const slices = await Promise.all(
    [
      [0, 5],
      [5, 11],
      [11, 17],
    ].map(([first, end]) =>
      predictClipWaveformPixels({
        clip: ordinary,
        source: prepareSource(channels),
        signal,
        window,
        pixelSlice: { first: first!, end: end! },
      }),
    ),
  );
  expect(full.kind).toBe('ready');
  expect(slices.every((part) => part.kind === 'ready')).toBe(true);
  if (full.kind !== 'ready' || slices.some((part) => part.kind !== 'ready'))
    throw Error('missing PCM');
  expect(slices.flatMap((part) => (part.kind === 'ready' ? part.pixels : []))).toEqual(full.pixels);
});
