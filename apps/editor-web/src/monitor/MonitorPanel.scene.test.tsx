// @vitest-environment jsdom
import * as raster from '@joy-media/renderer-headless';
import * as quality from '../preview-quality.js';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import {
  applyTransaction,
  compileScenePlacePreset,
  applyScenePlacementToBundle,
} from '@joy-media/commands';
import { createEmptyEditorProject, emptyLookInstancesDocument } from '@joy-media/project-schema';
import type { RenderFrameIR } from '@joy-media/render-ir';
import type {
  BrowserPixiRenderer,
  BrowserVideoFrameBitmap,
} from '@joy-media/renderer-pixi/browser';
import { HtmlSceneSurfaceCache } from '../html-scene-surfaces.js';
import { EDITOR_UI_PREFERENCES_KEY, updateEditorUiPreferences } from '../ui-preferences.js';
import { Scene3dFrameSurfaceRenderer } from '../scene-frame-surface.js';
import {
  emptySpikeProject,
  makeCompositionClip,
  makeVideoClip,
  withClips,
} from '@joy-media/test-fixtures';
import { EditorPanelContext, type EditorPanelContextValue } from '../editor-panel-context.js';
import { createMissingMediaHost } from '../missing-media-host.js';
import { missingAssetIdSet, missingPreviewClips } from '../missing-media.js';
import { MonitorPanel } from './MonitorPanel.js';
import { AgentPreviewProvider } from '../agent-preview-store.js';
import { appAgentPreviewStore } from '../editor-runtime-singletons.js';
import { Scene3DWorkspaceProvider } from '../scene3d-workspace.js';
import { Scene3DPanel } from '../Scene3DPanel.js';
import type { EditorSession } from '../editor-session.js';
import { bindClipToObject } from '../sticker-bindings.js';
import { compileJoyCodeCompoundDraft } from '../joy-code-compound-compiler.js';
import { stageJoyAgentPreview } from '../joy-agent/stage-preview.js';
import { buildTimelineElementsShowcase } from '../timeline-elements-showcase.js';
import { INITIAL_EDITOR_PROJECT } from '../editor-project.js';
import { seedsForCatalogEntry } from '../project-factory.js';
import { REFERENCE_PROJECT } from '@joy-media/test-fixtures';

vi.mock('../JoyCode3DViewer.js', async () => {
  const { createPortal } = await import('react-dom');
  return {
    JoyCode3DViewer: ({ viewportPortal }: { readonly viewportPortal: HTMLElement }) =>
      createPortal(<canvas data-scene-editor="true" />, viewportPortal),
  };
});

// Pixi checks canvas blend support at import time. jsdom has no canvas backend.
vi.hoisted(() => vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null));
const paint = vi.hoisted(() =>
  vi.fn<(frame: RenderFrameIR, bitmaps: Map<string, BrowserVideoFrameBitmap>) => void>(),
);
const rendererState = vi.hoisted(() => ({
  resolution: 1,
  setView: vi.fn<BrowserPixiRenderer['setView']>(),
}));
vi.mock('@joy-media/renderer-pixi/browser', () => ({
  createBrowserPixiRenderer: async () => ({
    nodeBounds: vi.fn(),
    render: paint,
    setView: rendererState.setView,
    setPixelScale: vi.fn(),
    destroy: vi.fn(),
    get resolution() {
      return rendererState.resolution;
    },
  }),
}));

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  paint.mockClear();
  rendererState.setView.mockClear();
  rendererState.resolution = 1;
  appAgentPreviewStore.clear();
});

