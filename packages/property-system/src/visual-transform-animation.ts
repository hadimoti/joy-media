/**
 * One editable source for the rendered root transform channels.
 *
 * Namespaced vectors own only their present components. Missing components fall
 * back to a short V2 curve, then a legacy object curve, then the static value.
 * Edits preserve that effective representation and never change a sibling grid.
 */
import {
  removeKeyframe,
  sampleCurve,
  sampleWrappedCurve,
  setKeyframe,
} from '@joy-media/motion-core';
import {
  canonicalBindingKey,
  normalizePropertyAnimations,
  type AnimationCurveV1,
  type AnimationValueV2,
  type JoyProjectV1,
  type KeyframeV1,
  type NormalizedPropertyAnimationsV2,
  type PropertyAnimationV2,
  type PropertyBindingV2,
  type VisualObjectV1,
} from '@joy-media/project-schema';
import type { VisualObjectCommand } from './index.js';

export type VisualTransformAnimationProperty = 'x' | 'y' | 'scaleX' | 'scaleY' | 'rotationDeg';

export type VisualTransformAnimationErrorCode =
  'target-missing' | 'unsupported' | 'range-invalid' | 'keyframe-not-found' | 'alias-reactivation';

export class VisualTransformAnimationError extends Error {
  constructor(
    readonly code: VisualTransformAnimationErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'VisualTransformAnimationError';
  }
}

/** Safe to bind into a reviewed edit intent; it contains no executable callback. */
export interface VisualTransformAnimationAuthority {
  readonly source: 'static' | 'legacy' | 'v2';
  readonly storage: 'object.animations' | 'propertyAnimations';
  readonly binding: PropertyBindingV2;
  readonly valueKind: 'scalar' | 'angle' | 'vector';
  readonly component?: VisualTransformAnimationProperty;
}

export interface ResolvedVisualTransformAnimation {
  readonly property: VisualTransformAnimationProperty;
  readonly objectId: string;
  readonly source: VisualTransformAnimationAuthority['source'];
  readonly authority: VisualTransformAnimationAuthority;
  readonly curve?: AnimationCurveV1;
  readonly staticValue: number;
  /** A selected vector component is scalar; legacy rotation stays scalar too. */
  readonly valueKind: 'scalar' | 'angle';
}

export type VisualTransformAnimationEdit =
  | {
      readonly kind: 'set';
      readonly timeUs: number;
      readonly value: number;
      readonly interpolation?: KeyframeV1['interpolation'];
      readonly bezier?: KeyframeV1['bezier'];
    }
  | { readonly kind: 'remove'; readonly timeUs: number }
  | { readonly kind: 'replace'; readonly curve?: AnimationCurveV1 | undefined }
  | { readonly kind: 'clear' };

export interface CompiledVisualTransformAnimationEdit {
  readonly authority: VisualTransformAnimationAuthority;
  readonly commands: readonly VisualObjectCommand[];
}

interface TransformContext {
  readonly resolved: ResolvedVisualTransformAnimation;
  readonly object: VisualObjectV1;
  readonly animations: NormalizedPropertyAnimationsV2;
  readonly namespaced?: PropertyAnimationV2;
  readonly short?: PropertyAnimationV2;
  readonly legacy?: AnimationCurveV1;
}

