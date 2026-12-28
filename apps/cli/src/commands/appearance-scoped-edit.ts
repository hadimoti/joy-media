import type { ProjectDocumentBundle } from '@joy-media/project-persistence';
import type { ProjectHead } from '@joy-media/project-persistence/desktop';
import {
  type EffectInstanceV1,
  type EffectParamValue,
  type PropertyBindingV2,
} from '@joy-media/project-schema';
import { applyVisualObjectProjectCommand } from '@joy-media/property-system';
import type { CliFlags } from '../cli.js';
import { CommandFailure } from '../utils/project-loader.js';
import {
  appearanceColorBinding,
  appearanceEffectDescriptor,
  appearanceOutputColorGrade,
  assertAppearanceDocument,
  assertStaticColorProperties,
  colorPatchProperties,
  compileAppearanceKeyframe,
  isEffectValue,
  mergeColorGradePatch,
  readAppearanceJson,
  readColorGradePatch,
  readEffectParameters,
  validateEffectParameter,
  type ColorGradePatch,
  type EffectParameters,
} from './appearance-edit.js';
import { assertColorLutReference } from './appearance-lut.js';
import {
  assertOutputAppearanceTarget,
  appearanceOutputEndUs,
  compileAdjustmentLayer,
  readAdjustmentLayerOperation,
  resolveObjectAppearanceTarget,
  type AdjustmentLayerOperation,
  type ObjectAppearanceTarget,
} from './appearance-target.js';

type ObjectTarget = ObjectAppearanceTarget;
type ObjectEffectKey = (
  { readonly kind: 'effect.setObjectKeyframe' } | { readonly kind: 'effect.removeObjectKeyframe' }
) &
  ObjectTarget & {
    readonly effectInstanceId: string;
    readonly propertyId: string;
    readonly timeUs: number;
    readonly value?: unknown;
  };
type OutputColorKey = (
  { readonly kind: 'color.setOutputKeyframe' } | { readonly kind: 'color.removeOutputKeyframe' }
) & { readonly propertyId: string; readonly timeUs: number; readonly value?: unknown };
type ObjectEffectOperation =
  | ({
      readonly kind: 'effect.addObject';
      readonly effectId: string;
      readonly params: EffectParameters;
    } & ObjectTarget)
  | ({
      readonly kind: 'effect.setObjectParam';
      readonly effectInstanceId: string;
      readonly paramKey: string;
      readonly value: EffectParamValue;
    } & ObjectTarget)
  | ({ readonly kind: 'effect.removeObject'; readonly effectInstanceId: string } & ObjectTarget)
  | ({
      readonly kind: 'effect.reorderObject';
      readonly effectInstanceId: string;
      readonly index: number;
    } & ObjectTarget)
  | ({
      readonly kind: 'effect.setObjectEnabled';
      readonly effectInstanceId: string;
      readonly enabled: boolean;
    } & ObjectTarget)
  | ObjectEffectKey;
export type ScopedAppearanceOperation =
  | ObjectEffectOperation
  | OutputColorKey
  | AdjustmentLayerOperation
  | (ColorGradePatch & { readonly kind: 'color.setOutputGrade'; readonly enabled?: boolean });

const KINDS = new Set([
  'effect.addObject',
  'effect.setObjectParam',
  'effect.removeObject',
  'effect.reorderObject',
  'effect.setObjectEnabled',
  'effect.setObjectKeyframe',
  'effect.removeObjectKeyframe',
  'color.setOutputGrade',
  'color.setOutputKeyframe',
  'color.removeOutputKeyframe',
  'adjustment.addLayer',
  'adjustment.setTarget',
]);
const PATCH_SECTIONS = ['adjust', 'wheels', 'curves', 'hsl', 'lut'] as const;
const ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/u;
const id = (value: unknown): value is string => typeof value === 'string' && ID.test(value);
const record = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
function fail(code: string, message: string): never {
  throw new CommandFailure(code, message, 2);
}
function exact(value: Record<string, unknown>, keys: readonly string[]): boolean {
  return Object.keys(value).every((key) => keys.includes(key));
}
function time(value: unknown): value is number {
  return (
    typeof value === 'number' &&
    Number.isSafeInteger(value) &&
    value >= 0 &&
    value <= 86_400_000_000
  );
}
export function isScopedAppearanceOperation(operation: {
  readonly kind: string;
}): operation is ScopedAppearanceOperation {
  return KINDS.has(operation.kind);
}
export function isScopedAppearanceKind(kind: unknown): boolean {
  return typeof kind === 'string' && KINDS.has(kind);
}

