import {
  canonicalBindingKey,
  colorCurveToSnapshot,
  colorPropertyBinding,
  createIdentityColorGrade,
  findColorPropertyDescriptor,
  HSL_BAND_IDS,
  normalizePropertyAnimations,
  validateJoyProjectV1,
  type AnimationValueV2,
  type ColorAdjustments,
  type ColorCurvePoint,
  type ColorCurves,
  type ColorGradeV2,
  type ColorWheels,
  type EffectParamValue,
  type HslBand,
  type HslBandId,
  type JoyProjectV1,
  type PropertyBindingV2,
} from '@joy-media/project-schema';
import {
  applyPropertyAnimationCommand,
  applyVisualObjectProjectCommand,
  readLegacyPropertyAnimation,
  type PropertyAnimationKey,
} from '@joy-media/property-system';
import { listBuiltinEffects, type EffectDescriptor } from '@joy-media/visual-effects';
import { CommandFailure } from '../utils/project-loader.js';
import {
  mergeColorLut,
  readColorLutKey,
  readColorLutPatch,
  type ColorLutPatch,
} from './appearance-lut.js';

export type EffectParameters = Readonly<Record<string, EffectParamValue>>;
export interface ColorGradePatch {
  readonly adjust?: Partial<ColorAdjustments>;
  readonly wheels?: Partial<{ readonly [K in keyof ColorWheels]: Partial<ColorWheels[K]> }>;
  readonly curves?: Partial<ColorCurves>;
  readonly hsl?: Partial<Record<HslBandId, Partial<Omit<HslBand, 'id'>>>>;
  readonly lut?: ColorLutPatch;
}
export interface ClipEffectParamOperation {
  readonly kind: 'effect.setClipParam';
  readonly clipId: string;
  readonly trackId: string;
  readonly effectInstanceId: string;
  readonly paramKey: string;
  readonly value: EffectParamValue;
}
export type AppearanceKeyframeOperation = (
  | { readonly kind: 'effect.setClipKeyframe' }
  | { readonly kind: 'effect.removeClipKeyframe' }
  | { readonly kind: 'color.setClipKeyframe' }
  | { readonly kind: 'color.removeClipKeyframe' }
) & {
  readonly clipId: string;
  readonly trackId: string;
  readonly propertyId: string;
  readonly effectInstanceId?: string;
  readonly timeUs: number;
  readonly value?: unknown;
};

export interface AppearanceAnimationEdit {
  readonly kind:
    | AppearanceKeyframeOperation['kind']
    | 'effect.setObjectKeyframe'
    | 'effect.removeObjectKeyframe'
    | 'color.setOutputKeyframe'
    | 'color.removeOutputKeyframe';
  readonly timeUs: number;
  readonly value?: unknown;
}

const ADJUST_RANGES: Readonly<Record<keyof ColorAdjustments, readonly [number, number]>> = {
  temperature: [-1, 1],
  tint: [-1, 1],
  exposure: [-4, 4],
  contrast: [-1, 1],
  pivot: [0, 1],
  highlights: [-1, 1],
  shadows: [-1, 1],
  whites: [-1, 1],
  blacks: [-1, 1],
  saturation: [0, 2],
  vibrance: [-1, 1],
  hue: [-180, 180],
};
const HSL_RANGES = {
  hue: [0, 359],
  hueShift: [-180, 180],
  hueWidth: [1, 180],
  softness: [0, 1],
  saturation: [-1, 1],
  luminance: [-1, 1],
} as const;
const WHEEL_RANGES = { r: [-1, 1], g: [-1, 1], b: [-1, 1], master: [-1, 1] } as const;
const WHEELS = ['lift', 'gamma', 'gain', 'offset'] as const;
const CURVES = ['rgb', 'red', 'green', 'blue'] as const;
const own = (value: object, key: string): boolean => Object.hasOwn(value, key);
function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
function fail(code: string, message: string): never {
  throw new CommandFailure(code, message, 2);
}
function finite(value: unknown, min: number, max: number): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= min && value <= max;
}
function boundedRecord(
  value: unknown,
  ranges: Readonly<Record<string, readonly [number, number]>>,
  label: string,
): asserts value is Record<string, number> {
  if (
    !record(value) ||
    Object.keys(value).length === 0 ||
    Object.entries(value).some(
      ([key, number]) => !own(ranges, key) || !finite(number, ranges[key]![0], ranges[key]![1]),
    )
  )
    fail('EDIT_APPEARANCE_PARAMETER_INVALID', label + ' requires known, bounded numeric controls.');
}

