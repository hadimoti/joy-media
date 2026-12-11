// @vitest-environment jsdom
import { act, useState, type ContextType } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  canonicalBindingKey,
  type AnimatablePropertyV1,
  type AnimationCurveV1,
  type JoyProjectV1,
  type PropertyAnimationV2,
  type VisualObjectV1,
} from '@joy-media/project-schema';
import {
  VisualObjectProjectHistory,
  type VisualObjectTransaction,
} from '@joy-media/property-system';
import { GraphEditor } from './GraphEditor.js';
import { InspectorPanel } from './InspectorPanel.js';
import { MotionPanel } from './MotionPanel.js';
import { EditorPanelContext } from './editor-panel-context.js';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
vi.hoisted(() => {
  HTMLCanvasElement.prototype.getContext = () => null;
  SVGElement.prototype.setPointerCapture = () => undefined;
});

const ID = 'canonical-motion-object';
const POSITION = 'visual.transform.position';
const SCALE = 'visual.transform.scale';
const ROTATION = 'visual.transform.rotation';
const curve = (...keys: readonly (readonly [number, number])[]): AnimationCurveV1 => ({
  keyframes: keys.map(([timeUs, value]) => ({ timeUs, value, interpolation: 'linear' })),
});
const binding = (propertyId: string, objectId = ID) => ({
  ownerKind: 'visual-object' as const,
  ownerId: objectId,
  propertyId,
  timeDomain: 'composition' as const,
});
const animationKey = (propertyId: string, objectId = ID) =>
  canonicalBindingKey(binding(propertyId, objectId));

function fixture(objectId = ID): JoyProjectV1 {
  const object: VisualObjectV1 = {
    id: objectId,
    kind: 'text',
    text: 'Synthetic title',
    transform: {
      x: 3,
      y: 7,
      scaleX: 1,
      scaleY: 1,
      rotationDeg: 0,
      opacity: 1,
      crop: { left: 0, top: 0, right: 0, bottom: 0 },
    },
    animations: {
      x: curve([0, 0], [500_000, 50], [1_000_000, 100]),
      y: curve([0, 0], [500_000, 50], [1_000_000, 100]),
      opacity: curve([0, 0], [1_000_000, 1]),
    },
  };
  const animations: PropertyAnimationV2[] = [
    {
      binding: binding(POSITION, objectId),
      value: {
        kind: 'vector',
        curve: {
          x: curve([0, 10], [500_000, 30], [1_000_000, 50]),
          y: {
            keyframes: [
              {
                timeUs: 250_000,
                value: 40,
                interpolation: 'bezier',
                bezier: { x1: 0.2, y1: 0.1, x2: 0.8, y2: 0.9 },
              },
              { timeUs: 750_000, value: 80, interpolation: 'linear' },
            ],
          },
        },
      },
    },
    {
      binding: binding(SCALE, objectId),
      value: {
        kind: 'vector',
        curve: {
          scaleX: curve([0, 1], [1_000_000, 3]),
          scaleY: curve([0, 2], [1_000_000, 6]),
        },
      },
    },
    {
      binding: binding(ROTATION, objectId),
      value: { kind: 'angle', curve: curve([0, 20], [1_000_000, 40]) },
    },
  ];
  return {
    schemaVersion: 1,
    id: 'canonical-motion-project',
    title: 'Synthetic graph project',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    rootCompositionId: 'root',
    settings: { defaultLocale: 'en' },
    compositions: {
      root: {
        id: 'root',
        name: 'Root',
        width: 1920,
        height: 1080,
        pixelAspectRatio: { num: 1, den: 1 },
        frameRate: { num: 30, den: 1 },
        durationUs: 1_000_000,
        background: '#000000',
        tracks: [],
      },
    },
    assets: {},
    variables: {},
    markers: [],
    visualObjects: { [objectId]: object },
    captionDocuments: {},
    pluginData: {},
    propertyAnimations: Object.fromEntries(
      animations.map((animation) => [canonicalBindingKey(animation.binding), animation]),
    ),
  };
}

