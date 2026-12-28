/**
 * Precision timeline ruler, adaptive background grid, HiDPI device-pixel snapping,
 * and exponential zoom/anchor mathematics for JOY Media's rational microsecond
 * (`TimeUs`) engine.
 *
 * Pure TypeScript module — zero React or DOM imports.
 */

import {
  frameIndexAtUs,
  frameStartUs,
  type Rational,
  type TimeUs,
} from '@joy-media/project-schema';
import {
  fitPixelsPerSecond,
  frameZoomLimit,
  MAX_BOUNDED_LANE_WIDTH_PX,
  MIN_PIXELS_PER_SECOND,
  type RulerTick,
} from '@joy-media/timeline-engine';

/** Minimum pixel spacing between labeled major ruler landmarks. */
export const MIN_MAJOR_LABEL_SPACING_PX = 104;
/** Minimum pixel spacing between minor optical teeth in the ruler strip. */
export const MIN_RULER_MINOR_TICK_SPACING_PX = 18;
/** Minimum pixel spacing between vertical background grid hairlines in track lanes. */
export const MIN_GRID_MINOR_LINE_SPACING_PX = 36;
/** Per-click / keyboard-shortcut exponential zoom step ratio. */
export const TIMELINE_ZOOM_STEP_FACTOR = 1.35;

const DEFAULT_END_PADDING_PX = 24;
const MAX_RUNWAY_PADDING_PX = 320;
const RUNWAY_RAMP_END_U = 0.25;
const MIN_ZOOM_FLOOR_PPS = 1e-6;
const DEFAULT_FRAME_RATE: Rational = { num: 30, den: 1 };
const MAX_PREFERRED_MINOR_SUBDIVISIONS = 10;
const WHEEL_DELTA_CLAMP = 80;
const WHEEL_ZOOM_SENSITIVITY_DIVISOR = 220;

/** Ordered whole-second multipliers shared across frame-domain and microsecond-domain ladders. */
const SECOND_MULTIPLIERS = [
  1, 2, 3, 5, 10, 15, 30, 60, 120, 300, 600, 900, 1800, 3600, 7200, 21600, 43200, 86400,
] as const;

const MICROSECOND_CANDIDATES: readonly number[] = [
  100_000,
  200_000,
  500_000,
  ...SECOND_MULTIPLIERS.map((seconds) => seconds * 1_000_000),
];

const frameLadderCache = new Map<number, readonly number[]>();

export interface PrecisionRulerTick extends RulerTick {
  readonly frameIndex?: number;
  readonly subSecondMajor?: boolean;
  readonly showGridLine?: boolean;
  readonly label?: string;
}

export type AdaptiveRulerDomain = 'frames' | 'microseconds';

export interface AdaptiveRulerConfig {
  readonly domain: AdaptiveRulerDomain;
  /** Nominal integer frames per second in frame domain, or 1_000_000 in microsecond domain. */
  readonly unitsPerNominalSecond: number;
  /** Major labeled tick step in domain units. */
  readonly majorUnits: number;
  /** Minor ruler tooth step in domain units (always divides `majorUnits`). */
  readonly minorUnits: number;
  /** Minor background grid line step in domain units (`minorUnits | gridMinorUnits | majorUnits`). */
  readonly gridMinorUnits: number;
  /** Pixels per single domain unit (framePx or px/us). */
  readonly unitPx: number;
  /** Exact spacing between adjacent major ticks in CSS pixels. */
  readonly majorSpacingPx: number;
  /** Exact spacing between adjacent minor ruler teeth in CSS pixels. */
  readonly minorSpacingPx: number;
  /** Exact spacing between adjacent background grid hairlines in CSS pixels. */
  readonly gridMinorSpacingPx: number;
}

export interface ResolveAdaptiveRulerConfigInput {
  readonly pixelsPerSecond: number;
  readonly frameRate?: Rational | undefined;
  readonly minMajorPx?: number | undefined;
  readonly minMinorPx?: number | undefined;
  readonly minGridMinorPx?: number | undefined;
  readonly previousMajorUnits?: number | undefined;
}

