import { describe, expect, it } from 'vitest';
import {
  canonicalBindingKey,
  type PropertyAnimationV2,
  type VisualObjectV1,
} from '@joy-media/project-schema';
import {
  evaluateUniversalObjectTransform,
  evaluateUniversalCameraTransform,
  evaluateUniversalWorldTransform,
  hasUniversalTransformAnimation,
} from './universal-transform.js';

const baseObject = (id: string, overrides: Partial<VisualObjectV1> = {}): VisualObjectV1 => ({
  id,
  kind: 'shape',
  shape: 'rectangle',
  transform: {
    x: 0,
    y: 0,
    scaleX: 1,
    scaleY: 1,
    rotationDeg: 0,
    opacity: 1,
    crop: { left: 0, top: 0, right: 0, bottom: 0 },
  },
  ...overrides,
});

function animation(binding: PropertyAnimationV2['binding'], value: PropertyAnimationV2['value']) {
  return { [canonicalBindingKey(binding)]: { binding, value } };
}

describe('universal transform evaluation', () => {
  it('samples a V2 position vector before parent composition', () => {
    const parent = baseObject('parent', { transform: { ...baseObject('x').transform, x: 10 } });
    const child = baseObject('child', { parentId: parent.id });
    const binding = {
      ownerKind: 'visual-object' as const,
      ownerId: child.id,
      propertyId: 'visual.transform.position',
      timeDomain: 'composition' as const,
    };
    const animations = animation(binding, {
      kind: 'vector',
      curve: {
        x: {
          keyframes: [
            { timeUs: 0, value: 0, interpolation: 'linear' as const },
            { timeUs: 1_000_000, value: 100, interpolation: 'linear' as const },
          ],
        },
        y: {
          keyframes: [
            { timeUs: 0, value: 0, interpolation: 'linear' as const },
            { timeUs: 1_000_000, value: 50, interpolation: 'linear' as const },
          ],
        },
      },
    });
    const objects = { [parent.id]: parent, [child.id]: child };

    expect(
      evaluateUniversalWorldTransform(child.id, objects, 500_000, animations).transform,
    ).toMatchObject({
      x: 60,
      y: 25,
    });
    expect(hasUniversalTransformAnimation(child.id, animations)).toBe(true);
  });

  it('keeps legacy scalar curves and spatial paths active when no V2 binding exists', () => {
    const object = baseObject('path', {
      animations: {
        opacity: {
          keyframes: [
            { timeUs: 0, value: 0, interpolation: 'linear' },
            { timeUs: 1_000_000, value: 1, interpolation: 'linear' },
          ],
        },
      },
      spatialPath: {
        keyframes: [
          { timeUs: 0, point: { x: 0, y: 0 }, interpolation: 'linear' },
          { timeUs: 1_000_000, point: { x: 100, y: 40 }, interpolation: 'linear' },
        ],
      },
    });
    const result = evaluateUniversalObjectTransform(object, { [object.id]: object }, 500_000);

    expect(result.transform).toMatchObject({ x: 50, y: 20, opacity: 0.5 });
    expect(hasUniversalTransformAnimation(object.id, undefined)).toBe(false);
  });

  it('keeps expressions above V2 values for their own channels', () => {
    const object = baseObject('expression', { expressions: { opacity: '0.25' } });
    const binding = {
      ownerKind: 'visual-object' as const,
      ownerId: object.id,
      propertyId: 'visual.transform.opacity',
      timeDomain: 'composition' as const,
    };
    const animations = animation(binding, {
      kind: 'scalar',
      curve: { keyframes: [{ timeUs: 0, value: 0.9, interpolation: 'linear' }] },
    });

    expect(
      evaluateUniversalObjectTransform(object, { [object.id]: object }, 0, animations).transform
        .opacity,
    ).toBe(0.25);
  });

  it('samples camera positionZ, roll, and field of view through universal bindings', () => {
    const camera = baseObject('camera', {
      kind: 'camera',
      transform: { ...baseObject('camera-base').transform, rotationDeg: 10, positionZ: -800 },
      camera: { fieldOfViewDeg: 54 },
    });
    const layer = baseObject('layer', {
      transform: { ...baseObject('layer-base').transform, x: 100, positionZ: 400 },
    });
    const cameraZ = {
      ownerKind: 'visual-object' as const,
      ownerId: camera.id,
      propertyId: 'positionZ',
      timeDomain: 'composition' as const,
    };
    const cameraRoll = {
      ownerKind: 'visual-object' as const,
      ownerId: camera.id,
      propertyId: 'rotationDeg',
      timeDomain: 'composition' as const,
    };
    const cameraFov = {
      ownerKind: 'visual-object' as const,
      ownerId: camera.id,
      propertyId: 'camera.fieldOfView',
      timeDomain: 'composition' as const,
    };
    const animations = {
      ...animation(cameraZ, {
        kind: 'scalar',
        curve: { keyframes: [{ timeUs: 0, value: -400, interpolation: 'linear' as const }] },
      }),
      ...animation(cameraRoll, {
        kind: 'scalar',
        curve: { keyframes: [{ timeUs: 0, value: 40, interpolation: 'linear' as const }] },
      }),
      ...animation(cameraFov, {
        kind: 'scalar',
        curve: { keyframes: [{ timeUs: 0, value: 90, interpolation: 'linear' as const }] },
      }),
    };

    const result = evaluateUniversalCameraTransform(
      layer.id,
      camera.id,
      { [camera.id]: camera, [layer.id]: layer },
      0,
      1080,
      animations,
    );

    expect(result.transform.rotationDeg).toBe(40);
    expect(result.transform.scaleX).toBeCloseTo(540 / 800);
    expect(hasUniversalTransformAnimation(camera.id, animations)).toBe(true);
  });

  it('samples V2 rig and layer depth at absolute time and keeps expression precedence', () => {
    const rig = baseObject('rig', {
      kind: 'null',
      transform: { ...baseObject('r').transform, positionZ: -100 },
    });
    const camera = baseObject('camera', {
      kind: 'camera',
      parentId: rig.id,
      transform: { ...baseObject('c').transform, positionZ: -400 },
      camera: { fieldOfViewDeg: 90 },
    });
    const layer = baseObject('layer', {
      transform: { ...baseObject('l').transform, x: 100, positionZ: 500 },
    });
    const objects = { rig, camera, layer };
    const makeDepth = (ownerId: string, first: number, last: number) =>
      animation(
        { ownerKind: 'visual-object', ownerId, propertyId: 'positionZ', timeDomain: 'composition' },
        {
          kind: 'scalar',
          curve: {
            keyframes: [
              { timeUs: 0, value: first, interpolation: 'linear' },
              { timeUs: 1_000_000, value: last, interpolation: 'linear' },
            ],
          },
        },
      );
    const animations = { ...makeDepth('rig', -100, 100), ...makeDepth('layer', 500, 700) };
    const sample = (time: number) =>
      evaluateUniversalCameraTransform('layer', 'camera', objects, time, 1080, animations)
        .transform;
    expect(sample(0).scaleX).toBeCloseTo(540 / 1000);
    expect(sample(500_000).scaleX).toBeCloseTo(540 / 1000);
    expect(sample(1_000_000).scaleX).toBeCloseTo(540 / 1000);
    expect(sample(500_000)).toEqual(sample(500_000));
    const expressionRig = { ...rig, expressions: { positionZ: '200' } };
    const expressionResult = evaluateUniversalCameraTransform(
      'layer',
      'camera',
      { ...objects, rig: expressionRig },
      500_000,
      1080,
      animations,
    );
    expect(expressionResult.transform.scaleX).toBeCloseTo(540 / 800);
    expect(expressionResult.diagnostics).toEqual([]);
  });
});