async function mountScene(withEditor = false, opaqueV2 = false) {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      disconnect() {}
      unobserve() {}
    },
  );
  const { visual: emptyVisual } = createEmptyEditorProject({
    projectId: 'monitor-scene',
    title: 'Monitor scene',
    now: '2026-12-13T00:00:00.000Z',
    width: 320,
    height: 180,
    fps: 30,
  });
  const emptyTimeline = emptySpikeProject({ durationUs: 4_000_000 });
  const timeline = opaqueV2
    ? withClips(emptyTimeline, 'track-1', [makeVideoClip('opaque-v2', 0, 4_000_000)])
    : emptyTimeline;
  const visual = opaqueV2
    ? bindClipToObject(
        {
          ...emptyVisual,
          visualObjects: {
            'opaque-v2-shape': {
              id: 'opaque-v2-shape',
              kind: 'shape',
              shape: 'rectangle',
              transform: {
                x: 0,
                y: 0,
                rotationDeg: 0,
                scaleX: 4,
                scaleY: 4,
                opacity: 1,
                crop: { left: 0, top: 0, right: 0, bottom: 0 },
              },
            },
          },
        },
        'opaque-v2',
        'opaque-v2-shape',
      )
    : emptyVisual;
  const placement = compileScenePlacePreset({
    project: visual,
    timeline,
    presetId: 'stylized-character',
    targetTrack: 'new-visual-track',
    startUs: 1_000_000,
    durationUs: 2_000_000,
  });
  const applied = applyScenePlacementToBundle(
    { timeline, visual, lookInstances: emptyLookInstancesDocument(visual.id) },
    placement,
  );
  const session = {
    visualProject: applied.visual,
    timelineProject: applied.timeline,
    projectRevisionId: 'monitor-scene-revision',
    historyEntries: [],
    historyCursorSequence: 0,
    dispatchCompound: vi.fn(),
  };
  const get = vi.fn<(id: string) => Promise<Blob | undefined>>(async () => undefined);
  const cache = async () => ({ get, put: vi.fn() });
  const missing = opaqueV2 ? [] : await createMissingMediaHost(session, cache).list();
  expect(missing).toEqual([]);
  expect(get).not.toHaveBeenCalled();
  const ids = missingAssetIdSet(missing);
  expect(missingPreviewClips(applied.timeline, ids)).toEqual([]);
  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container);
  const noop = () => undefined;
  async function seek(
    playheadUs: number,
    visualProject = applied.visual,
    playing = false,
    timelineProject = applied.timeline,
    selectedIds: readonly string[] = [],
    visible = true,
  ) {
    const context = {
      ...session,
      session,
      timelineProject,
      visualProject,
      storage: localStorage,
      state: { selectedIds, playheadUs, playing },
      missingAssetIds: ids,
      confirmedMissingAssetIds: ids,
      clipFrameCache: new Map(),
      clipFrameTick: 0,
      loadProjectAssetBlob: get,
      stickerTick: 0,
      togglePlayback: noop,
      seek: noop,
      dispatchProject: noop,
      bumpProjectRevision: noop,
      showToast: noop,
      selectClips: noop,
      toggleSelection: noop,
      clearSelection: noop,
    } as unknown as EditorPanelContextValue;
    await act(async () => {
      root.render(
        <EditorPanelContext.Provider value={context}>
          {withEditor ? (
            <AgentPreviewProvider store={appAgentPreviewStore}>
              <Scene3DWorkspaceProvider>
                <MonitorPanel agentPreviewSurfaceVisible={visible} />
                <Scene3DPanel
                  session={session as unknown as EditorSession}
                  onAdd3DRender={async () => undefined}
                />
              </Scene3DWorkspaceProvider>
            </AgentPreviewProvider>
          ) : (
            <MonitorPanel />
          )}
        </EditorPanelContext.Provider>,
      );
    });
    await act(async () => {
      await vi.dynamicImportSettled();
    });
    expect(paint.mock.calls.length, container.textContent ?? '').toBeGreaterThan(0);
    return paint.mock.calls.at(-1)!;
  }
  async function close() {
    await act(async () => root.unmount());
    container.remove();
  }
  return { seek, close, placement, session, visual, timeline, applied, cache, get, container };
}

