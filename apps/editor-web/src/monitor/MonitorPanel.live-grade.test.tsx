// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createEmptyEditorProject,
  createIdentityColorGrade,
  type ColorGradeV2,
  type JoyProjectV1,
  type SpikeProject,
} from '@joy-media/project-schema';
import type { VisualObjectTransaction } from '@joy-media/property-system';
import {
  flattenRenderNodes,
  nodeBoundsFromBox,
  type RenderFrameIR,
  type VideoFrameNode,
} from '@joy-media/render-ir';
import type {
  BrowserPixiRenderer,
  BrowserVideoFrameBitmap,
} from '@joy-media/renderer-pixi/browser';
import { videoFrameNodeFromDecoded } from '@joy-media/playback-engine';
import { EditorPanelContext, type EditorPanelContextValue } from '../editor-panel-context.js';
import { EditorSession } from '../editor-session.js';
import { colorGradeBypass } from '../color-grade-bypass.js';
import {
  buildGradeForLookAssignment,
  buildGradeForLookBypassToggle,
} from '../enhance-looks-grade.js';
import { MonitorPanel } from './MonitorPanel.js';
import { bindClipToObject } from '../sticker-bindings.js';
import type { PreviewBounds, PreviewRequest, PreviewResponse } from './monitor-pixi-protocol.js';

vi.hoisted(() => vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null));

const harness = vi.hoisted(() => ({
  workerRenders: [] as Array<{
    frame: RenderFrameIR;
    bitmaps: ReadonlyMap<string, BrowserVideoFrameBitmap>;
    changedIds: string[];
  }>,
  windowRenders: [] as Array<{
    frame: RenderFrameIR;
    bitmaps: ReadonlyMap<string, BrowserVideoFrameBitmap>;
  }>,
}));

vi.mock('@joy-media/renderer-pixi/browser', () => ({
  createBrowserPixiRenderer: async () => {
    let lastFrame: RenderFrameIR | undefined;
    const renderer: BrowserPixiRenderer = {
      canvas: document.createElement('canvas'),
      width: 1920,
      height: 1080,
      resolution: 1,
      setView: vi.fn(),
      setPixelScale: vi.fn(),
      nodeBounds: (id: string) => {
        const node = lastFrame?.nodes.find((n) => n.id === id);
        if (node === undefined || node.kind === 'transition' || node.kind === 'group')
          return undefined;
        return nodeBoundsFromBox(id, node.transform, { x: 0, y: 0, width: 1280, height: 720 });
      },
      render: (frame, bitmaps = new Map()) => {
        lastFrame = frame;
        harness.windowRenders.push({ frame, bitmaps: new Map(bitmaps) });
        return {
          width: frame.viewport.width,
          height: frame.viewport.height,
          drawCalls: frame.nodes.length,
          reused: 0,
          created: frame.nodes.length,
        };
      },
      readPixels: vi.fn(),
      destroy: vi.fn(),
    };
    return renderer;
  },
}));

/** Simulates the real monitor-pixi.worker.ts bitmap retention & bounds reply contract. */
class InMemoryMonitorWorker {
  readonly terminate = vi.fn();
  onmessage: ((event: { data: PreviewResponse }) => void) | null | undefined;
  onerror: ((event: { message?: string; preventDefault(): void }) => void) | null | undefined;
  onmessageerror: (() => void) | null | undefined;
  private bitmaps = new Map<string, BrowserVideoFrameBitmap>();

