// @vitest-environment jsdom
import { act, useState, type ContextType } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildReferenceSpikeProject } from '@joy-media/test-fixtures';
import {
  canonicalBindingKey,
  type AnimatablePropertyV1,
  type AnimationCurveV1,
  type JoyProjectV1,
} from '@joy-media/project-schema';
import {
  compileVisualTransformAnimationEdit,
  type VisualObjectTransaction,
} from '@joy-media/property-system';
import { EditorSession } from './editor-session.js';
import { EditorPanelContext } from './editor-panel-context.js';
import { InspectorPanel } from './InspectorPanel.js';
import { MotionPanel } from './MotionPanel.js';
import { GraphEditor } from './GraphEditor.js';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
vi.hoisted(() => {
  HTMLCanvasElement.prototype.getContext = () => null;
  SVGElement.prototype.setPointerCapture = () => undefined;
});

const ID = 'owned-transform-object';
const POSITION = 'visual.transform.position';
const SCALE = 'visual.transform.scale';
const curve = (...keys: readonly (readonly [number, number])[]): AnimationCurveV1 => ({
  keyframes: keys.map(([timeUs, value]) => ({ timeUs, value, interpolation: 'linear' })),
});
const binding = (propertyId: string) => ({
  ownerKind: 'visual-object' as const,
  ownerId: ID,
  propertyId,
  timeDomain: 'composition' as const,
});
const animationKey = (propertyId: string) => canonicalBindingKey(binding(propertyId));

function fixture(
  options: { locked?: boolean; otherLocked?: boolean; staticX?: boolean; legacyY?: boolean } = {},
) {
  const reference = buildReferenceSpikeProject();
  const referenceRoot = reference.compositions[reference.rootCompositionId]!;
  const sourceTrack = referenceRoot.tracks.find((track) => track.kind === 'video')!;
  const sourceClip = sourceTrack.clips[0]!;
  const timeline = {
    ...reference,
    compositions: {
      ...reference.compositions,
      [reference.rootCompositionId]: {
        ...referenceRoot,
        tracks: [
          {
            ...sourceTrack,
            id: 'owner-a',
            locked: options.locked ?? false,
            clips: [{ ...sourceClip, id: 'owner-a-clip' }],
          },
          {
            ...sourceTrack,
            id: 'owner-b',
            locked: options.otherLocked ?? false,
            clips: [{ ...sourceClip, id: 'owner-b-clip' }],
          },
        ],
      },
    },
  };
  const y = curve([250_000, 40], [750_000, 80]);
  const position = {
    ...(options.staticX ? {} : { x: curve([0, 10], [500_000, 30], [1_000_000, 50]) }),
    ...(options.legacyY ? {} : { y }),
  };
  const visual: JoyProjectV1 = {
    schemaVersion: 1,
    id: 'owned-transform-visual',
    title: 'Owned transform fixture',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    rootCompositionId: reference.rootCompositionId,
    settings: { defaultLocale: 'en' },
    compositions: {
      [reference.rootCompositionId]: {
        id: reference.rootCompositionId,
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
    captionDocuments: {},
    pluginData: { 'joy.clipObjects': { 'owner-a-clip': ID, 'owner-b-clip': ID } },
    visualObjects: {
      [ID]: {
        id: ID,
        kind: 'text',
        text: 'Owned synthetic title',
        transform: {
          x: 3,
          y: 7,
          scaleX: 1,
          scaleY: 1,
          rotationDeg: 0,
          opacity: 1,
          crop: { left: 0, top: 0, right: 0, bottom: 0 },
        },
        ...(options.legacyY ? { animations: { y } } : {}),
      },
    },
    propertyAnimations: {
      [animationKey(POSITION)]: {
        binding: binding(POSITION),
        value: { kind: 'vector', curve: position },
      },
      [animationKey(SCALE)]: {
        binding: binding(SCALE),
        value: {
          kind: 'vector',
          curve: {
            scaleX: curve([0, 1], [1_000_000, 3]),
            scaleY: curve([0, 2], [1_000_000, 6]),
          },
        },
      },
    },
  };
  const stored = new Map<string, string>();
  const session = new EditorSession(
    {
      getItem: (key) => stored.get(key) ?? null,
      setItem: (key, value) => {
        stored.set(key, value);
      },
    },
    timeline,
    visual,
  );
  return { session, stored };
}

function snapshot(state: ReturnType<typeof fixture>) {
  return {
    timeline: state.session.timelineProject,
    visual: state.session.visualProject,
    revision: state.session.projectRevisionId,
    history: state.session.historyEntries,
    stored: [...state.stored.entries()],
  };
}

function setLock(session: EditorSession, trackId: string, locked: boolean) {
  session.dispatchTimeline({
    label: locked ? 'Lock owned track' : 'Unlock owned track',
    commands: [
      {
        type: 'timeline.setTrackLocked',
        payload: {
          compositionId: session.timelineProject.rootCompositionId,
          trackId,
          locked,
        },
      },
    ],
  });
}

function vectors(project: JoyProjectV1) {
  const value = project.propertyAnimations?.[animationKey(POSITION)]?.value;
  if (value?.kind !== 'vector') throw new Error('Expected vector');
  return value.curve;
}

let root: Root | undefined;
let host: HTMLDivElement | undefined;
afterEach(async () => {
  await act(async () => root?.unmount());
  host?.remove();
  root = undefined;
  host = undefined;
});
function container() {
  if (host === undefined) {
    host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
  }
  return host;
}
function element<T extends Element>(selector: string) {
  const result = container().querySelector<T>(selector);
  if (result === null) throw new Error('Missing control ' + selector);
  return result;
}
async function click(label: string) {
  await act(async () => element<HTMLButtonElement>('button[aria-label="' + label + '"]').click());
}
async function enterValue(value: string) {
  const input = element<HTMLInputElement>('#insp-x');
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await act(async () =>
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })),
  );
}
async function pointer(target: Element, type: string, clientX: number, clientY: number) {
  await act(async () => {
    const event = new MouseEvent(type, { bubbles: true, cancelable: true, clientX, clientY });
    Object.defineProperty(event, 'pointerId', { value: 1 });
    target.dispatchEvent(event);
  });
}
function context(session: EditorSession) {
  return {
    session,
    timelineProject: session.timelineProject,
    visualProject: session.visualProject,
  } as NonNullable<ContextType<typeof EditorPanelContext>>;
}

