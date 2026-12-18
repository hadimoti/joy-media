import { sampleTimeRemap, validateTimeRemap, type TimeRemapV2 } from './time-remap.js';
import {
  createSpeedCurvePlacement,
  MAX_SPEED_CURVE_POINTS,
  prepareSpeedCurvePlacement,
  speedCurveDurationBounds,
  type SpeedCurvePlacement,
  type SpeedCurvePointV1,
} from './speed-curve.js';
import { compileSpeedCurveRemap, type SpeedCurveCompileOptions } from './speed-curve-remap.js';

function refusal(stage: 'legacy' | 'placement' | 'compile', reason: string) {
  return { ok: false, stage, reason } as const;
}

/** One source of truth for a proposed edit. No project/session or rendering state. */
export function resolveSpeedCurveEdit(
  input: SpeedCurvePlacement,
  options: SpeedCurveCompileOptions,
) {
  let stage: 'placement' | 'compile' = 'placement';
  try {
    const bounds = speedCurveDurationBounds(input, options.limits);
    const full = createSpeedCurvePlacement(input.curve, input.source, input.durationUs);
    const placement = Object.freeze({ ...full, domain: Object.freeze({ ...input.domain }) });
    const prepared = prepareSpeedCurvePlacement(placement);
    stage = 'compile';
    const compiled = compileSpeedCurveRemap(placement, options);
    const scale = compiled.effectiveSpeedScale;
    return {
      ok: true,
      placement,
      ...compiled,
      bounds,
      effectiveSpeed: { min: prepared.velocity.min * scale, max: prepared.velocity.max * scale },
    } as const;
  } catch (error) {
    if (!(error instanceof RangeError)) throw error;
    return refusal(stage, error.message);
  }
}

/** Explicit preview only. A linear position segment is a held positive velocity. */
export function previewLegacySpeedCurve(
  remap: TimeRemapV2,
  request: {
    readonly durationUs: number;
    readonly mediaDurationUs: number;
    readonly previousPreservePitch: boolean;
    readonly preservePitch: boolean;
  },
  options: SpeedCurveCompileOptions,
) {
  const { durationUs, mediaDurationUs, previousPreservePitch, preservePitch } = request;
  if (
    !Number.isSafeInteger(durationUs) ||
    durationUs < 1 ||
    !Number.isSafeInteger(mediaDurationUs) ||
    mediaDurationUs < 1 ||
    typeof previousPreservePitch !== 'boolean' ||
    typeof preservePitch !== 'boolean' ||
    (remap.direction !== 'forward' && remap.direction !== 'reverse')
  )
    return refusal('legacy', 'Invalid source timing, pitch or direction');
  const keys = remap.keyframes;
  if (keys.length > MAX_SPEED_CURVE_POINTS)
    return refusal('legacy', 'Position map exceeds the speed point budget');
  if (keys.some((k) => k.interpolation !== 'hold' && k.interpolation !== 'linear'))
    return refusal('legacy', 'Unknown interpolation');
  const [problem] = validateTimeRemap(remap, durationUs);
  if (problem) return refusal('legacy', problem);
  const first = keys[0]!,
    last = keys.at(-1)!;
  if (last.timeUs !== durationUs)
    return refusal('legacy', 'A frozen tail requires the original position map');
  const points: SpeedCurvePointV1[] = [];
  for (let i = 0; i < keys.length - 1; i++) {
    const left = keys[i]!,
      right = keys[i + 1]!;
    if (left.interpolation !== 'linear' || left.sourceTimeUs === right.sourceTimeUs)
      return refusal('legacy', 'Position holds, jumps and flat spans require the original map');
    const speed = Math.abs(right.sourceTimeUs - left.sourceTimeUs) / (right.timeUs - left.timeUs);
    points.push({ at: left.timeUs / durationUs, speed, easing: 'hold' });
  }
  points.push({ ...points.at(-1)!, at: 1 });
  // Reverse starts on the last playable microsecond, one below its exclusive boundary.
  const forward = remap.direction === 'forward';
  const startUs = forward ? first.sourceTimeUs : last.sourceTimeUs + 1;
  const endUs = forward ? last.sourceTimeUs : first.sourceTimeUs + 1;
  let placement: SpeedCurvePlacement;
  try {
    placement = createSpeedCurvePlacement(
      { version: 1, presetId: 'custom', preservePitch, points },
      { startUs, endUs, mediaDurationUs, direction: remap.direction },
      durationUs,
    );
  } catch (error) {
    if (!(error instanceof RangeError)) throw error;
    return refusal('legacy', error.message);
  }
  const result = resolveSpeedCurveEdit(placement, options);
  if (!result.ok) return result;
  // Every original knot must survive. Splitting a chord at a rounded source
  // position can move interior samples even if all rounded endpoints agree.
  const compiledTimes = new Set(result.remap.keyframes.map((k) => k.timeUs));
  if (keys.some((k) => !compiledTimes.has(k.timeUs)))
    return refusal('legacy', 'A position knot is not representable');
  let right = 1;
  for (const key of result.remap.keyframes) {
    if (key.timeUs === durationUs) break;
    while (keys[right]!.timeUs < key.timeUs) right++;
    const a = keys[right - 1]!,
      b = keys[right]!;
    if (
      BigInt(key.sourceTimeUs - a.sourceTimeUs) * BigInt(b.timeUs - a.timeUs) !==
      BigInt(b.sourceTimeUs - a.sourceTimeUs) * BigInt(key.timeUs - a.timeUs)
    )
      return refusal('legacy', 'Conversion would move playable samples between position keys');
  }
  const boundaries = [...compiledTimes];
  const samples = boundaries.map((timeUs) => ({
    timeUs,
    before: sampleTimeRemap(remap, timeUs),
    after: sampleTimeRemap(result.remap, timeUs),
  }));
  const playable = { first: samples[0]!, last: samples.at(-2)! };
  return {
    ...result,
    diff: {
      source: placement.source,
      playable,
      exclusive: samples.at(-1)!,
      direction: { before: remap.direction, after: placement.source.direction },
      preservePitch: { before: previousPreservePitch, after: preservePitch },
      samples,
    },
  } as const;
}