it('hosts a sandboxed HTML scene only during its visible timeline occurrence', async () => {
  const { seek, close } = await mountScene();
  const { timeline, visual } = buildTimelineElementsShowcase();
  const frame = () => document.querySelector('iframe[title="joy-scene:showcase-scene3d-object"]');
  try {
    await seek(0, visual, false, timeline);
    expect(frame()).toBeNull();
    await seek(2_000_000, visual, false, timeline);
    const activeFrame = frame();
    expect(activeFrame?.getAttribute('sandbox')).toBe('allow-scripts');
    await seek(2_500_000, visual, false, timeline);
    expect(frame()).toBe(activeFrame);
    await seek(12_000_000, visual, false, timeline);
    expect(frame()).toBeNull();
  } finally {
    await close();
  }
});

it.each([
  ['full', 1.75],
  ['half', 0.875],
  ['quarter', 0.4375],
] as const)(
  'requests %s HTML scene density in play and pause without a stale worker resolution',
  async (mode, expectedPixelScale) => {
    const saved = localStorage.getItem(EDITOR_UI_PREFERENCES_KEY);
    updateEditorUiPreferences(localStorage, (current) => ({
      ...current,
      monitorPreview: { quality: mode },
    }));
    vi.stubGlobal('devicePixelRatio', 1.75);
    rendererState.resolution = 0.25;
    const sync = vi.spyOn(HtmlSceneSurfaceCache.prototype, 'sync').mockResolvedValue(new Map());
    const { seek, close } = await mountScene();
    const { timeline, visual } = buildTimelineElementsShowcase();
    try {
      await seek(2_000_000, visual, true, timeline);
      const requestedView = rendererState.setView.mock.calls.at(-1)!;
      expect(requestedView[2]).toBe(expectedPixelScale);
      const density = requestedView[2]! * requestedView[0]!.zoom;
      expect(sync.mock.calls.at(-1)?.[0]).toHaveProperty('showcase-scene3d-object');
      expect(sync.mock.calls.at(-1)?.[2]?.pixelScale).toBe(density);

      await seek(2_000_000, visual, false, timeline);
      expect(sync.mock.calls.at(-1)?.[2]?.pixelScale).toBe(density);
      expect(rendererState.resolution).toBe(0.25);
    } finally {
      await close();
      if (saved === null) localStorage.removeItem(EDITOR_UI_PREFERENCES_KEY);
      else localStorage.setItem(EDITOR_UI_PREFERENCES_KEY, saved);
    }
  },
);

it('keeps Auto adaptive while playing and requests current full density on pause', async () => {
  const saved = localStorage.getItem(EDITOR_UI_PREFERENCES_KEY);
  updateEditorUiPreferences(localStorage, (current) => ({
    ...current,
    monitorPreview: { quality: 'auto' },
  }));
  vi.stubGlobal('devicePixelRatio', 1.75);
  rendererState.resolution = 0.4375;
  const choose = vi
    .spyOn(quality, 'chooseAutoPreviewQuality')
    .mockImplementation((_measured, _duration, _rate, state) => ({ quality: 'quarter', state }));
  const sync = vi.spyOn(HtmlSceneSurfaceCache.prototype, 'sync').mockResolvedValue(new Map());
  const { seek, close } = await mountScene();
  const { timeline, visual } = buildTimelineElementsShowcase();
  try {
    await seek(2_000_000, visual, true, timeline);
    expect(choose).toHaveBeenCalled();
    const reducedView = rendererState.setView.mock.calls.at(-1)!;
    expect(reducedView[2]).toBe(0.4375);
    expect(sync.mock.calls.at(-1)?.[2]?.pixelScale).toBe(reducedView[2]! * reducedView[0]!.zoom);

    await seek(2_000_000, visual, false, timeline);
    const requestedView = rendererState.setView.mock.calls.at(-1)!;
    expect(requestedView[2]).toBe(1.75);
    expect(sync.mock.calls.at(-1)?.[2]?.pixelScale).toBe(
      requestedView[2]! * requestedView[0]!.zoom,
    );
    expect(rendererState.resolution).toBe(0.4375);

    choose.mockImplementation((_measured, _duration, _rate, state) => ({ quality: 'half', state }));
    await seek(2_000_000, visual, true, timeline);
    const halfView = rendererState.setView.mock.calls.at(-1)!;
    expect(halfView[2]).toBe(0.875);
    expect(sync.mock.calls.at(-1)?.[2]?.pixelScale).toBe(halfView[2]! * halfView[0]!.zoom);

    choose.mockImplementation((_measured, _duration, _rate, state) => ({ quality: 'full', state }));
    await seek(2_033_334, visual, true, timeline);
    const fullView = rendererState.setView.mock.calls.at(-1)!;
    expect(fullView[2]).toBe(1.75);
    expect(sync.mock.calls.at(-1)?.[2]?.pixelScale).toBe(fullView[2]! * fullView[0]!.zoom);
  } finally {
    await close();
    if (saved === null) localStorage.removeItem(EDITOR_UI_PREFERENCES_KEY);
    else localStorage.setItem(EDITOR_UI_PREFERENCES_KEY, saved);
  }
});