export interface BuildPrecisionRulerTicksInput {
  readonly durationUs: TimeUs;
  readonly pixelsPerSecond: number;
  readonly originUs?: TimeUs | undefined;
  readonly frameRate?: Rational | undefined;
  readonly minMajorPx?: number | undefined;
  readonly minMinorPx?: number | undefined;
  readonly minGridMinorPx?: number | undefined;
  readonly previousMajorUnits?: number | undefined;
  /** Optional pre-resolved config (avoids recomputing when tracking hysteresis externally). */
  readonly config?: AdaptiveRulerConfig | undefined;
  readonly devicePixelRatio?: number | undefined;
  readonly visiblePx?: { readonly left: number; readonly width: number } | undefined;
}

export interface TimelineZoomBoundsInput {
  readonly timelineDurationUs: TimeUs;
  readonly fitContentDurationUs?: TimeUs | undefined;
  readonly laneViewportWidthPx: number;
  readonly frameRate?: Rational | undefined;
  readonly currentPixelsPerSecond?: number | undefined;
}

export interface TimelineZoomBounds {
  readonly minPps: number;
  readonly maxPps: number;
  readonly fitPps: number;
}

export interface AnchoredZoomScrollInput {
  readonly currentScrollLeft: number;
  readonly currentPps: number;
  readonly nextPps: number;
  readonly laneViewportWidthPx: number;
  readonly playheadUs: TimeUs;
  /** Pointer X relative to the lane origin (`clientX - scrollerLeft - gutterWidthPx`). */
  readonly anchorLaneX?: number | undefined;
}

export interface ZoomRunwayPaddingInput {
  readonly autoFit: boolean;
  readonly laneViewportWidthPx: number;
  readonly pixelsPerSecond: number;
  readonly minPps: number;
  readonly maxPps: number;
  /** Optional content width in CSS pixels so total lane width stays <= MAX_BOUNDED_LANE_WIDTH_PX. */
  readonly contentWidthPx?: number | undefined;
  /** Base padding used in auto-fit mode (defaults to 24 px). */
  readonly basePaddingPx?: number | undefined;
}

function isValidRational(rate: Rational | undefined): rate is Rational {
  return (
    rate !== undefined &&
    Number.isSafeInteger(rate.num) &&
    Number.isSafeInteger(rate.den) &&
    rate.num > 0 &&
    rate.den > 0
  );
}

function nominalFramesPerSecond(rate: Rational): number {
  return Math.max(1, Math.round(rate.num / rate.den));
}

function getFrameCandidates(nominalFps: number): readonly number[] {
  const cached = frameLadderCache.get(nominalFps);
  if (cached !== undefined) return cached;

  const subSecondDivisors: number[] = [];
  for (let d = 1; d < nominalFps; d++) {
    if (nominalFps % d === 0) subSecondDivisors.push(d);
  }
  const ladder = [
    ...subSecondDivisors,
    ...SECOND_MULTIPLIERS.map((seconds) => seconds * nominalFps),
  ];
  frameLadderCache.set(nominalFps, ladder);
  return ladder;
}

function pad2(value: number): string {
  return String(value).padStart(2, '0');
}

function formatWholeSeconds(totalSeconds: number): string {
  const safeSec = Math.max(0, Math.floor(totalSeconds));
  const hours = Math.floor(safeSec / 3600);
  const minutes = Math.floor((safeSec % 3600) / 60);
  const seconds = safeSec % 60;
  if (hours > 0) {
    return `${hours}:${pad2(minutes)}:${pad2(seconds)}`;
  }
  return `${pad2(minutes)}:${pad2(seconds)}`;
}

function sanitizeDpr(devicePixelRatio: number | undefined): number {
  if (
    devicePixelRatio === undefined ||
    !Number.isFinite(devicePixelRatio) ||
    devicePixelRatio <= 0
  ) {
    return 1;
  }
  return Math.max(1, devicePixelRatio);
}

/** Read the host devicePixelRatio safely in browser, jsdom, or Node contexts. */
export function readDevicePixelRatio(): number {
  const host = globalThis as { readonly devicePixelRatio?: unknown };
  const raw = typeof host.devicePixelRatio === 'number' ? host.devicePixelRatio : 1;
  return sanitizeDpr(raw);
}

/** Snap a CSS pixel coordinate to the nearest physical device-pixel hairline. */
export function snapPixelToDeviceGrid(pixel: number, devicePixelRatio = 1): number {
  if (!Number.isFinite(pixel)) return 0;
  const dpr = sanitizeDpr(devicePixelRatio);
  const snapped = Math.round(pixel * dpr) / dpr;
  return snapped === 0 ? 0 : snapped;
}

