import { MonitorFrameMatte } from './MonitorFrameMatte.js';
import { MonitorPointOverlay } from './MonitorPointOverlay.js';
import { pointedContextStore, usePointedContext } from '../joy-agent/pointed-context-store.js';
import { useMonitorScenes } from './use-monitor-scenes.js';
import { isSceneOccurrenceActiveAt, withSceneOccurrenceNodes } from '../scene-frame-surface.js';
import { isSyntheticScene3dAssetRecord } from '../export-media-readiness.js';
import { useScene3DWorkspace } from '../scene3d-workspace.js';
import { seedSceneVariables } from '../seed-scene-text.js';
import {
  lazy,
  Suspense,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type MouseEvent as ReactMouseEvent,
  type RefObject,
} from 'react';
import { createPortal } from 'react-dom';
import {
  EditorPanelContext,
  MonitorHeaderContext,
  type DecodedPreviewFrame,
  type EditorPanelContextValue,
} from '../editor-panel-context.js';
import { withVideoFrameNodes } from '@joy-media/playback-engine';
import type { EditorOverlayIR, RenderFrameIR } from '@joy-media/render-ir';
import {
  declaredProjectFontFamilies,
  textGradientAnchors,
  type JoyProjectV1,
  type JoyProjectV3,
  type TextGradientPointV1,
  type VisualObjectV1,
} from '@joy-media/project-schema';
import { MonitorGradientAnchors } from './MonitorGradientAnchors.js';
import type { VisualObjectTransaction } from '@joy-media/property-system';
import { evaluateCameraExpressionTransform } from '@joy-media/evaluator';
import { buildRenderFrameIR, type ResolvedObject } from '@joy-media/visual-object-renderer';
import { effectRegistry } from '@joy-media/visual-effects';
import { createMonitorBackend, type MonitorBackend } from './monitor-pixi-backend.js';
import type { PreviewFrame } from './monitor-pixi-protocol.js';
import { HtmlSceneSurfaceCache, resolveHtmlSceneObjectTimesUs } from '../html-scene-surfaces.js';
import { withCaptionBurnInNodes } from '../caption-burn-in.js';
import { setMonitorPixelReader, setMonitorUngradedPixelReader } from '../monitor-readback.js';
import { TIMELINE_OBJECT_IDS } from '../editor-project.js';
import { readImageMatteMap, resolveObjectIdForSelection } from '../sticker-bindings.js';

const SEED_RESERVED_OBJECT_IDS: ReadonlySet<string> = new Set(
  Object.values(TIMELINE_OBJECT_IDS).flat(),
);

/**
 * Program Monitor visibility gate: visual objects only render when backed by a
 * live, visible clip on the current timeline at the playhead.
 *
 * - Never draws unmaterialized implicit seed overlays (`intro-title`, `scene-title`,
 *   `product-image`, `scene-lower-third`, `outro-shape`) on plain video clips when
 *   no real overlay clip exists on the timeline.
 * - Never falls back to stale mirror clips left behind in `visual.compositions`
 *   after a clip was deleted from `timelineProject`.
 * - Never floats orphaned `text` or `html-scene` objects with no active timeline clip.
 */
function collectLiveTimelineClipIds(timeline: {
  readonly compositions: Readonly<
    Record<
      string,
      { readonly tracks: readonly { readonly clips: readonly { readonly id: string }[] }[] }
    >
  >;
}): ReadonlySet<string> {
  const ids = new Set<string>();
  for (const composition of Object.values(timeline.compositions)) {
    for (const track of composition.tracks) {
      for (const clip of track.clips) ids.add(clip.id);
    }
  }
  return ids;
}

function isMonitorVisualObjectActive(
  project: JoyProjectV1,
  object: VisualObjectV1,
  hiddenClipIds: ReadonlySet<string>,
  occurrences: {
    readonly knownClipIds: ReadonlySet<string>;
    readonly visibleClipIds: ReadonlySet<string>;
  },
  liveTimelineClipIds: ReadonlySet<string>,
): boolean {
  const boundClipIds = new Set<string>();
  const rawBindings = project.pluginData?.['joy.clipObjects'];
  if (rawBindings !== null && typeof rawBindings === 'object' && !Array.isArray(rawBindings)) {
    for (const [clipId, candidate] of Object.entries(rawBindings as Record<string, unknown>)) {
      if (candidate === object.id) boundClipIds.add(clipId);
    }
  }
  for (const item of project.universalTimeline?.items ?? []) {
    if (item.source.kind === 'object' && item.source.id === object.id) {
      boundClipIds.add(item.id);
    }
  }

  if (boundClipIds.size > 0) {
    for (const clipId of boundClipIds) {
      if (
        liveTimelineClipIds.has(clipId) &&
        occurrences.visibleClipIds.has(clipId) &&
        !hiddenClipIds.has(clipId)
      ) {
        return true;
      }
    }
    return false;
  }

  if (object.kind === 'text' || object.kind === 'html-scene') return false;
  if (project.id === 'local-editor-project' && SEED_RESERVED_OBJECT_IDS.has(object.id)) {
    return false;
  }
  return true;
}
import { isSingleVideoClipSelected } from '../effects-apply-state.js';
import {
  loadEditorUiPreferences,
  saveEditorUiPreferences,
  DEFAULT_EDITOR_UI_PREFERENCES,
} from '../ui-preferences.js';
import {
  chooseAutoPreviewQuality,
  INITIAL_AUTO_PREVIEW_QUALITY_STATE,
  previewQualityResolution,
  resolvePreviewQuality,
  type FixedPreviewQuality,
  type PreviewQuality,
} from '../preview-quality.js';
import { timelineEffectiveDurationUs } from '../timeline-layout.js';
import { hiddenClipIds } from '../timeline-hidden-clips.js';
import { monitorCropBridge } from './monitor-crop-bridge.js';
import { readVideoMaskSourceMap } from '../masking.js';
import { missingPreviewClips } from '../missing-media.js';
import { timelineClipOccurrencesAt } from '../timeline-nested-playback.js';
import {
  canCaptureMonitorCoverFrame,
  COVER_MAX_SIDE,
  saveProjectCard,
} from '../project-card-save.js';
import { AgentPreviewBadge } from '../AgentPreviewBadge.js';
import { useAgentPreviewSnapshot } from '../agent-preview-store.js';
import {
  recordPreviewResourceCreated,
  recordPreviewResourceReleased,
} from '../preview-resource-audit.js';
import {
  activeTransitionAt,
  applyClipGradesToTransitionBitmaps,
  colorGradeForClipAtTime,
  findVideoClipById,
  imageSizesFromCache,
  isDecodedPreviewClipVisible,
  renderFrameOptions,
  transitionClipTimes,
  resolvePreviewTransition,
} from '../preview-frame-helpers.js';
import {
  useColorGradePreview,
  withColorGradePreview,
  withColorGradePreviewNode,
} from '../color-grade-preview.js';
import {
  useColorGradeBypass,
  withoutColorGrades,
  withoutVideoNodeGrade,
} from '../color-grade-bypass.js';
import { MonitorEyedropper } from './MonitorEyedropper.js';
import { appAgentPreviewStore, stickerImageCache } from '../editor-runtime-singletons.js';
import { usePopup } from '../popup-manager.js';
import { POPUP_IDS } from '../popup-ids.js';
import { MonitorTransport } from './MonitorTransport.js';
import { TimelineContextMenu, type TimelineContextMenuState } from '../TimelineContextMenu.js';
import { MonitorOverlays } from './MonitorOverlays.js';
import { MonitorFeedback } from './MediaOfflineNote.js';
import { useMonitorViewOptions } from './MonitorViewMenu.js';
import { createMonitorPerformanceTracker, recordMonitorFrame } from './monitor-performance.js';
import { monitorZoomLabel } from './monitor-view.js';
import {
  MONITOR_KEY_SCOPE,
  MonitorViewport,
  monitorFrameRect,
  useDevicePixelRatio,
  useMonitorView,
  useSpaceHold,
  type MonitorViewportSelection,
} from './MonitorViewport.js';
import { nextElementClipId } from './monitor-keyboard.js';
import { clipIdToObjectId } from './monitor-ids.js';
import { scopedKeyTable } from '../keyboard-shortcuts.js';
import { MonitorSelectionOverlay } from './MonitorSelectionOverlay.js';
import { MonitorTransformBox } from './MonitorTransformBox.js';
import { MonitorSnapOverlay, type MonitorSnapFeedback } from './MonitorSnapOverlay.js';
import { collectSnapTargets, snapMove } from './snap-targets.js';
import { boxContainsPoint } from './monitor-hit-test.js';
import { monitorHoverElementAt } from './monitor-hover.js';
import { buildMonitorGroupOverlay, buildMonitorOverlays } from './monitor-overlay-model.js';
import type { MonitorTransformHost, TransformPatches } from './monitor-transform-drag.js';
import {
  monitorTransformPreview,
  useMonitorTransformPreview,
  withPreviewVideoNode,
  withTransformPatches,
} from './monitor-transform-preview.js';
import { buildTransformTargets, type MonitorTransformTarget } from './monitor-transform-targets.js';
import { useMonitorTransform } from './useMonitorTransform.js';
import {
  EMPTY_MONITOR_OVERLAY,
  applyMonitorSelection,
  buildMonitorElements,
  monitorClickAction,
  monitorHitClipIds,
  monitorMarqueeAction,
  monitorMarqueeClipIds,
  monitorSelectionOverlay,
  monitorCropAvailable,
  currentMissingAssetIds,
  monitorCropOverlayNodeId,
  resolveMonitorOverlayObject,
  sameMonitorOverlay,
  buildMonitorContextMenuItems,
  type MonitorContextAction,
  type MonitorElement,
} from './monitor-selection.js';
import { buildMediaFitTransaction, mediaFitSelection } from '../media-fit-transform.js';
import { monitorContextTransformState } from './monitor-context-transform.js';
import type { CropInsets } from '../media-fit-transform.js';
import { MonitorCropBox } from './MonitorCropBox.js';
import { MonitorTextInlineEditor } from './MonitorTextInlineEditor.js';
import { missingProjectFonts } from '../project-font-visibility.js';
import {
  hasMalformedMonitorVisualLayerOrder,
  hasOpaqueMonitorVisualLayerOrder,
  monitorVisualLayerOrder,
  moveMonitorVisualLayer,
} from './monitor-layer-order.js';
import { monitorPixelScale } from './monitor-pixel-scale.js';
import { createProjectColorLutResolver } from '../project-color-luts.js';
import {
  DroppedImportProgress,
  type DroppedImportProgressState,
} from '../DroppedImportProgress.js';
import {
  registerEditorPointerDndRoot,
  type EditorPointerDragPayload,
  type EditorPointerDropTarget,
  type EditorPointerLibrarySource,
  type EditorPointerMediaAsset,
} from '../editor-pointer-dnd.js';
import type { LibraryPlacementSurfaceGuard } from '../owned-library-import.js';