it('applies a character preset without a file, paints the idle take on seek and reports broken scenes separately from missing PNGs', async () => {
  const { seek, close, placement, session, applied, cache, get, container } = await mountScene();
  try {
    const [frame, bitmaps] = await seek(1_000_000);
    expect(frame.nodes).toContainEqual(
      expect.objectContaining({
        id: placement.objectId,
        kind: 'video-frame',
        width: 320,
        height: 180,
        sourceTimeUs: 0,
      }),
    );
    const first = bitmaps.get(placement.objectId)!;
    expect(first.data.some((v, i) => i % 4 === 3 && v > 0)).toBe(true);
    const [scrubbed, moved] = await seek(1_500_000);
    expect(scrubbed.nodes).toContainEqual(
      expect.objectContaining({
        id: placement.objectId,
        sourceTimeUs: 500_000,
      }),
    );
    expect(moved.get(placement.objectId)!.data.some((v, i) => v !== first.data[i])).toBe(true);
    const [ended, cleared] = await seek(3_000_000);
    expect(ended.nodes.some((node) => node.id === placement.objectId)).toBe(false);
    expect(cleared.has(placement.objectId)).toBe(false);
    expect(get).not.toHaveBeenCalled();
    await seek(1_000_000, { ...applied.visual, sceneDocuments: {} });
    expect(container.textContent).toContain('SceneDocumentV1');
    expect(container.textContent).not.toContain('Media offline');
  } finally {
    await close();
  }
  const baked = {
    ...applied.visual,
    sceneDocuments: {},
    sceneClips: {},
    assets: {
      [placement.assetId]: {
        ...applied.visual.assets[placement.assetId]!,
        descriptor: { mimeType: 'image/png' },
      },
    },
  };
  const rows = await createMissingMediaHost({ ...session, visualProject: baked }, cache).list();
  expect(rows.map((row) => row.assetId)).toEqual([placement.assetId]);
});

