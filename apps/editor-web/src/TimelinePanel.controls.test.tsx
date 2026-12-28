// @vitest-environment jsdom
import { act, useState, type ComponentProps } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CommandTransaction } from '@joy-media/commands';
import { buildPresetSceneDocument, ProjectHistory } from '@joy-media/commands';
import {
  addClassicCaptionTimelinePlacement,
  createSpeedCurvePlacement,
  frameStartUs,
  resolveSpeedCurveEdit,
  trimSpeedCurve,
  type VideoClip,
} from '@joy-media/project-schema';
import { emptySpikeProject, makeVideoClip } from '@joy-media/test-fixtures';
import { TimelinePanel } from './TimelinePanel.js';
import { DualLensPanel } from './DualLensPanel.js';
import type { DualLensProjection } from './dual-lens-model.js';
import {
  TIMELINE_ZOOM_STEP_FACTOR,
  computeTimelineZoomBounds,
  sliderToPixelsPerSecond,
  wheelDeltaToZoomFactor,
} from './timeline-ruler-scale.js';
import {
  canUseEditorSpaceTarget,
  editorPointerSpaceButton,
  scopedKeyTable,
} from './keyboard-shortcuts.js';
import { createPointerFocusOwner } from './focus-modality.js';
import { createSpaceGesture, createSpaceKeyHandlers } from './monitor/monitor-tools.js';
import { clearTimelineClipClipboard, copyTimelineClips } from './timeline-clip-clipboard.js';
import { INITIAL_EDITOR_PROJECT } from './editor-project.js';
import { EditorPanelContext, type EditorPanelContextValue } from './editor-panel-context.js';
import { EditorSession } from './editor-session.js';
import { addEditableSceneClipWithUndo } from './scene-clip-runtime.js';
import { canTrimStill } from './timeline-static-trim.js';
import { audioStateFromProject, prepareTimelinePresentation } from './timeline-presentation.js';

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const SECOND_US = 1_000_000;

interface Mounted {
  readonly container: HTMLElement;
  readonly root: Root;
  readonly setRevision: (revision: string) => void;
  readonly dispatch: ReturnType<typeof vi.fn<(transaction: CommandTransaction) => void>>;
  readonly callbacks: {
    readonly seek: ReturnType<typeof vi.fn>;
    readonly togglePlayback: ReturnType<typeof vi.fn>;
    readonly viewportChange: ReturnType<typeof vi.fn>;
    readonly autoFitChange: ReturnType<typeof vi.fn>;
    readonly addMarker: ReturnType<typeof vi.fn>;
    readonly paste: ReturnType<typeof vi.fn>;
    readonly openAssetLibrary: ReturnType<typeof vi.fn>;
    readonly clearSelection: ReturnType<typeof vi.fn>;
    readonly snappingChange: ReturnType<typeof vi.fn>;
    readonly toggleSelection: ReturnType<typeof vi.fn>;
    readonly removeMarker: ReturnType<typeof vi.fn>;
    readonly activeCompositionChange: ReturnType<typeof vi.fn>;
    readonly toast: ReturnType<typeof vi.fn>;
  };
}

interface MountOptions {
  readonly editTool?: ComponentProps<typeof TimelinePanel>['editTool'];
  readonly onEditToolChange?: ComponentProps<typeof TimelinePanel>['onEditToolChange'];
  readonly locked?: boolean;
  readonly playheadUs?: number;
  readonly selectedIds?: readonly string[];
  readonly playing?: boolean;
  readonly markers?: readonly {
    readonly id: string;
    readonly timeUs: number;
    readonly label: string;
  }[];
  readonly autoFit?: boolean;
  readonly snapping?: boolean;
  readonly muted?: boolean;
  readonly customProject?: ComponentProps<typeof TimelinePanel>['project'];
  readonly activeCompositionId?: string;
  readonly dataLanes?: ComponentProps<typeof TimelinePanel>['dataLanes'];
  readonly visualProject?: ComponentProps<typeof TimelinePanel>['visualProject'];
  readonly missingAssetIds?: ReadonlySet<string>;
  readonly confirmedMissingAssetIds?: ReadonlySet<string>;
  readonly onRelinkMissing?: (assetId: string) => void;
  readonly editSpeedCurve?: NonNullable<EditorPanelContextValue['editSpeedCurve']>;
}

function project(locked = false, muted = false): ComponentProps<typeof TimelinePanel>['project'] {
  const base = emptySpikeProject({ trackCount: 1, durationUs: 10 * SECOND_US });
  const composition = base.compositions.root!;
  return {
    ...base,
    compositions: {
      ...base.compositions,
      root: {
        ...composition,
        tracks: composition.tracks.map((track) => ({
          ...track,
          locked,
          muted,
          clips: [makeVideoClip('clip-a', 2 * SECOND_US, 4 * SECOND_US)],
        })),
      },
    },
  };
}

function stretchProject() {
  return {
    ...INITIAL_EDITOR_PROJECT,
    assets: {
      'asset-clip-a': {
        id: 'asset-clip-a',
        kind: 'video' as const,
        displayName: 'Stretch.mp4',
        sha256: 'a'.repeat(64),
        bytes: 42,
        descriptor: { mimeType: 'video/mp4', durationUs: 12 * SECOND_US },
      },
    },
  };
}

function stretchTimeline() {
  const timeline = project();
  return {
    ...timeline,
    compositions: {
      root: { ...timeline.compositions.root!, frameRate: { num: 25, den: 1 } },
    },
  };
}

function stretchEdge(mounted: Mounted, edge: 'start' | 'end') {
  const handle = mounted.container.querySelector<HTMLButtonElement>(`[data-trim-edge="${edge}"]`)!;
  expect(handle?.getAttribute('aria-label')).toMatch(/^Stretch/);
  const body = handle.parentElement!;
  body.setPointerCapture = () => undefined;
  body.hasPointerCapture = () => false;
  body.releasePointerCapture = () => undefined;
  return { handle, body };
}

async function stretchPointer(target: HTMLElement, type: string, clientX: number) {
  await act(async () =>
    target.dispatchEvent(new MouseEvent(type, { bubbles: true, clientX, button: 0 })),
  );
}

async function mount(options: MountOptions = {}): Promise<Mounted> {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  let revision = 'revision-a';
  let currentProject: ComponentProps<typeof TimelinePanel>['project'] =
    options.customProject ?? project(options.locked, options.muted);
  const callbacks = {
    seek: vi.fn(),
    togglePlayback: vi.fn(),
    viewportChange: vi.fn(),
    autoFitChange: vi.fn(),
    addMarker: vi.fn(),
    paste: vi.fn(),
    openAssetLibrary: vi.fn(),
    clearSelection: vi.fn(),
    snappingChange: vi.fn(),
    toggleSelection: vi.fn(),
    removeMarker: vi.fn(),
    activeCompositionChange: vi.fn(),
    toast: vi.fn(),
  };
  const noop = vi.fn();
  const render = () => {
    const panel = (
      <TimelinePanel
        project={currentProject}
        {...(options.onEditToolChange === undefined
          ? {}
          : { editTool: options.editTool, onEditToolChange: options.onEditToolChange })}
        projectRevisionId={revision}
        {...(options.activeCompositionId === undefined
          ? {}
          : { activeCompositionId: options.activeCompositionId })}
        onActiveCompositionChange={callbacks.activeCompositionChange}
        playheadUs={options.playheadUs ?? 3 * SECOND_US}
        playing={options.playing ?? false}
        selectedIds={options.selectedIds ?? ['clip-a']}
        {...(options.markers === undefined ? {} : { markers: options.markers })}
        {...(options.dataLanes === undefined ? {} : { dataLanes: options.dataLanes })}
        {...(options.visualProject === undefined ? {} : { visualProject: options.visualProject })}
        viewport={{ originUs: 0, pixelsPerSecond: 20 }}
        onViewportChange={callbacks.viewportChange}
        autoFit={options.autoFit ?? false}
        onAutoFitChange={callbacks.autoFitChange}
        {...(options.snapping === undefined ? {} : { snapping: options.snapping })}
        onSnappingChange={callbacks.snappingChange}
        onTogglePlayback={callbacks.togglePlayback}
        onSeek={callbacks.seek}
        onToggleSelection={callbacks.toggleSelection}
        onClearSelection={callbacks.clearSelection}
        onDispatch={dispatch}
        showToast={callbacks.toast}
        onAddMarker={callbacks.addMarker}
        onRemoveMarker={callbacks.removeMarker}
        onPasteClips={callbacks.paste}
        onOpenAssetLibrary={callbacks.openAssetLibrary}
        {...(options.missingAssetIds === undefined
          ? {}
          : { missingAssetIds: options.missingAssetIds })}
        {...(options.confirmedMissingAssetIds === undefined
          ? {}
          : { confirmedMissingAssetIds: options.confirmedMissingAssetIds })}
        {...(options.onRelinkMissing === undefined
          ? {}
          : { onRelinkMissing: options.onRelinkMissing })}
      />
    );
    if (!options.editSpeedCurve) {
      root.render(panel);
      return;
    }
    const context = {
      editSpeedCurve: options.editSpeedCurve,
      audioState: audioStateFromProject(options.visualProject ?? INITIAL_EDITOR_PROJECT),
    } as EditorPanelContextValue;
    root.render(<EditorPanelContext.Provider value={context}>{panel}</EditorPanelContext.Provider>);
  };
  const dispatch = vi.fn<(transaction: CommandTransaction) => void>((transaction) => {
    const composition = currentProject.compositions[currentProject.rootCompositionId];
    if (composition === undefined) return;
    const tracks = composition.tracks.map((track) => {
      let next = track;
      for (const command of transaction.commands) {
        if (command.type === 'property.setTrackEnabled' && command.payload.trackId === track.id)
          next = { ...next, enabled: command.payload.enabled };
        if (command.type === 'timeline.setTrackLocked' && command.payload.trackId === track.id)
          next = { ...next, locked: command.payload.locked ?? false };
        if (command.type === 'timeline.setTrackMuted' && command.payload.trackId === track.id)
          next = { ...next, muted: command.payload.muted };
        if (command.type === 'timeline.setTrackSolo' && command.payload.trackId === track.id)
          next = { ...next, solo: command.payload.solo };
      }
      return next;
    });
    currentProject = {
      ...currentProject,
      compositions: {
        ...currentProject.compositions,
        [composition.id]: { ...composition, tracks },
      },
    };
    render();
  });
  await act(async () => render());
  return {
    container,
    root,
    dispatch,
    callbacks,
    setRevision: (next) => {
      revision = next;
      render();
    },
  };
}

async function unmount({ container, root }: Mounted): Promise<void> {
  await act(async () => root.unmount());
  container.remove();
}

async function click(button: HTMLElement): Promise<void> {
  await act(async () => button.click());
}

let mounted: Mounted | undefined;

beforeEach(() => {
  class ResizeObserverStub {
    observe() {}
    unobserve() {}
    disconnect() {}
  }
  vi.stubGlobal('ResizeObserver', ResizeObserverStub);
});

afterEach(async () => {
  if (mounted !== undefined) await unmount(mounted);
  mounted = undefined;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  clearTimelineClipClipboard();
});

