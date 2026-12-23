// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { frameStartUs, type SpikeProject } from '@joy-media/project-schema';
import { emptySpikeProject, makeVideoClip, withClips } from '@joy-media/test-fixtures';
import { dispatchTimelineEditGesture } from './commands/timeline-commands.js';
import { INITIAL_EDITOR_PROJECT } from './editor-project.js';
import { EditorSession } from './editor-session.js';
import { TimelinePanel } from './TimelinePanel.js';

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

/** EDIT-01-T4: rational edits from real timeline pointer gestures. */
const RATE = { num: 24000, den: 1001 };
const PX_PER_SECOND = 240;
const frame = (index: number) => frameStartUs(index, RATE);

let root: Root | undefined;
let container: HTMLElement | undefined;

beforeEach(() => {
  class ResizeObserverStub {
    observe() {}
    unobserve() {}
    disconnect() {}
  }
  vi.stubGlobal('ResizeObserver', ResizeObserverStub);
  Element.prototype.getBoundingClientRect = () =>
    ({
      left: -1000,
      right: 3000,
      top: -1000,
      bottom: 3000,
      width: 4000,
      height: 4000,
      x: -1000,
      y: -1000,
      toJSON: () => ({}),
    }) as DOMRect;
  Element.prototype.setPointerCapture = vi.fn();
  Element.prototype.releasePointerCapture = vi.fn();
  Element.prototype.hasPointerCapture = vi.fn(() => false);
  document.elementsFromPoint = () => [document.querySelector<HTMLElement>('[data-track-id]')!];
});

afterEach(async () => {
  if (root !== undefined) await act(async () => root?.unmount());
  container?.remove();
  root = undefined;
  container = undefined;
});

function fixture(): SpikeProject {
  const base = {
    ...emptySpikeProject({ trackCount: 2, durationUs: frame(400), frameRate: RATE }),
    id: 'edit01-t4-ui',
  };
  const video = withClips(base, 'track-0', [
    makeVideoClip('a', 0, frame(30), { assetId: 'asset-intro', sourceInUs: 0 }),
    makeVideoClip('b', frame(30), frame(60) - frame(30), {
      assetId: 'asset-product',
      sourceInUs: frame(100),
    }),
    makeVideoClip('c', frame(60), frame(90) - frame(60), {
      assetId: 'asset-outro',
      sourceInUs: frame(200),
    }),
  ]);
  const music = withClips(video, 'track-1', [makeVideoClip('music', 0, frame(90))]);
  const composition = music.compositions.root!;
  return {
    ...music,
    compositions: {
      root: {
        ...composition,
        tracks: composition.tracks.map((track) =>
          track.id === 'track-1' ? { ...track, locked: true } : track,
        ),
      },
    },
  };
}

function memoryStorage() {
  const values = new Map<string, string>();
  return {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => void values.set(key, value),
  };
}

async function mount() {
  const session = new EditorSession(memoryStorage(), fixture(), INITIAL_EDITOR_PROJECT);
  const opened = session.timelineProject;
  const toast = vi.fn();
  const noop = vi.fn();
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  const render = (project = session.timelineProject) => {
    root?.render(
      <TimelinePanel
        project={project}
        visualProject={session.visualProject}
        playheadUs={0}
        playing={false}
        selectedIds={[]}
        viewport={{ originUs: 0, pixelsPerSecond: PX_PER_SECOND }}
        onViewportChange={noop}
        autoFit={false}
        onAutoFitChange={noop}
        onTogglePlayback={noop}
        onSeek={noop}
        onToggleSelection={noop}
        onClearSelection={noop}
        onDispatch={(transaction) => session.dispatchTimeline(transaction)}
        projectRevisionId={session.projectRevisionId}
        onEditGesture={(compositionId, gesture, expectedRevisionId) => {
          dispatchTimelineEditGesture(session, compositionId, gesture, expectedRevisionId);
        }}
        showToast={toast}
      />,
    );
  };
  await act(async () => render());
  return { session, opened, toast, host: container, render };
}

function pointer(
  type: string,
  clientX: number,
  modifiers: { altKey?: boolean; shiftKey?: boolean } = {},
): Event {
  const event = new MouseEvent(type, {
    bubbles: true,
    cancelable: true,
    clientX,
    clientY: 0,
    button: 0,
    ...modifiers,
  });
  Object.defineProperty(event, 'pointerId', { value: 7 });
  return event;
}

