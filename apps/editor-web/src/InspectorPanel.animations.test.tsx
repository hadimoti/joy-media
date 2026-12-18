// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  canonicalBindingKey,
  type AnimationCurveV1,
  type JoyProjectV1,
  type PropertyAnimationV2,
  type PropertyBindingV2,
  type VisualObjectV1,
} from '@joy-media/project-schema';
import {
  VisualObjectProjectHistory,
  type VisualObjectTransaction,
} from '@joy-media/property-system';
import { InspectorPanel } from './InspectorPanel.js';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

vi.hoisted(() => {
  HTMLCanvasElement.prototype.getContext = () => null;
});

const OBJECT: VisualObjectV1 = {
  id: 'clip-1',
  kind: 'text',
  text: 'Title',
  transform: {
    x: 0,
    y: 0,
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
    opacity: { keyframes: [{ timeUs: 0, value: 0, interpolation: 'linear' }] },
  },
};

let root: Root | undefined;
let container: HTMLDivElement | undefined;

afterEach(async () => {
  await act(async () => root?.unmount());
  container?.remove();
  root = undefined;
  container = undefined;
});

async function mount(
  overrides: {
    readonly object?: VisualObjectV1;
    readonly project?: JoyProjectV1;
    readonly playheadUs?: number;
    readonly onSetStatic?: (objectId: string, property: string, value: number) => void;
    readonly onDispatch?: (transaction: VisualObjectTransaction) => void;
    readonly onOpenAnimationGraph?: (objectId: string, channel: string) => void;
  } = {},
) {
  const object = overrides.object ?? OBJECT;
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  await act(async () => {
    root?.render(
      <InspectorPanel
        object={object}
        allObjects={overrides.project?.visualObjects ?? { [object.id]: object }}
        {...(overrides.project === undefined ? {} : { project: overrides.project })}
        playheadUs={overrides.playheadUs ?? 0}
        onSetStatic={overrides.onSetStatic ?? (() => undefined)}
        onDispatch={overrides.onDispatch ?? (() => undefined)}
        onOpenAnimationGraph={overrides.onOpenAnimationGraph}
      />,
    );
  });
  const transformToggle = container.querySelector<HTMLButtonElement>('.inspector-section-toggle');
  if (transformToggle?.getAttribute('aria-expanded') === 'false') {
    await act(async () => transformToggle.click());
  }
  return container;
}

describe('Inspector animations section', () => {
  it('lists each animated property with keyframe counts and Edit and Remove actions', async () => {
    const view = await mount();

    expect(view.querySelector('[aria-label="Animations"]')).not.toBeNull();
    expect(view.querySelector('[data-animation-property="x"]')?.textContent).toContain(
      'Position X',
    );
    expect(view.querySelector('[data-animation-property="x"]')?.textContent).toContain(
      '2 keyframes',
    );
    expect(view.querySelector('[data-animation-property="opacity"]')?.textContent).toContain(
      'Opacity',
    );
    const editButton = view.querySelector<HTMLButtonElement>(
      'button[aria-label="Edit Position X animation"]',
    );
    const removeButton = view.querySelector<HTMLButtonElement>(
      'button[aria-label="Remove Position X animation"]',
    );
    expect(editButton).not.toBeNull();
    expect(editButton?.title).toBe('Edit Position X animation');
    expect(removeButton).not.toBeNull();
    expect(removeButton?.title).toBe('Remove Position X animation');
  });

  it('opens the selected animated property in Animate when Edit is pressed', async () => {
    const onOpenAnimationGraph = vi.fn();
    const view = await mount({ onOpenAnimationGraph });

    await act(async () => {
      view
        .querySelector<HTMLButtonElement>('button[aria-label="Edit Position X animation"]')
        ?.click();
    });

    expect(onOpenAnimationGraph).toHaveBeenCalledWith('clip-1', 'x');
  });

  it('removes the selected animation channel through a project transaction', async () => {
    const onDispatch = vi.fn();
    const view = await mount({ onDispatch });

    await act(async () => {
      view
        .querySelector<HTMLButtonElement>('button[aria-label="Remove Position X animation"]')
        ?.click();
    });

    expect(onDispatch).toHaveBeenCalledWith({
      label: 'Remove Position X animation',
      commands: [
        {
          type: 'object.replaceAnimation',
          payload: { objectId: 'clip-1', property: 'x' },
        },
      ],
    });
  });
});

const POSITION = 'visual.transform.position';
const SCALE = 'visual.transform.scale';
const ROTATION = 'visual.transform.rotation';

function binding(propertyId: string): PropertyBindingV2 {
  return {
    ownerKind: 'visual-object',
    ownerId: OBJECT.id,
    propertyId,
    timeDomain: 'composition',
  };
}

function curve(...keys: readonly (readonly [number, number])[]): AnimationCurveV1 {
  return {
    keyframes: keys.map(([timeUs, value]) => ({ timeUs, value, interpolation: 'linear' })),
  };
}