function vectors(project: JoyProjectV1, propertyId = POSITION) {
  const value = project.propertyAnimations?.[animationKey(propertyId)]?.value;
  if (value?.kind !== 'vector') throw new Error('Expected canonical vector');
  return value.curve;
}

function withPosition(
  project: JoyProjectV1,
  channels: Readonly<Record<string, AnimationCurveV1>>,
): JoyProjectV1 {
  return {
    ...project,
    propertyAnimations: {
      ...project.propertyAnimations,
      [animationKey(POSITION)]: {
        binding: binding(POSITION),
        value: { kind: 'vector', curve: channels },
      },
    },
  };
}

let root: Root | undefined;
let container: HTMLDivElement | undefined;

afterEach(async () => {
  await act(async () => root?.unmount());
  container?.remove();
  root = undefined;
  container = undefined;
});

function view(): HTMLDivElement {
  if (container === undefined) {
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
  }
  return container;
}

function control<T extends Element>(selector: string): T {
  const element = view().querySelector<T>(selector);
  if (element === null) throw new Error('Missing control ' + selector);
  return element;
}

async function click(label: string): Promise<void> {
  await act(async () => control<HTMLButtonElement>('button[aria-label="' + label + '"]').click());
}

function Route({
  project,
  onDispatch,
}: {
  readonly project: JoyProjectV1;
  readonly onDispatch: (transaction: VisualObjectTransaction) => void;
}) {
  const [focus, setFocus] = useState<{
    objectId: string;
    channel: AnimatablePropertyV1;
    token: number;
  }>();
  const object = project.visualObjects[ID]!;
  const context = { visualProject: project, animationGraphFocus: focus } as NonNullable<
    ContextType<typeof EditorPanelContext>
  >;
  return (
    <EditorPanelContext.Provider value={context}>
      <InspectorPanel
        object={object}
        allObjects={project.visualObjects}
        project={project}
        playheadUs={500_000}
        onSetStatic={() => undefined}
        onDispatch={onDispatch}
        onOpenAnimationGraph={(objectId, channel) => setFocus({ objectId, channel, token: 1 })}
      />
      <MotionPanel
        object={object}
        allObjects={project.visualObjects}
        compositionDurationUs={1_000_000}
        playheadUs={500_000}
        onSeek={() => undefined}
        onDispatch={onDispatch}
        onAddHtmlSceneToSelection={() => undefined}
      />
    </EditorPanelContext.Provider>
  );
}

async function showRoute(
  project: JoyProjectV1,
  onDispatch: (transaction: VisualObjectTransaction) => void,
) {
  view();
  await act(async () => root!.render(<Route project={project} onDispatch={onDispatch} />));
}

async function showGraph(
  project: JoyProjectV1,
  onDispatch: (transaction: VisualObjectTransaction) => void,
  channel: AnimatablePropertyV1 = 'x',
  objectId = ID,
  playheadUs = 500_000,
  duration = 1_000_000,
) {
  view();
  await act(async () =>
    root!.render(
      <GraphEditor
        object={project.visualObjects[objectId]!}
        project={project}
        channel={channel}
        duration={duration}
        playheadUs={playheadUs}
        onSeek={() => undefined}
        onDispatch={onDispatch}
      />,
    ),
  );
  const svg = control<SVGSVGElement>('svg[aria-label="' + channel + ' editable value graph"]');
  Object.defineProperty(svg, 'getBoundingClientRect', {
    configurable: true,
    value: () => ({
      left: 0,
      top: 0,
      right: 280,
      bottom: 120,
      width: 280,
      height: 120,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    }),
  });
  return svg;
}

async function pointer(target: Element, type: string, clientX: number, clientY: number) {
  await act(async () => {
    const event = new MouseEvent(type, { bubbles: true, cancelable: true, clientX, clientY });
    Object.defineProperty(event, 'pointerId', { value: 1 });
    target.dispatchEvent(event);
  });
}

async function startMove(svg: SVGSVGElement) {
  const keys = svg.querySelectorAll('rect');
  expect(keys).toHaveLength(3);
  await pointer(keys[1]!, 'pointerdown', 140, 60);
  await pointer(svg, 'pointermove', 196, 60);
}

