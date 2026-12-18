import { describe, expect, it } from 'vitest';
import type { AnimationCurveV1 } from '@joy-media/project-schema';
import { copyKeyframes } from '@joy-media/motion-core';
import {
  canonicalFrameIndexAtUs,
  canonicalFrameStartUs,
  findNextKeyframeUs,
  findPreviousKeyframeUs,
  isOnCanonicalFrameGrid,
  localTimeUsToRootTimeUs,
  pasteKeyframesAtCanonicalPlayhead,
  rootTimeUsToLocalTimeUs,
  snapCurveKeyframesExplicitly,
  snapUsToCanonicalFrame,
} from './rational-keyframe-time.js';
import {
  formatMonitorTimecode,
  parseMonitorTimecode,
  stepFrameUs,
} from './monitor/monitor-timecode.js';

const FPS_30 = { num: 30, den: 1 } as const;
const FPS_2997 = { num: 30_000, den: 1001 } as const;

describe('5E.1-02: canonical rational time across Monitor, Dopesheet, and Graph', () => {
  it('keeps Frame 1 at 30fps at exact 33,334µs and agrees across parse, display, step, and snap', () => {
    const frame1 = canonicalFrameStartUs(1, FPS_30);
    expect(frame1).toBe(33_334);

    // Must never snap 33,334µs back to Frame 0 (the old 10ms SNAP_US bug rounded to 30,000µs -> frame 0).
    expect(snapUsToCanonicalFrame(33_334, FPS_30, 1_000_000)).toBe(33_334);
    expect(canonicalFrameIndexAtUs(33_334, FPS_30)).toBe(1);
    expect(formatMonitorTimecode(33_334, FPS_30)).toBe('00:00:00:01');
    expect(formatMonitorTimecode(33_334, 30)).toBe('00:00:00:01');
    // 33,333µs is still inside Frame 0 — both Rational and numeric 30fps agree!
    expect(formatMonitorTimecode(33_333, FPS_30)).toBe('00:00:00:00');
    expect(formatMonitorTimecode(33_333, 30)).toBe('00:00:00:00');

    expect(parseMonitorTimecode('00:00:00:01', FPS_30)).toBe(33_334);
    expect(stepFrameUs(0, 1, FPS_30, 1_000_000)).toBe(33_334);
    expect(stepFrameUs(33_334, -1, FPS_30, 1_000_000)).toBe(0);
  });

  it('preserves exact end positions and existing off-grid keyframes until explicit snap', () => {
    const offGridCurve: AnimationCurveV1 = {
      keyframes: [
        { timeUs: 0, value: 0, interpolation: 'linear' },
        { timeUs: 12_345, value: 0.4, interpolation: 'linear' },
        { timeUs: 33_334, value: 0.7, interpolation: 'linear' },
        { timeUs: 1_000_000, value: 1.0, interpolation: 'linear' },
      ],
    };

    expect(isOnCanonicalFrameGrid(12_345, FPS_30, 1_000_000)).toBe(false);
    expect(isOnCanonicalFrameGrid(33_334, FPS_30, 1_000_000)).toBe(true);
    expect(isOnCanonicalFrameGrid(1_000_000, FPS_30, 1_000_000)).toBe(true);

    // Without explicit snap, off-grid keys stay untouched.
    expect(
      snapCurveKeyframesExplicitly(offGridCurve, FPS_30, {
        explicitSnap: false,
        durationUs: 1_000_000,
      }),
    ).toBe(offGridCurve);

    // Explicit snap aligns only requested keys and keeps Frame 1 at 33,334µs and exact end at 1,000,000µs.
    const snapped = snapCurveKeyframesExplicitly(offGridCurve, FPS_30, {
      explicitSnap: true,
      durationUs: 1_000_000,
      selectedIndices: new Set([1, 2, 3]),
    });
    expect(snapped.keyframes.map((k) => k.timeUs)).toEqual([0, 33_334, 1_000_000]);

    // Prev/next navigation visits off-grid, Frame 1, and exact end keys consistently.
    const times = offGridCurve.keyframes.map((k) => k.timeUs);
    expect(findNextKeyframeUs(times, 0)).toBe(12_345);
    expect(findNextKeyframeUs(times, 12_345)).toBe(33_334);
    expect(findNextKeyframeUs(times, 33_334)).toBe(1_000_000);
    expect(findNextKeyframeUs(times, 1_000_000)).toBeUndefined();
    expect(findPreviousKeyframeUs(times, 1_000_000)).toBe(33_334);
    expect(findPreviousKeyframeUs(times, 33_334)).toBe(12_345);
    expect(findPreviousKeyframeUs(times, 12_345)).toBe(0);
    expect(findPreviousKeyframeUs(times, 0)).toBeUndefined();
  });

  it('pastes keyframes at canonical rational playhead while leaving untouched off-grid keys intact', () => {
    const curve: AnimationCurveV1 = {
      keyframes: [
        { timeUs: 12_345, value: 0.2, interpolation: 'linear' },
        { timeUs: 100_000, value: 0.5, interpolation: 'linear' },
        { timeUs: 200_000, value: 0.9, interpolation: 'linear' },
      ],
    };
    const clip = copyKeyframes(curve, 100_000, 200_000);
    const pasted = pasteKeyframesAtCanonicalPlayhead(curve, clip, 33_334, FPS_30, 1_000_000);
    // Untouched off-grid key at 12,345µs stays intact; pasted keys land at 33,334µs and 133,334µs!
    expect(pasted.keyframes.map((k) => k.timeUs)).toEqual([
      12_345, 33_334, 100_000, 133_334, 200_000,
    ]);
  });

  it('defines exact rational nested occurrence root <-> local offset and rate transforms', () => {
    const transform = {
      rootStartUs: 2_000_000,
      localOffsetUs: 500_000,
      rate: { num: 3, den: 2 }, // 1.5x nested playback rate
      localDurationUs: 5_000_000,
    };
    const rootFrame = 2_000_000 + canonicalFrameStartUs(2, FPS_2997);
    const localUs = rootTimeUsToLocalTimeUs(rootFrame, transform);
    expect(localUs).toBe(500_000 + Math.round((canonicalFrameStartUs(2, FPS_2997) * 3) / 2));
    // Exact inverse within ±1µs integer rounding across rational 3/2 transform.
    expect(Math.abs(localTimeUsToRootTimeUs(localUs, transform) - rootFrame)).toBeLessThanOrEqual(
      1,
    );
    // Clamps cleanly at nested end boundary.
    expect(rootTimeUsToLocalTimeUs(10_000_000, transform)).toBe(5_000_000);
  });
});
