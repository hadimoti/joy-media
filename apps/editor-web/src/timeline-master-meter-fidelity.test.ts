import { describe, expect, it, vi } from 'vitest';
import {
  NEAR_FULL_SCALE_LINEAR,
  createStereoMeterBallisticsState,
  formatSamplePeakReadout,
  stepStereoMeterBallisticsInPlace,
} from '@joy-media/audio-core';
import { createMasterRoutedStereoMeter } from './preview-mix-bus.js';

describe('Timeline master meter signal-matrix fidelity qualification (5D-08)', () => {
  function createMockContext(initialState: AudioContextState = 'running') {
    let state: AudioContextState = initialState;
    let leftFeed = new Float32Array(128);
    let rightFeed = new Float32Array(128);
    const destination = { label: 'destination' } as unknown as AudioNode;
    const output = { connect: vi.fn(), disconnect: vi.fn() };
    const mixBus = { gain: { value: 1 }, connect: vi.fn(), disconnect: vi.fn() };
    const gains = [output, mixBus];
    const splitter = { connect: vi.fn(), disconnect: vi.fn() };
    const makeAnalyser = (reader: () => Float32Array) => ({
      fftSize: 128,
      smoothingTimeConstant: 0,
      connect: vi.fn(),
      disconnect: vi.fn(),
      getFloatTimeDomainData: vi.fn((target: Float32Array) => {
        target.fill(0);
        target.set(reader().subarray(0, target.length));
      }),
    });
    const analysers = [makeAnalyser(() => leftFeed), makeAnalyser(() => rightFeed)];
    const context = {
      get state() {
        return state;
      },
      destination,
      createGain: () => gains.shift()!,
      createChannelSplitter: () => splitter,
      createAnalyser: () => analysers.shift()!,
    } as unknown as AudioContext;
    const processor = { connect: vi.fn(), disconnect: vi.fn() } as unknown as AudioNode;
    const graph = createMasterRoutedStereoMeter(context, processor, { fftSize: 128 });
    return {
      graph,
      setState(next: AudioContextState) {
        state = next;
      },
      setFeed(left: Float32Array<ArrayBuffer>, right: Float32Array<ArrayBuffer>) {
        leftFeed = left;
        rightFeed = right;
      },
    };
  }

  it('qualifies left-only, right-only, opposite polarity, single-sample impulse, bypass/reset, silence, unavailable, hidden-window recovery, and silent scrubbing', () => {
    const f = createMockContext('running');
    const silent = new Float32Array(128);
    const ballistics = createStereoMeterBallisticsState();

    // 1. Left-only signal: L matches post-master peak, R stays exact -Infinity.
    const leftOnly = new Float32Array(128);
    leftOnly[10] = 0.5;
    f.setFeed(leftOnly, silent);
    const leftSnap = f.graph.meterTap.sample();
    expect(leftSnap.status).toBe('stereo');
    expect(leftSnap.left.peak).toBeCloseTo(0.5, 5);
    expect(leftSnap.right.peak).toBe(0);
    expect(leftSnap.right.peakDb).toBe(-Infinity);

    // 2. Right-only signal: R matches post-master peak, L stays exact -Infinity.
    const rightOnly = new Float32Array(128);
    rightOnly[40] = 0.75;
    f.setFeed(silent, rightOnly);
    const rightSnap = f.graph.meterTap.sample();
    expect(rightSnap.left.peak).toBe(0);
    expect(rightSnap.left.peakDb).toBe(-Infinity);
    expect(rightSnap.right.peak).toBeCloseTo(0.75, 5);

    // 3. Opposite polarity (R = -L): both channels show full peak amplitude (zero mono cancellation!).
    const pos = new Float32Array(128).fill(0.8);
    const neg = new Float32Array(128).fill(-0.8);
    f.setFeed(pos, neg);
    const antiPhase = f.graph.meterTap.sample();
    expect(antiPhase.left.peak).toBeCloseTo(0.8, 5);
    expect(antiPhase.right.peak).toBeCloseTo(0.8, 5);

    // 4. Single-sample inter-paint impulse via worklet before a silent paint survives and latches cleanly.
    f.setFeed(silent, silent);
    f.graph.setBypass(true);
    f.graph.meterTap.ingestWorkletReport({
      peakLeft: 1.03,
      peakRight: NEAR_FULL_SCALE_LINEAR + 0.005,
      overloadCountLeft: 1,
      overloadCountRight: 0,
      frameCount: 128,
      channelCount: 2,
      limiterBypassed: true,
    });
    const impulseSnap = f.graph.meterTap.sample();
    expect(impulseSnap.limiterBypassed).toBe(true);
    expect(impulseSnap.left.overload).toBe(true);
    expect(impulseSnap.right.overload).toBe(false);
    expect(impulseSnap.right.nearFullScale).toBe(true);
    expect(impulseSnap.latchedOverloadLeft).toBe(true);
    expect(impulseSnap.latchedOverloadRight).toBe(false);
    expect(f.graph.speakerRouteCount()).toBe(1);

    // 5. Hidden-window suspend & resume keeps latch intact while reporting silent transient bars.
    f.graph.meterTap.onSuspendedWindow();
    const hiddenSnap = f.graph.meterTap.sample();
    expect(hiddenSnap.suspended).toBe(true);
    expect(hiddenSnap.latchedOverloadLeft).toBe(true);
    f.graph.meterTap.onResumedWindow();
    f.graph.setBypass(false);
    const resumedSnap = f.graph.meterTap.sample();
    expect(resumedSnap.suspended).toBe(false);
    expect(resumedSnap.limiterBypassed).toBe(false);
    expect(resumedSnap.latchedOverloadLeft).toBe(true);

    // 6. Explicit overload reset + silent scrubbing -> ZERO fake live level, exact −∞ readout, ballistics settle at rest.
    f.graph.meterTap.resetOverload();
    f.setFeed(silent, silent);
    const scrubSnap = f.graph.meterTap.sample();
    expect(scrubSnap.status).toBe('silent');
    expect(scrubSnap.isAudible).toBe(false);
    expect(scrubSnap.latchedOverloadLeft).toBe(false);
    stepStereoMeterBallisticsInPlace(ballistics, scrubSnap, 16);
    expect(ballistics.atRest).toBe(true);
    expect(formatSamplePeakReadout(Math.max(ballistics.barDbLeft, ballistics.barDbRight))).toBe(
      '−∞',
    );

    // 7. Unavailable AudioContext reports unavailable truthfully (`—`).
    f.setState('suspended');
    const unavailableSnap = f.graph.meterTap.sample();
    expect(unavailableSnap.status).toBe('unavailable');
    expect(formatSamplePeakReadout(-Infinity, { status: unavailableSnap.status })).toBe('—');

    f.graph.dispose();
    expect(f.graph.speakerRouteCount()).toBe(0);
  });
});
