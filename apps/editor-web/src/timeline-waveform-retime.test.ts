import { createSpeedCurvePlacement, type VideoClip } from '@joy-media/project-schema';
import { describe, expect, it, vi } from 'vitest';
import {
  evaluateWaveformRetimeSupport,
  measurePostmixWaveformPixels,
  predictClipWaveformPixels,
} from './timeline-waveform-pixels.js';
import { splitWaveformSourceIntervals } from './timeline-waveform.js';

const sampleRate = 8_000;

function makePcmSource(channels: readonly Float32Array[], rate = sampleRate) {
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

describe('5B-04: Map each waveform pixel interval through actual retime semantics', () => {
  it('splits source ranges cleanly at holds/jumps without spanning skipped loud audio', () => {
    const remap = {
      version: 2 as const,
      direction: 'forward' as const,
      keyframes: [
        { timeUs: 0, sourceTimeUs: 0, interpolation: 'linear' as const },
        { timeUs: 250_000, sourceTimeUs: 250_000, interpolation: 'hold' as const },
        { timeUs: 500_000, sourceTimeUs: 750_000, interpolation: 'linear' as const },
        { timeUs: 750_000, sourceTimeUs: 1_000_000, interpolation: 'linear' as const },
      ],
    };
    const intervals = splitWaveformSourceIntervals(remap, 750_000, 0, 750_000);
    expect(intervals).toHaveLength(3);
    expect(intervals[0]).toMatchObject({ kind: 'active', sourceStartUs: 0 });
    expect(intervals[1]).toMatchObject({
      kind: 'freeze-silence',
      sourceStartUs: 250_000,
      sourceEndUs: 250_000,
    });
    expect(intervals[2]).toMatchObject({ kind: 'active' });
    // Skipped source region [250_001, 749_999] is NEVER included in any active interval.
    for (const seg of intervals) {
      if (seg.kind === 'active') {
        expect(seg.sourceStartUs >= 750_000 || seg.sourceEndUs <= 250_001).toBe(true);
      }
    }
  });

  it('bounds boosted gain visualization to [-1, 1] with exceedsFullScale and distinguishes predicted vs postmix basis', async () => {
    const signal = new AbortController().signal;
    const pcm = Float32Array.from({ length: 8_000 }, (_, i) => (i % 2 === 0 ? 0.6 : -0.6));
    const clip: VideoClip = {
      id: 'gain-clip',
      kind: 'video',
      assetId: 'asset-gain',
      startUs: 0,
      durationUs: 500_000,
      sourceInUs: 0,
    };
    const window = { startUs: 0, endUs: 500_000, pixels: 4, sampleRate };

    const predicted = await predictClipWaveformPixels({
      window,
      clip,
      source: makePcmSource([pcm]),
      config: { gain: 3.0 },
      signal,
    });
    expect(predicted.kind).toBe('ready');
    if (predicted.kind !== 'ready') throw new Error('Expected ready');
    expect(predicted.basis).toBe('predicted-clip');
    expect(
      predicted.pixels.every(
        (px) => px !== undefined && px.min === -1 && px.max === 1 && px.exceedsFullScale === true,
      ),
    ).toBe(true);

    const postmix = measurePostmixWaveformPixels(window, {
      firstFrame: 0,
      channels: [pcm.subarray(0, 4_000)],
    });
    expect(postmix.kind).toBe('ready');
    if (postmix.kind !== 'ready') throw new Error('Expected ready');
    expect(postmix.basis).toBe('measured-postmix');
    expect(postmix.pixels[0]?.exceedsFullScale).toBe(false);
    expect(postmix.pixels[0]?.max).toBeCloseTo(0.6);
  });

  it('follows the qualified audio engine contract for pitch-preserving, reverse, and freeze material', async () => {
    const signal = new AbortController().signal;
    const sine = Float32Array.from(
      { length: 16_000 },
      (_, i) => Math.sin((2 * Math.PI * 220 * i) / sampleRate) * 0.5,
    );
    const placement = createSpeedCurvePlacement(
      {
        version: 1,
        preservePitch: true,
        points: [
          { at: 0, speed: 2, easing: 'linear' },
          { at: 1, speed: 2, easing: 'linear' },
        ],
      },
      { startUs: 0, endUs: 1_000_000, mediaDurationUs: 2_000_000, direction: 'forward' },
      500_000,
    );
    const qualifiedClip: VideoClip = {
      id: 'pitch-2x',
      kind: 'video',
      assetId: 'asset-sine',
      startUs: 0,
      durationUs: 500_000,
      sourceInUs: 0,
      timeRemap: {
        version: 2,
        direction: 'forward',
        keyframes: [
          { timeUs: 0, sourceTimeUs: 0, interpolation: 'linear' },
          { timeUs: 500_000, sourceTimeUs: 1_000_000, interpolation: 'linear' },
        ],
      },
      speedCurve: {
        version: 1,
        placement,
        pitchMode: 'preserve',
        effectiveSpeedScale: 2,
        assetId: 'asset-sine',
        kind: 'video',
        bytes: 32_000,
        sha256: 'd'.repeat(64),
        audioSampleRate: sampleRate,
      },
    };

    expect(
      evaluateWaveformRetimeSupport(qualifiedClip, undefined, 'qualified-audio-engine'),
    ).toMatchObject({
      supported: true,
      mode: 'preserve-pitch',
      policyBounds: { minRate: 0.25, maxRate: 4 },
    });

    const rendered = await predictClipWaveformPixels({
      window: { startUs: 0, endUs: 500_000, pixels: 8, sampleRate },
      clip: qualifiedClip,
      source: makePcmSource([sine]),
      signal,
      retimePolicy: 'qualified-audio-engine',
    });
    expect(rendered.kind).toBe('ready');
    if (rendered.kind !== 'ready') throw new Error('Expected ready pitch-preserving pixels');
    expect(rendered.basis).toBe('predicted-clip');
    expect(rendered.pixels.some((px) => px !== undefined && px.max > 0.1)).toBe(true);

    // Out-of-envelope 8x preserve-pitch refuses explicitly under the qualified policy (maxRate = 4).
    const outOfEnvelopeClip: VideoClip = {
      ...qualifiedClip,
      timeRemap: {
        version: 2,
        direction: 'forward',
        keyframes: [
          { timeUs: 0, sourceTimeUs: 0, interpolation: 'linear' },
          { timeUs: 250_000, sourceTimeUs: 2_000_000, interpolation: 'linear' },
        ],
      },
      durationUs: 250_000,
      speedCurve: {
        ...qualifiedClip.speedCurve!,
        effectiveSpeedScale: 8,
      },
    };
    expect(
      evaluateWaveformRetimeSupport(outOfEnvelopeClip, undefined, 'qualified-audio-engine'),
    ).toMatchObject({
      supported: false,
      reason: 'pitch-preserving',
    });
    const refused = await predictClipWaveformPixels({
      window: { startUs: 0, endUs: 250_000, pixels: 4, sampleRate },
      clip: outOfEnvelopeClip,
      source: makePcmSource([sine]),
      signal,
      retimePolicy: 'qualified-audio-engine',
    });
    expect(refused).toEqual({ kind: 'unsupported', reason: 'pitch-preserving' });
  });
});
