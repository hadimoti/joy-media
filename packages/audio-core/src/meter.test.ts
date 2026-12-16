import { describe, expect, it } from 'vitest';
import { computeMeter, measureStereoBlock, StereoMeterAccumulator } from './meter.js';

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
    expect(measureStereoBlock(Float32Array.from([0.5, -0.5]), undefined, { channelCount: 1 })).toMatchObject({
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
});