/**
 * Format an OpenCut-grade compact ruler landmark label:
 * - Whole seconds: `MM:SS` (`00:00`, `00:03`, `01:30`) or `H:MM:SS` (`1:00:00`) when >= 1 hour.
 * - Sub-second frame landmarks: `${frame}f` (`5f`, `15f`, `1f`).
 * - Fallback when `frameRate` is omitted: `MM:SS` / `H:MM:SS` with trimmed decimal suffix if sub-second.
 */
export function formatPrecisionRulerLabel(
  timeUs: TimeUs,
  frameRate?: Rational,
  frameIndex?: number,
): string {
  const safeUs = Math.max(0, Math.floor(Number.isFinite(timeUs) ? timeUs : 0));
  if (isValidRational(frameRate)) {
    const nominal = nominalFramesPerSecond(frameRate);
    const resolvedFrame =
      frameIndex !== undefined && Number.isFinite(frameIndex)
        ? Math.max(0, Math.floor(frameIndex))
        : frameIndexAtUs(safeUs, frameRate);
    const subFrame = resolvedFrame % nominal;
    if (subFrame > 0) return `${subFrame}f`;
    return formatWholeSeconds(Math.floor(resolvedFrame / nominal));
  }

  const wholeSec = Math.floor(safeUs / 1_000_000);
  const remUs = safeUs % 1_000_000;
  const base = formatWholeSeconds(wholeSec);
  if (remUs === 0) return base;
  return `${base}.${String(remUs).padStart(6, '0').replace(/0+$/, '')}`;
}

function pickMajorWithHysteresis(
  candidates: readonly number[],
  unitPx: number,
  minMajorPx: number,
  previousMajorUnits: number | undefined,
): number {
  if (previousMajorUnits !== undefined && Number.isFinite(previousMajorUnits)) {
    const prevIdx = candidates.indexOf(previousMajorUnits);
    if (prevIdx !== -1) {
      const prevSpacingPx = previousMajorUnits * unitPx;
      const lowerBoundPx = minMajorPx * 0.92;
      const prevSmaller = prevIdx > 0 ? candidates[prevIdx - 1] : undefined;
      const stepRatio = prevSmaller !== undefined ? previousMajorUnits / prevSmaller : 1;
      const upperBoundPx =
        prevSmaller !== undefined && stepRatio >= 5
          ? Math.max(
              minMajorPx * 2.4,
              Math.min(
                minMajorPx * (stepRatio + 0.1),
                530 * (minMajorPx / MIN_MAJOR_LABEL_SPACING_PX),
              ),
            )
          : minMajorPx * 2.4;
      if (prevSpacingPx >= lowerBoundPx && prevSpacingPx <= upperBoundPx) {
        return previousMajorUnits;
      }
    }
  }

  for (const candidate of candidates) {
    if (candidate * unitPx >= minMajorPx) return candidate;
  }
  return candidates[candidates.length - 1]!;
}

function pickMinorDivisorUnits(
  candidates: readonly number[],
  majorUnits: number,
  unitPx: number,
  minMinorPx: number,
): number {
  let firstUnconstrained: number | undefined;
  for (const candidate of candidates) {
    if (candidate > majorUnits) break;
    if (majorUnits % candidate !== 0) continue;
    if (candidate * unitPx < minMinorPx) continue;
    if (firstUnconstrained === undefined) firstUnconstrained = candidate;
    if (majorUnits / candidate <= MAX_PREFERRED_MINOR_SUBDIVISIONS) {
      return candidate;
    }
  }
  return firstUnconstrained ?? majorUnits;
}

function pickGridMinorUnits(
  majorUnits: number,
  minorUnits: number,
  unitPx: number,
  minGridMinorPx: number,
): number {
  const subdivisions = Math.max(1, Math.round(majorUnits / minorUnits));
  for (let g = 1; g <= subdivisions; g++) {
    if (subdivisions % g !== 0) continue;
    const candidate = g * minorUnits;
    if (candidate * unitPx >= minGridMinorPx) return candidate;
  }
  return majorUnits;
}

/**
 * Resolve the three-tier adaptive ruler & background grid interval ladder
 * (`minorUnits | gridMinorUnits | majorUnits`) with boundary hysteresis.
 */