it('keeps painting 2D layers while playback ticks share a cold texture and paints only the latest scene sample', async () => {
  const { seek, close, placement, applied, get, container } = await mountScene();
  const scene = applied.visual.sceneDocuments![placement.sceneId]!;
  const [materialId, material] = Object.entries(scene.materials)[0]!;
  const ref = 'assets/textures/cold.png';
  const textured = {
    ...applied.visual,
    visualObjects: {
      ...applied.visual.visualObjects,
      overlay: {
        id: 'overlay',
        kind: 'shape' as const,
        shape: 'rectangle' as const,
        transform: applied.visual.visualObjects[placement.objectId]!.transform,
      },
    },
    sceneDocuments: {
      [scene.id]: {
        ...scene,
        materials: {
          ...scene.materials,
          [materialId]: { ...material, baseColorTexture: ref },
        },
      },
    },
    assets: {
      ...applied.visual.assets,
      cold: { id: 'cold', kind: 'image' as const, displayName: ref },
    },
  };
  let release!: (blob: Blob) => void;
  const cold = new Promise<Blob>((resolve) => {
    release = resolve;
  });
  get.mockReturnValue(cold);
  const closeBitmap = vi.fn();
  vi.stubGlobal('createImageBitmap', async () => ({ width: 1, height: 1, close: closeBitmap }));
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({
    drawImage: vi.fn(),
    getImageData: () => ({ width: 1, height: 1, data: new Uint8ClampedArray([255, 0, 0, 255]) }),
  } as never);
  try {
    for (const tick of [1_000_000, 1_033_333, 1_066_667, 1_100_000]) {
      const [frame, bitmaps] = await seek(tick, textured, true);
      expect(frame.timeUs).toBe(tick);
      expect(frame.nodes.some((node) => node.id === 'overlay')).toBe(true);
      expect(bitmaps.has(placement.objectId)).toBe(false);
    }
    expect(get, container.textContent ?? '').toHaveBeenCalledExactlyOnceWith('cold');
    await act(async () => {
      release(new Blob(['texture']));
    });
    const scenes = paint.mock.calls.filter(([, bitmaps]) => bitmaps.has(placement.objectId));
    expect(scenes.length, container.textContent ?? '').toBeGreaterThan(0);
    for (const [frame] of scenes) {
      expect(frame.timeUs).toBe(1_100_000);
      expect(frame.nodes).toContainEqual(
        expect.objectContaining({ id: placement.objectId, sourceTimeUs: 100_000 }),
      );
    }
    expect(closeBitmap).toHaveBeenCalledTimes(1);
    await seek(1_133_333, textured, true);
    expect(get).toHaveBeenCalledTimes(1);
  } finally {
    await close();
  }
});

it('includes CPU scene raster time in Auto even when the Pixi paint is fast', async () => {
  const { seek, close, placement, applied } = await mountScene();
  let elapsed = 0;
  vi.spyOn(performance, 'now').mockImplementation(() => elapsed);
  const render = raster.renderHeadlessScene3D;
  vi.spyOn(raster, 'renderHeadlessScene3D').mockImplementation((input) => {
    const result = render(input);
    if (input.width === 320) elapsed += 70;
    return result;
  });
  const choose = vi.spyOn(quality, 'chooseAutoPreviewQuality');
  try {
    const [, bitmaps] = await seek(1_000_000, applied.visual, true);
    expect(choose.mock.calls.filter(([level, ms]) => level === 'full' && ms === 70)).toHaveLength(
      1,
    );
    expect(bitmaps.get(placement.objectId)?.width).toBe(160);
  } finally {
    await close();
  }
});

