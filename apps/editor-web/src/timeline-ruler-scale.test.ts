import { describe, expect, it, vi } from 'vitest';
import { frameIndexAtUs, frameStartUs, type Rational } from '@joy-media/project-schema';
import {
  fitPixelsPerSecond,
  frameZoomLimit,
  MAX_BOUNDED_LANE_WIDTH_PX,
  MIN_PIXELS_PER_SECOND,
} from '@joy-media/timeline-engine';
import { formatMonitorTimecode } from './monitor/monitor-timecode.js';
import {
  buildPrecisionRulerTicks,
  computeAnchoredZoomScrollLeft,
  computeTimelineZoomBounds,
  computeZoomRunwayPaddingPx,
  formatPrecisionRulerLabel,
  MIN_GRID_MINOR_LINE_SPACING_PX,
  MIN_MAJOR_LABEL_SPACING_PX,
  MIN_RULER_MINOR_TICK_SPACING_PX,
  normalizeWheelDeltaY,
  pixelsPerSecondToSlider,
  readDevicePixelRatio,
  resolveAdaptiveRulerConfig,
  sliderToPixelsPerSecond,
  snapPixelToDeviceGrid,
  stepZoomPixelsPerSecond,
  TIMELINE_ZOOM_STEP_FACTOR,
  wheelDeltaToZoomFactor,
} from './timeline-ruler-scale.js';

const STANDARD_NLE_RATES: readonly {
  readonly name: string;
  readonly rate: Rational;
  readonly nominal: number;
}[] = [
  { name: '23.976 fps (24000/1001)', rate: { num: 24000, den: 1001 }, nominal: 24 },
  { name: '24 fps (24/1)', rate: { num: 24, den: 1 }, nominal: 24 },
  { name: '25 fps (25/1)', rate: { num: 25, den: 1 }, nominal: 25 },
  { name: '29.97 fps (30000/1001)', rate: { num: 30000, den: 1001 }, nominal: 30 },
  { name: '30 fps (30/1)', rate: { num: 30, den: 1 }, nominal: 30 },
  { name: '50 fps (50/1)', rate: { num: 50, den: 1 }, nominal: 50 },
  { name: '59.94 fps (60000/1001)', rate: { num: 60000, den: 1001 }, nominal: 60 },
  { name: '60 fps (60/1)', rate: { num: 60, den: 1 }, nominal: 60 },
  { name: '120 fps (120/1)', rate: { num: 120, den: 1 }, nominal: 120 },
];

const ZOOM_LEVELS_PPS = [
  0.05, 0.5, 2, 5, 18, 44, 100, 192, 300, 600, 1200, 2400, 3360, 6720,
] as const;