/** Strict plan decoding; unknown fields cannot silently become a different reviewed operation. */
export function readScopedAppearanceOperation(
  value: unknown,
  onDetail?: (message: string) => void,
): ScopedAppearanceOperation | undefined {
  if (!record(value) || !isScopedAppearanceKind(value.kind)) return undefined;
  try {
    const kind = value.kind;
    if (kind === 'adjustment.addLayer' || kind === 'adjustment.setTarget')
      return readAdjustmentLayerOperation(value);
    if (kind === 'color.setOutputGrade') {
      if (
        !exact(value, ['kind', 'enabled', ...PATCH_SECTIONS]) ||
        (value.enabled !== undefined && typeof value.enabled !== 'boolean')
      )
        return undefined;
      const patch = readColorGradePatch(
        Object.fromEntries(
          PATCH_SECTIONS.filter((key) => value[key] !== undefined).map((key) => [key, value[key]]),
        ),
      );
      if (value.enabled === undefined && Object.keys(patch).length === 0) return undefined;
      return {
        kind,
        ...patch,
        ...(value.enabled === undefined ? {} : { enabled: value.enabled as boolean }),
      };
    }
    if (kind === 'color.setOutputKeyframe' || kind === 'color.removeOutputKeyframe') {
      const set = kind === 'color.setOutputKeyframe';
      if (
        !exact(value, ['kind', 'propertyId', 'timeUs', ...(set ? ['value'] : [])]) ||
        !id(value.propertyId) ||
        !time(value.timeUs) ||
        (set && !Object.hasOwn(value, 'value'))
      )
        return undefined;
      appearanceColorBinding(undefined, value.propertyId);
      return {
        kind,
        propertyId: value.propertyId,
        timeUs: value.timeUs,
        ...(set ? { value: value.value } : {}),
      };
    }
    if (!id(value.objectId) || (value.compositionId !== undefined && !id(value.compositionId)))
      return undefined;
    const target = {
      objectId: value.objectId,
      ...(value.compositionId === undefined
        ? {}
        : { compositionId: value.compositionId as string }),
    };
    const keys = ['kind', 'objectId', 'compositionId'];
    if (kind === 'effect.addObject') {
      if (
        !exact(value, [...keys, 'effectId', 'params']) ||
        !id(value.effectId) ||
        !Object.hasOwn(value, 'params')
      )
        return undefined;
      return {
        kind,
        ...target,
        effectId: value.effectId,
        params: readEffectParameters(value.effectId, value.params),
      };
    }
    if (!id(value.effectInstanceId)) return undefined;
    const selected = { ...target, effectInstanceId: value.effectInstanceId };
    keys.push('effectInstanceId');
    if (kind === 'effect.removeObject' && exact(value, keys)) return { kind, ...selected };
    if (
      kind === 'effect.setObjectEnabled' &&
      exact(value, [...keys, 'enabled']) &&
      typeof value.enabled === 'boolean'
    )
      return { kind, ...selected, enabled: value.enabled };
    if (
      kind === 'effect.reorderObject' &&
      exact(value, [...keys, 'index']) &&
      typeof value.index === 'number' &&
      Number.isSafeInteger(value.index) &&
      value.index >= 0
    )
      return { kind, ...selected, index: value.index };
    if (
      kind === 'effect.setObjectParam' &&
      exact(value, [...keys, 'paramKey', 'value']) &&
      id(value.paramKey) &&
      isEffectValue(value.value)
    )
      return { kind, ...selected, paramKey: value.paramKey, value: value.value };
    if (kind === 'effect.setObjectKeyframe' || kind === 'effect.removeObjectKeyframe') {
      const set = kind === 'effect.setObjectKeyframe';
      if (
        !exact(value, [...keys, 'propertyId', 'timeUs', ...(set ? ['value'] : [])]) ||
        !id(value.propertyId) ||
        !time(value.timeUs) ||
        (set && !Object.hasOwn(value, 'value'))
      )
        return undefined;
      return {
        kind,
        ...selected,
        propertyId: value.propertyId,
        timeUs: value.timeUs,
        ...(set ? { value: value.value } : {}),
      };
    }
  } catch (error) {
    if (error instanceof CommandFailure && error.message) onDetail?.(error.message);
    return undefined;
  }
  return undefined;
}

