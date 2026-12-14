import { MAX_PLAYBACK_RATE, MIN_PLAYBACK_RATE } from './model.js';
import { frameIndexAtUs, frameStartUs, rational, type Rational } from './time.js';

const presets = [
  'custom',
  'montage',
  'hero',
  'bullet',
  'flash-in',
  'flash-out',
  'jump-cut',
  'ease-in',
  'ease-out',
  'ease-in-out',
] as const;
export const MAX_SPEED_CURVE_POINTS = 64;
export const MIN_SPEED_CURVE_POINT_SPACING = 1e-6;

export interface SpeedCurvePointV1 {
  /** Original normalized output-time coordinate; the full shape spans 0 through 1. */
  readonly at: number;
  /** Positive velocity magnitude. Source direction is stored separately. */
  readonly speed: number;
  /** Interpolates velocity in multiplier space until the next point. */
  readonly easing: 'smooth' | 'linear' | 'hold';
}

export interface SpeedCurveV1 {
  readonly version: 1;
  readonly presetId?: (typeof presets)[number];
  readonly points: readonly SpeedCurvePointV1[];
  readonly preservePitch: boolean;
}

export interface SpeedCurveSource {
  /** Lower source boundary, inclusive. */
  readonly startUs: number;
  /** Upper source boundary, exclusive, including on reverse. */
  readonly endUs: number;
  readonly mediaDurationUs: number;
  readonly direction: 'forward' | 'reverse';
}

export interface SpeedCurveDomain {
  /** Retained section of the original normalized output domain. */
  readonly start: number;
  readonly end: number;
}

export interface SpeedCurvePlacement {
  readonly curve: SpeedCurveV1;
  readonly source: SpeedCurveSource;
  readonly domain: SpeedCurveDomain;
  readonly durationUs: number;
}

export interface SpeedCurveLimits {
  readonly min: number;
  readonly max: number;
}

const defaultLimits: SpeedCurveLimits = { min: MIN_PLAYBACK_RATE, max: MAX_PLAYBACK_RATE };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Validate an untrusted authoring shape without sorting, clamping or fitting it. */
export function validateSpeedCurveV1(value: unknown): readonly string[] {
  if (!isRecord(value)) return ['curve must be an object'];
  const curve = value;
  const errors: string[] = [];
  if (curve.version !== 1) errors.push('curve version must be 1');
  if (typeof curve.preservePitch !== 'boolean') errors.push('preservePitch must be specified');
  if (curve.presetId !== undefined && !presets.some((preset) => preset === curve.presetId)) {
    errors.push('unrecognized curve preset');
  }
  if (
    !Array.isArray(curve.points) ||
    curve.points.length < 2 ||
    curve.points.length > MAX_SPEED_CURVE_POINTS
  ) {
    return [...errors, `curve must have between 2 and ${MAX_SPEED_CURVE_POINTS} points`];
  }

  const points: readonly unknown[] = curve.points;
  let previous: number | undefined;
  for (const [index, point] of points.entries()) {
    if (!isRecord(point)) {
      errors.push(`invalid point ${index}`);
      continue;
    }
    const { at, speed, easing } = point;
    if (
      typeof at !== 'number' ||
      !Number.isFinite(at) ||
      at < 0 ||
      at > 1 ||
      (previous !== undefined && at - previous < MIN_SPEED_CURVE_POINT_SPACING)
    ) {
      errors.push(
        `point ${index} must be in [0, 1] and span at least ${MIN_SPEED_CURVE_POINT_SPACING} from its predecessor`,
      );
    }
    // Invalid unknown offsets must not enter the next spacing calculation.
    if (typeof at === 'number' && Number.isFinite(at)) previous = at;
    if (
      typeof speed !== 'number' ||
      !Number.isFinite(speed) ||
      speed < MIN_PLAYBACK_RATE ||
      speed > MAX_PLAYBACK_RATE
    ) {
      errors.push(`point ${index} speed must be in [${MIN_PLAYBACK_RATE}, ${MAX_PLAYBACK_RATE}]`);
    }
    if (easing !== 'smooth' && easing !== 'linear' && easing !== 'hold') {
      errors.push(`invalid easing at point ${index}`);
    }
  }
  const first = points[0];
  const last = points.at(-1);
  if (!isRecord(first) || first.at !== 0 || !isRecord(last) || last.at !== 1) {
    errors.push('curve points must span 0 through 1');
  }
  return errors;
}

