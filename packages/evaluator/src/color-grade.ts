/**
 * Universal Color-grade evaluation. This is deliberately pure: the same
 * resolved V2 grade can be consumed by the Program monitor and browser export
 * without either path mutating project state.
 */
import { sampleAnimationValue } from '@joy-media/motion-core';
import {
  canonicalBindingKey,
  colorCurveFromSnapshot,
  colorPropertyBinding,
  decodeColorLutReference,
  HSL_BAND_IDS,
  IDENTITY_COLOR_ADJUSTMENTS,
  IDENTITY_COLOR_WHEELS,
  IDENTITY_HSL_BANDS,
  type ColorGradeV2,
  type ColorCurves,
  type ColorPropertyScopeV2,
  type HslBand,
  type NormalizedPropertyAnimationsV2,
  type ColorWheels,
} from '@joy-media/project-schema';
import type { PropertyAnimationTimeContext } from './property-time-domain.js';
import { resolvePropertyAnimationTime } from './property-time-domain.js';

export interface ColorGradeEvaluationTarget {
  readonly scope: ColorPropertyScopeV2;
  /** Required only for the Clip target. */
  readonly clipId?: string;
}

export interface ColorGradeEvaluationOptions {
  /**
   * Resolves custom LUT integrity/preload state. Omitted means animated LUT
   * reference keys are not applied, which is safer than guessing a look.
   */
  readonly isLutReferenceAvailable?: (
    reference: ReturnType<typeof decodeColorLutReference>,
  ) => boolean;
}

/**
 * Samples the continuous WP34 Color controls at an explicit time domain.
 * Curves are sampled through bounded snapshot tables; LUT reference changes
 * remain static until their dependency-gated hold-key packet.
 */