describe('resolveAdaptiveRulerConfig & buildPrecisionRulerTicks — full NLE frame-rate × zoom matrix', () => {
  for (const { name, rate, nominal } of STANDARD_NLE_RATES) {
    describe(name, () => {
      it('satisfies spacing, nested divisibility, label formatting, and zero-barcode invariants across all 14 zoom levels', () => {
        const viewportWidthPx = 1440;
        let previousMajorUnits: number | undefined;

        for (const pps of ZOOM_LEVELS_PPS) {
          const config = resolveAdaptiveRulerConfig({
            pixelsPerSecond: pps,
            frameRate: rate,
          });

          expect(config.domain).toBe('frames');
          expect(config.unitsPerNominalSecond).toBe(nominal);

          // Exact nested divisibility: minor | gridMinor | major
          expect(config.majorUnits % config.minorUnits).toBe(0);
          expect(config.majorUnits % config.gridMinorUnits).toBe(0);
          expect(config.gridMinorUnits % config.minorUnits).toBe(0);

          // Spacing floors
          expect(config.majorSpacingPx).toBeGreaterThanOrEqual(MIN_MAJOR_LABEL_SPACING_PX);
          expect(config.minorSpacingPx).toBeGreaterThanOrEqual(MIN_RULER_MINOR_TICK_SPACING_PX);
          expect(config.gridMinorSpacingPx).toBeGreaterThanOrEqual(MIN_GRID_MINOR_LINE_SPACING_PX);

          // Hysteresis variant never collapses below 95px
          const withHysteresis = resolveAdaptiveRulerConfig({
            pixelsPerSecond: pps,
            frameRate: rate,
            previousMajorUnits,
          });
          expect(withHysteresis.majorSpacingPx).toBeGreaterThanOrEqual(95);
          expect(withHysteresis.majorUnits % withHysteresis.minorUnits).toBe(0);
          expect(withHysteresis.gridMinorUnits % withHysteresis.minorUnits).toBe(0);
          expect(withHysteresis.majorUnits % withHysteresis.gridMinorUnits).toBe(0);
          previousMajorUnits = withHysteresis.majorUnits;

          // Build ticks over a span covering at least ~4 major intervals
          const durationUs = Math.max(
            60_000_000,
            Math.ceil(((viewportWidthPx * 2) / pps) * 1_000_000),
          );
          const ticks = buildPrecisionRulerTicks({
            durationUs,
            pixelsPerSecond: pps,
            frameRate: rate,
            devicePixelRatio: 2,
            visiblePx: { left: 0, width: viewportWidthPx },
          });

          expect(ticks.length).toBeGreaterThan(0);

          // Check major label formatting, uniqueness within window, and spacing
          const majorTicks = ticks.filter((tick) => tick.major);
          expect(majorTicks.length).toBeGreaterThan(0);
          for (let i = 0; i < majorTicks.length; i++) {
            const tick = majorTicks[i]!;
            expect(tick.showGridLine).toBe(true);
            expect(tick.frameIndex).toBeDefined();
            expect(tick.label).toBeDefined();

            const frame = tick.frameIndex!;
            const isSubSecond = frame % nominal !== 0;
            expect(tick.subSecondMajor).toBe(isSubSecond);

            if (isSubSecond) {
              expect(tick.label).toBe(`${frame % nominal}f`);
            } else {
              const totalSec = Math.floor(frame / nominal);
              if (totalSec >= 3600) {
                expect(tick.label).toMatch(/^\d+:\d{2}:\d{2}$/);
              } else {
                expect(tick.label).toMatch(/^\d{2}:\d{2}$/);
              }
            }

            if (i > 0) {
              const prev = majorTicks[i - 1]!;
              expect(tick.xPx - prev.xPx).toBeGreaterThanOrEqual(MIN_MAJOR_LABEL_SPACING_PX - 1);
              expect(tick.timeUs).toBeGreaterThan(prev.timeUs);
              // Adjacent major labels never duplicate
              expect(tick.label).not.toBe(prev.label);
            }
          }

          // Check minor ruler spacing >= 18px (allowing <= 0.5px device-grid rounding at 2x DPR)
          for (let i = 1; i < ticks.length; i++) {
            expect(ticks[i]!.xPx - ticks[i - 1]!.xPx).toBeGreaterThanOrEqual(
              MIN_RULER_MINOR_TICK_SPACING_PX - 0.5,
            );
          }

          // Zero barcode clutter invariant: every grid line spaced >= 36px (within 0.5px DPR snap)
          const gridTicks = ticks.filter((tick) => tick.showGridLine === true);
          for (let i = 1; i < gridTicks.length; i++) {
            const deltaPx = gridTicks[i]!.xPx - gridTicks[i - 1]!.xPx;
            expect(deltaPx).toBeGreaterThanOrEqual(MIN_GRID_MINOR_LINE_SPACING_PX - 0.5);
          }
        }
      });
    });
  }
});