export function parseScopedAppearanceOperation(
  args: readonly string[],
  flags: CliFlags,
): ScopedAppearanceOperation | undefined {
  const kind = args[1];
  if (!isScopedAppearanceKind(kind)) return undefined;
  if (args.length !== 2)
    fail('EDIT_APPEARANCE_ARGUMENT_INVALID', 'This appearance operation accepts named flags only.');
  const allowed: Readonly<Record<string, readonly string[]>> = {
    'effect.addObject': ['object', 'composition', 'effect', 'params'],
    'effect.setObjectParam': ['object', 'composition', 'effectInstance', 'param', 'paramValue'],
    'effect.removeObject': ['object', 'composition', 'effectInstance'],
    'effect.reorderObject': ['object', 'composition', 'effectInstance', 'index'],
    'effect.setObjectEnabled': ['object', 'composition', 'effectInstance', 'enabled'],
    'effect.setObjectKeyframe': [
      'object',
      'composition',
      'effectInstance',
      'param',
      'at',
      'paramValue',
    ],
    'effect.removeObjectKeyframe': ['object', 'composition', 'effectInstance', 'param', 'at'],
    'color.setOutputGrade': [...PATCH_SECTIONS, 'enabled'],
    'color.setOutputKeyframe': ['property', 'at', 'paramValue'],
    'color.removeOutputKeyframe': ['property', 'at'],
    'adjustment.addLayer': ['clip', 'track', 'composition'],
    'adjustment.setTarget': ['object', 'clip', 'track', 'composition'],
  };
  const appearanceFlags = [
    'object',
    'composition',
    'clip',
    'track',
    'scope',
    'effect',
    'params',
    'effectInstance',
    'param',
    'paramValue',
    'property',
    'at',
    'enabled',
    'index',
    'amount',
    'lift',
    'gamma',
    'gain',
    'saturation',
    'start',
    'duration',
    'end',
    ...PATCH_SECTIONS,
  ] as const;
  if (appearanceFlags.some((key) => flags[key] !== undefined && !allowed[kind!]!.includes(key)))
    fail(
      'EDIT_APPEARANCE_ARGUMENT_INVALID',
      'This appearance operation does not accept one of the supplied target or control flags.',
    );
  const composition = flags.composition === undefined ? {} : { compositionId: flags.composition };
  let value: Record<string, unknown> = { kind };
  if (kind === 'adjustment.addLayer' || kind === 'adjustment.setTarget') {
    value = {
      kind,
      ...composition,
      targetClipId: flags.clip,
      trackId: flags.track,
      ...(kind === 'adjustment.setTarget' ? { objectId: flags.object } : {}),
    };
  } else if (kind === 'color.setOutputGrade') {
    if (
      flags.clip !== undefined ||
      flags.track !== undefined ||
      flags.object !== undefined ||
      flags.composition !== undefined
    )
      fail('EDIT_APPEARANCE_ARGUMENT_INVALID', 'Output Color addresses the whole saved program.');
    value = {
      kind,
      ...Object.fromEntries(
        PATCH_SECTIONS.filter((key) => flags[key] !== undefined).map((key) => [
          key,
          readAppearanceJson(flags[key]!, 'Color ' + key),
        ]),
      ),
      ...(flags.enabled === undefined
        ? {}
        : {
            enabled:
              flags.enabled === 'true' ? true : flags.enabled === 'false' ? false : flags.enabled,
          }),
    };
  } else {
    const isOutput = kind === 'color.setOutputKeyframe' || kind === 'color.removeOutputKeyframe';
    if (
      flags.clip !== undefined ||
      flags.track !== undefined ||
      (isOutput && (flags.object !== undefined || flags.composition !== undefined))
    )
      fail(
        'EDIT_APPEARANCE_ARGUMENT_INVALID',
        'Use the exact object or whole-program output scope for this operation.',
      );
    value = { kind, ...(isOutput ? {} : { objectId: flags.object, ...composition }) };
    if (kind === 'effect.addObject') {
      value.effectId = flags.effect;
      value.params =
        flags.params === undefined ? {} : readAppearanceJson(flags.params, 'Effect parameters');
    } else {
      if (!isOutput) value.effectInstanceId = flags.effectInstance;
      if (kind === 'effect.setObjectParam') {
        value.paramKey = flags.param;
        value.value =
          flags.paramValue === undefined
            ? undefined
            : readAppearanceJson(flags.paramValue, 'Effect parameter');
      } else if (kind === 'effect.setObjectEnabled') {
        value.enabled =
          flags.enabled === 'true' ? true : flags.enabled === 'false' ? false : flags.enabled;
      } else if (kind === 'effect.reorderObject') value.index = flags.index;
      else if (kind !== 'effect.removeObject') {
        value.propertyId = isOutput ? flags.property : flags.param;
        value.timeUs = flags.at === undefined ? undefined : Math.round(flags.at * 1_000_000);
        if (kind === 'effect.setObjectKeyframe' || kind === 'color.setOutputKeyframe') {
          if (flags.paramValue !== undefined)
            value.value = readAppearanceJson(flags.paramValue, 'Keyframe value');
        } else if (flags.paramValue !== undefined)
          fail(
            'EDIT_APPEARANCE_ARGUMENT_INVALID',
            'Removing a key does not accept a replacement value.',
          );
      }
    }
  }
  let detail: string | undefined;
  const operation = readScopedAppearanceOperation(value, (message) => {
    detail = message;
  });
  if (operation === undefined)
    fail(
      'EDIT_APPEARANCE_ARGUMENT_INVALID',
      detail ?? 'Supply the exact target and arguments shown by operations --format json.',
    );
  return operation;
}

