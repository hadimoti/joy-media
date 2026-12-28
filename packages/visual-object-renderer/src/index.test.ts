import { describe, it, expect } from 'vitest';
import {
  visualObjectToRenderNode,
  buildRenderFrameIR,
  buildRenderFrameIRFromProject,
  transformToRenderTransform,
  isTransitionActive,
  transitionProgress,
  clipTimesFromTracks,
  sampleEffectParams,
  sampleTransitionParams,
} from './index.js';
import type { ResolvedObject } from './index.js';
import type { JoyProjectV1, TransitionV1, VisualObjectV1 } from '@joy-media/project-schema';
import { DEFAULT_TEXT_STYLE_V1, canonicalBindingKey } from '@joy-media/project-schema';
import { validateRenderFrameIR } from '@joy-media/render-ir';
import { resolveTransitionUniforms } from '@joy-media/transition-shaders';

function makeObject(
  overrides: Partial<VisualObjectV1> & { id: string; kind: VisualObjectV1['kind'] },
): VisualObjectV1 {
  return {
    transform: {
      x: 100,
      y: 200,
      scaleX: 1,
      scaleY: 1,
      rotationDeg: 0,
      opacity: 1,
      crop: { left: 0, top: 0, right: 0, bottom: 0 },
    },
    ...overrides,
  };
}

function resolved(obj: VisualObjectV1): ResolvedObject {
  return { object: obj, transform: obj.transform };
}

describe('visualObjectToRenderNode', () => {
  it('returns undefined for null objects (controllers)', () => {
    const obj = makeObject({ id: 'null-1', kind: 'null' });
    expect(visualObjectToRenderNode(resolved(obj))).toBeUndefined();
  });

  it('returns undefined for camera objects (controllers)', () => {
    const obj = makeObject({ id: 'cam-1', kind: 'camera', camera: { fieldOfViewDeg: 60 } });
    expect(visualObjectToRenderNode(resolved(obj))).toBeUndefined();
  });

  it('maps text objects to text nodes', () => {
    const obj = makeObject({ id: 'text-1', kind: 'text', text: 'Hello' });
    const node = visualObjectToRenderNode(resolved(obj));
    expect(node).toBeDefined();
    if (node === undefined || node.kind !== 'text') throw new Error('expected a text node');
    expect(node.text).toBe('Hello');
    expect(node.id).toBe('text-1');
  });

  it('preserves automatic direction and logical alignment for the browser renderer', () => {
    const obj = makeObject({
      id: 'rtl-auto',
      kind: 'text',
      text: 'سلام',
      textStyle: { ...DEFAULT_TEXT_STYLE_V1, direction: 'auto', align: 'start' },
    });
    const node = visualObjectToRenderNode(resolved(obj));
    expect(node).toMatchObject({ kind: 'text', direction: 'auto', align: 'start' });
    expect(() =>
      validateRenderFrameIR({
        version: 1,
        compositionId: 'root',
        timeUs: 0,
        viewport: { width: 1080, height: 1920, dpr: 1 },
        background: { r: 0, g: 0, b: 0, a: 255 },
        nodes: node === undefined ? [] : [node],
      }),
    ).not.toThrow();
  });

  it('defaults legacy text styles without a direction to automatic direction', () => {
    const obj = makeObject({ id: 'rtl-legacy', kind: 'text', text: 'سلام' });
    const node = visualObjectToRenderNode(resolved(obj));

    expect(node).toMatchObject({ kind: 'text', direction: 'auto' });
  });

  it('maps image objects to sprite nodes with placeholder dimensions', () => {
    const obj = makeObject({ id: 'img-1', kind: 'image', assetId: 'asset-a' });
    const node = visualObjectToRenderNode(resolved(obj));
    expect(node).toBeDefined();
    if (node === undefined || node.kind !== 'sprite') throw new Error('expected a sprite node');
    expect(node.width).toBe(100);
    expect(node.height).toBe(100);
  });

  it('maps shape objects to sprite nodes', () => {
    const obj = makeObject({ id: 'rect-1', kind: 'shape', shape: 'rectangle' });
    const node = visualObjectToRenderNode(resolved(obj));
    expect(node).toBeDefined();
    expect(node!.kind).toBe('sprite');
  });

  it('preserves opacity from the resolved transform', () => {
    const obj = makeObject({
      id: 'faded',
      kind: 'text',
      text: 'x',
      transform: { ...makeObject({ id: 'x', kind: 'text' }).transform, opacity: 0.5 },
    });
    const node = visualObjectToRenderNode(resolved(obj));
    expect(node).toBeDefined();
    expect(node!.opacity).toBe(0.5);
  });

  it('uses optional composition viewport for html-scene nodes and defaults to 1080x1920', () => {
    const obj = makeObject({ id: 'scene-1', kind: 'html-scene', agentSceneId: 's1' });
    expect(visualObjectToRenderNode(resolved(obj))).toMatchObject({
      kind: 'video-frame',
      width: 1080,
      height: 1920,
    });
    for (const vp of [
      { width: 1920, height: 1080 },
      { width: 3840, height: 2160 },
      { width: 1080, height: 1080 },
      { width: 1080, height: 1350 },
    ]) {
      const node = visualObjectToRenderNode(
        resolved(obj),
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        vp,
      );
      expect(node).toMatchObject({ kind: 'video-frame', width: vp.width, height: vp.height });
      const frame = buildRenderFrameIR('comp-1', 0, vp.width, vp.height, [resolved(obj)]);
      expect(frame.nodes[0]).toMatchObject({
        kind: 'video-frame',
        width: vp.width,
        height: vp.height,
      });
    }
  });
});

