// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import {
  canonicalBindingKey,
  type JoyProjectV1,
  type PropertyBindingV2,
  type VisualObjectV1,
} from '@joy-media/project-schema';
import {
  applyVisualObjectProjectCommand,
  type VisualObjectTransaction,
} from '@joy-media/property-system';
import { INITIAL_EDITOR_PROJECT } from './editor-project.js';
import {
  buildLegacyTransformPropertyLanes,
  buildResolvedTransformPropertyLanes,
  TimelinePropertyLanes,
  visiblePropertyKeys,
} from './TimelinePropertyLanes.js';

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const OBJECT: VisualObjectV1 = {
  id: 'title',
  kind: 'text',
  text: 'JOY',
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
  },
};

function v2Binding(ownerId: string, propertyId: string): PropertyBindingV2 {
  return { ownerKind: 'visual-object', ownerId, propertyId, timeDomain: 'composition' };
}

describe('TimelinePropertyLanes', () => {
  it('renders animated selected-object lanes with frame-key controls', () => {
    const markup = renderToStaticMarkup(
      <TimelinePropertyLanes
        object={OBJECT}
        playheadUs={0}
        frameUs={33_333}
        pixelsPerSecond={100}
        laneWidthPx={1000}
        scrollLeft={0}
        viewportWidthPx={500}
        showAnimatedOnly
        onShowAnimatedOnlyChange={() => undefined}
        onSeek={() => undefined}
        onDispatch={() => undefined}
      />,
    );
    expect(
      buildLegacyTransformPropertyLanes(OBJECT).find((lane) => lane.property === 'x')?.keys,
    ).toHaveLength(2);
    expect(markup).toContain('Show animated');
    expect(markup).toContain('data-property-lane="x"');
    expect(markup).toContain('Previous Position X keyframe');
    expect(markup).toContain('Remove Position X keyframe');
    expect(markup).toContain('Next Position X keyframe');
  });

  it('virtualizes large key sets to the visible time window plus overscan', () => {
    const keys = Array.from({ length: 10_000 }, (_, index) => ({
      timeUs: index * 100_000,
      value: index,
    }));
    const visible = visiblePropertyKeys(keys, 10_000_000, 12_000_000, 1_000_000);
    expect(visible.length).toBeLessThan(50);
    expect(visible[0]?.timeUs).toBe(9_000_000);
    expect(visible.at(-1)?.timeUs).toBe(13_000_000);
  });

  it('resolves V2 namespaced vector, short scalar, and angle bindings without shadow legacy curves and preserves companion channels', async () => {
    const v2Object: VisualObjectV1 = {
      ...OBJECT,
      id: 'v2-title',
      animations: {},
    };
    const posBinding = v2Binding(v2Object.id, 'visual.transform.position');
    const rotBinding = v2Binding(v2Object.id, 'visual.transform.rotation');
    const opBinding = v2Binding(v2Object.id, 'opacity');
    const project: JoyProjectV1 = {
      ...INITIAL_EDITOR_PROJECT,
      visualObjects: {
        ...INITIAL_EDITOR_PROJECT.visualObjects,
        [v2Object.id]: v2Object,
      },
      propertyAnimations: {
        [canonicalBindingKey(posBinding)]: {
          binding: posBinding,
          value: {
            kind: 'vector',
            curve: {
              x: {
                keyframes: [
                  { timeUs: 0, value: 10, interpolation: 'linear' },
                  { timeUs: 1_000_000, value: 90, interpolation: 'linear' },
                ],
              },
              y: {
                keyframes: [
                  { timeUs: 0, value: 200, interpolation: 'linear' },
                  { timeUs: 1_000_000, value: 400, interpolation: 'linear' },
                ],
              },
            },
          },
        },
        [canonicalBindingKey(rotBinding)]: {
          binding: rotBinding,
          value: {
            kind: 'angle',
            curve: {
              keyframes: [
                { timeUs: 0, value: 0, interpolation: 'linear' },
                { timeUs: 1_000_000, value: 90, interpolation: 'linear' },
              ],
            },
          },
        },
        [canonicalBindingKey(opBinding)]: {
          binding: opBinding,
          value: {
            kind: 'scalar',
            curve: {
              keyframes: [
                { timeUs: 0, value: 0.25, interpolation: 'linear' },
                { timeUs: 1_000_000, value: 1, interpolation: 'linear' },
              ],
            },
          },
        },
      },
    };

    const lanes = buildResolvedTransformPropertyLanes(v2Object, project);
    expect(lanes.find((l) => l.property === 'x')?.keys.map((k) => k.value)).toEqual([10, 90]);
    expect(lanes.find((l) => l.property === 'y')?.keys.map((k) => k.value)).toEqual([200, 400]);
    expect(lanes.find((l) => l.property === 'rotationDeg')?.keys.map((k) => k.value)).toEqual([
      0, 90,
    ]);
    expect(lanes.find((l) => l.property === 'opacity')?.keys.map((k) => k.value)).toEqual([
      0.25, 1,
    ]);

    const dispatched: VisualObjectTransaction[] = [];
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    try {
      await act(async () =>
        root.render(
          <TimelinePropertyLanes
            object={v2Object}
            project={project}
            playheadUs={500_000}
            frameUs={33_333}
            frameRate={{ num: 30, den: 1 }}
            pixelsPerSecond={100}
            laneWidthPx={1000}
            scrollLeft={0}
            viewportWidthPx={500}
            showAnimatedOnly={false}
            onShowAnimatedOnlyChange={() => undefined}
            onSeek={() => undefined}
            onDispatch={(tx) => dispatched.push(tx)}
          />,
        ),
      );

      // Click "Add Position X keyframe" at 0.5s: writes to V2 track (no shadow legacy animations.x)
      // and preserves companion Y channel intact.
      const addX = host.querySelector<HTMLButtonElement>('[aria-label="Add Position X keyframe"]')!;
      await act(async () => addX.click());
      expect(dispatched).toHaveLength(1);
      expect(dispatched[0]!.commands.some((c) => c.type === 'object.replaceAnimation')).toBe(false);
      let nextProject = project;
      for (const command of dispatched[0]!.commands) {
        nextProject = applyVisualObjectProjectCommand(nextProject, command).project;
      }
      expect(nextProject.visualObjects[v2Object.id]?.animations?.x).toBeUndefined();
      const updatedPos = nextProject.propertyAnimations?.[canonicalBindingKey(posBinding)]?.value;
      expect(updatedPos?.kind).toBe('vector');
      if (updatedPos?.kind === 'vector') {
        expect(updatedPos.curve.x?.keyframes.map((k) => k.value)).toEqual([10, 50, 90]);
        expect(updatedPos.curve.y?.keyframes.map((k) => k.value)).toEqual([200, 400]);
      }

      // Click "Add Opacity keyframe" at 0.5s: mutates V2 propertyAnimations[opKey] directly
      // without creating a shadow legacy visualObjects[id].animations.opacity curve!
      const addOpacity = host.querySelector<HTMLButtonElement>('[aria-label="Add Opacity keyframe"]')!;
      await act(async () => addOpacity.click());
      expect(dispatched).toHaveLength(2);
      expect(dispatched[1]!.commands.some((c) => c.type === 'object.replaceAnimation')).toBe(false);
      let afterOpAdd = nextProject;
      for (const command of dispatched[1]!.commands) {
        afterOpAdd = applyVisualObjectProjectCommand(afterOpAdd, command).project;
      }
      expect(afterOpAdd.visualObjects[v2Object.id]?.animations?.opacity).toBeUndefined();
      const opKey = canonicalBindingKey(opBinding);
      const updatedOp = afterOpAdd.propertyAnimations?.[opKey]?.value;
      expect(updatedOp?.kind).toBe('scalar');
      if (updatedOp?.kind === 'scalar') {
        expect(updatedOp.curve.keyframes.map((k) => k.timeUs)).toEqual([0, 500_000, 1_000_000]);
        expect(updatedOp.curve.keyframes[1]?.value).toBeCloseTo(0.625, 6);
      }

      // Re-render with updated V2 project at 0.5s and click "Remove Opacity keyframe":
      await act(async () =>
        root.render(
          <TimelinePropertyLanes
            object={afterOpAdd.visualObjects[v2Object.id]!}
            project={afterOpAdd}
            playheadUs={500_000}
            frameUs={33_333}
            frameRate={{ num: 30, den: 1 }}
            pixelsPerSecond={100}
            laneWidthPx={1000}
            scrollLeft={0}
            viewportWidthPx={500}
            showAnimatedOnly={false}
            onShowAnimatedOnlyChange={() => undefined}
            onSeek={() => undefined}
            onDispatch={(tx) => dispatched.push(tx)}
          />,
        ),
      );
      const removeOpacity = host.querySelector<HTMLButtonElement>(
        '[aria-label="Remove Opacity keyframe"]',
      )!;
      await act(async () => removeOpacity.click());
      expect(dispatched).toHaveLength(3);
      expect(dispatched[2]!.commands.some((c) => c.type === 'object.replaceAnimation')).toBe(false);
      let afterOpRemove = afterOpAdd;
      for (const command of dispatched[2]!.commands) {
        afterOpRemove = applyVisualObjectProjectCommand(afterOpRemove, command).project;
      }
      expect(afterOpRemove.visualObjects[v2Object.id]?.animations?.opacity).toBeUndefined();
      const removedOp = afterOpRemove.propertyAnimations?.[opKey]?.value;
      expect(removedOp?.kind).toBe('scalar');
      if (removedOp?.kind === 'scalar') {
        expect(removedOp.curve.keyframes.map((k) => k.timeUs)).toEqual([0, 1_000_000]);
      }
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }
  });

  it('refuses expression-owned channels without overwriting them', async () => {
    const exprObject: VisualObjectV1 = {
      ...OBJECT,
      id: 'expr-obj',
      animations: {},
      expressions: {
        rotationDeg: 'time * 45',
        opacity: 'sin(time * 2)',
      },
    };
    const project: JoyProjectV1 = {
      ...INITIAL_EDITOR_PROJECT,
      visualObjects: {
        ...INITIAL_EDITOR_PROJECT.visualObjects,
        [exprObject.id]: exprObject,
      },
    };
    const lanes = buildResolvedTransformPropertyLanes(exprObject, project);
    expect(lanes.find((l) => l.property === 'rotationDeg')?.blockedReason).toBeDefined();
    expect(lanes.find((l) => l.property === 'opacity')?.blockedReason).toBeDefined();

    const onDispatch = vi.fn();
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    try {
      await act(async () =>
        root.render(
          <TimelinePropertyLanes
            object={exprObject}
            project={project}
            playheadUs={0}
            frameUs={33_333}
            pixelsPerSecond={100}
            laneWidthPx={1000}
            scrollLeft={0}
            viewportWidthPx={500}
            showAnimatedOnly={false}
            onShowAnimatedOnlyChange={() => undefined}
            onSeek={() => undefined}
            onDispatch={onDispatch}
          />,
        ),
      );
      const rotBtn = host.querySelector<HTMLButtonElement>('[aria-label="Add Rotation keyframe"]')!;
      const opBtn = host.querySelector<HTMLButtonElement>('[aria-label="Add Opacity keyframe"]')!;
      expect(rotBtn.disabled).toBe(true);
      expect(opBtn.disabled).toBe(true);
      await act(async () => rotBtn.click());
      await act(async () => opBtn.click());
      expect(onDispatch).not.toHaveBeenCalled();
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }
  });
});