describe('TimelinePanel toolbar and track controls', () => {
  it('keeps unchanged tool and track color handlers installed across unrelated commits', async () => {
    const currentProject = emptySpikeProject({ trackCount: 3, durationUs: 10 * SECOND_US });
    mounted = await mount({ customProject: currentProject });
    const panel = mounted;
    const trackId = currentProject.compositions.root!.tracks[1]!.id;
    const trackTrigger = panel.container.querySelector<HTMLButtonElement>(
      `.timeline-track-header[data-track-id="${trackId}"] .timeline-track-kind-button`,
    )!;
    const stableControls = new Set(
      panel.container.querySelectorAll<HTMLButtonElement>(
        '.timeline-track-kind-button, button[aria-label="Select tool"]',
      ),
    );
    expect(stableControls.size).toBe(4);

    const writes = vi.spyOn(HTMLElement.prototype, 'onclick', 'set');
    for (const revision of ['revision-b', 'revision-c', 'revision-d']) {
      await act(async () => panel.setRevision(revision));
    }
    const writesToStableControls = writes.mock.contexts.filter((node) =>
      stableControls.has(node as HTMLButtonElement),
    );
    writes.mockRestore();
    expect(writesToStableControls).toHaveLength(0);

    const cursorTrigger = () =>
      panel.container.querySelector<HTMLButtonElement>('.timeline-toolbar-drawer-trigger')!;
    await click(cursorTrigger());
    const splitOption = [
      ...panel.container.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]'),
    ].find((el) => el.textContent?.includes('Split'))!;
    await click(splitOption);
    expect(cursorTrigger().getAttribute('aria-label')).toBe('Split tool');
    await click(cursorTrigger());
    const selectOption = [
      ...panel.container.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]'),
    ].find((el) => el.textContent?.includes('Select'))!;
    await click(selectOption);
    expect(cursorTrigger().getAttribute('aria-label')).toBe('Select tool');

    expect(trackTrigger.querySelector('svg')).toBeNull();
    const colorDot = trackTrigger.querySelector<HTMLElement>('.timeline-track-color-trigger-dot')!;
    expect(colorDot).not.toBeNull();
    await act(async () => {
      colorDot.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    const swatch = document.querySelector<HTMLButtonElement>(
      '[role="menuitemradio"][aria-label="Forest"]',
    )!;
    expect(swatch).not.toBeNull();
    await click(swatch);
    expect(panel.dispatch.mock.lastCall?.[0].commands).toEqual([
      {
        type: 'timeline.setTrackLabelColor',
        payload: { compositionId: 'root', trackId, labelColor: 'forest' },
      },
    ]);
    expect(document.activeElement).toBe(trackTrigger);
  });

  it('trims a paired Classic caption with the keyboard and restores it through history', async () => {
    const source = {
      ...INITIAL_EDITOR_PROJECT,
      captionDocuments: {
        captions: {
          id: 'captions',
          language: 'en-US',
          direction: 'auto' as const,
          speakers: [],
          words: { word: { id: 'word', text: 'hello', startUs: 500_000, endUs: 1_000_000 } },
          segments: [{ id: 'segment', startUs: 500_000, endUs: 1_000_000, wordIds: ['word'] }],
        },
      },
      compositions: {
        ...INITIAL_EDITOR_PROJECT.compositions,
        root: {
          ...INITIAL_EDITOR_PROJECT.compositions.root!,
          tracks: [
            {
              id: 'caption-track',
              kind: 'caption' as const,
              name: 'CC',
              order: 10,
              enabled: true,
              locked: false,
              clips: [
                {
                  id: 'caption-clip',
                  kind: 'caption' as const,
                  startUs: 2_000_000,
                  durationUs: 2_000_000,
                  captionDocumentId: 'captions',
                },
              ],
            },
          ],
        },
      },
    };
    const placement = addClassicCaptionTimelinePlacement({
      timeline: emptySpikeProject({ trackCount: 1, durationUs: 10 * SECOND_US }),
      project: source,
      clipId: 'caption-clip',
      documentId: 'captions',
      controllerId: 'caption-controller',
      trackId: 'classic-captions',
      startUs: 2_000_000,
      durationUs: 2_000_000,
    });
    const values = new Map<string, string>();
    const session = new EditorSession(
      {
        getItem: (key) => values.get(key) ?? null,
        setItem: (key, value) => void values.set(key, value),
        removeItem: (key) => void values.delete(key),
      },
      placement.timeline,
      placement.project,
    );
    const beforeTimeline = session.timelineProject;
    const beforeProject = session.visualProject;
    mounted = await mount({
      customProject: beforeTimeline,
      visualProject: beforeProject,
      selectedIds: [placement.clip.id],
      snapping: false,
    });
    const handle = mounted.container.querySelector<HTMLButtonElement>(
      `[data-clip-id="${placement.clip.id}"] [data-trim-edge="start"]`,
    );
    expect(handle).not.toBeNull();
    await act(async () =>
      handle!.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true })),
    );
    expect(mounted.dispatch).toHaveBeenCalledOnce();
    const transaction = mounted.dispatch.mock.calls[0]![0];
    const prepared = prepareTimelinePresentation(
      beforeProject,
      audioStateFromProject(beforeProject),
      beforeTimeline,
      transaction,
    );
    session.dispatchCompound(transaction.label, {
      timeline: transaction,
      document: prepared.project,
    });
    const afterTimeline = session.timelineProject;
    const afterProject = session.visualProject;
    expect(
      afterTimeline.compositions.root!.tracks.find((track) => track.id === placement.track.id)!
        .clips[0],
    ).toEqual({ ...placement.clip, startUs: 1_900_000, durationUs: 2_100_000 });
    expect(
      afterProject.compositions.root!.tracks.find((track) => track.id === 'caption-track')!
        .clips[0],
    ).toMatchObject({
      kind: 'caption',
      startUs: 1_900_000,
      durationUs: 2_100_000,
      captionDocumentId: 'captions',
    });
    expect(
      afterProject.universalTimeline!.items.find((item) => item.id === placement.clip.id),
    ).toMatchObject({
      startUs: 1_900_000,
      durationUs: 2_100_000,
      trackId: placement.track.id,
      source: { kind: 'caption', id: 'captions' },
    });
    expect(afterProject.captionDocuments).toEqual(beforeProject.captionDocuments);
    session.undo();
    expect(session.timelineProject).toEqual(beforeTimeline);
    expect(session.visualProject).toEqual(beforeProject);
    session.redo();
    expect(session.timelineProject).toEqual(afterTimeline);
    expect(session.visualProject).toEqual(afterProject);
  });
  it.each([
    {
      edge: 'start',
      key: 'ArrowLeft',
      startUs: 1_900_000,
      durationUs: 3_100_000,
      commandTypes: ['timeline.moveClip', 'timeline.trimClipEnd'],
    },
    {
      edge: 'start',
      key: 'ArrowRight',
      startUs: 2_100_000,
      durationUs: 2_900_000,
      commandTypes: ['timeline.trimClipEnd', 'timeline.moveClip'],
    },
    {
      edge: 'end',
      key: 'ArrowRight',
      startUs: 2_000_000,
      durationUs: 3_100_000,
      commandTypes: ['timeline.trimClipEnd'],
    },
  ] as const)(
    'keeps the editable 3D $edge trim paired through normal Timeline controls ($key)',
    async ({ edge, key, startUs, durationUs, commandTypes }) => {
      const values = new Map<string, string>();
      const storage = {
        getItem: (id: string) => values.get(id) ?? null,
        setItem: (id: string, value: string) => void values.set(id, value),
        removeItem: (id: string) => void values.delete(id),
      };
      const seed = emptySpikeProject({ trackCount: 1, durationUs: 10 * SECOND_US });
      const session = new EditorSession(storage, seed, INITIAL_EDITOR_PROJECT);
      const scene = buildPresetSceneDocument('studio-pedestal', { sceneId: 'timeline-trim-scene' });
      const placement = addEditableSceneClipWithUndo(session, {
        scene,
        playheadUs: 2_000_000,
        token: 'timeline-trim',
        durationUs: 3_000_000,
        sourceInUs: 250_000,
        playbackMode: 'loop',
        take: { animationId: 'turntable', loopDurationUs: 4_000_000 },
      });
      const beforeTimeline = session.timelineProject;
      const beforeProject = session.visualProject;
      const root = beforeTimeline.compositions[beforeTimeline.rootCompositionId]!;
      const clip = root.tracks.find((track) => track.id === placement.trackId)!.clips[0]!;
      if (clip.kind !== 'video') throw new Error('Expected the editable 3D clip');
      expect(beforeProject.assets[clip.assetId]).toMatchObject({
        id: clip.assetId,
        kind: 'image',
        descriptor: { mimeType: 'application/vnd.joy.scene+json' },
      });
      expect(beforeProject.visualObjects[placement.objectId]).toMatchObject({
        kind: 'image',
        assetId: clip.assetId,
      });
      expect(canTrimStill(beforeTimeline, beforeProject, clip)).toBe(true);
      expect(
        canTrimStill(
          beforeTimeline,
          {
            ...beforeProject,
            visualObjects: {
              ...beforeProject.visualObjects,
              [placement.objectId]: {
                ...beforeProject.visualObjects[placement.objectId]!,
                assetId: 'other',
              },
            },
          },
          clip,
        ),
      ).toBe(false);
      mounted = await mount({
        customProject: beforeTimeline,
        visualProject: beforeProject,
        selectedIds: [clip.id],
        snapping: false,
      });
      const handle = mounted.container.querySelector<HTMLButtonElement>(
        `[data-clip-id="${clip.id}"] [data-trim-edge="${edge}"]`,
      );
      expect(handle).not.toBeNull();
      await act(async () =>
        handle!.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true })),
      );
      expect(mounted.dispatch).toHaveBeenCalledOnce();
      const transaction = mounted.dispatch.mock.calls[0]![0];
      expect(transaction.commands.map((command) => command.type)).toEqual(commandTypes);
      const prepared = prepareTimelinePresentation(
        beforeProject,
        audioStateFromProject(beforeProject),
        beforeTimeline,
        transaction,
      );
      session.dispatchCompound(transaction.label, {
        timeline: transaction,
        document: prepared.project,
      });
      const afterTimeline = session.timelineProject;
      const afterProject = session.visualProject;
      expect(
        afterTimeline.compositions[root.id]!.tracks.find((track) => track.id === placement.trackId)!
          .clips[0],
      ).toEqual({ ...clip, startUs, durationUs });
      expect(afterProject.sceneClips?.[clip.id]).toEqual({
        ...beforeProject.sceneClips?.[clip.id],
        startUs,
        durationUs,
      });
      expect(afterProject.universalTimeline?.items.find((item) => item.id === clip.id)).toEqual({
        ...beforeProject.universalTimeline?.items.find((item) => item.id === clip.id),
        startUs,
        durationUs,
      });
      expect(afterProject.sceneDocuments).toEqual(beforeProject.sceneDocuments);
      session.undo();
      expect(session.timelineProject).toEqual(beforeTimeline);
      expect(session.visualProject).toEqual(beforeProject);
      session.redo();
      expect(session.timelineProject).toEqual(afterTimeline);
      expect(session.visualProject).toEqual(afterProject);
      const reopened = new EditorSession(storage, seed, INITIAL_EDITOR_PROJECT);
      expect(reopened.timelineProject).toEqual(afterTimeline);
      // JSON persistence normalizes signed zero in the preset meshes.
      expect(reopened.visualProject).toEqual(JSON.parse(JSON.stringify(afterProject)));
    },
  );

  it('uses the mapped source time for a Classic filmstrip tile', async () => {
    const timeline = project();
    const composition = timeline.compositions.root!;
    const track = composition.tracks[0]!;
    const clip = track.clips[0]!;
    if (clip.kind !== 'video') throw new Error('Expected video clip');
    mounted = await mount({
      customProject: {
        ...timeline,
        compositions: {
          ...timeline.compositions,
          root: {
            ...composition,
            tracks: [
              {
                ...track,
                clips: [
                  {
                    ...clip,
                    timeRemap: {
                      version: 2,
                      direction: 'forward',
                      keyframes: [
                        { timeUs: 0, sourceTimeUs: 123_456, interpolation: 'hold' },
                        {
                          timeUs: 3 * SECOND_US,
                          sourceTimeUs: 4 * SECOND_US,
                          interpolation: 'linear',
                        },
                      ],
                    },
                  },
                ],
              },
            ],
          },
        },
      },
    });

    const cells = mounted.container.querySelectorAll('[data-clip-id="clip-a"] .timeline-clip-cell');
    expect(Array.from(cells, (cell) => cell.getAttribute('data-source-time-us'))).toEqual([
      '123456',
    ]);
  });

  it('renders a verified still as an image while retaining its normal trim controls', async () => {
    const timeline = project();
    const clip = timeline.compositions.root!.tracks[0]!.clips[0]!;
    if (clip.kind !== 'video') throw new Error('Expected the video-shaped clip fixture');
    mounted = await mount({
      customProject: timeline,
      visualProject: {
        ...INITIAL_EDITOR_PROJECT,
        assets: {
          ...INITIAL_EDITOR_PROJECT.assets,
          [clip.assetId]: { id: clip.assetId, kind: 'image', displayName: 'Still photo' },
        },
      },
    });

    const body = mounted.container.querySelector('[data-clip-id="clip-a"]')!;
    expect(body.getAttribute('data-element-kind')).toBe('image');
    expect(body.classList.contains('timeline-clip--image')).toBe(true);
    expect(body.querySelector('.timeline-clip-filmstrip')).not.toBeNull();
    expect(body.querySelectorAll('button[data-trim-edge]')).toHaveLength(2);
  });

  it.each([
    { input: 'pointer', sourceInUs: 0 },
    { input: 'pointer', sourceInUs: SECOND_US },
    { input: 'keyboard', sourceInUs: 0 },
    { input: 'keyboard', sourceInUs: SECOND_US },
  ] as const)(
    'extends a confirmed still earlier by $input without changing sourceInUs $sourceInUs',
    async ({ input, sourceInUs }) => {
      const base = project();
      const composition = base.compositions.root!;
      const track = composition.tracks[0]!;
      const still = makeVideoClip('clip-a', 2 * SECOND_US, 4 * SECOND_US, {
        assetId: 'still',
        sourceInUs,
      });
      const timeline = {
        ...base,
        compositions: {
          ...base.compositions,
          root: { ...composition, tracks: [{ ...track, clips: [still] }] },
        },
      };
      mounted = await mount({
        customProject: timeline,
        snapping: false,
        visualProject: {
          ...INITIAL_EDITOR_PROJECT,
          assets: {
            ...INITIAL_EDITOR_PROJECT.assets,
            still: { id: 'still', kind: 'image', displayName: 'Still' },
          },
        },
      });
      const handle = mounted.container.querySelector<HTMLButtonElement>(
        'button[data-trim-edge="start"]',
      )!;
      if (input === 'keyboard') {
        await act(async () =>
          handle.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true })),
        );
      } else {
        const body = handle.parentElement!;
        body.setPointerCapture = () => undefined;
        body.hasPointerCapture = () => false;
        body.releasePointerCapture = () => undefined;
        await act(async () =>
          handle.dispatchEvent(
            new MouseEvent('pointerdown', { bubbles: true, clientX: 100, button: 0 }),
          ),
        );
        await act(async () =>
          body.dispatchEvent(
            new MouseEvent('pointermove', { bubbles: true, clientX: 90, button: 0 }),
          ),
        );
        await act(async () =>
          body.dispatchEvent(
            new MouseEvent('pointerup', { bubbles: true, clientX: 90, button: 0 }),
          ),
        );
      }
      expect(mounted.dispatch).toHaveBeenCalledOnce();
      const changed = new ProjectHistory(timeline).apply(mounted.dispatch.mock.calls[0]![0]);
      expect(changed.compositions.root!.tracks[0]!.clips[0]).toMatchObject({
        startUs: input === 'pointer' ? 1_500_000 : 1_900_000,
        durationUs: input === 'pointer' ? 4_500_000 : 4_100_000,
        sourceInUs,
      });
    },
  );

  it.each([
    ['missing-record', 'outward'],
    ['missing-record', 'inward'],
    ['confirmed-offline', 'outward'],
    ['confirmed-offline', 'inward'],
  ] as const)('handles %s timed media %s trim', async (state, direction) => {
    const base = project();
    const composition = base.compositions.root!;
    const track = composition.tracks[0]!;
    const video = makeVideoClip('clip-a', 2 * SECOND_US, 4 * SECOND_US, {
      assetId: 'source',
      sourceInUs: SECOND_US,
    });
    const timeline = {
      ...base,
      compositions: {
        ...base.compositions,
        root: { ...composition, tracks: [{ ...track, clips: [video] }] },
      },
    };
    const assets =
      state === 'missing-record'
        ? {}
        : {
            source: {
              id: 'source',
              kind: 'video' as const,
              displayName: 'Offline',
              descriptor: { mimeType: 'video/mp4', durationUs: 10 * SECOND_US },
            },
          };
    mounted = await mount({
      customProject: timeline,
      snapping: false,
      visualProject: { ...INITIAL_EDITOR_PROJECT, assets },
      ...(state === 'confirmed-offline'
        ? { missingAssetIds: new Set(['source']), confirmedMissingAssetIds: new Set(['source']) }
        : {}),
    });
    const handle = mounted.container.querySelector<HTMLButtonElement>(
      '[data-clip-id="clip-a"] [data-trim-edge="start"]',
    )!;
    await act(async () =>
      handle.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: direction === 'outward' ? 'ArrowLeft' : 'ArrowRight',
          bubbles: true,
        }),
      ),
    );
    if (direction === 'outward') expect(mounted.dispatch).not.toHaveBeenCalled();
    else {
      expect(mounted.dispatch).toHaveBeenCalledOnce();
      expect(mounted.dispatch.mock.calls[0]![0].commands[0]).toMatchObject({
        type: 'timeline.trimClipStart',
        payload: { clipId: 'clip-a', newStartUs: 2_100_000 },
      });
    }
  });

  it('still permits outward trim for a verified image asset', async () => {
    const base = project();
    const composition = base.compositions.root!;
    const track = composition.tracks[0]!;
    const still = makeVideoClip('clip-a', 2 * SECOND_US, 4 * SECOND_US, {
      assetId: 'still',
      sourceInUs: 0,
    });
    const timeline = {
      ...base,
      compositions: {
        ...base.compositions,
        root: { ...composition, tracks: [{ ...track, clips: [still] }] },
      },
    };
    mounted = await mount({
      customProject: timeline,
      snapping: false,
      visualProject: {
        ...INITIAL_EDITOR_PROJECT,
        assets: { still: { id: 'still', kind: 'image', displayName: 'Still' } },
      },
    });
    const handle = mounted.container.querySelector<HTMLButtonElement>(
      '[data-clip-id="clip-a"] [data-trim-edge="start"]',
    )!;
    await act(async () =>
      handle.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true })),
    );
    expect(mounted.dispatch).toHaveBeenCalledOnce();
    const changed = new ProjectHistory(timeline).apply(mounted.dispatch.mock.calls[0]![0]);
    expect(changed.compositions.root!.tracks[0]!.clips[0]).toMatchObject({
      startUs: 1_900_000,
      sourceInUs: 0,
    });
  });

  it('does not expose still trim handles on a locked track', async () => {
    const timeline = project(true);
    const clip = timeline.compositions.root!.tracks[0]!.clips[0]!;
    if (clip.kind !== 'video') throw new Error('Expected video-shaped clip');
    mounted = await mount({
      customProject: timeline,
      visualProject: {
        ...INITIAL_EDITOR_PROJECT,
        assets: { [clip.assetId]: { id: clip.assetId, kind: 'image', displayName: 'Still' } },
      },
    });
    expect(mounted.container.querySelector('button[data-trim-edge]')).toBeNull();
    expect(mounted.dispatch).not.toHaveBeenCalled();
  });

  it('keeps ordinary video source-relative start trim commands', async () => {
    const base = project();
    const composition = base.compositions.root!;
    const track = composition.tracks[0]!;
    const video = makeVideoClip('clip-a', 2 * SECOND_US, 4 * SECOND_US, {
      assetId: 'video',
      sourceInUs: SECOND_US,
    });
    const timeline = {
      ...base,
      compositions: {
        ...base.compositions,
        root: { ...composition, tracks: [{ ...track, clips: [video] }] },
      },
    };
    mounted = await mount({
      customProject: timeline,
      visualProject: {
        ...INITIAL_EDITOR_PROJECT,
        assets: {
          video: {
            id: 'video',
            kind: 'video',
            displayName: 'Video',
            descriptor: { mimeType: 'video/mp4', durationUs: 10 * SECOND_US },
          },
        },
      },
    });
    const handle = mounted.container.querySelector<HTMLButtonElement>(
      'button[data-trim-edge="start"]',
    )!;
    await act(async () =>
      handle.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true })),
    );
    expect(mounted.dispatch).toHaveBeenCalledOnce();
    const transaction = mounted.dispatch.mock.calls[0]![0];
    expect(transaction.commands).toHaveLength(1);
    expect(transaction.commands[0]).toMatchObject({
      type: 'timeline.trimClipStart',
      payload: { newStartUs: 1_900_000 },
    });
    expect(
      new ProjectHistory(timeline).apply(transaction).compositions.root!.tracks[0]!.clips[0],
    ).toMatchObject({ startUs: 1_900_000, sourceInUs: 900_000 });
  });

  it('retains the trim click handlers across tool changes without selecting the clip', async () => {
    mounted = await mount({ selectedIds: [] });
    const body = mounted.container.querySelector<HTMLElement>('[data-clip-id="clip-a"]')!;
    const handles = [...body.querySelectorAll<HTMLButtonElement>('[data-trim-edge]')];
    expect(handles).toHaveLength(2);
    const assignments = handles.map((handle) => vi.spyOn(handle, 'onclick', 'set'));
    const ripple = mounted.container.querySelector<HTMLButtonElement>(
      '[aria-label="Ripple edit tool"]',
    )!;
    await click(ripple);
    expect(ripple.getAttribute('aria-pressed')).toBe('true');
    expect([...body.querySelectorAll('[data-trim-edge]')]).toEqual(handles);
    for (const assignment of assignments) expect(assignment).not.toHaveBeenCalled();
    for (const handle of handles) await click(handle);
    expect(mounted.callbacks.toggleSelection).not.toHaveBeenCalled();
    await click(body);
    expect(mounted.callbacks.toggleSelection).toHaveBeenCalledExactlyOnceWith('clip-a');
  });

  it('insets the missing-media relink action for a wide clip while retaining a narrow action', async () => {
    const wide = project();
    const clip = wide.compositions.root!.tracks[0]!.clips[0]!;
    if (clip.kind !== 'video') throw new Error('Expected video-shaped clip');
    const options = {
      missingAssetIds: new Set([clip.assetId]),
      confirmedMissingAssetIds: new Set([clip.assetId]),
      onRelinkMissing: vi.fn(),
    };
    mounted = await mount({ ...options, customProject: wide });
    const wideButton =
      mounted.container.querySelector<HTMLButtonElement>('[data-relink-asset-id]')!;
    expect(wideButton.style.translate).toContain('0.45rem');
    expect(wideButton.style.width).toBe('52px');
    await unmount(mounted);
    const composition = wide.compositions.root!;
    const track = composition.tracks[0]!;
    const narrow = {
      ...wide,
      compositions: {
        ...wide.compositions,
        root: { ...composition, tracks: [{ ...track, clips: [{ ...clip, durationUs: 100_000 }] }] },
      },
    };
    mounted = await mount({ ...options, customProject: narrow });
    const narrowButton =
      mounted.container.querySelector<HTMLButtonElement>('[data-relink-asset-id]')!;
    expect(narrowButton.style.left).toBe('40px');
    expect(narrowButton.style.width).toBe('7px');
    await act(async () => narrowButton.click());
    expect(options.onRelinkMissing).toHaveBeenCalledWith(clip.assetId);
  });

  it('offers a separate keyboard accessible relink action only for confirmed missing clips', async () => {
    const current = project();
    const clip = current.compositions.root!.tracks[0]!.clips[0]!;
    if (clip.kind !== 'video') throw new Error('expected video');
    const relink = vi.fn();
    mounted = await mount({
      customProject: current,
      missingAssetIds: new Set([clip.assetId]),
      confirmedMissingAssetIds: new Set([clip.assetId]),
      onRelinkMissing: relink,
    });
    const node = mounted.container.querySelector('[data-clip-id="clip-a"]')!;
    const button = mounted.container.querySelector(
      'button[data-relink-asset-id]',
    ) as HTMLButtonElement | null;
    expect(button).not.toBeNull();
    expect(node.contains(button)).toBe(false);
    expect(node.querySelector('.timeline-clip-missing-badge')).toBeNull();
    expect(button!.closest('[role="button"]')).toBeNull();
    expect(button!.getAttribute('aria-label')).toContain('Relink');
    button!.focus();
    expect(document.activeElement).toBe(button);
    button!.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }));
    expect(mounted.callbacks.seek).not.toHaveBeenCalled();
    await click(button!);
    expect(relink).toHaveBeenCalledExactlyOnceWith(clip.assetId);
    expect(mounted.callbacks.toggleSelection).not.toHaveBeenCalled();
    await unmount(mounted);
    mounted = undefined;
    mounted = await mount({
      customProject: current,
      missingAssetIds: new Set([clip.assetId]),
      confirmedMissingAssetIds: new Set(),
      onRelinkMissing: relink,
    });
    expect(mounted.container.querySelector('button[data-relink-asset-id]')).toBeNull();
    expect(mounted.container.querySelector('.timeline-clip-missing-badge')).not.toBeNull();
  });

  it('shows effective Deck solo, including an explicit false over Creative and Classic', async () => {
    const currentProject = project();
    const trackId = currentProject.compositions.root!.tracks[0]!.id;
    mounted = await mount({
      customProject: {
        ...currentProject,
        compositions: {
          ...currentProject.compositions,
          root: {
            ...currentProject.compositions.root!,
            tracks: currentProject.compositions.root!.tracks.map((track) => ({
              ...track,
              solo: true,
            })),
          },
        },
      },
      visualProject: {
        ...INITIAL_EDITOR_PROJECT,
        compositions: {
          ...INITIAL_EDITOR_PROJECT.compositions,
          root: {
            ...INITIAL_EDITOR_PROJECT.compositions.root!,
            tracks: [
              { ...INITIAL_EDITOR_PROJECT.compositions.root!.tracks[0]!, id: trackId, solo: true },
            ],
          },
        },
        timelineTrackDeck: {
          schemaVersion: 1,
          rows: [
            {
              compositionId: 'root',
              trackId,
              family: 'visual',
              name: 'Visual',
              order: 0,
              enabled: true,
              locked: false,
              solo: false,
            },
          ],
        },
      } as ComponentProps<typeof TimelinePanel>['visualProject'],
    });
    const solo = mounted.container.querySelector<HTMLButtonElement>('button[aria-label="Solo V1"]');
    expect(solo?.getAttribute('aria-pressed')).toBe('false');
    await click(solo!);
    expect(mounted.dispatch.mock.calls[0]?.[0].commands[0]).toMatchObject({
      type: 'timeline.setTrackSolo',
      payload: { trackId, solo: true },
    });
  });

  it('wires transport, marker, track-add, tool, and snapping toolbar actions', async () => {
    mounted = await mount({ markers: [] });
    const button = (label: string) =>
      mounted!.container.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)!;

    await click(button('Add marker at playhead'));
    expect(mounted.callbacks.addMarker).toHaveBeenCalledWith(3 * SECOND_US, expect.any(String));

    const menuItem = (text: string) =>
      [
        ...mounted!.container.querySelectorAll<HTMLButtonElement>(
          '[role="menuitem"], [role="menuitemradio"]',
        ),
      ].find((el) => el.textContent?.includes(text))!;
    const cursorTrigger = () =>
      mounted!.container.querySelector<HTMLButtonElement>('.timeline-toolbar-drawer-trigger')!;

    await click(button('Add track'));
    await click(menuItem('Add video track'));
    expect(mounted.dispatch.mock.calls.at(-1)?.[0].commands[0]?.type).toBe('timeline.addTrack');
    expect(mounted.dispatch.mock.calls.at(-1)?.[0].commands[0]?.payload).toMatchObject({
      track: { family: 'visual' },
    });
    await click(button('Add track'));
    await click(menuItem('Add audio track'));
    expect(mounted.dispatch.mock.calls.at(-1)?.[0].commands[0]?.payload).toMatchObject({
      track: { family: 'audio' },
    });

    await click(cursorTrigger());
    await click(menuItem('Split'));
    expect(cursorTrigger().getAttribute('aria-label')).toBe('Split tool');
    expect(cursorTrigger().getAttribute('aria-pressed')).toBe('true');
    await click(cursorTrigger());
    await click(menuItem('Select'));
    expect(cursorTrigger().getAttribute('aria-label')).toBe('Select tool');
    expect(cursorTrigger().getAttribute('aria-pressed')).toBe('true');
    await click(button('Rate Stretch tool'));
    expect(button('Rate Stretch tool').getAttribute('aria-pressed')).toBe('true');
    expect(cursorTrigger().getAttribute('aria-pressed')).toBe('false');
    await click(cursorTrigger());
    await click(menuItem('Select'));
    expect(button('Rate Stretch tool').getAttribute('aria-pressed')).toBe('false');
    expect(cursorTrigger().getAttribute('aria-pressed')).toBe('true');
    expect(mounted.dispatch).toHaveBeenCalledTimes(2);

    await click(button('Snapping enabled'));
    expect(mounted.callbacks.snappingChange).toHaveBeenCalledWith(false);
  });

  it('reflects externally controlled Rate Stretch and requests Select on exit', async () => {
    const change = vi.fn();
    mounted = await mount({ editTool: 'rate-stretch', onEditToolChange: change });
    const rate = mounted.container.querySelector<HTMLButtonElement>(
      '[aria-label="Rate Stretch tool"]',
    )!;
    const select = mounted.container.querySelector<HTMLButtonElement>(
      '[aria-label="Select tool"]',
    )!;
    expect(rate.getAttribute('aria-pressed')).toBe('true');
    expect(select.getAttribute('aria-pressed')).toBe('false');
    await click(select);
    const selectItem = [
      ...mounted.container.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]'),
    ].find((el) => el.textContent?.includes('Select'))!;
    await click(selectItem);
    expect(change).toHaveBeenCalledWith(undefined);
  });

  it('toggles Rate Stretch once per R press and hands pointer-focused Space to transport', async () => {
    mounted = await mount();
    const rate = mounted.container.querySelector<HTMLButtonElement>(
      '[aria-label="Rate Stretch tool"]',
    )!;
    rate.focus();
    const send = async (repeat = false) => {
      let handled = false;
      await act(async () => {
        handled = scopedKeyTable.dispatch(new KeyboardEvent('keydown', { key: 'r', repeat }));
      });
      expect(handled).toBe(true);
    };
    await send();
    expect(rate.getAttribute('aria-pressed')).toBe('true');
    await send(true);
    expect(rate.getAttribute('aria-pressed')).toBe('true');
    await send();
    expect(rate.getAttribute('aria-pressed')).toBe('false');

    await click(rate);
    const owner = createPointerFocusOwner(document);
    owner.click({ target: rate, isTrusted: true, detail: 1 });
    const tap = vi.fn();
    const handlers = createSpaceKeyHandlers(createSpaceGesture(), tap, (target) =>
      canUseEditorSpaceTarget(target, editorPointerSpaceButton(owner.clickedTarget() ?? null)),
    );
    const key = (type: 'keydown' | 'keyup') => {
      const event = new KeyboardEvent(type, { key: ' ', cancelable: true });
      Object.defineProperty(event, 'target', { value: rate });
      return event;
    };
    const down = key('keydown');
    const up = key('keyup');
    handlers.keyDown(down);
    handlers.keyUp(up);
    expect(down.defaultPrevented).toBe(true);
    expect(up.defaultPrevented).toBe(true);
    expect(tap).toHaveBeenCalledOnce();
    expect(rate.getAttribute('aria-pressed')).toBe('true');
    owner.dispose();
  });

  it.each([
    ['end', 2_000_000, 5_000_000, '0.80× · 5.00s'],
    ['start', 3_000_000, 3_000_000, '1.33× · 3.00s'],
  ] as const)(
    'Rate Stretch previews and commits the %s edge with the opposite edge fixed',
    async (edge, startUs, durationUs, label) => {
      const editSpeedCurve = vi.fn(async () => true);
      mounted = await mount({
        visualProject: stretchProject(),
        customProject: stretchTimeline(),
        editSpeedCurve,
        snapping: false,
      });
      await click(
        mounted.container.querySelector<HTMLButtonElement>('[aria-label="Rate Stretch tool"]')!,
      );
      const { handle, body } = stretchEdge(mounted, edge);
      await stretchPointer(handle, 'pointerdown', 100);
      await stretchPointer(body, 'pointermove', 120);
      expect(mounted.container.querySelector('.timeline-clip-stretch-tooltip')?.textContent).toBe(
        label,
      );
      expect(parseFloat(body.style.width)).toBeCloseTo((durationUs / SECOND_US) * 20 - 1);
      expect(editSpeedCurve).not.toHaveBeenCalled();
      await stretchPointer(body, 'pointerup', 120);
      expect(editSpeedCurve).toHaveBeenCalledOnce();
      expect(editSpeedCurve).toHaveBeenCalledWith(
        'track-0',
        expect.objectContaining({ id: 'clip-a' }),
        expect.objectContaining({
          durationUs,
          source: expect.objectContaining({ startUs: 5_000_000, endUs: 9_000_000 }),
        }),
        startUs,
      );
      expect(mounted.dispatch).not.toHaveBeenCalled();
      expect(mounted.container.querySelector('.timeline-clip-stretch-tooltip')).toBeNull();
    },
  );

  it.each(['Escape', 'revision', 'pointercancel'] as const)(
    'discards the live Rate Stretch ghost on %s and ignores release',
    async (reason) => {
      const editSpeedCurve = vi.fn(async () => true);
      mounted = await mount({ visualProject: stretchProject(), editSpeedCurve, snapping: false });
      await click(
        mounted.container.querySelector<HTMLButtonElement>('[aria-label="Rate Stretch tool"]')!,
      );
      const { handle, body } = stretchEdge(mounted, 'end');
      await stretchPointer(handle, 'pointerdown', 100);
      await stretchPointer(body, 'pointermove', 120);
      expect(mounted.container.querySelector('.timeline-clip-stretch-tooltip')).not.toBeNull();
      await act(async () => {
        if (reason === 'Escape') {
          handle.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, key: 'Escape' }));
        } else if (reason === 'revision') {
          mounted!.setRevision('revision-b');
        } else {
          body.dispatchEvent(new MouseEvent('pointercancel', { bubbles: true }));
        }
      });
      expect(mounted.container.querySelector('.timeline-clip-stretch-tooltip')).toBeNull();
      await stretchPointer(body, 'pointerup', 120);
      expect(editSpeedCurve).not.toHaveBeenCalled();
      expect(mounted.dispatch).not.toHaveBeenCalled();
    },
  );

  it.each([
    ['end', 'ArrowLeft', 2_000_000, 3_960_000],
    ['start', 'ArrowRight', 2_040_000, 3_960_000],
  ] as const)(
    'routes Alt+%s edge keyboard input to Rate Stretch by one frame (%s)',
    async (edge, key, startUs, durationUs) => {
      const editSpeedCurve = vi.fn(async () => true);
      mounted = await mount({
        visualProject: stretchProject(),
        customProject: stretchTimeline(),
        editSpeedCurve,
      });
      await click(
        mounted.container.querySelector<HTMLButtonElement>('[aria-label="Rate Stretch tool"]')!,
      );
      const { handle } = stretchEdge(mounted, edge);
      await act(async () =>
        handle.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, altKey: true, key })),
      );
      expect(editSpeedCurve).toHaveBeenCalledExactlyOnceWith(
        'track-0',
        expect.objectContaining({ id: 'clip-a' }),
        expect.objectContaining({ durationUs }),
        startUs,
      );
      expect(mounted.dispatch).not.toHaveBeenCalled();
    },
  );

  it.each(['playhead', 'marker'] as const)(
    'magnetically snaps Rate Stretch to a %s',
    async (anchor) => {
      const timeUs = 7_200_000;
      const editSpeedCurve = vi.fn(async () => true);
      mounted = await mount({
        visualProject: stretchProject(),
        customProject: stretchTimeline(),
        editSpeedCurve,
        snapping: true,
        ...(anchor === 'playhead'
          ? { playheadUs: timeUs }
          : { markers: [{ id: 'beat', timeUs, label: 'Beat' }] }),
      });
      await click(
        mounted.container.querySelector<HTMLButtonElement>('[aria-label="Rate Stretch tool"]')!,
      );
      const { handle, body } = stretchEdge(mounted, 'end');
      await stretchPointer(handle, 'pointerdown', 100);
      await stretchPointer(body, 'pointermove', 120);
      expect(mounted.container.querySelector('.timeline-clip-stretch-tooltip')?.textContent).toBe(
        '0.77× · 5.20s',
      );
      await stretchPointer(body, 'pointerup', 120);
      expect(editSpeedCurve).toHaveBeenCalledExactlyOnceWith(
        'track-0',
        expect.objectContaining({ id: 'clip-a' }),
        expect.objectContaining({ durationUs: 5_200_000 }),
        2_000_000,
      );
      expect(mounted.dispatch).not.toHaveBeenCalled();
    },
  );

  it('offers no Rate Stretch handles for a multi-selection or confirmed offline source', async () => {
    for (const options of [
      { selectedIds: ['clip-a', 'clip-b'] },
      { confirmedMissingAssetIds: new Set(['asset-clip-a']) },
    ]) {
      const editSpeedCurve = vi.fn(async () => true);
      mounted = await mount({ visualProject: stretchProject(), editSpeedCurve, ...options });
      await click(
        mounted.container.querySelector<HTMLButtonElement>('[aria-label="Rate Stretch tool"]')!,
      );
      expect(mounted.container.querySelector('[data-trim-edge]')).toBeNull();
      expect(editSpeedCurve).not.toHaveBeenCalled();
      expect(mounted.dispatch).not.toHaveBeenCalled();
      await unmount(mounted);
      mounted = undefined;
    }
  });

  it('keeps viewport controls outside project dispatch history and omits redundant Copy/Cut/Duplicate toolbar buttons', async () => {
    mounted = await mount();
    const button = (label: string) =>
      mounted!.container.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)!;

    expect(mounted.container.querySelector('button[aria-label="Copy clip"]')).toBeNull();
    expect(mounted.container.querySelector('button[aria-label="Cut clip"]')).toBeNull();
    expect(mounted.container.querySelector('button[aria-label="Duplicate clip"]')).toBeNull();
    await click(button('Zoom out'));
    expect(mounted.callbacks.viewportChange).toHaveBeenCalledOnce();
    expect(mounted.callbacks.viewportChange).toHaveBeenLastCalledWith({
      originUs: 0,
      pixelsPerSecond: expect.closeTo(20 / TIMELINE_ZOOM_STEP_FACTOR, 6),
    });
    expect(mounted.callbacks.autoFitChange).toHaveBeenCalledWith(false);
    await click(button('Zoom in'));
    expect(mounted.callbacks.viewportChange).toHaveBeenCalledTimes(2);
    expect(mounted.callbacks.viewportChange).toHaveBeenLastCalledWith({
      originUs: 0,
      pixelsPerSecond: expect.closeTo(20 * TIMELINE_ZOOM_STEP_FACTOR, 6),
    });
    const slider = mounted.container.querySelector<HTMLInputElement>(
      'input[aria-label="Timeline zoom"]',
    )!;
    expect(slider.min).toBe('0');
    expect(slider.max).toBe('1');
    expect(slider.step).toBe('0.001');
    const bounds = computeTimelineZoomBounds({
      timelineDurationUs: 10 * SECOND_US,
      fitContentDurationUs: Math.round(6 * SECOND_US * 1.04),
      laneViewportWidthPx: 0,
      frameRate: project().compositions.root!.frameRate,
      currentPixelsPerSecond: 20,
    });
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(slider, '0.5');
    await act(async () => slider.dispatchEvent(new Event('input', { bubbles: true })));
    await act(async () => slider.dispatchEvent(new Event('change', { bubbles: true })));
    const expectedMidPps = sliderToPixelsPerSecond(0.5, bounds.minPps, bounds.maxPps);
    expect(expectedMidPps).toBeCloseTo(Math.sqrt(bounds.minPps * bounds.maxPps), 6);
    expect(mounted.callbacks.viewportChange).toHaveBeenLastCalledWith({
      originUs: 0,
      pixelsPerSecond: expect.closeTo(expectedMidPps, 6),
    });
    expect(mounted.dispatch).not.toHaveBeenCalled();
    await click(button('Fit timeline to width'));
    expect(mounted.callbacks.autoFitChange).toHaveBeenLastCalledWith(true);
    expect(mounted.dispatch).not.toHaveBeenCalled();
  });

  it('pastes the local timeline clipboard through the paste callback', async () => {
    const source = project();
    copyTimelineClips(source.compositions.root!, ['clip-a']);
    mounted = await mount();
    const paste = mounted.container.querySelector<HTMLButtonElement>(
      'button[aria-label="Paste clip"]',
    )!;
    expect(paste.disabled).toBe(false);
    await click(paste);
    expect(mounted.callbacks.paste).toHaveBeenCalledOnce();
    expect(mounted.dispatch).not.toHaveBeenCalled();
  });

  it('dispatches cut and duplicate actions from the clip context menu', async () => {
    mounted = await mount();
    const clip = mounted.container.querySelector<HTMLElement>('.timeline-clip')!;
    const openMenu = async () => {
      await act(async () => {
        clip.dispatchEvent(
          new MouseEvent('contextmenu', { bubbles: true, clientX: 60, clientY: 60 }),
        );
      });
    };
    const menuItem = (text: string) =>
      [...document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')].find((el) =>
        el.textContent?.includes(text),
      )!;

    await openMenu();
    await click(menuItem('Cut clip'));
    expect(mounted.dispatch.mock.calls[0]?.[0].commands[0]?.type).toBe('timeline.removeClip');
    await openMenu();
    await click(menuItem('Duplicate'));
    expect(mounted.dispatch.mock.calls[1]?.[0].commands[0]?.type).toBe('timeline.duplicateClip');
  });

  it('ripple deletes the selected clip when no marker is selected', async () => {
    mounted = await mount();
    const remove = mounted.container.querySelector<HTMLButtonElement>(
      'button[aria-label="Ripple delete"]',
    )!;
    await click(remove);
    expect(mounted.dispatch.mock.calls[0]?.[0].commands[0]?.type).toBe('timeline.removeClip');
  });

  it('reports why ripple delete is refused when another track may contain a counterpart', async () => {
    const base = emptySpikeProject({ trackCount: 2, durationUs: 10 * SECOND_US });
    const root = base.compositions.root!;
    const customProject = {
      ...base,
      compositions: {
        ...base.compositions,
        root: {
          ...root,
          tracks: root.tracks.map((track, index) => ({
            ...track,
            clips: [makeVideoClip(index === 0 ? 'clip-a' : 'other', 0, SECOND_US)],
          })),
        },
      },
    };
    mounted = await mount({ customProject });
    await click(
      mounted.container.querySelector<HTMLButtonElement>('button[aria-label="Ripple delete"]')!,
    );
    expect(mounted.dispatch).not.toHaveBeenCalled();
    expect(mounted.callbacks.toast).toHaveBeenCalledWith(
      expect.stringMatching(/link|counterpart/i),
      'info',
    );
  });

  it.each([false, true])(
    'deletes the full selection atomically and refuses a locked track: locked=%s',
    async (locked) => {
      const base = emptySpikeProject({ trackCount: 2, durationUs: 10 * SECOND_US });
      const composition = base.compositions.root!;
      const customProject = {
        ...base,
        compositions: {
          ...base.compositions,
          root: {
            ...composition,
            tracks: composition.tracks.map((track, index) => ({
              ...track,
              locked: index === 1 && locked,
              clips: [makeVideoClip(index === 0 ? 'a' : 'b', 0, SECOND_US)],
            })),
          },
        },
      };
      mounted = await mount({ customProject, selectedIds: ['a', 'b'] });
      const panel = mounted.container.querySelector('.timeline-panel')!;
      await act(async () =>
        panel.dispatchEvent(new KeyboardEvent('keydown', { key: 'Delete', bubbles: true })),
      );
      if (locked) {
        expect(mounted.dispatch).not.toHaveBeenCalled();
        expect(mounted.callbacks.clearSelection).not.toHaveBeenCalled();
      } else {
        expect(mounted.dispatch).toHaveBeenCalledOnce();
        expect(mounted.dispatch.mock.calls[0]![0].commands).toHaveLength(2);
        expect(mounted.callbacks.clearSelection).toHaveBeenCalledOnce();
      }
    },
  );

  it('wires track lock, visibility, mute, solo, color, and empty-track actions', async () => {
    mounted = await mount();
    const button = (label: string) =>
      document.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)!;

    const openLock = button('Lock V1').querySelector('svg')?.innerHTML;
    const visibleEye = button('Hide V1').querySelector('svg')?.innerHTML;
    const audibleSpeaker = button('Mute V1').querySelector('svg')?.innerHTML;
    const inactiveSolo = button('Solo V1').querySelector('svg');
    expect(inactiveSolo?.querySelector('rect')).toBeNull();
    await click(button('Lock V1'));
    expect(mounted.dispatch.mock.calls.at(-1)?.[0].commands[0]).toMatchObject({
      type: 'timeline.setTrackLocked',
      payload: { locked: true },
    });
    expect(button('Unlock V1').querySelector('svg')?.innerHTML).not.toBe(openLock);
    await click(button('Unlock V1'));
    expect(mounted.dispatch.mock.calls.at(-1)?.[0].commands[0]).toMatchObject({
      type: 'timeline.setTrackLocked',
      payload: { locked: false },
    });
    expect(button('Hide V1').getAttribute('aria-pressed')).toBe('false');
    await click(button('Hide V1'));
    expect(mounted.dispatch.mock.calls.at(-1)?.[0].commands[0]).toMatchObject({
      type: 'property.setTrackEnabled',
      payload: { enabled: false },
    });
    expect(button('Show V1').getAttribute('aria-pressed')).toBe('true');
    expect(button('Show V1').querySelector('svg')?.innerHTML).not.toBe(visibleEye);
    await click(button('Show V1'));
    expect(mounted.dispatch.mock.calls.at(-1)?.[0].commands[0]).toMatchObject({
      type: 'property.setTrackEnabled',
      payload: { enabled: true },
    });
    await click(button('Mute V1'));
    expect(mounted.dispatch.mock.calls.at(-1)?.[0].commands[0]).toMatchObject({
      type: 'timeline.setTrackMuted',
      payload: { muted: true },
    });

    await unmount(mounted);
    mounted = await mount({ muted: true });
    expect(button('Unmute V1').querySelector('svg')?.innerHTML).not.toBe(audibleSpeaker);
    await click(
      mounted.container.querySelector<HTMLButtonElement>('button[aria-label="Unmute V1"]')!,
    );
    expect(mounted.dispatch.mock.calls[0]?.[0].commands[0]).toMatchObject({
      type: 'timeline.setTrackMuted',
      payload: { muted: false },
    });

    await click(button('Solo V1'));
    expect(mounted.dispatch.mock.calls.at(-1)?.[0].commands[0]).toMatchObject({
      type: 'timeline.setTrackSolo',
      payload: { solo: true },
    });
    expect(button('Unsolo V1').querySelector('svg rect')?.getAttribute('fill')).toBe(
      'currentColor',
    );
    await click(
      mounted.container.querySelector<HTMLButtonElement>(
        'button[aria-label^="Change label color for "]',
      )!,
    );
    expect(document.querySelector('[role="menu"][aria-label="Track color"]')).not.toBeNull();
    await click(button('Violet'));
    expect(mounted.dispatch.mock.calls.at(-1)?.[0].commands[0]).toMatchObject({
      type: 'timeline.setTrackLabelColor',
      payload: { labelColor: 'violet' },
    });

    await click(button('Add track'));
    const addVideoItem = [
      ...mounted.container.querySelectorAll<HTMLButtonElement>('[role="menuitem"]'),
    ].find((el) => el.textContent?.includes('Add video track'))!;
    await click(addVideoItem);
    expect(mounted.dispatch.mock.calls.at(-1)?.[0].commands[0]?.type).toBe('timeline.addTrack');
    await click(button('Add track'));
    const addAudioItem = [
      ...mounted.container.querySelectorAll<HTMLButtonElement>('[role="menuitem"]'),
    ].find((el) => el.textContent?.includes('Add audio track'))!;
    await click(addAudioItem);
    expect(mounted.dispatch.mock.calls.at(-1)?.[0].commands[0]?.payload).toMatchObject({
      track: { family: 'audio' },
    });
    expect(mounted.container.querySelector('.timeline-add-track-row')).toBeNull();
  });

  it('executes the disabled-snapping and Data Lanes toolbar states', async () => {
    mounted = await mount({ snapping: false, dataLanes: [] });
    const snapping = mounted.container.querySelector<HTMLButtonElement>(
      'button[aria-label="Snapping disabled"]',
    )!;
    await click(snapping);
    expect(mounted.callbacks.snappingChange).toHaveBeenCalledWith(true);

    const lanes = [...mounted.container.querySelectorAll<HTMLButtonElement>('button')].find(
      (item) => item.textContent?.includes('Data Lanes'),
    )!;
    expect(lanes.getAttribute('aria-expanded')).toBe('false');
    await click(lanes);
    expect(lanes.getAttribute('aria-expanded')).toBe('true');
    expect(mounted.dispatch).not.toHaveBeenCalled();
  });

  it('returns from a merged timeline through the Back toolbar action', async () => {
    const base = project();
    const rootComposition = base.compositions.root!;
    const rootTrack = rootComposition.tracks[0]!;
    const child = {
      ...rootComposition,
      id: 'compound-a',
      name: 'Merged intro',
      tracks: [
        {
          ...rootTrack,
          clips: [makeVideoClip('child-clip', 0, 2 * SECOND_US)],
        },
      ],
    };
    const parent = {
      ...rootComposition,
      tracks: [
        {
          ...rootTrack,
          clips: [
            {
              kind: 'composition' as const,
              id: 'compound-clip',
              startUs: 0,
              durationUs: 4 * SECOND_US,
              compositionId: 'compound-a',
              childOffsetUs: 0,
            },
          ],
        },
      ],
    };
    const compoundProject = {
      ...base,
      compositions: { ...base.compositions, root: parent, 'compound-a': child },
    };
    mounted = await mount({ customProject: compoundProject, activeCompositionId: 'compound-a' });
    // Merged composition navigation lives in Timeline / Timeline 2 tabs, not a toolbar Back breadcrumb.
    expect(
      mounted.container.querySelector<HTMLButtonElement>(
        'button[aria-label="Back to parent timeline"]',
      ),
    ).toBeNull();
    expect(mounted.dispatch).not.toHaveBeenCalled();

    // Standalone TimelinePanel without host tab navigation provides an interactive Back recovery control.
    const standaloneHost = document.createElement('div');
    document.body.appendChild(standaloneHost);
    const standaloneRoot = createRoot(standaloneHost);
    await act(async () => {
      standaloneRoot.render(
        <TimelinePanel
          project={compoundProject}
          playheadUs={0}
          playing={false}
          selectedIds={[]}
          viewport={{ originUs: 0, pixelsPerSecond: 20 }}
          onViewportChange={() => undefined}
          autoFit={false}
          onAutoFitChange={() => undefined}
          onTogglePlayback={() => undefined}
          onSeek={() => undefined}
          onToggleSelection={() => undefined}
          onClearSelection={() => undefined}
          onDispatch={() => undefined}
        />,
      );
    });
    const compoundClip = standaloneHost.querySelector<HTMLElement>(
      '[data-clip-id="compound-clip"]',
    )!;
    await act(async () => {
      compoundClip.dispatchEvent(
        new MouseEvent('dblclick', { bubbles: true, cancelable: true, detail: 2 }),
      );
    });
    const backBtn = standaloneHost.querySelector<HTMLButtonElement>(
      'button[aria-label="Back to parent timeline"]',
    );
    expect(backBtn).not.toBeNull();
    expect(standaloneHost.textContent).toContain('Merged intro');
    await act(async () => {
      backBtn!.click();
    });
    expect(
      standaloneHost.querySelector<HTMLButtonElement>(
        'button[aria-label="Back to parent timeline"]',
      ),
    ).toBeNull();
    expect(standaloneHost.querySelector('[data-clip-id="compound-clip"]')).not.toBeNull();
    await act(async () => standaloneRoot.unmount());
    standaloneHost.remove();
  });

  it('opens the clicked occurrence of a reused composition rather than the first', async () => {
    const base = project();
    const root = base.compositions.root!;
    const track = root.tracks[0]!;
    const child = { ...root, id: 'child', name: 'Reused shot' };
    const first = {
      kind: 'composition' as const,
      id: 'first-instance',
      startUs: 0,
      durationUs: SECOND_US,
      compositionId: 'child',
      childOffsetUs: 0,
    };
    const second = { ...first, id: 'second-instance', startUs: 2 * SECOND_US };
    mounted = await mount({
      customProject: {
        ...base,
        compositions: {
          ...base.compositions,
          child,
          root: { ...root, tracks: [{ ...track, clips: [first, second] }] },
        },
      },
    });
    const clip = mounted.container.querySelector<HTMLElement>('[data-clip-id="second-instance"]')!;
    expect(clip).toBeTruthy();
    await act(async () =>
      clip.dispatchEvent(
        new MouseEvent('dblclick', { bubbles: true, cancelable: true, detail: 2 }),
      ),
    );
    expect(mounted.callbacks.activeCompositionChange).toHaveBeenCalledWith('child', [
      'second-instance',
    ]);
    expect(mounted.dispatch).not.toHaveBeenCalled();
  });

  it.each([
    ['Default', undefined],
    ['Violet', 'violet'],
    ['Iris', 'iris'],
    ['Caribbean', 'caribbean'],
    ['Lavender', 'lavender'],
    ['Cerulean', 'cerulean'],
    ['Forest', 'forest'],
    ['Rose', 'rose'],
    ['Mango', 'mango'],
  ] as const)('applies the %s track color choice', async (label, color) => {
    mounted = await mount();
    await click(
      mounted.container.querySelector<HTMLButtonElement>(
        'button[aria-label^="Change label color for "]',
      )!,
    );
    await click(
      document.querySelector<HTMLButtonElement>(`[role="menuitemradio"][aria-label="${label}"]`)!,
    );
    const command = mounted.dispatch.mock.calls[0]?.[0].commands[0];
    expect(command?.type).toBe('timeline.setTrackLabelColor');
    expect(command?.payload).toMatchObject({
      ...(color === undefined ? {} : { labelColor: color }),
    });
  });

  it('keeps the palette reachable for a track near the bottom of the viewport', async () => {
    mounted = await mount();
    const trigger = mounted.container.querySelector<HTMLButtonElement>(
      'button[aria-label^="Change label color for "]',
    )!;
    vi.spyOn(trigger, 'getBoundingClientRect').mockReturnValue(
      new DOMRect(100, window.innerHeight - 26, 22, 22),
    );
    const height = vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(32);
    try {
      await click(trigger);
      const palette = document.querySelector<HTMLElement>('.timeline-track-color-menu');
      expect(palette?.style.top).toBe(`${window.innerHeight - 62}px`);
      await click(palette!.querySelector<HTMLButtonElement>('[aria-label="Forest"]')!);
      expect(mounted.dispatch).toHaveBeenCalledWith(
        expect.objectContaining({
          commands: [
            {
              type: 'timeline.setTrackLabelColor',
              payload: { compositionId: 'root', trackId: 'track-0', labelColor: 'forest' },
            },
          ],
        }),
      );
    } finally {
      height.mockRestore();
    }
  });

  it('lets a second pointer activation close the same track palette after focus returns to its trigger', async () => {
    mounted = await mount();
    const trigger = mounted.container.querySelector<HTMLButtonElement>(
      'button[aria-label^="Change label color for "]',
    )!;
    await click(trigger);
    await act(async () => trigger.focus());
    await click(trigger);
    expect(trigger.getAttribute('aria-expanded')).toBe('false');
  });

  it('returns focus to the track button after a pointer chooses a swatch', async () => {
    mounted = await mount();
    const trigger = mounted.container.querySelector<HTMLButtonElement>(
      '.timeline-track-kind-button',
    )!;
    await click(trigger);
    const forest = document.querySelector<HTMLButtonElement>(
      '[role="menuitemradio"][aria-label="Forest"]',
    )!;
    await act(async () =>
      forest.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 1 })),
    );
    expect(trigger.getAttribute('aria-expanded')).toBe('false');
    expect(document.activeElement).toBe(trigger);
    expect(mounted.dispatch).toHaveBeenCalledOnce();
  });

  it('restores a track palette choice after reopening without recoloring a neighboring track', async () => {
    const base = emptySpikeProject({ trackCount: 2, durationUs: 10 * SECOND_US });
    const composition = base.compositions.root!;
    const initial = {
      ...base,
      compositions: {
        root: {
          ...composition,
          tracks: composition.tracks.map((track) => ({
            ...track,
            clips: [makeVideoClip(`clip-${track.id}`, SECOND_US, 3 * SECOND_US)],
          })),
        },
      },
    };
    const values = new Map<string, string>();
    const storage = {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => values.set(key, value),
      removeItem: (key: string) => values.delete(key),
    };
    const session = new EditorSession(storage, initial, INITIAL_EDITOR_PROJECT);
    mounted = await mount({ customProject: session.timelineProject });
    const track = (id: string) =>
      mounted!.container.querySelector<HTMLElement>(`.timeline-track[data-track-id="${id}"]`)!;
    await click(track('track-0').querySelector<HTMLButtonElement>('.timeline-track-kind-button')!);
    await click(
      document.querySelector<HTMLButtonElement>('[role="menuitemradio"][aria-label="Forest"]')!,
    );
    const transaction = mounted.dispatch.mock.calls[0]![0];
    const prepared = prepareTimelinePresentation(
      session.visualProject,
      audioStateFromProject(session.visualProject),
      session.timelineProject,
      transaction,
    );
    session.dispatchCompound(transaction.label, {
      timeline: transaction,
      document: prepared.project,
    });
    await unmount(mounted);

    const reopened = new EditorSession(storage, initial, INITIAL_EDITOR_PROJECT);
    mounted = await mount({ customProject: reopened.timelineProject });
    expect(track('track-0').querySelector('[data-clip-id="clip-track-0"]')).not.toBeNull();
    expect(track('track-0').dataset.trackLabelColor).toBe('forest');
    expect(track('track-1').querySelector('[data-clip-id="clip-track-1"]')).not.toBeNull();
    expect(track('track-1').dataset.trackLabelColor).toBe('default');
    expect(reopened.visualProject.timelineTrackDeck?.rows).toContainEqual(
      expect.objectContaining({ compositionId: 'root', trackId: 'track-0', labelColor: 'forest' }),
    );
  });

  it('moves focus into track colors, supports keyboard navigation and returns focus on close', async () => {
    mounted = await mount();
    const trigger = mounted.container.querySelector<HTMLButtonElement>(
      'button[aria-label^="Change label color for "]',
    )!;
    await click(trigger);
    expect(document.activeElement?.getAttribute('aria-label')).toBe('Default');
    await act(async () => {
      document.activeElement?.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }),
      );
    });
    expect(document.activeElement?.getAttribute('aria-label')).toBe('Violet');
    await act(async () => {
      document.activeElement?.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'End', bubbles: true }),
      );
    });
    expect(document.activeElement?.getAttribute('aria-label')).toBe('Mango');
    await act(async () => {
      document.activeElement?.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
      );
    });
    expect(trigger.getAttribute('aria-expanded')).toBe('false');
    expect(document.activeElement).toBe(trigger);
  });

  it('executes track context hide/show and empty-track removal', async () => {
    mounted = await mount();
    await act(async () =>
      mounted!.container
        .querySelector<HTMLElement>('.timeline-track-header[data-track-id]')!
        .dispatchEvent(new MouseEvent('contextmenu', { bubbles: true })),
    );
    const menuItem = (label: string) =>
      [
        ...document.querySelectorAll<HTMLButtonElement>('.timeline-context-menu [role="menuitem"]'),
      ].find((item) => item.textContent?.includes(label));
    const hide = menuItem('Hide Track');
    expect(hide).toBeDefined();
    await click(hide!);
    expect(mounted.dispatch.mock.calls.at(-1)?.[0].commands[0]).toMatchObject({
      type: 'property.setTrackEnabled',
      payload: { enabled: false },
    });

    await act(async () =>
      mounted!.container
        .querySelector<HTMLElement>('.timeline-track-header[data-track-id]')!
        .dispatchEvent(new MouseEvent('contextmenu', { bubbles: true })),
    );
    const show = menuItem('Show Track');
    expect(show).toBeDefined();
    await click(show!);
    expect(mounted.dispatch.mock.calls.at(-1)?.[0].commands[0]).toMatchObject({
      type: 'property.setTrackEnabled',
      payload: { enabled: true },
    });

    await unmount(mounted);
    const emptyProject = emptySpikeProject({ trackCount: 2, durationUs: 10 * SECOND_US });
    mounted = await mount({ selectedIds: [], customProject: emptyProject });
    const emptyHeader = mounted.container.querySelector<HTMLElement>(
      '.timeline-track-header[data-track-id]',
    )!;
    const rootTrackId = emptyHeader.dataset.trackId;
    await act(async () =>
      emptyHeader.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true })),
    );
    const remove = menuItem('Remove Track');
    expect(remove?.disabled).toBe(false);
    await click(remove!);
    expect(mounted.dispatch.mock.calls.at(-1)?.[0].commands[0]).toMatchObject({
      type: 'timeline.removeTrack',
      payload: { trackId: rootTrackId },
    });
  });

  it('selects and removes a marker, with selected-marker removal taking toolbar priority', async () => {
    mounted = await mount({ markers: [{ id: 'marker-a', timeUs: SECOND_US, label: 'M1' }] });
    const marker = mounted.container.querySelector<HTMLButtonElement>(
      'button[aria-label="M1. Delete to remove."]',
    )!;
    await click(marker);
    expect(marker.getAttribute('aria-pressed')).toBe('true');
    expect(mounted.callbacks.seek).toHaveBeenCalledWith(SECOND_US);
    expect(mounted.callbacks.clearSelection).toHaveBeenCalledOnce();

    const remove = mounted.container.querySelector<HTMLButtonElement>(
      'button[aria-label="Remove marker"]',
    )!;
    await click(remove);
    expect(mounted.callbacks.removeMarker).toHaveBeenCalledWith('marker-a');
    expect(mounted.dispatch).not.toHaveBeenCalled();

    await unmount(mounted);
    mounted = await mount({ markers: [{ id: 'marker-a', timeUs: SECOND_US, label: 'M1' }] });
    await click(
      mounted.container.querySelector<HTMLButtonElement>('button[aria-label="Remove M1"]')!,
    );
    expect(mounted.callbacks.removeMarker).toHaveBeenCalledWith('marker-a');
  });

  it('selects a clip and opens its track library from the keyboard', async () => {
    mounted = await mount();
    const clip = mounted.container.querySelector<HTMLElement>('[data-clip-id="clip-a"]')!;
    await click(clip);
    expect(mounted.callbacks.toggleSelection).toHaveBeenCalledWith('clip-a');

    const lane = mounted.container.querySelector<HTMLElement>('.timeline-lane[role="button"]')!;
    await act(async () =>
      lane.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })),
    );
    expect(mounted.callbacks.openAssetLibrary).toHaveBeenCalledOnce();
  });

  it('lets Space from a selected clip reach the editor transport instead of the lane Insert media key', async () => {
    mounted = await mount({ selectedIds: ['clip-a'] });
    const clip = mounted.container.querySelector<HTMLElement>('[data-clip-id="clip-a"]')!;
    expect(clip.getAttribute('aria-pressed')).toBe('true');
    const space = new KeyboardEvent('keydown', { key: ' ', bubbles: true, cancelable: true });
    await act(async () => clip.dispatchEvent(space));
    // The lane is an ancestor of the clip: its Insert media handler must not claim the key (that would set
    // defaultPrevented, and the editor's Space handler skips a handled key, so playback never toggled).
    expect(space.defaultPrevented).toBe(false);
    expect(mounted.callbacks.openAssetLibrary).not.toHaveBeenCalled();

    // Enter on a clip is the clip's own (select); it must not open the library either.
    const enter = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true });
    await act(async () => clip.dispatchEvent(enter));
    expect(mounted.callbacks.openAssetLibrary).not.toHaveBeenCalled();
  });

  it.each([
    ['Visual runway. Open media library to add a layer.', 'Enter'],
    ['Audio runway. Open media library to add a layer.', ' '],
  ])('opens the library from the %s', async (label, key) => {
    const noTracks = emptySpikeProject({ trackCount: 0, durationUs: 10 * SECOND_US });
    mounted = await mount({ customProject: noTracks, selectedIds: [] });
    const runway = mounted.container.querySelector<HTMLElement>(`[aria-label="${label}"]`)!;
    await act(async () =>
      runway.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true })),
    );
    expect(mounted.callbacks.openAssetLibrary).toHaveBeenCalledOnce();
  });

  it.each(['stable', 'changed', 'escape', 'capture-lost'] as const)(
    'checks revision and cancellation before pointer trim dispatch: %s',
    async (scenario) => {
      mounted = await mount({ snapping: false });
      const handle = mounted.container.querySelector<HTMLButtonElement>(
        'button[data-trim-edge="start"]',
      )!;
      const clip = handle.parentElement!;
      clip.setPointerCapture = () => undefined;
      clip.hasPointerCapture = () => false;
      clip.releasePointerCapture = () => undefined;
      await act(async () =>
        handle.dispatchEvent(
          new MouseEvent('pointerdown', { bubbles: true, clientX: 100, button: 0 }),
        ),
      );
      await act(async () =>
        clip.dispatchEvent(
          new MouseEvent('pointermove', { bubbles: true, clientX: 110, button: 0 }),
        ),
      );
      if (scenario === 'changed') await act(async () => mounted!.setRevision('revision-b'));
      if (scenario === 'escape')
        await act(async () => {
          document.dispatchEvent(
            new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }),
          );
        });
      if (scenario === 'capture-lost')
        await act(async () => {
          clip.dispatchEvent(new MouseEvent('lostpointercapture', { bubbles: true }));
        });
      await act(async () =>
        clip.dispatchEvent(new MouseEvent('pointerup', { bubbles: true, clientX: 110, button: 0 })),
      );
      if (scenario === 'stable') {
        expect(mounted.dispatch).toHaveBeenCalledOnce();
        expect(mounted.dispatch.mock.calls[0]?.[0].commands[0]).toMatchObject({
          type: 'timeline.trimClipStart',
          payload: { clipId: 'clip-a', newStartUs: 2_500_000 },
        });
      } else {
        expect(mounted.dispatch).not.toHaveBeenCalled();
      }
    },
  );

  it('clamps a keyboard start trim to the previous clip without snapping and treats an abutting retry as a no-op', async () => {
    const base = project();
    const composition = base.compositions.root!;
    const track = composition.tracks[0]!;
    const target = makeVideoClip('clip-a', 2 * SECOND_US, 4 * SECOND_US, {
      sourceInUs: 2 * SECOND_US,
    });
    const previous = makeVideoClip('previous', 0, 1_950_000);
    const timeline = {
      ...base,
      compositions: {
        ...base.compositions,
        root: { ...composition, tracks: [{ ...track, clips: [previous, target] }] },
      },
    };
    mounted = await mount({ customProject: timeline, snapping: false });
    const trim = mounted.container.querySelector<HTMLButtonElement>(
      '[data-clip-id="clip-a"] [data-trim-edge="start"]',
    )!;
    await act(async () =>
      trim.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'ArrowLeft', shiftKey: true, bubbles: true }),
      ),
    );
    expect(mounted.dispatch).toHaveBeenCalledOnce();
    const changed = new ProjectHistory(timeline).apply(mounted.dispatch.mock.calls[0]![0]);
    expect(
      changed.compositions.root!.tracks[0]!.clips.find((clip) => clip.id === 'clip-a'),
    ).toMatchObject({ startUs: 1_950_000, durationUs: 4_050_000, sourceInUs: 1_950_000 });
    await unmount(mounted);
    mounted = await mount({ customProject: changed, snapping: false });
    const abuttingTrim = mounted.container.querySelector<HTMLButtonElement>(
      '[data-clip-id="clip-a"] [data-trim-edge="start"]',
    )!;
    await act(async () =>
      abuttingTrim.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'ArrowLeft', shiftKey: true, bubbles: true }),
      ),
    );
    expect(mounted.dispatch).not.toHaveBeenCalled();
  });

  it.each([
    { id: 'masked', expectedEnd: 3_000_000, expectedWidth: '59px', capped: true },
    { id: 'sibling', expectedEnd: 4_000_000, expectedWidth: '79px', capped: false },
  ] as const)(
    'previews the effective mask bound only for the $id occurrence',
    async ({ id, expectedEnd, expectedWidth, capped }) => {
      const base = emptySpikeProject({ trackCount: 2, durationUs: 12 * SECOND_US });
      const composition = base.compositions.root!;
      const timeline = {
        ...base,
        compositions: {
          ...base.compositions,
          root: {
            ...composition,
            tracks: composition.tracks.map((track, index) => ({
              ...track,
              clips: [
                makeVideoClip(index === 0 ? 'masked' : 'sibling', 0, 2 * SECOND_US, {
                  assetId: 'original',
                  sourceInUs: 0,
                }),
              ],
            })),
          },
        },
      };
      const visual = {
        ...INITIAL_EDITOR_PROJECT,
        assets: {
          ...INITIAL_EDITOR_PROJECT.assets,
          original: {
            id: 'original',
            kind: 'video' as const,
            displayName: 'Original',
            descriptor: { mimeType: 'video/mp4', durationUs: 12 * SECOND_US },
          },
          mask: {
            id: 'mask',
            kind: 'video' as const,
            displayName: 'Mask',
            descriptor: { mimeType: 'video/webm', durationUs: 3 * SECOND_US },
          },
        },
        pluginData: {
          ...INITIAL_EDITOR_PROJECT.pluginData,
          'joy.videoMaskSource': { masked: 'mask' },
        },
      };
      mounted = await mount({
        customProject: timeline,
        visualProject: visual,
        snapping: false,
        selectedIds: [id],
      });
      const body = mounted.container.querySelector<HTMLElement>(`[data-clip-id="${id}"]`)!;
      const handle = body.querySelector<HTMLButtonElement>('[data-trim-edge="end"]')!;
      body.setPointerCapture = () => undefined;
      body.hasPointerCapture = () => false;
      body.releasePointerCapture = () => undefined;
      await act(async () =>
        handle.dispatchEvent(
          new MouseEvent('pointerdown', { bubbles: true, clientX: 100, button: 0 }),
        ),
      );
      await act(async () =>
        body.dispatchEvent(
          new MouseEvent('pointermove', { bubbles: true, clientX: 140, button: 0 }),
        ),
      );
      const tooltip = mounted.container.querySelector<HTMLElement>('[role="tooltip"]')!;
      expect(tooltip.textContent).toBe(`Trim end at ${expectedEnd / SECOND_US}s`);
      expect(tooltip.style.left).toBe(`${(expectedEnd / SECOND_US) * 20}px`);
      expect(parseFloat(body.style.width)).toBeCloseTo(parseFloat(expectedWidth), 6);
      expect(handle.hasAttribute('data-source-limit')).toBe(capped);
      await act(async () =>
        body.dispatchEvent(new MouseEvent('pointerup', { bubbles: true, clientX: 140, button: 0 })),
      );
      expect(mounted.dispatch).toHaveBeenCalledOnce();
      const changed = new ProjectHistory(timeline).apply(mounted.dispatch.mock.calls[0]![0]);
      const actual = changed.compositions
        .root!.tracks.flatMap((track) => track.clips)
        .find((clip) => clip.id === id)!;
      expect(actual.startUs + actual.durationUs).toBe(expectedEnd);
    },
  );

  it.each(['pointer', 'keyboard', 'masked'] as const)(
    'routes only eligible authored trim through the ordinary %s control path',
    async (mode) => {
      const timeline = project();
      const root = timeline.compositions.root!;
      const track = root.tracks[0]!;
      const base = track.clips[0] as VideoClip;
      const full = createSpeedCurvePlacement(
        {
          version: 1,
          preservePitch: false,
          points: [
            { at: 0, speed: 1, easing: 'smooth' },
            { at: 1, speed: 2, easing: 'linear' },
          ],
        },
        { startUs: 0, endUs: 6_000_000, mediaDurationUs: 7_000_000, direction: 'forward' },
        4_000_000,
      );
      const clocks = { sourceFrameRate: root.frameRate };
      const edit = resolveSpeedCurveEdit(trimSpeedCurve(full, 1_000_000, 3_000_000), clocks);
      if (!edit.ok) throw new Error(edit.reason);
      const asset = {
        id: base.assetId,
        kind: 'video' as const,
        displayName: 'Curve source',
        sha256: 'a'.repeat(64),
        bytes: 42,
        descriptor: { mimeType: 'video/mp4', durationUs: 7_000_000 },
      };
      const clip: VideoClip = {
        ...base,
        durationUs: edit.placement.durationUs,
        sourceInUs: edit.remap.keyframes[0]!.sourceTimeUs,
        timeRemap: edit.remap,
        speedCurve: {
          version: 1,
          placement: edit.placement,
          effectiveSpeedScale: edit.effectiveSpeedScale,
          pitchMode: 'follow-rate',
          assetId: asset.id,
          kind: asset.kind,
          sha256: asset.sha256,
          bytes: asset.bytes,
          ...clocks,
        },
      };
      const authored = {
        ...timeline,
        compositions: { root: { ...root, tracks: [{ ...track, clips: [clip] }] } },
      };
      const visual = {
        ...INITIAL_EDITOR_PROJECT,
        assets: { [asset.id]: asset, mask: { ...asset, id: 'mask' } },
        pluginData: mode === 'masked' ? { 'joy.videoMaskSource': { [clip.id]: 'mask' } } : {},
      };
      mounted = await mount({ customProject: authored, visualProject: visual, snapping: false });
      const body = mounted.container.querySelector<HTMLElement>('[data-clip-id="clip-a"]')!;
      const handle = body.querySelector<HTMLButtonElement>('[data-trim-edge="end"]')!;
      if (mode === 'pointer') {
        body.setPointerCapture = () => undefined;
        body.hasPointerCapture = () => false;
        body.releasePointerCapture = () => undefined;
        await act(async () =>
          handle.dispatchEvent(
            new MouseEvent('pointerdown', { bubbles: true, clientX: 100, button: 0 }),
          ),
        );
        await act(async () =>
          body.dispatchEvent(
            new MouseEvent('pointermove', { bubbles: true, clientX: 140, button: 0 }),
          ),
        );
        expect(mounted!.container.querySelector('[role="tooltip"]')?.textContent).toBe(
          'Trim end at 5s',
        );
        expect(handle.hasAttribute('data-source-limit')).toBe(true);
        await act(async () =>
          body.dispatchEvent(
            new MouseEvent('pointerup', { bubbles: true, clientX: 140, button: 0 }),
          ),
        );
      } else {
        await act(async () =>
          handle.dispatchEvent(
            new KeyboardEvent('keydown', { bubbles: true, key: 'ArrowRight', shiftKey: true }),
          ),
        );
      }
      if (mode === 'masked') {
        expect(mounted.dispatch).not.toHaveBeenCalled();
      } else {
        expect(mounted.dispatch).toHaveBeenCalledOnce();
        const transaction = mounted.dispatch.mock.calls[0]![0];
        expect(transaction.commands).toEqual([
          {
            type: 'timeline.trimClipEnd',
            payload: {
              compositionId: root.id,
              trackId: track.id,
              clipId: clip.id,
              newEndUs: 5_000_000,
            },
          },
        ]);
        const history = new ProjectHistory(authored);
        const changed = history.apply(transaction);
        expect(changed.compositions.root!.tracks[0]!.clips[0]).toMatchObject({
          durationUs: 3_000_000,
          speedCurve: { placement: { domain: { start: 0.25, end: 1 } } },
        });
        expect(history.undo()).toStrictEqual(authored);
      }
    },
  );

  it.each([
    {
      edge: 'end',
      reversed: false,
      sourceInUs: 2_000_000,
      sourceDurationUs: 6_250_000,
      deltaPx: 20,
      boundaryUs: 6_250_000,
      label: '6.25s',
      range: '2s–6.25s',
      width: '84px',
    },
    {
      edge: 'start',
      reversed: true,
      sourceInUs: 4_749_999,
      sourceDurationUs: 5_000_000,
      deltaPx: -20,
      boundaryUs: 1_750_000,
      label: '1.75s',
      range: '1.75s–6s',
      width: '84px',
    },
    {
      edge: 'end',
      reversed: true,
      sourceInUs: 4_249_999,
      sourceDurationUs: 5_000_000,
      deltaPx: 20,
      boundaryUs: 6_250_000,
      label: '6.25s',
      range: '2s–6.25s',
      width: '84px',
    },
  ] as const)(
    'uses the resolved $edge trim ghost and tooltip at the source limit (reverse $reversed)',
    async ({
      edge,
      reversed,
      sourceInUs,
      sourceDurationUs,
      deltaPx,
      boundaryUs,
      label,
      range,
      width,
    }) => {
      const base = project();
      const composition = base.compositions.root!;
      const track = composition.tracks[0]!;
      const source = makeVideoClip('clip-a', 2_000_000, 4_000_000, {
        assetId: 'trim-limit-media',
        sourceInUs,
        reversed,
      });
      const timeline = {
        ...base,
        compositions: { root: { ...composition, tracks: [{ ...track, clips: [source] }] } },
      };
      const visual = {
        ...INITIAL_EDITOR_PROJECT,
        assets: {
          ...INITIAL_EDITOR_PROJECT.assets,
          'trim-limit-media': {
            id: 'trim-limit-media',
            kind: 'video' as const,
            displayName: 'Media',
            descriptor: { mimeType: 'video/mp4', durationUs: sourceDurationUs },
          },
        },
      };
      const dragToLimit = async (noChange: boolean) => {
        const body = mounted!.container.querySelector<HTMLElement>('[data-clip-id="clip-a"]')!;
        const handle = body.querySelector<HTMLButtonElement>(`[data-trim-edge="${edge}"]`)!;
        expect(handle.hasAttribute('data-source-limit')).toBe(noChange);
        body.setPointerCapture = () => undefined;
        body.hasPointerCapture = () => false;
        body.releasePointerCapture = () => undefined;
        await act(async () =>
          handle.dispatchEvent(
            new MouseEvent('pointerdown', {
              bubbles: true,
              clientX: 100,
              button: 0,
            }),
          ),
        );
        await act(async () =>
          body.dispatchEvent(
            new MouseEvent('pointermove', {
              bubbles: true,
              clientX: 100 + deltaPx,
              button: 0,
            }),
          ),
        );
        const tooltip = mounted!.container.querySelector<HTMLElement>('[role="tooltip"]')!;
        expect(tooltip.textContent).toBe(
          `Trim ${edge} at ${label}${noChange ? ' · No change' : ''}`,
        );
        expect(tooltip.style.left).toBe(`${(boundaryUs * 20) / 1_000_000}px`);
        expect(handle.dataset.sourceLimit).toBe('true');
        expect(body.querySelectorAll('[data-source-limit]')).toHaveLength(1);
        expect(body.style.width).toBe(width);
        expect(body.title).toContain(range);
        expect(body.getAttribute('aria-label')).toContain(range);
        expect(body.classList.contains('dragging')).toBe(!noChange);
        await act(async () =>
          body.dispatchEvent(
            new MouseEvent('pointerup', {
              bubbles: true,
              clientX: 100 + deltaPx,
              button: 0,
            }),
          ),
        );
        expect(mounted!.container.querySelector('[role="tooltip"]')).toBeNull();
      };
      mounted = await mount({ customProject: timeline, visualProject: visual, snapping: false });
      await dragToLimit(false);
      expect(mounted.dispatch).toHaveBeenCalledOnce();
      const changed = new ProjectHistory(timeline).apply(mounted.dispatch.mock.calls[0]![0]);
      const clip = changed.compositions.root!.tracks[0]!.clips[0]!;
      expect(edge === 'start' ? clip.startUs : clip.startUs + clip.durationUs).toBe(boundaryUs);
      const nudgeToLimit = async () => {
        const handle = mounted!.container.querySelector<HTMLButtonElement>(
          `[data-clip-id="clip-a"] [data-trim-edge="${edge}"]`,
        )!;
        await act(async () =>
          handle.dispatchEvent(
            new KeyboardEvent('keydown', {
              key: edge === 'start' ? 'ArrowLeft' : 'ArrowRight',
              shiftKey: true,
              bubbles: true,
            }),
          ),
        );
      };
      await unmount(mounted);
      mounted = await mount({ customProject: timeline, visualProject: visual, snapping: false });
      await nudgeToLimit();
      expect(mounted.dispatch).toHaveBeenCalledOnce();
      expect(new ProjectHistory(timeline).apply(mounted.dispatch.mock.calls[0]![0])).toEqual(
        changed,
      );
      await unmount(mounted);
      mounted = await mount({ customProject: changed, visualProject: visual, snapping: false });
      await dragToLimit(true);
      await nudgeToLimit();
      expect(mounted.dispatch).not.toHaveBeenCalled();
    },
  );

  it('clamps a pointer end trim to the next clip without snapping and treats an abutting retry as a no-op', async () => {
    const base = project();
    const composition = base.compositions.root!;
    const track = composition.tracks[0]!;
    const target = makeVideoClip('clip-a', 2 * SECOND_US, 4 * SECOND_US, {
      sourceInUs: 2 * SECOND_US,
    });
    const next = makeVideoClip('next', 6_250_000, SECOND_US);
    const timeline = {
      ...base,
      compositions: {
        ...base.compositions,
        root: { ...composition, tracks: [{ ...track, clips: [target, next] }] },
      },
    };
    const dragEnd = async () => {
      const handle = mounted!.container.querySelector<HTMLButtonElement>(
        '[data-clip-id="clip-a"] [data-trim-edge="end"]',
      )!;
      const body = handle.parentElement!;
      body.setPointerCapture = () => undefined;
      body.hasPointerCapture = () => false;
      body.releasePointerCapture = () => undefined;
      await act(async () =>
        handle.dispatchEvent(
          new MouseEvent('pointerdown', { bubbles: true, clientX: 100, button: 0 }),
        ),
      );
      await act(async () =>
        body.dispatchEvent(
          new MouseEvent('pointermove', { bubbles: true, clientX: 120, button: 0 }),
        ),
      );
      await act(async () =>
        body.dispatchEvent(new MouseEvent('pointerup', { bubbles: true, clientX: 120, button: 0 })),
      );
    };
    mounted = await mount({ customProject: timeline, snapping: false });
    await dragEnd();
    expect(mounted.dispatch).toHaveBeenCalledOnce();
    const changed = new ProjectHistory(timeline).apply(mounted.dispatch.mock.calls[0]![0]);
    expect(
      changed.compositions.root!.tracks[0]!.clips.find((clip) => clip.id === 'clip-a'),
    ).toMatchObject({ startUs: 2_000_000, durationUs: 4_250_000, sourceInUs: 2_000_000 });
    await unmount(mounted);
    mounted = await mount({ customProject: changed, snapping: false });
    await dragEnd();
    expect(mounted.dispatch).not.toHaveBeenCalled();
  });

  it('frame-trims an isolated confirmed still at 30000/1001 without shifting its source and undoes exactly', async () => {
    const base = project();
    const composition = base.compositions.root!;
    const track = composition.tracks[0]!;
    const rate = { num: 30_000, den: 1001 };
    const frame = (index: number) => frameStartUs(index, rate);
    const still = makeVideoClip('clip-a', frame(10), frame(200) - frame(10), {
      assetId: 'still',
      sourceInUs: 0,
    });
    const timeline = {
      ...base,
      compositions: {
        ...base.compositions,
        root: { ...composition, frameRate: rate, tracks: [{ ...track, clips: [still] }] },
      },
    };
    mounted = await mount({
      customProject: timeline,
      visualProject: {
        ...INITIAL_EDITOR_PROJECT,
        assets: { still: { id: 'still', kind: 'image', displayName: 'Still' } },
      },
    });
    const handle = mounted.container.querySelector<HTMLButtonElement>(
      '[data-clip-id="clip-a"] [data-trim-edge="start"]',
    )!;
    await act(async () =>
      handle.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'ArrowRight', altKey: true, bubbles: true }),
      ),
    );
    expect(mounted.dispatch).toHaveBeenCalledOnce();
    const history = new ProjectHistory(timeline);
    const changed = history.apply(mounted.dispatch.mock.calls[0]![0]);
    expect(changed.compositions.root!.tracks[0]!.clips[0]).toMatchObject({
      startUs: frame(11),
      durationUs: frame(200) - frame(11),
      sourceInUs: 0,
    });
    expect(history.undo()).toEqual(timeline);
  });

  it('refuses Alt+Right if the remaining off-grid tail is shorter than one frame', async () => {
    const base = project();
    const root = base.compositions.root!;
    const track = { ...root.tracks[0]!, clips: [makeVideoClip('short', 0, 40_000)] };
    mounted = await mount({
      customProject: {
        ...base,
        compositions: { root: { ...root, frameRate: { num: 30, den: 1 }, tracks: [track] } },
      },
    });
    const handle = mounted.container.querySelector<HTMLButtonElement>('[data-trim-edge="start"]')!;
    await act(async () =>
      handle.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'ArrowRight', altKey: true, bubbles: true }),
      ),
    );
    expect(mounted.dispatch).not.toHaveBeenCalled();
  });

  it.each([
    { num: 30, den: 1, edge: 'start', key: 'ArrowRight' },
    { num: 30, den: 1, edge: 'end', key: 'ArrowLeft' },
    { num: 30_000, den: 1_001, edge: 'start', key: 'ArrowRight' },
    { num: 30_000, den: 1_001, edge: 'end', key: 'ArrowLeft' },
  ] as const)(
    'keyboard-trims a sub-100ms $edge to one rational frame at $num/$den',
    async ({ num, den, edge, key }) => {
      const frameRate = { num, den };
      const frame = (index: number) => frameStartUs(index, frameRate);
      const base = project();
      const root = base.compositions.root!;
      const track = root.tracks[0]!;
      const clip = makeVideoClip('clip-a', frame(1), frame(3) - frame(1), { sourceInUs: 0 });
      const timeline = {
        ...base,
        compositions: { root: { ...root, frameRate, tracks: [{ ...track, clips: [clip] }] } },
      };
      const pressInward = async () => {
        const handle = mounted!.container.querySelector<HTMLButtonElement>(
          `[data-clip-id="${clip.id}"] [data-trim-edge="${edge}"]`,
        )!;
        await act(async () =>
          handle.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true })),
        );
      };
      mounted = await mount({ customProject: timeline });
      await pressInward();
      expect(mounted.dispatch).toHaveBeenCalledOnce();
      const after = new ProjectHistory(timeline).apply(mounted.dispatch.mock.calls[0]![0]);
      expect(after.compositions.root!.tracks[0]!.clips[0]).toMatchObject({
        startUs: edge === 'start' ? frame(2) : frame(1),
        durationUs: edge === 'start' ? frame(3) - frame(2) : frame(2) - frame(1),
        sourceInUs: edge === 'start' ? frame(2) - frame(1) : 0,
      });
      await unmount(mounted);
      mounted = await mount({ customProject: after });
      await pressInward();
      expect(mounted.dispatch).not.toHaveBeenCalled();
    },
  );

  it('trims both edges from their accessible keyboard controls', async () => {
    mounted = await mount();
    const start = mounted.container.querySelector<HTMLButtonElement>(
      'button[data-trim-edge="start"]',
    )!;
    await act(async () =>
      start.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true })),
    );
    expect(mounted.dispatch.mock.calls[0]?.[0].commands[0]).toMatchObject({
      type: 'timeline.trimClipStart',
      payload: { clipId: 'clip-a', newStartUs: 2 * SECOND_US + 100_000 },
    });

    const end = mounted.container.querySelector<HTMLButtonElement>('button[data-trim-edge="end"]')!;
    await act(async () =>
      end.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true })),
    );
    expect(mounted.dispatch.mock.calls[1]?.[0].commands[0]).toMatchObject({
      type: 'timeline.trimClipEnd',
      payload: { clipId: 'clip-a', newEndUs: 6 * SECOND_US - 100_000 },
    });
  });

  it.each([24000, 30000])('dispatches an undoable frame trim at %s/1001', async (num) => {
    const base = project();
    const composition = base.compositions.root!;
    const rate = { num, den: 1001 };
    const frame = (n: number) => frameStartUs(n, rate);
    const original = {
      ...base,
      compositions: {
        root: {
          ...composition,
          frameRate: rate,
          tracks: [
            {
              ...composition.tracks[0]!,
              clips: [makeVideoClip('clip-a', frame(10), frame(200) - frame(10))],
            },
          ],
        },
      },
    };
    mounted = await mount({ customProject: original });
    const start = mounted.container.querySelector<HTMLButtonElement>(
      'button[data-trim-edge="start"]',
    )!;
    await act(async () =>
      start.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'ArrowRight', altKey: true, bubbles: true }),
      ),
    );
    const transaction = mounted.dispatch.mock.calls[0]![0];
    expect(transaction.commands[0]).toMatchObject({
      type: 'timeline.trimClipStart',
      payload: { newStartUs: frame(11) },
    });
    const history = new ProjectHistory(original);
    const changed = history.apply(transaction);
    expect(changed.compositions.root!.tracks[0]!.clips[0]).toMatchObject({
      startUs: frame(11),
      durationUs: frame(200) - frame(11),
    });
    expect(history.undo()).toEqual(original);
    expect(history.redo()).toEqual(changed);
    const end = mounted.container.querySelector<HTMLButtonElement>('button[data-trim-edge="end"]')!;
    await act(async () =>
      end.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'ArrowLeft', altKey: true, bubbles: true }),
      ),
    );
    expect(mounted.dispatch.mock.calls[1]![0].commands[0]).toMatchObject({
      type: 'timeline.trimClipEnd',
      payload: { newEndUs: frame(199) },
    });
  });

  it.each(['speed', 'reverse', 'remap', 'linked', 'locked', 'locked-audio'] as const)(
    'refuses unsafe frame trim: %s',
    async (reason) => {
      const base = project();
      const composition = base.compositions.root!;
      const track = composition.tracks[0]!;
      const clip = track.clips[0]!;
      if (clip.kind !== 'video') throw new Error('fixture must be video');
      const changed = {
        ...clip,
        ...(reason === 'speed' ? { playbackRate: 2 } : {}),
        ...(reason === 'reverse' ? { reversed: true } : {}),
        ...(reason === 'remap'
          ? {
              timeRemap: {
                version: 2 as const,
                direction: 'forward' as const,
                keyframes: [{ timeUs: 0, sourceTimeUs: 0, interpolation: 'linear' as const }],
              },
            }
          : {}),
      };
      const tracks = [
        { ...track, locked: reason === 'locked', clips: [changed] },
        ...(reason === 'linked' || reason === 'locked-audio'
          ? [
              {
                ...track,
                id: 'audio',
                locked: true,
                family: 'audio' as const,
                clips:
                  reason === 'linked'
                    ? [{ ...clip, id: 'audio-clip', assetId: 'different-source' }]
                    : [],
              },
            ]
          : []),
      ];
      const input = { ...base, compositions: { root: { ...composition, tracks } } };
      const before = structuredClone(input);
      mounted = await mount({ customProject: input });
      const start = mounted.container.querySelector<HTMLButtonElement>(
        'button[data-trim-edge="start"]',
      );
      if (start)
        await act(async () =>
          start.dispatchEvent(
            new KeyboardEvent('keydown', { key: 'ArrowRight', altKey: true, bubbles: true }),
          ),
        );
      expect(mounted.dispatch).not.toHaveBeenCalled();
      expect(input).toEqual(before);
      if (reason === 'speed' && start) {
        await act(async () =>
          start.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true })),
        );
        expect(mounted.dispatch.mock.calls[0]![0].commands[0]).toMatchObject({
          type: 'timeline.trimClipStart',
          payload: { newStartUs: 2_100_000 },
        });
      }
    },
  );

  it('splits the selected unlocked clip at an interior playhead without activating Split tool', async () => {
    mounted = await mount();
    const split = mounted.container.querySelector<HTMLButtonElement>(
      'button[aria-label="Split at playhead"]',
    );

    expect(split).not.toBeNull();
    expect(split?.disabled).toBe(false);
    expect(
      mounted.container
        .querySelector('.timeline-toolbar-drawer-trigger')
        ?.getAttribute('aria-label'),
    ).toBe('Select tool');

    await click(split!);

    expect(mounted.dispatch).toHaveBeenCalledTimes(1);
    expect(mounted.dispatch.mock.calls[0]?.[0].commands[0]).toMatchObject({
      type: 'timeline.splitClip',
      payload: {
        compositionId: 'root',
        trackId: expect.any(String),
        clipId: 'clip-a',
        atUs: 3 * SECOND_US,
        newClipId: `clip-a-split-${3 * SECOND_US}`,
      },
    });
    expect(
      mounted.container
        .querySelector('.timeline-toolbar-drawer-trigger')
        ?.getAttribute('aria-label'),
    ).toBe('Select tool');
  });

  it.each([2 * SECOND_US, 6 * SECOND_US])('does not split at clip edge %s', async (playheadUs) => {
    mounted = await mount({ playheadUs });
    const split = mounted.container.querySelector<HTMLButtonElement>(
      'button[aria-label="Split at playhead"]',
    );

    expect(split?.disabled).toBe(true);
    await click(split!);
    expect(mounted.dispatch).not.toHaveBeenCalled();
  });

  it('does not split a selected clip on a locked track', async () => {
    mounted = await mount({ locked: true });
    const split = mounted.container.querySelector<HTMLButtonElement>(
      'button[aria-label="Split at playhead"]',
    );

    expect(split?.disabled).toBe(true);
    await click(split!);
    expect(mounted.dispatch).not.toHaveBeenCalled();
  });

  it('keeps Split tool as a separate mode and prevents a split without a selection', async () => {
    mounted = await mount();
    await click(
      mounted.container.querySelector<HTMLButtonElement>('.timeline-toolbar-drawer-trigger')!,
    );
    const splitItem = [
      ...mounted.container.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]'),
    ].find((el) => el.textContent?.includes('Split'))!;
    await click(splitItem);

    expect(
      mounted.container.querySelector('[aria-label="Split tool"]')?.getAttribute('aria-pressed'),
    ).toBe('true');
    expect(mounted.dispatch).not.toHaveBeenCalled();
    await unmount(mounted);
    mounted = undefined;

    mounted = await mount({ selectedIds: [] });
    const split = mounted.container.querySelector<HTMLButtonElement>(
      'button[aria-label="Split at playhead"]',
    )!;
    expect(split.disabled).toBe(true);
    await click(split);
    expect(mounted.dispatch).not.toHaveBeenCalled();
  });

  it('commits anchored zoom scrollLeft and --timeline-scroll-left synchronously in useLayoutEffect', async () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    const currentProject = project();
    const noop = vi.fn();
    let latestPps = 100;

    function ControlledTimeline() {
      const [viewport, setViewport] = useState({ originUs: 0, pixelsPerSecond: 100 });
      latestPps = viewport.pixelsPerSecond;
      return (
        <TimelinePanel
          project={currentProject}
          playheadUs={3 * SECOND_US}
          playing={false}
          selectedIds={[]}
          viewport={viewport}
          onViewportChange={setViewport}
          autoFit={false}
          onAutoFitChange={noop}
          onTogglePlayback={noop}
          onSeek={noop}
          onToggleSelection={noop}
          onClearSelection={noop}
          onDispatch={noop}
        />
      );
    }

    await act(async () => root.render(<ControlledTimeline />));
    const scroller = container.querySelector<HTMLDivElement>('.timeline-tracks')!;
    Object.defineProperty(scroller, 'clientWidth', { configurable: true, value: 992 });
    vi.spyOn(scroller, 'getBoundingClientRect').mockReturnValue({
      left: 0,
      top: 0,
      right: 992,
      bottom: 300,
      width: 992,
      height: 300,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    });

    // Playhead at 3s * 100px/s = 300px; with scrollLeft=100px, visible playhead X is 200px.
    scroller.scrollLeft = 100;
    const zoomIn = container.querySelector<HTMLButtonElement>('button[aria-label="Zoom in"]')!;
    await click(zoomIn);

    // Synchronous useLayoutEffect commit: playhead stays pinned at 200px without waiting for rAF.
    expect(latestPps).toBeCloseTo(100 * TIMELINE_ZOOM_STEP_FACTOR, 6);
    const expectedPlayheadAnchoredScroll = 3 * latestPps - 200;
    expect(scroller.scrollLeft).toBeCloseTo(expectedPlayheadAnchoredScroll, 3);
    expect(scroller.style.getPropertyValue('--timeline-scroll-left')).toBe(
      `${scroller.scrollLeft}px`,
    );

    // Scroll playhead off-screen to the left; zoom anchors to viewport center (400px).
    const beforeCenterZoomPps = latestPps;
    scroller.scrollLeft = 500;
    await click(zoomIn);
    const expectedCenterScroll = ((500 + 400) * latestPps) / beforeCenterZoomPps - 400;
    expect(scroller.scrollLeft).toBeCloseTo(expectedCenterScroll, 3);
    expect(scroller.style.getPropertyValue('--timeline-scroll-left')).toBe(
      `${scroller.scrollLeft}px`,
    );

    // Native scroll updates --timeline-scroll-left synchronously.
    await act(async () => {
      scroller.scrollLeft = 140;
      scroller.dispatchEvent(new Event('scroll'));
    });
    expect(scroller.style.getPropertyValue('--timeline-scroll-left')).toBe('140px');

    await act(async () => root.unmount());
    container.remove();
  });

  it('coalesces non-passive Ctrl+Wheel zoom in rAF anchored at pointer and preserves plain wheel scroll', async () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    const currentProject = project();
    const noop = vi.fn();
    const rafQueue: FrameRequestCallback[] = [];
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
      rafQueue.push(cb);
      return rafQueue.length;
    });
    vi.stubGlobal('cancelAnimationFrame', vi.fn());

    const onViewportChangeSpy = vi.fn();
    let latestPps = 100;

    function ControlledTimeline() {
      const [viewport, setViewport] = useState({ originUs: 0, pixelsPerSecond: 100 });
      latestPps = viewport.pixelsPerSecond;
      return (
        <TimelinePanel
          project={currentProject}
          playheadUs={3 * SECOND_US}
          playing={false}
          selectedIds={[]}
          viewport={viewport}
          onViewportChange={(next) => {
            onViewportChangeSpy(next);
            setViewport(next);
          }}
          autoFit={false}
          onAutoFitChange={noop}
          onTogglePlayback={noop}
          onSeek={noop}
          onToggleSelection={noop}
          onClearSelection={noop}
          onDispatch={noop}
        />
      );
    }

    await act(async () => root.render(<ControlledTimeline />));
    const scroller = container.querySelector<HTMLDivElement>('.timeline-tracks')!;
    Object.defineProperty(scroller, 'clientWidth', { configurable: true, value: 992 });
    vi.spyOn(scroller, 'getBoundingClientRect').mockReturnValue({
      left: 0,
      top: 0,
      right: 992,
      bottom: 300,
      width: 992,
      height: 300,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    });
    scroller.scrollLeft = 100;

    // Plain wheel without Ctrl/Meta must NOT be prevented or trigger zoom.
    const plainWheel = new WheelEvent('wheel', {
      deltaY: -40,
      ctrlKey: false,
      metaKey: false,
      cancelable: true,
      bubbles: true,
    });
    scroller.dispatchEvent(plainWheel);
    expect(plainWheel.defaultPrevented).toBe(false);
    expect(rafQueue).toHaveLength(0);

    // Two Ctrl+Wheel events in one frame coalesce into a single rAF zoom anchored at laneX = 200.
    const w1 = new WheelEvent('wheel', {
      deltaY: -20,
      ctrlKey: true,
      clientX: 392,
      cancelable: true,
      bubbles: true,
    });
    const w2 = new WheelEvent('wheel', {
      deltaY: -20,
      ctrlKey: true,
      clientX: 392,
      cancelable: true,
      bubbles: true,
    });
    scroller.dispatchEvent(w1);
    scroller.dispatchEvent(w2);
    expect(w1.defaultPrevented).toBe(true);
    expect(w2.defaultPrevented).toBe(true);
    expect(rafQueue).toHaveLength(1);
    expect(onViewportChangeSpy).not.toHaveBeenCalled();

    await act(async () => {
      rafQueue.shift()!(16);
    });

    const expectedFactor = wheelDeltaToZoomFactor(-40, 0);
    const expectedPps = 100 * expectedFactor;
    expect(onViewportChangeSpy).toHaveBeenCalledOnce();
    expect(latestPps).toBeCloseTo(expectedPps, 6);
    const expectedScrollLeft = ((100 + 200) * expectedPps) / 100 - 200;
    expect(scroller.scrollLeft).toBeCloseTo(expectedScrollLeft, 3);

    await act(async () => root.unmount());
    container.remove();
  });

  it('uses exponential zoom slider and frameZoomLimit ceiling in DualLensPanel', async () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    const projection = {
      lanes: [{ id: 'lane-v1', label: 'V1', sourceTrackId: 'V1', items: [] }],
      nodes: [],
      edges: [],
      traceNodeIds: new Set(),
      traceEdgeIds: new Set(),
      traceSummary: '',
      durationUs: 10 * SECOND_US,
    } as unknown as DualLensProjection;
    let latestPps = 180;

    function ControlledDualLens() {
      const [viewport, setViewport] = useState({ originUs: 0, pixelsPerSecond: 180 });
      latestPps = viewport.pixelsPerSecond;
      return (
        <DualLensPanel
          projection={projection}
          playheadUs={2 * SECOND_US}
          playing={false}
          selectedClipIds={[]}
          onSeek={() => undefined}
          onTogglePlayback={() => undefined}
          onSelectClips={() => undefined}
          onRevealOnTimeline={() => undefined}
          timelineViewport={viewport}
          onTimelineViewportChange={setViewport}
          trackFlags={[]}
          onTrackFlagsChange={() => undefined}
          compositionId="root"
          onDispatch={() => undefined}
        />
      );
    }

    await act(async () => root.render(<ControlledDualLens />));
    const slider = container.querySelector<HTMLInputElement>('input[aria-label="Timeline zoom"]')!;
    expect(slider.min).toBe('0');
    expect(slider.max).toBe('1');
    expect(slider.step).toBe('0.001');

    // Retires the legacy 200 px/s ceiling: stepping in from 180 reaches 243 px/s cleanly.
    const zoomIn = container.querySelector<HTMLButtonElement>('button[aria-label="Zoom in"]')!;
    await click(zoomIn);
    expect(latestPps).toBeCloseTo(180 * TIMELINE_ZOOM_STEP_FACTOR, 6);
    expect(latestPps).toBeGreaterThan(200);

    await act(async () => root.unmount());
    container.remove();
  });
});