describe('transformToRenderTransform', () => {
  it('converts VisualObjectTransformV1 to Transform2D', () => {
    const result = transformToRenderTransform({
      x: 10,
      y: 20,
      scaleX: 2,
      scaleY: 0.5,
      rotationDeg: 45,
      opacity: 1,
      positionZ: 100,
      crop: { left: 0, top: 0, right: 0, bottom: 0 },
    });
    expect(result.translateX).toBe(10);
    expect(result.translateY).toBe(20);
    expect(result.scaleX).toBe(2);
    expect(result.scaleY).toBe(0.5);
  });

  it('passes through non-zero crop fractions and omits a zero crop', () => {
    const base = transformToRenderTransform({
      x: 10,
      y: 20,
      scaleX: 2,
      scaleY: 1.5,
      rotationDeg: 0,
      opacity: 1,
      crop: { left: 0, top: 0, right: 0, bottom: 0 },
    });
    expect(base).not.toHaveProperty('crop');

    const cropped = transformToRenderTransform({
      x: 10,
      y: 20,
      scaleX: 2,
      scaleY: 1.5,
      rotationDeg: 0,
      opacity: 1,
      crop: { left: 0.25, top: 0.125, right: 0.1, bottom: 0.25 },
    });
    expect(cropped).toEqual({
      translateX: 10,
      translateY: 20,
      scaleX: 2,
      scaleY: 1.5,
      crop: { left: 0.25, top: 0.125, right: 0.1, bottom: 0.25 },
    });
  });
});