describe('Inspector to canonical Motion graph route', () => {
  it.each([
    ['x', 'Position X', '50.00', '10.00', 3],
    ['y', 'Position Y', '80.00', '40.00', 2],
    ['scaleX', 'Scale X', '3.00', '1.00', 2],
    ['scaleY', 'Scale Y', '6.00', '2.00', 2],
    ['rotationDeg', 'Rotation', '40.00', '20.00', 2],
  ] as const)(
    'opens the effective %s lane and graph through the Inspector Edit action',
    async (channel, label, maximum, minimum, count) => {
      await showRoute(fixture(), vi.fn());
      await click('Edit ' + label + ' animation');
      const graph = control<SVGSVGElement>(
        'svg[aria-label="' + channel + ' editable value graph"]',
      );
      expect(graph.querySelectorAll('rect')).toHaveLength(count);
      expect(control('.motion-graph-scale').textContent).toBe(maximum + minimum);
      const lane = control<SVGSVGElement>('svg[aria-label="' + channel + ' keyframes"]');
      expect(lane.querySelectorAll('rect')).toHaveLength(count);
    },
  );

  it('changes selected canonical key easing in one transaction and restores exact siblings with Undo', async () => {
    const project = fixture();
    const onDispatch = vi.fn<(transaction: VisualObjectTransaction) => void>();
    await showRoute(project, onDispatch);
    await click('Edit Position X animation');
    const svg = control<SVGSVGElement>('svg[aria-label="x editable value graph"]');
    await pointer(svg.querySelectorAll('rect')[0]!, 'pointerdown', 0, 112);
    await pointer(svg, 'pointerup', 0, 112);
    expect(onDispatch).not.toHaveBeenCalled();
    await click('Eased interpolation');
    expect(onDispatch).toHaveBeenCalledTimes(1);
    const history = new VisualObjectProjectHistory(project);
    history.apply(onDispatch.mock.calls[0]![0]);
    expect(vectors(history.present).x?.keyframes[0]).toEqual({
      timeUs: 0,
      value: 10,
      interpolation: 'eased',
    });
    expect(vectors(history.present).x?.keyframes.slice(1)).toEqual(
      vectors(project).x?.keyframes.slice(1),
    );
    expect(vectors(history.present).y).toEqual(vectors(project).y);
    expect(history.present.visualObjects).toEqual(project.visualObjects);
    expect(history.undo().project).toEqual(project);
    expect(history.canUndo).toBe(false);
  });

  it('does not expose misleading handles on equal-value segments', async () => {
    const project = fixture();
    const flat: AnimationCurveV1 = {
      keyframes: [
        {
          timeUs: 250_000,
          value: 40,
          interpolation: 'bezier',
          bezier: { x1: 0.2, y1: -1, x2: 0.8, y2: 2 },
        },
        { timeUs: 750_000, value: 40, interpolation: 'linear' },
      ],
    };
    const onDispatch = vi.fn();
    const svg = await showGraph(
      withPosition(project, { ...vectors(project), y: flat }),
      onDispatch,
      'y',
    );
    expect(svg.querySelectorAll('circle')).toHaveLength(0);
    expect(svg.querySelectorAll('rect')).toHaveLength(2);
    expect(onDispatch).not.toHaveBeenCalled();
  });

  it('keeps wrapped-angle crossings visible without misleading handles', async () => {
    const project = fixture();
    const crossing: AnimationCurveV1 = {
      keyframes: [
        {
          timeUs: 250_000,
          value: 350,
          interpolation: 'bezier',
          bezier: { x1: 0.2, y1: 0.1, x2: 0.8, y2: 0.9 },
        },
        { timeUs: 750_000, value: 10, interpolation: 'linear' },
      ],
    };
    const withCrossing = {
      ...project,
      propertyAnimations: {
        ...project.propertyAnimations,
        [animationKey(ROTATION)]: {
          binding: binding(ROTATION),
          value: { kind: 'angle' as const, curve: crossing },
        },
      },
    };
    const onDispatch = vi.fn();
    const svg = await showGraph(withCrossing, onDispatch, 'rotationDeg');
    expect(svg.querySelectorAll('circle')).toHaveLength(0);
    expect(svg.querySelectorAll('rect')).toHaveLength(2);
    expect(onDispatch).not.toHaveBeenCalled();
  });
  it('applies both scale components of a preset atomically without overwriting either canonical curve', async () => {
    const project = fixture();
    const onDispatch = vi.fn<(transaction: VisualObjectTransaction) => void>();
    await showRoute(project, onDispatch);
    await click('Edit Scale X animation');
    const select = control<HTMLSelectElement>('.motion-field-grow select');
    await act(async () => {
      select.value = 'joy-pop-in';
      select.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await click('Apply motion preset');
    expect(onDispatch).toHaveBeenCalledTimes(1);
    const history = new VisualObjectProjectHistory(project);
    history.apply(onDispatch.mock.calls[0]![0]);
    const expected = {
      keyframes: [
        { timeUs: 500_000, value: 0.6, interpolation: 'eased' },
        { timeUs: 1_200_000, value: 1.08, interpolation: 'eased' },
        { timeUs: 1_500_000, value: 1, interpolation: 'linear' },
      ],
    };
    expect(vectors(history.present, SCALE).scaleX).toEqual(expected);
    expect(vectors(history.present, SCALE).scaleY).toEqual(expected);
    expect(vectors(history.present)).toEqual(vectors(project));
    expect(history.present.propertyAnimations?.[animationKey(ROTATION)]).toEqual(
      project.propertyAnimations?.[animationKey(ROTATION)],
    );
    expect(history.present.visualObjects[ID]!.animations?.opacity).toEqual({
      keyframes: [
        { timeUs: 500_000, value: 0, interpolation: 'eased' },
        { timeUs: 1_200_000, value: 1, interpolation: 'linear' },
      ],
    });
    expect(history.undo().project).toEqual(project);
    expect(history.canUndo).toBe(false);
  });

  it('does not partially apply a preset when one transform channel is expression controlled', async () => {
    const initial = fixture();
    const project = {
      ...initial,
      visualObjects: {
        ...initial.visualObjects,
        [ID]: { ...initial.visualObjects[ID]!, expressions: { scaleY: '2' } },
      },
    };
    const onDispatch = vi.fn();
    await showRoute(project, onDispatch);
    await click('Edit Scale X animation');
    const select = control<HTMLSelectElement>('.motion-field-grow select');
    await act(async () => {
      select.value = 'joy-pop-in';
      select.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await click('Apply motion preset');
    expect(onDispatch).not.toHaveBeenCalled();
    expect(control('[role="alert"]').textContent).toMatch(/expression/i);
  });

  it('previews effective canonical XY while keeping unsupported spatial conversion disabled', async () => {
    await showRoute(fixture(), vi.fn());
    await click('Spatial');
    expect(control<HTMLButtonElement>('button[aria-label="Save spatial path"]').disabled).toBe(
      true,
    );
    const path = control<SVGSVGElement>('svg[aria-label="XY motion path"]');
    const marker = path.querySelector('circle')!;
    expect(Number(marker.getAttribute('cx'))).toBeCloseTo(140, 4);
    // Canonical Y is at the midpoint of its .25-.75s bezier segment.
    expect(Number(marker.getAttribute('cy'))).toBeCloseTo(50, 4);
    expect(view().textContent).toContain(
      'Spatial path conversion is unavailable for this animation',
    );
  });
});

describe('Canonical graph gesture authority and display', () => {
  it('uses the latest project at release, retaining a concurrent sibling-only update and one Undo', async () => {
    const initial = fixture();
    const onDispatch = vi.fn<(transaction: VisualObjectTransaction) => void>();
    const svg = await showGraph(initial, onDispatch);
    await startMove(svg);
    expect(onDispatch).not.toHaveBeenCalled();
    const latest = withPosition(initial, {
      ...vectors(initial),
      y: curve([250_000, 90], [750_000, 120]),
    });
    await showGraph(latest, onDispatch);
    await pointer(svg, 'pointerup', 196, 60);
    expect(onDispatch).toHaveBeenCalledTimes(1);
    const history = new VisualObjectProjectHistory(latest);
    history.apply(onDispatch.mock.calls[0]![0]);
    expect(vectors(history.present).x).toEqual(curve([0, 10], [700_000, 30], [1_000_000, 50]));
    expect(vectors(history.present).y).toEqual(vectors(latest).y);
    expect(history.present.visualObjects).toEqual(latest.visualObjects);
    expect(history.undo().project).toEqual(latest);
    expect(history.canUndo).toBe(false);
  });

  it.each(['object', 'channel', 'selected-curve', 'representation'] as const)(
    'refuses a drag commit after its %s changes',
    async (change) => {
      const initial = fixture();
      const onDispatch = vi.fn();
      const svg = await showGraph(initial, onDispatch);
      await startMove(svg);
      if (change === 'object')
        await showGraph(fixture('other-object'), onDispatch, 'x', 'other-object');
      else if (change === 'channel') await showGraph(initial, onDispatch, 'y');
      else if (change === 'selected-curve') {
        await showGraph(
          withPosition(initial, {
            ...vectors(initial),
            x: curve([0, 10], [500_000, 35], [1_000_000, 50]),
          }),
          onDispatch,
        );
      } else {
        const y = vectors(initial).y!;
        const latest = withPosition(initial, { y });
        await showGraph(
          {
            ...latest,
            visualObjects: {
              ...latest.visualObjects,
              [ID]: {
                ...latest.visualObjects[ID]!,
                animations: { ...latest.visualObjects[ID]!.animations, x: vectors(initial).x! },
              },
            },
            propertyAnimations: {
              ...latest.propertyAnimations,
              [animationKey('x')]: {
                binding: binding('x'),
                value: { kind: 'scalar', curve: vectors(initial).x! },
              },
            },
          },
          onDispatch,
        );
      }
      await pointer(svg, 'pointerup', 196, 60);
      expect(onDispatch).not.toHaveBeenCalled();
    },
  );

  it('samples canonical angle curves on the wrapped arc and splits the plotted discontinuity', async () => {
    const project = fixture();
    const angle = {
      ...project,
      propertyAnimations: {
        ...project.propertyAnimations,
        [animationKey(ROTATION)]: {
          binding: binding(ROTATION),
          value: { kind: 'angle' as const, curve: curve([0, 350], [1_000_000, 10]) },
        },
      },
    };
    const svg = await showGraph(angle, vi.fn(), 'rotationDeg');
    const segments = [...svg.querySelectorAll('polyline')].map((polyline) =>
      polyline
        .getAttribute('points')!
        .split(' ')
        .map((point) => point.split(',').map(Number)),
    );
    expect(segments).toHaveLength(2);
    expect(segments.flat().find(([x]) => x === 140)?.[1]).toBe(112);
    for (const points of segments)
      for (let i = 1; i < points.length; i++)
        expect(Math.abs(points[i]![1]! - points[i - 1]![1]!)).toBeLessThan(52);
  });

  it('plots a cubic angle at integer microseconds for a duration not divisible by 80', async () => {
    const project = fixture();
    const angleCurve: AnimationCurveV1 = {
      keyframes: [
        {
          timeUs: 0,
          value: 20,
          interpolation: 'bezier',
          bezier: { x1: 0.2, y1: 0.1, x2: 0.8, y2: 0.9 },
        },
        { timeUs: 1_000_001, value: 40, interpolation: 'linear' },
      ],
    };
    const angle = {
      ...project,
      propertyAnimations: {
        ...project.propertyAnimations,
        [animationKey(ROTATION)]: {
          binding: binding(ROTATION),
          value: { kind: 'angle' as const, curve: angleCurve },
        },
      },
    };
    const before = structuredClone(angleCurve);
    const onDispatch = vi.fn();
    const svg = await showGraph(angle, onDispatch, 'rotationDeg', ID, 500_000, 1_000_001);
    const points = svg.querySelector('polyline')!.getAttribute('points')!.split(' ');
    expect(points).toHaveLength(81);
    expect(points[0]).toBe('0.0,112.0');
    expect(points[80]).toBe('280.0,8.0');
    expect(
      points.every((point) => point.split(',').every((value) => Number.isFinite(Number(value)))),
    ).toBe(true);
    expect(angleCurve).toEqual(before);
    expect(onDispatch).not.toHaveBeenCalled();
  });

  it.each([
    {
      handle: 'out',
      startX: 98,
      startY: 101.6,
      endX: 126,
      endY: 86,
      expected: { x1: 0.4, y1: 0.25, x2: 0.8, y2: 0.9 },
    },
    {
      handle: 'in',
      startX: 182,
      startY: 18.4,
      endX: 168,
      endY: 34,
      expected: { x1: 0.2, y1: 0.1, x2: 0.7, y2: 0.75 },
    },
  ])(
    'edits the segment $handle handle in one Undo without changing the companion curve',
    async ({ handle, startX, startY, endX, endY, expected }) => {
      const project = fixture();
      const onDispatch = vi.fn<(transaction: VisualObjectTransaction) => void>();
      const svg = await showGraph(project, onDispatch, 'y');
      const circle = svg.querySelector(
        `circle[aria-label="y ${handle} handle at 250000 microseconds"]`,
      )!;
      expect(Number(circle.getAttribute('cx'))).toBeCloseTo(startX);
      expect(Number(circle.getAttribute('cy'))).toBeCloseTo(startY);
      await pointer(circle, 'pointerdown', startX, startY);
      await pointer(svg, 'pointermove', endX, endY);
      expect(onDispatch).not.toHaveBeenCalled();
      await pointer(svg, 'pointerup', endX, endY);
      expect(onDispatch).toHaveBeenCalledTimes(1);
      const history = new VisualObjectProjectHistory(project);
      history.apply(onDispatch.mock.calls[0]![0]);
      expect(vectors(history.present).y?.keyframes[0]).toEqual({
        timeUs: 250_000,
        value: 40,
        interpolation: 'bezier',
        bezier: expected,
      });
      expect(vectors(history.present).y?.keyframes[1]).toEqual(vectors(project).y?.keyframes[1]);
      expect(vectors(history.present).x).toEqual(vectors(project).x);
      expect(history.present.visualObjects).toEqual(project.visualObjects);
      expect(history.undo().project).toEqual(project);
      expect(history.canUndo).toBe(false);
    },
  );

  it('keeps a wrapped-angle overshoot handle visible after one Undoable drag', async () => {
    const initial = fixture();
    const angleCurve: AnimationCurveV1 = {
      keyframes: [
        {
          timeUs: 250_000,
          value: 10,
          interpolation: 'bezier',
          bezier: { x1: 0.2, y1: 0.1, x2: 0.8, y2: 0.9 },
        },
        { timeUs: 750_000, value: 100, interpolation: 'linear' },
      ],
    };
    const project = {
      ...initial,
      propertyAnimations: {
        ...initial.propertyAnimations,
        [animationKey(ROTATION)]: {
          binding: binding(ROTATION),
          value: { kind: 'angle' as const, curve: angleCurve },
        },
      },
    };
    const onDispatch = vi.fn<(transaction: VisualObjectTransaction) => void>();
    const svg = await showGraph(project, onDispatch, 'rotationDeg');
    const out = svg.querySelector(
      'circle[aria-label="rotationDeg out handle at 250000 microseconds"]',
    )!;
    await pointer(out, 'pointerdown', 98, 101.6);
    await pointer(svg, 'pointermove', 98, -200);
    expect(
      [...view().querySelectorAll('.motion-graph-scale span')].map((node) => node.textContent),
    ).toEqual(['100.00', '10.00']);
    expect(onDispatch).not.toHaveBeenCalled();
    await pointer(svg, 'pointerup', 98, -200);
    expect(onDispatch).toHaveBeenCalledTimes(1);
    const history = new VisualObjectProjectHistory(project);
    history.apply(onDispatch.mock.calls[0]![0]);
    const committed = history.present.propertyAnimations?.[animationKey(ROTATION)]?.value;
    if (committed?.kind !== 'angle') throw new Error('Expected angle animation');
    expect(committed.curve.keyframes[0]?.bezier?.y1).toBeCloseTo(3);
    expect(committed.curve.keyframes[1]).toEqual(angleCurve.keyframes[1]);
    const updated = await showGraph(history.present, onDispatch, 'rotationDeg');
    const handle = updated.querySelector(
      'circle[aria-label="rotationDeg out handle at 250000 microseconds"]',
    )!;
    expect(Number(handle.getAttribute('cy'))).toBeCloseTo(8);
    expect(
      [...view().querySelectorAll('.motion-graph-scale span')].map((node) => node.textContent),
    ).toEqual(['280.00', '10.00']);
    expect(history.undo().project).toEqual(project);
    expect(history.canUndo).toBe(false);
  });

  it('enables Paste immediately after Copy and replaces only the selected canonical component', async () => {
    const project = fixture();
    const onDispatch = vi.fn<(transaction: VisualObjectTransaction) => void>();
    const svg = await showGraph(project, onDispatch);
    await pointer(svg.querySelectorAll('rect')[0]!, 'pointerdown', 0, 112);
    await pointer(svg, 'pointerup', 0, 112);
    await click('Copy selected keys');
    expect(control<HTMLButtonElement>('button[aria-label="Paste keys at playhead"]').disabled).toBe(
      false,
    );
    await click('Paste keys at playhead');
    expect(onDispatch).toHaveBeenCalledTimes(1);
    const history = new VisualObjectProjectHistory(project);
    history.apply(onDispatch.mock.calls[0]![0]);
    expect(vectors(history.present).x).toEqual(curve([0, 10], [500_000, 10], [1_000_000, 50]));
    expect(vectors(history.present).y).toEqual(vectors(project).y);
    expect(history.present.visualObjects).toEqual(project.visualObjects);
    expect(history.undo().project).toEqual(project);
    expect(history.canUndo).toBe(false);
  });

  it('keeps legacy rotation on scalar interpolation across the same 350-to-10 endpoints', async () => {
    const initial = fixture();
    const propertyAnimations = { ...initial.propertyAnimations };
    delete propertyAnimations[animationKey(ROTATION)];
    const project = {
      ...initial,
      propertyAnimations,
      visualObjects: {
        ...initial.visualObjects,
        [ID]: {
          ...initial.visualObjects[ID]!,
          animations: {
            ...initial.visualObjects[ID]!.animations,
            rotationDeg: curve([0, 350], [1_000_000, 10]),
          },
        },
      },
    };
    const svg = await showGraph(project, vi.fn(), 'rotationDeg');
    expect(svg.querySelectorAll('polyline')).toHaveLength(1);
    const points = svg
      .querySelector('polyline')!
      .getAttribute('points')!
      .split(' ')
      .map((point) => point.split(',').map(Number));
    expect(points.find(([x]) => x === 140)?.[1]).toBe(60);
  });

  it('keeps legacy opacity editing on its existing object animation transaction', async () => {
    const project = fixture();
    const onDispatch = vi.fn<(transaction: VisualObjectTransaction) => void>();
    const svg = await showGraph(project, onDispatch, 'opacity');
    await pointer(svg.querySelectorAll('rect')[0]!, 'pointerdown', 0, 112);
    await pointer(svg, 'pointerup', 0, 112);
    await click('Hold interpolation');
    expect(onDispatch).toHaveBeenCalledTimes(1);
    expect(onDispatch.mock.calls[0]![0].commands).toEqual([
      {
        type: 'object.replaceAnimation',
        payload: {
          objectId: ID,
          property: 'opacity',
          curve: {
            keyframes: [
              { timeUs: 0, value: 0, interpolation: 'hold' },
              { timeUs: 1_000_000, value: 1, interpolation: 'linear' },
            ],
          },
        },
      },
    ]);
  });
});