it('holds only the still-active nested scene bitmap with its original key while a new sample is pending', async () => {
  const { seek, close, placement, applied } = await mountScene();
  const rootId = applied.timeline.rootCompositionId;
  const root = applied.timeline.compositions[rootId]!;
  // Both parent clips remain visible at 3.2s. Their shared [1,3) child
  // is active only through the second parent, at child time 2.2s.
  const nestedTimeline = {
    ...applied.timeline,
    compositions: {
      child: { ...root, id: 'child' },
      [rootId]: {
        ...root,
        durationUs: 5_000_000,
        tracks: ['early', 'late'].map((id, order) => ({
          id: 'track-' + id,
          order,
          enabled: true,
          kind: 'video' as const,
          clips: [makeCompositionClip(id, order * 1_000_000, 4_000_000, 'child')],
        })),
      },
    },
  };
  const object = applied.visual.visualObjects[placement.objectId]!;
  const nestedVisual = {
    ...applied.visual,
    visualObjects: { [object.id]: { ...object, transform: { ...object.transform, opacity: 0.6 } } },
    sceneClips: { [placement.clipId]: { ...placement.sceneClip, compositionId: 'child' } },
  };
  let release!: () => void;
  const pause = new Promise<void>((resolve) => {
    release = resolve;
  });
  try {
    const [, initial] = await seek(2_500_000, nestedVisual, false, nestedTimeline);
    const second = 'scene3d-occurrence:late/' + placement.clipId;
    expect(initial.has(object.id)).toBe(true);
    expect(initial.has(second)).toBe(true);
    const original = Scene3dFrameSurfaceRenderer.prototype.renderActiveOccurrences;
    vi.spyOn(
      Scene3dFrameSurfaceRenderer.prototype,
      'renderActiveOccurrences',
    ).mockImplementationOnce(async function (this: Scene3dFrameSurfaceRenderer, input) {
      await pause;
      return original.call(this, input);
    });
    const [frame, held] = await seek(3_200_000, nestedVisual, true, nestedTimeline);
    expect(frame.timeUs).toBe(3_200_000);
    expect(held.has(object.id)).toBe(false);
    expect(held.get(second)).toBe(initial.get(second));
    expect(frame.nodes.filter((node) => node.kind === 'video-frame')).toEqual([
      expect.objectContaining({ id: second, opacity: 0.6 }),
    ]);
    await act(async () => {
      release();
    });
    const [, ready] = paint.mock.calls.at(-1)!;
    expect(ready.has(second)).toBe(false);
    expect(ready.has(object.id)).toBe(true);
  } finally {
    release();
    await close();
  }
});

it('returns from 3D edit for playback, staged review, or invalid selection and waits for a visible Program paint', async () => {
  const { seek, close, placement, session, applied, container } = await mountScene(true);
  const sceneCanvas = () => container.querySelector('canvas[data-scene-editor]');
  const edit = async () => {
    const button = [...container.querySelectorAll('button')].find(
      (item) => item.textContent === 'Edit 3D',
    )!;
    await act(async () => {
      button.click();
      await vi.dynamicImportSettled();
    });
    expect(sceneCanvas()?.closest('.monitor-scene-edit-slot')).toBeTruthy();
    expect(container.querySelector('.monitor-canvas-wrap')).toBeNull();
  };
  const seekSelected = (playing = false, visible = true) =>
    seek(1_500_000, applied.visual, playing, applied.timeline, [placement.clipId], visible);
  try {
    await seekSelected();
    const programStage = container.querySelector('.monitor-canvas-wrap');
    const monitorHost = container.querySelector('.monitor-panel');
    await edit();
    expect(sceneCanvas()?.closest('.monitor-panel')).toBe(monitorHost);
    const beforePlayback = paint.mock.calls.length;
    await seek(1_750_000, applied.visual, false, applied.timeline, [placement.clipId]);
    expect(paint.mock.calls.length).toBe(beforePlayback);
    await seekSelected(true);
    expect(sceneCanvas()).toBeNull();
    expect(container.querySelector('.monitor-canvas-wrap')).toBe(programStage);
    expect(paint.mock.calls.length).toBeGreaterThan(beforePlayback);
    await seekSelected();
    await edit();

    await act(async () => {
      appAgentPreviewStore.publish({
        runId: 'staged-while-editing',
        baseRevision: session.projectRevisionId,
        document: { canonical: applied.visual, preview: { ...applied.visual, title: 'Preview' } },
      });
    });
    expect(sceneCanvas()).toBeNull();
    expect(container.querySelector('.monitor-canvas-wrap')).toBeTruthy();
    await vi.waitFor(async () => {
      await act(async () => undefined);
      expect(appAgentPreviewStore.getBundle()?.readiness.document).toBe('acknowledged');
    });

    await act(async () => appAgentPreviewStore.clear());
    await edit();
    await seekSelected(false, false);
    expect(sceneCanvas()).toBeNull();
    await act(async () => {
      appAgentPreviewStore.publish({
        runId: 'staged-while-hidden',
        baseRevision: session.projectRevisionId,
        document: {
          canonical: applied.visual,
          preview: { ...applied.visual, title: 'Hidden preview' },
        },
      });
    });
    expect(appAgentPreviewStore.getBundle()?.readiness.document).toBe('pending');
    await seekSelected();
    await vi.waitFor(async () => {
      await act(async () => undefined);
      expect(appAgentPreviewStore.getBundle()?.readiness.document).toBe('acknowledged');
    });

    await act(async () => appAgentPreviewStore.clear());
    await edit();
    await seek(1_500_000, applied.visual, false, applied.timeline, ['unbound-clip']);
    expect(sceneCanvas()).toBeNull();
    expect(container.querySelector('.monitor-canvas-wrap')).toBeTruthy();
  } finally {
    await close();
  }
});