describe('buildRenderFrameIR', () => {
  it.each([
    { width: 1920, height: 1080, expectedMaxWidth: 1728 },
    { width: 1080, height: 1920, expectedMaxWidth: 972 },
  ])(
    'sets the default text width inside the safe area for $width×$height',
    ({ width, height, expectedMaxWidth }) => {
      const title = makeObject({ id: 'title', kind: 'text', text: 'A long title' });
      const frame = buildRenderFrameIR('root', 0, width, height, [resolved(title)]);

      expect(frame.nodes[0]).toMatchObject({ kind: 'text', maxWidth: expectedMaxWidth });
    },
  );

  it.each([
    { rotationDeg: 90, expectedMaxWidth: 972 },
    { rotationDeg: 270, expectedMaxWidth: 972 },
    { rotationDeg: 45, expectedMaxWidth: 1728 },
  ])(
    'uses the dimension the text runs along at $rotationDeg degrees',
    ({ rotationDeg, expectedMaxWidth }) => {
      const base = makeObject({ id: 'base', kind: 'text' }).transform!;
      const title = makeObject({
        id: `title-${rotationDeg}`,
        kind: 'text',
        text: 'A long title',
        transform: { ...base, rotationDeg },
      });
      const frame = buildRenderFrameIR('root', 0, 1920, 1080, [resolved(title)]);

      expect(frame.nodes[0]).toMatchObject({ kind: 'text', maxWidth: expectedMaxWidth });
    },
  );

  it('uses an explicit text maxWidth in place of the default safe width', () => {
    const base = makeObject({ id: 'base', kind: 'text' }).transform!;
    const title = makeObject({
      id: 'title',
      kind: 'text',
      text: 'A long title',
      transform: { ...base, rotationDeg: 90 },
      textStyle: {
        ...DEFAULT_TEXT_STYLE_V1,
        maxWidth: 640,
      } as unknown as NonNullable<VisualObjectV1['textStyle']>,
    });
    const frame = buildRenderFrameIR('root', 0, 1920, 1080, [resolved(title)]);

    expect(frame.nodes[0]).toMatchObject({ kind: 'text', maxWidth: 640 });
  });

  it('uses the universal project transform resolver for the shared preview/export IR', () => {
    const object = makeObject({ id: 'v2-position', kind: 'shape', shape: 'rectangle' });
    const binding = {
      ownerKind: 'visual-object' as const,
      ownerId: object.id,
      propertyId: 'visual.transform.position',
      timeDomain: 'composition' as const,
    };
    const project = {
      visualObjects: { [object.id]: object },
      compositions: {
        root: {
          id: 'root',
          name: 'Root',
          width: 100,
          height: 100,
          pixelAspectRatio: { numerator: 1, denominator: 1 },
          frameRate: { numerator: 30, denominator: 1 },
          durationUs: 1_000_000,
          background: '#000000',
          tracks: [],
        },
      },
      propertyAnimations: {
        [canonicalBindingKey(binding)]: {
          binding,
          value: {
            kind: 'vector',
            curve: {
              x: {
                keyframes: [
                  { timeUs: 0, value: 0, interpolation: 'linear' },
                  { timeUs: 1_000_000, value: 80, interpolation: 'linear' },
                ],
              },
              y: {
                keyframes: [
                  { timeUs: 0, value: 0, interpolation: 'linear' },
                  { timeUs: 1_000_000, value: 40, interpolation: 'linear' },
                ],
              },
            },
          },
        },
      },
    } as unknown as JoyProjectV1;

    const frame = buildRenderFrameIRFromProject(project, 'root', 500_000, 100, 100);
    const node = frame.nodes[0];
    expect(node?.transform).toMatchObject({ translateX: 40, translateY: 20 });
    expect(() => validateRenderFrameIR(frame)).not.toThrow();
  });

  it('samples camera depth, roll, and FOV through the universal binding map', () => {
    const camera = makeObject({
      id: 'camera-1',
      kind: 'camera',
      transform: {
        ...makeObject({ id: 'camera-base', kind: 'camera' }).transform,
        positionZ: -800,
      },
      camera: { fieldOfViewDeg: 54 },
    });
    const layer = makeObject({
      id: 'layer-1',
      kind: 'shape',
      shape: 'rectangle',
      transform: { ...makeObject({ id: 'layer-base', kind: 'shape' }).transform, positionZ: 400 },
    });
    const cameraZBinding = {
      ownerKind: 'visual-object' as const,
      ownerId: camera.id,
      propertyId: 'positionZ',
      timeDomain: 'composition' as const,
    };
    const cameraFovBinding = {
      ownerKind: 'visual-object' as const,
      ownerId: camera.id,
      propertyId: 'camera.fieldOfView',
      timeDomain: 'composition' as const,
    };
    const project = {
      visualObjects: { [camera.id]: camera, [layer.id]: layer },
      compositions: {
        root: {
          id: 'root',
          name: 'Root',
          width: 100,
          height: 100,
          pixelAspectRatio: { numerator: 1, denominator: 1 },
          frameRate: { numerator: 30, denominator: 1 },
          durationUs: 1_000_000,
          background: '#000000',
          tracks: [],
          activeCameraId: camera.id,
        },
      },
      propertyAnimations: {
        [canonicalBindingKey(cameraZBinding)]: {
          binding: cameraZBinding,
          value: {
            kind: 'scalar',
            curve: {
              keyframes: [
                { timeUs: 0, value: -800, interpolation: 'linear' },
                { timeUs: 1_000_000, value: -400, interpolation: 'linear' },
              ],
            },
          },
        },
        [canonicalBindingKey(cameraFovBinding)]: {
          binding: cameraFovBinding,
          value: {
            kind: 'scalar',
            curve: {
              keyframes: [
                { timeUs: 0, value: 54, interpolation: 'linear' },
                { timeUs: 1_000_000, value: 90, interpolation: 'linear' },
              ],
            },
          },
        },
      },
    } as unknown as JoyProjectV1;

    const start = buildRenderFrameIRFromProject(project, 'root', 0, 100, 100);
    const middle = buildRenderFrameIRFromProject(project, 'root', 500_000, 100, 100);
    const startTransform = start.nodes[0]?.transform;
    const middleTransform = middle.nodes[0]?.transform;
    expect(startTransform).toBeDefined();
    expect(middleTransform).toBeDefined();
    expect(middleTransform?.scaleX).toBeLessThan(startTransform?.scaleX ?? Infinity);
  });

  it('samples output color animation before publishing the shared render IR', () => {
    const object = makeObject({ id: 'color-output', kind: 'shape', shape: 'rectangle' });
    const binding = {
      ownerKind: 'color-output' as const,
      ownerId: 'output',
      propertyId: 'adjust.exposure',
      timeDomain: 'output' as const,
    };
    const project = {
      visualObjects: { [object.id]: object },
      compositions: {
        root: {
          id: 'root',
          name: 'Root',
          width: 100,
          height: 100,
          pixelAspectRatio: { numerator: 1, denominator: 1 },
          frameRate: { numerator: 30, denominator: 1 },
          durationUs: 1_000_000,
          background: '#000000',
          tracks: [],
        },
      },
      colorGrade: {
        version: 2,
        enabled: true,
        adjust: { exposure: 0 },
      },
      propertyAnimations: {
        [canonicalBindingKey(binding)]: {
          binding,
          value: {
            kind: 'scalar',
            curve: {
              keyframes: [
                { timeUs: 0, value: 0, interpolation: 'linear' },
                { timeUs: 1_000_000, value: 2, interpolation: 'linear' },
              ],
            },
          },
        },
      },
    } as unknown as JoyProjectV1;
    const frame = buildRenderFrameIRFromProject(project, 'root', 500_000, 100, 100);
    expect(frame.colorGrade?.adjust?.exposure).toBe(1);
  });

  it('produces a valid RenderFrameIR from resolved objects', () => {
    const objects: ResolvedObject[] = [
      resolved(
        makeObject({
          id: 'a',
          kind: 'image',
          transform: { ...makeObject({ id: 'a', kind: 'image' }).transform, x: 0, y: 0 },
        }),
      ),
      resolved(
        makeObject({
          id: 'b',
          kind: 'text',
          text: 'Hi',
          transform: { ...makeObject({ id: 'b', kind: 'text' }).transform, y: 50 },
        }),
      ),
      resolved(
        makeObject({
          id: 'null',
          kind: 'null',
          transform: { ...makeObject({ id: 'null', kind: 'null' }).transform, x: 200, y: 300 },
        }),
      ),
    ];

    const frame = buildRenderFrameIR('comp-1', 0, 1920, 1080, objects);

    // Should not throw
    expect(() => validateRenderFrameIR(frame)).not.toThrow();

    expect(frame.compositionId).toBe('comp-1');
    expect(frame.timeUs).toBe(0);
    expect(frame.viewport.width).toBe(1920);
    expect(frame.viewport.height).toBe(1080);

    // null object should be excluded
    expect(frame.nodes.length).toBe(2);
    expect(frame.nodes[0]!.kind).toBe('sprite');
    expect(frame.nodes[1]!.kind).toBe('text');
  });

  it('returns empty nodes array when all objects are controllers', () => {
    const objects: ResolvedObject[] = [
      resolved(makeObject({ id: 'n', kind: 'null' })),
      resolved(makeObject({ id: 'c', kind: 'camera', camera: { fieldOfViewDeg: 60 } })),
    ];
    const frame = buildRenderFrameIR('c', 0, 100, 100, objects);
    expect(frame.nodes).toHaveLength(0);
    expect(() => validateRenderFrameIR(frame)).not.toThrow();
  });

  it('produces deterministic output for the same input', () => {
    const obj = resolved(makeObject({ id: 'img', kind: 'image' }));
    const a = buildRenderFrameIR('c', 0, 480, 360, [obj]);
    const b = buildRenderFrameIR('c', 0, 480, 360, [obj]);
    expect(a).toEqual(b);
  });

  it('keeps a picture and a title on the same layer so the title is not hidden behind the photo', () => {
    const image = resolved(makeObject({ id: 'photo', kind: 'image' }));
    const title = resolved(makeObject({ id: 'title', kind: 'text', text: 'Hello' }));
    const frame = buildRenderFrameIR('c', 0, 1920, 1080, [image, title], {
      imageSizesByObjectId: { photo: { width: 1920, height: 1080 } },
    });
    const zIndexOf = (id: string) => frame.nodes.find((node) => node.id === id)?.zIndex;
    expect(zIndexOf('photo')).toBe(zIndexOf('title'));
    // Equal layers draw in the order of the frame: the title comes after the picture, so it is on top.
    expect(frame.nodes.map((node) => node.id)).toEqual(['photo', 'title']);
  });

  it('accepts track-plan z-order without kind-specific image priority', () => {
    const image = resolved(makeObject({ id: 'image-layer', kind: 'image' }));
    const text = resolved(makeObject({ id: 'text-layer', kind: 'text', text: 'layer' }));
    const frame = buildRenderFrameIR('c', 0, 480, 360, [image, text], {
      imageSizesByObjectId: { 'image-layer': { width: 40, height: 40 } },
      zIndexByObjectId: { 'image-layer': 1, 'text-layer': 2 },
    });
    expect(frame.nodes.find((node) => node.id === 'image-layer')?.zIndex).toBe(1);
    expect(frame.nodes.find((node) => node.id === 'text-layer')?.zIndex).toBe(2);
  });

  it('attaches per-object effects and master color grade', () => {
    const obj = resolved(makeObject({ id: 'img', kind: 'image' }));
    const frame = buildRenderFrameIR('c', 0, 100, 100, [obj], {
      colorGrade: { lift: 0.1, gamma: 1.1, gain: 0.9, saturation: 0.8 },
      effectsByObjectId: {
        img: [
          { id: 'e1', effectId: 'blur', enabled: true, params: { amount: 4 } },
          { id: 'e2', effectId: 'grain', enabled: false, params: { amount: 0.2 } },
        ],
      },
    });
    expect(frame.colorGrade).toEqual({
      lift: 0.1,
      gamma: 1.1,
      gain: 0.9,
      saturation: 0.8,
    });
    const sprite = frame.nodes[0];
    expect(sprite?.kind).toBe('sprite');
    if (sprite?.kind !== 'sprite') throw new Error('expected sprite');
    expect(sprite.effects).toEqual([
      { id: 'e1', kind: 'blur', enabled: true, params: { amount: 4 } },
      { id: 'e2', kind: 'grain', enabled: false, params: { amount: 0.2 } },
    ]);
  });

  it('samples an effect parameter curve before emitting the shared Render IR', () => {
    const effect = {
      id: 'e1',
      effectId: 'brightness-contrast',
      enabled: true,
      params: { brightness: 0 },
      animations: {
        brightness: {
          keyframes: [
            { timeUs: 0, value: 0, interpolation: 'linear' as const },
            { timeUs: 1_000_000, value: 1, interpolation: 'linear' as const },
          ],
        },
      },
    };
    expect(sampleEffectParams(effect, 500_000)).toEqual({ brightness: 0.5 });
    const frame = buildRenderFrameIR(
      'c',
      500_000,
      100,
      100,
      [resolved(makeObject({ id: 'img', kind: 'image' }))],
      {
        effectsByObjectId: { img: [effect] },
      },
    );
    const sprite = frame.nodes[0];
    if (sprite?.kind !== 'sprite') throw new Error('expected sprite');
    expect(sprite.effects?.[0]?.params).toEqual({ brightness: 0.5 });
  });

  it('prefers the universal object-effect binding while preserving legacy fallback', () => {
    const effect = {
      id: 'e-v2',
      effectId: 'brightness-contrast',
      enabled: true,
      params: { brightness: 0 },
      animations: {
        brightness: {
          keyframes: [
            { timeUs: 0, value: 0, interpolation: 'linear' as const },
            { timeUs: 1_000_000, value: 1, interpolation: 'linear' as const },
          ],
        },
      },
    };
    const binding = {
      ownerKind: 'object-effect' as const,
      ownerId: effect.id,
      propertyId: 'brightness',
      timeDomain: 'composition' as const,
    };
    expect(
      sampleEffectParams(effect, 500_000, {
        [canonicalBindingKey(binding)]: {
          binding,
          value: {
            kind: 'scalar',
            curve: {
              keyframes: [
                { timeUs: 0, value: 2, interpolation: 'linear' },
                { timeUs: 1_000_000, value: 4, interpolation: 'linear' },
              ],
            },
          },
        },
      }),
    ).toEqual({ brightness: 3 });
  });
});

