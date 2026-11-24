import { describe, expect, it } from 'vitest';
import { canonicalBindingKey } from '@joy-media/project-schema';
import type { PropertyAnimationV2, VisualObjectV1 } from '@joy-media/project-schema';
import {
  evaluateAnimatedTransform,
  evaluateCameraExpressionTransform,
  evaluateCameraTransform,
  evaluateExpressionTransform,
  evaluateStaticProperty,
  queryActiveIntervals,
} from './properties.js';

describe('active intervals and static properties', () => {
  it('uses end-exclusive intervals and stable timeline order', () => {
    expect(
      queryActiveIntervals(
        [
          { id: 'later', startUs: 0, durationUs: 1_000, order: 2 },
          { id: 'first', startUs: 0, durationUs: 1_000, order: 1 },
          { id: 'ended', startUs: 0, durationUs: 1_000, order: 0 },
        ],
        1_000,
      ),
    ).toEqual([]);
    expect(
      queryActiveIntervals(
        [
          { id: 'later', startUs: 0, durationUs: 1_000, order: 2 },
          { id: 'first', startUs: 0, durationUs: 1_000, order: 1 },
        ],
        999,
      ).map((entity) => entity.id),
    ).toEqual(['first', 'later']);
  });

  it('evaluates static properties without renderer state', () => {
    expect(evaluateStaticProperty({ value: 0.75 })).toBe(0.75);
    expect(evaluateStaticProperty({ value: 0.75, enabled: false })).toBeUndefined();
  });

  it('resolves an animated transform, sampling only keyframed channels', () => {
    const object: VisualObjectV1 = {
      id: 'obj-1',
      kind: 'text',
      transform: {
        x: 0,
        y: 42,
        scaleX: 1,
        scaleY: 1,
        rotationDeg: 0,
        opacity: 1,
        crop: { left: 0, top: 0, right: 0, bottom: 0 },
      },
      animations: {
        x: {
          keyframes: [
            { timeUs: 0, value: 0, interpolation: 'linear' },
            { timeUs: 1_000_000, value: 200, interpolation: 'linear' },
          ],
        },
      },
    };
    expect(evaluateAnimatedTransform(object, 500_000).x).toBeCloseTo(100, 6);
    expect(evaluateAnimatedTransform(object, 500_000).y).toBe(42);
    // No animation → the static transform passes through by reference.
    const staticObject: VisualObjectV1 = { id: 'o', kind: 'shape', transform: object.transform };
    expect(evaluateAnimatedTransform(staticObject, 500_000)).toBe(object.transform);
  });

  it('evaluateCameraTransform: no cameraId reproduces plain parenting (no-camera regression guard)', () => {
    const objects: Readonly<Record<string, VisualObjectV1>> = {
      'obj-1': {
        id: 'obj-1',
        kind: 'text',
        transform: {
          x: 10,
          y: 20,
          scaleX: 1,
          scaleY: 1,
          rotationDeg: 0,
          opacity: 1,
          crop: { left: 0, top: 0, right: 0, bottom: 0 },
        },
      },
    };
    expect(evaluateCameraTransform('obj-1', undefined, objects, 0, 1080)).toEqual(
      evaluateAnimatedTransform(objects['obj-1']!, 0),
    );
  });

  it('evaluateCameraTransform: projects depth-offset layers through a 2.5D camera', () => {
    const baseTransform = {
      x: 100,
      y: 0,
      scaleX: 1,
      scaleY: 1,
      rotationDeg: 0,
      opacity: 1,
      crop: { left: 0, top: 0, right: 0, bottom: 0 },
    };
    const objects: Readonly<Record<string, VisualObjectV1>> = {
      'cam-1': {
        id: 'cam-1',
        kind: 'camera',
        transform: { ...baseTransform, x: 0, positionZ: 0 },
        camera: { fieldOfViewDeg: 54 },
      },
      near: { id: 'near', kind: 'text', transform: { ...baseTransform, positionZ: 500 } },
    };
    const projected = evaluateCameraTransform('near', 'cam-1', objects, 0, 1080);
    expect(projected.x).not.toBe(100); // camera projection actually altered the layer
    expect(Number.isFinite(projected.x)).toBe(true);
    expect(projected.scaleX).toBeGreaterThan(0);
  });

  it('evaluateExpressionTransform: a channel expression overrides the static value', () => {
    const objects: Readonly<Record<string, VisualObjectV1>> = {
      'obj-1': {
        id: 'obj-1',
        kind: 'text',
        transform: {
          x: 10,
          y: 20,
          scaleX: 1,
          scaleY: 1,
          rotationDeg: 0,
          opacity: 1,
          crop: { left: 0, top: 0, right: 0, bottom: 0 },
        },
        expressions: { x: 'time * 100' },
      },
    };
    const result = evaluateExpressionTransform('obj-1', objects, 2_000_000);
    expect(result.transform.x).toBeCloseTo(200, 6);
    expect(result.diagnostics).toEqual([]);
  });

  it('evaluateExpressionTransform: falls back and reports a diagnostic on a bad expression', () => {
    const objects: Readonly<Record<string, VisualObjectV1>> = {
      'obj-1': {
        id: 'obj-1',
        kind: 'text',
        transform: {
          x: 10,
          y: 20,
          scaleX: 1,
          scaleY: 1,
          rotationDeg: 0,
          opacity: 1,
          crop: { left: 0, top: 0, right: 0, bottom: 0 },
        },
        expressions: { x: 'not_a_thing' },
      },
    };
    const result = evaluateExpressionTransform('obj-1', objects, 0);
    expect(result.transform.x).toBe(10); // graceful fallback, never a crash
    expect(result.diagnostics).toHaveLength(1);
    expect(result.diagnostics[0]!.property).toBe('x');
  });

  it('evaluateCameraExpressionTransform: composes an expression-driven camera dolly with a layer expression (WP-10.5)', () => {
    const baseTransform = {
      x: 100,
      y: 0,
      scaleX: 1,
      scaleY: 1,
      rotationDeg: 0,
      opacity: 1,
      crop: { left: 0, top: 0, right: 0, bottom: 0 },
    };
    const objects: Readonly<Record<string, VisualObjectV1>> = {
      'cam-1': {
        id: 'cam-1',
        kind: 'camera',
        transform: { ...baseTransform, x: 0, positionZ: 0 },
        expressions: { positionZ: '-500 + sin(time) * 200' },
        camera: { fieldOfViewDeg: 54 },
      },
      layer: {
        id: 'layer',
        kind: 'text',
        transform: { ...baseTransform, positionZ: 200, opacity: 1 },
        expressions: { opacity: 'clamp(time, 0, 1)' },
      },
    };
    const atHalfSecond = evaluateCameraExpressionTransform(
      'layer',
      'cam-1',
      objects,
      500_000,
      1080,
    );
    expect(atHalfSecond.transform.opacity).toBeCloseTo(0.5, 6);
    expect(Number.isFinite(atHalfSecond.transform.x)).toBe(true);
    expect(atHalfSecond.transform.scaleX).toBeGreaterThan(0);
    expect(atHalfSecond.diagnostics).toEqual([]);
  });

  it('evaluateCameraExpressionTransform samples canonical opacity while preserving the legacy path', () => {
    const object: VisualObjectV1 = {
      id: 'animated-layer',
      kind: 'shape',
      shape: 'rectangle',
      transform: {
        x: 10,
        y: 20,
        scaleX: 1,
        scaleY: 1,
        rotationDeg: 0,
        opacity: 1,
        crop: { left: 0, top: 0, right: 0, bottom: 0 },
      },
      animations: {
        x: {
          keyframes: [
            { timeUs: 0, value: 0, interpolation: 'linear' },
            { timeUs: 1_000_000, value: 100, interpolation: 'linear' },
          ],
        },
      },
    };
    const binding = {
      ownerKind: 'visual-object' as const,
      ownerId: object.id,
      propertyId: 'opacity',
      timeDomain: 'composition' as const,
    };
    const animation: PropertyAnimationV2 = {
      binding,
      value: {
        kind: 'scalar',
        curve: {
          keyframes: [
            { timeUs: 0, value: 0.6, interpolation: 'linear' },
            { timeUs: 1_000_000, value: 0, interpolation: 'linear' },
          ],
        },
      },
    };
    const propertyAnimations = { [canonicalBindingKey(binding)]: animation };
    const objects = { [object.id]: object };
    const legacy = evaluateCameraExpressionTransform(
      object.id,
      undefined,
      objects,
      500_000,
      1080,
    ).transform;
    const canonical = evaluateCameraExpressionTransform(
      object.id,
      undefined,
      objects,
      500_000,
      1080,
      propertyAnimations,
    ).transform;
    const staticZero = evaluateCameraExpressionTransform(
      object.id,
      undefined,
      {
        [object.id]: { ...object, transform: { ...object.transform, opacity: 0 } },
      },
      500_000,
      1080,
      {},
    ).transform;

    expect(legacy).toMatchObject({ x: 50, opacity: 1 });
    expect(canonical).toMatchObject({ x: 50, opacity: 0.3 });
    expect(staticZero.opacity).toBe(0);
  });

  it('evaluateCameraExpressionTransform keeps camera projection, expressions, and legacy channels with canonical opacity', () => {
    const transform = {
      x: 100,
      y: 0,
      scaleX: 1,
      scaleY: 1,
      rotationDeg: 0,
      opacity: 1,
      positionZ: 0,
      crop: { left: 0, top: 0, right: 0, bottom: 0 },
    };
    const camera: VisualObjectV1 = {
      id: 'camera',
      kind: 'camera',
      transform: { ...transform, positionZ: -800 },
      camera: { fieldOfViewDeg: 54 },
    };
    const layer: VisualObjectV1 = {
      id: 'layer',
      kind: 'text',
      transform: { ...transform, positionZ: 400 },
      animations: {
        y: { keyframes: [{ timeUs: 0, value: 3, interpolation: 'linear' }] },
      },
      expressions: { x: 'time * 10', opacity: '0.25' },
    };
    const binding = {
      ownerKind: 'visual-object' as const,
      ownerId: layer.id,
      propertyId: 'opacity',
      timeDomain: 'composition' as const,
    };
    const animation: PropertyAnimationV2 = {
      binding,
      value: {
        kind: 'scalar',
        curve: { keyframes: [{ timeUs: 0, value: 0.9, interpolation: 'linear' }] },
      },
    };
    const objects = { camera, layer };
    const legacy = evaluateCameraExpressionTransform(layer.id, camera.id, objects, 500_000, 1080);
    const withCanonical = evaluateCameraExpressionTransform(
      layer.id,
      camera.id,
      objects,
      500_000,
      1080,
      { [canonicalBindingKey(binding)]: animation },
    );
    expect(withCanonical.transform.x).toBe(legacy.transform.x);
    expect(withCanonical.transform.y).toBe(legacy.transform.y);
    expect(withCanonical.transform.scaleX).toBe(legacy.transform.scaleX);
    expect(withCanonical.transform.opacity).toBe(0.25);
    expect(withCanonical.diagnostics).toEqual(legacy.diagnostics);
  });

  it('evaluateCameraExpressionTransform: no cameraId reproduces evaluateExpressionTransform exactly (no-regression guard)', () => {
    const objects: Readonly<Record<string, VisualObjectV1>> = {
      'obj-1': {
        id: 'obj-1',
        kind: 'text',
        transform: {
          x: 10,
          y: 20,
          scaleX: 1,
          scaleY: 1,
          rotationDeg: 0,
          opacity: 1,
          crop: { left: 0, top: 0, right: 0, bottom: 0 },
        },
        expressions: { x: 'time * 100' },
      },
    };
    expect(evaluateCameraExpressionTransform('obj-1', undefined, objects, 2_000_000, 1080)).toEqual(
      evaluateExpressionTransform('obj-1', objects, 2_000_000),
    );
  });
});