function projectWithAnimations(
  animations: readonly PropertyAnimationV2[],
  object: VisualObjectV1 = OBJECT,
): JoyProjectV1 {
  return {
    schemaVersion: 1,
    id: 'inspector-canonical-transform',
    title: 'Synthetic Inspector transform',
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
        durationUs: 2_000_000,
        background: '#000000',
        tracks: [],
      },
    },
    assets: {},
    variables: {},
    markers: [],
    visualObjects: { [object.id]: object },
    captionDocuments: {},
    pluginData: {},
    propertyAnimations: Object.fromEntries(
      animations.map((animation) => [canonicalBindingKey(animation.binding), animation]),
    ),
  };
}

function canonicalProject(object: VisualObjectV1 = OBJECT): JoyProjectV1 {
  return projectWithAnimations(
    [
      {
        binding: binding(POSITION),
        value: {
          kind: 'vector',
          curve: {
            x: curve([0, 10], [500_000, 30], [1_000_000, 50]),
            y: curve([250_000, 40], [750_000, 80]),
          },
        },
      },
      {
        binding: binding(SCALE),
        value: {
          kind: 'vector',
          curve: {
            scaleX: curve([0, 1], [1_000_000, 3]),
            scaleY: curve([0, 2], [1_000_000, 6]),
          },
        },
      },
      {
        binding: binding(ROTATION),
        value: { kind: 'angle', curve: curve([0, 20], [1_000_000, 40]) },
      },
    ],
    object,
  );
}

function vectorCurves(project: JoyProjectV1, propertyId: string) {
  const value = project.propertyAnimations?.[canonicalBindingKey(binding(propertyId))]?.value;
  if (value?.kind !== 'vector') throw new Error('Expected retained vector animation');
  return value.curve;
}

function field(view: HTMLElement, property: string): HTMLInputElement {
  const input = view.querySelector<HTMLInputElement>('#insp-' + property);
  if (input === null) throw new Error('Missing Inspector field ' + property);
  return input;
}

function button(view: HTMLElement, label: string): HTMLButtonElement {
  const control = view.querySelector<HTMLButtonElement>('button[aria-label="' + label + '"]');
  if (control === null) throw new Error('Missing Inspector button ' + label);
  return control;
}

async function click(view: HTMLElement, label: string): Promise<void> {
  await act(async () => button(view, label).click());
}

async function enterValue(input: HTMLInputElement, value: string): Promise<void> {
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
    setter.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await act(async () => {
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
  });
}