async function drag(
  target: HTMLElement,
  surface: HTMLElement,
  distancePx: number,
  modifiers: { altKey?: boolean; shiftKey?: boolean },
) {
  await act(async () => target.dispatchEvent(pointer('pointerdown', 0, modifiers)));
  await act(async () => surface.dispatchEvent(pointer('pointermove', distancePx, modifiers)));
  await act(async () => surface.dispatchEvent(pointer('pointerup', distancePx, modifiers)));
}

const clips = (project: SpikeProject) =>
  Object.fromEntries(project.compositions.root!.tracks[0]!.clips.map((clip) => [clip.id, clip]));

describe('EDIT-01-T4 rational edits from timeline pointer gestures', () => {
  it.each([
    { kind: 'slip', modifiers: { altKey: true }, change: 'revision' },
    { kind: 'slide', modifiers: { altKey: true, shiftKey: true }, change: 'revision' },
    { kind: 'slip', modifiers: { altKey: true }, change: 'lock' },
    { kind: 'slip', modifiers: { altKey: true }, change: 'tool' },
  ] as const)(
    'refuses a $kind body drag after a $change change in the session',
    async ({ modifiers, change }) => {
      const { session, host, render, toast } = await mount();
      const middle = host.querySelector<HTMLElement>('[data-clip-id="b"]')!;
      const distance = PX_PER_SECOND / 4;
      await act(async () => middle.dispatchEvent(pointer('pointerdown', 0, modifiers)));
      await act(async () => middle.dispatchEvent(pointer('pointermove', distance, modifiers)));
      if (change === 'tool') {
        await act(async () =>
          host.querySelector<HTMLButtonElement>('.timeline-toolbar-drawer-trigger')!.click(),
        );
        const splitOption = [
          ...host.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]'),
        ].find((el) => el.textContent?.includes('Split'))!;
        await act(async () => splitOption.click());
        expect(
          host
            .querySelector<HTMLButtonElement>('.timeline-toolbar-drawer-trigger')
            ?.getAttribute('aria-label'),
        ).toBe('Split tool');
      } else {
        const target = { compositionId: 'root', trackId: 'track-0' };
        session.dispatchTimeline({
          label: 'Newer track edit',
          commands: [
            change === 'lock'
              ? { type: 'timeline.setTrackLocked', payload: { ...target, locked: true } }
              : { type: 'timeline.setTrackMuted', payload: { ...target, muted: true } },
          ],
        });
        await act(async () => render());
      }
      expect(host.querySelector('[data-clip-id="b"]')).toBe(middle);
      const current = {
        timeline: session.timelineProject,
        visual: session.visualProject,
        revision: session.projectRevisionId,
        history: session.historyEntries,
      };

      await act(async () => middle.dispatchEvent(pointer('pointerup', distance, modifiers)));

      expect(session.timelineProject).toBe(current.timeline);
      expect(session.visualProject).toBe(current.visual);
      expect(session.projectRevisionId).toBe(current.revision);
      expect(session.historyEntries).toEqual(current.history);
      expect(toast).not.toHaveBeenCalled();
    },
  );

  it('refuses a pending slip when its rendered track locks without a revision change', async () => {
    const { session, host, render, toast } = await mount();
    const before = session.timelineProject;
    const revision = session.projectRevisionId;
    const history = session.historyEntries;
    const middle = host.querySelector<HTMLElement>('[data-clip-id="b"]')!;
    const modifiers = { altKey: true };
    const distance = PX_PER_SECOND / 4;
    await act(async () => middle.dispatchEvent(pointer('pointerdown', 0, modifiers)));
    await act(async () => middle.dispatchEvent(pointer('pointermove', distance, modifiers)));
    const rootComposition = before.compositions.root!;
    const locked = {
      ...before,
      compositions: {
        ...before.compositions,
        root: {
          ...rootComposition,
          tracks: rootComposition.tracks.map((track) =>
            track.id === 'track-0' ? { ...track, locked: true } : track,
          ),
        },
      },
    };
    await act(async () => render(locked));
    expect(session.projectRevisionId).toBe(revision);
    expect(host.querySelector('[data-clip-id="b"]')).toBe(middle);
    await act(async () => middle.dispatchEvent(pointer('pointerup', distance, modifiers)));
    expect(session.timelineProject).toBe(before);
    expect(session.projectRevisionId).toBe(revision);
    expect(session.historyEntries).toEqual(history);
    expect(toast).not.toHaveBeenCalled();
  });

  it('Alt+Shift drags the middle clip between adjacent clips as one undoable slide', async () => {
    const { session, opened, toast, host } = await mount();
    const beforeVisual = session.visualProject;
    const clipB = host.querySelector<HTMLElement>('[data-clip-id="b"]')!;
    await drag(clipB, clipB, PX_PER_SECOND / 4, { altKey: true, shiftKey: true });
    expect(toast).not.toHaveBeenCalled();
    expect(session.historyEntries.map(({ label }) => label)).toEqual(['Document', 'Slide edit']);
    expect(clips(session.timelineProject)).toMatchObject({
      a: { startUs: 0, durationUs: frame(36), sourceInUs: 0 },
      b: { startUs: frame(36), durationUs: frame(66) - frame(36), sourceInUs: frame(100) },
      c: {
        startUs: frame(66),
        durationUs: frame(90) - frame(66),
        sourceInUs: frame(200) + frame(66) - frame(60),
      },
    });
    const after = session.timelineProject;
    const afterVisual = session.visualProject;
    session.undo();
    expect(session.timelineProject).toEqual(opened);
    expect(session.visualProject).toEqual(beforeVisual);
    session.redo();
    expect(session.timelineProject).toEqual(after);
    expect(session.visualProject).toEqual(afterVisual);
  });

  it('refuses a slip before the source start without changing the paired project or history', async () => {
    const { session, opened, toast, host } = await mount();
    const visual = session.visualProject;
    const revision = session.projectRevisionId;
    const history = session.historyEntries;
    const clipA = host.querySelector<HTMLElement>('[data-clip-id="a"]')!;
    await drag(clipA, clipA, -PX_PER_SECOND / 2, { altKey: true });
    expect(toast).toHaveBeenCalled();
    expect(session.timelineProject).toBe(opened);
    expect(session.visualProject).toBe(visual);
    expect(session.projectRevisionId).toBe(revision);
    expect(session.historyEntries).toEqual(history);
  });
  it('Shift-dragging a trim handle ripples on the 24000/1001 grid as one shared history step', async () => {
    const { session, opened, toast, host } = await mount();
    const clipB = host.querySelector<HTMLElement>('[data-clip-id="b"]')!;
    const endHandle = clipB.querySelector<HTMLElement>('[data-trim-edge="end"]')!;
    await drag(endHandle, clipB, PX_PER_SECOND, { shiftKey: true });
    expect(toast).not.toHaveBeenCalled();
    expect(session.historyEntries.map(({ label }) => label)).toEqual(['Document', 'Ripple trim']);
    expect(clips(session.timelineProject)).toMatchObject({
      a: { startUs: 0, durationUs: frame(30) },
      b: { startUs: frame(30), durationUs: frame(84) - frame(30), sourceInUs: frame(100) },
      c: { startUs: frame(84), durationUs: frame(114) - frame(84), sourceInUs: frame(200) },
    });
    expect(session.timelineProject.compositions.root!.tracks[1]).toEqual(
      opened.compositions.root!.tracks[1],
    );
    session.undo();
    expect(session.timelineProject).toEqual(opened);
  });

  it('Alt-dragging a clip body slips its source by whole frames in one step', async () => {
    const { session, opened, toast, host } = await mount();
    const clipC = host.querySelector<HTMLElement>('[data-clip-id="c"]')!;
    await drag(clipC, clipC, PX_PER_SECOND / 2, { altKey: true });
    expect(toast).not.toHaveBeenCalled();
    expect(session.historyEntries.map(({ label }) => label)).toEqual(['Document', 'Slip edit']);
    expect(clips(session.timelineProject).c).toEqual({
      ...clips(opened).c,
      sourceInUs: frame(212),
    });
    expect(clips(session.timelineProject).b).toEqual(clips(opened).b);
  });

  it('Alt-dragging a trim handle rolls the cut between neighbours', async () => {
    const { session, host } = await mount();
    const clipA = host.querySelector<HTMLElement>('[data-clip-id="a"]')!;
    await drag(
      clipA.querySelector<HTMLElement>('[data-trim-edge="end"]')!,
      clipA,
      PX_PER_SECOND / 4,
      { altKey: true },
    );
    expect(session.historyEntries.map(({ label }) => label)).toEqual(['Document', 'Roll edit']);
    expect(clips(session.timelineProject)).toMatchObject({
      a: { durationUs: frame(36) },
      b: {
        startUs: frame(36),
        durationUs: frame(60) - frame(36),
        sourceInUs: frame(100) + frame(36) - frame(30),
      },
    });
  });

  it('leaves the project unchanged for a locked track and shows the refusal reason otherwise', async () => {
    const { session, opened, toast, host } = await mount();
    const history = session.historyEntries;
    const revision = session.projectRevisionId;
    const music = host.querySelector<HTMLElement>('[data-clip-id="music"]')!;
    expect(music.querySelector('[data-trim-edge]')).toBeNull();
    await drag(music, music, PX_PER_SECOND / 2, { altKey: true });
    expect(session.timelineProject).toBe(opened);
    expect(session.historyEntries).toEqual(history);
    expect(session.projectRevisionId).toBe(revision);

    const clipA = host.querySelector<HTMLElement>('[data-clip-id="a"]')!;
    await drag(clipA, clipA, PX_PER_SECOND / 2, { altKey: true, shiftKey: true });
    expect(toast).toHaveBeenLastCalledWith('slide requires adjacent clips on both sides', 'info');
    const clipC = host.querySelector<HTMLElement>('[data-clip-id="c"]')!;
    await drag(
      clipC.querySelector<HTMLElement>('[data-trim-edge="end"]')!,
      clipC,
      PX_PER_SECOND / 4,
      { altKey: true },
    );
    expect(toast).toHaveBeenLastCalledWith('Roll needs a clip directly next to this edge.', 'info');
    expect(session.timelineProject).toBe(opened);
    expect(session.historyEntries).toEqual(history);
    expect(session.projectRevisionId).toBe(revision);
  });

  it('the toolbar Ripple and Slip tools make plain drags ripple and slip, one step each', async () => {
    const first = await mount();
    const rippleTool = first.host.querySelector<HTMLButtonElement>(
      'button[aria-label="Ripple edit tool"]',
    )!;
    await act(async () => rippleTool.click());
    expect(rippleTool.getAttribute('aria-pressed')).toBe('true');
    const clipB = first.host.querySelector<HTMLElement>('[data-clip-id="b"]')!;
    await drag(
      clipB.querySelector<HTMLElement>('[data-trim-edge="end"]')!,
      clipB,
      PX_PER_SECOND,
      {},
    );
    expect(first.session.historyEntries.map(({ label }) => label)).toEqual([
      'Document',
      'Ripple trim',
    ]);
    expect(clips(first.session.timelineProject).c).toMatchObject({
      startUs: frame(84),
      sourceInUs: frame(200),
    });
    await act(async () => root?.unmount());
    container?.remove();
    root = undefined;

    const second = await mount();
    const slipTool = second.host.querySelector<HTMLButtonElement>(
      'button[aria-label="Slip edit tool"]',
    )!;
    await act(async () => slipTool.click());
    expect(slipTool.getAttribute('aria-pressed')).toBe('true');
    expect(
      second.host.querySelector('button[aria-label="Select tool"]')!.getAttribute('aria-pressed'),
    ).toBe('false');
    const music = second.host.querySelector<HTMLElement>('[data-clip-id="music"]')!;
    await drag(music, music, PX_PER_SECOND / 2, {});
    expect(second.session.timelineProject).toBe(second.opened);
    const clipC = second.host.querySelector<HTMLElement>('[data-clip-id="c"]')!;
    await drag(clipC, clipC, PX_PER_SECOND / 2, {});
    expect(second.toast).not.toHaveBeenCalled();
    expect(second.session.historyEntries.map(({ label }) => label)).toEqual([
      'Document',
      'Slip edit',
    ]);
    expect(clips(second.session.timelineProject).c).toEqual({
      ...clips(second.opened).c,
      sourceInUs: frame(212),
    });
  });
});