describe('transition timing', () => {
  const transition: TransitionV1 = {
    id: 't1',
    trackId: 'track-v',
    leftClipId: 'left',
    rightClipId: 'right',
    type: 'dissolve',
    durationUs: 1_000_000,
  };
  const clipTimes = clipTimesFromTracks([
    {
      clips: [
        { id: 'left', startUs: 0 },
        { id: 'right', startUs: 5_000_000 },
      ],
    },
  ]);

  it('is inactive outside the right-clip junction window', () => {
    expect(isTransitionActive(transition, 3_000_000, clipTimes)).toBe(false);
    expect(isTransitionActive(transition, 5_000_000, clipTimes)).toBe(false);
  });

  it('is active in [startUs - durationUs, startUs)', () => {
    expect(isTransitionActive(transition, 4_000_000, clipTimes)).toBe(true);
    expect(isTransitionActive(transition, 4_999_999, clipTimes)).toBe(true);
  });

  it('computes progress relative to the junction window', () => {
    expect(transitionProgress(transition, 4_000_000, clipTimes)).toBe(0);
    expect(transitionProgress(transition, 4_500_000, clipTimes)).toBe(0.5);
    expect(transitionProgress(transition, 4_999_999, clipTimes)).toBeCloseTo(0.999999, 5);
  });

  it('emits a transition node only while active', () => {
    const objects: ResolvedObject[] = [
      resolved(makeObject({ id: 'a', kind: 'shape', shape: 'rectangle' })),
    ];
    const inactive = buildRenderFrameIR('c', 0, 100, 100, objects, {
      transitions: [transition],
      clipTimes,
    });
    expect(inactive.nodes.some((n) => n.kind === 'transition')).toBe(false);

    const active = buildRenderFrameIR('c', 4_500_000, 100, 100, objects, {
      transitions: [transition],
      clipTimes,
    });
    const node = active.nodes.find((n) => n.kind === 'transition');
    expect(node?.kind).toBe('transition');
    if (node?.kind !== 'transition') throw new Error('expected transition');
    expect(node.progress).toBe(0.5);
    expect(node.transitionType).toBe('dissolve');
    // `dissolve` was removed as a double in T-V08 and opens as the kept `gl:fade`.
    expect(node.shaderId).toBe('gl:fade');
  });

  it('maps curated gl:* types onto TransitionNode.shaderId + params', () => {
    const glTransition: TransitionV1 = {
      id: 't-gl',
      trackId: 'track-v',
      leftClipId: 'left',
      rightClipId: 'right',
      type: 'gl:CrossZoom',
      durationUs: 1_000_000,
      params: { strength: 0.4 },
    };
    const active = buildRenderFrameIR('c', 4_500_000, 100, 100, [], {
      transitions: [glTransition],
      clipTimes,
    });
    const node = active.nodes.find((n) => n.kind === 'transition');
    expect(node?.kind).toBe('transition');
    if (node?.kind !== 'transition') throw new Error('expected transition');
    expect(node.shaderId).toBe('gl:CrossZoom');
    expect(node.transitionType).toBe('gl:CrossZoom');
    expect(node.params).toEqual({ strength: 0.4 });
    expect(node.leftClipId).toBe('left');
    expect(node.rightClipId).toBe('right');
    expect(node.color.a).toBe(0);
  });

  it('passes stored direction and colour components to the transition node (T-V08 review)', () => {
    const slide: TransitionV1 = {
      id: 't-slide',
      trackId: 'track-v',
      leftClipId: 'left',
      rightClipId: 'right',
      type: 'slide',
      durationUs: 1_000_000,
      params: { 'direction.x': 0, 'direction.y': -1 },
    };
    const crop: TransitionV1 = {
      ...slide,
      id: 't-crop',
      type: 'gl:CircleCrop',
      params: { 'bgcolor.r': 1, 'bgcolor.g': 1, 'bgcolor.b': 1 },
    };
    const nodeFor = (item: TransitionV1) => {
      const frame = buildRenderFrameIR('c', 4_500_000, 100, 100, [], {
        transitions: [item],
        clipTimes,
      });
      const node = frame.nodes.find((n) => n.kind === 'transition');
      if (node?.kind !== 'transition') throw new Error('expected transition');
      return node;
    };
    expect(nodeFor(slide).shaderId).toBe('gl:Directional');
    expect(nodeFor(slide).params).toEqual({ 'direction.x': 0, 'direction.y': -1 });
    expect(nodeFor(crop).params).toEqual({ 'bgcolor.r': 1, 'bgcolor.g': 1, 'bgcolor.b': 1 });
  });

  it('carries an animated default vector component into the renderer uniform', () => {
    const transition: TransitionV1 = {
      id: 'slide-1',
      trackId: 'v',
      leftClipId: 'a',
      rightClipId: 'b',
      type: 'slide',
      durationUs: 1_000_000,
    };
    const binding = {
      ownerKind: 'transition' as const,
      ownerId: transition.id,
      propertyId: 'direction.y',
      timeDomain: 'transition-local' as const,
    };
    const propertyAnimations = {
      [canonicalBindingKey(binding)]: {
        binding,
        value: {
          kind: 'scalar' as const,
          curve: {
            keyframes: [
              { timeUs: 0, value: 0, interpolation: 'linear' as const },
              { timeUs: 1_000_000, value: 1, interpolation: 'linear' as const },
            ],
          },
        },
      },
    };
    const frame = buildRenderFrameIR('c', 4_500_000, 100, 100, [], {
      transitions: [transition],
      clipTimes: clipTimesFromTracks([
        {
          clips: [
            { id: 'a', startUs: 0 },
            { id: 'b', startUs: 5_000_000 },
          ],
        },
      ]),
      propertyAnimations,
    });
    const node = frame.nodes.find((item) => item.kind === 'transition');
    if (node?.kind !== 'transition') throw new Error('expected transition');
    expect(
      resolveTransitionUniforms(node.shaderId, node.params).find((u) => u.name === 'direction')
        ?.value,
    ).toEqual([1, 0.5]);
  });

  it('samples transition uniforms in transition-local time', () => {
    const animated: TransitionV1 = {
      ...transition,
      id: 't-animated',
      type: 'gl:fadegrayscale',
      params: { intensity: 0.2 },
    };
    const binding = {
      ownerKind: 'transition' as const,
      ownerId: animated.id,
      propertyId: 'intensity',
      timeDomain: 'transition-local' as const,
    };
    const propertyAnimations = {
      [canonicalBindingKey(binding)]: {
        binding,
        value: {
          kind: 'scalar' as const,
          curve: {
            keyframes: [
              { timeUs: 0, value: 0.2, interpolation: 'linear' as const },
              { timeUs: 1_000_000, value: 0.8, interpolation: 'linear' as const },
            ],
          },
        },
      },
    };
    expect(sampleTransitionParams(animated, 4_500_000, clipTimes, propertyAnimations)).toEqual({
      intensity: 0.5,
    });
    const active = buildRenderFrameIR('c', 4_500_000, 100, 100, [], {
      transitions: [animated],
      clipTimes,
      propertyAnimations,
    });
    const node = active.nodes.find((item) => item.kind === 'transition');
    expect(node?.kind).toBe('transition');
    if (node?.kind !== 'transition') throw new Error('expected transition');
    expect(node.params).toEqual({ intensity: 0.5 });
  });

  it('clamps the transition-local range start at 0 when the right clip starts before the duration', () => {
    const animated: TransitionV1 = {
      ...transition,
      id: 't-short',
      type: 'gl:fadegrayscale',
      durationUs: 1_000_000,
      params: { intensity: 0.2 },
    };
    const shortTimes = clipTimesFromTracks([
      {
        clips: [
          { id: 'left', startUs: 0 },
          { id: 'right', startUs: 200_000 },
        ],
      },
    ]);
    const binding = {
      ownerKind: 'transition' as const,
      ownerId: animated.id,
      propertyId: 'intensity',
      timeDomain: 'transition-local' as const,
    };
    const propertyAnimations = {
      [canonicalBindingKey(binding)]: {
        binding,
        value: {
          kind: 'scalar' as const,
          curve: {
            keyframes: [
              { timeUs: 0, value: 0.2, interpolation: 'linear' as const },
              { timeUs: 1_000_000, value: 0.8, interpolation: 'linear' as const },
            ],
          },
        },
      },
    };
    // The unclamped start would be -800_000, which the time domain rejects.
    expect(() =>
      sampleTransitionParams(animated, 100_000, shortTimes, propertyAnimations),
    ).not.toThrow();
    expect(sampleTransitionParams(animated, 100_000, shortTimes, propertyAnimations)).toEqual({
      intensity: expect.closeTo(0.26, 6),
    });
    const frame = buildRenderFrameIR('c', 100_000, 100, 100, [], {
      transitions: [animated],
      clipTimes: shortTimes,
      propertyAnimations,
    });
    expect(frame.nodes.some((n) => n.kind === 'transition')).toBe(true);
  });
});