  postMessage(request: PreviewRequest): void {
    queueMicrotask(() => {
      if (request.kind === 'init' || request.kind === 'view') {
        this.onmessage?.({ data: { id: request.id, resolution: 1 } });
        return;
      }
      if (request.kind === 'frame') {
        const { media } = request;
        const next = new Map<string, BrowserVideoFrameBitmap>();
        for (const id of media.bitmapIds) {
          const bitmap = media.changed.get(id) ?? this.bitmaps.get(id);
          if (bitmap !== undefined) next.set(id, bitmap);
        }
        this.bitmaps = next;
        harness.workerRenders.push({
          frame: media.frame,
          bitmaps: new Map(this.bitmaps),
          changedIds: [...media.changed.keys()],
        });
        const bounds: PreviewBounds = [];
        for (const node of flattenRenderNodes(media.frame.nodes)) {
          if (node.kind === 'transition') continue;
          const width = node.kind === 'text' ? 600 : node.width;
          const height = node.kind === 'text' ? 80 : node.height;
          bounds.push([
            node.id,
            nodeBoundsFromBox(node.id, node.transform, { x: 0, y: 0, width, height }),
          ]);
        }
        this.onmessage?.({ data: { id: request.id, resolution: 1, bounds } });
      }
    });
  }
}

let savedTransfer: PropertyDescriptor | undefined;

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  if (savedTransfer === undefined)
    Reflect.deleteProperty(HTMLCanvasElement.prototype, 'transferControlToOffscreen');
  else
    Object.defineProperty(HTMLCanvasElement.prototype, 'transferControlToOffscreen', savedTransfer);
  savedTransfer = undefined;
  harness.workerRenders.length = 0;
  harness.windowRenders.length = 0;
});

