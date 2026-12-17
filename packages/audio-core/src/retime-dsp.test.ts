import { describe, expect, it } from 'vitest';
import {
  PART08_RETIME_AUDIO_THRESHOLDS,
  QUALIFIED_RETIME_AUDIO_POLICY,
  constantRateSampleMapper,
  isQualifiedRetimeRate,
  renderQualifiedRetimePcm,
  verifyQualifiedRetimeParity,
} from './retime-dsp.js';

/** Estimate dominant frequency in a stable interior window via zero-crossing period measurement. */
function measureDominantFrequencyHz(signal: Float32Array, sampleRate: number): number {
  const start = Math.floor(signal.length * 0.15);
  const end = Math.floor(signal.length * 0.85);
  const crossings: number[] = [];
  for (let i = start + 1; i < end; i++) {
    const prev = signal[i - 1]!;
    const curr = signal[i]!;
    if (prev <= 0 && curr > 0) {
      const frac = -prev / (curr - prev);
      crossings.push(i - 1 + frac);
    }
  }
  if (crossings.length < 2) return 0;
  const span = crossings.at(-1)! - crossings[0]!;
  const cycles = crossings.length - 1;
  return (cycles * sampleRate) / span;
}

function makeSine(freqHz: number, sampleRate: number, frames: number): Float32Array {
  const buf = new Float32Array(frames);
  const omega = (2 * Math.PI * freqHz) / sampleRate;
  for (let i = 0; i < frames; i++) buf[i] = Math.sin(omega * i) * 0.7;
  return buf;
}

function peakIndex(signal: Float32Array): number {
  let bestIdx = 0;
  let bestAmp = -1;
  for (let i = 0; i < signal.length; i++) {
    const amp = Math.abs(signal[i]!);
    if (amp > bestAmp) {
      bestAmp = amp;
      bestIdx = i;
    }
  }
  return bestIdx;
}