function ownSpeedCurve(curve: SpeedCurveV1): SpeedCurveV1 {
  return Object.freeze({
    ...curve,
    points: Object.freeze(curve.points.map((point) => Object.freeze({ ...point }))),
  });
}

/** A deliberate point edit becomes custom; pitch and the literal shape are retained. */
export function editSpeedCurvePoints(
  curve: SpeedCurveV1,
  points: readonly SpeedCurvePointV1[],
): SpeedCurveV1 {
  const [originalError] = validateSpeedCurveV1(curve);
  if (originalError !== undefined) throw new RangeError(originalError);
  const edited: SpeedCurveV1 = { ...curve, presetId: 'custom', points };
  const [error] = validateSpeedCurveV1(edited);
  if (error !== undefined) throw new RangeError(error);
  return ownSpeedCurve(edited);
}

interface SpeedCurveSegment {
  readonly start: number;
  readonly end: number;
  readonly from: number;
  readonly to: number;
  readonly delta: number;
  readonly easing: SpeedCurvePointV1['easing'];
  readonly areaBefore: number;
}

type PreparedCurve = {
  readonly segments: readonly SpeedCurveSegment[];
  readonly area: number;
};

function segmentWidth(segment: SpeedCurveSegment): number {
  return segment.end - segment.start;
}

function speed(segment: SpeedCurveSegment, x: number): number {
  if (segment.easing === 'hold') return segment.from;
  const fraction = segment.easing === 'linear' ? x : x * x * (3 - 2 * x);
  return (1 - fraction) * segment.from + fraction * segment.to;
}

function segmentArea(segment: SpeedCurveSegment, x: number): number {
  let easedArea = 0;
  if (segment.easing === 'linear') easedArea = (x * x) / 2;
  if (segment.easing === 'smooth') easedArea = x * x * x * (1 - x / 2);
  return segmentWidth(segment) * (segment.from * x + segment.delta * easedArea);
}

function prepareCurve(curve: SpeedCurveV1): PreparedCurve {
  const [error] = validateSpeedCurveV1(curve);
  if (error !== undefined) throw new RangeError(error);
  let area = 0;
  const segments = curve.points.slice(0, -1).map((left, index): SpeedCurveSegment => {
    const right = curve.points[index + 1]!;
    const segment = {
      start: left.at,
      end: right.at,
      from: left.speed,
      to: right.speed,
      delta: right.speed - left.speed,
      easing: left.easing,
      areaBefore: area,
    };
    area += segmentArea(segment, 1);
    return segment;
  });
  return { segments, area };
}

function areaAt(curve: PreparedCurve, at: number): number {
  if (at === 0) return 0;
  if (at === 1) return curve.area;
  let low = 0;
  let high = curve.segments.length - 1;
  while (low < high) {
    const mid = low + Math.floor((high - low) / 2);
    if (at <= curve.segments[mid]!.end) high = mid;
    else low = mid + 1;
  }
  const segment = curve.segments[low]!;
  return segment.areaBefore + segmentArea(segment, (at - segment.start) / segmentWidth(segment));
}

/** Source-area contribution up to normalized output time `at` at unscaled speed. */
export function integrateSpeedCurveV1(curve: SpeedCurveV1, at: number): number {
  if (!Number.isFinite(at) || at < 0 || at > 1)
    throw new RangeError('output position must be in [0, 1]');
  return areaAt(prepareCurve(curve), at);
}

function integerUs(value: number, label: string, minimum = 0): void {
  if (!Number.isSafeInteger(value) || value < minimum) {
    throw new RangeError(`${label} must be a safe integer of at least ${minimum} microseconds`);
  }
}

/** Validate deserialized placement metadata without replacing its retained domain. */
export function validateSpeedCurvePlacement(value: unknown): readonly string[] {
  if (!isRecord(value)) return ['speed curve placement must be an object'];
  const errors = [...validateSpeedCurveV1(value.curve)];
  const checkUs = (candidate: unknown, label: string, minimum = 0): candidate is number => {
    if (typeof candidate !== 'number' || !Number.isSafeInteger(candidate) || candidate < minimum) {
      errors.push(`${label} must be a safe integer of at least ${minimum} microseconds`);
      return false;
    }
    return true;
  };
  checkUs(value.durationUs, 'output duration', 1);
  const source = value.source;
  if (!isRecord(source)) errors.push('source must be an object');
  else {
    const { startUs, endUs, mediaDurationUs } = source;
    const startValid = checkUs(startUs, 'source start');
    const endValid = checkUs(endUs, 'source end', 1);
    const mediaValid = checkUs(mediaDurationUs, 'media duration', 1);
    if (startValid && endValid && mediaValid && (startUs >= endUs || endUs > mediaDurationUs)) {
      errors.push('source window must be nonempty and inside the verified media');
    }
    if (source.direction !== 'forward' && source.direction !== 'reverse') {
      errors.push('invalid source direction');
    }
  }
  const domain = value.domain;
  if (!isRecord(domain)) errors.push('retained domain must be an object');
  else if (
    typeof domain.start !== 'number' ||
    typeof domain.end !== 'number' ||
    !Number.isFinite(domain.start) ||
    !Number.isFinite(domain.end) ||
    domain.start < 0 ||
    domain.end > 1 ||
    domain.start >= domain.end
  ) {
    errors.push('retained domain must be nonempty and inside [0, 1]');
  }
  return errors;
}