function buildQaReleaseProject(): {
  timeline: SpikeProject;
  visual: JoyProjectV1;
  clipAId: string;
  assetAId: string;
  rtlTitleObjectId: string;
} {
  const clipAId = 'clip-folder-import-qa-a';
  const clipBId = 'clip-folder-import-qa-b';
  const rtlClipId = 'clip-text-rtl-editorial-title';
  const engClipId = 'clip-text-clean-title';
  const assetAId = 'folder-import-qa-a';
  const assetBId = 'folder-import-qa-b';
  const rtlTitleObjectId = 'text-rtl-editorial-title';
  const engTitleObjectId = 'text-clean-title';
  const controllerAId = `media-controller-${clipAId}`;
  const controllerBId = `media-controller-${clipBId}`;

  const { timeline: emptyTimeline, visual: emptyVisual } = createEmptyEditorProject({
    projectId: 'qa-release-verify',
    title: 'QA Release Verify',
    now: '2026-12-23T00:00:00.000Z',
    width: 1920,
    height: 1080,
    fps: 30,
  });

  const timeline: SpikeProject = {
    ...emptyTimeline,
    compositions: {
      root: {
        ...emptyTimeline.compositions.root!,
        durationUs: 60_000_000,
        tracks: [
          {
            id: 'track-0',
            kind: 'video',
            family: 'visual',
            name: 'Visual 1',
            order: 1,
            enabled: true,
            clips: [
              {
                id: clipAId,
                kind: 'video',
                assetId: assetAId,
                startUs: 0,
                durationUs: 6_000_000,
                sourceInUs: 0,
              },
              {
                id: engClipId,
                kind: 'video',
                assetId: 'joy.text:clean-title',
                startUs: 8_000_000,
                durationUs: 5_000_000,
                sourceInUs: 0,
              },
            ],
          },
          {
            id: 'track-1',
            kind: 'video',
            family: 'audio',
            name: 'Audio 1',
            order: 0,
            enabled: true,
            clips: [],
          },
          {
            id: 'V1',
            kind: 'video',
            family: 'visual',
            name: 'Visual 2',
            order: 2,
            enabled: true,
            clips: [
              {
                id: clipBId,
                kind: 'video',
                assetId: assetBId,
                startUs: 0,
                durationUs: 4_000_000,
                sourceInUs: 0,
              },
            ],
          },
          {
            id: 'V2',
            kind: 'video',
            family: 'visual',
            name: 'Visual 3',
            order: 3,
            enabled: true,
            clips: [
              {
                id: rtlClipId,
                kind: 'video',
                assetId: 'joy.text:rtl-editorial-title',
                startUs: 3_000_000,
                durationUs: 5_000_000,
                sourceInUs: 0,
              },
            ],
          },
        ],
      },
    },
  };

  const monochrome: ColorGradeV2 = {
    ...createIdentityColorGrade(),
    enabled: true,
    lut: { builtIn: 'monochrome', intensity: 1 },
  };

  let visual: JoyProjectV1 = {
    ...emptyVisual,
    assets: {
      [assetAId]: {
        id: assetAId,
        kind: 'video',
        displayName: 'qa-clip-a.mp4',
        sha256: 'a'.repeat(64),
        bytes: 2_421_516,
        descriptor: { mimeType: 'video/mp4', durationUs: 6_000_000, width: 1280, height: 720 },
      },
      [assetBId]: {
        id: assetBId,
        kind: 'video',
        displayName: 'qa-clip-b.mp4',
        sha256: 'b'.repeat(64),
        bytes: 76_661,
        descriptor: { mimeType: 'video/mp4', durationUs: 4_000_000, width: 1280, height: 720 },
      },
    },
    compositions: {
      root: {
        ...emptyVisual.compositions.root!,
        tracks: [
          {
            id: 'caption-track',
            kind: 'caption',
            name: 'Captions',
            order: 0,
            enabled: true,
            locked: false,
            clips: [],
          },
          {
            id: 'V1',
            kind: 'video',
            family: 'visual',
            name: 'Visual 2',
            order: 2,
            enabled: true,
            locked: false,
            clips: [
              {
                id: clipBId,
                kind: 'video',
                assetId: assetBId,
                startUs: 0,
                durationUs: 4_000_000,
                sourceInUs: 0,
              },
            ],
          },
          {
            id: 'V2',
            kind: 'video',
            name: 'Visual 3',
            order: 3,
            enabled: true,
            locked: false,
            clips: [
              {
                id: rtlClipId,
                kind: 'video',
                assetId: 'joy.text:rtl-editorial-title',
                startUs: 3_000_000,
                durationUs: 5_000_000,
                sourceInUs: 0,
              },
            ],
          },
          {
            id: 'track-0',
            kind: 'video',
            name: 'Visual 1',
            order: 4,
            enabled: true,
            locked: false,
            clips: [
              {
                id: engClipId,
                kind: 'video',
                assetId: 'joy.text:clean-title',
                startUs: 8_000_000,
                durationUs: 5_000_000,
                sourceInUs: 0,
              },
            ],
          },
        ],
      },
    },
    clipColorGrades: { [clipAId]: monochrome },
    visualObjects: {
      [controllerAId]: {
        id: controllerAId,
        kind: 'null',
        assetId: assetAId,
        transform: {
          x: 0,
          y: 0,
          scaleX: 1.5,
          scaleY: 1.5,
          rotationDeg: 0,
          opacity: 1,
          crop: { left: 0, top: 0, right: 0, bottom: 0 },
        },
      },
      [controllerBId]: {
        id: controllerBId,
        kind: 'null',
        assetId: assetBId,
        transform: {
          x: 0,
          y: 0,
          scaleX: 1.5,
          scaleY: 1.5,
          rotationDeg: 0,
          opacity: 1,
          crop: { left: 0, top: 0, right: 0, bottom: 0 },
        },
      },
      [rtlTitleObjectId]: {
        id: rtlTitleObjectId,
        kind: 'text',
        text: 'داستان از اینجا شروع می‌شود',
        transform: {
          x: 1728,
          y: 540,
          scaleX: 1,
          scaleY: 1,
          rotationDeg: 0,
          opacity: 1,
          crop: { left: 0, top: 0, right: 0, bottom: 0 },
        },
      },
      [engTitleObjectId]: {
        id: engTitleObjectId,
        kind: 'text',
        text: 'A Better Story',
        transform: {
          x: 960,
          y: 540,
          scaleX: 1,
          scaleY: 1,
          rotationDeg: 0,
          opacity: 1,
          crop: { left: 0, top: 0, right: 0, bottom: 0 },
        },
      },
    },
  };
  visual = bindClipToObject(visual, clipAId, controllerAId);
  visual = bindClipToObject(visual, clipBId, controllerBId);
  visual = bindClipToObject(visual, rtlClipId, rtlTitleObjectId);
  visual = bindClipToObject(visual, engClipId, engTitleObjectId);

  return { timeline, visual, clipAId, assetAId, rtlTitleObjectId };
}