export function resolveAdaptiveRulerConfig(
  input: ResolveAdaptiveRulerConfigInput,
): AdaptiveRulerConfig {
  const pps =
    Number.isFinite(input.pixelsPerSecond) && input.pixelsPerSecond > 0
      ? input.pixelsPerSecond
      : 1e-9;
  const minMajorPx =
    input.minMajorPx !== undefined && Number.isFinite(input.minMajorPx) && input.minMajorPx > 0
      ? input.minMajorPx
      : MIN_MAJOR_LABEL_SPACING_PX;
  const minMinorPx =
    input.minMinorPx !== undefined && Number.isFinite(input.minMinorPx) && input.minMinorPx > 0
      ? input.minMinorPx
      : MIN_RULER_MINOR_TICK_SPACING_PX;
  const minGridMinorPx =
    input.minGridMinorPx !== undefined &&
    Number.isFinite(input.minGridMinorPx) &&
    input.minGridMinorPx > 0
      ? input.minGridMinorPx
      : MIN_GRID_MINOR_LINE_SPACING_PX;

  const useFrames = isValidRational(input.frameRate);
  const unitsPerNominalSecond = useFrames ? nominalFramesPerSecond(input.frameRate) : 1_000_000;
  const unitPx = useFrames ? (pps * input.frameRate.den) / input.frameRate.num : pps / 1_000_000;
  const candidates = useFrames ? getFrameCandidates(unitsPerNominalSecond) : MICROSECOND_CANDIDATES;

  const majorUnits = pickMajorWithHysteresis(
    candidates,
    unitPx,
    minMajorPx,
    input.previousMajorUnits,
  );
  const minorUnits = pickMinorDivisorUnits(candidates, majorUnits, unitPx, minMinorPx);
  const gridMinorUnits = pickGridMinorUnits(majorUnits, minorUnits, unitPx, minGridMinorPx);

  return {
    domain: useFrames ? 'frames' : 'microseconds',
    unitsPerNominalSecond,
    majorUnits,
    minorUnits,
    gridMinorUnits,
    unitPx,
    majorSpacingPx: majorUnits * unitPx,
    minorSpacingPx: minorUnits * unitPx,
    gridMinorSpacingPx: gridMinorUnits * unitPx,
  };
}

/**
 * Build virtualized, HiDPI-snapped ruler ticks and background grid flags over
 * `[originUs, originUs + durationUs]` using the rational frame-domain ladder.
 */