it('stages a character over an opaque V2 layer at the same z-order as the approved scene', async () => {
  const { seek, close, visual, timeline, session } = await mountScene(true, true);
  const stagedSession = { ...session, visualProject: visual, timelineProject: timeline };
  const draft = compileJoyCodeCompoundDraft({
    planId: 'staged-scene-above-opaque-v2',
    baseRevision: session.projectRevisionId,
    timeline,
    visualProject: visual,
    registeredAssetIds: [],
    operations: [
      {
        id: 'place-character',
        dependsOn: [],
        kind: 'scene.placePreset',
        presetId: 'stylized-character',
        targetTrack: 'new-visual-track',
        startUs: 1_000_000,
        durationUs: 2_000_000,
      },
    ],
  });
  let acknowledgedPaint: (typeof paint.mock.calls)[number] | undefined;
  const unsubscribe = appAgentPreviewStore.subscribe(() => {
    if (appAgentPreviewStore.getBundle()?.readiness.document !== 'acknowledged') return;
    acknowledgedPaint ??= paint.mock.calls.at(-1);
  });
  try {
    expect(draft.ok).toBe(true);
    if (!draft.ok || draft.timeline === undefined) throw new Error('Expected a staged timeline');
    const adoptedTimeline = applyTransaction(timeline, draft.timeline).project;
    await seek(1_500_000, visual, false, timeline);
    await act(async () =>
      stageJoyAgentPreview(appAgentPreviewStore, stagedSession as unknown as EditorSession, draft),
    );
    await vi.waitFor(() => expect(acknowledgedPaint).toBeDefined());

    const getLayers = ([frame, bitmaps]: (typeof paint.mock.calls)[number]) => {
      const opaque = frame.nodes.find((node) => node.id === 'opaque-v2-shape');
      const scene = frame.nodes.find((node) => node.kind === 'video-frame' && bitmaps.has(node.id));
      expect(opaque?.opacity).toBe(1);
      expect(scene).toBeDefined();
      expect(scene!.zIndex).toBeGreaterThan(opaque!.zIndex);
      const bitmap = bitmaps.get(scene!.id)!;
      expect(bitmap.data.some((value, index) => index % 4 === 3 && value === 255)).toBe(true);
      return { opaqueZ: opaque!.zIndex, sceneZ: scene!.zIndex, rgba: bitmap.data };
    };

    const stagedLayers = getLayers(acknowledgedPaint!);
    await act(async () => appAgentPreviewStore.clear());
    const approvedLayers = getLayers(await seek(1_500_000, draft.document, false, adoptedTimeline));
    expect(approvedLayers).toEqual(stagedLayers);
  } finally {
    unsubscribe();
    await close();
  }
});