describe('MonitorPanel live Clip Look edit & Undo via Desktop WorkerMonitor', () => {
  it('keeps V1 video-frame, bitmap, updated grade, Persian title, and transform box across Monochrome -> Warm Cinema -> Undo without seeking', async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.stubGlobal('Worker', InMemoryMonitorWorker);
    vi.stubGlobal('joyDesktop', {});
    vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(960);
    vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(540);
    savedTransfer = Object.getOwnPropertyDescriptor(
      HTMLCanvasElement.prototype,
      'transferControlToOffscreen',
    );
    Object.defineProperty(HTMLCanvasElement.prototype, 'transferControlToOffscreen', {
      configurable: true,
      value: () => ({}),
    });
    vi.stubGlobal(
      'ResizeObserver',
      class {
        constructor(private readonly callback: ResizeObserverCallback) {}
        observe(target: Element) {
          this.callback(
            [{ target, contentRect: { width: 960, height: 540 } } as ResizeObserverEntry],
            this as unknown as ResizeObserver,
          );
        }
        disconnect() {}
        unobserve() {}
      },
    );

    const { timeline, visual, clipAId, rtlTitleObjectId } = buildQaReleaseProject();
    const session = new EditorSession(window.localStorage, timeline, visual);

    const bitmap: BrowserVideoFrameBitmap = {
      width: 4,
      height: 4,
      data: new Uint8ClampedArray(4 * 4 * 4).fill(200),
    };
    const decodedNode = videoFrameNodeFromDecoded(
      {
        id: clipAId,
        originalToken: 'folder-import-qa-a',
        startUs: 0,
        durationUs: 6_000_000,
        sourceInUs: 0,
        zIndex: 1,
        transform: { translateX: 0, translateY: 0, scaleX: 1.5, scaleY: 1.5 },
        opacity: 1,
        colorGrade: {
          version: 2,
          enabled: true,
          lift: 0,
          gamma: 1,
          gain: 1,
          saturation: 1,
          lutId: 'none',
          lut: { builtIn: 'monochrome', intensity: 1 },
        },
      },
      {
        assetId: 'folder-import-qa-a',
        sourceTimeUs: 4_500_000,
        token: 'token-1',
        bitmap,
      },
      { width: 1280, height: 720 },
    );
    const previewVideoFrame = { node: decodedNode, bitmap };

    const makeContext = (): EditorPanelContextValue =>
      ({
        storage: window.localStorage,
        state: { playheadUs: 4_500_000, playing: false, selectedIds: [clipAId] },
        previewVideoFrame,
        clipFrameCache: new Map([[clipAId, bitmap]]),
        clipFrameTick: 1,
        timelineProject: session.timelineProject,
        visualProject: session.visualProject,
        loadProjectAssetBlob: async () => undefined,
        stickerTick: 0,
        dispatchProject: (tx: VisualObjectTransaction) => session.dispatchVisualObjects(tx),
        session,
        bumpProjectRevision: vi.fn(),
        showToast: vi.fn(),
        selectClips: vi.fn(),
        toggleSelection: vi.fn(),
        clearSelection: vi.fn(),
        confirmedMissingAssetIds: new Set<string>(),
        missingAssetIds: new Set<string>(),
      }) as unknown as EditorPanelContextValue;

    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);

    const renderPanel = async () => {
      await act(async () => {
        root.render(
          <EditorPanelContext.Provider value={makeContext()}>
            <MonitorPanel />
          </EditorPanelContext.Provider>,
        );
      });
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 10));
      });
    };

    try {
      await renderPanel();

      const assertPainted = (expectedLook: string) => {
        const last = harness.workerRenders.at(-1);
        expect(last).toBeDefined();
        const videoNode = last!.frame.nodes.find(
          (n): n is VideoFrameNode => n.kind === 'video-frame' && n.id === clipAId,
        );
        const textNode = last!.frame.nodes.find(
          (n) => n.kind === 'text' && n.id === rtlTitleObjectId,
        );
        expect(videoNode).toBeDefined();
        expect(videoNode?.colorGrade?.lut?.builtIn).toBe(expectedLook);
        expect(last!.bitmaps.get(clipAId)?.width).toBe(4);
        expect(textNode).toBeDefined();
        expect(host.querySelector('.monitor-transform-layer')).not.toBeNull();
      };

      assertPainted('monochrome');

      // 1. Live Clip Look edit: Monochrome -> Warm Cinema at same playhead (no seek)
      const warmUpdate = buildGradeForLookAssignment(session.visualProject, {
        targetScope: 'clip',
        targetClipId: clipAId,
        lookId: 'warm-cinema',
        intensity: 1,
        bypassed: false,
        comparing: false,
        revisionId: session.projectRevisionId,
      })!;
      session.dispatchVisualObjects({
        label: 'Clip look',
        commands: [{ type: 'color.setGrade', payload: warmUpdate }],
      });
      await renderPanel();
      assertPainted('warm-cinema');

      // 2. Undo at same playhead (no seek) -> Monochrome restored with video & transform box intact
      session.undo();
      await renderPanel();
      assertPainted('monochrome');

      // 3. Compare (non-destructive bypass) hides grade without blanking video or mutating project
      await act(async () => {
        colorGradeBypass.set(true);
      });
      await renderPanel();
      {
        const last = harness.workerRenders.at(-1)!;
        const videoNode = last.frame.nodes.find(
          (n): n is VideoFrameNode => n.kind === 'video-frame' && n.id === clipAId,
        );
        expect(videoNode).toBeDefined();
        expect(videoNode?.colorGrade).toBeUndefined();
        expect(last.bitmaps.get(clipAId)?.width).toBe(4);
        expect(host.querySelector('.monitor-transform-layer')).not.toBeNull();
      }
      await act(async () => {
        colorGradeBypass.set(false);
      });
      await renderPanel();
      assertPainted('monochrome');

      // 4. Committed Bypass on Clip + Output look stays distinct without blanking video
      const bypassUpdate = buildGradeForLookBypassToggle(
        session.visualProject,
        'clip',
        true,
        clipAId,
      )!;
      session.dispatchVisualObjects({
        label: 'Clip look bypass',
        commands: [{ type: 'color.setGrade', payload: bypassUpdate }],
      });
      const outputUpdate = buildGradeForLookAssignment(session.visualProject, {
        targetScope: 'output',
        lookId: 'cool-fade',
        intensity: 1,
        bypassed: false,
        comparing: false,
        revisionId: session.projectRevisionId,
      })!;
      session.dispatchVisualObjects({
        label: 'Output look',
        commands: [{ type: 'color.setGrade', payload: outputUpdate }],
      });
      await renderPanel();
      {
        const last = harness.workerRenders.at(-1)!;
        const videoNode = last.frame.nodes.find(
          (n): n is VideoFrameNode => n.kind === 'video-frame' && n.id === clipAId,
        );
        expect(videoNode).toBeDefined();
        expect(videoNode?.colorGrade?.enabled).toBe(false);
        expect(last.frame.colorGrade?.lut?.builtIn).toBe('cool-fade');
        expect(last.bitmaps.get(clipAId)?.width).toBe(4);
        expect(host.querySelector('.monitor-transform-layer')).not.toBeNull();
      }
    } finally {
      colorGradeBypass.set(false);
      await act(async () => root.unmount());
      host.remove();
    }
  });
});