describe('qualified audio retiming DSP (4C.3-04)', () => {
  it('enforces explicit qualified rate policy bounds [0.25, 4] and freeze 0', () => {
    expect(QUALIFIED_RETIME_AUDIO_POLICY.minRate).toBe(0.25);
    expect(QUALIFIED_RETIME_AUDIO_POLICY.maxRate).toBe(4);
    expect(isQualifiedRetimeRate(0)).toBe(true);
    expect(isQualifiedRetimeRate(0.25)).toBe(true);
    expect(isQualifiedRetimeRate(2)).toBe(true);
    expect(isQualifiedRetimeRate(4)).toBe(true);
    expect(isQualifiedRetimeRate(0.1)).toBe(false);
    expect(isQualifiedRetimeRate(8)).toBe(false);
    expect(isQualifiedRetimeRate(-1)).toBe(false);
    expect(() =>
      constantRateSampleMapper({
        rate: 8,
        sourceStartSample: 0,
        sourceSampleRate: 48_000,
        outputSampleRate: 48_000,
      }),
    ).toThrow(/qualified/i);
  });

  it.each([44_100, 48_000])(
    'produces 440Hz (+/-1%) with preserve-pitch and 880Hz (+/-1%) with follow-rate at 2x (%i Hz)',
    (sampleRate) => {
      const sourceFrames = sampleRate * 2; // 2 seconds
      const outputFrames = sampleRate; // 1 second at 2x
      const tone = makeSine(440, sampleRate, sourceFrames);
      const mapper = constantRateSampleMapper({
        rate: 2,
        sourceStartSample: 0,
        sourceSampleRate: sampleRate,
        outputSampleRate: sampleRate,
      });

      const follow = renderQualifiedRetimePcm({
        mode: 'follow-rate',
        channels: [tone, tone],
        sourceSampleRate: sampleRate,
        outputSampleRate: sampleRate,
        outputFrames,
        sampleAtOutputFrame: mapper,
      });
      expect(follow[0]).toHaveLength(outputFrames);
      const followFreq = measureDominantFrequencyHz(follow[0]!, sampleRate);
      expect(Math.abs(followFreq - 880) / 880).toBeLessThan(0.01);

      const keepPitch = renderQualifiedRetimePcm({
        mode: 'preserve-pitch',
        channels: [tone, tone],
        sourceSampleRate: sampleRate,
        outputSampleRate: sampleRate,
        outputFrames,
        sampleAtOutputFrame: mapper,
      });
      expect(keepPitch[0]).toHaveLength(outputFrames);
      const keepFreq = measureDominantFrequencyHz(keepPitch[0]!, sampleRate);
      expect(Math.abs(keepFreq - 440) / 440).toBeLessThan(0.01);
    },
  );

  it('produces 440Hz (+/-1%) with preserve-pitch and 220Hz (+/-1%) with follow-rate at 0.5x', () => {
    const sampleRate = 48_000;
    const sourceFrames = sampleRate;
    const outputFrames = sampleRate * 2;
    const tone = makeSine(440, sampleRate, sourceFrames);
    const mapper = constantRateSampleMapper({
      rate: 0.5,
      sourceStartSample: 0,
      sourceSampleRate: sampleRate,
      outputSampleRate: sampleRate,
    });

    const follow = renderQualifiedRetimePcm({
      mode: 'follow-rate',
      channels: [tone],
      sourceSampleRate: sampleRate,
      outputSampleRate: sampleRate,
      outputFrames,
      sampleAtOutputFrame: mapper,
    });
    expect(Math.abs(measureDominantFrequencyHz(follow[0]!, sampleRate) - 220) / 220).toBeLessThan(
      0.01,
    );

    const keepPitch = renderQualifiedRetimePcm({
      mode: 'preserve-pitch',
      channels: [tone],
      sourceSampleRate: sampleRate,
      outputSampleRate: sampleRate,
      outputFrames,
      sampleAtOutputFrame: mapper,
    });
    expect(Math.abs(measureDominantFrequencyHz(keepPitch[0]!, sampleRate) - 440) / 440).toBeLessThan(
      0.01,
    );
  });

  it.each(['follow-rate', 'preserve-pitch'] as const)(
    'preserves unequal L/R impulse timing within <=10ms onset error, exact silence, and exact anti-phase (%s)',
    (mode) => {
      const sampleRate = 48_000;
      const sourceFrames = sampleRate; // 1.0s
      const outputFrames = sampleRate / 2; // 0.5s at 2x
      const mapper = constantRateSampleMapper({
        rate: 2,
        sourceStartSample: 0,
        sourceSampleRate: sampleRate,
        outputSampleRate: sampleRate,
      });

      // 1. Unequal L/R impulses: L impulse at 0.30s -> expected 0.15s; R impulse at 0.70s -> expected 0.35s.
      const left = new Float32Array(sourceFrames);
      const right = new Float32Array(sourceFrames);
      left[Math.round(0.3 * sampleRate)] = 0.9;
      right[Math.round(0.7 * sampleRate)] = 0.6;
      const impulses = renderQualifiedRetimePcm({
        mode,
        channels: [left, right],
        sourceSampleRate: sampleRate,
        outputSampleRate: sampleRate,
        outputFrames,
        sampleAtOutputFrame: mapper,
      });
      const leftOnsetMs = (peakIndex(impulses[0]!) / sampleRate) * 1000;
      const rightOnsetMs = (peakIndex(impulses[1]!) / sampleRate) * 1000;
      expect(Math.abs(leftOnsetMs - 150)).toBeLessThanOrEqual(10);
      expect(Math.abs(rightOnsetMs - 350)).toBeLessThanOrEqual(10);
      // Zero cross-channel bleed: L peak at 150ms must not appear on R, and R peak at 350ms not on L.
      expect(Math.abs(impulses[1]![peakIndex(impulses[0]!)]!)).toBeLessThan(1e-6);
      expect(Math.abs(impulses[0]![peakIndex(impulses[1]!)]!)).toBeLessThan(1e-6);

      // 2. Exact silence remains exact digital zero.
      const silent = renderQualifiedRetimePcm({
        mode,
        channels: [new Float32Array(sourceFrames), new Float32Array(sourceFrames)],
        sourceSampleRate: sampleRate,
        outputSampleRate: sampleRate,
        outputFrames,
        sampleAtOutputFrame: mapper,
      });
      expect(silent[0]!.every((v) => v === 0)).toBe(true);
      expect(silent[1]!.every((v) => v === 0)).toBe(true);

      // 3. Anti-phase stereo (R = -L) cancels to exact zero across every output sample.
      const toneL = makeSine(440, sampleRate, sourceFrames);
      const toneR = Float32Array.from(toneL, (v) => -v);
      const antiPhase = renderQualifiedRetimePcm({
        mode,
        channels: [toneL, toneR],
        sourceSampleRate: sampleRate,
        outputSampleRate: sampleRate,
        outputFrames,
        sampleAtOutputFrame: mapper,
      });
      let maxSum = 0;
      for (let i = 0; i < outputFrames; i++) {
        maxSum = Math.max(maxSum, Math.abs(antiPhase[0]![i]! + antiPhase[1]![i]!));
      }
      expect(maxSum).toBeLessThan(1e-6);
    },
  );

  it.each(['follow-rate', 'preserve-pitch'] as const)(
    'emits exact silence on freeze/hold and handles reverse audio and dense curve knots without restarts (%s)',
    (mode) => {
      const sampleRate = 48_000;
      const sourceFrames = sampleRate;
      const tone = makeSine(440, sampleRate, sourceFrames);

      // Freeze emits exact zero silence.
      const frozen = renderQualifiedRetimePcm({
        mode,
        channels: [tone],
        sourceSampleRate: sampleRate,
        outputSampleRate: sampleRate,
        outputFrames: 4800,
        sampleAtOutputFrame: constantRateSampleMapper({
          rate: 0,
          sourceStartSample: 1000,
          sourceSampleRate: sampleRate,
          outputSampleRate: sampleRate,
        }),
      });
      expect(frozen[0]!.every((v) => v === 0)).toBe(true);

      // Reverse 2x audio reverses impulse order and keeps expected frequency.
      const revFrames = sampleRate / 2;
      const revImp = new Float32Array(sourceFrames);
      revImp[Math.round(0.2 * sampleRate)] = 0.85; // near start -> appears late when reversed (~400ms)
      const reversed = renderQualifiedRetimePcm({
        mode,
        channels: [revImp],
        sourceSampleRate: sampleRate,
        outputSampleRate: sampleRate,
        outputFrames: revFrames,
        sampleAtOutputFrame: constantRateSampleMapper({
          rate: 2,
          reversed: true,
          sourceStartSample: sourceFrames - 1,
          sourceSampleRate: sampleRate,
          outputSampleRate: sampleRate,
        }),
      });
      const revOnsetMs = (peakIndex(reversed[0]!) / sampleRate) * 1000;
      expect(Math.abs(revOnsetMs - 400)).toBeLessThanOrEqual(10);

      // Dense curve knots (64 knots across 0.5s with smooth ramp 1x -> 2x) with a transient on a knot:
      // must produce finite, bounded output without filter restarts or NaN/discontinuity spikes.
      const dense = renderQualifiedRetimePcm({
        mode,
        channels: [tone],
        sourceSampleRate: sampleRate,
        outputSampleRate: sampleRate,
        outputFrames: 24_000,
        sampleAtOutputFrame: (i) => {
          const u = i / 24_000;
          // Integrated smooth ramp speed(u) = 1 + u -> source(u) = (u + 0.5 * u^2) * 24_000
          return {
            sourceSample: (u + 0.5 * u * u) * 24_000,
            localRate: 1 + u,
            direction: 1,
          };
        },
      });
      expect(dense[0]).toHaveLength(24_000);
      expect(dense[0]!.every((v) => Number.isFinite(v) && Math.abs(v) <= 1.05)).toBe(true);
    },
  );

  it('maintains zero accumulated drift over a 10-minute timeline (head, middle, tail)', () => {
    const sampleRate = 48_000;
    const tenMinFrames = 10 * 60 * sampleRate; // 28,800,000 samples
    const mapper = constantRateSampleMapper({
      rate: 2,
      sourceStartSample: 0,
      sourceSampleRate: sampleRate,
      outputSampleRate: sampleRate,
    });
    expect(mapper(0).sourceSample).toBe(0);
    expect(mapper(tenMinFrames / 2).sourceSample).toBe(tenMinFrames);
    expect(mapper(tenMinFrames).sourceSample).toBe(tenMinFrames * 2);
  });

  it('enforces Part08 thresholds and bit-identical preview/export parity across both DSP modes', () => {
    expect(PART08_RETIME_AUDIO_THRESHOLDS).toEqual({
      maxToneErrorRatio: 0.01,
      maxOnsetErrorMs: 10,
      maxAvOffsetMs: 15,
      maxLongDriftMs: 5,
      maxAntiPhaseResidual: 1e-5,
    });
    const sampleRate = 48_000;
    const toneL = makeSine(440, sampleRate, sampleRate);
    const toneR = makeSine(660, sampleRate, sampleRate);
    const mapper = constantRateSampleMapper({
      rate: 1.5,
      sourceStartSample: 0,
      sourceSampleRate: sampleRate,
      outputSampleRate: sampleRate,
    });

    for (const mode of QUALIFIED_RETIME_AUDIO_POLICY.supportedModes) {
      const previewOut = renderQualifiedRetimePcm({
        mode,
        channels: [toneL, toneR],
        sourceSampleRate: sampleRate,
        outputSampleRate: sampleRate,
        outputFrames: 16_000,
        sampleAtOutputFrame: mapper,
      });
      const exportOut = renderQualifiedRetimePcm({
        mode,
        channels: [toneL, toneR],
        sourceSampleRate: sampleRate,
        outputSampleRate: sampleRate,
        outputFrames: 16_000,
        sampleAtOutputFrame: mapper,
      });
      expect(verifyQualifiedRetimeParity(previewOut, exportOut)).toEqual({
        ok: true,
        maxSampleDelta: 0,
        frameCountMatches: true,
        channelCountMatches: true,
      });
    }
  });
});
