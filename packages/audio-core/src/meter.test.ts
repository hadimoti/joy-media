import { describe, expect, it } from 'vitest';
import {
  AudioPathStereoMeter,
  NEAR_FULL_SCALE_DB,
  NEAR_FULL_SCALE_LINEAR,
  STEREO_METER_PEAK_HOLD_MS,
  StereoMeterAccumulator,
  computeMeter,
  createStereoMeterBallisticsState,
  formatSamplePeakReadout,
  measureStereoBlock,
  resetStereoMeterBallisticsLatch,
  stepStereoMeterBallisticsInPlace,
} from './meter.js';

describe('audio meter', () => {
  it('computes peak and RMS for simple signal', () => {
    const samples = new Float32Array([0.5, -0.5, 0.3, -0.3]);
    const meter = computeMeter(samples);

    expect(meter.peak).toBe(0.5);
    expect(meter.peakDb).toBeCloseTo(20 * Math.log10(0.5), 2);
    expect(meter.clipping).toBe(false);

    const expectedRms = Math.sqrt((0.5 * 0.5 + 0.5 * 0.5 + 0.3 * 0.3 + 0.3 * 0.3) / 4);
    expect(meter.rms).toBeCloseTo(expectedRms, 5);
  });

  it('detects clipping', () => {
    const samples = new Float32Array([0.5, 1.0, -1.5]);
    const meter = computeMeter(samples);

    expect(meter.peak).toBe(1.5);
    expect(meter.clipping).toBe(true);
  });

  it('handles silence', () => {
    const samples = new Float32Array([0, 0, 0]);
    const meter = computeMeter(samples);

    expect(meter.peak).toBe(0);
    expect(meter.rms).toBe(0);
    expect(meter.clipping).toBe(false);
  });

  it('handles full-scale signal', () => {
    const samples = new Float32Array([1.0, -1.0, 1.0, -1.0]);
    const meter = computeMeter(samples);

    expect(meter.peak).toBe(1.0);
    expect(meter.rms).toBe(1.0);
    expect(meter.clipping).toBe(true);
  });

  it('computes correct RMS for constant signal', () => {
    const samples = new Float32Array([0.5, 0.5, 0.5, 0.5]);
    const meter = computeMeter(samples);

    expect(meter.rms).toBeCloseTo(0.5, 5);
  });

  it('distinguishes unavailable, silent (-Infinity), mono, and independent L/R stereo including opposite polarity', () => {
    expect(measureStereoBlock(undefined, undefined)).toMatchObject({
      status: 'unavailable',
      isAudible: false,
    });
    expect(measureStereoBlock(new Float32Array(16), new Float32Array(16))).toMatchObject({
      status: 'silent',
      isAudible: false,
      left: { peak: 0, peakDb: -Infinity, rmsDb: -Infinity, overload: false },
      right: { peak: 0, peakDb: -Infinity, rmsDb: -Infinity, overload: false },
    });
    expect(
      measureStereoBlock(Float32Array.from([0.5, -0.5]), undefined, { channelCount: 1 }),
    ).toMatchObject({
      status: 'mono',
      isAudible: true,
      left: { peak: 0.5 },
      right: { peak: 0.5 },
    });

    // Left-only signal must not leak to right; right-only must not leak to left.
    const leftOnly = measureStereoBlock(Float32Array.from([0.75, 0]), new Float32Array(2));
    expect(leftOnly.status).toBe('stereo');
    expect(leftOnly.left.peak).toBe(0.75);
    expect(leftOnly.right.peak).toBe(0);
    expect(leftOnly.right.peakDb).toBe(-Infinity);

    // Opposite polarity (R = -L) must measure full amplitude on both channels instead of cancelling.
    const antiPhase = measureStereoBlock(
      Float32Array.from([0.8, -0.8]),
      Float32Array.from([-0.8, 0.8]),
    );
    expect(antiPhase.status).toBe('stereo');
    expect(antiPhase.left.peak).toBeCloseTo(0.8, 5);
    expect(antiPhase.right.peak).toBeCloseTo(0.8, 5);
  });

  it('captures single-sample overloads between paints and latches independently per channel', () => {
    const acc = new StereoMeterAccumulator();
    const spikeL = new Float32Array(128);
    spikeL[42] = 1.0; // single-sample 0 dBFS impulse on L
    acc.pushBlock(spikeL, new Float32Array(128));
    // Subsequent silent block before UI paint must NOT erase the earlier block's impulse!
    acc.pushBlock(new Float32Array(128), new Float32Array(128));

    const firstPaint = acc.readAndFlushWindow();
    expect(firstPaint.left.peak).toBe(1.0);
    expect(firstPaint.left.overload).toBe(true);
    expect(firstPaint.left.overloadCount).toBe(1);
    expect(firstPaint.right.overload).toBe(false);
    expect(firstPaint.latchedOverloadLeft).toBe(true);
    expect(firstPaint.latchedOverloadRight).toBe(false);

    // After flush, silent blocks keep latchedOverloadLeft until explicitly reset.
    acc.pushBlock(new Float32Array(128), new Float32Array(128));
    const afterSilent = acc.readAndFlushWindow();
    expect(afterSilent.status).toBe('silent');
    expect(afterSilent.latchedOverloadLeft).toBe(true);
    acc.resetOverload();
    acc.pushBlock(new Float32Array(128), new Float32Array(128));
    expect(acc.readAndFlushWindow().latchedOverloadLeft).toBe(false);
  });

  it('retains inter-paint impulses with reusable scratch buffers and enforces sample-peak & lifecycle rules (5D-02)', () => {
    const meter = new AudioPathStereoMeter(128);
    // Scratch buffers reuse the exact same backing ArrayBuffer across calls (zero per-quantum allocation).
    const firstScratch = meter.getScratchBuffers(64);
    const secondScratch = meter.getScratchBuffers(64);
    expect(firstScratch.left.buffer).toBe(secondScratch.left.buffer);
    expect(firstScratch.right.buffer).toBe(secondScratch.right.buffer);

    // Block 1: one-sample impulse on right only (>= 1.0 -> overload); left is near-full-scale (-0.5 dBFS).
    const leftBlock = new Float32Array(128);
    const rightBlock = new Float32Array(128);
    leftBlock[17] = NEAR_FULL_SCALE_LINEAR + 0.02;
    rightBlock[99] = -1.05;
    meter.ingestBlock(leftBlock, rightBlock, { limiterBypassed: true });
    // Block 2: completely silent before UI paint — impulse from Block 1 MUST survive!
    meter.ingestBlock(new Float32Array(128), new Float32Array(128), { limiterBypassed: true });

    const snap = meter.drainWindow();
    expect(snap.measurementMethod).toBe('sample-peak');
    expect(snap.claimsLufs).toBe(false);
    expect(snap.claimsTruePeak).toBe(false);
    expect(snap.limiterBypassed).toBe(true);
    expect(snap.accumulatedBlocks).toBe(2);
    expect(snap.accumulatedFrames).toBe(256);
    expect(snap.left.nearFullScale).toBe(true);
    expect(snap.left.overload).toBe(false);
    expect(snap.latchedOverloadLeft).toBe(false);
    expect(snap.right.peak).toBeCloseTo(1.05, 5);
    expect(snap.right.overload).toBe(true);
    expect(snap.latchedOverloadRight).toBe(true);

    // Suspended window preserves latched overload while reporting silent transient readout.
    meter.onSuspendedWindow();
    meter.ingestBlock(new Float32Array(128), new Float32Array(128));
    const suspendedSnap = meter.drainWindow();
    expect(suspendedSnap.suspended).toBe(true);
    expect(suspendedSnap.status).toBe('silent');
    expect(suspendedSnap.left.peakDb).toBe(-Infinity);
    expect(suspendedSnap.latchedOverloadRight).toBe(true);

    // Resume + limiter bypass change preserves real latched overload.
    meter.onResumedWindow();
    meter.onLimiterBypassChanged(false);
    meter.ingestBlock(new Float32Array(128), new Float32Array(128), { limiterBypassed: false });
    const resumedSnap = meter.drainWindow();
    expect(resumedSnap.suspended).toBe(false);
    expect(resumedSnap.limiterBypassed).toBe(false);
    expect(resumedSnap.latchedOverloadRight).toBe(true);

    // Explicit resetOverload clears latches.
    meter.resetOverload();
    meter.ingestBlock(new Float32Array(128), new Float32Array(128));
    expect(meter.drainWindow().latchedOverloadRight).toBe(false);

    // Project close clears all state and ignores late blocks.
    meter.ingestBlock(rightBlock, rightBlock);
    meter.onProjectClose();
    meter.ingestBlock(rightBlock, rightBlock);
    const closedSnap = meter.drainWindow();
    expect(closedSnap.status).toBe('unavailable');
    expect(closedSnap.latchedOverloadLeft).toBe(false);
    expect(closedSnap.latchedOverloadRight).toBe(false);
  });

  it('preserves mono symmetry and exact untruncated multi-overload counts via ingestBlockSummary (5D-02)', () => {
    const monoMeter = new AudioPathStereoMeter(128);
    monoMeter.ingestBlockSummary({
      peakLeft: 1.25,
      peakRight: 1.25,
      overloadCountLeft: 6,
      overloadCountRight: 6,
      frameCount: 256,
      channelCount: 1,
      limiterBypassed: true,
    });
    const monoSnap = monoMeter.drainWindow();
    expect(monoSnap.status).toBe('mono');
    expect(monoSnap.left.peak).toBeCloseTo(1.25, 6);
    expect(monoSnap.right.peak).toBeCloseTo(1.25, 6);
    expect(monoSnap.left.overloadCount).toBe(6);
    expect(monoSnap.right.overloadCount).toBe(6);
    expect(monoSnap.latchedOverloadLeft).toBe(true);
    expect(monoSnap.latchedOverloadRight).toBe(true);

    const stereoMeter = new AudioPathStereoMeter(128);
    stereoMeter.ingestBlockSummary({
      peakLeft: 1.4,
      peakRight: 0.35,
      overloadCountLeft: 7,
      overloadCountRight: 0,
      frameCount: 512,
      channelCount: 2,
      limiterBypassed: false,
    });
    const stereoSnap = stereoMeter.drainWindow();
    expect(stereoSnap.status).toBe('stereo');
    expect(stereoSnap.left.peak).toBeCloseTo(1.4, 6);
    expect(stereoSnap.right.peak).toBeCloseTo(0.35, 6);
    expect(stereoSnap.left.overloadCount).toBe(7);
    expect(stereoSnap.right.overloadCount).toBe(0);
    expect(stereoSnap.latchedOverloadLeft).toBe(true);
    expect(stereoSnap.latchedOverloadRight).toBe(false);
  });

  it('enforces Part05 -0.2 dBFS near-full-scale warning, elapsed-time 1.5s hold/decay ballistics, at-rest detection, and -∞ readout (5D-02 / 5D-03 / 5D-04)', () => {
    expect(NEAR_FULL_SCALE_DB).toBe(-0.2);
    expect(NEAR_FULL_SCALE_LINEAR).toBeCloseTo(Math.pow(10, -0.2 / 20), 6);

    // -0.5 dBFS is below -0.2 dBFS warning; -0.1 dBFS triggers warning without overload; 1.0 triggers overload.
    const belowWarn = measureStereoBlock(
      Float32Array.from([Math.pow(10, -0.5 / 20)]),
      new Float32Array(1),
    );
    expect(belowWarn.left.nearFullScale).toBe(false);
    expect(belowWarn.left.overload).toBe(false);

    const warnOnly = measureStereoBlock(
      Float32Array.from([Math.pow(10, -0.1 / 20)]),
      new Float32Array(1),
    );
    expect(warnOnly.left.nearFullScale).toBe(true);
    expect(warnOnly.left.overload).toBe(false);

    // Format exact minus-infinity on silence, signed dBFS on signal, pending/unavailable markers.
    expect(formatSamplePeakReadout(-Infinity)).toBe('−∞');
    expect(formatSamplePeakReadout(0)).toBe('0.0');
    expect(formatSamplePeakReadout(-6.4)).toBe('-6.4');
    expect(formatSamplePeakReadout(0.42)).toBe('+0.4');
    expect(formatSamplePeakReadout(-6, { pending: true })).toBe('…');
    expect(formatSamplePeakReadout(-6, { status: 'unavailable' })).toBe('—');

    // Ballistics: 1.5s peak hold, elapsed-time decay, zero allocation in-place mutation, and atRest stop.
    const state = createStereoMeterBallisticsState();
    expect(state.atRest).toBe(true);

    const hotSnap = measureStereoBlock(Float32Array.from([0.5]), Float32Array.from([1.0]));
    const sameRef = stepStereoMeterBallisticsInPlace(state, hotSnap, 16);
    expect(sameRef).toBe(state);
    expect(state.atRest).toBe(false);
    expect(state.barDbLeft).toBeCloseTo(20 * Math.log10(0.5), 3);
    expect(state.barDbRight).toBeCloseTo(0, 3);
    expect(state.holdDbRight).toBeCloseTo(0, 3);
    expect(state.holdRemainingRightMs).toBe(STEREO_METER_PEAK_HOLD_MS);
    expect(state.latchedOverloadRight).toBe(true);

    const silentSnap = measureStereoBlock(new Float32Array(16), new Float32Array(16));
    // Hold stays pinned during 1.4 s of silence while bar decays with elapsed time.
    for (let i = 0; i < 7; i++) {
      stepStereoMeterBallisticsInPlace(state, silentSnap, 200);
    }
    expect(state.holdDbRight).toBeCloseTo(0, 3);
    expect(state.holdRemainingRightMs).toBeCloseTo(100, 3);
    expect(state.barDbRight).toBeLessThan(-20);
    expect(state.atRest).toBe(false);

    // After hold expires and sufficient elapsed time passes, both bars and holds reach floor -> atRest = true.
    for (let i = 0; i < 20; i++) {
      stepStereoMeterBallisticsInPlace(state, silentSnap, 200);
    }
    expect(state.barDbLeft).toBe(-Infinity);
    expect(state.barDbRight).toBe(-Infinity);
    expect(state.holdDbLeft).toBe(-Infinity);
    expect(state.holdDbRight).toBe(-Infinity);
    expect(state.atRest).toBe(true);

    // Explicit latch reset clears overload latch visuals cleanly.
    stepStereoMeterBallisticsInPlace(state, hotSnap, 16);
    resetStereoMeterBallisticsLatch(state);
    expect(state.latchedOverloadLeft).toBe(false);
    expect(state.latchedOverloadRight).toBe(false);
  });
});