export function buildPrecisionRulerTicks(
  input: BuildPrecisionRulerTicksInput,
): readonly PrecisionRulerTick[] {
  const durationUs = Math.max(
    0,
    Math.floor(Number.isFinite(input.durationUs) ? input.durationUs : 0),
  );
  const originUs = Math.max(
    0,
    Math.floor(Number.isFinite(input.originUs ?? 0) ? (input.originUs ?? 0) : 0),
  );
  const pps =
    Number.isFinite(input.pixelsPerSecond) && input.pixelsPerSecond > 0
      ? input.pixelsPerSecond
      : 1e-9;
  const dpr =
    input.devicePixelRatio !== undefined
      ? sanitizeDpr(input.devicePixelRatio)
      : readDevicePixelRatio();

  const config =
    input.config ??
    resolveAdaptiveRulerConfig({
      pixelsPerSecond: pps,
      ...(input.frameRate === undefined ? {} : { frameRate: input.frameRate }),
      ...(input.minMajorPx === undefined ? {} : { minMajorPx: input.minMajorPx }),
      ...(input.minMinorPx === undefined ? {} : { minMinorPx: input.minMinorPx }),
      ...(input.minGridMinorPx === undefined ? {} : { minGridMinorPx: input.minGridMinorPx }),
      ...(input.previousMajorUnits === undefined
        ? {}
        : { previousMajorUnits: input.previousMajorUnits }),
    });

  let leftPx = 0;
  let rightPx = Infinity;
  if (input.visiblePx !== undefined) {
    const visLeft = Math.max(0, Number.isFinite(input.visiblePx.left) ? input.visiblePx.left : 0);
    const visWidth = Math.max(
      0,
      Number.isFinite(input.visiblePx.width) ? input.visiblePx.width : 0,
    );
    const overscanPx = Math.max(320, Math.round(visWidth * 0.25));
    leftPx = Math.max(0, visLeft - overscanPx);
    rightPx = visLeft + visWidth + overscanPx;
  }

  const maxEndUs = originUs + durationUs;
  const fromUs = originUs + Math.floor((leftPx / pps) * 1_000_000);
  const untilUs =
    rightPx === Infinity
      ? maxEndUs
      : Math.min(maxEndUs, originUs + Math.ceil((rightPx / pps) * 1_000_000));

  if (untilUs < fromUs) return [];

  const ticks: PrecisionRulerTick[] = [];

  if (config.domain === 'frames' && isValidRational(input.frameRate)) {
    const rate = input.frameRate;
    const nominal = config.unitsPerNominalSecond;
    const { majorUnits, minorUnits, gridMinorUnits } = config;
    const rawFirstFrame = frameIndexAtUs(Math.max(0, fromUs), rate);
    const rawLastFrame = frameIndexAtUs(Math.max(0, untilUs), rate);
    const firstFrame = Math.ceil(rawFirstFrame / minorUnits) * minorUnits;

    for (let frame = firstFrame; frame <= rawLastFrame; frame += minorUnits) {
      const timeUs = frameStartUs(frame, rate);
      if (timeUs < originUs || timeUs > maxEndUs) continue;
      const major = frame % majorUnits === 0;
      const showGridLine = major || frame % gridMinorUnits === 0;
      const rawPx = ((timeUs - originUs) / 1_000_000) * pps;
      const xPx = snapPixelToDeviceGrid(rawPx, dpr);
      if (major) {
        ticks.push({
          timeUs,
          xPx,
          major: true,
          frameIndex: frame,
          subSecondMajor: frame % nominal !== 0,
          showGridLine: true,
          label: formatPrecisionRulerLabel(timeUs, rate, frame),
        });
      } else {
        ticks.push({
          timeUs,
          xPx,
          major: false,
          frameIndex: frame,
          subSecondMajor: false,
          showGridLine,
        });
      }
    }
    return ticks;
  }

  const { majorUnits, minorUnits, gridMinorUnits } = config;
  const firstIndex = Math.ceil(fromUs / minorUnits);
  const lastIndex = Math.floor(untilUs / minorUnits);
  for (let i = firstIndex; i <= lastIndex; i++) {
    const timeUs = i * minorUnits;
    if (timeUs < originUs || timeUs > maxEndUs) continue;
    const major = timeUs % majorUnits === 0;
    const showGridLine = major || timeUs % gridMinorUnits === 0;
    const rawPx = ((timeUs - originUs) / 1_000_000) * pps;
    const xPx = snapPixelToDeviceGrid(rawPx, dpr);
    if (major) {
      ticks.push({
        timeUs,
        xPx,
        major: true,
        subSecondMajor: timeUs % 1_000_000 !== 0,
        showGridLine: true,
        label: formatPrecisionRulerLabel(timeUs),
      });
    } else {
      ticks.push({
        timeUs,
        xPx,
        major: false,
        subSecondMajor: false,
        showGridLine,
      });
    }
  }

  if (
    leftPx === 0 &&
    originUs <= maxEndUs &&
    (ticks.length === 0 || ticks[0]!.timeUs !== originUs)
  ) {
    const major = originUs % majorUnits === 0;
    const showGridLine = major || originUs % gridMinorUnits === 0;
    ticks.unshift({
      timeUs: originUs,
      xPx: 0,
      major,
      subSecondMajor: major && originUs % 1_000_000 !== 0,
      showGridLine,
      ...(major ? { label: formatPrecisionRulerLabel(originUs) } : {}),
    });
  }

  return ticks;
}

/**
 * Compute shared `[minPps, maxPps]` and `fitPps` zoom bounds for both
 * `TimelinePanel` and `DualLensPanel`.
 */