export function readObjectEffectStack(
  head: ProjectHead,
  target: ObjectTarget,
  readOnly = true,
): readonly EffectInstanceV1[] {
  resolveObjectAppearanceTarget(head, target, { readOnly });
  const effects = head.bundle.visual.visualObjects[target.objectId]!.effects ?? [];
  if (new Set(effects.map((effect) => effect.id)).size !== effects.length)
    fail('EDIT_EFFECT_SCOPE_MISMATCH', 'This object has duplicate saved effect instance IDs.');
  return effects;
}
function selectedEffect(
  head: ProjectHead,
  target: ObjectTarget & { readonly effectInstanceId: string },
  readOnly: boolean,
): EffectInstanceV1 {
  const selected = readObjectEffectStack(head, target, readOnly).find(
    (effect) => effect.id === target.effectInstanceId,
  );
  if (selected === undefined)
    fail('EDIT_EFFECT_NOT_FOUND', 'No effect has that exact instance ID on this object.');
  const owners = Object.values(head.bundle.visual.visualObjects).flatMap((object) =>
    (object.effects ?? []).filter((effect) => effect.id === selected.id),
  );
  if (owners.length !== 1)
    fail('EDIT_EFFECT_ANIMATION_AMBIGUOUS', 'Effect edits require a unique saved instance owner.');
  appearanceEffectDescriptor(selected.effectId);
  // Structural edits preserve saved legacy parameters. Only authored parameters
  // are validated against the current descriptor at their mutation boundary.
  return selected;
}

