import {
  canonicalBindingKey,
  migrateV0ToV1,
  type AnimationCurveV1,
  type AnimationValueV2,
  type JoyProjectV1,
  type PropertyBindingV2,
} from '@joy-media/project-schema';
import { emptySpikeProject } from '@joy-media/test-fixtures';
import { describe, expect, it } from 'vitest';
import { applyVisualObjectProjectCommand, type VisualObjectCommand } from './index.js';
import {
  compileVisualTransformAnimationEdit,
  isVisualTransformAnimationAuthority,
  resolveVisualTransformAnimation,
  sampleVisualTransformAnimation,
  VisualTransformAnimationError,
  visualTransformAnimationAuthoritiesEqual,
  type VisualTransformAnimationEdit,
  type VisualTransformAnimationProperty,
} from './visual-transform-animation.js';

const properties = ['x', 'y', 'scaleX', 'scaleY', 'rotationDeg'] as const;
const transform = {
  x: 10,
  y: 20,
  scaleX: 1,
  scaleY: 1,
  rotationDeg: 0,
  opacity: 1,
  crop: { left: 0, top: 0, right: 0, bottom: 0 },
};
function project(): JoyProjectV1 {
  const base = migrateV0ToV1(emptySpikeProject()).project;
  return {
    ...base,
    visualObjects: {
      target: { id: 'target', kind: 'null', transform },
      untouched: { id: 'untouched', kind: 'null', transform: { ...transform, x: 73 } },
    },
  };
}
function binding(propertyId: string): PropertyBindingV2 {
  return { ownerKind: 'visual-object', ownerId: 'target', propertyId, timeDomain: 'composition' };
}
function canonical(property: VisualTransformAnimationProperty): string {
  return property === 'x' || property === 'y'
    ? 'visual.transform.position'
    : property === 'scaleX' || property === 'scaleY'
      ? 'visual.transform.scale'
      : 'visual.transform.rotation';
}
function curve(first = 10, last = 30): AnimationCurveV1 {
  return {
    keyframes: [
      { timeUs: 0, value: first, interpolation: 'linear' },
      { timeUs: 1_000_000, value: last, interpolation: 'linear' },
    ],
  };
}
function withV2(base: JoyProjectV1, propertyId: string, value: AnimationValueV2): JoyProjectV1 {
  const target = binding(propertyId);
  return {
    ...base,
    propertyAnimations: {
      ...base.propertyAnimations,
      [canonicalBindingKey(target)]: { binding: target, value },
    },
  };
}
function withLegacy(
  base: JoyProjectV1,
  property: VisualTransformAnimationProperty,
  value: AnimationCurveV1,
): JoyProjectV1 {
  return {
    ...base,
    visualObjects: {
      ...base.visualObjects,
      target: {
        ...base.visualObjects.target!,
        animations: { ...base.visualObjects.target!.animations, [property]: value },
      },
    },
  };
}
function apply(base: JoyProjectV1, commands: readonly VisualObjectCommand[]) {
  let next = base;
  const inverses: VisualObjectCommand[] = [];
  for (const command of commands) {
    const result = applyVisualObjectProjectCommand(next, command);
    next = result.project;
    inverses.unshift(result.inverse);
  }
  return {
    project: next,
    undo: () =>
      inverses.reduce(
        (current, command) => applyVisualObjectProjectCommand(current, command).project,
        next,
      ),
  };
}
function refusal(
  base: JoyProjectV1,
  property: VisualTransformAnimationProperty,
  edit: VisualTransformAnimationEdit,
  code: string,
): void {
  const before = JSON.stringify(base);
  let caught: unknown;
  try {
    compileVisualTransformAnimationEdit(base, 'target', property, edit);
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(VisualTransformAnimationError);
  expect(caught).toMatchObject({ code });
  expect(JSON.stringify(base)).toBe(before);
}

describe('effective visual transform animation', () => {
  it.each(properties)(
    'creates canonical %s keys without changing static or unrelated state',
    (property) => {
      const before = project();
      const first = property.startsWith('scale') ? 1 : 20;
      const last = property.startsWith('scale') ? 3 : 60;
      const initial = compileVisualTransformAnimationEdit(before, 'target', property, {
        kind: 'set',
        timeUs: 0,
        value: first,
      });
      expect(initial.authority).toMatchObject({
        source: 'static',
        storage: 'propertyAnimations',
        binding: {
          ownerKind: 'visual-object',
          ownerId: 'target',
          propertyId: canonical(property),
          timeDomain: 'composition',
        },
        valueKind: property === 'rotationDeg' ? 'angle' : 'vector',
      });
      expect(isVisualTransformAnimationAuthority(initial.authority)).toBe(true);
      const one = apply(before, initial.commands);
      const second = compileVisualTransformAnimationEdit(one.project, 'target', property, {
        kind: 'set',
        timeUs: 1_000_000,
        value: last,
      });
      const two = apply(one.project, second.commands);
      const resolved = resolveVisualTransformAnimation(two.project, 'target', property);
      expect(resolved.source).toBe('v2');
      expect(sampleVisualTransformAnimation(resolved, 500_000)).toBeCloseTo((first + last) / 2, 12);
      expect(two.project.visualObjects).toEqual(before.visualObjects);
      expect(two.project.assets).toEqual(before.assets);
      expect(two.undo()).toEqual(one.project);
      expect(one.undo()).toEqual(before);
    },
  );

  it.each(properties)('preserves legacy %s representation and replacement easing', (property) => {
    const keyCurve: AnimationCurveV1 = {
      keyframes: [
        { timeUs: 0, value: 1, interpolation: 'hold' },
        {
          timeUs: 1_000_000,
          value: 2,
          interpolation: 'bezier',
          bezier: { x1: 0.2, y1: 0.1, x2: 0.8, y2: 0.9 },
        },
        { timeUs: 2_000_000, value: 3, interpolation: 'linear' },
      ],
    };
    const before = withLegacy(project(), property, keyCurve);
    const compiled = compileVisualTransformAnimationEdit(before, 'target', property, {
      kind: 'set',
      timeUs: 1_000_000,
      value: 4,
    });
    expect(compiled.authority).toMatchObject({
      source: 'legacy',
      storage: 'object.animations',
      valueKind: 'scalar',
    });
    expect(compiled.commands).toHaveLength(1);
    expect(compiled.commands[0]).toMatchObject({ type: 'object.replaceAnimation' });
    const edited = apply(before, compiled.commands);
    expect(edited.project.propertyAnimations).toBeUndefined();
    expect(edited.project.visualObjects.target!.animations?.[property]?.keyframes).toEqual([
      keyCurve.keyframes[0],
      { ...keyCurve.keyframes[1]!, value: 4 },
      keyCurve.keyframes[2],
    ]);
    expect(edited.undo()).toEqual(before);
  });

  it.each(properties)(
    'preserves short V2 %s representation and removes an exact key',
    (property) => {
      const originalCurve = curve(1, 3);
      const value: AnimationValueV2 = {
        kind: property === 'rotationDeg' ? 'angle' : 'scalar',
        curve: originalCurve,
      };
      const before = withV2(project(), property, value);
      const resolved = resolveVisualTransformAnimation(before, 'target', property);
      expect(resolved.authority.binding.propertyId).toBe(property);
      const edited = apply(
        before,
        compileVisualTransformAnimationEdit(before, 'target', property, {
          kind: 'remove',
          timeUs: 0,
        }).commands,
      );
      expect(
        edited.project.propertyAnimations?.[canonicalBindingKey(binding(property))]?.value,
      ).toEqual({
        ...value,
        curve: { keyframes: [originalCurve.keyframes[1]] },
      });
      expect(
        edited.project.propertyAnimations?.[canonicalBindingKey(binding(canonical(property)))],
      ).toBeUndefined();
      expect(edited.undo()).toEqual(before);
    },
  );

  it.each([
    ['x', 'y'],
    ['y', 'x'],
    ['scaleX', 'scaleY'],
    ['scaleY', 'scaleX'],
  ] as const)(
    'edits %s without synchronizing the independent %s vector grid',
    (property, companion) => {
      const selected: AnimationCurveV1 = {
        keyframes: [
          { timeUs: 0, value: 1, interpolation: 'linear' },
          {
            timeUs: 1_000_000,
            value: 2,
            interpolation: 'eased',
            bezier: { x1: 0.2, y1: 0, x2: 0.7, y2: 1 },
          },
          { timeUs: 2_000_000, value: 3, interpolation: 'hold' },
        ],
      };
      const neighbor: AnimationCurveV1 = {
        keyframes: [
          { timeUs: 0, value: 4, interpolation: 'hold' },
          {
            timeUs: 350_000,
            value: 7,
            interpolation: 'bezier',
            bezier: { x1: 0.1, y1: 0.3, x2: 0.9, y2: 0.5 },
          },
          { timeUs: 1_700_000, value: 9, interpolation: 'linear' },
        ],
      };
      const before = withV2(project(), canonical(property), {
        kind: 'vector',
        curve: { [property]: selected, [companion]: neighbor },
      });
      const compiled = compileVisualTransformAnimationEdit(before, 'target', property, {
        kind: 'set',
        timeUs: 1_000_000,
        value: 5,
      });
      expect(compiled.commands[0]).toMatchObject({ type: 'propertyAnimation.replace' });
      const edited = apply(before, compiled.commands);
      const entry =
        edited.project.propertyAnimations![canonicalBindingKey(binding(canonical(property)))]!;
      expect(entry.value).toEqual({
        kind: 'vector',
        curve: {
          [property]: {
            keyframes: [
              selected.keyframes[0],
              { ...selected.keyframes[1]!, value: 5 },
              selected.keyframes[2],
            ],
          },
          [companion]: neighbor,
        },
      });
      const removed = apply(
        edited.project,
        compileVisualTransformAnimationEdit(edited.project, 'target', property, {
          kind: 'remove',
          timeUs: 1_000_000,
        }).commands,
      );
      expect(
        resolveVisualTransformAnimation(removed.project, 'target', property).curve?.keyframes,
      ).toEqual([selected.keyframes[0], selected.keyframes[2]]);
      expect(resolveVisualTransformAnimation(removed.project, 'target', companion).curve).toEqual(
        neighbor,
      );
      const cleared = apply(
        removed.project,
        compileVisualTransformAnimationEdit(removed.project, 'target', property, { kind: 'clear' })
          .commands,
      );
      expect(
        cleared.project.propertyAnimations![canonicalBindingKey(binding(canonical(property)))]
          ?.value,
      ).toEqual({
        kind: 'vector',
        curve: { [companion]: neighbor },
      });
      expect(resolveVisualTransformAnimation(cleared.project, 'target', property).source).toBe(
        'static',
      );
      expect(cleared.undo()).toEqual(removed.project);
      expect(removed.undo()).toEqual(edited.project);
      expect(edited.undo()).toEqual(before);
    },
  );

  it('uses a missing vector component fallback and leaves the existing vector untouched', () => {
    const x = curve(10, 30),
      y = curve(20, 40);
    const before = withLegacy(
      withV2(project(), 'visual.transform.position', { kind: 'vector', curve: { x } }),
      'y',
      y,
    );
    const resolved = resolveVisualTransformAnimation(before, 'target', 'y');
    expect(resolved.source).toBe('legacy');
    expect(sampleVisualTransformAnimation(resolved, 500_000)).toBe(30);
    const edited = apply(
      before,
      compileVisualTransformAnimationEdit(before, 'target', 'y', {
        kind: 'set',
        timeUs: 500_000,
        value: 70,
      }).commands,
    );
    expect(edited.project.propertyAnimations).toEqual(before.propertyAnimations);
    expect(resolveVisualTransformAnimation(edited.project, 'target', 'x').curve).toEqual(x);
    expect(edited.undo()).toEqual(before);
  });

  it('keeps canonical authority over different hidden aliases and refuses revealing them', () => {
    const x = curve(10, 30);
    let before = withLegacy(project(), 'x', curve(300, 400));
    before = withV2(before, 'x', { kind: 'scalar', curve: curve(100, 200) });
    before = withV2(before, 'visual.transform.position', { kind: 'vector', curve: { x } });
    expect(
      sampleVisualTransformAnimation(
        resolveVisualTransformAnimation(before, 'target', 'x'),
        500_000,
      ),
    ).toBe(20);
    const edited = apply(
      before,
      compileVisualTransformAnimationEdit(before, 'target', 'x', {
        kind: 'set',
        timeUs: 500_000,
        value: 50,
      }).commands,
    );
    expect(edited.project.propertyAnimations![canonicalBindingKey(binding('x'))]).toEqual(
      before.propertyAnimations![canonicalBindingKey(binding('x'))],
    );
    expect(edited.project.visualObjects).toEqual(before.visualObjects);
    refusal(edited.project, 'x', { kind: 'clear' }, 'alias-reactivation');
    const one = apply(
      before,
      compileVisualTransformAnimationEdit(before, 'target', 'x', { kind: 'remove', timeUs: 0 })
        .commands,
    );
    refusal(one.project, 'x', { kind: 'remove', timeUs: 1_000_000 }, 'alias-reactivation');
  });

  it('rejects conflicting short/legacy curves and atomically reconciles a matching duplicate', () => {
    const selected = curve(1, 3);
    const before = withLegacy(
      withV2(withLegacy(project(), 'y', curve(8, 9)), 'x', { kind: 'scalar', curve: selected }),
      'x',
      selected,
    );
    const edited = apply(
      before,
      compileVisualTransformAnimationEdit(before, 'target', 'x', {
        kind: 'set',
        timeUs: 500_000,
        value: 4,
      }).commands,
    );
    expect(edited.project.visualObjects.target!.animations?.x).toBeUndefined();
    expect(edited.project.visualObjects.target!.animations?.y).toEqual(
      before.visualObjects.target!.animations?.y,
    );
    expect(edited.undo()).toEqual(before);
    refusal(before, 'x', { kind: 'clear' }, 'alias-reactivation');
    const conflict = withLegacy(before, 'x', curve(5, 6));
    refusal(conflict, 'x', { kind: 'set', timeUs: 0, value: 2 }, 'unsupported');
  });

  it('preserves legacy rotation interpolation instead of migrating it to a short arc', () => {
    const before = withLegacy(project(), 'rotationDeg', curve(350, 10));
    expect(
      sampleVisualTransformAnimation(
        resolveVisualTransformAnimation(before, 'target', 'rotationDeg'),
        500_000,
      ),
    ).toBe(180);
    const edited = apply(
      before,
      compileVisualTransformAnimationEdit(before, 'target', 'rotationDeg', {
        kind: 'set',
        timeUs: 1_000_000,
        value: 20,
      }).commands,
    );
    expect(
      sampleVisualTransformAnimation(
        resolveVisualTransformAnimation(edited.project, 'target', 'rotationDeg'),
        500_000,
      ),
    ).toBe(185);
    expect(edited.project.propertyAnimations).toBeUndefined();
    expect(edited.undo()).toEqual(before);
  });

  it.each(['rotationDeg', 'visual.transform.rotation'])(
    'preserves wrapped angle sampling in %s',
    (propertyId) => {
      const before = withV2(project(), propertyId, { kind: 'angle', curve: curve(350, 10) });
      expect(
        sampleVisualTransformAnimation(
          resolveVisualTransformAnimation(before, 'target', 'rotationDeg'),
          500_000,
        ),
      ).toBe(0);
      const edited = apply(
        before,
        compileVisualTransformAnimationEdit(before, 'target', 'rotationDeg', {
          kind: 'set',
          timeUs: 1_000_000,
          value: 20,
        }).commands,
      );
      expect(
        sampleVisualTransformAnimation(
          resolveVisualTransformAnimation(edited.project, 'target', 'rotationDeg'),
          500_000,
        ),
      ).toBe(5);
      expect(
        edited.project.propertyAnimations![canonicalBindingKey(binding(propertyId))]?.value.kind,
      ).toBe('angle');
      expect(edited.undo()).toEqual(before);
    },
  );

  it('refuses expression/path authority and final removal that would reactivate a hidden path', () => {
    const base = project();
    const expression: JoyProjectV1 = {
      ...base,
      visualObjects: {
        ...base.visualObjects,
        target: {
          ...base.visualObjects.target!,
          expressions: { x: 'time * 10' },
        },
      },
    };
    refusal(expression, 'x', { kind: 'set', timeUs: 0, value: 1 }, 'unsupported');
    const path: JoyProjectV1 = {
      ...base,
      visualObjects: {
        ...base.visualObjects,
        target: {
          ...base.visualObjects.target!,
          spatialPath: {
            keyframes: [
              { timeUs: 0, point: { x: 0, y: 0 }, interpolation: 'linear' },
              { timeUs: 1_000_000, point: { x: 100, y: 50 }, interpolation: 'linear' },
            ],
          },
        },
      },
    };
    refusal(path, 'x', { kind: 'set', timeUs: 0, value: 1 }, 'unsupported');
    const hidden = withV2(path, 'visual.transform.position', {
      kind: 'vector',
      curve: { x: curve() },
    });
    expect(resolveVisualTransformAnimation(hidden, 'target', 'x').source).toBe('v2');
    refusal(hidden, 'x', { kind: 'clear' }, 'alias-reactivation');
    const withPeer = withV2(path, 'visual.transform.position', {
      kind: 'vector',
      curve: { x: curve(), y: curve(20, 40) },
    });
    const removed = apply(
      withPeer,
      compileVisualTransformAnimationEdit(withPeer, 'target', 'x', { kind: 'clear' }).commands,
    );
    expect(resolveVisualTransformAnimation(removed.project, 'target', 'x').source).toBe('static');
  });

  it('rejects malformed/effectively wrong-kind and missing exact-time data without writes', () => {
    refusal(
      withV2(project(), 'visual.transform.position', { kind: 'scalar', curve: curve() }),
      'x',
      { kind: 'set', timeUs: 0, value: 1 },
      'unsupported',
    );
    refusal(
      withV2(project(), 'x', { kind: 'boolean', keys: [{ timeUs: 0, value: true }] }),
      'x',
      { kind: 'set', timeUs: 0, value: 1 },
      'unsupported',
    );
    refusal(
      withLegacy(project(), 'x', curve()),
      'x',
      { kind: 'remove', timeUs: 123 },
      'keyframe-not-found',
    );
    refusal(project(), 'x', { kind: 'clear' }, 'keyframe-not-found');
  });

  it.each([
    ['x', 100001],
    ['y', -100001],
    ['scaleX', 0],
    ['scaleY', 1001],
    ['rotationDeg', 3601],
    ['x', Number.NaN],
    ['y', Number.POSITIVE_INFINITY],
  ] as const)('refuses out-of-range %s values %s', (property, value) => {
    refusal(project(), property, { kind: 'set', timeUs: 0, value }, 'range-invalid');
  });

  it.each([-1, 0.5, 86_400_000_001, Number.MAX_SAFE_INTEGER + 1, Number.NaN])(
    'refuses invalid time %s',
    (timeUs) => {
      refusal(project(), 'x', { kind: 'set', timeUs, value: 1 }, 'range-invalid');
    },
  );

  it.each(properties)(
    'replaces the graph curve for canonical %s while preserving companion metadata and exact Undo',
    (property) => {
      const companion = (
        { x: 'y', y: 'x', scaleX: 'scaleY', scaleY: 'scaleX', rotationDeg: 'x' } as const
      )[property];
      const peer = {
        keyframes: [
          { timeUs: 50_000, value: 1.1, interpolation: 'hold' as const },
          {
            timeUs: 800_000,
            value: 1.9,
            interpolation: 'bezier' as const,
            bezier: { x1: 0.1, y1: 0.8, x2: 0.9, y2: 0.2 },
          },
          { timeUs: 2_000_000, value: 0.9, interpolation: 'linear' as const },
        ],
      };
      const base = withV2(
        project(),
        canonical(property),
        property === 'rotationDeg'
          ? { kind: 'angle', curve: curve(350, 10) }
          : { kind: 'vector', curve: { [property]: curve(1, 2), [companion]: peer } },
      );
      const replacement: AnimationCurveV1 = {
        keyframes: [
          {
            timeUs: 200_000,
            value: 1.2,
            interpolation: 'bezier',
            bezier: { x1: 0.3, y1: 0.2, x2: 0.7, y2: 0.8 },
          },
          { timeUs: 750_000, value: 1.8, interpolation: 'hold' },
          { timeUs: 1_500_000, value: 2.1, interpolation: 'linear' },
        ],
      };
      const serialized = JSON.stringify(base);
      const edit = compileVisualTransformAnimationEdit(base, 'target', property, {
        kind: 'replace',
        curve: replacement,
      });
      const changed = apply(base, edit.commands);
      expect(resolveVisualTransformAnimation(changed.project, 'target', property).curve).toEqual(
        replacement,
      );
      expect(
        changed.project.propertyAnimations![canonicalBindingKey(binding(canonical(property)))]!
          .value,
      ).toEqual(
        property === 'rotationDeg'
          ? { kind: 'angle', curve: replacement }
          : {
              kind: 'vector',
              curve: { [property]: replacement, [companion]: peer },
            },
      );
      expect(changed.project.visualObjects).toEqual(base.visualObjects);
      expect(JSON.stringify(base)).toBe(serialized);
      expect(changed.undo()).toEqual(base);
    },
  );

  it.each(['legacy', 'short'] as const)(
    'retains scalar rotation semantics during whole-curve graph replacement of %s storage',
    (representation) => {
      const original = curve(300, 20);
      const base =
        representation === 'legacy'
          ? withLegacy(project(), 'rotationDeg', original)
          : withV2(project(), 'rotationDeg', { kind: 'scalar', curve: original });
      const replacement = curve(350, 10);
      const changed = apply(
        base,
        compileVisualTransformAnimationEdit(base, 'target', 'rotationDeg', {
          kind: 'replace',
          curve: replacement,
        }).commands,
      );
      expect(resolveVisualTransformAnimation(changed.project, 'target', 'rotationDeg').source).toBe(
        representation === 'legacy' ? 'legacy' : 'v2',
      );
      expect(
        sampleVisualTransformAnimation(
          resolveVisualTransformAnimation(changed.project, 'target', 'rotationDeg'),
          500_000,
        ),
      ).toBe(180);
      expect(changed.undo()).toEqual(base);
    },
  );

  it('uses the clear safety fence for an empty or absent graph replacement', () => {
    const hidden = withV2(withLegacy(project(), 'x', curve(60, 80)), 'visual.transform.position', {
      kind: 'vector',
      curve: { x: curve(), y: curve(4, 8) },
    });
    for (const replacement of [undefined, { keyframes: [] }]) {
      refusal(hidden, 'x', { kind: 'replace', curve: replacement }, 'alias-reactivation');
      refusal(project(), 'x', { kind: 'replace', curve: replacement }, 'keyframe-not-found');
    }
    const base = withV2(project(), 'visual.transform.position', {
      kind: 'vector',
      curve: { x: curve(), y: curve(4, 8) },
    });
    const changed = apply(
      base,
      compileVisualTransformAnimationEdit(base, 'target', 'x', {
        kind: 'replace',
        curve: { keyframes: [] },
      }).commands,
    );
    expect(resolveVisualTransformAnimation(changed.project, 'target', 'x').source).toBe('static');
    expect(resolveVisualTransformAnimation(changed.project, 'target', 'y').curve).toEqual(
      curve(4, 8),
    );
    expect(changed.undo()).toEqual(base);
  });

  it.each([
    {
      property: 'x' as const,
      keys: [{ timeUs: 0, value: 100001, interpolation: 'linear' as const }],
    },
    {
      property: 'scaleX' as const,
      keys: [{ timeUs: 0, value: 0, interpolation: 'linear' as const }],
    },
    {
      property: 'rotationDeg' as const,
      keys: [{ timeUs: 0, value: 3601, interpolation: 'linear' as const }],
    },
    { property: 'x' as const, keys: [{ timeUs: 0.5, value: 1, interpolation: 'linear' as const }] },
    {
      property: 'y' as const,
      keys: [{ timeUs: 86_400_000_001, value: 1, interpolation: 'linear' as const }],
    },
    {
      property: 'x' as const,
      keys: [
        { timeUs: 1, value: 1, interpolation: 'linear' as const },
        { timeUs: 1, value: 2, interpolation: 'linear' as const },
      ],
    },
    {
      property: 'y' as const,
      keys: [
        { timeUs: 2, value: 1, interpolation: 'linear' as const },
        { timeUs: 1, value: 2, interpolation: 'linear' as const },
      ],
    },
  ])(
    'rejects invalid replacement graph keys for $property atomically ($keys)',
    ({ property, keys }) => {
      refusal(
        withLegacy(project(), property, curve(1, 2)),
        property,
        {
          kind: 'replace',
          curve: { keyframes: keys },
        },
        'range-invalid',
      );
    },
  );

  it('refuses identical angle and legacy scalar rotation keys as conflicting authorities', () => {
    const identical = curve(350, 10);
    const legacy = withLegacy(project(), 'rotationDeg', identical);
    const angle = withV2(project(), 'rotationDeg', { kind: 'angle', curve: identical });
    expect(
      sampleVisualTransformAnimation(
        resolveVisualTransformAnimation(legacy, 'target', 'rotationDeg'),
        500_000,
      ),
    ).toBe(180);
    expect(
      sampleVisualTransformAnimation(
        resolveVisualTransformAnimation(angle, 'target', 'rotationDeg'),
        500_000,
      ),
    ).toBe(0);
    const overlap = withV2(legacy, 'rotationDeg', { kind: 'angle', curve: identical });
    refusal(overlap, 'rotationDeg', { kind: 'set', timeUs: 500_000, value: 30 }, 'unsupported');
    refusal(overlap, 'rotationDeg', { kind: 'replace', curve: curve(20, 40) }, 'unsupported');
    const canonical = withV2(overlap, 'visual.transform.rotation', {
      kind: 'angle',
      curve: curve(20, 40),
    });
    expect(resolveVisualTransformAnimation(canonical, 'target', 'rotationDeg').curve).toEqual(
      curve(20, 40),
    );
  });

  it('strictly identifies one authority and rejects alternate domains, channels and extra fields', () => {
    const authority = resolveVisualTransformAnimation(project(), 'target', 'x').authority;
    expect(isVisualTransformAnimationAuthority(authority)).toBe(true);
    expect(
      visualTransformAnimationAuthoritiesEqual(authority, {
        ...authority,
        binding: { ...authority.binding },
      }),
    ).toBe(true);
    expect(
      visualTransformAnimationAuthoritiesEqual(authority, { ...authority, component: 'y' }),
    ).toBe(false);
    for (const malformed of [
      { ...authority, source: ['static'] },
      { ...authority, binding: { ...authority.binding, timeDomain: 'clip-local' } },
      { ...authority, binding: { ...authority.binding, ownerKind: 'clip' } },
      { ...authority, component: 'scaleX' },
      { ...authority, valueKind: 'angle' },
      { ...authority, extra: true },
    ])
      expect(isVisualTransformAnimationAuthority(malformed)).toBe(false);
  });
});