describe('NTSC fractional frame-rate zero-drift parity with TimecodeField', () => {
  const NTSC_RATES: readonly {
    readonly name: string;
    readonly rate: Rational;
    readonly nominal: number;
  }[] = [
    { name: '23.976 fps', rate: { num: 24000, den: 1001 }, nominal: 24 },
    { name: '29.97 fps', rate: { num: 30000, den: 1001 }, nominal: 30 },
    { name: '59.94 fps', rate: { num: 60000, den: 1001 }, nominal: 60 },
  ];

  for (const { name, rate, nominal } of NTSC_RATES) {
    it(`matches formatMonitorTimecode 100% up to 2 hours on ${name}`, () => {
      // 2h + 15s of wall-clock microsecond headroom so nominal 2:00:00 frame is included
      const twoHoursDurationUs = frameStartUs(7200 * nominal, rate) + 1_000_000;

      // Test both overview scale (2 px/s -> 1m majors) and hour-scale (0.2 px/s -> 10m majors)
      // plus high-detail around 1h and 2h marks
      const sampleScrollWindows = [
        { pps: 2, left: 0, width: 1440 },
        { pps: 0.2, left: 0, width: 1600 },
        {
          pps: 18,
          left: Math.floor((frameStartUs(3600 * nominal, rate) / 1_000_000) * 18) - 200,
          width: 1200,
        },
        {
          pps: 18,
          left: Math.floor((frameStartUs(7200 * nominal, rate) / 1_000_000) * 18) - 800,
          width: 1200,
        },
      ];

      let checkedWholeSeconds = 0;
      for (const win of sampleScrollWindows) {
        const ticks = buildPrecisionRulerTicks({
          durationUs: twoHoursDurationUs,
          pixelsPerSecond: win.pps,
          frameRate: rate,
          visiblePx: { left: win.left, width: win.width },
        });

        for (const tick of ticks) {
          if (!tick.major || tick.subSecondMajor) continue;
          checkedWholeSeconds++;
          const tc = formatMonitorTimecode(tick.timeUs, rate);
          expect(tc.endsWith(':00')).toBe(true);

          const [hh, mm, ss, ff] = tc.split(':');
          expect(ff).toBe('00');
          const hours = Number(hh);
          const expectedLabel = hours > 0 ? `${hours}:${mm}:${ss}` : `${mm}:${ss}`;
          expect(tick.label).toBe(expectedLabel);
          expect(frameIndexAtUs(tick.timeUs, rate)).toBe(tick.frameIndex);
        }
      }

      expect(checkedWholeSeconds).toBeGreaterThan(20);
    });
  }
});

describe('hysteresis, microsecond fallback, and 24-hour virtualization', () => {
  it('retains previousMajorUnits inside the hysteresis deadband to prevent pinch chatter', () => {
    const rate: Rational = { num: 30, den: 1 };
    // At 30fps, 1s (30 frames) reaches 104px at 104 px/s.
    const aboveBoundary = resolveAdaptiveRulerConfig({
      pixelsPerSecond: 105,
      frameRate: rate,
    });
    expect(aboveBoundary.majorUnits).toBe(30);

    // Zoom slightly back down to 98 px/s (98px >= 0.92 * 104 = 95.68px): hysteresis keeps 30 frames.
    const held = resolveAdaptiveRulerConfig({
      pixelsPerSecond: 98,
      frameRate: rate,
      previousMajorUnits: aboveBoundary.majorUnits,
    });
    expect(held.majorUnits).toBe(30);
    expect(held.majorSpacingPx).toBeGreaterThanOrEqual(95);

    // Zoom further down to 90 px/s (< 95.68px): switches cleanly to 2s (60 frames).
    const switched = resolveAdaptiveRulerConfig({
      pixelsPerSecond: 90,
      frameRate: rate,
      previousMajorUnits: held.majorUnits,
    });
    expect(switched.majorUnits).toBe(60);
  });

  it('supports the wide 5x divisor hysteresis band on 25 fps', () => {
    const rate: Rational = { num: 25, den: 1 };
    // At 25fps, candidates jump from 5 frames to 25 frames (5x ratio).
    // At 525 px/s (21 px/frame), 25 frames = 525px <= 530px so previousMajorUnits=25 stays stable.
    const held = resolveAdaptiveRulerConfig({
      pixelsPerSecond: 525,
      frameRate: rate,
      previousMajorUnits: 25,
    });
    expect(held.majorUnits).toBe(25);

    // Crossing above 530px (e.g. 540 px/s) transitions cleanly to 5 frames (108px).
    const transitioned = resolveAdaptiveRulerConfig({
      pixelsPerSecond: 540,
      frameRate: rate,
      previousMajorUnits: 25,
    });
    expect(transitioned.majorUnits).toBe(5);
  });

  it('operates cleanly in microsecond domain when frameRate is omitted', () => {
    const config = resolveAdaptiveRulerConfig({ pixelsPerSecond: 250 });
    expect(config.domain).toBe('microseconds');
    expect(config.unitsPerNominalSecond).toBe(1_000_000);
    expect(config.majorUnits).toBe(500_000); // 0.5s * 250 = 125px >= 104px
    expect(config.majorUnits % config.minorUnits).toBe(0);
    expect(config.majorUnits % config.gridMinorUnits).toBe(0);
    expect(config.gridMinorUnits % config.minorUnits).toBe(0);

    const ticks = buildPrecisionRulerTicks({
      durationUs: 5_000_000,
      pixelsPerSecond: 250,
    });
    const labels = ticks.filter((t) => t.major).map((t) => t.label);
    expect(labels.slice(0, 4)).toEqual(['00:00', '00:00.5', '00:01', '00:01.5']);
    expect(formatPrecisionRulerLabel(3_661_000_000)).toBe('1:01:01');
  });

  it('keeps DOM tick count bounded even on a 24-hour 60 fps sequence', () => {
    const dayUs = 86_400 * 1_000_000;
    const rate: Rational = { num: 60, den: 1 };
    const ticks = buildPrecisionRulerTicks({
      durationUs: dayUs,
      pixelsPerSecond: 300,
      frameRate: rate,
      visiblePx: { left: 5_000_000, width: 1920 },
    });
    expect(ticks.length).toBeGreaterThan(20);
    expect(ticks.length).toBeLessThanOrEqual(160);
  });
});