describe('Inspector canonical transform animation bridge', () => {
  it.each([
    ['x', '30'],
    ['y', '60'],
    ['scaleX', '2'],
    ['scaleY', '4'],
    ['rotationDeg', '30'],
  ])(
    'shows the effective %s curve at the playhead instead of the raw object value',
    async (property, expected) => {
      const project = canonicalProject();
      const view = await mount({ project, playheadUs: 500_000 });
      expect(field(view, property).value).toBe(expected);
    },
  );

  it('shows independent vector key grids, effective counts, and unavailable linked scale', async () => {
    const view = await mount({ project: canonicalProject(), playheadUs: 500_000 });
    expect(view.querySelector('[data-animation-property="x"]')?.textContent).toContain(
      '3 keyframes',
    );
    expect(view.querySelector('[data-animation-property="y"]')?.textContent).toContain(
      '2 keyframes',
    );
    expect(
      button(view, 'Remove Position X keyframe at playhead').getAttribute('aria-pressed'),
    ).toBe('true');
    expect(
      button(view, 'Add Position Y keyframe at playhead').classList.contains('is-between'),
    ).toBe(true);
    expect(button(view, 'Link Scale X and Scale Y').disabled).toBe(true);
  });

  it('displays the wrapped angle midpoint using the renderer angle semantics', async () => {
    const project = projectWithAnimations([
      {
        binding: binding(ROTATION),
        value: { kind: 'angle', curve: curve([0, 350], [1_000_000, 10]) },
      },
    ]);
    const view = await mount({ project, playheadUs: 500_000 });
    expect(field(view, 'rotationDeg').value).toBe('0');
    expect(button(view, 'Add Rotation keyframe at playhead').classList.contains('is-between')).toBe(
      true,
    );
  });

  it('commits a typed vector component to its effective binding and undoes the whole edit once', async () => {
    const project = canonicalProject();
    const before = JSON.stringify(project);
    const onDispatch = vi.fn<(transaction: VisualObjectTransaction) => void>();
    const onSetStatic = vi.fn();
    const view = await mount({ project, playheadUs: 500_000, onDispatch, onSetStatic });
    await enterValue(field(view, 'x'), '77');
    expect(onDispatch).toHaveBeenCalledTimes(1);
    expect(onSetStatic).not.toHaveBeenCalled();
    expect(JSON.stringify(project)).toBe(before);
    const history = new VisualObjectProjectHistory(project);
    history.apply(onDispatch.mock.calls[0]![0]);
    expect(vectorCurves(history.present, POSITION).x).toEqual(
      curve([0, 10], [500_000, 77], [1_000_000, 50]),
    );
    expect(vectorCurves(history.present, POSITION).y).toEqual(vectorCurves(project, POSITION).y);
    expect(history.present.visualObjects).toEqual(project.visualObjects);
    expect(history.present.propertyAnimations?.[canonicalBindingKey(binding(SCALE))]).toEqual(
      project.propertyAnimations?.[canonicalBindingKey(binding(SCALE))],
    );
    expect(history.undo().project).toEqual(project);
    expect(history.canUndo).toBe(false);
  });

  it('removes only the selected component key and keeps every sibling key and undo state', async () => {
    const project = canonicalProject();
    const onDispatch = vi.fn<(transaction: VisualObjectTransaction) => void>();
    const view = await mount({ project, playheadUs: 500_000, onDispatch });
    await click(view, 'Remove Position X keyframe at playhead');
    expect(onDispatch).toHaveBeenCalledTimes(1);
    const history = new VisualObjectProjectHistory(project);
    history.apply(onDispatch.mock.calls[0]![0]);
    expect(vectorCurves(history.present, POSITION).x).toEqual(curve([0, 10], [1_000_000, 50]));
    expect(vectorCurves(history.present, POSITION).y).toEqual(vectorCurves(project, POSITION).y);
    expect(history.present.visualObjects).toEqual(project.visualObjects);
    expect(history.undo().project).toEqual(project);
  });

  it('clears a component without removing its sibling or changing its static fallback', async () => {
    const object: VisualObjectV1 = {
      id: OBJECT.id,
      kind: 'text',
      text: 'Title',
      transform: OBJECT.transform,
    };
    const project = canonicalProject(object);
    const onDispatch = vi.fn<(transaction: VisualObjectTransaction) => void>();
    const view = await mount({ project, object, playheadUs: 500_000, onDispatch });
    await click(view, 'Remove Position X animation');
    expect(onDispatch).toHaveBeenCalledTimes(1);
    const history = new VisualObjectProjectHistory(project);
    history.apply(onDispatch.mock.calls[0]![0]);
    expect(vectorCurves(history.present, POSITION).x).toBeUndefined();
    expect(vectorCurves(history.present, POSITION).y).toEqual(vectorCurves(project, POSITION).y);
    expect(history.present.visualObjects?.[object.id]?.transform.x).toBe(0);
    expect(history.present.visualObjects).toEqual(project.visualObjects);
    expect(history.undo().project).toEqual(project);
  });

  it('refuses a final clear that would reveal a hidden legacy curve instead of dispatching it', async () => {
    const project = canonicalProject();
    const before = JSON.stringify(project);
    const onDispatch = vi.fn();
    const view = await mount({ project, playheadUs: 500_000, onDispatch });
    await click(view, 'Remove Position X animation');
    expect(onDispatch).not.toHaveBeenCalled();
    expect(JSON.stringify(project)).toBe(before);
    expect(
      view.querySelector('[data-property-row="Position X"] .property-row-description')?.textContent,
    ).toMatch(/hidden|reactivat|alias/i);
  });

  it('keeps expression editing reachable while refusing canonical key writes under expression authority', async () => {
    const object: VisualObjectV1 = { ...OBJECT, expressions: { x: '42' } };
    const project = canonicalProject(object);
    const onDispatch = vi.fn();
    const view = await mount({ project, object, playheadUs: 500_000, onDispatch });
    expect(field(view, 'x').value).toBe('42');
    expect(field(view, 'x').disabled).toBe(true);
    expect(button(view, 'Remove Position X animation').disabled).toBe(true);
    expect(button(view, 'Edit Position X expression').disabled).toBe(false);
    expect(
      view.querySelector('[data-property-row="Position X"] .property-row-description')?.textContent,
    ).toMatch(/expression/i);
    await click(view, 'Remove Position X animation');
    expect(onDispatch).not.toHaveBeenCalled();
  });

  it('displays a safe fallback and blocks only the affected channel for unsupported curve representation', async () => {
    const project = projectWithAnimations([
      {
        binding: binding(ROTATION),
        value: { kind: 'boolean', keys: [{ timeUs: 0, value: true }] },
      },
    ]);
    const onDispatch = vi.fn();
    const view = await mount({ project, playheadUs: 500_000, onDispatch });
    expect(field(view, 'rotationDeg').value).toBe('0');
    expect(field(view, 'rotationDeg').disabled).toBe(true);
    expect(button(view, 'Add Rotation keyframe at playhead').disabled).toBe(true);
    expect(button(view, 'Add Rotation expression').disabled).toBe(false);
    expect(field(view, 'y').disabled).toBe(false);
    expect(
      view.querySelector('[data-property-row="Rotation"] .property-row-description')?.textContent,
    ).toBeTruthy();
    await click(view, 'Add Rotation keyframe at playhead');
    expect(onDispatch).not.toHaveBeenCalled();
  });
});