it('reports the active staged scene failure and clears it after a successful repaint', async () => {
  const { seek, close, session, applied } = await mountScene(true);
  try {
    const broken = { ...applied.visual, sceneDocuments: {} };
    await act(async () => {
      appAgentPreviewStore.publish({
        runId: 'broken-scene',
        baseRevision: session.projectRevisionId,
        document: { canonical: applied.visual, preview: broken },
      });
    });
    await seek(1_000_000);
    await vi.waitFor(() =>
      expect(appAgentPreviewStore.getBundle()?.failure).toBe('scene-render-failed'),
    );
    expect(appAgentPreviewStore.getBundle()?.readiness.document).toBe('pending');
    await act(async () => {
      appAgentPreviewStore.publish({
        runId: 'repaired-scene',
        baseRevision: session.projectRevisionId,
        document: { canonical: applied.visual, preview: applied.visual },
      });
    });
    await seek(1_000_000);
    await vi.waitFor(() =>
      expect(appAgentPreviewStore.getBundle()?.readiness.document).toBe('acknowledged'),
    );
    expect(appAgentPreviewStore.getBundle()?.failure).toBeUndefined();
  } finally {
    await close();
  }
});

it('never renders unmaterialized local-sample overlays or deleted/orphaned text objects on Program Monitor', async () => {
  const { seek, close } = await mountScene();
  const { timeline: localTimeline, visual: localVisual } = seedsForCatalogEntry({
    id: INITIAL_EDITOR_PROJECT.id,
    title: 'Local editor project',
    createdAt: '1970-01-01T00:00:00.000Z',
    updatedAt: '1970-01-01T00:00:00.000Z',
    timelineProjectId: REFERENCE_PROJECT.id,
    visualProjectId: INITIAL_EDITOR_PROJECT.id,
  });
  try {
    // Playhead inside Sample intro (2s), Sample product (12s), and Sample outro (25s):
    // none of the hidden non-timeline seed overlays (intro-title, scene-title,
    // product-image, scene-lower-third, outro-shape) may draw on the Program Monitor.
    for (const timeUs of [2_000_000, 12_000_000, 25_000_000]) {
      const [frame] = await seek(timeUs, localVisual, false, localTimeline);
      const nodeIds = frame.nodes.map((node) => node.id);
      for (const phantom of [
        'intro-title',
        'scene-title',
        'product-image',
        'scene-lower-third',
        'outro-shape',
      ]) {
        expect(nodeIds).not.toContain(phantom);
      }
    }

    // Even when a deleted text clip leaves a stale mirror clip in visual.compositions
    // and an orphaned visualObject, an empty timeline must render zero text nodes.
    const emptyTimeline = emptySpikeProject({ durationUs: 10_000_000 });
    const staleTextVisual = {
      ...localVisual,
      id: 'hadi-test',
      pluginData: { 'joy.clipObjects': { 'deleted-text-clip': 'orphaned-text-obj' } },
      compositions: {
        ...localVisual.compositions,
        root: {
          ...localVisual.compositions.root!,
          tracks: [
            {
              id: 'V1',
              kind: 'video' as const,
              name: 'Text',
              order: 0,
              enabled: true,
              locked: false,
              clips: [
                {
                  id: 'deleted-text-clip',
                  kind: 'video' as const,
                  assetId: 'joy.text:clean-title',
                  startUs: 0,
                  durationUs: 5_000_000,
                  sourceInUs: 0,
                },
              ],
            },
          ],
        },
      },
      visualObjects: {
        'orphaned-text-obj': {
          id: 'orphaned-text-obj',
          kind: 'text' as const,
          text: 'A Better Story',
          transform: INITIAL_EDITOR_PROJECT.visualObjects['intro-title']!.transform,
        },
        'unbound-text-obj': {
          id: 'unbound-text-obj',
          kind: 'text' as const,
          text: 'Unbound Ghost',
          transform: INITIAL_EDITOR_PROJECT.visualObjects['intro-title']!.transform,
        },
      },
    };
    const [emptyFrame] = await seek(1_000_000, staleTextVisual, false, emptyTimeline);
    expect(emptyFrame.nodes.filter((node) => node.kind === 'text')).toEqual([]);
  } finally {
    await close();
  }
});
