import { validateTimeRemap, type TimeRemapKeyframe, type TimeRemapV2 } from './time-remap.js';
import { rational, type Rational } from './time.js';
import {
  prepareSpeedCurvePlacement,
  stretchSpeedCurve,
  type SpeedCurveLimits,
  type SpeedCurvePlacement,
} from './speed-curve.js';

export const MAX_SPEED_CURVE_REMAP_KEYS = 4_096;

export interface SpeedCurveCompileOptions {
  readonly limits?: SpeedCurveLimits;
  /** Verified source rate used to establish a quarter-source-frame budget. */
  readonly sourceFrameRate?: Rational;
  /** Verified PCM rate before DSP. Also reserves integer output-time rounding. */
  readonly audioSampleRate?: number;
  readonly maxKeyframes?: number;
  /** The caller owns the deadline so the compiler needs no ambient clock. */
  readonly timeBudgetExpired?: () => boolean;
}

export interface CompiledSpeedCurve {
  readonly remap: TimeRemapV2;
  readonly effectiveSpeedScale: number;
  readonly errorBudgetUs: number;
  readonly worstCaseErrorUs: number;
}

function errorBudget(options: SpeedCurveCompileOptions): number {
  const visual = options.sourceFrameRate;
  let visualUs = Infinity;
  if (visual !== undefined) {
    const rate = rational(visual.num, visual.den);
    visualUs = (1_000_000 * rate.den) / (4 * rate.num);
  }
  const audio = options.audioSampleRate;
  if (audio !== undefined && (!Number.isSafeInteger(audio) || audio <= 0)) {
    throw new RangeError('audio sample rate must be a positive safe integer');
  }
  const minimum = Math.min(visualUs, audio === undefined ? Infinity : 1_000_000 / audio);
  if (!Number.isFinite(minimum))
    throw new RangeError('a source frame rate or PCM rate is required');
  return minimum;
}

/**
 * Compile deterministic integer TimeRemapV2 keys with an upper bound on the
 * continuous position error, including both key and runtime quantization.
 */
export function compileSpeedCurveRemap(
  placement: SpeedCurvePlacement,
  options: SpeedCurveCompileOptions,
): CompiledSpeedCurve {
  const checkDeadline = () => {
    if (options.timeBudgetExpired?.()) throw new RangeError('speed curve exceeds the time budget');
  };
  checkDeadline();
  const budget = errorBudget(options);
  const maxKeys = options.maxKeyframes ?? MAX_SPEED_CURVE_REMAP_KEYS;
  if (!Number.isSafeInteger(maxKeys) || maxKeys < 2 || maxKeys > MAX_SPEED_CURVE_REMAP_KEYS) {
    throw new RangeError(`remap key budget must be in [2, ${MAX_SPEED_CURVE_REMAP_KEYS}]`);
  }
  stretchSpeedCurve(placement, placement.durationUs, options.limits);
  const prepared = prepareSpeedCurvePlacement(placement);
  const { minimum, maximum } = prepared.sourceBounds;
  const forward = prepared.direction === 'forward';
  const position = (timeUs: number) => {
    const progress = prepared.progressAtUs(timeUs);
    return forward ? minimum + progress : maximum - progress;
  };
  const maxRate = prepared.velocity.max * prepared.velocityScale;
  // Half a microsecond in each title clock conversion: intake can round to
  // integer output microseconds in PCM; the runtime rounds source positions.
  const pcmClockError = options.audioSampleRate === undefined ? 0 : maxRate / 2;
  const numericMargin =
    128 *
    Number.EPSILON *
    Math.max(1, placement.source.mediaDurationUs, placement.durationUs * maxRate);

  // Anchor the last playable microsecond independently of the exclusive end.
  const anchors = new Set([0, placement.durationUs - 1, placement.durationUs]);
  for (const knot of prepared.knots) {
    // TimeRemapV2 cannot store fractional times. Bracket noninteger knots, so
    // interpolation never straddles a knot without being checked explicitly.
    anchors.add(Math.floor(knot));
    anchors.add(Math.ceil(knot));
  }
  if (anchors.size > maxKeys) throw new RangeError('speed curve exceeds the remap key budget');

  const sample = (timeUs: number) => {
    const raw = position(timeUs);
    const bounded = Math.min(maximum, Math.max(minimum, raw));
    return { timeUs, raw, bounded, key: Math.round(bounded) };
  };
  type Sample = ReturnType<typeof sample>;
  const points = [...anchors].sort((a, b) => a - b).map(sample);
  const first = points[0]!;
  const keys: TimeRemapKeyframe[] = [
    { timeUs: first.timeUs, sourceTimeUs: first.key, interpolation: 'linear' },
  ];
  let count = points.length;
  let worstCaseErrorUs = 0;

  const boundedError = (left: Sample, right: Sample): number => {
    const width = right.timeUs - left.timeUs;
    const keyError = Math.max(
      Math.abs(left.key - left.bounded),
      Math.abs(right.key - right.bounded),
    );
    let chordError = 0;
    if (left.bounded !== right.bounded) {
      const local = prepared.velocityBetween(left.timeUs, right.timeUs);
      const velocity = Number.isFinite(local.max) ? local : prepared.velocity;
      const clipped = left.raw !== left.bounded || right.raw !== right.bounded;
      // For a derivative in [a, b], the worst secant error is (b-a)Δt/4.
      // This also bounds a speed step or the last playable sample's clamp.
      const derivativeSpread =
        (velocity.max - (clipped ? 0 : velocity.min)) * prepared.velocityScale;
      chordError = (derivativeSpread * width) / 4;
      if (!clipped && local.singleSegment) {
        // A twice-differentiable segment has secant error at most max|f''|Δt²/8.
        const curvatureError =
          (local.maxDerivative * prepared.accelerationScale * width * width) / 8;
        chordError = Math.min(chordError, curvatureError);
      }
    }
    return chordError + keyError + 0.5 + pcmClockError + numericMargin;
  };

  for (let index = 1; index < points.length; index += 1) {
    const stack: [Sample, Sample][] = [[points[index - 1]!, points[index]!]];
    while (stack.length > 0) {
      checkDeadline();
      const [left, right] = stack.pop()!;
      const error = boundedError(left, right);
      if (error <= budget) {
        worstCaseErrorUs = Math.max(worstCaseErrorUs, error);
        keys.push({ timeUs: right.timeUs, sourceTimeUs: right.key, interpolation: 'linear' });
        continue;
      }
      const mid = left.timeUs + Math.floor((right.timeUs - left.timeUs) / 2);
      if (mid === left.timeUs)
        throw new RangeError('remap cannot meet the error budget at microsecond resolution');
      if (++count > maxKeys) throw new RangeError('speed curve exceeds the remap key budget');
      const middle = sample(mid);
      // The stack is LIFO; emit earlier keys first regardless of subdivision depth.
      stack.push([middle, right], [left, middle]);
    }
  }

  const remap: TimeRemapV2 = { version: 2, direction: prepared.direction, keyframes: keys };
  const [diagnostic] = validateTimeRemap(remap, placement.durationUs);
  if (diagnostic !== undefined) throw new RangeError(`invalid compiled remap: ${diagnostic}`);
  checkDeadline();
  return {
    remap,
    effectiveSpeedScale: prepared.velocityScale,
    errorBudgetUs: budget,
    worstCaseErrorUs,
  };
}