function validatePlacement(placement: SpeedCurvePlacement): void {
  const [error] = validateSpeedCurvePlacement(placement);
  if (error !== undefined) throw new RangeError(error);
}

export function createSpeedCurvePlacement(
  curve: SpeedCurveV1,
  source: SpeedCurveSource,
  durationUs: number,
): SpeedCurvePlacement {
  const [error] = validateSpeedCurveV1(curve);
  if (error !== undefined) throw new RangeError(error);
  const owned = ownSpeedCurve(curve);
  const placement = Object.freeze({
    curve: owned,
    source: Object.freeze({ ...source }),
    durationUs,
    domain: Object.freeze({ start: 0, end: 1 }),
  });
  validatePlacement(placement);
  return placement;
}

/** Remove arithmetic noise at an integer microsecond, never a physical grid step. */
function normalizeDurationRounding(value: number): number {
  const integer = Math.round(value);
  const tolerance = Math.min(1e-4, Math.abs(value) * Number.EPSILON * 32);
  return Math.abs(value - integer) <= tolerance ? integer : value;
}
function domainAt(domain: SpeedCurveDomain, durationUs: number, timeUs: number): number {
  if (timeUs === 0) return domain.start;
  if (timeUs === durationUs) return domain.end;
  return domain.start + (domain.end - domain.start) * (timeUs / durationUs);
}

/** Move either edge on the retained parent polynomial. Signed offsets can re-extend the original curve. */
export function trimSpeedCurve(
  placement: SpeedCurvePlacement,
  startOffsetUs: number,
  endOffsetUs: number,
): SpeedCurvePlacement {
  validatePlacement(placement);
  if (!Number.isSafeInteger(startOffsetUs) || !Number.isSafeInteger(endOffsetUs)) {
    throw new RangeError('trim offsets must use integer microseconds');
  }
  const { domain, durationUs } = placement;
  const width = domain.end - domain.start;
  const originalStartUs = normalizeDurationRounding((-domain.start * durationUs) / width);
  const originalEndUs = normalizeDurationRounding(
    durationUs + ((1 - domain.end) * durationUs) / width,
  );
  const retainedAt = (offset: number) =>
    offset === originalStartUs
      ? 0
      : offset === originalEndUs
        ? 1
        : domainAt(domain, durationUs, offset);
  const result = {
    ...placement,
    durationUs: endOffsetUs - startOffsetUs,
    domain: Object.freeze({ start: retainedAt(startOffsetUs), end: retainedAt(endOffsetUs) }),
  };
  validatePlacement(result);
  return Object.freeze(result);
}

export function splitSpeedCurve(
  placement: SpeedCurvePlacement,
  atUs: number,
): readonly [SpeedCurvePlacement, SpeedCurvePlacement] {
  return [
    trimSpeedCurve(placement, 0, atUs),
    trimSpeedCurve(placement, atUs, placement.durationUs),
  ];
}

interface VelocityBounds {
  readonly min: number;
  readonly max: number;
  /** Max absolute derivative with respect to normalized parent output time. */
  readonly maxDerivative: number;
  readonly singleSegment: boolean;
}