export function isVisualTransformAnimationProperty(
  value: unknown,
): value is VisualTransformAnimationProperty {
  return (
    value === 'x' ||
    value === 'y' ||
    value === 'scaleX' ||
    value === 'scaleY' ||
    value === 'rotationDeg'
  );
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Strict plan boundary: no alternate owner, time domain, hidden extra key or component. */
export function isVisualTransformAnimationAuthority(
  value: unknown,
): value is VisualTransformAnimationAuthority {
  if (
    !record(value) ||
    !Object.keys(value).every((key) =>
      ['source', 'storage', 'binding', 'valueKind', 'component'].includes(key),
    ) ||
    Object.keys(value).length !== (value.component === undefined ? 4 : 5) ||
    (value.source !== 'static' && value.source !== 'legacy' && value.source !== 'v2') ||
    !record(value.binding) ||
    Object.keys(value.binding).length !== 4 ||
    value.binding.ownerKind !== 'visual-object' ||
    typeof value.binding.ownerId !== 'string' ||
    value.binding.ownerId.length === 0 ||
    value.binding.ownerId.length > 256 ||
    value.binding.timeDomain !== 'composition'
  )
    return false;
  const propertyId = value.binding.propertyId;
  if (value.source === 'legacy') {
    return (
      value.storage === 'object.animations' &&
      isVisualTransformAnimationProperty(propertyId) &&
      value.valueKind === 'scalar' &&
      value.component === undefined
    );
  }
  if (value.storage !== 'propertyAnimations') return false;
  if (value.valueKind === 'vector') {
    return (
      (propertyId === 'visual.transform.position' &&
        (value.component === 'x' || value.component === 'y')) ||
      (propertyId === 'visual.transform.scale' &&
        (value.component === 'scaleX' || value.component === 'scaleY'))
    );
  }
  if (value.component !== undefined) return false;
  if (value.source === 'static')
    return propertyId === 'visual.transform.rotation' && value.valueKind === 'angle';
  if (propertyId === 'visual.transform.rotation' || propertyId === 'rotationDeg')
    return value.valueKind === 'scalar' || value.valueKind === 'angle';
  return (
    isVisualTransformAnimationProperty(propertyId) &&
    propertyId !== 'rotationDeg' &&
    value.valueKind === 'scalar'
  );
}

export function visualTransformAnimationAuthoritiesEqual(
  left: VisualTransformAnimationAuthority,
  right: VisualTransformAnimationAuthority,
): boolean {
  return (
    left.source === right.source &&
    left.storage === right.storage &&
    left.valueKind === right.valueKind &&
    left.component === right.component &&
    canonicalBindingKey(left.binding) === canonicalBindingKey(right.binding)
  );
}

function binding(ownerId: string, propertyId: string): PropertyBindingV2 {
  return { ownerKind: 'visual-object', ownerId, propertyId, timeDomain: 'composition' };
}

function namespacedProperty(property: VisualTransformAnimationProperty): string {
  if (property === 'x' || property === 'y') return 'visual.transform.position';
  if (property === 'scaleX' || property === 'scaleY') return 'visual.transform.scale';
  return 'visual.transform.rotation';
}

function sameCurve(left: AnimationCurveV1, right: AnimationCurveV1): boolean {
  const keys = (curve: AnimationCurveV1) =>
    [...curve.keyframes]
      .sort((a, b) => a.timeUs - b.timeUs)
      .map((key) => ({
        timeUs: key.timeUs,
        value: key.value,
        interpolation: key.interpolation,
        ...(key.bezier === undefined
          ? {}
          : {
              bezier: {
                x1: key.bezier.x1,
                y1: key.bezier.y1,
                x2: key.bezier.x2,
                y2: key.bezier.y2,
              },
            }),
      }));
  return JSON.stringify(keys(left)) === JSON.stringify(keys(right));
}

function validCurve(curve: AnimationCurveV1, ownerId: string): void {
  const target = binding(ownerId, 'x');
  const normalized = normalizePropertyAnimations({
    [canonicalBindingKey(target)]: { binding: target, value: { kind: 'scalar', curve } },
  });
  if (normalized.diagnostics.length > 0)
    throw new VisualTransformAnimationError(
      'unsupported',
      'The effective transform curve is malformed.',
    );
}

function hasPositionV2(animations: NormalizedPropertyAnimationsV2, objectId: string): boolean {
  return ['visual.transform.position', 'x', 'y'].some(
    (propertyId) => animations[canonicalBindingKey(binding(objectId, propertyId))] !== undefined,
  );
}

function pathControlsPosition(
  object: VisualObjectV1,
  animations: NormalizedPropertyAnimationsV2,
): boolean {
  return (
    object.spatialPath !== undefined &&
    object.expressions?.x === undefined &&
    object.expressions?.y === undefined &&
    !hasPositionV2(animations, object.id)
  );
}

function context(
  project: JoyProjectV1,
  objectId: string,
  property: VisualTransformAnimationProperty,
): TransformContext {
  if (!isVisualTransformAnimationProperty(property))
    throw new VisualTransformAnimationError(
      'unsupported',
      'This transform channel is not supported.',
    );
  const object = project.visualObjects[objectId];
  if (object === undefined || object.id !== objectId)
    throw new VisualTransformAnimationError(
      'target-missing',
      'The visual transform target is unavailable.',
    );
  if (object.expressions?.[property] !== undefined)
    throw new VisualTransformAnimationError(
      'unsupported',
      'This transform channel is controlled by an expression. Edit or clear that expression first.',
    );
  const normalized = normalizePropertyAnimations(project.propertyAnimations);
  if (normalized.diagnostics.length > 0)
    throw new VisualTransformAnimationError(
      'unsupported',
      'The project contains malformed property animation data.',
    );
  const animations = normalized.animations;
  if ((property === 'x' || property === 'y') && pathControlsPosition(object, animations))
    throw new VisualTransformAnimationError(
      'unsupported',
      'Position is controlled by a spatial path. Edit or clear that path before authoring this channel.',
    );
  const canonical = binding(objectId, namespacedProperty(property));
  const shortBinding = binding(objectId, property);
  const namespaced = animations[canonicalBindingKey(canonical)];
  const short = animations[canonicalBindingKey(shortBinding)];
  const legacy = object.animations?.[property];
  let curve: AnimationCurveV1 | undefined;
  let source: VisualTransformAnimationAuthority['source'] = 'static';
  let valueKind: ResolvedVisualTransformAnimation['valueKind'] = 'scalar';
  let authority: VisualTransformAnimationAuthority = {
    source: 'static',
    storage: 'propertyAnimations',
    binding: canonical,
    valueKind: property === 'rotationDeg' ? 'angle' : 'vector',
    ...(property === 'rotationDeg' ? {} : { component: property }),
  };
  if (namespaced !== undefined) {
    if (property === 'rotationDeg') {
      if (namespaced.value.kind !== 'angle' && namespaced.value.kind !== 'scalar')
        throw new VisualTransformAnimationError(
          'unsupported',
          'The effective rotation binding is not numeric.',
        );
      curve = namespaced.value.curve;
      valueKind = namespaced.value.kind;
    } else {
      if (namespaced.value.kind !== 'vector')
        throw new VisualTransformAnimationError(
          'unsupported',
          'The effective transform binding is not a vector.',
        );
      curve = namespaced.value.curve[property];
    }
    if (curve !== undefined) {
      source = 'v2';
      authority = {
        ...authority,
        source: 'v2',
        valueKind: namespaced.value.kind as 'scalar' | 'angle' | 'vector',
      };
    }
  }
  if (curve === undefined && short !== undefined) {
    if (
      short.value.kind !== 'scalar' &&
      !(property === 'rotationDeg' && short.value.kind === 'angle')
    )
      throw new VisualTransformAnimationError(
        'unsupported',
        'The effective short transform binding is not numeric.',
      );
    curve = short.value.curve;
    valueKind = short.value.kind;
    source = 'v2';
    authority = { source, storage: 'propertyAnimations', binding: shortBinding, valueKind };
    if (legacy !== undefined) validCurve(legacy, objectId);
    if (legacy !== undefined && (short.value.kind === 'angle' || !sameCurve(curve, legacy)))
      throw new VisualTransformAnimationError(
        'unsupported',
        'Short and legacy transform curves differ in value or interpolation semantics. Resolve the saved animation before editing it.',
      );
  }
  if (curve === undefined && legacy !== undefined) {
    curve = legacy;
    source = 'legacy';
    authority = {
      source,
      storage: 'object.animations',
      binding: shortBinding,
      valueKind: 'scalar',
    };
  }
  if (curve !== undefined) validCurve(curve, objectId);
  const staticValue = object.transform[property];
  if (!Number.isFinite(staticValue))
    throw new VisualTransformAnimationError(
      'unsupported',
      'The static transform value is not finite.',
    );
  return {
    resolved: {
      property,
      objectId,
      source,
      authority,
      staticValue,
      valueKind,
      ...(curve === undefined ? {} : { curve }),
    },
    object,
    animations,
    ...(namespaced === undefined ? {} : { namespaced }),
    ...(short === undefined ? {} : { short }),
    ...(legacy === undefined ? {} : { legacy }),
  };
}

export function resolveVisualTransformAnimation(
  project: JoyProjectV1,
  objectId: string,
  property: VisualTransformAnimationProperty,
): ResolvedVisualTransformAnimation {
  return context(project, objectId, property).resolved;
}

/** Matches the renderer's scalar/angle semantics, including its positive scale floor. */
export function sampleVisualTransformAnimation(
  resolved: ResolvedVisualTransformAnimation,
  timeUs: number,
): number {
  if (!Number.isFinite(timeUs))
    throw new VisualTransformAnimationError('range-invalid', 'Sample time must be finite.');
  const value =
    resolved.curve === undefined
      ? resolved.staticValue
      : resolved.valueKind === 'angle'
        ? sampleWrappedCurve(resolved.curve, timeUs)
        : sampleCurve(resolved.curve, timeUs);
  return resolved.property === 'scaleX' || resolved.property === 'scaleY'
    ? Math.max(0.001, value)
    : value;
}

function validateTime(timeUs: number): void {
  if (!Number.isSafeInteger(timeUs) || timeUs < 0 || timeUs > 86_400_000_000)
    throw new VisualTransformAnimationError(
      'range-invalid',
      'Keyframe time must be from 0 to 86400 seconds in whole microseconds.',
    );
}

function validateValue(property: VisualTransformAnimationProperty, value: number): void {
  const valid =
    Number.isFinite(value) &&
    (property === 'x' || property === 'y'
      ? Math.abs(value) <= 100000
      : property === 'scaleX' || property === 'scaleY'
        ? value >= 0.001 && value <= 1000
        : Math.abs(value) <= 3600);
  if (!valid)
    throw new VisualTransformAnimationError(
      'range-invalid',
      'Transform values require x/y within ±100000 pixels, scale within 0.001–1000, and rotation within ±3600 degrees.',
    );
}

function nextV2Value(
  current: TransformContext,
  curve: AnimationCurveV1 | undefined,
): AnimationValueV2 | undefined {
  const authority = current.resolved.authority;
  if (authority.valueKind !== 'vector')
    return curve === undefined ? undefined : { kind: authority.valueKind, curve };
  const prior = current.animations[canonicalBindingKey(authority.binding)];
  const channels = { ...(prior?.value.kind === 'vector' ? prior.value.curve : {}) };
  const component = authority.component!;
  if (curve === undefined) delete channels[component];
  else channels[component] = curve;
  return Object.keys(channels).length === 0 ? undefined : { kind: 'vector', curve: channels };
}

function assertNoReactivatedAuthority(
  current: TransformContext,
  nextValue: AnimationValueV2 | undefined,
): void {
  const { resolved, object, short, legacy } = current;
  const { authority, property } = resolved;
  if (resolved.source === 'v2') {
    const isNamespaced = authority.binding.propertyId !== property;
    if (
      (isNamespaced && (short !== undefined || legacy !== undefined)) ||
      (!isNamespaced && legacy !== undefined)
    )
      throw new VisualTransformAnimationError(
        'alias-reactivation',
        'Removing the final authoritative key would reactivate a saved transform curve.',
      );
    if (property === 'x' || property === 'y') {
      const after = { ...current.animations };
      const key = canonicalBindingKey(authority.binding);
      if (nextValue === undefined) delete after[key];
      else after[key] = { binding: authority.binding, value: nextValue };
      if (pathControlsPosition(object, after))
        throw new VisualTransformAnimationError(
          'alias-reactivation',
          'Removing the final position key would reactivate the saved spatial path.',
        );
    }
  }
}

/** Emits existing domain commands only. Callers dispatch the complete array atomically. */
export function compileVisualTransformAnimationEdit(
  project: JoyProjectV1,
  objectId: string,
  property: VisualTransformAnimationProperty,
  edit: VisualTransformAnimationEdit,
): CompiledVisualTransformAnimationEdit {
  const current = context(project, objectId, property);
  const { resolved } = current;
  let curve: AnimationCurveV1 | undefined;
  if (edit.kind === 'set') {
    validateTime(edit.timeUs);
    validateValue(property, edit.value);
    const existing = resolved.curve?.keyframes.find((key) => key.timeUs === edit.timeUs);
    const interpolation = edit.interpolation ?? existing?.interpolation ?? 'linear';
    const bezier =
      edit.bezier ??
      (edit.interpolation === undefined || edit.interpolation === existing?.interpolation
        ? existing?.bezier
        : undefined);
    curve = setKeyframe(resolved.curve, {
      timeUs: edit.timeUs,
      value: edit.value,
      interpolation,
      ...(bezier === undefined ? {} : { bezier }),
    });
    validCurve(curve, objectId);
  } else if (edit.kind === 'replace') {
    if (edit.curve !== undefined && !Array.isArray(edit.curve.keyframes))
      throw new VisualTransformAnimationError('unsupported', 'The replacement curve is malformed.');
    if (edit.curve === undefined || edit.curve.keyframes.length === 0) {
      if (resolved.curve === undefined)
        throw new VisualTransformAnimationError(
          'keyframe-not-found',
          'There is no transform curve to clear.',
        );
      curve = undefined;
    } else {
      let previousTime = -1;
      for (const key of edit.curve.keyframes) {
        validateTime(key.timeUs);
        validateValue(property, key.value);
        if (key.timeUs <= previousTime)
          throw new VisualTransformAnimationError(
            'range-invalid',
            'Replacement keyframe times must be unique and strictly increasing.',
          );
        previousTime = key.timeUs;
      }
      validCurve(edit.curve, objectId);
      curve = {
        ...edit.curve,
        keyframes: edit.curve.keyframes.map((key) => ({
          ...key,
          ...(key.bezier === undefined ? {} : { bezier: { ...key.bezier } }),
        })),
      };
    }
  } else {
    if (edit.kind === 'remove') validateTime(edit.timeUs);
    else if (edit.kind !== 'clear')
      throw new VisualTransformAnimationError('unsupported', 'Unknown transform animation edit.');
    if (
      resolved.curve === undefined ||
      (edit.kind === 'remove' &&
        !resolved.curve.keyframes.some((key) => key.timeUs === edit.timeUs))
    )
      throw new VisualTransformAnimationError(
        'keyframe-not-found',
        'No transform keyframe exists at the requested exact time.',
      );
    curve = edit.kind === 'clear' ? undefined : removeKeyframe(resolved.curve, edit.timeUs);
  }
  const authority = resolved.authority;
  if (authority.storage === 'object.animations') {
    return {
      authority,
      commands: [
        {
          type: 'object.replaceAnimation',
          payload: { objectId, property, ...(curve === undefined ? {} : { curve }) },
        },
      ],
    };
  }
  const value = nextV2Value(current, curve);
  if (curve === undefined) assertNoReactivatedAuthority(current, value);
  const commands: VisualObjectCommand[] = [
    {
      type: 'propertyAnimation.replace',
      payload: { binding: authority.binding, ...(value === undefined ? {} : { value }) },
    },
  ];
  // A matching redundant legacy copy is the same addressed channel. Clear it in
  // this transaction so a later edit cannot create conflicting hidden state.
  if (
    resolved.source === 'v2' &&
    authority.binding.propertyId === property &&
    current.legacy !== undefined
  )
    commands.push({ type: 'object.replaceAnimation', payload: { objectId, property } });
  return { authority, commands };
}