describe('snapPixelToDeviceGrid & readDevicePixelRatio', () => {
  it('snaps coordinates onto exact 1/dpr physical pixel increments across 1x..3x DPR', () => {
    const dprs = [1, 1.25, 1.5, 2, 3];
    const samples = [0, 0.13, 17.49, 17.51, 104.333333, 999.876, -0.0001];

    for (const dpr of dprs) {
      for (const x of samples) {
        const snapped = snapPixelToDeviceGrid(x, dpr);
        const physical = snapped * dpr;
        expect(Math.abs(physical - Math.round(physical))).toBeLessThan(1e-9);
        expect(Math.abs(snapped - x)).toBeLessThanOrEqual(0.5 / dpr + 1e-12);
      }

      // All generated ticks are snapped onto the same device pixel grid
      const ticks = buildPrecisionRulerTicks({
        durationUs: 12_000_000,
        pixelsPerSecond: 44.37,
        frameRate: { num: 30000, den: 1001 },
        devicePixelRatio: dpr,
      });
      for (const tick of ticks) {
        const physical = tick.xPx * dpr;
        expect(Math.abs(physical - Math.round(physical))).toBeLessThan(1e-9);
      }
    }

    // Defensive handling for non-finite / sub-1 values
    expect(snapPixelToDeviceGrid(Number.NaN, 2)).toBe(0);
    expect(snapPixelToDeviceGrid(12.6, 0.5)).toBe(13);
    expect(Object.is(snapPixelToDeviceGrid(-0.001, 1), -0)).toBe(false);
  });

  it('reads host devicePixelRatio safely and falls back to 1', () => {
    vi.stubGlobal('devicePixelRatio', 1.5);
    try {
      expect(readDevicePixelRatio()).toBe(1.5);
    } finally {
      vi.unstubAllGlobals();
    }
    expect(readDevicePixelRatio()).toBe(1);
  });
});