export function resolveScopedAppearanceChannel(
  head: ProjectHead,
  operation: ObjectEffectKey | OutputColorKey,
  readOnly = false,
): { readonly binding: PropertyBindingV2; readonly effectId?: string } {
  let min = 0;
  let max: number;
  let binding: PropertyBindingV2;
  let effectId: string | undefined;
  if (
    operation.kind === 'color.setOutputKeyframe' ||
    operation.kind === 'color.removeOutputKeyframe'
  ) {
    assertOutputAppearanceTarget(head, { readOnly });
    max = appearanceOutputEndUs(head);
    binding = appearanceColorBinding(undefined, operation.propertyId);
  } else {
    const resolved = resolveObjectAppearanceTarget(head, operation, { readOnly });
    const selected = selectedEffect(head, operation, readOnly);
    const parameter = appearanceEffectDescriptor(selected.effectId).params.find(
      (param) => param.key === operation.propertyId,
    );
    if (parameter?.animatable !== true || parameter.type !== 'number')
      fail(
        'EDIT_APPEARANCE_CHANNEL_UNSUPPORTED',
        'This parameter is not an animatable numeric Desktop control.',
      );
    min = resolved.minTimeUs;
    max = resolved.maxTimeUs;
    effectId = selected.effectId;
    binding = {
      ownerKind: 'object-effect',
      ownerId: selected.id,
      propertyId: operation.propertyId,
      timeDomain: 'composition',
    };
  }
  const removing =
    operation.kind === 'effect.removeObjectKeyframe' ||
    operation.kind === 'color.removeOutputKeyframe';
  if (
    !readOnly &&
    (!time(operation.timeUs) || (!removing && (operation.timeUs < min || operation.timeUs > max)))
  )
    fail(
      'EDIT_APPEARANCE_KEYFRAME_TIME_INVALID',
      'Key time must be inside this saved composition or output range.',
    );
  return { binding, ...(effectId === undefined ? {} : { effectId }) };
}

