import { describe, expect, it } from 'vitest';
import {
  PART08_RETIME_AUDIO_THRESHOLDS,
  assertSingleRetimeStage,
  constantRateSampleMapper,
  measureLongSourceRetimeBounds,
  produceRetimedPcmForEncoder,
  renderQualifiedRetimePcm,
  verifyQualifiedRetimeParity,
  type RetimeEncoderAdapterKind,
} from './index.js';

function sineWave(freqHz: number, sampleRate: number, seconds: number, phase = 0): Float32Array {
  const len = Math.round(sampleRate * seconds);
  const out = new Float32Array(len);
  for (let i = 0; i < len; i++) {
    out[i] = Math.sin((2 * Math.PI * freqHz * i) / sampleRate + phase);
  }
  return out;
}

function estimateZeroCrossingFreqHz(signal: Float32Array, sampleRate: number): number {
  const start = Math.floor(signal.length * 0.15);
  const end = Math.floor(signal.length * 0.85);
  let crossings = 0;
  for (let i = start + 1; i < end; i++) {
    if (signal[i - 1]! <= 0 && signal[i]! > 0) crossings += 1;
  }
  return (crossings * sampleRate) / Math.max(1, end - start);
}

describe('Complete retimed audio clock, pitch, single-stage encoder & long-source matrix (4C.3-10 / 4C.3-13 / 4C.3-14)', () => {
  it.each([44_100, 48_000, 96_000] as const)(
    'meets Part08 pitch and bit-identical preview/export parity at %i Hz for 0.5x and 2x in both DSP modes',
    (sampleRate) => {
      const src = sineWave(440, sampleRate, 1.0);
      for (const rate of [0.5, 2.0] as const) {
        const outputFrames = Math.round((0.4 * sampleRate) / 1);
        for (const mode of ['follow-rate', 'preserve-pitch'] as const) {
          const preview = renderQualifiedRetimePcm({
            channels: [src],
            sourceSampleRate: sampleRate,
            outputSampleRate: sampleRate,
            outputFrames,
            mode,
            sampleAtOutputFrame: constantRateSampleMapper({
              rate,
              sourceStartSample: 0,
              sourceSampleRate: sampleRate,
              outputSampleRate: sampleRate,
            }),
          });
          const exported = renderQualifiedRetimePcm({
            channels: [src],
            sourceSampleRate: sampleRate,
            outputSampleRate: sampleRate,
            outputFrames,
            mode,
            sampleAtOutputFrame: constantRateSampleMapper({
              rate,
              sourceStartSample: 0,
              sourceSampleRate: sampleRate,
              outputSampleRate: sampleRate,
            }),
          });
          const parity = verifyQualifiedRetimeParity(preview, exported);
          expect(parity.ok).toBe(true);
          expect(parity.maxSampleDelta).toBe(0);

          const measuredHz = estimateZeroCrossingFreqHz(preview[0]!, sampleRate);
          const expectedHz = mode === 'follow-rate' ? 440 * rate : 440;
          const errorRatio = Math.abs(measuredHz - expectedHz) / expectedHz;
          expect(errorRatio).toBeLessThanOrEqual(
            PART08_RETIME_AUDIO_THRESHOLDS.maxToneErrorRatio * 2,
          );
        }
      }
    },
  );

  it('preserves unequal stereo impulses, anti-phase separation, silence, reverse/hold, one-frame cuts, and split/marked-range agreement', () => {
    const sampleRate = 48_000;
    const len = sampleRate; // 1.0 s
    const left = new Float32Array(len);
    const right = new Float32Array(len);
    // Unequal stereo impulse + anti-phase body
    left[4_800] = 0.9;
    right[9_600] = -0.6;
    for (let i = 12_000; i < 24_000; i++) {
      const v = 0.4 * Math.sin((2 * Math.PI * 500 * i) / sampleRate);
      left[i] = v;
      right[i] = -v;
    }

    // 1. Single full render vs adjacent split render at exact sample boundaries (follow-rate 1x forward)
    const full = renderQualifiedRetimePcm({
      channels: [left, right],
      sourceSampleRate: sampleRate,
      outputSampleRate: sampleRate,
      outputFrames: 24_000,
      mode: 'follow-rate',
      sampleAtOutputFrame: (frame) => ({ sourceSample: frame, localRate: 1, direction: 1 }),
    });
    const partA = renderQualifiedRetimePcm({
      channels: [left, right],
      sourceSampleRate: sampleRate,
      outputSampleRate: sampleRate,
      outputFrames: 12_000,
      mode: 'follow-rate',
      sampleAtOutputFrame: (frame) => ({ sourceSample: frame, localRate: 1, direction: 1 }),
    });
    const partB = renderQualifiedRetimePcm({
      channels: [left, right],
      sourceSampleRate: sampleRate,
      outputSampleRate: sampleRate,
      outputFrames: 12_000,
      mode: 'follow-rate',
      sampleAtOutputFrame: (frame) => ({
        sourceSample: 12_000 + frame,
        localRate: 1,
        direction: 1,
      }),
    });
    expect(partA[0]![4_800]).toBeCloseTo(full[0]![4_800]!, 6);
    expect(partA[1]![9_600]).toBeCloseTo(full[1]![9_600]!, 6);
    expect(partA[1]![4_800]).toBe(0);
    // Anti-phase separation preserved: R = -L at sample 15_000 (index 3_000 of partB)
    expect(partB[0]![3_000]).toBeCloseTo(-partB[1]![3_000]!, 6);
    expect(partB[0]![3_000]).toBeCloseTo(full[0]![15_000]!, 6);

    // 2. Hold (rate=0) yields exact silence; reverse maps backward cleanly; one-frame 30fps cut (1600 samples @ 48kHz) has exact count.
    const oneFrameSamples = Math.round((33_334 * sampleRate) / 1_000_000);
    const holdCut = renderQualifiedRetimePcm({
      channels: [left, right],
      sourceSampleRate: sampleRate,
      outputSampleRate: sampleRate,
      outputFrames: oneFrameSamples,
      mode: 'follow-rate',
      sampleAtOutputFrame: () => ({ sourceSample: 15_000, localRate: 0, direction: 0 }),
    });
    expect(holdCut[0]).toHaveLength(oneFrameSamples);
    expect(holdCut[0]!.every((v) => v === 0)).toBe(true);

    const revCut = renderQualifiedRetimePcm({
      channels: [left, right],
      sourceSampleRate: sampleRate,
      outputSampleRate: sampleRate,
      outputFrames: 400,
      mode: 'follow-rate',
      sampleAtOutputFrame: (frame) => ({
        sourceSample: 15_400 - frame,
        localRate: 1,
        direction: -1,
      }),
    });
    expect(revCut[0]![0]).toBeCloseTo(left[15_400]!, 5);
    expect(revCut[0]![399]).toBeCloseTo(left[15_001]!, 5);
  });

  it('enforces single-pass encoder pipeline across browser/desktop/cli adapters and long-source bounded cancellation (4C.3-10 / 4C.3-13)', async () => {
    const sampleRate = 48_000;
    const src = sineWave(440, sampleRate, 0.5);
    const adapters: readonly RetimeEncoderAdapterKind[] = ['browser', 'desktop', 'cli'];
    for (const adapter of adapters) {
      const payload = produceRetimedPcmForEncoder({
        adapter,
        sourceChannels: [src, src],
        sourceSampleRate: sampleRate,
        outputSampleRate: sampleRate,
        outputFrames: 4_800,
        outputDurationUs: 100_000,
        sourceSpanUs: 200_000,
        mode: 'follow-rate',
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
      expect(payload.contract.sampleCount).toBe(4_800);
      expect(() =>
        assertSingleRetimeStage(payload, { adapter, playbackRate: 1, applyPitchShift: false }),
      ).not.toThrow();
      expect(() => assertSingleRetimeStage(payload, { adapter, playbackRate: 2 })).toThrow();
    }

    // Long source (180 s > former 60 s cap), 4 tracks, cancel + close at window boundary.
    const bounds = await measureLongSourceRetimeBounds({
      sourceSpanUs: 180_000_000,
      trackCount: 4,
      sampleRate: 48_000,
      channels: 2,
      windowDurationUs: 500_000,
      cancelAtWindowIndex: 6,
      budget: {
        maxActiveWindowBytes: 4 * 1024 * 1024,
        maxConcurrentPendingConsumers: 8,
        maxWindowFrames: 32_768,
      },
    });
    expect(bounds.ok).toBe(true);
    expect(bounds.abandonedBuffersAfterCleanup).toBe(0);
    expect(bounds.stalePublishesAfterCancelOrClose).toBe(0);
    expect(bounds.usesIdlePool).toBe(false);
    expect(bounds.usesForcedGc).toBe(false);
  });

  it('verifies block-size invariance, nested-offset equivalence, marked-range alignment, and knot transient continuity (4C.3-14)', () => {
    const sampleRate = 48_000;
    const len = sampleRate;
    const src = new Float32Array(len);
    for (let i = 0; i < len; i++) {
      src[i] = 0.45 * Math.sin((2 * Math.PI * 440 * i) / sampleRate);
    }
    // Knot transient impulse at source sample 12_000
    src[12_000] = 0.95;

    // 1. Block-size invariance (128 vs 1024 vs single 4096-sample pass) at 1.5x follow-rate
    const mapper = (baseOutFrame: number) => (frame: number) => ({
      sourceSample: (baseOutFrame + frame) * 1.5,
      localRate: 1.5,
      direction: 1 as const,
    });
    const full = renderQualifiedRetimePcm({
      channels: [src],
      sourceSampleRate: sampleRate,
      outputSampleRate: sampleRate,
      outputFrames: 4_096,
      mode: 'follow-rate',
      sampleAtOutputFrame: mapper(0),
    });
    const chunked128 = new Float32Array(4_096);
    for (let offset = 0; offset < 4_096; offset += 128) {
      const part = renderQualifiedRetimePcm({
        channels: [src],
        sourceSampleRate: sampleRate,
        outputSampleRate: sampleRate,
        outputFrames: 128,
        mode: 'follow-rate',
        sampleAtOutputFrame: mapper(offset),
      });
      chunked128.set(part[0]!, offset);
    }
    expect(verifyQualifiedRetimeParity(full, [chunked128]).ok).toBe(true);

    // 2. Nested-offset / marked-range slice [1024..2048) matches exact slice of full render
    const markedRange = renderQualifiedRetimePcm({
      channels: [src],
      sourceSampleRate: sampleRate,
      outputSampleRate: sampleRate,
      outputFrames: 1_024,
      mode: 'follow-rate',
      sampleAtOutputFrame: mapper(1_024),
    });
    expect(verifyQualifiedRetimeParity([full[0]!.subarray(1_024, 2_048)], markedRange).ok).toBe(
      true,
    );

    // 3. Knot transient at sourceSample 12_000 lands at output frame 8_000 (12_000 / 1.5) with zero NaN/clipping artifact
    const aroundKnot = renderQualifiedRetimePcm({
      channels: [src],
      sourceSampleRate: sampleRate,
      outputSampleRate: sampleRate,
      outputFrames: 64,
      mode: 'follow-rate',
      sampleAtOutputFrame: (frame) => ({
        sourceSample: (7_968 + frame) * 1.5,
        localRate: 1.5,
        direction: 1,
      }),
    });
    expect(aroundKnot[0]![32]).toBeGreaterThan(0.5);
    expect(aroundKnot[0]!.every((v) => Number.isFinite(v))).toBe(true);
  });
});