describe('exponential zoom bounds, slider mapping, wheel factor, anchor & runway padding', () => {
  it('computes shared zoom bounds for measured viewports and unmeasured fallbacks', () => {
    const rate30: Rational = { num: 30, den: 1 };
    const bounds = computeTimelineZoomBounds({
      timelineDurationUs: 60_000_000,
      fitContentDurationUs: 24_000_000,
      laneViewportWidthPx: 1080,
      frameRate: rate30,
      currentPixelsPerSecond: 44,
    });
    expect(bounds.fitPps).toBeCloseTo(fitPixelsPerSecond(24_000_000, 1080), 9);
    expect(bounds.maxPps).toBe(frameZoomLimit(rate30, 60_000_000));
    expect(bounds.minPps).toBe(MIN_PIXELS_PER_SECOND);
    expect(bounds.minPps).toBeLessThan(bounds.fitPps);
    expect(bounds.fitPps).toBeLessThan(bounds.maxPps);

    // Long 30-minute sequence allows 2x zoom-out breathing room below fitPps
    const longBounds = computeTimelineZoomBounds({
      timelineDurationUs: 1_800_000_000,
      laneViewportWidthPx: 1024,
      frameRate: { num: 60, den: 1 },
    });
    const fullFit = fitPixelsPerSecond(1_800_000_000, 1024);
    expect(longBounds.minPps).toBeCloseTo(fullFit * 0.5, 9);
    expect(longBounds.maxPps).toBe(frameZoomLimit({ num: 60, den: 1 }, 1_800_000_000));

    // Unmeasured jsdom fallback (laneViewportWidthPx === 0)
    const fallback = computeTimelineZoomBounds({
      timelineDurationUs: 60_000_000,
      laneViewportWidthPx: 0,
      frameRate: rate30,
      currentPixelsPerSecond: 2,
    });
    expect(fallback.minPps).toBe(2);
    expect(fallback.maxPps).toBe(3360);
  });

  it('round-trips sliderToPixelsPerSecond <-> pixelsPerSecondToSlider within < 1e-9 and places midpoint at geometric mean', () => {
    const minPps = 5;
    const maxPps = 3360;
    const samples = [0, 0.1, 0.25, 0.5, 0.75, 0.9, 1];

    for (const u of samples) {
      const pps = sliderToPixelsPerSecond(u, minPps, maxPps);
      const back = pixelsPerSecondToSlider(pps, minPps, maxPps);
      expect(Math.abs(back - u)).toBeLessThan(1e-9);
    }

    // Midpoint u = 0.5 yields exact geometric mean sqrt(minPps * maxPps)
    const midpoint = sliderToPixelsPerSecond(0.5, minPps, maxPps);
    expect(midpoint).toBeCloseTo(Math.sqrt(minPps * maxPps), 9);

    // Also verify with 18..3360 range (~246 px/s midpoint vs 1689 px/s linear)
    expect(sliderToPixelsPerSecond(0.5, 18, 3360)).toBeCloseTo(Math.sqrt(18 * 3360), 9);

    // Clamping outside [0, 1] and [minPps, maxPps]
    expect(sliderToPixelsPerSecond(-0.5, minPps, maxPps)).toBe(minPps);
    expect(sliderToPixelsPerSecond(1.5, minPps, maxPps)).toBe(maxPps);
    expect(pixelsPerSecondToSlider(1, minPps, maxPps)).toBe(0);
    expect(pixelsPerSecondToSlider(99_999, minPps, maxPps)).toBe(1);
  });

  it('steps zoom exponentially by TIMELINE_ZOOM_STEP_FACTOR (1.35) and clamps to bounds', () => {
    expect(TIMELINE_ZOOM_STEP_FACTOR).toBe(1.35);
    expect(stepZoomPixelsPerSecond(100, 'in', 5, 3360)).toBeCloseTo(135, 9);
    expect(stepZoomPixelsPerSecond(135, 'out', 5, 3360)).toBeCloseTo(100, 9);
    expect(stepZoomPixelsPerSecond(3000, 'in', 5, 3360)).toBe(3360);
    expect(stepZoomPixelsPerSecond(6, 'out', 5, 3360)).toBe(5);
  });

  it('normalizes wheel delta modes and produces smooth clamped exponential factors', () => {
    expect(normalizeWheelDeltaY(3, 0)).toBe(3);
    expect(normalizeWheelDeltaY(3, 1)).toBe(48);
    expect(normalizeWheelDeltaY(1, 2)).toBe(100);

    // Negative deltaY zooms in (> 1); positive zooms out (< 1); opposite deltas invert exactly
    const zoomIn = wheelDeltaToZoomFactor(-44);
    const zoomOut = wheelDeltaToZoomFactor(44);
    expect(zoomIn).toBeGreaterThan(1);
    expect(zoomOut).toBeLessThan(1);
    expect(zoomIn * zoomOut).toBeCloseTo(1, 12);

    // Clamping at +-80 prevents wild trackpad/mouse jumps
    expect(wheelDeltaToZoomFactor(-500)).toBeCloseTo(Math.exp(80 / 220), 12);
    expect(wheelDeltaToZoomFactor(500)).toBeCloseTo(Math.exp(-80 / 220), 12);
    expect(wheelDeltaToZoomFactor(0)).toBe(1);
  });

  it('pins cursor time within < 0.5px across 10 consecutive zoom-in and zoom-out steps', () => {
    let pps = 40;
    let scrollLeft = 600;
    const laneViewportWidthPx = 1000;
    const anchorLaneX = 350;
    const initialTimeSec = (scrollLeft + anchorLaneX) / pps;

    for (let i = 0; i < 10; i++) {
      const nextPps = stepZoomPixelsPerSecond(pps, 'in', 5, 3360);
      scrollLeft = computeAnchoredZoomScrollLeft({
        currentScrollLeft: scrollLeft,
        currentPps: pps,
        nextPps,
        laneViewportWidthPx,
        playheadUs: 0,
        anchorLaneX,
      });
      pps = nextPps;
      const screenX = initialTimeSec * pps - scrollLeft;
      expect(Math.abs(screenX - anchorLaneX)).toBeLessThan(0.5);
    }

    for (let i = 0; i < 10; i++) {
      const nextPps = stepZoomPixelsPerSecond(pps, 'out', 5, 3360);
      scrollLeft = computeAnchoredZoomScrollLeft({
        currentScrollLeft: scrollLeft,
        currentPps: pps,
        nextPps,
        laneViewportWidthPx,
        playheadUs: 0,
        anchorLaneX,
      });
      pps = nextPps;
      const screenX = initialTimeSec * pps - scrollLeft;
      expect(Math.abs(screenX - anchorLaneX)).toBeLessThan(0.5);
    }
  });

  it('pins visible playhead on button/slider zoom and falls back to viewport center when playhead is off-screen', () => {
    const laneViewportWidthPx = 1000;
    const playheadUs = 15_000_000; // 15s
    const currentPps = 50;
    const currentScrollLeft = 400; // playhead at 15*50 - 400 = 350px (visible!)
    const nextPps = 100;

    const nextScroll = computeAnchoredZoomScrollLeft({
      currentScrollLeft,
      currentPps,
      nextPps,
      laneViewportWidthPx,
      playheadUs,
    });
    const newPlayheadX = (playheadUs / 1_000_000) * nextPps - nextScroll;
    expect(Math.abs(newPlayheadX - 350)).toBeLessThan(0.5);

    // Off-screen playhead (t = 1s -> 50px < scrollLeft = 400px) falls back to viewport center (500px)
    const centerTimeSec = (currentScrollLeft + laneViewportWidthPx / 2) / currentPps;
    const centerScroll = computeAnchoredZoomScrollLeft({
      currentScrollLeft,
      currentPps,
      nextPps,
      laneViewportWidthPx,
      playheadUs: 1_000_000,
    });
    const newCenterX = centerTimeSec * nextPps - centerScroll;
    expect(Math.abs(newCenterX - laneViewportWidthPx / 2)).toBeLessThan(0.5);
  });

  it('computes right-edge runway padding smoothly and respects MAX_BOUNDED_LANE_WIDTH_PX', () => {
    const minPps = 5;
    const maxPps = 3360;

    // Auto-fit returns exact 24px
    expect(
      computeZoomRunwayPaddingPx({
        autoFit: true,
        laneViewportWidthPx: 1200,
        pixelsPerSecond: 200,
        minPps,
        maxPps,
      }),
    ).toBe(24);

    // Manual zoom ramps smoothly from 24px at u=0 to min(320, round(1200*0.25)=300) at u>=0.25
    const atZero = computeZoomRunwayPaddingPx({
      autoFit: false,
      laneViewportWidthPx: 1200,
      pixelsPerSecond: sliderToPixelsPerSecond(0, minPps, maxPps),
      minPps,
      maxPps,
    });
    const atHalfRamp = computeZoomRunwayPaddingPx({
      autoFit: false,
      laneViewportWidthPx: 1200,
      pixelsPerSecond: sliderToPixelsPerSecond(0.125, minPps, maxPps),
      minPps,
      maxPps,
    });
    const atQuarter = computeZoomRunwayPaddingPx({
      autoFit: false,
      laneViewportWidthPx: 1200,
      pixelsPerSecond: sliderToPixelsPerSecond(0.25, minPps, maxPps),
      minPps,
      maxPps,
    });
    const atWideViewport = computeZoomRunwayPaddingPx({
      autoFit: false,
      laneViewportWidthPx: 2000,
      pixelsPerSecond: sliderToPixelsPerSecond(0.5, minPps, maxPps),
      minPps,
      maxPps,
    });

    expect(atZero).toBe(24);
    expect(atHalfRamp).toBe(162);
    expect(atQuarter).toBe(300);
    expect(atWideViewport).toBe(320);

    // Bounded clamping against MAX_BOUNDED_LANE_WIDTH_PX
    const clamped = computeZoomRunwayPaddingPx({
      autoFit: false,
      laneViewportWidthPx: 1200,
      pixelsPerSecond: maxPps,
      minPps,
      maxPps,
      contentWidthPx: MAX_BOUNDED_LANE_WIDTH_PX - 50,
    });
    expect(clamped).toBe(50);
  });
});