export function compileScopedAppearance(
  head: ProjectHead,
  operation: ScopedAppearanceOperation,
  planId: string,
): ProjectDocumentBundle {
  if (operation.kind === 'adjustment.addLayer' || operation.kind === 'adjustment.setTarget')
    return compileAdjustmentLayer(head, operation, planId);
  const project = head.bundle.visual;
  if (operation.kind === 'color.setOutputGrade') {
    assertOutputAppearanceTarget(head);
    const patch = readColorGradePatch(
      Object.fromEntries(
        PATCH_SECTIONS.filter((key) => operation[key] !== undefined).map((key) => [
          key,
          operation[key],
        ]),
      ),
    );
    assertStaticColorProperties(project, undefined, colorPatchProperties(patch));
    const base = appearanceOutputColorGrade(project);
    const grade = mergeColorGradePatch(
      { ...base, ...(operation.enabled === undefined ? {} : { enabled: operation.enabled }) },
      patch,
    );
    if (patch.lut !== undefined) assertColorLutReference(project, grade.lut!);
    const visual = applyVisualObjectProjectCommand(project, {
      type: 'color.setGrade',
      payload: { target: { scope: 'output' }, grade },
    }).project;
    assertAppearanceDocument(visual);
    return { ...head.bundle, visual };
  }
  if (
    operation.kind === 'color.setOutputKeyframe' ||
    operation.kind === 'color.removeOutputKeyframe' ||
    operation.kind === 'effect.setObjectKeyframe' ||
    operation.kind === 'effect.removeObjectKeyframe'
  ) {
    const channel = resolveScopedAppearanceChannel(head, operation);
    return {
      ...head.bundle,
      visual: compileAppearanceKeyframe(project, channel.binding, operation, channel.effectId),
    };
  }
  resolveObjectAppearanceTarget(head, operation);
  try {
    let visual;
    if (operation.kind === 'effect.addObject') {
      const params = readEffectParameters(operation.effectId, operation.params);
      const effectInstanceId = planId + '-effect';
      if (
        Object.values(project.visualObjects).some((object) =>
          (object.effects ?? []).some((effect) => effect.id === effectInstanceId),
        )
      )
        fail('EDIT_EFFECT_ID_COLLISION', 'The prepared effect instance ID already exists.');
      visual = applyVisualObjectProjectCommand(project, {
        type: 'effect.add',
        payload: {
          objectId: operation.objectId,
          effectInstanceId,
          effectId: operation.effectId,
          params,
        },
      }).project;
    } else {
      const selected = selectedEffect(head, operation, false);
      const payload = { objectId: operation.objectId, effectInstanceId: selected.id };
      if (operation.kind === 'effect.setObjectParam' || operation.kind === 'effect.removeObject') {
        const removes = operation.kind === 'effect.removeObject';
        const property =
          operation.kind === 'effect.setObjectParam' ? operation.paramKey : undefined;
        if (
          Object.keys(selected.animations ?? {}).some((key) => removes || key === property) ||
          Object.values(project.propertyAnimations ?? {}).some(
            (animation) =>
              animation.binding.ownerKind === 'object-effect' &&
              animation.binding.ownerId === selected.id &&
              (removes || animation.binding.propertyId === property),
          )
        )
          fail(
            'EDIT_EFFECT_ANIMATED',
            removes
              ? 'Remove the effect keys before removing their instance.'
              : 'Use the keyframe route for an animated parameter.',
          );
        visual =
          operation.kind === 'effect.removeObject'
            ? applyVisualObjectProjectCommand(project, { type: 'effect.remove', payload }).project
            : applyVisualObjectProjectCommand(project, {
                type: 'effect.setParam',
                payload: {
                  ...payload,
                  paramKey: operation.paramKey,
                  value: validateEffectParameter(
                    selected.effectId,
                    operation.paramKey,
                    operation.value,
                  ),
                },
              }).project;
      } else if (operation.kind === 'effect.setObjectEnabled') {
        if (
          selected.animations?.enabled !== undefined ||
          Object.values(project.propertyAnimations ?? {}).some(
            (animation) =>
              animation.binding.ownerKind === 'object-effect' &&
              animation.binding.ownerId === selected.id &&
              animation.binding.propertyId === 'enabled',
          )
        )
          fail(
            'EDIT_EFFECT_ANIMATED',
            'An animated enabled state cannot be changed as a static value.',
          );
        visual = applyVisualObjectProjectCommand(project, {
          type: 'effect.toggle',
          payload: { ...payload, enabled: operation.enabled },
        }).project;
      } else {
        const effects = project.visualObjects[operation.objectId]!.effects!;
        if (
          operation.index >= effects.length ||
          effects.findIndex((effect) => effect.id === selected.id) === operation.index
        )
          fail(
            'EDIT_EFFECT_ORDER_INVALID',
            'Choose a different existing zero-based stack position.',
          );
        visual = applyVisualObjectProjectCommand(project, {
          type: 'effect.reorder',
          payload: { ...payload, newIndex: operation.index },
        }).project;
      }
    }
    assertAppearanceDocument(visual);
    return { ...head.bundle, visual };
  } catch (error) {
    if (error instanceof CommandFailure) throw error;
    return fail(
      'EDIT_APPEARANCE_OPERATION_REJECTED',
      error instanceof Error ? error.message : 'The shared appearance command refused this edit.',
    );
  }
}