function velocityBounds(curve: PreparedCurve, from: number, to: number): VelocityBounds {
  let min = Infinity;
  let max = -Infinity;
  let maxDerivative = 0;
  let segments = 0;
  for (const segment of curve.segments) {
    const left = Math.max(from, segment.start);
    const right = Math.min(to, segment.end);
    if (left >= right) continue;
    const width = segmentWidth(segment);
    const a = (left - segment.start) / width;
    const b = (right - segment.start) / width;
    const va = speed(segment, a);
    const vb = speed(segment, b);
    min = Math.min(min, va, vb);
    max = Math.max(max, va, vb);
    segments += 1;
    const peak = Math.min(b, Math.max(a, 0.5));
    const derivative =
      segment.easing === 'hold' ? 0 : segment.easing === 'linear' ? 1 : 6 * peak * (1 - peak);
    maxDerivative = Math.max(maxDerivative, (Math.abs(segment.delta) * derivative) / width);
  }
  return { min, max, maxDerivative, singleSegment: segments === 1 };
}

export function prepareSpeedCurvePlacement(placement: SpeedCurvePlacement) {
  validatePlacement(placement);
  const curve = prepareCurve(placement.curve);
  const { durationUs, source } = placement;
  const domain = { ...placement.domain };
  const span = source.endUs - source.startUs;
  const domainWidth = domain.end - domain.start;
  const area = areaAt(curve, domain.end) - areaAt(curve, domain.start);
  const sourceScale = span / curve.area;
  const sourceSpanUs = sourceScale * area;
  if (!Number.isFinite(sourceSpanUs) || sourceSpanUs <= 0) {
    throw new RangeError('retained source span is not representable');
  }
  const outputScale = domainWidth / durationUs;
  const instantaneous = velocityBounds(curve, domain.start, domain.end);
  return {
    durationUs,
    naturalDurationUs: sourceScale * domainWidth,
    velocity: instantaneous,
    velocityScale: sourceScale * outputScale,
    accelerationScale: sourceScale * outputScale * outputScale,
    sourceBounds: { minimum: source.startUs, maximum: source.endUs - 1 },
    direction: source.direction,
    knots: curve.segments
      .map(({ start }) => start)
      .filter((at) => at > domain.start && at < domain.end)
      .map((at) => durationUs * ((at - domain.start) / domainWidth)),
    velocityBetween: (fromUs: number, toUs: number) =>
      velocityBounds(
        curve,
        domainAt(domain, durationUs, fromUs),
        domainAt(domain, durationUs, toUs),
      ),
    progressAtUs: (timeUs: number) =>
      span *
      (areaAt(curve, domainAt(domain, durationUs, Math.min(durationUs, Math.max(0, timeUs)))) /
        curve.area),
  };
}

/** Continuous source boundaries are distinct from playable positions. */
export function createSpeedCurveSampler(placement: SpeedCurvePlacement) {
  const prepared = prepareSpeedCurvePlacement(placement);
  const { minimum, maximum } = prepared.sourceBounds;
  const forward = prepared.direction === 'forward';
  const positionAtUs = (timeUs: number) => {
    const progress = prepared.progressAtUs(timeUs);
    return Math.max(minimum, Math.min(maximum, forward ? minimum + progress : maximum - progress));
  };
  return {
    sourceBoundaryAtUs(timeUs: number): number {
      const progress = prepared.progressAtUs(timeUs);
      return forward ? minimum + progress : maximum + 1 - progress;
    },
    positionAtUs,
    sampleAtUs: (timeUs: number): number => Math.round(positionAtUs(timeUs)),
  };
}

function checkedLimits(limits: SpeedCurveLimits): SpeedCurveLimits {
  if (
    !Number.isFinite(limits.min) ||
    !Number.isFinite(limits.max) ||
    limits.min < MIN_PLAYBACK_RATE ||
    limits.min > limits.max ||
    limits.max > MAX_PLAYBACK_RATE
  ) {
    throw new RangeError('invalid instantaneous speed limits');
  }
  return limits;
}

export function speedCurveDurationBounds(
  placement: SpeedCurvePlacement,
  limits: SpeedCurveLimits = defaultLimits,
) {
  const { min, max } = checkedLimits(limits);
  const compiled = prepareSpeedCurvePlacement(placement);
  const naturalUs = compiled.naturalDurationUs;
  return {
    naturalUs: normalizeDurationRounding(naturalUs),
    minUs: normalizeDurationRounding(naturalUs * (compiled.velocity.max / max)),
    maxUs: normalizeDurationRounding(naturalUs * (compiled.velocity.min / min)),
  };
}

export function stretchSpeedCurve(
  placement: SpeedCurvePlacement,
  durationUs: number,
  limits: SpeedCurveLimits = defaultLimits,
): SpeedCurvePlacement {
  integerUs(durationUs, 'output duration', 1);
  const bounds = speedCurveDurationBounds(placement, limits);
  if (durationUs < bounds.minUs || durationUs > bounds.maxUs) {
    throw new RangeError('output duration would require an illegal instantaneous speed');
  }
  return Object.freeze({ ...placement, durationUs });
}