/**
 * The Program Monitor panel: the preview canvas, its renderer lifecycle and the
 * Monitor preview and direct-manipulation surface, moved out of App.tsx (T-M02a).
 */

/** How long the project stays unchanged before its library card is refreshed. */
const PROJECT_CARD_SAVE_DELAY_MS = 3000;
const LazyMonitorAgentStage = lazy(() => import('./MonitorAgentStage.js'));
let idleProgramSurface: HTMLDivElement | undefined;
/** The Monitor draws nothing behind the clips, so an empty frame shows the transparency grid. */
export const MONITOR_EMPTY_FRAME_BACKGROUND = Object.freeze({ r: 0, g: 0, b: 0, a: 0 });

export function MonitorPanel({
  agentPreviewSurfaceVisible = true,
  onFilesDrop,
  onAssetDrop,
  droppedImportProgress,
  onCancelDroppedImport,
  missingAssetIds,
  onRelinkMissing,
}: {
  readonly agentPreviewSurfaceVisible?: boolean;
  readonly onFilesDrop?: (files: readonly File[]) => void;
  readonly onAssetDrop?: (
    asset: EditorPointerMediaAsset,
    librarySource?: EditorPointerLibrarySource,
    surfaceGuard?: LibraryPlacementSurfaceGuard,
  ) => void | Promise<void>;
  readonly droppedImportProgress?: DroppedImportProgressState;
  readonly onCancelDroppedImport?: () => void;
  readonly missingAssetIds?: ReadonlySet<string>;
  readonly onRelinkMissing?: () => void;
}) {
  const context = useContext(EditorPanelContext);
  const sceneWorkspace = useScene3DWorkspace();
  const panelRef = useRef<HTMLElement | null>(null);
  const programSlotRef = useRef<HTMLDivElement | null>(null);
  const returnButtonRef = useRef<HTMLButtonElement | null>(null);
  const sceneActive = sceneWorkspace?.active === true && agentPreviewSurfaceVisible;
  const wasEditing = useRef(false);
  const restoreProgramFocus = !sceneActive && wasEditing.current && agentPreviewSurfaceVisible;
  useLayoutEffect(() => {
    if (sceneActive && !wasEditing.current) returnButtonRef.current?.focus({ preventScroll: true });
    wasEditing.current = sceneActive;
  }, [sceneActive]);
  const monitorTokenRef = useRef<symbol | null>(null);
  if (monitorTokenRef.current === null) monitorTokenRef.current = Symbol('monitor');
  const registerMonitor = sceneWorkspace?.registerMonitor;
  useLayoutEffect(() => {
    const token = monitorTokenRef.current!;
    if (!agentPreviewSurfaceVisible) {
      registerMonitor?.(false, token);
      return undefined;
    }
    registerMonitor?.(true, token);
    return () => registerMonitor?.(false, token);
  }, [agentPreviewSurfaceVisible, registerMonitor]);
  const setViewportHost = sceneWorkspace?.setViewportHost;
  const ownedViewportSlotRef = useRef<HTMLDivElement | null>(null);
  const bindViewportSlot = useCallback(
    (node: HTMLDivElement | null) => {
      const previous = ownedViewportSlotRef.current;
      ownedViewportSlotRef.current = node;
      if (node !== null) {
        setViewportHost?.(node);
      } else if (previous !== null) {
        setViewportHost?.(null, previous);
      }
    },
    [setViewportHost],
  );
  if (context === undefined)
    return (
      <article className="joy-panel-root" aria-label="Monitor">
        <p className="empty-hint">Loading monitor…</p>
      </article>
    );
  const editingScene = sceneWorkspace?.active === true && agentPreviewSurfaceVisible;
  return (
    <article className="monitor-panel" aria-label="Monitor" ref={panelRef}>
      <div className="monitor-program-slot" ref={programSlotRef} hidden={editingScene} />
      <MonitorPanelContent
        context={context}
        panelRef={panelRef}
        programSlotRef={programSlotRef}
        programActive={!editingScene}
        restoreProgramFocus={restoreProgramFocus}
        agentPreviewSurfaceVisible={agentPreviewSurfaceVisible}
        onFilesDrop={onFilesDrop}
        onAssetDrop={onAssetDrop}
        droppedImportProgress={droppedImportProgress}
        onCancelDroppedImport={onCancelDroppedImport}
        missingAssetIds={currentMissingAssetIds(context.missingAssetIds, missingAssetIds)}
        onRelinkMissing={onRelinkMissing}
      />
      {editingScene && (
        <>
          <div className="monitor-scene-edit-toolbar">
            <span dir="auto" title={sceneWorkspace.draft?.label}>
              {sceneWorkspace.draft?.label}
            </span>
            <button
              type="button"
              className="icon-button monitor-scene-return-btn"
              ref={returnButtonRef}
              aria-label="Return to Program"
              title="Return to Program"
              onClick={sceneWorkspace.returnToProgram}
            >
              <svg
                aria-hidden="true"
                focusable="false"
                viewBox="0 0 16 16"
                width="14"
                height="14"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.5"
                strokeLinecap="round"
                strokeLinejoin="round"
              >
                <path d="M6.5 3.5 2 8l4.5 4.5" />
                <path d="M2.5 8H14" />
              </svg>
              <span className="sr-only">Return to Program</span>
            </button>
          </div>
          <div
            className="monitor-scene-edit-slot"
            ref={bindViewportSlot}
            aria-label="Interactive 3D viewport"
            role="region"
          />
        </>
      )}
    </article>
  );
}