/** JSON is data only; the same bounded values are revalidated when a plan is applied. */
export function readAppearanceJson(text: string, label: string): unknown {
  if (text.length > 65536) fail('EDIT_APPEARANCE_PARAMETER_INVALID', label + ' exceeds 64 KiB.');
  try {
    return JSON.parse(text);
  } catch {
    return fail('EDIT_APPEARANCE_PARAMETER_INVALID', label + ' must be valid JSON.');
  }
}

export function appearanceEffectDescriptor(effectId: string): EffectDescriptor {
  const descriptor = listBuiltinEffects().find((entry) => entry.id === effectId);
  if (descriptor === undefined)
    fail(
      'EDIT_EFFECT_UNSUPPORTED',
      'Choose an existing built-in effect from catalog list effects.',
    );
  return descriptor;
}

export function validateEffectParameter(
  effectId: string,
  key: string,
  value: unknown,
): EffectParamValue {
  const parameter = appearanceEffectDescriptor(effectId).params.find((entry) => entry.key === key);
  if (parameter === undefined)
    fail('EDIT_EFFECT_PARAMETER_INVALID', 'The effect has no parameter ' + key + '.');
  let valid = false;
  if (parameter.type === 'number')
    valid = finite(value, parameter.min ?? -Number.MAX_VALUE, parameter.max ?? Number.MAX_VALUE);
  else if (parameter.type === 'enum')
    valid = parameter.options?.some((option) => option.value === value) === true;
  else if (parameter.type === 'boolean') valid = typeof value === 'boolean';
  else if (parameter.type === 'vector2')
    valid =
      Array.isArray(value) &&
      value.length === 2 &&
      value.every((entry) =>
        finite(entry, parameter.min ?? -Number.MAX_VALUE, parameter.max ?? Number.MAX_VALUE),
      );
  else if (parameter.type === 'color')
    valid =
      (typeof value === 'string' &&
        /^#[0-9a-f]{3}(?:[0-9a-f]{3})?(?:[0-9a-f]{2})?$/iu.test(value)) ||
      (Array.isArray(value) &&
        (value.length === 3 || value.length === 4) &&
        value.every((entry) => finite(entry, 0, 1)));
  if (!valid)
    fail(
      'EDIT_EFFECT_PARAMETER_INVALID',
      'Invalid value for ' + effectId + '.' + key + '; consult catalog show effects.',
    );
  return value as EffectParamValue;
}

export function readEffectParameters(effectId: string, value: unknown): EffectParameters {
  const descriptor = appearanceEffectDescriptor(effectId);
  if (!record(value))
    fail('EDIT_EFFECT_PARAMETER_INVALID', 'Effect parameters must be a JSON object.');
  const result: Record<string, EffectParamValue> = Object.fromEntries(
    descriptor.params.map((parameter) => [parameter.key, parameter.defaultValue]),
  );
  for (const [key, entry] of Object.entries(value))
    result[key] = validateEffectParameter(effectId, key, entry);
  return result;
}

export function isEffectValue(value: unknown): value is EffectParamValue {
  return (
    typeof value === 'string' ||
    typeof value === 'boolean' ||
    (typeof value === 'number' && Number.isFinite(value)) ||
    (Array.isArray(value) &&
      value.length >= 2 &&
      value.length <= 4 &&
      value.every((entry) => typeof entry === 'number' && Number.isFinite(entry)))
  );
}

function validateCurve(value: unknown): asserts value is readonly ColorCurvePoint[] {
  if (
    !Array.isArray(value) ||
    value.length < 2 ||
    value.length > 256 ||
    value.some(
      (point, index) =>
        !record(point) ||
        Object.keys(point).length !== 2 ||
        !finite(point.x, 0, 1) ||
        !finite(point.y, 0, 1) ||
        (index > 0 && point.x <= value[index - 1].x),
    )
  )
    fail(
      'EDIT_COLOR_GRADE_RANGE_INVALID',
      'Curves require 2..256 strictly ordered distinct x/y points in [0, 1].',
    );
}

export function readColorGradePatch(value: unknown): ColorGradePatch {
  if (
    !record(value) ||
    Object.keys(value).some((key) => !['adjust', 'wheels', 'curves', 'hsl', 'lut'].includes(key))
  )
    fail('EDIT_COLOR_GRADE_RANGE_INVALID', 'Unknown color grade patch section.');
  if (value.adjust !== undefined) boundedRecord(value.adjust, ADJUST_RANGES, 'Adjust');
  if (value.wheels !== undefined) {
    if (
      !record(value.wheels) ||
      Object.keys(value.wheels).length === 0 ||
      Object.keys(value.wheels).some((key) => !(WHEELS as readonly string[]).includes(key))
    )
      fail('EDIT_COLOR_GRADE_RANGE_INVALID', 'Choose lift, gamma, gain or offset wheels.');
    for (const wheel of Object.values(value.wheels)) boundedRecord(wheel, WHEEL_RANGES, 'Wheel');
  }
  if (value.curves !== undefined) {
    if (
      !record(value.curves) ||
      Object.keys(value.curves).length === 0 ||
      Object.keys(value.curves).some((key) => !(CURVES as readonly string[]).includes(key))
    )
      fail('EDIT_COLOR_GRADE_RANGE_INVALID', 'Choose rgb, red, green or blue curves.');
    for (const curve of Object.values(value.curves)) validateCurve(curve);
  }
  if (value.hsl !== undefined) {
    if (
      !record(value.hsl) ||
      Object.keys(value.hsl).length === 0 ||
      Object.keys(value.hsl).some((key) => !(HSL_BAND_IDS as readonly string[]).includes(key))
    )
      fail('EDIT_COLOR_GRADE_RANGE_INVALID', 'Choose one of the eight named HSL bands.');
    for (const band of Object.values(value.hsl)) boundedRecord(band, HSL_RANGES, 'HSL band');
  }
  if (value.lut !== undefined) readColorLutPatch(value.lut);
  return value as ColorGradePatch;
}

export function colorPatchProperties(patch: ColorGradePatch): readonly string[] {
  return [
    ...Object.keys(patch.adjust ?? {}).map((key) => 'adjust.' + key),
    ...Object.entries(patch.wheels ?? {}).flatMap(([wheel, values]) => [
      ...new Set(
        Object.keys(values).map(
          (key) => 'wheels.' + wheel + '.' + (key === 'master' ? 'master' : 'color'),
        ),
      ),
    ]),
    ...Object.keys(patch.curves ?? {}).map((channel) => 'curves.' + channel),
    ...(patch.lut?.builtIn !== undefined || patch.lut?.assetId !== undefined
      ? ['lut.reference']
      : []),
    ...(patch.lut?.intensity === undefined ? [] : ['lut.intensity']),
    ...Object.entries(patch.hsl ?? {}).flatMap(([band, values]) =>
      Object.keys(values).map((key) => 'hsl.' + band + '.' + key),
    ),
  ];
}

export function assertStaticColorProperties(
  project: JoyProjectV1,
  clipId: string | undefined,
  properties: readonly string[],
): void {
  if (
    Object.values(project.propertyAnimations ?? {}).some(
      (animation) =>
        animation.binding.ownerKind === (clipId === undefined ? 'color-output' : 'color-clip') &&
        animation.binding.ownerId === (clipId ?? 'output') &&
        properties.includes(animation.binding.propertyId),
    )
  )
    fail('EDIT_COLOR_GRADE_ANIMATED', 'Use the color keyframe route for an animated channel.');
}

/** Merge only named controls, retaining unrelated grade, LUT and safety fields. */
export function mergeColorGradePatch(base: ColorGradeV2, input: ColorGradePatch): ColorGradeV2 {
  const patch = readColorGradePatch(input);
  const identity = createIdentityColorGrade();
  const wheels = { ...identity.wheels!, ...base.wheels };
  for (const wheel of WHEELS) {
    if (patch.wheels?.[wheel] !== undefined)
      wheels[wheel] = { ...identity.wheels![wheel], ...wheels[wheel], ...patch.wheels[wheel] };
  }
  if (
    patch.hsl !== undefined &&
    base.hsl?.some((band, index) => band.id !== undefined && band.id !== HSL_BAND_IDS[index])
  )
    fail(
      'EDIT_COLOR_GRADE_SCOPE_MISMATCH',
      'Saved HSL band IDs disagree with their Desktop band positions.',
    );
  return {
    ...base,
    ...(patch.lut === undefined ? {} : { lut: mergeColorLut(base.lut, patch.lut) }),
    ...(patch.adjust === undefined
      ? {}
      : { adjust: { ...identity.adjust!, ...base.adjust, ...patch.adjust } }),
    ...(patch.wheels === undefined ? {} : { wheels }),
    ...(patch.curves === undefined
      ? {}
      : { curves: { ...identity.curves!, ...base.curves, ...patch.curves } }),
    ...(patch.hsl === undefined
      ? {}
      : {
          hsl: HSL_BAND_IDS.map((id, index) => ({
            ...identity.hsl![index]!,
            ...base.hsl?.[index],
            ...patch.hsl![id],
          })),
        }),
  };
}

export function assertAppearanceDocument(project: JoyProjectV1): void {
  const diagnostics = validateJoyProjectV1(project);
  if (diagnostics.length > 0) fail('EDIT_APPEARANCE_DOCUMENT_INVALID', diagnostics[0]!.message);
}

/** Same legacy output-grade conversion used by Desktop Color. */
export function appearanceOutputColorGrade(project: JoyProjectV1): ColorGradeV2 {
  const saved = project.colorGrade;
  if (saved !== undefined && 'version' in saved && saved.version === 2) return saved;
  const identity = createIdentityColorGrade();
  if (saved === undefined) return identity;
  const { lift, gamma, gain, saturation } = saved;
  if (
    typeof lift !== 'number' ||
    typeof gamma !== 'number' ||
    typeof gain !== 'number' ||
    typeof saturation !== 'number' ||
    ![lift, gamma, gain, saturation].every(Number.isFinite)
  )
    fail('EDIT_COLOR_GRADE_INVALID', 'The saved legacy output grade is incomplete or invalid.');
  return {
    ...identity,
    adjust: { ...identity.adjust!, saturation },
    wheels: {
      ...identity.wheels!,
      lift: { ...identity.wheels!.lift, master: lift },
      gamma: { ...identity.wheels!.gamma, master: gamma - 1 },
      gain: { ...identity.wheels!.gain, master: gain - 1 },
    },
    lut: { builtIn: saved.lutId === 'contrast' ? 'clean-contrast' : 'none', intensity: 1 },
  };
}

export function appearanceColorBinding(
  clipId: string | undefined,
  propertyId: string,
): PropertyBindingV2 {
  const descriptor = findColorPropertyDescriptor(propertyId);
  if (descriptor === undefined)
    fail(
      'EDIT_APPEARANCE_CHANNEL_UNSUPPORTED',
      'Choose an existing Color channel from catalog show color.',
    );
  return clipId === undefined
    ? colorPropertyBinding('output', propertyId)
    : colorPropertyBinding('clip', propertyId, clipId);
}

function colorKeyValue(
  project: JoyProjectV1,
  property: string,
  value: unknown,
  timeUs: number,
): PropertyAnimationKey {
  const descriptor = findColorPropertyDescriptor(property);
  if (descriptor === undefined)
    fail('EDIT_APPEARANCE_CHANNEL_UNSUPPORTED', 'Unknown Color channel.');
  if (property === 'lut.reference') {
    readColorLutKey(value, project);
    return { kind: 'string', timeUs, value: value as string };
  }
  if (property.startsWith('curves.')) {
    validateCurve(value);
    return {
      kind: 'curve-snapshot',
      timeUs,
      channels: { [property.slice(7)]: colorCurveToSnapshot(value) },
      interpolation: 'linear',
    };
  }
  if (property.startsWith('wheels.') && property.endsWith('.color')) {
    if (!record(value) || Object.keys(value).sort().join(',') !== 'b,g,r')
      fail('EDIT_APPEARANCE_PARAMETER_INVALID', 'Wheel color keys require r, g and b.');
    boundedRecord(value, WHEEL_RANGES, 'Wheel color');
    return {
      kind: 'color',
      timeUs,
      channels: Object.fromEntries(
        Object.entries(value).map(([key, number]) => [
          key,
          { timeUs, value: number, interpolation: 'linear' },
        ]),
      ),
    };
  }
  const parts = property.split('.');
  if (parts[0] === 'adjust') boundedRecord({ [parts[1]!]: value }, ADJUST_RANGES, 'Adjust key');
  else if (parts[0] === 'wheels') boundedRecord({ [parts[2]!]: value }, WHEEL_RANGES, 'Wheel key');
  else if (parts[0] === 'hsl') boundedRecord({ [parts[2]!]: value }, HSL_RANGES, 'HSL key');
  else if (property === 'lut.intensity' && finite(value, 0, 1)) {
    /* Existing numeric LUT control. */
  } else fail('EDIT_APPEARANCE_CHANNEL_UNSUPPORTED', 'Unsupported Color keyframe channel.');
  if (typeof value !== 'number')
    fail('EDIT_APPEARANCE_PARAMETER_INVALID', 'A numeric key is required.');
  return {
    kind: descriptor.valueKind === 'hue' ? 'hue' : 'scalar',
    keyframe: { timeUs, value, interpolation: 'linear' },
  };
}

function initialAnimation(key: PropertyAnimationKey): AnimationValueV2 {
  if (key.kind === 'scalar' || key.kind === 'angle' || key.kind === 'hue')
    return { kind: key.kind, curve: { keyframes: [key.keyframe] } };
  if (key.kind === 'color' || key.kind === 'vector')
    return {
      kind: key.kind,
      curve: Object.fromEntries(
        Object.entries(key.channels).map(([name, frame]) => [name, { keyframes: [frame] }]),
      ),
    };
  if (key.kind === 'curve-snapshot')
    return {
      kind: key.kind,
      samples: [{ timeUs: key.timeUs, channels: key.channels, interpolation: key.interpolation }],
    };
  if (key.kind === 'boolean' || key.kind === 'string')
    return { kind: key.kind, keys: [{ timeUs: key.timeUs, value: key.value }] };
  return fail('EDIT_APPEARANCE_CHANNEL_UNSUPPORTED', 'Unsupported animation key kind.');
}

export function appearanceKeyTimes(value: AnimationValueV2 | undefined): readonly number[] {
  if (value === undefined) return [];
  if (value.kind === 'scalar' || value.kind === 'hue' || value.kind === 'angle')
    return value.curve.keyframes.map((key) => key.timeUs);
  if (value.kind === 'color' || value.kind === 'vector')
    return [
      ...new Set(
        Object.values(value.curve).flatMap((curve) => curve.keyframes.map((key) => key.timeUs)),
      ),
    ].sort((a, b) => a - b);
  if (value.kind === 'curve-snapshot') return value.samples.map((sample) => sample.timeUs);
  return value.keys.map((key) => key.timeUs);
}

export function readAppearanceAnimation(
  project: JoyProjectV1,
  binding: PropertyBindingV2,
): AnimationValueV2 | undefined {
  const normalized = normalizePropertyAnimations(project.propertyAnimations);
  if (normalized.diagnostics.length > 0)
    fail('EDIT_APPEARANCE_ANIMATION_INVALID', normalized.diagnostics[0]!.message);
  const canonical = normalized.animations[canonicalBindingKey(binding)];
  const legacy = readLegacyPropertyAnimation(project, binding);
  if (canonical !== undefined && legacy !== undefined)
    fail(
      'EDIT_APPEARANCE_ANIMATION_AMBIGUOUS',
      'Both canonical and legacy animation claim this channel.',
    );
  return (
    canonical?.value ?? (legacy === undefined ? undefined : { kind: 'scalar', curve: legacy.curve })
  );
}

export function compileAppearanceKeyframe(
  project: JoyProjectV1,
  binding: PropertyBindingV2,
  operation: AppearanceAnimationEdit,
  effectId?: string,
): JoyProjectV1 {
  const current = readAppearanceAnimation(project, binding);
  try {
    if (
      operation.kind === 'effect.removeClipKeyframe' ||
      operation.kind === 'color.removeClipKeyframe' ||
      operation.kind === 'effect.removeObjectKeyframe' ||
      operation.kind === 'color.removeOutputKeyframe'
    ) {
      if (!appearanceKeyTimes(current).includes(operation.timeUs))
        fail('EDIT_APPEARANCE_KEYFRAME_NOT_FOUND', 'No key exists at that exact saved time.');
      return applyPropertyAnimationCommand(project, {
        type: 'propertyAnimation.removeKey',
        payload: { binding, timeUs: operation.timeUs },
      }).project;
    }
    const key: PropertyAnimationKey =
      effectId === undefined
        ? colorKeyValue(project, binding.propertyId, operation.value, operation.timeUs)
        : {
            kind: 'scalar',
            keyframe: {
              timeUs: operation.timeUs,
              value: validateEffectParameter(
                effectId,
                binding.propertyId,
                operation.value,
              ) as number,
              interpolation: 'linear',
            },
          };
    // Effect sampling iterates saved numeric parameters. Seed a missing addressed
    // parameter from its descriptor so the reviewed key is actually evaluated.
    let preparedProject = project;
    if (effectId !== undefined) {
      const owner = Object.values(project.visualObjects).find((object) =>
        object.effects?.some((effect) => effect.id === binding.ownerId),
      );
      const effect = owner?.effects?.find((effect) => effect.id === binding.ownerId);
      if (owner === undefined || effect === undefined)
        fail('EDIT_APPEARANCE_TARGET_MISSING', 'The effect key has no saved owner.');
      const savedValue = effect.params[binding.propertyId];
      if (savedValue === undefined) {
        const parameter = appearanceEffectDescriptor(effectId).params.find(
          (value) => value.key === binding.propertyId,
        )!;
        preparedProject = applyVisualObjectProjectCommand(project, {
          type: 'effect.setParam',
          payload: {
            objectId: owner.id,
            effectInstanceId: effect.id,
            paramKey: binding.propertyId,
            value: validateEffectParameter(effectId, binding.propertyId, parameter.defaultValue),
          },
        }).project;
      } else validateEffectParameter(effectId, binding.propertyId, savedValue);
    }
    // Preview/export evaluates Color keys only when their durable grade exists.
    // Seed missing neutral sections in the same reviewable transaction.
    const animationProject =
      binding.ownerKind !== 'color-clip' && binding.ownerKind !== 'color-output'
        ? preparedProject
        : (() => {
            const identity = createIdentityColorGrade();
            const base =
              binding.ownerKind === 'color-output'
                ? appearanceOutputColorGrade(project)
                : (project.clipColorGrades?.[binding.ownerId] ?? identity);
            if (
              binding.propertyId.startsWith('hsl.') &&
              base.hsl?.some(
                (band, index) => band.id !== undefined && band.id !== HSL_BAND_IDS[index],
              )
            )
              return fail(
                'EDIT_COLOR_GRADE_SCOPE_MISMATCH',
                'Saved HSL IDs disagree with their Desktop positions.',
              );
            const grade: ColorGradeV2 = {
              ...base,
              ...(binding.propertyId.startsWith('curves.') && base.curves === undefined
                ? { curves: identity.curves! }
                : {}),
              ...(binding.propertyId.startsWith('hsl.')
                ? {
                    hsl: HSL_BAND_IDS.map((_id, index) => ({
                      ...identity.hsl![index]!,
                      ...base.hsl?.[index],
                    })),
                  }
                : {}),
              ...(binding.propertyId.startsWith('lut.') && base.lut === undefined
                ? { lut: identity.lut! }
                : {}),
            };
            return applyVisualObjectProjectCommand(project, {
              type: 'color.setGrade',
              payload: {
                target:
                  binding.ownerKind === 'color-output'
                    ? { scope: 'output' }
                    : { scope: 'clip', clipId: binding.ownerId },
                grade,
              },
            }).project;
          })();
    const next = applyPropertyAnimationCommand(
      animationProject,
      current === undefined
        ? {
            type: 'propertyAnimation.replace',
            payload: { binding, value: initialAnimation(key) },
          }
        : { type: 'propertyAnimation.setKey', payload: { binding, key } },
    ).project;
    assertAppearanceDocument(next);
    return next;
  } catch (error) {
    if (error instanceof CommandFailure) throw error;
    return fail(
      'EDIT_APPEARANCE_ANIMATION_INVALID',
      error instanceof Error ? error.message : 'The shared animation command refused this edit.',
    );
  }
}