export function computeTimelineZoomBounds(input: TimelineZoomBoundsInput): TimelineZoomBounds {
  const safeDurationUs = Math.max(
    1,
    Number.isFinite(input.timelineDurationUs) ? input.timelineDurationUs : 1,
  );
  const safeFitDurationUs = Math.max(
    1,
    input.fitContentDurationUs !== undefined && Number.isFinite(input.fitContentDurationUs)
      ? input.fitContentDurationUs
      : safeDurationUs,
  );
  const safeWidthPx = Number.isFinite(input.laneViewportWidthPx) ? input.laneViewportWidthPx : 0;
  const effectiveRate = isValidRational(input.frameRate) ? input.frameRate : DEFAULT_FRAME_RATE;
  const maxPps = Math.max(MIN_ZOOM_FLOOR_PPS, frameZoomLimit(effectiveRate, safeDurationUs));

  const currentPps =
    input.currentPixelsPerSecond !== undefined &&
    Number.isFinite(input.currentPixelsPerSecond) &&
    input.currentPixelsPerSecond > 0
      ? input.currentPixelsPerSecond
      : MIN_PIXELS_PER_SECOND;

  if (safeWidthPx > 0) {
    const fitPps = fitPixelsPerSecond(safeFitDurationUs, safeWidthPx);
    const fullDurationFitPps = fitPixelsPerSecond(safeDurationUs, safeWidthPx);
    const minPps = Math.min(
      maxPps,
      Math.max(
        MIN_ZOOM_FLOOR_PPS,
        Math.min(MIN_PIXELS_PER_SECOND, fitPps, fullDurationFitPps * 0.5),
      ),
    );
    return { minPps, maxPps, fitPps };
  }

  const minPps = Math.min(
    maxPps,
    Math.max(MIN_ZOOM_FLOOR_PPS, Math.min(MIN_PIXELS_PER_SECOND, currentPps)),
  );
  return {
    minPps,
    maxPps,
    fitPps: Math.min(maxPps, Math.max(minPps, currentPps)),
  };
}

/** Map a normalized logarithmic zoom slider value `u ∈ [0, 1]` to `pixelsPerSecond`. */
export function sliderToPixelsPerSecond(u: number, minPps: number, maxPps: number): number {
  const safeMin = Math.max(
    MIN_ZOOM_FLOOR_PPS,
    Number.isFinite(minPps) ? minPps : MIN_ZOOM_FLOOR_PPS,
  );
  const safeMax = Math.max(safeMin, Number.isFinite(maxPps) ? maxPps : safeMin);
  if (safeMax <= safeMin) return safeMin;
  const clampedU = Number.isFinite(u) ? Math.min(1, Math.max(0, u)) : 0;
  if (clampedU === 0) return safeMin;
  if (clampedU === 1) return safeMax;
  return safeMin * Math.pow(safeMax / safeMin, clampedU);
}

/** Map `pixelsPerSecond` into the normalized logarithmic zoom slider domain `[0, 1]`. */
export function pixelsPerSecondToSlider(pps: number, minPps: number, maxPps: number): number {
  const safeMin = Math.max(
    MIN_ZOOM_FLOOR_PPS,
    Number.isFinite(minPps) ? minPps : MIN_ZOOM_FLOOR_PPS,
  );
  const safeMax = Math.max(safeMin, Number.isFinite(maxPps) ? maxPps : safeMin);
  if (safeMax <= safeMin) return 0;
  const clampedPps = Number.isFinite(pps) ? Math.min(safeMax, Math.max(safeMin, pps)) : safeMin;
  if (clampedPps <= safeMin) return 0;
  if (clampedPps >= safeMax) return 1;
  const ratio = Math.log(clampedPps / safeMin) / Math.log(safeMax / safeMin);
  return Math.min(1, Math.max(0, ratio));
}

/** Step zoom exponentially in or out, clamped to `[minPps, maxPps]`. */
export function stepZoomPixelsPerSecond(
  currentPps: number,
  direction: 'in' | 'out',
  minPps: number,
  maxPps: number,
  stepFactor: number = TIMELINE_ZOOM_STEP_FACTOR,
): number {
  const safeMin = Math.max(
    MIN_ZOOM_FLOOR_PPS,
    Number.isFinite(minPps) ? minPps : MIN_ZOOM_FLOOR_PPS,
  );
  const safeMax = Math.max(safeMin, Number.isFinite(maxPps) ? maxPps : safeMin);
  const safeCurrent = Number.isFinite(currentPps) && currentPps > 0 ? currentPps : safeMin;
  const safeFactor =
    Number.isFinite(stepFactor) && stepFactor > 1 ? stepFactor : TIMELINE_ZOOM_STEP_FACTOR;
  const next = direction === 'in' ? safeCurrent * safeFactor : safeCurrent / safeFactor;
  return Math.min(safeMax, Math.max(safeMin, next));
}