export function evaluateColorGradeAtTime(
  grade: ColorGradeV2,
  animations: NormalizedPropertyAnimationsV2 | undefined,
  target: ColorGradeEvaluationTarget,
  time: PropertyAnimationTimeContext,
  options: ColorGradeEvaluationOptions = {},
): ColorGradeV2 {
  const binding = (propertyId: string) =>
    colorPropertyBinding(target.scope, propertyId, target.clipId);
  const sampleNumber = (propertyId: string, fallback: number): number => {
    const animation = animations?.[canonicalBindingKey(binding(propertyId))];
    if (animation === undefined) return fallback;
    const resolved = resolvePropertyAnimationTime(animation.binding.timeDomain, time);
    // Older Color documents encoded signed HSL displacement as circular hue.
    // Sample those stored signed values numerically without rewriting the document.
    // In particular +180 and -180 differ after the band weight is applied.
    const sampledValue =
      animation.value.kind === 'hue' &&
      propertyId.startsWith('hsl.') &&
      propertyId.endsWith('.hueShift')
        ? { kind: 'scalar' as const, curve: animation.value.curve }
        : animation.value;
    const value = sampleAnimationValue(sampledValue, resolved.timeUs);
    return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
  };
  const sampleColor = (
    propertyId: string,
    fallback: Readonly<Record<'r' | 'g' | 'b', number>>,
  ): Readonly<Record<'r' | 'g' | 'b', number>> => {
    const animation = animations?.[canonicalBindingKey(binding(propertyId))];
    if (animation === undefined) return fallback;
    const resolved = resolvePropertyAnimationTime(animation.binding.timeDomain, time);
    const value = sampleAnimationValue(animation.value, resolved.timeUs);
    if (
      typeof value !== 'object' ||
      value === null ||
      Array.isArray(value) ||
      !['r', 'g', 'b'].every((channel) => Number.isFinite(value[channel]))
    )
      return fallback;
    return { r: value.r as number, g: value.g as number, b: value.b as number };
  };

  const staticAdjust = { ...IDENTITY_COLOR_ADJUSTMENTS, ...(grade.adjust ?? {}) };
  const adjust = {
    ...staticAdjust,
    ...Object.fromEntries(
      Object.entries(staticAdjust).map(([key, value]) => [
        key,
        sampleNumber(`adjust.${key}`, value),
      ]),
    ),
  };
  const staticWheels = { ...IDENTITY_COLOR_WHEELS, ...(grade.wheels ?? {}) };
  const wheel = (name: keyof ColorWheels) => {
    const staticWheel = staticWheels[name];
    const color = sampleColor(`wheels.${name}.color`, staticWheel);
    return {
      ...staticWheel,
      ...color,
      master: sampleNumber(`wheels.${name}.master`, staticWheel.master),
    };
  };
  const wheels: ColorWheels = {
    lift: wheel('lift'),
    gamma: wheel('gamma'),
    gain: wheel('gain'),
    offset: wheel('offset'),
  };

  const staticBands = grade.hsl ?? IDENTITY_HSL_BANDS;
  const hsl = staticBands.map((band, index) => {
    const id = band.id ?? HSL_BAND_IDS[index]!;
    const property = (
      key: keyof Pick<
        HslBand,
        'hue' | 'hueShift' | 'hueWidth' | 'softness' | 'saturation' | 'luminance'
      >,
    ) => sampleNumber(`hsl.${id}.${key}`, band[key] ?? 0);
    return {
      id,
      hue: property('hue'),
      hueShift: property('hueShift'),
      hueWidth: property('hueWidth'),
      softness: property('softness'),
      saturation: property('saturation'),
      luminance: property('luminance'),
    };
  });
  const staticLut =
    grade.lut === undefined
      ? undefined
      : { ...grade.lut, intensity: sampleNumber('lut.intensity', grade.lut.intensity) };
  const lutReferenceAnimation = animations?.[canonicalBindingKey(binding('lut.reference'))];
  const lut =
    lutReferenceAnimation?.value.kind !== 'string'
      ? staticLut
      : (() => {
          const resolved = resolvePropertyAnimationTime(
            lutReferenceAnimation.binding.timeDomain,
            time,
          );
          const sampled = sampleAnimationValue(lutReferenceAnimation.value, resolved.timeUs);
          const reference =
            typeof sampled === 'string' ? decodeColorLutReference(sampled) : undefined;
          if (reference === undefined || options.isLutReferenceAvailable?.(reference) !== true)
            return staticLut;
          return { ...reference, intensity: staticLut?.intensity ?? 1 };
        })();
  const staticCurves = grade.curves;
  const curves =
    staticCurves === undefined
      ? undefined
      : (Object.fromEntries(
          (['rgb', 'red', 'green', 'blue'] as const).map((channel) => {
            const animation = animations?.[canonicalBindingKey(binding(`curves.${channel}`))];
            if (animation?.value.kind !== 'curve-snapshot')
              return [channel, staticCurves[channel]] as const;
            const resolved = resolvePropertyAnimationTime(animation.binding.timeDomain, time);
            const sampled = sampleAnimationValue(animation.value, resolved.timeUs);
            const snapshot =
              typeof sampled === 'object' && sampled !== null && !Array.isArray(sampled)
                ? sampled[channel]
                : undefined;
            return [channel, curveFromSnapshotOrStatic(snapshot, staticCurves[channel])] as const;
          }),
        ) as unknown as ColorCurves);

  return {
    ...grade,
    adjust,
    wheels,
    hsl,
    ...(curves === undefined ? {} : { curves }),
    ...(lut === undefined ? {} : { lut }),
  };
}

function curveFromSnapshotOrStatic(
  snapshot: unknown,
  fallback: ColorCurves['rgb'],
): ColorCurves['rgb'] {
  if (!Array.isArray(snapshot)) return fallback;
  try {
    return colorCurveFromSnapshot(snapshot);
  } catch {
    // Persisted data can predate the fixed Color snapshot contract. Fallback
    // preserves an accurate static grade instead of letting malformed motion
    // data make monitor/export disagree.
    return fallback;
  }
}
