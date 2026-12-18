import { describe, expect, it } from 'vitest';
import { constantRateSampleMapper } from './retime-dsp.js';
import {
  assertSingleRetimeStage,
  produceRetimedPcmForEncoder,
  type RetimeEncoderAdapterKind,
} from './retime-pcm-pipeline.js';

describe('single-pass retimed PCM pipeline for encoders (4C.3-10)', () => {
  const sampleRate = 48_000;
  const sourceLen = sampleRate; // 1s
  const sine = new Float32Array(sourceLen);
  for (let i = 0; i < sourceLen; i++) {
    sine[i] = Math.sin((2 * Math.PI * 440 * i) / sampleRate);
  }

  it.each(['browser', 'desktop', 'cli'] as const satisfies readonly RetimeEncoderAdapterKind[])(
    'produces alreadyRetimed PCM once on %s adapter with matching duration/span/samples and zero double-retime',
    (adapter) => {
      const outputFrames = sampleRate / 2; // 0.5s at 2x
      const payload = produceRetimedPcmForEncoder({
        adapter,
        sourceChannels: [sine, sine],
        sourceSampleRate: sampleRate,
        outputSampleRate: sampleRate,
        outputFrames,
        outputDurationUs: 500_000,
        sourceSpanUs: 1_000_000,
        mode: 'preserve-pitch',
        sampleAtOutputFrame: constantRateSampleMapper({
          rate: 2,
          sourceStartSample: 0,
          sourceSampleRate: sampleRate,
          outputSampleRate: sampleRate,
        }),
      });

      expect(payload.alreadyRetimed).toBe(true);
      expect(payload.encoderMustNotRetime).toBe(true);
      expect(payload.decoderRestartCount).toBe(1);
      expect(payload.contract).toEqual({
        adapter,
        pitchMode: 'preserve-pitch',
        outputSampleRate: sampleRate,
        sourceSampleRate: sampleRate,
        outputDurationUs: 500_000,
        sourceSpanUs: 1_000_000,
        sampleCount: outputFrames,
        channelCount: 2,
      });
      expect(payload.channels[0]!.length).toBe(outputFrames);

      // Neutral pass-through encoder stage is accepted.
      expect(() =>
        assertSingleRetimeStage(payload, { adapter, playbackRate: 1, applyPitchShift: false }),
      ).not.toThrow();

      // Any second playback-rate, pitch-shift, or tempo transform is hard-refused!
      expect(() => assertSingleRetimeStage(payload, { adapter, playbackRate: 2 })).toThrow(
        /second playback-rate transform/i,
      );
      expect(() => assertSingleRetimeStage(payload, { adapter, applyPitchShift: true })).toThrow(
        /second pitch\/tempo transform/i,
      );
      expect(() => assertSingleRetimeStage(payload, { adapter, applyTempoFilter: true })).toThrow(
        /second pitch\/tempo transform/i,
      );
    },
  );

  it('keeps decoderRestartCount at 1 across dense multi-knot speed curves', () => {
    const outputFrames = 24_000;
    // Simulate 120 dense knots modulating rate smoothly between 0.5x and 2.0x.
    const mapper = (frame: number) => {
      const t = frame / outputFrames;
      const rate = 1.25 + 0.75 * Math.sin(2 * Math.PI * 10 * t);
      return {
        sourceSample: Math.min(sourceLen - 2, frame * 1.25),
        localRate: rate,
        direction: 1 as const,
      };
    };
    const payload = produceRetimedPcmForEncoder({
      adapter: 'desktop',
      sourceChannels: [sine],
      sourceSampleRate: sampleRate,
      outputSampleRate: sampleRate,
      outputFrames,
      outputDurationUs: 500_000,
      sourceSpanUs: 625_000,
      mode: 'follow-rate',
      sampleAtOutputFrame: mapper,
    });
    expect(payload.decoderRestartCount).toBe(1);
    expect(payload.channels[0]!.length).toBe(outputFrames);
  });
});