function Panels({
  session,
  dispatch,
}: {
  session: EditorSession;
  dispatch: (t: VisualObjectTransaction) => void;
}) {
  const [focus, setFocus] = useState<{
    objectId: string;
    channel: AnimatablePropertyV1;
    token: number;
  }>();
  const project = session.visualProject;
  const object = project.visualObjects[ID]!;
  return (
    <EditorPanelContext.Provider value={{ ...context(session), animationGraphFocus: focus }}>
      <InspectorPanel
        object={object}
        allObjects={project.visualObjects}
        project={project}
        playheadUs={500_000}
        onDispatch={dispatch}
        onSetStatic={(objectId, key, value) =>
          dispatch({
            label: 'Set static transform',
            commands: [{ type: 'object.setTransformProperty', payload: { objectId, key, value } }],
          })
        }
        onOpenAnimationGraph={(objectId, channel) => setFocus({ objectId, channel, token: 1 })}
      />
      <MotionPanel
        object={object}
        allObjects={project.visualObjects}
        compositionDurationUs={1_000_000}
        playheadUs={500_000}
        onSeek={() => undefined}
        onDispatch={dispatch}
        onAddHtmlSceneToSelection={() => undefined}
      />
    </EditorPanelContext.Provider>
  );
}
async function showPanels(session: EditorSession, dispatch: (t: VisualObjectTransaction) => void) {
  container();
  await act(async () => root!.render(<Panels session={session} dispatch={dispatch} />));
  // 0af4b1cb starts Inspector accordions collapsed by default; expand Transform so controls mount.
  const transformTrigger = [...container().querySelectorAll<HTMLButtonElement>('button[aria-expanded="false"]')].find(
    (btn) => btn.textContent?.includes('Transform'),
  );
  if (transformTrigger !== undefined) {
    await act(async () => transformTrigger.click());
  }
}
async function showGraph(session: EditorSession, dispatch: (t: VisualObjectTransaction) => void) {
  container();
  const project = session.visualProject;
  await act(async () =>
    root!.render(
      <EditorPanelContext.Provider value={context(session)}>
        <GraphEditor
          object={project.visualObjects[ID]!}
          project={project}
          channel="x"
          duration={1_000_000}
          playheadUs={500_000}
          onSeek={() => undefined}
          onDispatch={dispatch}
        />
      </EditorPanelContext.Provider>,
    ),
  );
  const svg = element<SVGSVGElement>('svg[aria-label="x editable value graph"]');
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
async function startMove(svg: SVGSVGElement) {
  const keys = svg.querySelectorAll('rect');
  expect(keys).toHaveLength(3);
  await pointer(keys[1]!, 'pointerdown', 140, 60);
  await pointer(svg, 'pointermove', 196, 60);
}

describe('Current owner locks at Inspector and Motion commit boundaries', () => {
  it.each([
    'numeric',
    'static-number',
    'key-toggle',
    'clear',
    'preset',
    'graph-interpolation',
  ] as const)(
    'refuses locked-owner %s without dispatch, persistence or an Undo entry',
    async (action) => {
      const state = fixture({ locked: true, staticX: action === 'static-number' });
      const dispatch = vi.fn((transaction: VisualObjectTransaction) => {
        state.session.dispatchVisualObjects(transaction);
      });
      const before = snapshot(state);
      await showPanels(state.session, dispatch);
      if (action === 'numeric' || action === 'static-number') await enterValue('17');
      else if (action === 'key-toggle') await click('Remove Position X keyframe at playhead');
      else if (action === 'clear') await click('Remove Position X animation');
      else if (action === 'preset') {
        await click('Edit Scale X animation');
        const select = element<HTMLSelectElement>('.motion-field-grow select');
        await act(async () => {
          select.value = 'joy-pop-in';
          select.dispatchEvent(new Event('change', { bubbles: true }));
        });
        await click('Apply motion preset');
      } else {
        await click('Edit Position X animation');
        const svg = element<SVGSVGElement>('svg[aria-label="x editable value graph"]');
        await pointer(svg.querySelector('rect')!, 'pointerdown', 0, 112);
        await pointer(svg, 'pointerup', 0, 112);
        await click('Hold interpolation');
      }
      expect(dispatch).not.toHaveBeenCalled();
      expect(snapshot(state)).toEqual(before);
    },
  );

  it('refuses an object shared with a different locked owner while the selected owner is unlocked', async () => {
    const state = fixture({ otherLocked: true });
    const dispatch = vi.fn((transaction: VisualObjectTransaction) => {
      state.session.dispatchVisualObjects(transaction);
    });
    const before = snapshot(state);
    const svg = await showGraph(state.session, dispatch);
    await startMove(svg);
    await pointer(svg, 'pointerup', 196, 60);
    expect(dispatch).not.toHaveBeenCalled();
    expect(snapshot(state)).toEqual(before);
  });

  it.each(['owner-a', 'owner-b'])(
    'reads a new %s lock at drag release even without a React rerender',
    async (trackId) => {
      const state = fixture();
      const dispatch = vi.fn((transaction: VisualObjectTransaction) => {
        state.session.dispatchVisualObjects(transaction);
      });
      const svg = await showGraph(state.session, dispatch);
      const visualAtStart = state.session.visualProject;
      await startMove(svg);
      setLock(state.session, trackId, true);
      expect(state.session.visualProject).toBe(visualAtStart);
      const beforeRelease = snapshot(state);
      await pointer(svg, 'pointerup', 196, 60);
      expect(dispatch).not.toHaveBeenCalled();
      expect(snapshot(state)).toEqual(beforeRelease);
    },
  );

  it.each([false, true])(
    'checks a new lock before committing a typed value (static=%s)',
    async (staticX) => {
      const state = fixture({ staticX });
      const dispatch = vi.fn((transaction: VisualObjectTransaction) => {
        state.session.dispatchVisualObjects(transaction);
      });
      await showPanels(state.session, dispatch);
      const input = element<HTMLInputElement>('#insp-x');
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(
          input,
          '17',
        );
        input.dispatchEvent(new Event('input', { bubbles: true }));
      });
      setLock(state.session, 'owner-a', true);
      const beforeCommit = snapshot(state);
      await act(async () =>
        input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })),
      );
      expect(dispatch).not.toHaveBeenCalled();
      expect(snapshot(state)).toEqual(beforeCommit);
    },
  );

  it('creates a valid eased legacy component key after unlock and undoes it once', async () => {
    const state = fixture({ locked: true, legacyY: true });
    setLock(state.session, 'owner-a', false);
    const before = state.session.visualProject;
    const cursor = state.session.historyCursorSequence;
    const dispatch = vi.fn((transaction: VisualObjectTransaction) => {
      state.session.dispatchVisualObjects(transaction);
    });
    await showPanels(state.session, dispatch);
    await click('Eased');
    await click('Add Position Y keyframe at playhead');
    expect(dispatch).toHaveBeenCalledTimes(1);
    expect(state.session.visualProject.visualObjects[ID]!.animations?.y?.keyframes[1]).toEqual({
      timeUs: 500_000,
      value: 60,
      interpolation: 'eased',
    });
    expect(vectors(state.session.visualProject).x).toEqual(vectors(before).x);
    state.session.undo();
    expect(state.session.visualProject).toEqual(before);
    expect(state.session.historyCursorSequence).toBe(cursor);
  });

  it('allows the ordinary edit after explicit unlock and undoes exactly that edit', async () => {
    const state = fixture({ locked: true });
    setLock(state.session, 'owner-a', false);
    const before = state.session.visualProject;
    const cursor = state.session.historyCursorSequence;
    const dispatch = vi.fn((transaction: VisualObjectTransaction) => {
      state.session.dispatchVisualObjects(transaction);
    });
    await showPanels(state.session, dispatch);
    await enterValue('17');
    expect(dispatch).toHaveBeenCalledTimes(1);
    expect(vectors(state.session.visualProject).x?.keyframes[1]?.value).toBe(17);
    expect(vectors(state.session.visualProject).y).toEqual(vectors(before).y);
    expect(state.session.historyCursorSequence).toBe(cursor + 1);
    state.session.undo();
    expect(state.session.visualProject).toEqual(before);
    expect(state.session.historyCursorSequence).toBe(cursor);
  });

  it('compiles a released drag against the live sibling update and preserves its Undo baseline', async () => {
    const state = fixture();
    const dispatch = vi.fn((transaction: VisualObjectTransaction) => {
      state.session.dispatchVisualObjects(transaction);
    });
    const svg = await showGraph(state.session, dispatch);
    await startMove(svg);
    state.session.dispatchVisualObjects({
      label: 'Concurrent Y update',
      commands: compileVisualTransformAnimationEdit(state.session.visualProject, ID, 'y', {
        kind: 'replace',
        curve: curve([250_000, 90], [750_000, 120]),
      }).commands,
    });
    const beforeRelease = state.session.visualProject;
    const cursor = state.session.historyCursorSequence;
    await pointer(svg, 'pointerup', 196, 60);
    expect(dispatch).toHaveBeenCalledTimes(1);
    expect(vectors(state.session.visualProject).x).toEqual(
      curve([0, 10], [700_000, 30], [1_000_000, 50]),
    );
    expect(vectors(state.session.visualProject).y).toEqual(vectors(beforeRelease).y);
    state.session.undo();
    expect(state.session.visualProject).toEqual(beforeRelease);
    expect(state.session.historyCursorSequence).toBe(cursor);
  });

  it('refuses a selected-curve change in the live session even without a React rerender', async () => {
    const state = fixture();
    const dispatch = vi.fn((transaction: VisualObjectTransaction) => {
      state.session.dispatchVisualObjects(transaction);
    });
    const svg = await showGraph(state.session, dispatch);
    await startMove(svg);
    state.session.dispatchVisualObjects({
      label: 'Concurrent X update',
      commands: compileVisualTransformAnimationEdit(state.session.visualProject, ID, 'x', {
        kind: 'set',
        timeUs: 500_000,
        value: 35,
      }).commands,
    });
    const beforeRelease = snapshot(state);
    await pointer(svg, 'pointerup', 196, 60);
    expect(dispatch).not.toHaveBeenCalled();
    expect(snapshot(state)).toEqual(beforeRelease);
  });
});