function MonitorPanelContent({
  context,
  panelRef,
  programSlotRef,
  programActive,
  restoreProgramFocus,
  agentPreviewSurfaceVisible,
  onFilesDrop,
  onAssetDrop,
  droppedImportProgress,
  onCancelDroppedImport,
  missingAssetIds,
  onRelinkMissing,
}: {
  readonly context: EditorPanelContextValue;
  readonly panelRef: RefObject<HTMLElement | null>;
  readonly programSlotRef: RefObject<HTMLDivElement | null>;
  readonly programActive: boolean;
  readonly restoreProgramFocus: boolean;
  readonly agentPreviewSurfaceVisible: boolean;
  readonly onFilesDrop?: ((files: readonly File[]) => void) | undefined;
  readonly onAssetDrop?:
    | ((
        asset: EditorPointerMediaAsset,
        librarySource?: EditorPointerLibrarySource,
        surfaceGuard?: LibraryPlacementSurfaceGuard,
      ) => void | Promise<void>)
    | undefined;
  readonly droppedImportProgress?: DroppedImportProgressState | undefined;
  readonly missingAssetIds?: ReadonlySet<string> | undefined;
  readonly onRelinkMissing?: (() => void) | undefined;
  readonly onCancelDroppedImport?: (() => void) | undefined;
}) {
  const {
    state,
    previewVideoFrame,
    previewVideoFrames,
    clipFrameCache,
    clipFrameTick,
    visualProject,
    timelineProject,
    loadProjectAssetBlob,
    stickerTick,
    dispatchProject,
    session,
    storage,
    bumpProjectRevision,
    showToast,
    selectClips,
    toggleSelection,
    clearSelection,
  } = context;
  const confirmedMissingAssetIds = context.confirmedMissingAssetIds;
  const offlineClips = useMemo(
    () =>
      confirmedMissingAssetIds === undefined || confirmedMissingAssetIds.size === 0
        ? []
        : missingPreviewClips(
            timelineProject,
            confirmedMissingAssetIds,
            readVideoMaskSourceMap(visualProject),
          ),
    [confirmedMissingAssetIds, timelineProject, visualProject],
  );
  const offlineClipIds = useMemo(
    () => new Set(offlineClips.map((clip) => clip.id)),
    [offlineClips],
  );
  const offlineAssetId = offlineClips.find(
    (clip) => state.playheadUs >= clip.startUs && state.playheadUs < clip.startUs + clip.durationUs,
  )?.assetId;
  const mediaOfflineName =
    offlineAssetId === undefined
      ? undefined
      : (visualProject.assets[offlineAssetId]?.displayName ?? offlineAssetId);
  const projectMissingCount = confirmedMissingAssetIds?.size ?? 0;
  const agentPreviewState = useAgentPreviewSnapshot();
  const containerRef = useRef<HTMLDivElement | null>(null);
  const [monitorDragOver, setMonitorDragOver] = useState(false);
  const [contextMenu, setContextMenu] = useState<TimelineContextMenuState | undefined>();
  const textDraft = context.monitorTextDraft;
  const editingTextId = textDraft?.draft?.object.id;
  const [cropMode, setCropMode] = useState(false);
  const [cropObjectId, setCropObjectId] = useState<string | undefined>();
  const rendererRef = useRef<MonitorBackend | null>(null);
  const [rendererReadyVersion, setRendererReadyVersion] = useState(0);
  const rendererPromiseRef = useRef<Promise<MonitorBackend> | null>(null);
  const rendererDisposeTimerRef = useRef<number | undefined>(undefined);
  const paintRef = useRef<() => void>(() => {});
  const composeRef = useRef<(ungraded?: boolean) => PreviewFrame | undefined>(() => undefined);
  const colorLutResolverRef = useRef<ReturnType<typeof createProjectColorLutResolver> | undefined>(
    undefined,
  );
  const applyViewRef = useRef<(renderer: MonitorBackend) => void>(() => {});
  const currentFrameRef = useRef<RenderFrameIR | undefined>(undefined);
  const sceneCacheRef = useRef(new HtmlSceneSurfaceCache());
  const [sceneTick, setSceneTick] = useState(0);
  const [error, setError] = useState<string | undefined>(undefined);
  const [fullscreen, setFullscreen] = useState(false);
  const [agentPreviewBefore, setAgentPreviewBefore] = useState(false);
  const [documentPreviewAcknowledgement, setDocumentPreviewAcknowledgement] = useState<
    string | undefined
  >(undefined);
  const documentPreviewAcknowledgementRef = useRef<string | undefined>(undefined);
  const stagedDocumentPreviewKey =
    agentPreviewState.document === undefined
      ? undefined
      : `${agentPreviewState.document.runId}:${agentPreviewState.document.bundleVersion}`;
  useEffect(() => {
    // Comparison is deliberately deferred until each immutable staged document
    // has visibly painted once. Without this reset, a prior bundle's Before
    // state could suppress the new bundle forever.
    setAgentPreviewBefore(false);
    documentPreviewAcknowledgementRef.current = undefined;
    setDocumentPreviewAcknowledgement(undefined);
  }, [stagedDocumentPreviewKey]);
  const documentPreviewInitialPaintPending =
    stagedDocumentPreviewKey !== undefined &&
    documentPreviewAcknowledgement !== stagedDocumentPreviewKey;
  const previewVisualProject =
    context.transientVisualPreview ??
    (!agentPreviewBefore &&
    agentPreviewState.document !== undefined &&
    agentPreviewState.document.baseRevision === session.projectRevisionId
      ? agentPreviewState.document.preview
      : visualProject);
  const [projectFontTick, setProjectFontTick] = useState(0);
  useEffect(() => {
    const changed = () => setProjectFontTick((value) => value + 1);
    window.addEventListener('joy-project-fonts-changed', changed);
    return () => window.removeEventListener('joy-project-fonts-changed', changed);
  }, []);
  const projectFontFamilies = declaredProjectFontFamilies(previewVisualProject);
  const usedFontFamilies = Object.values(previewVisualProject.visualObjects).flatMap((object) =>
    object.kind !== 'text'
      ? []
      : [
          object.textStyle?.fontFamily ?? '',
          ...(object.textDocument?.blocks ?? []).flatMap((block) =>
            block.runs.map((run) => run.style?.fontFamily ?? ''),
          ),
        ],
  );
  const missingFonts = missingProjectFonts(usedFontFamilies, projectFontFamilies, (family) => {
    let loaded = false;
    if (typeof document !== 'undefined' && document.fonts)
      document.fonts.forEach((face) => {
        if (face.family === family && face.status === 'loaded') loaded = true;
      });
    return loaded;
  });
  const colorLutResolver = useMemo(
    () =>
      createProjectColorLutResolver({
        project: previewVisualProject,
        loadProjectAssetBlob,
        onReady: () => paintRef.current(),
        onWarning: (message) => showToast(message, 'info'),
      }),
    [loadProjectAssetBlob, previewVisualProject, showToast],
  );
  colorLutResolverRef.current = colorLutResolver;
  const renderedAgentDocumentPreview =
    !agentPreviewBefore &&
    agentPreviewState.document !== undefined &&
    agentPreviewState.document.baseRevision === session.projectRevisionId &&
    agentPreviewState.document.preview === previewVisualProject
      ? agentPreviewState.document
      : undefined;
  // The zoom drawer is one popup (OB-18): outside click, Escape and a second popup close it.
  const zoomDrawer = usePopup(POPUP_IDS.monitorZoom);
  // The View menu (T-M08) options are saved per user.
  const [viewOptions, setViewOptions] = useMonitorViewOptions(storage);
  // Park the Program DOM while Three.js owns the visible Monitor. The stable
  // portal keeps its renderer, view, and controls mounted with no attached 2D
  // canvas or focus targets during editing.
  const [programSurface] = useState(() => {
    if (idleProgramSurface !== undefined) {
      const element = idleProgramSurface;
      idleProgramSurface = undefined;
      return element;
    }
    const element = document.createElement('div');
    element.className = 'monitor-program-surface';
    element.setAttribute('data-editor-pointer-dnd-root', '');
    return element;
  });
  const programSurfaceRef = useRef(programSurface);
  useEffect(
    () => () => {
      queueMicrotask(() => {
        // Reuse only the empty React portal container. Project content and DnD
        // registrations have already been removed by their normal cleanup.
        if (!programSurface.isConnected && !programSurface.hasChildNodes()) {
          idleProgramSurface = programSurface;
        }
      });
    },
    [programSurface],
  );
  useLayoutEffect(() => {
    if (!programActive) return;
    programSlotRef.current?.appendChild(programSurface);
    return () => programSurface.remove();
  }, [programActive, programSlotRef, programSurface]);

  const [previewQuality, setPreviewQuality] = useState<PreviewQuality>(
    () =>
      loadEditorUiPreferences(storage).monitorPreview?.quality ??
      DEFAULT_EDITOR_UI_PREFERENCES.monitorPreview!.quality,
  );
  const [autoPreviewQuality, setAutoPreviewQuality] = useState<FixedPreviewQuality>('full');
  const autoPreviewQualityStateRef = useRef(INITIAL_AUTO_PREVIEW_QUALITY_STATE);
  const activePreviewQuality = resolvePreviewQuality(
    previewQuality,
    autoPreviewQuality,
    !state.playing,
  );
  // The renderer effect below is keyed on the chosen mode only; Auto changes the
  // active quality while it runs, so the effect reads it through a ref instead of
  // rebuilding the Pixi renderer on every Auto step.
  const activePreviewQualityRef = useRef(activePreviewQuality);
  activePreviewQualityRef.current = activePreviewQuality;
  const [performanceStats, setPerformanceStats] = useState({ fps: 0, droppedFrames: 0 });
  const performanceTrackerRef = useRef(createMonitorPerformanceTracker());
  useEffect(() => {
    performanceTrackerRef.current = createMonitorPerformanceTracker(performance.now());
    if (state.playing) setPerformanceStats({ fps: 0, droppedFrames: 0 });
  }, [state.playing]);
  const composition = previewVisualProject.compositions[previewVisualProject.rootCompositionId];
  const previewFrameRate = composition?.frameRate ?? { num: 30, den: 1 };
  useEffect(() => {
    autoPreviewQualityStateRef.current = INITIAL_AUTO_PREVIEW_QUALITY_STATE;
  }, [previewQuality, previewFrameRate.num, previewFrameRate.den, state.playing]);
  const width = composition?.width ?? 1080;
  const height = composition?.height ?? 1920;
  const measuredSceneLayers = useRef(new WeakSet<object>());
  const scene3d = useMonitorScenes(
    previewVisualProject,
    timelineProject,
    state.playheadUs,
    activePreviewQuality,
    loadProjectAssetBlob,
    stickerTick,
    programActive,
  );
  const frameSize = useMemo(() => ({ width, height }), [width, height]);
  const monitorHeader = useContext(MonitorHeaderContext);
  const zoomHeader = programActive && !fullscreen ? monitorHeader : null;
  const monitorView = useMonitorView(frameSize, programSurfaceRef, programActive, zoomHeader);
  useLayoutEffect(() => {
    if (restoreProgramFocus && document.activeElement === document.body) {
      monitorView.viewportRef.current?.focus({ preventScroll: true });
    }
  }, [monitorView.viewportRef, restoreProgramFocus]);
  const readNavigatorThumbnail = useCallback(
    (maxWidth: number, maxHeight: number) => rendererRef.current?.readPixels(maxWidth, maxHeight),
    [],
  );
  // Project card (T-D07): keep the library card's format, length and cover up to date.
  // A short wait after the last change, and once more when the editor closes.
  // The renderer exposes only its currently displayed frame; do not seek or disturb the
  // playhead for a card capture. Save a first-frame cover only when the monitor is already at 0.
  // A missing frame keeps the old cover or the placeholder (see saveProjectCard).
  const cardSnapshotRef = useRef<() => void>(() => undefined);
  const cardCaptureRef = useRef(0);
  const cardProjects = useMemo(
    () => ({ visualProject, timelineProject }),
    [visualProject, timelineProject],
  );
  const latestCardProjects = useRef(cardProjects);
  latestCardProjects.current = cardProjects;
  cardSnapshotRef.current = () => {
    const rootId = timelineProject.rootCompositionId;
    const timelineComposition = timelineProject.compositions[rootId];
    const visualComposition = visualProject.compositions[visualProject.rootCompositionId];
    if (timelineComposition === undefined || visualComposition === undefined) return;
    const snapshot = {
      projectId: visualProject.id,
      canvas: { width: visualComposition.width, height: visualComposition.height },
      durationUs: timelineEffectiveDurationUs(timelineComposition),
    };
    const capture = ++cardCaptureRef.current;
    try {
      const pixels = canCaptureMonitorCoverFrame({
        programActive,
        playing: state.playing,
        playheadUs: state.playheadUs,
        displayedFrameTimeUs: currentFrameRef.current?.timeUs,
      })
        ? rendererRef.current?.readPixels(COVER_MAX_SIDE, COVER_MAX_SIDE)
        : undefined;
      if (pixels instanceof Promise) {
        saveProjectCard(storage, snapshot);
        void pixels.then((result) => {
          if (
            capture === cardCaptureRef.current &&
            latestCardProjects.current === cardProjects &&
            result !== undefined
          )
            saveProjectCard(storage, { ...snapshot, readFrame: () => result });
        });
      } else {
        saveProjectCard(storage, { ...snapshot, readFrame: () => pixels });
      }
    } catch {
      saveProjectCard(storage, snapshot);
    }
  };
  useEffect(() => {
    const timer = window.setTimeout(() => cardSnapshotRef.current(), PROJECT_CARD_SAVE_DELAY_MS);
    return () => window.clearTimeout(timer);
  }, [visualProject, timelineProject]);
  useEffect(() => {
    const flush = cardSnapshotRef;
    return () => flush.current();
  }, []);
  const devicePixelRatio = useDevicePixelRatio();
  // Selection (T-M04): the Monitor keeps none of its own. It reads the shared
  // `state.selectedIds` and writes through the shared setters; the elements
  // come from the frame that was drawn last and the renderer's nodeBounds.
  const [selectionOutline, setSelectionOutline] = useState<{
    readonly overlay: EditorOverlayIR;
    readonly clipByNode: ReadonlyMap<string, string>;
  }>({ overlay: EMPTY_MONITOR_OVERLAY, clipByNode: new Map() });
  const [snapFeedback, setSnapFeedback] = useState<MonitorSnapFeedback | null>(null);
  const pointedContext = usePointedContext();
  const readMonitorElementsRef = useRef<() => readonly MonitorElement[]>(() => []);
  const monitorElementsRef = useRef<readonly MonitorElement[]>([]);
  readMonitorElementsRef.current = () => {
    const renderer = rendererRef.current;
    const frame = currentFrameRef.current;
    if (renderer === null || frame === undefined) return [];
    return buildMonitorElements({
      frame,
      nodeBounds: (id) => renderer.nodeBounds(id),
      project: previewVisualProject,
      timeline: timelineProject,
    });
  };
  const selectedIdsRef = useRef(state.selectedIds);
  selectedIdsRef.current = state.selectedIds;
  const lastSelectionCountRef = useRef(state.selectedIds.length);
  const refreshSelectionOutlineRef = useRef<() => void>(() => {});
  refreshSelectionOutlineRef.current = () => {
    if (
      state.playing &&
      selectedIdsRef.current.length === 0 &&
      lastSelectionCountRef.current === 0
    ) {
      return;
    }
    lastSelectionCountRef.current = selectedIdsRef.current.length;
    const elements = readMonitorElementsRef.current();
    monitorElementsRef.current = elements;
    const targets = readTransformTargetsRef.current();
    setTransformTargets((current) =>
      JSON.stringify(current) === JSON.stringify(targets) ? current : targets,
    );
    const overlay = monitorSelectionOverlay(elements, state.selectedIds);
    setSelectionOutline((current) =>
      sameMonitorOverlay(current.overlay, overlay)
        ? current
        : {
            overlay,
            clipByNode: new Map(elements.map((element) => [element.id, element.clipId])),
          },
    );
  };
  // Free transform (T-M05a): the box edits the selected elements drawn on
  // this frame. While an agent's staged preview is on screen nothing can be edited.
  const agentPreviewOnScreen =
    agentPreviewState.document !== undefined &&
    agentPreviewState.document.baseRevision === session.projectRevisionId;
  const readTransformTargetsRef = useRef<
    (clipIds?: readonly string[]) => readonly MonitorTransformTarget[]
  >(() => []);
  readTransformTargetsRef.current = (clipIds) => {
    const frame = currentFrameRef.current;
    if (frame === undefined) return [];
    return buildTransformTargets({
      elements: readMonitorElementsRef.current(),
      frame,
      project: previewVisualProject,
      selectedClipIds: clipIds ?? selectedIdsRef.current,
      timeUs: state.playheadUs,
      agentPreviewOnScreen,
    });
  };
  // The playhead a release writes its keyframes at (T-M05b).
  const playheadRef = useRef(state.playheadUs);
  playheadRef.current = state.playheadUs;
  const livePatches = useMonitorTransformPreview();
  // A colour gesture in progress draws with its live grade (never written yet).
  const liveGrade = useColorGradePreview();
  // Hold to compare (T-K04) draws the picture without any colour grade; the
  // eyedropper's read-back draws one such frame, copies it and draws again.
  const gradeBypassed = useColorGradeBypass();
  const transformHost = useMemo<MonitorTransformHost>(
    () => ({
      preview: (patches) => monitorTransformPreview.set(patches),
      cancel: () => monitorTransformPreview.set(undefined),
      commit: (label: string, patches: TransformPatches) => {
        try {
          // One undo step for the whole gesture, as the aspect-ratio change does.
          // A value whose stopwatch is on gets a keyframe at the playhead (T-M05b).
          session.dispatchCompound(label, {
            document: {
              ...withTransformPatches(session.visualProject, patches, playheadRef.current),
              updatedAt: new Date().toISOString(),
            },
          });
          bumpProjectRevision();
        } catch (reason) {
          showToast(
            `Could not change the element: ${reason instanceof Error ? reason.message : String(reason)}`,
            'error',
          );
        } finally {
          monitorTransformPreview.set(undefined);
        }
      },
    }),
    [bumpProjectRevision, session, showToast],
  );
  const transformController = useMonitorTransform({
    enabled: programActive,
    readTargets: (clipIds) => readTransformTargetsRef.current(clipIds),
    host: transformHost,
    onBlocked: (message) => showToast(message, 'info'),
  });
  const [transformTargets, setTransformTargets] = useState<readonly MonitorTransformTarget[]>([]);
  const monitorSelection = useMemo<MonitorViewportSelection>(() => {
    const setters = { selectClips, toggleSelection, clearSelection };
    const hoverRevision = [state.playheadUs, previewVisualProject, timelineProject] as const;
    return {
      isElementAt: (point) => monitorHitClipIds(point, readMonitorElementsRef.current()).length > 0,
      doubleClick: (point) => {
        if (agentPreviewOnScreen) return false;
        const elements = readMonitorElementsRef.current();
        const clipId = monitorHitClipIds(point, elements)[0];
        if (clipId === undefined) return false;
        const element = elements.find((candidate) => candidate.clipId === clipId);
        const objectId =
          element !== undefined && previewVisualProject.visualObjects[element.id] !== undefined
            ? element.id
            : clipIdToObjectId(previewVisualProject, clipId);
        const object = objectId === undefined ? undefined : visualProject.visualObjects[objectId];
        if (object?.kind !== 'text') return false;
        if (textDraft?.begin(object) !== true) return true;
        selectClips([clipId]);
        return true;
      },
      hover: (point) => monitorHoverElementAt(point, monitorElementsRef.current, state.selectedIds),
      hoverRevision,
      click: (point, modifiers) =>
        applyMonitorSelection(
          monitorClickAction(
            monitorHitClipIds(point, readMonitorElementsRef.current()),
            selectedIdsRef.current,
            modifiers,
          ),
          setters,
        ),
      marquee: (start, end, modifiers) =>
        applyMonitorSelection(
          monitorMarqueeAction(
            monitorMarqueeClipIds(start, end, readMonitorElementsRef.current()),
            selectedIdsRef.current,
            modifiers.shift,
          ),
          setters,
        ),
      // A drag inside a selected box moves the selection; a drag on another
      // element selects it (Shift adds it) and moves it.
      dragElement: (start, modifiers) => {
        const elements = readMonitorElementsRef.current();
        const selected = selectedIdsRef.current;
        const insideSelected = elements.some(
          (element) =>
            selected.includes(element.clipId) &&
            element.hidden !== true &&
            boxContainsPoint(element.bounds.corners, start),
        );
        let clipIds = selected;
        if (!insideSelected) {
          const top = monitorHitClipIds(start, elements)[0];
          if (top === undefined) return undefined;
          clipIds = modifiers.shift && !selected.includes(top) ? [...selected, top] : [top];
          selectClips(clipIds);
        }
        const movingElements = elements.filter(
          (element) => clipIds.includes(element.clipId) && element.hidden !== true,
        );
        if (movingElements.length === 0) return undefined;
        const movingIds = new Set(movingElements.map((element) => element.id));
        const initialBox = movingElements
          .map((element) => element.bounds.aabb)
          .reduce((bounds, box) => {
            const left = Math.min(bounds.x, box.x);
            const top = Math.min(bounds.y, box.y);
            const right = Math.max(bounds.x + bounds.width, box.x + box.width);
            const bottom = Math.max(bounds.y + bounds.height, box.y + box.height);
            return { x: left, y: top, width: right - left, height: bottom - top };
          });
        const targets = collectSnapTargets(
          frameSize,
          elements
            .filter((element) => element.hidden !== true && !movingIds.has(element.id))
            .map((element) => element.bounds.aabb),
          viewOptions.guides,
        );
        const drag = transformController.startGesture({ kind: 'move' }, start, clipIds);
        if (drag === undefined) return undefined;
        const angle = movingElements.length === 1 ? movingElements[0]!.bounds.rotationDeg : 0;
        return {
          update: (point, nextModifiers) => {
            const deltaX = point.x - start.x;
            const deltaY = point.y - start.y;
            const result = snapMove(
              {
                ...initialBox,
                x: initialBox.x + deltaX,
                y: initialBox.y + deltaY,
              },
              targets,
              monitorView.view.zoom,
              nextModifiers.ctrl,
            );
            drag.update(
              {
                x: start.x + result.box.x - initialBox.x,
                y: start.y + result.box.y - initialBox.y,
              },
              { shift: nextModifiers.shift, alt: nextModifiers.alt },
            );
            setSnapFeedback({ box: result.box, angle, cursor: point, guides: result.guides });
          },
          end: (commit) => {
            drag.end(commit);
            setSnapFeedback(null);
          },
        };
      },
    };
  }, [
    clearSelection,
    agentPreviewOnScreen,
    frameSize,
    monitorView.view.zoom,
    previewVisualProject,
    selectClips,
    state.playheadUs,
    state.selectedIds,
    timelineProject,
    toggleSelection,
    transformController,
    visualProject,
    textDraft,
    viewOptions.guides,
  ]);
  const openMonitorContextMenu = (
    event: ReactMouseEvent<HTMLDivElement>,
    canvasPoint: { readonly x: number; readonly y: number },
  ) => {
    if (agentPreviewOnScreen) return;
    const elements = readMonitorElementsRef.current();
    const clipId = monitorHitClipIds(canvasPoint, elements)[0];
    if (clipId === undefined) return;
    const element = elements.find((candidate) => candidate.clipId === clipId);
    const objectId =
      element !== undefined && visualProject.visualObjects[element.id] !== undefined
        ? element.id
        : clipIdToObjectId(visualProject, clipId);
    const object = objectId === undefined ? undefined : visualProject.visualObjects[objectId];
    if (object === undefined) return;

    const selectedClip = Object.values(visualProject.compositions)
      .flatMap((composition) => composition.tracks.flatMap((track) => track.clips))
      .find((clip) => clip.id === clipId);
    const assetId =
      object.assetId ?? (selectedClip?.kind === 'video' ? selectedClip.assetId : undefined);
    const mediaFit = mediaFitSelection(visualProject, object, clipId);
    const frame = currentFrameRef.current;
    const composition =
      frame === undefined
        ? undefined
        : (previewVisualProject.compositions[frame.compositionId] ??
          previewVisualProject.compositions[previewVisualProject.rootCompositionId]);
    const transformableVisual =
      object.kind === 'image' ||
      object.kind === 'text' ||
      object.kind === 'shape' ||
      object.kind === 'html-scene' ||
      (object.kind === 'null' &&
        (selectedClip?.kind === 'video' ||
          previewVisualProject.assets[assetId ?? '']?.kind === 'image' ||
          previewVisualProject.assets[assetId ?? '']?.kind === 'video'));
    const transformTarget =
      transformableVisual && frame !== undefined
        ? readTransformTargetsRef
            .current([clipId])
            .find((candidate) => candidate.objectId === object.id)
        : undefined;
    const transformState =
      transformableVisual && transformTarget !== undefined && composition !== undefined
        ? monitorContextTransformState({
            objectId: object.id,
            object,
            project: previewVisualProject,
            target: transformTarget,
            frameWidth: composition.width,
            frameHeight: composition.height,
            activeCamera: composition.activeCameraId !== undefined,
          })
        : undefined;
    const missing =
      assetId !== undefined &&
      missingAssetIds?.has(assetId) === true &&
      onRelinkMissing !== undefined;
    const layerOrder = monitorVisualLayerOrder(visualProject, timelineProject, clipId, object.id);
    const layerIndex = layerOrder.indexOf(object.id);
    const layerOrderSupported =
      !hasOpaqueMonitorVisualLayerOrder(visualProject) &&
      !hasMalformedMonitorVisualLayerOrder(visualProject, timelineProject, clipId);
    const transformDisabledReason =
      transformState?.disabledReason ??
      (transformableVisual && transformState === undefined
        ? 'This element cannot be transformed in the current view.'
        : undefined);
    const items = buildMonitorContextMenuItems({
      objectId: object.id,
      clipId,
      canFit:
        mediaFit !== undefined &&
        mediaFit.disabledReason === undefined &&
        (!mediaFit.requiresOriginalDimensions || context.applyOriginalImageFit !== undefined),
      canCrop: monitorCropAvailable(object, previewVisualProject.assets[assetId ?? '']?.kind),
      missing,
      showTransformActions: transformableVisual,
      ...(transformDisabledReason === undefined ? {} : { transformDisabledReason }),
      ...(transformState?.centreDisabledReason === undefined
        ? {}
        : { centreDisabledReason: transformState.centreDisabledReason }),
      ...(transformState?.resetDisabledReason === undefined
        ? {}
        : { resetDisabledReason: transformState.resetDisabledReason }),
      ...(transformState === undefined
        ? {}
        : {
            alreadyCentred: transformState.alreadyCentred,
            alreadyReset: transformState.alreadyReset,
          }),
      showLayerActions: layerOrderSupported,
      canBringForward: layerOrderSupported && layerIndex >= 0 && layerIndex < layerOrder.length - 1,
      canSendBackward: layerOrderSupported && layerIndex > 0,
      onAction: (action: MonitorContextAction, targetId: string) => {
        if (action === 'bring-forward' || action === 'send-backward') {
          const direction = action === 'bring-forward' ? 'forward' : 'backward';
          const document = moveMonitorVisualLayer(
            session.visualProject,
            timelineProject,
            clipId,
            targetId,
            direction,
          );
          if (document === undefined) return;
          try {
            session.dispatchCompound(
              action === 'bring-forward' ? 'Bring forward' : 'Send backward',
              {
                document: { ...document, updatedAt: new Date().toISOString() },
              },
            );
            bumpProjectRevision();
          } catch (reason) {
            showToast(
              `Could not change the layer order: ${reason instanceof Error ? reason.message : String(reason)}`,
              'error',
            );
          }
        } else if (action === 'fit' || action === 'fill') {
          if (mediaFit === undefined) return;
          if (mediaFit.requiresOriginalDimensions) {
            context.applyOriginalImageFit?.(clipId, targetId, action);
            return;
          }
          const transaction = buildMediaFitTransaction(targetId, mediaFit, action);
          if (transaction !== undefined) dispatchProject(transaction);
        } else if (action === 'centre' || action === 'reset') {
          const transaction =
            action === 'centre'
              ? transformState?.centreTransaction
              : transformState?.resetTransaction;
          if (transaction !== undefined) dispatchProject(transaction);
        } else if (action === 'crop') {
          selectClips([clipId]);
          setCropObjectId(targetId);
          setCropMode(true);
        } else if (action === 'relink') {
          onRelinkMissing?.();
        }
      },
    });
    // A right-click inside the frame never opens the browser's own menu, even when a clip has no items.
    event.preventDefault();
    if (items.length === 0) return;
    selectClips([clipId]);
    setContextMenu({ x: event.clientX, y: event.clientY, items });
  };
  // Announced to screen readers (polite) when Tab changes the selected element (T-M12).
  const [keyAnnouncement, setKeyAnnouncement] = useState('');
  // Keyboard-only editing of the picture (T-M12): with focus on the picture (its
  // stage), Tab and Shift+Tab select the next and previous element and, at the first or last
  // element, let focus leave the picture. Esc leaves it.
  useEffect(() => {
    const onStage = (target: EventTarget | null) =>
      target instanceof HTMLElement && target.hasAttribute('data-monitor-stage');
    const visibleIds = () =>
      readMonitorElementsRef
        .current()
        .filter((element) => element.hidden !== true)
        .map((element) => element.clipId);
    const stepFor = (backwards: boolean) =>
      nextElementClipId(visibleIds(), selectedIdsRef.current, backwards);
    const removeTab = scopedKeyTable.register({
      scope: MONITOR_KEY_SCOPE,
      // No step (the first or last element) means no match: the browser's Tab moves focus out.
      match: (event) =>
        event.key === 'Tab' &&
        !event.ctrlKey &&
        !event.metaKey &&
        !event.altKey &&
        onStage(event.target ?? null) &&
        stepFor(event.shiftKey) !== undefined,
      run: (event) => {
        const ids = visibleIds();
        const next = stepFor(event.shiftKey);
        if (next === undefined) return;
        selectClips([next]);
        setKeyAnnouncement(`Element ${ids.indexOf(next) + 1} of ${ids.length} selected`);
      },
    });
    const removeEscape = scopedKeyTable.register({
      scope: MONITOR_KEY_SCOPE,
      match: (event) => event.key === 'Escape' && onStage(event.target ?? null),
      run: (event) => {
        if (event.target instanceof HTMLElement) event.target.blur();
      },
    });
    return () => {
      removeTab();
      removeEscape();
    };
  }, [selectClips]);
  const monitorResourceTokenRef = useRef(
    `monitor:${crypto.randomUUID?.() ?? Date.now().toString(36)}`,
  );

  useEffect(() => {
    const syncFullscreenState = () =>
      setFullscreen(document.fullscreenElement === panelRef.current);
    document.addEventListener('fullscreenchange', syncFullscreenState);
    return () => document.removeEventListener('fullscreenchange', syncFullscreenState);
  }, [panelRef]);

  useEffect(() => {
    let cancelled = false;
    const mattes = readImageMatteMap(previewVisualProject);
    const activeStickerIds = new Set(
      Object.values(previewVisualProject.visualObjects)
        .filter(
          (object) =>
            object.kind === 'image' &&
            object.assetId !== undefined &&
            !isSyntheticScene3dAssetRecord(previewVisualProject.assets[object.assetId]),
        )
        .map((object) => object.id),
    );
    stickerImageCache.clearMissing(activeStickerIds);
    void Promise.all(
      Object.values(previewVisualProject.visualObjects).map(async (object) => {
        if (object.assetId === undefined || !activeStickerIds.has(object.id)) return;
        await stickerImageCache.syncObject({
          objectId: object.id,
          assetId: object.assetId,
          ...(mattes[object.id] !== undefined ? { matteAssetId: mattes[object.id] } : {}),
          crop: object.transform.crop,
          loadBlob: loadProjectAssetBlob,
        });
      }),
    )
      .then(() => {
        if (cancelled) return;
        setSceneTick((tick) => tick + 1);
      })
      .catch((error) => {
        if (cancelled) return;
        console.warn('Failed to sync sticker bitmaps', error);
      });
    return () => {
      cancelled = true;
    };
  }, [loadProjectAssetBlob, previewVisualProject, stickerTick]);

  // Zoom, pan, panel size, screen pixel ratio and quality go to the renderer
  // as a Monitor-only view and pixel scale. They re-draw the pixels without
  // rebuilding the frame, and they never enter the IR or the export.
  applyViewRef.current = (renderer: MonitorBackend): void => {
    if (!programActive) return;
    renderer.setView(
      monitorView.view,
      monitorView.viewportSize,
      monitorPixelScale(activePreviewQuality, devicePixelRatio),
    );
  };

  composeRef.current = (ungraded = false): PreviewFrame | undefined => {
    if (!programActive || missingFonts.length > 0) return;
    const composition = previewVisualProject.compositions[previewVisualProject.rootCompositionId];
    if (composition === undefined) return;
    const cameraId = composition.activeCameraId;
    // A Monitor drag in progress draws with its live values (never written yet).
    const patches = monitorTransformPreview.get();
    const drawnProject = withTransformPatches(previewVisualProject, patches, state.playheadUs);
    // A colour gesture in progress draws with its live grade (never written yet).
    const withoutGrade = gradeBypassed || ungraded;
    const drawnGrade = withoutGrade ? undefined : liveGrade;
    const gradedProject = withoutGrade
      ? withoutColorGrades(previewVisualProject)
      : withColorGradePreview(previewVisualProject, liveGrade);
    const gradedClip =
      drawnGrade?.scope === 'clip' && drawnGrade.clipId !== undefined
        ? findVideoClipById(timelineProject, drawnGrade.clipId)
        : undefined;
    const objectsById = drawnProject.visualObjects as Readonly<Record<string, VisualObjectV1>>;
    // A text or sticker bound to a clip is drawn only while that clip plays.
    const occurrences = timelineClipOccurrencesAt(timelineProject, state.playheadUs, drawnProject);
    const hidden = hiddenClipIds(timelineProject, drawnProject);
    const unavailable =
      offlineClipIds.size === 0 ? hidden : new Set([...hidden, ...offlineClipIds]);
    const pair = resolvePreviewTransition(
      gradedProject,
      timelineProject,
      state.playheadUs,
      unavailable,
    );
    const transition =
      pair?.transition ??
      activeTransitionAt(
        gradedProject,
        state.playheadUs,
        transitionClipTimes(timelineProject),
        unavailable,
      );
    // Keep 2D playback moving while textures load. Only hold a previous scene
    // during playback and only within the same visible occurrence, never on a seek.
    const sceneLayers =
      state.playing && scene3d.pending
        ? scene3d.previous.filter(({ occurrence }) =>
            isSceneOccurrenceActiveAt(occurrence, state.playheadUs),
          )
        : scene3d.layers;
    const sceneSizes = Object.fromEntries(
      sceneLayers.map(({ occurrence, bitmapKey }) => [
        occurrence.objectId ?? bitmapKey,
        { width: composition.width, height: composition.height },
      ]),
    );
    const liveTimelineClipIds = collectLiveTimelineClipIds(timelineProject);
    const resolved: ResolvedObject[] = Object.values(drawnProject.visualObjects)
      .filter((object) =>
        isMonitorVisualObjectActive(drawnProject, object, hidden, occurrences, liveTimelineClipIds),
      )
      .filter(
        (object) =>
          object.kind !== 'image' ||
          object.assetId === undefined ||
          Object.hasOwn(sceneSizes, object.id) ||
          (!isSyntheticScene3dAssetRecord(drawnProject.assets[object.assetId]) &&
            confirmedMissingAssetIds?.has(object.assetId) !== true),
      )
      .map((object) => ({
        object,
        transform: evaluateCameraExpressionTransform(
          object.id,
          cameraId,
          objectsById,
          state.playheadUs,
          composition.height,
          drawnProject.propertyAnimations,
        ).transform,
      }));
    const rawFrame = withCaptionBurnInNodes(
      buildRenderFrameIR(
        composition.id,
        state.playheadUs,
        composition.width,
        composition.height,
        resolved,
        {
          ...renderFrameOptions(
            gradedProject,
            timelineProject,
            state.playheadUs,
            { ...imageSizesFromCache(state.playheadUs), ...sceneSizes },
            unavailable,
            false,
            pair ?? null,
          ),
          // Nothing drawn means transparent here, so the Monitor shows its checkerboard (or the black or
          // grey it was set to) instead of a solid colour. Export keeps its own solid background.
          background: MONITOR_EMPTY_FRAME_BACKGROUND,
        },
      ),
      previewVisualProject,
      hidden,
    );
    const visualFrame = withSceneOccurrenceNodes(
      rawFrame,
      sceneLayers,
      composition.width,
      composition.height,
    );
    const candidateDecodedFrames: readonly DecodedPreviewFrame[] =
      previewVideoFrames !== undefined && previewVideoFrames.length > 0
        ? previewVideoFrames
        : previewVideoFrame !== undefined
          ? [previewVideoFrame]
          : [];
    const visibleDecodedFrames = candidateDecodedFrames.filter((candidate) =>
      isDecodedPreviewClipVisible(
        candidate.node.id,
        occurrences.visibleClipIds,
        offlineClipIds,
        transition,
      ),
    );
    const resolvedVideoNodes = visibleDecodedFrames
      .map((decodedFrame) => {
        const decodedClip = findVideoClipById(timelineProject, decodedFrame.node.id);
        const committedDecodedGrade =
          withoutGrade || decodedClip === undefined
            ? undefined
            : colorGradeForClipAtTime(gradedProject, decodedClip, state.playheadUs);
        const baseDecodedNode =
          committedDecodedGrade === undefined
            ? withoutVideoNodeGrade(decodedFrame.node)
            : { ...decodedFrame.node, colorGrade: committedDecodedGrade };
        return withPreviewVideoNode(
          withColorGradePreviewNode(
            baseDecodedNode,
            drawnGrade,
            gradedProject,
            state.playheadUs,
            gradedClip === undefined
              ? undefined
              : { startUs: gradedClip.startUs, durationUs: gradedClip.durationUs },
          ),
          drawnProject,
          patches,
          state.playheadUs,
        );
      })
      .sort((left, right) => left.zIndex - right.zIndex);
    const frame =
      resolvedVideoNodes.length === 0
        ? visualFrame
        : withVideoFrameNodes(visualFrame, resolvedVideoNodes);
    const videoBitmaps = new Map(clipFrameCache);
    for (const id of offlineClipIds) videoBitmaps.delete(id);
    for (const decodedFrame of visibleDecodedFrames) {
      videoBitmaps.set(decodedFrame.node.id, decodedFrame.bitmap);
    }
    const resolvedObjectIds = new Set(resolved.map((entry) => entry.object.id));
    for (const [id, bitmap] of sceneCacheRef.current.bitmaps()) {
      if (resolvedObjectIds.has(id)) videoBitmaps.set(id, bitmap);
    }
    for (const [id, bitmap] of stickerImageCache.bitmaps(state.playheadUs)) {
      if (resolvedObjectIds.has(id)) videoBitmaps.set(id, bitmap);
    }
    for (const { bitmapKey, bitmap } of sceneLayers) videoBitmaps.set(bitmapKey, bitmap);
    applyClipGradesToTransitionBitmaps(
      gradedProject,
      timelineProject,
      transition,
      state.playheadUs,
      videoBitmaps,
      (grade) => colorLutResolverRef.current?.resolveColorLut(grade),
      pair,
    );
    return { frame, bitmaps: videoBitmaps };
  };

  const finishMonitorPaint = (frame: RenderFrameIR, renderStartedAtMs: number): void => {
    currentFrameRef.current = frame;
    const renderedAtMs = performance.now();
    if (state.playing) {
      const sample = recordMonitorFrame(
        performanceTrackerRef.current,
        frame.timeUs,
        renderedAtMs,
        previewFrameRate,
      );
      performanceTrackerRef.current = sample.tracker;
      if (sample.stats !== undefined) setPerformanceStats(sample.stats);
      if (
        previewQuality === 'auto' &&
        !scene3d.pending &&
        (!scene3d.layers.length || !measuredSceneLayers.current.has(scene3d.layers))
      ) {
        measuredSceneLayers.current.add(scene3d.layers);
        const decision = chooseAutoPreviewQuality(
          activePreviewQualityRef.current,
          renderedAtMs - renderStartedAtMs + scene3d.rasterMs,
          previewFrameRate,
          autoPreviewQualityStateRef.current,
        );
        autoPreviewQualityStateRef.current = decision.state;
        if (decision.quality !== activePreviewQualityRef.current)
          setAutoPreviewQuality(decision.quality);
      } else if (previewQuality !== 'auto') {
        autoPreviewQualityStateRef.current = INITIAL_AUTO_PREVIEW_QUALITY_STATE;
      }
    } else {
      autoPreviewQualityStateRef.current = INITIAL_AUTO_PREVIEW_QUALITY_STATE;
    }
    refreshSelectionOutlineRef.current();
    if (renderedAgentDocumentPreview !== undefined && agentPreviewSurfaceVisible && scene3d.error) {
      appAgentPreviewStore.reportDocumentFailure(
        renderedAgentDocumentPreview.runId,
        renderedAgentDocumentPreview.bundleVersion,
      );
    }
    // A staged document becomes review-ready only after the real program
    // renderer has accepted it. This is not a commit/approval path.
    if (
      renderedAgentDocumentPreview !== undefined &&
      agentPreviewSurfaceVisible &&
      !scene3d.pending &&
      !scene3d.error
    ) {
      appAgentPreviewStore.acknowledgeRender(
        renderedAgentDocumentPreview.runId,
        renderedAgentDocumentPreview.bundleVersion,
        'document',
      );
      const acknowledgementKey = `${renderedAgentDocumentPreview.runId}:${renderedAgentDocumentPreview.bundleVersion}`;
      if (documentPreviewAcknowledgementRef.current !== acknowledgementKey) {
        documentPreviewAcknowledgementRef.current = acknowledgementKey;
        setDocumentPreviewAcknowledgement(acknowledgementKey);
      }
    }
  };

  paintRef.current = (): void => {
    const renderStartedAtMs = performance.now();
    const renderer = rendererRef.current;
    if (renderer === null) return;
    const image = composeRef.current();
    if (image === undefined) return;
    applyViewRef.current(renderer);
    const result = renderer.render(image.frame, image.bitmaps);
    if (result instanceof Promise) {
      const { signal } = monitorSurfaceAbortRef.current;
      void result.then((drawn) => {
        if (drawn && !signal.aborted && rendererRef.current === renderer)
          finishMonitorPaint(image.frame, renderStartedAtMs);
      });
    } else {
      finishMonitorPaint(image.frame, renderStartedAtMs);
    }
  };

  useEffect(() => {
    const container = containerRef.current;
    if (container === null) return;
    const rendererResourceToken = monitorResourceTokenRef.current;
    if (rendererDisposeTimerRef.current !== undefined) {
      window.clearTimeout(rendererDisposeTimerRef.current);
      rendererDisposeTimerRef.current = undefined;
    }
    let disposed = false;
    const initialization =
      rendererPromiseRef.current ??
      createMonitorBackend({
        parent: container,
        resolution: previewQualityResolution(activePreviewQualityRef.current),
        resolveColorLut: (grade) => colorLutResolverRef.current?.resolveColorLut(grade),
        onError: (reason) => setError(reason instanceof Error ? reason.message : String(reason)),
      });
    rendererPromiseRef.current = initialization;
    initialization
      .then((created) => {
        if (disposed) return;
        rendererRef.current = created;
        setRendererReadyVersion((version) => version + 1);
        recordPreviewResourceCreated('pixi-renderer', rendererResourceToken);
        paintRef.current();
      })
      .catch((reason: unknown) => {
        if (disposed) return;
        setError(reason instanceof Error ? reason.message : String(reason));
      });
    return () => {
      disposed = true;
      // React StrictMode replays effects while preserving this panel. Reuse
      // the same async Pixi Application across that replay so two renderers do
      // not race through Pixi's process-wide CanvasText texture pool. A real
      // unmount has no matching setup and disposes after the zero-delay gate.
      rendererDisposeTimerRef.current = window.setTimeout(() => {
        rendererDisposeTimerRef.current = undefined;
        const pending = rendererPromiseRef.current;
        const existing = rendererRef.current;
        rendererPromiseRef.current = null;
        rendererRef.current = null;
        if (pending !== null)
          void pending
            .then((created) => created.destroy())
            .catch(() => undefined)
            .finally(() => recordPreviewResourceReleased('pixi-renderer', rendererResourceToken));
        else {
          existing?.destroy();
          recordPreviewResourceReleased('pixi-renderer', rendererResourceToken);
        }
      }, 0);
    };
  }, [previewQuality]);

  useLayoutEffect(() => {
    const renderer = rendererRef.current;
    if (!programActive || renderer === null) return;
    setMonitorPixelReader(() => renderer.readPixels());
    setMonitorUngradedPixelReader((maxWidth, maxHeight, region) => {
      const alternate = composeRef.current(true);
      if (alternate === undefined) return undefined;
      if (renderer.readAlternate !== undefined)
        return renderer.readAlternate(alternate, [maxWidth, maxHeight, region]);
      const displayed = composeRef.current();
      if (displayed === undefined) return undefined;
      try {
        renderer.render(alternate.frame, alternate.bitmaps);
        return renderer.readPixels(maxWidth, maxHeight, region);
      } finally {
        renderer.render(displayed.frame, displayed.bitmaps);
      }
    });
    return () => {
      setMonitorPixelReader(undefined);
      setMonitorUngradedPixelReader(undefined);
    };
  }, [programActive, rendererReadyVersion]);

  useEffect(() => {
    const current = loadEditorUiPreferences(storage);
    saveEditorUiPreferences(storage, {
      ...current,
      monitorPreview: { ...current.monitorPreview, quality: previewQuality },
    });
  }, [previewQuality, storage]);

  useEffect(() => {
    const sceneCache = sceneCacheRef.current;
    const scenes = Object.values(previewVisualProject.visualObjects).filter(
      (object) => object.kind === 'html-scene',
    );
    if (!programActive || scenes.length === 0) {
      sceneCache.destroy();
      return;
    }
    // Match Program paint so an offscreen sandbox only exists while its scene can be drawn.
    const occurrences = timelineClipOccurrencesAt(
      timelineProject,
      state.playheadUs,
      previewVisualProject,
    );
    const hidden = hiddenClipIds(timelineProject, previewVisualProject);
    const liveTimelineClipIds = collectLiveTimelineClipIds(timelineProject);
    const visibleScenes = scenes.filter((object) =>
      isMonitorVisualObjectActive(
        previewVisualProject,
        object,
        hidden,
        occurrences,
        liveTimelineClipIds,
      ),
    );
    if (visibleScenes.length === 0) {
      sceneCache.destroy();
      return;
    }
    let cancelled = false;
    const renderer = rendererRef.current;
    if (renderer !== null) applyViewRef.current(renderer);
    // The worker acknowledges setView asynchronously; its last resolution may
    // still describe another quality. Capture against the requested active view
    // during play and pause; Auto resolves to its current adaptive quality here.
    const pixelScale =
      monitorPixelScale(activePreviewQuality, devicePixelRatio) * monitorView.view.zoom;
    const objectTimesUs = resolveHtmlSceneObjectTimesUs(
      previewVisualProject,
      timelineProject,
      state.playheadUs,
    );
    void sceneCache
      .sync(Object.fromEntries(visibleScenes.map((scene) => [scene.id, scene])), state.playheadUs, {
        pixelScale,
        variables: seedSceneVariables(previewVisualProject),
        objectTimesUs,
        agentHtmlScenes: (
          previewVisualProject as { readonly agentHtmlScenes?: JoyProjectV3['agentHtmlScenes'] }
        ).agentHtmlScenes,
      })
      .then(() => {
        if (cancelled) return;
        setSceneTick((value) => value + 1);
      });
    return () => {
      cancelled = true;
    };
  }, [
    programActive,
    state.playheadUs,
    state.playing,
    timelineProject,
    previewVisualProject,
    activePreviewQuality,
    devicePixelRatio,
    monitorView.view.zoom,
    monitorView.viewportSize,
    rendererReadyVersion,
  ]);

  useEffect(() => () => sceneCacheRef.current.destroy(), []);

  // A timeline selection shows on the Monitor without a repaint.
  useEffect(() => {
    refreshSelectionOutlineRef.current();
  }, [state.selectedIds, timelineProject, previewVisualProject]);

  useEffect(() => {
    const renderer = rendererRef.current;
    if (renderer !== null) applyViewRef.current(renderer);
  }, [activePreviewQuality, devicePixelRatio, monitorView.view, monitorView.viewportSize]);

  useEffect(() => {
    paintRef.current();
  }, [
    agentPreviewSurfaceVisible,
    programActive,
    clipFrameCache,
    clipFrameTick,
    previewVideoFrame,
    previewVideoFrames,
    state.playing,
    state.playheadUs,
    timelineProject,
    visualProject,
    previewVisualProject,
    sceneTick,
    scene3d.layers,
    scene3d.pending,
    scene3d.error,
    livePatches,
    liveGrade,
    gradeBypassed,
    projectFontTick,
    confirmedMissingAssetIds,
    offlineClipIds,
  ]);

  const zoomLabel = monitorZoomLabel(monitorView.fit, monitorView.view.zoom);
  const spaceHeld = useSpaceHold();
  const transformOverlays = useMemo(
    () => buildMonitorOverlays(transformTargets, monitorView.view.zoom),
    [monitorView.view.zoom, transformTargets],
  );
  const transformGroup = useMemo(
    () => buildMonitorGroupOverlay(transformTargets, monitorView.view.zoom),
    [monitorView.view.zoom, transformTargets],
  );
  const editingTextObject =
    editingTextId === undefined ? undefined : visualProject.visualObjects[editingTextId];
  const editingTextOverlay =
    editingTextId === undefined
      ? undefined
      : transformOverlays.find((overlay) => overlay.elementId === editingTextId);
  const selectedMediaOverlay = transformOverlays.length === 1 ? transformOverlays[0] : undefined;
  const selectedMediaResolution =
    selectedMediaOverlay === undefined
      ? undefined
      : resolveMonitorOverlayObject(
          visualProject,
          selectedMediaOverlay.elementId,
          transformTargets,
        );
  const selectedMediaObject = selectedMediaResolution?.object;
  const selectedTimelineClip =
    state.selectedIds.length !== 1
      ? undefined
      : Object.values(timelineProject.compositions)
          .flatMap((entry) => entry.tracks.flatMap((track) => track.clips))
          .find((clip) => clip.id === state.selectedIds[0]);
  const selectedMediaAssetId =
    selectedMediaObject?.assetId ??
    (selectedTimelineClip?.kind === 'video' ? selectedTimelineClip.assetId : undefined);
  const selectedMediaAssetKind =
    selectedMediaAssetId === undefined
      ? undefined
      : previewVisualProject.assets[selectedMediaAssetId]?.kind;
  const selectedCropOverlay =
    selectedMediaObject !== undefined &&
    monitorCropAvailable(selectedMediaObject, selectedMediaAssetKind)
      ? selectedMediaOverlay
      : undefined;
  const selectedCropTarget =
    selectedCropOverlay === undefined
      ? undefined
      : resolveMonitorOverlayObject(visualProject, selectedCropOverlay.elementId, transformTargets);
  const cropTargetId =
    cropObjectId ?? selectedCropTarget?.objectId ?? selectedCropOverlay?.elementId;
  const cropTargetObject =
    cropObjectId === undefined
      ? selectedCropTarget?.object
      : visualProject.visualObjects[cropObjectId];
  const cropOverlayNodeId =
    monitorCropOverlayNodeId(cropTargetId, transformTargets) ?? cropTargetId;
  const cropOverlay =
    cropOverlayNodeId === undefined
      ? undefined
      : transformOverlays.find((overlay) => overlay.elementId === cropOverlayNodeId);
  useEffect(() => {
    if (!cropMode || cropObjectId === undefined) return;
    if (resolveObjectIdForSelection(visualProject, state.selectedIds) === cropObjectId) return;
    setCropMode(false);
    setCropObjectId(undefined);
  }, [cropMode, cropObjectId, state.selectedIds, visualProject]);
  const commitMonitorCrop = (crop: CropInsets) => {
    if (cropTargetId === undefined) return;
    const object = session.visualProject.visualObjects[cropTargetId];
    const selectedClip =
      state.selectedIds.length !== 1
        ? undefined
        : Object.values(timelineProject.compositions)
            .flatMap((entry) => entry.tracks.flatMap((track) => track.clips))
            .find((clip) => clip.id === state.selectedIds[0]);
    const assetId =
      object?.assetId ?? (selectedClip?.kind === 'video' ? selectedClip.assetId : undefined);
    const assetKind =
      assetId === undefined ? undefined : session.visualProject.assets[assetId]?.kind;
    if (
      object === undefined ||
      !monitorCropAvailable(object, assetKind) ||
      JSON.stringify(object.transform.crop) === JSON.stringify(crop)
    )
      return;
    dispatchProject({
      label: 'Crop',
      commands: [{ type: 'object.setCrop', payload: { objectId: cropTargetId, crop } }],
    });
  };
  const transformSnapTargets = collectSnapTargets(
    frameSize,
    monitorElementsRef.current
      .filter((element) => element.hidden !== true && !state.selectedIds.includes(element.clipId))
      .map((element) => element.bounds.aabb),
    viewOptions.guides,
  );
  // A selected text with a gradient fill shows its two anchors on the picture: drag them to place the gradient.
  const gradientTarget = useMemo(() => {
    if (transformOverlays.length !== 1) return undefined;
    const overlay = transformOverlays[0]!;
    const object = visualProject.visualObjects[overlay.elementId];
    const fill = object?.kind === 'text' ? object.textStyle?.fill : undefined;
    if (object === undefined || fill === undefined || fill.kind !== 'linear-gradient')
      return undefined;
    const anchors = textGradientAnchors(fill);
    return {
      overlay,
      objectId: object.id,
      start: anchors.start,
      end: anchors.end,
      startColor: fill.stops[0]?.color ?? '#ffffff',
      endColor: fill.stops[fill.stops.length - 1]?.color ?? '#ffffff',
    };
  }, [transformOverlays, visualProject]);
  const gradientPending = useRef<{
    objectId: string;
    start: TextGradientPointV1;
    end: TextGradientPointV1;
  } | null>(null);
  const gradientFrame = useRef<number | undefined>(undefined);
  useLayoutEffect(() => {
    if (!programActive) return;
    return () => {
      if (gradientFrame.current !== undefined) cancelAnimationFrame(gradientFrame.current);
      gradientFrame.current = undefined;
      gradientPending.current = null;
    };
  }, [programActive]);
  const moveGradientAnchors = (next: {
    readonly start: TextGradientPointV1;
    readonly end: TextGradientPointV1;
  }) => {
    if (gradientTarget === undefined) return;
    gradientPending.current = { objectId: gradientTarget.objectId, ...next };
    if (gradientFrame.current !== undefined) return;
    // One project write per frame while the dot is dragged.
    gradientFrame.current = requestAnimationFrame(() => {
      gradientFrame.current = undefined;
      const pending = gradientPending.current;
      gradientPending.current = null;
      if (pending === null) return;
      const project = context.visualProject;
      const object = project.visualObjects[pending.objectId];
      if (object?.kind !== 'text' || object.textStyle?.fill.kind !== 'linear-gradient') return;
      context.replaceVisualProject({
        ...project,
        visualObjects: {
          ...project.visualObjects,
          [pending.objectId]: {
            ...object,
            textStyle: {
              ...object.textStyle,
              fill: { ...object.textStyle.fill, start: pending.start, end: pending.end },
            },
          },
        },
      });
    });
  };
  const frameRect = monitorFrameRect(monitorView.view, frameSize);

  const toggleFullscreen = () => {
    if (!programActive) return;
    const el = panelRef.current;
    if (el === null) return;
    if (document.fullscreenElement === el) {
      void document
        .exitFullscreen()
        .catch((reason) => setError(reason instanceof Error ? reason.message : String(reason)));
      return;
    }
    void el
      .requestFullscreen()
      .catch((reason) => setError(reason instanceof Error ? reason.message : String(reason)));
  };

  const handleMonitorEffectDragOver = useCallback((event: React.DragEvent) => {
    if (
      !event.dataTransfer.types.includes('application/x-joy-effect') &&
      !event.dataTransfer.types.includes('Files')
    )
      return;
    event.preventDefault();
    event.dataTransfer.dropEffect = 'copy';
    setMonitorDragOver(true);
  }, []);

  const handleMonitorEffectDragLeave = useCallback(() => {
    setMonitorDragOver(false);
  }, []);

  const applyMonitorEffect = useCallback(
    (effectId: string) => {
      const objectId = resolveObjectIdForSelection(visualProject, state.selectedIds);
      if (!objectId || !isSingleVideoClipSelected(timelineProject, state.selectedIds)) {
        showToast('Select one video clip before dropping an effect.', 'info');
        return;
      }
      const descriptor = effectRegistry.getEffect(effectId);
      if (!descriptor) return;
      const defaults: Record<string, unknown> = {};
      for (const p of descriptor.params) defaults[p.key] = p.defaultValue;
      dispatchProject({
        label: `Effect: ${effectId}`,
        commands: [
          {
            type: 'effect.add',
            payload: { objectId, effectId, params: defaults },
          },
        ],
      } as unknown as VisualObjectTransaction);
    },
    [dispatchProject, timelineProject, visualProject, state.selectedIds, showToast],
  );

  const handleMonitorEffectDrop = useCallback(
    (event: React.DragEvent) => {
      event.preventDefault();
      setMonitorDragOver(false);
      if (event.dataTransfer.types.includes('Files') || event.dataTransfer.files.length > 0) {
        event.stopPropagation();
        onFilesDrop?.(Array.from(event.dataTransfer.files));
        return;
      }
      const raw = event.dataTransfer.getData('application/x-joy-effect');
      if (!raw) return;
      try {
        const payload = JSON.parse(raw) as { kind: string; effectId: string; source: string };
        applyMonitorEffect(payload.effectId);
      } catch {
        /* ignore malformed */
      }
    },
    [applyMonitorEffect, onFilesDrop],
  );

  const handlePointerDndMove = useCallback(
    (
      payload: EditorPointerDragPayload,
      target: EditorPointerDropTarget | undefined,
      event: globalThis.PointerEvent | undefined,
    ) => {
      setMonitorDragOver(
        event !== undefined &&
          target?.kind === 'monitor' &&
          (payload.kind === 'media' || payload.kind === 'effect'),
      );
    },
    [],
  );

  const monitorSurfaceAbortRef = useRef<AbortController>(new AbortController());
  useLayoutEffect(() => {
    if (!programActive) return;
    const abortController = new AbortController();
    monitorSurfaceAbortRef.current = abortController;
    return () => {
      abortController.abort();
    };
  }, [programActive]);

  const handlePointerDndDrop = useCallback(
    (payload: EditorPointerDragPayload, target: EditorPointerDropTarget) => {
      setMonitorDragOver(false);
      if (target.kind !== 'monitor') return;
      if (payload.kind === 'media') {
        if (onAssetDrop === undefined) {
          showToast('The Monitor cannot add media in this workspace.', 'info');
          return;
        }
        const { signal } = monitorSurfaceAbortRef.current;
        Promise.resolve(
          onAssetDrop(payload.asset, payload.librarySource, {
            isCurrent: () => !signal.aborted,
            signal,
          }),
        ).catch((error: unknown) => {
          if (signal.aborted) return;
          showToast(
            `Failed to add media to the timeline: ${
              error instanceof Error ? error.message : String(error)
            }`,
            'error',
          );
        });
      } else if (payload.kind === 'effect') {
        applyMonitorEffect(payload.effectId);
      }
    },
    [applyMonitorEffect, onAssetDrop, showToast],
  );

  useEffect(() => {
    if (!programActive) {
      setMonitorDragOver(false);
      setContextMenu(undefined);
      return;
    }
    return registerEditorPointerDndRoot(programSurface, {
      onMove: handlePointerDndMove,
      onDrop: handlePointerDndDrop,
    });
  }, [handlePointerDndDrop, handlePointerDndMove, programActive, programSurface]);

  const toggleCrop = useCallback(() => {
    if (cropMode) {
      setCropMode(false);
      setCropObjectId(undefined);
    } else if (selectedCropOverlay !== undefined) {
      setCropObjectId(selectedCropTarget?.objectId ?? selectedCropOverlay.elementId);
      setCropMode(true);
    }
  }, [cropMode, selectedCropOverlay, selectedCropTarget]);

  useEffect(() => {
    monitorCropBridge.publish({
      cropMode,
      cropAvailable: selectedCropOverlay !== undefined,
      toggle: toggleCrop,
    });
  }, [cropMode, selectedCropOverlay, toggleCrop]);

  useEffect(() => () => monitorCropBridge.reset(), []);

  return createPortal(
    <>
      <p className="sr-only" role="status" aria-live="polite" data-monitor-announcement>
        {keyAnnouncement}
      </p>
      {error !== undefined && <p className="monitor-error">{error}</p>}
      {scene3d.error && <p className="monitor-error">3D scene preview failed. {scene3d.error}</p>}
      {droppedImportProgress !== undefined && onCancelDroppedImport !== undefined && (
        <DroppedImportProgress progress={droppedImportProgress} onCancel={onCancelDroppedImport} />
      )}
      <MonitorViewport
        controller={monitorView}
        dragOver={monitorDragOver}
        onDragOver={handleMonitorEffectDragOver}
        onDragLeave={handleMonitorEffectDragLeave}
        onDrop={handleMonitorEffectDrop}
        readThumbnail={readNavigatorThumbnail}
        selection={monitorSelection}
        background={viewOptions.background}
        playing={state.playing}
        onContextMenu={openMonitorContextMenu}
      >
        <MonitorFrameMatte background={viewOptions.background} rect={frameRect} />
        <div
          ref={containerRef}
          className="monitor-canvas"
          style={missingFonts.length > 0 ? { visibility: 'hidden' } : undefined}
        />
        {programActive &&
          agentPreviewSurfaceVisible &&
          !agentPreviewOnScreen &&
          !gradeBypassed &&
          collectLiveTimelineClipIds(timelineProject).size === 0 && (
            <Suspense fallback={null}>
              <LazyMonitorAgentStage
                frameRect={frameRect}
                frameSize={frameSize}
                frameRate={previewFrameRate}
                context={context}
              />
            </Suspense>
          )}
        <MonitorFeedback
          fontUnavailable={missingFonts.length > 0}
          name={mediaOfflineName}
          missingCount={projectMissingCount}
          onReview={onRelinkMissing}
        />
        <MonitorOverlays
          view={monitorView.view}
          frame={frameSize}
          viewportSize={monitorView.viewportSize}
          options={viewOptions}
          onGuidesChange={(guides) => setViewOptions((current) => ({ ...current, guides }))}
        />
        <MonitorSelectionOverlay
          overlay={selectionOutline.overlay}
          frame={frameSize}
          frameRect={frameRect}
          clipIdOf={(nodeId) => selectionOutline.clipByNode.get(nodeId)}
        />
        <MonitorTransformBox
          overlays={editingTextOverlay === undefined && !cropMode ? transformOverlays : []}
          group={editingTextOverlay === undefined && !cropMode ? transformGroup : undefined}
          view={monitorView.view}
          viewportSize={monitorView.viewportSize}
          interactive={
            monitorView.tool === 'select' && !spaceHeld && editingTextOverlay === undefined
          }
          startGesture={transformController.startGesture}
          snapTargets={transformSnapTargets}
          onSnapFeedback={setSnapFeedback}
        />
        {textDraft !== undefined &&
          editingTextObject?.kind === 'text' &&
          editingTextOverlay !== undefined && (
            <MonitorTextInlineEditor
              key={editingTextObject.id}
              object={editingTextObject}
              overlay={editingTextOverlay}
              view={monitorView.view}
              controller={textDraft}
              projectFontFamilies={projectFontFamilies}
            />
          )}
        {cropMode &&
          cropTargetObject !== undefined &&
          monitorCropAvailable(cropTargetObject, selectedMediaAssetKind) &&
          cropOverlay !== undefined && (
            <MonitorCropBox
              key={cropTargetObject.id}
              crop={cropTargetObject.transform.crop}
              overlay={cropOverlay}
              view={monitorView.view}
              viewportSize={monitorView.viewportSize}
              onCommit={commitMonitorCrop}
              onClose={() => {
                setCropMode(false);
                setCropObjectId(undefined);
              }}
            />
          )}
        <MonitorSnapOverlay
          feedback={snapFeedback}
          view={monitorView.view}
          viewportSize={monitorView.viewportSize}
        />
        {!cropMode && gradientTarget !== undefined && (
          <MonitorGradientAnchors
            overlay={gradientTarget.overlay}
            start={gradientTarget.start}
            end={gradientTarget.end}
            startColor={gradientTarget.startColor}
            endColor={gradientTarget.endColor}
            view={monitorView.view}
            viewportSize={monitorView.viewportSize}
            interactive={monitorView.tool === 'select' && !spaceHeld}
            onChange={moveGradientAnchors}
          />
        )}
        <MonitorEyedropper
          view={monitorView.view}
          frame={frameSize}
          playheadUs={state.playheadUs}
        />
        <MonitorPointOverlay
          active={pointedContext.pointMode}
          frameRect={frameRect}
          refs={pointedContext.refs}
          hoveredOrdinal={pointedContext.hoveredOrdinal}
          playheadUs={state.playheadUs}
          onCancel={() => pointedContextStore.setPointMode(false)}
          onCaptureBox={(box) => {
            const centerX = (box.x + box.w / 2) * frameSize.width;
            const centerY = (box.y + box.h / 2) * frameSize.height;
            const hitClipId = monitorHitClipIds(
              { x: centerX, y: centerY },
              readMonitorElementsRef.current(),
            )[0];
            let cropThumbDataUrl: string | undefined;
            const sourceCanvas = containerRef.current?.querySelector('canvas');
            if (
              sourceCanvas !== null &&
              sourceCanvas !== undefined &&
              sourceCanvas.width > 0 &&
              sourceCanvas.height > 0
            ) {
              try {
                const sx = Math.floor(box.x * sourceCanvas.width);
                const sy = Math.floor(box.y * sourceCanvas.height);
                const sw = Math.max(1, Math.floor(box.w * sourceCanvas.width));
                const sh = Math.max(1, Math.floor(box.h * sourceCanvas.height));
                const scale = Math.min(1, 512 / Math.max(sw, sh));
                const off = document.createElement('canvas');
                off.width = Math.max(1, Math.round(sw * scale));
                off.height = Math.max(1, Math.round(sh * scale));
                const ctx = off.getContext('2d');
                if (ctx !== null) {
                  ctx.drawImage(sourceCanvas, sx, sy, sw, sh, 0, 0, off.width, off.height);
                  cropThumbDataUrl = off.toDataURL('image/png');
                }
              } catch {
                // Tainted or non-readable canvas; spatial JSON coordinates still attach cleanly.
              }
            }
            pointedContextStore.addMonitorBox({
              compositionId: previewVisualProject.rootCompositionId,
              timeUs: state.playheadUs,
              box,
              stageWidth: frameSize.width,
              stageHeight: frameSize.height,
              ...(hitClipId !== undefined ? { hitClipId } : {}),
              ...(cropThumbDataUrl !== undefined ? { cropThumbDataUrl } : {}),
            });
          }}
        />
        <AgentPreviewBadge
          surface="Program Monitor"
          stockSourcesOnly={agentPreviewState.stockSourcesOnly === true}
          before={agentPreviewBefore}
          beforeDisabled={documentPreviewInitialPaintPending}
          {...(agentPreviewState.stockSourcesOnly === true &&
          agentPreviewState.monitorComparisonAvailable !== true
            ? {}
            : { onBeforeChange: setAgentPreviewBefore })}
        />
      </MonitorViewport>
      {contextMenu !== undefined && (
        <TimelineContextMenu menu={contextMenu} onClose={() => setContextMenu(undefined)} />
      )}
      <MonitorTransport
        zoomHeader={zoomHeader}
        zoomDrawer={zoomDrawer}
        zoomFit={monitorView.fit}
        zoom={monitorView.view.zoom}
        onZoomFit={monitorView.setFit}
        onZoomSet={monitorView.setZoom}
        zoomLabel={zoomLabel}
        fullscreen={fullscreen}
        toggleFullscreen={toggleFullscreen}
        previewQuality={previewQuality}
        setPreviewQuality={setPreviewQuality}
        performanceStats={performanceStats}
        viewOptions={viewOptions}
        onViewOptionsChange={setViewOptions}
        pointMode={pointedContext.pointMode}
        onPointToggle={() => {
          if (cropMode) {
            setCropMode(false);
            setCropObjectId(undefined);
          }
          pointedContextStore.togglePointMode();
        }}
      />
    </>,
    programSurface,
  );
}