/** Normalize WheelEvent `deltaY` across pixel (0), line (1), and page (2) deltaModes. */
export function normalizeWheelDeltaY(deltaY: number, deltaMode = 0): number {
  if (!Number.isFinite(deltaY)) return 0;
  if (deltaMode === 1) return deltaY * 16;
  if (deltaMode === 2) return deltaY * 100;
  return deltaY;
}

/** Convert a wheel/pinch `deltaY` into a smooth clamped exponential zoom multiplier. */
export function wheelDeltaToZoomFactor(deltaY: number, deltaMode = 0): number {
  const normalized = normalizeWheelDeltaY(deltaY, deltaMode);
  const capped = Math.min(WHEEL_DELTA_CLAMP, Math.max(-WHEEL_DELTA_CLAMP, normalized));
  return Math.exp(-capped / WHEEL_ZOOM_SENSITIVITY_DIVISOR);
}

/**
 * Compute post-zoom `scrollLeft` keeping either the pointer cursor (`anchorLaneX`),
 * the visible playhead, or the viewport center pinned at its exact screen X.
 */
export function computeAnchoredZoomScrollLeft(input: AnchoredZoomScrollInput): number {
  const safeScrollLeft = Math.max(
    0,
    Number.isFinite(input.currentScrollLeft) ? input.currentScrollLeft : 0,
  );
  if (
    !Number.isFinite(input.currentPps) ||
    input.currentPps <= 0 ||
    !Number.isFinite(input.nextPps) ||
    input.nextPps <= 0
  ) {
    return safeScrollLeft;
  }

  const safeViewportW = Math.max(
    0,
    Number.isFinite(input.laneViewportWidthPx) ? input.laneViewportWidthPx : 0,
  );

  let anchorX: number;
  if (input.anchorLaneX !== undefined && Number.isFinite(input.anchorLaneX)) {
    anchorX =
      safeViewportW > 0
        ? Math.min(safeViewportW, Math.max(0, input.anchorLaneX))
        : Math.max(0, input.anchorLaneX);
  } else {
    const safePlayheadUs = Math.max(0, Number.isFinite(input.playheadUs) ? input.playheadUs : 0);
    const playheadX = (safePlayheadUs / 1_000_000) * input.currentPps - safeScrollLeft;
    anchorX = playheadX >= 0 && playheadX <= safeViewportW ? playheadX : safeViewportW / 2;
  }

  const nextScrollLeft = ((safeScrollLeft + anchorX) * input.nextPps) / input.currentPps - anchorX;
  return Math.max(0, Number.isFinite(nextScrollLeft) ? nextScrollLeft : 0);
}

/**
 * Compute right-edge runway padding: exact `24px` in auto-fit mode, smoothly
 * expanding up to `min(320, round(laneViewportWidthPx * 0.25))` during manual zoom
 * while keeping total lane width <= `MAX_BOUNDED_LANE_WIDTH_PX`.
 */
export function computeZoomRunwayPaddingPx(input: ZoomRunwayPaddingInput): number {
  const basePadding = Math.max(
    0,
    Math.round(
      input.basePaddingPx !== undefined && Number.isFinite(input.basePaddingPx)
        ? input.basePaddingPx
        : DEFAULT_END_PADDING_PX,
    ),
  );
  const contentWidth = Math.max(
    0,
    input.contentWidthPx !== undefined && Number.isFinite(input.contentWidthPx)
      ? input.contentWidthPx
      : 0,
  );
  const maxAllowed = Math.max(0, MAX_BOUNDED_LANE_WIDTH_PX - contentWidth);

  if (
    input.autoFit ||
    !Number.isFinite(input.laneViewportWidthPx) ||
    input.laneViewportWidthPx <= 0
  ) {
    return Math.min(basePadding, maxAllowed);
  }

  const targetPadding = Math.max(
    basePadding,
    Math.min(MAX_RUNWAY_PADDING_PX, Math.round(input.laneViewportWidthPx * 0.25)),
  );
  const u = pixelsPerSecondToSlider(input.pixelsPerSecond, input.minPps, input.maxPps);
  const progress = Math.min(1, Math.max(0, u / RUNWAY_RAMP_END_U));
  const padded = Math.round(basePadding + (targetPadding - basePadding) * progress);
  return Math.min(padded, maxAllowed);
}