export interface SpeedCurveGridRequest {
  /** Linked members are mathematical inputs only; callers still own verified membership. */
  readonly members: readonly {
    readonly placement: SpeedCurvePlacement;
    readonly limits?: SpeedCurveLimits;
    readonly available?: { readonly minUs: number; readonly maxUs: number };
  }[];
  readonly frameRate: Rational;
  readonly fixedEdge: 'start' | 'end';
  readonly fixedUs: number;
  /** Available duration from neighbouring clips and the composition's bounds. */
  readonly available: { readonly minUs: number; readonly maxUs: number };
  /** Omit to use the natural duration of the first member. */
  readonly targetDurationUs?: number;
}

export function resolveSpeedCurveGrid(request: SpeedCurveGridRequest) {
  const { members, fixedUs, fixedEdge, available } = request;
  if (members.length === 0) throw new RangeError('at least one speed curve is required');
  if (fixedEdge !== 'start' && fixedEdge !== 'end') throw new RangeError('invalid fixed edge');
  integerUs(fixedUs, 'fixed edge');
  integerUs(available.minUs, 'minimum available duration', 1);
  integerUs(available.maxUs, 'maximum available duration', 1);
  const rate = rational(request.frameRate.num, request.frameRate.den);
  if (BigInt(rate.num) > BigInt(rate.den) * 1_000_000n) {
    throw new RangeError('composition frames are not distinguishable in microseconds');
  }
  const forward = fixedEdge === 'start';
  const fixedFrame = frameIndexAtUs(fixedUs, rate);
  const leftFrame =
    !forward && fixedFrame > 0 && frameStartUs(fixedFrame, rate) === fixedUs
      ? fixedFrame - 1
      : fixedFrame;
  const durationForOneFrame = frameStartUs(leftFrame + 1, rate) - frameStartUs(leftFrame, rate);
  const limit = forward ? Number.MAX_SAFE_INTEGER - fixedUs : fixedUs;
  let minimum = Math.max(available.minUs, durationForOneFrame);
  let maximum = Math.min(available.maxUs, limit);
  let naturalUs: number | undefined;
  for (const member of members) {
    const bounds = speedCurveDurationBounds(member.placement, member.limits);
    naturalUs ??= bounds.naturalUs;
    const space = member.available;
    if (space !== undefined) {
      integerUs(space.minUs, 'member minimum duration', 1);
      integerUs(space.maxUs, 'member maximum duration', 1);
      minimum = Math.max(minimum, space.minUs);
      maximum = Math.min(maximum, space.maxUs);
    }
    minimum = Math.max(minimum, bounds.minUs);
    maximum = Math.min(maximum, bounds.maxUs);
  }
  const minUs = Math.ceil(minimum);
  const maxUs = Math.floor(maximum);
  if (minUs > maxUs) throw new RangeError('no common legal speed curve duration');

  const lower = forward ? fixedUs + minUs : fixedUs - maxUs;
  const upper = forward ? fixedUs + maxUs : fixedUs - minUs;
  const floor = frameIndexAtUs(lower, rate);
  const firstFrame = frameStartUs(floor, rate) === lower ? floor : floor + 1;
  const lastFrame = frameIndexAtUs(upper, rate);
  if (firstFrame > lastFrame)
    throw new RangeError('no composition frame in the legal speed curve interval');

  const target = request.targetDurationUs ?? naturalUs!;
  if (!Number.isFinite(target) || target <= 0) throw new RangeError('invalid requested duration');
  const wanted = forward ? fixedUs + target : fixedUs - target;
  const within = Math.min(upper, Math.max(lower, wanted));
  const nearby = frameIndexAtUs(Math.floor(within), rate);
  const clampFrame = (index: number) => Math.min(lastFrame, Math.max(firstFrame, index));
  const candidates = [
    frameStartUs(clampFrame(nearby), rate),
    frameStartUs(clampFrame(nearby + 1), rate),
  ];
  candidates.sort(
    (a, b) => Math.abs(a - within) - Math.abs(b - within) || (forward ? a - b : b - a),
  );
  const moved = candidates[0]!;
  return {
    startUs: forward ? fixedUs : moved,
    endUs: forward ? moved : fixedUs,
    durationUs: Math.abs(moved - fixedUs),
    minUs,
    maxUs,
  };
}
